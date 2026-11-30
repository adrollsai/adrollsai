import 'dart:ui' show Color;

import 'package:flutter/foundation.dart';

import '../../core/utils/json.dart';

/// Which permissions the call-recording feature depends on, as the device sees
/// them right now.
///
/// Three of these are "dangerous" permissions the user grants individually, and
/// the feature degrades at each step rather than refusing to open:
///
///  * no call log → recordings are still found, but the user picks the lead.
///  * no storage access → nothing can be read, so the screen explains the toggle.
///  * no notifications → syncing still works, silently.
@immutable
class CallRecordingPermissions {
  const CallRecordingPermissions({
    required this.callLog,
    required this.allFiles,
    required this.audio,
    required this.notifications,
    required this.sdkInt,
    required this.manufacturer,
    required this.model,
    required this.canRequestAllFiles,
  });

  /// READ_CALL_LOG — lets a recording be tied to the number and duration of the
  /// call that produced it.
  final bool callLog;

  /// MANAGE_EXTERNAL_STORAGE — "All files access", needed to read the OEM
  /// recorder's folder on Android 11+.
  final bool allFiles;

  /// READ_MEDIA_AUDIO — the narrower Android 13+ alternative.
  final bool audio;

  /// POST_NOTIFICATIONS — for the sync-progress notification.
  final bool notifications;

  final int sdkInt;
  final String manufacturer;
  final String model;

  /// False below Android 11, where the toggle does not exist and the legacy
  /// READ_EXTERNAL_STORAGE permission is the whole story.
  final bool canRequestAllFiles;

  /// True when recordings can actually be read from disk one way or the other.
  bool get canReadRecordings => allFiles || audio;

  /// True when a recording can be attributed to a call automatically.
  bool get canAutomatch => callLog && canReadRecordings;

  /// The permission the user should grant next, or null when nothing blocks.
  CallRecordingBlocker? get nextBlocker {
    if (!canReadRecordings) {
      return canRequestAllFiles
          ? CallRecordingBlocker.allFiles
          : CallRecordingBlocker.storage;
    }
    if (!callLog) return CallRecordingBlocker.callLog;
    return null;
  }

  static const CallRecordingPermissions unsupported = CallRecordingPermissions(
    callLog: false,
    allFiles: false,
    audio: false,
    notifications: false,
    sdkInt: 0,
    manufacturer: '',
    model: '',
    canRequestAllFiles: false,
  );

  factory CallRecordingPermissions.fromMap(Map<Object?, Object?> map) {
    return CallRecordingPermissions(
      callLog: map['callLog'] == true,
      allFiles: map['allFiles'] == true,
      audio: map['audio'] == true,
      notifications: map['notifications'] == true,
      sdkInt: (map['sdkInt'] as num?)?.toInt() ?? 0,
      manufacturer: (map['manufacturer'] as String?) ?? '',
      model: (map['model'] as String?) ?? '',
      canRequestAllFiles: map['canRequestAllFiles'] == true,
    );
  }
}

/// The single thing standing between the user and a working sync.
enum CallRecordingBlocker { storage, allFiles, callLog }

/// A folder the device's own recorder might be writing into.
@immutable
class RecordingDirectory {
  const RecordingDirectory({
    required this.path,
    required this.relative,
    required this.exists,
    required this.audioCount,
  });

  final String path;
  final String relative;
  final bool exists;
  final int audioCount;

  factory RecordingDirectory.fromMap(Map<Object?, Object?> map) {
    return RecordingDirectory(
      path: (map['path'] as String?) ?? '',
      relative: (map['relative'] as String?) ?? '',
      exists: map['exists'] == true,
      audioCount: (map['audioCount'] as num?)?.toInt() ?? 0,
    );
  }
}

/// One audio file on the device that might be a call recording.
@immutable
class DeviceRecording {
  const DeviceRecording({
    required this.path,
    required this.name,
    required this.parent,
    required this.sizeBytes,
    required this.modifiedMs,
    required this.source,
    required this.contentId,
  });

  final String path;
  final String name;
  final String parent;
  final int sizeBytes;
  final int modifiedMs;

  /// `disk` when found by walking a folder, `mediastore` when the platform
  /// audio index supplied it.
  final String source;

  /// Non-zero when the file was only reachable through MediaStore and has to be
  /// copied into the app's cache before it can be uploaded.
  final int contentId;

  DateTime get modifiedAt =>
      DateTime.fromMillisecondsSinceEpoch(modifiedMs);

  bool get isStaged => contentId > 0;

  /// A stable identity for "have I already sent this file?".
  ///
  /// Path plus size plus modification time: a recorder that reuses a filename
  /// for the next call produces a different size, and a re-upload of the same
  /// file produces the same key.
  String get fingerprint => '$path|$sizeBytes|$modifiedMs';

  /// The recording's age, in the words the row uses.
  String get ageLabel {
    final Duration age = DateTime.now().difference(modifiedAt);
    if (age.inMinutes < 1) return 'just now';
    if (age.inMinutes < 60) return '${age.inMinutes}m ago';
    if (age.inHours < 24) return '${age.inHours}h ago';
    return '${age.inDays}d ago';
  }

  /// Human file size, rounded the way a file manager does.
  String get sizeLabel {
    if (sizeBytes <= 0) return '—';
    if (sizeBytes < 1024) return '$sizeBytes B';
    if (sizeBytes < 1024 * 1024) {
      return '${(sizeBytes / 1024).toStringAsFixed(0)} KB';
    }
    return '${(sizeBytes / (1024 * 1024)).toStringAsFixed(1)} MB';
  }

  /// A short duration estimate from the file size.
  ///
  /// Only used when the call log has no matching entry: call recorders encode
  /// compressed speech at roughly 1 KB/s, so this is a sanity check rather than
  /// a claim.
  String get estimatedDurationLabel {
    final int seconds = (sizeBytes / 1024).round();
    if (seconds <= 0) return '—';
    if (seconds < 60) return '~${seconds}s';
    return '~${seconds ~/ 60}m ${seconds % 60}s';
  }

  factory DeviceRecording.fromMap(Map<Object?, Object?> map) {
    return DeviceRecording(
      path: (map['path'] as String?) ?? '',
      name: (map['name'] as String?) ?? '',
      parent: (map['parent'] as String?) ?? '',
      sizeBytes: (map['sizeBytes'] as num?)?.toInt() ?? 0,
      modifiedMs: (map['modifiedMs'] as num?)?.toInt() ?? 0,
      source: (map['source'] as String?) ?? 'disk',
      contentId: (map['contentId'] as num?)?.toInt() ?? 0,
    );
  }
}

/// A row from the phone's own call log.
@immutable
class DeviceCallEntry {
  const DeviceCallEntry({
    required this.id,
    required this.number,
    required this.cachedName,
    required this.dateMs,
    required this.durationSec,
    required this.type,
    required this.typeLabel,
  });

  final int id;
  final String? number;
  final String? cachedName;
  final int dateMs;
  final int durationSec;

  /// `CallLog.Calls.TYPE` — 1 incoming, 2 outgoing, 3 missed, 5 rejected,
  /// 6 blocked, 7 answered externally.
  final int type;
  final String typeLabel;

  DateTime get date => DateTime.fromMillisecondsSinceEpoch(dateMs);

  /// When the call ended — the moment the recorder closes its file.
  DateTime get endedAt => date.add(Duration(seconds: durationSec));

  /// Only a call that was actually connected can have produced audio.
  bool get canHaveRecording =>
      (type == 1 || type == 2 || type == 7) && durationSec > 0;

  /// Last ten digits, which is what the CRM matches on.
  String get last10 {
    final String digits = (number ?? '').replaceAll(RegExp(r'[^0-9]'), '');
    return digits.length >= 10 ? digits.substring(digits.length - 10) : digits;
  }

  String get durationLabel {
    if (durationSec < 60) return '${durationSec}s';
    return '${durationSec ~/ 60}m ${durationSec % 60}s';
  }

  factory DeviceCallEntry.fromMap(Map<Object?, Object?> map) {
    return DeviceCallEntry(
      id: (map['id'] as num?)?.toInt() ?? 0,
      number: map['number'] as String?,
      cachedName: map['cachedName'] as String?,
      dateMs: (map['dateMs'] as num?)?.toInt() ?? 0,
      durationSec: (map['durationSec'] as num?)?.toInt() ?? 0,
      type: (map['type'] as num?)?.toInt() ?? 0,
      typeLabel: (map['typeLabel'] as String?) ?? 'other',
    );
  }
}

/// How a recording was tied to a CRM lead.
enum RecordingMatchKind {
  /// The call log entry's number belongs to a lead, and the recording's
  /// timestamp lines up with that call.
  phoneAndTime,

  /// No call log entry, but a lead's number appears in the recording's
  /// filename — several recorders name the file after the contact.
  filename,
}

/// A recording that has been tied to a call and, through it, to a lead.
@immutable
class RecordingMatch {
  const RecordingMatch({
    required this.recording,
    required this.call,
    required this.leadId,
    required this.leadName,
    required this.leadPhone,
    required this.kind,
    required this.confidence,
  });

  final DeviceRecording recording;
  final DeviceCallEntry? call;
  final String leadId;
  final String leadName;
  final String? leadPhone;
  final RecordingMatchKind kind;

  /// 0–1. The Sync screen shows anything at or above the user's threshold and
  /// keeps the rest for manual review.
  final double confidence;

  String get confidenceLabel => '${(confidence * 100).round()}%';
}

/// Outcome of one upload, kept on the device so the screen can show what
/// happened without another round-trip.
enum RecordingSyncStatus { uploaded, failed, skipped }

@immutable
class RecordingSyncRecord {
  const RecordingSyncRecord({
    required this.fingerprint,
    required this.fileName,
    required this.leadId,
    required this.leadName,
    required this.status,
    required this.attemptedAtMs,
    required this.recordingUrl,
    required this.message,
  });

  final String fingerprint;
  final String fileName;
  final String? leadId;
  final String? leadName;
  final RecordingSyncStatus status;
  final int attemptedAtMs;
  final String? recordingUrl;
  final String? message;

  DateTime get attemptedAt =>
      DateTime.fromMillisecondsSinceEpoch(attemptedAtMs);

  Color get tone => switch (status) {
    RecordingSyncStatus.uploaded => const Color(0xFF059669),
    RecordingSyncStatus.failed => const Color(0xFFDC2626),
    RecordingSyncStatus.skipped => const Color(0xFF64748B),
  };

  String get statusLabel => switch (status) {
    RecordingSyncStatus.uploaded => 'Synced',
    RecordingSyncStatus.failed => 'Failed',
    RecordingSyncStatus.skipped => 'Skipped',
  };

  Map<String, Object?> toJson() => <String, Object?>{
    'fingerprint': fingerprint,
    'fileName': fileName,
    'leadId': leadId,
    'leadName': leadName,
    'status': status.name,
    'attemptedAtMs': attemptedAtMs,
    'recordingUrl': recordingUrl,
    'message': message,
  };

  factory RecordingSyncRecord.fromJson(Map<String, dynamic> json) {
    final String raw = jStrOr(json['status'], 'skipped');
    return RecordingSyncRecord(
      fingerprint: jStrOr(json['fingerprint']),
      fileName: jStrOr(json['fileName'], 'recording'),
      leadId: jStr(json['leadId']),
      leadName: jStr(json['leadName']),
      status: RecordingSyncStatus.values.firstWhere(
        (RecordingSyncStatus s) => s.name == raw,
        orElse: () => RecordingSyncStatus.skipped,
      ),
      attemptedAtMs: jInt(json['attemptedAtMs']),
      recordingUrl: jStr(json['recordingUrl']),
      message: jStr(json['message']),
    );
  }
}
