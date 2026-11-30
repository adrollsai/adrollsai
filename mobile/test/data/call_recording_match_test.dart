import 'package:flutter_test/flutter_test.dart';
import 'package:nobogent_mobile/data/models/call_recording.dart';
import 'package:nobogent_mobile/data/models/lead.dart';
import 'package:nobogent_mobile/data/repositories/call_recording_repository.dart';

/// The matching engine decides which lead a stranger's audio belongs to, so it
/// is the one part of this feature that has to be provably right.
///
/// `CallRecordingRepository.match` is deliberately pure: no device, no network,
/// no settings store. That is what makes these tests possible without an Android
/// phone attached, and it is also why the matching lives in Dart rather than in
/// the Kotlin bridge.
void main() {
  final DateTime base = DateTime(2026, 3, 14, 10, 0, 0);

  NoboLead lead({
    required String id,
    required String name,
    required String phone,
  }) {
    return NoboLead(
      id: id,
      name: name,
      phone: phone,
      email: null,
      stage: LeadStages.contacted,
      source: null,
      notes: null,
      createdAt: base,
      nextFollowup: null,
      projectId: null,
      value: null,
      budget: null,
      priorityStatus: null,
      voiceCallStatus: null,
      voiceCallSummary: null,
      assignedTo: null,
      lastCallAt: null,
      lastCallStatus: null,
      dnpCount: 0,
    );
  }

  DeviceCallEntry call({
    required int id,
    required String number,
    required DateTime startedAt,
    required int durationSec,
    int type = 2,
  }) {
    return DeviceCallEntry(
      id: id,
      number: number,
      cachedName: null,
      dateMs: startedAt.millisecondsSinceEpoch,
      durationSec: durationSec,
      type: type,
      typeLabel: type == 2 ? 'outgoing' : 'incoming',
    );
  }

  DeviceRecording recording({
    required String name,
    required DateTime modifiedAt,
    int sizeBytes = 60 * 1024,
  }) {
    return DeviceRecording(
      path: '/storage/emulated/0/Recordings/Call/$name',
      name: name,
      parent: '/storage/emulated/0/Recordings/Call',
      sizeBytes: sizeBytes,
      modifiedMs: modifiedAt.millisecondsSinceEpoch,
      source: 'disk',
      contentId: 0,
    );
  }

  const CallRecordingSyncSettings defaults = CallRecordingSyncSettings(
    enabled: true,
  );

  group('matching a recording to a lead', () {
    test('matches by phone and by the end of the call', () {
      final DeviceCallEntry theCall = call(
        id: 1,
        number: '+91 90000 00001',
        startedAt: base,
        durationSec: 60,
      );
      // Recorders that stamp on close write the file at the moment the call
      // ended, i.e. start + duration.
      final DeviceRecording rec = recording(
        name: 'Call_9000000001.m4a',
        modifiedAt: base.add(const Duration(seconds: 60)),
      );

      final List<RecordingMatch> matches = CallRecordingRepository.match(
        recordings: <DeviceRecording>[rec],
        calls: <DeviceCallEntry>[theCall],
        leads: <NoboLead>[
          lead(id: 'L1', name: 'Asha', phone: '+919000000001'),
        ],
        settings: defaults,
      );

      expect(matches, hasLength(1));
      expect(matches.single.leadId, 'L1');
      expect(matches.single.kind, RecordingMatchKind.phoneAndTime);
      expect(matches.single.confidence, greaterThan(0.9));
    });

    test('matches when the recorder stamps at the start of the call', () {
      final DeviceCallEntry theCall = call(
        id: 1,
        number: '9000000001',
        startedAt: base,
        durationSec: 300,
      );
      // MIUI writes the file when the recording begins, not when it ends — 5
      // minutes away from the end the call. Scoring only against `endedAt`
      // would miss this entirely.
      final DeviceRecording rec = recording(
        name: 'MIUI_call.m4a',
        modifiedAt: base,
      );

      final List<RecordingMatch> matches = CallRecordingRepository.match(
        recordings: <DeviceRecording>[rec],
        calls: <DeviceCallEntry>[theCall],
        leads: <NoboLead>[
          lead(id: 'L1', name: 'Asha', phone: '9000000001'),
        ],
        settings: defaults,
      );

      expect(matches, hasLength(1));
      expect(matches.single.leadId, 'L1');
    });

    test('refuses a recording outside the tolerance window', () {
      final DeviceCallEntry theCall = call(
        id: 1,
        number: '9000000001',
        startedAt: base,
        durationSec: 30,
      );
      final DeviceRecording rec = recording(
        name: 'unrelated.m4a',
        // Nine minutes after a thirty-second call: nothing about this lines up.
        modifiedAt: base.add(const Duration(minutes: 9)),
      );

      final List<RecordingMatch> matches = CallRecordingRepository.match(
        recordings: <DeviceRecording>[rec],
        calls: <DeviceCallEntry>[theCall],
        leads: <NoboLead>[
          lead(id: 'L1', name: 'Asha', phone: '9000000001'),
        ],
        settings: defaults,
      );

      expect(matches, isEmpty);
    });

    test('ignores calls that never connected', () {
      // A missed call leaves no audio, so it must never claim a recording.
      final DeviceCallEntry missed = call(
        id: 1,
        number: '9000000001',
        startedAt: base,
        durationSec: 0,
        type: 3,
      );
      final DeviceRecording rec = recording(
        name: 'something.m4a',
        modifiedAt: base,
      );

      final List<RecordingMatch> matches = CallRecordingRepository.match(
        recordings: <DeviceRecording>[rec],
        calls: <DeviceCallEntry>[missed],
        leads: <NoboLead>[
          lead(id: 'L1', name: 'Asha', phone: '9000000001'),
        ],
        settings: defaults,
      );

      // The filename has no digits that match a lead either, so nothing sticks.
      expect(matches, isEmpty);
    });

    test('never matches a number that is not a lead', () {
      final DeviceCallEntry theCall = call(
        id: 1,
        number: '9111111111',
        startedAt: base,
        durationSec: 60,
      );
      final DeviceRecording rec = recording(
        name: 'stranger.m4a',
        modifiedAt: base.add(const Duration(seconds: 60)),
      );

      final List<RecordingMatch> matches = CallRecordingRepository.match(
        recordings: <DeviceRecording>[rec],
        calls: <DeviceCallEntry>[theCall],
        leads: <NoboLead>[
          lead(id: 'L1', name: 'Asha', phone: '9000000001'),
        ],
        settings: defaults,
      );

      expect(matches, isEmpty);
    });

    test('falls back to the filename when the call log is unavailable', () {
      // No call log at all — the user granted recording access but declined the
      // call log. Several recorders name the file after the number, which is
      // enough to attach it, at a visibly lower confidence.
      final DeviceRecording rec = recording(
        name: 'Call_+919000000001_20260314_100500.m4a',
        modifiedAt: base,
      );

      final List<RecordingMatch> matches = CallRecordingRepository.match(
        recordings: <DeviceRecording>[rec],
        calls: const <DeviceCallEntry>[],
        leads: <NoboLead>[
          lead(id: 'L1', name: 'Asha', phone: '+919000000001'),
        ],
        settings: defaults,
      );

      expect(matches, hasLength(1));
      expect(matches.single.kind, RecordingMatchKind.filename);
      expect(matches.single.confidence, lessThan(0.6));
    });

    test('claims each recording only once across two similar calls', () {
      final DeviceCallEntry first = call(
        id: 1,
        number: '9000000001',
        startedAt: base,
        durationSec: 60,
      );
      final DeviceCallEntry second = call(
        id: 2,
        number: '9000000001',
        startedAt: base.add(const Duration(minutes: 1)),
        durationSec: 60,
      );
      final DeviceRecording only = recording(
        name: 'one.m4a',
        modifiedAt: base.add(const Duration(seconds: 60)),
      );

      final List<RecordingMatch> matches = CallRecordingRepository.match(
        recordings: <DeviceRecording>[only],
        calls: <DeviceCallEntry>[first, second],
        leads: <NoboLead>[
          lead(id: 'L1', name: 'Asha', phone: '9000000001'),
        ],
        settings: defaults,
      );

      expect(matches, hasLength(1), reason: 'one file cannot be two calls');
      expect(matches.single.call!.id, 1, reason: 'the closer call wins');
    });

    test('assigns the closest recording when two compete for one call', () {
      final DeviceCallEntry theCall = call(
        id: 1,
        number: '9000000001',
        startedAt: base,
        durationSec: 60,
      );
      final DeviceRecording near = recording(
        name: 'near.m4a',
        modifiedAt: base.add(const Duration(seconds: 58)),
      );
      final DeviceRecording far = recording(
        name: 'far.m4a',
        modifiedAt: base.add(const Duration(seconds: 120)),
      );

      final List<RecordingMatch> matches = CallRecordingRepository.match(
        recordings: <DeviceRecording>[far, near],
        calls: <DeviceCallEntry>[theCall],
        leads: <NoboLead>[
          lead(id: 'L1', name: 'Asha', phone: '9000000001'),
        ],
        settings: defaults,
      );

      expect(matches, hasLength(1));
      expect(matches.single.recording.name, 'near.m4a');
    });

    test('matches the last ten digits regardless of country code', () {
      final DeviceCallEntry theCall = call(
        id: 1,
        number: '09000000001',
        startedAt: base,
        durationSec: 60,
      );
      final DeviceRecording rec = recording(
        name: 'x.m4a',
        modifiedAt: base.add(const Duration(seconds: 60)),
      );

      final List<RecordingMatch> matches = CallRecordingRepository.match(
        recordings: <DeviceRecording>[rec],
        calls: <DeviceCallEntry>[theCall],
        leads: <NoboLead>[
          lead(id: 'L1', name: 'Asha', phone: '+91 90000 00001'),
        ],
        settings: defaults,
      );

      expect(matches, hasLength(1));
      expect(matches.single.leadId, 'L1');
    });
  });

  group('settings', () {
    test('are off by default, so nothing is read until the user opts in', () {
      const CallRecordingSyncSettings fresh = CallRecordingSyncSettings();
      expect(fresh.enabled, isFalse);
      expect(fresh.onlyMatchedLeads, isTrue);
    });

    test('round-trip through JSON, keeping the frequency', () {
      const CallRecordingSyncSettings original = CallRecordingSyncSettings(
        enabled: true,
        frequency: CallRecordingSyncFrequency.every30m,
        toleranceSeconds: 600,
        extraDirs: <String>['/storage/emulated/0/MyRecorder'],
        minConfidence: 0.8,
      );
      final CallRecordingSyncSettings copy = CallRecordingSyncSettings.fromJson(
        Map<String, dynamic>.from(original.toJson()),
      );

      expect(copy.enabled, isTrue);
      expect(copy.frequency, CallRecordingSyncFrequency.every30m);
      expect(copy.toleranceSeconds, 600);
      expect(copy.extraDirs, <String>['/storage/emulated/0/MyRecorder']);
      expect(copy.minConfidence, 0.8);
    });

    test('auto sync is not due while the feature is off', () {
      const CallRecordingSyncSettings off = CallRecordingSyncSettings(
        frequency: CallRecordingSyncFrequency.realtime,
      );
      expect(off.autoSyncDue, isFalse);
    });

    test('auto sync is due immediately on a first run', () {
      const CallRecordingSyncSettings enabled = CallRecordingSyncSettings(
        enabled: true,
        frequency: CallRecordingSyncFrequency.every15m,
      );
      expect(enabled.autoSyncDue, isTrue);
    });

    test('manual frequency never runs by itself', () {
      final CallRecordingSyncSettings manual = CallRecordingSyncSettings(
        enabled: true,
        frequency: CallRecordingSyncFrequency.manual,
        lastSyncAtMs: DateTime(2020).millisecondsSinceEpoch,
      );
      expect(manual.autoSyncDue, isFalse);
    });
  });

  group('device recording', () {
    test('fingerprint changes when the file is overwritten', () {
      final DeviceRecording a = recording(
        name: 'call.m4a',
        modifiedAt: base,
        sizeBytes: 1024,
      );
      final DeviceRecording b = recording(
        name: 'call.m4a',
        modifiedAt: base.add(const Duration(minutes: 1)),
        sizeBytes: 2048,
      );
      expect(a.fingerprint, isNot(b.fingerprint));
    });

    test('fingerprint is stable for the same file', () {
      final DeviceRecording a = recording(name: 'call.m4a', modifiedAt: base);
      final DeviceRecording b = recording(name: 'call.m4a', modifiedAt: base);
      expect(a.fingerprint, b.fingerprint);
    });
  });
}
