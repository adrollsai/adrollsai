/// The data behind the Voice Agent settings page.
///
/// `components/VoiceAgentSettings.tsx` is the source of truth. It reads from two
/// places, and so does this:
///
///   * `GET  /api/voice/settings` — the resolved telephony state. That route is
///     where the Vobiz-vs-Twilio decision actually lives (number prefix, stored
///     provider, master-account fallback), so the app never re-derives it.
///   * one `profiles` row — the three columns that route reads but does not
///     return: `voice_twilio_sid`, `voice_twilio_token` and
///     `auto_call_new_leads`. They are needed because the route's POST writes
///     `auto_call_new_leads` on **every** save; without reading it first, editing
///     an unrelated field would silently switch the auto-dialler off.
///
/// Writes go through the same two routes the browser uses.
/// `POST /api/voice/settings` for the configuration, and
/// `POST /api/voice/sarvam/config` for the engine switch and the Sarvam
/// workspace credentials (two different scopes, one route).
library;

import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:supabase_flutter/supabase_flutter.dart';

import '../../core/providers.dart';
import '../../core/utils/json.dart';
import '../../data/remote/nobo_http.dart';
import '../../data/repositories/nobo_failure.dart';

// ---------------------------------------------------------------------------
// Calls the agent can make
// ---------------------------------------------------------------------------

/// One kind of phone call, from `lib/automation/calling-scenarios.ts`.
///
/// A scenario is not a marketing segment: it is a kind of call, decided from the
/// lead's own state (a booked appointment, an untouched enquiry, two weeks of
/// silence). Each one may override the script, the opening line, the voice and
/// the language; anything left blank is inherited from the account default.
@immutable
class VoiceScenarioDefinition {
  const VoiceScenarioDefinition({
    required this.id,
    required this.label,
    required this.when,
    required this.purpose,
    required this.starterOpener,
  });

  final String id;
  final String label;

  /// Plain words for when this call happens — shown under the label.
  final String when;

  /// What the call is for, which is what its script should achieve.
  final String purpose;

  /// A starting point offered when the owner opens the editor.
  final String starterOpener;
}

/// The four scenarios, in the web app's order.
const List<VoiceScenarioDefinition> voiceScenarioDefinitions =
    <VoiceScenarioDefinition>[
      VoiceScenarioDefinition(
        id: 'new-lead',
        label: 'A brand-new enquiry',
        when: 'They have just enquired and nobody has spoken to them yet.',
        purpose:
            'Answer fast, confirm what they want, and get a time to talk or '
            'visit.',
        starterOpener:
            'Hi {{name}}, this is calling from {{business}} about the enquiry '
            'you just sent us.',
      ),
      VoiceScenarioDefinition(
        id: 'follow-up',
        label: 'Following up',
        when: 'They were contacted before but have not booked.',
        purpose:
            'Re-open the conversation with something new, and book the next '
            'step.',
        starterOpener:
            'Hi {{name}}, it is {{business}} again — I wanted to pick up where '
            'we left off.',
      ),
      VoiceScenarioDefinition(
        id: 'booked',
        label: 'Confirming a booking',
        when: 'They already have a booking or a visit planned.',
        purpose:
            'Confirm the time, make sure they have what they need, and cut '
            'no-shows.',
        starterOpener:
            'Hi {{name}}, I am calling to confirm your booking with '
            '{{business}}.',
      ),
      VoiceScenarioDefinition(
        id: 're-engage',
        label: 'Winning back a cold lead',
        when: 'Nothing has happened for two weeks and they never said no.',
        purpose:
            'Find out whether it is dead, and either revive it or close it '
            'honestly.',
        starterOpener:
            'Hi {{name}}, it is {{business}} — it has been a while, so I did '
            'not want to assume.',
      ),
    ];

/// What one scenario overrides. Empty strings mean "inherit".
@immutable
class VoiceScenario {
  const VoiceScenario({
    this.script = '',
    this.firstMessage = '',
    this.voice = '',
    this.language = '',
  });

  final String script;
  final String firstMessage;
  final String voice;
  final String language;

  bool get isCustomised =>
      script.trim().isNotEmpty ||
      firstMessage.trim().isNotEmpty ||
      voice.trim().isNotEmpty ||
      language.trim().isNotEmpty;

  int get wordCount => script
      .trim()
      .split(RegExp(r'\s+'))
      .where((String w) => w.isNotEmpty)
      .length;

  static VoiceScenario fromJson(Map<String, dynamic> json) => VoiceScenario(
    script: jStrOr(json['script']),
    firstMessage: jStrOr(json['firstMessage']),
    voice: jStrOr(json['voice']),
    language: jStrOr(json['language']),
  );

  VoiceScenario copyWith({
    String? script,
    String? firstMessage,
    String? voice,
    String? language,
  }) => VoiceScenario(
    script: script ?? this.script,
    firstMessage: firstMessage ?? this.firstMessage,
    voice: voice ?? this.voice,
    language: language ?? this.language,
  );

  /// Only the keys that carry a value, so clearing a field restores the default
  /// rather than producing a call with nothing to say.
  Map<String, dynamic> toJson() => <String, dynamic>{
    if (script.trim().isNotEmpty) 'script': script.trim(),
    if (firstMessage.trim().isNotEmpty) 'firstMessage': firstMessage.trim(),
    if (voice.trim().isNotEmpty) 'voice': voice.trim(),
    if (language.trim().isNotEmpty) 'language': language.trim(),
  };
}

/// Reads the stored overrides tolerantly — anything unrecognised is dropped
/// rather than trusted, exactly as the web app's `parseVoiceScenarios` does.
Map<String, VoiceScenario> parseVoiceScenarios(Object? raw) {
  Object? value = raw;
  if (value is String) {
    try {
      value = jsonDecode(value);
    } catch (_) {
      return <String, VoiceScenario>{};
    }
  }
  if (value is! Map) return <String, VoiceScenario>{};

  final Map<String, VoiceScenario> out = <String, VoiceScenario>{};
  for (final VoiceScenarioDefinition def in voiceScenarioDefinitions) {
    final Object? entry = value[def.id];
    if (entry is! Map) continue;
    final VoiceScenario scenario = VoiceScenario.fromJson(jMap(entry));
    if (scenario.isCustomised) out[def.id] = scenario;
  }
  return out;
}

/// The map with empty entries removed — what gets written back to the profile.
Map<String, dynamic> compactVoiceScenarios(Map<String, VoiceScenario> raw) {
  final Map<String, dynamic> out = <String, dynamic>{};
  for (final MapEntry<String, VoiceScenario> entry in raw.entries) {
    if (!entry.value.isCustomised) continue;
    out[entry.key] = entry.value.toJson();
  }
  return out;
}

// ---------------------------------------------------------------------------
// Choices the web form offers
// ---------------------------------------------------------------------------

/// The five voices the account default can be set to (Gemini Live voices).
const List<({String value, String label, String tone})> voiceChoices =
    <({String value, String label, String tone})>[
      (value: 'Aoede', label: 'Aoede', tone: 'Warm female'),
      (value: 'Kore', label: 'Kore', tone: 'Young female'),
      (value: 'Charon', label: 'Charon', tone: 'Warm male'),
      (value: 'Fenrir', label: 'Fenrir', tone: 'Deep male'),
      (value: 'Puck', label: 'Puck', tone: 'Energetic male'),
    ];

/// Calling languages, in the web app's order. `hinglish` is the default because
/// it is what most Indian real-estate audiences actually answer in.
const List<({String value, String label, String note})> callingLanguages =
    <({String value, String label, String note})>[
      (
        value: 'hinglish',
        label: 'Hinglish',
        note: 'Hindi and English mixed — recommended default',
      ),
      (
        value: 'english',
        label: 'Indian English',
        note: 'Urban professional cadence',
      ),
      (value: 'hindi', label: 'Hindi', note: 'Conversational Hindi'),
      (value: 'punjabi', label: 'Punjabi', note: 'Punjabi'),
      (value: 'kannada', label: 'Kannada', note: 'Kannada'),
      (value: 'telugu', label: 'Telugu', note: 'Telugu'),
      (value: 'tamil', label: 'Tamil', note: 'Tamil'),
      (value: 'marathi', label: 'Marathi', note: 'Marathi'),
      (value: 'gujarati', label: 'Gujarati', note: 'Gujarati'),
      (value: 'bengali', label: 'Bengali', note: 'Bengali'),
    ];

String languageLabel(String value) {
  for (final ({String value, String label, String note}) entry
      in callingLanguages) {
    if (entry.value == value) return entry.label;
  }
  return value.isEmpty ? 'Hinglish' : value;
}

String voiceLabel(String value) {
  for (final ({String value, String label, String tone}) entry
      in voiceChoices) {
    if (entry.value == value) return '${entry.label} (${entry.tone})';
  }
  return value.isEmpty ? 'Aoede' : value;
}

/// Sarvam's starting languages, with whether their docs actually name a voice
/// for it.
///
/// This matters more than it looks. Sarvam picks the speaker from the call's
/// STARTING language and keeps it for the whole call, so a language with no
/// mapped speaker is spoken by the Hindi voice — which is what "robotic Punjabi"
/// sounds like. Only the languages their documentation names a voice for are
/// marked ready here.
const List<({String label, bool voiceReady, String? exampleVoice})>
sarvamLanguages = <({String label, bool voiceReady, String? exampleVoice})>[
  (label: 'Hindi', voiceReady: true, exampleVoice: 'Mansi'),
  (label: 'English', voiceReady: true, exampleVoice: 'Arjun Bhatt'),
  (label: 'Bengali', voiceReady: false, exampleVoice: null),
  (label: 'Gujarati', voiceReady: true, exampleVoice: 'Pooja'),
  (label: 'Kannada', voiceReady: false, exampleVoice: null),
  (label: 'Malayalam', voiceReady: false, exampleVoice: null),
  (label: 'Tamil', voiceReady: false, exampleVoice: null),
  (label: 'Telugu', voiceReady: true, exampleVoice: 'Tanya'),
  (label: 'Punjabi', voiceReady: false, exampleVoice: null),
  (label: 'Marathi', voiceReady: false, exampleVoice: null),
  (label: 'Sanskrit', voiceReady: false, exampleVoice: null),
  (label: 'Odia', voiceReady: true, exampleVoice: 'Cynthia'),
  (label: 'Assamese', voiceReady: false, exampleVoice: null),
];

bool sarvamLanguageReady(String label) {
  for (final ({String label, bool voiceReady, String? exampleVoice}) entry
      in sarvamLanguages) {
    if (entry.label == label) return entry.voiceReady;
  }
  return false;
}

/// The one-sentence rule the panel repeats, because it decides call quality.
const String sarvamVoiceBindingRule =
    'Sarvam picks the speaker from the call\'s starting language and keeps it '
    'for the whole call. Switching language mid-call changes the words, not the '
    'voice — so starting correctly is what decides how good a call sounds.';

// ---------------------------------------------------------------------------
// The page's reading of one account
// ---------------------------------------------------------------------------

/// Everything the Voice Agent page needs for one account, already resolved.
@immutable
class VoiceAgentSettingsData {
  const VoiceAgentSettingsData({
    required this.telephonyProvider,
    required this.voiceNumber,
    required this.vobizNumber,
    required this.twilioNumber,
    required this.concurrencyLimit,
    required this.cpsLimit,
    required this.kycStatus,
    required this.kycType,
    required this.kycName,
    required this.kycEmail,
    required this.kycSubAccountId,
    required this.credits,
    required this.voiceName,
    required this.defaultLanguage,
    required this.voiceEngine,
    required this.scenarios,
    required this.claimedNumbers,
    required this.hasClaimedVobizNumber,
    required this.autoCallNewLeads,
    required this.twilioSid,
    required this.twilioToken,
    required this.telephonyRowKnown,
    this.isDemo = false,
  });

  /// `vobiz` or `twilio`.
  final String telephonyProvider;

  /// Whichever number the resolved provider dials from.
  final String voiceNumber;

  final String vobizNumber;
  final String twilioNumber;

  final int concurrencyLimit;
  final int cpsLimit;

  /// `not_submitted` | `pending` | `verified` | `rejected`.
  final String kycStatus;

  /// `individual` | `business`.
  final String kycType;

  final String kycName;
  final String kycEmail;
  final String kycSubAccountId;

  final double credits;
  final String voiceName;
  final String defaultLanguage;

  /// `gemini_live` or `sarvam`.
  final String voiceEngine;

  final Map<String, VoiceScenario> scenarios;

  /// Every `+91` number already claimed anywhere on the platform.
  final List<String> claimedNumbers;

  final bool hasClaimedVobizNumber;

  /// `profiles.auto_call_new_leads` — read separately, because saving the form
  /// overwrites it.
  final bool autoCallNewLeads;

  final String twilioSid;
  final String twilioToken;

  /// False when that separate read failed. Saving is then refused rather than
  /// quietly turning the auto-dialler off.
  final bool telephonyRowKnown;

  /// True in a build with no backend: the page shows the same surface with a
  /// banner saying nothing here is real.
  final bool isDemo;

  bool get isVobiz => telephonyProvider == 'vobiz';

  bool get kycVerified => kycStatus == 'verified';

  bool get sarvamEngine => voiceEngine == 'sarvam';

  /// A line exists for the provider in play.
  bool get hasLine =>
      isVobiz ? vobizNumber.isNotEmpty : twilioNumber.isNotEmpty;

  int get customisedScenarios =>
      scenarios.values.where((VoiceScenario s) => s.isCustomised).length;

  factory VoiceAgentSettingsData.fromJson(
    Map<String, dynamic> json, {
    required ({
      bool autoCallNewLeads,
      String twilioSid,
      String twilioToken,
      String twilioNumber,
    })?
    telephonyRow,
  }) {
    final Map<String, dynamic> kyc = jMap(json['kycData']);
    final String engine = jStrOr(json['voice_engine'], 'gemini_live');

    final String kycName =
        jStr(kyc['subAccountName']) ??
        jStr(kyc['fullName']) ??
        jStr(kyc['companyName']) ??
        '';

    return VoiceAgentSettingsData(
      telephonyProvider: jStrOr(json['telephonyProvider'], 'vobiz'),
      voiceNumber: jStrOr(json['voiceNumber']),
      vobizNumber: jStrOr(json['vobizNumber']),
      twilioNumber: jStrOr(json['twilioNumber']),
      concurrencyLimit: jInt(json['concurrencyLimit'], fallback: 3),
      cpsLimit: jInt(json['cpsLimit'], fallback: 1),
      kycStatus: jStrOr(json['kycStatus'], 'not_submitted'),
      kycType: jStrOr(json['kycType'], 'individual'),
      kycName: kycName,
      kycEmail: jStrOr(kyc['email']),
      kycSubAccountId: jStrOr(kyc['vobizSubAuthId']),
      credits: jDbl(json['credits']),
      voiceName: jStrOr(json['voice_name'], 'Aoede'),
      defaultLanguage: jStrOr(json['default_calling_language'], 'hinglish'),
      voiceEngine: engine == 'sarvam' ? 'sarvam' : 'gemini_live',
      scenarios: parseVoiceScenarios(json['voice_scenarios']),
      claimedNumbers: jListStrs(json['claimedNumbers']),
      hasClaimedVobizNumber: jBool(json['hasClaimedVobizNumber']),
      autoCallNewLeads: telephonyRow?.autoCallNewLeads ?? false,
      twilioSid: telephonyRow?.twilioSid ?? '',
      twilioToken: telephonyRow?.twilioToken ?? '',
      telephonyRowKnown: telephonyRow != null,
    );
  }

  /// What a build with no backend shows: the same surface, real-looking values,
  /// and a banner that says none of it is saved.
  factory VoiceAgentSettingsData.demo() => const VoiceAgentSettingsData(
    telephonyProvider: 'vobiz',
    voiceNumber: '+91 79 4800 1234',
    vobizNumber: '+91 79 4800 1234',
    twilioNumber: '',
    concurrencyLimit: 3,
    cpsLimit: 1,
    kycStatus: 'pending',
    kycType: 'business',
    kycName: 'Nobogent Realty',
    kycEmail: 'demo@nobogent.com',
    kycSubAccountId: 'SA_DEMO0001',
    credits: 1840,
    voiceName: 'Aoede',
    defaultLanguage: 'hinglish',
    voiceEngine: 'gemini_live',
    scenarios: <String, VoiceScenario>{
      'follow-up': VoiceScenario(
        firstMessage:
            'Hi {{name}}, it is {{business}} again about your site visit.',
        language: 'hinglish',
      ),
    },
    claimedNumbers: <String>['+917948001234'],
    hasClaimedVobizNumber: true,
    autoCallNewLeads: true,
    twilioSid: '',
    twilioToken: '',
    telephonyRowKnown: true,
    isDemo: true,
  );
}

/// The Sarvam workspace: one agent, one line, one key, shared by the product.
@immutable
class SarvamWorkspace {
  const SarvamWorkspace({
    required this.apiKeyMask,
    required this.apiKeySet,
    required this.orgId,
    required this.workspaceId,
    required this.appId,
    required this.appVersion,
    required this.connectionId,
    required this.agentNumber,
    required this.language,
    required this.webhookId,
    required this.webhookSigningSecretSet,
  });

  /// A fingerprint only — the real key is never sent to a client.
  final String apiKeyMask;
  final bool apiKeySet;
  final String orgId;
  final String workspaceId;
  final String appId;
  final int? appVersion;
  final String connectionId;
  final String agentNumber;
  final String language;
  final String webhookId;
  final bool webhookSigningSecretSet;

  factory SarvamWorkspace.fromJson(Map<String, dynamic> json) =>
      SarvamWorkspace(
        apiKeyMask: jStrOr(json['apiKey']),
        apiKeySet: jBool(json['apiKeySet']),
        orgId: jStrOr(json['orgId']),
        workspaceId: jStrOr(json['workspaceId']),
        appId: jStrOr(json['appId']),
        appVersion: jIntN(json['appVersion']),
        connectionId: jStrOr(json['connectionId']),
        agentNumber: jStrOr(json['agentNumber']),
        language: jStrOr(json['language']),
        webhookId: jStrOr(json['webhookId']),
        webhookSigningSecretSet: jBool(json['webhookSigningSecretSet']),
      );
}

/// `GET /api/voice/sarvam/config` — the engine and the workspace behind it.
@immutable
class VoiceEngineConfig {
  const VoiceEngineConfig({
    required this.engine,
    required this.ready,
    required this.missing,
    required this.agent,
    required this.agentNumber,
    required this.language,
    required this.webhookLabel,
    required this.signedDeliveries,
    required this.platform,
    required this.account,
    required this.consoleWorkspace,
    required this.consoleNumbers,
    required this.consoleAgents,
    required this.targetName,
  });

  /// `gemini_live` or `sarvam`.
  final String engine;

  /// True when every field Sarvam needs is present, per the server's own
  /// resolver — not per the form.
  final bool ready;

  final List<String> missing;
  final String agent;
  final String agentNumber;
  final String language;
  final String webhookLabel;
  final bool signedDeliveries;
  final SarvamWorkspace platform;
  final SarvamWorkspace account;
  final String consoleWorkspace;
  final String consoleNumbers;
  final String consoleAgents;
  final String targetName;

  bool get sarvam => engine == 'sarvam';

  factory VoiceEngineConfig.fromJson(Map<String, dynamic> json) {
    final Map<String, dynamic> resolution = jMap(json['resolution']);
    final Map<String, dynamic> console = jMap(json['console']);
    return VoiceEngineConfig(
      engine: jStrOr(json['engine'], 'gemini_live') == 'sarvam'
          ? 'sarvam'
          : 'gemini_live',
      ready: jBool(resolution['ok']),
      missing: jListStrs(resolution['missing']),
      agent: jStrOr(resolution['agent']),
      agentNumber: jStrOr(resolution['agentNumber']),
      language: jStrOr(resolution['language']),
      webhookLabel: jStrOr(resolution['webhook'], 'inline url (unsigned)'),
      signedDeliveries: jBool(resolution['signedDeliveries']),
      platform: SarvamWorkspace.fromJson(jMap(json['platform'])),
      account: SarvamWorkspace.fromJson(jMap(json['account'])),
      consoleWorkspace: jStrOr(
        console['workspace'],
        'https://indus.sarvam.ai/samvaad',
      ),
      consoleNumbers: jStrOr(
        console['phoneNumbers'],
        'https://indus.sarvam.ai/samvaad/deploy/phone-numbers',
      ),
      consoleAgents: jStrOr(
        console['agents'],
        'https://indus.sarvam.ai/samvaad/build',
      ),
      targetName: jStrOr(json['targetName']),
    );
  }
}

// ---------------------------------------------------------------------------
// The API
// ---------------------------------------------------------------------------

/// Reads and writes the voice agent through the existing backend.
///
/// One deliberate rule: nothing here invents telephony state. Which provider
/// dials, which number is the caller ID, and whether TRAI KYC is verified are all
/// decided by `/api/voice/settings`, which knows things a client does not (the
/// master account's fallback number, the platform-wide claimed-number set, a
/// live re-check against Vobiz).
class VoiceAgentApi {
  VoiceAgentApi({required NoboHttp http, required SupabaseClient db})
    : _http = http,
      _db = db;

  final NoboHttp _http;
  final SupabaseClient _db;

  static const String _accountSelect =
      'id, email, auto_call_new_leads, voice_twilio_sid, voice_twilio_token, '
      'voice_twilio_number';

  /// The whole page in one call.
  ///
  /// The `profiles` read is allowed to fail without taking the page down: the
  /// resolved telephony state is still worth showing. It is flagged instead, and
  /// the screen refuses to save until it is known (see
  /// [VoiceAgentSettingsData.telephonyRowKnown]).
  Future<VoiceAgentSettingsData> load() async {
    final Map<String, dynamic> json = await _http.getJson(
      '/api/voice/settings',
    );
    if (json['success'] != true) {
      throw NoboFailure(
        NoboFailureKind.server,
        jStr(json['error']) ??
            'The voice agent settings could not be read for this account.',
      );
    }

    ({
      bool autoCallNewLeads,
      String twilioSid,
      String twilioToken,
      String twilioNumber,
    })?
    row;
    try {
      row = await _telephonyColumns();
    } catch (e) {
      debugPrint('VoiceAgentApi.load: telephony columns unreadable: $e');
    }

    return VoiceAgentSettingsData.fromJson(json, telephonyRow: row);
  }

  /// The three columns `/api/voice/settings` reads but does not return.
  Future<
    ({
      bool autoCallNewLeads,
      String twilioSid,
      String twilioToken,
      String twilioNumber,
    })
  >
  _telephonyColumns() async {
    final User? user = _db.auth.currentUser;
    if (user == null) {
      throw const NoboFailure(
        NoboFailureKind.unauthorized,
        'Please sign in to continue.',
      );
    }
    final Map<String, dynamic>? row = await _db
        .from('profiles')
        .select(_accountSelect)
        .eq('id', user.id)
        .maybeSingle();
    final Map<String, dynamic> data = row ?? const <String, dynamic>{};

    String text(String key) {
      final Object? value = data[key];
      return value is String ? value.trim() : '';
    }

    return (
      autoCallNewLeads: data['auto_call_new_leads'] == true,
      twilioSid: text('voice_twilio_sid'),
      twilioToken: text('voice_twilio_token'),
      twilioNumber: text('voice_twilio_number'),
    );
  }

  /// Saves the configuration form.
  ///
  /// `voice_provider` is deliberately not sent: that column is polluted with
  /// telephony values by the provisioning route (`'vobiz'`), and the settings
  /// route writes whatever it is given. Omitting it leaves the stored value
  /// alone, which is what the web app's own save effectively does.
  Future<String> save({
    required String telephonyProvider,
    required bool autoCallNewLeads,
    required String voiceName,
    required String defaultLanguage,
    required String twilioSid,
    required String twilioToken,
    required String twilioNumber,
    required Map<String, VoiceScenario> scenarios,
  }) async {
    final Map<String, dynamic> json = await _http.postJson(
      '/api/voice/settings',
      <String, dynamic>{
        'telephonyProvider': telephonyProvider,
        'auto_call_new_leads': autoCallNewLeads,
        'voice_name': voiceName,
        'default_calling_language': defaultLanguage,
        'voice_twilio_sid': twilioSid,
        'voice_twilio_token': twilioToken,
        'voice_twilio_number': twilioNumber,
        'voice_scenarios': compactVoiceScenarios(scenarios),
      },
    );
    if (json['success'] != true) {
      throw NoboFailure(
        NoboFailureKind.server,
        jStr(json['error']) ?? 'The voice settings could not be saved.',
      );
    }
    final String? rejected = jStr(json['voice_engine_rejected']);
    if (rejected != null) return rejected;
    return jStr(json['message']) ?? 'Voice agent settings saved.';
  }

  /// The Sarvam panel's state. `null` means "not for this account" — the route
  /// is super-admin only and answers 403 to everyone else, which is a permission,
  /// not an error worth showing.
  Future<VoiceEngineConfig?> loadEngineConfig() async {
    try {
      final Map<String, dynamic> json = await _http.getJson(
        '/api/voice/sarvam/config',
      );
      if (json['success'] != true) return null;
      return VoiceEngineConfig.fromJson(json);
    } on NoboFailure catch (failure) {
      if (failure.kind == NoboFailureKind.forbidden ||
          failure.kind == NoboFailureKind.notFound) {
        return null;
      }
      rethrow;
    }
  }

  /// Switches the engine for this account. It saves on flip — a mode change, not
  /// a draft — and reports back through the server's own resolver, so "switched
  /// but still missing X" is said out loud instead of pretended away.
  Future<String> switchEngine(String engine) async {
    final Map<String, dynamic> json = await _http.postJson(
      '/api/voice/sarvam/config',
      <String, dynamic>{'scope': 'account', 'engine': engine},
    );
    if (json['success'] != true) {
      throw NoboFailure(
        NoboFailureKind.server,
        jStr(json['error']) ?? 'The voice engine could not be switched.',
      );
    }
    final Map<String, dynamic> resolution = jMap(json['resolution']);
    final List<String> missing = jListStrs(resolution['missing']);
    if (missing.isNotEmpty) {
      return 'Switched, but Sarvam is not ready yet — still missing '
          '${missing.join(', ')}.';
    }
    return engine == 'sarvam'
        ? 'Sarvam is now answering this account\'s calls.'
        : 'Gemini Live is now answering this account\'s calls.';
  }

  /// Saves the one Sarvam workspace the whole product dials through.
  ///
  /// An empty API key means "keep the stored one" — the route treats an empty
  /// string as "clear", so the field is only sent when it has been typed into.
  Future<String> saveSarvamWorkspace({
    required String apiKey,
    required String orgId,
    required String workspaceId,
    required String appId,
    required String appVersion,
    required String connectionId,
    required String agentNumber,
    required String language,
  }) async {
    final Map<String, dynamic> json = await _http.postJson(
      '/api/voice/sarvam/config',
      <String, dynamic>{
        'scope': 'platform',
        if (apiKey.trim().isNotEmpty) 'apiKey': apiKey.trim(),
        'orgId': orgId,
        'workspaceId': workspaceId,
        'appId': appId,
        'appVersion': appVersion,
        'connectionId': connectionId,
        'agentNumber': agentNumber,
        'language': language,
      },
    );
    if (json['success'] != true) {
      throw NoboFailure(
        NoboFailureKind.server,
        jStr(json['error']) ?? 'The Sarvam workspace could not be saved.',
      );
    }
    final List<String> missing = jListStrs(jMap(json['resolution'])['missing']);
    if (missing.isNotEmpty) {
      return 'Saved. Still missing ${missing.join(', ')}.';
    }
    return 'Saved. Sarvam is fully configured.';
  }
}

final Provider<VoiceAgentApi> voiceAgentApiProvider = Provider<VoiceAgentApi>((
  Ref ref,
) {
  return VoiceAgentApi(
    http: ref.watch(noboHttpProvider),
    db: ref.watch(supabaseClientProvider),
  );
}, name: 'voiceAgentApi');

/// The page's one read.
///
/// In a build with no backend this returns the sample configuration rather than
/// an error: the surface is worth reviewing, and the screen labels it.
final FutureProvider<VoiceAgentSettingsData> voiceAgentSettingsProvider =
    FutureProvider<VoiceAgentSettingsData>((Ref ref) async {
      if (ref.watch(demoModeProvider)) {
        return VoiceAgentSettingsData.demo();
      }
      return ref.watch(voiceAgentApiProvider).load();
    }, name: 'voiceAgentSettings');

/// The Sarvam panel's read, fetched only for a super admin — the route refuses
/// everyone else, so asking would be a guaranteed 403 on every visit.
final FutureProvider<VoiceEngineConfig?> voiceEngineConfigProvider =
    FutureProvider<VoiceEngineConfig?>((Ref ref) async {
      if (ref.watch(demoModeProvider)) return null;
      return ref.watch(voiceAgentApiProvider).loadEngineConfig();
    }, name: 'voiceEngineConfig');
