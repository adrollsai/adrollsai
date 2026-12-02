import 'package:flutter/material.dart';

import '../../core/design/nobo_colors.dart';
import '../../core/design/nobo_metrics.dart';
import '../../core/design/nobo_type.dart';
import '../../core/ui/media.dart';
import '../../core/ui/surfaces.dart';
import '../shared/media_widgets.dart' show LazyVideo;
import 'asset_library_models.dart';

/// One creative in the library grid.
///
/// The web tile is a square of media with the actions revealed on hover. A phone
/// has no hover, so the affordances that hid behind it — the selection tick, the
/// status badge and the product link — are always visible, and everything else
/// moved into the tile's menu. That is the same information and the same
/// actions, reachable with a thumb.
class AssetTile extends StatelessWidget {
  const AssetTile({
    required this.asset,
    required this.selected,
    required this.projectTitle,
    required this.onTap,
    required this.onToggle,
    required this.onActions,
    required this.onPreview,
    required this.onLinkProduct,
    this.onCancelRender,
    super.key,
  });

  final LibraryAsset asset;
  final bool selected;

  /// The product this asset is linked to, or null when it is unlinked.
  final String? projectTitle;

  final VoidCallback onTap;

  /// Tapping the tick: the web tile reveals it on hover, a phone keeps it
  /// visible and tappable so a long-press is not the only way in.
  final VoidCallback onToggle;

  final VoidCallback onActions;
  final VoidCallback onPreview;
  final VoidCallback onLinkProduct;

  /// Only for a row the AI is still working on: drop it before it finishes.
  final VoidCallback? onCancelRender;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final BorderRadius radius = BorderRadius.circular(NoboRadius.xl);

    final Widget footer = _Footer(
      projectTitle: projectTitle,
      onLinkProduct: onLinkProduct,
    );

    return Semantics(
      selected: selected,
      label: '${asset.label}, ${asset.kind.noun}',
      child: GestureDetector(
        onTap: onTap,
        onLongPress: onActions,
        behavior: HitTestBehavior.opaque,
        child: Container(
          decoration: BoxDecoration(
            color: c.surface,
            borderRadius: radius,
            border: Border.all(
              color: selected ? c.primary : c.border,
              width: selected ? 2 : 1,
            ),
          ),
          clipBehavior: Clip.antiAlias,
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: <Widget>[
              AspectRatio(
                aspectRatio: 1,
                child: Stack(
                  fit: StackFit.expand,
                  children: <Widget>[
                    _media(context),
                    Positioned(
                      top: 2,
                      left: 2,
                      child: GestureDetector(
                        onTap: onToggle,
                        behavior: HitTestBehavior.opaque,
                        child: Padding(
                          padding: const EdgeInsets.all(NoboSpace.xs),
                          child: _SelectionTick(selected: selected),
                        ),
                      ),
                    ),
                    Positioned(top: 6, right: 6, child: _StatusBadge(asset)),
                  ],
                ),
              ),
              // The footer takes the leftover height, so a raised text size
              // grows into the card instead of overflowing it.
              Expanded(child: footer),
            ],
          ),
        ),
      ),
    );
  }

  Widget _media(BuildContext context) {
    if (asset.isPending) {
      return _PendingPane(asset: asset, onCancel: onCancelRender);
    }
    if (asset.isFailed) {
      return _FailedPane(asset: asset, onRemove: onCancelRender);
    }
    if (asset.isDocument) {
      return _DocumentPane(asset: asset);
    }
    if (asset.isVideo) {
      // The web tile plays a muted looping clip in place; [LazyVideo] only opens
      // a decoder once the tile is on screen, so a library of twenty clips does
      // not hold twenty of them.
      final String? playable = asset.playableUrl;
      if (playable != null && playable.startsWith('http')) {
        return LazyVideo(
          url: playable,
          posterUrl: asset.previewUrl,
          aspectRatio: 1,
        );
      }
      return NoboMediaTile(
        source: asset.previewUrl,
        isVideo: true,
        durationSeconds: asset.durationSeconds,
        aspectRatio: 1,
        radius: 0,
      );
    }
    return NoboMediaTile(
      source: asset.tileSource,
      aspectRatio: 1,
      radius: 0,
    );
  }
}

/// The product link under the media, with the tile's status.
///
/// On the web this is a `<select>`; a native select inside a 160 pt tile cannot
/// be hit reliably, so the row shows what is linked and opens the picker.
class _Footer extends StatelessWidget {
  const _Footer({
    required this.projectTitle,
    required this.onLinkProduct,
  });

  final String? projectTitle;
  final VoidCallback onLinkProduct;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final bool linked = (projectTitle ?? '').isNotEmpty;

    return InkWell(
      onTap: onLinkProduct,
      child: Padding(
        padding: const EdgeInsets.fromLTRB(7, 3, 5, 3),
        child: Row(
          children: <Widget>[
            Icon(
              Icons.inventory_2_outlined,
              size: 11,
              color: linked ? c.primary : c.inkTertiary,
            ),
            const SizedBox(width: 3),
            Expanded(
              child: Text(
                linked ? projectTitle! : 'Link product',
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: NoboType.label.copyWith(
                  color: linked ? c.ink : c.inkTertiary,
                  fontSize: 10.5,
                  fontWeight: FontWeight.w600,
                  height: 1.2,
                ),
              ),
            ),
            const SizedBox(width: 2),
            Icon(Icons.unfold_more_rounded, size: 11, color: c.inkTertiary),
          ],
        ),
      ),
    );
  }
}

/// The blue tick that marks a tile as selected.
class _SelectionTick extends StatelessWidget {
  const _SelectionTick({required this.selected});

  final bool selected;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Container(
      width: 22,
      height: 22,
      decoration: BoxDecoration(
        color: selected ? c.primary : Colors.white.withValues(alpha: 0.72),
        shape: BoxShape.circle,
        border: Border.all(
          color: selected ? c.primary : c.borderStrong,
        ),
      ),
      child: selected
          ? Icon(Icons.check_rounded, size: 14, color: c.onPrimary)
          : null,
    );
  }
}

/// The corner badge: what happened to this row.
class _StatusBadge extends StatelessWidget {
  const _StatusBadge(this.asset);

  final LibraryAsset asset;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;

    // The web badge, colour for colour: violet/blue sparkles while the AI works,
    // emerald once published, red when it failed, a quiet slate tick otherwise.
    final (Color background, IconData icon) = asset.isPending
        ? (
            asset.rawStatus.toLowerCase() == 'rendering' ? c.primary : c.accent,
            Icons.auto_awesome_rounded,
          )
        : asset.isFailed
        ? (c.danger, Icons.close_rounded)
        : asset.isPublished
        ? (c.positive, Icons.check_rounded)
        : (c.inkSecondary, Icons.check_rounded);

    return Container(
      width: 22,
      height: 22,
      decoration: BoxDecoration(
        color: background,
        shape: BoxShape.circle,
        border: Border.all(color: c.surface, width: 1.5),
      ),
      child: Icon(icon, size: 12, color: Colors.white),
    );
  }
}

/// A row the AI is still producing: what it is doing, and the way to stop it.
class _PendingPane extends StatelessWidget {
  const _PendingPane({required this.asset, this.onCancel});

  final LibraryAsset asset;
  final VoidCallback? onCancel;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final String status = asset.rawStatus.toLowerCase();
    final bool rendering = status == 'rendering';
    final bool finalising = (asset.playableUrl ?? '').contains('/processing');

    final String headline = rendering
        ? 'AI EDITING…'
        : finalising
        ? 'FINALISING VIDEO…'
        : 'AI DESIGNING…';
    final String detail = rendering
        ? 'Compiling subtitles & outro'
        : finalising
        ? 'Stitching scenes & audio'
        : 'Check back in a bit';

    return ColoredBox(
      color: c.surfaceSunken,
      child: Padding(
        padding: const EdgeInsets.all(NoboSpace.sm),
        child: Column(
          mainAxisAlignment: MainAxisAlignment.center,
          children: <Widget>[
            Icon(
              Icons.auto_awesome_rounded,
              size: 24,
              color: rendering ? c.primary : c.accent,
            ),
            const SizedBox(height: 6),
            Text(
              headline,
              textAlign: TextAlign.center,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: NoboType.micro.copyWith(
                color: c.inkSecondary,
                fontSize: 9,
                letterSpacing: 0.5,
              ),
            ),
            const SizedBox(height: 2),
            Text(
              detail,
              textAlign: TextAlign.center,
              maxLines: 2,
              overflow: TextOverflow.ellipsis,
              style: NoboType.caption.copyWith(
                color: c.inkTertiary,
                fontSize: 9,
                height: 1.25,
              ),
            ),
            if (onCancel != null && !rendering) ...<Widget>[
              const SizedBox(height: 4),
              GestureDetector(
                onTap: onCancel,
                behavior: HitTestBehavior.opaque,
                child: Padding(
                  padding: const EdgeInsets.symmetric(
                    horizontal: NoboSpace.sm,
                    vertical: 2,
                  ),
                  child: Text(
                    'CANCEL',
                    style: NoboType.micro.copyWith(
                      color: c.inkTertiary,
                      fontSize: 9,
                      letterSpacing: 0.5,
                    ),
                  ),
                ),
              ),
            ],
          ],
        ),
      ),
    );
  }
}

/// A generation that failed, with the backend's own reason.
class _FailedPane extends StatelessWidget {
  const _FailedPane({required this.asset, this.onRemove});

  final LibraryAsset asset;
  final VoidCallback? onRemove;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final String reason = (asset.error ?? '').trim().isEmpty
        ? 'Rate limit hit'
        : asset.error!.trim();

    return ColoredBox(
      color: c.dangerWash,
      child: Padding(
        padding: const EdgeInsets.all(NoboSpace.sm),
        child: Column(
          mainAxisAlignment: MainAxisAlignment.center,
          children: <Widget>[
            Icon(Icons.close_rounded, size: 22, color: c.danger),
            const SizedBox(height: 6),
            Text(
              'GENERATION FAILED',
              textAlign: TextAlign.center,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: NoboType.micro.copyWith(
                color: c.danger,
                fontSize: 9,
                letterSpacing: 0.5,
              ),
            ),
            const SizedBox(height: 2),
            Text(
              reason,
              textAlign: TextAlign.center,
              maxLines: 2,
              overflow: TextOverflow.ellipsis,
              style: NoboType.caption.copyWith(
                color: c.danger,
                fontSize: 9,
                height: 1.25,
              ),
            ),
            if (onRemove != null) ...<Widget>[
              const SizedBox(height: 6),
              NoboCard(
                color: c.danger,
                border: false,
                radius: NoboRadius.pill,
                padding: const EdgeInsets.symmetric(
                  horizontal: NoboSpace.md,
                  vertical: 3,
                ),
                onTap: onRemove,
                child: Text(
                  'Remove',
                  style: NoboType.label.copyWith(
                    color: Colors.white,
                    fontSize: 10,
                  ),
                ),
              ),
            ],
          ],
        ),
      ),
    );
  }
}

/// A PDF or document: the brochure card the web grid draws in place of media.
class _DocumentPane extends StatelessWidget {
  const _DocumentPane({required this.asset});

  final LibraryAsset asset;

  @override
  Widget build(BuildContext context) {
    final String name = (asset.caption ?? '').trim().isEmpty
        ? 'PDF Document'
        : asset.caption!.trim();

    return ColoredBox(
      color: const Color(0xFF0F172A),
      child: Padding(
        padding: const EdgeInsets.all(NoboSpace.sm),
        child: Column(
          mainAxisAlignment: MainAxisAlignment.center,
          children: <Widget>[
            const Icon(
              Icons.description_rounded,
              size: 28,
              color: Color(0xFFF87171),
            ),
            const SizedBox(height: 6),
            Text(
              name,
              textAlign: TextAlign.center,
              maxLines: 2,
              overflow: TextOverflow.ellipsis,
              style: NoboType.label.copyWith(
                color: Colors.white,
                fontSize: 10,
                height: 1.25,
              ),
            ),
            const SizedBox(height: 4),
            Text(
              'PDF BROCHURE',
              textAlign: TextAlign.center,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: NoboType.micro.copyWith(
                color: const Color(0xFFF87171),
                fontSize: 8.5,
                letterSpacing: 0.5,
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// One batch of variations from a single creative run — the web page's
/// "Campaign Ready" card.
class CampaignBatchCard extends StatelessWidget {
  const CampaignBatchCard({
    required this.batch,
    required this.selectedIds,
    required this.projectTitleOf,
    required this.onTapAsset,
    required this.onToggleAsset,
    required this.onActions,
    required this.onPreview,
    required this.onLinkProduct,
    super.key,
  });

  final CreativeBatch batch;
  final Set<String> selectedIds;
  final String? Function(String? projectId) projectTitleOf;
  final void Function(LibraryAsset asset) onTapAsset;
  final void Function(LibraryAsset asset) onToggleAsset;
  final void Function(LibraryAsset asset) onActions;
  final void Function(LibraryAsset asset) onPreview;
  final void Function(LibraryAsset asset) onLinkProduct;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final String? tags = batch.tagsLabel;

    return NoboCard(
      radius: NoboRadius.xxl,
      padding: const EdgeInsets.all(NoboSpace.gutter),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: <Widget>[
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Row(
                      children: <Widget>[
                        Icon(
                          Icons.auto_awesome_rounded,
                          size: 15,
                          color: c.caution,
                        ),
                        const SizedBox(width: 5),
                        Expanded(
                          child: Text(
                            batch.title,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: NoboType.subtitle.copyWith(color: c.ink),
                          ),
                        ),
                      ],
                    ),
                    if (tags != null)
                      Padding(
                        padding: const EdgeInsets.only(top: 1),
                        child: Text(
                          tags,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: NoboType.caption.copyWith(
                            color: c.primary,
                            fontSize: 10,
                            fontWeight: FontWeight.w600,
                          ),
                        ),
                      ),
                    const SizedBox(height: 3),
                    Wrap(
                      spacing: 6,
                      runSpacing: 2,
                      crossAxisAlignment: WrapCrossAlignment.center,
                      children: <Widget>[
                        Text(
                          'BATCH ${batch.shortId}',
                          style: NoboType.micro.copyWith(
                            color: c.primary,
                            fontSize: 9,
                          ),
                        ),
                        Text(
                          batch.whenLabel.toUpperCase(),
                          style: NoboType.micro.copyWith(
                            color: c.inkTertiary,
                            fontSize: 9,
                          ),
                        ),
                      ],
                    ),
                  ],
                ),
              ),
              const SizedBox(width: NoboSpace.sm),
              Container(
                padding: const EdgeInsets.symmetric(
                  horizontal: NoboSpace.sm,
                  vertical: 3,
                ),
                decoration: BoxDecoration(
                  color: c.navy,
                  borderRadius: NoboRadius.rPill,
                ),
                child: Text(
                  batch.variationLabel,
                  style: NoboType.label.copyWith(
                    color: c.onNavy,
                    fontSize: 10,
                  ),
                ),
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.md),
          GridView.builder(
            shrinkWrap: true,
            physics: const NeverScrollableScrollPhysics(),
            padding: EdgeInsets.zero,
            itemCount: batch.assets.length,
            gridDelegate: const SliverGridDelegateWithFixedCrossAxisCount(
              crossAxisCount: 2,
              mainAxisSpacing: NoboSpace.md,
              crossAxisSpacing: NoboSpace.md,
              childAspectRatio: 0.84,
            ),
            itemBuilder: (BuildContext context, int index) {
              final LibraryAsset asset = batch.assets[index];
              return AssetTile(
                asset: asset,
                selected: selectedIds.contains(asset.id),
                projectTitle: projectTitleOf(asset.projectId),
                onTap: () => onTapAsset(asset),
                onToggle: () => onToggleAsset(asset),
                onActions: () => onActions(asset),
                onPreview: () => onPreview(asset),
                onLinkProduct: () => onLinkProduct(asset),
              );
            },
          ),
        ],
      ),
    );
  }
}
