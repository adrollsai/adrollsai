import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:image_picker/image_picker.dart';

import '../../core/design/nobo_colors.dart';
import '../../core/design/nobo_metrics.dart';
import '../../core/design/nobo_type.dart';
import '../../core/providers.dart';
import '../../core/ui/adaptive.dart';
import '../../core/ui/controls.dart';
import '../../core/ui/feedback.dart';
import '../../core/ui/navigation.dart';
import '../../core/ui/surfaces.dart';
import '../../data/repositories/auth_repository.dart';
import '../pwa/agent_attachments.dart';
import '../shared/media_widgets.dart';
import '../shared/selects.dart';
import 'asset_file_actions.dart';
import 'asset_library_data.dart';
import 'asset_library_models.dart';
import 'asset_share_sheet.dart';
import 'asset_tile.dart';
import 'asset_upload_sheet.dart';
import 'product_media_panel.dart';

/// The four segments of the web page's type filter, in its order.
enum AssetFilter {
  all('All'),
  images('Images'),
  videos('Videos'),
  campaignReady('Campaign Ready');

  const AssetFilter(this.label);

  final String label;
}

/// How many tiles the grid shows before it offers "Load more".
///
/// The web page paginates client-side at thirty; the same number keeps the first
/// paint cheap on a phone without hiding anything for long.
const int _pageSize = 30;

/// The product filter's two sentinel values, alongside real product ids.
const String _allProducts = 'all';
const String _unassignedProducts = 'unassigned';

/// The web app's Assets page — "Asset Library".
///
/// Everything the desktop page does, in the same order: the header and its
/// actions, the product-media panel, the filter card, then the grid (or, on the
/// "Campaign Ready" segment, the creative batches). The two-pane share modal
/// becomes one scrolling sheet, which is what the web page itself does at its
/// `sm` breakpoint.
class AssetLibraryView extends ConsumerStatefulWidget {
  const AssetLibraryView({super.key});

  @override
  ConsumerState<AssetLibraryView> createState() => _AssetLibraryViewState();
}

class _AssetLibraryViewState extends ConsumerState<AssetLibraryView> {
  AssetFilter _filter = AssetFilter.all;
  String _productFilter = _allProducts;
  final Set<String> _selected = <String>{};
  int _limit = _pageSize;
  bool _refreshing = false;

  /// Rows this session removed, so the grid updates before the refetch lands.
  final Set<String> _deleted = <String>{};

  /// The pinned "watch the render finish" poller, as on the web page.
  Timer? _poll;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((Duration _) {
      if (mounted) _syncPolling(ref.read(assetLibraryProvider).value);
      if (!ref.read(demoModeProvider)) {
        unawaited(ref.read(assetLibraryApiProvider).cleanup());
      }
    });
  }

  @override
  void dispose() {
    _poll?.cancel();
    super.dispose();
  }

  /// The web page re-reads every eight seconds while anything is still rendering,
  /// and asks the server to self-heal first in case a callback never arrived.
  void _syncPolling(List<LibraryAsset>? assets) {
    final bool live = !ref.read(demoModeProvider);
    final bool busy =
        live && (assets ?? const <LibraryAsset>[]).any((LibraryAsset a) => a.isPending);
    if (!busy) {
      _poll?.cancel();
      _poll = null;
      return;
    }
    if (_poll != null) return;
    _poll = Timer.periodic(const Duration(seconds: 8), (Timer timer) {
      if (!mounted) {
        timer.cancel();
        return;
      }
      unawaited(ref.read(assetLibraryApiProvider).syncRenders());
      ref.invalidate(assetsProvider);
      ref.invalidate(assetExtrasProvider);
    });
  }

  bool get _isOwner {
    final String role =
        (ref.watch(accountProvider).value?.role ?? '').toLowerCase();
    return role != 'agent' && role != 'team_member';
  }

  Future<void> _refresh() async {
    setState(() => _refreshing = true);
    ref.invalidate(assetsProvider);
    ref.invalidate(assetExtrasProvider);
    try {
      await ref.read(assetLibraryProvider.future);
    } catch (_) {
      // The error is rendered from the provider's own state.
    }
    if (!mounted) return;
    setState(() => _refreshing = false);
  }

  void _toast(String message) {
    final ScaffoldMessengerState messenger = ScaffoldMessenger.of(context);
    messenger.clearSnackBars();
    messenger.showSnackBar(
      SnackBar(
        content: Text(
          message,
          style: NoboType.label.copyWith(color: context.nobo.onNavy),
        ),
        behavior: SnackBarBehavior.floating,
        backgroundColor: context.nobo.navy,
      ),
    );
  }

  // -------------------------------------------------------------------------
  // Selection
  // -------------------------------------------------------------------------

  void _toggle(LibraryAsset asset) {
    setState(() {
      if (!_selected.remove(asset.id)) _selected.add(asset.id);
    });
  }

  void _selectAllFiltered(List<LibraryAsset> shown) {
    setState(() {
      _selected
        ..clear()
        ..addAll(shown.map((LibraryAsset a) => a.id));
    });
  }

  void _clearSelection() => setState(_selected.clear);

  // -------------------------------------------------------------------------
  // Asset actions
  // -------------------------------------------------------------------------

  Future<void> _preview(LibraryAsset asset) async {
    await showImagePreviewModal(
      context: context,
      url: asset.isVideo
          ? (asset.playableUrl ?? asset.previewUrl ?? '')
          : (asset.previewUrl ?? asset.playableUrl ?? ''),
      isVideo: asset.isVideo,
      title: asset.label,
    );
  }

  Future<void> _shareSheet(LibraryAsset asset) async {
    await showAssetShareSheet(context: context, asset: asset);
    if (!mounted) return;
    ref.invalidate(assetLibraryProvider);
  }

  Future<void> _linkProduct(LibraryAsset asset) async {
    await showNoboSheet<void>(
      context: context,
      builder: (BuildContext ctx) => _LinkProductSheet(
        asset: asset,
        currentProjectId: asset.projectId,
      ),
    );
    if (!mounted) return;
    ref.invalidate(assetLibraryProvider);
  }

  Future<void> _delete(LibraryAsset asset) async {
    final bool confirmed = await showNoboConfirm(
      context: context,
      title: 'Delete this asset?',
      message:
          '“${asset.label}” will be removed from the library. The stored file '
          'itself is left untouched — this deletes the library row, as the web '
          'app does. This cannot be undone.',
      confirmLabel: 'Delete',
      destructive: true,
    );
    if (!confirmed || !mounted) return;

    try {
      await ref.read(workspaceRepositoryProvider).deleteAsset(asset.id);
      if (!mounted) return;
      setState(() => _deleted.add(asset.id));
      ref.invalidate(assetLibraryProvider);
      _toast('Asset deleted');
    } catch (e) {
      if (!mounted) return;
      _toast(mapError(e).message);
    }
  }

  /// Renames the caption — the only human-editable label the `assets` row has,
  /// and the name every picker and the agent quote back.
  Future<void> _editCaption(LibraryAsset asset) async {
    final String? next = await showNoboSheet<String>(
      context: context,
      builder: (BuildContext ctx) => _CaptionSheet(asset: asset),
    );
    if (next == null || !mounted) return;
    final String trimmed = next.trim();
    if (trimmed.isEmpty || trimmed == (asset.caption ?? '')) return;

    try {
      await ref
          .read(workspaceRepositoryProvider)
          .renameAssetCaption(asset.id, trimmed);
      if (!mounted) return;
      ref.invalidate(assetLibraryProvider);
      _toast('Caption updated');
    } catch (e) {
      if (!mounted) return;
      _toast(mapError(e).message);
    }
  }

  Future<void> _shareSelected() async {
    final Set<String> ids = <String>{..._selected};
    if (ids.isEmpty) return;
    final List<LibraryAsset> all =
        ref.read(assetLibraryProvider).value ?? const <LibraryAsset>[];
    final List<LibraryAsset> chosen = <LibraryAsset>[
      for (final LibraryAsset asset in all)
        if (ids.contains(asset.id)) asset,
    ];
    setState(_selected.clear);

    // One asset: the web bar's "Download", which on a phone is the platform's own
    // save/share sheet. Several: the same sheet with every link in it, which is
    // what the web app's ZIP is for.
    if (chosen.length == 1) {
      final String? notice = await shareAssetFile(asset: chosen.first);
      if (!mounted) return;
      if (notice != null) _toast(notice);
      return;
    }

    final List<String> links = <String>[
      for (final LibraryAsset asset in chosen)
        if (asset.shareableUrl != null) asset.shareableUrl!,
    ];
    if (links.isEmpty) {
      _toast('None of the selected assets has a public link yet.');
      return;
    }
    if (!mounted) return;
    await showNoboSheet<void>(
      context: context,
      expand: true,
      builder: (BuildContext ctx) => _BulkLinksSheet(
        assets: chosen,
        links: links,
      ),
    );
  }

  Future<void> _upload() async {
    final List<XFile> picked = await ImagePicker().pickMultipleMedia();
    if (picked.isEmpty || !mounted) return;

    final UploadOutcome? outcome = await showAssetUploadSheet(
      context: context,
      files: picked,
    );
    if (!mounted || outcome == null) return;

    ref.invalidate(assetsProvider);
    ref.invalidate(assetExtrasProvider);
    ref.invalidate(attachedMediaCountProvider);

    if (outcome.uploaded > 0) {
      _toast(
        'Added ${outcome.uploaded} asset${outcome.uploaded == 1 ? '' : 's'} to the library.',
      );
    } else if (outcome.problems.isNotEmpty) {
      _toast(outcome.problems.first);
    }
  }

  Future<void> _actions(LibraryAsset asset, String? projectTitle) async {
    final bool owner = _isOwner;
    await showNoboActions(
      context: context,
      title: asset.label,
      actions: <NoboActionSheetItem>[
        NoboActionSheetItem(
          label: _selected.contains(asset.id) ? 'Deselect' : 'Select',
          icon: _selected.contains(asset.id)
              ? Icons.check_circle_rounded
              : Icons.radio_button_unchecked_rounded,
          onTap: () => _toggle(asset),
        ),
        NoboActionSheetItem(
          label: 'Preview',
          icon: Icons.open_in_full_rounded,
          onTap: () => unawaited(_preview(asset)),
        ),
        if (owner && !asset.isPending)
          NoboActionSheetItem(
            label: 'Post & share',
            icon: Icons.public_rounded,
            subtitle: 'Socials, WhatsApp, AI captions',
            onTap: () => unawaited(_shareSheet(asset)),
          ),
        if (owner)
          NoboActionSheetItem(
            label: 'Edit caption',
            icon: Icons.edit_outlined,
            subtitle: 'The name every picker and the agent show',
            onTap: () => unawaited(_editCaption(asset)),
          ),
        if (owner)
          NoboActionSheetItem(
            label: 'Link product',
            icon: Icons.inventory_2_outlined,
            subtitle: projectTitle ?? 'Not linked yet',
            onTap: () => unawaited(_linkProduct(asset)),
          ),
        NoboActionSheetItem(
          label: 'Copy link',
          icon: Icons.link_rounded,
          onTap: () => unawaited(() async {
            final String message = await copyAssetLink(asset);
            if (mounted) _toast(message);
          }()),
        ),
        NoboActionSheetItem(
          label: 'Save or share file',
          icon: Icons.download_rounded,
          onTap: () => unawaited(() async {
            final String? notice = await shareAssetFile(asset: asset);
            if (mounted && notice != null) _toast(notice);
          }()),
        ),
        if (asset.isDocument)
          NoboActionSheetItem(
            label: 'Open document',
            icon: Icons.description_outlined,
            onTap: () => unawaited(() async {
              final String? notice = await openAssetExternally(asset);
              if (mounted && notice != null) _toast(notice);
            }()),
          ),
        if (asset.isVideo)
          NoboActionSheetItem(
            label: 'AI video edit',
            icon: Icons.auto_awesome_rounded,
            subtitle: 'Opens in the web app',
            onTap: () => unawaited(openVideoEditor(context, asset)),
          ),
        if (asset.isPending && asset.rawStatus.toLowerCase() != 'rendering')
          NoboActionSheetItem(
            label: 'Cancel this render',
            icon: Icons.cancel_outlined,
            destructive: true,
            onTap: () => unawaited(_delete(asset)),
          ),
        if (owner && !asset.isPending)
          NoboActionSheetItem(
            label: 'Delete',
            icon: Icons.delete_outline_rounded,
            destructive: true,
            onTap: () => unawaited(_delete(asset)),
          ),
      ],
    );
  }

  // -------------------------------------------------------------------------
  // Build
  // -------------------------------------------------------------------------

  @override
  Widget build(BuildContext context) {
    final AsyncValue<List<LibraryAsset>> async = ref.watch(
      assetLibraryProvider,
    );
    final List<LibraryAsset> all = (async.value ?? const <LibraryAsset>[])
        .where((LibraryAsset a) => !_deleted.contains(a.id))
        .toList(growable: false);
    final Map<String, String> titles = ref.watch(projectTitlesProvider);
    final Map<String, List<String>> tags =
        ref.watch(productTagsProvider).value ?? const <String, List<String>>{};

    _syncPolling(async.value);

    final List<LibraryAsset> filtered = all
        .where(_matchesType)
        .where(_matchesProduct)
        .toList(growable: false);

    final List<CreativeBatch> batches = _filter == AssetFilter.campaignReady
        ? groupCreativeBatches(filtered, titles, tagsByProject: tags)
        : const <CreativeBatch>[];

    return RefreshIndicator(
      onRefresh: _refresh,
      color: context.nobo.primary,
      backgroundColor: context.nobo.surface,
      child: Stack(
        children: <Widget>[
          ListView(
            physics: const AlwaysScrollableScrollPhysics(),
            padding: EdgeInsets.zero,
            children: <Widget>[
              NoboPageHeader(
                title: 'Asset Library',
                subtitle: 'Manage and distribute your marketing creatives',
                actions: <Widget>[
                  NoboCircleAction(
                    icon: Icons.refresh_rounded,
                    onTap: () => unawaited(_refresh()),
                    tooltip: 'Refresh assets',
                  ),
                ],
              ),
              Padding(
                padding: const EdgeInsets.symmetric(
                  horizontal: NoboSpace.gutter,
                ),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: <Widget>[
                    _headerActions(all, filtered),
                    const SizedBox(height: NoboSpace.md),
                    const ProductMediaPanel(),
                    const SizedBox(height: NoboSpace.md),
                    _filters(context),
                    const SizedBox(height: NoboSpace.md),
                    _content(context, async, filtered, batches, titles),
                  ],
                ),
              ),
              SizedBox(height: _selected.isEmpty ? NoboSpace.giant : 132),
            ],
          ),
          if (_selected.isNotEmpty)
            Positioned(
              left: NoboSpace.gutter,
              right: NoboSpace.gutter,
              bottom: NoboSpace.base,
              child: _SelectionBar(
                count: _selected.length,
                busy: false,
                onClear: _clearSelection,
                onDownload: () => unawaited(_shareSelected()),
              ),
            ),
        ],
      ),
    );
  }

  bool _matchesType(LibraryAsset asset) => switch (_filter) {
    AssetFilter.all => true,
    AssetFilter.images => asset.kind.isImage,
    AssetFilter.videos => asset.kind.isVideo,
    AssetFilter.campaignReady => asset.isCampaignReady,
  };

  bool _matchesProduct(LibraryAsset asset) {
    if (_productFilter == _allProducts) return true;
    if (_productFilter == _unassignedProducts) {
      return (asset.projectId ?? '').isEmpty;
    }
    return asset.projectId == _productFilter;
  }

  Widget _headerActions(List<LibraryAsset> all, List<LibraryAsset> filtered) {
    final NoboColors c = context.nobo;
    final bool owner = _isOwner;

    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: <Widget>[
        if (owner)
          NoboButton(
            label: 'Upload assets',
            icon: Icons.upload_rounded,
            expand: true,
            onPressed: () => unawaited(_upload()),
          ),
        if (owner) const SizedBox(height: NoboSpace.sm),
        Row(
          children: <Widget>[
            Expanded(
              child: NoboButton(
                label: 'Refresh',
                icon: Icons.sync_rounded,
                variant: NoboButtonVariant.outline,
                size: NoboButtonSize.small,
                loading: _refreshing,
                expand: true,
                onPressed: _refreshing ? null : () => unawaited(_refresh()),
              ),
            ),
            const SizedBox(width: NoboSpace.sm),
            Container(
              padding: const EdgeInsets.symmetric(
                horizontal: NoboSpace.md,
                vertical: 7,
              ),
              decoration: BoxDecoration(
                color: c.surface,
                borderRadius: NoboRadius.rMd,
                border: Border.all(color: c.border),
              ),
              child: Row(
                mainAxisSize: MainAxisSize.min,
                children: <Widget>[
                  Icon(
                    Icons.photo_library_outlined,
                    size: 14,
                    color: c.primary,
                  ),
                  const SizedBox(width: 5),
                  Text(
                    '${all.length} total asset${all.length == 1 ? '' : 's'}',
                    style: NoboType.label.copyWith(
                      color: c.inkSecondary,
                      fontSize: 11.5,
                    ),
                  ),
                ],
              ),
            ),
          ],
        ),
        if (filtered.isNotEmpty) ...<Widget>[
          const SizedBox(height: NoboSpace.sm),
          // The web page's two small pills, left-aligned — a full-width row of
          // buttons here would be more chrome than the grid it acts on. A Wrap
          // rather than a Row so a raised text size wraps instead of clipping.
          Wrap(
            spacing: NoboSpace.xs,
            runSpacing: NoboSpace.xs,
            children: <Widget>[
              NoboButton(
                label: 'Select all filtered',
                icon: Icons.checklist_rounded,
                variant: NoboButtonVariant.ghost,
                size: NoboButtonSize.small,
                onPressed: () => _selectAllFiltered(filtered),
              ),
              if (_selected.isNotEmpty)
                NoboButton(
                  label: 'Clear (${_selected.length})',
                  variant: NoboButtonVariant.ghost,
                  size: NoboButtonSize.small,
                  onPressed: _clearSelection,
                ),
            ],
          ),
        ],
      ],
    );
  }

  Widget _filters(BuildContext context) {
    final List<CatalogueItem> products =
        ref.watch(catalogueItemsProvider).value ?? const <CatalogueItem>[];
    final Map<String, List<String>> tags =
        ref.watch(productTagsProvider).value ?? const <String, List<String>>{};

    return NoboCard(
      radius: NoboRadius.xxl,
      padding: const EdgeInsets.all(NoboSpace.md),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: <Widget>[
          SearchableSelect<String>(
            options: <SelectOption<String>>[
              const SelectOption<String>(
                value: _allProducts,
                label: 'All products',
              ),
              const SelectOption<String>(
                value: _unassignedProducts,
                label: 'Unassigned / General',
                subtitle: 'Creatives with no product linked',
              ),
              for (final CatalogueItem item in products)
                SelectOption<String>(
                  value: item.id,
                  // The web filter prints an offering's internal tags after its
                  // title, which is the only way to tell two similarly named
                  // offerings apart in a flat list.
                  label: _withTags(item.title, tags[item.id]),
                  subtitle: item.subtitle,
                ),
            ],
            value: _productFilter,
            hint: 'All products',
            onChanged: (String? value) => setState(() {
              _productFilter = value ?? _allProducts;
              _limit = _pageSize;
            }),
          ),
          const SizedBox(height: NoboSpace.sm),
          SizedBox(
            height: 32,
            child: ListView(
              scrollDirection: Axis.horizontal,
              padding: EdgeInsets.zero,
              children: <Widget>[
                for (final AssetFilter filter in AssetFilter.values) ...<Widget>[
                  if (filter != AssetFilter.values.first)
                    const SizedBox(width: 6),
                  _FilterChip(
                    label: filter.label,
                    selected: _filter == filter,
                    onTap: () => setState(() {
                      _filter = filter;
                      _limit = _pageSize;
                    }),
                  ),
                ],
              ],
            ),
          ),
        ],
      ),
    );
  }

  /// `Sector 82 [residential, ready]`, exactly as the web `<option>` reads.
  String _withTags(String title, List<String>? tags) {
    if (tags == null || tags.isEmpty) return title;
    return '$title [${tags.join(', ')}]';
  }

  Widget _content(
    BuildContext context,
    AsyncValue<List<LibraryAsset>> async,
    List<LibraryAsset> filtered,
    List<CreativeBatch> batches,
    Map<String, String> titles,
  ) {
    if (async.isLoading && async.value == null) {
      return const _GridSkeleton();
    }
    final Object? error = async.error;
    if (error != null && async.value == null) {
      return WebSectionError(
        error: error,
        title: 'Your asset library could not be loaded',
        onRetry: () => unawaited(_refresh()),
      );
    }

    final Widget body;
    if (_filter == AssetFilter.campaignReady) {
      body = batches.isEmpty
          ? _empty(
              title: 'No campaign-ready batches yet',
              message:
                  'A creative run that produces several variations files them '
                  'together here, so one batch can be reviewed and posted as a '
                  'set.',
              icon: Icons.auto_awesome_rounded,
              action: 'Show all assets',
              onAction: () => setState(() => _filter = AssetFilter.all),
            )
          : Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: <Widget>[
                for (final CreativeBatch batch in batches)
                  Padding(
                    padding: const EdgeInsets.only(bottom: NoboSpace.md),
                    child: CampaignBatchCard(
                      batch: batch,
                      selectedIds: _selected,
                      projectTitleOf: (String? id) => titles[id],
                      onTapAsset: (LibraryAsset a) =>
                          _selected.isEmpty ? unawaited(_preview(a)) : _toggle(a),
                      onToggleAsset: _toggle,
                      onActions: (LibraryAsset a) =>
                          unawaited(_actions(a, titles[a.projectId])),
                      onPreview: (LibraryAsset a) => unawaited(_preview(a)),
                      onLinkProduct: (LibraryAsset a) =>
                          unawaited(_linkProduct(a)),
                    ),
                  ),
              ],
            );
    } else if (filtered.isEmpty) {
      body = _emptyLibrary();
    } else {
      final List<LibraryAsset> shown = filtered
          .take(_limit)
          .toList(growable: false);
      body = Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: <Widget>[
          GridView.builder(
            shrinkWrap: true,
            physics: const NeverScrollableScrollPhysics(),
            padding: EdgeInsets.zero,
            itemCount: shown.length,
            gridDelegate: const SliverGridDelegateWithFixedCrossAxisCount(
              crossAxisCount: 2,
              mainAxisSpacing: NoboSpace.md,
              crossAxisSpacing: NoboSpace.md,
              childAspectRatio: 0.84,
            ),
            itemBuilder: (BuildContext context, int index) {
              final LibraryAsset asset = shown[index];
              return AssetTile(
                asset: asset,
                selected: _selected.contains(asset.id),
                projectTitle: titles[asset.projectId],
                onTap: () => _selected.isEmpty
                    ? unawaited(_preview(asset))
                    : _toggle(asset),
                onToggle: () => _toggle(asset),
                onActions: () => unawaited(_actions(asset, titles[asset.projectId])),
                onPreview: () => unawaited(_preview(asset)),
                onLinkProduct: () => unawaited(_linkProduct(asset)),
                onCancelRender: asset.isPending || asset.isFailed
                    ? () => unawaited(_delete(asset))
                    : null,
              );
            },
          ),
          if (filtered.length > _limit) ...<Widget>[
            const SizedBox(height: NoboSpace.base),
            NoboButton(
              label:
                  'Load more assets (${filtered.length - _limit} remaining)',
              expand: true,
              onPressed: () => setState(() => _limit += _pageSize),
            ),
          ],
        ],
      );
    }

    if (error == null) return body;
    // The grid on screen is still the last good read; say the refresh failed
    // rather than replacing usable tiles with an error page.
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: <Widget>[
        NoboInlineError(message: mapError(error).message),
        const SizedBox(height: NoboSpace.md),
        body,
      ],
    );
  }

  Widget _emptyLibrary() {
    final bool filtered = _filter != AssetFilter.all ||
        _productFilter != _allProducts;
    if (filtered) {
      return _empty(
        title: 'No assets in this filter',
        message:
            'Nothing in the library matches the type and the product together. '
            'Clearing the filters shows everything again.',
        icon: Icons.filter_alt_off_outlined,
        action: 'Clear filters',
        onAction: () => setState(() {
          _filter = AssetFilter.all;
          _productFilter = _allProducts;
          _limit = _pageSize;
        }),
      );
    }
    return _empty(
      title: 'No assets yet',
      message:
          'Creative you generate, and files you upload, land here — ready to '
          'link to a product, post, or hand to the agent.',
      icon: Icons.photo_library_outlined,
      action: _isOwner ? 'Upload an asset' : 'Check again',
      onAction: _isOwner ? () => unawaited(_upload()) : () => unawaited(_refresh()),
    );
  }

  Widget _empty({
    required String title,
    required String message,
    required IconData icon,
    required String action,
    required VoidCallback onAction,
  }) {
    return NoboCard(
      radius: NoboRadius.xxl,
      padding: const EdgeInsets.symmetric(vertical: NoboSpace.md),
      child: NoboEmptyState(
        title: title,
        message: message,
        icon: icon,
        actionLabel: action,
        onAction: onAction,
        compact: true,
      ),
    );
  }
}

/// The type chips, matching the web page's bubbly filter row.
class _FilterChip extends StatelessWidget {
  const _FilterChip({
    required this.label,
    required this.selected,
    required this.onTap,
  });

  final String label;
  final bool selected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Semantics(
      button: true,
      selected: selected,
      child: GestureDetector(
        onTap: onTap,
        behavior: HitTestBehavior.opaque,
        child: Container(
          alignment: Alignment.center,
          padding: const EdgeInsets.symmetric(horizontal: NoboSpace.base),
          decoration: BoxDecoration(
            color: selected ? c.navy : c.surfaceSunken,
            borderRadius: NoboRadius.rLg,
            border: Border.all(
              color: selected ? c.navy : c.border,
            ),
          ),
          child: Text(
            label,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: NoboType.label.copyWith(
              color: selected ? c.onNavy : c.inkSecondary,
            ),
          ),
        ),
      ),
    );
  }
}

/// The floating bar that appears as soon as anything is selected.
class _SelectionBar extends StatelessWidget {
  const _SelectionBar({
    required this.count,
    required this.busy,
    required this.onClear,
    required this.onDownload,
  });

  final int count;
  final bool busy;
  final VoidCallback onClear;
  final VoidCallback onDownload;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Material(
      color: Colors.transparent,
      child: Container(
        padding: const EdgeInsets.fromLTRB(
          NoboSpace.md,
          NoboSpace.sm,
          NoboSpace.sm,
          NoboSpace.sm,
        ),
        decoration: BoxDecoration(
          color: c.navy,
          borderRadius: NoboRadius.rXl,
          boxShadow: NoboElevation.high,
        ),
        child: Row(
          children: <Widget>[
            Container(
              width: 32,
              height: 32,
              alignment: Alignment.center,
              decoration: BoxDecoration(
                color: c.primary,
                borderRadius: NoboRadius.rSm,
              ),
              child: Text(
                '$count',
                style: NoboType.label.copyWith(
                  color: c.onPrimary,
                  fontSize: 12.5,
                  fontWeight: FontWeight.w700,
                ),
              ),
            ),
            const SizedBox(width: NoboSpace.sm),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                mainAxisSize: MainAxisSize.min,
                children: <Widget>[
                  Text(
                    '$count asset${count == 1 ? '' : 's'} selected',
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: NoboType.label.copyWith(
                      color: c.onNavy,
                      fontSize: 12,
                    ),
                  ),
                  Text(
                    count == 1
                        ? 'Saves through your share sheet'
                        : 'Links are shared, not zipped',
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: NoboType.caption.copyWith(
                      color: c.onNavy.withValues(alpha: 0.6),
                      fontSize: 10,
                    ),
                  ),
                ],
              ),
            ),
            const SizedBox(width: NoboSpace.sm),
            NoboButton(
              label: count == 1 ? 'Share file' : 'Share links',
              icon: Icons.ios_share_rounded,
              size: NoboButtonSize.small,
              loading: busy,
              onPressed: busy ? null : onDownload,
            ),
            const SizedBox(width: NoboSpace.xs),
            NoboIconButton(
              icon: Icons.close_rounded,
              size: 36,
              color: c.onNavy,
              tooltip: 'Clear selection',
              onPressed: onClear,
            ),
          ],
        ),
      ),
    );
  }
}

/// The loading state: the grid's own geometry, so nothing jumps when it lands.
class _GridSkeleton extends StatelessWidget {
  const _GridSkeleton();

  @override
  Widget build(BuildContext context) {
    return GridView.builder(
      shrinkWrap: true,
      physics: const NeverScrollableScrollPhysics(),
      padding: EdgeInsets.zero,
      itemCount: 4,
      gridDelegate: const SliverGridDelegateWithFixedCrossAxisCount(
        crossAxisCount: 2,
        mainAxisSpacing: NoboSpace.md,
        crossAxisSpacing: NoboSpace.md,
        childAspectRatio: 0.84,
      ),
      itemBuilder: (BuildContext context, int index) => const NoboSkeleton(
        height: double.infinity,
        radius: NoboRadius.xl,
      ),
    );
  }
}

/// The caption editor: the asset's name, in the owner's own words.
class _CaptionSheet extends StatefulWidget {
  const _CaptionSheet({required this.asset});

  final LibraryAsset asset;

  @override
  State<_CaptionSheet> createState() => _CaptionSheetState();
}

class _CaptionSheetState extends State<_CaptionSheet> {
  late final TextEditingController _caption = TextEditingController(
    text: widget.asset.caption ?? '',
  );
  String? _error;

  @override
  void dispose() {
    _caption.dispose();
    super.dispose();
  }

  void _save() {
    final String trimmed = _caption.text.trim();
    if (trimmed.isEmpty) {
      setState(() {
        _error = 'An asset needs a caption — it is the name the agent reads.';
      });
      return;
    }
    Navigator.of(context).pop(trimmed);
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Padding(
      padding: EdgeInsets.fromLTRB(
        NoboSpace.gutter,
        NoboSpace.xs,
        NoboSpace.gutter,
        NoboSpace.lg + MediaQuery.viewInsetsOf(context).bottom,
      ),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: <Widget>[
          Text(
            'Asset caption',
            style: NoboType.subtitle.copyWith(color: c.ink),
          ),
          const SizedBox(height: NoboSpace.xs),
          Text(
            'This is the name the agent, the file manager and every picker show '
            'for this ${widget.asset.kind.noun}.',
            style: NoboType.caption.copyWith(
              color: c.inkSecondary,
              height: 1.45,
            ),
          ),
          const SizedBox(height: NoboSpace.base),
          NoboTextField(
            controller: _caption,
            label: 'Caption',
            hint: 'e.g. Sector 82 — poolside, evening light',
            autofocus: true,
            errorText: _error,
            onSubmitted: (_) => _save(),
          ),
          const SizedBox(height: NoboSpace.md),
          Row(
            children: <Widget>[
              Expanded(
                child: NoboButton(
                  label: 'Cancel',
                  variant: NoboButtonVariant.ghost,
                  expand: true,
                  onPressed: () => Navigator.of(context).pop(),
                ),
              ),
              const SizedBox(width: NoboSpace.sm),
              Expanded(
                child: NoboButton(
                  label: 'Save caption',
                  expand: true,
                  onPressed: _save,
                ),
              ),
            ],
          ),
        ],
      ),
    );
  }
}

/// Changing an asset's product from the library, without opening the share sheet.
class _LinkProductSheet extends ConsumerStatefulWidget {  const _LinkProductSheet({
    required this.asset,
    required this.currentProjectId,
  });

  final LibraryAsset asset;
  final String? currentProjectId;

  @override
  ConsumerState<_LinkProductSheet> createState() => _LinkProductSheetState();
}

class _LinkProductSheetState extends ConsumerState<_LinkProductSheet> {
  late String? _value = widget.currentProjectId;
  bool _busy = false;
  String? _error;

  Future<void> _save() async {
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      await ref
          .read(assetLibraryApiProvider)
          .linkProject(assetId: widget.asset.id, projectId: _value);
      if (!mounted) return;
      ref.invalidate(assetLibraryProvider);
      Navigator.of(context).pop();
      showLibraryMessage(context, 'Asset linked to the product.');
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _busy = false;
        _error = mapError(e).message;
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: <Widget>[
        NoboSheetHeader(
          title: 'Link product',
          subtitle: widget.asset.label,
          onClose: () => Navigator.of(context).pop(),
        ),
        Padding(
          padding: EdgeInsets.fromLTRB(
            NoboSpace.gutter,
            0,
            NoboSpace.gutter,
            NoboSpace.lg + MediaQuery.viewInsetsOf(context).bottom,
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: <Widget>[
              ProductSearchableSelect(
                value: _value,
                hint: 'No product linked',
                onChanged: (CatalogueItem? item) =>
                    setState(() => _value = item?.id),
              ),
              if (_error != null) ...<Widget>[
                const SizedBox(height: NoboSpace.md),
                NoboInlineError(
                  message: _error!,
                  onDismiss: () => setState(() => _error = null),
                ),
              ],
              const SizedBox(height: NoboSpace.base),
              Text(
                'Linking a creative to a product is what lets the agent use it '
                'when it writes about that product, and what this page’s product '
                'filter matches on.',
                style: NoboType.caption.copyWith(
                  color: c.inkTertiary,
                  height: 1.45,
                ),
              ),
              const SizedBox(height: NoboSpace.base),
              Row(
                children: <Widget>[
                  Expanded(
                    child: NoboButton(
                      label: 'Cancel',
                      variant: NoboButtonVariant.ghost,
                      expand: true,
                      onPressed: () => Navigator.of(context).pop(),
                    ),
                  ),
                  const SizedBox(width: NoboSpace.sm),
                  Expanded(
                    child: NoboButton(
                      label: 'Save link',
                      expand: true,
                      loading: _busy,
                      onPressed: _busy ? null : () => unawaited(_save()),
                    ),
                  ),
                ],
              ),
            ],
          ),
        ),
      ],
    );
  }
}

/// The bulk result: the selected assets' links, ready to copy or share.
///
/// The web app builds a ZIP here; this app has no archiver, so it hands over the
/// links — which is what the ZIP was for — and says so rather than pretending.
class _BulkLinksSheet extends StatelessWidget {
  const _BulkLinksSheet({required this.assets, required this.links});

  final List<LibraryAsset> assets;
  final List<String> links;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: <Widget>[
        NoboSheetHeader(
          title: '${links.length} asset link${links.length == 1 ? '' : 's'}',
          subtitle: 'Copy them, or hand them to any app',
          onClose: () => Navigator.of(context).pop(),
        ),
        Divider(height: 1, color: c.hairline),
        Flexible(
          child: ListView.separated(
            padding: const EdgeInsets.fromLTRB(
              NoboSpace.gutter,
              NoboSpace.md,
              NoboSpace.gutter,
              NoboSpace.md,
            ),
            itemCount: links.length,
            separatorBuilder: (_, _) => const SizedBox(height: NoboSpace.sm),
            itemBuilder: (BuildContext context, int index) {
              final LibraryAsset asset = assets[index];
              final String label = asset.label;
              return NoboCard(
                radius: NoboRadius.md,
                padding: const EdgeInsets.all(NoboSpace.md),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Text(
                      label,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: NoboType.label.copyWith(color: c.ink),
                    ),
                    const SizedBox(height: 2),
                    Text(
                      links[index],
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: NoboType.caption.copyWith(color: c.inkTertiary),
                    ),
                  ],
                ),
              );
            },
          ),
        ),
        Divider(height: 1, color: c.hairline),
        Padding(
          padding: const EdgeInsets.all(NoboSpace.gutter),
          child: NoboButton(
            label: 'Copy all links',
            icon: Icons.copy_all_rounded,
            expand: true,
            onPressed: () => unawaited(() async {
              await Clipboard.setData(ClipboardData(text: links.join('\n')));
              if (!context.mounted) return;
              Navigator.of(context).pop();
              showLibraryMessage(
                context,
                '${links.length} link${links.length == 1 ? '' : 's'} copied.',
              );
            }()),
          ),
        ),
      ],
    );
  }
}
