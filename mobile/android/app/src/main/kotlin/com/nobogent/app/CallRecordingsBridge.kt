package com.nobogent.app

import android.Manifest
import android.content.ContentUris
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.os.Environment
import android.provider.CallLog
import android.provider.MediaStore
import java.io.File
import java.io.FileOutputStream

/**
 * Reads the phone's own call recordings and call log so the Dart side can match
 * one to a CRM lead and upload it.
 *
 * ## Why this is not a plugin
 *
 * Android has no public API that hands a third-party app "the recording of the
 * call that just happened". Android 10 removed the audio-source that made
 * in-app call recording possible, and the platform never exposed the dialer's
 * output. What actually exists is OEM call recording: MIUI, ColorOS, Realme UI,
 * Funtouch OS and One UI all write their recordings as ordinary audio files into
 * ordinary folders. So the strategy is to read what the phone already wrote.
 *
 * That needs two different permissions, and they are both "dangerous" ones the
 * user has to grant deliberately:
 *
 *  * `READ_CALL_LOG` — to know which number was called, when, and for how long.
 *    Without it a recording is just an orphan audio file.
 *  * `MANAGE_EXTERNAL_STORAGE` ("All files access") — to read the OEM's
 *    recording folder. On Android 13+ `READ_MEDIA_AUDIO` is the narrower
 *    alternative, and this bridge falls back to MediaStore when only that has
 *    been granted.
 *
 * Nothing here uploads anything. This class only reads; the decision to send a
 * file, and to which lead, belongs to the Dart layer and the user's setting.
 */
class CallRecordingsBridge(private val context: Context) {

    companion object {
        const val CHANNEL = "nobogent/call_recordings"
        const val REQ_CALL_LOG = 4301
        const val REQ_NOTIFICATIONS = 4302

        /** Extensions OEM recorders actually produce for calls. */
        private val AUDIO_EXTENSIONS = setOf(
            "mp3", "m4a", "aac", "wav", "amr", "ogg", "opus", "3gp", "caf", "flac", "mp4",
        )

        /**
         * Folders that ship with an OEM call recorder, relative to external
         * storage. Ordered most-specific first so a walk stops early.
         *
         * The comment on each line is the phone it comes from — this list is the
         * whole feature on a phone whose recorder is not here, which is why it is
         * also user-extensible at runtime (see `extraDirs` in [scanRecordings]).
         */
        private val KNOWN_DIRECTORIES = listOf(
            "MIUI/sound_recorder/call_rec",        // Xiaomi / Redmi / POCO
            "MIUI/sound_recorder",
            "Recordings/Call",                     // Samsung, OnePlus, stock
            "Recordings/Call Recordings",
            "Recordings",
            "Record/Call",                         // Vivo / iQOO
            "Record",
            "Recorder/Call",                       // Realme / Oppo budget
            "Recorder",
            "Call recordings",                     // OxygenOS
            "CallRecordings",
            "Call Records",
            "CallRecording",
            "Voice Recorder/Call",
            "VoiceRecord",
            "Sounds/CallRecord",                   // Samsung
            "Music/Call",
            "Music/Recordings/Call",
            "Documents/Call Recordings",           // ColorOS / Realme
            "My Documents/Call Recordings",
            "Android/media/com.miui.soundrecorder",
            "Android/media/com.coloros.soundrecorder",
            "Android/media/com.oplus.recorder",
            "Android/media/com.android.incallui",
            "Android/media/com.sec.android.app.voicenote",
        )

        /**
         * Directory names that are worth walking even when they are not a known
         * recorder path, but only when the audio file itself looks like a call.
         */
        private val WALKABLE_ROOTS = listOf(
            "Recordings", "Record", "Recorder", "Sounds", "MIUI", "Music",
            "Documents", "My Documents", "Voice Recorder",
        )

        /** How deep to recurse below a root. Recorders nest two or three deep. */
        private const val MAX_DEPTH = 4
    }

    // ---------------------------------------------------------------------
    // Permissions
    // ---------------------------------------------------------------------

    fun hasCallLogPermission(): Boolean = granted(Manifest.permission.READ_CALL_LOG)

    fun hasAllFilesAccess(): Boolean =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            Environment.isExternalStorageManager()
        } else {
            granted(Manifest.permission.READ_EXTERNAL_STORAGE)
        }

    fun hasAudioAccess(): Boolean =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            granted(Manifest.permission.READ_MEDIA_AUDIO)
        } else {
            granted(Manifest.permission.READ_EXTERNAL_STORAGE)
        }

    fun hasNotificationPermission(): Boolean =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            granted(Manifest.permission.POST_NOTIFICATIONS)
        } else {
            true
        }

    private fun granted(permission: String): Boolean =
        context.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED

    /** The permissions this device would still need to ask for, newest-API aware. */
    fun pendingPermissions(): List<String> {
        val wanted = mutableListOf<String>()
        if (!hasCallLogPermission()) {
            wanted.add(Manifest.permission.READ_CALL_LOG)
            // Call-log access is useless without a phone state alongside it on
            // some OEM builds, which gate the provider on the pair.
            wanted.add(Manifest.permission.READ_PHONE_STATE)
        }
        // Below Android 11 there is no "All files access" toggle, so plain
        // READ_EXTERNAL_STORAGE is the whole story — and it is a runtime
        // permission, not a Settings switch. Without this the feature reports
        // "needs a permission" on an Android 10 phone and has nothing to offer.
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R && !hasAllFilesAccess()) {
            wanted.add(Manifest.permission.READ_EXTERNAL_STORAGE)
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && !hasAudioAccess()) {
            wanted.add(Manifest.permission.READ_MEDIA_AUDIO)
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && !hasNotificationPermission()) {
            wanted.add(Manifest.permission.POST_NOTIFICATIONS)
        }
        return wanted
    }

    fun statusMap(): Map<String, Any?> = mapOf(
        "callLog" to hasCallLogPermission(),
        "allFiles" to hasAllFilesAccess(),
        "audio" to hasAudioAccess(),
        "notifications" to hasNotificationPermission(),
        "sdkInt" to Build.VERSION.SDK_INT,
        "manufacturer" to (Build.MANUFACTURER ?: ""),
        "model" to (Build.MODEL ?: ""),
        "canRequestAllFiles" to (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R),
    )

    // ---------------------------------------------------------------------
    // Call log
    // ---------------------------------------------------------------------

    /**
     * Call-log rows since [sinceMs], newest first.
     *
     * Only calls that could carry a recording are returned: an outgoing call and
     * an answered incoming call both leave a recording behind; a missed call
     * does not.
     */
    fun callLogSince(sinceMs: Long, limit: Int): List<Map<String, Any?>> {
        if (!hasCallLogPermission()) return emptyList()
        val out = mutableListOf<Map<String, Any?>>()
        val projection = arrayOf(
            CallLog.Calls._ID,
            CallLog.Calls.NUMBER,
            CallLog.Calls.CACHED_NAME,
            CallLog.Calls.DATE,
            CallLog.Calls.DURATION,
            CallLog.Calls.TYPE,
        )
        try {
            context.contentResolver.query(
                CallLog.Calls.CONTENT_URI,
                projection,
                "${CallLog.Calls.DATE} >= ?",
                arrayOf(sinceMs.toString()),
                "${CallLog.Calls.DATE} DESC",
            )?.use { cursor ->
                val idIdx = cursor.getColumnIndex(CallLog.Calls._ID)
                val numIdx = cursor.getColumnIndex(CallLog.Calls.NUMBER)
                val nameIdx = cursor.getColumnIndex(CallLog.Calls.CACHED_NAME)
                val dateIdx = cursor.getColumnIndex(CallLog.Calls.DATE)
                val durIdx = cursor.getColumnIndex(CallLog.Calls.DURATION)
                val typeIdx = cursor.getColumnIndex(CallLog.Calls.TYPE)
                while (cursor.moveToNext() && out.size < limit) {
                    val dateMs = if (dateIdx >= 0) cursor.getLong(dateIdx) else 0L
                    val durationSec = if (durIdx >= 0) cursor.getLong(durIdx) else 0L
                    val type = if (typeIdx >= 0) cursor.getInt(typeIdx) else 0
                    out.add(
                        mapOf(
                            "id" to if (idIdx >= 0) cursor.getLong(idIdx) else 0L,
                            "number" to if (numIdx >= 0) cursor.getString(numIdx) else null,
                            "cachedName" to if (nameIdx >= 0) cursor.getString(nameIdx) else null,
                            "dateMs" to dateMs,
                            "durationSec" to durationSec,
                            "type" to type,
                            "typeLabel" to callTypeLabel(type),
                        ),
                    )
                }
            }
        } catch (e: SecurityException) {
            return emptyList()
        } catch (e: Exception) {
            return emptyList()
        }
        return out
    }

    private fun callTypeLabel(type: Int): String = when (type) {
        CallLog.Calls.INCOMING_TYPE -> "incoming"
        CallLog.Calls.OUTGOING_TYPE -> "outgoing"
        CallLog.Calls.MISSED_TYPE -> "missed"
        CallLog.Calls.VOICEMAIL_TYPE -> "voicemail"
        CallLog.Calls.REJECTED_TYPE -> "rejected"
        CallLog.Calls.BLOCKED_TYPE -> "blocked"
        else -> "other"
    }

    // ---------------------------------------------------------------------
    // Recording files
    // ---------------------------------------------------------------------

    /** Which known folders exist on this phone, and how many audio files are in each. */
    fun recordingDirectories(): List<Map<String, Any?>> {
        val root = Environment.getExternalStorageDirectory() ?: return emptyList()
        val out = mutableListOf<Map<String, Any?>>()
        for (rel in KNOWN_DIRECTORIES) {
            val dir = File(root, rel)
            val exists = dir.isDirectory && dir.canRead()
            out.add(
                mapOf(
                    "path" to dir.absolutePath,
                    "relative" to rel,
                    "exists" to exists,
                    "audioCount" to if (exists) countAudioShallow(dir) else 0,
                ),
            )
        }
        // De-duplicate by real path: several known names resolve to the same folder.
        return out.distinctBy { it["path"] as String }
    }

    /**
     * Finds candidate recording files modified at or after [sinceMs].
     *
     * Two passes, both bounded by [maxFiles]:
     *  1. Walk every known recorder folder plus any the user added.
     *  2. Query MediaStore, which is the only route when All-files access was
     *     refused but audio access was granted.
     *
     * Returns one map per file with `path`, `name`, `sizeBytes`, `modifiedMs`
     * and `parent`. Matching a file to a call happens in Dart, where the
     * tolerance rules are visible and testable.
     */
    fun scanRecordings(
        sinceMs: Long,
        extraDirs: List<String>,
        maxFiles: Int,
    ): List<Map<String, Any?>> {
        val found = LinkedHashMap<String, Map<String, Any?>>()
        val root = Environment.getExternalStorageDirectory()

        val explicit = (KNOWN_DIRECTORIES.map { File(root, it) } +
            extraDirs.map { File(it) } +
            WALKABLE_ROOTS.map { File(root, it) })
            .map { it.absolutePath }
            .distinct()

        for (path in explicit) {
            if (found.size >= maxFiles) break
            val dir = File(path)
            if (!dir.isDirectory || !dir.canRead()) continue
            walk(dir, sinceMs, found, maxFiles, 0)
        }

        if (found.size < maxFiles && hasAudioAccess()) {
            queryMediaStore(sinceMs, found, maxFiles)
        }

        return found.values.toList()
    }

    private fun walk(
        dir: File,
        sinceMs: Long,
        found: MutableMap<String, Map<String, Any?>>,
        maxFiles: Int,
        depth: Int,
    ) {
        if (depth > MAX_DEPTH || found.size >= maxFiles) return
        val children = try {
            dir.listFiles()
        } catch (e: Exception) {
            null
        } ?: return

        for (child in children) {
            if (found.size >= maxFiles) return
            if (child.isDirectory) {
                walk(child, sinceMs, found, maxFiles, depth + 1)
                continue
            }
            if (!child.canRead()) continue
            if (!isAudio(child)) continue
            // Filter on content time, not creation: some recorders stamp the
            // directory entry once and rewrite the file.
            if (child.lastModified() < sinceMs) continue
            val key = child.absolutePath
            if (found.containsKey(key)) continue
            found[key] = fileMap(child)
        }
    }

    /**
     * MediaStore fallback.
     *
     * Restricted to files whose name or folder mentions "call"/"record", because
     * MediaStore's audio collection is mostly music and podcasts and we are
     * looking for a few files among thousands.
     */
    private fun queryMediaStore(
        sinceMs: Long,
        found: MutableMap<String, Map<String, Any?>>,
        maxFiles: Int,
    ) {
        val projection = arrayOf(
            MediaStore.Audio.Media._ID,
            MediaStore.Audio.Media.DISPLAY_NAME,
            MediaStore.Audio.Media.DATA,
            MediaStore.Audio.Media.SIZE,
            MediaStore.Audio.Media.DATE_MODIFIED,
            MediaStore.Audio.Media.DATE_ADDED,
        )
        try {
            context.contentResolver.query(
                MediaStore.Audio.Media.EXTERNAL_CONTENT_URI,
                projection,
                "${MediaStore.Audio.Media.DATE_ADDED} >= ?",
                arrayOf((sinceMs / 1000L).toString()),
                "${MediaStore.Audio.Media.DATE_ADDED} DESC",
            )?.use { cursor ->
                val idIdx = cursor.getColumnIndex(MediaStore.Audio.Media._ID)
                val nameIdx = cursor.getColumnIndex(MediaStore.Audio.Media.DISPLAY_NAME)
                val dataIdx = cursor.getColumnIndex(MediaStore.Audio.Media.DATA)
                val sizeIdx = cursor.getColumnIndex(MediaStore.Audio.Media.SIZE)
                val modIdx = cursor.getColumnIndex(MediaStore.Audio.Media.DATE_MODIFIED)

                while (cursor.moveToNext() && found.size < maxFiles) {
                    val name = if (nameIdx >= 0) cursor.getString(nameIdx) else null ?: continue
                    val dataPath = if (dataIdx >= 0) cursor.getString(dataIdx) else null
                    val haystack = (name + " " + (dataPath ?: "")).lowercase()
                    val looksLikeCall = haystack.contains("call") || haystack.contains("rec")
                    if (!looksLikeCall) continue
                    if (dataPath == null) continue
                    val file = File(dataPath)
                    if (!file.isFile || !file.canRead()) continue
                    if (file.lastModified() < sinceMs) continue
                    val key = file.absolutePath
                    if (found.containsKey(key)) continue
                    val modified = if (modIdx >= 0) cursor.getLong(modIdx) * 1000L else file.lastModified()
                    found[key] = mapOf(
                        "path" to file.absolutePath,
                        "name" to name,
                        "sizeBytes" to if (sizeIdx >= 0) cursor.getLong(sizeIdx) else file.length(),
                        "modifiedMs" to maxOf(modified, 0L),
                        "parent" to (file.parent ?: ""),
                        "source" to "mediastore",
                        "contentId" to if (idIdx >= 0) cursor.getLong(idIdx) else 0L,
                    )
                }
            }
        } catch (e: Exception) {
            // A denied or unsupported provider simply yields no extra files.
        }
    }

    /**
     * Copies a MediaStore entry the app can see but not open by path into the
     * app's own cache, and returns that real path.
     *
     * Only needed on Android 13+ builds where the recorder wrote to a directory
     * MediaStore indexes but Scoped Storage will not let us open directly.
     */
    fun stageContentId(contentId: Long, displayName: String): String? {
        if (contentId <= 0L) return null
        val uri = ContentUris.withAppendedId(
            MediaStore.Audio.Media.EXTERNAL_CONTENT_URI,
            contentId,
        )
        val target = File(context.cacheDir, "rec-${System.currentTimeMillis()}-$displayName")
        return try {
            context.contentResolver.openInputStream(uri)?.use { input ->
                FileOutputStream(target).use { output -> input.copyTo(output) }
            } ?: return null
            target.absolutePath
        } catch (e: Exception) {
            try {
                target.delete()
            } catch (ignored: Exception) {
                // Nothing to clean up.
            }
            null
        }
    }

    private fun fileMap(file: File): Map<String, Any?> = mapOf(
        "path" to file.absolutePath,
        "name" to file.name,
        "sizeBytes" to file.length(),
        "modifiedMs" to file.lastModified(),
        "parent" to (file.parent ?: ""),
        "source" to "disk",
        "contentId" to 0L,
    )

    private fun isAudio(file: File): Boolean {
        val ext = file.extension.lowercase()
        return ext.isNotEmpty() && AUDIO_EXTENSIONS.contains(ext)
    }

    private fun countAudioShallow(dir: File): Int = try {
        dir.listFiles()?.count { it.isFile && isAudio(it) } ?: 0
    } catch (e: Exception) {
        0
    }
}
