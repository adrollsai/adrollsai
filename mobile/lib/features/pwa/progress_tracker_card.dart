import 'package:flutter/material.dart';

import '../../core/design/nobo_colors.dart';
import '../../core/design/nobo_metrics.dart';
import '../../core/design/nobo_type.dart';
import '../../core/ui/feedback.dart';
import '../../core/ui/surfaces.dart';

/// What one step is doing.
///
/// The web card only knows the state of the *whole* job (`running`, `completed`,
/// `failed`, `paused`); a native step list also has to render the steps that
/// have not started, hence [pending].
enum ProgressStepState { pending, running, completed, failed }

/// One labelled step in a tracker.
@immutable
class ProgressStep {
  const ProgressStep({required this.label, this.state = ProgressStepState.pending});

  final String label;
  final ProgressStepState state;
}

/// A step/progress card for the transcript — the native port of
/// `components/agent/ProgressTrackerCard.tsx`.
///
/// Structure follows the web card exactly: a header row of status glyph +
/// title + `done / total` count, then the progress meter (`NoboProgressBar`),
/// then a hairline-separated block of small sunken tiles — the web app puts its
/// stat tiles there, and this puts the labelled steps, which is the same shape
/// carrying the information a step list actually has.
class ProgressTrackerCard extends StatelessWidget {
  const ProgressTrackerCard({
    required this.steps,
    this.activeIndex = 0,
    super.key,
  });

  final List<ProgressStep> steps;

  /// Which step is running now; clamped, so a card that outlives its data
  /// cannot throw.
  final int activeIndex;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final int total = steps.length;
    final int active = total == 0 ? 0 : activeIndex.clamp(0, total - 1);
    final int done = steps
        .where((ProgressStep s) => s.state == ProgressStepState.completed)
        .length;
    final ProgressStepState activeState = total == 0
        ? ProgressStepState.pending
        : steps[active].state;
    final String title = total == 0 ? 'Nothing queued yet' : steps[active].label;

    return NoboCard(
      radius: NoboRadius.md,
      color: c.surfaceRaised,
      padding: const EdgeInsets.all(NoboSpace.base),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Icon(
                _iconFor(activeState),
                size: 16,
                color: _colorFor(c, activeState),
              ),
              const SizedBox(width: NoboSpace.sm),
              Expanded(
                child: Text(
                  title,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: NoboType.bodyStrong.copyWith(color: c.ink),
                ),
              ),
              const SizedBox(width: NoboSpace.sm),
              Text(
                '$done / $total',
                style: NoboType.numeric(
                  NoboType.caption,
                ).copyWith(color: c.inkTertiary),
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.sm),
          NoboProgressBar(value: total == 0 ? 0 : done / total, height: 8),
          const SizedBox(height: NoboSpace.md),
          if (steps.isEmpty)
            Text(
              'No steps yet — this job has not started.',
              style: NoboType.caption.copyWith(color: c.inkTertiary),
            )
          else ...<Widget>[
            const NoboDivider(vertical: 0),
            const SizedBox(height: NoboSpace.md),
            for (int i = 0; i < steps.length; i++) ...<Widget>[
              if (i > 0) const SizedBox(height: NoboSpace.xs),
              _StepRow(step: steps[i], current: i == active),
            ],
          ],
        ],
      ),
    );
  }

  static IconData _iconFor(ProgressStepState state) => switch (state) {
    ProgressStepState.running => Icons.autorenew_rounded,
    ProgressStepState.completed => Icons.check_circle_rounded,
    ProgressStepState.failed => Icons.error_outline_rounded,
    ProgressStepState.pending => Icons.play_circle_outline_rounded,
  };

  static Color _colorFor(NoboColors c, ProgressStepState state) =>
      switch (state) {
        ProgressStepState.running => c.accent,
        ProgressStepState.completed => c.positive,
        ProgressStepState.failed => c.danger,
        ProgressStepState.pending => c.inkTertiary,
      };

  static String _stateLabel(ProgressStepState state) => switch (state) {
    ProgressStepState.running => 'running',
    ProgressStepState.completed => 'done',
    ProgressStepState.failed => 'failed',
    ProgressStepState.pending => 'queued',
  };
}

class _StepRow extends StatelessWidget {
  const _StepRow({required this.step, required this.current});

  final ProgressStep step;
  final bool current;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final Color tone = ProgressTrackerCard._colorFor(c, step.state);

    return Semantics(
      label: '${step.label} — ${ProgressTrackerCard._stateLabel(step.state)}',
      child: Container(
        padding: const EdgeInsets.symmetric(
          horizontal: NoboSpace.sm,
          vertical: 7,
        ),
        decoration: BoxDecoration(
          color: c.surfaceSunken,
          borderRadius: NoboRadius.rSm,
        ),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Padding(
              padding: const EdgeInsets.only(top: 1),
              child: Icon(
                ProgressTrackerCard._iconFor(step.state),
                size: 14,
                color: tone,
              ),
            ),
            const SizedBox(width: NoboSpace.sm),
            Expanded(
              child: Text(
                step.label,
                maxLines: 2,
                overflow: TextOverflow.ellipsis,
                style: NoboType.label.copyWith(
                  color: current || step.state == ProgressStepState.completed
                      ? c.ink
                      : c.inkSecondary,
                ),
              ),
            ),
            const SizedBox(width: NoboSpace.sm),
            Text(
              ProgressTrackerCard._stateLabel(step.state),
              style: NoboType.caption.copyWith(
                color: step.state == ProgressStepState.pending
                    ? c.inkTertiary
                    : tone,
              ),
            ),
          ],
        ),
      ),
    );
  }
}
