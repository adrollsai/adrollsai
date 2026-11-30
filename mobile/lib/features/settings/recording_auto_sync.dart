import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/providers.dart';
import '../../data/repositories/call_recording_repository.dart';

/// Runs the call-recording sync on its own schedule.
///
/// The web app has a `CallTrackingListener` component that fires
/// `syncAndroidCallLogs()` on mount and relies on the browser being open. A
/// native app can do better and worse at the same time: better because it is
/// genuinely resident, worse because a phone will kill a background task without
/// warning. So the rule here is "on foreground, if due" — the moment the owner
/// actually opens the app.
///
/// Nothing in here asks for a permission, and nothing runs unless the user has
/// switched the feature on: [CallRecordingSyncSettings.enabled] and
/// [CallRecordingSyncSettings.autoSync] both have to be true, and the frequency
/// has to have elapsed.
class RecordingAutoSync extends ConsumerStatefulWidget {
  const RecordingAutoSync({required this.child, super.key});

  final Widget child;

  @override
  ConsumerState<RecordingAutoSync> createState() => _RecordingAutoSyncState();
}

class _RecordingAutoSyncState extends ConsumerState<RecordingAutoSync>
    with WidgetsBindingObserver {
  bool _running = false;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    // Wait for the first frame so the shell is painted before any work starts.
    WidgetsBinding.instance.addPostFrameCallback((_) {
      unawaited(_maybeSync());
    });
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) unawaited(_maybeSync());
  }

  Future<void> _maybeSync() async {
    if (_running) return;

    // Demo builds have no backend and no tenant; never touch the device.
    if (ref.read(demoModeProvider)) return;

    final CallRecordingRepository repo = ref.read(
      callRecordingRepositoryProvider,
    );
    if (!repo.isSupported) return;

    final CallRecordingSyncSettings settings =
        await ref.read(callRecordingSettingsProvider.future);
    if (!settings.autoSyncDue) return;

    // Reading calls needs the permission that was already granted, but a phone
    // that has revoked it since must not produce an error banner on launch.
    _running = true;
    try {
      await repo.sync(settings: settings);
      ref.invalidate(recordingSyncHistoryProvider);
      ref.invalidate(recordingPreviewProvider);
    } catch (e) {
      // A background sync is never allowed to surface a failure to the owner;
      // the settings screen shows the receipts and the reasons.
      debugPrint('auto call-recording sync skipped: $e');
    } finally {
      _running = false;
    }
  }

  @override
  Widget build(BuildContext context) => widget.child;
}
