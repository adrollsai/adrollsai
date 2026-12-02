import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/providers.dart';
import '../../data/repositories/nobo_failure.dart';
import '../../data/workspace_source.dart';
import 'creation_models.dart';
import 'creation_service.dart';

/// Everything the Creation screen owns, in one immutable value.
///
/// The web page keeps ~40 `useState` hooks. They are grouped here by what they
/// configure — the render, the reference, the transcript, the composer — because
/// the phone layout binds them to the same controls in the same order.
@immutable
class CreationState {
  const CreationState({
    this.mode = CreationMode.image,
    this.ratio = '4:5',
    this.duration = 15,
    this.language = 'hinglish',
    this.presenter = PresenterMode.none,
    this.voiceId = 'Aoede',
    this.accent = VoiceAccent.indian,
    this.useUploadedAudio = true,
    this.productId,
    this.deselectedCatalog = const <String>{},
    this.localRefs = const <String>[],
    this.styleUrl,
    this.referenceId,
    this.referenceUrl,
    this.attachments = const <String>[],
    this.excluded = const <String>{},
    this.messages = const <CreativeMessage>[],
    this.thinking = false,
    this.step = '',
    this.chatOpen = false,
    this.instructions = '',
    this.videoReady = false,
    this.uploadedStyleName,
  });

  final CreationMode mode;
  final String ratio;
  final int duration;
  final String language;
  final PresenterMode presenter;
  final String voiceId;
  final VoiceAccent accent;
  final bool useUploadedAudio;

  /// The catalogue product this job is about (`projectsProvider` id).
  final String? productId;

  /// Catalog photos the owner switched off in the video reference strip.
  final Set<String> deselectedCatalog;

  /// Up to two reference photos picked in the style gallery (video mode).
  final List<String> localRefs;

  /// A style image uploaded on the spot (image mode "design source").
  final String? styleUrl;

  /// The `reference_creatives` row the owner picked as the design source.
  final String? referenceId;
  final String? referenceUrl;

  /// Photos attached in the composer.
  final List<String> attachments;

  /// Images the owner excluded from the next generation.
  final Set<String> excluded;

  final List<CreativeMessage> messages;
  final bool thinking;

  /// The line under "AI is crafting…" — the web's `currentStep`.
  final String step;

  final bool chatOpen;

  /// The video-mode custom instructions typed with a concept request.
  final String instructions;

  /// True once `/api/video/sync` reported a finished render.
  final bool videoReady;

  /// The file name of an uploaded style, for the design-source card.
  final String? uploadedStyleName;

  CreationState copyWith({
    CreationMode? mode,
    String? ratio,
    int? duration,
    String? language,
    PresenterMode? presenter,
    String? voiceId,
    VoiceAccent? accent,
    bool? useUploadedAudio,
    String? productId,
    bool clearProduct = false,
    Set<String>? deselectedCatalog,
    List<String>? localRefs,
    String? styleUrl,
    bool clearStyle = false,
    String? referenceId,
    String? referenceUrl,
    bool clearReference = false,
    List<String>? attachments,
    Set<String>? excluded,
    List<CreativeMessage>? messages,
    bool? thinking,
    String? step,
    bool? chatOpen,
    String? instructions,
    bool? videoReady,
    String? uploadedStyleName,
  }) => CreationState(
    mode: mode ?? this.mode,
    ratio: ratio ?? this.ratio,
    duration: duration ?? this.duration,
    language: language ?? this.language,
    presenter: presenter ?? this.presenter,
    voiceId: voiceId ?? this.voiceId,
    accent: accent ?? this.accent,
    useUploadedAudio: useUploadedAudio ?? this.useUploadedAudio,
    productId: clearProduct ? null : (productId ?? this.productId),
    deselectedCatalog: deselectedCatalog ?? this.deselectedCatalog,
    localRefs: localRefs ?? this.localRefs,
    styleUrl: clearStyle ? null : (styleUrl ?? this.styleUrl),
    referenceId: clearReference ? null : (referenceId ?? this.referenceId),
    referenceUrl: clearReference ? null : (referenceUrl ?? this.referenceUrl),
    attachments: attachments ?? this.attachments,
    excluded: excluded ?? this.excluded,
    messages: messages ?? this.messages,
    thinking: thinking ?? this.thinking,
    step: step ?? this.step,
    chatOpen: chatOpen ?? this.chatOpen,
    instructions: instructions ?? this.instructions,
    videoReady: videoReady ?? this.videoReady,
    uploadedStyleName: clearStyle
        ? null
        : (uploadedStyleName ?? this.uploadedStyleName),
  );

  /// The style reference the next generation will actually use, in the web's
  /// precedence: a just-uploaded image, then the library pick, then nothing. A
  /// built-in design is never in this chain.
  String? get activeReferenceUrl {
    final String? uploaded = styleUrl;
    if (uploaded != null && uploaded.isNotEmpty) return uploaded;
    final String? picked = referenceUrl;
    if (picked != null && picked.isNotEmpty) return picked;
    return null;
  }

  PresenterMode get effectivePresenter =>
      mode == CreationMode.video ? presenter : PresenterMode.none;
}

/// Drives the creative pipeline: concepts → script → voiceover → render.
///
/// Every stage is a separate await so the screen can show what is happening
/// (`step`) and what it will cost, which is the whole point of the web page's
/// chat workspace. Nothing here renders; the sheets do.
class CreationController extends Notifier<CreationState> {
  bool _alive = true;

  /// Built on first use rather than in [build].
  ///
  /// `build` runs while the widget tree is being laid out — including in a demo
  /// build and in widget tests, where the screen must paint with no backend at
  /// all. Touching `noboHttpProvider` there would construct an HTTP client (and
  /// the auth repository behind it) for a screen whose first render only needs
  /// its own state. Every pipeline entry point already returns early in demo
  /// mode, so this is never reached when there is nothing to call.
  CreationService get _service => CreationService(ref.read(noboHttpProvider));

  @override
  CreationState build() {
    ref.onDispose(() => _alive = false);
    return CreationState(
      messages: <CreativeMessage>[
        CreativeMessage(
          id: 1,
          fromUser: false,
          text:
              'Ready to design! Select a product or just type an idea. You can '
              'also upload a reference style.',
        ),
      ],
    );
  }

  /// True when there is no backend to talk to. Kept as a getter so every entry
  /// point can refuse in one voice instead of firing a request that cannot work.
  bool get isDemo => ref.read(demoModeProvider);

  // ---- configuration ------------------------------------------------------

  void setMode(CreationMode mode) {
    if (state.mode == mode) return;
    // The web resets the ratio to 9:16 when switching to video, because the
    // video routes only render vertical.
    state = mode == CreationMode.video
        ? state.copyWith(mode: mode, ratio: '9:16')
        : state.copyWith(mode: mode);
  }

  void setRatio(String ratio) => state = state.copyWith(ratio: ratio);

  void setDuration(int duration) => state = state.copyWith(duration: duration);

  void setLanguage(String code) => state = state.copyWith(
    language: code,
    accent: VoiceAccent.forLanguage(code),
  );

  void setPresenter(PresenterMode presenter) =>
      state = state.copyWith(presenter: presenter);

  void setVoice(String voiceId) => state = state.copyWith(voiceId: voiceId);

  void setAccent(VoiceAccent accent) => state = state.copyWith(accent: accent);

  void setUseUploadedAudio(bool value) =>
      state = state.copyWith(useUploadedAudio: value);

  void setInstructions(String value) =>
      state = state.copyWith(instructions: value);

  void setProduct(String? id) => state = id == null
      ? state.copyWith(clearProduct: true, deselectedCatalog: <String>{})
      : state.copyWith(productId: id, deselectedCatalog: <String>{});

  void toggleCatalogImage(String url) {
    final Set<String> next = <String>{...state.deselectedCatalog};
    if (!next.remove(url)) next.add(url);
    state = state.copyWith(deselectedCatalog: next);
  }

  // ---- reference ----------------------------------------------------------

  void setLibraryReference(CreationReference reference) =>
      state = state.copyWith(
        referenceId: reference.id,
        referenceUrl: reference.url,
        clearStyle: true,
      );

  void setUploadedStyle(String url, {String? name}) => state = state.copyWith(
    styleUrl: url,
    clearReference: true,
    uploadedStyleName: name ?? 'Your uploaded reference',
  );

  /// "Reset to Auto" — back to a brand-kit composition, from every entry point.
  void resetReference() =>
      state = state.copyWith(clearStyle: true, clearReference: true);

  void addLocalRef(String url) {
    if (state.localRefs.contains(url)) return;
    if (state.localRefs.length >= 2) return;
    state = state.copyWith(localRefs: <String>[...state.localRefs, url]);
  }

  void removeLocalRef(String url) => state = state.copyWith(
    localRefs: state.localRefs
        .where((String u) => u != url)
        .toList(growable: false),
  );

  void toggleLocalRef(String url) {
    if (state.localRefs.contains(url)) {
      removeLocalRef(url);
    } else {
      addLocalRef(url);
    }
  }

  // ---- composer -----------------------------------------------------------

  void attachImage(String url) {
    if (state.attachments.contains(url)) return;
    state = state.copyWith(
      attachments: <String>[...state.attachments, url],
      excluded: <String>{...state.excluded}..remove(url),
    );
  }

  void detachImage(String url) {
    state = state.copyWith(
      attachments: state.attachments
          .where((String u) => u != url)
          .toList(growable: false),
    );
  }

  void toggleExcluded(String url) {
    final Set<String> next = <String>{...state.excluded};
    if (!next.remove(url)) next.add(url);
    state = state.copyWith(
      excluded: next,
      attachments: next.contains(url)
          ? state.attachments.where((String u) => u != url).toList()
          : state.attachments,
    );
  }

  void openChat() => state = state.copyWith(chatOpen: true);

  void closeChat() => state = state.copyWith(chatOpen: false);

  void dismissVideoReady() => state = state.copyWith(videoReady: false);

  void addMessage(CreativeMessage message) {
    state = state.copyWith(
      messages: <CreativeMessage>[...state.messages, message],
    );
  }

  // ---- stage 0: the send --------------------------------------------------

  /// Port of the web's `handleSend`.
  ///
  /// Image mode starts one `/api/chat` task and polls for the still. Video mode
  /// only reaches stage 1 (`/api/video/concepts`) — the five concepts are the
  /// screen's next gate, and picking one is a separate, deliberate step.
  Future<void> send(String rawText, {bool allowProductOnly = false}) async {
    if (state.thinking) return;
    final String text = rawText.trim();
    if (text.isEmpty && !allowProductOnly && state.attachments.isEmpty) return;
    if (text.isEmpty && state.productId == null && state.attachments.isEmpty) {
      return;
    }

    if (isDemo) {
      addMessage(
        CreativeMessage(
          id: DateTime.now().millisecondsSinceEpoch,
          fromUser: false,
          text:
              'Generation needs a signed-in workspace: this build is running on '
              'demo data, so there is no creative engine behind it. Sign in and '
              'your brief goes to the same pipeline the web app uses.',
          isError: true,
        ),
      );
      return;
    }

    final String displayText = text.isNotEmpty
        ? text
        : (state.productId != null
              ? 'Generate a creative design for this product.'
              : 'Surprise me.');

    state = state.copyWith(
      chatOpen: true,
      messages: <CreativeMessage>[
        ...state.messages,
        CreativeMessage(
          id: DateTime.now().microsecondsSinceEpoch,
          fromUser: true,
          text: displayText,
        ),
      ],
      attachments: const <String>[],
      instructions: text,
      thinking: true,
      step: state.mode == CreationMode.image
          ? 'Initializing Design Engine…'
          : 'Analyzing images & generating concepts…',
    );

    try {
      if (state.mode == CreationMode.video) {
        await _startConcepts(text);
      } else {
        await _startImage(text);
      }
    } on NoboFailure catch (e) {
      _appendError(e.message);
    } catch (e) {
      _appendError(e.toString());
    } finally {
      if (_alive) state = state.copyWith(thinking: false, step: '');
    }
  }

  // ---- stage 1: concepts --------------------------------------------------

  Future<void> _startConcepts(String text) async {
    final List<String> refImages = _referenceImagesForConcepts();
    if (_alive) {
      state = state.copyWith(
        step:
            'AI Creative Director is analyzing your images & generating 5 ad '
            'concepts…',
      );
    }

    final ConceptsResult result = await _service.concepts(
      productId: state.productId,
      instructions: text,
      images: refImages,
      presenter: state.presenter,
      duration: state.duration,
      language: state.language,
    );

    if (!_alive) return;
    addMessage(
      CreativeMessage(
        id: DateTime.now().millisecondsSinceEpoch,
        fromUser: false,
        text:
            'I’ve analyzed your product and custom instructions. Here are 5 '
            'high-converting ${state.duration}-second ad concepts for your UGC '
            'video. Select one to generate a script:',
        concepts: result.concepts,
        refImages: result.refImages,
        imageDescriptions: result.imageDescriptions,
      ),
    );
  }

  /// Catalog photos (up to six, minus the ones switched off) plus up to two of
  /// the owner's own references — the web's exact composition.
  List<String> _referenceImagesForConcepts() {
    final List<String> catalog = _catalogImages()
        .where((String url) => !state.deselectedCatalog.contains(url))
        .take(6)
        .toList(growable: false);
    final List<String> local = <String>[
      ...state.localRefs,
      ...state.attachments,
    ].take(2).toList(growable: false);
    return <String>[...catalog, ...local];
  }

  /// The product's own photos. This app's [ProjectSeed] carries a single `cover`,
  /// where the web's `Property` carries `images[]` and `image_url` — one honest
  /// photo instead of an invented gallery.
  List<String> _catalogImages() {
    final List<ProjectSeed> projects =
        ref.read(projectsProvider).value ?? const <ProjectSeed>[];
    for (final ProjectSeed project in projects) {
      if (project.id != state.productId) continue;
      final String? cover = project.cover;
      if (cover == null || cover.isEmpty) return const <String>[];
      if (cover.contains('placehold')) return const <String>[];
      return <String>[cover];
    }
    return const <String>[];
  }

  // ---- stage 2: the script ------------------------------------------------

  /// The owner tapped one of the five concepts.
  ///
  /// Passing [messageId] replaces that message in place, which is how the web's
  /// "Retry Script Generation" and "Generate Again" work: the failure or old
  /// revision is overwritten rather than the transcript growing.
  Future<void> selectConcept(
    CreativeConcept concept, {
    required List<String> refImages,
    required List<String> imageDescriptions,
    int? messageId,
    bool variation = false,
  }) async {
    if (state.thinking) return;
    if (isDemo) {
      _appendError(
        'Script generation needs a signed-in workspace — this build is on demo '
        'data.',
      );
      return;
    }

    final int targetId = messageId ?? DateTime.now().millisecondsSinceEpoch;
    state = state.copyWith(
      thinking: true,
      step: variation
          ? 'Re-scripting and generating a new variation…'
          : 'AI Creative Director is writing your ${state.duration}s '
                '${creationLanguageLabel(state.language)} script…',
    );

    try {
      final ScriptResult result = await _service.script(
        productId: state.productId,
        concept: concept,
        instructions: state.instructions,
        images: refImages,
        imageDescriptions: imageDescriptions,
        presenter: state.presenter,
        duration: state.duration,
        language: state.language,
        variation: variation,
      );

      if (!_alive) return;

      // The page posts `videoModel: 'grok'` on every script request, and the web
      // page's Grok branch stops at the script so the owner hears the voiceover
      // before anything is rendered. The Seedance branch (prompt preview first)
      // is kept below and reachable only from a Seedance script — see
      // [reviewPrompts].
      final CreativeMessage message = CreativeMessage(
        id: targetId,
        fromUser: false,
        text: variation
            ? 'Here is a new script variation for **${result.script.title}**! 🎬\n\n'
                  'Review the dialogue below. You can edit the text before '
                  'generating the voiceover.'
            : 'Here is the high-converting script drafted for '
                  '**${result.script.title}**! 🎬\n\nReview the dialogue below. '
                  'You can edit the text before generating the voiceover.',
        script: result.script,
        refImages: result.refImages,
        imageDescriptions: result.imageDescriptions,
        grokStep: GrokStep.scriptReview,
      );

      _replaceMessage(targetId, message);
    } on NoboFailure catch (e) {
      _replaceWithFailure(targetId, e.message, concept, refImages);
    } catch (e) {
      _replaceWithFailure(targetId, e.toString(), concept, refImages);
    } finally {
      if (_alive) state = state.copyWith(thinking: false, step: '');
    }
  }

  /// "Generate Again 🔄" — a re-write of the same concept, in place.
  Future<void> generateVariation(int messageId) async {
    final CreativeMessage? original = _message(messageId);
    final CreativeConcept? concept = original?.script?.concept;
    if (original == null || concept == null) return;
    await selectConcept(
      concept,
      refImages: original.refImages,
      imageDescriptions: original.imageDescriptions,
      messageId: messageId,
      variation: true,
    );
  }

  /// "Retry Script Generation 🔄" on a failed card.
  Future<void> retryScript(int messageId) async {
    final CreativeMessage? failed = _message(messageId);
    final CreativeConcept? concept = failed?.failedConcept;
    if (failed == null || concept == null) return;
    await selectConcept(
      concept,
      refImages: failed.refImages,
      imageDescriptions: failed.imageDescriptions,
      messageId: messageId,
    );
  }

  /// "Review Final Prompts 👁️" — the Seedance prompt list, on demand.
  Future<void> reviewPrompts(int messageId) async {
    final CreativeMessage? message = _message(messageId);
    final CreativeScript? script = message?.script;
    if (message == null || script == null || state.thinking || isDemo) return;

    state = state.copyWith(
      thinking: true,
      step: 'AI Creative Director is generating physical scenes prompts for review…',
    );
    try {
      final List<String> prompts = await _service.previewPrompts(
        productId: state.productId,
        script: script,
        images: message.refImages,
        imageDescriptions: message.imageDescriptions,
        presenter: state.presenter,
        instructions: state.instructions,
        duration: state.duration,
        language: state.language,
        useUploadedAudio: state.useUploadedAudio,
        voiceId: state.voiceId,
        accent: state.accent,
      );
      if (!_alive) return;
      message.prompts = prompts;
      _touch();
    } on NoboFailure catch (e) {
      _appendError(e.message);
    } catch (e) {
      _appendError(e.toString());
    } finally {
      if (_alive) state = state.copyWith(thinking: false, step: '');
    }
  }

  // ---- stage 3: the Grok voiceover gate -----------------------------------

  /// "Approve Script & Generate Voiceover 🎙️".
  Future<void> generateVoiceover(int messageId) async {
    final CreativeMessage? message = _message(messageId);
    final CreativeScript? script = message?.script;
    if (message == null || script == null || state.thinking || isDemo) return;

    state = state.copyWith(
      thinking: true,
      step: 'Generating voiceover using Gemini 3.8 Flash TTS…',
    );
    try {
      final String url = await _service.grokTts(
        dialogue: script.dialogue,
        voiceId: state.voiceId,
        accent: state.accent,
        language: state.language,
      );
      if (!_alive) return;
      message
        ..audioUrl = url
        ..grokStep = GrokStep.ttsReview
        ..text =
            'Voiceover generated successfully! 🎙️\n\nListen to the preview '
            'below. You can tweak the script and regenerate, or approve to start '
            'video production!';
      _touch();
    } on NoboFailure catch (e) {
      _appendError(e.message);
    } catch (e) {
      _appendError(e.toString());
    } finally {
      if (_alive) state = state.copyWith(thinking: false, step: '');
    }
  }

  /// "✏️ Tweak Script" — step back to the script gate without losing the audio.
  void tweakScript(int messageId) {
    final CreativeMessage? message = _message(messageId);
    if (message == null) return;
    message.grokStep = GrokStep.scriptReview;
    _touch();
  }

  /// "Approve Voiceover & Generate Grok Video 🎬".
  Future<void> approveGrokVideo(int messageId) async {
    final CreativeMessage? message = _message(messageId);
    final CreativeScript? script = message?.script;
    if (message == null || script == null || state.thinking || isDemo) return;

    state = state.copyWith(
      thinking: true,
      step:
          'Starting Grok Imagine 1.5 '
          '${state.presenter == PresenterMode.avatar ? 'Avatar' : 'Voiceover'} '
          'video generation…',
    );
    try {
      await _service.launch(
        productId: state.productId,
        script: script,
        images: message.refImages,
        imageDescriptions: message.imageDescriptions,
        presenter: state.presenter,
        instructions: state.instructions,
        prompts: message.prompts,
        duration: state.duration,
        language: state.language,
        useUploadedAudio: state.useUploadedAudio,
        grok: true,
        audioUrl: message.audioUrl,
        voiceId: state.voiceId,
        accent: state.accent,
      );
      if (!_alive) return;
      message.grokStep = GrokStep.completed;
      _touch();
      addMessage(
        CreativeMessage(
          id: DateTime.now().millisecondsSinceEpoch,
          fromUser: false,
          text:
              'Grok Imagine 1.5 '
              '${state.presenter == PresenterMode.avatar ? 'Avatar' : 'Commercial'} '
              'video generation launched! 🎬\n\nHigh-res reference images are '
              'being animated directly by Grok Imagine 1.5. Check your '
              '**Assets** tab in 2-3 minutes!',
        ),
      );
      unawaited(_pollVideoSync());
    } on NoboFailure catch (e) {
      _appendError(e.message);
    } catch (e) {
      _appendError(e.toString());
    } finally {
      if (_alive) state = state.copyWith(thinking: false, step: '');
    }
  }

  /// "Confirm & Launch Video Task 🚀" — the Seedance path.
  Future<void> approveSeedance(int messageId) async {
    final CreativeMessage? message = _message(messageId);
    final CreativeScript? script = message?.script;
    if (message == null || script == null || state.thinking || isDemo) return;

    state = state.copyWith(
      thinking: true,
      step: 'Starting Bytedance Seedance 2.0 Mini video task…',
    );
    try {
      await _service.launch(
        productId: state.productId,
        script: script,
        images: message.refImages,
        imageDescriptions: message.imageDescriptions,
        presenter: state.presenter,
        instructions: state.instructions,
        prompts: message.prompts,
        duration: state.duration,
        language: state.language,
        useUploadedAudio: state.useUploadedAudio,
        grok: false,
        voiceId: state.voiceId,
        accent: state.accent,
      );
      if (!_alive) return;
      final int totalSeconds = script.scenes.isEmpty
          ? 15
          : script.scenes.length * 15;
      addMessage(
        CreativeMessage(
          id: DateTime.now().millisecondsSinceEpoch,
          fromUser: false,
          text:
              'Video production has been launched in the background! 🎬\n\nA '
              'placeholder with a spinning preview card has been created in your '
              '**Assets** tab. Your ${totalSeconds}s Bytedance Seedance 2.0 Mini '
              'video is rendering — it takes about 2-3 minutes and you will be '
              'notified when the final video is processed.',
        ),
      );
      unawaited(_pollVideoSync());
    } on NoboFailure catch (e) {
      _appendError(e.message);
    } catch (e) {
      _appendError(e.toString());
    } finally {
      if (_alive) state = state.copyWith(thinking: false, step: '');
    }
  }

  /// The web's `startVideoSyncPolling`: 35 attempts, eight seconds apart.
  ///
  /// Fire-and-forget — the owner may close the sheet and the poll still reports
  /// through [CreationState.videoReady] so the Assets tab can be offered.
  Future<void> _pollVideoSync() async {
    for (int attempt = 0; attempt < 35; attempt++) {
      await Future<void>.delayed(const Duration(seconds: 8));
      if (!_alive) return;
      if (await _service.syncVideo()) {
        if (!_alive) return;
        state = state.copyWith(videoReady: true);
        return;
      }
    }
  }

  // ---- the image path -----------------------------------------------------

  Future<void> _startImage(String text) async {
    final List<ProjectSeed> projects =
        ref.read(projectsProvider).value ?? const <ProjectSeed>[];
    ProjectSeed? product;
    for (final ProjectSeed project in projects) {
      if (project.id == state.productId) product = project;
    }

    final String logo = ref.read(accountProvider).value?.logoUrl ?? '';
    final String contact = ref.read(accountProvider).value?.contactNumber ?? '';

    // Editing the last still: the web feeds that image back as the edit target
    // when the brief is not a fresh "create"/"generate" request.
    String? lastStill;
    for (final CreativeMessage message in state.messages.reversed) {
      if (!message.fromUser &&
          message.mediaUrl != null &&
          !message.mediaIsVideo) {
        lastStill = message.mediaUrl;
        break;
      }
    }
    final String lower = text.toLowerCase();
    final bool editingLast =
        lastStill != null &&
        state.attachments.isEmpty &&
        !lower.contains('create') &&
        !lower.contains('generate');

    final List<String> images = editingLast
        ? <String>[lastStill]
        : <String>[..._catalogImages().take(10), ...state.attachments];
    final bool isEdit = state.attachments.isNotEmpty || editingLast;

    final ImageStartResult start = await _service.startImage(
      instructions: text,
      propertyTitle: isEdit ? '' : (product?.title ?? ''),
      propertyDescription: isEdit ? '' : (product?.description ?? ''),
      propertyPrice: isEdit ? '' : (product?.price ?? ''),
      propertyLocation: isEdit ? '' : (product?.address ?? ''),
      contactNumber: contact,
      logoUrl: logo,
      images: images,
      referenceUrl: state.activeReferenceUrl,
      aspectRatio: state.ratio,
      excludedImages: state.excluded.toList(growable: false),
      isEdit: isEdit,
    );

    final String? taskId = start.taskId;
    if (taskId == null || taskId.isEmpty) {
      throw const NoboFailure(
        NoboFailureKind.server,
        'The design engine did not return a task. Try again.',
      );
    }

    _service.fireBackgroundWorker(
      userId: ref.read(accountProvider).value?.id ?? '',
      productId: state.productId,
      propertyTitle: product?.title ?? '',
      taskId: taskId,
      caption: start.caption,
      ratio: state.ratio,
    );

    if (_alive) {
      state = state.copyWith(
        step: 'Generating Visuals (safe to background or lock your phone)…',
      );
    }

    // The web polls every 12s for up to 30 attempts. Kept identical: the server
    // writes the finished creative to Assets in its own time, and asking sooner
    // only adds load.
    String? finalUrl;
    for (int attempt = 0; attempt < 30; attempt++) {
      await Future<void>.delayed(const Duration(seconds: 12));
      if (!_alive) return;
      finalUrl = await _service.checkImage(taskId: taskId, ratio: state.ratio);
      if (finalUrl != null) break;
    }
    if (finalUrl == null) {
      throw const NoboFailure(
        NoboFailureKind.server,
        'Generation timed out. The creative may still land in your Assets tab — '
        'check there before retrying.',
      );
    }

    if (!_alive) return;
    addMessage(
      CreativeMessage(
        id: DateTime.now().millisecondsSinceEpoch,
        fromUser: false,
        text: start.caption.isNotEmpty
            ? 'Here is your design and suggested copy:\n\n${start.caption}'
            : 'Here is your design!',
        mediaUrl: finalUrl,
      ),
    );
  }

  // ---- transcript helpers -------------------------------------------------

  CreativeMessage? _message(int id) {
    for (final CreativeMessage message in state.messages) {
      if (message.id == id) return message;
    }
    return null;
  }

  /// Replaces a message with a brand-new object (the retry paths), or appends it
  /// when the id is not in the transcript yet.
  void _replaceMessage(int id, CreativeMessage next) {
    final List<CreativeMessage> messages = <CreativeMessage>[];
    bool replaced = false;
    for (final CreativeMessage message in state.messages) {
      if (message.id == id) {
        messages.add(next);
        replaced = true;
      } else {
        messages.add(message);
      }
    }
    if (!replaced) messages.add(next);
    state = state.copyWith(messages: messages);
  }

  void _replaceWithFailure(
    int id,
    String reason,
    CreativeConcept concept,
    List<String> refImages,
  ) {
    _replaceMessage(
      id,
      CreativeMessage(
        id: id,
        fromUser: false,
        text: 'Error: $reason',
        isError: true,
        failedConcept: concept,
        refImages: refImages,
      ),
    );
  }

  void _appendError(String reason) {
    if (!_alive) return;
    addMessage(
      CreativeMessage(
        id: DateTime.now().millisecondsSinceEpoch + 1,
        fromUser: false,
        text: 'Error: $reason',
        isError: true,
      ),
    );
  }

  /// Bumps the transcript's identity after an in-place edit, so the sheet
  /// rebuilds without replacing the message objects it is editing.
  void _touch() => state = state.copyWith(
    messages: List<CreativeMessage>.unmodifiable(state.messages),
  );

  /// Called by the review card after the owner edits a prompt.
  void setPrompt(int messageId, int index, String value) {
    final List<String>? prompts = _message(messageId)?.prompts;
    if (prompts == null || index < 0 || index >= prompts.length) return;
    prompts[index] = value;
    _touch();
  }

  /// Called by the review card after the owner edits the script.
  void markScriptEdited() => _touch();

  /// The "Images Sent to Image Model (n/16)" strip: catalog photos + the brand
  /// logo + everything attached, de-duplicated and minus the excluded ones.
  ({
    List<({String url, String badge})> sending,
    List<({String url, String badge})> excluded,
  })
  composerImages() {
    final String logo = ref.read(accountProvider).value?.logoUrl ?? '';
    final List<String> catalog = _catalogImages();
    final String? reference = state.activeReferenceUrl;

    final List<String> potential = <String>[];
    for (final String url in <String>[
      ...catalog,
      if (logo.isNotEmpty) logo,
      ...state.attachments,
    ]) {
      if (!url.startsWith('http')) continue;
      if (url.contains('placehold.co')) continue;
      if (url.toLowerCase().endsWith('.svg')) continue;
      if (!potential.contains(url)) potential.add(url);
    }

    String badgeFor(String url) {
      if (logo.isNotEmpty && url == logo) return 'Logo';
      if (reference != null && url == reference) return 'Style';
      if (catalog.contains(url)) return 'Property';
      return 'Asset';
    }

    final List<({String url, String badge})> sending =
        <({String url, String badge})>[
          for (final String url in potential)
            if (!state.excluded.contains(url)) (url: url, badge: badgeFor(url)),
        ];
    final List<({String url, String badge})> excluded =
        <({String url, String badge})>[
          for (final String url in potential)
            if (state.excluded.contains(url)) (url: url, badge: badgeFor(url)),
        ];
    return (sending: sending, excluded: excluded);
  }
}

final NotifierProvider<CreationController, CreationState> creationProvider =
    NotifierProvider<CreationController, CreationState>(
      CreationController.new,
      name: 'creation',
    );
