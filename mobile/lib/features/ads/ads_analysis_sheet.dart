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
import '../../data/repositories/nobo_failure.dart';
import '../shared/selects.dart';
import 'ads_api.dart';
import 'ads_models.dart';
import 'ads_widgets.dart';

/// Campaign diagnosis — the web page's `analysisModal`.
///
/// The modal is a live diagnostic against the campaign's real metrics, plus the
/// archive of every diagnosis that has been run against it. Each run yields:
/// a metric summary, an executive verdict with an overall-health badge, the
/// analysis prose, a creative-by-creative breakdown, and a prioritised action
/// list. The one action that can be executed from the phone — pausing a drain on
/// Meta — is wired; the rest are instructions, exactly as on the web.
Future<void> showCampaignAnalysisSheet({
  required BuildContext context,
  required AdCampaign campaign,
  required String currency,
  int crmLeads = 0,
}) {
  return showNoboSheet<void>(
    context: context,
    expand: true,
    builder: (BuildContext ctx) => _AnalysisSheet(
      campaign: campaign,
      currency: currency,
      crmLeads: crmLeads,
    ),
  );
}

class _AnalysisSheet extends ConsumerStatefulWidget {
  const _AnalysisSheet({
    required this.campaign,
    required this.currency,
    required this.crmLeads,
  });

  final AdCampaign campaign;
  final String currency;
  final int crmLeads;

  @override
  ConsumerState<_AnalysisSheet> createState() => _AnalysisSheetState();
}

class _AnalysisSheetState extends ConsumerState<_AnalysisSheet> {
  bool _loadingHistory = true;
  bool _generating = false;
  Object? _error;
  List<AdAnalysisRecord> _history = const <AdAnalysisRecord>[];
  AdAnalysisRecord? _selected;
  String? _executingKey;
  final Set<String> _executed = <String>{};

  @override
  void initState() {
    super.initState();
    unawaited(_loadHistory(first: true));
  }

  Future<void> _loadHistory({bool first = false}) async {
    if (!first) {
      setState(() {
        _generating = true;
        _error = null;
      });
    }
    try {
      final List<AdAnalysisRecord> history = await ref
          .read(adsApiProvider)
          .analysisHistory(widget.campaign.id);
      if (!mounted) return;
      setState(() {
        _history = history;
        _selected = history.isNotEmpty ? history.first : null;
        _loadingHistory = false;
        _generating = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = e;
        _loadingHistory = false;
        _generating = false;
      });
    }
  }

  Future<void> _runLive() async {
    setState(() {
      _generating = true;
      _error = null;
    });
    try {
      await ref.read(adsApiProvider).runAnalysis(widget.campaign.id);
      if (!mounted) return;
      _snack('AI diagnosis generated.');
      await _loadHistory();
    } catch (e) {
      if (!mounted) return;
      setState(() => _generating = false);
      _snack('Analysis failed: ${mapError(e).message}');
    }
  }

  Future<void> _pauseAd(AdRecommendation rec) async {
    final String? adId = rec.targetAdId;
    if (adId == null || adId.isEmpty) return;
    setState(() => _executingKey = rec.actionKey);
    try {
      await ref
          .read(adsApiProvider)
          .updateStatus(campaignId: adId, newStatus: 'PAUSED');
      if (!mounted) return;
      setState(() => _executed.add(rec.actionKey));
      _snack('Ad “${rec.targetAdName ?? 'variation'}” paused on Meta.');
    } catch (e) {
      if (!mounted) return;
      _snack('Action failed: ${mapError(e).message}');
    } finally {
      if (mounted) setState(() => _executingKey = null);
    }
  }

  void _snack(String message) {
    if (!mounted) return;
    final NoboColors c = context.nobo;
    ScaffoldMessenger.of(context)
      ..hideCurrentSnackBar()
      ..showSnackBar(
        SnackBar(
          content: Text(
            message,
            style: NoboType.caption.copyWith(color: c.inkInverse),
          ),
          behavior: SnackBarBehavior.floating,
          backgroundColor: c.navy,
        ),
      );
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final AdAnalysisRecord? record = _selected;

    return Column(
      mainAxisSize: MainAxisSize.min,
      children: <Widget>[
        NoboSheetHeader(
          title: 'Campaign diagnosis',
          subtitle: '${widget.campaign.name} · ${widget.campaign.status}',
          onClose: () => Navigator.of(context).pop(),
        ),
        Padding(
          padding: const EdgeInsets.fromLTRB(
            NoboSpace.gutter,
            0,
            NoboSpace.gutter,
            NoboSpace.sm,
          ),
          child: Column(
            children: <Widget>[
              if (_history.isNotEmpty)
                AdsChoiceField<String>(
                  options: <({String value, String label})>[
                    for (final AdAnalysisRecord item in _history)
                      (
                        value: item.id,
                        label: adsDateTime(item.createdAt),
                      ),
                  ],
                  value: record?.id ?? _history.first.id,
                  label: 'Select analysis date',
                  icon: Icons.history_rounded,
                  onChanged: (String id) {
                    for (final AdAnalysisRecord item in _history) {
                      if (item.id == id) {
                        setState(() => _selected = item);
                        return;
                      }
                    }
                  },
                )
              else
                Align(
                  alignment: Alignment.centerLeft,
                  child: Text(
                    'No analysis logs yet.',
                    style: NoboType.caption.copyWith(
                      color: c.inkTertiary,
                      fontSize: 11.5,
                    ),
                  ),
                ),
              const SizedBox(height: NoboSpace.sm),
              NoboButton(
                label: _generating
                    ? 'Analyzing performance…'
                    : 'Run live AI diagnostic',
                icon: Icons.auto_awesome_rounded,
                loading: _generating,
                expand: true,
                onPressed: _generating ? null : () => unawaited(_runLive()),
              ),
            ],
          ),
        ),
        Flexible(
          child: _loadingHistory
              ? const Padding(
                  padding: EdgeInsets.all(NoboSpace.lg),
                  child: NoboLoading(label: 'Loading diagnostics history…'),
                )
              : _error != null
              ? Padding(
                  padding: const EdgeInsets.all(NoboSpace.base),
                  child: WebSectionError(
                    error: _error!,
                    title: 'The diagnosis could not be loaded',
                    onRetry: () => unawaited(_loadHistory(first: true)),
                  ),
                )
              : _generating
              ? const Padding(
                  padding: EdgeInsets.all(NoboSpace.lg),
                  child: Center(
                    child: Column(
                      mainAxisSize: MainAxisSize.min,
                      children: <Widget>[
                        NoboLoading(
                          label: 'Reading Meta insights, bidding and creative '
                              'weighting…',
                        ),
                      ],
                    ),
                  ),
                )
              : record == null
              ? NoboEmptyState(
                  title: 'No campaign diagnosis yet',
                  message:
                      'A diagnosis compares this campaign’s spend and creative '
                      'performance against what a healthy campaign looks like, '
                      'then lists what to change — ordered by financial impact.',
                  icon: Icons.insights_rounded,
                  actionLabel: 'Run live AI diagnostic',
                  onAction: () => unawaited(_runLive()),
                  compact: true,
                )
              : ListView(
                  padding: const EdgeInsets.fromLTRB(
                    NoboSpace.gutter,
                    0,
                    NoboSpace.gutter,
                    NoboSpace.base,
                  ),
                  children: <Widget>[
                    _metricSummary(context, record),
                    const SizedBox(height: NoboSpace.md),
                    _verdict(context, record),
                    if (record.creativeBreakdown.isNotEmpty) ...<Widget>[
                      const SizedBox(height: NoboSpace.md),
                      const AdsFieldLabel('Creative-by-creative analysis'),
                      for (final AdCreativeVerdict verdict
                          in record.creativeBreakdown)
                        Padding(
                          padding: const EdgeInsets.only(bottom: NoboSpace.sm),
                          child: _CreativeCard(
                            verdict: verdict,
                            currency: widget.currency,
                          ),
                        ),
                    ],
                    const SizedBox(height: NoboSpace.md),
                    AdsFieldLabel(
                      'Recommended actions (prioritised)',
                      trailing: Text(
                        'by financial impact',
                        style: NoboType.caption.copyWith(
                          color: c.inkTertiary,
                          fontSize: 9.5,
                        ),
                      ),
                    ),
                    if (record.recommendations.isEmpty)
                      const AdsBanner(
                        tone: AdsBannerTone.info,
                        title: 'No specific recommendations',
                        message:
                            'The diagnosis found nothing worth changing in this '
                            'window. Re-run it once the campaign has delivered '
                            'more.',
                      )
                    else
                      for (final AdRecommendation rec in record.recommendations)
                        Padding(
                          padding: const EdgeInsets.only(bottom: NoboSpace.sm),
                          child: _RecommendationCard(
                            recommendation: rec,
                            currency: widget.currency,
                            executing: _executingKey == rec.actionKey,
                            done: _executed.contains(rec.actionKey),
                            onExecute: () => unawaited(_pauseAd(rec)),
                          ),
                        ),
                  ],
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
                    '${widget.crmLeads} CRM leads from this campaign',
                    style: NoboType.caption.copyWith(color: c.inkSecondary),
                  ),
                ),
                NoboButton(
                  label: 'Close',
                  variant: NoboButtonVariant.tonal,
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

  Widget _metricSummary(BuildContext context, AdAnalysisRecord record) {
    final List<({String label, String value})> items =
        <({String label, String value})>[
          (
            label: 'Spend',
            value: money(record.spend, widget.currency, decimals: 2),
          ),
          (label: 'CTR', value: '${record.ctr.toStringAsFixed(2)}%'),
          (
            label: 'Avg CPC',
            value: money(record.cpc, widget.currency, decimals: 2),
          ),
          (
            label: record.isWhatsApp ? 'WhatsApp starts' : 'Leads',
            value: record.crmLeads > 0
                ? '${record.leads} (${record.crmLeads} in CRM)'
                : '${record.leads}',
          ),
          (
            label: 'Cost / result',
            value: money(record.cpl, widget.currency, decimals: 2),
          ),
        ];

    return NoboCard(
      padding: const EdgeInsets.all(NoboSpace.md),
      color: context.nobo.surfaceSunken,
      child: Wrap(
        spacing: NoboSpace.lg,
        runSpacing: NoboSpace.md,
        children: <Widget>[
          for (final ({String label, String value}) item in items)
            SizedBox(
              width: 96,
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Text(
                    item.label.toUpperCase(),
                    maxLines: 2,
                    style: NoboType.micro.copyWith(
                      color: context.nobo.inkTertiary,
                      fontSize: 8.5,
                    ),
                  ),
                  const SizedBox(height: 3),
                  Text(
                    item.value,
                    style: NoboType.numeric(
                      NoboType.label.copyWith(
                        color: context.nobo.ink,
                        fontSize: 13,
                        fontWeight: FontWeight.w700,
                      ),
                    ),
                  ),
                ],
              ),
            ),
        ],
      ),
    );
  }

  Widget _verdict(BuildContext context, AdAnalysisRecord record) {
    final NoboColors c = context.nobo;
    final (Color tone, String label) = switch (record.overallHealth) {
      'healthy' => (c.positive, '🟢 Healthy performance'),
      'critical' => (c.danger, '🔴 Critical budget drain'),
      _ => (c.caution, '🟡 Action recommended'),
    };

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Row(
          children: <Widget>[
            Expanded(
              child: Text(
                'PERFORMANCE VERDICT',
                style: NoboType.micro.copyWith(
                  color: c.inkTertiary,
                  fontSize: 9.5,
                ),
              ),
            ),
            Container(
              padding: const EdgeInsets.symmetric(
                horizontal: NoboSpace.sm,
                vertical: 3,
              ),
              decoration: BoxDecoration(
                color: tone.withValues(alpha: 0.12),
                borderRadius: NoboRadius.rPill,
                border: Border.all(color: tone.withValues(alpha: 0.35)),
              ),
              child: Text(
                label,
                style: NoboType.label.copyWith(
                  color: tone,
                  fontSize: 9.5,
                  fontWeight: FontWeight.w700,
                ),
              ),
            ),
          ],
        ),
        const SizedBox(height: NoboSpace.sm),
        NoboCard(
          padding: const EdgeInsets.all(NoboSpace.md),
          child: Text(
            record.analysisText.isEmpty
                ? 'This diagnosis was saved without prose. Re-run the live '
                      'diagnostic for a fresh read.'
                : record.analysisText,
            style: NoboType.body.copyWith(
              color: c.inkSecondary,
              fontSize: 13,
              height: 1.5,
            ),
          ),
        ),
      ],
    );
  }
}

class _CreativeCard extends StatelessWidget {
  const _CreativeCard({required this.verdict, required this.currency});

  final AdCreativeVerdict verdict;
  final String currency;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final (Color tone, String fallback) = switch (verdict.badge) {
      'winner' => (c.positive, '🔥 Winner'),
      'drain' => (c.danger, '⚠️ Budget drain'),
      'testing' => (c.caution, '⏳ Low spend'),
      _ => (c.inkSecondary, '📊 Steady'),
    };

    return NoboCard(
      padding: const EdgeInsets.all(NoboSpace.md),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Expanded(
                child: Text(
                  verdict.name,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: NoboType.label.copyWith(color: c.ink, fontSize: 12),
                ),
              ),
              const SizedBox(width: NoboSpace.sm),
              Container(
                padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                decoration: BoxDecoration(
                  color: tone.withValues(alpha: 0.12),
                  borderRadius: NoboRadius.rXs,
                  border: Border.all(color: tone.withValues(alpha: 0.3)),
                ),
                child: Text(
                  verdict.badgeLabel.isEmpty ? fallback : verdict.badgeLabel,
                  style: NoboType.label.copyWith(
                    color: tone,
                    fontSize: 9,
                    fontWeight: FontWeight.w700,
                  ),
                ),
              ),
            ],
          ),
          if (verdict.verdict.isNotEmpty) ...<Widget>[
            const SizedBox(height: 4),
            Text(
              verdict.verdict,
              style: NoboType.caption.copyWith(
                color: c.inkSecondary,
                fontSize: 11,
                height: 1.4,
              ),
            ),
          ],
          const SizedBox(height: NoboSpace.sm),
          Wrap(
            spacing: NoboSpace.lg,
            runSpacing: 4,
            children: <Widget>[
              Text(
                'Spend ${money(verdict.spend, currency, decimals: 0)}',
                style: NoboType.caption.copyWith(
                  color: c.inkSecondary,
                  fontSize: 10.5,
                ),
              ),
              Text(
                'CTR ${verdict.ctr.toStringAsFixed(1)}%',
                style: NoboType.caption.copyWith(
                  color: verdict.ctr >= 2
                      ? c.positive
                      : verdict.ctr < 1
                      ? c.danger
                      : c.inkSecondary,
                  fontSize: 10.5,
                  fontWeight: FontWeight.w700,
                ),
              ),
              Text(
                'CPC ${money(verdict.cpc, currency, decimals: 1)}',
                style: NoboType.caption.copyWith(
                  color: c.inkSecondary,
                  fontSize: 10.5,
                ),
              ),
              Text(
                'Leads ${verdict.leads}',
                style: NoboType.caption.copyWith(
                  color: c.inkSecondary,
                  fontSize: 10.5,
                ),
              ),
            ],
          ),
        ],
      ),
    );
  }
}

class _RecommendationCard extends StatelessWidget {
  const _RecommendationCard({
    required this.recommendation,
    required this.currency,
    required this.executing,
    required this.done,
    required this.onExecute,
  });

  final AdRecommendation recommendation;
  final String currency;
  final bool executing;
  final bool done;
  final VoidCallback onExecute;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final Color tone = recommendation.isUrgent
        ? c.danger
        : recommendation.isHigh
        ? c.caution
        : c.accent;

    return Container(
      padding: const EdgeInsets.all(NoboSpace.md),
      decoration: BoxDecoration(
        color: tone.withValues(alpha: 0.06),
        borderRadius: NoboRadius.rLg,
        border: Border.all(color: tone.withValues(alpha: 0.28)),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Icon(
                recommendation.isUrgent
                    ? Icons.warning_amber_rounded
                    : Icons.check_circle_outline_rounded,
                size: 16,
                color: tone,
              ),
              const SizedBox(width: NoboSpace.sm),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Row(
                      children: <Widget>[
                        Expanded(
                          child: Text(
                            recommendation.title,
                            style: NoboType.label.copyWith(
                              color: c.ink,
                              fontSize: 12.5,
                            ),
                          ),
                        ),
                        Container(
                          padding: const EdgeInsets.symmetric(
                            horizontal: 5,
                            vertical: 2,
                          ),
                          decoration: BoxDecoration(
                            color: tone.withValues(alpha: 0.14),
                            borderRadius: NoboRadius.rXs,
                          ),
                          child: Text(
                            '${recommendation.priority} priority'.toUpperCase(),
                            style: NoboType.micro.copyWith(
                              color: tone,
                              fontSize: 8,
                              letterSpacing: 0.4,
                            ),
                          ),
                        ),
                      ],
                    ),
                    if ((recommendation.reason ?? '').isNotEmpty) ...<Widget>[
                      const SizedBox(height: 5),
                      Text(
                        '💡 ${recommendation.reason}',
                        style: NoboType.caption.copyWith(
                          color: c.inkSecondary,
                          fontSize: 11,
                          height: 1.4,
                        ),
                      ),
                    ],
                    if ((recommendation.instruction ?? '').isNotEmpty) ...<Widget>[
                      const SizedBox(height: 6),
                      Container(
                        width: double.infinity,
                        padding: const EdgeInsets.all(NoboSpace.sm),
                        decoration: BoxDecoration(
                          color: c.surface,
                          borderRadius: NoboRadius.rSm,
                          border: Border.all(color: c.border),
                        ),
                        child: Text(
                          '👉 ${recommendation.instruction}',
                          style: NoboType.caption.copyWith(
                            color: c.inkSecondary,
                            fontSize: 11,
                            height: 1.4,
                          ),
                        ),
                      ),
                    ],
                    if ((recommendation.expectedImpact ?? '').isNotEmpty) ...<Widget>[
                      const SizedBox(height: 5),
                      Text(
                        '💰 Impact: ${recommendation.expectedImpact}',
                        style: NoboType.caption.copyWith(
                          color: c.positive,
                          fontSize: 10.5,
                          fontWeight: FontWeight.w700,
                        ),
                      ),
                    ],
                    if (recommendation.canExecute) ...<Widget>[
                      const SizedBox(height: NoboSpace.sm),
                      NoboButton(
                        label: executing
                            ? 'Pausing on Meta…'
                            : done
                            ? 'Ad paused'
                            : 'Pause this ad now',
                        variant: done
                            ? NoboButtonVariant.tonal
                            : NoboButtonVariant.danger,
                        size: NoboButtonSize.small,
                        loading: executing,
                        icon: done
                            ? Icons.check_rounded
                            : Icons.pause_circle_outline_rounded,
                        onPressed: done || executing ? null : onExecute,
                      ),
                    ],
                  ],
                ),
              ),
            ],
          ),
        ],
      ),
    );
  }
}
