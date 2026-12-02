import 'package:flutter/foundation.dart';
import 'package:intl/intl.dart';

import '../../data/workspace_source.dart';

/// Which of the three kinds of media the library holds.
///
/// The web page (`app/dashboard/assets/page.tsx`) distinguishes three: images,
/// videos, and the `pdf`/`document` pair it draws as a brochure card. An
/// [AssetSeed] only says whether a row is a video, so a document is recognised
/// from `assets.type` — loaded by `assetExtrasProvider` — or, failing that, from
/// the file extension, which is exactly the fallback the web card uses.
enum AssetMediaKind {
  image,
  video,
  document;

  bool get isImage => this == AssetMediaKind.image;
  bool get isVideo => this == AssetMediaKind.video;
  bool get isDocument => this == AssetMediaKind.document;

  /// The word the grid and the sheets use for this kind.
  String get noun => switch (this) {
    AssetMediaKind.image => 'image',
    AssetMediaKind.video => 'video',
    AssetMediaKind.document => 'document',
  };

  /// Reads `assets.type` first, then the URL, as the web app does.
  static AssetMediaKind parse(String? rawType, String? url) {
    final String type = (rawType ?? '').toLowerCase().trim();
    if (type.contains('video') || type == 'reel' || type == 'mp4') {
      return AssetMediaKind.video;
    }
    if (type.contains('pdf') ||
        type.contains('document') ||
        type == 'doc' ||
        type == 'docx' ||
        type == 'file') {
      return AssetMediaKind.document;
    }
    if (type.contains('image') ||
        type == 'photo' ||
        type == 'creative' ||
        type == 'poster') {
      return AssetMediaKind.image;
    }

    final String path = (url ?? '').toLowerCase();
    if (_videoExtension.hasMatch(path)) return AssetMediaKind.video;
    if (_documentExtension.hasMatch(path)) return AssetMediaKind.document;
    return AssetMediaKind.image;
  }
}

final RegExp _videoExtension = RegExp(
  r'\.(mp4|mov|m4v|webm|ogg|3gp)(\?|$)',
);
final RegExp _documentExtension = RegExp(
  r'\.(pdf|docx?|txt|csv|xlsx?)(\?|$)',
);

/// The three `assets.metadata` keys the share sheet edits.
///
/// They are written by the AI caption route as ad copy, and the web page reads
/// and re-saves them alongside the caption, so the panel is not a one-way view.
@immutable
class AssetCopy {
  const AssetCopy({this.headline, this.primaryText, this.customInstructions});

  final String? headline;
  final String? primaryText;

  /// What the owner told Gemini to aim for — kept so the next generation can be
  /// steered the same way without retyping it.
  final String? customInstructions;
}

/// What `assets.metadata` and `assets.type` add to an [AssetSeed].
///
/// Read in one query by `assetExtrasProvider`. Everything here is decoration:
/// the library still lists when the read fails, which is what keeps a failed
/// enrichment from blanking the page.
@immutable
class AssetExtras {
  const AssetExtras({
    this.type,
    this.masterCreativeId,
    this.thumbnailUrl,
    this.error,
    this.copy = const AssetCopy(),
  });

  final String? type;

  /// Set when the row came out of a batch creative run. The "Campaign Ready"
  /// segment of the web page groups by this, which is the only way the four
  /// variations of one batch can be shown together.
  final String? masterCreativeId;

  final String? thumbnailUrl;

  /// Why a failed generation failed, as the engine wrote it. The web tile shows
  /// it under "Generation Failed" instead of its own generic sentence.
  final String? error;

  final AssetCopy copy;

  factory AssetExtras.fromRow(Map<String, dynamic> row) {
    final Map<String, dynamic> meta = _metaOf(row);
    return AssetExtras(
      type: _text(row['type']),
      masterCreativeId: _text(row['master_creative_id']),
      thumbnailUrl: _text(meta['thumbnailUrl']),
      error: _text(meta['error']),
      copy: AssetCopy(
        headline: _text(meta['headline']),
        primaryText: _text(meta['primary_text']),
        customInstructions: _text(meta['custom_instructions']),
      ),
    );
  }
}

/// One creative in the library, with everything the page needs to draw it.
///
/// Built from the shared [AssetSeed] so the seeded demo dataset and the live
/// backend produce the same screen — the extras only ever add.
@immutable
class LibraryAsset {
  const LibraryAsset({
    required this.id,
    required this.kind,
    required this.rawStatus,
    required this.createdAt,
    this.playableUrl,
    this.previewUrl,
    this.title,
    this.caption,
    this.projectId,
    this.durationSeconds,
    this.masterCreativeId,
    this.error,
    this.copy = const AssetCopy(),
  });

  final String id;
  final AssetMediaKind kind;

  /// The backend's own word (`Ready`, `Processing`, `Failed`, …), lowercased
  /// only where it is compared — the UI prints it as stored.
  final String rawStatus;

  final DateTime createdAt;
  final String? playableUrl;
  final String? previewUrl;
  final String? title;
  final String? caption;
  final String? projectId;
  final int? durationSeconds;
  final String? masterCreativeId;
  final String? error;
  final AssetCopy copy;

  factory LibraryAsset.fromSeed(AssetSeed seed, {AssetExtras? extras}) {
    final String status = seed.status.isEmpty ? 'ready' : seed.status;
    final String playable = normaliseAssetUrl(seed.playable);
    final String poster = normaliseAssetUrl(
      extras?.thumbnailUrl ?? seed.preview,
    );

    // The stored `type` is authoritative when the enrichment read found one.
    // Without it the seed's own video flag wins, because a row that says "video"
    // must not be re-classified as an image just because its preview is a .jpg
    // poster — and only then does the extension get a say.
    final String rawType = (extras?.type ?? '').trim();
    final AssetMediaKind kind;
    if (rawType.isNotEmpty) {
      kind = AssetMediaKind.parse(rawType, seed.playable);
    } else if (seed.isVideo) {
      kind = AssetMediaKind.video;
    } else {
      kind = AssetMediaKind.parse(null, seed.playable ?? seed.preview);
    }

    return LibraryAsset(
      id: seed.id,
      kind: kind,
      rawStatus: status,
      createdAt: seed.createdAt,
      playableUrl: playable.isEmpty ? null : playable,
      previewUrl: poster.isEmpty ? null : poster,
      title: seed.title,
      caption: seed.caption,
      projectId: seed.projectId,
      durationSeconds: seed.durationSeconds,
      masterCreativeId: extras?.masterCreativeId,
      error: extras?.error,
      copy: extras?.copy ?? const AssetCopy(),
    );
  }

  bool get isVideo => kind.isVideo;
  bool get isDocument => kind.isDocument;

  bool get isFailed => rawStatus.toLowerCase() == 'failed';

  /// The web tile's emerald tick: this row has been posted.
  bool get isPublished => rawStatus.toLowerCase() == 'published';

  /// Matches the web page's `isPending`: a row the AI is still working on, or
  /// one whose URL is still the `/processing` sentinel.
  bool get isPending {
    if (isFailed) return false;
    final String status = rawStatus.toLowerCase();
    if (status == 'processing' ||
        status == 'rendering' ||
        status == 'queued' ||
        status == 'pending') {
      return true;
    }
    return (playableUrl ?? '').contains('/processing');
  }

  /// The web page files nothing that was distributed; those rows are excluded
  /// from the library grid by the adapter, so nothing here needs to re-check it.
  bool get isCampaignReady => (masterCreativeId ?? '').isNotEmpty;

  /// Caption first — it is the name every picker shows — then the generated
  /// headline, then a neutral placeholder.
  String get label {
    for (final String? candidate in <String?>[caption, title]) {
      final String value = (candidate ?? '').trim();
      if (value.isNotEmpty) return value;
    }
    return isVideo ? 'Untitled video' : 'Untitled asset';
  }

  /// The URL the world can fetch: bundled demo art renders in the app but is not
  /// a link, so anything that leaves the device goes through this.
  String? get shareableUrl {
    final String? url = playableUrl ?? previewUrl;
    if (url == null || url.isEmpty) return null;
    return url.startsWith('http') ? url : null;
  }

  /// A video's poster is its thumbnail; an image is its own preview.
  String? get tileSource => isVideo ? (previewUrl ?? playableUrl) : previewUrl;

  LibraryAsset copyWith({
    String? caption,
    AssetCopy? copy,
    String? projectId,
    bool clearProject = false,
  }) {
    return LibraryAsset(
      id: id,
      kind: kind,
      rawStatus: rawStatus,
      createdAt: createdAt,
      playableUrl: playableUrl,
      previewUrl: previewUrl,
      title: title,
      caption: caption ?? this.caption,
      projectId: clearProject ? null : (projectId ?? this.projectId),
      durationSeconds: durationSeconds,
      masterCreativeId: masterCreativeId,
      error: error,
      copy: copy ?? this.copy,
    );
  }
}

/// One batch of variations under a single master creative.
///
/// The web page renders these as cards, one per `master_creative_id`, headed by
/// the product the batch belongs to and the moment it was made.
@immutable
class CreativeBatch {
  const CreativeBatch({
    required this.id,
    required this.assets,
    required this.createdAt,
    this.projectTitle,
    this.tags = const <String>[],
  });

  final String id;
  final List<LibraryAsset> assets;
  final DateTime createdAt;
  final String? projectTitle;

  /// The offering's internal tags — the web header prints them under the title,
  /// because they are how an owner tells two similarly named offerings apart.
  final List<String> tags;

  /// `Batch ID: 4F1A9C` — the web header takes the last six characters.
  String get shortId {
    final String tail = id.length <= 6 ? id : id.substring(id.length - 6);
    return tail.toUpperCase();
  }

  String get title {
    final String? name = (projectTitle ?? '').trim().isEmpty
        ? null
        : projectTitle!.trim();
    return name ?? 'Creative Group';
  }

  String? get tagsLabel =>
      tags.isEmpty ? null : 'Internal tags: ${tags.join(', ')}';

  String get variationLabel =>
      assets.length == 1 ? '1 Variation' : '${assets.length} Variations';

  String get whenLabel => DateFormat('d MMM, h:mm a').format(createdAt);
}

/// Groups [assets] the way the web page's "Campaign Ready" segment does: one
/// card per master creative, batches newest first, each keeping the library's
/// own order inside.
///
/// [tagsByProject] is `properties.tags`; a batch with no tag entry simply has no
/// tags line, which is what the web header does too.
List<CreativeBatch> groupCreativeBatches(
  List<LibraryAsset> assets,
  Map<String, String> projectTitles, {
  Map<String, List<String>> tagsByProject = const <String, List<String>>{},
}) {
  final Map<String, List<LibraryAsset>> byBatch = <String, List<LibraryAsset>>{};
  for (final LibraryAsset asset in assets) {
    final String id = asset.masterCreativeId?.trim() ?? '';
    if (id.isEmpty) continue;
    byBatch.putIfAbsent(id, () => <LibraryAsset>[]).add(asset);
  }

  final List<CreativeBatch> batches = <CreativeBatch>[
    for (final MapEntry<String, List<LibraryAsset>> entry in byBatch.entries)
      CreativeBatch(
        id: entry.key,
        assets: entry.value,
        createdAt: entry.value.first.createdAt,
        projectTitle: projectTitles[entry.value.first.projectId],
        tags: tagsByProject[entry.value.first.projectId] ?? const <String>[],
      ),
  ];
  batches.sort(
    (CreativeBatch a, CreativeBatch b) => b.createdAt.compareTo(a.createdAt),
  );
  return batches;
}

/// The web app's `fixR2Url`: strips the redundant bucket prefix some older rows
/// carry, so a stored URL and the same object requested directly are one URL.
String normaliseAssetUrl(String? url) {
  final String value = (url ?? '').trim();
  if (value.isEmpty) return '';
  return value.replaceFirst('.r2.dev/adrolls-storage/', '.r2.dev/');
}

/// The web page's library sort: rows the AI is still working on first, then
/// newest first. Stable enough that a refresh does not reshuffle the grid.
List<LibraryAsset> sortLibrary(List<LibraryAsset> assets) {
  final List<LibraryAsset> sorted = <LibraryAsset>[...assets];
  sorted.sort((LibraryAsset a, LibraryAsset b) {
    if (a.isPending && !b.isPending) return -1;
    if (!a.isPending && b.isPending) return 1;
    return b.createdAt.compareTo(a.createdAt);
  });
  return sorted;
}

// ---------------------------------------------------------------------------
// Product media limits
//
// Ported from `lib/catalog/product-media.ts`, which is also what the agent's
// attach tool enforces. The numbers are deliberately modest — this is a
// phone-first product and storage is the one cost that grows quietly.
// ---------------------------------------------------------------------------

/// Largest single file and most of one kind a single offering may carry.
@immutable
class MediaLimit {
  const MediaLimit({
    required this.maxBytes,
    required this.maxPerProduct,
    required this.label,
  });

  final int maxBytes;
  final int maxPerProduct;

  /// The word the refusal message uses — "That video is 62 MB…".
  final String label;
}

const Map<AssetMediaKind, MediaLimit> kMediaLimits = <AssetMediaKind, MediaLimit>{
  AssetMediaKind.image: MediaLimit(
    maxBytes: 10 * 1024 * 1024,
    maxPerProduct: 20,
    label: 'photo',
  ),
  AssetMediaKind.video: MediaLimit(
    maxBytes: 50 * 1024 * 1024,
    maxPerProduct: 5,
    label: 'video',
  ),
  AssetMediaKind.document: MediaLimit(
    maxBytes: 10 * 1024 * 1024,
    maxPerProduct: 10,
    label: 'document',
  ),
};

/// Extensions the catalogue accepts, by kind. MIME types are unreliable across
/// Android share sheets, which is why the web app decides on the name too.
const Map<AssetMediaKind, List<String>> kMediaExtensions =
    <AssetMediaKind, List<String>>{
      AssetMediaKind.image: <String>[
        'jpg',
        'jpeg',
        'png',
        'webp',
        'avif',
        'heic',
      ],
      AssetMediaKind.video: <String>['mp4', 'mov', 'm4v', 'webm'],
      AssetMediaKind.document: <String>[
        'pdf',
        'doc',
        'docx',
        'txt',
        'csv',
        'xls',
        'xlsx',
      ],
    };

/// `photo.JPG` → `jpg`.
String extensionOf(String filename) {
  final Match? match = RegExp(r'\.([a-z0-9]+)$', caseSensitive: false)
      .firstMatch(filename.trim());
  return match == null ? '' : match.group(1)!.toLowerCase();
}

/// Which kind a file is, from its extension. Unknown extensions are not guessed.
AssetMediaKind? mediaKindOf(String filename) {
  final String extension = extensionOf(filename);
  if (extension.isEmpty) return null;
  for (final AssetMediaKind kind in AssetMediaKind.values) {
    if (kMediaExtensions[kind]!.contains(extension)) return kind;
  }
  return null;
}

/// `2.4 MB`, `860.1 MB` — the unit the limits are quoted in.
String megabytesLabel(int bytes) {
  final double value = bytes / (1024 * 1024);
  return '${(value * 10).round() / 10} MB';
}

/// Whether a file may be attached to an offering, and if not, why.
@immutable
class MediaUploadVerdict {
  const MediaUploadVerdict({required this.ok, this.kind, this.reason});

  const MediaUploadVerdict.accepted(this.kind)
    : ok = true,
      reason = null;

  const MediaUploadVerdict.refused(this.reason, {this.kind}) : ok = false;

  final bool ok;
  final AssetMediaKind? kind;

  /// Why it was refused, in words an owner can act on.
  final String? reason;
}

/// [attached] is how many of that kind the offering already carries, so the
/// per-offering cap is checked against reality rather than assumed.
MediaUploadVerdict checkMediaUpload({
  required String name,
  required int size,
  Map<AssetMediaKind, int> attached = const <AssetMediaKind, int>{},
}) {
  final String trimmed = name.trim();
  final AssetMediaKind? kind = mediaKindOf(trimmed);
  if (kind == null) {
    final String extension = extensionOf(trimmed);
    return MediaUploadVerdict.refused(
      extension.isEmpty
          ? '“$trimmed” has no file extension, so this catalogue cannot tell '
                'what it is. Photos (JPG, PNG, WebP), videos (MP4, MOV) and '
                'documents (PDF, Word, Excel, CSV) are fine.'
          : '“$trimmed” is a .$extension file, which this catalogue does not '
                'take. Photos (JPG, PNG, WebP), videos (MP4, MOV) and documents '
                '(PDF, Word, Excel, CSV) are fine.',
    );
  }

  final MediaLimit limit = kMediaLimits[kind]!;
  if (size <= 0) {
    return MediaUploadVerdict.refused(
      '“$trimmed” looks empty — it may not have copied properly.',
      kind: kind,
    );
  }
  if (size > limit.maxBytes) {
    return MediaUploadVerdict.refused(
      'That ${limit.label} is ${megabytesLabel(size)}; the limit is '
      '${megabytesLabel(limit.maxBytes)}. '
      '${kind == AssetMediaKind.video ? 'Trim it, or send a shorter clip.' : 'Shrink it and try again.'}',
      kind: kind,
    );
  }

  final int already = attached[kind] ?? 0;
  if (already >= limit.maxPerProduct) {
    return MediaUploadVerdict.refused(
      'This product already has $already ${limit.label}'
      '${already == 1 ? '' : 's'}, which is the limit. Remove one first, or '
          'attach this to a different product.',
      kind: kind,
    );
  }

  return MediaUploadVerdict.accepted(kind);
}

/// The `assets.metadata` reads the library needs, tolerant of every shape the
/// column has been written in.
Map<String, dynamic> _metaOf(Map<String, dynamic> row) {
  final Object? raw = row['metadata'];
  if (raw is Map<String, dynamic>) return raw;
  if (raw is Map) {
    return raw.map((Object? k, Object? v) => MapEntry<String, dynamic>(
      k.toString(),
      v,
    ));
  }
  return const <String, dynamic>{};
}

String? _text(Object? value) {
  if (value == null) return null;
  final String text = value.toString().trim();
  return text.isEmpty ? null : text;
}
