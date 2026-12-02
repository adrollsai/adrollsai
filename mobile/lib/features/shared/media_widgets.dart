import 'dart:async';

import 'package:flutter/material.dart';
import 'package:go_router/go_router.dart';
import 'package:video_player/video_player.dart';

import '../../core/design/nobo_colors.dart';
import '../../core/design/nobo_metrics.dart';
import '../../core/design/nobo_type.dart';
import '../../core/ui/media.dart';
import '../../core/ui/orbit_mark.dart';

/// The route that presents the media viewer (`lib/app/router.dart`). The asset
/// travels as query parameters because a URL is not a path segment.
const String _mediaViewerPath = '/media';

/// The viewer's letterbox black, repeated here so an inline video and the
/// full-screen viewer it opens are the same colour.
const Color _letterbox = Color(0xFF07060C);

/// The native equivalent of the web app's `ImagePreviewModal`.
///
/// This does not rebuild a viewer: the app already has one, reachable as
/// `/media?src=…&video=1` (`MediaViewerScreen` in `lib/features/media/`), which
/// owns pinch-zoom for images, native playback for video, sharing and the close
/// affordance. Opening that route means a preview launched from a lead row and
/// one launched from the asset library cannot drift apart.
///
/// [isVideo] must be passed by the caller; the viewer will not probe the URL.
///
/// [title] is accepted for parity with the web component, whose header shows the
/// asset name. The shared viewer is a pure media surface with no title chrome, so
/// the title is not rendered — passing one is not an error.
Future<void> showImagePreviewModal({
  required BuildContext context,
  required String url,
  bool isVideo = false,
  String? title,
}) async {
  if (url.trim().isEmpty) {
    ScaffoldMessenger.maybeOf(context)?.showSnackBar(
      const SnackBar(
        content: Text('This item has no preview to open yet.'),
      ),
    );
    return;
  }

  final String query = <String>[
    'src=${Uri.encodeQueryComponent(url)}',
    if (isVideo) 'video=1',
  ].join('&');

  await context.push<void>('$_mediaViewerPath?$query');
}

/// A video that only initialises its player once it reaches the viewport.
///
/// The web component (`components/LazyVideo.tsx`) watches an
/// `IntersectionObserver` with a 300 px margin and mounts the `<video>` element
/// the first time it intersects. `visibility_detector` is not a dependency of
/// this app, so the equivalent is built from what Flutter already has: the
/// enclosing [ScrollPosition] notifies on every move, and each notification
/// measures this widget against the scrollable's viewport.
///
/// Once visible the controller is created, muted and looping, and the widget
/// stops observing — exactly the web behaviour, and the reason a library of
/// twenty clips does not hold twenty decoders. A tile that has a poster and was
/// not asked to autoplay stays a poster until it is tapped, so scrolling past a
/// grid still costs nothing.
class LazyVideo extends StatefulWidget {
  const LazyVideo({
    required this.url,
    this.posterUrl,
    this.autoPlay = false,
    this.aspectRatio,
    super.key,
  });

  /// Playable media URL. A bundled `assets/…` path cannot be streamed, so it
  /// renders its poster and says so instead of failing the decoder.
  final String url;

  /// Shown until playback starts, and the tap target that starts it. When it is
  /// absent a dark loading pane stands in, as the web component does.
  final String? posterUrl;

  /// Play as soon as the video is visible. When false the video waits for a tap
  /// (muted loop either way — an inline clip must never make a sound the user
  /// did not ask for).
  final bool autoPlay;

  /// Fixed box shape. When null the video fills whatever its parent gives it,
  /// matching the web component's `w-full h-full`.
  final double? aspectRatio;

  @override
  State<LazyVideo> createState() => _LazyVideoState();
}

class _LazyVideoState extends State<LazyVideo> {
  /// Matches the web component's `rootMargin: '300px'`: loading starts just
  /// before the video is on screen, so it is ready when it arrives.
  static const double _rootMargin = 300;

  ScrollableState? _scrollable;
  ScrollPosition? _position;
  VideoPlayerController? _controller;
  bool _inView = false;
  bool _requested = false;
  bool _failed = false;
  bool _initialising = false;

  bool get _playable => widget.url.isNotEmpty && !isBundledAsset(widget.url);

  bool get _hasPoster => (widget.posterUrl ?? '').isNotEmpty;

  /// Whether a decoder is justified yet: autoplay, a tap, or no poster to stand
  /// in for the first frame.
  bool get _wantsController => _requested || widget.autoPlay || !_hasPoster;

  @override
  void initState() {
    super.initState();
    // Detection has to run after layout: it measures this widget against the
    // viewport, and before the first frame there is nothing to measure.
    WidgetsBinding.instance.addPostFrameCallback((Duration _) => _detect());
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _observeScrollable();
  }

  @override
  void dispose() {
    _position?.removeListener(_detect);
    final VideoPlayerController? controller = _controller;
    if (controller != null) unawaited(controller.dispose());
    super.dispose();
  }

  /// Subscribes to the nearest scrollable, which is this widget's viewport.
  /// Detection stops for good once the video has been seen, so a recycled list
  /// does not accumulate listeners.
  void _observeScrollable() {
    if (_inView) return;
    final ScrollableState? scrollable = Scrollable.maybeOf(context);
    final ScrollPosition? position = scrollable?.position;
    if (identical(scrollable, _scrollable) && identical(position, _position)) {
      return;
    }
    _position?.removeListener(_detect);
    _scrollable = scrollable;
    _position = position;
    position?.addListener(_detect);
  }

  /// The `IntersectionObserver` equivalent: one measurement per scroll frame,
  /// until the first hit.
  void _detect() {
    if (!mounted || _inView) return;

    final RenderObject? object = context.findRenderObject();
    if (object is! RenderBox || !object.hasSize) return;

    final Rect self = object.localToGlobal(Offset.zero) & object.size;
    if (!_viewportRect().inflate(_rootMargin).overlaps(self)) return;

    _position?.removeListener(_detect);
    _position = null;
    setState(() => _inView = true);
    unawaited(_load());
  }

  /// The scrollable's own box when there is one, otherwise the window.
  Rect _viewportRect() {
    final RenderObject? root = _scrollable?.context.findRenderObject();
    if (root is RenderBox && root.hasSize) {
      return root.localToGlobal(Offset.zero) & root.size;
    }
    return Offset.zero & MediaQuery.sizeOf(context);
  }

  Future<void> _load() async {
    if (!_inView || !_playable || _initialising || _controller != null) return;
    if (!_wantsController) return;
    _initialising = true;
    try {
      final VideoPlayerController controller = VideoPlayerController.networkUrl(
        Uri.parse(widget.url),
      );
      await controller.initialize();
      await controller.setLooping(true);
      await controller.setVolume(0);
      if (!mounted) {
        await controller.dispose();
        return;
      }
      setState(() => _controller = controller);
      if (widget.autoPlay || _requested) await controller.play();
    } catch (_) {
      if (mounted) setState(() => _failed = true);
    } finally {
      _initialising = false;
    }
  }

  /// The user tapped the poster. They can see it, so viewport detection is moot.
  void _requestPlayback() {
    if (!_playable) return;
    setState(() {
      _inView = true;
      _requested = true;
    });
    unawaited(_load());
  }

  void _toggle(VideoPlayerController controller) {
    if (controller.value.isPlaying) {
      unawaited(controller.pause());
    } else {
      unawaited(controller.play());
    }
  }

  @override
  Widget build(BuildContext context) {
    final double? ratio = widget.aspectRatio;
    final VideoPlayerController? controller = _controller;

    late final Widget content;
    if (widget.url.isEmpty) {
      content = const _VideoNotice(
        icon: Icons.videocam_off_outlined,
        message: 'There is no video to show here yet.',
      );
    } else if (_failed) {
      content = const _VideoNotice(
        icon: Icons.cloud_off_rounded,
        message: 'This video could not be loaded. Check your connection and open '
            'it again.',
      );
    } else if (controller != null) {
      content = _PlayerSurface(
        controller: controller,
        onTap: () => _toggle(controller),
      );
    } else if (!_playable) {
      // Bundled demo art has a poster but no stream.
      content = _hasPoster
          ? NoboMediaTile(
              source: widget.posterUrl,
              aspectRatio: ratio ?? 16 / 9,
              radius: 0,
            )
          : const _VideoNotice(
              icon: Icons.play_disabled_outlined,
              message: 'Preview only — this build has no playable media URL for '
                  'this item.',
            );
    } else if (_hasPoster) {
      // Poster plus a play glyph: the tap is what spends the decoder.
      content = NoboMediaTile(
        source: widget.posterUrl,
        isVideo: true,
        aspectRatio: ratio ?? 16 / 9,
        radius: 0,
        onTap: _requestPlayback,
      );
    } else {
      content = const _VideoLoading();
    }

    if (ratio == null) return content;
    return AspectRatio(aspectRatio: ratio, child: content);
  }
}

/// Playing video with a tap-to-pause surface and a play glyph while paused.
class _PlayerSurface extends StatelessWidget {
  const _PlayerSurface({required this.controller, required this.onTap});

  final VideoPlayerController controller;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    return GestureDetector(
      onTap: onTap,
      behavior: HitTestBehavior.opaque,
      child: ColoredBox(
        color: _letterbox,
        child: ValueListenableBuilder<VideoPlayerValue>(
          valueListenable: controller,
          builder: (
            BuildContext context,
            VideoPlayerValue value,
            Widget? child,
          ) {
            final double ratio = value.aspectRatio > 0
                ? value.aspectRatio
                : 16 / 9;
            return Stack(
              alignment: Alignment.center,
              children: <Widget>[
                Center(
                  child: AspectRatio(
                    aspectRatio: ratio,
                    child: VideoPlayer(controller),
                  ),
                ),
                if (!value.isPlaying)
                  Container(
                    width: 44,
                    height: 44,
                    decoration: BoxDecoration(
                      color: Colors.white.withValues(alpha: 0.92),
                      shape: BoxShape.circle,
                    ),
                    child: const Icon(
                      Icons.play_arrow_rounded,
                      size: 26,
                      color: _letterbox,
                    ),
                  ),
              ],
            );
          },
        ),
      ),
    );
  }
}

/// The dark pane the web component shows before anything has loaded.
class _VideoLoading extends StatelessWidget {
  const _VideoLoading();

  @override
  Widget build(BuildContext context) {
    return const ColoredBox(
      color: _letterbox,
      child: Center(
        child: OrbitMark(
          size: 26,
          active: true,
          color: Colors.white,
          secondaryColor: Color(0xFFB9A0FF),
        ),
      ),
    );
  }
}

/// Inline explanation for a slot that has no video to play.
class _VideoNotice extends StatelessWidget {
  const _VideoNotice({required this.icon, required this.message});

  final IconData icon;
  final String message;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return ColoredBox(
      color: c.surfaceSunken,
      child: Center(
        child: Padding(
          padding: const EdgeInsets.all(NoboSpace.base),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              Icon(icon, size: 22, color: c.inkTertiary),
              const SizedBox(height: NoboSpace.sm),
              Text(
                message,
                textAlign: TextAlign.center,
                style: NoboType.caption.copyWith(color: c.inkSecondary),
              ),
            ],
          ),
        ),
      ),
    );
  }
}
