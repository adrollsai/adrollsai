import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:image_picker/image_picker.dart';

import '../../core/design/nobo_colors.dart';
import '../../core/design/nobo_metrics.dart';
import '../../core/design/nobo_type.dart';
import '../../core/ui/controls.dart';
import '../../core/ui/feedback.dart';
import '../../core/ui/media.dart';
import '../../core/ui/surfaces.dart';
import '../../data/repositories/auth_repository.dart';
import '../pwa/agent_attachments.dart';
import '../shared/selects.dart';
import 'asset_library_data.dart';
import 'asset_library_models.dart';

/// Attach an offering's own photos, footage and documents.
///
/// The catalogue knows what a business sells and the library knows what it owns;
/// this is the control that joins them, and the native port of
/// `components/catalog/ProductMediaPanel.tsx`. The rows it writes set both
/// `product_id` (what the agent reads) and `property_id` (what this page's
/// product filter reads), so a file attached here shows up in both worlds.
///
/// It is collapsed by default for the same reason it is on the web: the asset
/// library is already busy, and a second always-open upload panel would be the
/// clutter this design is trying to remove. Collapsed, it still says how many
/// files the workspace has attached to offerings.
class ProductMediaPanel extends ConsumerStatefulWidget {
  const ProductMediaPanel({this.initialProductId, super.key});

  final String? initialProductId;

  @override
  ConsumerState<ProductMediaPanel> createState() => _ProductMediaPanelState();
}

class _ProductMediaPanelState extends ConsumerState<ProductMediaPanel> {
  late bool _open = (widget.initialProductId ?? '').isNotEmpty;
  String? _productId;

  bool _uploading = false;
  String? _progress;
  String? _notice;

  String get _selected => _productId ?? '';

  void _toast(String message) {
    final NoboColors c = context.nobo;
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(
        content: Text(message, style: NoboType.label.copyWith(color: c.onNavy)),
        behavior: SnackBarBehavior.floating,
        backgroundColor: c.navy,
      ),
    );
  }

  Future<void> _upload() async {
    final String productId = _selected;
    if (productId.isEmpty) return;

    final List<XFile> picked = await ImagePicker().pickMultipleMedia();
    if (picked.isEmpty || !mounted) return;

    final AssetLibraryApi api = ref.read(assetLibraryApiProvider);
    final ProductMedia current =
        ref.read(productMediaProvider(productId)).value ??
        const ProductMedia.empty();

    // Validate against a running tally, so a multi-select cannot slip past the
    // per-offering cap halfway through and leave the offering over its limit.
    final Map<AssetMediaKind, int> tally = <AssetMediaKind, int>{
      ...current.counts,
    };
    final String folder = 'product-${productId.length <= 8 ? productId : productId.substring(0, 8)}';

    setState(() {
      _uploading = true;
      _notice = null;
      _progress = null;
    });

    int added = 0;
    final List<String> refusals = <String>[];

    for (final XFile file in picked) {
      try {
        final int bytes = await file.length();
        final MediaUploadVerdict verdict = checkMediaUpload(
          name: file.name,
          size: bytes,
          attached: tally,
        );
        final AssetMediaKind? kind = verdict.kind;
        if (!verdict.ok || kind == null) {
          refusals.add(verdict.reason ?? '“${file.name}” could not be attached.');
          continue;
        }

        if (mounted) {
          setState(() => _progress = 'Uploading ${file.name}…');
        }

        final String url = await api.repository.uploadAsset(
          bytes: await file.readAsBytes(),
          fileName: file.name,
          contentType: _contentTypeOf(file, kind),
          folder: folder,
        );
        await api.attachToProduct(
          productId: productId,
          url: url,
          kind: kind,
          caption: file.name.replaceFirst(RegExp(r'\.[^.]+$'), ''),
          folder: folder,
          bytes: bytes,
        );
        tally[kind] = (tally[kind] ?? 0) + 1;
        added += 1;
      } on NoboFailure catch (e) {
        refusals.add(e.message);
      } catch (e) {
        refusals.add(mapError(e).message);
      }
    }

    if (!mounted) return;
    setState(() {
      _uploading = false;
      _progress = null;
      _notice = refusals.isEmpty ? null : refusals.first;
    });

    ref.invalidate(productMediaProvider(productId));
    ref.invalidate(attachedMediaCountProvider);
    ref.invalidate(assetLibraryProvider);

    if (added > 0) {
      _toast(
        'Attached $added file${added == 1 ? '' : 's'} to this offering',
      );
    } else if (refusals.isNotEmpty) {
      _toast(refusals.first);
    }
  }

  Future<void> _detach(ProductMediaRow row) async {
    try {
      await ref.read(assetLibraryApiProvider).detachFromProduct(row.id);
      if (!mounted) return;
      ref.invalidate(productMediaProvider(_selected));
      ref.invalidate(attachedMediaCountProvider);
      ref.invalidate(assetLibraryProvider);
      _toast('Detached — the file is still in your library');
    } catch (e) {
      if (!mounted) return;
      _toast(mapError(e).message);
    }
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final int attached = ref.watch(attachedMediaCountProvider).value ?? 0;

    return NoboCard(
      padding: EdgeInsets.zero,
      radius: NoboRadius.lg,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: <Widget>[
          InkWell(
            onTap: () => setState(() => _open = !_open),
            child: Padding(
              padding: const EdgeInsets.fromLTRB(
                NoboSpace.base,
                NoboSpace.base,
                NoboSpace.md,
                NoboSpace.base,
              ),
              child: Row(
                children: <Widget>[
                  Container(
                    width: 34,
                    height: 34,
                    decoration: BoxDecoration(
                      color: c.primaryWash,
                      borderRadius: NoboRadius.rSm,
                    ),
                    child: Icon(
                      Icons.attach_file_rounded,
                      size: 17,
                      color: c.primary,
                    ),
                  ),
                  const SizedBox(width: NoboSpace.md),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      mainAxisSize: MainAxisSize.min,
                      children: <Widget>[
                        Text(
                          'Product media',
                          style: NoboType.subtitle.copyWith(color: c.ink),
                        ),
                        const SizedBox(height: 2),
                        Text(
                          attached > 0
                              ? '$attached file${attached == 1 ? '' : 's'} attached to offerings — the agent uses these before stock imagery'
                              : 'Attach photos, footage and PDFs to an offering so the agent uses the real thing',
                          maxLines: 2,
                          overflow: TextOverflow.ellipsis,
                          style: NoboType.caption.copyWith(
                            color: c.inkSecondary,
                            height: 1.35,
                          ),
                        ),
                      ],
                    ),
                  ),
                  AnimatedRotation(
                    turns: _open ? 0.5 : 0,
                    duration: NoboMotion.fast,
                    child: Icon(
                      Icons.expand_more_rounded,
                      size: 20,
                      color: c.inkTertiary,
                    ),
                  ),
                ],
              ),
            ),
          ),
          if (_open) ...<Widget>[
            Divider(height: 1, color: c.hairline),
            Padding(
              padding: const EdgeInsets.all(NoboSpace.base),
              child: _body(context),
            ),
          ],
        ],
      ),
    );
  }

  Widget _body(BuildContext context) {
    final NoboColors c = context.nobo;
    final AsyncValue<List<CatalogueItem>> products = ref.watch(
      catalogueItemsProvider,
    );
    final List<CatalogueItem> items =
        products.value ?? const <CatalogueItem>[];

    if (products.isLoading) {
      return const Padding(
        padding: EdgeInsets.symmetric(vertical: NoboSpace.md),
        child: NoboLoading(label: 'Loading your offerings…'),
      );
    }
    if (products.hasError && items.isEmpty) {
      return WebSectionError(
        error: products.error!,
        title: 'Your offerings could not be loaded',
        onRetry: () => ref.invalidate(catalogueItemsProvider),
      );
    }
    if (items.isEmpty) {
      return Text(
        'You have no offerings in the catalogue yet. Add one first — then its '
        'photos and footage can be attached here.',
        style: NoboType.body.copyWith(color: c.inkSecondary),
      );
    }

    // Default to the first offering, as the web panel does, without firing a
    // write: the picker simply shows what is selected.
    _productId ??= items.first.id;
    final String productId = _selected;

    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: <Widget>[
        ProductSearchableSelect(
          value: productId,
          onChanged: (CatalogueItem? item) {
            setState(() {
              _productId = item?.id ?? '';
              _notice = null;
              _progress = null;
            });
          },
        ),
        const SizedBox(height: NoboSpace.md),
        NoboButton(
          label: _uploading ? 'Uploading…' : 'Upload files',
          icon: Icons.upload_rounded,
          loading: _uploading,
          expand: true,
          onPressed: _uploading || productId.isEmpty
              ? null
              : () => unawaited(_upload()),
        ),
        const SizedBox(height: NoboSpace.sm),
        Text(
          'Photos up to ${megabytesLabel(kMediaLimits[AssetMediaKind.image]!.maxBytes)} '
          '(${kMediaLimits[AssetMediaKind.image]!.maxPerProduct}), footage up to '
          '${megabytesLabel(kMediaLimits[AssetMediaKind.video]!.maxBytes)} '
          '(${kMediaLimits[AssetMediaKind.video]!.maxPerProduct}), documents up to '
          '${megabytesLabel(kMediaLimits[AssetMediaKind.document]!.maxBytes)} '
          '(${kMediaLimits[AssetMediaKind.document]!.maxPerProduct}).',
          style: NoboType.caption.copyWith(
            color: c.inkTertiary,
            height: 1.45,
            fontSize: 11,
          ),
        ),
        if (_progress != null) ...<Widget>[
          const SizedBox(height: NoboSpace.sm),
          Text(
            _progress!,
            maxLines: 2,
            overflow: TextOverflow.ellipsis,
            style: NoboType.label.copyWith(color: c.primary, fontSize: 12),
          ),
        ],
        if (_notice != null) ...<Widget>[
          const SizedBox(height: NoboSpace.sm),
          NoboInlineError(
            message: _notice!,
            onDismiss: () => setState(() => _notice = null),
          ),
        ],
        const SizedBox(height: NoboSpace.base),
        _media(context, productId),
      ],
    );
  }

  Widget _media(BuildContext context, String productId) {
    final NoboColors c = context.nobo;
    final AsyncValue<ProductMedia> async = ref.watch(
      productMediaProvider(productId),
    );

    if (async.isLoading && async.value == null) {
      return const Padding(
        padding: EdgeInsets.symmetric(vertical: NoboSpace.md),
        child: NoboLoading(label: 'Loading this offering’s files…'),
      );
    }
    if (async.hasError && async.value == null) {
      return WebSectionError(
        error: async.error!,
        title: 'This offering’s files could not be read',
        onRetry: () => ref.invalidate(productMediaProvider(productId)),
      );
    }

    final ProductMedia media = async.value ?? const ProductMedia.empty();
    if (media.total == 0) {
      return Container(
        padding: const EdgeInsets.all(NoboSpace.base),
        decoration: BoxDecoration(
          borderRadius: NoboRadius.rMd,
          border: Border.all(color: c.border),
        ),
        child: Column(
          children: <Widget>[
            Text(
              'No files on this offering yet',
              style: NoboType.label.copyWith(color: c.ink),
            ),
            const SizedBox(height: 4),
            Text(
              'Upload photos of the real thing. The agent uses these instead of '
              'stock imagery, and asks you rather than guessing when there are '
              'none.',
              textAlign: TextAlign.center,
              style: NoboType.caption.copyWith(
                color: c.inkSecondary,
                height: 1.4,
              ),
            ),
          ],
        ),
      );
    }

    const List<(AssetMediaKind, String)> groups = <(AssetMediaKind, String)>[
      (AssetMediaKind.image, 'Photos'),
      (AssetMediaKind.video, 'Footage'),
      (AssetMediaKind.document, 'Documents'),
    ];

    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: <Widget>[
        for (final (AssetMediaKind kind, String title) in groups)
          if (media.ofKind(kind).isNotEmpty) ...<Widget>[
            Padding(
              padding: const EdgeInsets.only(bottom: NoboSpace.sm),
              child: Text(
                '${title.toUpperCase()} · ${media.ofKind(kind).length}',
                style: NoboType.micro.copyWith(color: c.inkTertiary),
              ),
            ),
            _grid(media.ofKind(kind)),
            const SizedBox(height: NoboSpace.md),
          ],
      ],
    );
  }

  Widget _grid(List<ProductMediaRow> rows) {
    return GridView.builder(
      shrinkWrap: true,
      physics: const NeverScrollableScrollPhysics(),
      padding: EdgeInsets.zero,
      itemCount: rows.length,
      gridDelegate: const SliverGridDelegateWithFixedCrossAxisCount(
        crossAxisCount: 3,
        mainAxisSpacing: NoboSpace.sm,
        crossAxisSpacing: NoboSpace.sm,
        childAspectRatio: 0.82,
      ),
      itemBuilder: (BuildContext context, int index) {
        final ProductMediaRow row = rows[index];
        return _MediaCell(
          row: row,
          onDetach: () => unawaited(_detach(row)),
        );
      },
    );
  }
}

/// One attached file: the photo itself, or a kind glyph, with its caption and a
/// detach button.
class _MediaCell extends StatelessWidget {
  const _MediaCell({required this.row, required this.onDetach});

  final ProductMediaRow row;
  final VoidCallback onDetach;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final String label = row.caption.trim().isEmpty ? 'Untitled' : row.caption;

    return NoboCard(
      padding: EdgeInsets.zero,
      radius: NoboRadius.md,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: <Widget>[
          Expanded(
            child: Stack(
              children: <Widget>[
                Positioned.fill(
                  child: row.kind.isImage && row.hasPublicUrl
                      ? NoboMediaTile(
                          source: row.url,
                          aspectRatio: 1,
                          radius: 0,
                        )
                      : ColoredBox(
                          color: c.surfaceSunken,
                          child: Center(
                            child: Icon(
                              switch (row.kind) {
                                AssetMediaKind.video => Icons.movie_outlined,
                                AssetMediaKind.document => Icons
                                    .description_outlined,
                                AssetMediaKind.image => Icons.image_outlined,
                              },
                              size: 24,
                              color: c.inkTertiary,
                            ),
                          ),
                        ),
                ),
                Positioned(
                  top: 2,
                  right: 2,
                  child: NoboIconButton(
                    icon: Icons.delete_outline_rounded,
                    size: 30,
                    tooltip: 'Detach $label from this offering',
                    onPressed: onDetach,
                  ),
                ),
              ],
            ),
          ),
          Padding(
            padding: const EdgeInsets.fromLTRB(6, 2, 6, 5),
            child: Text(
              label,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: NoboType.caption.copyWith(
                color: c.ink,
                fontSize: 11,
                height: 1.3,
              ),
            ),
          ),
        ],
      ),
    );
  }
}

/// The MIME type to store an upload under. Android share sheets often report
/// nothing, so the extension decides when they do.
String _contentTypeOf(XFile file, AssetMediaKind kind) {
  final String? reported = file.mimeType;
  if (reported != null && reported.contains('/')) return reported;
  final String extension = extensionOf(file.name);
  if (extension.isEmpty) {
    return switch (kind) {
      AssetMediaKind.image => 'image/jpeg',
      AssetMediaKind.video => 'video/mp4',
      AssetMediaKind.document => 'application/pdf',
    };
  }
  return switch (kind) {
    AssetMediaKind.image => 'image/$extension',
    AssetMediaKind.video => 'video/$extension',
    AssetMediaKind.document => extension == 'pdf'
        ? 'application/pdf'
        : 'application/octet-stream',
  };
}
