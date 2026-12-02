import 'package:flutter/material.dart';

import '../../core/design/nobo_colors.dart';
import '../../core/design/nobo_metrics.dart';
import '../../core/design/nobo_type.dart';
import '../../core/ui/nobo_mark_loader.dart';
import '../../data/models/agent.dart';

/// Ported from the web app's `components/agent/FeedRows.tsx`.
///
/// The web keeps one implementation of these two rows because the live turn and
/// the replayed transcript both render them, and two copies is exactly how those
/// two views drift apart. The same reasoning applies here: the chat surface and
/// the transcript projector must both use these widgets, not their own versions.
///
/// Web classes are token aliases (`dsh-t-s`, `dsh-label-tertiary`, …); the
/// native equivalents are the ramp in [NoboType] and the palette in
/// [NoboColors]. Sizes are the web's own 12–13 px row type, and the icons are the
/// Material counterparts of the Lucide glyphs the web uses.

/// Lifecycle of the step a [ToolFeedRow] describes.
///
/// This is deliberately an alias of the app's existing [ToolRunState] rather than
/// a second enum with the same three members: `lib/data/models/agent.dart` is the
/// single owner of that vocabulary, and an `AgentToolCall` upgraded to `done` must
/// be renderable here without a conversion step.
typedef ToolRowState = ToolRunState;

/// How much of a long trace [ThinkFeedRow] keeps before offering “more”.
const int _thinkCollapsedChars = 120;

/// The largest height the expanded tool detail may take before it scrolls, so a
/// long argument payload cannot push the rest of the feed off screen.
const double _detailMaxHeight = 224;

/// One thought, as the transcript shows it.
///
/// Collapsed to a single line above [_thinkCollapsedChars] characters with a
/// “more”/“less” affordance — the same interaction the web row has. While
/// [streaming] the row never truncates: text that grows a token at a time would
/// otherwise jump between a clipped and an unclipped state on every chunk.
class ThinkFeedRow extends StatefulWidget {
  const ThinkFeedRow({required this.text, this.streaming = false, super.key});

  /// Raw reasoning text. `<think>` markers are stripped, as on the web.
  final String text;

  /// True while the model is still writing this thought.
  final bool streaming;

  @override
  State<ThinkFeedRow> createState() => _ThinkFeedRowState();
}

class _ThinkFeedRowState extends State<ThinkFeedRow> {
  bool _expanded = false;

  String get _clean => widget.text.replaceAll(RegExp(r'</?think>'), '').trim();

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final String clean = _clean;

    // Nothing to say: quiet while idle, a live marker while it is still thinking.
    if (clean.isEmpty) {
      if (!widget.streaming) return const SizedBox.shrink();
      return _tappable(
        Padding(
          padding: const EdgeInsets.symmetric(
            horizontal: NoboSpace.sm,
            vertical: NoboSpace.xs,
          ),
          child: Row(
            children: <Widget>[
              const _RowIcon(icon: Icons.psychology_alt_rounded),
              const SizedBox(width: NoboSpace.sm),
              Text(
                'Thinking',
                style: NoboType.bodyStrong.copyWith(
                  fontSize: 12.5,
                  color: c.inkSecondary,
                ),
              ),
              const SizedBox(width: NoboSpace.sm),
              NoboMarkLoader(
                size: 12,
                color: c.inkTertiary,
                semanticLabel: 'Thinking',
              ),
            ],
          ),
        ),
        null,
      );
    }

    final bool isLong = clean.length > _thinkCollapsedChars;
    final bool collapsible = isLong && !widget.streaming;
    final String shown = collapsible && !_expanded
        ? '${clean.substring(0, _thinkCollapsedChars)}…'
        : clean;

    final TextStyle body = NoboType.body.copyWith(
      fontSize: 12.5,
      height: 1.5,
      color: c.inkTertiary,
      fontStyle: FontStyle.italic,
    );

    return _tappable(
      Padding(
        padding: const EdgeInsets.symmetric(
          horizontal: NoboSpace.sm,
          vertical: NoboSpace.xs,
        ),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            const _RowIcon(icon: Icons.psychology_alt_rounded),
            const SizedBox(width: NoboSpace.sm),
            Expanded(
              child: Text.rich(
                TextSpan(
                  children: <InlineSpan>[
                    TextSpan(
                      text: 'Thinking',
                      style: NoboType.bodyStrong.copyWith(
                        fontSize: 12.5,
                        color: c.inkSecondary,
                      ),
                    ),
                    TextSpan(
                      text: ' · ',
                      style: NoboType.body.copyWith(
                        fontSize: 12.5,
                        color: c.inkTertiary,
                      ),
                    ),
                    TextSpan(text: shown, style: body),
                    if (collapsible)
                      TextSpan(
                        text: _expanded ? ' less' : ' more',
                        style: NoboType.caption.copyWith(
                          fontSize: 11.5,
                          color: c.primary,
                        ),
                      )
                    else if (widget.streaming)
                      TextSpan(
                        text: ' …',
                        style: body.copyWith(color: c.inkTertiary),
                      ),
                  ],
                ),
              ),
            ),
          ],
        ),
      ),
      collapsible ? () => setState(() => _expanded = !_expanded) : null,
    );
  }
}

/// One tool invocation, as the transcript shows it.
///
/// The row is a single line — icon, plain-language label ([ToolLabels]), the
/// argument [detail] — plus its state on the right, and expands to the detail
/// block the web shows between “Input:” and “Output:”. Finished steps are a quiet
/// green dot, exactly as on the web, so a long transcript reads as a list of
/// things that happened rather than a wall of logs.
class ToolFeedRow extends StatefulWidget {
  const ToolFeedRow({
    required this.name,
    this.detail,
    this.state = ToolRowState.running,
    super.key,
  });

  /// The raw tool id, e.g. `sandbox_render_video`. Translated by [ToolLabels].
  final String name;

  /// The one-line argument summary shown after the label, and the body of the
  /// expanded block.
  final String? detail;

  /// Running animates; done and failed are static marks.
  final ToolRowState state;

  @override
  State<ToolFeedRow> createState() => _ToolFeedRowState();
}

class _ToolFeedRowState extends State<ToolFeedRow> {
  bool _expanded = false;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final String detail = (widget.detail ?? '').trim();
    final bool hasDetail = detail.isNotEmpty;
    final String label = ToolLabels.forTool(widget.name);

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      mainAxisSize: MainAxisSize.min,
      children: <Widget>[
        _tappable(
          Padding(
            padding: const EdgeInsets.symmetric(
              horizontal: NoboSpace.sm,
              vertical: 6,
            ),
            child: Row(
              children: <Widget>[
                _RowIcon(icon: _iconFor(widget.name)),
                const SizedBox(width: NoboSpace.sm),
                Flexible(
                  child: Text(
                    label,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: NoboType.bodyStrong.copyWith(
                      fontSize: 12.5,
                      color: c.inkSecondary,
                    ),
                  ),
                ),
                if (hasDetail) ...<Widget>[
                  Text(
                    ' · ',
                    style: NoboType.body.copyWith(
                      fontSize: 12.5,
                      color: c.inkTertiary,
                    ),
                  ),
                  Expanded(
                    child: Text(
                      detail,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: NoboType.caption.copyWith(
                        fontSize: 11.5,
                        color: c.inkTertiary,
                        fontFamily: 'monospace',
                      ),
                    ),
                  ),
                ] else
                  const Spacer(),
                const SizedBox(width: NoboSpace.sm),
                _StateChip(state: widget.state),
              ],
            ),
          ),
          () => setState(() => _expanded = !_expanded),
        ),
        if (_expanded)
          Padding(
            padding: const EdgeInsets.only(
              left: NoboSpace.lg,
              right: NoboSpace.sm,
              bottom: NoboSpace.xs,
            ),
            child: Container(
              width: double.infinity,
              padding: const EdgeInsets.all(NoboSpace.md),
              decoration: BoxDecoration(
                color: c.surfaceSunken,
                borderRadius: NoboRadius.rMd,
                border: Border.all(color: c.border),
              ),
              child: ConstrainedBox(
                constraints: const BoxConstraints(maxHeight: _detailMaxHeight),
                child: SingleChildScrollView(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    mainAxisSize: MainAxisSize.min,
                    children: <Widget>[
                      Text(
                        'DETAILS',
                        style: NoboType.micro.copyWith(
                          fontSize: 9.5,
                          color: c.inkTertiary,
                        ),
                      ),
                      const SizedBox(height: NoboSpace.xs),
                      Text(
                        hasDetail
                            ? detail
                            : 'This step recorded no arguments or output.',
                        style: NoboType.caption.copyWith(
                          fontSize: 11.5,
                          height: 1.5,
                          color: hasDetail ? c.inkSecondary : c.inkTertiary,
                          fontFamily: 'monospace',
                          fontStyle: hasDetail
                              ? FontStyle.normal
                              : FontStyle.italic,
                        ),
                      ),
                    ],
                  ),
                ),
              ),
            ),
          ),
      ],
    );
  }
}

/// The 14 px leading glyph both rows use, nudged onto the first text baseline.
class _RowIcon extends StatelessWidget {
  const _RowIcon({required this.icon});

  final IconData icon;

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.only(top: 2),
      child: Icon(icon, size: 14, color: context.nobo.inkTertiary),
    );
  }
}

/// Running / failed / done, in the web row's own terms: an animated mark and the
/// word “running” while it works, a red dot and “failed”, and nothing but a green
/// dot when it succeeded.
class _StateChip extends StatelessWidget {
  const _StateChip({required this.state});

  final ToolRowState state;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    switch (state) {
      case ToolRunState.running:
        return Row(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            NoboMarkLoader(
              size: 12,
              color: c.inkTertiary,
              semanticLabel: 'Running',
            ),
            const SizedBox(width: 6),
            Text(
              'running',
              style: NoboType.caption.copyWith(
                fontSize: 11,
                color: c.inkTertiary,
              ),
            ),
          ],
        );
      case ToolRunState.failed:
        return Row(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            _Dot(color: c.danger),
            const SizedBox(width: 6),
            Text(
              'failed',
              style: NoboType.label.copyWith(
                fontSize: 11,
                color: c.danger,
              ),
            ),
          ],
        );
      case ToolRunState.done:
        return Semantics(
          label: 'Done',
          child: _Dot(color: c.positive),
        );
    }
  }
}

class _Dot extends StatelessWidget {
  const _Dot({required this.color});

  final Color color;

  @override
  Widget build(BuildContext context) {
    return Container(
      width: 6,
      height: 6,
      decoration: BoxDecoration(color: color, shape: BoxShape.circle),
    );
  }
}

/// A row is only tappable when it has something to reveal, so a short thought
/// does not swallow taps or announce itself as a button.
Widget _tappable(Widget child, VoidCallback? onTap) {
  if (onTap == null) return child;
  return Material(
    color: Colors.transparent,
    borderRadius: NoboRadius.rSm,
    child: InkWell(
      onTap: onTap,
      borderRadius: NoboRadius.rSm,
      child: child,
    ),
  );
}

/// Material counterparts of the web's per-tool Lucide icons
/// (`lib/agent/presentation.tsx`), resolved by name so an unknown tool still gets
/// a sensible glyph instead of nothing.
IconData _iconFor(String name) {
  final String n = name.toLowerCase();
  if (n.contains('render') || n.contains('video') || n.contains('hyperframe') ||
      n.contains('motion')) {
    return Icons.movie_creation_outlined;
  }
  if (n.contains('bash') || n.contains('shell') || n.contains('terminal') ||
      n.contains('run')) {
    return Icons.terminal_rounded;
  }
  if (n.contains('write') || n.contains('edit') || n.contains('file') ||
      n.contains('spreadsheet') || n.contains('parse')) {
    return Icons.description_outlined;
  }
  if (n.contains('read') || n.contains('fetch') || n.contains('web') ||
      n.contains('globe') || n.contains('page')) {
    return Icons.public_rounded;
  }
  if (n.contains('search') || n.contains('query') || n.contains('insight')) {
    return Icons.search_rounded;
  }
  if (n.contains('image') || n.contains('asset') || n.contains('media') ||
      n.contains('artifact')) {
    return Icons.image_outlined;
  }
  if (n.contains('whatsapp') || n.contains('template') ||
      n.contains('broadcast')) {
    return Icons.chat_bubble_outline_rounded;
  }
  if (n.contains('call') || n.contains('voice') || n.contains('phone')) {
    return Icons.call_outlined;
  }
  if (n.contains('campaign') || n.contains('meta') || n.contains('ad_')) {
    return Icons.campaign_outlined;
  }
  if (n.contains('approval')) return Icons.shield_outlined;
  if (n.contains('input') || n.contains('question')) {
    return Icons.help_outline_rounded;
  }
  if (n.contains('schedule') || n.contains('cron') || n.contains('task')) {
    return Icons.schedule_rounded;
  }
  if (n.contains('lead') || n.contains('crm') || n.contains('brand')) {
    return Icons.people_outline_rounded;
  }
  if (n.contains('subagent') || n.contains('spawn') ||
      n.contains('delegate')) {
    return Icons.hub_outlined;
  }
  return Icons.build_outlined;
}
