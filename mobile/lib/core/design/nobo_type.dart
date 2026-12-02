import 'package:flutter/material.dart';

/// Typographic system.
///
/// Inter is shipped as a single variable font, so weight is applied through
/// [FontVariation] rather than through synthetic bolding. Letter spacing is
/// negative throughout, matching the Nobogent web product (`-0.011em` body,
/// `-0.022em` display) — Inter at default tracking looks loose and cheap.
abstract final class NoboType {
  const NoboType._();

  static const String family = 'Inter';

  /// Builds an Inter style at an exact variable weight and optical size.
  static TextStyle _inter({
    required double size,
    required double lineHeight,
    required int weight,
    double tracking = 0,
  }) {
    return TextStyle(
      fontFamily: family,
      fontSize: size,
      height: lineHeight / size,
      letterSpacing: tracking,
      fontWeight: FontWeight.values[_weightIndex(weight)],
      fontVariations: <FontVariation>[
        FontVariation('wght', weight.toDouble()),
        FontVariation('opsz', size.clamp(14, 32).toDouble()),
      ],
    );
  }

  /// FontWeight.lerp-free mapping: closest canonical weight bucket.
  static int _weightIndex(int w) {
    const List<int> buckets = <int>[100, 200, 300, 400, 500, 600, 700, 800, 900];
    int best = 3;
    int bestDelta = 1 << 30;
    for (int i = 0; i < buckets.length; i++) {
      final int d = (buckets[i] - w).abs();
      if (d < bestDelta) {
        bestDelta = d;
        best = i;
      }
    }
    return best;
  }

  // ---- Ramp -------------------------------------------------------------
  //
  // CALIBRATED TO THE WEB APP AT PHONE WIDTH, NOT TO ITS DESKTOP.
  //
  // `app/globals.css` sets `html { font-size: 14.5px }` below 640px, so every
  // Tailwind `rem` shrinks 9.4% on a phone: `text-xs` is 10.875px, `text-sm` is
  // 12.6875px, `text-base` is 14.5px, `text-2xl` is 21.75px. The first pass of
  // this port used a desktop-ish ramp (17px card titles, 26px screen titles) and
  // the result read as oversized and cluttered beside the product it copies.
  //
  // Each step below is the web step it replaces, at the phone's own size:
  //
  //   display   26/32   ~ phone h1
  //   title     22/28   <- text-2xl (21.75px)
  //   headline  17/23   <- text-lg  (16.3px)
  //   subtitle  14.5/20 <- text-base bold (card titles)
  //   body      13.5/19 <- text-sm (12.7px) to text-base (14.5px)
  //   label     12.5/17 <- text-xs/sm semibold
  //   caption   11/15   <- text-xs (10.875px)
  //   micro     10/13   <- text-[10px]
  //
  // If the web app's root size changes, these move with it.

  /// 24/30 — once per screen at most, for the single most important line.
  static final TextStyle display = _inter(
    size: 24,
    lineHeight: 30,
    weight: 700,
    tracking: -0.55,
  );

  /// 21/26 — screen titles (web `text-2xl` = 21.75px). Held at 21 rather than
  /// shaved again: it is the first thing read on every screen, and below this the
  /// screens stop having a legible title at all.
  static final TextStyle title = _inter(
    size: 21,
    lineHeight: 26,
    weight: 700,
    tracking: -0.42,
  );

  /// 16/21 — section heads, sheet titles.
  static final TextStyle headline = _inter(
    size: 16,
    lineHeight: 21,
    weight: 600,
    tracking: -0.3,
  );

  /// 14/19 — card titles, list primary text.
  static final TextStyle subtitle = _inter(
    size: 14,
    lineHeight: 19,
    weight: 600,
    tracking: -0.24,
  );

  /// 13/18 — reading text.
  static final TextStyle body = _inter(
    size: 13,
    lineHeight: 18,
    weight: 400,
    tracking: -0.13,
  );

  /// 13/18 emphasised.
  static final TextStyle bodyStrong = _inter(
    size: 13,
    lineHeight: 18,
    weight: 600,
    tracking: -0.13,
  );

  /// 12/16 — buttons, dense rows.
  static final TextStyle label = _inter(
    size: 12,
    lineHeight: 16,
    weight: 600,
    tracking: -0.1,
  );

  /// 10.5/14 — metadata, timestamps (web `text-xs` = 10.875px).
  static final TextStyle caption = _inter(
    size: 10.5,
    lineHeight: 14,
    weight: 400,
    tracking: -0.06,
  );

  /// 9.5/12.5 — uppercase section eyebrows (web `text-[10px]`).
  static final TextStyle micro = _inter(
    size: 9.5,
    lineHeight: 12.5,
    weight: 600,
    tracking: 0.65,
  );

  /// Tabular figures for credits, counts and metrics, so digits do not jitter.
  static TextStyle numeric(TextStyle base) => base.copyWith(
    fontFeatures: const <FontFeature>[FontFeature.tabularFigures()],
  );

  /// Material [TextTheme] bridged from the ramp, so any framework-supplied
  /// text (dialogs, snackbars, tooltips) inherits Nobogent type instead of
  /// falling back to Roboto/SF.
  static TextTheme textTheme(Color ink, Color inkSecondary) {
    return TextTheme(
      displayLarge: display.copyWith(color: ink),
      displayMedium: title.copyWith(color: ink),
      displaySmall: headline.copyWith(color: ink),
      headlineLarge: title.copyWith(color: ink),
      headlineMedium: headline.copyWith(color: ink),
      headlineSmall: subtitle.copyWith(color: ink),
      titleLarge: subtitle.copyWith(color: ink),
      titleMedium: bodyStrong.copyWith(color: ink),
      titleSmall: label.copyWith(color: ink),
      bodyLarge: body.copyWith(color: ink),
      bodyMedium: body.copyWith(color: ink),
      bodySmall: caption.copyWith(color: inkSecondary),
      labelLarge: label.copyWith(color: ink),
      labelMedium: caption.copyWith(color: ink),
      labelSmall: micro.copyWith(color: inkSecondary),
    );
  }
}
