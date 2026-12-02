import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../app/router.dart';
import '../../core/design/nobo_colors.dart';
import '../../core/design/nobo_metrics.dart';
import '../../core/design/nobo_type.dart';
import '../../core/providers.dart';
import '../../core/ui/controls.dart';
import '../../core/ui/feedback.dart';
import '../../data/models/agent.dart';
import '../../data/repositories/auth_repository.dart';

/// YESTERDAY, IN FINDINGS — the report the daily job files.
///
/// Ported from `components/agent/CeoFindingsCard.tsx` (423 lines). The endpoint
/// `/api/agent/ceo/findings` returns findings already ordered
/// blocked → risk → win → note, each with the evidence it came from; this only
/// has to render them honestly.
///
/// THE THREE DECISIONS THE WEB COMPONENT MAKES, KEPT HERE
///
///   1. **The evidence is shown, not hidden behind a tooltip.** "Cost per lead
///      is up" without the numbers is an opinion; with them the owner can
///      disagree with the conclusion and still trust the arithmetic.
///   2. **Where the work is resolved, it is actionable in one tap; where it is a
///      judgement call, it stays advice.** A finding that carries `actions` has
///      already been resolved on the server to specific rows (this campaign,
///      these enquiries), so the tap executes a list rather than opening an
///      investigation. A finding without `actions` is a conversation, and its
///      button says so. Anything that would spend money or message a customer is
///      previewed in words and needs an explicit yes first.
///   3. **A gap is stated, never filled with a zero.** What could not be
///      measured arrives in `missing`, and is printed as unknown.
///
/// `compact` is the phone's own addition: a tighter card with two findings
/// visible instead of four, for use above the fold. Nothing is dropped from a
/// finding — the evidence and the recommendation always stay.
class CeoFindingsCard extends ConsumerWidget {
  const CeoFindingsCard({this.compact = false, super.key});

  /// Tighter padding, and two findings rather than four before "Show more".
  final bool compact;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    return _FindingsBody(compact: compact);
  }
}

// ---------------------------------------------------------------------------
// Data
// ---------------------------------------------------------------------------

@immutable
class _Finding {
  const _Finding({
    required this.id,
    required this.severity,
    required this.title,
    required this.evidence,
    required this.recommendation,
    required this.needsReview,
    required this.hasActions,
  });

  final String id;
  final String severity;
  final String title;
  final String evidence;
  final String recommendation;

  /// True when acting would spend money or reach a customer.
  final bool needsReview;

  /// The server resolved this finding to specific rows, so it can be fixed here.
  final bool hasActions;

  static _Finding fromJson(Map<String, dynamic> json) {
    final Object? actions = json['actions'];
    return _Finding(
      id: _text(json['id']),
      severity: _text(json['severity']).toLowerCase(),
      title: _text(json['title']),
      evidence: _text(json['evidence']),
      recommendation: _text(json['recommendation']),
      needsReview: json['needsReview'] == true,
      hasActions: actions is List && actions.isNotEmpty,
    );
  }
}

@immutable
class _FindingsReport {
  const _FindingsReport({
    required this.findings,
    required this.summary,
    required this.windowFrom,
    required this.missing,
  });

  final List<_Finding> findings;
  final String summary;

  /// The start of the window the numbers cover, when the server sent one.
  final String windowFrom;

  /// What could not be measured. Empty means everything was readable.
  final List<String> missing;

  static _FindingsReport fromJson(Map<String, dynamic> json) {
    if (json['ok'] == false) {
      throw NoboFailure(
        NoboFailureKind.server,
        _text(json['error']).isEmpty
            ? 'The report could not be read.'
            : _text(json['error']),
      );
    }

    final Object? rawFindings = json['findings'];
    final List<_Finding> findings = rawFindings is List
        ? <_Finding>[
            for (final Object? item in rawFindings)
              if (item is Map<String, dynamic>) _Finding.fromJson(item),
          ]
        : const <_Finding>[];

    final Object? window = json['window'];
    final Object? from = window is Map<String, dynamic> ? window['from'] : null;

    final Object? rawMissing = json['missing'];
    final List<String> missing = rawMissing is List
        ? <String>[
            for (final Object? item in rawMissing)
              if (item is String && item.trim().isNotEmpty) item.trim(),
          ]
        : const <String>[];

    return _FindingsReport(
      findings: findings,
      summary: _text(json['summary']),
      windowFrom: _text(from),
      missing: missing,
    );
  }

  bool get isEmpty => findings.isEmpty;
}

String _text(Object? value) => value is String ? value.trim() : '';

/// How a severity looks and what it is called. The web component maps these to
/// three harness state tints; on a phone they are the palette's own severity
/// roles, which carry the same meaning in both themes.
@immutable
class _SeverityStyle {
  const _SeverityStyle({
    required this.label,
    required this.icon,
    required this.tone,
    required this.color,
  });

  final String label;
  final IconData icon;
  final NoboPillTone tone;
  final Color color;
}

_SeverityStyle _styleFor(NoboColors c, String severity) => switch (severity) {
  'blocked' => _SeverityStyle(
    label: 'Needs you now',
    icon: Icons.error_outline_rounded,
    tone: NoboPillTone.danger,
    color: c.danger,
  ),
  'risk' => _SeverityStyle(
    label: 'Watch',
    icon: Icons.warning_amber_rounded,
    tone: NoboPillTone.caution,
    color: c.caution,
  ),
  'win' => _SeverityStyle(
    label: 'Working',
    icon: Icons.trending_up_rounded,
    tone: NoboPillTone.positive,
    color: c.positive,
  ),
  _ => _SeverityStyle(
    label: 'Note',
    icon: Icons.info_outline_rounded,
    tone: NoboPillTone.neutral,
    color: c.inkTertiary,
  ),
};

// ---------------------------------------------------------------------------
// The card
// ---------------------------------------------------------------------------

class _FindingsBody extends ConsumerStatefulWidget {
  const _FindingsBody({required this.compact});

  final bool compact;

  @override
  ConsumerState<_FindingsBody> createState() => _FindingsBodyState();
}

class _FindingsBodyState extends ConsumerState<_FindingsBody> {
  _FindingsReport? _report;
  bool _loading = true;
  String? _error;

  /// A demo build has no live numbers to analyse, so no report is filed. The
  /// card says that instead of drawing an empty report that reads like a fact.
  bool _demo = false;

  bool _expanded = false;

  int get _limit => widget.compact ? 2 : 4;

  double get _pad => widget.compact ? NoboSpace.sm : NoboSpace.md;

  @override
  void initState() {
    super.initState();
    _demo = ref.read(demoModeProvider);
    if (_demo) {
      _loading = false;
    } else {
      unawaited(_load());
    }
  }

  Future<void> _load() async {
    if (!mounted) return;
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final Map<String, dynamic> json = await ref
          .read(noboHttpProvider)
          .getJson('/api/agent/ceo/findings');
      if (!mounted) return;
      setState(() {
        _report = _FindingsReport.fromJson(json);
        _loading = false;
      });
    } on NoboFailure catch (e) {
      if (!mounted) return;
      setState(() {
        _error = e.message;
        _report = null;
        _loading = false;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _error = 'The report could not be read just now.';
        _report = null;
        _loading = false;
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final List<_Finding> findings = _report?.findings ?? const <_Finding>[];
    final List<_Finding> shown = _expanded
        ? findings
        : findings.take(_limit).toList(growable: false);
    final int hidden = findings.length - shown.length;

    return Container(
      decoration: BoxDecoration(
        color: c.surface,
        borderRadius: BorderRadius.circular(NoboRadius.lg),
        border: Border.all(color: c.border),
      ),
      clipBehavior: Clip.antiAlias,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          _header(c),
          Container(height: 1, color: c.hairline),
          Padding(
            padding: EdgeInsets.all(_pad),
            child: _body(c, shown: shown, hidden: hidden),
          ),
        ],
      ),
    );
  }

  Widget _header(NoboColors c) {
    final String subtitle = _loading
        ? 'Reading the numbers…'
        : _demo
        ? 'A demo build files no report — these numbers come from your own account.'
        : (_report?.summary.isEmpty ?? true)
        ? 'Nothing to report.'
        : _report!.summary;
    final String span = _loading || _demo ? '' : (_report?.windowFrom ?? '');

    return Padding(
      padding: EdgeInsets.fromLTRB(
        _pad,
        widget.compact ? NoboSpace.sm : NoboSpace.md,
        NoboSpace.xs,
        widget.compact ? NoboSpace.sm : NoboSpace.md,
      ),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Text(
                  'What happened yesterday',
                  style: NoboType.bodyStrong.copyWith(color: c.ink),
                ),
                const SizedBox(height: 1),
                Text(
                  span.isEmpty ? subtitle : '$subtitle · $span',
                  style: NoboType.caption.copyWith(color: c.inkTertiary),
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                ),
              ],
            ),
          ),
          NoboIconButton(
            icon: Icons.refresh_rounded,
            size: 34,
            tooltip: 'Refresh the report',
            onPressed: _loading || _demo ? null : () => unawaited(_load()),
          ),
        ],
      ),
    );
  }

  Widget _body(
    NoboColors c, {
    required List<_Finding> shown,
    required int hidden,
  }) {
    if (_loading) {
      return Column(
        children: <Widget>[
          for (int i = 0; i < 3; i++)
            Padding(
              padding: EdgeInsets.only(bottom: i == 2 ? 0 : NoboSpace.sm),
              child: Container(
                padding: EdgeInsets.all(_pad),
                decoration: BoxDecoration(
                  borderRadius: NoboRadius.rMd,
                  border: Border.all(color: c.border),
                ),
                child: Row(
                  children: <Widget>[
                    const NoboSkeleton(width: 10, height: 10, radius: 5),
                    const SizedBox(width: NoboSpace.sm),
                    NoboSkeleton(width: 80 + i * 24, height: 10, radius: 5),
                  ],
                ),
              ),
            ),
        ],
      );
    }

    if (_demo) {
      return Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Icon(Icons.science_outlined, size: 15, color: c.inkTertiary),
          const SizedBox(width: NoboSpace.sm),
          Expanded(
            child: Text(
              'The daily report is written from live ad, lead and message '
              'numbers, so it has nothing honest to show in a demo build. Sign '
              'in to your own account to read yesterday.',
              style: NoboType.caption.copyWith(
                color: c.inkSecondary,
                height: 1.45,
              ),
            ),
          ),
        ],
      );
    }

    if (_error != null) {
      return _errorBox(c, _error!);
    }

    if (shown.isEmpty) {
      return Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Icon(Icons.check_circle_outline_rounded, size: 16, color: c.positive),
          const SizedBox(width: NoboSpace.sm),
          Expanded(
            child: Text(
              'Nothing needs you today. The report will look again tomorrow '
              'morning.',
              style: NoboType.caption.copyWith(
                color: c.inkSecondary,
                height: 1.45,
              ),
            ),
          ),
        ],
      );
    }

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        for (int i = 0; i < shown.length; i++) ...<Widget>[
          if (i > 0) const SizedBox(height: NoboSpace.sm),
          _FindingRow(
            finding: shown[i],
            compact: widget.compact,
            onRefresh: () => unawaited(_load()),
          ),
        ],
        if (hidden > 0) ...<Widget>[
          const SizedBox(height: NoboSpace.sm),
          NoboButton(
            label: 'Show $hidden more',
            variant: NoboButtonVariant.outline,
            size: NoboButtonSize.small,
            expand: true,
            onPressed: () => setState(() => _expanded = true),
          ),
        ],
        if ((_report?.missing.length ?? 0) > 0) ...<Widget>[
          const SizedBox(height: NoboSpace.sm),
          Text(
            'Not measured for this report: ${_report!.missing.join(', ')}. '
            'Those figures are unknown, not zero.',
            style: NoboType.caption.copyWith(
              color: c.inkTertiary,
              fontSize: 10.5,
              height: 1.4,
            ),
          ),
        ],
      ],
    );
  }

  Widget _errorBox(NoboColors c, String message) {
    return Container(
      padding: EdgeInsets.all(_pad),
      decoration: BoxDecoration(
        color: c.dangerWash,
        borderRadius: NoboRadius.rMd,
        border: Border.all(color: c.danger.withValues(alpha: 0.25)),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Text(
            message,
            style: NoboType.caption.copyWith(
              color: c.danger,
              fontWeight: FontWeight.w600,
              height: 1.4,
            ),
          ),
          const SizedBox(height: 2),
          Text(
            'The report is read-only; nothing was changed. Try refreshing.',
            style: NoboType.caption.copyWith(
              color: c.danger.withValues(alpha: 0.85),
              height: 1.4,
            ),
          ),
        ],
      ),
    );
  }
}

// ---------------------------------------------------------------------------
// One finding
// ---------------------------------------------------------------------------

class _FindingRow extends StatelessWidget {
  const _FindingRow({
    required this.finding,
    required this.compact,
    required this.onRefresh,
  });

  final _Finding finding;
  final bool compact;
  final VoidCallback onRefresh;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final _SeverityStyle style = _styleFor(c, finding.severity);

    return Container(
      padding: EdgeInsets.all(compact ? NoboSpace.sm : NoboSpace.md),
      decoration: BoxDecoration(
        borderRadius: NoboRadius.rMd,
        border: Border.all(color: c.border),
      ),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Padding(
            padding: const EdgeInsets.only(top: 1),
            child: Icon(style.icon, size: 15, color: style.color),
          ),
          const SizedBox(width: NoboSpace.sm),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Wrap(
                  spacing: 5,
                  runSpacing: 5,
                  crossAxisAlignment: WrapCrossAlignment.center,
                  children: <Widget>[
                    NoboPill(label: style.label, tone: style.tone, dense: true),
                    if (finding.needsReview)
                      const NoboPill(
                        label: 'Needs your approval',
                        icon: Icons.help_outline_rounded,
                        tone: NoboPillTone.neutral,
                        dense: true,
                      ),
                  ],
                ),
                const SizedBox(height: 4),
                Text(
                  finding.title,
                  style: NoboType.bodyStrong.copyWith(color: c.ink),
                ),
                const SizedBox(height: 2),
                // The evidence stays visible: without the numbers this is an
                // opinion.
                Text(
                  finding.evidence,
                  style: NoboType.caption.copyWith(
                    color: c.inkTertiary,
                    height: 1.45,
                  ),
                ),
                const SizedBox(height: 5),
                Text.rich(
                  TextSpan(
                    children: <InlineSpan>[
                      TextSpan(
                        text: 'What I would do: ',
                        style: NoboType.caption.copyWith(
                          color: c.ink,
                          fontWeight: FontWeight.w600,
                          height: 1.45,
                        ),
                      ),
                      TextSpan(
                        text: finding.recommendation,
                        style: NoboType.caption.copyWith(
                          color: c.inkSecondary,
                          height: 1.45,
                        ),
                      ),
                    ],
                  ),
                ),
                const SizedBox(height: NoboSpace.sm),
                if (finding.hasActions)
                  _FixControl(finding: finding, onRefresh: onRefresh)
                else
                  _TalkThroughButton(finding: finding),
              ],
            ),
          ),
        ],
      ),
    );
  }
}

/// THE FIX, OR THE CONVERSATION — WHICHEVER THIS FINDING ACTUALLY IS.
///
/// Two paths, and why there are two: a finding that would spend money or message
/// a customer is previewed before anything happens — the server returns the exact
/// list it will run, in plain words, and nothing moves until the owner says yes.
/// A finding that merely switches something back on runs on the tap, because
/// asking permission to turn the daily marketing back on is the kind of yes that
/// trains people to tap without reading.
class _FixControl extends ConsumerStatefulWidget {
  const _FixControl({required this.finding, required this.onRefresh});

  final _Finding finding;

  /// Reloads the whole report, so the numbers behind the card are current.
  final VoidCallback onRefresh;

  @override
  ConsumerState<_FixControl> createState() => _FixControlState();
}

enum _FixStage { idle, preview, running, done }

class _FixControlState extends ConsumerState<_FixControl> {
  _FixStage _stage = _FixStage.idle;
  List<String> _steps = const <String>[];
  List<({bool ok, String detail})> _lines =
      const <({bool ok, String detail})>[];
  String? _error;

  Future<void> _send({required bool confirm}) async {
    if (ref.read(demoModeProvider)) {
      setState(() {
        _error = 'Demo build — nothing is changed on a backend.';
        _stage = _FixStage.done;
      });
      return;
    }

    setState(() {
      _error = null;
      _stage = confirm ? _FixStage.running : _FixStage.idle;
    });

    try {
      final Map<String, dynamic> json = await ref
          .read(noboHttpProvider)
          .postJson('/api/agent/ceo/fix', <String, dynamic>{
            'findingId': widget.finding.id,
            'confirm': confirm,
          });
      if (!mounted) return;

      final Object? rawPreview = json['preview'];
      final List<String> steps = rawPreview is List
          ? <String>[
              for (final Object? step in rawPreview)
                if (step is Map<String, dynamic>) _text(step['description']),
            ].where((String s) => s.isNotEmpty).toList(growable: false)
          : const <String>[];

      final Object? rawResults = json['results'];
      final List<({bool ok, String detail})> lines = rawResults is List
          ? <({bool ok, String detail})>[
                  for (final Object? line in rawResults)
                    if (line is Map<String, dynamic>)
                      (ok: line['ok'] == true, detail: _text(line['detail'])),
                ]
                .where((({bool ok, String detail}) l) => l.detail.isNotEmpty)
                .toList(growable: false)
          : const <({bool ok, String detail})>[];

      if (json['ok'] == false) {
        setState(() {
          _steps = steps;
          _lines = lines;
          _error = _text(json['error']).isEmpty
              ? 'That did not go through.'
              : _text(json['error']);
          _stage = _FixStage.done;
        });
        return;
      }

      setState(() {
        _steps = steps;
        _lines = lines;
        _stage = confirm ? _FixStage.done : _FixStage.preview;
      });
    } on NoboFailure catch (e) {
      if (!mounted) return;
      setState(() {
        _error = e.message;
        _stage = _FixStage.done;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _error = 'That did not go through. Nothing was changed.';
        _stage = _FixStage.done;
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final bool needsApproval = widget.finding.needsReview;

    switch (_stage) {
      case _FixStage.idle:
        return _chipButton(
          needsApproval ? 'Approve & fix' : 'Fix this',
          () => unawaited(_send(confirm: !needsApproval)),
        );
      case _FixStage.running:
        return Row(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            const NoboSkeleton(width: 10, height: 10, radius: 5),
            const SizedBox(width: 6),
            Text(
              'Doing it now…',
              style: NoboType.caption.copyWith(
                color: context.nobo.inkSecondary,
              ),
            ),
          ],
        );
      case _FixStage.preview:
        return _panel(context, child: _previewBody(context));
      case _FixStage.done:
        return _panel(context, child: _doneBody(context));
    }
  }

  Widget _previewBody(BuildContext context) {
    final NoboColors c = context.nobo;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Text(
          'This is what I will do — say yes and I will do it:',
          style: NoboType.caption.copyWith(
            color: c.ink,
            fontWeight: FontWeight.w600,
            height: 1.45,
          ),
        ),
        const SizedBox(height: NoboSpace.xs),
        for (final String step in _steps)
          Text(
            '· $step',
            style: NoboType.caption.copyWith(
              color: c.inkSecondary,
              height: 1.45,
            ),
          ),
        const SizedBox(height: NoboSpace.sm),
        Wrap(
          spacing: NoboSpace.sm,
          runSpacing: NoboSpace.sm,
          children: <Widget>[
            _chipButton('Yes, do it', () => unawaited(_send(confirm: true))),
            _chipButton(
              'Not now',
              () => setState(() => _stage = _FixStage.idle),
            ),
          ],
        ),
      ],
    );
  }

  Widget _doneBody(BuildContext context) {
    final NoboColors c = context.nobo;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        for (final ({bool ok, String detail}) line in _lines)
          Padding(
            padding: const EdgeInsets.only(bottom: 2),
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Padding(
                  padding: const EdgeInsets.only(top: 1),
                  child: Icon(
                    line.ok
                        ? Icons.check_circle_outline_rounded
                        : Icons.error_outline_rounded,
                    size: 13,
                    color: line.ok ? c.positive : c.danger,
                  ),
                ),
                const SizedBox(width: 5),
                Expanded(
                  child: Text(
                    line.detail,
                    style: NoboType.caption.copyWith(
                      color: line.ok ? c.positive : c.danger,
                      height: 1.45,
                    ),
                  ),
                ),
              ],
            ),
          ),
        if (_error != null)
          Padding(
            padding: const EdgeInsets.only(top: 2),
            child: Text(
              _error!,
              style: NoboType.caption.copyWith(color: c.danger, height: 1.45),
            ),
          ),
        const SizedBox(height: NoboSpace.xs),
        Row(
          children: <Widget>[
            Expanded(
              child: Text(
                'Refresh the report to see what the numbers say now.',
                style: NoboType.caption.copyWith(
                  color: c.inkTertiary,
                  fontSize: 10.5,
                  height: 1.4,
                ),
              ),
            ),
            const SizedBox(width: NoboSpace.sm),
            _chipButton('Refresh', widget.onRefresh),
          ],
        ),
      ],
    );
  }

  Widget _panel(BuildContext context, {required Widget child}) {
    final NoboColors c = context.nobo;
    return Container(
      margin: const EdgeInsets.only(top: NoboSpace.xs),
      padding: const EdgeInsets.all(NoboSpace.sm),
      decoration: BoxDecoration(
        color: c.surfaceSunken,
        borderRadius: NoboRadius.rSm,
        border: Border.all(color: c.border),
      ),
      child: child,
    );
  }

  /// The small bordered chip button the web component uses for every step of the
  /// approve-then-run flow.
  Widget _chipButton(String label, VoidCallback onPressed) {
    return NoboButton(
      label: label,
      size: NoboButtonSize.small,
      variant: NoboButtonVariant.tonal,
      onPressed: _stage == _FixStage.running ? null : onPressed,
    );
  }
}

/// A judgement call keeps the door into the conversation — the same instruction
/// the web card composes, sent as a new Nobo AI session rather than pasted into
/// a fresh page load.
class _TalkThroughButton extends ConsumerStatefulWidget {
  const _TalkThroughButton({required this.finding});

  final _Finding finding;

  @override
  ConsumerState<_TalkThroughButton> createState() => _TalkThroughButtonState();
}

class _TalkThroughButtonState extends ConsumerState<_TalkThroughButton> {
  bool _busy = false;

  Future<void> _start() async {
    if (_busy) return;
    setState(() => _busy = true);
    final String instruction =
        'Act on this finding: "${widget.finding.title}". '
        'The numbers: ${widget.finding.evidence} '
        'You suggested: ${widget.finding.recommendation} '
        'Do it now, and stop for my approval before anything that spends money '
        'or messages a customer.';
    try {
      final AgentSession session = await ref
          .read(sessionsProvider.notifier)
          .create();
      if (!mounted) return;
      unawaited(
        context.push(
          '${Routes.session(session.id)}'
          '?prompt=${Uri.encodeComponent(instruction)}',
        ),
      );
    } catch (_) {
      if (!mounted) return;
      final NoboColors c = context.nobo;
      ScaffoldMessenger.of(context)
        ..hideCurrentSnackBar()
        ..showSnackBar(
          SnackBar(
            content: Text(
              'A conversation could not be started. Try again from Nobo AI.',
              style: NoboType.caption.copyWith(color: c.inkInverse),
            ),
            behavior: SnackBarBehavior.floating,
            backgroundColor: c.navy,
          ),
        );
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    return NoboButton(
      label: 'Talk it through with Nobo',
      icon: Icons.auto_awesome_rounded,
      size: NoboButtonSize.small,
      variant: NoboButtonVariant.outline,
      loading: _busy,
      onPressed: _busy ? null : () => unawaited(_start()),
    );
  }
}
