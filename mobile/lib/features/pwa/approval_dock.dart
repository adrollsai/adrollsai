import 'dart:async';

import 'package:flutter/material.dart';

import '../../core/design/nobo_colors.dart';
import '../../core/design/nobo_metrics.dart';
import '../../core/design/nobo_type.dart';
import '../../core/ui/controls.dart';
import '../../data/models/agent.dart';

/// Ported from the web app's `components/agent/ApprovalDock.tsx` and
/// `components/agent/ActionConfirmationCard.tsx`.
///
/// An approval is the one thing in this product that is *blocking*: the agent has
/// stopped and will not continue until a human decides. The web renders that
/// decision twice on purpose — a bar docked above the composer, where the eye
/// already is, and the transcript card, which is the record of what was asked and
/// what was decided. Both are ported here, in one file, because they describe the
/// same approval and must agree about it.
///
/// Both widgets are presentational: they take [onApprove] / [onReject] callbacks
/// and report a decision. Fetching, resuming the job and recording the decision
/// live in the caller, so there is exactly one place that knows how an approval is
/// submitted.

/// Where an approval stands.
///
/// `AgentArtifact` carries the raw backend string in `status`; this is the parsed,
/// exhaustive form the widgets switch on.
enum ApprovalStatus {
  pending,
  approved,
  rejected;

  /// Anything unrecognised — including a missing status — is an outstanding
  /// decision, which is the only safe reading: settling it in the UI would hide a
  /// gate that is still closed.
  static ApprovalStatus parse(String? raw) {
    switch ((raw ?? '').trim().toLowerCase()) {
      case 'approved':
        return ApprovalStatus.approved;
      case 'rejected':
      case 'cancelled':
      case 'canceled':
        return ApprovalStatus.rejected;
      default:
        return ApprovalStatus.pending;
    }
  }

  bool get isPending => this == ApprovalStatus.pending;
}

/// One line of "what it would actually do": which template, which number, how
/// much. An owner cannot honestly approve an action whose specifics are hidden.
@immutable
class ApprovalDetail {
  const ApprovalDetail({required this.label, required this.value});

  final String label;
  final String value;
}

/// Everything the dock needs to ask for a decision.
///
/// `PendingApproval` on the web; built here from the app's existing
/// [AgentArtifact] so a pending row in the transcript can be docked without a
/// second model to keep in step.
@immutable
class PendingApproval {
  const PendingApproval({
    required this.actionId,
    required this.actionType,
    required this.title,
    this.why,
    this.details = const <ApprovalDetail>[],
  });

  /// Reads a transcript artifact as an approval. Returns null for anything that
  /// is not an `action_confirmation`, so callers can pass any artifact.
  static PendingApproval? fromArtifact(AgentArtifact artifact) {
    if (artifact.kind != ArtifactKind.actionConfirmation) return null;
    return PendingApproval(
      actionId: (artifact.actionId ?? '').trim(),
      actionType: (artifact.actionType ?? '').trim(),
      title: _nonEmpty(artifact.title) ??
          _nonEmpty(artifact.description) ??
          'An action needs your approval',
      why: _nonEmpty(artifact.title) == null
          ? null
          : _nonEmpty(artifact.description),
      details: approvalDetails(artifact),
    );
  }

  final String actionId;
  final String actionType;
  final String title;

  /// The agent's own explanation, when it differs from [title].
  final String? why;

  final List<ApprovalDetail> details;
}

/// Plain words for the action type, because `ad_spend` is our word, not the
/// owner's. Mirrors the web's `describeType`.
String describeApprovalType(String actionType) {
  switch (actionType.trim()) {
    case 'ad_spend':
      return 'spends real ad budget';
    case 'whatsapp_broadcast':
      return 'messages real customers';
    case 'bulk_call':
      return 'phones real customers';
    case 'create_asset':
      return 'spends credits';
    case 'delete_data':
      return 'deletes data';
    default:
      return 'needs your approval';
  }
}

/// The specifics an approval carries, as readable rows.
///
/// The web prefers a curated `spec`, then the staged tool arguments in `payload`.
/// [AgentArtifact] carries neither, so this reports the fields it does hold —
/// the action type and the quoted cost — and returns an empty list rather than
/// inventing rows when there are none.
List<ApprovalDetail> approvalDetails(AgentArtifact artifact) {
  final List<ApprovalDetail> rows = <ApprovalDetail>[];
  final String? type = _nonEmpty(artifact.actionType);
  if (type != null) {
    rows.add(ApprovalDetail(label: 'Action', value: _humanise(type)));
  }
  final String? cost = _nonEmpty(artifact.estimatedCost);
  if (cost != null) {
    rows.add(ApprovalDetail(label: 'Cost', value: cost));
  }
  return rows;
}

/// The bar that sits directly above the composer and lists what is holding the
/// agent up.
///
/// It scrolls away with nothing, which is the point: rendering an approval only as
/// a transcript card means the owner has to hunt for the reason a stalled agent is
/// stalled.
class ApprovalDock extends StatefulWidget {
  const ApprovalDock({
    required this.approval,
    this.onApprove,
    this.onReject,
    this.disabled = false,
    super.key,
  });

  final PendingApproval approval;

  /// Called when the owner approves. The caller submits the decision and resumes
  /// the job; the dock only shows the pending state while it runs.
  final Future<void> Function()? onApprove;

  /// Called when the owner declines.
  final Future<void> Function()? onReject;

  /// Set while another approval is being submitted, so one decision cannot be
  /// sent twice.
  final bool disabled;

  @override
  State<ApprovalDock> createState() => _ApprovalDockState();
}

enum _Busy { none, approve, reject }

class _ApprovalDockState extends State<ApprovalDock> {
  _Busy _busy = _Busy.none;

  Future<void> _decide(_Busy which) async {
    if (_busy != _Busy.none || widget.disabled) return;
    final Future<void> Function()? run = which == _Busy.approve
        ? widget.onApprove
        : widget.onReject;
    if (run == null) return;
    setState(() => _busy = which);
    try {
      await run();
    } finally {
      if (mounted) setState(() => _busy = _Busy.none);
    }
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final PendingApproval approval = widget.approval;
    final bool blocked = widget.disabled || _busy != _Busy.none;
    final String title = approval.title.trim().isEmpty
        ? 'An action needs your approval'
        : approval.title;
    final String? why = approval.why;

    return Container(
      padding: const EdgeInsets.symmetric(
        horizontal: NoboSpace.md,
        vertical: NoboSpace.md,
      ),
      decoration: BoxDecoration(
        color: c.cautionWash,
        borderRadius: NoboRadius.rMd,
        border: Border.all(color: c.caution.withValues(alpha: 0.32)),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Padding(
                padding: const EdgeInsets.only(top: 1),
                child: Icon(Icons.verified_user_outlined, size: 15, color: c.caution),
              ),
              const SizedBox(width: NoboSpace.sm),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Text(
                      'Waiting on you — this '
                      '${describeApprovalType(approval.actionType)}.',
                      style: NoboType.caption.copyWith(
                        fontSize: 11.5,
                        color: c.inkSecondary,
                      ),
                    ),
                    const SizedBox(height: 2),
                    Text(
                      title,
                      style: NoboType.bodyStrong.copyWith(
                        fontSize: 12.5,
                        color: c.ink,
                      ),
                    ),
                    if (why != null && why.trim().isNotEmpty &&
                        why.trim() != title) ...<Widget>[
                      const SizedBox(height: 2),
                      Text(
                        why.trim(),
                        style: NoboType.caption.copyWith(
                          fontSize: 11,
                          color: c.inkTertiary,
                        ),
                      ),
                    ],
                    if (approval.details.isNotEmpty) ...<Widget>[
                      const SizedBox(height: NoboSpace.sm),
                      for (final ApprovalDetail d in approval.details)
                        Padding(
                          padding: const EdgeInsets.only(bottom: 2),
                          child: Row(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: <Widget>[
                              SizedBox(
                                width: 84,
                                child: Text(
                                  d.label,
                                  style: NoboType.caption.copyWith(
                                    fontSize: 11,
                                    color: c.inkTertiary,
                                  ),
                                ),
                              ),
                              Expanded(
                                child: Text(
                                  d.value,
                                  style: NoboType.bodyStrong.copyWith(
                                    fontSize: 11,
                                    color: c.ink,
                                  ),
                                ),
                              ),
                            ],
                          ),
                        ),
                    ],
                  ],
                ),
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.md),
          Row(
            children: <Widget>[
              Expanded(
                child: NoboButton(
                  label: _busy == _Busy.approve
                      ? 'Approving…'
                      : 'Approve & execute',
                  onPressed: blocked || widget.onApprove == null
                      ? null
                      : () => unawaited(_decide(_Busy.approve)),
                  loading: _busy == _Busy.approve,
                  size: NoboButtonSize.small,
                  icon: Icons.check_rounded,
                  expand: true,
                ),
              ),
              const SizedBox(width: NoboSpace.sm),
              Expanded(
                child: NoboButton(
                  label: _busy == _Busy.reject ? 'Rejecting…' : 'Cancel',
                  onPressed: blocked || widget.onReject == null
                      ? null
                      : () => unawaited(_decide(_Busy.reject)),
                  loading: _busy == _Busy.reject,
                  variant: NoboButtonVariant.outline,
                  size: NoboButtonSize.small,
                  icon: Icons.close_rounded,
                  expand: true,
                ),
              ),
            ],
          ),
        ],
      ),
    );
  }
}

/// The transcript's record of an approval: what was asked, with which specifics,
/// and what was decided.
///
/// Laid out like the harness's own question card — a quiet label and a collapse
/// chevron in the header, the question as the heaviest thing in the card, the
/// details as a numbered block, and the decisions anchored bottom-right with the
/// secondary one first. It has no dismiss “✕”: an approval cannot be dismissed,
/// because that would leave the gate closed with nothing on screen to say why the
/// agent had stopped. The chevron collapses it instead.
class ActionConfirmationCard extends StatefulWidget {
  const ActionConfirmationCard({
    required this.artifact,
    this.onApprove,
    this.onReject,
    this.hideDecisionButtons = false,
    this.status,
    super.key,
  });

  final AgentArtifact artifact;

  /// Called when the owner approves. Null renders the buttons disabled rather
  /// than hiding them, so the card still shows what is waiting.
  final Future<void> Function()? onApprove;

  final Future<void> Function()? onReject;

  /// True when another surface (the [ApprovalDock] above the composer) already
  /// owns this decision. The card then renders as the record and points at the
  /// bar, instead of offering a second pair of the same buttons — two controls
  /// that both submit a decision is a double-submit waiting to happen.
  final bool hideDecisionButtons;

  /// A decision known to the caller (from `agent_events`), so a card rebuilt from
  /// the transcript renders as decided instead of inviting a second press.
  /// Defaults to the artifact's own `status`.
  final ApprovalStatus? status;

  @override
  State<ActionConfirmationCard> createState() =>
      _ActionConfirmationCardState();
}

class _ActionConfirmationCardState extends State<ActionConfirmationCard> {
  late ApprovalStatus _status;
  _Busy _busy = _Busy.none;
  bool _collapsed = false;

  @override
  void initState() {
    super.initState();
    _status = widget.status ?? ApprovalStatus.parse(widget.artifact.status);
  }

  @override
  void didUpdateWidget(ActionConfirmationCard oldWidget) {
    super.didUpdateWidget(oldWidget);
    final ApprovalStatus? incoming = widget.status;
    if (incoming != null && incoming != _status) {
      _status = incoming;
    } else if (oldWidget.artifact.status != widget.artifact.status) {
      _status = ApprovalStatus.parse(widget.artifact.status);
    }
  }

  Future<void> _decide(_Busy which) async {
    if (_busy != _Busy.none || !_status.isPending) return;
    final Future<void> Function()? run = which == _Busy.approve
        ? widget.onApprove
        : widget.onReject;
    if (run == null) return;
    setState(() => _busy = which);
    try {
      await run();
      // The caller owns the network call and reports the outcome by rebuilding
      // this card with a `status`; until then the card must not claim a decision
      // it did not see, so it stays pending.
    } finally {
      if (mounted) setState(() => _busy = _Busy.none);
    }
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final AgentArtifact artifact = widget.artifact;
    final bool waiting = _status.isPending;

    // The same three tones the web card uses for its shield chip.
    final (Color soft, Color edge) = switch (_status) {
      ApprovalStatus.approved => (c.positiveWash, c.positive),
      ApprovalStatus.rejected => (c.dangerWash, c.danger),
      ApprovalStatus.pending => (c.cautionWash, c.caution),
    };

    final List<ApprovalDetail> details = approvalDetails(artifact);
    final String title = _nonEmpty(artifact.title) ??
        _nonEmpty(artifact.description) ??
        'An action needs your approval';
    final String? description = _nonEmpty(artifact.title) == null
        ? null
        : _nonEmpty(artifact.description);
    final String? cost = _nonEmpty(artifact.estimatedCost);

    return Container(
      decoration: BoxDecoration(
        color: c.surface,
        borderRadius: NoboRadius.rMd,
        border: Border.all(color: c.border),
        boxShadow: waiting ? NoboElevation.low : NoboElevation.none,
      ),
      clipBehavior: Clip.antiAlias,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          // Header: what this is on the left, the collapse control on the right.
          Container(
            padding: const EdgeInsets.symmetric(
              horizontal: NoboSpace.md,
              vertical: NoboSpace.sm,
            ),
            decoration: BoxDecoration(
              border: _collapsed
                  ? null
                  : Border(bottom: BorderSide(color: c.hairline)),
            ),
            child: Row(
              children: <Widget>[
                Container(
                  width: 18,
                  height: 18,
                  alignment: Alignment.center,
                  decoration: BoxDecoration(color: soft, shape: BoxShape.circle),
                  child: Icon(Icons.gpp_maybe_outlined, size: 12, color: edge),
                ),
                const SizedBox(width: NoboSpace.sm),
                Expanded(
                  child: Text(
                    waiting
                        ? 'Needs your approval'
                        : _status == ApprovalStatus.approved
                            ? 'Approved'
                            : 'Cancelled',
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: NoboType.caption.copyWith(
                      fontSize: 11,
                      color: c.inkTertiary,
                    ),
                  ),
                ),
                if (waiting && cost != null) ...<Widget>[
                  NoboPill(
                    label: cost,
                    tone: NoboPillTone.credit,
                    icon: Icons.toll_outlined,
                    dense: true,
                  ),
                  const SizedBox(width: NoboSpace.xs),
                ],
                NoboIconButton(
                  icon: Icons.expand_more_rounded,
                  onPressed: () => setState(() => _collapsed = !_collapsed),
                  tooltip: _collapsed
                      ? 'Show the details of this approval'
                      : 'Hide the details of this approval',
                  size: 32,
                  color: c.inkTertiary,
                ),
              ],
            ),
          ),
          if (!_collapsed)
            Padding(
              padding: const EdgeInsets.all(NoboSpace.md),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Text(
                    title,
                    style: NoboType.bodyStrong.copyWith(
                      fontSize: 13.5,
                      color: c.ink,
                    ),
                  ),
                  if (description != null) ...<Widget>[
                    const SizedBox(height: 4),
                    Text(
                      description,
                      style: NoboType.caption.copyWith(
                        fontSize: 12,
                        height: 1.55,
                        color: c.inkTertiary,
                      ),
                    ),
                  ],
                  if (details.isNotEmpty) ...<Widget>[
                    const SizedBox(height: NoboSpace.md),
                    _DetailBlock(rows: details),
                  ],
                  const SizedBox(height: NoboSpace.md),
                  if (waiting)
                    _decisionRow(c)
                  else
                    _outcomeRow(c),
                ],
              ),
            ),
        ],
      ),
    );
  }

  Widget _decisionRow(NoboColors c) {
    if (widget.hideDecisionButtons) {
      return Text(
        'Waiting for your decision — use the approve bar above the message box.',
        style: NoboType.caption.copyWith(fontSize: 11, color: c.inkTertiary),
      );
    }
    final bool busy = _busy != _Busy.none;
    final bool canDecide = widget.onApprove != null || widget.onReject != null;
    return Container(
      padding: const EdgeInsets.only(top: NoboSpace.md),
      decoration: BoxDecoration(
        border: Border(top: BorderSide(color: c.hairline)),
      ),
      child: Row(
        mainAxisAlignment: MainAxisAlignment.end,
        children: <Widget>[
          Expanded(
            child: NoboButton(
              label: 'Cancel',
              onPressed: busy || widget.onReject == null
                  ? null
                  : () => unawaited(_decide(_Busy.reject)),
              loading: _busy == _Busy.reject,
              variant: NoboButtonVariant.ghost,
              size: NoboButtonSize.small,
              icon: Icons.close_rounded,
              expand: true,
            ),
          ),
          const SizedBox(width: NoboSpace.sm),
          Expanded(
            child: NoboButton(
              label: 'Approve & execute',
              onPressed: busy || !canDecide || widget.onApprove == null
                  ? null
                  : () => unawaited(_decide(_Busy.approve)),
              loading: _busy == _Busy.approve,
              size: NoboButtonSize.small,
              icon: Icons.check_rounded,
              expand: true,
            ),
          ),
        ],
      ),
    );
  }

  Widget _outcomeRow(NoboColors c) {
    final bool approved = _status == ApprovalStatus.approved;
    final Color tint = approved ? c.positive : c.danger;
    return Row(
      children: <Widget>[
        Icon(
          approved ? Icons.check_circle_outline : Icons.cancel_outlined,
          size: 14,
          color: tint,
        ),
        const SizedBox(width: 5),
        Text(
          approved ? 'Approved & in progress' : 'Action cancelled',
          style: NoboType.bodyStrong.copyWith(fontSize: 12, color: tint),
        ),
      ],
    );
  }
}

/// The numbered, bounded list of what is actually being approved.
class _DetailBlock extends StatelessWidget {
  const _DetailBlock({required this.rows});

  final List<ApprovalDetail> rows;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Container(
      decoration: BoxDecoration(
        borderRadius: NoboRadius.rSm,
        border: Border.all(color: c.hairline),
      ),
      clipBehavior: Clip.antiAlias,
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          for (int i = 0; i < rows.length; i++)
            Container(
              padding: const EdgeInsets.symmetric(
                horizontal: NoboSpace.sm,
                vertical: NoboSpace.sm,
              ),
              decoration: BoxDecoration(
                border: i == 0
                    ? null
                    : Border(top: BorderSide(color: c.hairline)),
              ),
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Container(
                    width: 18,
                    height: 18,
                    margin: const EdgeInsets.only(top: 1),
                    alignment: Alignment.center,
                    decoration: BoxDecoration(
                      color: c.surfaceSunken,
                      borderRadius: NoboRadius.rXs,
                    ),
                    child: Text(
                      '${i + 1}',
                      style: NoboType.label.copyWith(
                        fontSize: 10,
                        color: c.inkTertiary,
                      ),
                    ),
                  ),
                  const SizedBox(width: NoboSpace.sm),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: <Widget>[
                        Text(
                          rows[i].label,
                          style: NoboType.bodyStrong.copyWith(
                            fontSize: 11,
                            color: c.inkSecondary,
                          ),
                        ),
                        Text(
                          rows[i].value,
                          style: NoboType.caption.copyWith(
                            fontSize: 11,
                            height: 1.45,
                            color: c.ink,
                          ),
                        ),
                      ],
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

String? _nonEmpty(String? value) {
  final String? trimmed = value?.trim();
  if (trimmed == null || trimmed.isEmpty) return null;
  return trimmed;
}

/// `templateName` / `template_name` → “Template name”, as the web card does.
String _humanise(String key) {
  final String spaced = key
      .replaceAll(RegExp(r'[_-]+'), ' ')
      .replaceAllMapped(
        RegExp(r'([a-z0-9])([A-Z])'),
        (Match m) => '${m.group(1)} ${m.group(2)}',
      )
      .trim();
  if (spaced.isEmpty) return key;
  final String lower = spaced.toLowerCase();
  return lower[0].toUpperCase() + lower.substring(1);
}
