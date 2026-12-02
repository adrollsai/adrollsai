import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/design/nobo_colors.dart';
import '../../core/design/nobo_metrics.dart';
import '../../core/design/nobo_type.dart';
import '../../core/ui/adaptive.dart';
import '../../core/ui/controls.dart';
import '../../core/ui/feedback.dart';
import '../../core/ui/surfaces.dart';
import '../pwa/agent_attachments.dart';

/// One row of a [SearchableSelect].
///
/// [label] is what the user reads and searches; [subtitle] is the secondary line
/// the web component calls `hint` — an address, a count, a status.
@immutable
class SelectOption<T> {
  const SelectOption({required this.value, required this.label, this.subtitle});

  final T value;
  final String label;
  final String? subtitle;
}

/// A searchable single-select, the native form of `components/SearchableSelect.tsx`.
///
/// The web product reaches for this everywhere its filter surfaces used to hold
/// a plain `<select>`: with a real workspace those lists run to hundreds of
/// campaigns, forms, agents and stages, and a native phone select with 300 rows
/// is unusable. So the trigger is a field and the list is a searchable sheet.
///
/// Options are shown alphabetically and digit-aware, as the web panel does, and
/// the current value carries a tick. `onChanged(null)` is only ever fired by the
/// clear affordance, never by dismissing the sheet.
class SearchableSelect<T> extends StatelessWidget {
  const SearchableSelect({
    required this.options,
    required this.value,
    required this.onChanged,
    this.label,
    this.hint = 'Select…',
    this.enabled = true,
    super.key,
  });

  final List<SelectOption<T>> options;
  final T? value;
  final ValueChanged<T?> onChanged;

  /// Field label, rendered as a tracked eyebrow above the trigger.
  final String? label;

  /// Placeholder shown on the trigger while nothing is selected.
  final String hint;

  final bool enabled;

  SelectOption<T>? get _current => _optionFor<T>(options, value);

  Future<void> _open(BuildContext context) async {
    final _Pick<T>? picked = await showNoboSheet<_Pick<T>>(
      context: context,
      builder: (BuildContext ctx) => _SelectSheet<T>(
        title: label ?? hint,
        options: options,
        selected: value,
      ),
    );
    if (picked == null) return;
    onChanged(picked.value);
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final SelectOption<T>? current = _current;
    final String? subtitle = current?.subtitle;

    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        if (label != null) ...<Widget>[
          Text(
            label!.toUpperCase(),
            style: NoboType.micro.copyWith(color: c.inkTertiary),
          ),
          const SizedBox(height: NoboSpace.sm),
        ],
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
              Expanded(
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Text(
                      current?.label ?? hint,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: NoboType.bodyStrong.copyWith(
                        color: current == null
                            ? c.inkTertiary
                            : (enabled ? c.ink : c.inkSecondary),
                        fontWeight: current == null
                            ? FontWeight.w400
                            : FontWeight.w600,
                      ),
                    ),
                    if (subtitle != null && subtitle.isNotEmpty) ...<Widget>[
                      const SizedBox(height: NoboSpace.xxs),
                      Text(
                        subtitle,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: NoboType.caption.copyWith(color: c.inkTertiary),
                      ),
                    ],
                  ],
                ),
              ),
              if (current != null && enabled)
                _ClearButton(onTap: () => onChanged(null)),
              const SizedBox(width: NoboSpace.xs),
              Icon(
                Icons.expand_more_rounded,
                size: 20,
                color: enabled ? c.inkTertiary : c.borderStrong,
              ),
            ],
          ),
        ),
      ],
    );
  }
}

/// The catalogue version of [SearchableSelect].
///
/// Options come from [catalogueItemsProvider] — the same `/api/inventory` read the
/// Catalogue tab and the agent's attachment picker use — so a product picked in a
/// filter can never be a different catalogue from the one the owner browses.
/// [CatalogueItem] is reused from that module rather than redefined here.
///
/// [value] is a `CatalogueItem.id`; [onChanged] hands back the whole item so a
/// caller never has to look it up again.
class ProductSearchableSelect extends ConsumerWidget {
  const ProductSearchableSelect({
    this.value,
    this.onChanged,
    this.label,
    this.hint = 'Pick a catalogue product',
    this.enabled = true,
    super.key,
  });

  final String? value;
  final ValueChanged<CatalogueItem?>? onChanged;
  final String? label;
  final String hint;
  final bool enabled;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final AsyncValue<List<CatalogueItem>> async = ref.watch(
      catalogueItemsProvider,
    );
    final List<CatalogueItem> items = async.value ?? const <CatalogueItem>[];
    final List<SelectOption<String>> options = <SelectOption<String>>[
      for (final CatalogueItem item in items)
        SelectOption<String>(
          value: item.id,
          label: item.title,
          subtitle: item.subtitle,
        ),
    ];
    final bool isEmpty = items.isEmpty;

    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        SearchableSelect<String>(
          options: options,
          value: value,
          label: label,
          hint: async.isLoading
              ? 'Loading your catalogue…'
              : (isEmpty ? 'No catalogue items yet' : hint),
          enabled: enabled && !async.isLoading && !isEmpty,
          onChanged: (String? id) {
            final ValueChanged<CatalogueItem?>? notify = onChanged;
            if (notify == null) return;
            if (id == null) {
              notify(null);
              return;
            }
            for (final CatalogueItem item in items) {
              if (item.id == id) {
                notify(item);
                return;
              }
            }
            notify(null);
          },
        ),
        if (async.hasError) ...<Widget>[
          const SizedBox(height: NoboSpace.sm),
          const NoboInlineError(
            message: 'The catalogue could not be loaded. Refresh the page and '
                'try again.',
          ),
        ],
      ],
    );
  }
}

/// The web app's coloured lead-score pill, exact to
/// `components/LeadScoreBadge.tsx`:
///
///  * 70 and above — **Hot**, rose: `bg-rose-500/15`, text `rose-600`, border
///    `rose-500/30` (dark mode text `rose-400`), glyph 🔥
///  * 40 to 69 — **Warm**, amber: `bg-amber-500/15`, text `amber-600`, border
///    `amber-500/30` (dark mode `amber-400`), glyph ⚡
///  * below 40 — **Cold**, slate: `bg-slate-500/10`, text `slate-600`, border
///    `slate-500/20` (dark mode `slate-400`), glyph ❄️
///
/// [dense] is the web `size="sm"` (10 px, 6/2 padding, 4 gap); the default is
/// `size="md"` (12 px, 8/2 padding, 6 gap).
///
/// Not ported: the tap-to-open breakdown popover. It needs the per-signal
/// breakdown that only `calculateLeadScore` produces, and this widget is handed a
/// bare number — the badge renders the score and nothing else.
class LeadScoreBadge extends StatelessWidget {
  const LeadScoreBadge({required this.score, this.dense = false, super.key});

  final num score;
  final bool dense;

  @override
  Widget build(BuildContext context) {
    final int points = score.isFinite ? score.round() : 0;
    final bool dark = Theme.of(context).brightness == Brightness.dark;
    final _TierStyle style = _styleFor(_tierFor(points), dark);
    final double fontSize = dense ? 10 : 12;

    return Semantics(
      label: 'Lead score $points of 100, ${style.label}',
      child: Container(
        padding: EdgeInsets.symmetric(
          horizontal: dense ? 6 : 8,
          vertical: 2,
        ),
        decoration: BoxDecoration(
          color: style.tint.withValues(alpha: style.backgroundAlpha),
          borderRadius: NoboRadius.rPill,
          border: Border.all(
            color: style.tint.withValues(alpha: style.borderAlpha),
          ),
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            Text(style.glyph, style: TextStyle(fontSize: dense ? 9 : 10.5)),
            SizedBox(width: dense ? 3 : 4),
            Text(
              '$points',
              style: NoboType.numeric(NoboType.label).copyWith(
                color: style.foreground,
                fontSize: fontSize,
                fontWeight: FontWeight.w700,
                letterSpacing: 0,
              ),
            ),
            SizedBox(width: dense ? 3 : 4),
            Text(
              style.label,
              style: NoboType.label.copyWith(
                color: style.foreground.withValues(alpha: 0.8),
                fontSize: fontSize - 0.5,
                fontWeight: FontWeight.w500,
                letterSpacing: 0,
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// The native equivalent of the web app's `CRMErrorBoundary`.
///
/// Flutter has no error boundary that can recover a subtree at runtime, and
/// `lib/app/router.dart`/`lib/core/providers.dart` are out of scope for this
/// port, so the same intent is expressed as a widget: a screen renders it where
/// one section failed — from `AsyncValue.error`, or from a `try`/`catch` around a
/// section's own loader — and the rest of the page keeps working. The standard
/// [NoboErrorState] does the explaining; this adds the section framing and the
/// retry.
class WebSectionError extends StatelessWidget {
  const WebSectionError({
    required this.error,
    this.title = 'This section could not be shown',
    this.onRetry,
    super.key,
  });

  final Object error;
  final String title;
  final VoidCallback? onRetry;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return NoboCard(
      padding: const EdgeInsets.symmetric(vertical: NoboSpace.md),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: NoboSpace.md),
            child: Row(
              children: <Widget>[
                Icon(Icons.warning_amber_rounded, size: 18, color: c.caution),
                const SizedBox(width: NoboSpace.sm),
                Expanded(
                  child: Text(
                    title,
                    style: NoboType.label.copyWith(color: c.ink),
                  ),
                ),
              ],
            ),
          ),
          NoboErrorState(error: error, onRetry: onRetry),
        ],
      ),
    );
  }
}

// ---------------------------------------------------------------------------
// The searchable sheet
// ---------------------------------------------------------------------------

/// The sheet's answer. A `null` [Future] result means the sheet was dismissed;
/// an answer holding `null` means the user cleared the selection.
@immutable
class _Pick<T> {
  const _Pick(this.value);

  final T? value;
}

class _SelectSheet<T> extends StatefulWidget {
  const _SelectSheet({
    required this.title,
    required this.options,
    required this.selected,
  });

  final String title;
  final List<SelectOption<T>> options;
  final T? selected;

  @override
  State<_SelectSheet<T>> createState() => _SelectSheetState<T>();
}

class _SelectSheetState<T> extends State<_SelectSheet<T>> {
  final TextEditingController _query = TextEditingController();

  @override
  void dispose() {
    _query.dispose();
    super.dispose();
  }

  List<SelectOption<T>> get _filtered {
    final String q = _query.text.trim().toLowerCase();
    final List<SelectOption<T>> sorted = <SelectOption<T>>[...widget.options]
      ..sort(
        (SelectOption<T> a, SelectOption<T> b) =>
            _compareLabels(a.label, b.label),
      );
    if (q.isEmpty) return sorted;
    return sorted
        .where(
          (SelectOption<T> o) =>
              o.label.toLowerCase().contains(q) ||
              (o.subtitle ?? '').toLowerCase().contains(q),
        )
        .toList(growable: false);
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final List<SelectOption<T>> shown = _filtered;
    // The list is a fraction of the space actually left, not of the whole screen.
    // It used to be 45% of the screen height, which was fine until the keyboard
    // opened: the inset took ~40% of the screen and the sheet then overflowed its
    // content box by the difference (reported at 137px on a Galaxy S22). Sizing
    // against `height - keyboard` makes the list shrink as the keyboard rises,
    // which is what the search field needs in order to stay visible.
    final double keyboard = MediaQuery.viewInsetsOf(context).bottom;
    final double available =
        MediaQuery.sizeOf(context).height - keyboard - NoboSpace.xxl;
    final double listHeight = (available * 0.45).clamp(120.0, 460.0);

    return Column(
      mainAxisSize: MainAxisSize.min,
      children: <Widget>[
        NoboSheetHeader(
          title: widget.title,
          subtitle: widget.options.isEmpty
              ? null
              : '${widget.options.length} to choose from',
          trailing: widget.selected == null
              ? null
              : TextButton(
                  onPressed: () =>
                      Navigator.of(context).pop(_Pick<T>(null)),
                  child: Text(
                    'Clear',
                    style: NoboType.label.copyWith(color: c.primary),
                  ),
                ),
          onClose: () => Navigator.of(context).pop(),
        ),
        Padding(
          padding: const EdgeInsets.fromLTRB(
            NoboSpace.gutter,
            0,
            NoboSpace.gutter,
            NoboSpace.sm,
          ),
          child: NoboTextField(
            controller: _query,
            hint: 'Search…',
            prefixIcon: Icons.search_rounded,
            autofocus: true,
            onChanged: (_) => setState(() {}),
            suffix: _query.text.isEmpty
                ? null
                : NoboIconButton(
                    icon: Icons.close_rounded,
                    size: 32,
                    onPressed: () {
                      _query.clear();
                      setState(() {});
                    },
                  ),
          ),
        ),
        SizedBox(
          height: listHeight,
          child: widget.options.isEmpty
              ? const NoboEmptyState(
                  title: 'Nothing to choose from yet',
                  message: 'This list fills up as your workspace gets data. When '
                      'it does, search here to filter it.',
                  icon: Icons.tune_rounded,
                  compact: true,
                )
              : shown.isEmpty
              ? Center(
                  child: Padding(
                    padding: const EdgeInsets.all(NoboSpace.xl),
                    child: Text(
                      'No matches for “${_query.text.trim()}”',
                      textAlign: TextAlign.center,
                      style: NoboType.body.copyWith(color: c.inkSecondary),
                    ),
                  ),
                )
              : ListView.builder(
                  padding: const EdgeInsets.symmetric(
                    horizontal: NoboSpace.sm,
                  ),
                  itemCount: shown.length,
                  itemBuilder: (BuildContext ctx, int i) {
                    final SelectOption<T> option = shown[i];
                    final bool isSelected = option.value == widget.selected;
                    final String? subtitle = option.subtitle;
                    return ListTile(
                      onTap: () =>
                          Navigator.of(ctx).pop(_Pick<T>(option.value)),
                      shape: const RoundedRectangleBorder(
                        borderRadius: NoboRadius.rSm,
                      ),
                      tileColor: isSelected ? c.primaryWash : null,
                      contentPadding: const EdgeInsets.symmetric(
                        horizontal: NoboSpace.md,
                      ),
                      title: Text(
                        option.label,
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                        style: NoboType.body.copyWith(
                          color: isSelected ? c.primary : c.ink,
                          fontWeight: isSelected
                              ? FontWeight.w600
                              : FontWeight.w400,
                        ),
                      ),
                      subtitle: subtitle == null || subtitle.isEmpty
                          ? null
                          : Text(
                              subtitle,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: NoboType.caption.copyWith(
                                color: c.inkTertiary,
                              ),
                            ),
                      trailing: isSelected
                          ? Icon(
                              Icons.check_rounded,
                              size: 19,
                              color: c.primary,
                            )
                          : null,
                    );
                  },
                ),
        ),
        DecoratedBox(
          decoration: BoxDecoration(
            border: Border(top: BorderSide(color: c.hairline)),
          ),
          child: Padding(
            padding: const EdgeInsets.fromLTRB(
              NoboSpace.gutter,
              NoboSpace.sm,
              NoboSpace.gutter,
              NoboSpace.base,
            ),
            child: Row(
              children: <Widget>[
                Expanded(
                  child: Text(
                    _query.text.trim().isEmpty
                        ? '${widget.options.length} option'
                              '${widget.options.length == 1 ? '' : 's'}'
                        : '${shown.length} of ${widget.options.length}',
                    style: NoboType.caption.copyWith(color: c.inkTertiary),
                  ),
                ),
                NoboButton(
                  label: 'Done',
                  variant: NoboButtonVariant.ghost,
                  size: NoboButtonSize.small,
                  onPressed: () => Navigator.of(context).pop(),
                ),
              ],
            ),
          ),
        ),
      ],
    );
  }
}

/// Clears the current value without opening the sheet.
class _ClearButton extends StatelessWidget {
  const _ClearButton({required this.onTap});

  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    return Semantics(
      button: true,
      label: 'Clear selection',
      child: GestureDetector(
        onTap: onTap,
        behavior: HitTestBehavior.opaque,
        child: Padding(
          padding: const EdgeInsets.all(NoboSpace.xs),
          child: Icon(
            Icons.close_rounded,
            size: 17,
            color: context.nobo.inkTertiary,
          ),
        ),
      ),
    );
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

SelectOption<T>? _optionFor<T>(List<SelectOption<T>> options, T? value) {
  if (value == null) return null;
  for (final SelectOption<T> option in options) {
    if (option.value == value) return option;
  }
  return null;
}

/// Alphabetical, digit-aware comparison — the web select sorts with
/// `localeCompare(..., { numeric: true })` so "Batch 2" comes before "Batch 10"
/// instead of after it. A filter list has no meaningful intrinsic order, so
/// every one of them uses this order.
int _compareLabels(String a, String b) {
  final String x = a.toLowerCase();
  final String y = b.toLowerCase();
  int i = 0;
  int j = 0;

  while (i < x.length && j < y.length) {
    final bool xDigit = _isDigit(x.codeUnitAt(i));
    final bool yDigit = _isDigit(y.codeUnitAt(j));
    if (xDigit && yDigit) {
      int xEnd = i;
      while (xEnd < x.length && _isDigit(x.codeUnitAt(xEnd))) {
        xEnd++;
      }
      int yEnd = j;
      while (yEnd < y.length && _isDigit(y.codeUnitAt(yEnd))) {
        yEnd++;
      }
      final int left = int.tryParse(x.substring(i, xEnd)) ?? 0;
      final int right = int.tryParse(y.substring(j, yEnd)) ?? 0;
      if (left != right) return left.compareTo(right);
      i = xEnd;
      j = yEnd;
      continue;
    }
    final int cmp = x.codeUnitAt(i).compareTo(y.codeUnitAt(j));
    if (cmp != 0) return cmp;
    i++;
    j++;
  }
  return (x.length - i).compareTo(y.length - j);
}

bool _isDigit(int codeUnit) => codeUnit >= 0x30 && codeUnit <= 0x39;

// ---------------------------------------------------------------------------
// Lead-score bands
// ---------------------------------------------------------------------------

/// Tailwind values named directly in `components/LeadScoreBadge.tsx` that the
/// brand ramp in `nobo_colors.dart` does not carry.
const Color _rose600 = Color(0xFFE11D48);
const Color _rose400 = Color(0xFFFB7185);
const Color _amber400 = Color(0xFFFBBF24);

enum _ScoreTier { hot, warm, cold }

_ScoreTier _tierFor(int points) {
  if (points >= 70) return _ScoreTier.hot;
  if (points >= 40) return _ScoreTier.warm;
  return _ScoreTier.cold;
}

@immutable
class _TierStyle {
  const _TierStyle({
    required this.label,
    required this.glyph,
    required this.foreground,
    required this.tint,
    required this.backgroundAlpha,
    required this.borderAlpha,
  });

  final String label;
  final String glyph;
  final Color foreground;
  final Color tint;
  final double backgroundAlpha;
  final double borderAlpha;
}

_TierStyle _styleFor(_ScoreTier tier, bool dark) {
  return switch (tier) {
    _ScoreTier.hot => _TierStyle(
      label: 'Hot',
      glyph: '🔥',
      foreground: dark ? _rose400 : _rose600,
      tint: NoboBrand.rose500,
      backgroundAlpha: 0.15,
      borderAlpha: 0.30,
    ),
    _ScoreTier.warm => _TierStyle(
      label: 'Warm',
      glyph: '⚡',
      foreground: dark ? _amber400 : NoboBrand.amber600,
      tint: NoboBrand.amber500,
      backgroundAlpha: 0.15,
      borderAlpha: 0.30,
    ),
    _ScoreTier.cold => _TierStyle(
      label: 'Cold',
      glyph: '❄️',
      foreground: dark ? NoboBrand.slate400 : NoboBrand.slate600,
      tint: NoboBrand.slate500,
      backgroundAlpha: 0.10,
      borderAlpha: 0.20,
    ),
  };
}
