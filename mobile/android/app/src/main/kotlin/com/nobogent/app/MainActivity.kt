package com.nobogent.app

import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodCall
import io.flutter.plugin.common.MethodChannel
import java.util.concurrent.Executors

/**
 * Hosts the Flutter engine.
 *
 * The package deliberately matches the applicationId and namespace
 * (com.nobogent.app) - the identifier already used by the shipping Capacitor
 * shell - so this build can be published as an update to the existing listing
 * rather than as a brand-new app.
 *
 * It also owns one method channel, `nobogent/call_recordings`, because reading
 * the phone's call log and the OEM recorder's output is not something any
 * Flutter plugin does safely today. The channel is deliberately small and
 * read-only: status, permission requests, a directory listing, two scans and a
 * file-staging helper. Everything else — matching a recording to a lead,
 * deciding whether the user wants that, and uploading it — stays in Dart.
 */
class MainActivity : FlutterActivity() {

    private var bridge: CallRecordingsBridge? = null
    private var channel: MethodChannel? = null
    private var pendingPermissionResult: MethodChannel.Result? = null

    /**
     * File scans touch hundreds of directory entries; doing that on the platform
     * thread would drop frames while the user is looking at the Sync screen.
     */
    private val worker = Executors.newSingleThreadExecutor()
    private val mainHandler = Handler(Looper.getMainLooper())

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)

        val b = CallRecordingsBridge(applicationContext)
        bridge = b
        val ch = MethodChannel(
            flutterEngine.dartExecutor.binaryMessenger,
            CallRecordingsBridge.CHANNEL,
        )
        channel = ch
        ch.setMethodCallHandler { call, result -> handle(ch, b, call, result) }
    }

    private fun handle(
        ch: MethodChannel,
        b: CallRecordingsBridge,
        call: MethodCall,
        result: MethodChannel.Result,
    ) {
        when (call.method) {
            "status" -> result.success(b.statusMap())

            "requestPermissions" -> requestMissingPermissions(result)

            "openAllFilesSettings" -> {
                result.success(openAllFilesSettings())
            }

            "openNotificationSettings" -> {
                result.success(openNotificationSettings())
            }

            "recordingDirectories" -> onWorker(result) { b.recordingDirectories() }

            "scanRecordings" -> {
                val sinceMs = (call.argument<Number>("sinceMs") ?: 0).toLong()
                val maxFiles = (call.argument<Number>("maxFiles") ?: 400).toInt()
                val extraDirs = call.argument<List<String>>("extraDirs") ?: emptyList()
                onWorker(result) { b.scanRecordings(sinceMs, extraDirs, maxFiles) }
            }

            "callLogSince" -> {
                val sinceMs = (call.argument<Number>("sinceMs") ?: 0).toLong()
                val limit = (call.argument<Number>("limit") ?: 400).toInt()
                onWorker(result) { b.callLogSince(sinceMs, limit) }
            }

            "stageContentId" -> {
                val contentId = (call.argument<Number>("contentId") ?: 0L).toLong()
                val name = call.argument<String>("displayName") ?: "recording.m4a"
                onWorker(result) { b.stageContentId(contentId, name) }
            }

            else -> result.notImplemented()
        }
    }

    /** Runs [work] off the platform thread and answers on it. */
    private fun <T> onWorker(result: MethodChannel.Result, work: () -> T) {
        worker.execute {
            try {
                val value = work()
                mainHandler.post { result.success(value) }
            } catch (e: Exception) {
                mainHandler.post { result.error("scan_failed", e.message, null) }
            }
        }
    }

    // ---------------------------------------------------------------------
    // Permissions
    // ---------------------------------------------------------------------

    private fun requestMissingPermissions(result: MethodChannel.Result) {
        val b = bridge
        if (b == null) {
            result.error("no_bridge", "Call recording bridge unavailable", null)
            return
        }
        val missing = b.pendingPermissions()
        if (missing.isEmpty()) {
            result.success(b.statusMap())
            return
        }
        if (pendingPermissionResult != null) {
            // A second request while the first dialogue is up: answer the first
            // one rather than silently dropping it.
            pendingPermissionResult?.success(b.statusMap())
            pendingPermissionResult = null
        }
        pendingPermissionResult = result
        requestPermissions(missing.toTypedArray(), CallRecordingsBridge.REQ_CALL_LOG)
    }

    override fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray,
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode != CallRecordingsBridge.REQ_CALL_LOG) return
        val result = pendingPermissionResult ?: return
        pendingPermissionResult = null
        result.success(bridge?.statusMap() ?: emptyMap<String, Any?>())
    }

    /**
     * Opens the "All files access" screen for this app.
     *
     * There is no runtime dialog for MANAGE_EXTERNAL_STORAGE — the only way to
     * obtain it is for the user to toggle it in Settings, so the UI has to send
     * them there and then re-check on resume.
     */
    private fun openAllFilesSettings(): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return false
        val perApp = Intent(
            Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION,
            Uri.parse("package:$packageName"),
        )
        val generic = Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION)
        return try {
            startActivity(perApp)
            true
        } catch (e: Exception) {
            try {
                startActivity(generic)
                true
            } catch (e2: Exception) {
                false
            }
        }
    }

    private fun openNotificationSettings(): Boolean = try {
        startActivity(
            Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                .putExtra(Settings.EXTRA_APP_PACKAGE, packageName),
        )
        true
    } catch (e: Exception) {
        false
    }

    override fun onDestroy() {
        channel?.setMethodCallHandler(null)
        channel = null
        pendingPermissionResult = null
        worker.shutdown()
        super.onDestroy()
    }
}
