import 'dart:async';
import 'dart:math' as math;
import 'dart:ui' as ui;

import 'package:flutter/material.dart';

/// Nobo — the mascot, ported from `components/agent/NoboMascot.tsx`.
///
/// A glowing gradient orb with two eyes. It replaced a static JPEG avatar in the
/// web app because a bitmap can never look at you, blink, or show that the agent
/// is thinking — and this is the face of the product, so it is drawn rather than
/// shipped as an image.
///
/// Every gradient stop, radius and percentage below is copied from the SVG
/// definition in the web component, not re-invented. SVG radial gradients use
/// *objectBoundingBox* units, where `r` is a fraction of
/// `sqrt(w² + h²) / sqrt(2)` — for the 100×100 viewBox that is `70.71 × r`. That
/// conversion is why the radii here look larger than the percentages they came
/// from, and getting it wrong is what turns the orb into a flat purple ball.
enum NoboOrbState {
  /// Breathing float, slow blink, eyes level.
  idle,

  /// Brisk bob, eyes glance up and narrow — it is concentrating.
  thinking,

  /// Lively pulse while a reply streams.
  talking,

  /// One cheerful hop with a sparkle.
  success,
}

enum NoboOrbSize { xs, sm, md, lg, xl }

extension on NoboOrbSize {
  double get px => switch (this) {
    NoboOrbSize.xs => 22,
    NoboOrbSize.sm => 36,
    NoboOrbSize.md => 60,
    NoboOrbSize.lg => 96,
    NoboOrbSize.xl => 148,
  };

  double get eyeWidth => switch (this) {
    NoboOrbSize.xs => 4.1,
    NoboOrbSize.sm => 6.2,
    NoboOrbSize.md => 8.8,
    NoboOrbSize.lg => 12.8,
    NoboOrbSize.xl => 18.4,
  };
}

String _stateLabel(NoboOrbState state) => switch (state) {
  NoboOrbState.idle => 'Nobo, your marketing assistant',
  NoboOrbState.thinking => 'Nobo is working on it',
  NoboOrbState.talking => 'Nobo is replying',
  NoboOrbState.success => 'Nobo finished',
};

/// The orb itself, without a wrapper.
///
/// Exported separately because the transcript's assistant avatar needs the same
/// face at [NoboOrbSize.sm], and the welcome screen needs it at [NoboOrbSize.lg].
class NoboOrb extends StatefulWidget {
  const NoboOrb({
    this.size = NoboOrbSize.md,
    this.state = NoboOrbState.idle,
    this.animate = true,
    super.key,
  });

  final NoboOrbSize size;
  final NoboOrbState state;

  /// Turned off by tests and by the OS "reduce motion" setting.
  final bool animate;

  @override
  State<NoboOrb> createState() => _NoboOrbState();
}

class _NoboOrbState extends State<NoboOrb> with TickerProviderStateMixin {
  late final AnimationController _float = AnimationController(
    vsync: this,
    duration: _floatPeriod,
  );
  late final AnimationController _hop = AnimationController(
    vsync: this,
    duration: const Duration(milliseconds: 550),
  );

  /// The blink is a state change rather than a keyframe loop, so its rhythm stays
  /// irregular — a metronome blink reads as a machine.
  Timer? _blinkTimer;
  bool _blinking = false;
  bool _running = false;

  /// Cached from [didChangeDependencies]. Reading `MediaQuery` needs a dependency
  /// on the inherited widget, which is only legal once the element is mounted —
  /// and the blink timer runs well outside a build, so the value has to be stored
  /// rather than looked up on demand.
  bool _reduceMotion = false;

  Duration get _floatPeriod => switch (widget.state) {
    NoboOrbState.thinking => const Duration(milliseconds: 1100),
    NoboOrbState.talking => const Duration(milliseconds: 850),
    _ => const Duration(milliseconds: 4200),
  };

  // No `initState` work: the first `_sync()` happens in
  // `didChangeDependencies`, which is the earliest point `MediaQuery` is legal.
  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _reduceMotion = MediaQuery.maybeDisableAnimationsOf(context) ?? false;
    _sync();
  }

  @override
  void didUpdateWidget(NoboOrb old) {
    super.didUpdateWidget(old);
    if (old.size != widget.size || old.state != widget.state) _sync();
  }

  bool get _shouldAnimate => widget.animate && !_reduceMotion;

  void _sync() {
    if (!_shouldAnimate) {
      _running = false;
      _blinkTimer?.cancel();
      _blinkTimer = null;
      _float.stop();
      _hop.stop();
      return;
    }

    if (_float.duration != _floatPeriod) {
      _float.duration = _floatPeriod;
      if (_float.isAnimating) _float.repeat();
    }
    if (!_float.isAnimating) _float.repeat();

    if (widget.state == NoboOrbState.success && !_hop.isAnimating) {
      _hop.forward(from: 0);
    }

    if (!_running) {
      _running = true;
      _scheduleBlink();
    }
  }

  void _scheduleBlink() {
    _blinkTimer?.cancel();
    final int wait = 2600 + math.Random().nextInt(3600);
    _blinkTimer = Timer(Duration(milliseconds: wait), () {
      if (!mounted || !_runnerIsLive) return;
      setState(() => _blinking = true);
      _blinkTimer = Timer(const Duration(milliseconds: 130), () {
        if (!mounted || !_runnerIsLive) return;
        setState(() => _blinking = false);
        _scheduleBlink();
      });
    });
  }

  bool get _runnerIsLive => _shouldAnimate;

  @override
  void dispose() {
    _blinkTimer?.cancel();
    _float.dispose();
    _hop.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final double px = widget.size.px;
    final bool reduced = !_shouldAnimate;

    return Semantics(
      label: _stateLabel(widget.state),
      image: true,
      child: SizedBox(
        width: px,
        height: px,
        child: AnimatedBuilder(
          animation: Listenable.merge(<Listenable>[_float, _hop]),
          builder: (BuildContext context, Widget? _) {
            // Float: a full up-and-back cycle over the period.
            final double phase = math.sin(_float.value * math.pi * 2);
            final double floatY = switch (widget.state) {
              NoboOrbState.thinking => phase * -2.0,
              NoboOrbState.talking => phase * -1.25,
              _ => (phase - 1) / 2 * -5.0,
            };
            final double floatScale = switch (widget.state) {
              NoboOrbState.thinking => 1 + (phase + 1) / 2 * 0.02,
              NoboOrbState.talking => 1 + (phase + 1) / 2 * 0.03,
              _ => 1,
            };
            // Success hop.
            final double hopT = _hop.value;
            final double hopY = math.sin(hopT * math.pi) * px * -0.16;
            final double hopScale = 1 + math.sin(hopT * math.pi) * 0.06;

            return Transform.translate(
              offset: Offset(0, reduced ? 0 : floatY + hopY),
              child: Transform.scale(
                scale: reduced ? 1 : floatScale * hopScale,
                child: _OrbBody(
                  px: px,
                  size: widget.size,
                  state: widget.state,
                  blinking: _blinking,
                  glowPhase: _float.value,
                  animateGlow: !reduced,
                ),
              ),
            );
          },
        ),
      ),
    );
  }
}

class _OrbBody extends StatelessWidget {
  const _OrbBody({
    required this.px,
    required this.size,
    required this.state,
    required this.blinking,
    required this.glowPhase,
    required this.animateGlow,
  });

  final double px;
  final NoboOrbSize size;
  final NoboOrbState state;
  final bool blinking;
  final double glowPhase;
  final bool animateGlow;

  @override
  Widget build(BuildContext context) {
    final double eyeW = size.eyeWidth;
    final double eyeH = eyeW * 1.52;

    return Stack(
      clipBehavior: Clip.none,
      alignment: Alignment.center,
      children: <Widget>[
        // Ambient glow — skipped at avatar sizes: a halo wider than the ball
        // itself just fogs the face and turns a 36px avatar into a pink smudge.
        if (px >= 60)
          Positioned.fill(
            child: Transform.scale(
              scale: 1.16,
              child: DecoratedBox(
                decoration: BoxDecoration(
                  shape: BoxShape.circle,
                  gradient: RadialGradient(
                    center: const Alignment(0, 0.1),
                    radius: 0.72,
                    colors: <Color>[
                      const Color(0xFFA855F7).withValues(
                        alpha: 0.42 * _glowAlpha,
                      ),
                      const Color(0xFFEC4899).withValues(
                        alpha: 0.18 * _glowAlpha,
                      ),
                      const Color(0x00EC4899),
                    ],
                    stops: const <double>[0.0, 0.55, 0.72],
                  ),
                ),
              ),
            ),
          ),

        // The sphere.
        CustomPaint(
          size: Size.square(px),
          painter: _OrbPainter(
            eyeWidth: eyeW,
            eyeHeight: eyeH,
            blinking: blinking,
            state: state,
            glowPhase: animateGlow ? glowPhase : 0,
            animate: animateGlow,
          ),
        ),

        // Ground shadow: a soft contact ellipse so the orb sits in the layout.
        Positioned(
          bottom: -px * 0.1,
          child: Container(
            width: px * 0.62,
            height: math.max(3, px * 0.09),
            decoration: BoxDecoration(
              borderRadius: BorderRadius.all(
                Radius.elliptical(px * 0.62, math.max(3, px * 0.09)),
              ),
              gradient: RadialGradient(
                colors: <Color>[
                  const Color(0xFF7C3AED).withValues(alpha: 0.28),
                  const Color(0x007C3AED),
                ],
                stops: const <double>[0.0, 0.7],
              ),
            ),
          ),
        ),

        // A small star burst on success.
        if (state == NoboOrbState.success)
          Positioned(
            top: 0,
            right: 0,
            child: Icon(
              Icons.auto_awesome,
              size: math.max(10, px * 0.24),
              color: const Color(0xFFA855F7),
            ),
          ),
      ],
    );
  }

  double get _glowAlpha {
    if (!animateGlow) return 0.5;
    // 0.45–0.85 while thinking, 0.4–0.62 otherwise.
    final double t = (math.sin(glowPhase * math.pi * 2) + 1) / 2;
    return state == NoboOrbState.thinking
        ? 0.45 + t * 0.40
        : 0.40 + t * 0.22;
  }
}

/// Paints the orb in the SVG's own 100×100 coordinate space.
class _OrbPainter extends CustomPainter {
  _OrbPainter({
    required this.eyeWidth,
    required this.eyeHeight,
    required this.blinking,
    required this.state,
    required this.glowPhase,
    required this.animate,
  });

  final double eyeWidth;
  final double eyeHeight;
  final bool blinking;
  final NoboOrbState state;
  final double glowPhase;
  final bool animate;

  /// SVG objectBoundingBox → user units for a square 100×100 viewBox.
  static const double _obbRadius = 70.71067811865476;

  @override
  void paint(Canvas canvas, Size size) {
    final double s = size.shortestSide / 100;
    canvas.save();
    canvas.scale(s);
    const Rect box = Rect.fromLTWH(0, 0, 100, 100);

    final Path sphere = Path()..addOval(Rect.fromCircle(
      center: const Offset(50, 50),
      radius: 46,
    ));
    canvas.save();
    canvas.clipPath(sphere);

    // --- Body: rose highlight → magenta → violet core --------------------
    _radial(
      canvas,
      box,
      centerX: 0.34,
      centerY: 0.25,
      radius: 0.88,
      stops: const <double>[0, 0.13, 0.31, 0.50, 0.70, 0.87, 1],
      colors: const <Color>[
        Color(0xFFFFF2FB),
        Color(0xFFFFB0E4),
        Color(0xFFF062C8),
        Color(0xFFC026D3),
        Color(0xFF8B5CF6),
        Color(0xFF6D28D9),
        Color(0xFF4C1D95),
      ],
    );

    // Warm counter-light from the lower left — the amber corner that stops it
    // reading as a flat purple ball.
    _radial(
      canvas,
      box,
      centerX: 0.24,
      centerY: 0.80,
      radius: 0.60,
      stops: const <double>[0, 0.42, 1],
      colors: const <Color>[
        Color(0xF2FFC46B),
        Color(0x80FB7185),
        Color(0x00FB7185),
      ],
    );

    // Bottom shade: gives the sphere weight.
    _radial(
      canvas,
      box,
      centerX: 0.66,
      centerY: 0.94,
      radius: 0.58,
      stops: const <double>[0, 0.70, 1],
      colors: const <Color>[
        Color(0x6B2E1065),
        Color(0x1A2E1065),
        Color(0x002E1065),
      ],
    );

    // A slow orbiting highlight while it is thinking.
    if (state == NoboOrbState.thinking && animate) {
      canvas.save();
      canvas.translate(50, 50);
      canvas.rotate(glowPhase * math.pi * 2);
      canvas.translate(-50, -50);
      final Paint orbit = Paint()
        ..shader = ui.Gradient.radial(
          const Offset(50, 16),
          11,
          <Color>[const Color(0xF2FFFFFF), const Color(0x00FFFFFF)],
          const <double>[0, 1],
        );
      canvas.drawCircle(const Offset(50, 16), 11, orbit);
      canvas.restore();
    }

    // Specular highlight, top-left.
    canvas.save();
    canvas.translate(33, 28);
    canvas.scale(1, 12 / 17);
    canvas.drawCircle(
      Offset.zero,
      17,
      Paint()
        ..shader = ui.Gradient.radial(
          Offset.zero,
          17,
          <Color>[
            const Color(0xFFFFFFFF),
            const Color(0x00FFFFFF),
          ],
          const <double>[0, 1],
        )
        ..color = const Color(0xFFFFFFFF).withValues(alpha: 0.75),
    );
    canvas.restore();

    // --- Eyes ------------------------------------------------------------
    final double eyeY = switch (state) {
      NoboOrbState.thinking => 45,
      NoboOrbState.success => 47,
      _ => 48,
    };
    final double scaleY = blinking ? 0.12 : (state == NoboOrbState.thinking ? 0.86 : 1);
    final double scaleX = blinking ? 1.08 : 1;

    for (final int side in <int>[-1, 1]) {
      final double cx = 50 + side * (eyeWidth * 0.92);
      canvas.save();
      canvas.translate(cx, eyeY + eyeHeight / 2);
      canvas.rotate((side == -1 ? -9 : 9) * math.pi / 180);
      canvas.scale(scaleX, scaleY);
      final RRect eye = RRect.fromRectAndRadius(
        Rect.fromCenter(
          center: Offset.zero,
          width: eyeWidth,
          height: eyeHeight,
        ),
        Radius.circular(eyeWidth / 2),
      );
      canvas.drawRRect(eye, Paint()..color = const Color(0xFFFFFFFF));
      canvas.restore();
    }

    // Rim light last, so it sits above the shading.
    canvas.drawCircle(
      const Offset(50, 50),
      45.4,
      Paint()
        ..style = PaintingStyle.stroke
        ..strokeWidth = 1.3
        ..shader = ui.Gradient.linear(
          const Offset(15, 0),
          const Offset(85, 100),
          <Color>[
            const Color(0xD9FFFFFF),
            const Color(0x0DFFFFFF),
            const Color(0x73FFFFFF),
          ],
          const <double>[0, 0.45, 1],
        ),
    );

    canvas.restore(); // clip
    canvas.restore(); // scale
  }

  void _radial(
    Canvas canvas,
    Rect box, {
    required double centerX,
    required double centerY,
    required double radius,
    required List<double> stops,
    required List<Color> colors,
  }) {
    final Offset center = Offset(
      box.left + centerX * box.width,
      box.top + centerY * box.height,
    );
    canvas.drawRect(
      box,
      Paint()
        ..shader = ui.Gradient.radial(
          center,
          radius * _obbRadius,
          colors,
          stops,
        ),
    );
  }

  @override
  bool shouldRepaint(_OrbPainter old) =>
      old.blinking != blinking ||
      old.state != state ||
      old.eyeWidth != eyeWidth ||
      old.glowPhase != glowPhase;
}

/// Orb plus an optional speech bubble, matching `NoboMascot`.
class NoboMascot extends StatelessWidget {
  const NoboMascot({
    this.state = NoboOrbState.idle,
    this.message,
    this.size = NoboOrbSize.md,
    super.key,
  });

  final NoboOrbState state;
  final String? message;
  final NoboOrbSize size;

  @override
  Widget build(BuildContext context) {
    final double px = size.px;
    final Widget orb = NoboOrb(size: size, state: state);
    if (message == null) return orb;

    return Row(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.center,
      children: <Widget>[
        orb,
        const SizedBox(width: 12),
        Flexible(
          child: Container(
            padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 8),
            constraints: const BoxConstraints(maxWidth: 300),
            decoration: BoxDecoration(
              color: Colors.white,
              border: Border.all(color: const Color(0x247C3AED)),
              borderRadius: const BorderRadius.only(
                topLeft: Radius.circular(16),
                topRight: Radius.circular(16),
                bottomRight: Radius.circular(16),
                bottomLeft: Radius.circular(6),
              ),
              boxShadow: const <BoxShadow>[
                BoxShadow(
                  color: Color(0x0F0F172A),
                  blurRadius: 12,
                  offset: Offset(0, 4),
                ),
              ],
            ),
            child: Text(
              message!,
              style: TextStyle(
                fontSize: math.max(12, math.min(15, px * 0.2)),
                height: 1.35,
                fontWeight: FontWeight.w500,
                color: const Color(0xFF0F172A),
              ),
            ),
          ),
        ),
      ],
    );
  }
}
