import 'dart:async';

import 'package:flutter/gestures.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:url_launcher/url_launcher.dart';

import '../../data/models/agent.dart';
import '../design/nobo_colors.dart';
import '../design/nobo_metrics.dart';
import '../design/nobo_type.dart';
import '../utils/format.dart';
import 'controls.dart';
import 'media.dart';
import 'nobo_mark_loader.dart';
import 'orbit_mark.dart';

/// Session state as a readable pill.
class AgentStatusPill extends StatelessWidget {
  const AgentStatusPill({required this.state, super.key});

  final SessionState state;

  @override
  Widget build(BuildContext context) {
    return switch (state) {
      SessionState.working => const _LivePill(label: 'Working'),
      SessionState.needsYou => const NoboPill(
        label: 'Needs you',
        tone: NoboPillTone.danger,
      ),
      SessionState.done => const NoboPill(
        label: 'Done',
        tone: NoboPillTone.positive,
      ),
      SessionState.failed => const NoboPill(
        label: 'Failed',
        tone: NoboPillTone.caution,
      ),
      SessionState.idle => const NoboPill(label: 'Idle'),
    };
  }
}

class _LivePill extends StatelessWidget {
  const _LivePill({required this.label});

  final String label;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Container(
      padding: const EdgeInsets.only(left: 3, right: 9, top: 3, bottom: 3),
      decoration: BoxDecoration(
        color: c.primaryWash,
        borderRadius: NoboRadius.rPill,
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          OrbitMark(size: 15, active: true, color: c.primary),
          const SizedBox(width: 5),
          Text(
            label,
            style: NoboType.micro.copyWith(color: c.primary, fontSize: 10.5),
          ),
        ],
      ),
    );
  }
}

/// Agent execution, rendered as a timeline rather than a wall of logs.
///
/// Tool names are translated to plain language ([ToolLabels]) — an owner should
/// never see `sandbox_publish_artifact`. Running steps animate; finished steps
/// collapse into a single quiet line.
class AgentToolTimeline extends StatelessWidget {
  const AgentToolTimeline({required this.tools, this.dense = false, super.key});

  final List<AgentToolCall> tools;
  final bool dense;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    if (tools.isEmpty) return const SizedBox.shrink();

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        for (int i = 0; i < tools.length; i++)
          _Step(
            tool: tools[i],
            isLast: i == tools.length - 1,
            dense: dense,
            lineColor: c.hairline,
          ),
      ],
    );
  }
}

class _Step extends StatelessWidget {
  const _Step({
    required this.tool,
    required this.isLast,
    required this.dense,
    required this.lineColor,
  });

  final AgentToolCall tool;
  final bool isLast;
  final bool dense;
  final Color lineColor;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;

    final (Color dot, Widget indicator) = switch (tool.state) {
      ToolRunState.running => (
        c.primary,
        NoboMarkLoader(size: 12, color: c.primary, semanticLabel: 'Running'),
      ),
      ToolRunState.done => (
        c.positive,
        Icon(Icons.check_rounded, size: 12, color: c.positive),
      ),
      ToolRunState.failed => (
        c.danger,
        Icon(Icons.priority_high_rounded, size: 12, color: c.danger),
      ),
    };

    return IntrinsicHeight(
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          SizedBox(
            width: 18,
            child: Column(
              children: <Widget>[
                const SizedBox(height: 3),
                Container(
                  width: 14,
                  height: 14,
                  decoration: BoxDecoration(
                    color: dot.withValues(alpha: 0.14),
                    shape: BoxShape.circle,
                  ),
                  child: Center(child: indicator),
                ),
                if (!isLast)
                  Expanded(
                    child: Container(width: 1.4, color: lineColor),
                  ),
              ],
            ),
          ),
          const SizedBox(width: NoboSpace.sm),
          Expanded(
            child: Padding(
              padding: EdgeInsets.only(bottom: isLast ? 0 : (dense ? 9 : 12)),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Text(
                    tool.label,
                    style: NoboType.label.copyWith(
                      fontSize: 12.5,
                      color: tool.state == ToolRunState.running
                          ? c.ink
                          : c.inkSecondary,
                    ),
                  ),
                  if (tool.detail != null)
                    Text(
                      tool.detail!,
                      style: NoboType.caption.copyWith(
                        color: c.inkTertiary,
                        fontSize: 11.5,
                      ),
                    ),
                ],
              ),
            ),
          ),
          if (tool.elapsed != null && tool.elapsed!.inSeconds >= 1)
            Padding(
              padding: const EdgeInsets.only(left: 6, top: 2),
              child: Text(
                shortDuration(tool.elapsed),
                style: NoboType.caption.copyWith(
                  color: c.inkTertiary,
                  fontSize: 11,
                ),
              ),
            ),
        ],
      ),
    );
  }
}

/// A pending approval — the one place in the app where an irreversible,
/// money-spending action can be authorised.
class ApprovalCard extends StatelessWidget {
  const ApprovalCard({
    required this.artifact,
    this.onApprove,
    this.onReject,
    this.busy = false,
    super.key,
  });

  final AgentArtifact artifact;
  final VoidCallback? onApprove;
  final VoidCallback? onReject;
  final bool busy;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;

    return Container(
      decoration: BoxDecoration(
        color: c.surface,
        borderRadius: BorderRadius.circular(NoboRadius.lg),
        border: Border.all(color: c.accent.withValues(alpha: 0.32)),
      ),
      padding: const EdgeInsets.all(NoboSpace.base),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              const NoboPill(
                label: 'Approval needed',
                tone: NoboPillTone.danger,
                icon: Icons.shield_outlined,
                dense: true,
              ),
              const Spacer(),
              if (artifact.estimatedCost != null)
                NoboPill(
                  label: artifact.estimatedCost!,
                  tone: NoboPillTone.credit,
                  icon: Icons.bolt_rounded,
                  dense: true,
                ),
            ],
          ),
          const SizedBox(height: NoboSpace.md),
          Text(
            artifact.title ?? 'Confirm this action',
            style: NoboType.subtitle.copyWith(color: c.ink),
          ),
          if (artifact.description != null) ...<Widget>[
            const SizedBox(height: 6),
            Text(
              artifact.description!,
              style: NoboType.body.copyWith(color: c.inkSecondary),
            ),
          ],
          const SizedBox(height: NoboSpace.base),
          Row(
            children: <Widget>[
              Expanded(
                child: NoboButton(
                  label: 'Approve',
                  onPressed: busy ? null : onApprove,
                  loading: busy,
                  size: NoboButtonSize.small,
                  icon: Icons.check_rounded,
                  expand: true,
                ),
              ),
              const SizedBox(width: NoboSpace.sm),
              Expanded(
                child: NoboButton(
                  label: 'Decline',
                  onPressed: busy ? null : onReject,
                  variant: NoboButtonVariant.outline,
                  size: NoboButtonSize.small,
                  expand: true,
                ),
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.sm),
          Text(
            'Nobogent will not send anything until you approve.',
            style: NoboType.caption.copyWith(color: c.inkTertiary),
          ),
        ],
      ),
    );
  }
}

/// A question the agent needs answered to continue.
class QuestionCard extends StatelessWidget {
  const QuestionCard({required this.artifact, this.onAnswer, super.key});

  final AgentArtifact artifact;
  final ValueChanged<String>? onAnswer;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Container(
      decoration: BoxDecoration(
        color: c.primaryWash.withValues(alpha: 0.55),
        borderRadius: BorderRadius.circular(NoboRadius.lg),
        border: Border.all(color: c.primary.withValues(alpha: 0.22)),
      ),
      padding: const EdgeInsets.all(NoboSpace.base),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Text(
            artifact.title ?? 'Nobogent has a question',
            style: NoboType.micro.copyWith(color: c.primary),
          ),
          const SizedBox(height: NoboSpace.sm),
          Text(
            artifact.question ?? artifact.bodyText ?? '',
            style: NoboType.body.copyWith(color: c.ink),
          ),
          if (artifact.options.isNotEmpty) ...<Widget>[
            const SizedBox(height: NoboSpace.md),
            Wrap(
              spacing: NoboSpace.sm,
              runSpacing: NoboSpace.sm,
              children: <Widget>[
                for (final String option in artifact.options)
                  GestureDetector(
                    onTap: onAnswer == null ? null : () => onAnswer!(option),
                    child: Container(
                      padding: const EdgeInsets.symmetric(
                        horizontal: NoboSpace.md,
                        vertical: 9,
                      ),
                      decoration: BoxDecoration(
                        color: c.surface,
                        borderRadius: NoboRadius.rPill,
                        border: Border.all(color: c.primary.withValues(alpha: 0.3)),
                      ),
                      child: Text(
                        option,
                        style: NoboType.label.copyWith(color: c.primary),
                      ),
                    ),
                  ),
              ],
            ),
          ],
        ],
      ),
    );
  }
}

/// WhatsApp message preview, so an owner sees exactly what will be delivered.
class WhatsappPreviewCard extends StatelessWidget {
  const WhatsappPreviewCard({required this.artifact, super.key});

  final AgentArtifact artifact;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Container(
      decoration: BoxDecoration(
        color: c.surface,
        borderRadius: BorderRadius.circular(NoboRadius.md),
        border: Border.all(color: c.border),
      ),
      padding: const EdgeInsets.all(NoboSpace.md),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Icon(Icons.chat_bubble_rounded, size: 13, color: c.positive),
              const SizedBox(width: 6),
              Text(
                'WhatsApp preview',
                style: NoboType.micro.copyWith(color: c.inkTertiary),
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.sm),
          Container(
            padding: const EdgeInsets.all(NoboSpace.md),
            decoration: BoxDecoration(
              color: c.positiveWash,
              borderRadius: const BorderRadius.only(
                topLeft: Radius.circular(NoboRadius.xs),
                topRight: Radius.circular(NoboRadius.md),
                bottomLeft: Radius.circular(NoboRadius.md),
                bottomRight: Radius.circular(NoboRadius.md),
              ),
            ),
            child: Text(
              artifact.bodyText ?? artifact.description ?? '',
              style: NoboType.body.copyWith(color: c.ink),
            ),
          ),
        ],
      ),
    );
  }
}

/// Renders any artifact the agent produced.
class AgentArtifactView extends StatelessWidget {
  const AgentArtifactView({
    required this.artifact,
    this.onApprove,
    this.onReject,
    this.onAnswer,
    this.onOpenMedia,
    this.busy = false,
    super.key,
  });

  final AgentArtifact artifact;
  final VoidCallback? onApprove;
  final VoidCallback? onReject;
  final ValueChanged<String>? onAnswer;
  final ValueChanged<AgentArtifact>? onOpenMedia;
  final bool busy;

  @override
  Widget build(BuildContext context) {
    switch (artifact.kind) {
      case ArtifactKind.videoPlayer:
        return NoboMediaTile(
          source: artifact.url,
          isVideo: true,
          durationSeconds: artifact.durationSeconds,
          aspectRatio: 4 / 5,
          onTap: onOpenMedia == null ? null : () => onOpenMedia!(artifact),
          badge: artifact.title == null
              ? null
              : const NoboPill(label: 'Video', tone: NoboPillTone.brand, dense: true),
        );
      case ArtifactKind.imagePreview:
        return NoboMediaTile(
          source: artifact.url,
          aspectRatio: 1,
          onTap: onOpenMedia == null ? null : () => onOpenMedia!(artifact),
        );
      case ArtifactKind.actionConfirmation:
        return ApprovalCard(
          artifact: artifact,
          onApprove: onApprove,
          onReject: onReject,
          busy: busy,
        );
      case ArtifactKind.userInputPrompt:
        return QuestionCard(artifact: artifact, onAnswer: onAnswer);
      case ArtifactKind.whatsappPreview:
        return WhatsappPreviewCard(artifact: artifact);
      case ArtifactKind.progressTracker:
      case ArtifactKind.htmlSandbox:
      case ArtifactKind.unknown:
        final String text =
            artifact.bodyText ?? artifact.description ?? artifact.title ?? '';
        if (text.isEmpty) return const SizedBox.shrink();
        return Container(
          padding: const EdgeInsets.all(NoboSpace.md),
          decoration: BoxDecoration(
            color: context.nobo.surfaceSunken,
            borderRadius: NoboRadius.rSm,
          ),
          child: Text(
            text,
            style: NoboType.caption.copyWith(color: context.nobo.inkSecondary),
          ),
        );
    }
  }
}

// ---------------------------------------------------------------------------
// Markdown
// ---------------------------------------------------------------------------

/// Renders assistant prose as markdown, using the syntax subset the web
/// transcript renders (`components/agent/AgentMarkdown.tsx` — react-markdown
/// with `remark-gfm`).
///
/// Blocks: paragraphs, ATX headings, fenced code (a language banner plus a copy
/// affordance), bullet / ordered / task lists, blockquotes, horizontal rules and
/// GFM tables. Inline: `**bold**`, `*italic*`, `~~struck~~`, `` `code` ``,
/// `[links](https://…)`, `<autolinks>` and bare URLs. A tapped link leaves the
/// app through `url_launcher`, exactly as the web app's `target="_blank"`
/// anchors do.
Widget agentMarkdown(BuildContext context, String source) =>
    AgentMarkdown(source);

/// The markdown widget itself.
///
/// Blocks are parsed once per source string: while a reply streams, this widget
/// rebuilds on every token but only re-parses when the text actually changed —
/// the same memoisation `AgentMarkdown.tsx` relies on to keep the transcript
/// from re-parsing itself on every frame.
class AgentMarkdown extends StatefulWidget {
  const AgentMarkdown(this.source, {this.onOpenLink, super.key});

  final String source;

  /// Overrides opening a link externally, for callers that want to hand it to an
  /// in-app viewer instead.
  final ValueChanged<Uri>? onOpenLink;

  @override
  State<AgentMarkdown> createState() => _AgentMarkdownState();
}

class _AgentMarkdownState extends State<AgentMarkdown> {
  final List<TapGestureRecognizer> _taps = <TapGestureRecognizer>[];
  List<_MdBlock> _blocks = const <_MdBlock>[];

  @override
  void initState() {
    super.initState();
    _blocks = _MdParser.parse(widget.source);
  }

  @override
  void didUpdateWidget(AgentMarkdown oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.source != widget.source) {
      _blocks = _MdParser.parse(widget.source);
    }
  }

  @override
  void dispose() {
    _disposeTaps();
    super.dispose();
  }

  void _disposeTaps() {
    for (final TapGestureRecognizer tap in _taps) {
      tap.dispose();
    }
    _taps.clear();
  }

  @override
  Widget build(BuildContext context) {
    if (widget.source.trim().isEmpty) return const SizedBox.shrink();

    // Every build makes fresh spans, and with them fresh recognisers; the ones
    // from the previous frame are released here rather than left to leak.
    _disposeTaps();

    final Color ink = context.nobo.ink;
    final List<Widget> children = <Widget>[];
    for (int i = 0; i < _blocks.length; i++) {
      final _MdBlock block = _blocks[i];
      final Widget child = _block(block, ink);
      children.add(
        i == 0
            ? child
            : Padding(
                padding: EdgeInsets.only(
                  top: block is _MdHeading ? NoboSpace.md : NoboSpace.sm,
                ),
                child: child,
              ),
      );
    }
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: children,
    );
  }

  // ---- blocks -------------------------------------------------------------

  Widget _block(_MdBlock block, Color tint) {
    final NoboColors c = context.nobo;
    return switch (block) {
      _MdParagraph(:final String text) => Text.rich(
        TextSpan(children: _spans(text, _body(tint), c, 0)),
      ),
      _MdHeading(:final int level, :final String text) => Text.rich(
        TextSpan(children: _spans(text, _heading(level, tint), c, 0)),
      ),
      _MdCode(:final String? language, :final String code) => _MdCodeBlock(
        language: language,
        code: code,
      ),
      _MdQuote(:final List<_MdBlock> blocks) => Container(
        padding: const EdgeInsets.only(
          left: NoboSpace.md,
          top: NoboSpace.xxs,
          bottom: NoboSpace.xxs,
        ),
        decoration: BoxDecoration(
          border: Border(left: BorderSide(color: c.borderStrong, width: 2)),
        ),
        child: _column(blocks, c.inkSecondary),
      ),
      _MdList(:final List<_MdItem> items, :final bool ordered, :final int start) =>
        _list(items, ordered, start, tint),
      _MdTable(:final List<String> header, :final List<List<String>> rows) =>
        _table(header, rows, c),
      _MdRule() => SizedBox(
        width: double.infinity,
        height: 1,
        child: ColoredBox(color: c.border),
      ),
    };
  }

  Widget _column(List<_MdBlock> blocks, Color tint) {
    final List<Widget> children = <Widget>[];
    for (int i = 0; i < blocks.length; i++) {
      final _MdBlock block = blocks[i];
      final Widget child = _block(block, tint);
      children.add(
        i == 0
            ? child
            : Padding(
                padding: EdgeInsets.only(
                  top: block is _MdHeading ? NoboSpace.sm : 6,
                ),
                child: child,
              ),
      );
    }
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: children,
    );
  }

  TextStyle _body(Color tint) =>
      NoboType.body.copyWith(color: tint, height: 1.5);

  /// The ramp has no five heading steps, so each level takes the next size down
  /// from the one above rather than inventing sizes between them.
  TextStyle _heading(int level, Color tint) {
    return switch (level) {
      1 => NoboType.title.copyWith(color: tint),
      2 => NoboType.headline.copyWith(color: tint),
      3 => NoboType.subtitle.copyWith(color: tint),
      _ => NoboType.bodyStrong.copyWith(color: tint),
    };
  }

  Widget _list(List<_MdItem> items, bool ordered, int start, Color tint) {
    final NoboColors c = context.nobo;
    final TextStyle body = _body(tint);

    final List<Widget> rows = <Widget>[];
    for (int i = 0; i < items.length; i++) {
      final _MdItem item = items[i];
      final Widget marker = switch (item.checked) {
        null => SizedBox(
          width: ordered ? null : 12,
          child: Text(ordered ? '${start + i}.' : '•', style: body),
        ),
        final bool done => Icon(
          done ? Icons.check_box_rounded : Icons.check_box_outline_blank_rounded,
          size: 13,
          color: done ? c.primary : c.inkTertiary,
        ),
      };

      rows.add(
        Padding(
          padding: EdgeInsets.only(top: i == 0 ? 0 : 3),
          child: Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Padding(
                padding: const EdgeInsets.only(right: 6),
                child: marker,
              ),
              Expanded(child: _column(item.blocks, tint)),
            ],
          ),
        ),
      );
    }
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: rows);
  }

  Widget _table(List<String> header, List<List<String>> rows, NoboColors c) {
    final TextStyle head = NoboType.label.copyWith(color: c.ink);
    final TextStyle cell = NoboType.body.copyWith(
      color: c.inkSecondary,
      height: 1.4,
    );
    final int columns = header.length;
    // A markdown table may leave trailing cells out; Table demands every row be
    // the same length, so short rows are padded rather than allowed to throw.
    List<String> fit(List<String> cells) => <String>[
      for (int i = 0; i < columns; i++) i < cells.length ? cells[i] : '',
    ];

    return Container(
      clipBehavior: Clip.antiAlias,
      decoration: BoxDecoration(
        border: Border.all(color: c.border),
        borderRadius: NoboRadius.rMd,
      ),
      child: SingleChildScrollView(
        scrollDirection: Axis.horizontal,
        child: Table(
          defaultColumnWidth: const IntrinsicColumnWidth(),
          border: TableBorder(
            horizontalInside: BorderSide(color: c.hairline),
          ),
          children: <TableRow>[
            TableRow(
              decoration: BoxDecoration(color: c.surfaceSunken),
              children: <Widget>[
                for (final String value in fit(header))
                  _cell(_spans(value, head, c, 0), head),
              ],
            ),
            for (final List<String> row in rows)
              TableRow(
                children: <Widget>[
                  for (final String value in fit(row))
                    _cell(_spans(value, cell, c, 0), cell),
                ],
              ),
          ],
        ),
      ),
    );
  }

  Widget _cell(List<InlineSpan> spans, TextStyle style) {
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
      child: Text.rich(TextSpan(style: style, children: spans)),
    );
  }

  // ---- inline -------------------------------------------------------------

  List<InlineSpan> _spans(String src, TextStyle style, NoboColors c, int depth) {
    final List<InlineSpan> out = <InlineSpan>[];
    final StringBuffer plain = StringBuffer();

    void flush() {
      if (plain.isEmpty) return;
      out.add(TextSpan(text: plain.toString(), style: style));
      plain.clear();
    }

    int i = 0;
    while (i < src.length) {
      final String ch = src[i];

      // A backslash escapes the punctuation after it: `\*` is a literal star.
      if (ch == '\\' &&
          i + 1 < src.length &&
          _MdParser.escapable(src[i + 1])) {
        plain.write(src[i + 1]);
        i += 2;
        continue;
      }

      if (ch == '`') {
        final int run = _runLength(src, i, '`');
        final String fence = '`' * run;
        final int close = src.indexOf(fence, i + run);
        if (close > i + run) {
          flush();
          out.add(
            TextSpan(text: src.substring(i + run, close), style: _mono(style, c)),
          );
          i = close + run;
          continue;
        }
        plain.write(fence);
        i += run;
        continue;
      }

      // ![alt](src) — an image is rendered as its alt text, as a link.
      if (ch == '!' && i + 1 < src.length && src[i + 1] == '[') {
        final _MdLink? ref = _MdParser.linkAt(src, i + 1);
        if (ref != null) {
          flush();
          out.add(_link(ref.label.isEmpty ? ref.target : ref.label, ref.target, style, c));
          i = ref.end;
          continue;
        }
      }

      if (ch == '[') {
        final _MdLink? ref = _MdParser.linkAt(src, i);
        if (ref != null) {
          flush();
          out.add(_link(ref.label.isEmpty ? ref.target : ref.label, ref.target, style, c));
          i = ref.end;
          continue;
        }
      }

      if (ch == '<') {
        final int close = src.indexOf('>', i + 1);
        if (close > i + 1) {
          final String inner = src.substring(i + 1, close);
          if (_MdParser.isUrl(inner) || _MdParser.isEmail(inner)) {
            flush();
            out.add(_link(inner, inner, style, c));
            i = close + 1;
            continue;
          }
        }
      }

      // GFM autolink literals — a bare URL in prose is a link.
      if (_MdParser.urlStart(src, i)) {
        int end = i;
        while (end < src.length && !_MdParser.urlStop(src[end])) {
          end++;
        }
        while (end > i && ',.;:!?\'")]}'.contains(src[end - 1])) {
          end--;
        }
        if (end > i) {
          final String raw = src.substring(i, end);
          flush();
          out.add(
            _link(raw, raw.startsWith('www.') ? 'https://$raw' : raw, style, c),
          );
          i = end;
          continue;
        }
      }

      if (depth < 4 && src.startsWith('~~', i)) {
        final int close = _closer(src, i + 2, '~~');
        if (close != -1) {
          flush();
          out.addAll(
            _spans(
              src.substring(i + 2, close),
              style.copyWith(decoration: TextDecoration.lineThrough),
              c,
              depth + 1,
            ),
          );
          i = close + 2;
          continue;
        }
      }

      if (depth < 4 && (src.startsWith('**', i) || src.startsWith('__', i))) {
        final String delim = src.substring(i, i + 2);
        final bool intraword = delim == '__' && i > 0 && _MdParser.isWord(src[i - 1]);
        if (!intraword) {
          final int close = _closer(src, i + 2, delim);
          if (close != -1) {
            flush();
            out.addAll(
              _spans(src.substring(i + 2, close), _bold(style), c, depth + 1),
            );
            i = close + 2;
            continue;
          }
        }
      }

      if (depth < 4 && (ch == '*' || ch == '_')) {
        final bool intraword = ch == '_' && i > 0 && _MdParser.isWord(src[i - 1]);
        if (!intraword) {
          final int close = _closer(src, i + 1, ch);
          if (close != -1) {
            flush();
            out.addAll(
              _spans(
                src.substring(i + 1, close),
                style.copyWith(fontStyle: FontStyle.italic),
                c,
                depth + 1,
              ),
            );
            i = close + 1;
            continue;
          }
        }
      }

      plain.write(ch);
      i++;
    }

    flush();
    return out;
  }

  InlineSpan _link(String label, String target, TextStyle style, NoboColors c) {
    final Uri? uri = _uri(target);
    if (uri == null) return TextSpan(text: label, style: style);

    final TapGestureRecognizer tap = TapGestureRecognizer();
    tap.onTap = () => unawaited(_open(uri));
    _taps.add(tap);
    return TextSpan(
      text: label,
      style: style.copyWith(
        color: c.primary,
        decoration: TextDecoration.underline,
        decorationColor: c.primary,
      ),
      recognizer: tap,
    );
  }

  Uri? _uri(String raw) {
    final String trimmed = raw.trim();
    if (trimmed.isEmpty) return null;
    final Uri? direct = Uri.tryParse(trimmed);
    if (direct == null) return null;
    if (direct.hasScheme) return direct;
    if (!trimmed.contains('/') && trimmed.contains('@')) {
      return Uri.tryParse('mailto:$trimmed');
    }
    return Uri.tryParse('https://$trimmed');
  }

  Future<void> _open(Uri uri) async {
    final ValueChanged<Uri>? handler = widget.onOpenLink;
    if (handler != null) {
      handler(uri);
      return;
    }
    try {
      await launchUrl(uri, mode: LaunchMode.externalApplication);
    } catch (e) {
      debugPrint('agent markdown link could not be opened: $e');
    }
  }

  TextStyle _bold(TextStyle style) => style.copyWith(
    fontWeight: FontWeight.w600,
    fontVariations: const <FontVariation>[FontVariation('wght', 600)],
  );

  TextStyle _mono(TextStyle style, NoboColors c) => style.copyWith(
    fontFamily: 'monospace',
    letterSpacing: 0,
    backgroundColor: c.surfaceSunken,
  );

  /// The closing delimiter for an emphasis run, or -1 when the opener is a
  /// literal — never matches empty content, a run ending in a space, or (for
  /// `_`) a run inside a word such as `snake_case`.
  int _closer(String src, int from, String delim) {
    int i = src.indexOf(delim, from);
    while (i != -1) {
      final bool content = i > from && src[i - 1] != ' ';
      final bool freeEnd = delim != '_' ||
          i + delim.length >= src.length ||
          !_MdParser.isWord(src[i + delim.length]);
      if (content && freeEnd) return i;
      i = src.indexOf(delim, i + 1);
    }
    return -1;
  }

  int _runLength(String src, int start, String ch) {
    int end = start;
    while (end < src.length && src[end] == ch) {
      end++;
    }
    return end - start;
  }
}

/// A fenced code block: a banner naming the language, a copy affordance and the
/// code itself on a monospace face.
class _MdCodeBlock extends StatefulWidget {
  const _MdCodeBlock({required this.code, this.language});

  final String code;
  final String? language;

  @override
  State<_MdCodeBlock> createState() => _MdCodeBlockState();
}

class _MdCodeBlockState extends State<_MdCodeBlock> {
  bool _copied = false;
  Timer? _reset;

  @override
  void dispose() {
    _reset?.cancel();
    super.dispose();
  }

  Future<void> _copy() async {
    await Clipboard.setData(ClipboardData(text: widget.code));
    if (!mounted) return;
    setState(() => _copied = true);
    _reset?.cancel();
    _reset = Timer(const Duration(milliseconds: 1200), () {
      if (mounted) setState(() => _copied = false);
    });
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final TextStyle mono = NoboType.body.copyWith(
      color: c.ink,
      fontFamily: 'monospace',
      letterSpacing: 0,
      height: 1.45,
    );

    return Container(
      clipBehavior: Clip.antiAlias,
      decoration: BoxDecoration(
        color: c.surfaceSunken,
        border: Border.all(color: c.border),
        borderRadius: NoboRadius.rMd,
      ),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: <Widget>[
          Container(
            padding: const EdgeInsets.only(left: 10, right: 4),
            decoration: BoxDecoration(
              color: c.surface,
              border: Border(bottom: BorderSide(color: c.border)),
            ),
            child: Row(
              children: <Widget>[
                Expanded(
                  child: Text(
                    (widget.language ?? 'code').toUpperCase(),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: NoboType.micro.copyWith(color: c.inkTertiary),
                  ),
                ),
                Tooltip(
                  message: 'Copy code',
                  child: InkWell(
                    onTap: () => unawaited(_copy()),
                    borderRadius: NoboRadius.rXs,
                    child: Padding(
                      padding: const EdgeInsets.symmetric(
                        horizontal: 6,
                        vertical: 5,
                      ),
                      child: Row(
                        mainAxisSize: MainAxisSize.min,
                        children: <Widget>[
                          Icon(
                            _copied ? Icons.check_rounded : Icons.copy_rounded,
                            size: 11,
                            color: _copied ? c.positive : c.inkTertiary,
                          ),
                          const SizedBox(width: 4),
                          Text(
                            _copied ? 'Copied' : 'Copy',
                            style: NoboType.caption.copyWith(
                              color: c.inkTertiary,
                            ),
                          ),
                        ],
                      ),
                    ),
                  ),
                ),
              ],
            ),
          ),
          SingleChildScrollView(
            scrollDirection: Axis.horizontal,
            padding: const EdgeInsets.all(NoboSpace.md),
            child: Text(widget.code, style: mono),
          ),
        ],
      ),
    );
  }
}

// ---- parsing ---------------------------------------------------------------

sealed class _MdBlock {
  const _MdBlock();
}

class _MdParagraph extends _MdBlock {
  const _MdParagraph(this.text);

  final String text;
}

class _MdHeading extends _MdBlock {
  const _MdHeading(this.level, this.text);

  final int level;
  final String text;
}

class _MdCode extends _MdBlock {
  const _MdCode(this.language, this.code);

  final String? language;
  final String code;
}

class _MdQuote extends _MdBlock {
  const _MdQuote(this.blocks);

  final List<_MdBlock> blocks;
}

class _MdList extends _MdBlock {
  const _MdList({
    required this.items,
    required this.ordered,
    required this.start,
  });

  final List<_MdItem> items;
  final bool ordered;
  final int start;
}

class _MdItem {
  const _MdItem({required this.blocks, this.checked});

  final List<_MdBlock> blocks;

  /// A GFM task list item's state, or null for an ordinary item.
  final bool? checked;
}

class _MdTable extends _MdBlock {
  const _MdTable({required this.header, required this.rows});

  final List<String> header;
  final List<List<String>> rows;
}

class _MdRule extends _MdBlock {
  const _MdRule();
}

class _MdLink {
  const _MdLink({required this.label, required this.target, required this.end});

  final String label;
  final String target;

  /// Index just past the closing `)`.
  final int end;
}

/// The line-based block parser: markdown's block structure first, inline spans
/// second.
abstract final class _MdParser {
  const _MdParser._();

  static final RegExp _fence = RegExp(r'^\s{0,3}(`{3,}|~{3,})\s*([^\s`]*)\s*$');
  static final RegExp _atx = RegExp(r'^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$');
  static final RegExp _rule = RegExp(r'^\s{0,3}([-*_])(?:\s*\1){2,}\s*$');
  static final RegExp _quote = RegExp(r'^\s{0,3}>\s?(.*)$');
  static final RegExp _bullet = RegExp(r'^(\s*)[-*+]\s+(.*)$');
  static final RegExp _ordered = RegExp(r'^(\s*)(\d{1,9})[.)]\s+(.*)$');
  static final RegExp _task = RegExp(r'^\[([ xX])\]\s+(.*)$');
  static final RegExp _delimiterRow = RegExp(
    r'^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)*\|?\s*$',
  );
  static final RegExp _wordChar = RegExp('[A-Za-z0-9_]');
  static final RegExp _uri = RegExp(r'^[a-zA-Z][a-zA-Z0-9+.-]*://\S*$');
  static final RegExp _email = RegExp(r'^[^\s@]+@[^\s@]+\.[^\s@]+$');
  static final RegExp _escape = RegExp(r'[!-/:-@\[-`{-~]');

  static bool isWord(String ch) => _wordChar.hasMatch(ch);

  static bool escapable(String ch) => _escape.hasMatch(ch);

  static bool isUrl(String s) => _uri.hasMatch(s);

  static bool isEmail(String s) => _email.hasMatch(s);

  static bool urlStart(String src, int i) {
    if (i > 0 && isWord(src[i - 1])) return false;
    return src.startsWith('http://', i) ||
        src.startsWith('https://', i) ||
        src.startsWith('www.', i);
  }

  static bool urlStop(String ch) => ' \t\n<>"\''.contains(ch);

  /// `[label](target)` starting at [start] (which must be the `[`), or null.
  static _MdLink? linkAt(String src, int start) {
    if (start >= src.length || src[start] != '[') return null;

    int depth = 0;
    int close = -1;
    for (int i = start; i < src.length; i++) {
      final String ch = src[i];
      if (ch == '[') {
        depth++;
      } else if (ch == ']') {
        depth--;
        if (depth == 0) {
          close = i;
          break;
        }
      }
    }
    if (close == -1) return null;
    if (close + 1 >= src.length || src[close + 1] != '(') return null;

    final int paren = src.indexOf(')', close + 2);
    if (paren == -1) return null;

    final String label = src.substring(start + 1, close);
    final String target = _target(src.substring(close + 2, paren));
    if (target.isEmpty) return null;
    return _MdLink(label: label, target: target, end: paren + 1);
  }

  /// Strips the optional `"title"` a link target may carry.
  static String _target(String raw) {
    final String trimmed = raw.trim();
    if (trimmed.startsWith('<') && trimmed.contains('>')) {
      return trimmed.substring(1, trimmed.indexOf('>'));
    }
    final int space = trimmed.indexOf(RegExp(r'\s'));
    return space == -1 ? trimmed : trimmed.substring(0, space);
  }

  static List<_MdBlock> parse(String source) {
    if (source.trim().isEmpty) return const <_MdBlock>[];
    return _blocks(_split(source));
  }

  static List<String> _split(String source) =>
      source.replaceAll('\r\n', '\n').replaceAll('\r', '\n').split('\n');

  static List<_MdBlock> _blocks(List<String> lines) {
    final List<_MdBlock> out = <_MdBlock>[];
    int i = 0;

    while (i < lines.length) {
      final String line = lines[i];
      if (line.trim().isEmpty) {
        i++;
        continue;
      }

      // Fenced code — an unterminated fence swallows the rest, which is what a
      // half-streamed code block needs.
      final RegExpMatch? fence = _fence.firstMatch(line);
      if (fence != null) {
        final String marker = fence.group(1)!;
        final String language = fence.group(2)!.trim();
        final List<String> body = <String>[];
        i++;
        while (i < lines.length && !_isFenceClose(lines[i], marker)) {
          body.add(lines[i]);
          i++;
        }
        if (i < lines.length) i++;
        out.add(_MdCode(language.isEmpty ? null : language, body.join('\n')));
        continue;
      }

      final RegExpMatch? heading = _atx.firstMatch(line);
      if (heading != null) {
        out.add(_MdHeading(heading.group(1)!.length, heading.group(2)!));
        i++;
        continue;
      }

      if (_rule.hasMatch(line)) {
        out.add(const _MdRule());
        i++;
        continue;
      }

      final RegExpMatch? quote = _quote.firstMatch(line);
      if (quote != null) {
        final List<String> body = <String>[];
        while (i < lines.length) {
          final RegExpMatch? inner = _quote.firstMatch(lines[i]);
          if (inner == null) break;
          body.add(inner.group(1)!);
          i++;
        }
        out.add(_MdQuote(_blocks(body)));
        continue;
      }

      if (_tableAt(lines, i)) {
        final List<String> header = _cells(lines[i]);
        i += 2;
        final List<List<String>> rows = <List<String>>[];
        while (i < lines.length &&
            lines[i].trim().isNotEmpty &&
            lines[i].contains('|')) {
          rows.add(_cells(lines[i]));
          i++;
        }
        out.add(_MdTable(header: header, rows: rows));
        continue;
      }

      final RegExpMatch? bullet = _bullet.firstMatch(line);
      final RegExpMatch? ordered = bullet == null ? _ordered.firstMatch(line) : null;
      if (bullet != null || ordered != null) {
        final bool isOrdered = bullet == null;
        final int start = isOrdered ? int.tryParse(ordered!.group(2)!) ?? 1 : 1;
        final (_MdList list, int next) = _list(
          lines,
          i,
          ordered: isOrdered,
          start: start,
        );
        out.add(list);
        i = next;
        continue;
      }

      // A paragraph: consecutive lines, stopping at a blank line or at anything
      // that starts another block.
      final List<String> para = <String>[line];
      i++;
      while (i < lines.length &&
          lines[i].trim().isNotEmpty &&
          !_startsBlock(lines, i)) {
        para.add(lines[i]);
        i++;
      }
      out.add(_MdParagraph(_join(para)));
    }

    return out;
  }

  /// Reads one list, returning it with the index just past its last line.
  static (_MdList, int) _list(
    List<String> lines,
    int from, {
    required bool ordered,
    required int start,
  }) {
    final List<_MdItem> items = <_MdItem>[];
    int i = from;

    while (i < lines.length) {
      final RegExpMatch? marker = ordered
          ? _ordered.firstMatch(lines[i])
          : _bullet.firstMatch(lines[i]);
      if (marker == null) break;

      final int indent = _indentOf(lines[i]);
      final String content = ordered ? marker.group(3)! : marker.group(2)!;
      final List<String> body = <String>[content];
      i++;

      // Continuation: blank lines and lines indented past the marker belong to
      // this item, and carry its nested blocks.
      while (i < lines.length) {
        final String next = lines[i];
        if (next.trim().isEmpty) {
          int j = i + 1;
          while (j < lines.length && lines[j].trim().isEmpty) {
            j++;
          }
          if (j < lines.length && _indentOf(lines[j]) > indent) {
            for (int k = i; k < j; k++) {
              body.add('');
            }
            i = j;
            continue;
          }
          break;
        }
        if (_indentOf(next) > indent) {
          body.add(_stripIndent(next, indent + 2));
          i++;
          continue;
        }
        break;
      }

      bool? checked;
      final RegExpMatch? task = _task.firstMatch(body.first);
      if (task != null) {
        checked = task.group(1)!.toLowerCase() == 'x';
        body[0] = task.group(2)!;
      }

      items.add(_MdItem(blocks: _blocks(body), checked: checked));
    }

    return (_MdList(items: items, ordered: ordered, start: start), i);
  }

  static bool _startsBlock(List<String> lines, int i) {
    final String line = lines[i];
    if (_fence.hasMatch(line) ||
        _atx.hasMatch(line) ||
        _rule.hasMatch(line) ||
        _quote.hasMatch(line) ||
        _bullet.hasMatch(line) ||
        _ordered.hasMatch(line)) {
      return true;
    }
    return _tableAt(lines, i);
  }

  static bool _tableAt(List<String> lines, int i) {
    if (i + 1 >= lines.length) return false;
    if (!lines[i].contains('|')) return false;
    if (!_delimiterRow.hasMatch(lines[i + 1])) return false;
    // The delimiter row must describe the same columns, or this is prose and a
    // horizontal rule rather than a table.
    return _cells(lines[i + 1]).length == _cells(lines[i]).length;
  }

  static bool _isFenceClose(String line, String marker) {
    final String trimmed = line.trim();
    if (trimmed.length < marker.length) return false;
    final int code = marker.codeUnitAt(0);
    for (int i = 0; i < trimmed.length; i++) {
      if (trimmed.codeUnitAt(i) != code) return false;
    }
    return true;
  }

  static List<String> _cells(String line) {
    String body = line.trim();
    if (body.startsWith('|')) body = body.substring(1);
    if (body.endsWith('|')) body = body.substring(0, body.length - 1);
    return body
        .split('|')
        .map((String cell) => cell.trim())
        .toList(growable: false);
  }

  static int _indentOf(String line) {
    int i = 0;
    while (i < line.length && (line[i] == ' ' || line[i] == '\t')) {
      i++;
    }
    return i;
  }

  static String _stripIndent(String line, int count) {
    int i = 0;
    while (i < line.length && i < count && (line[i] == ' ' || line[i] == '\t')) {
      i++;
    }
    return line.substring(i);
  }

  /// Joins a paragraph's lines: a soft break becomes a space, a hard break (two
  /// trailing spaces or a trailing backslash) becomes a real line break.
  static String _join(List<String> lines) {
    final StringBuffer buf = StringBuffer();
    for (int i = 0; i < lines.length; i++) {
      String line = lines[i];
      final bool hard = line.endsWith('  ') || line.endsWith(r'\');
      if (hard) {
        line = line.endsWith(r'\')
            ? line.substring(0, line.length - 1).trimRight()
            : line.trimRight();
      }
      buf.write(line.trim());
      if (i < lines.length - 1) buf.write(hard ? '\n' : ' ');
    }
    return buf.toString();
  }
}