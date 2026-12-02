import 'dart:async';
import 'dart:typed_data';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:image_picker/image_picker.dart';

import '../../core/config/nobo_env.dart';
import '../../core/providers.dart';
import '../../core/utils/json.dart';
import '../../data/repositories/nobo_failure.dart';
import 'creation_models.dart';

/// Data the Creation screen reads that no existing provider exposes.
///
/// Everything else comes from providers that already exist — `projectsProvider`
/// for the catalogue, `assetsProvider` for generated creatives,
/// `accountProvider` for the brand kit, `catalogueItemsProvider` behind
/// `ProductSearchableSelect`. Only the three reads below are new, and each is
/// defined here rather than in `lib/core/providers.dart` because that file is
/// owned elsewhere.

// ---------------------------------------------------------------------------
// The account's own design references
// ---------------------------------------------------------------------------

/// `reference_creatives` rows this screen may offer as a design reference.
///
/// The web page reads the table directly and mixes two shelves: the account's own
/// rows (`user_id = me`) **and** the shared shelf (`user_id IS NULL`). The mobile
/// repository takes a `sharedShelf` flag and returns one shelf at a time, so both
/// are fetched and concatenated — own rows first, because that is what the owner
/// recognises as theirs.
///
/// Nothing built in is ever offered. The web page's comment is explicit: the 35
/// luxury real-estate designs belong to the super admin's account and no other
/// account may be built from them.
final FutureProvider<List<CreationReference>>
creationReferencesProvider = FutureProvider<List<CreationReference>>((
  Ref ref,
) async {
  if (ref.watch(demoModeProvider)) return const <CreationReference>[];
  final repository = ref.watch(workspaceRepositoryProvider);

  // The own shelf is the one that must work — it is what the owner uploaded.
  // If it fails the screen says so, because an empty library and a broken
  // query are different problems with different remedies.
  Object? ownFailure;
  List<CreationReference> own = const <CreationReference>[];
  try {
    own = _toReferences(await repository.referenceCreatives());
  } catch (e) {
    ownFailure = e;
  }

  // The shared shelf is optional: a tenant may legitimately have no access,
  // and that must not turn the whole picker into an error.
  List<CreationReference> shared = const <CreationReference>[];
  try {
    shared = _toReferences(
      await repository.referenceCreatives(sharedShelf: true),
    );
  } catch (_) {
    shared = const <CreationReference>[];
  }

  if (ownFailure != null && shared.isEmpty) throw ownFailure;
  return <CreationReference>[...own, ...shared];
}, name: 'creationReferences');

List<CreationReference> _toReferences(
  List<({String id, String category, String url, DateTime? createdAt})> rows,
) => <CreationReference>[
  for (final row in rows)
    if (row.url.isNotEmpty)
      CreationReference(id: row.id, category: row.category, url: row.url),
];

// ---------------------------------------------------------------------------
// Presenter assets
// ---------------------------------------------------------------------------

/// The four presenter URLs on the account profile.
///
/// `presenterMode` is only meaningful when the matching URL exists, and the
/// Presenter Configuration modal prints `Configured` or `Not Uploaded` from them.
/// The web page reads them off a wider `Profile` type than this app's
/// [NoboProfile], which carries no presenter fields at all — so rather than
/// widen a model owned elsewhere, the four columns are read here.
///
/// **Repository method needed:** `WorkspaceRepository.presenterAssets()`
/// returning the same four fields. When that lands, this provider should call it
/// and the direct read below should be deleted.
final FutureProvider<PresenterAssets>
presenterAssetsProvider = FutureProvider<PresenterAssets>((Ref ref) async {
  if (ref.watch(demoModeProvider)) return PresenterAssets.empty;
  try {
    final String? id = ref.watch(accountProvider).value?.id;
    if (id == null || id.isEmpty) return PresenterAssets.empty;
    final List<Map<String, dynamic>> rows = await ref
        .watch(supabaseClientProvider)
        .from('profiles')
        .select(
          'character_url, character_audio_url, avatar_url, avatar_audio_url',
        )
        .eq('id', id)
        .limit(1);
    if (rows.isEmpty) return PresenterAssets.empty;
    final Map<String, dynamic> row = rows.first;
    return PresenterAssets(
      characterUrl: jStr(row['character_url']),
      characterAudioUrl: jStr(row['character_audio_url']),
      avatarUrl: jStr(row['avatar_url']),
      avatarAudioUrl: jStr(row['avatar_audio_url']),
    );
  } catch (_) {
    // A missing column or an RLS refusal must not break the screen: the
    // modal simply reports every slot as "Not Uploaded".
    return PresenterAssets.empty;
  }
}, name: 'presenterAssets');

// ---------------------------------------------------------------------------
// Voice samples
// ---------------------------------------------------------------------------

/// The preview clip `/api/voice/sample` serves for a voice/accent pair, or null
/// in demo mode (there is no backend to ask).
///
/// The web drops this straight into an `<audio src>`; here it is handed to the
/// same player the voiceover preview uses.
String? creationVoiceSampleUrl(CreationVoice voice, VoiceAccent accent) {
  const String base = NoboEnv.apiBaseUrl;
  if (base.isEmpty) return null;
  return '$base/api/voice/sample'
      '?voice=${Uri.encodeQueryComponent(voice.id)}'
      '&accent=${Uri.encodeQueryComponent(accent.name)}';
}

// ---------------------------------------------------------------------------
// Uploads
// ---------------------------------------------------------------------------

/// A photo the owner picked and this screen has not uploaded yet.
class PickedCreationPhoto {
  const PickedCreationPhoto({
    required this.bytes,
    required this.mime,
    required this.name,
  });

  final Uint8List bytes;
  final String mime;
  final String name;
}

/// Opens the photo picker and reads the selection into memory.
///
/// The web page uploads straight to R2 through `uploadToR2(file, folder)`; on a
/// phone the equivalent is image_picker → `WorkspaceRepository.uploadAsset`,
/// which signs the same R2 URL. Returns an empty list when the owner cancels.
Future<List<PickedCreationPhoto>> pickCreationPhotos({
  bool multiple = false,
}) async {
  final ImagePicker picker = ImagePicker();
  try {
    final List<XFile> files = multiple
        ? await picker.pickMultiImage(imageQuality: 88)
        : <XFile>[
            if (await picker.pickImage(
                  source: ImageSource.gallery,
                  imageQuality: 88,
                )
                case final XFile file)
              file,
          ];
    final List<PickedCreationPhoto> out = <PickedCreationPhoto>[];
    for (final XFile file in files) {
      final Uint8List bytes = await file.readAsBytes();
      out.add(
        PickedCreationPhoto(
          bytes: bytes,
          mime: _guessImageMime(file.name),
          name: file.name,
        ),
      );
    }
    return out;
  } catch (e) {
    throw NoboFailure(
      NoboFailureKind.unknown,
      'The photo picker could not be opened. Check that Nobogent is allowed to '
      'read your photos.',
      detail: e.toString(),
    );
  }
}

/// A reference video chosen for the "Reference Video" presenter slot.
///
/// Audio samples cannot be picked: this app has no document/audio picker
/// dependency, and `image_picker` only returns photos and videos. The Presenter
/// Configuration modal therefore explains the audio slots instead of pretending
/// to offer them.
Future<PickedCreationPhoto> pickCreationVideo() async {
  final ImagePicker picker = ImagePicker();
  try {
    final XFile? file = await picker.pickVideo(
      source: ImageSource.gallery,
      maxDuration: const Duration(seconds: 60),
    );
    if (file == null) {
      throw const NoboFailure(NoboFailureKind.unknown, 'No video was chosen.');
    }
    final Uint8List bytes = await file.readAsBytes();
    return PickedCreationPhoto(
      bytes: bytes,
      mime: _guessVideoMime(file.name),
      name: file.name,
    );
  } catch (e) {
    if (e is NoboFailure) rethrow;
    throw NoboFailure(
      NoboFailureKind.unknown,
      'The video picker could not be opened. Check that Nobogent is allowed to '
      'read your files.',
      detail: e.toString(),
    );
  }
}

String _guessImageMime(String name) {
  final String lower = name.toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.heic')) return 'image/heic';
  return 'image/jpeg';
}

String _guessVideoMime(String name) {
  final String lower = name.toLowerCase();
  if (lower.endsWith('.webm')) return 'video/webm';
  if (lower.endsWith('.mov')) return 'video/quicktime';
  return 'video/mp4';
}
