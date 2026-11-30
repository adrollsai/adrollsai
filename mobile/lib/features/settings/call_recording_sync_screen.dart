import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../core/design/nobo_colors.dart';
import '../../core/design/nobo_metrics.dart';
import '../../core/design/nobo_type.dart';
import '../../core/platform/nobo_platform.dart';
import '../../core/providers.dart';
import '../../core/ui/adaptive.dart';
import '../../core/ui/controls.dart';
import '../../core/ui/feedback.dart';
import '../../core/ui/surfaces.dart';
import '../../data/models/call_recording.dart';
import '../../data/repositories/call_recording_repository.dart';

/// CALL RECORDING SYNC — its own settings page, reached from the profile.
///
/// The premise is unusual enough that the screen has to state it plainly: most
/// phones sold in India ship a call recorder in the dialler, and those recorders
/// write each call to a file. Android forbids a third-party app from recording a
/// call itself, so this feature does not record anything — it reads what the
/// phone already recorded, works out which CRM lead that call belongs to, and
/// attaches the audio to that lead's timeline.
///
/// Because that involves two sensitive permissions and uploading audio, the page
/// is built to be readable before it is built to be compact: what it needs, why,
/// what it found, and exactly what would be sent — all before a send button.
class CallRecordingSyncScreen extends ConsumerStatefulWidget {
  const CallRecordingSyncScreen({super.key});

  @override
  ConsumerState<CallRecordingSyncScreen> createState() =>
      _CallRecordingSyncScreenState();
}

class _CallRecordingSyncScreenState
    extends ConsumerState<CallRecordingSyncScreen>
    with WidgetsBindingObserver {
  bool _syncing = false;
  bool _requestingPermissions = false;
  int _done = 0;
  int _total = 0;
  String _currentFile = '';
  CallRecordingSyncResult? _result;

  final TextEditingController _folderController = TextEditingController();

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _folderController.dispose();
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    // "All files access" can only be granted in Settings, so coming back to the
    // app is the moment a denied permission may have become a granted one.
    if (state == AppLifecycleState.resumed) {
      ref.invalidate(callRecordingPermissionsProvider);
      ref.invalidate(recordingDirectoriesProvider);
      ref.invalidate(recordingPreviewProvider);
    }
  }

  CallRecordingRepository get _repo =>
      ref.read(callRecordingRepositoryProvider);

  CallRecordingSyncSettings get _settings =>
      ref.read(callRecordingSettingsProvider).value ??
      const CallRecordingSyncSettings();

  Future<void> _patch(
    CallRecordingSyncSettings Function(CallRecordingSyncSettings current) change,
  ) async {
    await ref.read(callRecordingSettingsProvider.notifier).patch(change);
    ref.invalidate(recordingDirectoriesProvider);
    ref.invalidate(recordingPreviewProvider);
  }

  Future<void> _requestPermissions() async {
    setState(() => _requestingPermissions = true);
    try {
      await _repo.requestPermissions();
    } finally {
      if (mounted) {
        setState(() => _requestingPermissions = false);
        ref.invalidate(callRecordingPermissionsProvider);
        ref.invalidate(recordingDirectoriesProvider);
        ref.invalidate(recordingPreviewProvider);
      }
    }
  }

  Future<void> _openAllFilesSettings() async {
    final bool opened = await _repo.channel.openAllFilesSettings();
    if (!mounted) return;
    if (!opened) {
      _snack(
        'This phone does not expose the All files access screen. Grant storage '
        'access from Android Settings → Apps → Nobogent → Permissions.',
      );
    }
  }

  Future<void> _runSync({List<RecordingMatch>? matches}) async {
    if (_syncing) return;
    final CallRecordingSyncSettings settings = _settings;
    setState(() {
      _syncing = true;
      _done = 0;
      _total = 0;
      _currentFile = '';
      _result = null;
    });
    try {
      final CallRecordingSyncResult result = await _repo.sync(
        settings: settings,
        matches: matches,
        onProgress: (int done, int total, String fileName) {
          if (!mounted) return;
          setState(() {
            _done = done;
            _total = total;
            _currentFile = fileName;
          });
        },
      );
      if (!mounted) return;
      setState(() => _result = result);
      ref.invalidate(recordingSyncHistoryProvider);
      ref.invalidate(recordingPreviewProvider);
      ref.invalidate(accountProvider);
      _snack(result.message);
    } finally {
      if (mounted) setState(() => _syncing = false);
    }
  }

  void _snack(String message) {
    if (!mounted) return;
    final NoboColors c = context.nobo;
    ScaffoldMessenger.of(context)
      ..hideCurrentSnackBar()
      ..showSnackBar(
        SnackBar(
          content: Text(
            message,
            style: NoboType.caption.copyWith(color: c.inkInverse),
          ),
          behavior: SnackBarBehavior.floating,
          backgroundColor: c.navy,
          duration: const Duration(seconds: 4),
        ),
      );
  }

  Future<void> _addFolder() async {
    _folderController.clear();
    final String? added = await showDialog<String>(
      context: context,
      builder: (BuildContext ctx) {
        final NoboColors c = ctx.nobo;
        return AlertDialog(
          title: Text('Add a recording folder', style: NoboType.subtitle),
          content: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Text(
                'Paste the full path your phone saves call recordings to. '
                'Your recorder\'s settings usually show it.',
                style: NoboType.caption.copyWith(color: c.inkSecondary),
              ),
              const SizedBox(height: NoboSpace.md),
              NoboTextField(
                controller: _folderController,
                hint: '/storage/emulated/0/Recordings/Call',
                autofocus: true,
              ),
            ],
          ),
          actions: <Widget>[
            TextButton(
              onPressed: () => Navigator.of(ctx).pop(),
              child: Text(
                'Cancel',
                style: NoboType.label.copyWith(color: c.inkSecondary),
              ),
            ),
            TextButton(
              onPressed: () {
                final String value = _folderController.text.trim();
                Navigator.of(ctx).pop(value.isEmpty ? null : value);
              },
              child: Text(
                'Add',
                style: NoboType.label.copyWith(color: c.primary),
              ),
            ),
          ],
        );
      },
    );

    if (added == null || added.isEmpty) return;
    final List<String> next = <String>[..._settings.extraDirs, added];
    await _patch(
      (CallRecordingSyncSettings s) =>
          s.copyWith(extraDirs: next.toSet().toList(growable: false)),
    );
    _snack('Folder added. Scanning it now.');
  }

  Future<void> _removeFolder(String path) async {
    final List<String> next = _settings.extraDirs
        .where((String p) => p != path)
        .toList(growable: false);
    await _patch(
      (CallRecordingSyncSettings s) => s.copyWith(extraDirs: next),
    );
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final CallRecordingSyncSettings settings = ref
        .watch(callRecordingSettingsProvider)
        .value ?? const CallRecordingSyncSettings();
    final AsyncValue<CallRecordingPermissions> permsAsync = ref.watch(
      callRecordingPermissionsProvider,
    );
    final CallRecordingPermissions perms =
        permsAsync.value ?? CallRecordingPermissions.unsupported;

    return Scaffold(
      backgroundColor: c.canvas,
      appBar: AppBar(
        leading: IconButton(
          icon: Icon(
            NoboPlatform.isIOS
                ? Icons.arrow_back_ios_new_rounded
                : Icons.arrow_back_rounded,
            size: 20,
          ),
          onPressed: () => context.pop(),
        ),
        title: Text(
          'Call Recording Sync',
          style: NoboType.bodyStrong.copyWith(color: c.ink),
        ),
      ),
      body: ListView(
        padding: const EdgeInsets.fromLTRB(
          NoboSpace.gutter,
          0,
          NoboSpace.gutter,
          NoboSpace.giant,
        ),
        children: <Widget>[
          if (!_repo.isSupported)
            const _UnsupportedCard()
          else ...<Widget>[
            _heroCard(c, settings, perms),

            if (settings.enabled) ...<Widget>[
              const NoboSectionHeader(title: 'What this needs'),
              _permissionsCard(c, perms),

              const NoboSectionHeader(title: 'Where to look'),
              _foldersCard(c),

              const NoboSectionHeader(title: 'How to match a call to a lead'),
              _rulesCard(c, settings),

              const NoboSectionHeader(title: 'Sync'),
              _syncCard(c, settings, perms),

              const NoboSectionHeader(title: 'Ready to sync'),
              _previewSection(c, settings, perms),

              const NoboSectionHeader(title: 'Recent syncs'),
              _historySection(c),
            ],

            const SizedBox(height: NoboSpace.xl),
            _howItWorks(c),
          ],
        ],
      ),
    );
  }

  // ---------------------------------------------------------------------
  // Hero
  // ---------------------------------------------------------------------

  Widget _heroCard(
    NoboColors c,
    CallRecordingSyncSettings settings,
    CallRecordingPermissions perms,
  ) {
    final (_IconTone tone, String status) = switch ((
      settings.enabled,
      perms.canAutomatch,
    )) {
      (false, _) => (_IconTone.idle, 'Off'),
      (true, true) => (_IconTone.good, 'On · matched to leads'),
      (true, false) => (_IconTone.warn, 'On · needs a permission'),
    };

    return NoboCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Container(
                width: 44,
                height: 44,
                decoration: BoxDecoration(
                  color: tone.bg(c),
                  borderRadius: BorderRadius.circular(NoboRadius.md),
                ),
                child: Icon(
                  Icons.mic_rounded,
                  size: 21,
                  color: tone.fg(c),
                ),
              ),
              const SizedBox(width: NoboSpace.md),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Text(
                      'Attach call recordings to leads',
                      style: NoboType.subtitle.copyWith(color: c.ink),
                    ),
                    const SizedBox(height: 3),
                    Text(
                      'When your phone records a call, the audio is uploaded '
                      'and added to that lead\'s timeline in the CRM.',
                      style: NoboType.caption.copyWith(
                        color: c.inkSecondary,
                        height: 1.45,
                      ),
                    ),
                  ],
                ),
              ),
              const SizedBox(width: NoboSpace.sm),
              Switch.adaptive(
                value: settings.enabled,
                onChanged: (bool value) async {
                  if (value && !perms.canReadRecordings) {
                    final bool go = await showNoboConfirm(
                      context: context,
                      title: 'Turn on call recording sync?',
                      message:
                          'Nobogent will read the call recordings your phone\'s '
                          'own recorder wrote, match each one to a CRM lead, and '
                          'upload the audio to that lead. Nothing is recorded by '
                          'the app itself, and nothing is uploaded until you '
                          'grant access and press Sync.',
                      confirmLabel: 'Turn on',
                    );
                    if (!go) return;
                  }
                  await _patch(
                    (CallRecordingSyncSettings s) =>
                        s.copyWith(enabled: value),
                  );
                },
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.md),
          Wrap(
            spacing: 6,
            runSpacing: 6,
            children: <Widget>[
              NoboPill(
                label: status,
                dense: true,
                tone: switch (tone) {
                  _IconTone.good => NoboPillTone.positive,
                  _IconTone.warn => NoboPillTone.caution,
                  _IconTone.idle => NoboPillTone.neutral,
                },
              ),
              if (settings.lastSyncAt != null)
                NoboPill(
                  label: 'Last sync ${_relativeTime(settings.lastSyncAt!)}',
                  dense: true,
                  tone: NoboPillTone.neutral,
                ),
              if (perms.manufacturer.isNotEmpty)
                NoboPill(
                  label: '${perms.manufacturer} ${perms.model}'.trim(),
                  dense: true,
                  tone: NoboPillTone.neutral,
                ),
            ],
          ),
        ],
      ),
    );
  }

  // ---------------------------------------------------------------------
  // Permissions
  // ---------------------------------------------------------------------

  Widget _permissionsCard(NoboColors c, CallRecordingPermissions perms) {
    final bool busy = _requestingPermissions;
    return NoboCard(
      padding: EdgeInsets.zero,
      child: Column(
        children: <Widget>[
          _PermissionRow(
            icon: Icons.folder_open_rounded,
            title: 'Read recordings',
            detail: perms.canReadRecordings
                ? (perms.allFiles
                      ? 'All files access granted'
                      : 'Audio access granted')
                : 'Required — the recorder saves into its own folder',
            granted: perms.canReadRecordings,
            actionLabel: perms.canReadRecordings
                ? null
                : (perms.canRequestAllFiles ? 'Open Settings' : 'Allow'),
            onAction: perms.canReadRecordings
                ? null
                : (perms.canRequestAllFiles
                      ? _openAllFilesSettings
                      : (busy ? null : _requestPermissions)),
          ),
          Divider(height: 1, color: c.hairline),
          _PermissionRow(
            icon: Icons.call_rounded,
            title: 'Read call log',
            detail: perms.callLog
                ? 'Calls can be matched to leads automatically'
                : 'Optional — without it you pick the lead yourself',
            granted: perms.callLog,
            optional: true,
            actionLabel: perms.callLog || busy ? null : 'Allow',
            onAction: perms.callLog || busy ? null : _requestPermissions,
          ),
          Divider(height: 1, color: c.hairline),
          _PermissionRow(
            icon: Icons.notifications_active_outlined,
            title: 'Notifications',
            detail: perms.notifications
                ? 'Shows progress while a batch uploads'
                : 'Optional — syncing works silently without it',
            granted: perms.notifications,
            optional: true,
            actionLabel: perms.notifications ? null : 'Allow',
            onAction: perms.notifications
                ? null
                : () async {
                    await _repo.channel.openNotificationSettings();
                    if (mounted) {
                      ref.invalidate(callRecordingPermissionsProvider);
                    }
                  },
          ),
          if (!perms.canReadRecordings)
            Padding(
              padding: const EdgeInsets.fromLTRB(
                NoboSpace.base,
                0,
                NoboSpace.base,
                NoboSpace.md,
              ),
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Icon(
                    Icons.info_outline_rounded,
                    size: 14,
                    color: c.caution,
                  ),
                  const SizedBox(width: NoboSpace.sm),
                  Expanded(
                    child: Text(
                      'Android has no dialog for "All files access" — it is a '
                      'switch in Settings. Nobogent only reads audio files; '
                      'nothing else on the phone is touched.',
                      style: NoboType.caption.copyWith(
                        color: c.inkTertiary,
                        fontSize: 11,
                        height: 1.45,
                      ),
                    ),
                  ),
                ],
              ),
            ),
        ],
      ),
    );
  }

  // ---------------------------------------------------------------------
  // Folders
  // ---------------------------------------------------------------------

  Widget _foldersCard(NoboColors c) {
    final AsyncValue<List<RecordingDirectory>> dirsAsync = ref.watch(
      recordingDirectoriesProvider,
    );
    final List<RecordingDirectory> found = (dirsAsync.value ??
            const <RecordingDirectory>[])
        .where((RecordingDirectory d) => d.exists)
        .toList(growable: false);
    final List<String> extra = _settings.extraDirs;

    return NoboCard(
      padding: EdgeInsets.zero,
      child: Column(
        children: <Widget>[
          if (dirsAsync.isLoading && found.isEmpty)
            const Padding(
              padding: EdgeInsets.all(NoboSpace.base),
              child: NoboProgressBar(value: 0, height: 3),
            )
          else if (found.isEmpty)
            Padding(
              padding: const EdgeInsets.all(NoboSpace.base),
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Icon(
                    Icons.search_off_rounded,
                    size: 16,
                    color: c.inkTertiary,
                  ),
                  const SizedBox(width: NoboSpace.sm),
                  Expanded(
                    child: Text(
                      'No recorder folder found on this phone. If your dialler '
                      'does record calls, add its folder below — the path is in '
                      'the recorder\'s own settings.',
                      style: NoboType.caption.copyWith(
                        color: c.inkSecondary,
                        height: 1.45,
                      ),
                    ),
                  ),
                ],
              ),
            )
          else
            ...found.take(6).map(
              (RecordingDirectory d) => Padding(
                padding: const EdgeInsets.symmetric(
                  horizontal: NoboSpace.base,
                  vertical: NoboSpace.sm,
                ),
                child: Row(
                  children: <Widget>[
                    Icon(
                      Icons.folder_outlined,
                      size: 16,
                      color: c.inkTertiary,
                    ),
                    const SizedBox(width: NoboSpace.md),
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: <Widget>[
                          Text(
                            d.relative,
                            style: NoboType.body.copyWith(color: c.ink),
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                          ),
                          Text(
                            d.audioCount == 0
                                ? 'Found, no audio yet'
                                : '${d.audioCount} audio file'
                                      '${d.audioCount == 1 ? '' : 's'}',
                            style: NoboType.caption.copyWith(
                              color: c.inkTertiary,
                              fontSize: 11,
                            ),
                          ),
                        ],
                      ),
                    ),
                    if (d.audioCount > 0)
                      NoboPill(
                        label: '${d.audioCount}',
                        dense: true,
                        tone: NoboPillTone.brand,
                      ),
                  ],
                ),
              ),
            ),

          if (extra.isNotEmpty) ...<Widget>[
            Divider(height: 1, color: c.hairline),
            ...extra.map(
              (String path) => Padding(
                padding: const EdgeInsets.symmetric(
                  horizontal: NoboSpace.base,
                  vertical: NoboSpace.sm,
                ),
                child: Row(
                  children: <Widget>[
                    Icon(
                      Icons.create_new_folder_outlined,
                      size: 16,
                      color: c.primary,
                    ),
                    const SizedBox(width: NoboSpace.md),
                    Expanded(
                      child: Text(
                        path,
                        style: NoboType.caption.copyWith(color: c.ink),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                      ),
                    ),
                    InkWell(
                      onTap: () => _removeFolder(path),
                      borderRadius: NoboRadius.rXs,
                      child: Padding(
                        padding: const EdgeInsets.all(NoboSpace.xs),
                        child: Icon(
                          Icons.close_rounded,
                          size: 15,
                          color: c.inkTertiary,
                        ),
                      ),
                    ),
                  ],
                ),
              ),
            ),
          ],

          Divider(height: 1, color: c.hairline),
          Padding(
            padding: const EdgeInsets.fromLTRB(
              NoboSpace.base,
              NoboSpace.md,
              NoboSpace.base,
              NoboSpace.xs,
            ),
            child: Text(
              'PHONE PRESETS',
              style: NoboType.micro.copyWith(
                color: c.inkTertiary,
                fontSize: 9.5,
                letterSpacing: 0.7,
              ),
            ),
          ),
          Padding(
            padding: const EdgeInsets.fromLTRB(
              NoboSpace.base,
              0,
              NoboSpace.base,
              NoboSpace.md,
            ),
            child: Wrap(
              spacing: 6,
              runSpacing: 6,
              children: <Widget>[
                for (final ({String label, String path}) preset
                    in _folderPresets)
                  _PresetChip(
                    label: preset.label,
                    selected: extra.contains(preset.path),
                    onTap: () {
                      final List<String> next = extra.contains(preset.path)
                          ? extra
                                .where((String p) => p != preset.path)
                                .toList(growable: false)
                          : <String>[...extra, preset.path];
                      _patch(
                        (CallRecordingSyncSettings s) =>
                            s.copyWith(extraDirs: next),
                      );
                    },
                  ),
              ],
            ),
          ),

          Divider(height: 1, color: c.hairline),
          InkWell(
            onTap: _addFolder,
            child: Padding(
              padding: const EdgeInsets.symmetric(
                horizontal: NoboSpace.base,
                vertical: NoboSpace.md,
              ),
              child: Row(
                children: <Widget>[
                  Icon(Icons.add_rounded, size: 17, color: c.primary),
                  const SizedBox(width: NoboSpace.sm),
                  Text(
                    'Add a folder',
                    style: NoboType.label.copyWith(color: c.primary),
                  ),
                ],
              ),
            ),
          ),
        ],
      ),
    );
  }

  // ---------------------------------------------------------------------
  // Rules
  // ---------------------------------------------------------------------

  Widget _rulesCard(NoboColors c, CallRecordingSyncSettings settings) {
    return NoboCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Text(
            'Confidence needed',
            style: NoboType.label.copyWith(color: c.ink),
          ),
          const SizedBox(height: NoboSpace.xs),
          Text(
            'How sure the app must be that this recording belongs to this lead '
            'before it uploads without asking.',
            style: NoboType.caption.copyWith(
              color: c.inkSecondary,
              height: 1.45,
            ),
          ),
          const SizedBox(height: NoboSpace.md),
          NoboSegmented<double>(
            selected: _confidenceBucket(settings.minConfidence),
            onChanged: (double value) => _patch(
              (CallRecordingSyncSettings s) =>
                  s.copyWith(minConfidence: value),
            ),
            segments: const <({double value, String label})>[
              (value: 0.4, label: 'Lenient'),
              (value: 0.6, label: 'Balanced'),
              (value: 0.8, label: 'Strict'),
            ],
          ),

          const SizedBox(height: NoboSpace.lg),
          Text(
            'Time window',
            style: NoboType.label.copyWith(color: c.ink),
          ),
          const SizedBox(height: NoboSpace.xs),
          Text(
            'Recorders stamp the file at the start or the end of a call, so this '
            'is checked against both. Widen it for a recorder that writes late.',
            style: NoboType.caption.copyWith(
              color: c.inkSecondary,
              height: 1.45,
            ),
          ),
          const SizedBox(height: NoboSpace.md),
          NoboSegmented<int>(
            selected: _toleranceBucket(settings.toleranceSeconds),
            onChanged: (int value) => _patch(
              (CallRecordingSyncSettings s) =>
                  s.copyWith(toleranceSeconds: value),
            ),
            segments: const <({int value, String label})>[
              (value: 60, label: '1 min'),
              (value: 180, label: '3 min'),
              (value: 600, label: '10 min'),
            ],
          ),

          const SizedBox(height: NoboSpace.lg),
          Text(
            'Look back',
            style: NoboType.label.copyWith(color: c.ink),
          ),
          const SizedBox(height: NoboSpace.md),
          NoboSegmented<int>(
            selected: _lookbackBucket(settings.lookbackDays),
            onChanged: (int value) => _patch(
              (CallRecordingSyncSettings s) => s.copyWith(lookbackDays: value),
            ),
            segments: const <({int value, String label})>[
              (value: 7, label: '7 days'),
              (value: 14, label: '14 days'),
              (value: 30, label: '30 days'),
            ],
          ),

          const SizedBox(height: NoboSpace.lg),
          Text(
            'When to sync',
            style: NoboType.label.copyWith(color: c.ink),
          ),
          const SizedBox(height: NoboSpace.md),
          NoboSegmented<CallRecordingSyncFrequency>(
            selected: settings.frequency,
            onChanged: (CallRecordingSyncFrequency value) => _patch(
              (CallRecordingSyncSettings s) => s.copyWith(frequency: value),
            ),
            segments: const <({CallRecordingSyncFrequency value, String label})>[
              (value: CallRecordingSyncFrequency.realtime, label: 'Realtime'),
              (value: CallRecordingSyncFrequency.every15m, label: '15 min'),
              (value: CallRecordingSyncFrequency.every30m, label: '30 min'),
              (value: CallRecordingSyncFrequency.manual, label: 'Manual'),
            ],
          ),
          const SizedBox(height: NoboSpace.xs),
          Text(
            settings.frequency.detail,
            style: NoboType.caption.copyWith(
              color: c.inkTertiary,
              fontSize: 11,
            ),
          ),

          const SizedBox(height: NoboSpace.sm),
          Divider(height: 1, color: c.hairline),
          _ToggleRow(
            title: 'Sync call log too',
            detail:
                'Logs each call\'s duration and connected status against the '
                'lead, not just the audio.',
            value: settings.syncCallLog,
            onChanged: (bool v) => _patch(
              (CallRecordingSyncSettings s) => s.copyWith(syncCallLog: v),
            ),
          ),
          Divider(height: 1, color: c.hairline),
          _ToggleRow(
            title: 'Only upload matched calls',
            detail:
                'Anything that cannot be tied to a lead is left on your phone.',
            value: settings.onlyMatchedLeads,
            onChanged: (bool v) => _patch(
              (CallRecordingSyncSettings s) => s.copyWith(onlyMatchedLeads: v),
            ),
          ),
          Divider(height: 1, color: c.hairline),
          _ToggleRow(
            title: 'Sync automatically',
            detail:
                'Checks for new recordings when you open the app, instead of '
                'waiting for you to press Sync.',
            value: settings.autoSync,
            onChanged: (bool v) => _patch(
              (CallRecordingSyncSettings s) => s.copyWith(autoSync: v),
            ),
          ),
          Divider(height: 1, color: c.hairline),
          _ToggleRow(
            title: 'Wi-Fi only',
            detail: 'Hold uploads until Wi-Fi is available.',
            value: settings.wifiOnly,
            onChanged: (bool v) => _patch(
              (CallRecordingSyncSettings s) => s.copyWith(wifiOnly: v),
            ),
          ),
        ],
      ),
    );
  }

  static double _confidenceBucket(double value) {
    if (value >= 0.8) return 0.8;
    if (value >= 0.6) return 0.6;
    return 0.4;
  }

  static int _toleranceBucket(int seconds) {
    if (seconds >= 600) return 600;
    if (seconds >= 180) return 180;
    return 60;
  }

  static int _lookbackBucket(int days) {
    if (days >= 30) return 30;
    if (days >= 14) return 14;
    return 7;
  }

  /// The same manufacturer shortcuts the web app's call settings offered, with
  /// the paths made absolute so the native scan can use them directly.
  static const List<({String label, String path})> _folderPresets =
      <({String label, String path})>[
        (
          label: 'Samsung',
          path: '/storage/emulated/0/Recordings/Call',
        ),
        (
          label: 'Xiaomi / POCO',
          path: '/storage/emulated/0/MIUI/sound_recorder/call_rec',
        ),
        (
          label: 'OnePlus / Realme',
          path: '/storage/emulated/0/Record/Call',
        ),
        (
          label: 'Google Pixel',
          path: '/storage/emulated/0/Recordings',
        ),
      ];

  // ---------------------------------------------------------------------
  // Sync action
  // ---------------------------------------------------------------------

  Widget _syncCard(
    NoboColors c,
    CallRecordingSyncSettings settings,
    CallRecordingPermissions perms,
  ) {
    final bool blocked = !perms.canReadRecordings;
    final double progress = _total == 0 ? 0 : _done / _total;

    return NoboCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          if (_syncing) ...<Widget>[
            Text(
              _total == 0
                  ? 'Looking for recordings…'
                  : 'Uploading $_done of $_total',
              style: NoboType.bodyStrong.copyWith(color: c.ink),
            ),
            const SizedBox(height: NoboSpace.sm),
            NoboProgressBar(value: _total == 0 ? 0.02 : progress),
            if (_currentFile.isNotEmpty) ...<Widget>[
              const SizedBox(height: NoboSpace.sm),
              Text(
                _currentFile,
                style: NoboType.caption.copyWith(color: c.inkTertiary),
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
              ),
            ],
            const SizedBox(height: NoboSpace.md),
          ] else ...<Widget>[
            if (_result != null) ...<Widget>[
              _ResultSummary(result: _result!),
              const SizedBox(height: NoboSpace.md),
            ],
            NoboButton(
              label: 'Sync now',
              icon: Icons.sync_rounded,
              expand: true,
              variant: NoboButtonVariant.primary,
              onPressed: blocked ? null : () => unawaited(_runSync()),
            ),
            if (blocked) ...<Widget>[
              const SizedBox(height: NoboSpace.sm),
              Text(
                'Grant access above to start syncing.',
                style: NoboType.caption.copyWith(color: c.caution),
              ),
            ] else ...<Widget>[
              const SizedBox(height: NoboSpace.sm),
              Text(
                settings.onlyMatchedLeads
                    ? 'Only conversations matched to a CRM lead are uploaded.'
                    : 'Matched recordings are uploaded; unmatched ones are '
                          'stored against your account without a lead.',
                style: NoboType.caption.copyWith(
                  color: c.inkTertiary,
                  fontSize: 11,
                  height: 1.45,
                ),
              ),
            ],
          ],
        ],
      ),
    );
  }

  // ---------------------------------------------------------------------
  // Preview
  // ---------------------------------------------------------------------

  Widget _previewSection(
    NoboColors c,
    CallRecordingSyncSettings settings,
    CallRecordingPermissions perms,
  ) {
    if (!perms.canReadRecordings) {
      return const _HintCard(
        icon: Icons.lock_outline_rounded,
        message:
            'Grant recording access to see which of your calls can be matched '
            'to a lead.',
      );
    }

    final AsyncValue<List<RecordingMatch>> async = ref.watch(
      recordingPreviewProvider,
    );

    return async.when(
      loading: () => const NoboCard(
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Text('Scanning your recordings…'),
            SizedBox(height: NoboSpace.md),
            NoboProgressBar(value: 0.02),
          ],
        ),
      ),
      error: (Object e, StackTrace _) => NoboCard(
        child: NoboInlineError(message: e.toString()),
      ),
      data: (List<RecordingMatch> matches) {
        if (matches.isEmpty) {
          return _HintCard(
            icon: Icons.mic_off_outlined,
            message:
                'Nothing matched yet. A recording only appears here once a call '
                'in the last ${settings.lookbackDays} days lines up with a lead '
                'in your CRM.',
          );
        }
        final List<RecordingMatch> sorted = <RecordingMatch>[...matches]
          ..sort((RecordingMatch a, RecordingMatch b) =>
              b.recording.modifiedMs.compareTo(a.recording.modifiedMs));
        final List<RecordingMatch> shown = sorted.take(15).toList(growable: false);

        return NoboCard(
          padding: EdgeInsets.zero,
          child: Column(
            children: <Widget>[
              for (int i = 0; i < shown.length; i++) ...<Widget>[
                if (i > 0) Divider(height: 1, color: c.hairline),
                _MatchTile(match: shown[i]),
              ],
              if (sorted.length > shown.length)
                Padding(
                  padding: const EdgeInsets.all(NoboSpace.md),
                  child: Text(
                    '+${sorted.length - shown.length} more',
                    style: NoboType.caption.copyWith(color: c.inkTertiary),
                  ),
                ),
            ],
          ),
        );
      },
    );
  }

  // ---------------------------------------------------------------------
  // History
  // ---------------------------------------------------------------------

  Widget _historySection(NoboColors c) {
    final AsyncValue<List<RecordingSyncRecord>> async = ref.watch(
      recordingSyncHistoryProvider,
    );
    final List<RecordingSyncRecord> items =
        async.value ?? const <RecordingSyncRecord>[];

    if (items.isEmpty) {
      return const _HintCard(
        icon: Icons.history_rounded,
        message:
            'No syncs yet. Each upload is listed here with the lead it was '
            'attached to, so you can check the CRM timeline against it.',
      );
    }

    return NoboCard(
      padding: EdgeInsets.zero,
      child: Column(
        children: <Widget>[
          for (int i = 0; i < items.length && i < 20; i++) ...<Widget>[
            if (i > 0) Divider(height: 1, color: c.hairline),
            _HistoryTile(record: items[i]),
          ],
        ],
      ),
    );
  }

  Widget _howItWorks(NoboColors c) {
    return DecoratedBox(
      decoration: BoxDecoration(
        color: c.surfaceSunken,
        borderRadius: BorderRadius.circular(NoboRadius.lg),
      ),
      child: Padding(
        padding: const EdgeInsets.all(NoboSpace.base),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Row(
              children: <Widget>[
                Icon(Icons.shield_outlined, size: 15, color: c.inkSecondary),
                const SizedBox(width: NoboSpace.sm),
                Text(
                  'How this works',
                  style: NoboType.label.copyWith(color: c.ink),
                ),
              ],
            ),
            const SizedBox(height: NoboSpace.sm),
            Text(
              'Android does not let any app record a phone call. What many '
              'phones do have is a recorder built into the dialler, which saves '
              'each call as an audio file. Nobogent reads those files, uses the '
              'call log to work out which call — and so which CRM lead — each '
              'one belongs to, and uploads the audio to that lead.\n\n'
              'Only the audio files listed above are ever read, and only the '
              'ones you see on this screen are uploaded. Turning the switch off '
              'stops all of it immediately.',
              style: NoboType.caption.copyWith(
                color: c.inkSecondary,
                height: 1.5,
              ),
            ),
          ],
        ),
      ),
    );
  }
}

// ---------------------------------------------------------------------------
// Small pieces
// ---------------------------------------------------------------------------

/// "3h ago" style age label. Shared by the history rows and the hero chips.
String _relativeTime(DateTime when) {
  final Duration age = DateTime.now().difference(when);
  if (age.inMinutes < 1) return 'just now';
  if (age.inMinutes < 60) return '${age.inMinutes}m ago';
  if (age.inHours < 24) return '${age.inHours}h ago';
  return '${age.inDays}d ago';
}

enum _IconTone {  good,
  warn,
  idle;

  Color fg(NoboColors c) => switch (this) {
    _IconTone.good => c.positive,
    _IconTone.warn => c.caution,
    _IconTone.idle => c.inkTertiary,
  };

  Color bg(NoboColors c) => switch (this) {
    _IconTone.good => c.positiveWash,
    _IconTone.warn => c.cautionWash,
    _IconTone.idle => c.surfaceSunken,
  };
}

class _UnsupportedCard extends StatelessWidget {
  const _UnsupportedCard();

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.only(top: NoboSpace.xl),
      child: NoboEmptyState(
        icon: Icons.phonelink_erase_rounded,
        title: 'Android only',
        message:
            'Call recording sync reads the recordings your phone\'s dialler '
            'writes, which is an Android capability. On this device the CRM, '
            'agent and everything else still work as normal.',
        actionLabel: 'Back to settings',
        onAction: () => context.pop(),
      ),
    );
  }
}

class _PermissionRow extends StatelessWidget {
  const _PermissionRow({
    required this.icon,
    required this.title,
    required this.detail,
    required this.granted,
    this.optional = false,
    this.actionLabel,
    this.onAction,
  });

  final IconData icon;
  final String title;
  final String detail;
  final bool granted;
  final bool optional;
  final String? actionLabel;
  final VoidCallback? onAction;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Padding(
      padding: const EdgeInsets.symmetric(
        horizontal: NoboSpace.base,
        vertical: NoboSpace.md,
      ),
      child: Row(
        children: <Widget>[
          Icon(
            granted ? Icons.check_circle_rounded : icon,
            size: 18,
            color: granted ? c.positive : c.inkTertiary,
          ),
          const SizedBox(width: NoboSpace.md),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Row(
                  children: <Widget>[
                    Flexible(
                      child: Text(
                        title,
                        style: NoboType.bodyStrong.copyWith(color: c.ink),
                      ),
                    ),
                    if (optional && !granted) ...<Widget>[
                      const SizedBox(width: 6),
                      const NoboPill(
                        label: 'Optional',
                        dense: true,
                        tone: NoboPillTone.neutral,
                      ),
                    ],
                  ],
                ),
                const SizedBox(height: 1),
                Text(
                  detail,
                  style: NoboType.caption.copyWith(
                    color: c.inkSecondary,
                    fontSize: 11,
                    height: 1.4,
                  ),
                ),
              ],
            ),
          ),
          if (actionLabel != null) ...<Widget>[
            const SizedBox(width: NoboSpace.sm),
            TextButton(
              onPressed: onAction,
              style: TextButton.styleFrom(
                padding: const EdgeInsets.symmetric(
                  horizontal: NoboSpace.md,
                  vertical: NoboSpace.xs,
                ),
                minimumSize: const Size(0, 34),
                tapTargetSize: MaterialTapTargetSize.shrinkWrap,
              ),
              child: Text(actionLabel!, style: NoboType.label),
            ),
          ] else if (granted)
            Icon(Icons.verified_rounded, size: 15, color: c.positive),
        ],
      ),
    );
  }
}

class _ToggleRow extends StatelessWidget {
  const _ToggleRow({
    required this.title,
    required this.detail,
    required this.value,
    required this.onChanged,
  });

  final String title;
  final String detail;
  final bool value;
  final ValueChanged<bool> onChanged;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: NoboSpace.md),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Text(
                  title,
                  style: NoboType.body.copyWith(color: c.ink),
                ),
                const SizedBox(height: 2),
                Text(
                  detail,
                  style: NoboType.caption.copyWith(
                    color: c.inkSecondary,
                    fontSize: 11,
                    height: 1.4,
                  ),
                ),
              ],
            ),
          ),
          const SizedBox(width: NoboSpace.md),
          Switch.adaptive(value: value, onChanged: onChanged),
        ],
      ),
    );
  }
}

/// A manufacturer folder shortcut. Selected means the folder is in the scan
/// list; tapping again removes it.
class _PresetChip extends StatelessWidget {
  const _PresetChip({
    required this.label,
    required this.selected,
    required this.onTap,
  });

  final String label;
  final bool selected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Semantics(
      button: true,
      selected: selected,
      label: '$label recording folder',
      child: InkWell(
        onTap: onTap,
        borderRadius: NoboRadius.rSm,
        child: Container(
          padding: const EdgeInsets.symmetric(
            horizontal: NoboSpace.md,
            vertical: 6,
          ),
          decoration: BoxDecoration(
            color: selected ? c.navy : c.surfaceSunken,
            borderRadius: NoboRadius.rSm,
            border: Border.all(
              color: selected ? c.navy : c.border,
            ),
          ),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              if (selected) ...<Widget>[
                Icon(Icons.check_rounded, size: 11, color: c.onNavy),
                const SizedBox(width: 4),
              ],
              Text(
                label,
                style: NoboType.caption.copyWith(
                  color: selected ? c.onNavy : c.inkSecondary,
                  fontSize: 11,
                  fontWeight: selected ? FontWeight.w700 : FontWeight.w500,
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _MatchTile extends StatelessWidget {  const _MatchTile({required this.match});

  final RecordingMatch match;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final bool strong = match.confidence >= 0.6;
    return Padding(
      padding: const EdgeInsets.symmetric(
        horizontal: NoboSpace.base,
        vertical: NoboSpace.md,
      ),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Container(
            width: 34,
            height: 34,
            decoration: BoxDecoration(
              color: strong ? c.primaryWash : c.cautionWash,
              borderRadius: BorderRadius.circular(NoboRadius.sm),
            ),
            child: Icon(
              strong ? Icons.graphic_eq_rounded : Icons.help_outline_rounded,
              size: 17,
              color: strong ? c.primary : c.caution,
            ),
          ),
          const SizedBox(width: NoboSpace.md),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Text(
                  match.leadName,
                  style: NoboType.bodyStrong.copyWith(color: c.ink),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
                const SizedBox(height: 1),
                Text(
                  '${match.recording.ageLabel} · '
                  '${match.recording.sizeLabel} · '
                  '${match.kind == RecordingMatchKind.phoneAndTime ? 'matched by call' : 'matched by filename'}',
                  style: NoboType.caption.copyWith(
                    color: c.inkSecondary,
                    fontSize: 11,
                  ),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
                Text(
                  match.recording.name,
                  style: NoboType.caption.copyWith(
                    color: c.inkTertiary,
                    fontSize: 10,
                  ),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
              ],
            ),
          ),
          const SizedBox(width: NoboSpace.sm),
          NoboPill(
            label: match.confidenceLabel,
            dense: true,
            tone: strong ? NoboPillTone.positive : NoboPillTone.caution,
          ),
        ],
      ),
    );
  }
}

class _HistoryTile extends StatelessWidget {
  const _HistoryTile({required this.record});

  final RecordingSyncRecord record;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Padding(
      padding: const EdgeInsets.symmetric(
        horizontal: NoboSpace.base,
        vertical: NoboSpace.md,
      ),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Container(
            width: 8,
            height: 8,
            margin: const EdgeInsets.only(top: 6),
            decoration: BoxDecoration(color: record.tone, shape: BoxShape.circle),
          ),
          const SizedBox(width: NoboSpace.md),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Text(
                  record.leadName ?? record.fileName,
                  style: NoboType.body.copyWith(color: c.ink),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
                const SizedBox(height: 1),
                Text(
                  '${record.statusLabel} · '
                  '${_relativeTime(record.attemptedAt)}'
                  '${record.message == null ? '' : ' · ${record.message}'}',
                  style: NoboType.caption.copyWith(
                    color: c.inkSecondary,
                    fontSize: 11,
                    height: 1.4,
                  ),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}

class _ResultSummary extends StatelessWidget {
  const _ResultSummary({required this.result});

  final CallRecordingSyncResult result;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final bool anyGood = result.uploaded > 0;
    return Container(
      padding: const EdgeInsets.all(NoboSpace.md),
      decoration: BoxDecoration(
        color: anyGood ? c.positiveWash : c.surfaceSunken,
        borderRadius: NoboRadius.rSm,
      ),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Icon(
            anyGood ? Icons.check_circle_rounded : Icons.info_outline_rounded,
            size: 16,
            color: anyGood ? c.positive : c.inkSecondary,
          ),
          const SizedBox(width: NoboSpace.sm),
          Expanded(
            child: Text(
              result.message,
              style: NoboType.caption.copyWith(
                color: anyGood ? c.positive : c.inkSecondary,
                height: 1.45,
              ),
            ),
          ),
        ],
      ),
    );
  }
}

class _HintCard extends StatelessWidget {
  const _HintCard({required this.icon, required this.message});

  final IconData icon;
  final String message;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return NoboCard(
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Icon(icon, size: 16, color: c.inkTertiary),
          const SizedBox(width: NoboSpace.md),
          Expanded(
            child: Text(
              message,
              style: NoboType.caption.copyWith(
                color: c.inkSecondary,
                height: 1.5,
              ),
            ),
          ),
        ],
      ),
    );
  }
}
