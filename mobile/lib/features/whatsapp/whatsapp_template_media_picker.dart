import 'dart:async';
import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:image_picker/image_picker.dart';

import '../../core/design/nobo_colors.dart';
import '../../core/design/nobo_metrics.dart';
import '../../core/design/nobo_type.dart';
import '../../core/providers.dart';
import '../../core/ui/adaptive.dart';
import '../../core/ui/controls.dart';
import '../../core/ui/feedback.dart';
import '../../core/ui/media.dart';
import '../../core/ui/surfaces.dart';
import '../../core/utils/json.dart';
import '../../data/remote/nobo_http.dart';
import '../../data/repositories/nobo_failure.dart';
import '../../data/workspace_source.dart';
import '../shared/selects.dart';

/// `components/WhatsAppTemplateMediaPicker.tsx` — header media for a template.
///
/// A Meta template with an `IMAGE`, `VIDEO` or `DOCUMENT` header cannot be sent
/// without that media, so the web page puts this picker directly under the
/// template selector: a strip of the account's own creatives, an upload
/// affordance, and a full library browser with a product filter.
///
/// The library is [assetsProvider] — the same creative list the Assets tab
/// shows — because the web component reads `/api/assets` too. Uploads go through
/// the same `/api/upload/sign` presigned-URL flow the web file manager uses, so a
/// header image uploaded here and one uploaded in the browser land in the same
/// bucket. Nothing is added to the asset table: as on the web, the header media
/// is referenced by URL when the template is sent.
class WhatsAppTemplateMediaPicker extends ConsumerStatefulWidget {
  const WhatsAppTemplateMediaPicker({
    required this.headerType,
    required this.mediaUrl,
    required this.onMediaSelect,
    this.inlineLimit = 12,
    super.key,
  });

  /// `IMAGE`, `VIDEO` or `DOCUMENT`, as Meta reports the template's header.
  final String headerType;

  /// The URL currently chosen for the header, or an empty string.
  final String mediaUrl;

  /// Called with the chosen public URL, or with an empty string to clear.
  final ValueChanged<String> onMediaSelect;

  /// How many creatives the inline strip shows before "browse all".
  final int inlineLimit;

  @override
  ConsumerState<WhatsAppTemplateMediaPicker> createState() =>
      _WhatsAppTemplateMediaPickerState();
}

enum _PickerTab { library, upload }

class _WhatsAppTemplateMediaPickerState
    extends ConsumerState<WhatsAppTemplateMediaPicker> {
  final ImagePicker _picker = ImagePicker();
  _PickerTab _tab = _PickerTab.library;
  bool _uploading = false;

  String get _format => widget.headerType.toUpperCase();

  String get _label => switch (_format) {
    'IMAGE' => 'Image',
    'VIDEO' => 'Video',
    'DOCUMENT' => 'PDF document',
    _ => 'Media',
  };

  IconData get _icon => switch (_format) {
    'IMAGE' => Icons.image_outlined,
    'VIDEO' => Icons.videocam_outlined,
    _ => Icons.description_outlined,
  };

  bool _accepts(AssetSeed asset) {
    if (asset.status.toLowerCase() == 'failed') return false;
    final String url = (asset.playable ?? asset.preview ?? '').toLowerCase();
    switch (_format) {
      case 'IMAGE':
        return !asset.isVideo;
      case 'VIDEO':
        return asset.isVideo;
      case 'DOCUMENT':
        return url.endsWith('.pdf');
      default:
        return false;
    }
  }

  String _urlOf(AssetSeed asset) => asset.playable ?? asset.preview ?? '';

  void _snack(String message) {
    final ScaffoldMessengerState? messenger = ScaffoldMessenger.maybeOf(context);
    messenger?.showSnackBar(SnackBar(content: Text(message)));
  }

  Future<void> _upload() async {
    if (_format == 'DOCUMENT') {
      _snack(
        'Documents are picked from your creative library: the phone picker '
        'only uploads images and videos.',
      );
      return;
    }

    setState(() => _uploading = true);
    try {
      final XFile? file = _format == 'VIDEO'
          ? await _picker.pickVideo(source: ImageSource.gallery)
          : await _picker.pickImage(
              source: ImageSource.gallery,
              imageQuality: 88,
              maxWidth: 2200,
            );
      if (file == null) {
        if (mounted) setState(() => _uploading = false);
        return;
      }

      final Uint8List bytes = await file.readAsBytes();
      final String mime = file.mimeType ??
          (_format == 'VIDEO' ? 'video/mp4' : 'image/jpeg');
      final NoboHttp http = ref.read(noboHttpProvider);

      final Map<String, dynamic> signed = await http.postJson(
        '/api/upload/sign',
        <String, dynamic>{
          'fileName': file.name,
          'fileType': mime,
          'folder': 'whatsapp_headers',
        },
      );
      final String? signedUrl = jStr(signed['signedUrl']);
      final String? publicUrl = jStr(signed['publicUrl']);
      if (signedUrl == null || publicUrl == null) {
        throw const NoboFailure(
          NoboFailureKind.server,
          'The upload could not be signed, so nothing was stored.',
        );
      }
      await http.putBytes(signedUrl, bytes, contentType: mime);

      if (!mounted) return;
      widget.onMediaSelect(publicUrl);
      setState(() {
        _uploading = false;
        _tab = _PickerTab.library;
      });
      _snack('Header $_label uploaded and selected.');
    } catch (e) {
      if (!mounted) return;
      setState(() => _uploading = false);
      _snack(
        e is NoboFailure ? e.message : 'That file could not be uploaded.',
      );
    }
  }

  Future<void> _browseAll(List<AssetSeed> assets) async {
    final String? picked = await showNoboSheet<String>(
      context: context,
      builder: (BuildContext ctx) => _CreativeBrowser(
        assets: assets,
        format: _format,
        label: _label,
        selectedUrl: widget.mediaUrl,
      ),
    );
    if (picked == null || picked.isEmpty) return;
    widget.onMediaSelect(picked);
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    if (!<String>['IMAGE', 'VIDEO', 'DOCUMENT'].contains(_format)) {
      return const SizedBox.shrink();
    }

    final AsyncValue<List<AssetSeed>> async = ref.watch(assetsProvider);
    final List<AssetSeed> accepted = (async.value ?? const <AssetSeed>[])
        .where(_accepts)
        .toList(growable: false);

    return NoboCard(
      color: c.positiveWash,
      border: false,
      padding: const EdgeInsets.all(NoboSpace.md),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          Row(
            children: <Widget>[
              Icon(_icon, size: 16, color: c.positive),
              const SizedBox(width: NoboSpace.sm),
              Expanded(
                child: Text(
                  'TEMPLATE HEADER ${_label.toUpperCase()} REQUIRED',
                  style: NoboType.micro.copyWith(
                    color: c.ink,
                    fontWeight: FontWeight.w700,
                  ),
                ),
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.sm),
          NoboSegmented<_PickerTab>(
            selected: _tab,
            onChanged: (_PickerTab value) => setState(() => _tab = value),
            segments: const <({_PickerTab value, String label})>[
              (value: _PickerTab.library, label: 'Library'),
              (value: _PickerTab.upload, label: 'Upload'),
            ],
          ),
          const SizedBox(height: NoboSpace.md),
          if (_tab == _PickerTab.library)
            _library(c, async, accepted)
          else
            _uploadPanel(c),
          if (widget.mediaUrl.trim().isNotEmpty) ...<Widget>[
            const SizedBox(height: NoboSpace.sm),
            _selectedRow(c),
          ],
        ],
      ),
    );
  }

  Widget _library(
    NoboColors c,
    AsyncValue<List<AssetSeed>> async,
    List<AssetSeed> accepted,
  ) {
    if (async.isLoading) {
      return const SizedBox(
        height: 90,
        child: Center(child: NoboLoading(label: 'Loading creatives…')),
      );
    }
    if (async.hasError && accepted.isEmpty) {
      return WebSectionError(
        error: async.error!,
        title: 'Your creatives could not be loaded',
        onRetry: () => ref.invalidate(assetsProvider),
      );
    }

    final List<AssetSeed> shown = accepted
        .take(widget.inlineLimit)
        .toList(growable: false);

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      mainAxisSize: MainAxisSize.min,
      children: <Widget>[
        Row(
          children: <Widget>[
            Expanded(
              child: Text(
                accepted.isEmpty
                    ? 'No ${_label.toLowerCase()} creatives yet'
                    : 'Showing ${shown.length} of ${accepted.length} creatives',
                style: NoboType.caption.copyWith(
                  color: c.inkSecondary,
                  fontWeight: FontWeight.w600,
                ),
              ),
            ),
            if (accepted.isNotEmpty)
              NoboButton(
                label: 'Browse all',
                variant: NoboButtonVariant.ghost,
                size: NoboButtonSize.small,
                icon: Icons.grid_view_rounded,
                onPressed: () => unawaited(_browseAll(accepted)),
              ),
          ],
        ),
        const SizedBox(height: NoboSpace.sm),
        if (shown.isEmpty)
          NoboEmptyState(
            compact: true,
            icon: _icon,
            title: 'No ${_label.toLowerCase()} to choose from',
            message:
                'Upload one on the Upload tab, or add creatives in the Assets '
                'tab and come back.',
            actionLabel: 'Upload ${_label.toLowerCase()}',
            onAction: () => setState(() => _tab = _PickerTab.upload),
          )
        else
          GridView.count(
            crossAxisCount: 4,
            shrinkWrap: true,
            physics: const NeverScrollableScrollPhysics(),
            mainAxisSpacing: NoboSpace.sm,
            crossAxisSpacing: NoboSpace.sm,
            children: <Widget>[
              for (final AssetSeed asset in shown) _tile(c, asset),
            ],
          ),
      ],
    );
  }

  Widget _tile(NoboColors c, AssetSeed asset) {
    final String url = _urlOf(asset);
    final bool selected = url.isNotEmpty && url == widget.mediaUrl;

    if (_format == 'DOCUMENT') {
      return NoboCard(
        padding: const EdgeInsets.all(NoboSpace.sm),
        radius: NoboRadius.sm,
        onTap: url.isEmpty ? null : () => widget.onMediaSelect(url),
        child: Column(
          mainAxisAlignment: MainAxisAlignment.center,
          children: <Widget>[
            Icon(Icons.picture_as_pdf_outlined, size: 20, color: c.danger),
            const SizedBox(height: 4),
            Text(
              asset.title ?? 'PDF',
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: NoboType.caption.copyWith(
                color: c.inkSecondary,
                fontSize: 9.5,
              ),
            ),
          ],
        ),
      );
    }

    return NoboMediaTile(
      source: url.isEmpty ? null : url,
      isVideo: _format == 'VIDEO',
      aspectRatio: 1,
      radius: NoboRadius.sm,
      onTap: url.isEmpty ? null : () => widget.onMediaSelect(url),
      badge: selected
          ? Container(
              padding: const EdgeInsets.all(2),
              decoration: const BoxDecoration(
                color: NoboBrand.emerald500,
                shape: BoxShape.circle,
              ),
              child: const Icon(
                Icons.check_rounded,
                size: 11,
                color: Colors.white,
              ),
            )
          : null,
    );
  }

  Widget _uploadPanel(NoboColors c) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      mainAxisSize: MainAxisSize.min,
      children: <Widget>[
        Text(
          'UPLOAD A CUSTOM ${_label.toUpperCase()}',
          style: NoboType.micro.copyWith(color: c.inkTertiary),
        ),
        const SizedBox(height: NoboSpace.sm),
        NoboButton(
          label: _format == 'DOCUMENT'
              ? 'Pick a PDF from the library'
              : 'Choose ${_label.toLowerCase()} from gallery',
          icon: _format == 'DOCUMENT'
              ? Icons.library_books_outlined
              : Icons.upload_rounded,
          variant: NoboButtonVariant.tonal,
          loading: _uploading,
          onPressed: _uploading
              ? null
              : () {
                  if (_format == 'DOCUMENT') {
                    setState(() => _tab = _PickerTab.library);
                    return;
                  }
                  unawaited(_upload());
                },
        ),
        if (_uploading) ...<Widget>[
          const SizedBox(height: NoboSpace.sm),
          Text(
            'Uploading $_label…',
            style: NoboType.caption.copyWith(
              color: c.positive,
              fontWeight: FontWeight.w600,
            ),
          ),
        ],
        const SizedBox(height: NoboSpace.sm),
        Text(
          'Uploads are stored under whatsapp_headers and used as this '
          'template’s header media.',
          style: NoboType.caption.copyWith(color: c.inkTertiary),
        ),
      ],
    );
  }

  Widget _selectedRow(NoboColors c) {
    return Row(
      children: <Widget>[
        Icon(Icons.check_circle_rounded, size: 15, color: c.positive),
        const SizedBox(width: NoboSpace.sm),
        Expanded(
          child: Text(
            'Selected: ${widget.mediaUrl}',
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: NoboType.caption.copyWith(
              color: c.ink,
              fontWeight: FontWeight.w600,
            ),
          ),
        ),
        NoboButton(
          label: 'Clear',
          variant: NoboButtonVariant.ghost,
          size: NoboButtonSize.small,
          onPressed: () => widget.onMediaSelect(''),
        ),
      ],
    );
  }
}

/// The full library browser: search, a product filter and a grid.
///
/// The web component opens the same thing in a modal because a strip of twelve
/// creatives cannot cover an account with hundreds; on a phone that modal is a
/// sheet, and the product filter is a [SearchableSelect] over the project list
/// rather than a native `<select>`.
class _CreativeBrowser extends ConsumerStatefulWidget {
  const _CreativeBrowser({
    required this.assets,
    required this.format,
    required this.label,
    required this.selectedUrl,
  });

  final List<AssetSeed> assets;
  final String format;
  final String label;
  final String selectedUrl;

  @override
  ConsumerState<_CreativeBrowser> createState() => _CreativeBrowserState();
}

class _CreativeBrowserState extends ConsumerState<_CreativeBrowser> {
  final TextEditingController _search = TextEditingController();
  String? _projectId;

  @override
  void dispose() {
    _search.dispose();
    super.dispose();
  }

  bool _matches(AssetSeed asset) {
    if (_projectId != null && asset.projectId != _projectId) return false;
    final String query = _search.text.trim().toLowerCase();
    if (query.isEmpty) return true;
    final String haystack = <String?>[
      asset.title,
      asset.caption,
      _url(asset),
    ].whereType<String>().join(' ').toLowerCase();
    return haystack.contains(query);
  }

  String _url(AssetSeed asset) => asset.playable ?? asset.preview ?? '';

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final List<AssetSeed> filtered = widget.assets
        .where(_matches)
        .toList(growable: false);
    final List<SelectOption<String>> projectOptions =
        <SelectOption<String>>[
          const SelectOption<String>(
            value: '',
            label: 'All products / projects',
          ),
          for (final ProjectSeed project
              in ref.watch(projectsProvider).value ?? const <ProjectSeed>[])
            SelectOption<String>(value: project.id, label: project.title),
        ];

    return SizedBox(
      height: MediaQuery.sizeOf(context).height * 0.86,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: <Widget>[
          NoboSheetHeader(
            title: 'Creative media library',
            subtitle:
                'Pick the ${widget.label.toLowerCase()} this template’s header '
                'sends',
            onClose: () => Navigator.of(context).pop(),
          ),
          Padding(
            padding: const EdgeInsets.fromLTRB(
              NoboSpace.gutter,
              0,
              NoboSpace.gutter,
              NoboSpace.md,
            ),
            child: Column(
              children: <Widget>[
                NoboTextField(
                  controller: _search,
                  hint: 'Search caption, title or project…',
                  prefixIcon: Icons.search_rounded,
                  onChanged: (_) => setState(() {}),
                ),
                const SizedBox(height: NoboSpace.sm),
                SearchableSelect<String>(
                  options: projectOptions,
                  value: _projectId ?? '',
                  hint: 'All products / projects',
                  onChanged: (String? value) => setState(
                    () => _projectId = (value ?? '').isEmpty ? null : value,
                  ),
                ),
              ],
            ),
          ),
          Expanded(
            child: filtered.isEmpty
                ? Padding(
                    padding: const EdgeInsets.all(NoboSpace.gutter),
                    child: NoboEmptyState(
                      icon: Icons.search_off_rounded,
                      title: 'No creatives found',
                      message:
                          'No ${widget.label.toLowerCase()} assets match this '
                          'search or product filter.',
                      actionLabel: 'Reset filters',
                      onAction: () => setState(() {
                        _search.clear();
                        _projectId = null;
                      }),
                    ),
                  )
                : GridView.builder(
                    padding: const EdgeInsets.fromLTRB(
                      NoboSpace.gutter,
                      0,
                      NoboSpace.gutter,
                      NoboSpace.xl,
                    ),
                    gridDelegate:
                        const SliverGridDelegateWithFixedCrossAxisCount(
                          crossAxisCount: 3,
                          mainAxisSpacing: NoboSpace.sm,
                          crossAxisSpacing: NoboSpace.sm,
                        ),
                    itemCount: filtered.length,
                    itemBuilder: (BuildContext context, int index) {
                      final AssetSeed asset = filtered[index];
                      final String url = _url(asset);
                      final bool selected = url.isNotEmpty &&
                          url == widget.selectedUrl;
                      return NoboMediaTile(
                        source: url.isEmpty ? null : url,
                        isVideo: widget.format == 'VIDEO',
                        aspectRatio: 1,
                        radius: NoboRadius.sm,
                        onTap: url.isEmpty
                            ? null
                            : () => Navigator.of(context).pop(url),
                        badge: selected
                            ? Container(
                                padding: const EdgeInsets.all(2),
                                decoration: const BoxDecoration(
                                  color: NoboBrand.emerald500,
                                  shape: BoxShape.circle,
                                ),
                                child: const Icon(
                                  Icons.check_rounded,
                                  size: 11,
                                  color: Colors.white,
                                ),
                              )
                            : null,
                      );
                    },
                  ),
          ),
          Padding(
            padding: const EdgeInsets.all(NoboSpace.gutter),
            child: Row(
              children: <Widget>[
                Expanded(
                  child: Text(
                    'Found ${filtered.length} matching creatives',
                    style: NoboType.caption.copyWith(color: c.inkSecondary),
                  ),
                ),
                NoboButton(
                  label: 'Close library',
                  variant: NoboButtonVariant.outline,
                  size: NoboButtonSize.small,
                  onPressed: () => Navigator.of(context).pop(),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}
