import 'dart:convert';
import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../../core/platform/call_recordings_channel.dart';
import '../models/call_recording.dart';
import '../models/lead.dart';
import '../remote/nobo_http.dart';
import 'nobo_failure.dart';
import 'workspace_repository.dart';

/// How often the app looks for new calls.
///
/// The web app's disabled "Android Call & Recording Settings" screen offered
/// exactly these four choices; keeping the same vocabulary means the setting
/// means the same thing on both surfaces.
enum CallRecordingSyncFrequency {
  realtime('Realtime', 'Right after every call ends'),
  every15m('Every 15 min', 'A few minutes after each call'),
  every30m('Every 30 min', 'Half-hourly batch'),
  manual('Manual only', 'Only when you press Sync now');

  const CallRecordingSyncFrequency(this.label, this.detail);

  final String label;
  final String detail;

  /// How long to wait between automatic runs. [manual] and [realtime] are
  /// handled by the caller: neither is a timer.
  Duration? get interval => switch (this) {
    CallRecordingSyncFrequency.realtime => const Duration(minutes: 1),
    CallRecordingSyncFrequency.every15m => const Duration(minutes: 15),
    CallRecordingSyncFrequency.every30m => const Duration(minutes: 30),
    CallRecordingSyncFrequency.manual => null,
  };
}

/// Everything the "Call Recording Sync" screen can change.
///
/// The defaults are the safe ones: **off**, and when switched on, only upload a
/// recording once it can be tied to a CRM lead with reasonable confidence. A
/// setting that silently uploaded a stranger's audio would be indefensible, so
/// `onlyMatchedLeads` starts true and the UI explains what turning it off does.
@immutable
class CallRecordingSyncSettings {
  const CallRecordingSyncSettings({
    this.enabled = false,
    this.autoSync = true,
    this.wifiOnly = false,
    this.onlyMatchedLeads = true,
    this.minConfidence = 0.6,
    this.toleranceSeconds = 180,
    this.lookbackDays = 14,
    this.extraDirs = const <String>[],
    this.frequency = CallRecordingSyncFrequency.every15m,
    this.syncCallLog = true,
    this.lastSyncAtMs = 0,
  });

  /// The master switch. Nothing is read from the phone until this is on.
  final bool enabled;

  /// Sync when the app comes to the foreground, not only when asked.
  final bool autoSync;

  /// Wait for Wi-Fi, so a batch of calls does not eat a data plan.
  final bool wifiOnly;

  /// Only upload recordings that matched a lead. When false, unmatched
  /// recordings are still uploaded and merely stored against the account.
  final bool onlyMatchedLeads;

  /// Minimum 0–1 match confidence to auto-upload.
  final double minConfidence;

  /// How far a recording's file time may sit from the call it belongs to.
  /// Recorders disagree about whether they stamp the start or the end, so this
  /// is measured against both ends of the call.
  final int toleranceSeconds;

  /// How far back to look for calls.
  final int lookbackDays;

  /// Folders the user added by hand, on top of the built-in OEM list.
  final List<String> extraDirs;

  /// How often to run automatically.
  final CallRecordingSyncFrequency frequency;

  /// Whether to also push call metadata (duration, direction, connected) to the
  /// CRM, not just the audio.
  ///
  /// This is the other half of the feature: a recording with no call row is
  /// just a file, and a call row with no recording is just a log entry.
  final bool syncCallLog;

  final int lastSyncAtMs;

  DateTime? get lastSyncAt => lastSyncAtMs <= 0
      ? null
      : DateTime.fromMillisecondsSinceEpoch(lastSyncAtMs);

  Duration get lookback => Duration(days: lookbackDays);

  /// True when enough time has passed that an automatic run is due.
  bool get autoSyncDue {
    if (!enabled || !autoSync) return false;
    final Duration? interval = frequency.interval;
    if (interval == null) return false;
    final DateTime? last = lastSyncAt;
    if (last == null) return true;
    return DateTime.now().difference(last) >= interval;
  }

  CallRecordingSyncSettings copyWith({
    bool? enabled,
    bool? autoSync,
    bool? wifiOnly,
    bool? onlyMatchedLeads,
    double? minConfidence,
    int? toleranceSeconds,
    int? lookbackDays,
    List<String>? extraDirs,
    CallRecordingSyncFrequency? frequency,
    bool? syncCallLog,
    int? lastSyncAtMs,
  }) {
    return CallRecordingSyncSettings(
      enabled: enabled ?? this.enabled,
      autoSync: autoSync ?? this.autoSync,
      wifiOnly: wifiOnly ?? this.wifiOnly,
      onlyMatchedLeads: onlyMatchedLeads ?? this.onlyMatchedLeads,
      minConfidence: minConfidence ?? this.minConfidence,
      toleranceSeconds: toleranceSeconds ?? this.toleranceSeconds,
      lookbackDays: lookbackDays ?? this.lookbackDays,
      extraDirs: extraDirs ?? this.extraDirs,
      frequency: frequency ?? this.frequency,
      syncCallLog: syncCallLog ?? this.syncCallLog,
      lastSyncAtMs: lastSyncAtMs ?? this.lastSyncAtMs,
    );
  }

  Map<String, Object?> toJson() => <String, Object?>{
    'enabled': enabled,
    'autoSync': autoSync,
    'wifiOnly': wifiOnly,
    'onlyMatchedLeads': onlyMatchedLeads,
    'minConfidence': minConfidence,
    'toleranceSeconds': toleranceSeconds,
    'lookbackDays': lookbackDays,
    'extraDirs': extraDirs,
    'frequency': frequency.name,
    'syncCallLog': syncCallLog,
    'lastSyncAtMs': lastSyncAtMs,
  };

  factory CallRecordingSyncSettings.fromJson(Map<String, dynamic> json) {
    const CallRecordingSyncSettings fallback = CallRecordingSyncSettings();
    final String rawFrequency =
        (json['frequency'] as String?) ?? fallback.frequency.name;
    return CallRecordingSyncSettings(
      enabled: json['enabled'] as bool? ?? fallback.enabled,
      autoSync: json['autoSync'] as bool? ?? fallback.autoSync,
      wifiOnly: json['wifiOnly'] as bool? ?? fallback.wifiOnly,
      onlyMatchedLeads:
          json['onlyMatchedLeads'] as bool? ?? fallback.onlyMatchedLeads,
      minConfidence:
          (json['minConfidence'] as num?)?.toDouble() ??
          fallback.minConfidence,
      toleranceSeconds:
          (json['toleranceSeconds'] as num?)?.toInt() ??
          fallback.toleranceSeconds,
      lookbackDays:
          (json['lookbackDays'] as num?)?.toInt() ?? fallback.lookbackDays,
      extraDirs:
          (json['extraDirs'] as List<Object?>?)
              ?.map((Object? e) => e?.toString() ?? '')
              .where((String e) => e.isNotEmpty)
              .toList(growable: false) ??
          fallback.extraDirs,
      frequency: CallRecordingSyncFrequency.values.firstWhere(
        (CallRecordingSyncFrequency f) => f.name == rawFrequency,
        orElse: () => fallback.frequency,
      ),
      syncCallLog: json['syncCallLog'] as bool? ?? fallback.syncCallLog,
      lastSyncAtMs:
          (json['lastSyncAtMs'] as num?)?.toInt() ?? fallback.lastSyncAtMs,
    );
  }
}

/// A single run of the sync, as the screen reports it.
@immutable
class CallRecordingSyncResult {
  const CallRecordingSyncResult({
    required this.scanned,
    required this.matched,
    required this.uploaded,
    required this.failed,
    required this.skipped,
    required this.records,
    required this.message,
    this.callsSynced = 0,
    this.leadsMatched = 0,
  });

  final int scanned;
  final int matched;
  final int uploaded;
  final int failed;
  final int skipped;
  final List<RecordingSyncRecord> records;
  final String message;

  /// Call-log rows the CRM accepted — durations and connected status, not audio.
  final int callsSynced;

  /// Of those, how many the server tied to a lead.
  final int leadsMatched;

  static const CallRecordingSyncResult empty = CallRecordingSyncResult(
    scanned: 0,
    matched: 0,
    uploaded: 0,
    failed: 0,
    skipped: 0,
    records: <RecordingSyncRecord>[],
    message: 'Nothing to sync yet.',
  );
}

/// Device-side call recording sync.
///
/// ## What this does
///
/// Phones that support call recording (MIUI, ColorOS, Realme UI, Funtouch,
/// One UI, OxygenOS) write each call to an audio file. This class finds those
/// files, works out which call — and therefore which CRM lead — each one belongs
/// to, and posts it to `/api/crm/call-recordings`, which stores it in R2 and
/// attaches it to the lead's timeline.
///
/// ## What it deliberately does not do
///
/// It never records audio itself. Android has blocked third-party call recording
/// since version 10, so "record the call" is not a thing this app can offer. It
/// reads what the phone's own recorder already wrote, which is why the feature
/// is phrased as *sync* rather than *record*.
class CallRecordingRepository {
  CallRecordingRepository({
    required NoboHttp http,
    required WorkspaceRepository workspace,
    CallRecordingsChannel? channel,
    SharedPreferences? prefs,
  }) : _http = http,
       _workspace = workspace,
       _channel = channel ?? CallRecordingsChannel(),
       _prefs = prefs;

  final NoboHttp _http;
  final WorkspaceRepository _workspace;
  final CallRecordingsChannel _channel;
  SharedPreferences? _prefs;

  static const String _kSettings = 'callrec.settings.v1';
  static const String _kSynced = 'callrec.synced.v1';
  static const String _kHistory = 'callrec.history.v1';

  /// History is capped: this is a receipt list, not an archive.
  static const int _historyLimit = 200;

  CallRecordingsChannel get channel => _channel;

  bool get isSupported => CallRecordingsChannel.isSupported;

  Future<SharedPreferences> get _store async {
    return _prefs ??= await SharedPreferences.getInstance();
  }

  // ---------------------------------------------------------------------
  // Settings
  // ---------------------------------------------------------------------

  Future<CallRecordingSyncSettings> loadSettings() async {
    try {
      final SharedPreferences store = await _store;
      final String? raw = store.getString(_kSettings);
      if (raw == null || raw.isEmpty) return const CallRecordingSyncSettings();
      final Object? decoded = jsonDecode(raw);
      if (decoded is! Map<String, dynamic>) {
        return const CallRecordingSyncSettings();
      }
      return CallRecordingSyncSettings.fromJson(decoded);
    } catch (e) {
      debugPrint('callrec settings read failed: $e');
      return const CallRecordingSyncSettings();
    }
  }

  Future<void> saveSettings(CallRecordingSyncSettings settings) async {
    try {
      final SharedPreferences store = await _store;
      await store.setString(_kSettings, jsonEncode(settings.toJson()));
    } catch (e) {
      debugPrint('callrec settings write failed: $e');
    }
  }

  // ---------------------------------------------------------------------
  // Already-synced bookkeeping
  // ---------------------------------------------------------------------

  /// Fingerprints of files already sent, so a resync does not re-upload.
  Future<Set<String>> syncedFingerprints() async {
    try {
      final SharedPreferences store = await _store;
      final List<String> raw = store.getStringList(_kSynced) ?? <String>[];
      return raw.toSet();
    } catch (e) {
      debugPrint('callrec synced read failed: $e');
      return <String>{};
    }
  }

  Future<void> _rememberSynced(Iterable<String> fingerprints) async {
    try {
      final SharedPreferences store = await _store;
      final Set<String> next = <String>{
        ...(store.getStringList(_kSynced) ?? <String>[]),
        ...fingerprints,
      };
      // Keep the list bounded; anything older than the sync history is useless.
      final List<String> trimmed = next.length <= 2000
          ? next.toList(growable: false)
          : next.toList(growable: false).sublist(next.length - 2000);
      await store.setStringList(_kSynced, trimmed);
    } catch (e) {
      debugPrint('callrec synced write failed: $e');
    }
  }

  Future<List<RecordingSyncRecord>> history() async {
    try {
      final SharedPreferences store = await _store;
      final String? raw = store.getString(_kHistory);
      if (raw == null || raw.isEmpty) return const <RecordingSyncRecord>[];
      final Object? decoded = jsonDecode(raw);
      if (decoded is! List) return const <RecordingSyncRecord>[];
      return decoded
          .whereType<Map<String, dynamic>>()
          .map(RecordingSyncRecord.fromJson)
          .toList(growable: false);
    } catch (e) {
      debugPrint('callrec history read failed: $e');
      return const <RecordingSyncRecord>[];
    }
  }

  Future<void> clearHistory() async {
    try {
      final SharedPreferences store = await _store;
      await store.remove(_kHistory);
    } catch (e) {
      debugPrint('callrec history clear failed: $e');
    }
  }

  Future<void> _appendHistory(List<RecordingSyncRecord> records) async {
    if (records.isEmpty) return;
    try {
      final SharedPreferences store = await _store;
      final List<RecordingSyncRecord> existing = await history();
      final List<RecordingSyncRecord> next = <RecordingSyncRecord>[
        ...records.reversed,
        ...existing,
      ];
      final List<RecordingSyncRecord> trimmed = next.length <= _historyLimit
          ? next
          : next.sublist(0, _historyLimit);
      await store.setString(
        _kHistory,
        jsonEncode(trimmed.map((RecordingSyncRecord r) => r.toJson()).toList()),
      );
    } catch (e) {
      debugPrint('callrec history write failed: $e');
    }
  }

  // ---------------------------------------------------------------------
  // Matching
  // ---------------------------------------------------------------------

  /// Pairs recordings with the CRM leads they belong to.
  ///
  /// Two independent routes, because neither is reliable alone:
  ///
  ///  1. **Call log + time.** For each connected call in the log whose number
  ///     matches a lead, find the recording whose file time is closest to the
  ///     call. This is the strong signal: the number is exact and the timing is
  ///     measured in seconds.
  ///
  ///  2. **Filename.** Several recorders name the file after the contact or the
  ///     number (`Call_+919000000000_20260101.mp3`). Used only when the call log
  ///     is unavailable or has no matching entry, and marked as lower
  ///     confidence so the user can see why.
  ///
  /// Each recording is claimed at most once, and the strongest pairings are
  /// assigned first — a greedy pass over a sorted list, which is correct here
  /// because call recordings within a workspace rarely overlap.
  static List<RecordingMatch> match({
    required List<DeviceRecording> recordings,
    required List<DeviceCallEntry> calls,
    required List<NoboLead> leads,
    required CallRecordingSyncSettings settings,
  }) {
    if (recordings.isEmpty || leads.isEmpty) return const <RecordingMatch>[];

    final Map<String, List<NoboLead>> byLast10 = <String, List<NoboLead>>{};
    for (final NoboLead lead in leads) {
      final String digits = (lead.phone ?? '').replaceAll(RegExp(r'[^0-9]'), '');
      final String key = digits.length >= 10
          ? digits.substring(digits.length - 10)
          : digits;
      if (key.length < 6) continue;
      byLast10.putIfAbsent(key, () => <NoboLead>[]).add(lead);
    }
    if (byLast10.isEmpty) return const <RecordingMatch>[];

    final List<_Candidate> candidates = <_Candidate>[];
    final int tolerance = settings.toleranceSeconds;

    // ---- Route 1: call log + timestamp -----------------------------------
    for (final DeviceCallEntry call in calls) {
      if (!call.canHaveRecording) continue;
      final List<NoboLead>? matches = byLast10[call.last10];
      if (matches == null || matches.isEmpty) continue;
      final NoboLead lead = matches.first;

      for (final DeviceRecording rec in recordings) {
        // A recorder stamps either the start or the end of the call; scoring
        // against both ends is what makes one tolerance value work everywhere.
        final int endDelta = rec.modifiedAt.difference(call.endedAt).inSeconds.abs();
        final int startDelta = rec.modifiedAt.difference(call.date).inSeconds.abs();
        final int delta = endDelta < startDelta ? endDelta : startDelta;
        if (delta > tolerance) continue;

        final double confidence = _confidence(
          delta: delta,
          tolerance: tolerance,
          call: call,
          recording: rec,
          base: 0.55,
        );
        candidates.add(
          _Candidate(
            recording: rec,
            call: call,
            lead: lead,
            kind: RecordingMatchKind.phoneAndTime,
            confidence: confidence,
            rank: delta,
          ),
        );
      }
    }

    candidates.sort((_Candidate a, _Candidate b) {
      final int byConfidence = b.confidence.compareTo(a.confidence);
      if (byConfidence != 0) return byConfidence;
      return a.rank.compareTo(b.rank);
    });

    final List<RecordingMatch> out = <RecordingMatch>[];
    final Set<String> claimedRecordings = <String>{};
    final Set<int> claimedCalls = <int>{};

    for (final _Candidate c in candidates) {
      if (claimedRecordings.contains(c.recording.fingerprint)) continue;
      if (claimedCalls.contains(c.call!.id)) continue;
      claimedRecordings.add(c.recording.fingerprint);
      claimedCalls.add(c.call!.id);
      out.add(
        RecordingMatch(
          recording: c.recording,
          call: c.call,
          leadId: c.lead.id,
          leadName: c.lead.name,
          leadPhone: c.lead.phone,
          kind: c.kind,
          confidence: c.confidence,
        ),
      );
    }

    // ---- Route 2: the filename ------------------------------------------
    for (final DeviceRecording rec in recordings) {
      if (claimedRecordings.contains(rec.fingerprint)) continue;
      final String digits = rec.name.replaceAll(RegExp(r'[^0-9]'), '');
      if (digits.length < 6) continue;

      NoboLead? hit;
      // Slide a ten-digit window across the digits in the filename. Recorders
      // prefix the number with a date or a label (`Call_20260101_919000000000`),
      // so the lead's number is a window somewhere inside, not the whole string.
      for (int start = 0; start + 10 <= digits.length && hit == null; start++) {
        final List<NoboLead>? matches = byLast10[
            digits.substring(start, start + 10)];
        if (matches != null && matches.isNotEmpty) hit = matches.first;
      }
      if (hit == null) continue;

      claimedRecordings.add(rec.fingerprint);
      out.add(
        RecordingMatch(
          recording: rec,
          call: null,
          leadId: hit.id,
          leadName: hit.name,
          leadPhone: hit.phone,
          kind: RecordingMatchKind.filename,
          confidence: 0.45,
        ),
      );
    }

    return out;
  }

  /// Scores a time-and-phone match.
  ///
  /// The time delta dominates because it is the hard evidence; the file's
  /// size-implied duration is a corroboration, not a requirement — recorders
  /// use wildly different bitrates, so it can only ever add confidence.
  static double _confidence({
    required int delta,
    required int tolerance,
    required DeviceCallEntry call,
    required DeviceRecording recording,
    required double base,
  }) {
    double score = base;
    if (delta <= 10) {
      score += 0.32;
    } else if (delta <= 45) {
      score += 0.26;
    } else if (delta <= 120) {
      score += 0.16;
    } else {
      score += 0.06;
    }

    // Corroboration: ~1 KB of compressed speech per second is a rough but
    // consistent relationship across OEM encoders.
    final int impliedSeconds = (recording.sizeBytes / 1024).round();
    if (call.durationSec > 5 && impliedSeconds > 5) {
      final double ratio = impliedSeconds / call.durationSec;
      if (ratio >= 0.7 && ratio <= 1.4) {
        score += 0.10;
      } else if (ratio < 0.35 || ratio > 2.5) {
        score -= 0.10;
      }
    }

    if (score > 0.99) score = 0.99;
    if (score < 0.05) score = 0.05;
    return score;
  }

  // ---------------------------------------------------------------------
  // Scanning
  // ---------------------------------------------------------------------

  Future<CallRecordingPermissions> permissions() => _channel.status();

  Future<CallRecordingPermissions> requestPermissions() =>
      _channel.requestPermissions();

  Future<List<RecordingDirectory>> directories() => _channel.directories();

  /// Scans the phone and pairs everything up, without uploading.
  ///
  /// The screen uses this for its preview list, which is the whole point: the
  /// user sees exactly what would be sent, and to whom, before anything leaves
  /// the device.
  Future<List<RecordingMatch>> preview({
    required CallRecordingSyncSettings settings,
    List<NoboLead>? leads,
  }) async {
    final _ScanOutcome scan = await _scan(settings: settings, leads: leads);
    return scan.matches;
  }

  /// One pass over the device: recordings, call log, and the CRM leads they are
  /// paired with.
  ///
  /// Kept in one place so [preview] and [sync] can never disagree about what
  /// they are looking at — a preview that showed five files and a sync that
  /// uploaded six would be its own bug report.
  Future<_ScanOutcome> _scan({
    required CallRecordingSyncSettings settings,
    List<NoboLead>? leads,
  }) async {
    final DateTime since = DateTime.now().subtract(settings.lookback);
    final List<DeviceRecording> recordings = await _channel.scanRecordings(
      since: since,
      extraDirs: settings.extraDirs,
    );

    // The call log is useful even when no recordings were found: durations and
    // connected status still belong in the CRM.
    final List<DeviceCallEntry> calls = await _channel.callLog(since: since);
    if (recordings.isEmpty && calls.isEmpty) {
      return const _ScanOutcome(
        calls: <DeviceCallEntry>[],
        recordings: <DeviceRecording>[],
        matches: <RecordingMatch>[],
      );
    }

    final List<NoboLead> leadList = leads ?? await _workspace.leads();
    final List<RecordingMatch> matches = recordings.isEmpty
        ? const <RecordingMatch>[]
        : match(
            recordings: recordings,
            calls: calls,
            leads: leadList,
            settings: settings,
          );

    return _ScanOutcome(
      calls: calls,
      recordings: recordings,
      matches: matches,
    );
  }

  // ---------------------------------------------------------------------
  // Call-log metadata
  // ---------------------------------------------------------------------

  /// Pushes the call log itself — number, direction, duration, connected — to
  /// the CRM's `call_logs` table.
  ///
  /// This is the other half of the feature and the reason the web app's own
  /// version called it "Call Logs & Recordings": the audio only becomes useful
  /// once the call it belongs to exists as a row, and a call row only becomes
  /// useful once it is attached to the lead who was called. The endpoint matches
  /// by the last ten digits of the number, exactly as the client does.
  ///
  /// Never throws: a failure here should not stop the recordings from uploading.
  Future<({int synced, int matched})> _pushCallLogs(
    List<DeviceCallEntry> calls,
    Set<String> phonesWithRecordings,
  ) async {
    if (calls.isEmpty) return (synced: 0, matched: 0);

    final List<Map<String, Object?>> payload = calls.map((
      DeviceCallEntry c,
    ) {
      final String type = switch (c.type) {
        1 => 'INCOMING',
        2 => 'OUTGOING',
        3 => 'MISSED',
        5 || 6 => 'REJECTED',
        7 => 'INCOMING',
        _ => 'OUTGOING',
      };
      final bool connected = c.durationSec > 0;
      final String status = connected
          ? 'CONNECTED'
          : (type == 'MISSED' || type == 'REJECTED' ? 'MISSED' : 'NOT_CONNECTED');
      return <String, Object?>{
        'phoneNumber': c.number ?? '',
        'callType': type,
        'duration': c.durationSec,
        'status': status,
        'startedAt': c.date.toUtc().toIso8601String(),
        'hasRecording': phonesWithRecordings.contains(c.last10),
      };
    }).toList(growable: false);

    try {
      final Map<String, dynamic> res = await _http.postJson(
        '/api/crm/call-logs',
        <String, dynamic>{'callLogs': payload},
      );
      return (
        synced: (res['syncedCount'] as num?)?.toInt() ?? 0,
        matched: (res['matchedLeadsCount'] as num?)?.toInt() ?? 0,
      );
    } on NoboFailure catch (e) {
      debugPrint('call log sync failed: ${e.message}');
      return (synced: 0, matched: 0);
    } catch (e) {
      debugPrint('call log sync failed: $e');
      return (synced: 0, matched: 0);
    }
  }

  // ---------------------------------------------------------------------
  // Upload
  // ---------------------------------------------------------------------

  /// Uploads every match at or above the confidence threshold.
  ///
  /// Returns a receipt for each file. A failure on one file never aborts the
  /// batch: losing the remaining recordings because one was corrupt would be a
  /// worse outcome than a partial sync the user can retry.
  Future<CallRecordingSyncResult> sync({
    required CallRecordingSyncSettings settings,
    List<RecordingMatch>? matches,
    void Function(int done, int total, String fileName)? onProgress,
  }) async {
    if (!CallRecordingsChannel.isSupported) {
      return const CallRecordingSyncResult(
        scanned: 0,
        matched: 0,
        uploaded: 0,
        failed: 0,
        skipped: 0,
        records: <RecordingSyncRecord>[],
        message: 'Call recording sync is only available on Android.',
      );
    }

    final _ScanOutcome scan = await _scan(settings: settings);
    final List<RecordingMatch> candidates = matches ?? scan.matches;

    // Step 1 — the call log itself. Done first so the recording upload below can
    // attach to a call row that already exists, which is what the server's
    // recording endpoint links against when it has a phone number but no
    // explicit call id.
    final Set<String> phonesWithRecordings = <String>{};
    for (final RecordingMatch m in candidates) {
      final String digits = (m.call?.number ?? m.leadPhone ?? '')
          .replaceAll(RegExp(r'[^0-9]'), '');
      final String key = _last10Of(digits);
      if (key.length >= 6) phonesWithRecordings.add(key);
    }
    final ({int synced, int matched}) callLogResult = settings.syncCallLog
        ? await _pushCallLogs(scan.calls, phonesWithRecordings)
        : (synced: 0, matched: 0);

    final Set<String> alreadySynced = await syncedFingerprints();

    final List<RecordingSyncRecord> records = <RecordingSyncRecord>[];
    final List<String> newlySynced = <String>[];
    int uploaded = 0;
    int failed = 0;
    int skipped = 0;

    final List<RecordingMatch> eligible = candidates
        .where(
          (RecordingMatch m) =>
              m.confidence >= settings.minConfidence ||
              (!settings.onlyMatchedLeads &&
                  m.confidence >= settings.minConfidence * 0.5),
        )
        .toList(growable: false);

    if (eligible.isEmpty) {
      await saveSettings(
        settings.copyWith(lastSyncAtMs: DateTime.now().millisecondsSinceEpoch),
      );
      return CallRecordingSyncResult(
        scanned: candidates.length,
        matched: candidates.length,
        uploaded: 0,
        failed: 0,
        skipped: candidates.length,
        records: const <RecordingSyncRecord>[],
        callsSynced: callLogResult.synced,
        leadsMatched: callLogResult.matched,
        message: candidates.isEmpty
            ? (callLogResult.synced > 0
                  ? 'Synced ${callLogResult.synced} call'
                        '${callLogResult.synced == 1 ? '' : 's'} — no recordings '
                        'found on this phone.'
                  : 'No call recordings found for your CRM leads.')
            : 'No recording was confident enough to sync automatically.',
      );
    }

    int done = 0;
    for (final RecordingMatch match in eligible) {
      done++;
      onProgress?.call(done, eligible.length, match.recording.name);

      if (alreadySynced.contains(match.recording.fingerprint)) {
        skipped++;
        records.add(
          RecordingSyncRecord(
            fingerprint: match.recording.fingerprint,
            fileName: match.recording.name,
            leadId: match.leadId,
            leadName: match.leadName,
            status: RecordingSyncStatus.skipped,
            attemptedAtMs: DateTime.now().millisecondsSinceEpoch,
            recordingUrl: null,
            message: 'Already synced earlier.',
          ),
        );
        continue;
      }

      try {
        final String? path = await _resolveLocalPath(match.recording);
        if (path == null) {
          failed++;
          records.add(
            RecordingSyncRecord(
              fingerprint: match.recording.fingerprint,
              fileName: match.recording.name,
              leadId: match.leadId,
              leadName: match.leadName,
              status: RecordingSyncStatus.failed,
              attemptedAtMs: DateTime.now().millisecondsSinceEpoch,
              recordingUrl: null,
              message: 'The recording could not be opened on this device.',
            ),
          );
          continue;
        }

        final Map<String, dynamic> res = await _http.postMultipart(
          '/api/crm/call-recordings',
          fieldName: 'file',
          filePath: path,
          fileName: match.recording.name,
          contentType: _contentTypeFor(match.recording.name),
          fields: <String, String>{
            'leadId': match.leadId,
            if ((match.leadPhone ?? '').isNotEmpty)
              'phoneNumber': match.leadPhone!,
          },
        );

        final String? url = res['recordingUrl'] as String?;
        uploaded++;
        newlySynced.add(match.recording.fingerprint);
        records.add(
          RecordingSyncRecord(
            fingerprint: match.recording.fingerprint,
            fileName: match.recording.name,
            leadId: match.leadId,
            leadName: match.leadName,
            status: RecordingSyncStatus.uploaded,
            attemptedAtMs: DateTime.now().millisecondsSinceEpoch,
            recordingUrl: url,
            message: url == null ? 'Uploaded.' : 'Attached to the lead timeline.',
          ),
        );
      } on NoboFailure catch (e) {
        failed++;
        records.add(
          RecordingSyncRecord(
            fingerprint: match.recording.fingerprint,
            fileName: match.recording.name,
            leadId: match.leadId,
            leadName: match.leadName,
            status: RecordingSyncStatus.failed,
            attemptedAtMs: DateTime.now().millisecondsSinceEpoch,
            recordingUrl: null,
            message: e.message,
          ),
        );
      } catch (e) {
        failed++;
        records.add(
          RecordingSyncRecord(
            fingerprint: match.recording.fingerprint,
            fileName: match.recording.name,
            leadId: match.leadId,
            leadName: match.leadName,
            status: RecordingSyncStatus.failed,
            attemptedAtMs: DateTime.now().millisecondsSinceEpoch,
            recordingUrl: null,
            message: e.toString(),
          ),
        );
      }
    }

    if (newlySynced.isNotEmpty) await _rememberSynced(newlySynced);
    await _appendHistory(records);
    await saveSettings(
      settings.copyWith(lastSyncAtMs: DateTime.now().millisecondsSinceEpoch),
    );

    return CallRecordingSyncResult(
      scanned: candidates.length,
      matched: candidates.length,
      uploaded: uploaded,
      failed: failed,
      skipped: skipped,
      records: records,
      callsSynced: callLogResult.synced,
      leadsMatched: callLogResult.matched,
      message: _summarise(
        uploaded,
        failed,
        skipped,
        callsSynced: callLogResult.synced,
      ),
    );
  }

  static String _summarise(
    int uploaded,
    int failed,
    int skipped, {
    int callsSynced = 0,
  }) {
    if (uploaded == 0 && failed == 0 && skipped > 0) {
      return 'Already up to date — $skipped recording'
          '${skipped == 1 ? '' : 's'} synced earlier.';
    }
    if (uploaded == 0 && failed > 0) {
      return 'Could not upload $failed recording${failed == 1 ? '' : 's'}.';
    }
    final List<String> parts = <String>[
      if (uploaded > 0) '$uploaded recording${uploaded == 1 ? '' : 's'} synced',
      if (callsSynced > 0) '$callsSynced call${callsSynced == 1 ? '' : 's'} logged',
      if (skipped > 0) '$skipped already synced',
      if (failed > 0) '$failed failed',
    ];
    return parts.isEmpty ? 'Nothing new to sync.' : parts.join(' · ');
  }

  /// The last ten digits of a phone number, which is the key both the CRM and
  /// this app match on.
  static String _last10Of(String digits) =>
      digits.length >= 10 ? digits.substring(digits.length - 10) : digits;

  /// Returns a real, readable file path for a recording.
  ///
  /// Disk entries already have one. A MediaStore-only entry is copied into the
  /// app cache first, which is the only way to read it when All-files access was
  /// refused but audio access was granted.
  Future<String?> _resolveLocalPath(DeviceRecording recording) async {
    if (recording.path.isNotEmpty) {
      final File direct = File(recording.path);
      if (await direct.exists()) return direct.path;
    }
    if (recording.isStaged) {
      return _channel.stageContentId(
        contentId: recording.contentId,
        displayName: recording.name,
      );
    }
    return null;
  }

  static String _contentTypeFor(String fileName) {
    final int dot = fileName.lastIndexOf('.');
    final String ext = dot < 0
        ? ''
        : fileName.substring(dot + 1).toLowerCase();
    return switch (ext) {
      'mp3' => 'audio/mpeg',
      'm4a' => 'audio/mp4',
      'aac' => 'audio/aac',
      'wav' => 'audio/wav',
      'amr' => 'audio/amr',
      'ogg' || 'opus' => 'audio/ogg',
      '3gp' => 'audio/3gpp',
      'caf' => 'audio/x-caf',
      'flac' => 'audio/flac',
      'mp4' => 'audio/mp4',
      _ => 'audio/mpeg',
    };
  }
}

/// Internal sortable pairing candidate.
@immutable
class _Candidate {
  const _Candidate({
    required this.recording,
    required this.call,
    required this.lead,
    required this.kind,
    required this.confidence,
    required this.rank,
  });

  final DeviceRecording recording;
  final DeviceCallEntry? call;
  final NoboLead lead;
  final RecordingMatchKind kind;
  final double confidence;

  /// Tie-breaker: the time delta, in seconds. Lower is better.
  final int rank;
}

/// One pass of the device scan, shared by the preview and the sync itself.
@immutable
class _ScanOutcome {
  const _ScanOutcome({
    required this.calls,
    required this.recordings,
    required this.matches,
  });

  final List<DeviceCallEntry> calls;
  final List<DeviceRecording> recordings;
  final List<RecordingMatch> matches;
}
