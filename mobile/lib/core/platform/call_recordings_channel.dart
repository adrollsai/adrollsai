import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';

import '../../data/models/call_recording.dart';

/// Bridge to the one piece of this app that has to be written in Kotlin:
/// reading the phone's call log and the OEM recorder's output.
///
/// Everything is best-effort and non-throwing. A denied permission, a phone with
/// no recorder, or a platform that is not Android all resolve to "no recordings"
/// rather than an exception, because the screen that calls this must still
/// render and still be able to explain itself.
class CallRecordingsChannel {
  CallRecordingsChannel({MethodChannel? channel})
    : _channel = channel ?? const MethodChannel(_channelName);

  static const String _channelName = 'nobogent/call_recordings';

  final MethodChannel _channel;

  /// The feature only exists on Android. Every other platform — including the
  /// Windows and web builds used to review the interface — gets an empty,
  /// clearly-unsupported answer.
  static bool get isSupported =>
      !kIsWeb && defaultTargetPlatform == TargetPlatform.android;

  Future<CallRecordingPermissions> status() async {
    if (!isSupported) return CallRecordingPermissions.unsupported;
    try {
      final Map<Object?, Object?>? raw = await _channel
          .invokeMapMethod<Object?, Object?>('status');
      if (raw == null) return CallRecordingPermissions.unsupported;
      return CallRecordingPermissions.fromMap(raw);
    } on PlatformException catch (e) {
      debugPrint('call_recordings status failed: ${e.message}');
      return CallRecordingPermissions.unsupported;
    } on MissingPluginException {
      return CallRecordingPermissions.unsupported;
    }
  }

  /// Shows the system permission dialogue for whatever is still missing and
  /// returns the state afterwards.
  ///
  /// "All files access" is deliberately not part of this call: it has no
  /// dialogue and can only be granted in Settings — see [openAllFilesSettings].
  Future<CallRecordingPermissions> requestPermissions() async {
    if (!isSupported) return CallRecordingPermissions.unsupported;
    try {
      final Map<Object?, Object?>? raw = await _channel
          .invokeMapMethod<Object?, Object?>('requestPermissions');
      if (raw == null) return CallRecordingPermissions.unsupported;
      return CallRecordingPermissions.fromMap(raw);
    } on PlatformException catch (e) {
      debugPrint('call_recordings request failed: ${e.message}');
      return status();
    } on MissingPluginException {
      return CallRecordingPermissions.unsupported;
    }
  }

  /// Deep-links to the per-app "All files access" toggle.
  Future<bool> openAllFilesSettings() async {
    if (!isSupported) return false;
    try {
      return await _channel.invokeMethod<bool>('openAllFilesSettings') ?? false;
    } on PlatformException {
      return false;
    } on MissingPluginException {
      return false;
    }
  }

  Future<bool> openNotificationSettings() async {
    if (!isSupported) return false;
    try {
      return await _channel.invokeMethod<bool>('openNotificationSettings') ??
          false;
    } on PlatformException {
      return false;
    } on MissingPluginException {
      return false;
    }
  }

  /// The OEM recorder folders this phone actually has.
  Future<List<RecordingDirectory>> directories() async {
    if (!isSupported) return const <RecordingDirectory>[];
    try {
      final List<Object?>? raw = await _channel.invokeListMethod<Object?>(
        'recordingDirectories',
      );
      if (raw == null) return const <RecordingDirectory>[];
      return raw
          .whereType<Map<Object?, Object?>>()
          .map(RecordingDirectory.fromMap)
          .toList(growable: false);
    } on PlatformException catch (e) {
      debugPrint('call_recordings directories failed: ${e.message}');
      return const <RecordingDirectory>[];
    } on MissingPluginException {
      return const <RecordingDirectory>[];
    }
  }

  /// Every candidate recording file modified at or after [since].
  ///
  /// [extraDirs] are folders the user added by hand, which is the escape hatch
  /// for a recorder whose path is not in the built-in list.
  Future<List<DeviceRecording>> scanRecordings({
    required DateTime since,
    List<String> extraDirs = const <String>[],
    int maxFiles = 400,
  }) async {
    if (!isSupported) return const <DeviceRecording>[];
    try {
      final List<Object?>? raw = await _channel.invokeListMethod<Object?>(
        'scanRecordings',
        <String, Object?>{
          'sinceMs': since.millisecondsSinceEpoch,
          'extraDirs': extraDirs,
          'maxFiles': maxFiles,
        },
      );
      if (raw == null) return const <DeviceRecording>[];
      return raw
          .whereType<Map<Object?, Object?>>()
          .map(DeviceRecording.fromMap)
          .where((DeviceRecording r) => r.path.isNotEmpty)
          .toList(growable: false);
    } on PlatformException catch (e) {
      debugPrint('call_recordings scan failed: ${e.message}');
      return const <DeviceRecording>[];
    } on MissingPluginException {
      return const <DeviceRecording>[];
    }
  }

  /// The phone's call log since [since], newest first.
  Future<List<DeviceCallEntry>> callLog({
    required DateTime since,
    int limit = 400,
  }) async {
    if (!isSupported) return const <DeviceCallEntry>[];
    try {
      final List<Object?>? raw = await _channel.invokeListMethod<Object?>(
        'callLogSince',
        <String, Object?>{
          'sinceMs': since.millisecondsSinceEpoch,
          'limit': limit,
        },
      );
      if (raw == null) return const <DeviceCallEntry>[];
      return raw
          .whereType<Map<Object?, Object?>>()
          .map(DeviceCallEntry.fromMap)
          .where((DeviceCallEntry e) => (e.number ?? '').isNotEmpty)
          .toList(growable: false);
    } on PlatformException catch (e) {
      debugPrint('call_recordings call log failed: ${e.message}');
      return const <DeviceCallEntry>[];
    } on MissingPluginException {
      return const <DeviceCallEntry>[];
    }
  }

  /// Copies a MediaStore-only entry into the app cache and returns its path.
  ///
  /// Returns null when the entry cannot be read, which the caller treats as
  /// "skip this file" rather than an error.
  Future<String?> stageContentId({
    required int contentId,
    required String displayName,
  }) async {
    if (!isSupported || contentId <= 0) return null;
    try {
      return await _channel.invokeMethod<String>('stageContentId', <String, Object?>{
        'contentId': contentId,
        'displayName': displayName,
      });
    } on PlatformException catch (e) {
      debugPrint('call_recordings stage failed: ${e.message}');
      return null;
    } on MissingPluginException {
      return null;
    }
  }
}
