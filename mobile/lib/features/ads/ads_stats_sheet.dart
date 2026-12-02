import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/design/nobo_colors.dart';
import '../../core/design/nobo_metrics.dart';
import '../../core/design/nobo_type.dart';
import '../../core/ui/adaptive.dart';
import '../../core/ui/controls.dart';
import '../../core/ui/feedback.dart';
import '../../core/ui/media.dart';
import '../../core/ui/surfaces.dart';
import '../shared/media_widgets.dart';
import '../shared/selects.dart';
import 'ads_api.dart';
import 'ads_models.dart';
import 'ads_widgets.dart';

/// Campaign performance — the web page's stats modal
/// (`{statsModal.isOpen && …}`).
///
/// Two ribbons across the top: the campaign's identity (name, status, Meta ID)
/// and the date window, which re-fetches from `/api/meta-ads/campaign-insights`
/// every time it changes. Under them, the three tabs the web modal offers:
///
///  * **Overview & trend** — spend, views, clicks, results, link CTR, CPC, CPM and
///    landing-page views, then the spend/leads/clicks trend chart;
///  * **Daily log** — one row per day;
///  * **Creative performance** — one row per ad, with its thumbnail (played for a
///    video), spend, clicks, CTR, CPM, results and cost per result.
Future<void> showCampaignStatsSheet({
  required BuildContext context,
  required AdCampaign campaign,
  required String currency,
}) {
  return showNoboSheet<void>(
    context: context,
    expand: true,
    builder: (BuildContext ctx) =>
        _StatsSheet(campaign: campaign, currency: currency),
  );
}

class _StatsSheet extends ConsumerStatefulWidget {
  const _StatsSheet({required this.campaign, required this.currency});

  final AdCampaign campaign;
  final String currency;

  @override
  ConsumerState<_StatsSheet> createState() => _StatsSheetState();
}

class _StatsSheetState extends ConsumerState<_StatsSheet> {
  String _preset = 'maximum';
  String _since = '';
  String _until = '';
  int _tab = 0;
  int _chart = 0; // 0 spend, 1 leads, 2 clicks

  bool _loading = true;
  Object? _error;
  CampaignInsights? _insights;

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  Future<void> _load({
    String? preset,
    String? since,
    String? until,
  }) async {
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final CampaignInsights insights = await ref
          .read(adsApiProvider)
          .insights(
            campaignId: widget.campaign.id,
            datePreset: preset ?? _preset,
            since: since ?? _since,
            until: until ?? _until,
          );
      if (!mounted) return;
      setState(() {
        _insights = insights;
        _loading = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = e;
        _loading = false;
      });
    }
  }

  Future<void> _openCustomRange() async {
    final ({DateTime start, DateTime end})? range =
        await showNoboSheet<({DateTime start, DateTime end})>(
          context: context,
          builder: (BuildContext ctx) => const _StatsRangeSheet(),
        );
    if (range == null || !mounted) return;
    setState(() {
      _preset = 'custom';
      _since = adsIsoDate(range.start);
      _until = adsIsoDate(range.end);
    });
    await _load(preset: 'custom', since: _since, until: _until);
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final CampaignInsights? insights = _insights;

    return Column(
      mainAxisSize: MainAxisSize.min,
      children: <Widget>[
        NoboSheetHeader(
          title: widget.campaign.name,
          subtitle:
              '${widget.campaign.status} · Campaign ID ${widget.campaign.id}',
          onClose: () => Navigator.of(context).pop(),
        ),
        Padding(
          padding: const EdgeInsets.fromLTRB(
            NoboSpace.gutter,
            0,
            NoboSpace.gutter,
            NoboSpace.sm,
          ),
          child: SizedBox(
            height: 36,
            child: ListView.separated(
              scrollDirection: Axis.horizontal,
              itemCount: statsDatePresets.length,
              separatorBuilder: (_, _) => const SizedBox(width: 6),
              itemBuilder: (BuildContext ctx, int i) {
                final DatePreset preset = statsDatePresets[i];
                final bool selected = _preset == preset.value;
                return GestureDetector(
                  onTap: () {
                    if (preset.value == 'custom') {
                      unawaited(_openCustomRange());
                      return;
                    }
                    setState(() {
                      _preset = preset.value;
                      _since = '';
                      _until = '';
                    });
                    unawaited(_load(preset: preset.value, since: '', until: ''));
                  },
                  behavior: HitTestBehavior.opaque,
                  child: Container(
                    padding: const EdgeInsets.symmetric(
                      horizontal: NoboSpace.md,
                    ),
                    alignment: Alignment.center,
                    decoration: BoxDecoration(
                      color: selected ? c.navy : c.surface,
                      borderRadius: NoboRadius.rMd,
                      border: Border.all(
                        color: selected ? c.navy : c.border,
                      ),
                    ),
                    child: Text(
                      preset.label,
                      style: NoboType.label.copyWith(
                        color: selected ? c.onNavy : c.inkSecondary,
                        fontSize: 11.5,
                      ),
                    ),
                  ),
                );
              },
            ),
          ),
        ),
        if (_preset == 'custom' && _since.isNotEmpty)
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: NoboSpace.gutter),
            child: Align(
              alignment: Alignment.centerLeft,
              child: Text(
                '$_since → $_until',
                style: NoboType.caption.copyWith(
                  color: c.primary,
                  fontSize: 11,
                  fontWeight: FontWeight.w600,
                ),
              ),
            ),
          ),
        Flexible(
          child: _loading
              ? const Padding(
                  padding: EdgeInsets.all(NoboSpace.lg),
                  child: NoboLoading(label: 'Fetching Meta insights…'),
                )
              : _error != null
              ? Padding(
                  padding: const EdgeInsets.all(NoboSpace.base),
                  child: WebSectionError(
                    error: _error!,
                    title: 'Performance could not be loaded',
                    onRetry: () => unawaited(_load()),
                  ),
                )
              : insights == null || insights.summary.impressions == 0 &&
                        insights.creatives.isEmpty &&
                        insights.daily.isEmpty
              ? NoboEmptyState(
                  title: 'No performance data for this range',
                  message:
                      'Meta has not reported delivery for this campaign in the '
                      'selected window. Widen the date range, or check that the '
                      'campaign is delivering.',
                  icon: Icons.query_stats_rounded,
                  actionLabel: 'Show all time',
                  onAction: () {
                    setState(() => _preset = 'maximum');
                    unawaited(_load(preset: 'maximum', since: '', until: ''));
                  },
                )
              : ListView(
                  padding: const EdgeInsets.fromLTRB(
                    NoboSpace.gutter,
                    0,
                    NoboSpace.gutter,
                    NoboSpace.base,
                  ),
                  children: <Widget>[
                    _Tabs(
                      index: _tab,
                      labels: const <String>[
                        'Overview & trend',
                        'Daily log',
                        'Creative performance',
                      ],
                      onChanged: (int i) => setState(() => _tab = i),
                    ),
                    const SizedBox(height: NoboSpace.md),
                    if (_tab == 0) ...<Widget>[
                      _overviewGrid(context, insights),
                      const SizedBox(height: NoboSpace.md),
                      _trendCard(context, insights),
                    ] else if (_tab == 1)
                      _dailyTable(context, insights)
                    else
                      _creativeTable(context, insights),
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
                    insights == null
                        ? 'Meta insights'
                        : '${insights.resultNoun}s: ${grouped(insights.summary.leads)} · '
                              'Spend ${money(insights.summary.spend, widget.currency, decimals: 2)}',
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

  Widget _overviewGrid(BuildContext context, CampaignInsights insights) {
    final NoboColors c = context.nobo;
    final AdInsightSummary s = insights.summary;
    String money2(double v) =>
        money(v, widget.currency, decimals: 2);

    final List<Widget> tiles = <Widget>[
      AdsMetricTile(
        label: 'Spend',
        value: money2(s.spend),
        tint: c.ink,
        icon: Icons.credit_card_rounded,
      ),
      AdsMetricTile(
        label: 'Views (impressions)',
        value: grouped(s.impressions),
        tint: c.ink,
        icon: Icons.visibility_outlined,
      ),
      AdsMetricTile(
        label: 'Clicks',
        value: grouped(s.clicks),
        tint: c.ink,
        icon: Icons.ads_click_rounded,
      ),
      AdsMetricTile(
        label: insights.isWhatsApp
            ? 'WhatsApp conversations'
            : 'Results (leads)',
        value: grouped(s.leads),
        detail: s.leads > 0
            ? '${insights.isWhatsApp ? 'Cost / conv.' : 'CPL'}: '
                  '${money2(s.costPerResult)}'
            : null,
        tint: c.primary,
        icon: Icons.people_alt_outlined,
      ),
      AdsMetricTile(
        label: 'Link CTR',
        value: '${s.linkCtr.toStringAsFixed(2)}%',
        tint: c.ink,
        icon: Icons.link_rounded,
      ),
      AdsMetricTile(
        label: 'CPC',
        value: money2(s.cpc),
        tint: c.ink,
        icon: Icons.payments_outlined,
      ),
      AdsMetricTile(
        label: 'CPM',
        value: money2(s.cpm),
        tint: c.ink,
        icon: Icons.bar_chart_rounded,
      ),
      AdsMetricTile(
        label: 'Landing page views',
        value: grouped(s.landingPageViews),
        tint: c.ink,
        icon: Icons.public_rounded,
      ),
    ];

    return Column(
      children: <Widget>[
        for (int i = 0; i < tiles.length; i += 2)
          Padding(
            padding: const EdgeInsets.only(bottom: NoboSpace.sm),
            child: Row(
              children: <Widget>[
                Expanded(child: tiles[i]),
                const SizedBox(width: NoboSpace.sm),
                Expanded(
                  child: i + 1 < tiles.length
                      ? tiles[i + 1]
                      : const SizedBox.shrink(),
                ),
              ],
            ),
          ),
      ],
    );
  }

  Widget _trendCard(BuildContext context, CampaignInsights insights) {
    final NoboColors c = context.nobo;
    final List<AdDailyPoint> daily = insights.daily;
    final String metricLabel = switch (_chart) {
      1 => 'leads',
      2 => 'clicks',
      _ => 'spend',
    };

    return NoboCard(
      padding: const EdgeInsets.all(NoboSpace.md),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Text(
                      'PERFORMANCE TREND',
                      style: NoboType.micro.copyWith(
                        color: c.inkTertiary,
                        fontSize: 9.5,
                      ),
                    ),
                    Text(
                      '$metricLabel over time',
                      style: NoboType.label.copyWith(
                        color: c.ink,
                        fontSize: 12.5,
                      ),
                    ),
                  ],
                ),
              ),
              NoboSegmented<int>(
                segments: const <({int value, String label})>[
                  (value: 0, label: 'Spend'),
                  (value: 1, label: 'Leads'),
                  (value: 2, label: 'Clicks'),
                ],
                selected: _chart,
                onChanged: (int v) => setState(() => _chart = v),
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.md),
          if (daily.isEmpty)
            Container(
              height: 140,
              alignment: Alignment.center,
              decoration: BoxDecoration(
                color: c.surfaceSunken,
                borderRadius: NoboRadius.rMd,
              ),
              child: Text(
                'Not enough performance data to plot a trend line.',
                style: NoboType.caption.copyWith(color: c.inkTertiary),
              ),
            )
          else
            SizedBox(
              height: 160,
              child: CustomPaint(
                painter: _TrendPainter(
                  points: <double>[
                    for (final AdDailyPoint d in daily)
                      switch (_chart) {
                        1 => d.leads.toDouble(),
                        2 => d.clicks.toDouble(),
                        _ => d.spend,
                      },
                  ],
                  line: c.primary,
                  grid: c.border,
                  label: c.inkTertiary,
                ),
                child: const SizedBox.expand(),
              ),
            ),
          if (daily.isNotEmpty) ...<Widget>[
            const SizedBox(height: 6),
            Row(
              mainAxisAlignment: MainAxisAlignment.spaceBetween,
              children: <Widget>[
                Text(
                  adsShortDate(daily.first.when),
                  style: NoboType.caption.copyWith(
                    color: c.inkTertiary,
                    fontSize: 10,
                  ),
                ),
                Text(
                  adsShortDate(daily.last.when),
                  style: NoboType.caption.copyWith(
                    color: c.inkTertiary,
                    fontSize: 10,
                  ),
                ),
              ],
            ),
          ],
        ],
      ),
    );
  }

  Widget _dailyTable(BuildContext context, CampaignInsights insights) {
    final NoboColors c = context.nobo;
    final List<AdDailyPoint> daily = insights.daily;
    if (daily.isEmpty) {
      return const Padding(
        padding: EdgeInsets.only(top: NoboSpace.lg),
        child: NoboEmptyState(
          title: 'No daily logs available',
          message:
              'Meta returns a daily breakdown once the campaign has delivered '
              'on at least one day in this window.',
          icon: Icons.calendar_month_outlined,
          compact: true,
        ),
      );
    }

    const List<double> widths = <double>[110, 96, 96, 82, 74, 86, 86, 92];
    const List<String> headers = <String>[
      'Date',
      'Spend',
      'Impressions',
      'Clicks',
      'CTR',
      'CPM',
      'Results',
      'Page views',
    ];

    return NoboCard(
      padding: EdgeInsets.zero,
      child: SingleChildScrollView(
        scrollDirection: Axis.horizontal,
        child: Column(
          children: <Widget>[
            Container(
              color: c.surfaceSunken,
              child: Row(
                children: <Widget>[
                  for (int i = 0; i < headers.length; i++)
                    _Cell(
                      text: headers[i].toUpperCase(),
                      width: widths[i],
                      style: NoboType.micro.copyWith(
                        color: c.inkSecondary,
                        fontSize: 9,
                      ),
                    ),
                ],
              ),
            ),
            for (final AdDailyPoint day in daily)
              Container(
                decoration: BoxDecoration(
                  border: Border(top: BorderSide(color: c.hairline)),
                ),
                child: Row(
                  children: <Widget>[
                    _Cell(
                      text: adsShortDate(day.when),
                      width: widths[0],
                      style: NoboType.label.copyWith(
                        color: c.ink,
                        fontSize: 11,
                      ),
                    ),
                    _Cell(
                      text: money(day.spend, widget.currency, decimals: 2),
                      width: widths[1],
                    ),
                    _Cell(text: grouped(day.impressions), width: widths[2]),
                    _Cell(text: grouped(day.clicks), width: widths[3]),
                    _Cell(
                      text: '${day.linkCtr.toStringAsFixed(2)}%',
                      width: widths[4],
                    ),
                    _Cell(
                      text: money(day.cpm, widget.currency, decimals: 2),
                      width: widths[5],
                    ),
                    _Cell(
                      text: grouped(day.leads),
                      width: widths[6],
                      style: NoboType.label.copyWith(
                        color: c.primary,
                        fontSize: 11,
                      ),
                    ),
                    _Cell(
                      text: grouped(day.landingPageViews),
                      width: widths[7],
                    ),
                  ],
                ),
              ),
          ],
        ),
      ),
    );
  }

  Widget _creativeTable(BuildContext context, CampaignInsights insights) {
    final NoboColors c = context.nobo;
    final List<AdCreativeInsight> creatives = insights.creatives;
    if (creatives.isEmpty) {
      return const Padding(
        padding: EdgeInsets.only(top: NoboSpace.lg),
        child: NoboEmptyState(
          title: 'No creative metrics yet',
          message:
              'Each ad in this campaign is listed here with its own spend, CTR '
              'and cost per result as soon as Meta reports delivery.',
          icon: Icons.image_outlined,
          compact: true,
        ),
      );
    }

    return Column(
      children: <Widget>[
        for (final AdCreativeInsight ad in creatives)
          Padding(
            padding: const EdgeInsets.only(bottom: NoboSpace.sm),
            child: NoboCard(
              padding: const EdgeInsets.all(NoboSpace.md),
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  GestureDetector(
                    onTap: ad.thumbnail.isEmpty
                        ? null
                        : () => unawaited(
                            showImagePreviewModal(
                              context: context,
                              url: ad.thumbnail,
                              isVideo: ad.isVideo,
                              title: ad.adName,
                            ),
                          ),
                    child: ClipRRect(
                      borderRadius: NoboRadius.rSm,
                      child: SizedBox(
                        width: 48,
                        height: 48,
                        child: ad.thumbnail.isEmpty
                            ? ColoredBox(
                                color: c.surfaceSunken,
                                child: Icon(
                                  Icons.image_outlined,
                                  size: 18,
                                  color: c.inkTertiary,
                                ),
                              )
                            : ad.isVideo
                            ? LazyVideo(url: ad.thumbnail, aspectRatio: 1)
                            : NoboMediaTile(
                                source: ad.thumbnail,
                                aspectRatio: 1,
                                radius: 0,
                              ),
                      ),
                    ),
                  ),
                  const SizedBox(width: NoboSpace.sm),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: <Widget>[
                        Text(
                          ad.adName,
                          maxLines: 2,
                          overflow: TextOverflow.ellipsis,
                          style: NoboType.label.copyWith(
                            color: c.ink,
                            fontSize: 12.5,
                          ),
                        ),
                        const SizedBox(height: 4),
                        Wrap(
                          spacing: NoboSpace.md,
                          runSpacing: 3,
                          children: <Widget>[
                            _Pair(
                              label: 'Spend',
                              value: money(
                                ad.spend,
                                widget.currency,
                                decimals: 2,
                              ),
                            ),
                            _Pair(label: 'Clicks', value: grouped(ad.clicks)),
                            _Pair(
                              label: 'CTR',
                              value: '${ad.linkCtr.toStringAsFixed(2)}%',
                            ),
                            _Pair(
                              label: 'CPM',
                              value: money(
                                ad.cpm,
                                widget.currency,
                                decimals: 2,
                              ),
                            ),
                            _Pair(
                              label: insights.isWhatsApp
                                  ? 'Conversations'
                                  : 'Leads',
                              value: grouped(ad.leads),
                            ),
                            _Pair(
                              label: 'Cost / result',
                              value: ad.costPerLead == null
                                  ? '—'
                                  : money(
                                      ad.costPerLead!,
                                      widget.currency,
                                      decimals: 1,
                                    ),
                            ),
                          ],
                        ),
                      ],
                    ),
                  ),
                ],
              ),
            ),
          ),
      ],
    );
  }
}

class _Tabs extends StatelessWidget {
  const _Tabs({
    required this.index,
    required this.labels,
    required this.onChanged,
  });

  final int index;
  final List<String> labels;
  final ValueChanged<int> onChanged;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return SizedBox(
      height: 38,
      child: ListView.separated(
        scrollDirection: Axis.horizontal,
        itemCount: labels.length,
        separatorBuilder: (_, _) => const SizedBox(width: 6),
        itemBuilder: (BuildContext ctx, int i) {
          final bool selected = i == index;
          return GestureDetector(
            onTap: () => onChanged(i),
            behavior: HitTestBehavior.opaque,
            child: Container(
              padding: const EdgeInsets.symmetric(horizontal: NoboSpace.md),
              alignment: Alignment.center,
              decoration: BoxDecoration(
                color: selected ? c.primaryWash : c.surface,
                borderRadius: NoboRadius.rMd,
                border: Border.all(
                  color: selected ? c.primary.withValues(alpha: 0.4) : c.border,
                ),
              ),
              child: Text(
                labels[i],
                style: NoboType.label.copyWith(
                  color: selected ? c.primary : c.inkSecondary,
                  fontSize: 11.5,
                ),
              ),
            ),
          );
        },
      ),
    );
  }
}

class _Cell extends StatelessWidget {
  const _Cell({required this.text, required this.width, this.style});

  final String text;
  final double width;
  final TextStyle? style;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return SizedBox(
      width: width,
      child: Padding(
        padding: const EdgeInsets.symmetric(
          horizontal: NoboSpace.sm,
          vertical: NoboSpace.sm,
        ),
        child: Text(
          text,
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
          style: style ??
              NoboType.numeric(
                NoboType.caption.copyWith(
                  color: c.inkSecondary,
                  fontSize: 11,
                ),
              ),
        ),
      ),
    );
  }
}

class _Pair extends StatelessWidget {
  const _Pair({required this.label, required this.value});

  final String label;
  final String value;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return RichText(
      text: TextSpan(
        children: <InlineSpan>[
          TextSpan(
            text: '$label ',
            style: NoboType.caption.copyWith(
              color: c.inkTertiary,
              fontSize: 10,
            ),
          ),
          TextSpan(
            text: value,
            style: NoboType.numeric(
              NoboType.label.copyWith(
                color: c.ink,
                fontSize: 11,
                fontWeight: FontWeight.w700,
              ),
            ),
          ),
        ],
      ),
    );
  }
}

/// The trend chart: the same 600 × 180 viewBox the web page draws, with a
/// dashed grid, a filled area and dots at each point.
class _TrendPainter extends CustomPainter {
  _TrendPainter({
    required this.points,
    required this.line,
    required this.grid,
    required this.label,
  });

  final List<double> points;
  final Color line;
  final Color grid;
  final Color label;

  @override
  void paint(Canvas canvas, Size size) {
    const double padding = 18;
    final double maxValue = points.fold<double>(1, (double m, double v) {
      return v > m ? v : m;
    });

    final Paint gridPaint = Paint()
      ..color = grid
      ..strokeWidth = 1;

    for (int i = 0; i <= 4; i++) {
      final double y = padding + (size.height - 2 * padding) * (i / 4);
      _dashedLine(canvas, Offset(padding, y), Offset(size.width - padding, y), gridPaint);
      final TextPainter tp = TextPainter(
        text: TextSpan(
          text: (maxValue * (1 - i / 4)).toStringAsFixed(0),
          style: TextStyle(color: label, fontSize: 8),
        ),
        textDirection: TextDirection.ltr,
      )..layout();
      tp.paint(canvas, Offset(2, y - tp.height / 2));
    }

    if (points.length < 2) return;

    final List<Offset> offsets = <Offset>[];
    for (int i = 0; i < points.length; i++) {
      final double x =
          padding + (size.width - 2 * padding) * (i / (points.length - 1));
      final double y =
          size.height -
          padding -
          (points[i] / maxValue) * (size.height - 2 * padding);
      offsets.add(Offset(x, y));
    }

    final Path areaPath = Path()
      ..moveTo(offsets.first.dx, size.height - padding)
      ..lineTo(offsets.first.dx, offsets.first.dy);
    for (final Offset o in offsets.skip(1)) {
      areaPath.lineTo(o.dx, o.dy);
    }
    areaPath
      ..lineTo(offsets.last.dx, size.height - padding)
      ..close();

    canvas.drawPath(
      areaPath,
      Paint()
        ..shader = LinearGradient(
          begin: Alignment.topCenter,
          end: Alignment.bottomCenter,
          colors: <Color>[
            line.withValues(alpha: 0.24),
            line.withValues(alpha: 0),
          ],
        ).createShader(Offset.zero & size),
    );

    final Path linePath = Path()..moveTo(offsets.first.dx, offsets.first.dy);
    for (final Offset o in offsets.skip(1)) {
      linePath.lineTo(o.dx, o.dy);
    }
    canvas.drawPath(
      linePath,
      Paint()
        ..color = line
        ..style = PaintingStyle.stroke
        ..strokeWidth = 2.5
        ..strokeJoin = StrokeJoin.round
        ..strokeCap = StrokeCap.round,
    );

    for (final Offset o in offsets) {
      canvas.drawCircle(o, 3.4, Paint()..color = line);
      canvas.drawCircle(
        o,
        3.4,
        Paint()
          ..color = Colors.white
          ..style = PaintingStyle.stroke
          ..strokeWidth = 1.6,
      );
    }
  }

  void _dashedLine(Canvas canvas, Offset from, Offset to, Paint paint) {
    const double dash = 4;
    const double gap = 4;
    final double total = (to - from).distance;
    final double dx = (to.dx - from.dx) / total;
    final double dy = (to.dy - from.dy) / total;
    double travelled = 0;
    while (travelled < total) {
      final double end = (travelled + dash) > total ? total : travelled + dash;
      canvas.drawLine(
        Offset(from.dx + dx * travelled, from.dy + dy * travelled),
        Offset(from.dx + dx * end, from.dy + dy * end),
        paint,
      );
      travelled = end + gap;
    }
  }

  @override
  bool shouldRepaint(_TrendPainter oldDelegate) =>
      oldDelegate.points != points ||
      oldDelegate.line != line ||
      oldDelegate.grid != grid;
}

class _StatsRangeSheet extends StatefulWidget {
  const _StatsRangeSheet();

  @override
  State<_StatsRangeSheet> createState() => _StatsRangeSheetState();
}

class _StatsRangeSheetState extends State<_StatsRangeSheet> {
  late DateTime _start = DateTime.now().subtract(const Duration(days: 7));
  late DateTime _end = DateTime.now();

  Future<void> _pick({required bool start}) async {
    final DateTime? picked = await showDatePicker(
      context: context,
      initialDate: start ? _start : _end,
      firstDate: DateTime(2018),
      lastDate: DateTime.now().add(const Duration(days: 365)),
    );
    if (picked == null || !mounted) return;
    setState(() {
      if (start) {
        _start = picked;
        if (_end.isBefore(_start)) _end = _start;
      } else {
        _end = picked;
        if (_start.isAfter(_end)) _start = _end;
      }
    });
  }

  @override
  Widget build(BuildContext context) {
    return Column(
      mainAxisSize: MainAxisSize.min,
      children: <Widget>[
        NoboSheetHeader(
          title: 'Custom date range',
          subtitle: 'Applied to the insights request',
          onClose: () => Navigator.of(context).pop(),
        ),
        Padding(
          padding: const EdgeInsets.fromLTRB(
            NoboSpace.gutter,
            0,
            NoboSpace.gutter,
            NoboSpace.base,
          ),
          child: Column(
            children: <Widget>[
              Row(
                children: <Widget>[
                  Expanded(
                    child: NoboButton(
                      label: adsIsoDate(_start),
                      variant: NoboButtonVariant.outline,
                      icon: Icons.calendar_today_rounded,
                      onPressed: () => unawaited(_pick(start: true)),
                    ),
                  ),
                  const SizedBox(width: NoboSpace.sm),
                  Expanded(
                    child: NoboButton(
                      label: adsIsoDate(_end),
                      variant: NoboButtonVariant.outline,
                      icon: Icons.event_available_rounded,
                      onPressed: () => unawaited(_pick(start: false)),
                    ),
                  ),
                ],
              ),
              const SizedBox(height: NoboSpace.base),
              Row(
                children: <Widget>[
                  Expanded(
                    child: NoboButton(
                      label: 'Cancel',
                      variant: NoboButtonVariant.ghost,
                      expand: true,
                      onPressed: () => Navigator.of(context).pop(),
                    ),
                  ),
                  const SizedBox(width: NoboSpace.sm),
                  Expanded(
                    child: NoboButton(
                      label: 'Apply',
                      expand: true,
                      onPressed: () => Navigator.of(context).pop((
                        start: _start,
                        end: _end,
                      )),
                    ),
                  ),
                ],
              ),
            ],
          ),
        ),
      ],
    );
  }
}
