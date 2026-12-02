import 'dart:async';

import 'package:cached_network_image/cached_network_image.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:url_launcher/url_launcher.dart';
import 'package:video_player/video_player.dart';

import '../../core/design/nobo_colors.dart';
import '../../core/design/nobo_metrics.dart';
import '../../core/design/nobo_type.dart';
import '../../core/providers.dart';
import '../../core/ui/adaptive.dart';
import '../../core/ui/controls.dart';
import '../../core/ui/feedback.dart';
import '../../core/ui/media.dart';
import '../../core/ui/surfaces.dart';
import '../../core/utils/format.dart';
import '../../data/repositories/auth_repository.dart';
import '../../data/workspace_source.dart';
import 'agent_attachments.dart';

/// Folder tag and byte size of one asset.
///
/// Both live in `assets.metadata`, which [AssetSeed] does not carry, so the
/// sheet reads them separately through
/// `WorkspaceRepository.assetFileMeta`.
typedef _AssetMeta = ({String? folder, int? sizeBytes});

/// The type filter. The web drawer also offers "Docs", but an [AssetSeed] can
/// only be a video or an image, so a Docs chip here could never match anything.
enum _FileKindFilter { all, video, image }

/// The web app's `FileManagerDrawer`, as a phone bottom sheet.
///
/// The drawer is a side panel because the web app is a desktop-sized canvas; a
/// phone has no such space, so the same library arrives as a sheet that covers
/// most of the screen — search, type and folder filters, per-file actions, and
/// the same "whose files are these" line in the header.
///
/// Returns the creative the owner picked when [pickMode] is true. It returns
/// `null` when the sheet was dismissed, and also when it was opened with
/// `pickMode: false`, where tapping a file previews it instead of choosing it.
Future<AgentAttachment?> showFileManagerSheet({
  required BuildContext context,
  bool pickMode = true,
}) {
  return showNoboSheet<AgentAttachment>(
    context: context,
    expand: true,
    builder: (BuildContext ctx) => _FileManagerSheet(pickMode: pickMode),
  );
}

class _FileManagerSheet extends ConsumerStatefulWidget {
  const _FileManagerSheet({required this.pickMode});

  final bool pickMode;

  @override
  ConsumerState<_FileManagerSheet> createState() => _FileManagerSheetState();
}

class _FileManagerSheetState extends ConsumerState<_FileManagerSheet> {
  final TextEditingController _search = TextEditingController();

  _FileKindFilter _kind = _FileKindFilter.all;

  /// `null` means every folder — the web drawer's "All folders" option.
  String? _folder;

  Map<String, _AssetMeta> _meta = const <String, _AssetMeta>{};

  /// Rows this session deleted, so the list updates before the refetch lands.
  final Set<String> _deleted = <String>{};

  /// Captions this session renamed, for the same reason.
  final Map<String, String> _renamed = <String, String>{};

  @override
  void initState() {
    super.initState();
    unawaited(_loadMeta());
  }

  @override
  void dispose() {
    _search.dispose();
    super.dispose();
  }

  /// Reads folder tags and file sizes.
  ///
  /// Enrichment, never a blocker: in demo mode there is no backend to ask, and
  /// offline the lookup simply fails. Either way the library still lists, and
  /// the folder filter appears only when folders genuinely exist.
  Future<void> _loadMeta() async {
    if (ref.read(demoModeProvider)) return;
    try {
      final Map<String, _AssetMeta> meta = await ref
          .read(workspaceRepositoryProvider)
          .assetFileMeta();
      if (!mounted) return;
      setState(() => _meta = meta);
    } catch (_) {
      // Folders and sizes are optional; the list itself is not.
    }
  }

  void _refresh() {
    ref.invalidate(assetsProvider);
    unawaited(_loadMeta());
  }

  void _clearFilters() {
    setState(() {
      _search.clear();
      _kind = _FileKindFilter.all;
      _folder = null;
    });
  }

  // -------------------------------------------------------------------------
  // Row labels
  // -------------------------------------------------------------------------

  _AssetMeta _metaOf(AssetSeed asset) =>
      _meta[asset.id] ?? (folder: null, sizeBytes: null);

  /// Web precedence: a renamed caption, then the stored caption, then the
  /// asset's own title.
  String _labelOf(AssetSeed asset) {
    final String? renamed = _renamed[asset.id]?.trim();
    if (renamed != null && renamed.isNotEmpty) return renamed;
    final String? caption = asset.caption?.trim();
    if (caption != null && caption.isNotEmpty) return caption;
    final String? title = asset.title?.trim();
    if (title != null && title.isNotEmpty) return title;
    return 'Untitled';
  }

  /// A URL the outside world can actually fetch.
  ///
  /// Bundled demo art (`assets/demo/…`) renders in the app but is not a public
  /// link, so it can never be attached to a message, copied or opened — those
  /// actions say so instead of handing the agent a path it cannot read.
  String? _publicUrl(String? url) {
    final String? value = url?.trim();
    if (value == null || value.isEmpty) return null;
    return value.startsWith('http') ? value : null;
  }

  String _metaLine(AssetSeed asset) {
    final _AssetMeta meta = _metaOf(asset);
    final List<String> parts = <String>[
      asset.isVideo ? 'Video' : 'Image',
      if (meta.folder != null) meta.folder!,
      dayLabel(asset.createdAt),
      if (meta.sizeBytes != null) _formatBytes(meta.sizeBytes!),
      if (asset.durationSeconds != null)
        shortDuration(Duration(seconds: asset.durationSeconds!)),
      if (asset.status.toLowerCase() != 'ready') _capitalise(asset.status),
    ];
    return parts.where((String p) => p.isNotEmpty).join(' · ');
  }

  String _countLabel(int shown, int total) {
    if (total == 0) return 'No files';
    if (shown == total) return total == 1 ? '1 file' : '$total files';
    return '$shown of $total files';
  }

  // -------------------------------------------------------------------------
  // Actions
  // -------------------------------------------------------------------------

  void _toast(String message) {
    final NoboColors c = context.nobo;
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(
        content: Text(
          message,
          style: NoboType.label.copyWith(color: c.onNavy),
        ),
        behavior: SnackBarBehavior.floating,
        backgroundColor: c.navy,
      ),
    );
  }

  /// Explains something this app genuinely cannot do, rather than faking it.
  Future<void> _explain({required String title, required String message}) async {
    await showNoboConfirm(
      context: context,
      title: title,
      message: message,
      confirmLabel: 'Got it',
      cancelLabel: 'Close',
    );
  }

  AgentAttachment? _attachmentFor(AssetSeed asset) {
    final String? url = _publicUrl(asset.playable ?? asset.preview);
    if (url == null) return null;
    final _AssetMeta meta = _metaOf(asset);
    final String kind = asset.isVideo ? 'Video' : 'Image';
    return AgentAttachment(
      kind: AgentAttachmentKind.asset,
      label: _labelOf(asset),
      subtitle: meta.folder == null ? kind : '$kind · ${meta.folder}',
      url: url,
      mimeType: asset.isVideo ? 'video' : 'image',
      sizeBytes: meta.sizeBytes,
    );
  }

  /// Tapping a row: pick it, or preview it when the sheet is browse-only.
  void _primary(AssetSeed asset) {
    if (!widget.pickMode) {
      unawaited(_preview(asset));
      return;
    }
    final AgentAttachment? attachment = _attachmentFor(asset);
    if (attachment == null) {
      unawaited(
        _explain(
          title: 'This file has no public link yet',
          message:
              '“${_labelOf(asset)}” has no URL that can be sent to the agent. '
              'Finished creatives get one as soon as rendering completes — '
              'until then it can be previewed but not attached.',
        ),
      );
      return;
    }
    Navigator.of(context).pop(attachment);
  }

  Future<void> _preview(AssetSeed asset) async {
    // A video previews from its playable URL. An image previews from its
    // poster, which may be bundled demo art rather than a public link.
    final String? poster = asset.preview?.trim();
    final String? url = asset.isVideo
        ? _publicUrl(asset.playable)
        : (poster != null && poster.isNotEmpty)
        ? poster
        : _publicUrl(asset.playable);

    if (url == null || url.isEmpty) {
      await _explain(
        title: asset.isVideo ? 'This video is not playable yet' : 'No preview',
        message: asset.isVideo
            ? '“${_labelOf(asset)}” has no playable URL yet. Rendering results '
                  'appear here once the Creative tab marks the file ready.'
            : '“${_labelOf(asset)}” has no preview image.',
      );
      return;
    }

    await showNoboSheet<void>(
      context: context,
      expand: true,
      builder: (BuildContext ctx) => _PreviewPanel(
        url: url,
        isVideo: asset.isVideo,
        title: _labelOf(asset),
        subtitle: _metaLine(asset),
      ),
    );
  }

  Future<void> _copy(AssetSeed asset) async {
    final String? url = _publicUrl(asset.playable ?? asset.preview);
    if (url == null) {
      await _explain(
        title: 'No link to copy',
        message:
            '“${_labelOf(asset)}” has no public URL yet, so there is nothing to '
            'paste into a campaign or a message.',
      );
      return;
    }
    await Clipboard.setData(ClipboardData(text: url));
    if (!mounted) return;
    _toast('Asset URL copied to clipboard');
  }

  Future<void> _open(AssetSeed asset) async {
    final String? url = _publicUrl(asset.playable ?? asset.preview);
    if (url == null) {
      await _explain(
        title: 'No link to open',
        message:
            '“${_labelOf(asset)}” has no public URL yet, so there is nothing for '
            'a browser to open.',
      );
      return;
    }
    bool opened = false;
    try {
      opened = await launchUrl(
        Uri.parse(url),
        mode: LaunchMode.externalApplication,
      );
    } catch (_) {
      opened = false;
    }
    if (!mounted || opened) return;
    _toast('No browser on this device could open that link.');
  }

  Future<void> _rename(AssetSeed asset) async {
    final String current = _labelOf(asset);
    final String? next = await showNoboSheet<String>(
      context: context,
      builder: (BuildContext ctx) => _RenameCaptionSheet(
        initial: current,
        isVideo: asset.isVideo,
      ),
    );
    if (next == null || !mounted) return;

    final String trimmed = next.trim();
    if (trimmed.isEmpty || trimmed == current) return;

    try {
      await ref
          .read(workspaceRepositoryProvider)
          .renameAssetCaption(asset.id, trimmed);
      if (!mounted) return;
      setState(() => _renamed[asset.id] = trimmed);
      ref.invalidate(assetsProvider);
      _toast('Caption updated');
    } catch (e) {
      if (!mounted) return;
      _toast(e is NoboFailure ? e.message : 'Could not rename this file');
    }
  }

  Future<void> _delete(AssetSeed asset) async {
    final String label = _labelOf(asset);
    final bool confirmed = await showNoboConfirm(
      context: context,
      title: 'Delete this file?',
      message:
          '“$label” will be removed from the library. The stored file itself is '
          'left untouched — this deletes the library row, as the web app does.',
      confirmLabel: 'Delete',
      destructive: true,
    );
    if (!confirmed || !mounted) return;

    try {
      await ref.read(workspaceRepositoryProvider).deleteAsset(asset.id);
      if (!mounted) return;
      setState(() => _deleted.add(asset.id));
      ref.invalidate(assetsProvider);
      _toast('Asset deleted');
    } catch (e) {
      if (!mounted) return;
      _toast(e is NoboFailure ? e.message : 'Could not delete asset');
    }
  }

  Future<void> _explainMove(AssetSeed asset) {
    return _explain(
      title: 'Folders are moved in the web app',
      message:
          'A file’s folder is one key inside its stored metadata, and this app '
          'only reads it. Moving “${_labelOf(asset)}” between folders is done in '
          'the web app’s Files drawer, where the whole metadata object is '
          'rewritten in one step.',
    );
  }

  Future<void> _explainNewFolder() {
    return _explain(
      title: 'Folders are made in the web app',
      message:
          'A folder here is a tag inside each file’s stored metadata, not a row '
          'of its own — so an empty folder has nothing to save. Create one in '
          'the web app’s Files drawer and file creatives into it there; it then '
          'appears above as a filter.',
    );
  }

  Future<void> _menu(AssetSeed asset) async {
    await showNoboActions(
      context: context,
      title: _labelOf(asset),
      actions: <NoboActionSheetItem>[
        if (widget.pickMode)
          NoboActionSheetItem(
            label: 'Use this asset',
            icon: Icons.add_circle_outline_rounded,
            onTap: () => _primary(asset),
          ),
        NoboActionSheetItem(
          label: 'Preview',
          icon: Icons.play_circle_outline_rounded,
          onTap: () => unawaited(_preview(asset)),
        ),
        NoboActionSheetItem(
          label: 'Copy link',
          icon: Icons.copy_rounded,
          onTap: () => unawaited(_copy(asset)),
        ),
        NoboActionSheetItem(
          label: 'Open in browser',
          icon: Icons.open_in_new_rounded,
          onTap: () => unawaited(_open(asset)),
        ),
        NoboActionSheetItem(
          label: 'Rename caption',
          icon: Icons.edit_outlined,
          subtitle: 'The name the agent sees',
          onTap: () => unawaited(_rename(asset)),
        ),
        NoboActionSheetItem(
          label: 'Move to folder',
          icon: Icons.drive_file_move_outlined,
          subtitle: 'In the web app',
          onTap: () => unawaited(_explainMove(asset)),
        ),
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
    final NoboColors c = context.nobo;
    final AsyncValue<List<AssetSeed>> async = ref.watch(assetsProvider);
    final List<AssetSeed> all = (async.value ?? const <AssetSeed>[])
        .where((AssetSeed a) => !_deleted.contains(a.id))
        .toList(growable: false);

    final Set<String> folderSet = <String>{
      for (final _AssetMeta meta in _meta.values)
        if (meta.folder != null && meta.folder!.isNotEmpty) meta.folder!,
    };
    final List<String> folders = folderSet.toList(growable: false)..sort();

    // A folder that no longer exists (renamed, deleted, refetch) must not keep
    // filtering the list invisibly.
    final String? activeFolder = folders.contains(_folder) ? _folder : null;

    final String needle = _search.text.trim().toLowerCase();
    final List<AssetSeed> shown = all.where((AssetSeed asset) {
      if (_kind == _FileKindFilter.video && !asset.isVideo) return false;
      if (_kind == _FileKindFilter.image && asset.isVideo) return false;
      final _AssetMeta meta = _metaOf(asset);
      if (activeFolder != null && (meta.folder ?? 'Unsorted') != activeFolder) {
        return false;
      }
      if (needle.isEmpty) return true;
      final String haystack =
          '${_labelOf(asset)} ${asset.title ?? ''} ${meta.folder ?? ''}'
              .toLowerCase();
      return haystack.contains(needle);
    }).toList(growable: false);

    final bool filtered =
        needle.isNotEmpty ||
        _kind != _FileKindFilter.all ||
        activeFolder != null;

    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: <Widget>[
        NoboSheetHeader(
          title: 'Files',
          subtitle:
              'Your account only · ${_countLabel(shown.length, all.length)}',
          onClose: () => Navigator.of(context).pop(),
          trailing: NoboIconButton(
            icon: Icons.refresh_rounded,
            onPressed: _refresh,
            tooltip: 'Refresh',
          ),
        ),
        Padding(
          padding: const EdgeInsets.fromLTRB(
            NoboSpace.gutter,
            0,
            NoboSpace.gutter,
            NoboSpace.md,
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: <Widget>[
              NoboTextField(
                controller: _search,
                hint: 'Search files…',
                prefixIcon: Icons.search_rounded,
                onChanged: (_) => setState(() {}),
              ),
              const SizedBox(height: NoboSpace.sm),
              NoboSegmented<_FileKindFilter>(
                segments: const <({_FileKindFilter value, String label})>[
                  (value: _FileKindFilter.all, label: 'All'),
                  (value: _FileKindFilter.video, label: 'Videos'),
                  (value: _FileKindFilter.image, label: 'Images'),
                ],
                selected: _kind,
                onChanged: (_FileKindFilter value) =>
                    setState(() => _kind = value),
              ),
              // Folders are data, not a fixed list, so the chips only appear
              // when the library actually has folders. "New folder" is always
              // offered and always honest about where folders are made.
              const SizedBox(height: NoboSpace.sm),
              SizedBox(
                height: 32,
                child: ListView(
                  scrollDirection: Axis.horizontal,
                  padding: EdgeInsets.zero,
                  children: <Widget>[
                    if (folders.isNotEmpty) ...<Widget>[
                      _FolderChip(
                        label: 'All folders',
                        selected: activeFolder == null,
                        onTap: () => setState(() => _folder = null),
                      ),
                      for (final String folder in folders) ...<Widget>[
                        const SizedBox(width: 6),
                        _FolderChip(
                          label: folder,
                          selected: activeFolder == folder,
                          onTap: () => setState(() => _folder = folder),
                        ),
                      ],
                      const SizedBox(width: NoboSpace.sm),
                    ],
                    _FolderChip(
                      label: 'New folder',
                      icon: Icons.create_new_folder_outlined,
                      selected: false,
                      onTap: () => unawaited(_explainNewFolder()),
                    ),
                  ],
                ),
              ),
            ],
          ),
        ),
        Divider(height: 1, color: c.hairline),
        Expanded(child: _body(context, async, shown, filtered: filtered)),
      ],
    );
  }

  /// Loading, error, empty and populated — and the case the web drawer also
  /// has to live with: stale rows on screen while a refresh has just failed.
  Widget _body(
    BuildContext context,
    AsyncValue<List<AssetSeed>> async,
    List<AssetSeed> shown, {
    required bool filtered,
  }) {
    if (async.isLoading && async.value == null) {
      return const NoboLoading(label: 'Loading media assets…');
    }
    final Object? error = async.hasError ? async.error : null;
    if (error != null && async.value == null) {
      return NoboErrorState(error: error, onRetry: _refresh);
    }

    final Widget content = shown.isEmpty
        ? _emptyState(filtered)
        : _list(context, shown);
    if (error == null) return content;

    // The list on screen is still the last good read; say the refresh failed
    // instead of replacing usable rows with an error page.
    return Column(
      children: <Widget>[
        Padding(
          padding: const EdgeInsets.fromLTRB(
            NoboSpace.gutter,
            NoboSpace.md,
            NoboSpace.gutter,
            0,
          ),
          child: NoboInlineError(message: mapError(error).message),
        ),
        Expanded(child: content),
      ],
    );
  }

  Widget _emptyState(bool filtered) {
    if (filtered) {
      return NoboEmptyState(
        title: 'Nothing matches those filters',
        message:
            'No file in this library matches the search, the type and the '
            'folder together. Clearing them shows everything again.',
        icon: Icons.filter_alt_off_outlined,
        actionLabel: 'Clear filters',
        onAction: _clearFilters,
        compact: true,
      );
    }
    return NoboEmptyState(
      title: 'No files yet',
      message:
          'Upload one from the Asset Library, or just tell Nobo what you need '
          'and it will make the creative and file it here.',
      icon: Icons.folder_open_rounded,
      actionLabel: 'Check again',
      onAction: _refresh,
      compact: true,
    );
  }

  Widget _list(BuildContext context, List<AssetSeed> shown) {
    return ListView.separated(
      padding: EdgeInsets.fromLTRB(
        NoboSpace.gutter,
        NoboSpace.md,
        NoboSpace.gutter,
        NoboSpace.xl + MediaQuery.viewInsetsOf(context).bottom,
      ),
      itemCount: shown.length,
      separatorBuilder: (_, _) => const SizedBox(height: NoboSpace.sm),
      itemBuilder: (BuildContext ctx, int i) {
        final AssetSeed asset = shown[i];
        return _AssetRow(
          preview: asset.preview,
          isVideo: asset.isVideo,
          durationSeconds: asset.durationSeconds,
          label: _labelOf(asset),
          meta: _metaLine(asset),
          pickMode: widget.pickMode,
          onTap: () => _primary(asset),
          onMenu: () => unawaited(_menu(asset)),
        );
      },
    );
  }
}

/// One library row: poster, kind, name, and the quiet single meta line.
class _AssetRow extends StatelessWidget {
  const _AssetRow({
    required this.preview,
    required this.isVideo,
    required this.durationSeconds,
    required this.label,
    required this.meta,
    required this.pickMode,
    required this.onTap,
    required this.onMenu,
  });

  final String? preview;
  final bool isVideo;
  final int? durationSeconds;
  final String label;
  final String meta;
  final bool pickMode;
  final VoidCallback onTap;
  final VoidCallback onMenu;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return NoboCard(
      padding: const EdgeInsets.all(NoboSpace.sm),
      radius: NoboRadius.md,
      onTap: onTap,
      child: Row(
        children: <Widget>[
          SizedBox(
            width: 78,
            child: NoboMediaTile(
              source: preview,
              isVideo: isVideo,
              durationSeconds: durationSeconds,
              aspectRatio: 4 / 3,
              radius: NoboRadius.sm,
              badge: _KindBadge(isVideo: isVideo),
            ),
          ),
          const SizedBox(width: NoboSpace.md),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              mainAxisSize: MainAxisSize.min,
              children: <Widget>[
                Text(
                  label,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: NoboType.bodyStrong.copyWith(color: c.ink),
                ),
                const SizedBox(height: 2),
                Text(
                  meta,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: NoboType.caption.copyWith(color: c.inkTertiary),
                ),
              ],
            ),
          ),
          if (pickMode)
            Padding(
              padding: const EdgeInsets.only(left: NoboSpace.xs),
              child: Icon(
                Icons.add_circle_outline_rounded,
                size: 20,
                color: c.primary,
              ),
            ),
          NoboIconButton(
            icon: Icons.more_horiz_rounded,
            onPressed: onMenu,
            tooltip: 'Actions for $label',
            size: 40,
          ),
        ],
      ),
    );
  }
}

/// Video / image tag on the poster, the web drawer's `type` badge.
class _KindBadge extends StatelessWidget {
  const _KindBadge({required this.isVideo});

  final bool isVideo;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 5, vertical: 2),
      decoration: BoxDecoration(
        color: Colors.black.withValues(alpha: 0.72),
        borderRadius: BorderRadius.circular(NoboRadius.xs),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          Icon(
            isVideo ? Icons.movie_outlined : Icons.image_outlined,
            size: 9,
            color: Colors.white,
          ),
          const SizedBox(width: 3),
          Text(
            isVideo ? 'Video' : 'Image',
            style: NoboType.micro.copyWith(
              color: Colors.white,
              fontSize: 8.5,
              letterSpacing: 0.4,
            ),
          ),
        ],
      ),
    );
  }
}

/// Folder filter pill. The web drawer uses a `<select>`; a phone reads a row of
/// chips faster, and they show that folders are data, not a fixed list.
class _FolderChip extends StatelessWidget {
  const _FolderChip({
    required this.label,
    required this.selected,
    required this.onTap,
    this.icon,
  });

  final String label;
  final bool selected;
  final VoidCallback onTap;
  final IconData? icon;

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
          padding: const EdgeInsets.symmetric(
            horizontal: NoboSpace.md,
            vertical: 6,
          ),
          decoration: BoxDecoration(
            color: selected ? c.primaryWash : c.surfaceSunken,
            borderRadius: NoboRadius.rPill,
            border: Border.all(
              color: selected
                  ? c.primary.withValues(alpha: 0.35)
                  : c.border,
            ),
          ),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              if (icon != null) ...<Widget>[
                Icon(icon, size: 13, color: c.accent),
                const SizedBox(width: 4),
              ],
              Text(
                label,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: NoboType.label.copyWith(
                  color: selected ? c.primary : c.inkSecondary,
                  fontSize: 12,
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// Full preview of one file — the web drawer's fullscreen preview modal.
class _PreviewPanel extends StatelessWidget {
  const _PreviewPanel({
    required this.url,
    required this.isVideo,
    required this.title,
    required this.subtitle,
  });

  final String url;
  final bool isVideo;
  final String title;
  final String subtitle;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final double height = MediaQuery.sizeOf(context).height * 0.52;

    return Padding(
      padding: EdgeInsets.fromLTRB(
        NoboSpace.gutter,
        0,
        NoboSpace.gutter,
        NoboSpace.lg + MediaQuery.viewInsetsOf(context).bottom,
      ),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  mainAxisSize: MainAxisSize.min,
                  children: <Widget>[
                    Text(
                      title,
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                      style: NoboType.subtitle.copyWith(color: c.ink),
                    ),
                    const SizedBox(height: 2),
                    Text(
                      subtitle,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: NoboType.caption.copyWith(color: c.inkTertiary),
                    ),
                  ],
                ),
              ),
              NoboIconButton(
                icon: Icons.close_rounded,
                onPressed: () => Navigator.of(context).pop(),
                tooltip: 'Close preview',
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.md),
          ClipRRect(
            borderRadius: NoboRadius.rMd,
            child: SizedBox(
              height: height,
              width: double.infinity,
              child: isVideo
                  ? _VideoPreview(url: url)
                  : _ImagePreview(url: url),
            ),
          ),
        ],
      ),
    );
  }
}

class _ImagePreview extends StatelessWidget {
  const _ImagePreview({required this.url});

  final String url;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    if (isBundledAsset(url)) {
      return ColoredBox(
        color: c.surfaceSunken,
        child: Image.asset(
          url.startsWith('asset:') ? url.substring(6) : url,
          fit: BoxFit.contain,
          errorBuilder: (_, _, _) => const _PreviewFallback(),
        ),
      );
    }
    return ColoredBox(
      color: c.surfaceSunken,
      child: InteractiveViewer(
        maxScale: 4,
        child: CachedNetworkImage(
          imageUrl: url,
          fit: BoxFit.contain,
          placeholder: (_, _) => const Center(child: NoboLoading()),
          errorWidget: (_, _, _) => const _PreviewFallback(),
        ),
      ),
    );
  }
}

class _PreviewFallback extends StatelessWidget {
  const _PreviewFallback();

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Center(
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          Icon(Icons.broken_image_outlined, size: 26, color: c.inkTertiary),
          const SizedBox(height: NoboSpace.sm),
          Text(
            'Preview unavailable',
            style: NoboType.caption.copyWith(color: c.inkSecondary),
          ),
        ],
      ),
    );
  }
}

/// Plays the video with the platform's own decoder, the same way the media
/// viewer does, so a long clip never stalls the sheet.
class _VideoPreview extends StatefulWidget {
  const _VideoPreview({required this.url});

  final String url;

  @override
  State<_VideoPreview> createState() => _VideoPreviewState();
}

class _VideoPreviewState extends State<_VideoPreview> {
  VideoPlayerController? _controller;
  bool _failed = false;

  @override
  void initState() {
    super.initState();
    unawaited(_start());
  }

  Future<void> _start() async {
    try {
      final VideoPlayerController controller = VideoPlayerController.networkUrl(
        Uri.parse(widget.url),
      );
      await controller.initialize();
      await controller.setLooping(true);
      await controller.play();
      if (!mounted) {
        await controller.dispose();
        return;
      }
      setState(() => _controller = controller);
    } catch (_) {
      if (mounted) setState(() => _failed = true);
    }
  }

  @override
  void dispose() {
    final VideoPlayerController? controller = _controller;
    if (controller != null) unawaited(controller.dispose());
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;

    if (_failed) {
      return ColoredBox(
        color: c.surfaceSunken,
        child: Center(
          child: Padding(
            padding: const EdgeInsets.all(NoboSpace.xl),
            child: Text(
              'This video could not be played here. Copy the link from the '
              'file’s menu and open it in a browser.',
              textAlign: TextAlign.center,
              style: NoboType.caption.copyWith(color: c.inkSecondary),
            ),
          ),
        ),
      );
    }

    final VideoPlayerController? controller = _controller;
    if (controller == null) {
      return const ColoredBox(
        color: Colors.black,
        child: Center(child: NoboLoading(label: 'Loading video…')),
      );
    }

    final double ratio = controller.value.aspectRatio <= 0
        ? 16 / 9
        : controller.value.aspectRatio;

    return GestureDetector(
      behavior: HitTestBehavior.opaque,
      onTap: () {
        if (controller.value.isPlaying) {
          unawaited(controller.pause());
        } else {
          unawaited(controller.play());
        }
        setState(() {});
      },
      child: ColoredBox(
        color: Colors.black,
        child: Stack(
          alignment: Alignment.center,
          children: <Widget>[
            AspectRatio(
              aspectRatio: ratio,
              child: VideoPlayer(controller),
            ),
            if (!controller.value.isPlaying)
              Icon(
                Icons.play_circle_fill_rounded,
                size: 48,
                color: Colors.white.withValues(alpha: 0.92),
              ),
          ],
        ),
      ),
    );
  }
}

/// Caption editor.
///
/// The web drawer imports an edit icon but never wires it up; the caption is
/// the one label the agent quotes back, so the native port finishes the job
/// through the repository instead of leaving it dead.
class _RenameCaptionSheet extends StatefulWidget {
  const _RenameCaptionSheet({required this.initial, required this.isVideo});

  final String initial;
  final bool isVideo;

  @override
  State<_RenameCaptionSheet> createState() => _RenameCaptionSheetState();
}

class _RenameCaptionSheetState extends State<_RenameCaptionSheet> {
  late final TextEditingController _caption = TextEditingController(
    text: widget.initial,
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
        _error = 'A file needs a caption — it is the name the agent reads.';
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
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Text(
            'Rename caption',
            style: NoboType.subtitle.copyWith(color: c.ink),
          ),
          const SizedBox(height: NoboSpace.xs),
          Text(
            widget.isVideo
                ? 'This is the name the agent and every picker show for this '
                      'video.'
                : 'This is the name the agent and every picker show for this '
                      'image.',
            style: NoboType.caption.copyWith(
              color: c.inkSecondary,
              height: 1.45,
            ),
          ),
          const SizedBox(height: NoboSpace.base),
          NoboTextField(
            controller: _caption,
            label: 'Caption',
            hint: 'e.g. Sector 82 — walkthrough reel',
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
                  onPressed: () => Navigator.of(context).pop(),
                  expand: true,
                ),
              ),
              const SizedBox(width: NoboSpace.sm),
              Expanded(
                child: NoboButton(
                  label: 'Save caption',
                  onPressed: _save,
                  expand: true,
                ),
              ),
            ],
          ),
        ],
      ),
    );
  }
}

/// `2.4 MB`, `860 KB`, `12 B`.
String _formatBytes(int bytes) {
  if (bytes <= 0) return '';
  if (bytes < 1024) return '$bytes B';
  const List<String> units = <String>['KB', 'MB', 'GB', 'TB'];
  double value = bytes / 1024;
  int unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  final String digits = value >= 10
      ? value.toStringAsFixed(0)
      : value.toStringAsFixed(1);
  return '$digits ${units[unit]}';
}

/// `Rendering`, from the backend's lowercase status.
String _capitalise(String raw) {
  final String value = raw.trim();
  if (value.isEmpty) return '';
  return value[0].toUpperCase() + value.substring(1);
}
