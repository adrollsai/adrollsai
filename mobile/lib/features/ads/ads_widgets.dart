import 'dart:async';

import 'package:flutter/material.dart';

import '../../core/design/nobo_colors.dart';
import '../../core/design/nobo_metrics.dart';
import '../../core/design/nobo_type.dart';
import '../../core/ui/adaptive.dart';
import '../../core/ui/surfaces.dart';

/// The small pieces the Ads page composes.
///
/// The web page is built from a handful of repeated shapes — an uppercase field
/// label above a rounded native select, a tinted banner with a leading glyph, a
/// metric tile, and a stepped sheet header. Reproducing them here rather than in
/// each sheet is what keeps the launch flow, the stats sheet and the campaign
/// list visually identical.

/// Slate-toned eyebrow above a control, the web app's
/// `text-[10px] font-bold uppercase tracking-wider text-slate-500`.
class AdsFieldLabel extends StatelessWidget {
  const AdsFieldLabel(this.text, {this.trailing, super.key});

  final String text;
  final Widget? trailing;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Padding(
      padding: const EdgeInsets.only(left: 2, bottom: NoboSpace.sm),
      child: Row(
        children: <Widget>[
          Expanded(
            child: Text(
              text.toUpperCase(),
              style: NoboType.micro.copyWith(
                color: c.inkSecondary,
                fontSize: 10,
                letterSpacing: 0.7,
              ),
            ),
          ),
          if (trailing != null) trailing!,
        ],
      ),
    );
  }
}

/// A tinted notice with an optional action — the web app's `bg-amber-50 border
/// border-amber-200` panels (and their rose, blue and emerald siblings).
enum AdsBannerTone { info, caution, danger, positive, accent }

class AdsBanner extends StatelessWidget {
  const AdsBanner({
    required this.title,
    required this.message,
    this.tone = AdsBannerTone.caution,
    this.icon,
    this.actionLabel,
    this.onAction,
    this.secondaryLabel,
    this.onSecondary,
    super.key,
  });

  final String title;
  final String message;
  final AdsBannerTone tone;
  final IconData? icon;
  final String? actionLabel;
  final VoidCallback? onAction;
  final String? secondaryLabel;
  final VoidCallback? onSecondary;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final (Color fg, Color bg, Color border, IconData fallbackIcon) = switch (tone) {
      AdsBannerTone.caution => (
        c.caution,
        c.cautionWash,
        c.caution.withValues(alpha: 0.35),
        Icons.warning_amber_rounded,
      ),
      AdsBannerTone.danger => (
        c.danger,
        c.dangerWash,
        c.danger.withValues(alpha: 0.28),
        Icons.error_outline_rounded,
      ),
      AdsBannerTone.positive => (
        c.positive,
        c.positiveWash,
        c.positive.withValues(alpha: 0.28),
        Icons.check_circle_outline_rounded,
      ),
      AdsBannerTone.accent => (
        c.accent,
        c.accentWash,
        c.accent.withValues(alpha: 0.28),
        Icons.auto_awesome_rounded,
      ),
      AdsBannerTone.info => (
        c.info,
        c.infoWash,
        c.info.withValues(alpha: 0.28),
        Icons.info_outline_rounded,
      ),
    };

    return Container(
      width: double.infinity,
      padding: const EdgeInsets.all(NoboSpace.md),
      decoration: BoxDecoration(
        color: bg,
        borderRadius: NoboRadius.rLg,
        border: Border.all(color: border),
      ),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Icon(icon ?? fallbackIcon, size: 17, color: fg),
          const SizedBox(width: NoboSpace.sm),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Text(
                  title,
                  style: NoboType.label.copyWith(color: fg, fontSize: 13),
                ),
                const SizedBox(height: 2),
                Text(
                  message,
                  style: NoboType.caption.copyWith(
                    color: c.inkSecondary,
                    height: 1.45,
                  ),
                ),
                if (actionLabel != null || secondaryLabel != null) ...<Widget>[
                  const SizedBox(height: NoboSpace.sm),
                  Row(
                    children: <Widget>[
                      if (actionLabel != null)
                        _BannerAction(
                          label: actionLabel!,
                          onTap: onAction,
                          background: fg,
                          foreground: c.inkInverse,
                        ),
                      if (actionLabel != null && secondaryLabel != null)
                        const SizedBox(width: NoboSpace.sm),
                      if (secondaryLabel != null)
                        _BannerAction(
                          label: secondaryLabel!,
                          onTap: onSecondary,
                          background: c.surface,
                          foreground: fg,
                          outlined: true,
                        ),
                    ],
                  ),
                ],
              ],
            ),
          ),
        ],
      ),
    );
  }
}

class _BannerAction extends StatelessWidget {
  const _BannerAction({
    required this.label,
    required this.background,
    required this.foreground,
    this.onTap,
    this.outlined = false,
  });

  final String label;
  final VoidCallback? onTap;
  final Color background;
  final Color foreground;
  final bool outlined;

  @override
  Widget build(BuildContext context) {
    return GestureDetector(
      onTap: onTap,
      behavior: HitTestBehavior.opaque,
      child: Container(
        padding: const EdgeInsets.symmetric(
          horizontal: NoboSpace.md,
          vertical: 7,
        ),
        decoration: BoxDecoration(
          color: background,
          borderRadius: NoboRadius.rSm,
          border: outlined ? Border.all(color: foreground.withValues(alpha: 0.4)) : null,
        ),
        child: Text(
          label,
          style: NoboType.label.copyWith(
            color: foreground,
            fontSize: 11.5,
            fontWeight: FontWeight.w700,
          ),
        ),
      ),
    );
  }
}

/// One metric tile from the page's summary ribbon or the account-health grid.
class AdsMetricTile extends StatelessWidget {
  const AdsMetricTile({
    required this.label,
    required this.value,
    this.detail,
    this.tint,
    this.icon,
    super.key,
  });

  final String label;
  final String value;
  final String? detail;
  final Color? tint;
  final IconData? icon;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final Color tone = tint ?? c.ink;
    return NoboCard(
      radius: NoboRadius.md,
      padding: const EdgeInsets.all(NoboSpace.md),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              if (icon != null) ...<Widget>[
                Icon(icon, size: 12, color: tone),
                const SizedBox(width: 4),
              ],
              Expanded(
                child: Text(
                  label.toUpperCase(),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: NoboType.micro.copyWith(
                    color: c.inkTertiary,
                    fontSize: 9.5,
                    letterSpacing: 0.6,
                  ),
                ),
              ),
            ],
          ),
          const SizedBox(height: 6),
          Text(
            value,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: NoboType.numeric(
              NoboType.headline.copyWith(
                color: tone,
                fontSize: 19,
                fontWeight: FontWeight.w700,
                height: 1.05,
              ),
            ),
          ),
          if (detail != null) ...<Widget>[
            const SizedBox(height: 3),
            Text(
              detail!,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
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

/// A compact select: rounded field, leading glyph, current label, chevron.
///
/// The web app uses a native `<select>` for the date preset, the sort order and
/// every short vocabulary in the launch sheet. A native phone select with a
/// hundred rows is unusable, so the tap opens the shared sheet — the same
/// decision the web product makes with `SearchableSelect`.
class AdsChoiceField<T> extends StatelessWidget {
  const AdsChoiceField({
    required this.options,
    required this.value,
    required this.onChanged,
    this.label,
    this.icon,
    this.hint = 'Select…',
    this.enabled = true,
    super.key,
  });

  final List<({T value, String label})> options;
  final T? value;
  final ValueChanged<T> onChanged;
  final String? label;
  final IconData? icon;
  final String hint;
  final bool enabled;

  String get _currentLabel {
    for (final ({T value, String label}) o in options) {
      if (o.value == value) return o.label;
    }
    return hint;
  }

  Future<void> _open(BuildContext context) async {
    final T? picked = await showNoboSheet<T>(
      context: context,
      builder: (BuildContext ctx) => _ChoiceSheet<T>(
        title: label ?? hint,
        options: options,
        selected: value,
      ),
    );
    if (picked == null) return;
    onChanged(picked);
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final bool hasValue = value != null;
    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        if (label != null) AdsFieldLabel(label!),
        NoboCard(
          radius: NoboRadius.md,
          padding: const EdgeInsets.symmetric(
            horizontal: NoboSpace.md,
            vertical: NoboSpace.md,
          ),
          color: enabled ? null : c.surfaceSunken,
          onTap: enabled ? () => unawaited(_open(context)) : null,
          child: Row(
            children: <Widget>[
              if (icon != null) ...<Widget>[
                Icon(
                  icon,
                  size: 15,
                  color: enabled ? c.inkTertiary : c.borderStrong,
                ),
                const SizedBox(width: NoboSpace.sm),
              ],
              Expanded(
                child: Text(
                  _currentLabel,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: NoboType.body.copyWith(
                    color: !hasValue
                        ? c.inkTertiary
                        : (enabled ? c.ink : c.inkSecondary),
                    fontSize: 14,
                    fontWeight: hasValue ? FontWeight.w600 : FontWeight.w400,
                  ),
                ),
              ),
              Icon(
                Icons.expand_more_rounded,
                size: 19,
                color: enabled ? c.inkTertiary : c.borderStrong,
              ),
            ],
          ),
        ),
      ],
    );
  }
}

class _ChoiceSheet<T> extends StatelessWidget {
  const _ChoiceSheet({
    required this.title,
    required this.options,
    required this.selected,
  });

  final String title;
  final List<({T value, String label})> options;
  final T? selected;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Column(
      mainAxisSize: MainAxisSize.min,
      children: <Widget>[
        NoboSheetHeader(
          title: title,
          subtitle: '${options.length} option${options.length == 1 ? '' : 's'}',
          onClose: () => Navigator.of(context).pop(),
        ),
        Flexible(
          child: ListView.builder(
            shrinkWrap: true,
            padding: const EdgeInsets.fromLTRB(
              NoboSpace.sm,
              0,
              NoboSpace.sm,
              NoboSpace.base,
            ),
            itemCount: options.length,
            itemBuilder: (BuildContext ctx, int i) {
              final ({T value, String label}) option = options[i];
              final bool isSelected = option.value == selected;
              return ListTile(
                shape: const RoundedRectangleBorder(borderRadius: NoboRadius.rSm),
                tileColor: isSelected ? c.primaryWash : null,
                title: Text(
                  option.label,
                  style: NoboType.body.copyWith(
                    color: isSelected ? c.primary : c.ink,
                    fontWeight: isSelected ? FontWeight.w600 : FontWeight.w400,
                  ),
                ),
                trailing: isSelected
                    ? Icon(Icons.check_rounded, size: 19, color: c.primary)
                    : null,
                onTap: () => Navigator.of(ctx).pop(option.value),
              );
            },
          ),
        ),
      ],
    );
  }
}

/// The step rail at the top of the launch and Strategist sheets.
class AdsStepRail extends StatelessWidget {
  const AdsStepRail({
    required this.steps,
    required this.current,
    super.key,
  });

  final List<String> steps;

  /// 1-based index of the step in progress.
  final int current;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Row(
      children: <Widget>[
        for (int i = 0; i < steps.length; i++) ...<Widget>[
          _StepDot(
            index: i + 1,
            label: steps[i],
            done: current > i + 1,
            active: current == i + 1,
          ),
          if (i < steps.length - 1)
            Expanded(
              child: Container(
                height: 2,
                margin: const EdgeInsets.symmetric(horizontal: 6),
                color: current > i + 1 ? c.positive : c.hairline,
              ),
            ),
        ],
      ],
    );
  }
}

class _StepDot extends StatelessWidget {
  const _StepDot({
    required this.index,
    required this.label,
    required this.done,
    required this.active,
  });

  final int index;
  final String label;
  final bool done;
  final bool active;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final Color background = done
        ? c.positive
        : active
        ? c.primary
        : c.surfaceSunken;
    final Color foreground = done || active
        ? c.onPrimary
        : c.inkTertiary;
    return Row(
      mainAxisSize: MainAxisSize.min,
      children: <Widget>[
        Container(
          width: 24,
          height: 24,
          alignment: Alignment.center,
          decoration: BoxDecoration(color: background, shape: BoxShape.circle),
          child: done
              ? Icon(Icons.check_rounded, size: 14, color: foreground)
              : Text(
                  '$index',
                  style: NoboType.label.copyWith(
                    color: foreground,
                    fontSize: 11,
                    fontWeight: FontWeight.w700,
                  ),
                ),
        ),
        if (active) ...<Widget>[
          const SizedBox(width: 6),
          Text(
            label.toUpperCase(),
            style: NoboType.micro.copyWith(
              color: c.ink,
              fontSize: 9.5,
              letterSpacing: 0.6,
            ),
          ),
        ],
      ],
    );
  }
}

/// The sheet's sticky footer: a full-width primary action plus its reason when
/// the action is blocked.
class AdsSheetFooter extends StatelessWidget {
  const AdsSheetFooter({
    required this.label,
    this.onPressed,
    this.loading = false,
    this.icon,
    super.key,
  });

  final String label;
  final VoidCallback? onPressed;
  final bool loading;
  final IconData? icon;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final bool enabled = onPressed != null && !loading;
    return DecoratedBox(
      decoration: BoxDecoration(
        border: Border(top: BorderSide(color: c.hairline)),
      ),
      child: Padding(
        padding: EdgeInsets.fromLTRB(
          NoboSpace.gutter,
          NoboSpace.md,
          NoboSpace.gutter,
          NoboSpace.base + MediaQuery.paddingOf(context).bottom * 0.2,
        ),
        child: GestureDetector(
          onTap: enabled ? onPressed : null,
          behavior: HitTestBehavior.opaque,
          child: Container(
            height: 52,
            alignment: Alignment.center,
            decoration: BoxDecoration(
              color: enabled ? c.navy : c.surfaceSunken,
              borderRadius: NoboRadius.rLg,
            ),
            child: Row(
              mainAxisAlignment: MainAxisAlignment.center,
              children: <Widget>[
                if (loading)
                  SizedBox(
                    width: 17,
                    height: 17,
                    child: CircularProgressIndicator(
                      strokeWidth: 2,
                      color: enabled ? c.onNavy : c.inkTertiary,
                    ),
                  )
                else if (icon != null)
                  Icon(icon, size: 19, color: enabled ? c.onNavy : c.inkTertiary),
                if (loading || icon != null) const SizedBox(width: NoboSpace.sm),
                Flexible(
                  child: Text(
                    label,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: NoboType.label.copyWith(
                      color: enabled ? c.onNavy : c.inkTertiary,
                      fontSize: 14.5,
                      fontWeight: FontWeight.w700,
                    ),
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

/// A grouped settings block inside a sheet: title, optional caption, children.
class AdsFormSection extends StatelessWidget {
  const AdsFormSection({
    required this.title,
    required this.children,
    this.caption,
    this.icon,
    this.trailing,
    super.key,
  });

  final String title;
  final String? caption;
  final IconData? icon;
  final Widget? trailing;
  final List<Widget> children;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Row(
          children: <Widget>[
            if (icon != null) ...<Widget>[
              Icon(icon, size: 15, color: c.inkSecondary),
              const SizedBox(width: 6),
            ],
            Expanded(
              child: Text(
                title.toUpperCase(),
                style: NoboType.micro.copyWith(
                  color: c.inkSecondary,
                  fontSize: 10.5,
                  letterSpacing: 0.8,
                ),
              ),
            ),
            if (trailing != null) trailing!,
          ],
        ),
        if (caption != null) ...<Widget>[
          const SizedBox(height: 4),
          Text(
            caption!,
            style: NoboType.caption.copyWith(
              color: c.inkTertiary,
              height: 1.45,
            ),
          ),
        ],
        const SizedBox(height: NoboSpace.md),
        ...children,
      ],
    );
  }
}

/// `12 Sep 2025, 4:05 pm` — the lead sheet's row stamp.
String adsDateTime(DateTime? when) {
  if (when == null) return '—';
  const List<String> months = <String>[
    'Jan',
    'Feb',
    'Mar',
    'Apr',
    'May',
    'Jun',
    'Jul',
    'Aug',
    'Sep',
    'Oct',
    'Nov',
    'Dec',
  ];
  final String ampm = when.hour >= 12 ? 'pm' : 'am';
  final int hour12 = when.hour % 12 == 0 ? 12 : when.hour % 12;
  final String minute = when.minute.toString().padLeft(2, '0');
  return '${when.day} ${months[when.month - 1]} ${when.year}, '
      '$hour12:$minute $ampm';
}

/// `12 Sep` — the axis label the trend chart prints.
String adsShortDate(DateTime? when) {
  if (when == null) return '';
  const List<String> months = <String>[
    'Jan',
    'Feb',
    'Mar',
    'Apr',
    'May',
    'Jun',
    'Jul',
    'Aug',
    'Sep',
    'Oct',
    'Nov',
    'Dec',
  ];
  return '${when.day} ${months[when.month - 1]}';
}

/// `2025-09-12`, the shape both the custom-range sheet and the insights routes
/// exchange.
String adsIsoDate(DateTime date) {
  final String m = date.month.toString().padLeft(2, '0');
  final String d = date.day.toString().padLeft(2, '0');
  return '${date.year}-$m-$d';
}
