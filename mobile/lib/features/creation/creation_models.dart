import 'package:flutter/material.dart';

import '../../core/utils/json.dart';

/// Value types for the Creation screen — the web app's creative production
/// pipeline (`app/dashboard/creation/page.tsx`).
///
/// The web page keeps all of this in component state: a chat transcript of
/// [CreativeMessage]s, the concept/script/prompt artefacts the AI stage returns,
/// and the configuration the header carries. Modelling it once here is what lets
/// the screen, the chat workspace sheet and the batch flow share it instead of
/// each re-declaring loose maps.

/// Which pipeline the screen is in. The web toggle is `creationMode`.
///
/// * [image] — one `/api/chat` task per send, result arrives as a still.
/// * [video] — `/api/video/concepts` → `/api/video/script` → `/api/video/generate`
///   (Grok adds a `/api/video/grok/tts` voiceover gate in between).
enum CreationMode {
  image,
  video;

  String get label => switch (this) {
    CreationMode.image => 'Image',
    CreationMode.video => 'Video',
  };
}

/// Which presenter drives a video render. Mirrors the web's `presenterMode` and
/// the three cards in the Presenter Configuration modal.
enum PresenterMode {
  none,
  video,
  avatar;

  /// The line the presenter panel under the header prints.
  String get summary => switch (this) {
    PresenterMode.none => 'No Presenter (Generic Video)',
    PresenterMode.video => 'Reference Video Presenter',
    PresenterMode.avatar => 'Avatar Photo Presenter',
  };

  /// The `presenterType` the video routes expect.
  String get wireValue => switch (this) {
    PresenterMode.none => 'none',
    PresenterMode.video => 'video',
    PresenterMode.avatar => 'avatar',
  };
}

/// Voice accent for the Grok TTS stage.
enum VoiceAccent {
  indian,
  american;

  String get label =>
      this == VoiceAccent.indian ? 'Indian Accent' : 'American / Global';

  /// Changing the video language re-points the accent, as the web's language
  /// select does.
  static VoiceAccent forLanguage(String code) =>
      code == 'english' ? VoiceAccent.american : VoiceAccent.indian;
}

/// Where a message sits in the Grok pipeline.
///
/// The web stores this as `grokStep` on the message: a script awaiting review,
/// a rendered voiceover awaiting approval, or a launched job.
enum GrokStep { none, scriptReview, ttsReview, completed }

/// One entry of the web's `CREATION_LANGUAGES`.
@immutable
class CreationLanguage {
  const CreationLanguage({
    required this.code,
    required this.label,
    required this.flag,
  });

  final String code;
  final String label;
  final String flag;

  @override
  String toString() => '$flag $label';
}

/// The 17 languages the web select offers, in its order.
const List<CreationLanguage> kCreationLanguages = <CreationLanguage>[
  CreationLanguage(
    code: 'hinglish',
    label: 'Hinglish (हिंग्लिश / Roman)',
    flag: '🇮🇳',
  ),
  CreationLanguage(
    code: 'english_in',
    label: 'English (Indian Accent)',
    flag: '🇮🇳',
  ),
  CreationLanguage(code: 'english', label: 'English (US / Global)', flag: '🌐'),
  CreationLanguage(code: 'hindi', label: 'Hindi (हिंदी)', flag: '🇮🇳'),
  CreationLanguage(code: 'punjabi', label: 'Punjabi (ਪੰਜਾਬੀ)', flag: '🇮🇳'),
  CreationLanguage(code: 'marathi', label: 'Marathi (मराठी)', flag: '🇮🇳'),
  CreationLanguage(code: 'gujarati', label: 'Gujarati (ગુજરાતી)', flag: '🇮🇳'),
  CreationLanguage(code: 'bengali', label: 'Bengali (বাংলা)', flag: '🇮🇳'),
  CreationLanguage(code: 'tamil', label: 'Tamil (தமிழ்)', flag: '🇮🇳'),
  CreationLanguage(code: 'telugu', label: 'Telugu (తెలుగు)', flag: '🇮🇳'),
  CreationLanguage(code: 'kannada', label: 'Kannada (ಕನ್ನಡ)', flag: '🇮🇳'),
  CreationLanguage(
    code: 'malayalam',
    label: 'Malayalam (മലയാളം)',
    flag: '🇮🇳',
  ),
  CreationLanguage(code: 'urdu', label: 'Urdu (اردو)', flag: '🇵🇰'),
  CreationLanguage(code: 'arabic', label: 'Arabic (العربية)', flag: '🇦🇪'),
  CreationLanguage(code: 'spanish', label: 'Spanish (Español)', flag: '🇪🇸'),
  CreationLanguage(code: 'french', label: 'French (Français)', flag: '🇫🇷'),
  CreationLanguage(code: 'german', label: 'German (Deutsch)', flag: '🇩🇪'),
];

/// The web's `getLanguageLabel`: the full label when known, else the code with a
/// capital first letter. Used in the script's "Dialogue (…)" heading and in
/// "5 high-converting …-second ad concepts".
String creationLanguageLabel(String code) {
  for (final CreationLanguage language in kCreationLanguages) {
    if (language.code == code) return language.label;
  }
  if (code.isEmpty) return code;
  return code[0].toUpperCase() + code.substring(1);
}

/// One option of the web's `ASPECT_RATIOS`. The icon is what the web shows
/// beside the label on wider screens; on a phone the label carries the meaning.
@immutable
class CreationAspectRatio {
  const CreationAspectRatio(this.value, this.icon);

  final String value;
  final IconData icon;
}

const List<CreationAspectRatio> kCreationAspectRatios = <CreationAspectRatio>[
  CreationAspectRatio('1:1', Icons.square_outlined),
  CreationAspectRatio('4:5', Icons.crop_portrait_rounded),
  CreationAspectRatio('9:16', Icons.smartphone_rounded),
];

/// The video durations the web offers, in seconds.
const List<int> kCreationDurations = <int>[15, 30, 45, 60, 90, 120];

/// `60` renders as `1m`, `90` as `1.5m`, `120` as `2m`, everything else `Ns`.
String creationDurationLabel(int seconds) {
  if (seconds == 60) return '1m';
  if (seconds == 90) return '1.5m';
  if (seconds == 120) return '2m';
  return '${seconds}s';
}

/// A Gemini voice persona. The web pairs each id with a per-accent descriptor.
@immutable
class CreationVoice {
  const CreationVoice({
    required this.id,
    required this.indian,
    required this.american,
  });

  final String id;
  final String indian;
  final String american;

  String descriptor(VoiceAccent accent) =>
      accent == VoiceAccent.indian ? indian : american;
}

const List<CreationVoice> kCreationVoices = <CreationVoice>[
  CreationVoice(id: 'Aoede', indian: 'Indian Female', american: 'Warm Female'),
  CreationVoice(
    id: 'Puck',
    indian: 'Indian Male',
    american: 'Conversational Male',
  ),
  CreationVoice(
    id: 'Kore',
    indian: 'Indian Deep Female',
    american: 'Confident Female',
  ),
  CreationVoice(
    id: 'Fenrir',
    indian: 'Indian Bold Male',
    american: 'Bold Male',
  ),
  CreationVoice(
    id: 'Charon',
    indian: 'Indian Smooth Male',
    american: 'Smooth Male',
  ),
];

/// The `<option>` text the web renders: `Aoede (Indian Female)`.
String creationVoiceLabel(CreationVoice voice, VoiceAccent accent) =>
    '${voice.id} (${voice.descriptor(accent)})';

/// What a Grok Imagine clip costs, in credits.
///
/// Port of `estimateGrokVideoCredits` (`lib/agent/pricing.ts`): the vendor rate is
/// quoted per second in USD, doubled for the credit margin, and converted with
/// the server's USD→INR default of 88. Kept as one expression so the review card
/// and any future caller cannot disagree.
double estimateGrokVideoCredits(int seconds, {String resolution = '720p'}) {
  const double usdToInr = 88;
  final double rate = switch (resolution) {
    '480p' => 0.012 * usdToInr,
    '1080p' => 0.04 * usdToInr,
    _ => 0.0225 * usdToInr,
  };
  return (seconds * rate * 2 * 10).round() / 10;
}

// ---------------------------------------------------------------------------
// Pipeline artefacts
// ---------------------------------------------------------------------------

/// One of the five ad concepts `/api/video/concepts` returns.
@immutable
class CreativeConcept {
  const CreativeConcept({
    required this.id,
    required this.title,
    required this.hook,
    required this.description,
    required this.visualConcept,
  });

  final String id;
  final String title;

  /// The 3-second hook — the line that has to stop the scroll.
  final String hook;
  final String description;
  final String visualConcept;

  /// The title arrives as `UGC AD: The 3am Panic`. The web splits on the first
  /// colon: the part before is the pill, the rest is the headline.
  String get pill {
    final int at = title.indexOf(':');
    return at <= 0 ? 'UGC AD' : title.substring(0, at).toUpperCase();
  }

  String get headline {
    final int at = title.indexOf(':');
    return at <= 0 ? title : title.substring(at + 1).trim();
  }

  static CreativeConcept fromJson(Map<String, dynamic> json) {
    final String? visual =
        jStr(json['visualConcept']) ?? jStr(json['visual_concept']);
    return CreativeConcept(
      id: jStrOr(json['id'], jStrOr(json['title'])),
      title: jStrOr(json['title'], 'Untitled concept'),
      hook: jStr(json['hook']) ?? '',
      description: jStr(json['description']) ?? '',
      visualConcept: visual ?? '',
    );
  }

  Map<String, dynamic> toJson() => <String, dynamic>{
    'id': id,
    'title': title,
    'hook': hook,
    'description': description,
    'visualConcept': visualConcept,
  };
}

/// One scene of the script. Mutable because the review card edits it in place —
/// the web keeps the same objects in `messages` and writes `e.target.value` back
/// into them.
class CreativeScriptScene {
  CreativeScriptScene({required this.visuals, required this.dialogue});

  String visuals;
  String dialogue;

  static CreativeScriptScene fromJson(Map<String, dynamic> json) =>
      CreativeScriptScene(
        visuals: jStr(json['visuals']) ?? '',
        dialogue: jStr(json['dialogue']) ?? '',
      );

  Map<String, dynamic> toJson() => <String, dynamic>{
    'visuals': visuals,
    'dialogue': dialogue,
  };
}

/// The drafted script. Every field is editable in the review card, exactly as the
/// web's textareas do, so they are mutable.
class CreativeScript {
  CreativeScript({
    required this.title,
    required this.dialogue,
    required this.visuals,
    required this.finalCaption,
    required this.scenes,
    this.concept,
  });

  String title;
  String dialogue;
  String visuals;
  String finalCaption;
  List<CreativeScriptScene> scenes;
  CreativeConcept? concept;

  /// The web's duration pill: `45 Seconds (3x 15s clips)` when there is more than
  /// one scene, otherwise `15 Seconds`.
  String get durationLabel => scenes.length > 1
      ? '${scenes.length * 15} Seconds (${scenes.length}x 15s clips)'
      : '15 Seconds';

  static CreativeScript fromJson(
    Map<String, dynamic> json, {
    CreativeConcept? concept,
  }) {
    final Object? rawScenes = json['scenes'];
    final List<CreativeScriptScene> scenes = rawScenes is List
        ? rawScenes
              .whereType<Map<String, dynamic>>()
              .map(CreativeScriptScene.fromJson)
              .toList()
        : <CreativeScriptScene>[];
    return CreativeScript(
      title: jStrOr(json['title'], 'Untitled script'),
      dialogue: jStr(json['dialogue']) ?? '',
      visuals: jStr(json['visuals']) ?? '',
      finalCaption: jStr(json['finalCaption']) ?? '',
      scenes: scenes,
      concept: concept,
    );
  }

  /// The payload `/api/video/generate` expects under `script`. Built from the
  /// current field values so an edit made in the review card is what gets sent.
  Map<String, dynamic> toJson() => <String, dynamic>{
    'title': title,
    'dialogue': dialogue,
    'visuals': visuals,
    'finalCaption': finalCaption,
    'scenes': scenes.map((CreativeScriptScene s) => s.toJson()).toList(),
    if (concept != null) 'concept': concept!.toJson(),
  };
}

/// One line of the transcript.
///
/// Deliberately mutable: the script, prompts and reference strip on a message are
/// edited by the review card, and the web mutates the object in `messages` the
/// same way.
class CreativeMessage {
  CreativeMessage({
    required this.id,
    required this.fromUser,
    required this.text,
    this.mediaUrl,
    this.mediaIsVideo = false,
    this.concepts = const <CreativeConcept>[],
    this.script,
    this.refImages = const <String>[],
    this.imageDescriptions = const <String>[],
    this.prompts,
    this.isError = false,
    this.failedConcept,
    this.grokStep = GrokStep.none,
    this.audioUrl,
  });

  final int id;
  final bool fromUser;
  String text;
  String? mediaUrl;
  bool mediaIsVideo;
  List<CreativeConcept> concepts;
  CreativeScript? script;
  List<String> refImages;
  List<String> imageDescriptions;
  List<String>? prompts;
  bool isError;
  CreativeConcept? failedConcept;
  GrokStep grokStep;
  String? audioUrl;
}

/// One of the account's own uploaded design references (`reference_creatives`).
///
/// The web reads `{id, category, url}` for this account's rows plus the shared
/// shelf. Nothing built in is offered: the operator's rule is that the super
/// admin's real-estate designs belong to no other account.
@immutable
class CreationReference {
  const CreationReference({
    required this.id,
    required this.category,
    required this.url,
  });

  final String id;
  final String category;
  final String url;

  /// `lifestyle_shot` → `Lifestyle shot`, the label the gallery card shows.
  String get categoryLabel {
    final String spaced = category.replaceAll('_', ' ').trim();
    if (spaced.isEmpty) return 'Library item';
    return spaced[0].toUpperCase() + spaced.substring(1);
  }

  static CreationReference? tryParse(Map<String, dynamic> json) {
    final String url = jStr(json['url']) ?? '';
    if (url.isEmpty) return null;
    return CreationReference(
      id: jStrOr(json['id']),
      category: jStrOr(json['category'], 'premium'),
      url: url,
    );
  }
}

/// The presenter assets stored on the account profile.
///
/// `/api/profile/update` writes these four URLs; the Presenter Configuration
/// modal reads them to say `Configured` or `Not Uploaded`. See
/// `creation_providers.dart` for why they are not on `NoboProfile` yet.
@immutable
class PresenterAssets {
  const PresenterAssets({
    this.characterUrl,
    this.characterAudioUrl,
    this.avatarUrl,
    this.avatarAudioUrl,
  });

  final String? characterUrl;
  final String? characterAudioUrl;
  final String? avatarUrl;
  final String? avatarAudioUrl;

  bool get hasAvatar => (avatarUrl ?? '').isNotEmpty;
  bool get hasReferenceVideo => (characterUrl ?? '').isNotEmpty;
  bool get hasAvatarVoice => (avatarAudioUrl ?? '').isNotEmpty;
  bool get hasVideoVoice => (characterAudioUrl ?? '').isNotEmpty;

  PresenterAssets copyWith({
    String? characterUrl,
    String? characterAudioUrl,
    String? avatarUrl,
    String? avatarAudioUrl,
  }) => PresenterAssets(
    characterUrl: characterUrl ?? this.characterUrl,
    characterAudioUrl: characterAudioUrl ?? this.characterAudioUrl,
    avatarUrl: avatarUrl ?? this.avatarUrl,
    avatarAudioUrl: avatarAudioUrl ?? this.avatarAudioUrl,
  );

  static const PresenterAssets empty = PresenterAssets();
}
