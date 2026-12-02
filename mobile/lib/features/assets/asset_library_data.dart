import 'package:flutter/foundation.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:supabase_flutter/supabase_flutter.dart';

import '../../core/providers.dart';
import '../../core/utils/json.dart';
import '../../data/remote/nobo_http.dart';
import '../../data/repositories/auth_repository.dart';
import '../../data/repositories/workspace_repository.dart';
import '../../data/workspace_source.dart';
import 'asset_library_models.dart';

/// A social network the share sheet can publish to.
///
/// WhatsApp is absent on purpose: it is not a publish target, it is the phone's
/// own share sheet, so the sheet hands the file over rather than posting it.
enum SocialChannel { facebook, instagram, linkedin, everywhere }

extension SocialChannelLabel on SocialChannel {
  String get label => switch (this) {
    SocialChannel.facebook => 'Facebook',
    SocialChannel.instagram => 'Instagram',
    SocialChannel.linkedin => 'LinkedIn',
    SocialChannel.everywhere => 'everywhere',
  };
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

/// `assets.metadata` plus `type` and `master_creative_id`, keyed by asset id.
///
/// One query, and strictly decoration: the library lists from [assetsProvider],
/// so a failed or unavailable enrichment leaves every tile in place with a
/// plainer card — it never blanks the page. Demo mode has no backend to ask.
final FutureProvider<Map<String, AssetExtras>> assetExtrasProvider =
    FutureProvider<Map<String, AssetExtras>>((Ref ref) async {
      if (ref.watch(demoModeProvider)) return const <String, AssetExtras>{};
      final String? ownerId = ref.watch(authRepositoryProvider).currentUser?.id;
      if (ownerId == null) return const <String, AssetExtras>{};
      try {
        final List<Map<String, dynamic>> rows = await ref
            .watch(supabaseClientProvider)
            .from('assets')
            .select('id, type, master_creative_id, metadata')
            .eq('user_id', ownerId)
            .limit(300);
        final Map<String, AssetExtras> out = <String, AssetExtras>{};
        for (final Map<String, dynamic> row in rows) {
          final String id = jStrOr(row['id']);
          if (id.isEmpty) continue;
          out[id] = AssetExtras.fromRow(row);
        }
        return out;
      } catch (e) {
        debugPrint('asset extras unavailable: $e');
        return const <String, AssetExtras>{};
      }
    }, name: 'assetExtras');

/// The library, in the order the grid draws it.
///
/// [assetsProvider] stays the source of the rows — it is what the seeded demo
/// dataset and the live PostgREST read both feed — and this adds the two things
/// the page needs that an [AssetSeed] does not carry: a row's real kind (so a
/// PDF is a brochure, not a broken image) and its creative batch.
final FutureProvider<List<LibraryAsset>> assetLibraryProvider =
    FutureProvider<List<LibraryAsset>>((Ref ref) async {
      final List<AssetSeed> seeds = await ref.watch(assetsProvider.future);
      final Map<String, AssetExtras> extras = await ref.watch(
        assetExtrasProvider.future,
      );
      final List<LibraryAsset> assets = <LibraryAsset>[
        for (final AssetSeed seed in seeds)
          // The web page keeps distributed rows out of the library; the seed
          // adapter does not filter them, so this is where they go.
          if (seed.status.toLowerCase() != 'distributed')
            LibraryAsset.fromSeed(seed, extras: extras[seed.id]),
      ];
      return sortLibrary(assets);
    }, name: 'assetLibrary');

/// `projectId -> title`, for the batch headers and the product filter.
final Provider<Map<String, String>> projectTitlesProvider =
    Provider<Map<String, String>>((Ref ref) {
      final List<ProjectSeed> projects =
          ref.watch(projectsProvider).value ?? const <ProjectSeed>[];
      return <String, String>{
        for (final ProjectSeed project in projects) project.id: project.title,
      };
    }, name: 'projectTitles');

/// `properties.tags`, keyed by product id.
///
/// The web page prints an offering's internal tags in two places: inside the
/// product filter (`Sector 82 [residential, ready]`) and under a Campaign Ready
/// batch header, because the tags are how an owner tells two similarly named
/// offerings apart. [ProjectSeed] does not carry them, so this is one small
/// read — and it is decoration only: without it the filter and the batch header
/// simply say less, exactly as they do on the web when a product has no tags.
final FutureProvider<Map<String, List<String>>> productTagsProvider =
    FutureProvider<Map<String, List<String>>>((Ref ref) async {
      if (ref.watch(demoModeProvider)) return const <String, List<String>>{};
      final String? ownerId = ref.watch(authRepositoryProvider).currentUser?.id;
      if (ownerId == null) return const <String, List<String>>{};
      try {
        final List<Map<String, dynamic>> rows = await ref
            .watch(supabaseClientProvider)
            .from('properties')
            .select('id, tags')
            .eq('user_id', ownerId)
            .limit(300);
        final Map<String, List<String>> out = <String, List<String>>{};
        for (final Map<String, dynamic> row in rows) {
          final String id = jStrOr(row['id']);
          final List<String> tags = jListStrs(row['tags']);
          if (id.isEmpty || tags.isEmpty) continue;
          out[id] = tags;
        }
        return out;
      } catch (e) {
        debugPrint('product tags unavailable: $e');
        return const <String, List<String>>{};
      }
    }, name: 'productTags');

/// One row of a product's own media, as `ProductMediaPanel` lists it.
@immutable
class ProductMediaRow {
  const ProductMediaRow({
    required this.id,
    required this.url,
    required this.kind,
    required this.caption,
  });

  final String id;
  final String url;
  final AssetMediaKind kind;
  final String caption;

  bool get hasPublicUrl => url.startsWith('http');
}

/// The files attached to one offering, and how many of each kind.
@immutable
class ProductMedia {
  const ProductMedia({
    required this.rows,
    required this.counts,
  });

  const ProductMedia.empty()
    : rows = const <ProductMediaRow>[],
      counts = const <AssetMediaKind, int>{};

  final List<ProductMediaRow> rows;
  final Map<AssetMediaKind, int> counts;

  List<ProductMediaRow> ofKind(AssetMediaKind kind) => rows
      .where((ProductMediaRow row) => row.kind == kind)
      .toList(growable: false);

  int get total => rows.length;
}

/// The media attached to a single offering (`assets.product_id`).
///
/// `product_id` is not part of [AssetSeed] — the panel needs the rows in upload
/// order with their captions, which is a different question from "what is in the
/// library" — so it is read directly, scoped to the owner like every other read.
final productMediaProvider =
    FutureProvider.family<ProductMedia, String>((Ref ref, String productId) async {
      if (productId.isEmpty || ref.watch(demoModeProvider)) {
        return const ProductMedia.empty();
      }
      final String? ownerId = ref.watch(authRepositoryProvider).currentUser?.id;
      if (ownerId == null) return const ProductMedia.empty();
      final List<Map<String, dynamic>> rows = await ref
          .watch(supabaseClientProvider)
          .from('assets')
          .select('id, url, type, caption')
          .eq('user_id', ownerId)
          .eq('product_id', productId)
          .limit(200);

      final List<ProductMediaRow> media = <ProductMediaRow>[
        for (final Map<String, dynamic> row in rows)
          ProductMediaRow(
            id: jStrOr(row['id']),
            url: normaliseAssetUrl(jStr(row['url'])),
            kind: AssetMediaKind.parse(jStr(row['type']), jStr(row['url'])),
            caption: jStrOr(row['caption']),
          ),
      ];
      final Map<AssetMediaKind, int> counts = <AssetMediaKind, int>{
        for (final AssetMediaKind kind in AssetMediaKind.values)
          kind: media.where((ProductMediaRow r) => r.kind == kind).length,
      };
      return ProductMedia(rows: media, counts: counts);
    }, name: 'productMedia');

/// How many files across the workspace are attached to an offering at all.
///
/// The collapsed panel says this instead of nothing, which is the whole reason
/// the panel can afford to sit shut.
final attachedMediaCountProvider = FutureProvider<int>((Ref ref) async {
  if (ref.watch(demoModeProvider)) return 0;
  final String? ownerId = ref.watch(authRepositoryProvider).currentUser?.id;
  if (ownerId == null) return 0;
  try {
    // Ids only, bounded: this is the collapsed panel's one-line summary, not a
    // report, so it must never turn into an unbounded read.
    final List<dynamic> rows = await ref
        .watch(supabaseClientProvider)
        .from('assets')
        .select('id')
        .eq('user_id', ownerId)
        .not('product_id', 'is', null)
        .limit(1000);
    return rows.length;
  } catch (e) {
    debugPrint('attached media count unavailable: $e');
    return 0;
  }
}, name: 'attachedMediaCount');

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

/// The writes this page makes.
///
/// Renaming a caption and deleting a row already live on
/// [WorkspaceRepository] and are called through it. The rest are here because
/// the repository does not have them yet: the product link, the saved ad copy,
/// the AI caption route and the publish routes. Every row write is scoped with
/// `.eq('user_id', …)` for the same reason the repository's are — the `assets`
/// table's RLS is permissive, so an id-only update can reach another tenant.
@immutable
class AssetLibraryApi {
  const AssetLibraryApi({
    required SupabaseClient client,
    required NoboHttp http,
    required WorkspaceRepository repository,
    required String? ownerId,
  }) : _client = client,
       _http = http,
       _repository = repository,
       _ownerId = ownerId;

  final SupabaseClient _client;
  final NoboHttp _http;
  final WorkspaceRepository _repository;
  final String? _ownerId;

  WorkspaceRepository get repository => _repository;

  String _owner() {
    final String? id = _ownerId;
    if (id == null) {
      throw const NoboFailure(
        NoboFailureKind.unauthorized,
        'This needs a signed-in workspace. Connect your account, then try '
            'again — a preview build has no library to write to.',
      );
    }
    return id;
  }

  /// Links a creative to a product, or clears the link when [projectId] is null.
  Future<void> linkProject({
    required String assetId,
    required String? projectId,
  }) async {
    final String owner = _owner();
    try {
      await _client
          .from('assets')
          .update(<String, dynamic>{
            'property_id': (projectId ?? '').isEmpty ? null : projectId,
          })
          .eq('user_id', owner)
          .eq('id', assetId);
    } catch (e) {
      throw mapError(e);
    }
  }

  /// Detaches a file from an offering without deleting it from the library —
  /// which is the point of the panel's icon: deleting storage from a catalogue
  /// line item would be a surprise.
  Future<void> detachFromProduct(String assetId) async {
    final String owner = _owner();
    try {
      await _client
          .from('assets')
          .update(<String, dynamic>{
            'product_id': null,
            'property_id': null,
          })
          .eq('user_id', owner)
          .eq('id', assetId);
    } catch (e) {
      throw mapError(e);
    }
  }

  /// Saves the caption and the three ad-copy keys.
  ///
  /// The row's existing `metadata` is read first and merged, so saving copy never
  /// drops the keys this page does not edit — the thumbnail, the duration, the
  /// engine that made the creative.
  Future<void> saveCopy({
    required String assetId,
    required String caption,
    required AssetCopy copy,
  }) async {
    final String owner = _owner();
    try {
      final Map<String, dynamic>? row = await _client
          .from('assets')
          .select('metadata')
          .eq('user_id', owner)
          .eq('id', assetId)
          .maybeSingle();
      final Map<String, dynamic> existing = jMap(row?['metadata']);

      await _client
          .from('assets')
          .update(<String, dynamic>{
            'caption': caption.trim(),
            'metadata': <String, dynamic>{
              ...existing,
              'headline': _orNull(copy.headline),
              'primary_text': _orNull(copy.primaryText),
              'custom_instructions': _orNull(copy.customInstructions),
            },
          })
          .eq('user_id', owner)
          .eq('id', assetId);
    } catch (e) {
      throw mapError(e);
    }
  }

  /// Inserts an uploaded file as one offering's media.
  ///
  /// Both `product_id` (what the agent reads) and `property_id` (what this page's
  /// product filter reads) are set, so the file shows up under the offering in
  /// both worlds instead of being orphaned in one of them.
  Future<void> attachToProduct({
    required String productId,
    required String url,
    required AssetMediaKind kind,
    required String caption,
    required String folder,
    required int bytes,
    String? instructions,
  }) async {
    final String owner = _owner();
    try {
      await _client.from('assets').insert(<String, dynamic>{
        'user_id': owner,
        'product_id': productId,
        'property_id': productId,
        'type': kind.name,
        'url': url,
        'caption': caption,
        'metadata': <String, dynamic>{
          'folder': folder,
          'source': 'catalogue',
          'bytes': bytes,
          'custom_instructions': _orNull(instructions),
        },
        'status': 'Ready',
      });
    } catch (e) {
      throw mapError(e);
    }
  }

  /// `POST /api/assets/generate-caption` — the AI writes the copy for one asset.
  ///
  /// Returns the caption and the two ad-copy fields, which is exactly what the
  /// route hands back: `social_post_description`, `headline` and `primary_text`.
  Future<({String? caption, AssetCopy copy})> generateCaptions({
    required LibraryAsset asset,
    required String instructions,
  }) async {
    try {
      final Map<String, dynamic> body = await _http.postJson(
        '/api/assets/generate-caption',
        <String, dynamic>{
          'url': asset.shareableUrl ?? asset.playableUrl ?? '',
          'type': asset.kind.name,
          'assetId': asset.id,
          if (asset.projectId != null) 'propertyId': asset.projectId,
          'customInstructions': instructions.trim(),
        },
      );
      final Map<String, dynamic> captions = jMap(body['captions']);
      if (captions.isEmpty) {
        throw const NoboFailure(
          NoboFailureKind.server,
          'The AI came back without any copy for this asset. Try again, or '
              'write the caption yourself.',
        );
      }
      return (
        caption: jStr(captions['social_post_description']),
        copy: AssetCopy(
          headline: jStr(captions['headline']),
          primaryText: jStr(captions['primary_text']),
          customInstructions: instructions.trim().isEmpty
              ? null
              : instructions.trim(),
        ),
      );
    } catch (e) {
      throw mapError(e);
    }
  }

  /// Publishes one asset through the routes the web page uses.
  ///
  /// Returns the sentence to show the owner: the universal route answers with a
  /// message, the single-platform routes answer with success, so both are turned
  /// into one line here rather than in the sheet.
  Future<String> publish({
    required LibraryAsset asset,
    required String caption,
    required SocialChannel channel,
  }) async {
    final String url = asset.shareableUrl ?? asset.playableUrl ?? '';
    try {
      switch (channel) {
        case SocialChannel.facebook:
          await _http.postJson('/api/post-social', <String, dynamic>{
            'imageUrl': url,
            'caption': caption,
          });
          return 'Published to your Facebook Page.';
        case SocialChannel.instagram:
          await _http.postJson('/api/post-instagram', <String, dynamic>{
            'imageUrl': url,
            'caption': caption,
          });
          return 'Published to Instagram.';
        case SocialChannel.linkedin:
          await _http.postJson('/api/post/linkedin', <String, dynamic>{
            'assetUrl': url,
            'text': caption,
            'type': asset.kind.name,
          });
          return 'Published to LinkedIn.';
        case SocialChannel.everywhere:
          final Map<String, dynamic> body = await _http.postJson(
            '/api/post-universal',
            <String, dynamic>{
              'imageUrl': url,
              'caption': caption,
              'type': asset.kind.name,
              'platforms': <String>['facebook', 'instagram', 'linkedin'],
            },
          );
          final String message = jStrOr(
            body['message'],
            'Your creative was published across your connected platforms.',
          );
          final List<String> failed = jListStrs(body['failed']);
          return failed.isEmpty
              ? message
              : '$message Some platforms were skipped: ${failed.join(', ')}.';
      }
    } catch (e) {
      throw mapError(e);
    }
  }

  /// `POST /api/video/sync` — the self-healing check the web page runs every
  /// eight seconds while anything is rendering, in case a render's callback
  /// never reached the backend.
  Future<void> syncRenders() async {
    try {
      await _http.postJson('/api/video/sync', <String, dynamic>{});
    } catch (e) {
      debugPrint('render sync skipped: $e');
    }
  }

  /// `POST /api/assets/cleanup`, the maintenance sweep the web page fires after
  /// every load. Best-effort: it never surfaces to the owner.
  Future<void> cleanup() async {
    try {
      await _http.postJson('/api/assets/cleanup', <String, dynamic>{});
    } catch (e) {
      debugPrint('asset cleanup skipped: $e');
    }
  }

  /// `POST /api/assets/compress` — the server-side path a video upload takes.
  ///
  /// A video is not registered from the device: it goes to `temp/raw-videos` and
  /// this route transcodes it and writes the asset row, which is why nothing else
  /// in the app inserts a video.
  Future<void> compressVideo({
    required String tempUrl,
    required String fileName,
    required String contentType,
    required int bytes,
    String? projectId,
    String? instructions,
  }) async {
    try {
      await _http.postJson('/api/assets/compress', <String, dynamic>{
        'tempUrl': tempUrl,
        'fileName': fileName,
        'fileType': contentType,
        'fileSize': bytes,
        if (projectId != null) 'propertyId': projectId,
        if (instructions != null) 'customInstructions': instructions,
      });
    } catch (e) {
      throw mapError(e);
    }
  }
}

/// The page's write surface, wired from the app's providers.
final Provider<AssetLibraryApi> assetLibraryApiProvider =
    Provider<AssetLibraryApi>((Ref ref) {
      return AssetLibraryApi(
        client: ref.watch(supabaseClientProvider),
        http: ref.watch(noboHttpProvider),
        repository: ref.watch(workspaceRepositoryProvider),
        ownerId: ref.watch(authRepositoryProvider).currentUser?.id,
      );
    }, name: 'assetLibraryApi');

String? _orNull(String? value) {
  final String text = (value ?? '').trim();
  return text.isEmpty ? null : text;
}
