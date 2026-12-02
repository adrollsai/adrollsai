import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:url_launcher/url_launcher.dart';

import '../../core/config/nobo_env.dart';
import '../../core/design/nobo_colors.dart';
import '../../core/design/nobo_metrics.dart';
import '../../core/design/nobo_type.dart';
import '../../core/providers.dart';
import '../../core/ui/adaptive.dart';
import '../../core/ui/controls.dart';
import '../../core/ui/feedback.dart';
import '../../core/ui/media.dart';
import '../../core/ui/surfaces.dart';
import '../../data/repositories/auth_repository.dart';
import '../pwa/agent_attachments.dart';
import '../shared/media_widgets.dart';
import '../shared/selects.dart';
import 'asset_file_actions.dart';
import 'asset_library_data.dart';
import 'asset_library_models.dart';

/// Opens the web app's AI video editor for one asset.
///
/// The editor is a Remotion timeline with its own route tree; it has not been
/// ported, and faking a subtitle editor would be worse than saying where it
/// lives. The app opens the real one in the browser instead.
Future<void> openVideoEditor(BuildContext context, LibraryAsset asset) async {
  final String path = '/dashboard/video-editor/${asset.id}';
  bool opened = false;
  try {
    opened = await launchUrl(
      Uri.parse('${NoboEnv.apiBaseUrl}$path'),
      mode: LaunchMode.externalApplication,
    );
  } catch (_) {
    opened = false;
  }
  if (!context.mounted || opened) return;
  ScaffoldMessenger.maybeOf(context)?.showSnackBar(
    const SnackBar(
      content: Text('No browser on this device could open the video editor.'),
    ),
  );
}

/// The web page's "Share Asset" modal, as a phone sheet.
///
/// Same sections in the same order: the asset, the publish row, the manual
/// share, the video editor, the download, then the product link, the
/// copywriting instruction, the caption and the AI ad copy. The two-column
/// desktop layout becomes one column, which is what the web app does at its own
/// `sm` breakpoint too.
Future<void> showAssetShareSheet({
  required BuildContext context,
  required LibraryAsset asset,
}) {
  return showNoboSheet<void>(
    context: context,
    expand: true,
    builder: (BuildContext ctx) => _ShareSheet(asset: asset),
  );
}

class _ShareSheet extends ConsumerStatefulWidget {
  const _ShareSheet({required this.asset});

  final LibraryAsset asset;

  @override
  ConsumerState<_ShareSheet> createState() => _ShareSheetState();
}

class _ShareSheetState extends ConsumerState<_ShareSheet> {
  late final TextEditingController _caption = TextEditingController(
    text: widget.asset.caption ?? '',
  );
  late final TextEditingController _headline = TextEditingController(
    text: widget.asset.copy.headline ?? '',
  );
  late final TextEditingController _primaryText = TextEditingController(
    text: widget.asset.copy.primaryText ?? '',
  );
  late final TextEditingController _instructions = TextEditingController(
    text: widget.asset.copy.customInstructions ?? '',
  );

  late String? _projectId = widget.asset.projectId;

  bool _busy = false;
  bool _generating = false;
  bool _saving = false;
  String? _error;

  @override
  void dispose() {
    _caption.dispose();
    _headline.dispose();
    _primaryText.dispose();
    _instructions.dispose();
    super.dispose();
  }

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

  AssetCopy get _copy => AssetCopy(
    headline: _headline.text,
    primaryText: _primaryText.text,
    customInstructions: _instructions.text,
  );

  Future<void> _publish(SocialChannel channel) async {
    final String? url = widget.asset.shareableUrl;
    if (url == null) {
      _toast('This asset has no public link yet, so it cannot be published.');
      return;
    }
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final String message = await ref
          .read(assetLibraryApiProvider)
          .publish(
            asset: widget.asset,
            caption: _caption.text.trim().isEmpty
                ? 'Created with Nobogent AI ✨'
                : _caption.text.trim(),
            channel: channel,
          );
      if (!mounted) return;
      ref.invalidate(assetLibraryProvider);
      _toast(message);
      Navigator.of(context).pop();
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _busy = false;
        _error = mapError(e).message;
      });
    }
  }

  /// Hands the file to the phone's own share sheet, falling back to the link.
  ///
  /// The web app does exactly this: fetch the bytes, share the file where the
  /// platform allows it, and hand over a link when it does not.
  Future<void> _shareFile({required bool whatsApp}) async {
    final String? url = widget.asset.shareableUrl;
    if (url == null) {
      _toast(
        'This asset has no public link yet, so there is nothing to share.',
      );
      return;
    }

    setState(() {
      _busy = true;
      _error = null;
    });

    final String? notice = whatsApp
        ? await shareToWhatsApp(asset: widget.asset, caption: _caption.text)
        : await shareAssetFile(asset: widget.asset, caption: _caption.text);

    if (!mounted) return;
    setState(() => _busy = false);
    if (notice != null) _toast(notice);
  }

  Future<void> _generate() async {
    setState(() {
      _generating = true;
      _error = null;
    });
    try {
      final ({String? caption, AssetCopy copy}) generated = await ref
          .read(assetLibraryApiProvider)
          .generateCaptions(
            asset: widget.asset,
            instructions: _instructions.text,
          );
      if (!mounted) return;
      setState(() {
        _generating = false;
        if (generated.caption != null) _caption.text = generated.caption!;
        if (generated.copy.headline != null) {
          _headline.text = generated.copy.headline!;
        }
        if (generated.copy.primaryText != null) {
          _primaryText.text = generated.copy.primaryText!;
        }
      });
      _toast('AI captions ready — review them, then save.');
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _generating = false;
        _error = mapError(e).message;
      });
    }
  }

  Future<void> _save() async {
    setState(() {
      _saving = true;
      _error = null;
    });
    try {
      await ref
          .read(assetLibraryApiProvider)
          .saveCopy(
            assetId: widget.asset.id,
            caption: _caption.text,
            copy: _copy,
          );
      if (!mounted) return;
      setState(() => _saving = false);
      ref.invalidate(assetLibraryProvider);
      _toast('Ad copy and caption saved.');
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _saving = false;
        _error = mapError(e).message;
      });
    }
  }

  Future<void> _linkProduct(String? productId) async {
    setState(() {
      _projectId = productId;
      _error = null;
    });
    try {
      await ref
          .read(assetLibraryApiProvider)
          .linkProject(assetId: widget.asset.id, projectId: productId);
      if (!mounted) return;
      ref.invalidate(assetLibraryProvider);
      _toast('Product link saved.');
    } catch (e) {
      if (!mounted) return;
      setState(() => _error = mapError(e).message);
    }
  }

  Future<void> _copyText(String value, String what) async {
    final String text = value.trim();
    if (text.isEmpty) {
      _toast('There is no $what to copy yet.');
      return;
    }
    await Clipboard.setData(ClipboardData(text: text));
    if (!mounted) return;
    _toast('${what[0].toUpperCase()}${what.substring(1)} copied.');
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final bool owner = _isOwner();

    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: <Widget>[
        NoboSheetHeader(
          title: 'Share asset',
          subtitle: 'Post to socials, generate ad copy, or share directly',
          onClose: () => Navigator.of(context).pop(),
        ),
        Divider(height: 1, color: c.hairline),
        Flexible(
          child: ListView(
            padding: const EdgeInsets.fromLTRB(
              NoboSpace.gutter,
              NoboSpace.base,
              NoboSpace.gutter,
              NoboSpace.xxl,
            ),
            children: <Widget>[
              _preview(context),
              if (_error != null) ...<Widget>[
                const SizedBox(height: NoboSpace.md),
                NoboInlineError(
                  message: _error!,
                  onDismiss: () => setState(() => _error = null),
                ),
              ],
              const SizedBox(height: NoboSpace.base),
              if (owner) ...<Widget>[
                Row(
                  children: <Widget>[
                    Expanded(
                      child: _channelButton(
                        label: 'Facebook',
                        icon: Icons.facebook_rounded,
                        tint: const Color(0xFF1877F2),
                        onTap: _busy || _saving
                            ? null
                            : () => unawaited(_publish(SocialChannel.facebook)),
                      ),
                    ),
                    const SizedBox(width: NoboSpace.sm),
                    Expanded(
                      child: _channelButton(
                        label: 'Instagram',
                        icon: Icons.camera_alt_rounded,
                        tint: const Color(0xFFDC2743),
                        onTap: _busy || _saving
                            ? null
                            : () =>
                                  unawaited(_publish(SocialChannel.instagram)),
                      ),
                    ),
                    const SizedBox(width: NoboSpace.sm),
                    Expanded(
                      child: _channelButton(
                        label: 'LinkedIn',
                        icon: Icons.work_rounded,
                        tint: const Color(0xFF0A66C2),
                        onTap: _busy || _saving
                            ? null
                            : () => unawaited(_publish(SocialChannel.linkedin)),
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: NoboSpace.md),
                NoboButton(
                  label: 'Publish everywhere',
                  icon: Icons.public_rounded,
                  expand: true,
                  loading: _busy,
                  onPressed: _busy || _saving
                      ? null
                      : () => unawaited(_publish(SocialChannel.everywhere)),
                ),
                _dividerLabel(context, 'or share manually'),
              ],
              NoboButton(
                label: _busy ? 'Preparing asset…' : 'Direct WhatsApp share',
                icon: Icons.chat_rounded,
                expand: true,
                loading: _busy,
                onPressed: _busy || _saving
                    ? null
                    : () => unawaited(_shareFile(whatsApp: true)),
              ),
              if (widget.asset.isVideo) ...<Widget>[
                const SizedBox(height: NoboSpace.sm),
                NoboButton(
                  label: 'AI video edit',
                  icon: Icons.auto_awesome_rounded,
                  variant: NoboButtonVariant.tonal,
                  expand: true,
                  onPressed: () => unawaited(openVideoEditor(context, widget.asset)),
                ),
              ],
              const SizedBox(height: NoboSpace.sm),
              NoboButton(
                label: 'Save or share high-res file',
                icon: Icons.download_rounded,
                variant: NoboButtonVariant.outline,
                expand: true,
                onPressed: _busy || _saving
                    ? null
                    : () => unawaited(_shareFile(whatsApp: false)),
              ),
              const SizedBox(height: NoboSpace.xl),
              _productSection(context),
              const SizedBox(height: NoboSpace.base),
              _captionSection(context),
              const SizedBox(height: NoboSpace.base),
              _copySection(context),
            ],
          ),
        ),
      ],
    );
  }

  bool _isOwner() {
    final String role =
        (ref.watch(accountProvider).value?.role ?? '').toLowerCase();
    return role != 'agent' && role != 'team_member';
  }

  Widget _preview(BuildContext context) {
    final NoboColors c = context.nobo;
    final Widget inner;
    if (widget.asset.isDocument) {
      inner = Center(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            const Icon(
              Icons.description_rounded,
              size: 40,
              color: Color(0xFFF87171),
            ),
            const SizedBox(height: NoboSpace.sm),
            Text(
              widget.asset.label,
              textAlign: TextAlign.center,
              maxLines: 2,
              overflow: TextOverflow.ellipsis,
              style: NoboType.label.copyWith(color: Colors.white),
            ),
            const SizedBox(height: NoboSpace.sm),
            TextButton(
              onPressed: () => unawaited(_openDocument()),
              child: Text(
                'Open the PDF',
                style: NoboType.label.copyWith(color: const Color(0xFFF87171)),
              ),
            ),
          ],
        ),
      );
    } else if (widget.asset.isVideo) {
      final String? playable = widget.asset.playableUrl;
      inner = playable != null && playable.startsWith('http')
          ? LazyVideo(
              url: playable,
              posterUrl: widget.asset.previewUrl,
              aspectRatio: 16 / 9,
            )
          : NoboMediaTile(
              source: widget.asset.previewUrl,
              isVideo: true,
              aspectRatio: 16 / 9,
              radius: NoboRadius.md,
            );
    } else {
      inner = NoboMediaTile(
        source: widget.asset.previewUrl ?? widget.asset.playableUrl,
        aspectRatio: 16 / 10,
        radius: NoboRadius.md,
      );
    }

    return Container(
      padding: const EdgeInsets.all(NoboSpace.sm),
      decoration: BoxDecoration(
        color: c.surfaceSunken,
        borderRadius: NoboRadius.rLg,
        border: Border.all(color: c.border),
      ),
      child: inner,
    );
  }

  Future<void> _openDocument() async {
    final String? notice = await openAssetExternally(widget.asset);
    if (!mounted || notice == null) return;
    _toast(notice);
  }

  Widget _channelButton({
    required String label,
    required IconData icon,
    required Color tint,
    required VoidCallback? onTap,
  }) {
    final NoboColors c = context.nobo;
    return NoboCard(
      radius: NoboRadius.lg,
      padding: const EdgeInsets.symmetric(vertical: NoboSpace.md),
      color: tint.withValues(alpha: 0.1),
      border: false,
      onTap: onTap,
      child: Column(
        children: <Widget>[
          Icon(icon, size: 18, color: onTap == null ? c.inkTertiary : tint),
          const SizedBox(height: 4),
          Text(
            label,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: NoboType.label.copyWith(
              color: onTap == null ? c.inkTertiary : tint,
              fontSize: 11,
            ),
          ),
        ],
      ),
    );
  }

  Widget _dividerLabel(BuildContext context, String label) {
    final NoboColors c = context.nobo;
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: NoboSpace.md),
      child: Row(
        children: <Widget>[
          Expanded(child: Divider(color: c.border)),
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: NoboSpace.md),
            child: Text(
              label.toUpperCase(),
              style: NoboType.micro.copyWith(color: c.inkTertiary),
            ),
          ),
          Expanded(child: Divider(color: c.border)),
        ],
      ),
    );
  }

  Widget _productSection(BuildContext context) {
    final NoboColors c = context.nobo;
    return Container(
      padding: const EdgeInsets.all(NoboSpace.base),
      decoration: BoxDecoration(
        color: c.surfaceSunken,
        borderRadius: NoboRadius.rLg,
        border: Border.all(color: c.border),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: <Widget>[
          Text(
            'LINKED PRODUCT',
            style: NoboType.micro.copyWith(color: c.inkTertiary),
          ),
          const SizedBox(height: NoboSpace.sm),
          ProductSearchableSelect(
            value: _projectId,
            hint: 'No product linked',
            onChanged: (CatalogueItem? item) =>
                unawaited(_linkProduct(item?.id)),
          ),
          const SizedBox(height: NoboSpace.base),
          Text(
            'COPYWRITING INSTRUCTIONS FOR THE AI',
            style: NoboType.micro.copyWith(color: c.inkTertiary),
          ),
          const SizedBox(height: NoboSpace.sm),
          NoboTextField(
            controller: _instructions,
            hint: 'E.g. focus on key benefits, professional tone, include price…',
            maxLines: 3,
          ),
        ],
      ),
    );
  }

  Widget _captionSection(BuildContext context) {
    final NoboColors c = context.nobo;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: <Widget>[
        Row(
          children: <Widget>[
            Expanded(
              child: Text(
                'ASSET CAPTION',
                style: NoboType.micro.copyWith(color: c.inkTertiary),
              ),
            ),
            NoboButton(
              label: _generating ? 'Generating…' : 'Generate AI captions',
              icon: Icons.auto_awesome_rounded,
              variant: NoboButtonVariant.tonal,
              size: NoboButtonSize.small,
              loading: _generating,
              onPressed: _generating || _busy
                  ? null
                  : () => unawaited(_generate()),
            ),
          ],
        ),
        const SizedBox(height: NoboSpace.sm),
        NoboTextField(
          controller: _caption,
          hint: 'Write a compelling caption…',
          maxLines: 4,
        ),
        const SizedBox(height: NoboSpace.sm),
        Align(
          alignment: Alignment.centerRight,
          child: NoboButton(
            label: 'Save copy & caption',
            icon: Icons.save_outlined,
            size: NoboButtonSize.small,
            loading: _saving,
            onPressed: _saving || _generating ? null : () => unawaited(_save()),
          ),
        ),
      ],
    );
  }

  Widget _copySection(BuildContext context) {
    final NoboColors c = context.nobo;
    return Container(
      padding: const EdgeInsets.all(NoboSpace.base),
      decoration: BoxDecoration(
        color: c.surfaceSunken,
        borderRadius: NoboRadius.rLg,
        border: Border.all(color: c.border),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: <Widget>[
          Row(
            children: <Widget>[
              Icon(Icons.auto_awesome_rounded, size: 14, color: c.primary),
              const SizedBox(width: 6),
              Expanded(
                child: Text(
                  'AI AD COPY (HEADLINE & PRIMARY TEXT)',
                  style: NoboType.micro.copyWith(color: c.inkSecondary),
                ),
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.md),
          Row(
            children: <Widget>[
              Expanded(
                child: Text(
                  'AD HEADLINE',
                  style: NoboType.micro.copyWith(color: c.inkTertiary),
                ),
              ),
              _copyLink(
                label: 'Copy',
                onTap: () => unawaited(_copyText(_headline.text, 'headline')),
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.xs),
          NoboTextField(
            controller: _headline,
            hint: 'No headline generated yet',
          ),
          const SizedBox(height: NoboSpace.base),
          Row(
            children: <Widget>[
              Expanded(
                child: Text(
                  'AD PRIMARY TEXT',
                  style: NoboType.micro.copyWith(color: c.inkTertiary),
                ),
              ),
              _copyLink(
                label: 'Copy',
                onTap: () =>
                    unawaited(_copyText(_primaryText.text, 'primary text')),
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.xs),
          NoboTextField(
            controller: _primaryText,
            hint: 'No primary text generated yet',
            maxLines: 4,
          ),
        ],
      ),
    );
  }

  Widget _copyLink({required String label, required VoidCallback onTap}) {
    final NoboColors c = context.nobo;
    return InkWell(
      onTap: onTap,
      borderRadius: NoboRadius.rXs,
      child: Padding(
        padding: const EdgeInsets.symmetric(
          horizontal: NoboSpace.xs,
          vertical: 2,
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            Icon(Icons.copy_rounded, size: 12, color: c.primary),
            const SizedBox(width: 3),
            Text(
              label,
              style: NoboType.label.copyWith(color: c.primary, fontSize: 10.5),
            ),
          ],
        ),
      ),
    );
  }
}
