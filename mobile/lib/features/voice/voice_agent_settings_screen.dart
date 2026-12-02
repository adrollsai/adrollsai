import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:url_launcher/url_launcher.dart';

import '../../core/design/nobo_colors.dart';
import '../../core/design/nobo_metrics.dart';
import '../../core/design/nobo_type.dart';
import '../../core/platform/nobo_platform.dart';
import '../../core/providers.dart';
import '../../core/ui/adaptive.dart';
import '../../core/ui/controls.dart';
import '../../core/ui/feedback.dart';
import '../../core/ui/nobo_mark_loader.dart';
import '../../core/ui/surfaces.dart';
import '../../data/repositories/nobo_failure.dart';
import 'voice_agent_api.dart';

/// The web page this settings surface mirrors, used by the two hand-offs that
/// genuinely cannot be done in the app.
const String voiceAgentWebPage = 'https://nobogent.com/dashboard/voice-agent';

/// VOICE AGENT — the telephony line, the voice, the words and the engine.
///
/// `components/VoiceAgentSettings.tsx` is a 3,200-line page with two tabs, and
/// only one of them is configuration: "Telephony & Lines". This is that tab,
/// ported whole, plus the engine panel the web app renders as
/// `components/voice/SarvamEngineCard.tsx`. The other tab is a campaign manager
/// with its own create/launch/pause lifecycle, and it is deliberately not here —
/// the last card on this screen says so instead of pretending.
///
/// Three facts about this backend shape the whole page:
///
///   * **Vobiz is the Indian provider.** `+91` only, hard-blocked elsewhere;
///     numbers come from a shared 79-series pool, one free line per account.
///   * **Twilio is the legacy/international fallback**, and also the transport
///     ElevenLabs ConvAI runs over. Its credentials are real columns
///     (`voice_twilio_sid` / `_token` / `_number`), not JSON.
///   * **Sarvam is a third provider and a second AI engine.** Which brain answers
///     the phone is `business_info.voice_engine`, and only a super admin may
///     change it.
///
/// The page is organised as collapsible sections rather than one long form,
/// because sixteen controls in a column is unreadable on a 360px screen. Each
/// section states what it does in one line, and every control that needs a
/// capability this client does not have says so on the spot.
class VoiceAgentSettingsScreen extends ConsumerStatefulWidget {
  const VoiceAgentSettingsScreen({super.key});

  @override
  ConsumerState<VoiceAgentSettingsScreen> createState() =>
      _VoiceAgentSettingsScreenState();
}

class _VoiceAgentSettingsScreenState
    extends ConsumerState<VoiceAgentSettingsScreen> {
  // --- Loaded state -------------------------------------------------------
  VoiceAgentSettingsData? _data;
  Object? _error;
  bool _loading = true;
  bool _saving = false;

  // --- The draft the form edits -------------------------------------------
  String _provider = 'vobiz';
  String _voice = 'Aoede';
  String _language = 'hinglish';
  bool _autoCall = false;
  Map<String, VoiceScenario> _scenarios = <String, VoiceScenario>{};

  final TextEditingController _twilioSid = TextEditingController();
  final TextEditingController _twilioToken = TextEditingController();
  final TextEditingController _twilioNumber = TextEditingController();

  /// One pair of controllers per scenario, created once and reseeded on reload.
  final Map<String, TextEditingController> _scriptCtl =
      <String, TextEditingController>{};
  final Map<String, TextEditingController> _openerCtl =
      <String, TextEditingController>{};

  // --- Sarvam engine panel ------------------------------------------------
  VoiceEngineConfig? _engine;
  Object? _engineError;
  bool _engineLoading = false;
  bool _engineBusy = false;
  String? _engineNote;
  String _sarvamLanguage = 'Hindi';
  final TextEditingController _apiKey = TextEditingController();
  final TextEditingController _orgId = TextEditingController();
  final TextEditingController _workspaceId = TextEditingController();
  final TextEditingController _appId = TextEditingController();
  final TextEditingController _appVersion = TextEditingController();
  final TextEditingController _connectionId = TextEditingController();
  final TextEditingController _agentNumber = TextEditingController();

  // --- Presentation -------------------------------------------------------
  final Map<String, bool> _open = <String, bool>{
    'telephony': true,
    'voice': true,
  };
  String? _openScenario;
  bool _copied = false;

  @override
  void initState() {
    super.initState();
    for (final VoiceScenarioDefinition def in voiceScenarioDefinitions) {
      _scriptCtl[def.id] = TextEditingController();
      _openerCtl[def.id] = TextEditingController();
    }
    unawaited(_load());
  }

  @override
  void dispose() {
    _twilioSid.dispose();
    _twilioToken.dispose();
    _twilioNumber.dispose();
    for (final TextEditingController c in _scriptCtl.values) {
      c.dispose();
    }
    for (final TextEditingController c in _openerCtl.values) {
      c.dispose();
    }
    _apiKey.dispose();
    _orgId.dispose();
    _workspaceId.dispose();
    _appId.dispose();
    _appVersion.dispose();
    _connectionId.dispose();
    _agentNumber.dispose();
    super.dispose();
  }

  VoiceAgentApi get _api => ref.read(voiceAgentApiProvider);

  bool get _isPlatformAdmin =>
      (ref.read(accountProvider).value?.role ?? '') == 'super_admin';

  // ---------------------------------------------------------------------
  // Reading and seeding
  // ---------------------------------------------------------------------

  /// Reads the page.
  ///
  /// [skeleton] is false for a pull-to-refresh, where the gesture already shows a
  /// spinner and replacing the content with skeletons would be a step backwards.
  Future<void> _load({bool skeleton = true}) async {
    if (mounted) {
      setState(() {
        if (skeleton) _loading = true;
        _error = null;
      });
    }
    ref.invalidate(voiceAgentSettingsProvider);
    try {
      final VoiceAgentSettingsData data = await ref.read(
        voiceAgentSettingsProvider.future,
      );
      if (!mounted) return;
      setState(() {
        _data = data;
        _seed(data);
        _loading = false;
      });
      if (_isPlatformAdmin) unawaited(_loadEngine());
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = e;
        _loading = false;
      });
    }
  }

  /// Re-reads after a save, without ever turning a successful save into an error
  /// screen. The web app re-fetches here too, because the route resolves things
  /// the form cannot (which number is really dialling, what KYC now says).
  Future<void> _reloadQuietly() async {
    ref.invalidate(voiceAgentSettingsProvider);
    try {
      final VoiceAgentSettingsData fresh = await ref.read(
        voiceAgentSettingsProvider.future,
      );
      if (!mounted) return;
      setState(() {
        _data = fresh;
        _seed(fresh);
      });
    } catch (e) {
      debugPrint('VoiceAgent: post-save re-read failed: $e');
    }
  }

  /// Copies the server's values into the editable draft.
  void _seed(VoiceAgentSettingsData data) {
    _provider = data.telephonyProvider;
    _voice = data.voiceName;
    _language = data.defaultLanguage;
    _autoCall = data.autoCallNewLeads;
    _scenarios = <String, VoiceScenario>{...data.scenarios};

    _twilioSid.text = data.twilioSid;
    _twilioToken.text = data.twilioToken;
    _twilioNumber.text = data.twilioNumber;

    for (final VoiceScenarioDefinition def in voiceScenarioDefinitions) {
      final VoiceScenario scenario =
          _scenarios[def.id] ?? const VoiceScenario();
      _scriptCtl[def.id]?.text = scenario.script;
      _openerCtl[def.id]?.text = scenario.firstMessage;
    }
  }

  Future<void> _loadEngine() async {
    setState(() {
      _engineLoading = true;
      _engineError = null;
    });
    ref.invalidate(voiceEngineConfigProvider);
    try {
      final VoiceEngineConfig? config = await ref.read(
        voiceEngineConfigProvider.future,
      );
      if (!mounted) return;
      setState(() {
        _engine = config;
        _engineLoading = false;
        if (config != null) {
          _sarvamLanguage = config.platform.language.isEmpty
              ? 'Hindi'
              : config.platform.language;
          _orgId.text = config.platform.orgId;
          _workspaceId.text = config.platform.workspaceId;
          _appId.text = config.platform.appId;
          _appVersion.text = config.platform.appVersion?.toString() ?? '';
          _connectionId.text = config.platform.connectionId;
          _agentNumber.text = config.platform.agentNumber;
          _apiKey.clear();
        }
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _engineError = e;
        _engineLoading = false;
      });
    }
  }

  // ---------------------------------------------------------------------
  // Writing
  // ---------------------------------------------------------------------

  Future<void> _save() async {
    final VoiceAgentSettingsData? data = _data;
    if (data == null || _saving) return;

    // The settings route rewrites `auto_call_new_leads` on every save. If that
    // column could not be read, the only safe move is not to save at all.
    if (!data.telephonyRowKnown) {
      _snack(
        'The auto-call setting could not be read, so saving now would switch it '
        'off. Pull to refresh and try again.',
      );
      return;
    }

    setState(() => _saving = true);
    try {
      final String message = await _api.save(
        telephonyProvider: _provider,
        autoCallNewLeads: _autoCall,
        voiceName: _voice,
        defaultLanguage: _language,
        twilioSid: _twilioSid.text,
        twilioToken: _twilioToken.text,
        twilioNumber: _twilioNumber.text,
        scenarios: _scenarios,
      );
      if (!mounted) return;
      setState(() {
        _data = _copyWithDraft(data);
        _saving = false;
      });
      _snack(message);
      unawaited(_reloadQuietly());
    } catch (e) {
      if (!mounted) return;
      setState(() => _saving = false);
      _snack(mapError(e).message);
    }
  }

  /// The draft as the server now holds it, so the "unsaved" marker clears
  /// without a second round trip.
  VoiceAgentSettingsData _copyWithDraft(VoiceAgentSettingsData data) =>
      VoiceAgentSettingsData(
        telephonyProvider: _provider,
        voiceNumber: _provider == 'vobiz'
            ? data.vobizNumber
            : _twilioNumber.text.trim(),
        vobizNumber: data.vobizNumber,
        twilioNumber: _provider == 'vobiz'
            ? data.twilioNumber
            : _twilioNumber.text.trim(),
        concurrencyLimit: data.concurrencyLimit,
        cpsLimit: data.cpsLimit,
        kycStatus: data.kycStatus,
        kycType: data.kycType,
        kycName: data.kycName,
        kycEmail: data.kycEmail,
        kycSubAccountId: data.kycSubAccountId,
        credits: data.credits,
        voiceName: _voice,
        defaultLanguage: _language,
        voiceEngine: data.voiceEngine,
        scenarios: <String, VoiceScenario>{..._scenarios},
        claimedNumbers: data.claimedNumbers,
        hasClaimedVobizNumber: data.hasClaimedVobizNumber,
        autoCallNewLeads: _autoCall,
        twilioSid: _twilioSid.text.trim(),
        twilioToken: _twilioToken.text.trim(),
        telephonyRowKnown: data.telephonyRowKnown,
        isDemo: data.isDemo,
      );

  Future<void> _switchEngine(String engine) async {
    if (_engineBusy) return;
    setState(() {
      _engineBusy = true;
      _engineNote = null;
    });
    try {
      final String message = await _api.switchEngine(engine);
      if (!mounted) return;
      setState(() {
        _engineNote = message;
        _engineBusy = false;
      });
      await _loadEngine();
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _engineNote = mapError(e).message;
        _engineBusy = false;
      });
    }
  }

  Future<void> _saveSarvamWorkspace() async {
    if (_engineBusy) return;
    setState(() {
      _engineBusy = true;
      _engineNote = null;
    });
    try {
      final String message = await _api.saveSarvamWorkspace(
        apiKey: _apiKey.text,
        orgId: _orgId.text,
        workspaceId: _workspaceId.text,
        appId: _appId.text,
        appVersion: _appVersion.text,
        connectionId: _connectionId.text,
        agentNumber: _agentNumber.text,
        language: _sarvamLanguage,
      );
      if (!mounted) return;
      setState(() {
        _engineNote = message;
        _engineBusy = false;
      });
      await _loadEngine();
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _engineNote = mapError(e).message;
        _engineBusy = false;
      });
    }
  }

  // ---------------------------------------------------------------------
  // Small helpers
  // ---------------------------------------------------------------------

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

  void _toggle(String id) => setState(() => _open[id] = !(_open[id] ?? false));

  bool _isOpen(String id) => _open[id] ?? false;

  Future<void> _copyCallerId(String value) async {
    await Clipboard.setData(ClipboardData(text: value));
    if (!mounted) return;
    setState(() => _copied = true);
    _snack('Caller ID copied.');
    await Future<void>.delayed(const Duration(seconds: 2));
    if (mounted) setState(() => _copied = false);
  }

  Future<void> _openWeb(String path) async {
    final Uri? uri = Uri.tryParse(path);
    if (uri == null) return;
    final bool ok = await launchUrl(uri, mode: LaunchMode.externalApplication);
    if (!ok && mounted) {
      _snack('No browser app is available on this device.');
    }
  }

  /// One selection sheet for every dropdown on the page — the web app's
  /// `<select>` elements become the phone's own list picker.
  Future<void> _pick<T extends Object>({
    required String title,
    required String subtitle,
    required List<({T value, String label, String note})> options,
    required T selected,
    required ValueChanged<T> onPicked,
  }) async {
    final T? picked = await showNoboSheet<T>(
      context: context,
      expand: true,
      builder: (BuildContext ctx) {
        final NoboColors c = ctx.nobo;
        return Column(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            NoboSheetHeader(
              title: title,
              subtitle: subtitle,
              onClose: () => Navigator.of(ctx).pop(),
            ),
            Flexible(
              child: ListView(
                shrinkWrap: true,
                padding: const EdgeInsets.fromLTRB(
                  NoboSpace.gutter,
                  0,
                  NoboSpace.gutter,
                  NoboSpace.xl,
                ),
                children: <Widget>[
                  for (final ({T value, String label, String note}) option
                      in options)
                    InkWell(
                      onTap: () => Navigator.of(ctx).pop(option.value),
                      borderRadius: NoboRadius.rSm,
                      child: Padding(
                        padding: const EdgeInsets.symmetric(
                          vertical: NoboSpace.md,
                          horizontal: NoboSpace.xs,
                        ),
                        child: Row(
                          children: <Widget>[
                            Expanded(
                              child: Column(
                                crossAxisAlignment: CrossAxisAlignment.start,
                                children: <Widget>[
                                  Text(
                                    option.label,
                                    style: NoboType.body.copyWith(
                                      color: c.ink,
                                      fontWeight: option.value == selected
                                          ? FontWeight.w700
                                          : FontWeight.w400,
                                    ),
                                  ),
                                  if (option.note.isNotEmpty)
                                    Text(
                                      option.note,
                                      style: NoboType.caption.copyWith(
                                        color: c.inkTertiary,
                                        height: 1.35,
                                      ),
                                    ),
                                ],
                              ),
                            ),
                            if (option.value == selected)
                              Icon(
                                Icons.check_rounded,
                                size: 17,
                                color: c.primary,
                              ),
                          ],
                        ),
                      ),
                    ),
                ],
              ),
            ),
          ],
        );
      },
    );
    if (picked != null) onPicked(picked);
  }

  // ---------------------------------------------------------------------
  // Build
  // ---------------------------------------------------------------------

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;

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
          'Voice Agent',
          style: NoboType.bodyStrong.copyWith(color: c.ink),
        ),
      ),
      body: _loading
          ? _loadingState(c)
          : _error != null
          ? NoboErrorState(error: _error!, onRetry: () => unawaited(_load()))
          : RefreshIndicator(
              onRefresh: () => _load(skeleton: false),
              child: ListView(
                padding: const EdgeInsets.fromLTRB(
                  NoboSpace.gutter,
                  0,
                  NoboSpace.gutter,
                  NoboSpace.giant,
                ),
                children: <Widget>[
                  if (_data!.isDemo) ...<Widget>[
                    const SizedBox(height: NoboSpace.sm),
                    const _DemoBanner(),
                  ],
                  const SizedBox(height: NoboSpace.sm),
                  _statusCard(c, _data!),
                  const SizedBox(height: NoboSpace.md),
                  _telephonySection(c, _data!),
                  const SizedBox(height: NoboSpace.md),
                  _voiceSection(c),
                  const SizedBox(height: NoboSpace.md),
                  _scenarioSection(c),
                  const SizedBox(height: NoboSpace.md),
                  _behaviourSection(c, _data!),
                  const SizedBox(height: NoboSpace.md),
                  _engineSection(c, _data!),
                  const SizedBox(height: NoboSpace.xl),
                  _webOnlyCard(c),
                ],
              ),
            ),
    );
  }

  Widget _loadingState(NoboColors c) {
    return ListView(
      padding: const EdgeInsets.fromLTRB(
        NoboSpace.gutter,
        NoboSpace.md,
        NoboSpace.gutter,
        NoboSpace.giant,
      ),
      children: <Widget>[
        const NoboCard(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              NoboSkeleton(width: 150, height: 15),
              SizedBox(height: NoboSpace.md),
              NoboSkeleton(height: 64, radius: NoboRadius.sm),
              SizedBox(height: NoboSpace.md),
              NoboSkeleton(width: 220, height: 12),
            ],
          ),
        ),
        const SizedBox(height: NoboSpace.md),
        for (int i = 0; i < 3; i++) ...<Widget>[
          const NoboCard(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                NoboSkeleton(width: 120, height: 13),
                SizedBox(height: NoboSpace.sm),
                NoboSkeleton(width: 190, height: 11),
              ],
            ),
          ),
          const SizedBox(height: NoboSpace.md),
        ],
        Padding(
          padding: const EdgeInsets.only(top: NoboSpace.sm),
          child: Text(
            'Reading the line, the voice and the engine…',
            textAlign: TextAlign.center,
            style: NoboType.caption.copyWith(color: c.inkTertiary),
          ),
        ),
      ],
    );
  }

  // ---------------------------------------------------------------------
  // Status
  // ---------------------------------------------------------------------

  /// The summary card, read from the **draft** rather than the saved state, so
  /// switching provider or typing a Twilio number reads back immediately — the
  /// web app's status card behaves the same way.
  Widget _statusCard(NoboColors c, VoiceAgentSettingsData data) {
    final bool vobiz = _provider == 'vobiz';
    final String twilioDraft = _twilioNumber.text.trim();
    final String caller = vobiz ? data.vobizNumber : twilioDraft;
    final bool live = caller.isNotEmpty;

    return NoboCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Container(
                width: 38,
                height: 38,
                decoration: BoxDecoration(
                  color: live ? c.primaryWash : c.surfaceSunken,
                  borderRadius: BorderRadius.circular(NoboRadius.md),
                ),
                child: Icon(
                  Icons.phone_in_talk_rounded,
                  size: 19,
                  color: live ? c.primary : c.inkTertiary,
                ),
              ),
              const SizedBox(width: NoboSpace.md),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Text(
                      'AI voice telephony',
                      style: NoboType.subtitle.copyWith(color: c.ink),
                    ),
                    Text(
                      vobiz
                          ? 'Vobiz Indian cloud telephony · 16kHz PCM'
                          : 'Twilio voice gateway · international',
                      style: NoboType.caption.copyWith(
                        color: c.inkSecondary,
                        height: 1.35,
                      ),
                    ),
                  ],
                ),
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.md),
          Container(
            padding: const EdgeInsets.symmetric(
              horizontal: NoboSpace.md,
              vertical: NoboSpace.sm,
            ),
            decoration: BoxDecoration(
              color: c.surfaceSunken,
              borderRadius: BorderRadius.circular(NoboRadius.sm),
            ),
            child: Column(
              children: <Widget>[
                _MetaLine(
                  label: 'Provider',
                  value: vobiz ? 'Vobiz AI' : 'Twilio Voice',
                  valueColor: c.ink,
                  strong: true,
                ),
                _MetaLine(
                  label: 'Line',
                  value: live ? 'Online and ready' : 'No number connected',
                  valueColor: live ? c.positive : c.caution,
                  strong: true,
                ),
                _MetaLine(
                  label: 'Caller ID',
                  value: caller.isEmpty ? 'None' : caller,
                  valueColor: caller.isEmpty ? c.inkTertiary : c.ink,
                  mono: true,
                  trailing: caller.isEmpty
                      ? null
                      : GestureDetector(
                          onTap: () => unawaited(_copyCallerId(caller)),
                          behavior: HitTestBehavior.opaque,
                          child: Padding(
                            padding: const EdgeInsets.only(left: NoboSpace.sm),
                            child: Icon(
                              _copied
                                  ? Icons.check_rounded
                                  : Icons.copy_rounded,
                              size: 13,
                              color: _copied ? c.positive : c.inkTertiary,
                            ),
                          ),
                        ),
                ),
                _MetaLine(
                  label: 'Engine',
                  value: data.sarvamEngine
                      ? 'Sarvam Samvaad'
                      : 'Gemini 3.1 Flash Live',
                  valueColor: c.ink,
                ),
              ],
            ),
          ),
          const SizedBox(height: NoboSpace.md),
          Wrap(
            spacing: 6,
            runSpacing: 6,
            children: <Widget>[
              NoboPill(
                label: '${_credits(data.credits)} credits',
                dense: true,
                tone: data.credits < 40
                    ? NoboPillTone.caution
                    : NoboPillTone.credit,
                icon: Icons.bolt_rounded,
              ),
              NoboPill(
                label: '${data.concurrencyLimit} parallel · ${data.cpsLimit}/s',
                dense: true,
                tone: NoboPillTone.neutral,
              ),
              NoboPill(
                label: 'KYC ${_kycLabel(data.kycStatus)}',
                dense: true,
                tone: data.kycVerified
                    ? NoboPillTone.positive
                    : NoboPillTone.caution,
              ),
            ],
          ),
          if (data.credits < 40) ...<Widget>[
            const SizedBox(height: NoboSpace.md),
            const _Note(
              tone: _NoteTone.caution,
              icon: Icons.error_outline_rounded,
              text:
                  'Low balance. Automated calls pause when the credit wallet '
                  'empties, and a call costs 5 credits a minute.',
            ),
          ],
        ],
      ),
    );
  }

  // ---------------------------------------------------------------------
  // Telephony and line
  // ---------------------------------------------------------------------

  Widget _telephonySection(NoboColors c, VoiceAgentSettingsData data) {
    final bool vobiz = _provider == 'vobiz';

    return _Section(
      open: _isOpen('telephony'),
      icon: Icons.settings_phone_rounded,
      title: 'Telephony & line',
      subtitle: 'Provider, TRAI KYC and the number leads see',
      onToggle: () => _toggle('telephony'),
      children: <Widget>[
        Padding(
          padding: const EdgeInsets.fromLTRB(
            NoboSpace.base,
            NoboSpace.sm,
            NoboSpace.base,
            NoboSpace.md,
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              NoboSegmented<String>(
                selected: _provider,
                onChanged: (String value) => setState(() => _provider = value),
                segments: const <({String value, String label})>[
                  (value: 'vobiz', label: 'Vobiz (India)'),
                  (value: 'twilio', label: 'Twilio'),
                ],
              ),
              const SizedBox(height: NoboSpace.sm),
              Text(
                vobiz
                    ? 'The Indian line. Numbers are 79-series, +91 only, and a '
                          'call to any other country is blocked at the carrier.'
                    : 'The legacy line, kept for international calls. It is also '
                          'the transport ElevenLabs ConvAI runs over.',
                style: NoboType.caption.copyWith(
                  color: c.inkSecondary,
                  height: 1.4,
                ),
              ),
            ],
          ),
        ),
        Divider(height: 1, color: c.hairline),
        if (vobiz) ...<Widget>[
          _KycBlock(data: data),
          Divider(height: 1, color: c.hairline),
          _VobizLineBlock(data: data),
        ] else
          _twilioBlock(c),
        Divider(height: 1, color: c.hairline),
        _RowNote(
          icon: Icons.info_outline_rounded,
          text: _provider == 'twilio'
              ? 'Twilio credentials are only written while Twilio is the '
                    'selected provider — the settings route ignores them '
                    'otherwise, so switching back to Vobiz leaves them alone.'
              : 'Vobiz credentials live inside the business profile, not in '
                    'columns: the sub-account id, auth id and DID are managed by '
                    'the provisioning route, so there is nothing to type here.',
        ),
      ],
    );
  }

  Widget _twilioBlock(NoboColors c) {
    return Padding(
      padding: const EdgeInsets.fromLTRB(
        NoboSpace.base,
        NoboSpace.md,
        NoboSpace.base,
        NoboSpace.md,
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Text(
            'Twilio gateway',
            style: NoboType.bodyStrong.copyWith(color: c.ink),
          ),
          const SizedBox(height: 2),
          Text(
            'Account SID, auth token and the caller ID to dial from.',
            style: NoboType.caption.copyWith(color: c.inkSecondary),
          ),
          const SizedBox(height: NoboSpace.md),
          NoboTextField(
            controller: _twilioSid,
            label: 'Account SID',
            hint: 'AC…',
            onChanged: (_) => setState(() {}),
          ),
          const SizedBox(height: NoboSpace.md),
          NoboTextField(
            controller: _twilioToken,
            label: 'Auth token',
            hint: 'token…',
            obscure: true,
            onChanged: (_) => setState(() {}),
          ),
          const SizedBox(height: NoboSpace.md),
          NoboTextField(
            controller: _twilioNumber,
            label: 'Outbound caller ID',
            hint: '+16592137728',
            keyboardType: TextInputType.phone,
            onChanged: (_) => setState(() {}),
          ),
          const SizedBox(height: NoboSpace.xs),
          Text(
            'Include the country prefix: +1 for US and Canada, +91 for India. '
            'A +91 number entered here is read back as a Vobiz line.',
            style: NoboType.caption.copyWith(
              color: c.inkTertiary,
              fontSize: 10,
              height: 1.4,
            ),
          ),
          if (_twilioNumber.text.trim().isNotEmpty) ...<Widget>[
            const SizedBox(height: NoboSpace.md),
            Row(
              children: <Widget>[
                Icon(Icons.check_circle_rounded, size: 14, color: c.positive),
                const SizedBox(width: 6),
                Text(
                  'This number is the caller ID for Twilio calls',
                  style: NoboType.caption.copyWith(color: c.positive),
                ),
              ],
            ),
          ],
        ],
      ),
    );
  }

  // ---------------------------------------------------------------------
  // Voice and language
  // ---------------------------------------------------------------------

  Widget _voiceSection(NoboColors c) {
    return _Section(
      open: _isOpen('voice'),
      icon: Icons.graphic_eq_rounded,
      title: 'Voice & language',
      subtitle: 'What a lead hears in the first second',
      onToggle: () => _toggle('voice'),
      children: <Widget>[
        _PickRow(
          label: 'Default voice',
          value: voiceLabel(_voice),
          onTap: () => unawaited(
            _pick<String>(
              title: 'Default voice',
              subtitle: 'Used for every call that does not override it below.',
              selected: _voice,
              options: <({String value, String label, String note})>[
                for (final ({String value, String label, String tone}) v
                    in voiceChoices)
                  (value: v.value, label: v.label, note: v.tone),
              ],
              onPicked: (String value) => setState(() => _voice = value),
            ),
          ),
        ),
        Divider(height: 1, color: c.hairline, indent: NoboSpace.base),
        _PickRow(
          label: 'Starting language',
          value: languageLabel(_language),
          onTap: () => unawaited(
            _pick<String>(
              title: 'Starting language',
              subtitle:
                  'The greeting and the default language. If the prospect '
                  'answers in another language, the agent follows them.',
              selected: _language,
              options: <({String value, String label, String note})>[
                for (final ({String value, String label, String note}) l
                    in callingLanguages)
                  (value: l.value, label: l.label, note: l.note),
              ],
              onPicked: (String value) => setState(() => _language = value),
            ),
          ),
        ),
        Divider(height: 1, color: c.hairline),
        const _RowNote(
          icon: Icons.volume_up_outlined,
          text:
              'Voice samples play from the web dashboard. The app ships no '
              'audio player for previews, and a silent button would be worse '
              'than none.',
        ),
        Divider(height: 1, color: c.hairline),
        const _RowNote(
          icon: Icons.translate_rounded,
          text:
              'Language is decided per call: the lead\'s own preference first, '
              'then the scenario below, then this default.',
        ),
      ],
    );
  }

  // ---------------------------------------------------------------------
  // Script per kind of call
  // ---------------------------------------------------------------------

  Widget _scenarioSection(NoboColors c) {
    final int custom = _scenarios.values
        .where((VoiceScenario s) => s.isCustomised)
        .length;

    return _Section(
      open: _isOpen('scripts'),
      icon: Icons.record_voice_over_rounded,
      title: 'Script per kind of call',
      subtitle:
          '$custom of ${voiceScenarioDefinitions.length} customised · the rest '
          'inherit the defaults',
      onToggle: () => _toggle('scripts'),
      children: <Widget>[
        for (int i = 0; i < voiceScenarioDefinitions.length; i++) ...<Widget>[
          if (i > 0) Divider(height: 1, color: c.hairline),
          _scenarioTile(c, voiceScenarioDefinitions[i]),
        ],
        Divider(height: 1, color: c.hairline),
        const _RowNote(
          icon: Icons.auto_awesome_outlined,
          text:
              'Which kind of call it is, is decided from the lead itself — a '
              'booking, an untouched enquiry, or two weeks of silence. No hand '
              'tagging, and a lead that gets booked moves to that script on its '
              'own.',
        ),
      ],
    );
  }

  Widget _scenarioTile(NoboColors c, VoiceScenarioDefinition def) {
    final VoiceScenario scenario = _scenarios[def.id] ?? const VoiceScenario();
    final bool open = _openScenario == def.id;
    final bool customised = scenario.isCustomised;

    return Column(
      children: <Widget>[
        InkWell(
          onTap: () => setState(() => _openScenario = open ? null : def.id),
          child: Padding(
            padding: const EdgeInsets.fromLTRB(
              NoboSpace.base,
              NoboSpace.md,
              NoboSpace.md,
              NoboSpace.md,
            ),
            child: Row(
              children: <Widget>[
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      Row(
                        children: <Widget>[
                          Flexible(
                            child: Text(
                              def.label,
                              style: NoboType.bodyStrong.copyWith(color: c.ink),
                            ),
                          ),
                          const SizedBox(width: 6),
                          NoboPill(
                            label: customised ? 'Custom' : 'Default',
                            dense: true,
                            tone: customised
                                ? NoboPillTone.brand
                                : NoboPillTone.neutral,
                          ),
                        ],
                      ),
                      const SizedBox(height: 1),
                      Text(
                        def.when,
                        style: NoboType.caption.copyWith(
                          color: c.inkTertiary,
                          fontSize: 10.5,
                          height: 1.35,
                        ),
                      ),
                    ],
                  ),
                ),
                const SizedBox(width: NoboSpace.sm),
                AnimatedRotation(
                  turns: open ? 0.25 : 0,
                  duration: NoboMotion.fast,
                  child: Icon(
                    Icons.chevron_right_rounded,
                    size: 18,
                    color: c.inkTertiary,
                  ),
                ),
              ],
            ),
          ),
        ),
        if (open)
          Padding(
            padding: const EdgeInsets.fromLTRB(
              NoboSpace.base,
              0,
              NoboSpace.base,
              NoboSpace.md,
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Text(
                  'The job of this call: ${def.purpose}',
                  style: NoboType.caption.copyWith(
                    color: c.inkSecondary,
                    height: 1.4,
                  ),
                ),
                const SizedBox(height: NoboSpace.md),
                NoboTextField(
                  controller: _openerCtl[def.id]!,
                  label: 'Opening line',
                  hint: _renderedOpener(def.starterOpener),
                  maxLines: 2,
                  onChanged: (String value) => _updateScenario(
                    def.id,
                    _scenarioFor(def.id).copyWith(firstMessage: value),
                  ),
                ),
                const SizedBox(height: NoboSpace.md),
                NoboTextField(
                  controller: _scriptCtl[def.id]!,
                  label: 'Script',
                  hint:
                      'Leave empty to use the default script.\n\n'
                      'Suggested opening: ${def.starterOpener}\n\n'
                      'Placeholders: {{name}}, {{business}}, {{products}}',
                  maxLines: 6,
                  onChanged: (String value) => _updateScenario(
                    def.id,
                    _scenarioFor(def.id).copyWith(script: value),
                  ),
                ),
                const SizedBox(height: NoboSpace.xs),
                Text(
                  (_scriptCtl[def.id]?.text.trim().isNotEmpty ?? false)
                      ? '${_wordCount(_scriptCtl[def.id]!.text)} words'
                      : 'Using the default script',
                  style: NoboType.caption.copyWith(
                    color: c.inkTertiary,
                    fontSize: 10,
                  ),
                ),
                const SizedBox(height: NoboSpace.md),
                _PickRow(
                  label: 'Voice',
                  value: scenario.voice.isEmpty
                      ? 'Inherit ($_voice)'
                      : voiceLabel(scenario.voice),
                  dense: true,
                  onTap: () => unawaited(
                    _pick<String>(
                      title: 'Voice for "${def.label}"',
                      subtitle: 'Leave it inherited to use the default voice.',
                      selected: scenario.voice,
                      options: <({String value, String label, String note})>[
                        (
                          value: '',
                          label: 'Use the default voice',
                          note: voiceLabel(_voice),
                        ),
                        for (final ({String value, String label, String tone}) v
                            in voiceChoices)
                          (value: v.value, label: v.label, note: v.tone),
                      ],
                      onPicked: (String value) => _updateScenario(
                        def.id,
                        _scenarioFor(def.id).copyWith(voice: value),
                      ),
                    ),
                  ),
                ),
                Divider(height: 1, color: c.hairline),
                _PickRow(
                  label: 'Language',
                  value: scenario.language.isEmpty
                      ? 'Inherit (${languageLabel(_language)})'
                      : languageLabel(scenario.language),
                  dense: true,
                  onTap: () => unawaited(
                    _pick<String>(
                      title: 'Language for "${def.label}"',
                      subtitle: 'Leave it inherited to use the default.',
                      selected: scenario.language,
                      options: <({String value, String label, String note})>[
                        (
                          value: '',
                          label: 'Use the default',
                          note: languageLabel(_language),
                        ),
                        for (final ({String value, String label, String note}) l
                            in callingLanguages)
                          (value: l.value, label: l.label, note: l.note),
                      ],
                      onPicked: (String value) => _updateScenario(
                        def.id,
                        _scenarioFor(def.id).copyWith(language: value),
                      ),
                    ),
                  ),
                ),
                if (customised) ...<Widget>[
                  const SizedBox(height: NoboSpace.sm),
                  Align(
                    alignment: Alignment.centerLeft,
                    child: NoboButton(
                      label: 'Reset to default',
                      variant: NoboButtonVariant.ghost,
                      size: NoboButtonSize.small,
                      icon: Icons.restart_alt_rounded,
                      onPressed: () => _resetScenario(def.id),
                    ),
                  ),
                ],
              ],
            ),
          ),
      ],
    );
  }

  /// The stored override for a scenario, or the empty (fully inherited) one.
  ///
  /// Every edit goes through this rather than through a value captured when the
  /// row was built, so two edits in one frame cannot lose each other.
  VoiceScenario _scenarioFor(String id) =>
      _scenarios[id] ?? const VoiceScenario();

  /// Saves a scenario edit, dropping it entirely once every field is blank so
  /// the stored JSON never keeps an empty override.
  void _updateScenario(String id, VoiceScenario scenario) {
    setState(() {
      final Map<String, VoiceScenario> next = <String, VoiceScenario>{
        ..._scenarios,
      };
      if (scenario.isCustomised) {
        next[id] = scenario;
      } else {
        next.remove(id);
      }
      _scenarios = next;
    });
  }

  void _resetScenario(String id) {
    _scriptCtl[id]?.clear();
    _openerCtl[id]?.clear();
    setState(() {
      final Map<String, VoiceScenario> next = <String, VoiceScenario>{
        ..._scenarios,
      };
      next.remove(id);
      _scenarios = next;
    });
  }

  // ---------------------------------------------------------------------
  // Call behaviour
  // ---------------------------------------------------------------------

  Widget _behaviourSection(NoboColors c, VoiceAgentSettingsData data) {
    final bool dirty = _isDirty(data);

    return _Section(
      open: _isOpen('behaviour'),
      icon: Icons.tune_rounded,
      title: 'Call behaviour',
      subtitle: 'When the agent dials by itself, and how many calls at once',
      onToggle: () => _toggle('behaviour'),
      children: <Widget>[
        Padding(
          padding: const EdgeInsets.fromLTRB(
            NoboSpace.base,
            NoboSpace.md,
            NoboSpace.base,
            NoboSpace.md,
          ),
          child: Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Text(
                      'Auto call new leads',
                      style: NoboType.body.copyWith(color: c.ink),
                    ),
                    const SizedBox(height: 2),
                    Text(
                      'Dials the moment a new lead lands in the CRM, instead of '
                      'waiting for a campaign or a button.',
                      style: NoboType.caption.copyWith(
                        color: c.inkSecondary,
                        fontSize: 10.5,
                        height: 1.4,
                      ),
                    ),
                  ],
                ),
              ),
              const SizedBox(width: NoboSpace.md),
              Switch.adaptive(
                value: _autoCall,
                onChanged: data.isDemo
                    ? null
                    : (bool value) => setState(() => _autoCall = value),
              ),
            ],
          ),
        ),
        Divider(height: 1, color: c.hairline),
        _MetaRow(
          label: 'Concurrent calls',
          value: '${data.concurrencyLimit} at a time',
          note: 'Set by your plan on the server — not editable here.',
        ),
        Divider(height: 1, color: c.hairline),
        _MetaRow(
          label: 'Calls started per second',
          value: '${data.cpsLimit}/s',
          note: 'The dialler\'s rate limit, also set server-side.',
        ),
        Divider(height: 1, color: c.hairline),
        Padding(
          padding: const EdgeInsets.all(NoboSpace.base),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              NoboButton(
                label: data.isDemo
                    ? 'Sample data — saving is off'
                    : dirty
                    ? 'Save changes'
                    : 'Saved',
                icon: dirty
                    ? Icons.save_outlined
                    : Icons.check_circle_outline_rounded,
                expand: true,
                loading: _saving,
                onPressed: data.isDemo || !dirty || _saving
                    ? null
                    : () => unawaited(_save()),
              ),
              const SizedBox(height: NoboSpace.sm),
              Text(
                !data.telephonyRowKnown && !data.isDemo
                    ? 'Saving is blocked: the auto-call column could not be '
                          'read, and saving would switch it off. Pull down to '
                          'refresh.'
                    : 'Saves the provider, the Twilio credentials, the voice, '
                          'the language, every script above and the auto-call '
                          'switch. The engine panel below saves on its own.',
                style: NoboType.caption.copyWith(
                  color: !data.telephonyRowKnown && !data.isDemo
                      ? c.caution
                      : c.inkTertiary,
                  fontSize: 10,
                  height: 1.4,
                ),
              ),
            ],
          ),
        ),
      ],
    );
  }

  // ---------------------------------------------------------------------
  // Voice engine (Sarvam)
  // ---------------------------------------------------------------------

  Widget _engineSection(NoboColors c, VoiceAgentSettingsData data) {
    final bool admin = _isPlatformAdmin;
    final VoiceEngineConfig? config = _engine;

    return _Section(
      open: _isOpen('engine'),
      icon: Icons.memory_rounded,
      title: 'Voice engine',
      subtitle: data.sarvamEngine
          ? 'Sarvam Samvaad answers this account\'s calls'
          : 'Gemini 3.1 Flash Live answers this account\'s calls',
      trailing: const NoboPill(
        label: 'Super admin',
        dense: true,
        tone: NoboPillTone.neutral,
      ),
      onToggle: () => _toggle('engine'),
      children: <Widget>[
        Padding(
          padding: const EdgeInsets.fromLTRB(
            NoboSpace.base,
            NoboSpace.sm,
            NoboSpace.base,
            NoboSpace.md,
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Text(
                'Which brain answers the phone. Gemini Live runs through our own '
                'carrier and bridge; Sarvam runs the whole call — telephony, '
                'listening, thinking and speaking — on their side.',
                style: NoboType.caption.copyWith(
                  color: c.inkSecondary,
                  height: 1.4,
                ),
              ),
              const SizedBox(height: NoboSpace.md),
              if (!admin)
                const _Note(
                  tone: _NoteTone.neutral,
                  icon: Icons.lock_outline_rounded,
                  text:
                      'Only a Super Admin can switch the engine. The route '
                      'refuses anyone else independently, so hiding the switch '
                      'is courtesy rather than the permission itself.',
                )
              else ...<Widget>[
                NoboSegmented<String>(
                  selected: config?.engine ?? data.voiceEngine,
                  onChanged: _engineBusy
                      ? (String _) {}
                      : (String value) => unawaited(_switchEngine(value)),
                  segments: const <({String value, String label})>[
                    (value: 'gemini_live', label: 'Gemini Live'),
                    (value: 'sarvam', label: 'Sarvam'),
                  ],
                ),
                const SizedBox(height: NoboSpace.sm),
                Row(
                  children: <Widget>[
                    if (_engineBusy) ...<Widget>[
                      const NoboMarkLoader(size: 14),

                      const SizedBox(width: NoboSpace.sm),
                    ],
                    Flexible(
                      child: Text(
                        _engineStatusLine(config, data),
                        style: NoboType.caption.copyWith(
                          color:
                              (config?.ready ?? false) ||
                                  (config?.engine ?? data.voiceEngine) ==
                                      'gemini_live'
                              ? c.positive
                              : c.caution,
                          height: 1.35,
                        ),
                      ),
                    ),
                  ],
                ),
                if (_engineNote != null) ...<Widget>[
                  const SizedBox(height: NoboSpace.sm),
                  _Note(
                    tone: _NoteTone.neutral,
                    icon: Icons.info_outline_rounded,
                    text: _engineNote!,
                  ),
                ],
              ],
            ],
          ),
        ),
        if (admin) ...<Widget>[
          Divider(height: 1, color: c.hairline),
          _engineBody(c, data, config),
        ],
      ],
    );
  }

  String _engineStatusLine(
    VoiceEngineConfig? config,
    VoiceAgentSettingsData data,
  ) {
    final String engine = config?.engine ?? data.voiceEngine;
    if (engine == 'gemini_live') return 'Current engine · ready';
    if (config == null) return 'Sarvam state unavailable';
    if (config.ready) return 'Sarvam ready';
    return 'Not configured — ${config.missing.length} field'
        '${config.missing.length == 1 ? '' : 's'} missing';
  }

  Widget _engineBody(
    NoboColors c,
    VoiceAgentSettingsData data,
    VoiceEngineConfig? config,
  ) {
    if (_engineLoading) {
      return Padding(
        padding: const EdgeInsets.all(NoboSpace.base),
        child: Column(
          children: <Widget>[
            const NoboSkeleton(height: 12),
            const SizedBox(height: NoboSpace.sm),
            const NoboSkeleton(width: 200, height: 12),
            const SizedBox(height: NoboSpace.md),
            Text(
              'Reading the Sarvam workspace…',
              style: NoboType.caption.copyWith(color: c.inkTertiary),
            ),
          ],
        ),
      );
    }

    if (_engineError != null) {
      return Padding(
        padding: const EdgeInsets.all(NoboSpace.base),
        child: Column(
          children: <Widget>[
            NoboInlineError(message: mapError(_engineError!).message),
            const SizedBox(height: NoboSpace.sm),
            NoboButton(
              label: 'Try again',
              variant: NoboButtonVariant.tonal,
              size: NoboButtonSize.small,
              icon: Icons.refresh_rounded,
              onPressed: () => unawaited(_loadEngine()),
            ),
          ],
        ),
      );
    }

    if (config == null) {
      return Padding(
        padding: const EdgeInsets.all(NoboSpace.sm),
        child: NoboEmptyState(
          compact: true,
          icon: Icons.shield_outlined,
          title: 'Sarvam panel not available',
          message:
              'This account cannot read the Sarvam workspace: the config route '
              'is gated to platform staff. Nothing here is broken — the switch '
              'simply is not yours to flip.',
          actionLabel: 'Try again',
          onAction: () => unawaited(_loadEngine()),
        ),
      );
    }

    final SarvamWorkspace platform = config.platform;

    return Column(
      children: <Widget>[
        if (config.missing.isNotEmpty)
          Padding(
            padding: const EdgeInsets.fromLTRB(
              NoboSpace.base,
              NoboSpace.md,
              NoboSpace.base,
              0,
            ),
            child: _Note(
              tone: _NoteTone.caution,
              icon: Icons.warning_amber_rounded,
              text:
                  'Calls will fail until these are set: '
                  '${config.missing.join(', ')}. They all come from the Sarvam '
                  'workspace — organisation and workspace id from the dashboard '
                  'URL, agent id and version from the agent menu, connection id '
                  'and number under Deploy → Phone Numbers.',
            ),
          ),
        if (config.signedDeliveries)
          Padding(
            padding: const EdgeInsets.fromLTRB(
              NoboSpace.base,
              NoboSpace.md,
              NoboSpace.base,
              0,
            ),
            child: _Note(
              tone: _NoteTone.good,
              icon: Icons.verified_user_outlined,
              text:
                  'Call results are HMAC-signed and verified before a call, a '
                  'transcript or a credit charge is written. Webhook: '
                  '${config.webhookLabel}.',
            ),
          )
        else
          const Padding(
            padding: EdgeInsets.fromLTRB(
              NoboSpace.base,
              NoboSpace.md,
              NoboSpace.base,
              0,
            ),
            child: _Note(
              tone: _NoteTone.caution,
              icon: Icons.shield_outlined,
              text:
                  'The call-results webhook is not registered, so deliveries '
                  'arrive unsigned. Registering it is a web-dashboard action; '
                  'it is what makes Sarvam sign every result.',
            ),
          ),
        Padding(
          padding: const EdgeInsets.fromLTRB(
            NoboSpace.base,
            NoboSpace.md,
            NoboSpace.base,
            NoboSpace.xs,
          ),
          child: Row(
            children: <Widget>[
              Expanded(
                child: Text(
                  'SARVAM WORKSPACE',
                  style: NoboType.micro.copyWith(
                    color: c.inkTertiary,
                    fontSize: 9.5,
                    letterSpacing: 0.7,
                  ),
                ),
              ),
              GestureDetector(
                onTap: () => unawaited(_openWeb(config.consoleWorkspace)),
                behavior: HitTestBehavior.opaque,
                child: Row(
                  children: <Widget>[
                    Text(
                      'Console',
                      style: NoboType.caption.copyWith(
                        color: c.primary,
                        fontSize: 10.5,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                    const SizedBox(width: 3),
                    Icon(Icons.open_in_new_rounded, size: 11, color: c.primary),
                  ],
                ),
              ),
            ],
          ),
        ),
        Padding(
          padding: const EdgeInsets.fromLTRB(
            NoboSpace.base,
            0,
            NoboSpace.base,
            NoboSpace.md,
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              NoboTextField(
                controller: _apiKey,
                label: platform.apiKeySet
                    ? 'API key (${platform.apiKeyMask} stored)'
                    : 'API key',
                hint: platform.apiKeySet
                    ? 'Leave blank to keep the stored key'
                    : 'sk_samvaad_…',
                obscure: true,
              ),
              const SizedBox(height: NoboSpace.md),
              NoboTextField(
                controller: _orgId,
                label: 'Organisation ID',
                hint: '01a22610-…',
              ),
              const SizedBox(height: NoboSpace.md),
              NoboTextField(
                controller: _workspaceId,
                label: 'Workspace ID',
                hint: '01a22610-…',
              ),
              const SizedBox(height: NoboSpace.md),
              Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Expanded(
                    flex: 3,
                    child: NoboTextField(
                      controller: _appId,
                      label: 'Agent ID',
                      hint: 'From the agent menu',
                    ),
                  ),
                  const SizedBox(width: NoboSpace.md),
                  Expanded(
                    flex: 2,
                    child: NoboTextField(
                      controller: _appVersion,
                      label: 'Version',
                      hint: '1',
                      keyboardType: TextInputType.number,
                    ),
                  ),
                ],
              ),
              const SizedBox(height: NoboSpace.md),
              NoboTextField(
                controller: _connectionId,
                label: 'Telephony connection ID',
                hint: 'Deploy → Phone Numbers',
              ),
              const SizedBox(height: NoboSpace.md),
              NoboTextField(
                controller: _agentNumber,
                label: 'Agent phone number',
                hint: '+91…',
                keyboardType: TextInputType.phone,
              ),
              const SizedBox(height: NoboSpace.md),
              _PickRow(
                label: 'Starting language',
                value: _sarvamLanguage,
                dense: true,
                onTap: () => unawaited(
                  _pick<String>(
                    title: 'Sarvam starting language',
                    subtitle:
                        'Sarvam picks the speaker from this language and keeps '
                        'it for the whole call.',
                    selected: _sarvamLanguage,
                    options: <({String value, String label, String note})>[
                      for (final ({
                            String label,
                            bool voiceReady,
                            String? exampleVoice,
                          })
                          l
                          in sarvamLanguages)
                        (
                          value: l.label,
                          label: l.label,
                          note: l.voiceReady
                              ? 'Voice in the catalogue${l.exampleVoice == null ? '' : ' · e.g. ${l.exampleVoice}'}'
                              : 'No native voice documented yet',
                        ),
                    ],
                    onPicked: (String value) =>
                        setState(() => _sarvamLanguage = value),
                  ),
                ),
              ),
              if (!sarvamLanguageReady(_sarvamLanguage)) ...<Widget>[
                const SizedBox(height: NoboSpace.sm),
                _Note(
                  tone: _NoteTone.danger,
                  icon: Icons.warning_amber_rounded,
                  text:
                      '$_sarvamLanguage has no voice of its own in Sarvam\'s '
                      'catalogue, so these calls are spoken by the default '
                      '(Hindi) speaker — the "robotic" sound. Map a '
                      '$_sarvamLanguage speaker under the agent\'s per-language '
                      'voices, or start these calls in Hindi.',
                ),
              ],
              const SizedBox(height: NoboSpace.sm),
              Text(
                sarvamVoiceBindingRule,
                style: NoboType.caption.copyWith(
                  color: c.inkTertiary,
                  fontSize: 10,
                  height: 1.4,
                ),
              ),
              const SizedBox(height: NoboSpace.md),
              Row(
                children: <Widget>[
                  Expanded(
                    child: NoboButton(
                      label: 'Save workspace',
                      size: NoboButtonSize.small,
                      loading: _engineBusy,
                      onPressed: _engineBusy
                          ? null
                          : () => unawaited(_saveSarvamWorkspace()),
                    ),
                  ),
                  const SizedBox(width: NoboSpace.sm),
                  NoboIconButton(
                    icon: Icons.refresh_rounded,
                    size: 36,
                    tooltip: 'Re-read the workspace',
                    onPressed: _engineBusy
                        ? null
                        : () => unawaited(_loadEngine()),
                  ),
                ],
              ),
            ],
          ),
        ),
        Divider(height: 1, color: c.hairline),
        const _RowNote(
          icon: Icons.phone_callback_outlined,
          text:
              'Test connection, place a test call and allot a number to an '
              'agent all live on the web dashboard. They hit Sarvam directly, '
              'and this screen will not fake a green tick for them.',
        ),
      ],
    );
  }

  // ---------------------------------------------------------------------
  // What is not here
  // ---------------------------------------------------------------------

  Widget _webOnlyCard(NoboColors c) {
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
                Icon(
                  Icons.open_in_browser_rounded,
                  size: 15,
                  color: c.inkSecondary,
                ),
                const SizedBox(width: NoboSpace.sm),
                Flexible(
                  child: Text(
                    'Still on the web dashboard',
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: NoboType.label.copyWith(color: c.ink),
                  ),
                ),
              ],
            ),
            const SizedBox(height: NoboSpace.sm),
            Text(
              'Everything above saves for real. These four do not exist in the '
              'app yet, and each needs something a phone client cannot do:',
              style: NoboType.caption.copyWith(
                color: c.inkSecondary,
                height: 1.45,
              ),
            ),
            const SizedBox(height: NoboSpace.md),
            const _WebOnlyRow(
              icon: Icons.badge_outlined,
              text:
                  'TRAI KYC: registering the sub-account and uploading the '
                  'documents is a browser flow against Vobiz.',
            ),
            const _WebOnlyRow(
              icon: Icons.confirmation_number_outlined,
              text:
                  'Claiming or releasing a 79-series number from the shared pool '
                  '(one free line per account).',
            ),
            const _WebOnlyRow(
              icon: Icons.play_circle_outline_rounded,
              text:
                  'Voice samples, both the default and per-scenario previews — '
                  'the app has no audio pipeline for them.',
            ),
            const _WebOnlyRow(
              icon: Icons.campaign_outlined,
              text:
                  'Calling campaigns: creating, launching, pausing and reading '
                  'the per-lead results of a bulk dial.',
            ),
            const SizedBox(height: NoboSpace.md),
            NoboButton(
              label: 'Open on the web',
              variant: NoboButtonVariant.outline,
              size: NoboButtonSize.small,
              icon: Icons.open_in_new_rounded,
              expand: true,
              onPressed: () => unawaited(_openWeb(voiceAgentWebPage)),
            ),
          ],
        ),
      ),
    );
  }

  // ---------------------------------------------------------------------
  // Draft helpers
  // ---------------------------------------------------------------------

  bool _isDirty(VoiceAgentSettingsData data) {
    if (_provider != data.telephonyProvider) return true;
    if (_voice != data.voiceName) return true;
    if (_language != data.defaultLanguage) return true;
    if (_autoCall != data.autoCallNewLeads) return true;
    if (_twilioSid.text.trim() != data.twilioSid) return true;
    if (_twilioToken.text.trim() != data.twilioToken) return true;
    if (_twilioNumber.text.trim() != data.twilioNumber) return true;
    if (_scenarios.length != data.scenarios.length) return true;
    for (final MapEntry<String, VoiceScenario> entry in _scenarios.entries) {
      final VoiceScenario? stored = data.scenarios[entry.key];
      if (stored == null) return true;
      if (stored.script != entry.value.script ||
          stored.firstMessage != entry.value.firstMessage ||
          stored.voice != entry.value.voice ||
          stored.language != entry.value.language) {
        return true;
      }
    }
    return false;
  }

  static String _credits(double value) {
    final String text = value == value.roundToDouble()
        ? value.toStringAsFixed(0)
        : value.toStringAsFixed(2);
    final int dot = text.indexOf('.');
    final String whole = dot < 0 ? text : text.substring(0, dot);
    final String rest = dot < 0 ? '' : text.substring(dot);
    final StringBuffer out = StringBuffer();
    for (int i = 0; i < whole.length; i++) {
      if (i > 0 && (whole.length - i) % 3 == 0) out.write(',');
      out.write(whole[i]);
    }
    return '$out$rest';
  }

  static String _kycLabel(String status) => switch (status) {
    'verified' => 'verified',
    'pending' => 'pending',
    'rejected' => 'rejected',
    _ => 'not started',
  };

  static int _wordCount(String text) => text
      .trim()
      .split(RegExp(r'\s+'))
      .where((String w) => w.isNotEmpty)
      .length;

  /// The scenario's opener with the placeholders filled in, so the hint reads as
  /// a real sentence instead of `{{name}}`.
  static String _renderedOpener(String opener) => opener
      .replaceAll(RegExp(r'\{\{\s*name\s*\}\}', caseSensitive: false), 'Gagan')
      .replaceAll(
        RegExp(r'\{\{\s*business\s*\}\}', caseSensitive: false),
        'your business',
      )
      .replaceAll(
        RegExp(r'\{\{\s*products\s*\}\}', caseSensitive: false),
        'your projects',
      );
}

// ---------------------------------------------------------------------------
// Shared pieces
// ---------------------------------------------------------------------------

enum _NoteTone { neutral, good, caution, danger }

/// A collapsible settings section: a header you can tap, and a body that only
/// takes space when it is open.
class _Section extends StatelessWidget {
  const _Section({
    required this.open,
    required this.icon,
    required this.title,
    required this.subtitle,
    required this.onToggle,
    required this.children,
    this.trailing,
  });

  final bool open;
  final IconData icon;
  final String title;
  final String subtitle;
  final VoidCallback onToggle;
  final List<Widget> children;
  final Widget? trailing;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return NoboCard(
      padding: EdgeInsets.zero,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          InkWell(
            onTap: onToggle,
            child: Padding(
              padding: const EdgeInsets.fromLTRB(
                NoboSpace.base,
                NoboSpace.md,
                NoboSpace.md,
                NoboSpace.md,
              ),
              child: Row(
                children: <Widget>[
                  Icon(icon, size: 16, color: c.inkSecondary),
                  const SizedBox(width: NoboSpace.sm),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: <Widget>[
                        Row(
                          children: <Widget>[
                            Flexible(
                              child: Text(
                                title,
                                style: NoboType.bodyStrong.copyWith(
                                  color: c.ink,
                                  fontWeight: FontWeight.w700,
                                ),
                              ),
                            ),
                            if (trailing != null) ...<Widget>[
                              const SizedBox(width: 6),
                              trailing!,
                            ],
                          ],
                        ),
                        Text(
                          subtitle,
                          style: NoboType.caption.copyWith(
                            color: c.inkTertiary,
                            fontSize: 10.5,
                            height: 1.35,
                          ),
                        ),
                      ],
                    ),
                  ),
                  const SizedBox(width: NoboSpace.sm),
                  AnimatedRotation(
                    turns: open ? 0.5 : 0,
                    duration: NoboMotion.fast,
                    child: Icon(
                      Icons.expand_more_rounded,
                      size: 18,
                      color: c.inkTertiary,
                    ),
                  ),
                ],
              ),
            ),
          ),
          if (open) ...<Widget>[
            Divider(height: 1, color: c.hairline),
            ...children,
          ],
        ],
      ),
    );
  }
}

/// Label on the left, current value on the right, chevron — the phone form of a
/// web `<select>`.
class _PickRow extends StatelessWidget {
  const _PickRow({
    required this.label,
    required this.value,
    required this.onTap,
    this.dense = false,
  });

  final String label;
  final String value;
  final VoidCallback onTap;
  final bool dense;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return InkWell(
      onTap: onTap,
      child: Padding(
        padding: EdgeInsets.symmetric(
          horizontal: NoboSpace.base,
          vertical: dense ? NoboSpace.sm : NoboSpace.md,
        ),
        child: Row(
          children: <Widget>[
            Expanded(
              child: Text(label, style: NoboType.body.copyWith(color: c.ink)),
            ),
            const SizedBox(width: NoboSpace.sm),
            Flexible(
              child: Text(
                value,
                textAlign: TextAlign.right,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: NoboType.label.copyWith(color: c.primary),
              ),
            ),
            const SizedBox(width: 2),
            Icon(Icons.chevron_right_rounded, size: 16, color: c.inkTertiary),
          ],
        ),
      ),
    );
  }
}

/// A read-only label/value pair with a line of explanation underneath.
class _MetaRow extends StatelessWidget {
  const _MetaRow({
    required this.label,
    required this.value,
    required this.note,
  });

  final String label;
  final String value;
  final String note;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Padding(
      padding: const EdgeInsets.symmetric(
        horizontal: NoboSpace.base,
        vertical: NoboSpace.md,
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Expanded(
                child: Text(label, style: NoboType.body.copyWith(color: c.ink)),
              ),
              const SizedBox(width: NoboSpace.sm),
              Text(
                value,
                style: NoboType.numeric(
                  NoboType.label.copyWith(color: c.inkSecondary),
                ),
              ),
            ],
          ),
          const SizedBox(height: 1),
          Text(
            note,
            style: NoboType.caption.copyWith(
              color: c.inkTertiary,
              fontSize: 10,
              height: 1.35,
            ),
          ),
        ],
      ),
    );
  }
}

/// One line inside the status block: tiny uppercase label, value on the right.
class _MetaLine extends StatelessWidget {
  const _MetaLine({
    required this.label,
    required this.value,
    required this.valueColor,
    this.mono = false,
    this.strong = false,
    this.trailing,
  });

  final String label;
  final String value;
  final Color valueColor;
  final bool mono;
  final bool strong;
  final Widget? trailing;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 3),
      child: Row(
        children: <Widget>[
          Text(
            label.toUpperCase(),
            style: NoboType.micro.copyWith(
              color: c.inkTertiary,
              fontSize: 9,
              letterSpacing: 0.5,
            ),
          ),
          const Spacer(),
          Flexible(
            child: Text(
              value,
              textAlign: TextAlign.right,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: NoboType.label.copyWith(
                color: valueColor,
                fontSize: 11.5,
                fontWeight: strong ? FontWeight.w700 : FontWeight.w600,
                fontFeatures: mono
                    ? const <FontFeature>[FontFeature.tabularFigures()]
                    : null,
                letterSpacing: mono ? 0.4 : null,
              ),
            ),
          ),
          if (trailing != null) trailing!,
        ],
      ),
    );
  }
}

/// An inset explanation — amber for a caution, rose for a hard warning.
class _Note extends StatelessWidget {
  const _Note({required this.tone, required this.icon, required this.text});

  final _NoteTone tone;
  final IconData icon;
  final String text;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final (Color fg, Color bg) = switch (tone) {
      _NoteTone.good => (c.positive, c.positiveWash),
      _NoteTone.caution => (c.caution, c.cautionWash),
      _NoteTone.danger => (c.danger, c.dangerWash),
      _NoteTone.neutral => (c.inkSecondary, c.surfaceSunken),
    };

    return Container(
      padding: const EdgeInsets.symmetric(
        horizontal: NoboSpace.md,
        vertical: NoboSpace.sm,
      ),
      decoration: BoxDecoration(
        color: bg,
        borderRadius: BorderRadius.circular(NoboRadius.sm),
      ),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Icon(icon, size: 13, color: fg),
          const SizedBox(width: NoboSpace.sm),
          Expanded(
            child: Text(
              text,
              style: NoboType.caption.copyWith(
                color: fg,
                fontSize: 10.5,
                height: 1.4,
              ),
            ),
          ),
        ],
      ),
    );
  }
}

/// A note that spans the full width of a section, between hairlines.
class _RowNote extends StatelessWidget {
  const _RowNote({required this.icon, required this.text});

  final IconData icon;
  final String text;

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
          Icon(icon, size: 13, color: c.inkTertiary),
          const SizedBox(width: NoboSpace.sm),
          Expanded(
            child: Text(
              text,
              style: NoboType.caption.copyWith(
                color: c.inkTertiary,
                fontSize: 10.5,
                height: 1.4,
              ),
            ),
          ),
        ],
      ),
    );
  }
}

class _WebOnlyRow extends StatelessWidget {
  const _WebOnlyRow({required this.icon, required this.text});

  final IconData icon;
  final String text;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Padding(
      padding: const EdgeInsets.only(bottom: NoboSpace.sm),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Icon(icon, size: 13, color: c.inkTertiary),
          const SizedBox(width: NoboSpace.sm),
          Expanded(
            child: Text(
              text,
              style: NoboType.caption.copyWith(
                color: c.inkSecondary,
                fontSize: 10.5,
                height: 1.4,
              ),
            ),
          ),
        ],
      ),
    );
  }
}

/// The KYC block: what TRAI verification this account has, and where the rest of
/// it happens.
class _KycBlock extends StatelessWidget {
  const _KycBlock({required this.data});

  final VoiceAgentSettingsData data;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final bool verified = data.kycVerified;
    final bool pending = data.kycStatus == 'pending';

    return Padding(
      padding: const EdgeInsets.fromLTRB(
        NoboSpace.base,
        NoboSpace.md,
        NoboSpace.base,
        NoboSpace.md,
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Icon(
                verified ? Icons.verified_rounded : Icons.badge_outlined,
                size: 15,
                color: verified ? c.positive : c.caution,
              ),
              const SizedBox(width: NoboSpace.sm),
              Expanded(
                child: Text(
                  'Telecom KYC',
                  style: NoboType.bodyStrong.copyWith(color: c.ink),
                ),
              ),
              NoboPill(
                label: verified
                    ? 'Verified'
                    : pending
                    ? 'TRAI pending'
                    : 'Not started',
                dense: true,
                tone: verified ? NoboPillTone.positive : NoboPillTone.caution,
              ),
            ],
          ),
          const SizedBox(height: 3),
          Text(
            verified
                ? (data.kycType == 'business'
                      ? 'Business profile verified'
                      : 'Individual profile verified')
                : 'Mandatory TRAI verification for a dedicated outbound line. '
                      'Calls still go out on the shared pool without it.',
            style: NoboType.caption.copyWith(
              color: c.inkSecondary,
              fontSize: 10.5,
              height: 1.4,
            ),
          ),
          if (verified || pending) ...<Widget>[
            const SizedBox(height: NoboSpace.sm),
            _kv(c, 'Name', data.kycName.isEmpty ? '—' : data.kycName),
            _kv(c, 'Email', data.kycEmail.isEmpty ? '—' : data.kycEmail),
            if (data.kycSubAccountId.isNotEmpty)
              _kv(c, 'Sub-account', data.kycSubAccountId, mono: true),
          ],
          if (!verified) ...<Widget>[
            const SizedBox(height: NoboSpace.sm),
            const _Note(
              tone: _NoteTone.caution,
              icon: Icons.open_in_browser_rounded,
              text:
                  'KYC registration and document upload run in the browser — '
                  'they need file uploads and the Vobiz signup iframe, neither '
                  'of which this client can host.',
            ),
          ],
        ],
      ),
    );
  }

  Widget _kv(NoboColors c, String label, String value, {bool mono = false}) {
    return Padding(
      padding: const EdgeInsets.only(bottom: 2),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          SizedBox(
            width: 74,
            child: Text(
              label,
              style: NoboType.caption.copyWith(
                color: c.inkTertiary,
                fontSize: 10,
              ),
            ),
          ),
          Expanded(
            child: Text(
              value,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: NoboType.caption.copyWith(
                color: c.ink,
                fontSize: 10.5,
                fontWeight: FontWeight.w600,
                fontFeatures: mono
                    ? const <FontFeature>[FontFeature.tabularFigures()]
                    : null,
              ),
            ),
          ),
        ],
      ),
    );
  }
}

/// The Vobiz line: one free DID per account, from a shared 79-series pool.
class _VobizLineBlock extends StatelessWidget {
  const _VobizLineBlock({required this.data});

  final VoiceAgentSettingsData data;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final bool hasLine = data.vobizNumber.isNotEmpty;

    if (!hasLine) {
      return Padding(
        padding: const EdgeInsets.all(NoboSpace.sm),
        child: NoboEmptyState(
          compact: true,
          icon: Icons.phone_disabled_rounded,
          title: 'No calling line yet',
          message:
              'Every account includes one free 79-series line from the shared '
              'Vobiz pool. Claiming it happens in the web dashboard, because '
              'provisioning talks to Vobiz directly.',
          actionLabel: 'Browse lines on the web',
          onAction: () => unawaited(
            launchUrl(
              Uri.parse(voiceAgentWebPage),
              mode: LaunchMode.externalApplication,
            ),
          ),
        ),
      );
    }

    return Padding(
      padding: const EdgeInsets.fromLTRB(
        NoboSpace.base,
        NoboSpace.md,
        NoboSpace.base,
        NoboSpace.md,
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Expanded(
                child: Text(
                  'VIRTUAL CALLING LINE',
                  style: NoboType.micro.copyWith(
                    color: c.inkTertiary,
                    fontSize: 9.5,
                    letterSpacing: 0.7,
                  ),
                ),
              ),
              const NoboPill(
                label: '1 of 1 claimed',
                dense: true,
                tone: NoboPillTone.neutral,
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.sm),
          Row(
            children: <Widget>[
              Icon(Icons.call_rounded, size: 15, color: c.positive),
              const SizedBox(width: NoboSpace.sm),
              Flexible(
                child: Text(
                  data.vobizNumber,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: NoboType.numeric(
                    NoboType.subtitle.copyWith(color: c.ink),
                  ),
                ),
              ),
              const SizedBox(width: NoboSpace.sm),
              const NoboPill(
                label: 'Active',
                dense: true,
                tone: NoboPillTone.positive,
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.sm),
          Text(
            'Assigned Indian outbound number. ${data.claimedNumbers.isEmpty ? '' : '${data.claimedNumbers.length} number${data.claimedNumbers.length == 1 ? '' : 's'} already claimed platform-wide.'} '
            'Disconnecting releases it back to the pool, and that is a '
            'web-dashboard action.',
            style: NoboType.caption.copyWith(
              color: c.inkSecondary,
              fontSize: 10.5,
              height: 1.4,
            ),
          ),
        ],
      ),
    );
  }
}

/// The banner a build with no backend shows, so sample values are never mistaken
/// for a real line.
class _DemoBanner extends StatelessWidget {
  const _DemoBanner();

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Container(
      padding: const EdgeInsets.symmetric(
        horizontal: NoboSpace.md,
        vertical: NoboSpace.sm,
      ),
      decoration: BoxDecoration(
        color: c.infoWash,
        borderRadius: BorderRadius.circular(NoboRadius.sm),
      ),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Icon(Icons.science_outlined, size: 14, color: c.info),
          const SizedBox(width: NoboSpace.sm),
          Expanded(
            child: Text(
              'Demo workspace. The line, credits and KYC below are sample '
              'values and nothing on this page is saved.',
              style: NoboType.caption.copyWith(
                color: c.info,
                fontSize: 10.5,
                height: 1.4,
              ),
            ),
          ),
        ],
      ),
    );
  }
}
