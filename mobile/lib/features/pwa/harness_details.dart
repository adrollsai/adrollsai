import 'package:flutter/material.dart';

import '../../core/design/nobo_colors.dart';
import '../../core/design/nobo_metrics.dart';
import '../../core/design/nobo_type.dart';
import '../../core/ui/adaptive.dart';
import '../../data/models/agent.dart';

/// Which kind of trajectory item this is.
///
/// Mirrors the `HarnessItem` union in `lib/agent/harness/projection.ts`, with
/// the web app's snake-to-reader names: a user turn, an assistant reply, model
/// reasoning, a tool invocation, and a failure.
enum HarnessDetailKind { prompt, reply, tool, reasoning, error }

/// Lifecycle of a tool invocation, exactly the three the projection emits.
enum HarnessToolStatus { running, done, failed }

/// One item of a session's trajectory.
///
/// The web details column renders the projected `HarnessItem` objects directly;
/// a Flutter widget cannot carry an untyped union across a call boundary, so the
/// same information is passed as one small value type. [text] carries a prompt,
/// reply or reasoning step, [message] carries a failure, and [name] / [label] /
/// [status] describe a tool call.
@immutable
class HarnessDetailItem {
  const HarnessDetailItem({
    required this.kind,
    this.text,
    this.message,
    this.name,
    this.label,
    this.status = HarnessToolStatus.running,
  });

  const HarnessDetailItem.prompt(String text)
    : this(kind: HarnessDetailKind.prompt, text: text);

  const HarnessDetailItem.reply(String text)
    : this(kind: HarnessDetailKind.reply, text: text);

  const HarnessDetailItem.reasoning(String text)
    : this(kind: HarnessDetailKind.reasoning, text: text);

  const HarnessDetailItem.error(String message)
    : this(kind: HarnessDetailKind.error, message: message);

  /// A tool call. [label] overrides the human label; without it the shared
  /// [ToolLabels] map supplies one, so an owner never sees `sandbox_write_file`.
  const HarnessDetailItem.tool({
    required String name,
    HarnessToolStatus status = HarnessToolStatus.running,
    String? label,
  }) : this(
         kind: HarnessDetailKind.tool,
         name: name,
         status: status,
         label: label,
       );

  final HarnessDetailKind kind;
  final String? text;
  final String? message;
  final String? name;
  final String? label;
  final HarnessToolStatus status;

  /// The single line the sheet prints for this item.
  String get displayLabel {
    switch (kind) {
      case HarnessDetailKind.tool:
        final String explicit = (label ?? '').trim();
        if (explicit.isNotEmpty) return explicit;
        return ToolLabels.forTool((name ?? '').trim());
      case HarnessDetailKind.error:
        final String failure = (message ?? '').trim();
        return failure.isEmpty ? 'The run failed.' : failure;
      case HarnessDetailKind.prompt:
      case HarnessDetailKind.reply:
      case HarnessDetailKind.reasoning:
        return (text ?? '').trim();
    }
  }

  /// The trajectory is the run itself: prompts, reasoning, tool traffic and
  /// failures. Replies are omitted — they are what the transcript already shows.
  bool get isTrajectoryStep =>
      kind == HarnessDetailKind.prompt ||
      kind == HarnessDetailKind.reasoning ||
      kind == HarnessDetailKind.tool ||
      kind == HarnessDetailKind.error;
}

/// The run-details sheet — the native form of the web app's third AppFrame
/// column (`components/agent/HarnessDetails.tsx`).
///
/// A phone has no right-hand column, so the trajectory, the activity counts and
/// the step list become a sheet that opens over the transcript. Nothing is
/// fetched here: the items are already projected, which is what stops the sheet
/// from disagreeing with the transcript behind it.
Future<void> showHarnessDetails({
  required BuildContext context,
  required String title,
  required String status,
  String? workspaceId,
  required List<HarnessDetailItem> items,
  bool logBacked = false,
}) async {
  await showNoboSheet<void>(
    context: context,
    builder: (BuildContext ctx) => _HarnessDetailsSheet(
      title: title,
      status: status,
      workspaceId: workspaceId,
      items: items,
      logBacked: logBacked,
    ),
  );
}

class _HarnessDetailsSheet extends StatelessWidget {
  const _HarnessDetailsSheet({
    required this.title,
    required this.status,
    required this.workspaceId,
    required this.items,
    required this.logBacked,
  });

  final String title;
  final String status;
  final String? workspaceId;
  final List<HarnessDetailItem> items;
  final bool logBacked;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final List<HarnessDetailItem> steps = items
        .where((HarnessDetailItem i) => i.isTrajectoryStep)
        .toList(growable: false);

    return Column(
      mainAxisSize: MainAxisSize.min,
      children: <Widget>[
        NoboSheetHeader(
          title: 'Trajectory',
          onClose: () => Navigator.of(context).pop(),
        ),
        Flexible(
          child: CustomScrollView(
            slivers: <Widget>[
              SliverPadding(
                padding: const EdgeInsets.fromLTRB(
                  NoboSpace.gutter,
                  0,
                  NoboSpace.gutter,
                  NoboSpace.lg,
                ),
                sliver: SliverList.list(
                  children: <Widget>[
                    _sessionBlock(c),
                    const SizedBox(height: NoboSpace.lg),
                    _activityBlock(c),
                    const SizedBox(height: NoboSpace.lg),
                    Text(
                      'Steps'.toUpperCase(),
                      style: NoboType.micro.copyWith(
                        color: c.inkTertiary,
                        fontSize: 10.5,
                      ),
                    ),
                  ],
                ),
              ),
              if (steps.isEmpty)
                SliverPadding(
                  padding: const EdgeInsets.symmetric(
                    horizontal: NoboSpace.gutter,
                  ),
                  sliver: SliverToBoxAdapter(
                    child: Padding(
                      padding: const EdgeInsets.symmetric(
                        vertical: NoboSpace.sm,
                      ),
                      child: Text(
                        'Nothing has run in this session yet.',
                        style: NoboType.caption.copyWith(
                          color: c.inkTertiary,
                        ),
                      ),
                    ),
                  ),
                )
              else
                SliverPadding(
                  padding: const EdgeInsets.symmetric(
                    horizontal: NoboSpace.gutter,
                  ),
                  sliver: SliverList.builder(
                    itemCount: steps.length,
                    itemBuilder: (BuildContext ctx, int i) =>
                        _StepRow(item: steps[i]),
                  ),
                ),
              // Breathing room under the last step, and clear of the home bar.
              SliverToBoxAdapter(
                child: SizedBox(
                  height: NoboSpace.xl + MediaQuery.paddingOf(context).bottom,
                ),
              ),
            ],
          ),
        ),
      ],
    );
  }

  // ---- session ---------------------------------------------------------

  Widget _sessionBlock(NoboColors c) {
    final String? id = workspaceId;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Padding(
              padding: const EdgeInsets.only(top: 7),
              child: Semantics(
                label: 'Status: $status',
                child: Container(
                  width: 6,
                  height: 6,
                  decoration: BoxDecoration(
                    color: _statusColor(c, status),
                    shape: BoxShape.circle,
                  ),
                ),
              ),
            ),
            const SizedBox(width: NoboSpace.sm),
            Expanded(
              child: Text(
                title,
                maxLines: 2,
                overflow: TextOverflow.ellipsis,
                style: NoboType.subtitle.copyWith(color: c.ink),
              ),
            ),
          ],
        ),
        if (id != null && id.isNotEmpty) ...<Widget>[
          const SizedBox(height: NoboSpace.xs),
          Text(
            id,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: NoboType.numeric(
              NoboType.caption,
            ).copyWith(color: c.inkTertiary),
          ),
        ],
        const SizedBox(height: NoboSpace.xs),
        Text(
          logBacked ? 'Durable event log' : 'Session log unavailable',
          style: NoboType.caption.copyWith(color: c.inkTertiary),
        ),
      ],
    );
  }

  // ---- activity --------------------------------------------------------

  Widget _activityBlock(NoboColors c) {
    int prompts = 0;
    int replies = 0;
    int tools = 0;
    int reasoning = 0;
    int errors = 0;
    for (final HarnessDetailItem item in items) {
      switch (item.kind) {
        case HarnessDetailKind.prompt:
          prompts++;
        case HarnessDetailKind.reply:
          replies++;
        case HarnessDetailKind.tool:
          tools++;
        case HarnessDetailKind.reasoning:
          reasoning++;
        case HarnessDetailKind.error:
          errors++;
      }
    }

    final List<(String, int)> rows = <(String, int)>[
      ('Prompts', prompts),
      ('Replies', replies),
      ('Tool calls', tools),
      ('Reasoning steps', reasoning),
      if (errors > 0) ('Errors', errors),
    ];

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Text(
          'Activity'.toUpperCase(),
          style: NoboType.micro.copyWith(
            color: c.inkTertiary,
            fontSize: 10.5,
          ),
        ),
        const SizedBox(height: NoboSpace.sm),
        for (final (String label, int value) in rows)
          Padding(
            padding: const EdgeInsets.symmetric(vertical: 2),
            child: Row(
              children: <Widget>[
                Expanded(
                  child: Text(
                    label,
                    style: NoboType.caption.copyWith(color: c.inkTertiary),
                  ),
                ),
                Text(
                  '$value',
                  style: NoboType.numeric(
                    NoboType.label,
                  ).copyWith(color: c.inkSecondary),
                ),
              ],
            ),
          ),
      ],
    );
  }

  static Color _statusColor(NoboColors c, String status) =>
      switch (status.trim().toLowerCase()) {
        'running' => c.caution,
        'error' || 'failed' => c.danger,
        _ => c.positive,
      };
}

/// One trajectory row: a glyph, the item, and — for tool calls — its status.
class _StepRow extends StatelessWidget {
  const _StepRow({required this.item});

  final HarnessDetailItem item;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;

    final (IconData icon, Color tone, bool truncate) = switch (item.kind) {
      HarnessDetailKind.tool => (
        Icons.handyman_outlined,
        c.inkTertiary,
        true,
      ),
      HarnessDetailKind.prompt => (
        Icons.chat_bubble_outline_rounded,
        c.inkTertiary,
        true,
      ),
      HarnessDetailKind.reasoning => (
        Icons.psychology_outlined,
        c.inkTertiary,
        true,
      ),
      _ => (Icons.error_outline_rounded, c.danger, false),
    };

    final bool failed = item.kind == HarnessDetailKind.error;
    final Color textColor = failed
        ? c.danger
        : item.kind == HarnessDetailKind.reasoning
        ? c.inkTertiary
        : c.inkSecondary;

    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 4),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Padding(
            padding: const EdgeInsets.only(top: 2),
            child: Icon(icon, size: 13, color: tone),
          ),
          const SizedBox(width: NoboSpace.sm),
          Expanded(
            child: Text(
              item.displayLabel,
              maxLines: truncate ? 1 : 3,
              overflow: truncate ? TextOverflow.ellipsis : null,
              style: NoboType.caption.copyWith(color: textColor),
            ),
          ),
          if (item.kind == HarnessDetailKind.tool) ...<Widget>[
            const SizedBox(width: NoboSpace.sm),
            Text(
              item.status.name,
              style: NoboType.caption.copyWith(
                color: switch (item.status) {
                  HarnessToolStatus.failed => c.danger,
                  HarnessToolStatus.done => c.positive,
                  HarnessToolStatus.running => c.inkTertiary,
                },
              ),
            ),
          ],
        ],
      ),
    );
  }
}
