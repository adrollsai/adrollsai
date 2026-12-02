import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/design/nobo_colors.dart';
import '../../core/design/nobo_metrics.dart';
import '../../core/design/nobo_type.dart';
import '../../core/providers.dart';
import '../../core/ui/adaptive.dart';
import '../../core/ui/feedback.dart';
import '../../core/ui/media.dart';
import '../../core/ui/surfaces.dart';
import '../../data/workspace_source.dart';
import '../pwa/agent_attachments.dart';
import '../shared/media_widgets.dart';
import '../shared/selects.dart';
import 'ads_models.dart';
import 'ads_widgets.dart';

/// Statuses the web page refuses to offer as a creative: a row that is still
/// rendering has no playable file, and a distributed one has already been used.
const Set<String> _notSelectable = <String>{
  'Failed',
  'Processing',
  'Rendering',
  'Distributed',
};

/// "Select Assets" — the web app's `showAssetSelector` modal.
///
/// Two sources, exactly as the launch sheet offers them: the whole **library**
/// (filterable by product) and the **campaign-ready groups** the generation
/// pipeline leaves behind. Tapping a tile toggles it; Done hands the selection
/// back.
Future<List<SelectedCreative>?> showAssetSelectorSheet({
  required BuildContext context,
  required List<SelectedCreative> selected,
  bool groupsFirst = false,
}) {
  return showNoboSheet<List<SelectedCreative>>(
    context: context,
    builder: (BuildContext ctx) => _AssetSelectorSheet(
      selected: selected,
      groupsFirst: groupsFirst,
    ),
  );
}

class _AssetSelectorSheet extends ConsumerStatefulWidget {
  const _AssetSelectorSheet({
    required this.selected,
    required this.groupsFirst,
  });

  final List<SelectedCreative> selected;
  final bool groupsFirst;

  @override
  ConsumerState<_AssetSelectorSheet> createState() =>
      _AssetSelectorSheetState();
}

class _AssetSelectorSheetState extends ConsumerState<_AssetSelectorSheet> {
  late final List<SelectedCreative> _chosen = <SelectedCreative>[...widget.selected];
  late bool _groups = widget.groupsFirst;
  String _productFilter = 'All';

  bool _isSelected(String assetId) =>
      _chosen.any((SelectedCreative c) => c.assetId == assetId);

  void _toggle(AssetSeed asset) {
    setState(() {
      final int index = _chosen.indexWhere(
        (SelectedCreative c) => c.assetId == asset.id,
      );
      if (index >= 0) {
        _chosen.removeAt(index);
        return;
      }
      _chosen.add(
        SelectedCreative(
          uid: 'asset_${asset.id}_${DateTime.now().microsecondsSinceEpoch}',
          name: asset.title ?? (asset.isVideo ? 'Library video' : 'Library image'),
          previewUrl: asset.playable ?? asset.preview ?? '',
          isVideo: asset.isVideo,
          assetId: asset.id,
          thumbnailUrl: asset.preview,
          mappedProductId: asset.projectId,
          sourceType: 'asset',
        ),
      );
    });
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final AsyncValue<List<AssetSeed>> assetsAsync = ref.watch(assetsProvider);
    final List<AssetSeed> all = (assetsAsync.value ?? const <AssetSeed>[])
        .where(
          (AssetSeed a) =>
              !_notSelectable.contains(a.status) &&
              ((a.playable ?? a.preview) ?? '').isNotEmpty,
        )
        .toList(growable: false);

    final List<AssetSeed> library = _productFilter == 'All'
        ? all
        : all
              .where((AssetSeed a) => a.projectId == _productFilter)
              .toList(growable: false);

    final Map<String, List<AssetSeed>> groups = <String, List<AssetSeed>>{};
    for (final AssetSeed asset in all) {
      final String key = asset.projectId ?? 'ungrouped';
      groups.putIfAbsent(key, () => <AssetSeed>[]).add(asset);
    }

    final double listHeight = (MediaQuery.sizeOf(context).height * 0.52).clamp(
      240.0,
      560.0,
    );

    return Column(
      mainAxisSize: MainAxisSize.min,
      children: <Widget>[
        NoboSheetHeader(
          title: 'Select assets',
          subtitle: _chosen.isEmpty
              ? 'Pick creatives for this campaign'
              : '${_chosen.length} selected',
          onClose: () => Navigator.of(context).pop(),
        ),
        Padding(
          padding: const EdgeInsets.symmetric(horizontal: NoboSpace.gutter),
          child: Row(
            children: <Widget>[
              Expanded(
                child: _SourceTab(
                  label: 'Library',
                  selected: !_groups,
                  icon: Icons.photo_library_outlined,
                  onTap: () => setState(() => _groups = false),
                ),
              ),
              const SizedBox(width: NoboSpace.sm),
              Expanded(
                child: _SourceTab(
                  label: 'Campaign-ready groups',
                  selected: _groups,
                  icon: Icons.dynamic_feed_outlined,
                  onTap: () => setState(() => _groups = true),
                ),
              ),
            ],
          ),
        ),
        const SizedBox(height: NoboSpace.sm),
        if (!_groups)
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: NoboSpace.gutter),
            child: AdsChoiceField<String>(
              options: <({String value, String label})>[
                (value: 'All', label: 'All assets'),
                for (final ProjectSeed p in ref
                    .watch(projectsProvider)
                    .value ??
                    const <ProjectSeed>[])
                  (value: p.id, label: p.title),
              ],
              value: _productFilter,
              icon: Icons.filter_alt_outlined,
              onChanged: (String v) => setState(() => _productFilter = v),
            ),
          ),
        SizedBox(
          height: listHeight,
          child: assetsAsync.isLoading
              ? const Padding(
                  padding: EdgeInsets.all(NoboSpace.lg),
                  child: NoboLoading(label: 'Loading your creative library…'),
                )
              : assetsAsync.hasError
              ? WebSectionError(
                  error: assetsAsync.error!,
                  title: 'The library could not be loaded',
                  onRetry: () => ref.invalidate(assetsProvider),
                )
              : all.isEmpty
              ? const NoboEmptyState(
                  title: 'No finished creatives yet',
                  message:
                      'Library assets appear here once a generation run has '
                      'finished. Generate one in Creation, then attach it.',
                  icon: Icons.image_outlined,
                  compact: true,
                )
              : (_groups ? _buildGroups(context, groups) : _buildGrid(context, library)),
        ),
        DecoratedBox(
          decoration: BoxDecoration(
            border: Border(top: BorderSide(color: c.hairline)),
          ),
          child: Padding(
            padding: const EdgeInsets.fromLTRB(
              NoboSpace.gutter,
              NoboSpace.sm,
              NoboSpace.gutter,
              NoboSpace.base,
            ),
            child: Row(
              children: <Widget>[
                Expanded(
                  child: Text(
                    '${_chosen.length} creative'
                    '${_chosen.length == 1 ? '' : 's'} selected',
                    style: NoboType.caption.copyWith(color: c.inkSecondary),
                  ),
                ),
                TextButton(
                  onPressed: () =>
                      Navigator.of(context).pop(const <SelectedCreative>[]),
                  child: Text(
                    'Clear',
                    style: NoboType.label.copyWith(color: c.inkSecondary),
                  ),
                ),
                const SizedBox(width: NoboSpace.xs),
                TextButton(
                  onPressed: () => Navigator.of(context).pop(_chosen),
                  child: Text(
                    'Done',
                    style: NoboType.label.copyWith(
                      color: c.primary,
                      fontWeight: FontWeight.w700,
                    ),
                  ),
                ),
              ],
            ),
          ),
        ),
      ],
    );
  }

  Widget _buildGrid(BuildContext context, List<AssetSeed> assets) {
    final NoboColors c = context.nobo;
    if (assets.isEmpty) {
      return Center(
        child: Padding(
          padding: const EdgeInsets.all(NoboSpace.lg),
          child: Text(
            'No creatives for this product yet.',
            style: NoboType.body.copyWith(color: c.inkSecondary),
          ),
        ),
      );
    }
    return GridView.builder(
      padding: const EdgeInsets.fromLTRB(
        NoboSpace.gutter,
        NoboSpace.sm,
        NoboSpace.gutter,
        NoboSpace.base,
      ),
      gridDelegate: const SliverGridDelegateWithFixedCrossAxisCount(
        crossAxisCount: 3,
        mainAxisSpacing: NoboSpace.sm,
        crossAxisSpacing: NoboSpace.sm,
      ),
      itemCount: assets.length,
      itemBuilder: (BuildContext ctx, int i) =>
          _AssetTile(
            asset: assets[i],
            selected: _isSelected(assets[i].id),
            onTap: () => _toggle(assets[i]),
          ),
    );
  }

  Widget _buildGroups(BuildContext context, Map<String, List<AssetSeed>> groups) {
    final NoboColors c = context.nobo;
    if (groups.isEmpty) {
      return Center(
        child: Padding(
          padding: const EdgeInsets.all(NoboSpace.lg),
          child: Text(
            'No campaign-ready groups yet.',
            style: NoboType.body.copyWith(color: c.inkSecondary),
          ),
        ),
      );
    }
    final Map<String, String> titles = <String, String>{
      for (final ProjectSeed p
          in ref.watch(projectsProvider).value ?? const <ProjectSeed>[])
        p.id: p.title,
    };
    return ListView(
      padding: const EdgeInsets.fromLTRB(
        NoboSpace.gutter,
        NoboSpace.sm,
        NoboSpace.gutter,
        NoboSpace.base,
      ),
      children: <Widget>[
        for (final MapEntry<String, List<AssetSeed>> group in groups.entries)
          Padding(
            padding: const EdgeInsets.only(bottom: NoboSpace.md),
            child: NoboCard(
              padding: const EdgeInsets.all(NoboSpace.md),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Text(
                    titles[group.key] ?? 'Ungrouped creatives',
                    style: NoboType.label.copyWith(color: c.ink, fontSize: 12.5),
                  ),
                  const SizedBox(height: 2),
                  Text(
                    '${group.value.length} creative'
                    '${group.value.length == 1 ? '' : 's'}',
                    style: NoboType.caption.copyWith(
                      color: c.inkTertiary,
                      fontSize: 10.5,
                    ),
                  ),
                  const SizedBox(height: NoboSpace.sm),
                  GridView.builder(
                    shrinkWrap: true,
                    physics: const NeverScrollableScrollPhysics(),
                    gridDelegate:
                        const SliverGridDelegateWithFixedCrossAxisCount(
                          crossAxisCount: 4,
                          mainAxisSpacing: 6,
                          crossAxisSpacing: 6,
                        ),
                    itemCount: group.value.length,
                    itemBuilder: (BuildContext ctx, int i) => _AssetTile(
                      asset: group.value[i],
                      selected: _isSelected(group.value[i].id),
                      onTap: () => _toggle(group.value[i]),
                    ),
                  ),
                ],
              ),
            ),
          ),
      ],
    );
  }
}

class _SourceTab extends StatelessWidget {
  const _SourceTab({
    required this.label,
    required this.selected,
    required this.icon,
    required this.onTap,
  });

  final String label;
  final bool selected;
  final IconData icon;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return GestureDetector(
      onTap: onTap,
      behavior: HitTestBehavior.opaque,
      child: Container(
        padding: const EdgeInsets.symmetric(vertical: 9),
        decoration: BoxDecoration(
          color: selected ? c.surface : Colors.transparent,
          borderRadius: NoboRadius.rSm,
          boxShadow: selected ? NoboElevation.low : null,
        ),
        child: Row(
          mainAxisAlignment: MainAxisAlignment.center,
          children: <Widget>[
            Icon(icon, size: 14, color: selected ? c.primary : c.inkSecondary),
            const SizedBox(width: 5),
            Flexible(
              child: Text(
                label,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: NoboType.label.copyWith(
                  color: selected ? c.primary : c.inkSecondary,
                  fontSize: 11.5,
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _AssetTile extends StatelessWidget {
  const _AssetTile({
    required this.asset,
    required this.selected,
    required this.onTap,
  });

  final AssetSeed asset;
  final bool selected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final String source = asset.playable ?? asset.preview ?? '';
    return GestureDetector(
      onTap: onTap,
      behavior: HitTestBehavior.opaque,
      child: Stack(
        fit: StackFit.expand,
        children: <Widget>[
          if (asset.isVideo)
            LazyVideo(
              url: source,
              posterUrl: asset.preview,
              aspectRatio: 1,
            )
          else
            NoboMediaTile(
              source: source,
              aspectRatio: 1,
              radius: NoboRadius.md,
            ),
          DecoratedBox(
            decoration: BoxDecoration(
              borderRadius: NoboRadius.rMd,
              border: Border.all(
                color: selected ? c.primary : Colors.transparent,
                width: selected ? 2.5 : 0,
              ),
            ),
          ),
          if (selected)
            Positioned(
              top: 5,
              right: 5,
              child: Container(
                padding: const EdgeInsets.all(2),
                decoration: const BoxDecoration(
                  color: NoboBrand.blue600,
                  shape: BoxShape.circle,
                ),
                child: const Icon(
                  Icons.check_rounded,
                  size: 13,
                  color: Colors.white,
                ),
              ),
            ),
        ],
      ),
    );
  }
}

/// One row of the launch sheet's "Mix & match creatives" list: a 56 px
/// thumbnail (played for video), its name and source, an optional product map
/// and a remove button.
class SelectedCreativeRow extends ConsumerWidget {
  const SelectedCreativeRow({
    required this.creative,
    required this.products,
    required this.onRemove,
    required this.onMapProduct,
    super.key,
  });

  final SelectedCreative creative;
  final List<CatalogueItem> products;
  final VoidCallback onRemove;
  final ValueChanged<CatalogueItem?> onMapProduct;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final NoboColors c = context.nobo;
    return Padding(
      padding: const EdgeInsets.only(bottom: NoboSpace.sm),
      child: NoboCard(
        padding: const EdgeInsets.all(NoboSpace.sm),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            GestureDetector(
              onTap: () => unawaited(
                showImagePreviewModal(
                  context: context,
                  url: creative.previewUrl,
                  isVideo: creative.isVideo,
                  title: creative.name,
                ),
              ),
              child: ClipRRect(
                borderRadius: NoboRadius.rSm,
                child: SizedBox(
                  width: 56,
                  height: 56,
                  child: creative.isVideo
                      ? LazyVideo(
                          url: creative.previewUrl,
                          posterUrl: creative.thumbnailUrl,
                          aspectRatio: 1,
                        )
                      : NoboMediaTile(
                          source: creative.previewUrl,
                          aspectRatio: 1,
                          radius: 0,
                        ),
                ),
              ),
            ),
            const SizedBox(width: NoboSpace.sm),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Text(
                    creative.name,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: NoboType.label.copyWith(color: c.ink, fontSize: 12.5),
                  ),
                  const SizedBox(height: 2),
                  Text(
                    '${creative.sourceType} · '
                    '${creative.isVideo ? 'video' : 'image'}',
                    style: NoboType.caption.copyWith(
                      color: c.inkTertiary,
                      fontSize: 10,
                    ),
                  ),
                  if (products.isNotEmpty) ...<Widget>[
                    const SizedBox(height: 4),
                    AdsChoiceField<String>(
                      options: <({String value, String label})>[
                        (value: '', label: '— Map to product (optional) —'),
                        for (final CatalogueItem p in products)
                          (value: p.id, label: p.title),
                      ],
                      value: creative.mappedProductId ?? '',
                      hint: 'Map to product (optional)',
                      onChanged: (String id) {
                        if (id.isEmpty) {
                          onMapProduct(null);
                          return;
                        }
                        for (final CatalogueItem p in products) {
                          if (p.id == id) {
                            onMapProduct(p);
                            return;
                          }
                        }
                      },
                    ),
                  ],
                ],
              ),
            ),
            GestureDetector(
              onTap: onRemove,
              behavior: HitTestBehavior.opaque,
              child: Padding(
                padding: const EdgeInsets.all(6),
                child: Icon(
                  Icons.close_rounded,
                  size: 16,
                  color: c.inkTertiary,
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}
