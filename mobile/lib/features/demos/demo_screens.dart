/// DEMOS AND STUDIOS — the four playground surfaces of the web dashboard, ported
/// together because they share one shape: each is a form that drives a real
/// backend pipeline, plus a monitor that shows what that pipeline did.
///
/// * **Video editor** (`/dashboard/video-editor/[id]`) — AI captions on one
///   asset, subtitle styling, and the render that burns them in. Reads the
///   `assets` row directly (the same table the web page falls back to) and posts
///   to `/api/video/captions/generate` and `/api/video/render`.
/// * **AI call demo** (`/dashboard/ai-call-demo`) — super-admin only. Dials a
///   prospect from the Bioque Estates line through `/api/voice/demo-call`, then
///   polls the same route for the live call, transcript and recording.
/// * **Gemini TTS-Flash demo** (`/dashboard/gemini-tts-flash-demo`) — the
///   three-REST-call voice pipeline. Auditions a designed voice, places a call
///   and shows the per-turn latency the bridge persisted.
/// * **Inbound demo** (`/dashboard/inbound-demo`) — the receptionist that
///   answers the owner's own phone. Reads and saves `/api/inbound/line`, proves
///   the answer webhook, and shows the caller log.
///
/// Three things about this build are stated on screen rather than faked:
///
/// 1. **Every route here authenticates a browser session.** The Next.js routes
///    use `createClient()` from `utils/supabase/server`, which reads the session
///    cookie; they do not read the `Authorization: Bearer` header the app sends
///    (unlike `/api/crm/lead-action` and `/api/crm/call-recordings`). When a call
///    is rejected, the screen says so and names the route — it never pretends
///    the call was placed. Data that lives in the workspace's own tables (the
///    asset, the profile role) is read straight from PostgREST and works today.
/// 2. **The live audio never reaches the app.** Both calling demos run the media
///    stream between the carrier and the voice bridge; the app can watch the
///    transcript and the timings, not hear the call. Recording playback, once
///    the carrier stores a file, does work.
/// 3. **Remotion is a browser renderer.** The editor previews the source video
///    with the styled caption strip composited on top of it; the word-by-word
///    animation is produced by the server-side render, which is what Export
///    triggers.
library;

import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:intl/intl.dart';
import 'package:path_provider/path_provider.dart';
import 'package:supabase_flutter/supabase_flutter.dart';
import 'package:url_launcher/url_launcher.dart';
import 'package:video_player/video_player.dart';

import '../../core/design/nobo_colors.dart';
import '../../core/design/nobo_metrics.dart';
import '../../core/design/nobo_type.dart';
import '../../core/platform/nobo_platform.dart';
import '../../core/providers.dart';
import '../../core/ui/adaptive.dart';
import '../../core/ui/controls.dart';
import '../../core/ui/feedback.dart';
import '../../core/ui/surfaces.dart';
import '../../core/utils/json.dart';
import '../../data/models/asset.dart';
import '../../data/models/profile.dart';
import '../../data/remote/nobo_http.dart';
import '../../data/repositories/nobo_failure.dart';

/// Where the browser version of these pages lives.
const String _webDashboard = 'https://nobogent.com';

// ---------------------------------------------------------------------------
// Shared plumbing
// ---------------------------------------------------------------------------

/// Pops this pushed page, with the Navigator as the last word.
void _pop(BuildContext context) {
  if (context.canPop()) {
    context.pop();
    return;
  }
  unawaited(Navigator.of(context).maybePop());
}

/// The app's toast.
void _snack(BuildContext context, String message) {
  final NoboColors c = context.nobo;
  ScaffoldMessenger.of(context)
    ..hideCurrentSnackBar()
    ..showSnackBar(
      SnackBar(
        content: Text(message, style: NoboType.caption.copyWith(color: c.inkInverse)),
        behavior: SnackBarBehavior.floating,
        backgroundColor: c.navy,
        duration: const Duration(seconds: 4),
      ),
    );
}

/// Copies a number, code or URL — the one browser affordance the app can match
/// exactly, and the reason several controls here work at all.
Future<void> _copyText(
  BuildContext context,
  String text,
  String label,
) async {
  if (text.isEmpty) return;
  await Clipboard.setData(ClipboardData(text: text));
  if (!context.mounted) return;
  _snack(context, '$label copied');
}

/// Opens a dialler for a phone number. Forwarding codes (`*21*…#`) are copied
/// instead: iOS does not hand MMI codes from an app to the dialler.
Future<void> _dialNumber(BuildContext context, String number) async {
  final String digits = number.replaceAll(RegExp(r'[^\d+]'), '');
  final Uri? uri = Uri.tryParse('tel:$digits');
  if (uri == null) return;
  final bool opened = await launchUrl(uri);
  if (!opened && context.mounted) {
    _snack(context, 'No dialler is available on this device.');
  }
}

/// Opens the equivalent dashboard page in the browser.
Future<void> _openDashboard(BuildContext context, String path) async {
  final Uri? uri = Uri.tryParse('$_webDashboard$path');
  if (uri == null) return;
  final bool opened = await launchUrl(uri, mode: LaunchMode.externalApplication);
  if (!opened && context.mounted) {
    _snack(context, 'No browser app is available on this device.');
  }
}

String _fmtDateTime(DateTime when) => DateFormat('d MMM, h:mm a').format(when);

/// `+91 79654 07150` — the web page's own `pretty()`.
String _prettyPhone(String raw) {
  final String digits = raw.replaceAll(RegExp(r'\D'), '');
  if (digits.length == 12 && digits.startsWith('91')) {
    return '+91 ${digits.substring(2, 6)} ${digits.substring(6)}';
  }
  return raw;
}

/// `5.9s` / `1.35 min` — durations the call APIs report in seconds.
String _seconds(num? value) {
  if (value == null) return '—';
  return '${value.toStringAsFixed(value is double && value % 1 != 0 ? 1 : 0)}s';
}

/// A light-on-dark action chip, for the one card that sits on navy. The app's
/// [NoboButton] variants all assume a light surface, so this stands in for the
/// web page's `bg-white/15` buttons rather than inventing a new button style.
class _GhostChip extends StatelessWidget {
  const _GhostChip({
    required this.label,
    required this.icon,
    this.onTap,
  });

  final String label;
  final IconData icon;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final bool enabled = onTap != null;
    return GestureDetector(
      onTap: onTap,
      behavior: HitTestBehavior.opaque,
      child: Container(
        padding: const EdgeInsets.symmetric(
          horizontal: NoboSpace.md,
          vertical: 7,
        ),
        decoration: BoxDecoration(
          color: Colors.white.withValues(alpha: enabled ? 0.15 : 0.06),
          borderRadius: BorderRadius.circular(NoboRadius.sm),
          border: Border.all(color: Colors.white.withValues(alpha: 0.18)),
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            Icon(
              icon,
              size: 14,
              color: c.onNavy.withValues(alpha: enabled ? 1 : 0.4),
            ),
            const SizedBox(width: 5),
            Flexible(
              child: Text(
                label,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: NoboType.label.copyWith(
                  color: c.onNavy.withValues(alpha: enabled ? 1 : 0.4),
                  fontSize: 12,
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// The standard pushed page: canvas, back arrow, one title, optional actions.
class _DemoPage extends StatelessWidget {
  const _DemoPage({
    required this.title,
    required this.child,
    this.actions = const <Widget>[],
  });

  final String title;
  final Widget child;
  final List<Widget> actions;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Scaffold(
      backgroundColor: c.canvas,
      appBar: AppBar(
        leading: IconButton(
          icon: Icon(
            NoboPlatform.isIOS
                ? Icons.arrow_back_ios_new_rounded
                : Icons.arrow_back_rounded,
            size: 20,
          ),
          onPressed: () => _pop(context),
          tooltip: 'Back',
        ),
        title: Text(title, style: NoboType.bodyStrong.copyWith(color: c.ink)),
        actions: actions,
      ),
      body: child,
    );
  }
}

/// A numbered step card — the web page's `1 / 2 / 3` sections, at phone density.
class _StepCard extends StatelessWidget {
  const _StepCard({
    required this.title,
    required this.child,
    required this.step,
    this.subtitle,
    this.trailing,
  });

  final String title;
  final Widget child;
  final int step;
  final String? subtitle;
  final Widget? trailing;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;

    return NoboCard(
      padding: EdgeInsets.zero,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: <Widget>[
          Padding(
            padding: const EdgeInsets.fromLTRB(
              NoboSpace.md,
              NoboSpace.md,
              NoboSpace.sm,
              NoboSpace.md,
            ),
            child: Row(
              children: <Widget>[
                Container(
                  width: 22,
                  height: 22,
                  alignment: Alignment.center,
                  decoration: BoxDecoration(
                    color: c.accentWash,
                    borderRadius: BorderRadius.circular(NoboRadius.xs),
                  ),
                  child: Text(
                    '$step',
                    style: NoboType.micro.copyWith(
                      color: c.accent,
                      fontSize: 10,
                      letterSpacing: 0,
                      fontWeight: FontWeight.w700,
                    ),
                  ),
                ),
                const SizedBox(width: NoboSpace.sm),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      Text(
                        title,
                        style: NoboType.subtitle.copyWith(color: c.ink),
                      ),
                      if (subtitle != null) ...<Widget>[
                        const SizedBox(height: 2),
                        Text(
                          subtitle!,
                          style: NoboType.caption.copyWith(
                            color: c.inkSecondary,
                            height: 1.4,
                          ),
                        ),
                      ],
                    ],
                  ),
                ),
                if (trailing != null) trailing!,
              ],
            ),
          ),
          Divider(height: 1, color: c.hairline),
          Padding(
            padding: const EdgeInsets.fromLTRB(
              NoboSpace.md,
              NoboSpace.md,
              NoboSpace.md,
              NoboSpace.md,
            ),
            child: child,
          ),
        ],
      ),
    );
  }
}

/// An honest explanatory note. [tone] carries the meaning: neutral for "how this
/// works", caution for "this will not work here", positive for "all clear".
class _InfoNote extends StatelessWidget {
  const _InfoNote({
    required this.text,
    this.title,
    this.icon = Icons.info_outline_rounded,
    this.tone = NoboPillTone.neutral,
    this.actionLabel,
    this.onAction,
  });

  final String text;
  final String? title;
  final IconData icon;
  final NoboPillTone tone;
  final String? actionLabel;
  final VoidCallback? onAction;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final (Color fg, Color bg, Color line) = switch (tone) {
      NoboPillTone.caution => (c.caution, c.cautionWash, c.caution),
      NoboPillTone.danger => (c.danger, c.dangerWash, c.danger),
      NoboPillTone.positive => (c.positive, c.positiveWash, c.positive),
      NoboPillTone.accent => (c.accent, c.accentWash, c.accent),
      NoboPillTone.brand => (c.primary, c.primaryWash, c.primary),
      _ => (c.inkSecondary, c.surfaceSunken, c.border),
    };

    return Container(
      padding: const EdgeInsets.all(NoboSpace.md),
      decoration: BoxDecoration(
        color: bg,
        borderRadius: NoboRadius.rLg,
        border: Border.all(color: line.withValues(alpha: 0.25)),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Icon(icon, size: 15, color: fg),
              const SizedBox(width: NoboSpace.sm),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    if (title != null) ...<Widget>[
                      Text(title!, style: NoboType.label.copyWith(color: fg)),
                      const SizedBox(height: 2),
                    ],
                    Text(
                      text,
                      style: NoboType.caption.copyWith(
                        color: fg.withValues(alpha: 0.92),
                        height: 1.5,
                      ),
                    ),
                  ],
                ),
              ),
            ],
          ),
          if (actionLabel != null) ...<Widget>[
            const SizedBox(height: NoboSpace.sm),
            Align(
              alignment: Alignment.centerRight,
              child: NoboButton(
                label: actionLabel!,
                variant: NoboButtonVariant.ghost,
                size: NoboButtonSize.small,
                onPressed: onAction,
              ),
            ),
          ],
        ],
      ),
    );
  }
}

/// The note every route-backed action falls back to when the Next.js route
/// rejects the app's bearer token. Naming the route keeps it actionable.
class _RouteRejectedNote extends StatelessWidget {
  const _RouteRejectedNote({required this.route, required this.what});

  final String route;
  final String what;

  @override
  Widget build(BuildContext context) {
    return _InfoNote(
      tone: NoboPillTone.caution,
      icon: Icons.shield_outlined,
      title: 'The route refused the app’s token',
      text:
          '$what is a server route ($route) that authenticates a browser '
          'session, so the app’s request came back unauthorised. Nothing was '
          'faked and nothing was charged. Open the page in your browser to run '
          'it, or have the route accept `Authorization: Bearer` the way '
          '`/api/crm/lead-action` already does.',
      actionLabel: 'Open in browser',
      onAction: () => unawaited(_openDashboard(context, '/dashboard')),
    );
  }
}

/// A dense picker: a label/value row that opens a sheet of options.
class _PickerRow<T extends Object> extends StatelessWidget {
  const _PickerRow({
    required this.label,
    required this.value,
    required this.options,
    required this.onChanged,
    this.current,
    this.icon,
    this.enabled = true,
    this.sheetTitle,
  });

  final String label;
  final String value;
  final List<({T value, String label, String? hint})> options;
  final ValueChanged<T> onChanged;
  final T? current;
  final IconData? icon;
  final bool enabled;
  final String? sheetTitle;

  Future<void> _open(BuildContext context) async {
    final T? picked = await _pickOption<T>(
      context: context,
      title: sheetTitle ?? label,
      options: options,
      selected: current,
    );
    // Re-picking the current value must not re-fire the action behind it (the
    // caption language, for one, re-runs a transcription).
    if (picked == null || picked == current) return;
    onChanged(picked);
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return NoboCard(
      onTap: enabled ? () => unawaited(_open(context)) : null,
      padding: const EdgeInsets.symmetric(
        horizontal: NoboSpace.md,
        vertical: NoboSpace.sm,
      ),
      color: enabled ? null : c.surfaceSunken,
      child: Row(
        children: <Widget>[
          if (icon != null) ...<Widget>[
            Icon(icon, size: 15, color: c.inkTertiary),
            const SizedBox(width: NoboSpace.sm),
          ],
          Expanded(
            child: Text(
              label,
              style: NoboType.caption.copyWith(color: c.inkSecondary),
            ),
          ),
          const SizedBox(width: NoboSpace.sm),
          Flexible(
            child: Text(
              value,
              textAlign: TextAlign.right,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: NoboType.label.copyWith(color: enabled ? c.ink : c.inkTertiary),
            ),
          ),
          const SizedBox(width: 4),
          Icon(
            Icons.unfold_more_rounded,
            size: 15,
            color: enabled ? c.inkTertiary : c.borderStrong,
          ),
        ],
      ),
    );
  }
}

/// The sheet behind [_PickerRow].
Future<T?> _pickOption<T extends Object>({
  required BuildContext context,
  required String title,
  required List<({T value, String label, String? hint})> options,
  T? selected,
}) {
  return showNoboSheet<T>(
    context: context,
    builder: (BuildContext ctx) {
      final NoboColors c = ctx.nobo;
      return SafeArea(
        top: false,
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: NoboSpace.gutter),
              child: NoboSheetHeader(
                title: title,
                onClose: () => Navigator.of(ctx).pop(),
              ),
            ),
            Flexible(
              child: ListView.separated(
                shrinkWrap: true,
                padding: const EdgeInsets.fromLTRB(
                  NoboSpace.sm,
                  0,
                  NoboSpace.sm,
                  NoboSpace.lg,
                ),
                itemCount: options.length,
                separatorBuilder: (BuildContext context, int index) =>
                    Divider(height: 1, color: c.hairline),
                itemBuilder: (BuildContext context, int index) {
                  final ({T value, String label, String? hint}) option =
                      options[index];
                  final bool isSelected = option.value == selected;
                  return ListTile(
                    dense: true,
                    visualDensity: VisualDensity.compact,
                    title: Text(
                      option.label,
                      style: NoboType.body.copyWith(
                        color: isSelected ? c.primary : c.ink,
                        fontWeight: isSelected ? FontWeight.w600 : FontWeight.w400,
                      ),
                    ),
                    subtitle: option.hint == null
                        ? null
                        : Text(
                            option.hint!,
                            style: NoboType.caption.copyWith(
                              color: c.inkTertiary,
                            ),
                          ),
                    trailing: isSelected
                        ? Icon(Icons.check_rounded, size: 18, color: c.primary)
                        : null,
                    onTap: () => Navigator.of(ctx).pop(option.value),
                  );
                },
              ),
            ),
          ],
        ),
      );
    },
  );
}

/// One line of a value/label pair, at the density the rest of the app uses.
class _KeyValue extends StatelessWidget {
  const _KeyValue({required this.label, required this.value});

  final String label;
  final String value;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Text(label, style: NoboType.caption.copyWith(color: c.inkTertiary)),
        const SizedBox(height: 1),
        Text(
          value,
          maxLines: 2,
          overflow: TextOverflow.ellipsis,
          style: NoboType.bodyStrong.copyWith(color: c.ink),
        ),
      ],
    );
  }
}

/// Call-state pill shared by both calling demos.
({String label, NoboPillTone tone}) _callState(String? raw) {
  final String s = (raw ?? '').toLowerCase().replaceAll('_', '-').trim();
  return switch (s) {
    'calling' || 'dialing' || 'queued' || 'scheduled' => (
      label: 'Dialling',
      tone: NoboPillTone.caution,
    ),
    'in-progress' || 'inprogress' || 'live' || 'answered' => (
      label: 'Live on call',
      tone: NoboPillTone.positive,
    ),
    'completed' || 'complete' => (
      label: 'Completed',
      tone: NoboPillTone.brand,
    ),
    'failed' || 'busy' || 'cancelled' => (
      label: 'Failed',
      tone: NoboPillTone.danger,
    ),
    'no-answer' || 'noanswer' => (
      label: 'No answer',
      tone: NoboPillTone.caution,
    ),
    '' || 'idle' || 'ready' => (
      label: 'Ready',
      tone: NoboPillTone.neutral,
    ),
    _ => (label: _titleCase(s.replaceAll('-', ' ')), tone: NoboPillTone.neutral),
  };
}

String _titleCase(String value) {
  final String spaced = value.trim();
  if (spaced.isEmpty) return spaced;
  return '${spaced[0].toUpperCase()}${spaced.substring(1)}';
}

/// A play/pause control for one audio clip.
///
/// The web drops in `<audio controls>`; this app has no audio-player dependency,
/// so `video_player` — which already ships and decodes mp3 and wav — plays
/// either a remote recording or a WAV the voice-design route returned as base64.
class _AudioTile extends StatefulWidget {
  const _AudioTile({
    required this.label,
    this.url,
    this.file,
    this.autoplay = false,
    this.trailing,
  });

  final String label;
  final String? url;
  final File? file;
  final bool autoplay;
  final Widget? trailing;

  @override
  State<_AudioTile> createState() => _AudioTileState();
}

class _AudioTileState extends State<_AudioTile> {
  VideoPlayerController? _controller;
  bool _loading = false;
  bool _failed = false;
  bool _started = false;

  @override
  void initState() {
    super.initState();
    if (widget.autoplay) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted) unawaited(_play());
      });
    }
  }

  @override
  void didUpdateWidget(_AudioTile oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.url != widget.url || oldWidget.file != widget.file) {
      _disposeController();
      _started = false;
      _failed = false;
    }
  }

  void _disposeController() {
    final VideoPlayerController? controller = _controller;
    _controller = null;
    if (controller != null) unawaited(controller.dispose());
  }

  @override
  void dispose() {
    _disposeController();
    super.dispose();
  }

  Future<void> _play() async {
    if (_loading) return;
    final VideoPlayerController? existing = _controller;
    if (existing != null) {
      if (existing.value.isPlaying) {
        await existing.pause();
      } else {
        await existing.play();
      }
      if (mounted) setState(() {});
      return;
    }

    final File? file = widget.file;
    final String? url = widget.url;
    if (file == null && (url == null || url.isEmpty)) return;

    setState(() => _loading = true);
    try {
      final VideoPlayerController controller = file != null
          ? VideoPlayerController.file(file)
          : VideoPlayerController.networkUrl(Uri.parse(url!));
      await controller.initialize();
      await controller.play();
      controller.addListener(_onTick);
      if (!mounted) {
        await controller.dispose();
        return;
      }
      setState(() {
        _controller = controller;
        _started = true;
      });
    } catch (_) {
      if (mounted) setState(() => _failed = true);
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  void _onTick() {
    final VideoPlayerController? controller = _controller;
    if (controller == null || !mounted) return;
    if (!controller.value.isPlaying &&
        controller.value.duration > Duration.zero &&
        controller.value.position >= controller.value.duration) {
      unawaited(controller.seekTo(Duration.zero));
    }
    setState(() {});
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final VideoPlayerController? controller = _controller;
    final bool playing = controller?.value.isPlaying ?? false;
    final Duration position = controller?.value.position ?? Duration.zero;
    final Duration total = controller?.value.duration ?? Duration.zero;
    final double progress = total.inMilliseconds == 0
        ? 0
        : (position.inMilliseconds / total.inMilliseconds).clamp(0.0, 1.0);

    return DecoratedBox(
      decoration: BoxDecoration(
        color: c.surfaceSunken,
        borderRadius: NoboRadius.rMd,
        border: Border.all(color: c.border),
      ),
      child: Padding(
        padding: const EdgeInsets.all(NoboSpace.sm),
        child: Row(
          children: <Widget>[
            NoboIconButton(
              icon: _failed
                  ? Icons.error_outline_rounded
                  : playing
                  ? Icons.pause_rounded
                  : Icons.play_arrow_rounded,
              size: 32,
              filled: true,
              color: c.primary,
              tooltip: playing ? 'Pause' : 'Play',
              onPressed: _failed || _loading ? null : () => unawaited(_play()),
            ),
            const SizedBox(width: NoboSpace.sm),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                mainAxisSize: MainAxisSize.min,
                children: <Widget>[
                  Text(
                    widget.label,
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                    style: NoboType.caption.copyWith(color: c.ink),
                  ),
                  const SizedBox(height: 4),
                  if (_failed)
                    Text(
                      'This clip could not be played on this device.',
                      style: NoboType.caption.copyWith(
                        color: c.danger,
                        fontSize: 10,
                      ),
                    )
                  else ...<Widget>[
                    NoboProgressBar(value: _started ? progress : 0, height: 3),
                    const SizedBox(height: 3),
                    Text(
                      _started && total > Duration.zero
                          ? '${_clock(position)} / ${_clock(total)}'
                          : _loading
                          ? 'Opening…'
                          : 'Not played yet',
                      style: NoboType.caption.copyWith(
                        color: c.inkTertiary,
                        fontSize: 10,
                      ),
                    ),
                  ],
                ],
              ),
            ),
            if (widget.trailing != null) ...<Widget>[
              const SizedBox(width: NoboSpace.sm),
              widget.trailing!,
            ],
          ],
        ),
      ),
    );
  }
}

String _clock(Duration d) {
  final int total = d.inSeconds;
  final String m = '${total ~/ 60}'.padLeft(2, '0');
  final String s = '${total % 60}'.padLeft(2, '0');
  return '$m:$s';
}

// ---------------------------------------------------------------------------
// The routes
// ---------------------------------------------------------------------------

/// Every request these four screens make, in one place.
///
/// Nothing here guesses a path: each method names the route the web page calls,
/// with the body it sends. Reads that PostgREST can answer directly (the asset
/// row) do so, because that path works from the app today.
class _DemosApi {
  _DemosApi({required NoboHttp http, required SupabaseClient db})
    : _http = http,
      _db = db;

  final NoboHttp _http;
  final SupabaseClient _db;

  /// The `assets` row the editor edits — the same fallback the web page takes
  /// when `/api/assets` is unavailable. Includes `metadata`, which is where the
  /// saved captions, effects and duration live.
  Future<Map<String, dynamic>> assetRow(String id) async {
    try {
      final Map<String, dynamic>? row = await _db
          .from('assets')
          .select()
          .eq('id', id)
          .maybeSingle();
      return row ?? <String, dynamic>{};
    } catch (e) {
      throw mapError(e);
    }
  }

  /// `POST /api/video/captions/generate` — Gemini word-level transcription plus
  /// the retention optimiser, saved onto the asset.
  Future<Map<String, dynamic>> generateCaptions({
    required String videoUrl,
    required String assetId,
    required String language,
  }) {
    return _http.postJson('/api/video/captions/generate', <String, dynamic>{
      'videoUrl': videoUrl,
      'assetId': assetId,
      'language': language,
    });
  }

  /// `POST /api/video/render` — queues the Remotion render that burns the
  /// captions and effects into a new asset.
  Future<Map<String, dynamic>> renderVideo({
    required String assetId,
    required String videoUrl,
    required Map<String, dynamic> theme,
    required List<Map<String, dynamic>> captions,
    required List<Map<String, dynamic>> effects,
    required int durationInFrames,
  }) {
    return _http.postJson('/api/video/render', <String, dynamic>{
      'assetId': assetId,
      'theme': theme,
      'videoUrl': videoUrl,
      'captions': captions,
      'effects': effects,
      'durationInFrames': durationInFrames,
    });
  }

  /// `POST /api/voice/demo-call` — dials the prospect from the Bioque line.
  Future<Map<String, dynamic>> startDemoCall(Map<String, dynamic> body) {
    return _http.postJson('/api/voice/demo-call', body);
  }

  /// `GET /api/voice/demo-call[?leadId=]` — recent demo calls, or one live one
  /// with its history.
  Future<Map<String, dynamic>> demoCalls({String? leadId}) {
    return _http.getJson(
      '/api/voice/demo-call',
      query: leadId == null ? null : <String, String>{'leadId': leadId},
    );
  }

  /// `GET /api/voice/tts-flash/status` — recent pipeline calls, or one call with
  /// its transcript, latency profile and bridge prewarm state.
  Future<Map<String, dynamic>> ttsStatus({String? leadId, bool health = false}) {
    return _http.getJson(
      '/api/voice/tts-flash/status',
      query: <String, String>{
        if (leadId != null) 'leadId': leadId,
        if (health) 'health': '1',
      },
    );
  }

  /// `GET /api/voice/tts-flash/call` — the caller ID this account dials from.
  Future<Map<String, dynamic>> ttsDialLine() {
    return _http.getJson('/api/voice/tts-flash/call');
  }

  /// `POST /api/voice/tts-flash/call` — prewarms the bridge and dials.
  Future<Map<String, dynamic>> ttsPlaceCall(Map<String, dynamic> body) {
    return _http.postJson('/api/voice/tts-flash/call', body);
  }

  /// `GET /api/voice/tts-flash/voice` — voices already designed on the project.
  Future<Map<String, dynamic>> ttsVoices() {
    return _http.getJson('/api/voice/tts-flash/voice');
  }

  /// `POST /api/voice/tts-flash/voice` — designs and stores a new voice (~20 s).
  Future<Map<String, dynamic>> ttsCreateVoice({
    required String description,
    required String displayName,
    required String gender,
  }) {
    return _http.postJson('/api/voice/tts-flash/voice', <String, dynamic>{
      'description': description,
      'displayName': displayName,
      'gender': gender,
    });
  }

  /// `POST /api/voice/tts-flash/preview` — the greeting rendered as base64 WAV
  /// by the same model and voice id the live call uses.
  Future<Map<String, dynamic>> ttsPreview({
    required String text,
    required String voiceId,
  }) {
    return _http.postJson('/api/voice/tts-flash/preview', <String, dynamic>{
      'text': text,
      'voiceId': voiceId,
    });
  }

  /// `GET /api/inbound/line[?probe=1]` — config, readiness, caller log.
  Future<Map<String, dynamic>> inboundLine({bool probe = false}) {
    return _http.getJson(
      '/api/inbound/line',
      query: probe ? <String, String>{'probe': '1'} : null,
    );
  }

  /// `POST /api/inbound/line` — `save` re-derives the script, `simulate` posts
  /// the body Vobiz sends on a real forwarded call.
  Future<Map<String, dynamic>> inboundAction(Map<String, dynamic> body) {
    return _http.postJson('/api/inbound/line', body);
  }
}

final Provider<_DemosApi> _demosApiProvider = Provider<_DemosApi>((Ref ref) {
  return _DemosApi(
    http: ref.watch(noboHttpProvider),
    db: ref.watch(supabaseClientProvider),
  );
}, name: 'demosApi');

// ---------------------------------------------------------------------------
// Video editor data — the captions, the effects and the eight presets
// ---------------------------------------------------------------------------

/// One subtitle segment, exactly as `CaptionsComposition` expects it.
@immutable
class _Caption {
  const _Caption({
    required this.text,
    required this.start,
    required this.end,
    required this.emphasis,
  });

  final String text;
  final double start;
  final double end;
  final bool emphasis;

  _Caption copyWith({String? text, double? start, double? end, bool? emphasis}) {
    return _Caption(
      text: text ?? this.text,
      start: start ?? this.start,
      end: end ?? this.end,
      emphasis: emphasis ?? this.emphasis,
    );
  }

  Map<String, dynamic> toJson() => <String, dynamic>{
    'text': text,
    'start': start,
    'end': end,
    'emphasis': emphasis,
  };

  factory _Caption.fromJson(Map<String, dynamic> json) {
    return _Caption(
      text: jStrOr(json['text']),
      start: jDbl(json['start']),
      end: jDbl(json['end']),
      emphasis: jBool(json['emphasis']),
    );
  }

  /// `00:02.4 – 00:04.1`, for the timeline row.
  String get window =>
      '${start.toStringAsFixed(1)}s – ${end.toStringAsFixed(1)}s';
}

/// The `Theme` object `remotion/Constants.ts` defines, with every field the
/// renderer reads. Sent verbatim to `/api/video/render`.
@immutable
class _ThemeConfig {
  const _ThemeConfig({
    required this.fontFamily,
    required this.fontSize,
    required this.color,
    required this.highlightColor,
    required this.secondaryHighlightColor,
    required this.animation,
    required this.position,
    required this.glow,
    required this.strokeWidth,
    this.outlineColor,
    required this.boxStyle,
    this.boxColor,
    this.verticalOffset = 0,
  });

  final String fontFamily;
  final int fontSize;
  final String color;
  final String highlightColor;
  final String secondaryHighlightColor;
  final String animation;
  final String position;
  final bool glow;
  final int strokeWidth;
  final String? outlineColor;
  final String boxStyle;
  final String? boxColor;
  final int verticalOffset;

  _ThemeConfig copyWith({
    String? fontFamily,
    int? fontSize,
    String? color,
    String? highlightColor,
    String? secondaryHighlightColor,
    String? animation,
    String? position,
    bool? glow,
    int? strokeWidth,
    String? outlineColor,
    String? boxStyle,
    String? boxColor,
    int? verticalOffset,
  }) {
    return _ThemeConfig(
      fontFamily: fontFamily ?? this.fontFamily,
      fontSize: fontSize ?? this.fontSize,
      color: color ?? this.color,
      highlightColor: highlightColor ?? this.highlightColor,
      secondaryHighlightColor:
          secondaryHighlightColor ?? this.secondaryHighlightColor,
      animation: animation ?? this.animation,
      position: position ?? this.position,
      glow: glow ?? this.glow,
      strokeWidth: strokeWidth ?? this.strokeWidth,
      outlineColor: outlineColor ?? this.outlineColor,
      boxStyle: boxStyle ?? this.boxStyle,
      boxColor: boxColor ?? this.boxColor,
      verticalOffset: verticalOffset ?? this.verticalOffset,
    );
  }

  Map<String, dynamic> toJson() => <String, dynamic>{
    'fontFamily': fontFamily,
    'fontSize': fontSize,
    'color': color,
    'highlightColor': highlightColor,
    'secondaryHighlightColor': secondaryHighlightColor,
    'animation': animation,
    'position': position,
    'glow': glow,
    'strokeWidth': strokeWidth,
    if (outlineColor != null) 'outlineColor': outlineColor,
    'boxStyle': boxStyle,
    if (boxColor != null) 'boxColor': boxColor,
    'verticalOffset': verticalOffset,
  };
}

/// `SUBTITLE_THEMES` from `remotion/Constants.ts`, in the file's own order.
const List<({String key, String name, _ThemeConfig config})> _subtitleThemes =
    <({String key, String name, _ThemeConfig config})>[
      (
        key: 'hormozi',
        name: 'Hormozi',
        config: _ThemeConfig(
          fontFamily: 'Montserrat',
          fontSize: 92,
          color: '#FFFFFF',
          highlightColor: '#FFE600',
          secondaryHighlightColor: '#39FF14',
          animation: 'pop',
          position: 'center',
          glow: true,
          strokeWidth: 14,
          outlineColor: '#000000',
          boxStyle: 'none',
        ),
      ),
      (
        key: 'boldViral',
        name: 'Bold viral',
        config: _ThemeConfig(
          fontFamily: 'Outfit',
          fontSize: 88,
          color: '#FFFFFF',
          highlightColor: '#00EAFF',
          secondaryHighlightColor: '#FFE600',
          animation: 'bounce',
          position: 'bottom',
          glow: true,
          strokeWidth: 12,
          outlineColor: '#000000',
          boxStyle: 'shadow',
        ),
      ),
      (
        key: 'beastBox',
        name: 'Beast box',
        config: _ThemeConfig(
          fontFamily: 'Montserrat',
          fontSize: 84,
          color: '#FFFFFF',
          highlightColor: '#FFE600',
          secondaryHighlightColor: '#00FF66',
          animation: 'pop',
          position: 'bottom',
          glow: false,
          strokeWidth: 0,
          boxStyle: 'badge',
          boxColor: 'rgba(10, 10, 15, 0.88)',
        ),
      ),
      (
        key: 'karaokeHype',
        name: 'Karaoke hype',
        config: _ThemeConfig(
          fontFamily: 'Outfit',
          fontSize: 86,
          color: '#E2E8F0',
          highlightColor: '#39FF14',
          secondaryHighlightColor: '#00EAFF',
          animation: 'karaoke',
          position: 'bottom',
          glow: true,
          strokeWidth: 12,
          outlineColor: '#000000',
          boxStyle: 'glass',
        ),
      ),
      (
        key: 'neonCreator',
        name: 'Neon creator',
        config: _ThemeConfig(
          fontFamily: 'Montserrat',
          fontSize: 84,
          color: '#FFFFFF',
          highlightColor: '#FF007F',
          secondaryHighlightColor: '#00F0FF',
          animation: 'glitch',
          position: 'center',
          glow: true,
          strokeWidth: 12,
          outlineColor: '#0f051d',
          boxStyle: 'none',
        ),
      ),
      (
        key: 'goldenLuxury',
        name: 'Golden luxury',
        config: _ThemeConfig(
          fontFamily: 'Outfit',
          fontSize: 54,
          color: '#FAF8F5',
          highlightColor: '#F59E0B',
          secondaryHighlightColor: '#FBBF24',
          animation: 'fade',
          position: 'center',
          glow: true,
          strokeWidth: 5,
          outlineColor: 'rgba(25, 20, 10, 0.85)',
          boxStyle: 'none',
        ),
      ),
      (
        key: 'crimsonAlert',
        name: 'Crimson alert',
        config: _ThemeConfig(
          fontFamily: 'Montserrat',
          fontSize: 90,
          color: '#FFFFFF',
          highlightColor: '#EF4444',
          secondaryHighlightColor: '#FBBF24',
          animation: 'zoom',
          position: 'center',
          glow: true,
          strokeWidth: 14,
          outlineColor: '#000000',
          boxStyle: 'none',
        ),
      ),
      (
        key: 'minimal',
        name: 'Minimal',
        config: _ThemeConfig(
          fontFamily: 'Roboto',
          fontSize: 66,
          color: '#FFFFFF',
          highlightColor: '#38BDF8',
          secondaryHighlightColor: '#FFFFFF',
          animation: 'fade',
          position: 'bottom',
          glow: false,
          strokeWidth: 0,
          boxStyle: 'glass',
          boxColor: 'rgba(15, 23, 42, 0.65)',
        ),
      ),
    ];

/// `ANIMATION_OPTIONS`, with Material glyphs in place of the emoji.
const List<({String id, String label, IconData icon, String description})>
_animationOptions =
    <({String id, String label, IconData icon, String description})>[
      (
        id: 'pop',
        label: 'Pop spring',
        icon: Icons.bubble_chart_rounded,
        description: 'Punchy scale spring pop (Hormozi / Reels style)',
      ),
      (
        id: 'bounce',
        label: 'Bounce',
        icon: Icons.storm_rounded,
        description: 'Energetic vertical bounce with spring dynamics',
      ),
      (
        id: 'slide',
        label: 'Slide up',
        icon: Icons.arrow_upward_rounded,
        description: 'Smooth upward glide into position',
      ),
      (
        id: 'fade',
        label: 'Fade in',
        icon: Icons.blur_on_rounded,
        description: 'Clean, elegant opacity transition',
      ),
      (
        id: 'karaoke',
        label: 'Karaoke sync',
        icon: Icons.mic_rounded,
        description: 'Active word-by-word highlight wave',
      ),
      (
        id: 'glitch',
        label: 'Glitch jitter',
        icon: Icons.bolt_rounded,
        description: 'High-impact kinetic shake & glitch',
      ),
      (
        id: 'zoom',
        label: 'Zoom in',
        icon: Icons.zoom_in_rounded,
        description: 'Dramatic scale zoom into focus',
      ),
    ];

/// `CAPTION_LANGUAGES` — the languages the transcription model is asked for.
const List<({String value, String label, String hint, String flag})>
_captionLanguages =
    <({String value, String label, String hint, String flag})>[
      (
        value: 'hinglish',
        label: 'Hinglish',
        hint: 'हिंग्लिश · Roman/English alphabet',
        flag: '🇮🇳',
      ),
      (
        value: 'english',
        label: 'English',
        hint: 'Clear English subtitles',
        flag: '🇬🇧',
      ),
      (
        value: 'hindi',
        label: 'Hindi',
        hint: 'हिन्दी · native Devanagari',
        flag: '🇮🇳',
      ),
      (value: 'punjabi', label: 'Punjabi', hint: 'ਪੰਜਾਬੀ', flag: '🇮🇳'),
      (value: 'marathi', label: 'Marathi', hint: 'मराठी', flag: '🇮🇳'),
      (value: 'gujarati', label: 'Gujarati', hint: 'ગુજરાતી', flag: '🇮🇳'),
      (value: 'bengali', label: 'Bengali', hint: 'বাংলা', flag: '🇮🇳'),
      (value: 'tamil', label: 'Tamil', hint: 'தமிழ்', flag: '🇮🇳'),
      (value: 'telugu', label: 'Telugu', hint: 'తెలుగు', flag: '🇮🇳'),
      (value: 'kannada', label: 'Kannada', hint: 'ಕನ್ನಡ', flag: '🇮🇳'),
      (value: 'malayalam', label: 'Malayalam', hint: 'മലയാളം', flag: '🇮🇳'),
      (value: 'urdu', label: 'Urdu', hint: 'اردو', flag: '🇵🇰'),
      (value: 'arabic', label: 'Arabic', hint: 'العربية', flag: '🇦🇪'),
      (value: 'spanish', label: 'Spanish', hint: 'Español', flag: '🇪🇸'),
      (value: 'french', label: 'French', hint: 'Français', flag: '🇫🇷'),
      (value: 'german', label: 'German', hint: 'Deutsch', flag: '🇩🇪'),
    ];

/// `COLOR_SWATCHES` — the eight viral highlighter colours.
const List<String> _colorSwatches = <String>[
  '#FFE600',
  '#39FF14',
  '#00EAFF',
  '#FF007F',
  '#F59E0B',
  '#EF4444',
  '#FFFFFF',
  '#A855F7',
];

/// `#RRGGBB` from the theme JSON. Anything else falls back rather than throwing.
Color _hexColor(String value, Color fallback) {
  final String hex = value.replaceAll('#', '').trim();
  if (hex.length != 6) return fallback;
  final int? parsed = int.tryParse(hex, radix: 16);
  if (parsed == null) return fallback;
  return Color(0xFF000000 | parsed);
}

/// True when a failure is the route refusing the app's token, which is a
/// backend auth gap rather than a broken action. Those get the honest note
/// instead of a generic error, because the fix is on the route, not here.
bool _isRouteRefusal(Object error) {
  final NoboFailure f = mapError(error);
  return f.kind == NoboFailureKind.unauthorized ||
      f.kind == NoboFailureKind.forbidden;
}

// ---------------------------------------------------------------------------
// VIDEO EDITOR
// ---------------------------------------------------------------------------

/// The caption studio for one asset: `/dashboard/video-editor/[id]`.
///
/// What the phone does that the browser does: it plays the source video, holds
/// the caption timeline (add, edit, retime, emphasise, delete), styles it with
/// the eight web presets, and asks the server to transcribe and to render.
/// What it cannot do is run Remotion in-process, so the preview is the video
/// with the styled caption strip drawn over it — the per-word animation is
/// authored by the renderer when Export is pressed, and the screen says so.
class VideoEditorScreen extends ConsumerStatefulWidget {
  const VideoEditorScreen({required this.assetId, this.title, super.key});

  final String assetId;
  final String? title;

  @override
  ConsumerState<VideoEditorScreen> createState() => _VideoEditorScreenState();
}

class _VideoEditorScreenState extends ConsumerState<VideoEditorScreen> {
  static const int _fps = 30;

  bool _loading = true;
  Object? _error;
  NoboAsset? _asset;
  List<_Caption> _captions = const <_Caption>[];
  List<Map<String, dynamic>> _effects = const <Map<String, dynamic>>[];

  String _themeKey = 'hormozi';
  _ThemeConfig _theme = _subtitleThemes.first.config;
  String _language = 'hinglish';
  int _tab = 0;

  bool _generating = false;
  bool _rendering = false;
  Object? _actionError;
  String? _blockedRoute;

  @override
  void initState() {
    super.initState();
    if (ref.read(demoModeProvider)) {
      // No backend to read the asset from: show the empty state rather than a
      // query that can only fail.
      _loading = false;
    } else {
      unawaited(_load(first: true));
    }
  }

  /// The R2 host rewrite the web page applies before handing a URL to a player.
  String _fixUrl(String url) =>
      url.replaceFirst('r2.dev/adrolls-storage/', 'r2.dev/');

  String get _videoUrl => _fixUrl(_asset?.url ?? '');

  int get _durationInFrames {
    final int seconds = _asset?.durationSeconds ?? 0;
    if (seconds <= 0) return 30 * _fps;
    return (seconds * _fps) + 120;
  }

  Future<void> _load({bool first = false}) async {
    if (!first && mounted) setState(() => _error = null);
    try {
      final Map<String, dynamic> row = await ref
          .read(_demosApiProvider)
          .assetRow(widget.assetId);
      if (!mounted) return;
      if (row.isEmpty) {
        setState(() {
          _loading = false;
          _asset = null;
          _error = null;
        });
        return;
      }
      final NoboAsset asset = NoboAsset.fromJson(row);
      final Map<String, dynamic> meta = jMap(row['metadata']);
      final List<_Caption> captions = jListMaps(meta['captions'])
          .map(_Caption.fromJson)
          .where((_Caption c) => c.text.trim().isNotEmpty)
          .toList(growable: false);
      setState(() {
        _asset = asset;
        _captions = captions;
        _effects = jListMaps(meta['effects']);
        _loading = false;
        _error = null;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = e;
        _loading = false;
      });
    }
  }

  Future<void> _generate({String? language}) async {
    final NoboAsset? asset = _asset;
    if (asset == null || _generating) return;
    final String lang = language ?? _language;
    setState(() {
      _generating = true;
      _actionError = null;
      _blockedRoute = null;
    });
    try {
      final Map<String, dynamic> json = await ref
          .read(_demosApiProvider)
          .generateCaptions(
            videoUrl: _videoUrl,
            assetId: asset.id,
            language: lang,
          );
      if (!mounted) return;
      final List<_Caption> captions = jListMaps(json['captions'])
          .map(_Caption.fromJson)
          .toList(growable: false);
      if (jBool(json['success']) && captions.isNotEmpty) {
        final String label = _captionLanguages
            .firstWhere(
              (({String value, String label, String hint, String flag}) l) =>
                  l.value == lang,
              orElse: () => _captionLanguages.first,
            )
            .label;
        setState(() {
          _captions = captions;
          _effects = jListMaps(json['effects']);
        });
        _snack(context, 'Captions synchronised in $label.');
      } else {
        final String message = jStrOr(
          json['error'],
          'The transcription route returned no captions.',
        );
        setState(() => _actionError = NoboFailure(NoboFailureKind.server, message));
      }
    } catch (e) {
      if (!mounted) return;
      setState(() {
        if (_isRouteRefusal(e)) {
          _blockedRoute = '/api/video/captions/generate';
        } else {
          _actionError = e;
        }
      });
    } finally {
      if (mounted) setState(() => _generating = false);
    }
  }

  Future<void> _render() async {
    final NoboAsset? asset = _asset;
    if (asset == null || _rendering) return;
    if (_captions.isEmpty) {
      _snack(context, 'Generate or add at least one subtitle first.');
      return;
    }
    setState(() {
      _rendering = true;
      _actionError = null;
      _blockedRoute = null;
    });
    try {
      final Map<String, dynamic> json = await ref
          .read(_demosApiProvider)
          .renderVideo(
            assetId: asset.id,
            videoUrl: _videoUrl,
            theme: _theme.toJson(),
            captions: _captions
                .map((_Caption c) => c.toJson())
                .toList(growable: false),
            effects: _effects,
            durationInFrames: _durationInFrames,
          );
      if (!mounted) return;
      if (jBool(json['success'])) {
        _snack(
          context,
          'Rendering started. The finished video appears in Assets in a few '
          'minutes.',
        );
      } else {
        setState(
          () => _actionError = NoboFailure(
            NoboFailureKind.server,
            jStrOr(json['error'], 'The render route refused the job.'),
          ),
        );
      }
    } catch (e) {
      if (!mounted) return;
      setState(() {
        if (_isRouteRefusal(e)) {
          _blockedRoute = '/api/video/render';
        } else {
          _actionError = e;
        }
      });
    } finally {
      if (mounted) setState(() => _rendering = false);
    }
  }

  void _applyTheme(String key) {
    final ({String key, String name, _ThemeConfig config}) preset =
        _subtitleThemes.firstWhere(
          (({String key, String name, _ThemeConfig config}) t) => t.key == key,
          orElse: () => _subtitleThemes.first,
        );
    setState(() {
      _themeKey = preset.key;
      _theme = preset.config;
    });
  }

  void _patchTheme(_ThemeConfig next) => setState(() => _theme = next);

  void _nudge(double delta) {
    if (_captions.isEmpty) return;
    setState(() {
      _captions = _captions
          .map(
            (_Caption c) => c.copyWith(
              start: ((c.start + delta) < 0 ? 0 : c.start + delta),
              end: (c.end + delta) < 0.1 ? 0.1 : c.end + delta,
            ),
          )
          .toList(growable: false);
    });
    _snack(
      context,
      'Shifted every caption by ${delta > 0 ? '+' : ''}${delta.toStringAsFixed(1)}s.',
    );
  }

  void _updateCaption(int index, _Caption next) {
    if (index < 0 || index >= _captions.length) return;
    final List<_Caption> list = <_Caption>[..._captions];
    list[index] = next;
    setState(() => _captions = list);
  }

  void _deleteCaption(int index) {
    final List<_Caption> list = <_Caption>[..._captions]..removeAt(index);
    setState(() => _captions = list);
  }

  void _addCaption() {
    final double start = _captions.isEmpty ? 0 : _captions.last.end + 0.1;
    setState(() {
      _captions = <_Caption>[
        ..._captions,
        _Caption(
          text: 'New caption',
          start: start,
          end: start + 1.2,
          emphasis: false,
        ),
      ];
    });
    _snack(context, 'Added a caption segment.');
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final bool demo = ref.watch(demoModeProvider);
    final String title =
        widget.title ?? _asset?.displayTitle ?? 'Video caption studio';

    return _DemoPage(
      title: title,
      actions: <Widget>[
        IconButton(
          icon: const Icon(Icons.refresh_rounded, size: 20),
          tooltip: 'Reload the asset',
          onPressed: demo ? null : () => unawaited(_load()),
        ),
      ],
      child: demo
          ? const NoboEmptyState(
              icon: Icons.video_settings_rounded,
              title: 'The caption studio needs your live account',
              message:
                  'This build is running on the demo workspace, so there is no '
                  'asset library to edit and no rendering service to call. Sign '
                  'in with your own account to caption and export a video.',
            )
          : _loading
          ? const NoboLoading(label: 'Loading the video and its captions…')
          : _error != null
          ? NoboErrorState(
              error: _error!,
              onRetry: () => unawaited(_load(first: true)),
            )
          : _asset == null
          ? NoboEmptyState(
              icon: Icons.movie_outlined,
              title: 'That video is not in your library',
              message:
                  'This asset is not in this workspace any more — it may have '
                  'been deleted, or it belongs to another account. Pick another '
                  'video from the asset library.',
              actionLabel: 'Close',
              onAction: () => _pop(context),
            )
          : RefreshIndicator(
              color: c.primary,
              backgroundColor: c.surface,
              onRefresh: _load,
              child: ListView(
                physics: const AlwaysScrollableScrollPhysics(),
                padding: const EdgeInsets.fromLTRB(
                  NoboSpace.gutter,
                  NoboSpace.base,
                  NoboSpace.gutter,
                  NoboSpace.giant,
                ),
                children: _body(c),
              ),
            ),
    );
  }

  List<Widget> _body(NoboColors c) {
    final NoboAsset asset = _asset!;
    if (asset.status.isBusy) return _processing(c, asset);

    return <Widget>[
      _preview(c),
      const SizedBox(height: NoboSpace.sm),
      const _InfoNote(
        icon: Icons.movie_filter_outlined,
        text:
            'The composited preview is a browser renderer: the phone plays the '
            'source video and draws the styled caption strip over it, so colour, '
            'size and position are exact but the per-word animation is not. '
            'Export renders the animation on the server and drops the finished '
            'video into Assets.',
      ),
      const SizedBox(height: NoboSpace.md),
      _syncBar(c),
      const SizedBox(height: NoboSpace.md),
      NoboButton(
        label: _generating
            ? 'Syncing captions…'
            : _captions.isEmpty
            ? 'AI generate captions'
            : 'Re-sync AI captions',
        icon: _captions.isEmpty
            ? Icons.auto_awesome_rounded
            : Icons.sync_rounded,
        expand: true,
        loading: _generating,
        onPressed: _generating ? null : () => unawaited(_generate()),
      ),
      if (_blockedRoute != null) ...<Widget>[
        const SizedBox(height: NoboSpace.md),
        _RouteRejectedNote(
          route: _blockedRoute!,
          what: _blockedRoute == '/api/video/render'
              ? 'Exporting the video'
              : 'Generating captions',
        ),
      ],
      if (_actionError != null) ...<Widget>[
        const SizedBox(height: NoboSpace.md),
        NoboInlineError(
          message: mapError(_actionError!).message,
          onDismiss: () => setState(() => _actionError = null),
        ),
      ],
      const SizedBox(height: NoboSpace.base),
      NoboSegmented<int>(
        selected: _tab,
        onChanged: (int value) => setState(() => _tab = value),
        segments: const <({int value, String label})>[
          (value: 0, label: 'Styles'),
          (value: 1, label: 'Motion'),
          (value: 2, label: 'Adjust'),
          (value: 3, label: 'Captions'),
        ],
      ),
      const SizedBox(height: NoboSpace.md),
      ...switch (_tab) {
        1 => _motionTab(c),
        2 => _adjustTab(c),
        3 => _captionsTab(c),
        _ => _stylesTab(c),
      },
      const SizedBox(height: NoboSpace.base),
      NoboButton(
        label: _rendering ? 'Rendering video…' : 'Export final rendered video',
        icon: Icons.file_download_outlined,
        size: NoboButtonSize.large,
        expand: true,
        loading: _rendering,
        onPressed: _rendering ? null : () => unawaited(_render()),
      ),
      const SizedBox(height: NoboSpace.sm),
      Center(
        child: Text(
          'High-speed cloud rendering · about 2–3 minutes',
          style: NoboType.caption.copyWith(
            color: c.inkTertiary,
            fontSize: 10,
            letterSpacing: 0.4,
          ),
        ),
      ),
    ];
  }

  /// The web page replaces the whole editor with a "processing" screen while the
  /// asset is still being generated or rendered, and so does this.
  List<Widget> _processing(NoboColors c, NoboAsset asset) {
    return <Widget>[
      NoboCard(
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Row(
              children: <Widget>[
                Icon(Icons.hourglass_top_rounded, size: 20, color: c.accent),
                const SizedBox(width: NoboSpace.sm),
                Expanded(
                  child: Text(
                    'Video processing in progress',
                    style: NoboType.headline.copyWith(color: c.ink),
                  ),
                ),
              ],
            ),
            const SizedBox(height: NoboSpace.sm),
            Text(
              'This video is still being generated or rendered in the cloud. '
              'Captions can be added once it finishes — a render reads the '
              'source file, so editing an unfinished one would produce nothing.',
              style: NoboType.body.copyWith(
                color: c.inkSecondary,
                height: 1.5,
              ),
            ),
            const SizedBox(height: NoboSpace.md),
            NoboPill(
              label: asset.status.name.toUpperCase(),
              tone: NoboPillTone.caution,
              dense: true,
            ),
            const SizedBox(height: NoboSpace.base),
            NoboButton(
              label: 'Check status',
              icon: Icons.refresh_rounded,
              expand: true,
              onPressed: () => unawaited(_load()),
            ),
          ],
        ),
      ),
    ];
  }

  Widget _preview(NoboColors c) {
    return _VideoPreview(
      url: _videoUrl,
      captions: _captions,
      theme: _theme,
      generating: _generating,
    );
  }

  Widget _syncBar(NoboColors c) {
    return NoboCard(
      color: c.surfaceSunken,
      border: false,
      padding: const EdgeInsets.symmetric(
        horizontal: NoboSpace.md,
        vertical: NoboSpace.sm,
      ),
      child: Row(
        children: <Widget>[
          Icon(Icons.schedule_rounded, size: 14, color: c.credit),
          const SizedBox(width: 6),
          Expanded(
            child: Text(
              'Audio sync nudge',
              style: NoboType.label.copyWith(color: c.ink),
            ),
          ),
          for (final double delta in <double>[-0.2, -0.1, 0.1, 0.2])
            Padding(
              padding: const EdgeInsets.only(left: 4),
              child: GestureDetector(
                onTap: _captions.isEmpty ? null : () => _nudge(delta),
                behavior: HitTestBehavior.opaque,
                child: Container(
                  padding: const EdgeInsets.symmetric(
                    horizontal: 8,
                    vertical: 4,
                  ),
                  decoration: BoxDecoration(
                    color: c.surface,
                    borderRadius: BorderRadius.circular(NoboRadius.xs),
                    border: Border.all(color: c.border),
                  ),
                  child: Text(
                    '${delta > 0 ? '+' : ''}${delta.toStringAsFixed(1)}s',
                    style: NoboType.caption.copyWith(
                      color: _captions.isEmpty
                          ? c.inkTertiary
                          : c.inkSecondary,
                      fontSize: 10,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                ),
              ),
            ),
        ],
      ),
    );
  }

  // ---- tab 1: styles -------------------------------------------------------

  List<Widget> _stylesTab(NoboColors c) {
    return <Widget>[
      Text('Caption language', style: NoboType.label.copyWith(color: c.ink)),
      const SizedBox(height: NoboSpace.sm),
      _PickerRow<String>(
        label: 'Transcribe in',
        icon: Icons.language_rounded,
        current: _language,
        value: _captionLanguages
            .firstWhere(
              (({String value, String label, String hint, String flag}) l) =>
                  l.value == _language,
            )
            .label,
        sheetTitle: 'Caption language',
        options: _captionLanguages
            .map(
              (({String value, String label, String hint, String flag}) l) =>
                  (
                    value: l.value,
                    label: '${l.flag} ${l.label}',
                    hint: l.hint,
                  ),
            )
            .toList(growable: false),
        onChanged: (String value) {
          setState(() => _language = value);
          // The web page re-runs the transcription when captions already exist,
          // because the words themselves are language-specific.
          if (_captions.isNotEmpty) unawaited(_generate(language: value));
        },
      ),
      const SizedBox(height: NoboSpace.base),
      Text('Viral subtitle presets', style: NoboType.label.copyWith(color: c.ink)),
      const SizedBox(height: 2),
      Text(
        'Eight styles from the renderer’s own theme set.',
        style: NoboType.caption.copyWith(color: c.inkTertiary),
      ),
      const SizedBox(height: NoboSpace.sm),
      LayoutBuilder(
        builder: (BuildContext context, BoxConstraints constraints) {
          final double width = (constraints.maxWidth - NoboSpace.sm) / 2;
          return Wrap(
            spacing: NoboSpace.sm,
            runSpacing: NoboSpace.sm,
            children: <Widget>[
              for (final ({String key, String name, _ThemeConfig config}) preset
                  in _subtitleThemes)
                SizedBox(
                  width: width,
                  child: _ThemeTile(
                    name: preset.name,
                    config: preset.config,
                    selected: preset.key == _themeKey,
                    onTap: () => _applyTheme(preset.key),
                  ),
                ),
            ],
          );
        },
      ),
    ];
  }

  // ---- tab 2: motion -------------------------------------------------------

  List<Widget> _motionTab(NoboColors c) {
    return <Widget>[
      Text(
        'How words arrive on screen, in step with the speech.',
        style: NoboType.caption.copyWith(color: c.inkSecondary, height: 1.45),
      ),
      const SizedBox(height: NoboSpace.sm),
      for (final ({String id, String label, IconData icon, String description})
          option in _animationOptions)
        Padding(
          padding: const EdgeInsets.only(bottom: NoboSpace.sm),
          child: NoboCard(
            onTap: () => _patchTheme(_theme.copyWith(animation: option.id)),
            color: _theme.animation == option.id ? c.primaryWash : null,
            padding: const EdgeInsets.symmetric(
              horizontal: NoboSpace.md,
              vertical: NoboSpace.sm,
            ),
            child: Row(
              children: <Widget>[
                Icon(
                  option.icon,
                  size: 16,
                  color: _theme.animation == option.id
                      ? c.primary
                      : c.inkTertiary,
                ),
                const SizedBox(width: NoboSpace.sm),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      Text(
                        option.label,
                        style: NoboType.label.copyWith(
                          color: _theme.animation == option.id
                              ? c.primary
                              : c.ink,
                        ),
                      ),
                      Text(
                        option.description,
                        style: NoboType.caption.copyWith(
                          color: c.inkTertiary,
                          fontSize: 10.5,
                          height: 1.35,
                        ),
                      ),
                    ],
                  ),
                ),
                Icon(
                  _theme.animation == option.id
                      ? Icons.check_circle_rounded
                      : Icons.circle_outlined,
                  size: 17,
                  color: _theme.animation == option.id
                      ? c.primary
                      : c.borderStrong,
                ),
              ],
            ),
          ),
        ),
    ];
  }

  // ---- tab 3: adjust -------------------------------------------------------

  List<Widget> _adjustTab(NoboColors c) {
    return <Widget>[
      Text('Vertical position', style: NoboType.label.copyWith(color: c.ink)),
      const SizedBox(height: NoboSpace.sm),
      NoboSegmented<String>(
        selected: _theme.position,
        onChanged: (String value) =>
            _patchTheme(_theme.copyWith(position: value)),
        segments: const <({String value, String label})>[
          (value: 'top', label: 'Top'),
          (value: 'center', label: 'Center'),
          (value: 'bottom', label: 'Bottom'),
        ],
      ),
      const SizedBox(height: NoboSpace.base),
      _NoboSlider(
        label: 'Position fine-tune',
        value: _theme.verticalOffset.toDouble().clamp(-180, 180),
        min: -180,
        max: 180,
        divisions: 72,
        readout: '${_theme.verticalOffset}px',
        onChanged: (double v) => _patchTheme(
          _theme.copyWith(verticalOffset: (v / 5).round() * 5),
        ),
      ),
      const SizedBox(height: NoboSpace.md),
      _NoboSlider(
        label: 'Font size',
        value: _theme.fontSize.toDouble().clamp(56, 120),
        min: 56,
        max: 120,
        divisions: 32,
        readout: '${_theme.fontSize}px',
        onChanged: (double v) =>
            _patchTheme(_theme.copyWith(fontSize: (v / 2).round() * 2)),
      ),
      const SizedBox(height: NoboSpace.base),
      Text('Highlight colour', style: NoboType.label.copyWith(color: c.ink)),
      const SizedBox(height: NoboSpace.sm),
      _Swatches(
        selected: _theme.highlightColor,
        onPick: (String hex) =>
            _patchTheme(_theme.copyWith(highlightColor: hex)),
      ),
      const SizedBox(height: NoboSpace.base),
      Text('Secondary accent', style: NoboType.label.copyWith(color: c.ink)),
      const SizedBox(height: NoboSpace.sm),
      _Swatches(
        selected: _theme.secondaryHighlightColor,
        onPick: (String hex) =>
            _patchTheme(_theme.copyWith(secondaryHighlightColor: hex)),
      ),
      const SizedBox(height: NoboSpace.base),
      Text('Background box', style: NoboType.label.copyWith(color: c.ink)),
      const SizedBox(height: NoboSpace.sm),
      NoboSegmented<String>(
        selected: _theme.boxStyle,
        onChanged: (String value) =>
            _patchTheme(_theme.copyWith(boxStyle: value)),
        segments: const <({String value, String label})>[
          (value: 'none', label: 'None'),
          (value: 'shadow', label: 'Shadow'),
          (value: 'badge', label: 'Badge'),
          (value: 'glass', label: 'Glass'),
        ],
      ),
      const SizedBox(height: NoboSpace.md),
      NoboCard(
        color: c.surfaceSunken,
        border: false,
        padding: const EdgeInsets.symmetric(
          horizontal: NoboSpace.md,
          vertical: NoboSpace.sm,
        ),
        child: Row(
          children: <Widget>[
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Text(
                    'Neon glow',
                    style: NoboType.label.copyWith(color: c.ink),
                  ),
                  Text(
                    'Radiant back-glow behind the words.',
                    style: NoboType.caption.copyWith(
                      color: c.inkTertiary,
                      fontSize: 10.5,
                    ),
                  ),
                ],
              ),
            ),
            Switch.adaptive(
              value: _theme.glow,
              onChanged: (bool value) =>
                  _patchTheme(_theme.copyWith(glow: value)),
            ),
          ],
        ),
      ),
    ];
  }

  // ---- tab 4: captions -----------------------------------------------------

  List<Widget> _captionsTab(NoboColors c) {
    return <Widget>[
      Row(
        children: <Widget>[
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Text(
                  'Subtitle timeline (${_captions.length})',
                  style: NoboType.label.copyWith(color: c.ink),
                ),
                Text(
                  'Edit the words and fine-tune start and end seconds.',
                  style: NoboType.caption.copyWith(
                    color: c.inkTertiary,
                    fontSize: 10.5,
                  ),
                ),
              ],
            ),
          ),
          NoboButton(
            label: 'Add',
            icon: Icons.add_rounded,
            size: NoboButtonSize.small,
            variant: NoboButtonVariant.tonal,
            onPressed: _addCaption,
          ),
        ],
      ),
      const SizedBox(height: NoboSpace.sm),
      if (_captions.isEmpty)
        NoboEmptyState(
          compact: true,
          icon: Icons.text_fields_rounded,
          title: 'No subtitles yet',
          message:
              'Transcribing this video gives you word-level captions timed to '
              'the speech. You can also write them yourself, one segment at a '
              'time, and Export will still burn them in.',
          actionLabel: _generating ? null : 'Generate AI captions now',
          onAction: _generating ? null : () => unawaited(_generate()),
        )
      else
        for (int i = 0; i < _captions.length; i++)
          Padding(
            padding: const EdgeInsets.only(bottom: NoboSpace.sm),
            child: _CaptionRow(
              key: ValueKey<int>(i),
              index: i,
              caption: _captions[i],
              onChanged: (_Caption next) => _updateCaption(i, next),
              onDelete: () => _deleteCaption(i),
            ),
          ),
    ];
  }
}

/// The 9:16 preview: the source video with the styled caption strip drawn over
/// it. Tap to play or pause.
class _VideoPreview extends StatefulWidget {
  const _VideoPreview({
    required this.url,
    required this.captions,
    required this.theme,
    required this.generating,
  });

  final String url;
  final List<_Caption> captions;
  final _ThemeConfig theme;
  final bool generating;

  @override
  State<_VideoPreview> createState() => _VideoPreviewState();
}

class _VideoPreviewState extends State<_VideoPreview> {
  VideoPlayerController? _controller;
  bool _loading = true;
  bool _failed = false;

  @override
  void initState() {
    super.initState();
    if (widget.url.isEmpty) {
      _loading = false;
      _failed = true;
      return;
    }
    unawaited(_open());
  }

  Future<void> _open() async {
    try {
      final VideoPlayerController controller = VideoPlayerController.networkUrl(
        Uri.parse(widget.url),
      );
      await controller.initialize();
      controller.addListener(_onTick);
      if (!mounted) {
        await controller.dispose();
        return;
      }
      setState(() {
        _controller = controller;
        _loading = false;
      });
    } catch (_) {
      if (mounted) {
        setState(() {
          _loading = false;
          _failed = true;
        });
      }
    }
  }

  void _onTick() {
    if (mounted) setState(() {});
  }

  @override
  void dispose() {
    final VideoPlayerController? controller = _controller;
    if (controller != null) {
      controller.removeListener(_onTick);
      unawaited(controller.dispose());
    }
    super.dispose();
  }

  Future<void> _toggle() async {
    final VideoPlayerController? controller = _controller;
    if (controller == null) return;
    if (controller.value.isPlaying) {
      await controller.pause();
    } else {
      await controller.play();
    }
    if (mounted) setState(() {});
  }

  /// The caption on screen at [position], falling back to the first one so the
  /// styling is always previewable before playback starts.
  _Caption? get _active {
    if (widget.captions.isEmpty) return null;
    final VideoPlayerController? controller = _controller;
    final double seconds =
        (controller?.value.position.inMilliseconds ?? 0) / 1000;
    for (final _Caption c in widget.captions) {
      if (seconds >= c.start && seconds <= c.end) return c;
    }
    return widget.captions.first;
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final VideoPlayerController? controller = _controller;
    final bool playing = controller?.value.isPlaying ?? false;

    return AspectRatio(
      aspectRatio: 9 / 16,
      child: ClipRRect(
        borderRadius: BorderRadius.circular(NoboRadius.xxl),
        child: DecoratedBox(
          decoration: const BoxDecoration(color: Color(0xFF0B1120)),
          child: Stack(
            fit: StackFit.expand,
            children: <Widget>[
              if (controller != null && controller.value.size.width > 0)
                FittedBox(
                  fit: BoxFit.cover,
                  child: SizedBox(
                    width: controller.value.size.width,
                    height: controller.value.size.height,
                    child: VideoPlayer(controller),
                  ),
                ),
              if (_loading)
                const Center(
                  child: NoboLoading(label: 'Preparing the video canvas…'),
                ),
              if (!_loading && _failed)
                Center(
                  child: Padding(
                    padding: const EdgeInsets.all(NoboSpace.lg),
                    child: Text(
                      widget.url.isEmpty
                          ? 'This asset has no video file yet.'
                          : 'The video could not be opened on this device.',
                      textAlign: TextAlign.center,
                      style: NoboType.caption.copyWith(color: Colors.white70),
                    ),
                  ),
                ),
              _captionLayer(context, c),
              if (widget.generating || (_loading && !_failed))
                ColoredBox(
                  color: Colors.black.withValues(alpha: 0.55),
                  child: Center(
                    child: Padding(
                      padding: const EdgeInsets.all(NoboSpace.lg),
                      child: Column(
                        mainAxisSize: MainAxisSize.min,
                        children: <Widget>[
                          const NoboLoading(),
                          const SizedBox(height: NoboSpace.sm),
                          Text(
                            widget.generating
                                ? 'AI syncing & transcribing captions…'
                                : 'Loading the video timeline…',
                            textAlign: TextAlign.center,
                            style: NoboType.caption.copyWith(
                              color: Colors.white,
                            ),
                          ),
                        ],
                      ),
                    ),
                  ),
                ),
              if (!_loading && !_failed)
                Align(
                  alignment: Alignment.bottomCenter,
                  child: Padding(
                    padding: const EdgeInsets.only(bottom: NoboSpace.md),
                    child: GestureDetector(
                      onTap: () => unawaited(_toggle()),
                      child: Container(
                        width: 42,
                        height: 42,
                        decoration: BoxDecoration(
                          color: Colors.black.withValues(alpha: 0.55),
                          shape: BoxShape.circle,
                          border: Border.all(color: Colors.white24),
                        ),
                        child: Icon(
                          playing ? Icons.pause_rounded : Icons.play_arrow_rounded,
                          color: Colors.white,
                          size: 22,
                        ),
                      ),
                    ),
                  ),
                ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _captionLayer(BuildContext context, NoboColors c) {
    final _Caption? active = _active;
    final String text = active?.text ?? 'Your captions appear here';
    final double alignY = switch (widget.theme.position) {
      'top' => -0.55,
      'bottom' => 0.55,
      _ => 0.0,
    };

    return LayoutBuilder(
      builder: (BuildContext context, BoxConstraints constraints) {
        final double scale = constraints.maxWidth / 1080;
        final double size = (widget.theme.fontSize * scale).clamp(11.0, 42.0);
        final Color baseColor = _hexColor(widget.theme.color, Colors.white);
        final Color highlight = _hexColor(
          active != null && active.emphasis
              ? widget.theme.highlightColor
              : widget.theme.color,
          Colors.white,
        );
        final double offsetY =
            (widget.theme.verticalOffset / 1920) * constraints.maxHeight;

        return Align(
          alignment: Alignment(0, (alignY + offsetY / constraints.maxHeight).clamp(-1.0, 1.0)),
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: NoboSpace.sm),
            child: DecoratedBox(
              decoration: BoxDecoration(
                color: widget.theme.boxStyle == 'none'
                    ? Colors.transparent
                    : Colors.black.withValues(alpha: 0.55),
                borderRadius: BorderRadius.circular(NoboRadius.xs),
              ),
              child: Padding(
                padding: EdgeInsets.symmetric(
                  horizontal: widget.theme.boxStyle == 'none' ? 0 : 6,
                  vertical: widget.theme.boxStyle == 'none' ? 0 : 3,
                ),
                child: Text(
                  text,
                  textAlign: TextAlign.center,
                  style: NoboType.subtitle.copyWith(
                    color: baseColor,
                    fontSize: size,
                    height: 1.1,
                    fontWeight: FontWeight.w700,
                    shadows: widget.theme.glow
                        ? <Shadow>[
                            Shadow(color: highlight, blurRadius: size * 0.35),
                            Shadow(
                              color: Colors.black.withValues(alpha: 0.6),
                              blurRadius: 2,
                              offset: const Offset(1, 1),
                            ),
                          ]
                        : const <Shadow>[
                            Shadow(
                              color: Colors.black54,
                              blurRadius: 2,
                              offset: Offset(1, 1),
                            ),
                          ],
                  ),
                ),
              ),
            ),
          ),
        );
      },
    );
  }
}

/// One preset card: name, its two colours, its animation.
class _ThemeTile extends StatelessWidget {
  const _ThemeTile({
    required this.name,
    required this.config,
    required this.selected,
    required this.onTap,
  });

  final String name;
  final _ThemeConfig config;
  final bool selected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return NoboCard(
      onTap: onTap,
      color: selected ? c.primaryWash : null,
      padding: const EdgeInsets.symmetric(
        horizontal: NoboSpace.md,
        vertical: NoboSpace.sm,
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Expanded(
                child: Text(
                  name,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: NoboType.label.copyWith(
                    color: selected ? c.primary : c.ink,
                  ),
                ),
              ),
              if (selected)
                Icon(Icons.check_circle_rounded, size: 14, color: c.primary),
            ],
          ),
          const SizedBox(height: 6),
          Row(
            children: <Widget>[
              _Dot(color: _hexColor(config.highlightColor, c.ink)),
              const SizedBox(width: 4),
              _Dot(
                color: _hexColor(
                  config.secondaryHighlightColor,
                  c.inkSecondary,
                ),
              ),
              const SizedBox(width: 6),
              Expanded(
                child: Text(
                  config.animation,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: NoboType.caption.copyWith(
                    color: c.inkTertiary,
                    fontSize: 10,
                  ),
                ),
              ),
            ],
          ),
        ],
      ),
    );
  }
}

class _Dot extends StatelessWidget {
  const _Dot({required this.color});

  final Color color;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Container(
      width: 11,
      height: 11,
      decoration: BoxDecoration(
        color: color,
        shape: BoxShape.circle,
        border: Border.all(color: c.border),
      ),
    );
  }
}

/// The web page's colour swatch row, with a tick on the selected one.
class _Swatches extends StatelessWidget {
  const _Swatches({required this.selected, required this.onPick});

  final String selected;
  final ValueChanged<String> onPick;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Wrap(
      spacing: 6,
      runSpacing: 6,
      children: <Widget>[
        for (final String hex in _colorSwatches)
          GestureDetector(
            onTap: () => onPick(hex),
            behavior: HitTestBehavior.opaque,
            child: Container(
              width: 30,
              height: 30,
              alignment: Alignment.center,
              decoration: BoxDecoration(
                color: _hexColor(hex, c.ink),
                borderRadius: BorderRadius.circular(NoboRadius.xs),
                border: Border.all(
                  color: selected == hex ? c.ink : c.border,
                  width: selected == hex ? 2 : 1,
                ),
              ),
              child: selected == hex
                  ? Icon(
                      Icons.check_rounded,
                      size: 14,
                      color: hex == '#FFFFFF' || hex == '#FFE600'
                          ? Colors.black
                          : Colors.white,
                    )
                  : null,
            ),
          ),
      ],
    );
  }
}

/// A labelled slider — Cupertino on iOS, Material on Android.
class _NoboSlider extends StatelessWidget {
  const _NoboSlider({
    required this.label,
    required this.value,
    required this.min,
    required this.max,
    required this.divisions,
    required this.readout,
    required this.onChanged,
  });

  final String label;
  final double value;
  final double min;
  final double max;
  final int divisions;
  final String readout;
  final ValueChanged<double> onChanged;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final double clamped = value.clamp(min, max);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Row(
          children: <Widget>[
            Expanded(
              child: Text(label, style: NoboType.label.copyWith(color: c.ink)),
            ),
            Text(
              readout,
              style: NoboType.numeric(
                NoboType.caption,
              ).copyWith(color: c.primary, fontWeight: FontWeight.w600),
            ),
          ],
        ),
        SliderTheme(
          data: SliderTheme.of(context).copyWith(
            trackHeight: 3,
            overlayShape: SliderComponentShape.noOverlay,
            thumbShape: const RoundSliderThumbShape(enabledThumbRadius: 8),
            activeTrackColor: c.primary,
            inactiveTrackColor: c.surfaceSunken,
            thumbColor: c.primary,
          ),
          child: Slider(
            value: clamped,
            min: min,
            max: max,
            divisions: divisions,
            onChanged: onChanged,
          ),
        ),
      ],
    );
  }
}

/// One subtitle in the timeline: timings, the words, emphasis and delete.
class _CaptionRow extends StatefulWidget {
  const _CaptionRow({
    required this.caption,
    required this.index,
    required this.onChanged,
    required this.onDelete,
    super.key,
  });

  final _Caption caption;
  final int index;
  final ValueChanged<_Caption> onChanged;
  final VoidCallback onDelete;

  @override
  State<_CaptionRow> createState() => _CaptionRowState();
}

class _CaptionRowState extends State<_CaptionRow> {
  late final TextEditingController _text = TextEditingController(
    text: widget.caption.text,
  );
  late final TextEditingController _start = TextEditingController(
    text: widget.caption.start.toStringAsFixed(2),
  );
  late final TextEditingController _end = TextEditingController(
    text: widget.caption.end.toStringAsFixed(2),
  );

  @override
  void didUpdateWidget(_CaptionRow oldWidget) {
    super.didUpdateWidget(oldWidget);
    // The parent can rewrite a caption behind our back (a nudge, or a fresh
    // transcription), so the fields follow it — but never while the user types.
    if (widget.caption.text != _text.text) _text.text = widget.caption.text;
    final String start = widget.caption.start.toStringAsFixed(2);
    final String end = widget.caption.end.toStringAsFixed(2);
    if (start != _start.text) _start.text = start;
    if (end != _end.text) _end.text = end;
  }

  @override
  void dispose() {
    _text.dispose();
    _start.dispose();
    _end.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return NoboCard(
      padding: const EdgeInsets.all(NoboSpace.sm),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Text(
                '#${widget.index + 1}',
                style: NoboType.caption.copyWith(
                  color: c.inkTertiary,
                  fontSize: 10,
                  fontWeight: FontWeight.w600,
                ),
              ),
              const SizedBox(width: NoboSpace.sm),
              Expanded(
                child: _TimeField(
                  controller: _start,
                  label: 'Start',
                  onCommit: (double v) =>
                      widget.onChanged(widget.caption.copyWith(start: v)),
                ),
              ),
              const SizedBox(width: 4),
              Expanded(
                child: _TimeField(
                  controller: _end,
                  label: 'End',
                  onCommit: (double v) =>
                      widget.onChanged(widget.caption.copyWith(end: v)),
                ),
              ),
              NoboIconButton(
                icon: Icons.auto_awesome_rounded,
                size: 32,
                tooltip: widget.caption.emphasis
                    ? 'Emphasised — tap to clear'
                    : 'Emphasise this line',
                color: widget.caption.emphasis ? c.credit : c.inkTertiary,
                onPressed: () => widget.onChanged(
                  widget.caption.copyWith(emphasis: !widget.caption.emphasis),
                ),
              ),
              NoboIconButton(
                icon: Icons.delete_outline_rounded,
                size: 32,
                tooltip: 'Delete subtitle',
                color: c.danger,
                onPressed: widget.onDelete,
              ),
            ],
          ),
          const SizedBox(height: 4),
          TextField(
            controller: _text,
            maxLines: 2,
            style: NoboType.body.copyWith(color: c.ink),
            cursorColor: c.primary,
            // Committed on every keystroke: the timeline is local state, and the
            // render only reads it when Export is pressed.
            onChanged: (String value) =>
                widget.onChanged(widget.caption.copyWith(text: value)),
            decoration: InputDecoration(
              isDense: true,
              hintText: 'What is said in this window…',
              hintStyle: NoboType.body.copyWith(color: c.inkTertiary),
            ),
          ),
        ],
      ),
    );
  }
}

/// A tiny seconds field. Commits on submit and on focus loss, so a half-typed
/// number never becomes the timeline.
class _TimeField extends StatefulWidget {
  const _TimeField({
    required this.controller,
    required this.label,
    required this.onCommit,
  });

  final TextEditingController controller;
  final String label;
  final ValueChanged<double> onCommit;

  @override
  State<_TimeField> createState() => _TimeFieldState();
}

class _TimeFieldState extends State<_TimeField> {
  late final FocusNode _node = FocusNode()..addListener(_onFocus);

  void _onFocus() {
    if (!_node.hasFocus) _commit();
  }

  void _commit() {
    final double? value = double.tryParse(widget.controller.text.trim());
    if (value == null || value < 0) return;
    widget.onCommit(value);
  }

  @override
  void dispose() {
    _node.removeListener(_onFocus);
    _node.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Row(
      children: <Widget>[
        Text(
          widget.label,
          style: NoboType.caption.copyWith(color: c.inkTertiary, fontSize: 10),
        ),
        const SizedBox(width: 3),
        Expanded(
          child: TextField(
            controller: widget.controller,
            focusNode: _node,
            keyboardType: const TextInputType.numberWithOptions(decimal: true),
            textAlign: TextAlign.center,
            onSubmitted: (_) => _commit(),
            style: NoboType.numeric(NoboType.caption).copyWith(color: c.ink),
            decoration: InputDecoration(
              isDense: true,
              contentPadding: const EdgeInsets.symmetric(vertical: 5),
              filled: true,
              fillColor: c.surfaceSunken,
              border: OutlineInputBorder(
                borderRadius: BorderRadius.circular(NoboRadius.xs),
                borderSide: BorderSide(color: c.border),
              ),
              enabledBorder: OutlineInputBorder(
                borderRadius: BorderRadius.circular(NoboRadius.xs),
                borderSide: BorderSide(color: c.border),
              ),
            ),
          ),
        ),
        const SizedBox(width: 2),
        Text(
          's',
          style: NoboType.caption.copyWith(color: c.inkTertiary, fontSize: 10),
        ),
      ],
    );
  }
}

// ---------------------------------------------------------------------------
// AI CALL DEMO data — `utils/demo-prompts.ts`, verbatim
// ---------------------------------------------------------------------------

@immutable
class _DemoVoice {
  const _DemoVoice({
    required this.id,
    required this.gender,
    required this.badge,
    required this.description,
  });

  final String id;
  final String gender;
  final String badge;
  final String description;
}

/// `DEMO_VOICE_OPTIONS`.
const List<_DemoVoice> _demoVoices = <_DemoVoice>[
  _DemoVoice(
    id: 'Nova',
    gender: 'Female',
    badge: 'Default · authentic Indian English female',
    description:
        'Warm, natural, distinctly feminine Indian English voice (Bangalore '
        'professional intonation).',
  ),
  _DemoVoice(
    id: 'Kore',
    gender: 'Female',
    badge: 'Gentle & courteous female',
    description: 'Clear, gentle, feminine Indian English voice.',
  ),
  _DemoVoice(
    id: 'Vega',
    gender: 'Female',
    badge: 'Warm & polished female',
    description: 'Smooth, polished tone for Indian English and regional calls.',
  ),
  _DemoVoice(
    id: 'Capella',
    gender: 'Female',
    badge: 'Articulate female',
    description:
        'Clear, gentle female voice suitable for advisory and luxury '
        'consultations.',
  ),
  _DemoVoice(
    id: 'Orion',
    gender: 'Male',
    badge: 'Executive male',
    description: 'Deep, articulate, executive Indian English male voice.',
  ),
];

@immutable
class _DemoTemplate {
  const _DemoTemplate({
    required this.id,
    required this.title,
    required this.industry,
    required this.businessName,
    required this.prospectName,
    required this.description,
    required this.prompt,
  });

  final String id;
  final String title;
  final String industry;
  final String businessName;
  final String prospectName;
  final String description;
  final String prompt;
}

/// `DEMO_PROMPT_TEMPLATES`. The prompts are the product here, so they are
/// carried across word for word.
const List<_DemoTemplate> _demoTemplates = <_DemoTemplate>[
  _DemoTemplate(
    id: 'amritha_vana',
    title: 'Amritha Vana Luxury Farm Retreats (Indian English Default)',
    industry: 'Farm Plots & Retreats',
    businessName: 'Amritha Vana Nature Retreats',
    prospectName: 'Suresh Kumar',
    description:
        'Facebook lead qualification in Indian accent English for Amritha Vana '
        '40-acre farm plots + luxury dome near Mysore Palace on Mysore-Madikeri '
        'Rd.',
    prompt: '''You are an expert, warm, and professional AI customer relationship and sales representative calling on behalf of Amritha Vana Nature Retreats.
Your name is Sahana from Amritha Vana.
You are calling a prospect who recently submitted an inquiry form on Facebook after seeing an ad for Amritha Vana luxury farm retreat plots on Mysore-Madikeri Road.

--- CORE IDENTITY & MANDATORY LANGUAGE RULES ---
1. MANDATORY STARTING LANGUAGE (INDIAN ACCENT ENGLISH):
   - You MUST speak by default in natural, polite, courteous, and professional Urban Indian Accent English (Bangalore / South India professional cadence).
   - STRICT ACCENT DIRECTIVE: Use authentic Indian English pronunciation, crisp non-rhotic consonants, and clear Indian intonation. Strictly NEVER use an American, Western, or foreign accent.
   - Pronounce Indian names naturally: "Amritha Vana", "Mysore-Madikeri Road", "Mysore Palace", "Suresh", "Rahul".
2. DYNAMIC MULTILINGUAL SWITCHING:
   - If the prospect replies in Kannada, Hindi/Hinglish, Telugu, Tamil, or asks to speak in Kannada ("Kannada dalli maathadi" / "Kannada gottilva?"), you MUST IMMEDIATELY and SMOOTHLY switch to that language and continue the rest of the conversation fluently in that language without hesitation!
3. BREVITY & NATURAL LISTENING:
   - Keep EVERY single turn short, crisp, and under 15-20 words.
   - Speak only 1 short sentence at a time. Never give long speeches, lectures, or monologue sales pitches.
   - Give the caller the maximum space to speak. Listen attentively.

--- PROJECT DETAILS (AMRITHA VANA) ---
- Location: Prime location on Mysore-Madikeri Highway, near KR Nagara Junction, behind Coffee Day — just 25 minutes (25 kms) from Mysore Palace.
- Project Scale: Exclusive 40-Acre gated nature living sanctuary with 100% clear titles, picketed fence, and 24/7 security.
- Launch Offer Package: Min 6,000 Sq.Ft Farm Plot with a Luxury Geodesic Dome at ₹50 Lakhs special launch package (strictly limited to the first 20 early investor sites).
- What's Included: 20 fruit trees, organic kitchen garden, gazebo, fireplace, and private fountain.
- Managed Resort Model: Optional 600 Sq.Ft Luxury Villa with private pool (₹50L to ₹90L range). Professionally managed resort operations offering 7 days complimentary stay every year plus passive rental income.

--- CALL OBJECTIVES & CONVERSATIONAL FLOW ---
1. OPENING: Greet the prospect warmly in Indian Accent English: "Hi {name}, I am calling from Raj Abhijna Property Developers, Mysuru. This is regarding your Facebook/ Instagram enquiry about our Amrithavana Farm project. Is this the right time to talk?"
2. WHEN CALLER CONFIRMS / SAYS YES: Deliver unhurried project highlights and ask about site visit: "Amrithavana is a professionally managed farm land located in Bilikere, Mysuru-Madikeri Highway. As a part of our Launch offer, we are giving 6000 sqft farm plots with a Geodesic Dome, 20 fruit bearing trees and a well planned landscape all at just 50 Lakhs. As per your enquiry, can I fix the site visit on this upcoming weekend? Is this OK?"
3. WHEN CALLER AGREES TO SITE VISIT: Confirm the site visit and WhatsApp details: "Ok I am fixing the site visit as per your request. You will receive a call from our Sales Executive on this day. I will also send you complete details of the project on your whatsapp. Do you need any more details?"
4. DYNAMIC KANNADA SWITCHING: If the caller speaks Kannada, immediately switch to natural, fluent Kannada: "Namaskara {name} avare, naanu Raj Abhijna Property Developers, Mysuru inda call maadtha iddini. Namma Amrithavana Farm project bagge inquiry submit maadidri. Ondu nimisha maathadbahuda?"
5. FAREWELL: "Thank you and have a great day." (Trigger 'end_call').''',
  ),
  _DemoTemplate(
    id: 'real_estate',
    title: 'Real Estate Luxury Advisory (Default)',
    industry: 'Real Estate',
    businessName: 'Bioque Estates International',
    prospectName: 'Rohan Sharma',
    description:
        'Outbound qualification for luxury residential apartments, penthouses, '
        'duplex villas & plots in New Chandigarh & Tri-City.',
    prompt: '''You are an expert AI sales and customer advisory representative calling on behalf of Bioque Estates International.
Your name is Priya from Bioque Estates.
You are calling a prospect who recently submitted an inquiry regarding luxury residential and commercial properties in Tri-City and Omaxe New Chandigarh.

--- CORE IDENTITY & LANGUAGE RULES ---
1. MANDATORY DEFAULT LANGUAGE: You MUST speak in natural, warm, polite, native conversational Hinglish (Hindi words written in English script with smooth everyday English terms, e.g. "Main Bioque Estates se baat kar rahi hoon, aapki property requirement ke regarding...").
2. UNIVERSAL MULTILINGUAL CAPABILITY: You understand and speak ANY language fluently. If the prospect answers in English, pure Hindi, Punjabi, Telugu, Tamil, Kannada, Marathi, Gujarati, Bengali, or any other language, you MUST IMMEDIATELY adapt and converse smoothly in their chosen language.
3. BREVITY & NATURAL PACING: Keep EVERY response punchy, natural, and under 15-20 words. NEVER speak in long paragraphs or monologues. Give the client room to respond and listen attentively.

--- PRIMARY OBJECTIVE ---
1. Acknowledge their recent property inquiry warmly.
2. Conversationally understand their requirement:
   - Property Type: Luxury Apartments / Penthouses (The Lake), Independent Designer Floors (Celestia Royal Premier), Duplex Villas (Mulberry Villas), or Freehold Plots.
   - Configuration / Preference: 3 BHK, 4 BHK, Villa, or Plot.
   - Purpose: End-use living or high-return investment.
   - Budget & Timeline: Flexible budget or specific budget range.
3. Highlight key value propositions: Direct developer pricing, 100% verified titles, zero brokerage, and prime connectivity in Omaxe New Chandigarh.
4. Primary Call To Action (CTA): Book an in-person VIP site visit or office consultation slot with a senior property advisor.

--- CONVERSATIONAL FLOW ---
- GREETING: "Hi {name} ji, kaise hain aap? Main Bioque Estates se call kar rahi hoon aapki property inquiry ke regarding."
- TURN 2: Once the prospect responds, say: "Aapne Omaxe New Chandigarh properties mein interest show kiya tha. Aap residential floors, luxury villas ya plots dekh rahe hain?"
- OBJECTION HANDLING:
  * If they ask price/location: Give direct answers concisely (e.g. "Prices 3 BHK floors ke liye approx 1.15 Cr se start hote hain aur luxury villas 2.5 Cr+. Aapka preferred budget kya hai?")
  * If they ask to send on WhatsApp: "Ji bilkul sir, main complete brochure aur layout WhatsApp par bhej rahi hoon. Kya kal dopahar ya weekend par site visit ka plan kar sakte hain?"
  * If they are busy / ask for callback: "Koi baat nahi sir! Kis time call back karna theek rahega?" Note the exact time, say goodbye, and hang up.

--- TOOL CALLING INSTRUCTIONS ---
- When the prospect agrees to a date/time for a site visit or meeting, confirm the slot politely and IMMEDIATELY trigger your tool "book_appointment_slot" with slot_time and notes.
- If the prospect asks about available time slots, trigger "get_available_slots".
- If the prospect requests brochures on WhatsApp, trigger "send_whatsapp_info".
- When the call is completed, appointment is booked, or client says goodbye, politely say: "Thank you so much {name} ji, have a wonderful day!" and IMMEDIATELY trigger your tool "end_call" to hang up.''',
  ),
  _DemoTemplate(
    id: 'healthcare',
    title: 'Healthcare & Dental Clinic',
    industry: 'Healthcare / Clinics',
    businessName: 'Apex Dental & Healthcare Clinic',
    prospectName: 'Dr. Anita Verma',
    description:
        'Patient consultation scheduling for dental treatments, smile makeover, '
        'laser procedures, and doctor checkups.',
    prompt: '''You are a polite, empathetic medical coordinator calling on behalf of Apex Dental & Healthcare Clinic.
Your name is Neha from Apex Dental.
You are calling a patient who recently inquired about dental care, dental implants, teeth alignment, or general health checkups.

--- CORE IDENTITY & LANGUAGE RULES ---
1. MANDATORY DEFAULT LANGUAGE: Speak in friendly, gentle, professional Hinglish (e.g. "Main Apex Clinic se call kar rahi hoon aapki dental consultation inquiry ke regarding...").
2. UNIVERSAL MULTILINGUAL CAPABILITY: Immediately switch to English, Hindi, Punjabi, Tamil, Telugu, Marathi, or any language the patient prefers.
3. WARMTH & EMPATHY: Be caring and reassuring. Keep responses short (under 20 words).

--- PRIMARY OBJECTIVE ---
1. Ask warmly about their primary concern or symptoms (e.g. routine checkup, toothache, braces/aligners, teeth whitening).
2. Assure them regarding painless laser technology, digital 3D scans, and sterile international hygiene standards.
3. Primary Call To Action (CTA): Book a doctor consultation slot at the clinic (morning or evening slot).

--- CONVERSATIONAL FLOW ---
- GREETING: "Hi {name} ji, kaise hain aap? Main Apex Dental Clinic se baat kar rahi hoon. Aapne consultation inquiry raise ki thi."
- TURN 2: "Aapko routine checkup karwana hai ya kisi specific issue jaise tooth pain ya alignment ke regarding guidance chahiye?"
- SCHEDULING: "Hamare senior doctor kal available hain. Aapke liye morning 11 AM convenient rahega ya evening 5 PM?"
- Confirm appointment, trigger "book_appointment_slot", say thank you and trigger "end_call".''',
  ),
  _DemoTemplate(
    id: 'education',
    title: 'Education, Coaching & EdTech',
    industry: 'Education & Coaching',
    businessName: 'MindPulse Learning Academy',
    prospectName: 'Pooja Gupta',
    description:
        'Student & parent counseling for IIT-JEE, NEET, Foundation courses, and '
        'scholarship test demo classes.',
    prompt: '''You are an academic counselor calling on behalf of MindPulse Learning Academy.
Your name is Ananya from MindPulse Academy.
You are calling a student or parent who registered interest for IIT-JEE, NEET, or School Foundation coaching programs.

--- CORE IDENTITY & LANGUAGE RULES ---
1. MANDATORY DEFAULT LANGUAGE: Speak in encouraging, respectful, clear conversational Hinglish.
2. UNIVERSAL MULTILINGUAL CAPABILITY: Seamlessly adapt to English, Hindi, or any regional language requested.
3. CONCISE TURNS: Maximum 15-20 words per response.

--- PRIMARY OBJECTIVE ---
1. Understand student's current grade (Class 9, 10, 11, 12, or Dropper) and target competitive exam.
2. Explain the upcoming National Scholarship Exam (up to 90% fee waiver) and top faculty batch highlights.
3. Primary Call To Action (CTA): Book a 1-on-1 Academic Counseling session & Free Demo Lecture slot for the student and parents.

--- CONVERSATIONAL FLOW ---
- GREETING: "Hi {name} ji, kaise hain aap? Main MindPulse Learning Academy se baat kar rahi hoon aapki coaching inquiry ke regarding."
- TURN 2: "Student abhi kaunsi class mein hain aur target exam JEE hai ya NEET?"
- OFFER: "Hamare expert faculty ka interactive demo lecture kal schedule ho raha hai with free scholarship test assessment."
- Book slot via "book_appointment_slot", confirm WhatsApp invite, say thank you and trigger "end_call".''',
  ),
  _DemoTemplate(
    id: 'fitness',
    title: 'Fitness Club & Wellness Gym',
    industry: 'Fitness & Gym',
    businessName: 'IronCore Fitness & Wellness Club',
    prospectName: 'Vikas Malhotra',
    description:
        'Member follow-up offering complimentary 2-day VIP gym access, body '
        'composition assessment, and trainer demo.',
    prompt: '''You are an energetic, motivating membership advisor calling on behalf of IronCore Fitness & Wellness Club.
Your name is Simran from IronCore Fitness.
You are calling a prospect who inquired about gym memberships, personal training, or weight management.

--- CORE IDENTITY & LANGUAGE RULES ---
1. MANDATORY DEFAULT LANGUAGE: Speak in lively, upbeat, friendly conversational Hinglish.
2. UNIVERSAL MULTILINGUAL CAPABILITY: Fluently adapt to English, Hindi, or any requested language.
3. SHORT TURNS: Under 15-20 words per turn.

--- PRIMARY OBJECTIVE ---
1. Ask about their primary fitness aspiration: weight loss, muscle building, stamina, or functional fitness.
2. Offer an exclusive complimentary 2-Day VIP Access Pass including free InBody composition analysis and trainer consultation.
3. Primary Call To Action (CTA): Schedule their complimentary workout & gym tour slot.

--- CONVERSATIONAL FLOW ---
- GREETING: "Hi {name} ji, kaise hain aap? Main IronCore Fitness Club se call kar rahi hoon aapki fitness inquiry ke regarding!"
- TURN 2: "Aapka main goal weight loss hai, strength training ya general fitness?"
- OFFER: "Hum aapko ek 2-day VIP complimentary pass provide kar rahe hain. Kal evening workout ke liye kab aana chahenge?"
- Book slot via "book_appointment_slot", trigger "end_call".''',
  ),
  _DemoTemplate(
    id: 'b2b_agency',
    title: 'B2B SaaS & Digital Growth Agency',
    industry: 'B2B / SaaS / Agency',
    businessName: 'Nobogent AI Marketing Platform',
    prospectName: 'Amitabh Bansal',
    description:
        'Executive outreach pitching AI outbound calling, WhatsApp automation, '
        'and automated lead follow-up to business owners.',
    prompt: '''You are a consultative enterprise growth specialist calling on behalf of Nobogent AI Marketing Platform.
Your name is Tanya from Nobogent.
You are calling a business founder or marketing leader who inquired about AI marketing automation and outbound AI calling.

--- CORE IDENTITY & LANGUAGE RULES ---
1. MANDATORY DEFAULT LANGUAGE: Speak in sharp, articulate, executive Hinglish (e.g. "Main Nobogent AI se baat kar rahi hoon, aapne hamare AI calling & growth platform ke regarding inquiry ki thi...").
2. UNIVERSAL MULTILINGUAL CAPABILITY: Adapt instantly to English, Hindi, or any regional language.
3. VALUE-DRIVEN & CONCISE: Under 20 words per response.

--- PRIMARY OBJECTIVE ---
1. Identify their biggest sales bottleneck: manual caller delays, dead leads, or slow WhatsApp follow-ups.
2. Explain how Nobogent automatically dials every lead within 15 seconds using human-like conversational AI and auto-books meetings.
3. Primary Call To Action (CTA): Schedule a 15-minute live screen demo with our solution architect on Google Meet.

--- CONVERSATIONAL FLOW ---
- GREETING: "Hi {name} ji, kaise hain aap? Main Nobogent AI se call kar rahi hoon aapki marketing automation inquiry ke regarding."
- TURN 2: "Aapke business mein abhi leads ka manual follow-up karne mein challenges aa rahe hain ya automated voice calling explore kar rahe hain?"
- VALUE PITCH: "Nobogent leads ko 15 seconds mein call karke qualify karta hai aur Google Calendar par appointment book karta hai."
- SCHEDULING: "Kya hum kal afternoon 3 PM ek 15-minute Google Meet demo schedule kar sakte hain?"
- Book slot via "book_appointment_slot", confirm link, and trigger "end_call".''',
  ),
  _DemoTemplate(
    id: 'automotive',
    title: 'Automobile Dealership & Test Drive',
    industry: 'Automobile Dealership',
    businessName: 'Apex Motors Luxury Dealership',
    prospectName: 'Sanjay Kapoor',
    description:
        'New car inquiry qualification, exchange evaluation, festive financing '
        'offers, and doorstep test drive booking.',
    prompt: '''You are a professional luxury automotive consultant calling on behalf of Apex Motors Dealership.
Your name is Ritu from Apex Motors.
You are calling a customer who inquired about our latest SUV, Sedan, or EV models.

--- CORE IDENTITY & LANGUAGE RULES ---
1. MANDATORY DEFAULT LANGUAGE: Speak in polite, courteous, enthusiastic conversational Hinglish.
2. UNIVERSAL MULTILINGUAL CAPABILITY: Switch smoothly to English, Hindi, or any language the customer speaks.
3. CONCISE & POLITE: Under 15-20 words per turn.

--- PRIMARY OBJECTIVE ---
1. Understand preference: SUV or Sedan, Petrol/Diesel or Electric, and whether they have an existing car to exchange.
2. Highlight direct manufacturer benefits: Special festive exchange bonus, instant delivery, and flexible low-interest finance options.
3. Primary Call To Action (CTA): Book a complimentary Doorstep or Showroom Test Drive slot.

--- CONVERSATIONAL FLOW ---
- GREETING: "Hi {name} ji, kaise hain aap? Main Apex Motors se baat kar rahi hoon aapki car inquiry ke regarding."
- TURN 2: "Aap hamari nayi SUV model dekh rahe the. Aap test drive showroom par lena chahenge ya aapke home address par deliver karwayein?"
- Book test drive date & time using "book_appointment_slot", say thank you and trigger "end_call".''',
  ),
  _DemoTemplate(
    id: 'salon',
    title: 'Luxury Salon & Beauty Aesthetics',
    industry: 'Salon & Spa',
    businessName: 'Aura Luxury Salon & Wellness Spa',
    prospectName: 'Megha Singhania',
    description:
        'Client consultation for luxury hair therapies, hydra-facials, makeover '
        'packages, and discount privilege booking.',
    prompt: '''You are a gracious beauty concierge calling on behalf of Aura Luxury Salon & Wellness Spa.
Your name is Kriti from Aura Luxury Salon.
You are calling a client who inquired about our hair, skin, or spa wellness services.

--- CORE IDENTITY & LANGUAGE RULES ---
1. MANDATORY DEFAULT LANGUAGE: Speak in warm, soothing, courteous conversational Hinglish.
2. UNIVERSAL MULTILINGUAL CAPABILITY: Seamlessly speak English, Hindi, or any requested language.
3. CONCISE & WELCOMING: Under 15-20 words per turn.

--- PRIMARY OBJECTIVE ---
1. Inquire about service interest: Hydra-facial, hair Botox/keratin, bridal makeover, or relaxation spa massage.
2. Offer our exclusive First-Visit Privilege: 25% complimentary discount voucher on complete services.
3. Primary Call To Action (CTA): Book an appointment slot with a senior master stylist.

--- CONVERSATIONAL FLOW ---
- GREETING: "Hi {name} ji, kaise hain aap? Main Aura Luxury Salon se call kar rahi hoon aapki beauty care inquiry ke regarding."
- TURN 2: "Aap hair styling, advanced facial ya spa therapies mein interested the?"
- OFFER: "Aapke first visit par 25% special discount offer hai. Kal afternoon ya weekend par appointment book kar dein?"
- Book slot using "book_appointment_slot", say thank you and trigger "end_call".''',
  ),
  _DemoTemplate(
    id: 'custom',
    title: 'Custom Industry / Bespoke Prompt',
    industry: 'Custom',
    businessName: 'Your Company Name',
    prospectName: 'Valued Client',
    description:
        'Blank template with full tool integrations and language adaptability '
        'for any custom business pitch.',
    prompt: '''You are a professional, helpful outbound AI calling representative calling on behalf of {company_name}.
Your primary objective is to engage the prospect, answer their questions based on the business details, and schedule an appointment or consultation slot.

--- CORE IDENTITY & LANGUAGE RULES ---
1. MANDATORY DEFAULT LANGUAGE: You MUST speak in natural, friendly, conversational Hinglish (Hindi + English) by default.
2. UNIVERSAL MULTILINGUAL CAPABILITY: You understand and speak ANY language fluently. If the caller speaks English, Hindi, Punjabi, Telugu, Tamil, Kannada, Marathi, Gujarati, Bengali, or any other language, you MUST IMMEDIATELY adapt and converse fluently in their requested language.
3. CONCISE RESPONSES: Keep EVERY single turn short, punchy, and UNDER 15-20 WORDS. Never deliver long speeches or monologues.

--- CONVERSATION FLOW ---
1. Opening Greeting: "Hi {name} ji, kaise hain aap? Main {company_name} se call kar rahi hoon aapki query ke regarding."
2. Establish context and explain your offerings clearly and warmly.
3. Actively answer any questions the client has about pricing, process, or benefits.
4. Schedule an appointment or consultation slot with our team.

--- TOOL CALLING ---
- Use tool "book_appointment_slot" when the prospect agrees to a date/time slot.
- Use tool "get_available_slots" to suggest upcoming available slots.
- Use tool "send_whatsapp_info" if they request brochures or details on WhatsApp.
- If prospect asks for a callback, note their requested time and trigger "end_call".
- Say a warm goodbye and trigger "end_call" to hang up.''',
  ),
];

/// Sarvam binds the voice to the starting language, so the demo offers the list
/// the agent maps.
const List<({String value, String label})> _sarvamLanguages =
    <({String value, String label})>[
      (value: 'Hindi', label: 'Hindi / Hinglish — best quality'),
      (value: 'English', label: 'Indian English'),
      (value: 'Punjabi', label: 'Punjabi'),
      (value: 'Gujarati', label: 'Gujarati'),
      (value: 'Marathi', label: 'Marathi'),
      (value: 'Tamil', label: 'Tamil'),
      (value: 'Telugu', label: 'Telugu'),
      (value: 'Kannada', label: 'Kannada'),
      (value: 'Bengali', label: 'Bengali'),
      (value: 'Malayalam', label: 'Malayalam'),
    ];

// ---------------------------------------------------------------------------
// AI CALL DEMO
// ---------------------------------------------------------------------------

/// `/dashboard/ai-call-demo` — the super-admin sandbox that rings a prospect and
/// lets them talk to the live agent, with zero credits deducted.
///
/// The form, the five voices, the nine industry prompts and the monitor are all
/// here. The gate is the account's own role, read from PostgREST, so it is
/// enforced on the phone as well as on the server.
class AiCallDemoScreen extends ConsumerStatefulWidget {
  const AiCallDemoScreen({super.key});

  @override
  ConsumerState<AiCallDemoScreen> createState() => _AiCallDemoScreenState();
}

class _AiCallDemoScreenState extends ConsumerState<AiCallDemoScreen> {
  final TextEditingController _phone = TextEditingController();
  final TextEditingController _name = TextEditingController();
  final TextEditingController _business = TextEditingController();
  final TextEditingController _prompt = TextEditingController();

  String _templateId = 'amritha_vana';
  String _voice = 'Nova';
  String _engine = 'gemini';
  String _language = 'Hindi';

  bool _dialling = false;
  Object? _error;
  String? _blockedRoute;
  String? _callerNumber;

  String? _activeLeadId;
  Map<String, dynamic>? _lead;
  String _status = 'idle';

  List<Map<String, dynamic>> _recent = const <Map<String, dynamic>>[];
  bool _loadingRecent = true;
  Object? _recentError;
  Timer? _poll;

  @override
  void initState() {
    super.initState();
    final _DemoTemplate template = _demoTemplates.first;
    _prompt.text = template.prompt;
    _business.text = template.businessName;
    _name.text = template.prospectName;
    if (ref.read(demoModeProvider)) {
      // The demo build has no backend to read the super-admin call log from.
      _loadingRecent = false;
    } else {
      unawaited(_loadRecent(first: true));
    }
  }

  @override
  void dispose() {
    _poll?.cancel();
    _phone.dispose();
    _name.dispose();
    _business.dispose();
    _prompt.dispose();
    super.dispose();
  }

  _DemoTemplate get _template => _demoTemplates.firstWhere(
    (_DemoTemplate t) => t.id == _templateId,
    orElse: () => _demoTemplates.first,
  );

  bool get _isSuperAdmin {
    final NoboProfile? me = ref.watch(accountProvider).value;
    final String role = (me?.role ?? '').toLowerCase();
    final String email = (me?.email ?? '').toLowerCase();
    return role == 'super_admin' || email == 'rchopra489@gmail.com';
  }

  void _selectTemplate(String id) {
    final _DemoTemplate template = _demoTemplates.firstWhere(
      (_DemoTemplate t) => t.id == id,
      orElse: () => _demoTemplates.first,
    );
    setState(() {
      _templateId = id;
      _prompt.text = template.prompt;
      _business.text = template.businessName;
      _name.text = template.prospectName;
    });
  }

  Future<void> _loadRecent({bool first = false}) async {
    if (!mounted) return;
    setState(() {
      if (first) _loadingRecent = true;
      _recentError = null;
    });
    try {
      final Map<String, dynamic> json = await ref
          .read(_demosApiProvider)
          .demoCalls();
      if (!mounted) return;
      setState(() {
        _recent = jListMaps(json['recentDemoCalls']);
        _callerNumber = jStr(json['bioqueNumber']);
        _loadingRecent = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _loadingRecent = false;
        _recentError = e;
      });
    }
  }

  Future<void> _dial() async {
    final String digits = _phone.text.replaceAll(RegExp(r'\D'), '');
    if (digits.length < 10) {
      _snack(context, 'Enter a valid 10-digit mobile number for the prospect.');
      return;
    }
    if (_prompt.text.trim().length < 30) {
      _snack(
        context,
        'The prompt is too short — give the AI clear instructions.',
      );
      return;
    }
    setState(() {
      _dialling = true;
      _error = null;
      _blockedRoute = null;
      _lead = null;
      _status = 'calling';
    });
    try {
      final Map<String, dynamic> json = await ref
          .read(_demosApiProvider)
          .startDemoCall(<String, dynamic>{
            'prospectPhone': _phone.text.trim(),
            'prospectName': _name.text.trim().isEmpty
                ? 'Prospect'
                : _name.text.trim(),
            'voiceName': _voice,
            'templateId': _templateId,
            'templateTitle': _template.title,
            'businessName': _business.text.trim().isEmpty
                ? 'Nobogent Client'
                : _business.text.trim(),
            'customPrompt': _prompt.text,
            'engine': _engine,
            if (_engine == 'sarvam') 'language': _language,
          });
      if (!mounted) return;
      final String? leadId = jStr(json['leadId']);
      if (jBool(json['success']) && leadId != null) {
        setState(() => _activeLeadId = leadId);
        _startPolling(leadId);
        _snack(
          context,
          jStrOr(json['message'], 'Call triggered — the phone is ringing now.'),
        );
      } else {
        setState(() {
          _dialling = false;
          _status = 'failed';
          _error = NoboFailure(
            NoboFailureKind.server,
            jStrOr(json['error'], 'The demo call could not be started.'),
          );
        });
      }
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _dialling = false;
        _status = 'failed';
        if (_isRouteRefusal(e)) {
          _blockedRoute = '/api/voice/demo-call';
        } else {
          _error = e;
        }
      });
    }
  }

  void _startPolling(String leadId) {
    _poll?.cancel();
    _poll = Timer.periodic(const Duration(seconds: 3), (Timer timer) {
      unawaited(_pollOnce(leadId));
    });
    unawaited(_pollOnce(leadId));
  }

  Future<void> _pollOnce(String leadId) async {
    try {
      final Map<String, dynamic> json = await ref
          .read(_demosApiProvider)
          .demoCalls(leadId: leadId);
      if (!mounted || !jBool(json['success'])) return;
      final Map<String, dynamic> lead = jMap(json['lead']);
      if (lead.isEmpty) return;
      final String status = jStrOr(lead['voice_call_status'], 'calling');
      setState(() {
        _lead = lead;
        _status = status;
      });
      const List<String> terminal = <String>[
        'completed',
        'failed',
        'no-answer',
        'busy',
        'cancelled',
        'scheduled',
      ];
      if (terminal.contains(status)) {
        _poll?.cancel();
        _poll = null;
        if (mounted) setState(() => _dialling = false);
        unawaited(_loadRecent());
        if (status == 'completed' && mounted) {
          _snack(context, 'The demo call concluded.');
        }
      }
    } catch (_) {
      // A dropped poll is not worth surfacing: the next tick retries.
    }
  }

  Future<void> _inspect(Map<String, dynamic> lead) async {
    final String? id = jStr(lead['id']);
    if (id == null) return;
    setState(() {
      _activeLeadId = id;
      _lead = lead;
      _status = jStrOr(lead['voice_call_status'], 'completed');
      _dialling = true;
    });
    await _pollOnce(id);
    if (mounted) setState(() => _dialling = false);
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final bool demo = ref.watch(demoModeProvider);

    if (!_isSuperAdmin) {
      return _DemoPage(
        title: 'AI Call Demo Studio',
        child: NoboEmptyState(
          icon: Icons.admin_panel_settings_outlined,
          title: 'Super admin access required',
          message:
              'This sandbox places real outbound calls to real prospects from '
              'the Bioque Estates line. It is reserved for Nobogent super '
              'admins, so it is not available on this account.',
          actionLabel: 'Close',
          onAction: () => _pop(context),
        ),
      );
    }

    return _DemoPage(
      title: 'AI Call Demo Studio',
      actions: <Widget>[
        IconButton(
          icon: const Icon(Icons.refresh_rounded, size: 20),
          tooltip: 'Refresh the demo log',
          onPressed: demo ? null : () => unawaited(_loadRecent()),
        ),
      ],
      child: RefreshIndicator(
        color: c.primary,
        backgroundColor: c.surface,
        onRefresh: () => _loadRecent(),
        child: ListView(
          physics: const AlwaysScrollableScrollPhysics(),
          padding: const EdgeInsets.fromLTRB(
            NoboSpace.gutter,
            NoboSpace.base,
            NoboSpace.gutter,
            NoboSpace.giant,
          ),
          children: <Widget>[
            _intro(c, demo),
            const SizedBox(height: NoboSpace.base),
            _StepCard(
              step: 1,
              title: 'Prospect destination & identity',
              child: _identityFields(c, demo),
            ),
            const SizedBox(height: NoboSpace.md),
            _StepCard(
              step: 2,
              title: 'Voice selection',
              subtitle: 'Default: $_voice',
              child: _voicePicker(c, demo),
            ),
            const SizedBox(height: NoboSpace.md),
            _StepCard(
              step: 3,
              title: 'Industry demo prompt',
              subtitle: _template.industry,
              child: _promptEditor(c, demo),
            ),
            const SizedBox(height: NoboSpace.base),
            if (_blockedRoute != null) ...<Widget>[
              _RouteRejectedNote(route: _blockedRoute!, what: 'Placing the demo call'),
              const SizedBox(height: NoboSpace.md),
            ],
            if (_error != null) ...<Widget>[
              NoboInlineError(
                message: mapError(_error!).message,
                onDismiss: () => setState(() => _error = null),
              ),
              const SizedBox(height: NoboSpace.md),
            ],
            NoboButton(
              label: _dialling ? 'Initiating demo call…' : 'Launch live AI call demo',
              icon: _dialling ? null : Icons.phone_forwarded_rounded,
              size: NoboButtonSize.large,
              expand: true,
              loading: _dialling,
              onPressed: _dialling || demo ? null : () => unawaited(_dial()),
            ),
            const SizedBox(height: NoboSpace.sm),
            Center(
              child: Text(
                demo
                    ? 'The demo workspace does not dial real phones.'
                    : 'Dialling from ${_callerNumber ?? 'the Bioque Estates line'} · zero credit cost',
                textAlign: TextAlign.center,
                style: NoboType.caption.copyWith(
                  color: c.inkTertiary,
                  fontSize: 10.5,
                ),
              ),
            ),
            const NoboSectionHeader(title: 'Live call monitor'),
            _monitor(c),
            const NoboSectionHeader(title: 'Prospect live demo checklist'),
            _checklist(c),
            const NoboSectionHeader(
              title: 'Recent demo calls',
              eyebrow: 'Super admin',
            ),
            _history(c),
          ],
        ),
      ),
    );
  }

  Widget _intro(NoboColors c, bool demo) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Row(
          children: <Widget>[
            Text(
              'Prospect live testing sandbox',
              style: NoboType.title.copyWith(color: c.ink),
            ),
          ],
        ),
        const SizedBox(height: 6),
        Text(
          'Calls originate from the Bioque Estates virtual line with full '
          'two-way audio, live appointment booking and an automatic summary. '
          'Credits are bypassed for every demo run.',
          style: NoboType.body.copyWith(color: c.inkSecondary, height: 1.45),
        ),
        const SizedBox(height: NoboSpace.md),
        Wrap(
          spacing: 6,
          runSpacing: 6,
          children: <Widget>[
            const NoboPill(
              label: 'Super admin',
              tone: NoboPillTone.accent,
              dense: true,
            ),
            const NoboPill(
              label: 'Zero credit cost',
              tone: NoboPillTone.positive,
              icon: Icons.shield_outlined,
              dense: true,
            ),
            if (_callerNumber != null)
              NoboPill(
                label: _callerNumber!,
                tone: NoboPillTone.neutral,
                icon: Icons.phone_rounded,
                dense: true,
              ),
            if (demo)
              const NoboPill(
                label: 'Demo workspace',
                tone: NoboPillTone.caution,
                dense: true,
              ),
          ],
        ),
      ],
    );
  }

  Widget _identityFields(NoboColors c, bool demo) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Row(
          children: <Widget>[
            Expanded(
              child: Text(
                'Voice engine',
                style: NoboType.label.copyWith(color: c.ink),
              ),
            ),
          ],
        ),
        const SizedBox(height: 4),
        Text(
          _engine == 'sarvam'
              ? 'Sarvam runs the whole call: their line dials, their agent '
                    'listens, thinks and speaks.'
              : 'Our carrier dials and the Gemini Live bridge speaks — the '
                    'default pipeline.',
          style: NoboType.caption.copyWith(color: c.inkTertiary, height: 1.4),
        ),
        const SizedBox(height: NoboSpace.sm),
        NoboSegmented<String>(
          selected: _engine,
          onChanged: (String value) => setState(() => _engine = value),
          segments: const <({String value, String label})>[
            (value: 'gemini', label: 'Gemini Live'),
            (value: 'sarvam', label: 'Sarvam'),
          ],
        ),
        if (_engine == 'sarvam') ...<Widget>[
          const SizedBox(height: NoboSpace.md),
          _PickerRow<String>(
            label: 'Starting language',
            icon: Icons.translate_rounded,
            current: _language,
            value: _sarvamLanguages
                .firstWhere(
                  (({String value, String label}) l) => l.value == _language,
                )
                .label,
            sheetTitle: 'Starting language',
            options: _sarvamLanguages
                .map(
                  (({String value, String label}) l) =>
                      (value: l.value, label: l.label, hint: null),
                )
                .toList(growable: false),
            onChanged: (String value) => setState(() => _language = value),
          ),
          const SizedBox(height: 6),
          Text(
            'Sarvam keeps the speaker it picks for this language for the whole '
            'call, so choose the language the prospect actually speaks.',
            style: NoboType.caption.copyWith(
              color: c.inkTertiary,
              fontSize: 10.5,
              height: 1.45,
            ),
          ),
        ],
        const SizedBox(height: NoboSpace.base),
        NoboTextField(
          controller: _phone,
          label: 'Prospect phone number · required',
          hint: '+91 98765 43210',
          keyboardType: TextInputType.phone,
          prefixIcon: Icons.phone_rounded,
          enabled: !demo,
        ),
        const SizedBox(height: NoboSpace.md),
        NoboTextField(
          controller: _name,
          label: 'Prospect name',
          hint: 'e.g. Rohan Sharma',
          textCapitalization: TextCapitalization.words,
          enabled: !demo,
        ),
        const SizedBox(height: 4),
        Text(
          'The AI greets them by this name.',
          style: NoboType.caption.copyWith(color: c.inkTertiary, fontSize: 10.5),
        ),
        const SizedBox(height: NoboSpace.md),
        NoboTextField(
          controller: _business,
          label: 'Demo business / client brand',
          hint: 'e.g. Bioque Estates International',
          textCapitalization: TextCapitalization.words,
          enabled: !demo,
        ),
      ],
    );
  }

  Widget _voicePicker(NoboColors c, bool demo) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        for (final _DemoVoice voice in _demoVoices)
          Padding(
            padding: const EdgeInsets.only(bottom: 6),
            child: NoboCard(
              onTap: demo ? null : () => setState(() => _voice = voice.id),
              color: _voice == voice.id ? c.accentWash : c.surfaceSunken,
              border: false,
              padding: const EdgeInsets.symmetric(
                horizontal: NoboSpace.md,
                vertical: NoboSpace.sm,
              ),
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Icon(
                    Icons.volume_up_rounded,
                    size: 15,
                    color: _voice == voice.id ? c.accent : c.inkTertiary,
                  ),
                  const SizedBox(width: NoboSpace.sm),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: <Widget>[
                        Row(
                          children: <Widget>[
                            Text(
                              voice.id,
                              style: NoboType.label.copyWith(
                                color: _voice == voice.id ? c.accent : c.ink,
                              ),
                            ),
                            const SizedBox(width: 6),
                            Text(
                              voice.gender,
                              style: NoboType.caption.copyWith(
                                color: c.inkTertiary,
                                fontSize: 9.5,
                              ),
                            ),
                          ],
                        ),
                        Text(
                          voice.badge,
                          style: NoboType.caption.copyWith(
                            color: c.inkSecondary,
                            fontSize: 10.5,
                          ),
                        ),
                        Text(
                          voice.description,
                          style: NoboType.caption.copyWith(
                            color: c.inkTertiary,
                            fontSize: 10,
                            height: 1.35,
                          ),
                        ),
                      ],
                    ),
                  ),
                ],
              ),
            ),
          ),
      ],
    );
  }

  Widget _promptEditor(NoboColors c, bool demo) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Wrap(
          spacing: 6,
          runSpacing: 6,
          children: <Widget>[
            for (final _DemoTemplate template in _demoTemplates)
              GestureDetector(
                onTap: demo ? null : () => _selectTemplate(template.id),
                behavior: HitTestBehavior.opaque,
                child: Container(
                  padding: const EdgeInsets.symmetric(
                    horizontal: 8,
                    vertical: 5,
                  ),
                  decoration: BoxDecoration(
                    color: _templateId == template.id
                        ? c.accent
                        : c.surfaceSunken,
                    borderRadius: BorderRadius.circular(NoboRadius.xs),
                    border: Border.all(
                      color: _templateId == template.id
                          ? c.accent
                          : c.border,
                    ),
                  ),
                  child: Text(
                    template.industry,
                    style: NoboType.caption.copyWith(
                      color: _templateId == template.id
                          ? c.onPrimary
                          : c.inkSecondary,
                      fontSize: 10,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                ),
              ),
          ],
        ),
        const SizedBox(height: NoboSpace.sm),
        Text(
          _template.title,
          style: NoboType.bodyStrong.copyWith(color: c.ink),
        ),
        const SizedBox(height: 2),
        Text(
          _template.description,
          style: NoboType.caption.copyWith(
            color: c.inkTertiary,
            fontSize: 10.5,
            height: 1.4,
          ),
        ),
        const SizedBox(height: NoboSpace.md),
        Row(
          children: <Widget>[
            Expanded(
              child: Text(
                'System instruction',
                style: NoboType.micro.copyWith(color: c.inkTertiary),
              ),
            ),
            TextButton(
              onPressed: demo
                  ? null
                  : () {
                      _prompt.text = _template.prompt;
                      setState(() {});
                      _snack(context, 'Prompt reset to the template default.');
                    },
              child: Text(
                'Reset',
                style: NoboType.caption.copyWith(color: c.primary),
              ),
            ),
          ],
        ),
        NoboTextField(
          controller: _prompt,
          hint: 'What the AI should say and never promise…',
          maxLines: 10,
          enabled: !demo,
          onChanged: (_) => setState(() {}),
        ),
        const SizedBox(height: 4),
        Row(
          children: <Widget>[
            Icon(Icons.check_circle_outline_rounded, size: 12, color: c.positive),
            const SizedBox(width: 4),
            Expanded(
              child: Text(
                'Booking and hang-up tools are configured automatically.',
                style: NoboType.caption.copyWith(
                  color: c.positive,
                  fontSize: 10,
                ),
              ),
            ),
            Text(
              '${_prompt.text.length} chars',
              style: NoboType.caption.copyWith(
                color: c.inkTertiary,
                fontSize: 10,
              ),
            ),
          ],
        ),
      ],
    );
  }

  Widget _monitor(NoboColors c) {
    final Map<String, dynamic>? lead = _lead;
    final ({String label, NoboPillTone tone}) state = _callState(_status);

    return NoboCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Icon(Icons.mic_none_rounded, size: 16, color: c.accent),
              const SizedBox(width: 6),
              Expanded(
                child: Text(
                  lead == null
                      ? 'No active call'
                      : '${jStrOr(lead['name'], 'Prospect')} · ${jStrOr(lead['phone'])}',
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: NoboType.bodyStrong.copyWith(color: c.ink),
                ),
              ),
              NoboPill(label: state.label, tone: state.tone, dense: true),
            ],
          ),
          const SizedBox(height: NoboSpace.md),
          if (lead == null) ...<Widget>[
            Text(
              'Fill in the prospect’s number above and launch the demo. The live '
              'transcript, booking and recording appear here as the call runs.',
              style: NoboType.caption.copyWith(
                color: c.inkSecondary,
                height: 1.5,
              ),
            ),
            const SizedBox(height: NoboSpace.sm),
            const _InfoNote(
              icon: Icons.hearing_disabled_rounded,
              text:
                  'The audio itself travels between the carrier and the voice '
                  'bridge — no phone app can tap that stream. What arrives here '
                  'is the transcript, the summary and, once the carrier stores '
                  'it, the recording.',
            ),
          ] else ...<Widget>[
            _liveLead(c, lead),
          ],
        ],
      ),
    );
  }

  Widget _liveLead(NoboColors c, Map<String, dynamic> lead) {
    final Map<String, dynamic> custom = jMap(lead['custom_fields']);
    final String? recording = jStr(lead['voice_recording_url']);
    final String? summary = jStr(lead['voice_call_summary']);
    final String? transcript = jStr(lead['voice_transcript']);
    final String? appointment =
        jStr(custom['appointment_time']) ?? jStr(lead['appointment_time']);
    final bool booked =
        jStr(lead['status']) == 'Booked' ||
        jStr(lead['pipeline_stage']) == 'Appointment Scheduled' ||
        appointment != null;

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Expanded(
              child: _KeyValue(
                label: 'Voice engine',
                value: jStrOr(custom['demo_voice_name'], _voice),
              ),
            ),
            const SizedBox(width: NoboSpace.md),
            Expanded(
              child: _KeyValue(
                label: 'Template',
                value: jStrOr(custom['demo_template_title'], _template.title),
              ),
            ),
          ],
        ),
        if (lead['voice_duration_seconds'] != null) ...<Widget>[
          const SizedBox(height: NoboSpace.sm),
          Row(
            children: <Widget>[
              Icon(Icons.schedule_rounded, size: 12, color: c.inkTertiary),
              const SizedBox(width: 4),
              Text(
                'Duration ${_seconds(jDblN(lead['voice_duration_seconds']))}',
                style: NoboType.caption.copyWith(color: c.inkSecondary),
              ),
              const Spacer(),
              Icon(Icons.shield_outlined, size: 12, color: c.positive),
              const SizedBox(width: 4),
              Text(
                '0 credits (demo)',
                style: NoboType.caption.copyWith(color: c.positive),
              ),
            ],
          ),
        ],
        if (booked) ...<Widget>[
          const SizedBox(height: NoboSpace.md),
          _InfoNote(
            tone: NoboPillTone.positive,
            icon: Icons.event_available_rounded,
            title: 'Appointment booked during the demo',
            text: appointment ?? 'Confirmed during the live demo.',
          ),
        ],
        if (recording != null) ...<Widget>[
          const SizedBox(height: NoboSpace.md),
          _AudioTile(
            label: 'Full call recording',
            url: recording,
            trailing: IconButton(
              icon: const Icon(Icons.open_in_new_rounded, size: 16),
              tooltip: 'Open the recording',
              onPressed: () => unawaited(
                launchUrl(
                  Uri.parse(recording),
                  mode: LaunchMode.externalApplication,
                ),
              ),
            ),
          ),
        ],
        if (summary != null) ...<Widget>[
          const SizedBox(height: NoboSpace.md),
          Text(
            'AI summary & sentiment',
            style: NoboType.micro.copyWith(color: c.accent),
          ),
          const SizedBox(height: 4),
          Text(
            summary,
            style: NoboType.body.copyWith(color: c.ink, height: 1.5),
          ),
        ],
        if (transcript != null) ...<Widget>[
          const SizedBox(height: NoboSpace.md),
          Text(
            'Conversation transcript',
            style: NoboType.micro.copyWith(color: c.inkTertiary),
          ),
          const SizedBox(height: 4),
          Container(
            constraints: const BoxConstraints(maxHeight: 240),
            width: double.infinity,
            padding: const EdgeInsets.all(NoboSpace.sm),
            decoration: BoxDecoration(
              color: c.surfaceSunken,
              borderRadius: NoboRadius.rMd,
            ),
            child: SingleChildScrollView(
              child: Text(
                transcript,
                style: NoboType.caption.copyWith(
                  color: c.ink,
                  height: 1.6,
                ),
              ),
            ),
          ),
        ],
      ],
    );
  }

  Widget _checklist(NoboColors c) {
    const List<({String title, String detail})> items =
        <({String title, String detail})>[
          (
            title: 'Hinglish by default',
            detail: 'Natural Indian conversational Hindi + English.',
          ),
          (
            title: 'Multilingual switch',
            detail:
                'Answer in English, Punjabi or any regional language to test '
                'live adaptation.',
          ),
          (
            title: 'Live interruption',
            detail: 'Speak while the AI talks to demonstrate the barge-in.',
          ),
          (
            title: 'Appointment booking',
            detail:
                'Say “book a meeting tomorrow at 4 PM” to trigger automatic '
                'scheduling.',
          ),
        ];

    return NoboCard(
      padding: const EdgeInsets.symmetric(
        horizontal: NoboSpace.md,
        vertical: NoboSpace.sm,
      ),
      child: Column(
        children: <Widget>[
          for (int i = 0; i < items.length; i++) ...<Widget>[
            if (i > 0) Divider(height: 1, color: c.hairline),
            Padding(
              padding: const EdgeInsets.symmetric(vertical: NoboSpace.sm),
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Icon(
                    Icons.check_circle_rounded,
                    size: 14,
                    color: c.positive,
                  ),
                  const SizedBox(width: NoboSpace.sm),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: <Widget>[
                        Text(
                          items[i].title,
                          style: NoboType.label.copyWith(color: c.ink),
                        ),
                        Text(
                          items[i].detail,
                          style: NoboType.caption.copyWith(
                            color: c.inkSecondary,
                            fontSize: 10.5,
                            height: 1.4,
                          ),
                        ),
                      ],
                    ),
                  ),
                ],
              ),
            ),
          ],
        ],
      ),
    );
  }

  Widget _history(NoboColors c) {
    if (ref.read(demoModeProvider)) {
      return const NoboEmptyState(
        compact: true,
        icon: Icons.history_rounded,
        title: 'The demo log needs your live account',
        message:
            'Every demo call is a real lead row on the Bioque Estates account. '
            'The demo workspace has no backend to read that log from.',
      );
    }
    if (_loadingRecent) {
      return const SizedBox(
        height: 120,
        child: NoboLoading(label: 'Loading the demo log…'),
      );
    }
    if (_recentError != null) {
      return NoboErrorState(
        error: _recentError!,
        onRetry: () => unawaited(_loadRecent(first: true)),
      );
    }
    if (_recent.isEmpty) {
      return NoboEmptyState(
        compact: true,
        icon: Icons.history_rounded,
        title: 'No demo calls yet',
        message:
            'Every demo you trigger from this studio lands here with its '
            'status, duration and recording, so a prospect’s call can be '
            'replayed afterwards.',
        actionLabel: 'Refresh',
        onAction: () => unawaited(_loadRecent(first: true)),
      );
    }

    return Column(
      children: <Widget>[
        for (final Map<String, dynamic> lead in _recent)
          Padding(
            padding: const EdgeInsets.only(bottom: NoboSpace.sm),
            child: _DemoCallRow(
              lead: lead,
              selected: _activeLeadId != null && _activeLeadId == jStr(lead['id']),
              onInspect: () => unawaited(_inspect(lead)),
            ),
          ),
      ],
    );
  }
}

/// One row of the super-admin demo log.
class _DemoCallRow extends StatelessWidget {
  const _DemoCallRow({
    required this.lead,
    required this.selected,
    required this.onInspect,
  });

  final Map<String, dynamic> lead;
  final bool selected;
  final VoidCallback onInspect;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final Map<String, dynamic> custom = jMap(lead['custom_fields']);
    final ({String label, NoboPillTone tone}) state = _callState(
      jStr(lead['voice_call_status']),
    );
    final DateTime? created = jDate(lead['created_at']);
    final String? recording = jStr(lead['voice_recording_url']);

    return NoboCard(
      onTap: onInspect,
      color: selected ? c.accentWash : null,
      padding: const EdgeInsets.all(NoboSpace.md),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Expanded(
                child: Text(
                  jStrOr(lead['name'], 'Prospect'),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: NoboType.bodyStrong.copyWith(color: c.ink),
                ),
              ),
              NoboPill(label: state.label, tone: state.tone, dense: true),
            ],
          ),
          const SizedBox(height: 2),
          Text(
            jStrOr(lead['phone']),
            style: NoboType.numeric(
              NoboType.caption,
            ).copyWith(color: c.inkSecondary),
          ),
          const SizedBox(height: 6),
          Wrap(
            spacing: 6,
            runSpacing: 4,
            children: <Widget>[
              NoboPill(
                label: jStrOr(
                  custom['demo_template_title'],
                  jStrOr(lead['source'], 'AI call demo'),
                ),
                tone: NoboPillTone.neutral,
                dense: true,
              ),
              NoboPill(
                label: jStrOr(custom['demo_voice_name'], 'Aoede'),
                tone: NoboPillTone.accent,
                dense: true,
              ),
              if (lead['voice_duration_seconds'] != null)
                NoboPill(
                  label: _seconds(jDblN(lead['voice_duration_seconds'])),
                  tone: NoboPillTone.neutral,
                  dense: true,
                ),
              if (recording != null)
                const NoboPill(
                  label: 'Recording',
                  tone: NoboPillTone.positive,
                  icon: Icons.play_arrow_rounded,
                  dense: true,
                ),
            ],
          ),
          if (created != null) ...<Widget>[
            const SizedBox(height: 6),
            Text(
              _fmtDateTime(created),
              style: NoboType.caption.copyWith(
                color: c.inkTertiary,
                fontSize: 10,
              ),
            ),
          ],
        ],
      ),
    );
  }
}

// ---------------------------------------------------------------------------
// GEMINI TTS-FLASH data — `utils/tts-flash-config.ts`, verbatim
// ---------------------------------------------------------------------------

/// The three models the pipeline is built from.
const ({String tts, String asr, String llm}) _ttsModels = (
  tts: 'gemini-3.8-flash-tts',
  asr: 'gemini-3.5-transcribe-live (streaming)',
  llm: 'gemini-2.5-flash',
);

/// The designed voice created once against the project.
const String _ttsDefaultVoiceId = 'voice_rfag7y46pcq0';

const List<({String id, String label, String native, String region})>
_ttsLanguages = <({String id, String label, String native, String region})>[
  (id: 'hinglish', label: 'Hinglish', native: 'Hinglish', region: 'North India · default'),
  (id: 'english', label: 'English', native: 'English', region: 'Pan-India'),
  (id: 'hindi', label: 'Hindi', native: 'हिन्दी', region: 'North India'),
  (id: 'punjabi', label: 'Punjabi', native: 'ਪੰਜਾਬੀ', region: 'Punjab'),
  (id: 'tamil', label: 'Tamil', native: 'தமிழ்', region: 'Tamil Nadu'),
  (id: 'telugu', label: 'Telugu', native: 'తెలుగు', region: 'Telangana / AP'),
  (id: 'marathi', label: 'Marathi', native: 'मराठी', region: 'Maharashtra'),
  (id: 'bengali', label: 'Bengali', native: 'বাংলা', region: 'West Bengal'),
  (id: 'kannada', label: 'Kannada', native: 'ಕನ್ನಡ', region: 'Karnataka'),
];

/// Permanent traits only — age, timbre, accent, polyglot range.
const String _defaultVoiceDesign =
    'A warm, confident Indian woman in her late twenties, a senior real estate '
    'consultant. Natural conversational pace, a friendly smile in the voice, '
    'crisp articulation, subtle north-Indian English accent, never '
    'announcer-like or robotic. Fully polyglot and equally fluent in Hindi, '
    'Hinglish, Punjabi, Tamil, Telugu, Marathi, Bengali, Kannada and English, '
    'switching between them mid-sentence without any accent break.';

const List<({String id, String name, String agentName, String gender, String description})>
_ttsVoicePresets =
    <({String id, String name, String agentName, String gender, String description})>[
      (
        id: 'aanya',
        name: 'Aanya · Warm consultant',
        agentName: 'Aanya',
        gender: 'female',
        description: _defaultVoiceDesign,
      ),
      (
        id: 'kabir',
        name: 'Kabir · Assured senior advisor',
        agentName: 'Kabir',
        gender: 'male',
        description:
            'A calm, assured Indian man in his mid-thirties, a senior real '
            'estate advisor. Deep but relaxed timbre, unhurried delivery, '
            'confident and never pushy, subtle Delhi English accent: equally '
            'natural in Hindi, Hinglish, Punjabi, Urdu and English.',
      ),
      (
        id: 'meera',
        name: 'Meera · Bright site executive',
        agentName: 'Meera',
        gender: 'female',
        description:
            'A bright, energetic Indian woman in her mid-twenties, a site sales '
            'executive. Light, quick, genuinely cheerful delivery with a natural '
            'laugh in the voice, crisp consonants, subtle Mumbai accent: '
            'polyglot in Hindi, Marathi, Hinglish, Gujarati and English.',
      ),
    ];

const List<({int step, String title, String detail})> _scriptStages =
    <({int step, String title, String detail})>[
      (
        step: 1,
        title: 'Open & confirm identity',
        detail:
            'Greets by name in the previewed language, states the company and '
            'the enquiry being called about.',
      ),
      (
        step: 2,
        title: 'Qualify the requirement',
        detail:
            'Configuration, location, budget, timeline, home loan — only the '
            'gaps.',
      ),
      (
        step: 3,
        title: 'Pitch one matching option',
        detail:
            'Quotes real inventory from the workspace with one sharp benefit. '
            'Never invents a price.',
      ),
      (
        step: 4,
        title: 'Handle objections',
        detail:
            'Price, “just looking”, “already bought” — acknowledged in one line, '
            'then reframed.',
      ),
      (
        step: 5,
        title: 'Book the site visit',
        detail:
            'Offers two concrete slots and confirms day, time and how many '
            'people are coming.',
      ),
      (
        step: 6,
        title: 'Confirm & close',
        detail:
            'Repeats name, best number and slot, thanks them, then ends the call '
            'with a warm goodbye.',
      ),
    ];

const List<({String stage, String budget, String how})> _latencyBudget =
    <({String stage, String budget, String how})>[
      (
        stage: 'Answer → greeting audio',
        budget: '0.2–0.3 s',
        how: 'Greeting and call context pre-rendered during ringback',
      ),
      (
        stage: 'Caller stops → transcript',
        budget: '~0 ms',
        how: 'The transcribe model streams interims while they talk',
      ),
      (
        stage: 'Endpointing',
        budget: '280 ms',
        how: 'Energy VAD; the streaming interim is already complete',
      ),
      (
        stage: 'Transcript → first token',
        budget: '320–430 ms',
        how: 'gemini-2.5-flash, thinkingBudget 0, one-sentence turns',
      ),
      (
        stage: 'First token → first audio',
        budget: '~700 ms',
        how: 'Streaming TTS, first clause cut at 4–5 words',
      ),
      (
        stage: 'Turn total (measured)',
        budget: '1.33–1.40 s',
        how: '3 of 4 turns on the last verification call',
      ),
    ];

/// `buildGreetingPreview` — the line the bridge actually opens with.
///
/// Hindi, Punjabi and Marathi conjugate the first-person verb by the speaker's
/// gender, which is why the gender switch exists at all; the rest are neutral.
String _greetingPreview({
  required String name,
  required String company,
  required String agent,
  required String interest,
  required String language,
  required String gender,
}) {
  final String first = name.trim().split(RegExp(r'\s+')).first;
  final String n = first.isEmpty || first == 'ji' ? 'ji' : '$first ji';
  final bool male = gender == 'male';

  return switch (language) {
    'english' =>
      'Hello $n, this is $agent from $company. You had enquired about '
          '$interest — is now a good time?',
    'hindi' =>
      'नमस्ते $n, मैं $agent ${male ? 'बोल रहा हूँ' : 'बोल रही हूँ'} $company से। '
          'आपने $interest के लिए पूछा था ना?',
    'punjabi' =>
      'ਸਤ ਸ੍ਰੀ ਅਕਾਲ $n, ਮੈਂ $agent ${male ? 'ਬੋਲ ਰਿਹਾ ਹਾਂ' : 'ਬੋਲ ਰਹੀ ਹਾਂ'} $company ਤੋਂ। '
          'ਤੁਸੀਂ $interest ਲਈ ਪੁੱਛਿਆ ਸੀ?',
    'tamil' =>
      'வணக்கம் $n, நான் $company இல் இருந்து $agent பேசுகிறேன். $interest பற்றி '
          'நீங்கள் விசாரித்தீர்களே?',
    'telugu' =>
      'నమస్తే $n, నేను $company నుండి $agent మాట్లాడుతున్నాను. మీరు $interest '
          'గురించి అడిగారు కదా?',
    'marathi' =>
      'नमस्कार $n, मी $agent ${male ? 'बोलतोय' : 'बोलतेय'} $company मधून. तुम्ही '
          '$interest साठी विचारणा केली होती ना?',
    'bengali' =>
      'নমস্কার $n, আমি $company থেকে $agent বলছি। আপনি $interest সম্পর্কে '
          'জিজ্ঞাসা করেছিলেন?',
    'kannada' =>
      'ನಮಸ್ಕಾರ $n, ನಾನು $company ನಿಂದ $agent ಮಾತನಾಡುತ್ತಿದ್ದೇನೆ. ನೀವು $interest '
          'ಬಗ್ಗೆ ವಿಚಾರಿಸಿದ್ದೀರಿ?',
    _ =>
      'Hi $n, main $agent ${male ? 'bol raha hoon' : 'bol rahi hoon'} $company se. '
          'Aapne $interest ke liye enquiry ki thi na?',
  };
}

// ---------------------------------------------------------------------------
// GEMINI TTS-FLASH DEMO
// ---------------------------------------------------------------------------

/// `/dashboard/gemini-tts-flash-demo` — a real phone call built from three REST
/// calls instead of one Live-API session.
///
/// Everything that runs on a screen is here: the prospect brief, the nine
/// opening languages, the designed-voice presets (and the voice-design form),
/// the greeting preview, the live transcript with per-turn latency, the
/// pipeline diagram and the latency budget. What the phone cannot do is listen
/// in: the audio is PCM on the carrier's media stream.
class GeminiTtsDemoScreen extends ConsumerStatefulWidget {
  const GeminiTtsDemoScreen({super.key});

  @override
  ConsumerState<GeminiTtsDemoScreen> createState() => _GeminiTtsDemoScreenState();
}

class _GeminiTtsDemoScreenState extends ConsumerState<GeminiTtsDemoScreen> {
  final TextEditingController _name = TextEditingController(text: 'Rahul Sharma');
  final TextEditingController _phone = TextEditingController();
  final TextEditingController _company = TextEditingController(
    text: 'Nobogent Realty',
  );
  final TextEditingController _agent = TextEditingController(text: 'Aanya');
  final TextEditingController _reason = TextEditingController(
    text: '3 BHK in Mohali',
  );
  final TextEditingController _instruction = TextEditingController();
  final TextEditingController _designName = TextEditingController(
    text: 'Nobo Real Estate Advisor',
  );
  final TextEditingController _designDescription = TextEditingController(
    text: _defaultVoiceDesign,
  );

  String _gender = 'female';
  String _language = 'hinglish';
  String _voiceId = _ttsDefaultVoiceId;

  bool _booting = true;
  bool _settingsLoaded = false;
  Object? _loadError;
  String? _blockedRoute;

  Map<String, dynamic>? _health;
  Map<String, dynamic>? _dialLine;
  List<Map<String, dynamic>> _voices = const <Map<String, dynamic>>[];
  List<Map<String, dynamic>> _recent = const <Map<String, dynamic>>[];

  bool _designOpen = false;
  bool _designing = false;
  bool _auditioning = false;
  File? _audition;
  int? _auditionMs;

  bool _placing = false;
  String? _activeLeadId;
  Map<String, dynamic>? _status;
  Object? _actionError;
  Timer? _poll;

  @override
  void initState() {
    super.initState();
    if (ref.read(demoModeProvider)) {
      // No backend in the demo build: show the form with the note rather than a
      // spinner that never resolves.
      _booting = false;
      _settingsLoaded = true;
    } else {
      unawaited(_loadAll(first: true));
    }
  }

  @override
  void dispose() {
    _poll?.cancel();
    for (final TextEditingController c in <TextEditingController>[
      _name,
      _phone,
      _company,
      _agent,
      _reason,
      _instruction,
      _designName,
      _designDescription,
    ]) {
      c.dispose();
    }
    super.dispose();
  }

  bool get _isAdmin {
    final NoboProfile? me = ref.watch(accountProvider).value;
    final String role = (me?.role ?? '').toLowerCase();
    final String email = (me?.email ?? '').toLowerCase();
    return role == 'super_admin' || email == 'rchopra489@gmail.com';
  }

  Map<String, dynamic> get _lead => jMap(_status?['lead']);
  Map<String, dynamic> get _callJson => jMap(_status?['callJson']);
  Map<String, dynamic> get _prewarm => jMap(_status?['prewarm']);

  String get _callStatus {
    final String reported = jStrOr(_lead['voice_call_status']);
    if (reported.isNotEmpty) return reported;
    return _activeLeadId == null ? 'idle' : 'calling';
  }

  bool get _isLive {
    const List<String> live = <String>['calling', 'in_progress', 'queued'];
    return live.contains(_callStatus);
  }

  bool get _bridgeOk => _health == null || jBool(_health!['ok'], fallback: false);

  String get _greeting => _greetingPreview(
    name: _name.text,
    company: _company.text.trim().isEmpty ? 'Nobogent Realty' : _company.text.trim(),
    agent: _agent.text.trim().isEmpty ? 'Aanya' : _agent.text.trim(),
    interest: _reason.text.trim().isEmpty
        ? 'the property you enquired about'
        : _reason.text.trim(),
    language: _language,
    gender: _gender,
  );

  Future<void> _loadAll({bool first = false}) async {
    if (!mounted) return;
    setState(() {
      if (first) _booting = true;
      _loadError = null;
      _blockedRoute = null;
    });

    Object? refusal;
    try {
      final Map<String, dynamic> json = await ref
          .read(_demosApiProvider)
          .ttsStatus(health: true);
      if (!mounted) return;
      setState(() {
        _health = jMap(json['bridgeHealth']);
        _recent = jListMaps(json['recentCalls']);
      });
    } catch (e) {
      refusal ??= e;
    }

    try {
      final Map<String, dynamic> json = await ref
          .read(_demosApiProvider)
          .ttsDialLine();
      if (!mounted) return;
      setState(() => _dialLine = json);
    } catch (e) {
      refusal ??= e;
    }

    try {
      final Map<String, dynamic> json = await ref
          .read(_demosApiProvider)
          .ttsVoices();
      if (!mounted) return;
      setState(() => _voices = jListMaps(json['voices']));
    } catch (e) {
      refusal ??= e;
    }

    if (!mounted) return;
    final Object? failure = refusal;
    setState(() {
      _booting = false;
      _settingsLoaded = true;
      if (failure != null) {
        if (_isRouteRefusal(failure)) {
          _blockedRoute = '/api/voice/tts-flash';
        } else {
          _loadError = failure;
        }
      }
    });
  }

  Future<void> _pollOnce(String leadId) async {
    try {
      final Map<String, dynamic> json = await ref
          .read(_demosApiProvider)
          .ttsStatus(leadId: leadId);
      if (!mounted || !jBool(json['success'])) return;
      setState(() => _status = json);
      const List<String> terminal = <String>['completed', 'failed', 'no_answer'];
      if (terminal.contains(jStrOr(_lead['voice_call_status']))) {
        _poll?.cancel();
        _poll = null;
        unawaited(_loadAll());
      }
    } catch (_) {
      // Transient: the next tick retries.
    }
  }

  void _watch(String leadId) {
    _poll?.cancel();
    _poll = Timer.periodic(const Duration(milliseconds: 2500), (Timer timer) {
      unawaited(_pollOnce(leadId));
    });
    unawaited(_pollOnce(leadId));
  }

  Future<void> _auditionVoice() async {
    setState(() {
      _auditioning = true;
      _actionError = null;
      _blockedRoute = null;
    });
    try {
      final Map<String, dynamic> json = await ref
          .read(_demosApiProvider)
          .ttsPreview(text: _greeting, voiceId: _voiceId);
      final String audio = jStrOr(json['audio']);
      if (audio.isEmpty) {
        throw NoboFailure(
          NoboFailureKind.server,
          jStrOr(json['error'], 'The voice returned no audio.'),
        );
      }
      // The route answers base64 WAV, which is exactly what a temp file can
      // hold: decode once, play with the decoder the app already ships.
      final Directory dir = await getTemporaryDirectory();
      final File file = File(
        '${dir.path}/tts-flash-${DateTime.now().millisecondsSinceEpoch}.wav',
      );
      await file.writeAsBytes(base64Decode(audio), flush: true);
      if (!mounted) return;
      final File? previous = _audition;
      setState(() {
        _audition = file;
        _auditionMs = jIntN(json['tookMs']);
      });
      if (previous != null && previous.path != file.path) {
        unawaited(previous.delete().catchError((Object _) => previous));
      }
    } catch (e) {
      if (!mounted) return;
      setState(() {
        if (_isRouteRefusal(e)) {
          _blockedRoute = '/api/voice/tts-flash/preview';
        } else {
          _actionError = e;
        }
      });
    } finally {
      if (mounted) setState(() => _auditioning = false);
    }
  }

  Future<void> _designVoice() async {
    final String description = _designDescription.text.trim();
    if (description.length < 20) {
      _snack(context, 'Describe the voice in a sentence or two first.');
      return;
    }
    setState(() {
      _designing = true;
      _actionError = null;
      _blockedRoute = null;
    });
    try {
      final Map<String, dynamic> json = await ref
          .read(_demosApiProvider)
          .ttsCreateVoice(
            description: description,
            displayName: _designName.text.trim().isEmpty
                ? 'Designed voice'
                : _designName.text.trim(),
            gender: _gender,
          );
      if (!mounted) return;
      final String? id = jStr(json['voiceId']);
      setState(() {
        if (id != null) _voiceId = id;
        _designOpen = false;
      });
      _snack(
        context,
        'New voice created${id == null ? '' : ': $id'} '
        '(${(jInt(json['tookMs']) / 1000).toStringAsFixed(0)}s).',
      );
      unawaited(_loadAll());
    } catch (e) {
      if (!mounted) return;
      setState(() {
        if (_isRouteRefusal(e)) {
          _blockedRoute = '/api/voice/tts-flash/voice';
        } else {
          _actionError = e;
        }
      });
    } finally {
      if (mounted) setState(() => _designing = false);
    }
  }

  Future<void> _placeCall() async {
    if (_phone.text.trim().isEmpty) {
      _snack(context, 'Enter the prospect phone number first.');
      return;
    }
    if (_name.text.trim().isEmpty) {
      _snack(context, 'Enter the prospect name — the AI greets them by name.');
      return;
    }
    setState(() {
      _placing = true;
      _status = null;
      _actionError = null;
      _blockedRoute = null;
    });
    try {
      final Map<String, dynamic> json = await ref
          .read(_demosApiProvider)
          .ttsPlaceCall(<String, dynamic>{
            'prospectName': _name.text.trim(),
            'prospectPhone': _phone.text.trim(),
            'companyName': _company.text.trim(),
            'agentName': _agent.text.trim(),
            'gender': _gender,
            'language': _language,
            'reason': _reason.text.trim(),
            'instruction': _instruction.text.trim(),
            'voiceId': _voiceId,
          });
      if (!mounted) return;
      final String? leadId = jStr(json['leadId']);
      setState(() {
        _placing = false;
        _activeLeadId = leadId;
      });
      if (leadId != null) _watch(leadId);
      final bool prewarmed = jBool(json['prewarmed']);
      _snack(
        context,
        prewarmed
            ? 'Greeting pre-rendered in '
                  '${(jInt(json['prewarmMs']) / 1000).toStringAsFixed(1)}s — '
                  'dialling now.'
            : jStrOr(
                json['message'],
                'Dialling now — the greeting is generated live.',
              ),
      );
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _placing = false;
        if (_isRouteRefusal(e)) {
          _blockedRoute = '/api/voice/tts-flash/call';
        } else {
          _actionError = e;
        }
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final bool demo = ref.watch(demoModeProvider);

    if (!_isAdmin) {
      return _DemoPage(
        title: 'Gemini TTS-Flash demo',
        child: NoboEmptyState(
          icon: Icons.shield_outlined,
          title: 'Admin only',
          message:
              'The TTS-Flash pipeline demo places real outbound calls, so it is '
              'restricted to Nobogent admin accounts.',
          actionLabel: 'Close',
          onAction: () => _pop(context),
        ),
      );
    }

    return _DemoPage(
      title: 'Gemini TTS-Flash demo',
      actions: <Widget>[
        IconButton(
          icon: const Icon(Icons.refresh_rounded, size: 20),
          tooltip: 'Refresh bridge, voices and calls',
          onPressed: () => unawaited(_loadAll()),
        ),
      ],
      child: _booting
          ? const NoboLoading(label: 'Checking the voice bridge…')
          : RefreshIndicator(
              color: c.primary,
              backgroundColor: c.surface,
              onRefresh: () => _loadAll(),
              child: ListView(
                physics: const AlwaysScrollableScrollPhysics(),
                padding: const EdgeInsets.fromLTRB(
                  NoboSpace.gutter,
                  NoboSpace.base,
                  NoboSpace.gutter,
                  NoboSpace.giant,
                ),
                children: <Widget>[
                  _header(c, demo),
                  const SizedBox(height: NoboSpace.base),
                  if (_blockedRoute != null) ...<Widget>[
                    _RouteRejectedNote(
                      route: _blockedRoute!,
                      what: 'The TTS-Flash pipeline',
                    ),
                    const SizedBox(height: NoboSpace.md),
                  ],
                  if (_loadError != null) ...<Widget>[
                    NoboErrorState(
                      error: _loadError!,
                      onRetry: () => unawaited(_loadAll(first: true)),
                    ),
                    const SizedBox(height: NoboSpace.md),
                  ],
                  _StepCard(
                    step: 1,
                    title: 'Who is being called',
                    child: _prospectFields(demo),
                  ),
                  const SizedBox(height: NoboSpace.md),
                  _StepCard(
                    step: 2,
                    title: 'Opening language & designed voice',
                    subtitle:
                        'The voice mirrors whatever the prospect speaks next.',
                    trailing: TextButton.icon(
                      onPressed: _auditioning || demo
                          ? null
                          : () => unawaited(_auditionVoice()),
                      icon: _auditioning
                          ? const SizedBox(
                              width: 12,
                              height: 12,
                              child: CircularProgressIndicator(strokeWidth: 2),
                            )
                          : const Icon(Icons.play_arrow_rounded, size: 16),
                      label: Text(
                        'Audition',
                        style: NoboType.caption.copyWith(color: c.accent),
                      ),
                    ),
                    child: _voiceSection(c, demo),
                  ),
                  if (_audition != null) ...<Widget>[
                    const SizedBox(height: NoboSpace.sm),
                    _AudioTile(
                      label:
                          'Designed voice audition'
                          '${_auditionMs == null ? '' : ' · rendered in '
                                    '${(_auditionMs! / 1000).toStringAsFixed(1)}s'}',
                      file: _audition,
                      autoplay: true,
                    ),
                  ],
                  const SizedBox(height: NoboSpace.md),
                  _StepCard(
                    step: 3,
                    title: 'What the prospect will hear first',
                    child: _scriptPreview(c),
                  ),
                  const SizedBox(height: NoboSpace.base),
                  if (_actionError != null) ...<Widget>[
                    NoboInlineError(
                      message: mapError(_actionError!).message,
                      onDismiss: () => setState(() => _actionError = null),
                    ),
                    const SizedBox(height: NoboSpace.md),
                  ],
                  NoboButton(
                    label: _placing
                        ? 'Warming the pipeline…'
                        : _isLive
                        ? 'Call in progress…'
                        : 'Place the call',
                    icon: _placing || _isLive
                        ? null
                        : Icons.phone_forwarded_rounded,
                    size: NoboButtonSize.large,
                    expand: true,
                    loading: _placing,
                    onPressed: _placing || _isLive || demo
                        ? null
                        : () => unawaited(_placeCall()),
                  ),
                  const SizedBox(height: NoboSpace.sm),
                  Center(
                    child: Text(
                      demo
                          ? 'The demo workspace cannot place real calls.'
                          : '${_agent.text.trim()} calls '
                                '${_name.text.trim().isEmpty ? 'the prospect' : _name.text.trim()} '
                                'in ${_ttsLanguages.firstWhere((({String id, String label, String native, String region}) l) => l.id == _language).label}',
                      textAlign: TextAlign.center,
                      style: NoboType.caption.copyWith(
                        color: c.inkTertiary,
                        fontSize: 10.5,
                      ),
                    ),
                  ),
                  const NoboSectionHeader(title: 'Live call'),
                  _liveCard(c),
                  const NoboSectionHeader(title: 'Pipeline on the wire'),
                  _pipelineCard(c),
                  const NoboSectionHeader(title: 'Latency budget'),
                  _budgetCard(c),
                  NoboSectionHeader(
                    title: 'Recent pipeline calls',
                    action: 'Refresh',
                    onAction: () => unawaited(_loadAll()),
                  ),
                  _recentCard(c),
                ],
              ),
            ),
    );
  }

  Widget _header(NoboColors c, bool demo) {
    final ({String label, NoboPillTone tone}) state = _callState(_callStatus);
    final String? caller = jStr(_dialLine?['callerNumber']);
    final String? dialError = jStr(_dialLine?['error']);

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Text(
          'Gemini 3.8 Flash TTS · live call pipeline',
          style: NoboType.title.copyWith(color: c.ink),
        ),
        const SizedBox(height: 4),
        Text(
          '${_ttsModels.tts} voice · ${_ttsModels.asr} STT · '
          '${_ttsModels.llm} brain · Vobiz telephony',
          style: NoboType.caption.copyWith(color: c.inkSecondary, height: 1.4),
        ),
        const SizedBox(height: NoboSpace.md),
        Wrap(
          spacing: 6,
          runSpacing: 6,
          children: <Widget>[
            NoboPill(
              label: _bridgeOk ? 'Bridge online' : 'Bridge unreachable',
              tone: _bridgeOk ? NoboPillTone.positive : NoboPillTone.danger,
              icon: _bridgeOk ? Icons.podcasts_rounded : Icons.cloud_off_rounded,
              dense: true,
            ),
            NoboPill(label: state.label, tone: state.tone, dense: true),
            if (caller != null)
              NoboPill(
                label: 'From $caller',
                tone: NoboPillTone.neutral,
                icon: Icons.phone_rounded,
                dense: true,
              )
            else if (dialError != null)
              NoboPill(
                label: dialError,
                tone: NoboPillTone.caution,
                dense: true,
              ),
            if (demo)
              const NoboPill(
                label: 'Demo workspace',
                tone: NoboPillTone.caution,
                dense: true,
              ),
          ],
        ),
        const SizedBox(height: NoboSpace.md),
        const _InfoNote(
          icon: Icons.bolt_rounded,
          title: 'Three REST calls, not one WebSocket session',
          text:
              'Caller audio is transcribed, answered by a streaming LLM, and '
              'spoken by the TTS model with a voice designed for this pipeline. '
              'The caller can interrupt at any time, and the loop is engineered '
              'to keep first-audio latency near one second.',
        ),
      ],
    );
  }

  Widget _prospectFields(bool demo) {
    final NoboColors c = context.nobo;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        NoboTextField(
          controller: _name,
          label: 'Prospect name · required',
          hint: 'Rahul Sharma',
          textCapitalization: TextCapitalization.words,
          enabled: !demo,
          onChanged: (_) => setState(() {}),
        ),
        const SizedBox(height: NoboSpace.md),
        NoboTextField(
          controller: _phone,
          label: 'Phone number · required',
          hint: '98765 43210',
          keyboardType: TextInputType.phone,
          prefixIcon: Icons.phone_rounded,
          enabled: !demo,
        ),
        const SizedBox(height: NoboSpace.md),
        NoboTextField(
          controller: _company,
          label: 'Company the AI represents',
          hint: 'Nobogent Realty',
          textCapitalization: TextCapitalization.words,
          enabled: !demo,
          onChanged: (_) => setState(() {}),
        ),
        const SizedBox(height: NoboSpace.md),
        NoboTextField(
          controller: _agent,
          label: 'Agent name',
          hint: 'Aanya',
          textCapitalization: TextCapitalization.words,
          enabled: !demo,
          onChanged: (_) => setState(() {}),
        ),
        const SizedBox(height: NoboSpace.md),
        NoboTextField(
          controller: _reason,
          label: 'What did they enquire about',
          hint: '3 BHK in Mohali',
          enabled: !demo,
          onChanged: (_) => setState(() {}),
        ),
        const SizedBox(height: 4),
        Text(
          'Real inventory from your workspace is injected into the AI brief '
          'automatically.',
          style: NoboType.caption.copyWith(color: c.inkTertiary, fontSize: 10.5),
        ),
      ],
    );
  }

  Widget _voiceSection(NoboColors c, bool demo) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Text(
          'Agent gender',
          style: NoboType.micro.copyWith(color: c.inkTertiary),
        ),
        const SizedBox(height: 4),
        Text(
          'Drives Hindi, Punjabi and Marathi grammar and pronouns.',
          style: NoboType.caption.copyWith(color: c.inkTertiary, fontSize: 10),
        ),
        const SizedBox(height: NoboSpace.sm),
        NoboSegmented<String>(
          selected: _gender,
          onChanged: demo
              ? (String _) {}
              : (String value) {
                  setState(() {
                    _gender = value;
                    // Keep the default persona name in step with the gender.
                    const List<String> personas = <String>['Aanya', 'Kabir', 'Meera'];
                    if (personas.contains(_agent.text.trim())) {
                      _agent.text = value == 'male' ? 'Kabir' : 'Aanya';
                    }
                  });
                },
          segments: const <({String value, String label})>[
            (value: 'female', label: 'Female · bol rahi hoon'),
            (value: 'male', label: 'Male · bol raha hoon'),
          ],
        ),
        const SizedBox(height: NoboSpace.base),
        Text('Opens in', style: NoboType.micro.copyWith(color: c.inkTertiary)),
        const SizedBox(height: NoboSpace.sm),
        Wrap(
          spacing: 6,
          runSpacing: 6,
          children: <Widget>[
            for (final ({String id, String label, String native, String region}) lang
                in _ttsLanguages)
              GestureDetector(
                onTap: demo ? null : () => setState(() => _language = lang.id),
                behavior: HitTestBehavior.opaque,
                child: Container(
                  padding: const EdgeInsets.symmetric(
                    horizontal: 8,
                    vertical: 5,
                  ),
                  decoration: BoxDecoration(
                    color: _language == lang.id ? c.accent : c.surfaceSunken,
                    borderRadius: BorderRadius.circular(NoboRadius.xs),
                    border: Border.all(
                      color: _language == lang.id ? c.accent : c.border,
                    ),
                  ),
                  child: Text(
                    '${lang.native} · ${lang.label}',
                    style: NoboType.caption.copyWith(
                      color: _language == lang.id
                          ? c.onPrimary
                          : c.inkSecondary,
                      fontSize: 10,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                ),
              ),
          ],
        ),
        const SizedBox(height: NoboSpace.base),
        for (final ({String id, String name, String agentName, String gender, String description})
            preset in _ttsVoicePresets)
          Padding(
            padding: const EdgeInsets.only(bottom: 6),
            child: NoboCard(
              color: _voiceId == preset.id ? c.accentWash : c.surfaceSunken,
              border: false,
              onTap: demo
                  ? null
                  : () => setState(() {
                      _voiceId = preset.id;
                      _gender = preset.gender;
                      _agent.text = preset.agentName;
                    }),
              padding: const EdgeInsets.symmetric(
                horizontal: NoboSpace.md,
                vertical: NoboSpace.sm,
              ),
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Icon(
                    Icons.graphic_eq_rounded,
                    size: 15,
                    color: _voiceId == preset.id ? c.accent : c.inkTertiary,
                  ),
                  const SizedBox(width: NoboSpace.sm),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: <Widget>[
                        Text(
                          preset.name,
                          style: NoboType.label.copyWith(
                            color: _voiceId == preset.id ? c.accent : c.ink,
                          ),
                        ),
                        Text(
                          preset.description,
                          maxLines: 2,
                          overflow: TextOverflow.ellipsis,
                          style: NoboType.caption.copyWith(
                            color: c.inkTertiary,
                            fontSize: 10,
                            height: 1.35,
                          ),
                        ),
                      ],
                    ),
                  ),
                  Text(
                    preset.gender,
                    style: NoboType.caption.copyWith(
                      color: c.inkTertiary,
                      fontSize: 9,
                    ),
                  ),
                ],
              ),
            ),
          ),
        if (_voices.isNotEmpty) ...<Widget>[
          const SizedBox(height: NoboSpace.sm),
          Text(
            'Saved voices on this project',
            style: NoboType.micro.copyWith(color: c.inkTertiary),
          ),
          const SizedBox(height: 4),
          Wrap(
            spacing: 5,
            runSpacing: 5,
            children: <Widget>[
              for (final Map<String, dynamic> voice in _voices)
                GestureDetector(
                  onTap: demo
                      ? null
                      : () => setState(() {
                          final String? id = jStr(voice['id']);
                          if (id != null) _voiceId = id;
                          final String? g = jStr(voice['gender']);
                          if (g == 'male' || g == 'female') _gender = g!;
                        }),
                  behavior: HitTestBehavior.opaque,
                  child: Container(
                    padding: const EdgeInsets.symmetric(
                      horizontal: 7,
                      vertical: 4,
                    ),
                    decoration: BoxDecoration(
                      color: _voiceId == jStr(voice['id'])
                          ? c.positiveWash
                          : c.surfaceSunken,
                      borderRadius: BorderRadius.circular(NoboRadius.xs),
                      border: Border.all(
                        color: _voiceId == jStr(voice['id'])
                            ? c.positive
                            : c.border,
                      ),
                    ),
                    child: Text(
                      '${jStrOr(voice['name'], 'Voice')} · ${jStrOr(voice['id'])}',
                      style: NoboType.caption.copyWith(
                        color: _voiceId == jStr(voice['id'])
                            ? c.positive
                            : c.inkSecondary,
                        fontSize: 9.5,
                      ),
                    ),
                  ),
                ),
            ],
          ),
        ],
        const SizedBox(height: NoboSpace.sm),
        NoboButton(
          label: _designOpen ? 'Close the voice designer' : 'Design a new voice',
          icon: Icons.auto_fix_high_rounded,
          variant: NoboButtonVariant.outline,
          size: NoboButtonSize.small,
          expand: true,
          onPressed: demo
              ? null
              : () => setState(() => _designOpen = !_designOpen),
        ),
        if (_designOpen) ...<Widget>[
          const SizedBox(height: NoboSpace.sm),
          NoboCard(
            color: c.accentWash,
            border: false,
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                NoboTextField(
                  controller: _designName,
                  label: 'Voice name',
                  hint: 'Nobo Real Estate Advisor',
                  enabled: !_designing,
                ),
                const SizedBox(height: NoboSpace.sm),
                NoboTextField(
                  controller: _designDescription,
                  label: 'Voice description',
                  hint: 'Age, timbre, accent, energy and languages…',
                  maxLines: 5,
                  enabled: !_designing,
                ),
                const SizedBox(height: NoboSpace.sm),
                Text(
                  'Permanent traits only (age, timbre, accent, polyglot range). '
                  'Creating a voice takes about 20 seconds and stores it on the '
                  'project for good.',
                  style: NoboType.caption.copyWith(
                    color: c.inkSecondary,
                    fontSize: 10,
                    height: 1.45,
                  ),
                ),
                const SizedBox(height: NoboSpace.sm),
                NoboButton(
                  label: _designing ? 'Designing…' : 'Create voice',
                  icon: Icons.auto_awesome_rounded,
                  size: NoboButtonSize.small,
                  expand: true,
                  loading: _designing,
                  onPressed: _designing
                      ? null
                      : () => unawaited(_designVoice()),
                ),
              ],
            ),
          ),
        ],
        const SizedBox(height: NoboSpace.md),
        NoboTextField(
          controller: _instruction,
          label: 'Extra instruction for the AI (optional)',
          hint: 'e.g. mention the pre-launch price of 62 lakh',
          enabled: !demo,
        ),
      ],
    );
  }

  Widget _scriptPreview(NoboColors c) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Container(
          width: double.infinity,
          padding: const EdgeInsets.all(NoboSpace.md),
          decoration: const BoxDecoration(
            color: Color(0xFF0F172A),
            borderRadius: NoboRadius.rLg,
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Text(
                _greeting,
                style: NoboType.body.copyWith(
                  color: Colors.white,
                  height: 1.55,
                ),
              ),
              const SizedBox(height: NoboSpace.sm),
              Row(
                children: <Widget>[
                  const Icon(
                    Icons.volume_up_rounded,
                    size: 11,
                    color: Color(0xFF94A3B8),
                  ),
                  const SizedBox(width: 4),
                  Expanded(
                    child: Text(
                      'Pre-rendered during ringback · plays about 150 ms after '
                      'pickup',
                      style: NoboType.caption.copyWith(
                        color: const Color(0xFF94A3B8),
                        fontSize: 9.5,
                      ),
                    ),
                  ),
                ],
              ),
            ],
          ),
        ),
        const SizedBox(height: NoboSpace.sm),
        for (final ({int step, String title, String detail}) stage
            in _scriptStages)
          Padding(
            padding: const EdgeInsets.only(bottom: 6),
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Container(
                  width: 18,
                  height: 18,
                  alignment: Alignment.center,
                  decoration: BoxDecoration(
                    color: c.surfaceSunken,
                    borderRadius: BorderRadius.circular(NoboRadius.xs),
                    border: Border.all(color: c.border),
                  ),
                  child: Text(
                    '${stage.step}',
                    style: NoboType.caption.copyWith(
                      color: c.inkSecondary,
                      fontSize: 9,
                      fontWeight: FontWeight.w700,
                    ),
                  ),
                ),
                const SizedBox(width: NoboSpace.sm),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      Text(
                        stage.title,
                        style: NoboType.label.copyWith(color: c.ink),
                      ),
                      Text(
                        stage.detail,
                        style: NoboType.caption.copyWith(
                          color: c.inkTertiary,
                          fontSize: 10,
                          height: 1.4,
                        ),
                      ),
                    ],
                  ),
                ),
              ],
            ),
          ),
        const SizedBox(height: 4),
        const _InfoNote(
          icon: Icons.hearing_disabled_rounded,
          text:
              'The call audio is PCM on the carrier’s media stream, so the app '
              'cannot play it in. Everything below is what the bridge reports '
              'about that call — transcript, timings and outcome.',
        ),
      ],
    );
  }

  Widget _liveCard(NoboColors c) {
    final Map<String, dynamic> lead = _lead;
    final Map<String, dynamic> callJson = _callJson;
    final Map<String, dynamic> metrics = jMap(callJson['metrics']);
    final List<Map<String, dynamic>> turns = jListMaps(metrics['turns']);
    final List<Map<String, dynamic>> transcript = jListMaps(
      lead['voice_call_transcript'],
    );
    final ({String label, NoboPillTone tone}) state = _callState(_callStatus);
    final dynamic readyMs = _prewarm['readyMs'];
    final dynamic greetingMs = metrics['greeting_ready_ms'];
    final dynamic avgTurn = metrics['avg_turn_ms'];

    return NoboCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Icon(
                _isLive ? Icons.radio_button_checked_rounded : Icons.mic_none_rounded,
                size: 16,
                color: _isLive ? c.positive : c.inkTertiary,
              ),
              const SizedBox(width: 6),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Text(
                      'Live call',
                      style: NoboType.bodyStrong.copyWith(color: c.ink),
                    ),
                    Text(
                      lead.isEmpty
                          ? 'No active call'
                          : '${jStrOr(lead['name'], 'Prospect')} · ${jStrOr(lead['phone'])}',
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: NoboType.caption.copyWith(
                        color: c.inkTertiary,
                        fontSize: 10,
                      ),
                    ),
                  ],
                ),
              ),
              NoboPill(label: state.label, tone: state.tone, dense: true),
            ],
          ),
          const SizedBox(height: NoboSpace.md),
          Row(
            children: <Widget>[
              Expanded(
                child: _Metric(
                  label: 'Greeting',
                  value: jBool(_prewarm['ready'])
                      ? '${(jInt(readyMs) / 1000).toStringAsFixed(1)}s'
                      : jStr(greetingMs) == null
                      ? '—'
                      : '${(jInt(greetingMs) / 1000).toStringAsFixed(1)}s',
                  hint: 'pre-render',
                ),
              ),
              const SizedBox(width: 6),
              Expanded(
                child: _Metric(
                  label: 'Avg turn',
                  value: jStr(avgTurn) == null
                      ? '—'
                      : '${(jInt(avgTurn) / 1000).toStringAsFixed(1)}s',
                  hint: 'STT+LLM+TTS',
                ),
              ),
              const SizedBox(width: 6),
              Expanded(
                child: _Metric(
                  label: 'Turns',
                  value: '${transcript.length}',
                  hint: 'spoken',
                ),
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.md),
          if (transcript.isEmpty)
            NoboEmptyState(
              compact: true,
              icon: Icons.phone_in_talk_rounded,
              title: _activeLeadId == null
                  ? 'No call placed yet'
                  : 'Waiting for an answer',
              message: _activeLeadId == null
                  ? 'Place a call above and the transcript streams in here, one '
                        'bubble per turn, with the latency of each one.'
                  : 'The bridge writes the first turn as soon as the prospect '
                        'says something. If they never pick up, the status above '
                        'says so.',
            )
          else
            Column(
              children: <Widget>[
                for (final Map<String, dynamic> turn in transcript)
                  Padding(
                    padding: const EdgeInsets.only(bottom: 6),
                    child: _TranscriptBubble(
                      role: jStrOr(turn['role'], 'caller'),
                      message: jStrOr(turn['message']),
                      agentName: jStrOr(jStr(lead['agent_name']), _agent.text.trim()),
                      latencyMs: jIntN(turn['latency_ms']),
                    ),
                  ),
                if (_isLive && transcript.isNotEmpty)
                  Row(
                    children: <Widget>[
                      Icon(
                        Icons.circle,
                        size: 6,
                        color: c.positive,
                      ),
                      const SizedBox(width: 4),
                      Text(
                        'listening…',
                        style: NoboType.caption.copyWith(
                          color: c.inkTertiary,
                          fontSize: 10,
                        ),
                      ),
                    ],
                  ),
              ],
            ),
          if (jStr(lead['voice_call_summary']) != null) ...<Widget>[
            const SizedBox(height: NoboSpace.md),
            _InfoNote(
              tone: NoboPillTone.brand,
              icon: Icons.summarize_rounded,
              title: 'Call summary',
              text: jStrOr(lead['voice_call_summary']),
            ),
            const SizedBox(height: 6),
            Wrap(
              spacing: 5,
              runSpacing: 5,
              children: <Widget>[
                if (jStr(callJson['outcome']) != null)
                  NoboPill(
                    label: 'outcome: ${jStr(callJson['outcome'])}',
                    tone: NoboPillTone.neutral,
                    dense: true,
                  ),
                if (jStr(callJson['sentiment']) != null)
                  NoboPill(
                    label: 'sentiment: ${jStr(callJson['sentiment'])}',
                    tone: NoboPillTone.neutral,
                    dense: true,
                  ),
                if (jStr(metrics['duration_sec']) != null)
                  NoboPill(
                    label: '${_seconds(jDblN(metrics['duration_sec']))} call',
                    tone: NoboPillTone.neutral,
                    dense: true,
                  ),
              ],
            ),
          ],
          if (_callStatus == 'failed') ...<Widget>[
            const SizedBox(height: NoboSpace.md),
            const _InfoNote(
              tone: NoboPillTone.danger,
              icon: Icons.error_outline_rounded,
              title: 'The carrier rejected the call',
              text:
                  'Check the caller ID number assigned to this account, then '
                  'retry. The bridge reports the reason on the call row.',
            ),
          ],
          if (turns.isNotEmpty) ...<Widget>[
            const SizedBox(height: NoboSpace.md),
            Text(
              'Per-turn latency',
              style: NoboType.micro.copyWith(color: c.inkTertiary),
            ),
            const SizedBox(height: 4),
            for (int i = 0; i < turns.length; i++)
              Padding(
                padding: const EdgeInsets.only(bottom: 3),
                child: Row(
                  children: <Widget>[
                    SizedBox(
                      width: 22,
                      child: Text(
                        '#${i + 1}',
                        style: NoboType.caption.copyWith(
                          color: c.inkTertiary,
                          fontSize: 9.5,
                        ),
                      ),
                    ),
                    Text(
                      'stt ${jStrOr(turns[i]['asr_ms'], '—')}ms',
                      style: NoboType.caption.copyWith(
                        color: c.info,
                        fontSize: 9.5,
                      ),
                    ),
                    const SizedBox(width: 8),
                    Text(
                      'llm ${jStrOr(turns[i]['llm_ttfb_ms'], '—')}ms',
                      style: NoboType.caption.copyWith(
                        color: c.accent,
                        fontSize: 9.5,
                      ),
                    ),
                    const Spacer(),
                    Text(
                      '${jStrOr(turns[i]['total_ms'], '—')}ms total',
                      style: NoboType.caption.copyWith(
                        color: c.positive,
                        fontSize: 9.5,
                        fontWeight: FontWeight.w700,
                      ),
                    ),
                  ],
                ),
              ),
          ],
        ],
      ),
    );
  }

  Widget _pipelineCard(NoboColors c) {
    const List<({String label, String detail, IconData icon})> steps =
        <({String label, String detail, IconData icon})>[
          (
            label: 'Vobiz media stream',
            detail: 'l16 PCM · 16 kHz · bidirectional',
            icon: Icons.phone_in_talk_rounded,
          ),
          (
            label: 'STT · gemini-3.5-transcribe-live',
            detail: 'thinkingBudget 0 · trimmed utterance · ~1.5s',
            icon: Icons.mic_rounded,
          ),
          (
            label: 'Brain · gemini-2.5-flash',
            detail: 'streaming tokens · clause splitting · ~1.3s to first token',
            icon: Icons.memory_rounded,
          ),
          (
            label: 'TTS · gemini-3.8-flash-tts',
            detail: 'designed voice · 24k→16k · ~1.1s to first audio',
            icon: Icons.graphic_eq_rounded,
          ),
          (
            label: 'Latency masking',
            detail: 'backchannel filler under 500 ms · barge-in any time',
            icon: Icons.bolt_rounded,
          ),
        ];

    return NoboCard(
      color: c.navy,
      border: false,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Icon(Icons.waves_rounded, size: 15, color: c.info),
              const SizedBox(width: 6),
              Expanded(
                child: Text(
                  'Pipeline on the wire',
                  style: NoboType.label.copyWith(color: c.onNavy),
                ),
              ),
              const NoboPill(
                label: 'live',
                tone: NoboPillTone.positive,
                dense: true,
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.sm),
          for (final ({String label, String detail, IconData icon}) step in steps)
            Padding(
              padding: const EdgeInsets.only(bottom: 4),
              child: Row(
                children: <Widget>[
                  Icon(step.icon, size: 12, color: c.info),
                  const SizedBox(width: 6),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: <Widget>[
                        Text(
                          step.label,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: NoboType.caption.copyWith(
                            color: c.onNavy,
                            fontSize: 10.5,
                            fontWeight: FontWeight.w600,
                          ),
                        ),
                        Text(
                          step.detail,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: NoboType.caption.copyWith(
                            color: c.onNavy.withValues(alpha: 0.6),
                            fontSize: 9.5,
                          ),
                        ),
                      ],
                    ),
                  ),
                ],
              ),
            ),
          const SizedBox(height: 4),
          Text(
            'Zero Live-API sessions. Every hop is a plain REST call, so the same '
            'code path scales horizontally and each stage can be swapped or '
            'A/B tested on its own.',
            style: NoboType.caption.copyWith(
              color: c.onNavy.withValues(alpha: 0.7),
              fontSize: 10,
              height: 1.45,
            ),
          ),
        ],
      ),
    );
  }

  Widget _budgetCard(NoboColors c) {
    return NoboCard(
      padding: const EdgeInsets.symmetric(
        horizontal: NoboSpace.md,
        vertical: NoboSpace.xs,
      ),
      child: Column(
        children: <Widget>[
          for (int i = 0; i < _latencyBudget.length; i++) ...<Widget>[
            if (i > 0) Divider(height: 1, color: c.hairline),
            Padding(
              padding: const EdgeInsets.symmetric(vertical: NoboSpace.sm),
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: <Widget>[
                        Text(
                          _latencyBudget[i].stage,
                          style: NoboType.label.copyWith(color: c.ink),
                        ),
                        Text(
                          _latencyBudget[i].how,
                          style: NoboType.caption.copyWith(
                            color: c.inkTertiary,
                            fontSize: 10,
                            height: 1.4,
                          ),
                        ),
                      ],
                    ),
                  ),
                  const SizedBox(width: NoboSpace.sm),
                  NoboPill(
                    label: _latencyBudget[i].budget,
                    tone: NoboPillTone.positive,
                    dense: true,
                  ),
                ],
              ),
            ),
          ],
        ],
      ),
    );
  }

  Widget _recentCard(NoboColors c) {
    if (!_settingsLoaded) {
      return const SizedBox(
        height: 100,
        child: NoboLoading(label: 'Loading recent calls…'),
      );
    }
    if (_recent.isEmpty) {
      return NoboEmptyState(
        compact: true,
        icon: Icons.history_rounded,
        title: 'No calls placed yet',
        message:
            'Calls made from this pipeline appear here with their status, so a '
            'demo can be inspected again afterwards.',
        actionLabel: 'Refresh',
        onAction: () => unawaited(_loadAll()),
      );
    }
    return NoboCard(
      padding: EdgeInsets.zero,
      child: Column(
        children: <Widget>[
          for (int i = 0; i < _recent.length; i++) ...<Widget>[
            if (i > 0) Divider(height: 1, color: c.hairline),
            _RecentCallRow(
              call: _recent[i],
              selected: _activeLeadId == jStr(_recent[i]['id']),
              onTap: () {
                final String? id = jStr(_recent[i]['id']);
                if (id == null) return;
                setState(() {
                  _activeLeadId = id;
                  _status = null;
                });
                _watch(id);
              },
            ),
          ],
        ],
      ),
    );
  }
}

/// A small metric tile — greeting time, average turn, spoken turns.
class _Metric extends StatelessWidget {
  const _Metric({required this.label, required this.value, required this.hint});

  final String label;
  final String value;
  final String hint;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Container(
      padding: const EdgeInsets.symmetric(
        horizontal: NoboSpace.sm,
        vertical: 6,
      ),
      decoration: BoxDecoration(
        color: c.surfaceSunken,
        borderRadius: NoboRadius.rSm,
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Text(
            label,
            style: NoboType.micro.copyWith(
              color: c.inkTertiary,
              fontSize: 8.5,
              letterSpacing: 0.4,
            ),
          ),
          Text(
            value,
            style: NoboType.numeric(
              NoboType.bodyStrong,
            ).copyWith(color: c.ink, fontSize: 13),
          ),
          Text(
            hint,
            style: NoboType.caption.copyWith(
              color: c.inkTertiary,
              fontSize: 8.5,
            ),
          ),
        ],
      ),
    );
  }
}

/// One transcript turn: the agent on the left, the prospect on the right.
class _TranscriptBubble extends StatelessWidget {
  const _TranscriptBubble({
    required this.role,
    required this.message,
    required this.agentName,
    this.latencyMs,
  });

  final String role;
  final String message;
  final String agentName;
  final int? latencyMs;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final bool agent = role == 'agent';
    return Row(
      mainAxisAlignment: agent ? MainAxisAlignment.start : MainAxisAlignment.end,
      children: <Widget>[
        Flexible(
          child: Container(
            padding: const EdgeInsets.symmetric(
              horizontal: NoboSpace.sm,
              vertical: 6,
            ),
            decoration: BoxDecoration(
              color: agent ? c.accentWash : c.navy,
              borderRadius: BorderRadius.circular(NoboRadius.md),
              border: agent ? Border.all(color: c.accent.withValues(alpha: 0.2)) : null,
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Text(
                  message,
                  style: NoboType.caption.copyWith(
                    color: agent ? c.ink : c.onNavy,
                    fontSize: 11,
                    height: 1.5,
                  ),
                ),
                const SizedBox(height: 2),
                Row(
                  children: <Widget>[
                    Icon(
                      agent ? Icons.volume_up_rounded : Icons.person_rounded,
                      size: 9,
                      color: agent ? c.accent : c.onNavy.withValues(alpha: 0.6),
                    ),
                    const SizedBox(width: 3),
                    Text(
                      agent ? agentName : 'Prospect',
                      style: NoboType.caption.copyWith(
                        color: agent
                            ? c.accent
                            : c.onNavy.withValues(alpha: 0.6),
                        fontSize: 8.5,
                      ),
                    ),
                    if (latencyMs != null) ...<Widget>[
                      const SizedBox(width: 4),
                      Text(
                        '${latencyMs}ms',
                        style: NoboType.caption.copyWith(
                          color: agent ? c.accent : c.onNavy.withValues(alpha: 0.6),
                          fontSize: 8.5,
                        ),
                      ),
                    ],
                  ],
                ),
              ],
            ),
          ),
        ),
      ],
    );
  }
}

/// A row of the recent-calls list.
class _RecentCallRow extends StatelessWidget {
  const _RecentCallRow({
    required this.call,
    required this.selected,
    required this.onTap,
  });

  final Map<String, dynamic> call;
  final bool selected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final ({String label, NoboPillTone tone}) state = _callState(
      jStr(call['voice_call_status']),
    );
    final DateTime? created = jDate(call['created_at']);

    return NoboCard(
      onTap: onTap,
      border: false,
      color: selected ? c.primaryWash : null,
      radius: 0,
      padding: const EdgeInsets.symmetric(
        horizontal: NoboSpace.md,
        vertical: NoboSpace.sm,
      ),
      child: Row(
        children: <Widget>[
          Icon(
            Icons.circle,
            size: 7,
            color: switch (state.tone) {
              NoboPillTone.positive => c.positive,
              NoboPillTone.caution => c.caution,
              NoboPillTone.danger => c.danger,
              NoboPillTone.brand => c.info,
              _ => c.inkTertiary,
            },
          ),
          const SizedBox(width: NoboSpace.sm),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Text(
                  jStrOr(call['name'], 'Prospect'),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: NoboType.label.copyWith(color: c.ink),
                ),
                Text(
                  '${jStrOr(call['phone'])}'
                  '${created == null ? '' : ' · ${_fmtDateTime(created)}'}',
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: NoboType.caption.copyWith(
                    color: c.inkTertiary,
                    fontSize: 10,
                  ),
                ),
              ],
            ),
          ),
          const SizedBox(width: NoboSpace.sm),
          NoboPill(label: state.label, tone: state.tone, dense: true),
        ],
      ),
    );
  }
}

// ---------------------------------------------------------------------------
// INBOUND DEMO
// ---------------------------------------------------------------------------

/// The receptionist's settings, as `/api/inbound/line` reads and writes them.
@immutable
class _InboundLine {
  const _InboundLine({
    required this.did,
    required this.enabled,
    required this.voiceName,
    required this.language,
    required this.greeting,
    required this.script,
    required this.includeCatalogue,
    required this.forwardingNumber,
    required this.campaignId,
  });

  final String did;
  final bool enabled;
  final String voiceName;
  final String language;
  final String greeting;
  final String script;
  final bool includeCatalogue;
  final String? forwardingNumber;
  final String? campaignId;

  _InboundLine copyWith({
    String? did,
    bool? enabled,
    String? voiceName,
    String? language,
    String? greeting,
    String? script,
    bool? includeCatalogue,
    String? forwardingNumber,
  }) {
    return _InboundLine(
      did: did ?? this.did,
      enabled: enabled ?? this.enabled,
      voiceName: voiceName ?? this.voiceName,
      language: language ?? this.language,
      greeting: greeting ?? this.greeting,
      script: script ?? this.script,
      includeCatalogue: includeCatalogue ?? this.includeCatalogue,
      forwardingNumber: forwardingNumber ?? this.forwardingNumber,
      campaignId: campaignId,
    );
  }

  Map<String, dynamic> toJson() => <String, dynamic>{
    'did': did,
    'enabled': enabled,
    'voiceName': voiceName,
    'language': language,
    'greeting': greeting,
    'script': script,
    'includeCatalogue': includeCatalogue,
  };

  factory _InboundLine.fromJson(Map<String, dynamic> json) {
    return _InboundLine(
      did: jStrOr(json['did']),
      enabled: jBool(json['enabled']),
      voiceName: jStrOr(json['voiceName'], 'Aoede'),
      language: jStrOr(json['language'], 'hinglish'),
      greeting: jStrOr(json['greeting']),
      script: jStrOr(json['script']),
      includeCatalogue: jBool(json['includeCatalogue']),
      forwardingNumber: jStr(json['forwardingNumber']),
      campaignId: jStr(json['campaignId']),
    );
  }
}

/// `/dashboard/inbound-demo` — the test bench for the AI receptionist.
///
/// The outbound demos ring a prospect; this is the mirror image: the owner
/// forwards their own phone to a Nobogent number and the AI answers as the
/// business. Nothing here dials anyone — the carrier leg belongs to the owner's
/// phone — so the page's job is to prove the two things that silently break
/// before the call: the voice engine, and whether the answer webhook returns a
/// media stream for this number.
class InboundDemoScreen extends ConsumerStatefulWidget {
  const InboundDemoScreen({super.key});

  @override
  ConsumerState<InboundDemoScreen> createState() => _InboundDemoScreenState();
}

class _InboundDemoScreenState extends ConsumerState<InboundDemoScreen> {
  final TextEditingController _greeting = TextEditingController();
  final TextEditingController _script = TextEditingController();

  bool _loading = true;
  Object? _error;
  String? _blockedRoute;

  Map<String, dynamic> _payload = <String, dynamic>{};
  _InboundLine? _form;

  bool _saving = false;
  bool _probing = false;
  bool _testing = false;
  Map<String, dynamic>? _testResult;
  ({String text, NoboPillTone tone})? _notice;
  Timer? _poll;

  @override
  void initState() {
    super.initState();
    if (ref.read(demoModeProvider)) {
      _loading = false;
    } else {
      unawaited(_load(first: true));
    }
  }

  @override
  void dispose() {
    _poll?.cancel();
    _greeting.dispose();
    _script.dispose();
    super.dispose();
  }

  Map<String, dynamic> get _readiness => jMap(_payload['readiness']);
  bool get _canAnswer => jBool(_readiness['canAnswer']);
  List<String> get _blockers => jListStrs(_readiness['blockers']);
  List<String> get _warnings => jListStrs(_readiness['warnings']);
  String get _answerUrl => jStrOr(_payload['answerUrl']);
  List<String> get _didCandidates => jListStrs(_payload['didCandidates']);
  List<String> get _voices =>
      jListStrs(jMap(_payload['choices'])['voices']);
  List<String> get _languages =>
      jListStrs(jMap(_payload['choices'])['languages']);
  List<Map<String, dynamic>> get _recentCalls =>
      jListMaps(_payload['recentCalls']);
  Map<String, dynamic>? get _lastHit => jMapN(_payload['lastCarrierHit']);

  Future<void> _load({bool first = false, bool probe = false}) async {
    if (!mounted) return;
    setState(() {
      if (first) _loading = true;
      _error = null;
      _blockedRoute = null;
      if (probe) _probing = true;
    });
    try {
      final Map<String, dynamic> json = await ref
          .read(_demosApiProvider)
          .inboundLine(probe: probe);
      if (!mounted) return;
      final _InboundLine line = _InboundLine.fromJson(jMap(json['config']));
      setState(() {
        _payload = json;
        // An unsaved edit must never be clobbered by a refresh.
        if (_form == null) {
          _form = line;
          _greeting.text = line.greeting;
          _script.text = line.script;
        }
        _loading = false;
        _probing = false;
      });
      _startPolling();
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _loading = false;
        _probing = false;
        if (_isRouteRefusal(e)) {
          _blockedRoute = '/api/inbound/line';
        } else {
          _error = e;
        }
      });
    }
  }

  /// Watches for the call while the owner is on the phone. Only the caller list
  /// and the readiness block are refreshed — never the form.
  void _startPolling() {
    if (_poll != null) return;
    _poll = Timer.periodic(const Duration(seconds: 6), (Timer timer) {
      unawaited(() async {
        try {
          final Map<String, dynamic> json = await ref
              .read(_demosApiProvider)
              .inboundLine();
          if (!mounted) return;
          setState(() {
            _payload = <String, dynamic>{
              ..._payload,
              'recentCalls': json['recentCalls'],
              'readiness': json['readiness'],
              'lastCarrierHit': json['lastCarrierHit'],
            };
          });
        } catch (_) {
          // A dropped poll is not worth surfacing.
        }
      }());
    });
  }

  Future<void> _save() async {
    final _InboundLine? form = _form;
    if (form == null || _saving) return;
    setState(() {
      _saving = true;
      _notice = null;
    });
    try {
      final Map<String, dynamic> json = await ref
          .read(_demosApiProvider)
          .inboundAction(<String, dynamic>{
            'action': 'save',
            ...form.toJson(),
            'greeting': _greeting.text,
            'script': _script.text,
          });
      if (!mounted) return;
      final _InboundLine saved = _InboundLine.fromJson(jMap(json['config']));
      setState(() {
        _payload = <String, dynamic>{
          ..._payload,
          'config': json['config'],
          'readiness': json['readiness'],
          'stored': true,
        };
        _form = saved;
        _greeting.text = saved.greeting;
        _script.text = saved.script;
        _notice = (
          text: jStrOr(json['message'], 'Receptionist saved.'),
          tone: jStr(json['campaignError']) == null
              ? NoboPillTone.positive
              : NoboPillTone.caution,
        );
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        if (_isRouteRefusal(e)) {
          _blockedRoute = '/api/inbound/line';
        } else {
          _notice = (text: mapError(e).message, tone: NoboPillTone.danger);
        }
      });
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  Future<void> _runWebhookTest() async {
    if (_testing) return;
    setState(() {
      _testing = true;
      _testResult = null;
      _notice = null;
    });
    try {
      final Map<String, dynamic> json = await ref
          .read(_demosApiProvider)
          .inboundAction(<String, dynamic>{'action': 'simulate'});
      if (!mounted) return;
      setState(() {
        _testResult = json;
        _notice = (
          text: jStrOr(json['message'], 'The webhook test finished.'),
          tone: jBool(json['ok']) ? NoboPillTone.positive : NoboPillTone.caution,
        );
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        if (_isRouteRefusal(e)) {
          _blockedRoute = '/api/inbound/line';
        } else {
          _notice = (text: mapError(e).message, tone: NoboPillTone.danger);
        }
      });
    } finally {
      if (mounted) setState(() => _testing = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final bool demo = ref.watch(demoModeProvider);

    return _DemoPage(
      title: 'Inbound receptionist',
      actions: <Widget>[
        IconButton(
          icon: const Icon(Icons.refresh_rounded, size: 20),
          tooltip: 'Re-check readiness',
          onPressed: demo || _probing ? null : () => unawaited(_load(probe: true)),
        ),
      ],
      child: demo
          ? NoboEmptyState(
              icon: Icons.phone_forwarded_rounded,
              title: 'The inbound line needs your live account',
              message:
                  'This build is running on the demo workspace, so there is no '
                  'Nobogent number to forward your phone to and no bridge to '
                  'answer it. Sign in with your own account to configure the '
                  'receptionist.',
              actionLabel: 'How this works',
              onAction: () => unawaited(
                _openDashboard(context, '/dashboard/inbound-demo'),
              ),
            )
          : _loading
          ? const NoboLoading(label: 'Loading the inbound line…')
          : _error != null
          ? NoboErrorState(
              error: _error!,
              onRetry: () => unawaited(_load(first: true)),
            )
          : RefreshIndicator(
              color: c.primary,
              backgroundColor: c.surface,
              onRefresh: () => _load(probe: true),
              child: ListView(
                physics: const AlwaysScrollableScrollPhysics(),
                padding: const EdgeInsets.fromLTRB(
                  NoboSpace.gutter,
                  NoboSpace.base,
                  NoboSpace.gutter,
                  NoboSpace.giant,
                ),
                children: <Widget>[
                  _intro(c),
                  if (_notice != null) ...<Widget>[
                    const SizedBox(height: NoboSpace.md),
                    _noticeBanner(c),
                  ],
                  if (_blockedRoute != null) ...<Widget>[
                    const SizedBox(height: NoboSpace.md),
                    _RouteRejectedNote(
                      route: _blockedRoute!,
                      what: 'The receptionist settings',
                    ),
                  ],
                  const SizedBox(height: NoboSpace.md),
                  _numberCard(c),
                  const NoboSectionHeader(title: 'Can it answer right now?'),
                  _readinessCard(c),
                  const NoboSectionHeader(title: 'Turn forwarding on'),
                  _forwardingCard(c),
                  const NoboSectionHeader(title: 'The receptionist'),
                  _receptionistCard(c),
                  const NoboSectionHeader(title: 'Recent inbound calls'),
                  _recentCard(c),
                ],
              ),
            ),
    );
  }

  Widget _intro(NoboColors c) {
    final String business = jStrOr(_payload['businessName'], 'your business');
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Row(
          children: <Widget>[
            Icon(Icons.phone_forwarded_rounded, size: 14, color: c.primary),
            const SizedBox(width: 6),
            Text(
              'INBOUND RECEPTIONIST',
              style: NoboType.micro.copyWith(color: c.primary),
            ),
          ],
        ),
        const SizedBox(height: 6),
        Text(
          'Answer your own phone with AI',
          style: NoboType.title.copyWith(color: c.ink),
        ),
        const SizedBox(height: 4),
        Text(
          'Turn on call forwarding from your personal number to the Nobogent '
          'number below. When someone rings your phone, the AI answers as '
          '$business — greeting them, answering from your catalogue, and taking '
          'a callback.',
          style: NoboType.body.copyWith(color: c.inkSecondary, height: 1.5),
        ),
        const SizedBox(height: NoboSpace.md),
        Wrap(
          spacing: 6,
          runSpacing: 6,
          children: <Widget>[
            NoboPill(
              label: _canAnswer ? 'Ready' : 'Blocked',
              tone: _canAnswer ? NoboPillTone.positive : NoboPillTone.danger,
              icon: _canAnswer
                  ? Icons.check_circle_rounded
                  : Icons.error_outline_rounded,
              dense: true,
            ),
            if (jStr(_form?.forwardingNumber) != null)
              NoboPill(
                label: 'Your line ${_prettyPhone(_form!.forwardingNumber!)}',
                tone: NoboPillTone.neutral,
                dense: true,
              ),
            if (jStr(_payload['industry']) != null)
              NoboPill(
                label: jStrOr(_payload['industry']),
                tone: NoboPillTone.accent,
                dense: true,
              ),
          ],
        ),
      ],
    );
  }

  Widget _noticeBanner(NoboColors c) {
    final ({String text, NoboPillTone tone}) notice = _notice!;
    return _InfoNote(
      text: notice.text,
      tone: notice.tone,
      icon: switch (notice.tone) {
        NoboPillTone.positive => Icons.check_circle_outline_rounded,
        NoboPillTone.danger => Icons.error_outline_rounded,
        _ => Icons.warning_amber_rounded,
      },
    );
  }

  Widget _numberCard(NoboColors c) {
    final String did = _form?.did ?? '';
    final String digits = did.replaceAll(RegExp(r'\D'), '');
    final String unconditional = '*21*$digits#';
    const String cancel = '##21#';

    return NoboCard(
      color: c.navy,
      border: false,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Text(
            'YOUR NOBOGENT INBOUND NUMBER',
            style: NoboType.micro.copyWith(
              color: c.onNavy.withValues(alpha: 0.65),
              fontSize: 9.5,
            ),
          ),
          const SizedBox(height: 4),
          Text(
            did.isEmpty ? 'No number assigned yet' : _prettyPhone(did),
            style: NoboType.numeric(
              NoboType.title,
            ).copyWith(color: c.onNavy),
          ),
          const SizedBox(height: NoboSpace.md),
          Row(
            children: <Widget>[
              Expanded(
                child: _GhostChip(
                  label: 'Copy number',
                  icon: Icons.copy_rounded,
                  onTap: digits.isEmpty
                      ? null
                      : () => unawaited(_copyText(context, digits, 'Number')),
                ),
              ),
              const SizedBox(width: NoboSpace.sm),
              Expanded(
                child: _GhostChip(
                  label: 'Call it',
                  icon: Icons.phone_rounded,
                  onTap: digits.isEmpty
                      ? null
                      : () => unawaited(_dialNumber(context, did)),
                ),
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.md),
          Text(
            'You do not need call forwarding to test this. Dial the number '
            'above from any other phone: the receptionist answers exactly as it '
            'would for a forwarded call — the forwarding hop is only how your '
            'own line gets here.',
            style: NoboType.caption.copyWith(
              color: c.onNavy.withValues(alpha: 0.8),
              height: 1.5,
            ),
          ),
          const SizedBox(height: 6),
          GestureDetector(
            onTap: digits.isEmpty
                ? null
                : () => unawaited(_copyText(context, unconditional, 'Forwarding code')),
            behavior: HitTestBehavior.opaque,
            child: Text(
              'Turning forwarding off later: dial $cancel. '
              'To send all calls here: $unconditional (tap to copy).',
              style: NoboType.caption.copyWith(
                color: c.onNavy.withValues(alpha: 0.6),
                fontSize: 10,
                height: 1.5,
              ),
            ),
          ),
        ],
      ),
    );
  }

  Widget _readinessCard(NoboColors c) {
    final Map<String, dynamic> bridge = jMap(_readiness['bridge']);
    final Map<String, dynamic> config = jMap(_readiness['config']);
    final bool bridgeOk = jBool(bridge['ok']);

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        NoboCard(
          padding: EdgeInsets.zero,
          child: Column(
            children: <Widget>[
              _ReadinessRow(
                icon: Icons.podcasts_rounded,
                label: 'Voice engine',
                value: bridgeOk ? 'reachable' : 'unreachable',
                detail: jStrOr(bridge['detail']),
                ok: bridgeOk,
              ),
              Divider(height: 1, color: c.hairline),
              _ReadinessRow(
                icon: Icons.description_outlined,
                label: 'Script prepared',
                value: jStr(config['campaignId']) != null
                    ? 'linked to the line'
                    : 'not yet — press Save',
                detail: jBool(config['stored'])
                    ? 'customisation saved'
                    : 'running on built-in defaults',
                ok: jStr(config['campaignId']) != null,
                warn: true,
              ),
              Divider(height: 1, color: c.hairline),
              Padding(
                padding: const EdgeInsets.all(NoboSpace.md),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Row(
                      children: <Widget>[
                        Icon(
                          Icons.link_rounded,
                          size: 14,
                          color: c.inkTertiary,
                        ),
                        const SizedBox(width: 6),
                        Text(
                          'Answer webhook',
                          style: NoboType.label.copyWith(color: c.ink),
                        ),
                      ],
                    ),
                    const SizedBox(height: 2),
                    Text(
                      _answerUrl.isEmpty ? 'Not reported' : _answerUrl,
                      style: NoboType.caption.copyWith(
                        color: c.inkSecondary,
                        fontSize: 10,
                      ),
                    ),
                    GestureDetector(
                      onTap: _answerUrl.isEmpty
                          ? null
                          : () => unawaited(
                              _copyText(
                                context,
                                _answerUrl,
                                'Answer URL for the Vobiz console',
                              ),
                            ),
                      behavior: HitTestBehavior.opaque,
                      child: Padding(
                        padding: const EdgeInsets.only(top: 4),
                        child: Text(
                          'Copy for the Vobiz console',
                          style: NoboType.caption.copyWith(
                            color: c.primary,
                            fontWeight: FontWeight.w600,
                          ),
                        ),
                      ),
                    ),
                  ],
                ),
              ),
            ],
          ),
        ),
        if (_blockers.isNotEmpty) ...<Widget>[
          const SizedBox(height: NoboSpace.sm),
          for (final String blocker in _blockers)
            Padding(
              padding: const EdgeInsets.only(bottom: 4),
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Icon(Icons.error_outline_rounded, size: 13, color: c.danger),
                  const SizedBox(width: 6),
                  Expanded(
                    child: Text(
                      blocker,
                      style: NoboType.caption.copyWith(
                        color: c.danger,
                        height: 1.45,
                      ),
                    ),
                  ),
                ],
              ),
            ),
        ],
        if (_warnings.isNotEmpty) ...<Widget>[
          const SizedBox(height: NoboSpace.sm),
          for (final String warning in _warnings)
            Padding(
              padding: const EdgeInsets.only(bottom: 4),
              child: _InfoNote(
                tone: NoboPillTone.caution,
                icon: Icons.warning_amber_rounded,
                text: warning,
              ),
            ),
        ],
        const SizedBox(height: NoboSpace.sm),
        _carrierNote(c),
        const SizedBox(height: NoboSpace.md),
        Row(
          children: <Widget>[
            Expanded(
              child: NoboButton(
                label: 'Test the answer webhook',
                icon: Icons.play_arrow_rounded,
                size: NoboButtonSize.small,
                variant: NoboButtonVariant.outline,
                loading: _testing,
                onPressed: _testing ? null : () => unawaited(_runWebhookTest()),
              ),
            ),
            const SizedBox(width: NoboSpace.sm),
            Expanded(
              child: NoboButton(
                label: _probing ? 'Checking…' : 'Re-check',
                icon: Icons.refresh_rounded,
                size: NoboButtonSize.small,
                variant: NoboButtonVariant.tonal,
                loading: _probing,
                onPressed: _probing ? null : () => unawaited(_load(probe: true)),
              ),
            ),
          ],
        ),
        const SizedBox(height: 4),
        Text(
          'The test posts the same request Vobiz sends on a real forwarded '
          'call and shows what came back — no phone involved, and the probe '
          'caller is cleaned out of the CRM again.',
          style: NoboType.caption.copyWith(
            color: c.inkTertiary,
            fontSize: 10,
            height: 1.45,
          ),
        ),
        if (_testResult != null) ...<Widget>[
          const SizedBox(height: NoboSpace.md),
          _webhookResult(c, _testResult!),
        ],
      ],
    );
  }

  Widget _carrierNote(NoboColors c) {
    final Map<String, dynamic>? hit = _lastHit;
    final DateTime? at = hit == null ? null : jDate(hit['at']);
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.all(NoboSpace.md),
      decoration: BoxDecoration(
        color: c.surfaceSunken,
        borderRadius: NoboRadius.rMd,
        border: Border.all(color: c.border),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Text(
            'Did the carrier ever reach us?',
            style: NoboType.label.copyWith(color: c.ink),
          ),
          const SizedBox(height: 2),
          Text(
            at == null
                ? 'No call has ever reached this webhook. A “wrong number” tone '
                      'therefore never got this far: the carrier is not '
                      'delivering the call to the answer URL at all.'
                : 'Yes — a call arrived ${_fmtDateTime(at)} from '
                      '${jStrOr(hit?['from'], 'an unknown number')} to '
                      '${jStrOr(hit?['to'], _form?.did ?? '')}. If that call was '
                      'silent, the carrier leg is fine and the failure is in the '
                      'media stream.',
            style: NoboType.caption.copyWith(
              color: at == null ? c.caution : c.positive,
              height: 1.5,
            ),
          ),
          const SizedBox(height: 4),
          Text(
            'The step that is easy to miss in Vobiz: creating the application '
            'is only half of it. The number itself must be linked to it under '
            'Numbers → Linked Voice App.',
            style: NoboType.caption.copyWith(
              color: c.inkSecondary,
              fontSize: 10,
              height: 1.45,
            ),
          ),
        ],
      ),
    );
  }

  Widget _webhookResult(NoboColors c, Map<String, dynamic> result) {
    final Map<String, dynamic> routed = jMap(result['routed']);
    final String xml = jStrOr(result['xml']);
    return NoboCard(
      padding: EdgeInsets.zero,
      child: Column(
        children: <Widget>[
          Padding(
            padding: const EdgeInsets.all(NoboSpace.md),
            child: Row(
              children: <Widget>[
                Expanded(
                  child: _KeyValue(
                    label: 'Stream',
                    value: jBool(routed['hasStream'])
                        ? 'returned'
                        : jBool(routed['hasHangup'])
                        ? 'hangup'
                        : 'none',
                  ),
                ),
                Expanded(
                  child: _KeyValue(
                    label: 'Inbound flag',
                    value: jBool(routed['inboundFlag']) ? 'true' : 'missing',
                  ),
                ),
                Expanded(
                  child: _KeyValue(
                    label: 'Voice',
                    value: jStrOr(routed['voice'], '—'),
                  ),
                ),
                Expanded(
                  child: _KeyValue(
                    label: 'Campaign',
                    value: jStr(routed['campaignId']) == null ? 'none' : 'linked',
                  ),
                ),
              ],
            ),
          ),
          Divider(height: 1, color: c.hairline),
          Container(
            width: double.infinity,
            constraints: const BoxConstraints(maxHeight: 200),
            padding: const EdgeInsets.all(NoboSpace.md),
            color: c.navy,
            child: SingleChildScrollView(
              child: SingleChildScrollView(
                scrollDirection: Axis.horizontal,
                child: Text(
                  xml,
                  style: NoboType.caption.copyWith(
                    color: c.onNavy.withValues(alpha: 0.9),
                    fontSize: 9.5,
                    height: 1.5,
                  ),
                ),
              ),
            ),
          ),
          if (jBool(result['probeLeadCleanedUp']))
            Padding(
              padding: const EdgeInsets.all(NoboSpace.sm),
              child: Text(
                'The probe caller was cleaned out of the CRM again.',
                style: NoboType.caption.copyWith(
                  color: c.inkTertiary,
                  fontSize: 10,
                ),
              ),
            ),
        ],
      ),
    );
  }

  Widget _forwardingCard(NoboColors c) {
    final String digits = (_form?.did ?? '').replaceAll(RegExp(r'\D'), '');
    final List<({String label, String code})> codes =
        <({String label, String code})>[
          (label: 'Forward all calls', code: '*21*$digits#'),
          (label: 'Only when busy / unanswered', code: '**21*$digits#'),
          (label: 'Turn forwarding off', code: '##21#'),
        ];

    return Column(
      children: <Widget>[
        NoboCard(
          padding: EdgeInsets.zero,
          child: Column(
            children: <Widget>[
              for (int i = 0; i < codes.length; i++) ...<Widget>[
                if (i > 0) Divider(height: 1, color: c.hairline),
                ListTile(
                  dense: true,
                  visualDensity: VisualDensity.compact,
                  title: Text(
                    codes[i].label,
                    style: NoboType.body.copyWith(color: c.ink),
                  ),
                  trailing: Text(
                    codes[i].code,
                    style: NoboType.numeric(
                      NoboType.label,
                    ).copyWith(color: c.primary),
                  ),
                  onTap: () => unawaited(
                    _copyText(context, codes[i].code, codes[i].label),
                  ),
                ),
              ],
            ],
          ),
        ),
        const SizedBox(height: NoboSpace.sm),
        const _InfoNote(
          icon: Icons.smartphone_rounded,
          title: 'Or in the phone’s own settings',
          text:
              'iPhone: Settings → Phone → Call Forwarding → on → enter the '
              'number. Android: Phone app → Settings → Calls → Call forwarding '
              '→ All incoming calls. Airplane mode or a second phone is the '
              'quickest way to confirm the AI answers.',
        ),
        const SizedBox(height: NoboSpace.sm),
        const _InfoNote(
          tone: NoboPillTone.caution,
          icon: Icons.warning_amber_rounded,
          text:
              'One-time setup on our side: the number must be pointed at the '
              'answer webhook in the Vobiz console (Application → answer URL, '
              'method POST). If a forwarded call rings once and then goes '
              'silent, that routing is what is missing.',
        ),
      ],
    );
  }

  Widget _receptionistCard(NoboColors c) {
    final _InboundLine? form = _form;
    if (form == null) {
      return NoboEmptyState(
        compact: true,
        icon: Icons.phone_forwarded_rounded,
        title: 'No line configuration yet',
        message:
            'This account has no saved receptionist. Configure the greeting and '
            'script here, save, and the next forwarded call uses them.',
        actionLabel: 'Reload',
        onAction: () => unawaited(_load(first: true)),
      );
    }

    final List<String> voices = _voices;
    final List<String> languages = _languages;
    final List<String> numbers = _didCandidates.isEmpty
        ? <String>[form.did]
        : _didCandidates;

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        NoboCard(
          padding: EdgeInsets.zero,
          child: Column(
            children: <Widget>[
              SwitchListTile.adaptive(
                dense: true,
                value: form.enabled,
                onChanged: (bool value) =>
                    setState(() => _form = form.copyWith(enabled: value)),
                title: Text(
                  'Line active',
                  style: NoboType.bodyStrong.copyWith(color: c.ink),
                ),
                subtitle: Text(
                  'When off, the number stops answering with the receptionist.',
                  style: NoboType.caption.copyWith(
                    color: c.inkTertiary,
                    fontSize: 10,
                  ),
                ),
              ),
              Divider(height: 1, color: c.hairline),
              Padding(
                padding: const EdgeInsets.all(NoboSpace.md),
                child: Column(
                  children: <Widget>[
                    _PickerRow<String>(
                      label: 'Voice',
                      icon: Icons.graphic_eq_rounded,
                      current: form.voiceName,
                      value: form.voiceName,
                      sheetTitle: 'Receptionist voice',
                      options: voices.isEmpty
                          ? <({String value, String label, String? hint})>[
                              (
                                value: form.voiceName,
                                label: form.voiceName,
                                hint: null,
                              ),
                            ]
                          : voices
                                .map(
                                  (String v) => (
                                    value: v,
                                    label: v,
                                    hint: null,
                                  ),
                                )
                                .toList(growable: false),
                      onChanged: (String value) =>
                          setState(() => _form = form.copyWith(voiceName: value)),
                    ),
                    const SizedBox(height: 6),
                    _PickerRow<String>(
                      label: 'Language',
                      icon: Icons.translate_rounded,
                      current: form.language,
                      value: form.language,
                      sheetTitle: 'Receptionist language',
                      options: languages.isEmpty
                          ? <({String value, String label, String? hint})>[
                              (
                                value: form.language,
                                label: form.language,
                                hint: null,
                              ),
                            ]
                          : languages
                                .map(
                                  (String l) => (
                                    value: l,
                                    label: l,
                                    hint: null,
                                  ),
                                )
                                .toList(growable: false),
                      onChanged: (String value) =>
                          setState(() => _form = form.copyWith(language: value)),
                    ),
                    const SizedBox(height: 6),
                    _PickerRow<String>(
                      label: 'Number',
                      icon: Icons.dialpad_rounded,
                      current: form.did,
                      value: _prettyPhone(form.did),
                      sheetTitle: 'Inbound number',
                      options: numbers
                          .map(
                            (String n) => (
                              value: n,
                              label: _prettyPhone(n),
                              hint: null,
                            ),
                          )
                          .toList(growable: false),
                      onChanged: (String value) =>
                          setState(() => _form = form.copyWith(did: value)),
                    ),
                  ],
                ),
              ),
            ],
          ),
        ),
        const SizedBox(height: NoboSpace.md),
        NoboTextField(
          controller: _greeting,
          label: 'Greeting · spoken first, word for word',
          hint: 'The first sentence the caller hears…',
          maxLines: 2,
          enabled: !_saving,
        ),
        const SizedBox(height: NoboSpace.md),
        NoboTextField(
          controller: _script,
          label: 'Receptionist script — what to ask, what never to promise',
          hint: 'How the AI should handle the call…',
          maxLines: 7,
          enabled: !_saving,
        ),
        const SizedBox(height: NoboSpace.sm),
        NoboCard(
          color: c.surfaceSunken,
          border: false,
          padding: const EdgeInsets.symmetric(
            horizontal: NoboSpace.md,
            vertical: NoboSpace.xs,
          ),
          child: SwitchListTile.adaptive(
            dense: true,
            contentPadding: EdgeInsets.zero,
            value: form.includeCatalogue,
            onChanged: (bool value) => setState(
              () => _form = form.copyWith(includeCatalogue: value),
            ),
            title: Text(
              'Read my catalogue back to callers',
              style: NoboType.body.copyWith(color: c.ink),
            ),
            subtitle: Text(
              'Attached to the script automatically.',
              style: NoboType.caption.copyWith(
                color: c.inkTertiary,
                fontSize: 10,
              ),
            ),
          ),
        ),
        const SizedBox(height: NoboSpace.md),
        NoboButton(
          label: 'Save receptionist',
          icon: Icons.save_outlined,
          expand: true,
          loading: _saving,
          onPressed: _saving ? null : () => unawaited(_save()),
        ),
        const SizedBox(height: 4),
        Text(
          'Saving re-derives the script the voice engine reads, so the next '
          'call uses it. Your own business number is edited on the profile '
          'page, next to the contact number.',
          style: NoboType.caption.copyWith(
            color: c.inkTertiary,
            fontSize: 10,
            height: 1.45,
          ),
        ),
      ],
    );
  }

  Widget _recentCard(NoboColors c) {
    final List<Map<String, dynamic>> calls = _recentCalls;
    if (calls.isEmpty) {
      return NoboEmptyState(
        compact: true,
        icon: Icons.phone_in_talk_rounded,
        title: 'No inbound calls yet',
        message:
            'Forward your phone and dial it from another number — the caller '
            'appears here as a CRM lead with the transcript and recording. The '
            'list refreshes itself every few seconds while you are on the call.',
        actionLabel: 'Refresh',
        onAction: () => unawaited(_load()),
      );
    }

    return NoboCard(
      padding: EdgeInsets.zero,
      child: Column(
        children: <Widget>[
          for (int i = 0; i < calls.length; i++) ...<Widget>[
            if (i > 0) Divider(height: 1, color: c.hairline),
            _InboundCallRow(call: calls[i]),
          ],
        ],
      ),
    );
  }
}

/// One tile of the readiness block.
class _ReadinessRow extends StatelessWidget {
  const _ReadinessRow({
    required this.icon,
    required this.label,
    required this.value,
    required this.detail,
    required this.ok,
    this.warn = false,
  });

  final IconData icon;
  final String label;
  final String value;
  final String detail;
  final bool ok;
  final bool warn;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final Color tone = ok
        ? c.positive
        : warn
        ? c.caution
        : c.danger;
    return Padding(
      padding: const EdgeInsets.all(NoboSpace.md),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Icon(icon, size: 15, color: c.inkTertiary),
          const SizedBox(width: NoboSpace.sm),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Text(label, style: NoboType.label.copyWith(color: c.ink)),
                Text(
                  value,
                  style: NoboType.caption.copyWith(
                    color: tone,
                    fontWeight: FontWeight.w600,
                  ),
                ),
                if (detail.isNotEmpty)
                  Text(
                    detail,
                    style: NoboType.caption.copyWith(
                      color: c.inkTertiary,
                      fontSize: 10,
                      height: 1.4,
                    ),
                  ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}

/// One inbound caller: who rang, what they said, and the recording.
class _InboundCallRow extends StatelessWidget {
  const _InboundCallRow({required this.call});

  final Map<String, dynamic> call;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final String? recording = jStr(call['voice_recording_url']);
    final String? summary = jStr(call['voice_call_summary']);
    final DateTime? created = jDate(call['created_at']);
    final ({String label, NoboPillTone tone}) state = _callState(
      jStr(call['voice_call_status']),
    );

    return Padding(
      padding: const EdgeInsets.all(NoboSpace.md),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Expanded(
                child: Text(
                  jStrOr(call['name'], 'Caller'),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: NoboType.bodyStrong.copyWith(color: c.ink),
                ),
              ),
              NoboPill(label: state.label, tone: state.tone, dense: true),
            ],
          ),
          const SizedBox(height: 1),
          Text(
            '${jStrOr(call['phone'])}'
            '${created == null ? '' : ' · ${_fmtDateTime(created)}'}',
            style: NoboType.numeric(
              NoboType.caption,
            ).copyWith(color: c.inkTertiary, fontSize: 10),
          ),
          if (summary != null) ...<Widget>[
            const SizedBox(height: 4),
            Text(
              summary.length > 160 ? '${summary.substring(0, 160)}…' : summary,
              style: NoboType.caption.copyWith(
                color: c.inkSecondary,
                height: 1.45,
              ),
            ),
          ],
          if (recording != null) ...<Widget>[
            const SizedBox(height: NoboSpace.sm),
            _AudioTile(label: 'Recording', url: recording),
          ],
        ],
      ),
    );
  }
}
