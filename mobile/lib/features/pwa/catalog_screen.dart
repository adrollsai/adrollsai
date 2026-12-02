import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:url_launcher/url_launcher.dart';

import '../../app/router.dart';
import '../../core/design/nobo_colors.dart';
import '../../core/design/nobo_metrics.dart';
import '../../core/design/nobo_type.dart';
import '../../core/providers.dart';
import '../../core/ui/adaptive.dart';
import '../../core/ui/controls.dart';
import '../../core/ui/feedback.dart';
import '../../core/ui/navigation.dart';
import '../../core/ui/refresh.dart';
import '../../core/ui/surfaces.dart';
import '../../data/repositories/auth_repository.dart';
import '../../data/workspace_source.dart';
import '../shared/media_widgets.dart';
import '../shared/selects.dart';
import 'product_form_sheet.dart';
import 'pwa_widgets.dart';

/// Catalog — the web app's "Products & Services" screen
/// (`app/dashboard/page.tsx`).
///
/// Ported section for section from the web page: the header, the search field
/// with its clear affordance, the options bar the "more" control opens (copy the
/// public catalog link), the cover-led card grid, and the per-item actions —
/// edit, delete, generate, share on WhatsApp, and the two automation switches.
///
/// The card is deliberately denser than the web's desktop card. The web renders
/// one card per row at phone width and puts two labelled switch rows inside it;
/// here the same information and the same four actions fit a two-column grid,
/// with the switches reduced to two state chips on the cover and the full action
/// set one tap away in the item menu. Nothing was dropped — only respaced.
class CatalogScreen extends ConsumerStatefulWidget {
  const CatalogScreen({super.key});

  @override
  ConsumerState<CatalogScreen> createState() => _CatalogScreenState();
}

class _CatalogScreenState extends ConsumerState<CatalogScreen> {
  String _query = '';
  bool _showOptions = false;
  bool _busy = false;

  Future<void> _refresh() async {
    ref.invalidate(projectsProvider);
    await ref
        .read(projectsProvider.future)
        .catchError((Object _) => const <ProjectSeed>[]);
  }

  void _toast(String message) {
    if (!mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(content: Text(message), behavior: SnackBarBehavior.floating),
    );
  }

  Future<void> _addProduct() async {
    final bool? saved = await showProductFormSheet(context: context);
    if (saved == true) {
      await _refresh();
      _toast('Product added.');
    }
  }

  Future<void> _editProduct(ProjectSeed project) async {
    final bool? saved = await showProductFormSheet(
      context: context,
      existing: project,
    );
    if (saved == true) {
      await _refresh();
      _toast('Product updated.');
    }
  }

  Future<void> _deleteProduct(ProjectSeed project) async {
    final bool ok = await showNoboConfirm(
      context: context,
      title: 'Delete Product?',
      message:
          'Are you sure you want to permanently delete “${project.title}”? '
          'This action cannot be undone and will remove it from your public '
          'catalog.',
      confirmLabel: 'Delete',
      cancelLabel: 'Cancel',
      destructive: true,
    );
    if (!ok) return;
    setState(() => _busy = true);
    try {
      await ref.read(workspaceRepositoryProvider).deleteProject(project.id);
      await _refresh();
      _toast('Product deleted.');
    } on NoboFailure catch (e) {
      _toast(e.message);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _setFlags(
    ProjectSeed project, {
    bool? autoGenerate,
    bool? onLandingPage,
  }) async {
    try {
      await ref
          .read(workspaceRepositoryProvider)
          .setProjectFlags(
            project.id,
            autoGenerate: autoGenerate,
            showOnLandingPage: onLandingPage,
          );
      await _refresh();
    } on NoboFailure catch (e) {
      _toast(e.message);
    }
  }

  /// The web page's "Copy Public Catalog Link": the owner's custom domain when
  /// there is one, otherwise the shared catalog, with the current search as `q`.
  Future<void> _copyCatalogLink() async {
    try {
      final String url = await ref
          .read(workspaceRepositoryProvider)
          .catalogShareUrl(query: _query);
      await Clipboard.setData(ClipboardData(text: url));
      _toast('Link copied.');
    } on NoboFailure catch (e) {
      _toast(e.message);
    } catch (e) {
      _toast('Could not copy the link: $e');
    }
  }

  /// The web card's WhatsApp button: the product's own words plus its images,
  /// handed to WhatsApp through the platform rather than a dead route.
  Future<void> _shareOnWhatsApp(ProjectSeed project) async {
    final StringBuffer text = StringBuffer(project.title);
    final String? description = project.description?.trim();
    if (description != null && description.isNotEmpty) {
      text.write('\n\n$description');
    }
    final String? cover = project.cover;
    if (cover != null && cover.trim().isNotEmpty) {
      text.write('\n\n*Product images:*\n${cover.trim()}');
    }

    final Uri uri = Uri.parse(
      'https://wa.me/?text=${Uri.encodeQueryComponent(text.toString())}',
    );
    bool opened = false;
    try {
      opened = await launchUrl(uri, mode: LaunchMode.externalApplication);
    } catch (_) {
      opened = false;
    }
    if (!opened) {
      await Clipboard.setData(ClipboardData(text: text.toString()));
      _toast('WhatsApp could not be opened — the message was copied instead.');
    }
  }

  Future<void> _openItemMenu(ProjectSeed project) async {
    await showNoboActions(
      context: context,
      title: project.title,
      actions: <NoboActionSheetItem>[
        NoboActionSheetItem(
          label: 'View details',
          icon: Icons.open_in_new_rounded,
          onTap: () => _openDetails(project),
        ),
        NoboActionSheetItem(
          label: 'Edit product',
          icon: Icons.edit_outlined,
          onTap: () => _editProduct(project),
        ),
        NoboActionSheetItem(
          label: 'Generate creatives',
          icon: Icons.auto_awesome,
          subtitle: '${project.assetCount} linked creative'
              '${project.assetCount == 1 ? '' : 's'} so far',
          onTap: () => context.go(Routes.creation),
        ),
        NoboActionSheetItem(
          label: 'Share on WhatsApp',
          icon: Icons.chat_bubble_rounded,
          onTap: () => _shareOnWhatsApp(project),
        ),
        NoboActionSheetItem(
          label: 'Auto-gen daily',
          icon: Icons.auto_awesome_outlined,
          subtitle: project.autoGenerate ? 'On — generating daily' : 'Off',
          onTap: () => _setFlags(project, autoGenerate: !project.autoGenerate),
        ),
        NoboActionSheetItem(
          label: 'Show on landing page',
          icon: Icons.grid_view_outlined,
          subtitle: project.onLandingPage ? 'Shown publicly' : 'Hidden',
          onTap: () => _setFlags(project, onLandingPage: !project.onLandingPage),
        ),
        NoboActionSheetItem(
          label: 'Delete product',
          icon: Icons.delete_outline_rounded,
          destructive: true,
          onTap: () => _deleteProduct(project),
        ),
      ],
    );
  }

  Future<void> _openDetails(ProjectSeed project) async {
    await showNoboSheet<void>(
      context: context,
      builder: (BuildContext ctx) => _ProductDetailsSheet(
        project: project,
        onEdit: () {
          Navigator.of(ctx).pop();
          _editProduct(project);
        },
        onDelete: () {
          Navigator.of(ctx).pop();
          _deleteProduct(project);
        },
        onGenerate: () {
          Navigator.of(ctx).pop();
          context.go(Routes.creation);
        },
        onWhatsApp: () {
          Navigator.of(ctx).pop();
          _shareOnWhatsApp(project);
        },
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final AsyncValue<List<ProjectSeed>> projects = ref.watch(projectsProvider);
    final List<ProjectSeed> all = projects.value ?? const <ProjectSeed>[];
    final String needle = _query.trim().toLowerCase();
    final List<ProjectSeed> items = needle.isEmpty
        ? all
        : all
              .where((ProjectSeed p) {
                // Title, description, type, location, and now tags.
                //
                // Tags were the one field the catalogue could not be searched by,
                // which is backwards: a tag like "sector 82" or "ready to move"
                // is exactly the shorthand an owner types into a search box. The
                // web app matches them, so this does too.
                return p.title.toLowerCase().contains(needle) ||
                    (p.description ?? '').toLowerCase().contains(needle) ||
                    (p.type ?? '').toLowerCase().contains(needle) ||
                    (p.address ?? '').toLowerCase().contains(needle) ||
                    p.tags.any(
                      (String t) => t.toLowerCase().contains(needle),
                    );
              })
              .toList(growable: false);

    return NoboRefreshScroll(
      onRefresh: _refresh,
      slivers: <Widget>[
        SliverToBoxAdapter(
          child: NoboPageHeader(
            title: 'Products & Services',
            subtitle: 'Manage your catalog and assets.',
            actions: <Widget>[
              NoboCircleAction(
                icon: Icons.refresh_rounded,
                onTap: _busy ? null : _refresh,
                tooltip: 'Refresh catalog',
              ),
            ],
          ),
        ),
        SliverToBoxAdapter(
          child: Padding(
            padding: const EdgeInsets.symmetric(
              horizontal: NoboSpace.gutter,
              vertical: NoboSpace.sm,
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: <Widget>[
                PwaSearchField(
                  hint: 'Search products, descriptions, types…',
                  onChanged: (String v) => setState(() => _query = v),
                  trailing: _query.isEmpty
                      ? null
                      : GestureDetector(
                          onTap: () => setState(() => _query = ''),
                          behavior: HitTestBehavior.opaque,
                          child: Tooltip(
                            message: 'Clear search',
                            child: Padding(
                              padding: const EdgeInsets.all(NoboSpace.xs),
                              child: Icon(
                                Icons.close_rounded,
                                size: 16,
                                color: c.inkTertiary,
                              ),
                            ),
                          ),
                        ),
                ),
                const SizedBox(height: NoboSpace.sm),
                Row(
                  children: <Widget>[
                    // The web page's `MoreHorizontal` control, which reveals the
                    // options bar rather than a second refresh.
                    PwaIconCircle(
                      icon: Icons.tune_rounded,
                      size: 40,
                      filled: _showOptions,
                      onTap: () =>
                          setState(() => _showOptions = !_showOptions),
                      tooltip: 'More options',
                      tint: _showOptions ? c.primary : c.inkSecondary,
                    ),
                    const SizedBox(width: NoboSpace.sm),
                    Expanded(
                      child: PwaPrimaryButton(
                        label: 'Add Product',
                        icon: Icons.add_rounded,
                        loading: _busy,
                        onPressed: _busy ? null : _addProduct,
                      ),
                    ),
                  ],
                ),
                if (_showOptions) ...<Widget>[
                  const SizedBox(height: NoboSpace.sm),
                  PwaCard(
                    padding: const EdgeInsets.symmetric(
                      horizontal: NoboSpace.md,
                      vertical: NoboSpace.xs,
                    ),
                    onTap: _copyCatalogLink,
                    child: Row(
                      children: <Widget>[
                        Icon(
                          Icons.link_rounded,
                          size: 16,
                          color: c.primary,
                        ),
                        const SizedBox(width: NoboSpace.sm),
                        Expanded(
                          child: Text(
                            'Copy Public Catalog Link',
                            style: NoboType.label.copyWith(color: c.primary),
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                          ),
                        ),
                        Icon(
                          Icons.copy_rounded,
                          size: 15,
                          color: c.inkTertiary,
                        ),
                      ],
                    ),
                  ),
                ],
              ],
            ),
          ),
        ),
        if (projects.isLoading && all.isEmpty)
          const SliverToBoxAdapter(
            child: Padding(
              padding: EdgeInsets.only(top: NoboSpace.xl),
              child: SizedBox(height: 200, child: PwaLoading()),
            ),
          )
        else if (projects.hasError && all.isEmpty)
          SliverToBoxAdapter(
            child: Padding(
              padding: const EdgeInsets.fromLTRB(
                NoboSpace.gutter,
                NoboSpace.base,
                NoboSpace.gutter,
                NoboSpace.xxl,
              ),
              child: WebSectionError(
                error: projects.error!,
                title: 'The catalog could not be loaded',
                onRetry: _refresh,
              ),
            ),
          )
        else if (items.isEmpty)
          SliverToBoxAdapter(
            child: Padding(
              padding: const EdgeInsets.fromLTRB(
                NoboSpace.gutter,
                NoboSpace.base,
                NoboSpace.gutter,
                NoboSpace.xxl,
              ),
              child: NoboEmptyState(
                icon: needle.isEmpty
                    ? Icons.inventory_2_outlined
                    : Icons.search_off_rounded,
                title: needle.isEmpty
                    ? 'No products yet'
                    : 'No products found matching your search.',
                message: needle.isEmpty
                    ? 'Add the properties or services you sell, and the agent '
                          'can generate creatives and campaigns for each one.'
                    : 'Try another name, description or type — or clear the '
                          'search to see the whole catalog.',
                actionLabel: needle.isEmpty ? 'Add Product' : 'Clear search',
                onAction: needle.isEmpty
                    ? _addProduct
                    : () => setState(() => _query = ''),
                compact: true,
              ),
            ),
          )
        else
          SliverPadding(
            padding: const EdgeInsets.fromLTRB(
              NoboSpace.gutter,
              NoboSpace.sm,
              NoboSpace.gutter,
              0,
            ),
            sliver: SliverGrid(
              gridDelegate:
                  const SliverGridDelegateWithMaxCrossAxisExtent(
                    maxCrossAxisExtent: 200,
                    mainAxisSpacing: NoboSpace.sm,
                    crossAxisSpacing: NoboSpace.sm,
                    childAspectRatio: 0.72,
                  ),
              delegate: SliverChildBuilderDelegate((
                BuildContext context,
                int index,
              ) {
                final ProjectSeed p = items[index];
                return _ProductTile(
                  project: p,
                  onOpen: () => _openDetails(p),
                  onMenu: () => _openItemMenu(p),
                  onGenerate: () => context.go(Routes.creation),
                  onWhatsApp: () => _shareOnWhatsApp(p),
                  onToggleAuto: () => _setFlags(p, autoGenerate: !p.autoGenerate),
                  onToggleLanding: () =>
                      _setFlags(p, onLandingPage: !p.onLandingPage),
                );
              }, childCount: items.length),
            ),
          ),
        if (items.isNotEmpty)
          SliverToBoxAdapter(
            child: Padding(
              padding: const EdgeInsets.fromLTRB(
                NoboSpace.gutter,
                NoboSpace.md,
                NoboSpace.gutter,
                0,
              ),
              child: Text(
                '${items.length} product${items.length == 1 ? '' : 's'}'
                '${needle.isEmpty ? '' : ' matching “${_query.trim()}”'} · '
                'auto-gen and landing-page switches are on each cover',
                style: NoboType.caption.copyWith(color: c.inkTertiary),
              ),
            ),
          ),
      ],
    );
  }
}

/// One catalog tile: cover, status, the two automation switches as state chips,
/// and the four per-item actions in one dense footer row.
class _ProductTile extends StatelessWidget {
  const _ProductTile({
    required this.project,
    required this.onOpen,
    required this.onMenu,
    required this.onGenerate,
    required this.onWhatsApp,
    required this.onToggleAuto,
    required this.onToggleLanding,
  });

  final ProjectSeed project;
  final VoidCallback onOpen;
  final VoidCallback onMenu;
  final VoidCallback onGenerate;
  final VoidCallback onWhatsApp;
  final VoidCallback onToggleAuto;
  final VoidCallback onToggleLanding;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final ProjectSeed p = project;
    final String status = p.status.trim().isEmpty ? 'active' : p.status.trim();
    final List<String> meta = <String>[
      if (p.price.trim().isNotEmpty && p.price.trim() != '—') p.price.trim(),
      if ((p.type ?? '').trim().isNotEmpty)
        p.type!.trim()
      else if ((p.address ?? '').trim().isNotEmpty)
        p.address!.trim(),
    ];

    return PwaCard(
      padding: EdgeInsets.zero,
      radius: NoboRadius.xl,
      onTap: onOpen,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Expanded(
            child: Stack(
              fit: StackFit.expand,
              children: <Widget>[
                ColoredBox(
                  color: c.surfaceSunken,
                  child: p.cover == null
                      ? _coverPlaceholder(c)
                      : _cover(p.cover!),
                ),
                Positioned(
                  top: 6,
                  left: 6,
                  right: 6,
                  child: Row(
                    children: <Widget>[
                      Flexible(child: _statusPill(c, status)),
                      const Spacer(),
                      _stateChip(
                        context,
                        icon: Icons.auto_awesome,
                        on: p.autoGenerate,
                        tone: c.credit,
                        onTap: onToggleAuto,
                        label: p.autoGenerate
                            ? 'Auto-gen daily: on'
                            : 'Auto-gen daily: off',
                      ),
                      const SizedBox(width: 4),
                      _stateChip(
                        context,
                        icon: Icons.grid_view_rounded,
                        on: p.onLandingPage,
                        tone: c.primary,
                        onTap: onToggleLanding,
                        label: p.onLandingPage
                            ? 'On landing page: shown'
                            : 'On landing page: hidden',
                      ),
                    ],
                  ),
                ),
              ],
            ),
          ),
          Padding(
            padding: const EdgeInsets.fromLTRB(
              NoboSpace.sm,
              NoboSpace.sm,
              NoboSpace.xs,
              NoboSpace.xs,
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              mainAxisSize: MainAxisSize.min,
              children: <Widget>[
                Text(
                  p.title,
                  style: NoboType.subtitle.copyWith(color: c.ink),
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                ),
                // Tags sit directly under the title, where the owner scans. They
                // were in the database and invisible in the app, which made the
                // catalogue look like it had no labels at all.
                if (p.tags.isNotEmpty) ...<Widget>[
                  const SizedBox(height: 3),
                  SizedBox(
                    height: 16,
                    child: ListView.separated(
                      scrollDirection: Axis.horizontal,
                      itemCount: p.tags.length,
                      separatorBuilder: (_, _) => const SizedBox(width: 3),
                      itemBuilder: (BuildContext _, int i) => Container(
                        padding: const EdgeInsets.symmetric(
                          horizontal: 5,
                          vertical: 1,
                        ),
                        decoration: BoxDecoration(
                          color: c.primaryWash,
                          borderRadius: NoboRadius.rXs,
                        ),
                        child: Text(
                          p.tags[i],
                          style: NoboType.micro.copyWith(
                            color: c.primary,
                            fontSize: 8.5,
                            letterSpacing: 0.2,
                          ),
                          maxLines: 1,
                        ),
                      ),
                    ),
                  ),
                ],
                if (meta.isNotEmpty) ...<Widget>[
                  const SizedBox(height: 1),
                  Text(
                    meta.join(' · '),
                    style: NoboType.caption.copyWith(color: c.inkSecondary),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                  ),
                ],
                const SizedBox(height: 2),
                Row(
                  children: <Widget>[
                    Expanded(
                      child: Text(
                        (p.description ?? '').trim().isEmpty
                            ? 'No description provided.'
                            : p.description!.trim(),
                        style: NoboType.caption.copyWith(color: c.inkTertiary),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                      ),
                    ),
                    _tileAction(
                      icon: Icons.auto_awesome,
                      tone: c.accent,
                      onTap: onGenerate,
                      tooltip: 'Generate creatives',
                    ),
                    _tileAction(
                      icon: Icons.chat_bubble_rounded,
                      tone: c.positive,
                      onTap: onWhatsApp,
                      tooltip: 'Share on WhatsApp',
                    ),
                    _tileAction(
                      icon: Icons.more_horiz_rounded,
                      tone: c.inkSecondary,
                      onTap: onMenu,
                      tooltip: 'Product actions',
                    ),
                  ],
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }

  Widget _coverPlaceholder(NoboColors c) {
    return Center(
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          Icon(Icons.apartment_rounded, size: 22, color: c.inkTertiary),
          const SizedBox(height: 2),
          Text(
            'No image',
            style: NoboType.micro.copyWith(color: c.inkTertiary),
          ),
        ],
      ),
    );
  }

  Widget _statusPill(NoboColors c, String status) {
    return Align(
      alignment: Alignment.centerLeft,
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 2),
        decoration: BoxDecoration(
          color: c.surface.withValues(alpha: 0.94),
          borderRadius: NoboRadius.rPill,
          border: Border.all(color: c.border),
        ),
        child: Text(
          status,
          style: NoboType.micro.copyWith(
            color: c.inkSecondary,
            letterSpacing: 0.2,
          ),
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
        ),
      ),
    );
  }

  /// The web card's two labelled switch rows, reduced to their state: filled and
  /// tinted when on, hollow and grey when off. Each is still a live toggle.
  Widget _stateChip(
    BuildContext context, {
    required IconData icon,
    required bool on,
    required Color tone,
    required VoidCallback onTap,
    required String label,
  }) {
    final NoboColors c = context.nobo;
    return Tooltip(
      message: label,
      child: Semantics(
        button: true,
        toggled: on,
        label: label,
        child: GestureDetector(
          onTap: onTap,
          behavior: HitTestBehavior.opaque,
          child: Container(
            width: 22,
            height: 22,
            decoration: BoxDecoration(
              color: on ? tone : c.surface.withValues(alpha: 0.9),
              shape: BoxShape.circle,
              border: Border.all(color: on ? tone : c.border),
            ),
            child: Icon(
              icon,
              size: 12,
              color: on ? c.onNavy : c.inkTertiary,
            ),
          ),
        ),
      ),
    );
  }

  Widget _tileAction({
    required IconData icon,
    required Color tone,
    required VoidCallback onTap,
    required String tooltip,
  }) {
    return Tooltip(
      message: tooltip,
      child: GestureDetector(
        onTap: onTap,
        behavior: HitTestBehavior.opaque,
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 3, vertical: 4),
          child: Icon(icon, size: 15, color: tone),
        ),
      ),
    );
  }

  Widget _cover(String source) {
    if (source.startsWith('assets/')) {
      return Image.asset(
        source,
        fit: BoxFit.cover,
        errorBuilder: (_, _, _) => const SizedBox.shrink(),
      );
    }
    return Image.network(
      source,
      fit: BoxFit.cover,
      errorBuilder: (_, _, _) => const SizedBox.shrink(),
      loadingBuilder: (BuildContext context, Widget child, ImageChunkEvent? p) {
        if (p == null) return child;
        return const ColoredBox(color: Color(0xFFF1F5F9));
      },
    );
  }
}

/// The web page's card-tap modal, as a sheet: cover, about, the product's facts,
/// and the same four actions the card offers.
class _ProductDetailsSheet extends StatelessWidget {
  const _ProductDetailsSheet({
    required this.project,
    required this.onEdit,
    required this.onDelete,
    required this.onGenerate,
    required this.onWhatsApp,
  });

  final ProjectSeed project;
  final VoidCallback onEdit;
  final VoidCallback onDelete;
  final VoidCallback onGenerate;
  final VoidCallback onWhatsApp;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final ProjectSeed p = project;
    final String description = (p.description ?? '').trim();

    return SingleChildScrollView(
      padding: EdgeInsets.fromLTRB(
        NoboSpace.gutter,
        NoboSpace.sm,
        NoboSpace.gutter,
        NoboSpace.lg + MediaQuery.viewInsetsOf(context).bottom,
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          NoboSheetHeader(
            title: p.title,
            subtitle: <String>[
              if ((p.type ?? '').trim().isNotEmpty) p.type!.trim(),
              if (p.status.trim().isNotEmpty) p.status.trim(),
            ].join(' · '),
            onClose: () => Navigator.of(context).pop(),
          ),
          if (p.cover != null) ...<Widget>[
            const SizedBox(height: NoboSpace.sm),
            GestureDetector(
              onTap: () => showImagePreviewModal(
                context: context,
                url: p.cover!,
                title: p.title,
              ),
              child: ClipRRect(
                borderRadius: NoboRadius.rMd,
                child: AspectRatio(
                  aspectRatio: 16 / 10,
                  child: ColoredBox(
                    color: c.surfaceSunken,
                    child: p.cover!.startsWith('assets/')
                        ? Image.asset(p.cover!, fit: BoxFit.cover)
                        : Image.network(p.cover!, fit: BoxFit.cover),
                  ),
                ),
              ),
            ),
          ],
          const SizedBox(height: NoboSpace.md),
          const NoboSectionHeader(
            title: 'About this Product',
            padding: EdgeInsets.zero,
          ),          const SizedBox(height: NoboSpace.xs),
          Text(
            description.isEmpty
                ? 'No specific details provided for this item.'
                : description,
            style: NoboType.body.copyWith(color: c.inkSecondary, height: 1.5),
          ),
          const SizedBox(height: NoboSpace.md),
          NoboCard(
            padding: const EdgeInsets.symmetric(
              horizontal: NoboSpace.md,
              vertical: NoboSpace.xs,
            ),
            child: Column(
              children: <Widget>[
                NoboMetaRow(
                  label: 'Location',
                  value: (p.address ?? '').trim().isEmpty
                      ? 'Not set'
                      : p.address!.trim(),
                  icon: Icons.place_outlined,
                ),
                NoboMetaRow(
                  label: 'Price',
                  value: p.price.trim().isEmpty ? 'Not set' : p.price.trim(),
                  icon: Icons.sell_outlined,
                ),
                NoboMetaRow(
                  label: 'Type',
                  value: (p.type ?? '').trim().isEmpty
                      ? 'Not set'
                      : p.type!.trim(),
                  icon: Icons.category_outlined,
                ),
                NoboMetaRow(
                  label: 'Auto-gen',
                  value: p.autoGenerate
                      ? 'Daily, on'
                      : 'Off — turn it on from the card',
                  icon: Icons.auto_awesome_outlined,
                ),
                NoboMetaRow(
                  label: 'Landing page',
                  value: p.onLandingPage ? 'Shown publicly' : 'Hidden',
                  icon: Icons.grid_view_outlined,
                ),
                NoboMetaRow(
                  label: 'Creatives',
                  value: '${p.assetCount} linked',
                  icon: Icons.photo_library_outlined,
                ),
              ],
            ),
          ),
          const SizedBox(height: NoboSpace.md),
          PwaPrimaryButton(
            label: 'Generate creatives',
            icon: Icons.auto_awesome,
            onPressed: onGenerate,
          ),
          const SizedBox(height: NoboSpace.sm),
          Row(
            children: <Widget>[
              Expanded(
                child: PwaPrimaryButton(
                  label: 'Share',
                  icon: Icons.chat_bubble_rounded,
                  dark: true,
                  onPressed: onWhatsApp,
                ),
              ),
              const SizedBox(width: NoboSpace.sm),
              Expanded(
                child: PwaPrimaryButton(
                  label: 'Edit',
                  icon: Icons.edit_outlined,
                  dark: true,
                  onPressed: onEdit,
                ),
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.sm),
          NoboButton(
            label: 'Delete product',
            icon: Icons.delete_outline_rounded,
            variant: NoboButtonVariant.danger,
            expand: true,
            onPressed: onDelete,
          ),
        ],
      ),
    );
  }
}
