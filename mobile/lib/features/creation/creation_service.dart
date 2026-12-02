import 'dart:async';
import 'dart:convert';

import '../../core/utils/json.dart';
import '../../data/remote/nobo_http.dart';
import '../../data/repositories/nobo_failure.dart';
import 'creation_models.dart';

/// The Next.js routes the Creation pipeline is built from.
///
/// Every payload here is the same shape the web page (`app/dashboard/creation/
/// page.tsx`) posts, field for field — the routes parse them positionally and a
/// renamed key fails silently, so this is a port, not a re-design. The web's
/// `?impersonate=` query is deliberately absent: a native build has no operator
/// browsing another tenant's workspace.
class CreationService {
  CreationService(this._http);

  final NoboHttp _http;

  /// The registry id the web sends as `model`. `/api/chat` resolves registry ids
  /// and still accepts the legacy `image-2.0` alias, so this is the current one
  /// (`MEDIA_MODELS.image.id` in `lib/agent/media-models.ts`).
  static const String imageModelId = 'gpt-image-2-5-flare-text-to-image';

  // ---- stage 1: five ad concepts -----------------------------------------

  /// `POST /api/video/concepts` — analyses the reference photos and returns five
  /// angles plus the descriptions it worked from.
  Future<ConceptsResult> concepts({
    required String? productId,
    required String instructions,
    required List<String> images,
    required PresenterMode presenter,
    required int duration,
    required String language,
  }) async {
    final Map<String, dynamic> body = await _http.postJson(
      '/api/video/concepts',
      <String, dynamic>{
        'propertyId': productId,
        'userInstructions': instructions,
        'images': images,
        'presenterType': presenter.wireValue,
        'duration': duration,
        'language': language,
      },
    );
    _throwIfError(body);
    final Object? raw = body['concepts'];
    final List<CreativeConcept> concepts = raw is List
        ? raw
              .whereType<Map<String, dynamic>>()
              .map(CreativeConcept.fromJson)
              .toList(growable: false)
        : const <CreativeConcept>[];
    return (
      concepts: concepts,
      refImages: jListStrs(body['refImages']).isEmpty
          ? images
          : jListStrs(body['refImages']),
      imageDescriptions: jListStrs(body['imageDescriptions']),
    );
  }

  // ---- stage 2: the script ------------------------------------------------

  /// `POST /api/video/script` — writes the dialogue and shot list for one concept.
  /// `variation: true` asks for a re-write of the same concept ("Generate Again").
  Future<ScriptResult> script({
    required String? productId,
    required CreativeConcept concept,
    required String instructions,
    required List<String> images,
    required List<String> imageDescriptions,
    required PresenterMode presenter,
    required int duration,
    required String language,
    required bool variation,
  }) async {
    final Map<String, dynamic> body = await _http.postJson(
      '/api/video/script',
      <String, dynamic>{
        'propertyId': productId,
        'concept': concept.toJson(),
        'userInstructions': instructions,
        'images': images,
        'imageDescriptions': imageDescriptions,
        if (variation) 'variation': true,
        'presenterType': presenter.wireValue,
        'duration': duration,
        'language': language,
        'videoModel': 'grok',
      },
    );
    _throwIfError(body);
    return (
      script: CreativeScript.fromJson(body, concept: concept),
      refImages: jListStrs(body['refImages']).isEmpty
          ? images
          : jListStrs(body['refImages']),
      imageDescriptions: jListStrs(body['imageDescriptions']).isEmpty
          ? imageDescriptions
          : jListStrs(body['imageDescriptions']),
    );
  }

  // ---- stage 3: the Seedance prompts --------------------------------------

  /// `POST /api/video/generate` with `preview: true` — returns the physical scene
  /// prompts without spending anything.
  Future<List<String>> previewPrompts({
    required String? productId,
    required CreativeScript script,
    required List<String> images,
    required List<String> imageDescriptions,
    required PresenterMode presenter,
    required String instructions,
    required int duration,
    required String language,
    required bool useUploadedAudio,
    required String voiceId,
    required VoiceAccent accent,
  }) async {
    final Map<String, dynamic> body = await _http.postJson(
      '/api/video/generate',
      <String, dynamic>{
        'propertyId': productId,
        'script': script.toJson(),
        'images': images,
        'imageDescriptions': imageDescriptions,
        'presenterType': presenter.wireValue,
        'customInstructions': _customInstructions(instructions, script),
        'preview': true,
        'duration': duration,
        'language': language,
        'useUploadedAudio': useUploadedAudio,
        'grokVoice': voiceId,
        'accent': accent.name,
      },
    );
    _throwIfError(body);
    return jListStrs(body['prompts']);
  }

  /// `POST /api/video/generate` without `preview` — spends credits and starts the
  /// render. Used for both the Seedance and the Grok path; the Grok path adds
  /// `videoModel`, the already-rendered `audioUrl` and the voice settings.
  Future<void> launch({
    required String? productId,
    required CreativeScript script,
    required List<String> images,
    required List<String> imageDescriptions,
    required PresenterMode presenter,
    required String instructions,
    required List<String>? prompts,
    required int duration,
    required String language,
    required bool useUploadedAudio,
    required bool grok,
    String? audioUrl,
    required String voiceId,
    required VoiceAccent accent,
  }) async {
    final Map<String, dynamic> body = await _http.postJson(
      '/api/video/generate',
      <String, dynamic>{
        'propertyId': productId,
        'script': script.toJson(),
        'images': images,
        'imageDescriptions': imageDescriptions,
        'presenterType': presenter.wireValue,
        if (grok) 'videoModel': 'grok',
        'customInstructions': _customInstructions(instructions, script),
        'prompts': prompts,
        if (grok) 'audioUrl': audioUrl,
        'duration': duration,
        'language': language,
        'useUploadedAudio': useUploadedAudio,
        if (grok) 'grokVoice': voiceId,
        if (grok) 'accent': accent.name,
      },
    );
    _throwIfError(body);
  }

  // ---- Grok voiceover gate ------------------------------------------------

  /// `POST /api/video/grok/tts` — renders the voiceover the owner then approves.
  Future<String> grokTts({
    required String dialogue,
    required String voiceId,
    required VoiceAccent accent,
    required String language,
  }) async {
    final Map<String, dynamic> body = await _http.postJson(
      '/api/video/grok/tts',
      <String, dynamic>{
        'dialogueText': dialogue,
        'speakerName': voiceId,
        'accent': accent.name,
        'language': language,
      },
    );
    _throwIfError(body);
    final String? url = jStr(body['audioUrl']);
    if (url == null || url.isEmpty) {
      throw const NoboFailure(
        NoboFailureKind.server,
        'The voiceover could not be generated.',
      );
    }
    return url;
  }

  // ---- render progress ----------------------------------------------------

  /// `POST /api/video/sync` — asks the server to reconcile in-flight render jobs.
  ///
  /// Returns true when at least one job reached a finished state, which is what
  /// the web page toasts as "AI Video is ready in your Assets".
  Future<bool> syncVideo() async {
    try {
      final Map<String, dynamic> body = await _http.postJson(
        '/api/video/sync',
        const <String, dynamic>{},
      );
      final Object? rows = body['synced'];
      if (rows is! List) return false;
      for (final Object? row in rows) {
        if (row is! Map<String, dynamic>) continue;
        final String status = (jStr(row['status']) ?? '').toLowerCase();
        if (status == 'succeeded' || status == 'recovered_and_stitched') {
          return true;
        }
      }
      return false;
    } catch (_) {
      // A sync failure is a retry-later, never a user-facing error: the next
      // poll runs in a few seconds and the Assets tab is the source of truth.
      return false;
    }
  }

  // ---- image path ---------------------------------------------------------

  /// `POST /api/chat` — starts one image creative and returns its task id.
  Future<ImageStartResult> startImage({
    required String instructions,
    required String propertyTitle,
    required String propertyDescription,
    required String propertyPrice,
    required String propertyLocation,
    required String contactNumber,
    required String logoUrl,
    required List<String> images,
    required String? referenceUrl,
    required String aspectRatio,
    required List<String> excludedImages,
    required bool isEdit,
  }) async {
    try {
      final Map<String, dynamic> body = await _http.postJson(
        '/api/chat',
        <String, dynamic>{
          'userInstructions': instructions,
          'propertyDescription': propertyDescription,
          'propertyTitle': propertyTitle,
          'propertyPrice': propertyPrice,
          'propertyLocation': propertyLocation,
          'contactNumber': contactNumber,
          'logoUrl': logoUrl,
          'propImages': images,
          'templateUrl': referenceUrl,
          'aspectRatio': aspectRatio,
          'model': imageModelId,
          'creativeCategory': '',
          'isOrganic': false,
          'excludedImages': excludedImages,
          'isEdit': isEdit,
        },
      );
      _throwIfError(body);
      return (
        taskId: jStr(body['taskId']),
        caption: jStr(body['caption']) ?? '',
      );
    } on NoboFailure {
      rethrow;
    } catch (e) {
      // The web page special-cases a gateway HTML body; the same advice applies.
      throw NoboFailure(
        NoboFailureKind.server,
        'The AI design engine hit a momentary gateway delay. Try again.',
        detail: e.toString(),
      );
    }
  }

  /// `POST /api/chat` — one creative in the Batch Mode flow.
  ///
  /// The batch payload is a different shape from the single-send one (it carries
  /// a style aesthetic and an `isBrandOnly` flag instead of a reference URL), so
  /// it gets its own method rather than a pile of optional arguments.
  Future<ImageStartResult> startBatchCreative({
    required String propertyTitle,
    required String propertyDescription,
    required String propertyPrice,
    required String propertyLocation,
    required String styleAesthetic,
    required String userInstructions,
    required List<String> propImages,
    required String contactNumber,
    required String logoUrl,
    required List<String> excludedImages,
    required bool isBrandOnly,
  }) async {
    final Map<String, dynamic> body = await _http.postJson(
      '/api/chat',
      <String, dynamic>{
        'propertyTitle': propertyTitle,
        'propertyDescription': propertyDescription,
        'propertyPrice': propertyPrice,
        'propertyLocation': propertyLocation,
        'creativeCategory': '',
        'styleAesthetic': styleAesthetic,
        'templateUrl': null,
        'userInstructions': userInstructions,
        'propImages': propImages,
        'isOrganic': false,
        'aspectRatio': '4:5',
        'model': imageModelId,
        'contactNumber': contactNumber,
        'logoUrl': logoUrl,
        'excludedImages': excludedImages,
        'isBrandOnly': isBrandOnly,
      },
    );
    _throwIfError(body);
    return (taskId: jStr(body['taskId']), caption: jStr(body['caption']) ?? '');
  }

  /// Kicks the server-side worker that saves the finished creative to Assets.
  ///
  /// Fire and forget on the web (`fetch(...).catch(...)`), and the same here: the
  /// screen keeps polling `/api/check-status` for the result it shows in chat, so
  /// a worker that fails to start must not fail the generation.
  void fireBackgroundWorker({
    required String userId,
    required String? productId,
    required String propertyTitle,
    required String taskId,
    required String caption,
    required String ratio,
  }) {
    unawaited(
      _http
          .postJson('/api/background-worker', <String, dynamic>{
            'userId': userId,
            'propId': productId,
            'propertyTitle': propertyTitle,
            'existingTaskId': taskId,
            'existingCaption': caption,
            'ratio': ratio,
          })
          .catchError((Object _) => <String, dynamic>{'success': false}),
    );
  }

  /// `POST /api/check-status` — one poll of an image task.
  ///
  /// Returns the finished image URL, null while it is still running, and throws
  /// when the provider reported a failure.
  Future<String?> checkImage({
    required String taskId,
    required String ratio,
  }) async {
    final Map<String, dynamic> body = await _http.postJson(
      '/api/check-status',
      <String, dynamic>{'taskId': taskId, 'ratio': ratio},
    );

    final Map<String, dynamic>? data = jMapN(body['data']);
    final String status =
        (jStr(body['status']) ??
                jStr(data?['status']) ??
                jStr(data?['state']) ??
                '')
            .toLowerCase();

    if (status == 'failed' || status == 'error') {
      throw NoboFailure(
        NoboFailureKind.server,
        jStr(body['failMsg']) ??
            jStr(data?['failMsg']) ??
            'The provider rejected the generation.',
      );
    }
    if (status != 'succeeded' && status != 'completed' && status != 'success') {
      return null;
    }

    final Object? result = body['result'] ?? data?['result'] ?? data;
    if (result is Map<String, dynamic>) {
      for (final String key in <String>['image_url', 'output_url', 'url']) {
        final String? url = jStr(result[key]);
        if (url != null && url.isNotEmpty) return url;
      }
    }
    if (result is String && result.startsWith('http')) return result;

    final String? resultJson = jStr(data?['resultJson']);
    if (resultJson != null && resultJson.isNotEmpty) {
      try {
        final Object? parsed = jsonDecode(resultJson);
        if (parsed is Map<String, dynamic>) {
          final List<String> urls = jListStrs(parsed['resultUrls']);
          if (urls.isNotEmpty) return urls.first;
          final String? url = jStr(parsed['url']);
          if (url != null && url.isNotEmpty) return url;
        }
      } catch (_) {
        // Malformed provider payload — treated as "not finished yet".
      }
    }
    return null;
  }

  // ---- batch strategy -----------------------------------------------------

  /// `POST /api/agent/strategy` — the creative angles the batch flow renders.
  Future<List<BatchAngle>> strategy({
    required String? productId,
    required String productTitle,
    required String quantity,
    required String instructions,
    required String previousAngles,
    required String creativeCategory,
    required String businessInfo,
    required String businessName,
    required String missionStatement,
  }) async {
    final Map<String, dynamic> body = await _http.postJson(
      '/api/agent/strategy',
      <String, dynamic>{
        'product': productId == null
            ? null
            : <String, dynamic>{'id': productId, 'title': productTitle},
        'quantity': int.tryParse(quantity) ?? 5,
        'instructions': instructions,
        'previousAngles': previousAngles,
        'creativeCategory': creativeCategory.isEmpty
            ? 'Premium'
            : creativeCategory,
        'businessInfo': businessInfo,
        'businessName': businessName,
        'missionStatement': missionStatement,
      },
    );
    _throwIfError(body);
    final Object? raw = body['angles'];
    if (raw is! List) return const <BatchAngle>[];
    return raw
        .whereType<Map<String, dynamic>>()
        .map(BatchAngle.fromJson)
        .toList(growable: false);
  }

  String _customInstructions(String instructions, CreativeScript script) {
    final String concept = script.concept?.description.isNotEmpty == true
        ? script.concept!.description
        : (script.concept?.visualConcept ?? '');
    final String prefix = instructions.trim();
    return <String>[
      if (prefix.isNotEmpty) prefix,
      if (concept.trim().isNotEmpty) concept.trim(),
    ].join('\n\n').trim();
  }

  /// `/api/video/*` answers 200 with `{error}` for a rejected job, so the status
  /// code alone is not enough to know a call succeeded.
  void _throwIfError(Map<String, dynamic> body) {
    final String? error = jStr(body['error']);
    if (error != null && error.isNotEmpty) {
      throw NoboFailure(NoboFailureKind.server, error);
    }
    if (body['success'] == false) {
      throw const NoboFailure(
        NoboFailureKind.server,
        'The request was refused.',
      );
    }
  }
}

/// `{concepts, refImages, imageDescriptions}` from `/api/video/concepts`.
typedef ConceptsResult = ({
  List<CreativeConcept> concepts,
  List<String> refImages,
  List<String> imageDescriptions,
});

/// `{script, refImages, imageDescriptions}` from `/api/video/script`.
typedef ScriptResult = ({
  CreativeScript script,
  List<String> refImages,
  List<String> imageDescriptions,
});

/// `{taskId, caption}` from `/api/chat`.
typedef ImageStartResult = ({String? taskId, String caption});

/// One angle from `/api/agent/strategy`.
class BatchAngle {
  const BatchAngle({
    required this.title,
    required this.brief,
    required this.visualConcept,
  });

  final String title;
  final String brief;
  final String visualConcept;

  static BatchAngle fromJson(Map<String, dynamic> json) => BatchAngle(
    title: jStrOr(json['title'], 'Untitled angle'),
    brief: jStr(json['brief']) ?? '',
    visualConcept:
        jStr(json['visual_concept']) ?? jStr(json['visualConcept']) ?? '',
  );
}
