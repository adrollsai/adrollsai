import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:url_launcher/url_launcher.dart';

import '../../core/design/nobo_colors.dart';
import '../../core/design/nobo_metrics.dart';
import '../../core/design/nobo_type.dart';
import '../../core/ui/adaptive.dart';
import '../../core/ui/controls.dart';
import '../../core/ui/feedback.dart';
import '../../core/ui/navigation.dart';
import '../../core/ui/surfaces.dart';
import '../shared/selects.dart';
import 'ads_analysis_sheet.dart';
import 'ads_api.dart';
import 'ads_launch_sheet.dart';
import 'ads_leads_sheet.dart';
import 'ads_models.dart';
import 'ads_stats_sheet.dart';
import 'ads_strategist_sheet.dart';
import 'ads_widgets.dart';

/// AI Ads Manager — the native port of `app/dashboard/ads/page.tsx`.
///
/// The page is, in order:
///
///  1. the header — "AI Ads Manager" / "Self-Optimizing Smart Campaigns" — with
///     Refresh and New Campaign;
///  2. **Meta Account Health & Funds**: funds, account status, payment method and
///     Lead Ads TOS, each verified against Meta, with the warning banners for a
///     restricted account, a missing card and outstanding terms;
///  3. the **summary ribbon**: active / spend / results / average CPL /
///     engagement, aggregated over the campaigns in the current date window;
///  4. the **toolbar**: search, date preset (including a custom range), sort
///     order and the table-or-cards switch;
///  5. the **campaign list** — Meta Ads Manager's own twelve columns as a
///     sideways-scrolling table, or the same campaigns as cards — with the
///     pagination footer;
///  6. per-campaign actions: turn it off or on, its CRM leads, its performance
///     insights, an AI diagnosis, the Strategist, and a permanent delete.
///
/// Every figure comes from the route the web page calls, in the account's own
/// currency. Nothing is recomputed locally except the aggregates the web page
/// also computes in the browser.
class AdsScreen extends ConsumerStatefulWidget {
  const AdsScreen({super.key});

  @override
  ConsumerState<AdsScreen> createState() => _AdsScreenState();
}

class _AdsScreenState extends ConsumerState<AdsScreen> {
  final TextEditingController _search = TextEditingController();

  String _query = '';
  String _sort = 'active';
  int _page = 1;
  int _pageSize = 20;
  bool _table = false;

  /// Row-level busy flags, so a toggle or a delete shows on the row it belongs
  /// to instead of blanking the list.
  String? _togglingId;
  String? _deletingId;

  @override
  void dispose() {
    _search.dispose();
    super.dispose();
  }

  /// The date window in force. Watched, because the toolbar prints it.
  AdsCampaignQuery get _window => ref.watch(adsWindowProvider);

  /// The date preset currently in force.
  String get _preset => _window.preset;


  Future<void> _refresh() async {
    ref.invalidate(adsCampaignsProvider);
    ref.invalidate(adsLeadCountsProvider);
    ref.invalidate(adsAccountHealthProvider);
    ref.invalidate(adsAccountProfileProvider);
    await ref
        .read(adsCampaignsProvider.future)
        .catchError((Object _) => const <AdCampaign>[]);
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
          duration: const Duration(seconds: 4),
        ),
      );
  }

  // ---------------------------------------------------------------------
  // Actions
  // ---------------------------------------------------------------------

  Future<void> _toggleStatus(AdCampaign campaign) async {
    if (!campaign.canToggle) {
      _snack(
        'This campaign is ${campaign.status.toLowerCase().replaceAll('_', ' ')}, '
        'so it cannot be toggled here. Manage it in Meta Ads Manager.',
      );
      return;
    }
    final String next = campaign.isActive ? 'PAUSED' : 'ACTIVE';
    setState(() => _togglingId = campaign.id);
    try {
      await ref
          .read(adsApiProvider)
          .updateStatus(campaignId: campaign.id, newStatus: next);
      ref.invalidate(adsCampaignsProvider);
      _snack(next == 'ACTIVE' ? 'Campaign is live.' : 'Campaign paused.');
    } catch (e) {
      _snack('Failed to update status: ${_reason(e)}');
    } finally {
      if (mounted) setState(() => _togglingId = null);
    }
  }

  Future<void> _deleteCampaign(AdCampaign campaign) async {
    final bool ok = await showNoboConfirm(
      context: context,
      title: 'Delete this campaign?',
      message:
          'Are you sure you want to permanently delete “${campaign.name}” on '
          'Meta? This action cannot be undone.',
      confirmLabel: 'Delete on Meta',
      destructive: true,
    );
    if (!ok || !mounted) return;
    setState(() => _deletingId = campaign.id);
    try {
      await ref.read(adsApiProvider).deleteCampaign(campaign.id);
      ref.invalidate(adsCampaignsProvider);
      _snack('Campaign deleted successfully.');
    } catch (e) {
      _snack('Deletion failed: ${_reason(e)}');
    } finally {
      if (mounted) setState(() => _deletingId = null);
    }
  }

  Future<void> _openMetaAdsManager() async {
    final Uri uri = Uri.parse(
      'https://adsmanager.facebook.com/ads/manager/account/campaigns/',
    );
    if (!await launchUrl(uri, mode: LaunchMode.externalApplication)) {
      _snack('Meta Ads Manager could not be opened on this device.');
    }
  }

  Future<void> _openLaunch({AdCampaign? remarketSource}) async {
    final bool? launched = await showLaunchSheet(
      context: context,
      remarketSource: remarketSource,
    );
    if (!mounted) return;
    if (launched ?? false) {
      _snack('Campaign is being launched. Live progress is showing below.');
      await _refresh();
    }
  }

  Future<void> _openCustomRange() async {
    final ({DateTime start, DateTime end})? range =
        await showNoboSheet<({DateTime start, DateTime end})>(
          context: context,
          builder: (BuildContext ctx) => const _CustomRangeSheet(),
        );
    if (range == null || !mounted) return;
    setState(() => _page = 1);
    ref.read(adsWindowProvider.notifier).select(AdsCampaignQuery(
      preset: 'custom',
      since: adsIsoDate(range.start),
      until: adsIsoDate(range.end),
    ));
  }

  void _setPreset(String value) {
    if (value == 'custom') {
      unawaited(_openCustomRange());
      return;
    }
    setState(() => _page = 1);
    ref.read(adsWindowProvider.notifier).select(AdsCampaignQuery(preset: value));
  }

  // ---------------------------------------------------------------------
  // Sorting and filtering — the web page's own comparators
  // ---------------------------------------------------------------------

  List<AdCampaign> _arrange(List<AdCampaign> all, Map<String, int> leads) {
    final String q = _query.trim().toLowerCase();
    final List<AdCampaign> filtered = all
        .where((AdCampaign c) {
          if (q.isEmpty) return true;
          return c.name.toLowerCase().contains(q) ||
              c.id.contains(q) ||
              c.objective.toLowerCase().contains(q);
        })
        .toList();

    int resultsOf(AdCampaign c) => c.resultsWith(leads[c.id] ?? 0);

    filtered.sort((AdCampaign a, AdCampaign b) {
      switch (_sort) {
        case 'active':
          if (a.isActive && !b.isActive) return -1;
          if (!a.isActive && b.isActive) return 1;
          return b.metrics.spend.compareTo(a.metrics.spend);
        case 'spend_high':
          return b.metrics.spend.compareTo(a.metrics.spend);
        case 'results_high':
          return resultsOf(b).compareTo(resultsOf(a));
        case 'cpl_low':
          final double ca = a.cplFor(leads[a.id] ?? 0) ?? 999999;
          final double cb = b.cplFor(leads[b.id] ?? 0) ?? 999999;
          return ca.compareTo(cb);
        case 'newest':
          final DateTime ta = a.createdTime ?? DateTime.fromMillisecondsSinceEpoch(0);
          final DateTime tb = b.createdTime ?? DateTime.fromMillisecondsSinceEpoch(0);
          return tb.compareTo(ta);
        case 'name_asc':
          return a.name.toLowerCase().compareTo(b.name.toLowerCase());
      }
      return 0;
    });
    return filtered;
  }

  // ---------------------------------------------------------------------
  // Build
  // ---------------------------------------------------------------------

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final AsyncValue<AdsAccountProfile> profileAsync = ref.watch(
      adsAccountProfileProvider,
    );
    final AsyncValue<List<AdCampaign>> campaignsAsync = ref.watch(
      adsCampaignsProvider,
    );
    final List<AdCampaign> all = campaignsAsync.value ?? const <AdCampaign>[];
    final Map<String, int> leads =
        ref.watch(adsLeadCountsProvider).value ?? const <String, int>{};
    final String currency = profileAsync.value?.currency ?? 'INR';

    final List<AdCampaign> arranged = _arrange(all, leads);
    final int totalPages = arranged.isEmpty
        ? 1
        : ((arranged.length - 1) ~/ _pageSize) + 1;
    final int page = _page.clamp(1, totalPages);
    final int startIndex = (page - 1) * _pageSize;
    final int endIndex = (startIndex + _pageSize).clamp(0, arranged.length);
    final List<AdCampaign> pageRows = arranged.sublist(
      startIndex.clamp(0, arranged.length),
      endIndex,
    );

    return RefreshIndicator(
      onRefresh: _refresh,
      color: c.primary,
      backgroundColor: c.surface,
      child: ListView(
        physics: const AlwaysScrollableScrollPhysics(),
        padding: EdgeInsets.zero,
        children: <Widget>[
          NoboPageHeader(
            title: 'AI Ads Manager',
            subtitle: 'Self-Optimizing Smart Campaigns',
            actions: <Widget>[
              NoboCircleAction(
                icon: Icons.refresh_rounded,
                onTap: () => unawaited(_refresh()),
                tooltip: 'Refresh campaigns and live metrics',
              ),
              NoboCircleAction(
                icon: Icons.add_rounded,
                onTap: () => unawaited(_openLaunch()),
                tooltip: 'New campaign',
              ),
            ],
          ),
          const _AccountHealthCard(),
          if (all.isNotEmpty) ...<Widget>[
            _SummaryRibbon(campaigns: all, leads: leads, currency: currency),
            _Toolbar(
              search: _search,
              query: _query,
              onQuery: (String v) => setState(() {
                _query = v;
                _page = 1;
              }),
              preset: _preset,
              since: _window.since,
              until: _window.until,
              sort: _sort,
              onPreset: _setPreset,
              onSort: (String v) => setState(() {
                _sort = v;
                _page = 1;
              }),
              table: _table,
              onView: (bool table) => setState(() => _table = table),
            ),
          ],
          if (campaignsAsync.isLoading && all.isEmpty)
            const _CampaignSkeletons()
          else if (campaignsAsync.hasError && all.isEmpty)
            Padding(
              padding: const EdgeInsets.fromLTRB(
                NoboSpace.gutter,
                NoboSpace.base,
                NoboSpace.gutter,
                0,
              ),
              child: WebSectionError(
                error: campaignsAsync.error!,
                title: 'Campaigns could not be loaded',
                onRetry: () =>
                    ref.invalidate(adsCampaignsProvider),
              ),
            )
          else if (all.isEmpty)
            Padding(
              padding: const EdgeInsets.fromLTRB(
                NoboSpace.gutter,
                NoboSpace.lg,
                NoboSpace.gutter,
                0,
              ),
              child: NoboEmptyState(
                title: 'No active campaigns',
                message:
                    'Nothing has been launched from this workspace yet. The AI '
                    'Launchpad builds a campaign from your creatives and a '
                    'budget, and Meta starts delivering it.',
                icon: Icons.campaign_outlined,
                actionLabel: 'Open the AI Launchpad',
                onAction: () => unawaited(_openLaunch()),
              ),
            )
          else if (arranged.isEmpty)
            Padding(
              padding: const EdgeInsets.fromLTRB(
                NoboSpace.gutter,
                NoboSpace.lg,
                NoboSpace.gutter,
                0,
              ),
              child: NoboEmptyState(
                title: 'No campaigns match “$_query”',
                message:
                    'Try searching by campaign name, Meta ID, or objective.',
                icon: Icons.search_off_rounded,
                actionLabel: 'Clear search',
                onAction: () => setState(() {
                  _query = '';
                  _search.clear();
                  _page = 1;
                }),
              ),
            )
          else ...<Widget>[
            if (_table)
              _CampaignTable(
                campaigns: pageRows,
                leads: leads,
                currency: currency,
                togglingId: _togglingId,
                deletingId: _deletingId,
                onToggle: (AdCampaign x) => unawaited(_toggleStatus(x)),
                onDelete: (AdCampaign x) => unawaited(_deleteCampaign(x)),
                onLeads: (AdCampaign x) => unawaited(
                  showCampaignLeadsSheet(
                    context: context,
                    campaign: x,
                    currency: currency,
                    crmLeads: leads[x.id] ?? 0,
                  ),
                ),
                onStats: (AdCampaign x) => unawaited(
                  showCampaignStatsSheet(
                    context: context,
                    campaign: x,
                    currency: currency,
                  ),
                ),
                onAnalyse: (AdCampaign x) => unawaited(
                  showCampaignAnalysisSheet(
                    context: context,
                    campaign: x,
                    currency: currency,
                    crmLeads: leads[x.id] ?? 0,
                  ),
                ),
                onOptimise: (AdCampaign x) => unawaited(
                  showStrategistSheet(
                    context: context,
                    campaign: x,
                    currency: currency,
                  ),
                ),
                onMeta: () => unawaited(_openMetaAdsManager()),
                onCards: () => setState(() => _table = false),
              )
            else
              for (final AdCampaign campaign in pageRows)
                Padding(
                  padding: const EdgeInsets.fromLTRB(
                    NoboSpace.gutter,
                    NoboSpace.base,
                    NoboSpace.gutter,
                    0,
                  ),
                  child: _CampaignCard(
                    campaign: campaign,
                    leads: leads[campaign.id] ?? 0,
                    currency: currency,
                    toggling: _togglingId == campaign.id,
                    deleting: _deletingId == campaign.id,
                    onToggle: () => unawaited(_toggleStatus(campaign)),
                    onDelete: () => unawaited(_deleteCampaign(campaign)),
                    onLeads: () => unawaited(
                      showCampaignLeadsSheet(
                        context: context,
                        campaign: campaign,
                        currency: currency,
                        crmLeads: leads[campaign.id] ?? 0,
                      ),
                    ),
                    onStats: () => unawaited(
                      showCampaignStatsSheet(
                        context: context,
                        campaign: campaign,
                        currency: currency,
                      ),
                    ),
                    onAnalyse: () => unawaited(
                      showCampaignAnalysisSheet(
                        context: context,
                        campaign: campaign,
                        currency: currency,
                        crmLeads: leads[campaign.id] ?? 0,
                      ),
                    ),
                    onOptimise: () => unawaited(
                      showStrategistSheet(
                        context: context,
                        campaign: campaign,
                        currency: currency,
                      ),
                    ),
                    onMeta: () => unawaited(_openMetaAdsManager()),
                  ),
                ),
            Padding(
              padding: const EdgeInsets.fromLTRB(
                NoboSpace.gutter,
                NoboSpace.base,
                NoboSpace.gutter,
                0,
              ),
              child: _Pager(
                page: page,
                totalPages: totalPages,
                pageSize: _pageSize,
                start: arranged.isEmpty ? 0 : startIndex + 1,
                end: endIndex,
                total: arranged.length,
                onPage: (int p) => setState(() => _page = p.clamp(1, totalPages)),
                onPageSize: (int size) => setState(() {
                  _pageSize = size;
                  _page = 1;
                }),
              ),
            ),
          ],
          const SizedBox(height: NoboSpace.giant),
        ],
      ),
    );
  }
}

String _reason(Object e) {
  final String text = e.toString();
  return text.startsWith('Exception: ')
      ? text.substring('Exception: '.length)
      : text;
}

// ---------------------------------------------------------------------------
// Meta Account Health & Funds
// ---------------------------------------------------------------------------

class _AccountHealthCard extends ConsumerStatefulWidget {
  const _AccountHealthCard();

  @override
  ConsumerState<_AccountHealthCard> createState() => _AccountHealthCardState();
}

class _AccountHealthCardState extends ConsumerState<_AccountHealthCard> {
  bool _checking = false;
  bool _certificationDismissed = false;
  bool _acceptingTos = false;

  Future<void> _recheck() async {
    final AdsAccountProfile profile =
        ref.read(adsAccountProfileProvider).value ??
        const AdsAccountProfile.empty();
    final String? id = profile.adAccountId;
    if (id == null || id.isEmpty) return;
    setState(() => _checking = true);
    try {
      final AdsAccountHealth health = await ref
          .read(adsApiProvider)
          .accountHealth(adAccountId: id, pageId: profile.pageId);
      if (!mounted) return;
      // The health provider is derived from the profile; invalidating it is what
      // makes every tile and banner read the answer we just got.
      ref.invalidate(adsAccountHealthProvider);
      _snackHealth(
        health.canLaunchAccount
            ? 'Meta account check passed.'
            : 'Meta reports account status ${health.accountStatus ?? 'unknown'}.',
      );
    } catch (e) {
      if (mounted) _snackHealth('Could not verify the account: ${_reason(e)}');
    } finally {
      if (mounted) setState(() => _checking = false);
    }
  }

  Future<void> _acceptTos() async {
    setState(() => _acceptingTos = true);
    try {
      await ref
          .read(adsApiProvider)
          .confirmLeadgenTos(
            pageId: ref.read(adsAccountProfileProvider).value?.pageId,
          );
      ref.invalidate(adsAccountHealthProvider);
      if (mounted) _snackHealth('Lead Ads terms recorded as accepted.');
    } catch (e) {
      if (mounted) _snackHealth('Could not confirm the terms: ${_reason(e)}');
    } finally {
      if (mounted) setState(() => _acceptingTos = false);
    }
  }

  void _snackHealth(String message) {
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
    final AdsAccountProfile profile =
        ref.watch(adsAccountProfileProvider).value ??
        const AdsAccountProfile.empty();
    if (!profile.hasAdAccount) return const SizedBox.shrink();

    final AsyncValue<AdsAccountHealth?> async = ref.watch(
      adsAccountHealthProvider,
    );
    final AdsAccountHealth? health = async.value;
    final String currency = health?.currency ?? profile.currency;

    final String funds = () {
      final double? prepaid = health?.prepaidBalance;
      if (prepaid != null) return money(prepaid, currency, decimals: 2);
      final double? balance = health?.balance;
      if (balance != null) return money(balance / 100, currency, decimals: 2);
      return 'Postpaid';
    }();

    final String fundsDetail = () {
      if (health?.prepaidBalance != null) return 'Prepaid ($currency)';
      if (health?.balance != null) return 'Accrued ($currency)';
      return 'Postpaid billing';
    }();

    return Padding(
      padding: const EdgeInsets.fromLTRB(
        NoboSpace.gutter,
        0,
        NoboSpace.gutter,
        NoboSpace.md,
      ),
      child: NoboCard(
        padding: const EdgeInsets.all(NoboSpace.base),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      Row(
                        children: <Widget>[
                          Icon(
                            Icons.verified_rounded,
                            size: 16,
                            color: c.positive,
                          ),
                          const SizedBox(width: 6),
                          Expanded(
                            child: Text(
                              'Meta Account Health & Funds',
                              style: NoboType.subtitle.copyWith(
                                color: c.ink,
                                fontSize: 15,
                              ),
                            ),
                          ),
                        ],
                      ),
                      const SizedBox(height: 2),
                      Text(
                        'Real-time status of your Meta Ads integration and '
                        'billing configurations',
                        style: NoboType.caption.copyWith(
                          color: c.inkSecondary,
                          fontSize: 11,
                        ),
                      ),
                    ],
                  ),
                ),
                const SizedBox(width: NoboSpace.sm),
                GestureDetector(
                  onTap: _checking ? null : () => unawaited(_recheck()),
                  behavior: HitTestBehavior.opaque,
                  child: Container(
                    padding: const EdgeInsets.symmetric(
                      horizontal: NoboSpace.md,
                      vertical: 6,
                    ),
                    decoration: BoxDecoration(
                      color: c.surface,
                      borderRadius: NoboRadius.rPill,
                      border: Border.all(
                        color: c.primary.withValues(alpha: 0.25),
                      ),
                    ),
                    child: Row(
                      children: <Widget>[
                        if (_checking)
                          SizedBox(
                            width: 11,
                            height: 11,
                            child: CircularProgressIndicator(
                              strokeWidth: 1.6,
                              color: c.primary,
                            ),
                          )
                        else
                          Icon(Icons.refresh_rounded, size: 11, color: c.primary),
                        const SizedBox(width: 5),
                        Text(
                          _checking ? 'Verifying…' : 'Force check',
                          style: NoboType.label.copyWith(
                            color: c.primary,
                            fontSize: 11,
                          ),
                        ),
                      ],
                    ),
                  ),
                ),
              ],
            ),
            const SizedBox(height: NoboSpace.md),
            Row(
              children: <Widget>[
                Expanded(
                  child: AdsMetricTile(
                    label: 'Available funds',
                    value: _checking ? '…' : funds,
                    detail: fundsDetail,
                    tint: c.primary,
                    icon: Icons.credit_card_rounded,
                  ),
                ),
                const SizedBox(width: NoboSpace.sm),
                Expanded(
                  child: AdsMetricTile(
                    label: 'Account status',
                    value: _checking
                        ? '…'
                        : (health?.isActive ?? false)
                        ? 'Active'
                        : 'Inactive',
                    detail: (health?.isActive ?? false)
                        ? 'Account is healthy'
                        : 'Restricted / disabled',
                    tint: (health?.isActive ?? false) ? c.positive : c.danger,
                    icon: Icons.bolt_rounded,
                  ),
                ),
              ],
            ),
            const SizedBox(height: NoboSpace.sm),
            Row(
              children: <Widget>[
                Expanded(
                  child: AdsMetricTile(
                    label: 'Payment',
                    value: _checking
                        ? '…'
                        : (health?.hasPaymentMethod ?? false)
                        ? (health?.fundingSource ?? 'Linked')
                        : 'Missing card',
                    detail: (health?.hasPaymentMethod ?? false)
                        ? 'Card linked'
                        : 'No card found',
                    tint: (health?.hasPaymentMethod ?? false)
                        ? c.positive
                        : c.danger,
                    icon: Icons.credit_card_outlined,
                  ),
                ),
                const SizedBox(width: NoboSpace.sm),
                Expanded(
                  child: AdsMetricTile(
                    label: 'Lead ads TOS',
                    value: _checking
                        ? '…'
                        : (health?.leadgenTosAccepted ?? false)
                        ? 'Accepted'
                        : 'Outstanding',
                    detail: 'Lead Gen terms',
                    tint: (health?.leadgenTosAccepted ?? false)
                        ? c.positive
                        : c.danger,
                    icon: Icons.settings_suggest_outlined,
                  ),
                ),
              ],
            ),
            if (async.hasError) ...<Widget>[
              const SizedBox(height: NoboSpace.md),
              WebSectionError(
                error: async.error!,
                title: 'Account health could not be read',
                onRetry: () => ref.invalidate(adsAccountHealthProvider),
              ),
            ],
            if (!_checking && health != null) ...<Widget>[
              if (health.error != null) ...<Widget>[
                const SizedBox(height: NoboSpace.md),
                AdsBanner(
                  tone: AdsBannerTone.danger,
                  title: 'Meta verification failed',
                  message: health.error!,
                  actionLabel: 'Re-check account',
                  onAction: () => unawaited(_recheck()),
                ),
              ],
              if (health.error == null && !health.canLaunchAccount) ...<Widget>[
                const SizedBox(height: NoboSpace.md),
                AdsBanner(
                  tone: AdsBannerTone.danger,
                  title: 'Meta ad account is inactive or restricted',
                  message:
                      'Meta reports account status '
                      '${health.accountStatus ?? 'unknown'}. Resolve billing, a '
                      'policy hold or identity verification before launching.',
                  actionLabel: 'Open Ads Manager',
                  onAction: () => unawaited(_openAdsManager(context)),
                ),
              ],
              if (health.certificationRequired && !_certificationDismissed) ...<Widget>[
                const SizedBox(height: NoboSpace.md),
                AdsBanner(
                  tone: AdsBannerTone.caution,
                  title: 'Meta Non-Discrimination certification required',
                  message: health.certificationMessage ??
                      'Meta requires this ad account to certify compliance with '
                          'the Non-Discrimination Policy before ads can be '
                          'published.',
                  actionLabel: 'Certify on Facebook',
                  onAction: () => unawaited(
                    _openUrl(
                      'https://www.facebook.com/certification/nondiscrimination',
                    ),
                  ),
                  secondaryLabel: 'Dismiss',
                  onSecondary: () =>
                      setState(() => _certificationDismissed = true),
                ),
              ],
              if (!health.hasPaymentMethod) ...<Widget>[
                const SizedBox(height: NoboSpace.md),
                AdsBanner(
                  tone: AdsBannerTone.danger,
                  title: 'Missing payment method',
                  message:
                      'No card, PayPal or ad credit is linked to this account. '
                      'Campaigns cannot serve impressions without one.',
                  actionLabel: 'Open Meta billing',
                  onAction: () => unawaited(
                    _openUrl(
                      'https://adsmanager.facebook.com/ads/manager/billing/',
                    ),
                  ),
                ),
              ],
              if (!health.leadgenTosAccepted) ...<Widget>[
                const SizedBox(height: NoboSpace.md),
                AdsBanner(
                  tone: AdsBannerTone.danger,
                  title: 'Page Lead Generation terms outstanding',
                  message:
                      'You must accept Facebook’s Lead Generation Terms of '
                      'Service for your connected Page before running lead '
                      'campaigns.',
                  actionLabel: _acceptingTos ? 'Recording…' : 'I have accepted them',
                  onAction: _acceptingTos ? null : () => unawaited(_acceptTos()),
                  secondaryLabel: 'Review on Facebook',
                  onSecondary: () => unawaited(
                    _openUrl(
                      'https://www.facebook.com/ads/leadgen/tos/?page_id='
                      '${profile.pageId ?? ''}',
                    ),
                  ),
                ),
              ],
            ],
          ],
        ),
      ),
    );
  }
}

Future<void> _openAdsManager(BuildContext context) =>
    _openUrl('https://adsmanager.facebook.com/');

Future<void> _openUrl(String url) async {
  await launchUrl(Uri.parse(url), mode: LaunchMode.externalApplication);
}

// ---------------------------------------------------------------------------
// Summary ribbon
// ---------------------------------------------------------------------------

class _SummaryRibbon extends StatelessWidget {
  const _SummaryRibbon({
    required this.campaigns,
    required this.leads,
    required this.currency,
  });

  final List<AdCampaign> campaigns;
  final Map<String, int> leads;
  final String currency;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final int active = campaigns.where((AdCampaign x) => x.isActive).length;
    final double spend = campaigns.fold<double>(
      0,
      (double s, AdCampaign x) => s + x.metrics.spend,
    );
    final int results = campaigns.fold<int>(
      0,
      (int s, AdCampaign x) => s + x.resultsWith(leads[x.id] ?? 0),
    );
    final int impressions = campaigns.fold<int>(
      0,
      (int s, AdCampaign x) => s + x.metrics.impressions,
    );
    final int clicks = campaigns.fold<int>(
      0,
      (int s, AdCampaign x) => s + x.metrics.clicks,
    );
    final double cpl = results > 0 ? spend / results : 0;

    return Padding(
      padding: const EdgeInsets.fromLTRB(
        NoboSpace.gutter,
        0,
        NoboSpace.gutter,
        NoboSpace.md,
      ),
      child: Column(
        children: <Widget>[
          Row(
            children: <Widget>[
              Expanded(
                child: AdsMetricTile(
                  label: 'Active',
                  value: '$active',
                  detail: '/ ${campaigns.length} total',
                  tint: c.positive,
                  icon: Icons.play_circle_outline_rounded,
                ),
              ),
              const SizedBox(width: NoboSpace.sm),
              Expanded(
                child: AdsMetricTile(
                  label: 'Spend',
                  value: money(spend, currency),
                  detail: 'In this date range',
                  tint: c.ink,
                  icon: Icons.credit_card_rounded,
                ),
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.sm),
          Row(
            children: <Widget>[
              Expanded(
                child: AdsMetricTile(
                  label: 'Results',
                  value: grouped(results),
                  detail: 'Leads',
                  tint: c.accent,
                  icon: Icons.people_alt_outlined,
                ),
              ),
              const SizedBox(width: NoboSpace.sm),
              Expanded(
                child: AdsMetricTile(
                  label: 'Avg CPL',
                  value: cpl > 0 ? money(cpl, currency, decimals: 2) : '—',
                  detail: 'Spend ÷ results',
                  tint: c.positive,
                  icon: Icons.trending_up_rounded,
                ),
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.sm),
          AdsMetricTile(
            label: 'Engagement',
            value: '${grouped(clicks)} clicks',
            detail: '${(impressions / 1000).toStringAsFixed(1)}k impressions',
            tint: c.inkSecondary,
            icon: Icons.ads_click_rounded,
          ),
        ],
      ),
    );
  }
}

// ---------------------------------------------------------------------------
// Toolbar
// ---------------------------------------------------------------------------

class _Toolbar extends StatelessWidget {
  const _Toolbar({
    required this.search,
    required this.query,
    required this.onQuery,
    required this.preset,
    required this.since,
    required this.until,
    required this.sort,
    required this.onPreset,
    required this.onSort,
    required this.table,
    required this.onView,
  });

  final TextEditingController search;
  final String query;
  final ValueChanged<String> onQuery;
  final String preset;
  final String since;
  final String until;
  final String sort;
  final ValueChanged<String> onPreset;
  final ValueChanged<String> onSort;
  final bool table;
  final ValueChanged<bool> onView;

  String get _presetLabel {
    for (final DatePreset p in campaignDatePresets) {
      if (p.value == preset) {
        if (p.value == 'custom' && since.isNotEmpty && until.isNotEmpty) {
          return '${since.substring(5)} → ${until.substring(5)}';
        }
        return p.label;
      }
    }
    return 'Lifetime (All Time)';
  }

  String get _sortLabel {
    for (final CampaignSort s in campaignSorts) {
      if (s.value == sort) return s.label;
    }
    return campaignSorts.first.label;
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Padding(
      padding: const EdgeInsets.fromLTRB(
        NoboSpace.gutter,
        0,
        NoboSpace.gutter,
        NoboSpace.md,
      ),
      child: NoboCard(
        padding: const EdgeInsets.all(NoboSpace.md),
        child: Column(
          children: <Widget>[
            TextField(
              controller: search,
              onChanged: onQuery,
              textInputAction: TextInputAction.search,
              style: NoboType.body.copyWith(color: c.ink, fontSize: 14),
              cursorColor: c.primary,
              decoration: InputDecoration(
                isDense: true,
                filled: true,
                fillColor: c.surfaceSunken,
                prefixIcon: Icon(
                  Icons.search_rounded,
                  size: 18,
                  color: c.inkTertiary,
                ),
                suffixIcon: query.isEmpty
                    ? null
                    : IconButton(
                        icon: Icon(
                          Icons.close_rounded,
                          size: 16,
                          color: c.inkTertiary,
                        ),
                        onPressed: () {
                          search.clear();
                          onQuery('');
                        },
                        tooltip: 'Clear search',
                      ),
                hintText: 'Search campaigns by name, ID or objective…',
                hintStyle: NoboType.caption.copyWith(color: c.inkTertiary),
                contentPadding: const EdgeInsets.symmetric(vertical: 12),
                border: OutlineInputBorder(
                  borderRadius: NoboRadius.rMd,
                  borderSide: BorderSide(color: c.border),
                ),
                enabledBorder: OutlineInputBorder(
                  borderRadius: NoboRadius.rMd,
                  borderSide: BorderSide(color: c.border),
                ),
                focusedBorder: OutlineInputBorder(
                  borderRadius: NoboRadius.rMd,
                  borderSide: BorderSide(color: c.primary),
                ),
              ),
            ),
            const SizedBox(height: NoboSpace.sm),
            Row(
              children: <Widget>[
                Expanded(
                  child: AdsChoiceField<String>(
                    options: <({String value, String label})>[
                      for (final DatePreset p in campaignDatePresets)
                        (value: p.value, label: p.label),
                    ],
                    value: preset,
                    icon: Icons.calendar_today_rounded,
                    label: 'Date · $_presetLabel',
                    onChanged: onPreset,
                  ),
                ),
                const SizedBox(width: NoboSpace.sm),
                Expanded(
                  child: AdsChoiceField<String>(
                    options: <({String value, String label})>[
                      for (final CampaignSort s in campaignSorts)
                        (value: s.value, label: s.label),
                    ],
                    value: sort,
                    icon: Icons.swap_vert_rounded,
                    label: 'Sort · $_sortLabel',
                    onChanged: onSort,
                  ),
                ),
              ],
            ),
            const SizedBox(height: NoboSpace.sm),
            Row(
              children: <Widget>[
                Expanded(
                  child: _ViewToggle(
                    table: table,
                    onChanged: onView,
                  ),
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }
}

class _ViewToggle extends StatelessWidget {
  const _ViewToggle({required this.table, required this.onChanged});

  final bool table;
  final ValueChanged<bool> onChanged;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    Widget segment({
      required IconData icon,
      required String label,
      required bool selected,
      required VoidCallback onTap,
    }) {
      return Expanded(
        child: GestureDetector(
          onTap: onTap,
          behavior: HitTestBehavior.opaque,
          child: Container(
            padding: const EdgeInsets.symmetric(vertical: 8),
            decoration: BoxDecoration(
              color: selected ? c.surface : Colors.transparent,
              borderRadius: NoboRadius.rSm,
              boxShadow: selected ? NoboElevation.low : null,
            ),
            child: Row(
              mainAxisAlignment: MainAxisAlignment.center,
              children: <Widget>[
                Icon(
                  icon,
                  size: 14,
                  color: selected ? c.primary : c.inkSecondary,
                ),
                const SizedBox(width: 5),
                Text(
                  label,
                  style: NoboType.label.copyWith(
                    color: selected ? c.primary : c.inkSecondary,
                    fontSize: 12,
                  ),
                ),
              ],
            ),
          ),
        ),
      );
    }

    return Container(
      padding: const EdgeInsets.all(4),
      decoration: BoxDecoration(
        color: c.surfaceSunken,
        borderRadius: NoboRadius.rMd,
        border: Border.all(color: c.border),
      ),
      child: Row(
        children: <Widget>[
          segment(
            icon: Icons.table_rows_rounded,
            label: 'Table',
            selected: table,
            onTap: () => onChanged(true),
          ),
          segment(
            icon: Icons.grid_view_rounded,
            label: 'Cards',
            selected: !table,
            onTap: () => onChanged(false),
          ),
        ],
      ),
    );
  }
}

// ---------------------------------------------------------------------------
// Table view
// ---------------------------------------------------------------------------

class _CampaignTable extends StatelessWidget {
  const _CampaignTable({
    required this.campaigns,
    required this.leads,
    required this.currency,
    required this.togglingId,
    required this.deletingId,
    required this.onToggle,
    required this.onDelete,
    required this.onLeads,
    required this.onStats,
    required this.onAnalyse,
    required this.onOptimise,
    required this.onMeta,
    required this.onCards,
  });

  final List<AdCampaign> campaigns;
  final Map<String, int> leads;
  final String currency;
  final String? togglingId;
  final String? deletingId;
  final ValueChanged<AdCampaign> onToggle;
  final ValueChanged<AdCampaign> onDelete;
  final ValueChanged<AdCampaign> onLeads;
  final ValueChanged<AdCampaign> onStats;
  final ValueChanged<AdCampaign> onAnalyse;
  final ValueChanged<AdCampaign> onOptimise;
  final VoidCallback onMeta;
  final VoidCallback onCards;

  static const double _wToggle = 78;
  static const double _wName = 250;
  static const double _wDelivery = 108;
  static const double _wBudget = 126;
  static const double _wResults = 92;
  static const double _wCpl = 116;
  static const double _wSpend = 118;
  static const double _wImpr = 108;
  static const double _wClicks = 84;
  static const double _wCtr = 74;
  static const double _wCpc = 78;
  static const double _wActions = 330;

  static const double _totalWidth =
      _wToggle +
      _wName +
      _wDelivery +
      _wBudget +
      _wResults +
      _wCpl +
      _wSpend +
      _wImpr +
      _wClicks +
      _wCtr +
      _wCpc +
      _wActions;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: NoboSpace.gutter),
      child: Column(
        children: <Widget>[
          // The web app's own hint: this table is wider than the viewport.
          Container(
            padding: const EdgeInsets.symmetric(
              horizontal: NoboSpace.md,
              vertical: NoboSpace.sm,
            ),
            decoration: BoxDecoration(
              color: c.infoWash,
              borderRadius: NoboRadius.rMd,
              border: Border.all(color: c.info.withValues(alpha: 0.25)),
            ),
            child: Row(
              children: <Widget>[
                Expanded(
                  child: Text(
                    '👉 Swipe sideways to see all 12 columns',
                    style: NoboType.caption.copyWith(
                      color: c.info,
                      fontSize: 11.5,
                    ),
                  ),
                ),
                GestureDetector(
                  onTap: onCards,
                  behavior: HitTestBehavior.opaque,
                  child: Container(
                    padding: const EdgeInsets.symmetric(
                      horizontal: NoboSpace.sm,
                      vertical: 4,
                    ),
                    decoration: BoxDecoration(
                      color: c.surface,
                      borderRadius: NoboRadius.rSm,
                      border: Border.all(color: c.info.withValues(alpha: 0.3)),
                    ),
                    child: Text(
                      'Cards view',
                      style: NoboType.label.copyWith(
                        color: c.info,
                        fontSize: 11,
                      ),
                    ),
                  ),
                ),
              ],
            ),
          ),
          const SizedBox(height: NoboSpace.sm),
          NoboCard(
            padding: EdgeInsets.zero,
            child: SingleChildScrollView(
              scrollDirection: Axis.horizontal,
              child: SizedBox(
                width: _totalWidth,
                child: Column(
                  children: <Widget>[
                    _header(context),
                    for (final AdCampaign campaign in campaigns)
                      _row(context, campaign),
                  ],
                ),
              ),
            ),
          ),
        ],
      ),
    );
  }

  Widget _header(BuildContext context) {
    final NoboColors c = context.nobo;
    Widget cell(String label, double width, {TextAlign align = TextAlign.left}) {
      return SizedBox(
        width: width,
        child: Padding(
          padding: const EdgeInsets.symmetric(
            horizontal: NoboSpace.sm,
            vertical: NoboSpace.md,
          ),
          child: Text(
            label.toUpperCase(),
            textAlign: align,
            style: NoboType.micro.copyWith(
              color: c.inkSecondary,
              fontSize: 9.5,
              letterSpacing: 0.5,
            ),
          ),
        ),
      );
    }

    return Container(
      color: c.surfaceSunken,
      child: Row(
        children: <Widget>[
          cell('Off / On', _wToggle, align: TextAlign.center),
          cell('Campaign', _wName),
          cell('Delivery', _wDelivery),
          cell('Budget', _wBudget),
          cell('Results', _wResults, align: TextAlign.right),
          cell('Cost / Result', _wCpl, align: TextAlign.right),
          cell('Amount Spent', _wSpend, align: TextAlign.right),
          cell('Impressions', _wImpr, align: TextAlign.right),
          cell('Clicks', _wClicks, align: TextAlign.right),
          cell('CTR', _wCtr, align: TextAlign.right),
          cell('CPC', _wCpc, align: TextAlign.right),
          cell('Actions', _wActions, align: TextAlign.right),
        ],
      ),
    );
  }

  Widget _row(BuildContext context, AdCampaign campaign) {
    final NoboColors c = context.nobo;
    final int crmLeads = leads[campaign.id] ?? 0;
    final int results = campaign.resultsWith(crmLeads);
    final double? cpl = campaign.cplFor(crmLeads);
    final bool busy = togglingId == campaign.id;

    Widget text(
      String value,
      double width, {
      TextAlign align = TextAlign.left,
      TextStyle? style,
      String? tooltip,
    }) {
      final Widget child = SizedBox(
        width: width,
        child: Padding(
          padding: const EdgeInsets.symmetric(
            horizontal: NoboSpace.sm,
            vertical: NoboSpace.md,
          ),
          child: Text(
            value,
            textAlign: align,
            maxLines: 2,
            overflow: TextOverflow.ellipsis,
            style: style ?? NoboType.caption.copyWith(color: c.inkSecondary),
          ),
        ),
      );
      return tooltip == null ? child : Tooltip(message: tooltip, child: child);
    }

    return Container(
      decoration: BoxDecoration(
        border: Border(top: BorderSide(color: c.hairline)),
      ),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.center,
        children: <Widget>[
          SizedBox(
            width: _wToggle,
            child: Center(
              child: busy
                  ? SizedBox(
                      width: 16,
                      height: 16,
                      child: CircularProgressIndicator(
                        strokeWidth: 2,
                        color: c.primary,
                      ),
                    )
                  : _MiniSwitch(
                      on: campaign.isActive,
                      onTap: () => onToggle(campaign),
                    ),
            ),
          ),
          SizedBox(
            width: _wName,
            child: Padding(
              padding: const EdgeInsets.symmetric(
                horizontal: NoboSpace.sm,
                vertical: NoboSpace.sm,
              ),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Text(
                    campaign.name,
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                    style: NoboType.label.copyWith(color: c.ink, fontSize: 12.5),
                  ),
                  const SizedBox(height: 3),
                  Text(
                    'ID: ${campaign.id}',
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: NoboType.caption.copyWith(
                      color: c.inkTertiary,
                      fontSize: 9.5,
                      fontFeatures: const <FontFeature>[
                        FontFeature.tabularFigures(),
                      ],
                    ),
                  ),
                  const SizedBox(height: 3),
                  Align(
                    alignment: Alignment.centerLeft,
                    child: Container(
                      padding: const EdgeInsets.symmetric(
                        horizontal: 5,
                        vertical: 1,
                      ),
                      decoration: BoxDecoration(
                        color: c.surfaceSunken,
                        borderRadius: NoboRadius.rXs,
                      ),
                      child: Text(
                        campaign.objectiveLabel,
                        style: NoboType.micro.copyWith(
                          color: c.inkSecondary,
                          fontSize: 8.5,
                          letterSpacing: 0.3,
                        ),
                      ),
                    ),
                  ),
                ],
              ),
            ),
          ),
          SizedBox(
            width: _wDelivery,
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: NoboSpace.sm),
              child: _StatusPill(status: campaign.status),
            ),
          ),
          text(campaign.budgetLabel(currency), _wBudget,
              style: NoboType.caption.copyWith(
                color: c.inkSecondary,
                fontWeight: FontWeight.w600,
              )),
          text(
            grouped(results),
            _wResults,
            align: TextAlign.right,
            style: NoboType.numeric(
              NoboType.bodyStrong.copyWith(color: c.ink, fontSize: 13.5),
            ),
          ),
          text(
            cpl == null ? '—' : money(cpl, currency, decimals: 2),
            _wCpl,
            align: TextAlign.right,
            style: NoboType.numeric(
              NoboType.caption.copyWith(
                color: cpl == null ? c.inkTertiary : c.positive,
                fontWeight: FontWeight.w700,
              ),
            ),
          ),
          text(
            money(campaign.metrics.spend, currency),
            _wSpend,
            align: TextAlign.right,
            style: NoboType.numeric(
              NoboType.label.copyWith(color: c.ink, fontSize: 12.5),
            ),
          ),
          text(
            campaign.metrics.impressions > 0
                ? grouped(campaign.metrics.impressions)
                : '—',
            _wImpr,
            align: TextAlign.right,
          ),
          text(
            campaign.metrics.clicks > 0 ? grouped(campaign.metrics.clicks) : '—',
            _wClicks,
            align: TextAlign.right,
          ),
          text(
            campaign.metrics.ctr > 0
                ? '${campaign.metrics.ctr.toStringAsFixed(2)}%'
                : '—',
            _wCtr,
            align: TextAlign.right,
          ),
          text(
            campaign.metrics.cpc > 0
                ? money(campaign.metrics.cpc, currency, decimals: 2)
                : '—',
            _wCpc,
            align: TextAlign.right,
          ),
          SizedBox(
            width: _wActions,
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: NoboSpace.xs),
              child: Row(
                mainAxisAlignment: MainAxisAlignment.end,
                children: <Widget>[
                  _RowAction(
                    icon: Icons.people_alt_outlined,
                    label: crmLeads > 0 ? 'Leads ($crmLeads)' : 'Leads',
                    tint: c.primary,
                    onTap: () => onLeads(campaign),
                  ),
                  _RowAction(
                    icon: Icons.trending_up_rounded,
                    label: 'Stats',
                    onTap: () => onStats(campaign),
                  ),
                  _RowAction(
                    icon: Icons.insights_rounded,
                    label: 'Analyse',
                    onTap: () => onAnalyse(campaign),
                  ),
                  _RowAction(
                    icon: Icons.auto_awesome_rounded,
                    label: 'Optimize',
                    tint: c.accent,
                    onTap: () => onOptimise(campaign),
                  ),
                  _RowIcon(
                    icon: Icons.open_in_new_rounded,
                    tooltip: 'Open in Meta Ads Manager',
                    onTap: onMeta,
                  ),
                  _RowIcon(
                    icon: Icons.delete_outline_rounded,
                    tooltip: 'Delete campaign',
                    danger: true,
                    busy: deletingId == campaign.id,
                    onTap: () => onDelete(campaign),
                  ),
                ],
              ),
            ),
          ),
        ],
      ),
    );
  }
}

class _MiniSwitch extends StatelessWidget {
  const _MiniSwitch({required this.on, required this.onTap});

  final bool on;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return GestureDetector(
      onTap: onTap,
      behavior: HitTestBehavior.opaque,
      child: Container(
        width: 38,
        height: 23,
        padding: const EdgeInsets.all(2),
        decoration: BoxDecoration(
          color: on ? c.primary : c.borderStrong,
          borderRadius: NoboRadius.rPill,
        ),
        child: AnimatedAlign(
          duration: NoboMotion.fast,
          curve: NoboMotion.standard,
          alignment: on ? Alignment.centerRight : Alignment.centerLeft,
          child: Container(
            width: 19,
            height: 19,
            decoration: const BoxDecoration(
              color: Colors.white,
              shape: BoxShape.circle,
              boxShadow: NoboElevation.low,
            ),
          ),
        ),
      ),
    );
  }
}

class _StatusPill extends StatelessWidget {
  const _StatusPill({required this.status});

  final String status;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final bool active = status.toUpperCase() == 'ACTIVE';
    final Color tone = active ? c.positive : c.inkSecondary;
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
      decoration: BoxDecoration(
        color: tone.withValues(alpha: 0.10),
        borderRadius: NoboRadius.rPill,
        border: Border.all(color: tone.withValues(alpha: 0.28)),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          Container(
            width: 6,
            height: 6,
            decoration: BoxDecoration(color: tone, shape: BoxShape.circle),
          ),
          const SizedBox(width: 5),
          Flexible(
            child: Text(
              active ? 'Active' : _statusWord(status),
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: NoboType.label.copyWith(
                color: tone,
                fontSize: 10.5,
                fontWeight: FontWeight.w700,
              ),
            ),
          ),
        ],
      ),
    );
  }
}

String _statusWord(String status) {
  final String s = status.replaceAll('_', ' ').toLowerCase();
  if (s == 'paused') return 'Off';
  return s.isEmpty ? 'Off' : s[0].toUpperCase() + s.substring(1);
}

class _RowAction extends StatelessWidget {
  const _RowAction({
    required this.icon,
    required this.label,
    required this.onTap,
    this.tint,
  });

  final IconData icon;
  final String label;
  final VoidCallback onTap;
  final Color? tint;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final Color tone = tint ?? c.inkSecondary;
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 2),
      child: GestureDetector(
        onTap: onTap,
        behavior: HitTestBehavior.opaque,
        child: Container(
          padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 6),
          decoration: BoxDecoration(
            color: tone.withValues(alpha: 0.08),
            borderRadius: NoboRadius.rSm,
            border: Border.all(color: tone.withValues(alpha: 0.18)),
          ),
          child: Row(
            children: <Widget>[
              Icon(icon, size: 12, color: tone),
              const SizedBox(width: 3),
              Text(
                label,
                style: NoboType.label.copyWith(
                  color: tone,
                  fontSize: 10.5,
                  fontWeight: FontWeight.w700,
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _RowIcon extends StatelessWidget {
  const _RowIcon({
    required this.icon,
    required this.tooltip,
    required this.onTap,
    this.danger = false,
    this.busy = false,
  });

  final IconData icon;
  final String tooltip;
  final VoidCallback onTap;
  final bool danger;
  final bool busy;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Tooltip(
      message: tooltip,
      child: GestureDetector(
        onTap: onTap,
        behavior: HitTestBehavior.opaque,
        child: Padding(
          padding: const EdgeInsets.all(6),
          child: busy
              ? SizedBox(
                  width: 13,
                  height: 13,
                  child: CircularProgressIndicator(
                    strokeWidth: 2,
                    color: c.danger,
                  ),
                )
              : Icon(icon, size: 14, color: danger ? c.danger : c.inkTertiary),
        ),
      ),
    );
  }
}

// ---------------------------------------------------------------------------
// Cards view
// ---------------------------------------------------------------------------

class _CampaignCard extends StatelessWidget {
  const _CampaignCard({
    required this.campaign,
    required this.leads,
    required this.currency,
    required this.toggling,
    required this.deleting,
    required this.onToggle,
    required this.onDelete,
    required this.onLeads,
    required this.onStats,
    required this.onAnalyse,
    required this.onOptimise,
    required this.onMeta,
  });

  final AdCampaign campaign;
  final int leads;
  final String currency;
  final bool toggling;
  final bool deleting;
  final VoidCallback onToggle;
  final VoidCallback onDelete;
  final VoidCallback onLeads;
  final VoidCallback onStats;
  final VoidCallback onAnalyse;
  final VoidCallback onOptimise;
  final VoidCallback onMeta;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final int results = campaign.resultsWith(leads);
    final double? cpl = campaign.cplFor(leads);

    return NoboCard(
      padding: const EdgeInsets.all(NoboSpace.base),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Text(
                      campaign.name,
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                      style: NoboType.subtitle.copyWith(
                        color: c.ink,
                        fontSize: 15,
                      ),
                    ),
                    const SizedBox(height: 5),
                    Row(
                      children: <Widget>[
                        _StatusPill(status: campaign.status),
                        const SizedBox(width: NoboSpace.sm),
                        Flexible(
                          child: Text(
                            'ID: ${campaign.id}',
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: NoboType.caption.copyWith(
                              color: c.inkTertiary,
                              fontSize: 10,
                            ),
                          ),
                        ),
                      ],
                    ),
                  ],
                ),
              ),
              const SizedBox(width: NoboSpace.sm),
              if (toggling)
                SizedBox(
                  width: 16,
                  height: 16,
                  child: CircularProgressIndicator(
                    strokeWidth: 2,
                    color: c.primary,
                  ),
                )
              else
                _MiniSwitch(on: campaign.isActive, onTap: onToggle),
              const SizedBox(width: 4),
              GestureDetector(
                onTap: onDelete,
                behavior: HitTestBehavior.opaque,
                child: Padding(
                  padding: const EdgeInsets.all(4),
                  child: deleting
                      ? SizedBox(
                          width: 14,
                          height: 14,
                          child: CircularProgressIndicator(
                            strokeWidth: 2,
                            color: c.danger,
                          ),
                        )
                      : Icon(
                          Icons.delete_outline_rounded,
                          size: 17,
                          color: c.inkTertiary,
                        ),
                ),
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.md),
          Container(
            padding: const EdgeInsets.symmetric(
              horizontal: NoboSpace.sm,
              vertical: NoboSpace.sm,
            ),
            decoration: BoxDecoration(
              color: c.surfaceSunken,
              borderRadius: NoboRadius.rMd,
            ),
            child: Row(
              children: <Widget>[
                _CardStat(
                  label: 'Budget',
                  value: campaign.budgetLabel(currency),
                  tint: c.ink,
                ),
                _CardStat(
                  label: 'Leads',
                  value: grouped(results),
                  tint: c.primary,
                ),
                _CardStat(
                  label: 'Spend',
                  value: money(campaign.metrics.spend, currency),
                  tint: c.ink,
                ),
                _CardStat(
                  label: 'CPL',
                  value: cpl == null
                      ? '—'
                      : money(cpl, currency, decimals: 0),
                  tint: c.positive,
                ),
              ],
            ),
          ),
          const SizedBox(height: NoboSpace.md),
          Divider(height: 1, color: c.hairline),
          const SizedBox(height: NoboSpace.md),
          Row(
            children: <Widget>[
              Expanded(
                child: _CardButton(
                  icon: Icons.people_alt_outlined,
                  label: leads > 0 ? 'Leads ($leads)' : 'Leads',
                  tint: c.primary,
                  onTap: onLeads,
                ),
              ),
              const SizedBox(width: NoboSpace.sm),
              Expanded(
                child: _CardButton(
                  icon: Icons.auto_awesome_rounded,
                  label: 'Optimize',
                  tint: c.accent,
                  onTap: onOptimise,
                ),
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.sm),
          Row(
            children: <Widget>[
              Expanded(
                child: _CardButton(
                  icon: Icons.trending_up_rounded,
                  label: 'Stats',
                  onTap: onStats,
                ),
              ),
              const SizedBox(width: NoboSpace.sm),
              Expanded(
                child: _CardButton(
                  icon: Icons.insights_rounded,
                  label: 'Analyse',
                  onTap: onAnalyse,
                ),
              ),
              const SizedBox(width: NoboSpace.sm),
              _CardButton(
                icon: Icons.open_in_new_rounded,
                label: '',
                onTap: onMeta,
              ),
            ],
          ),
        ],
      ),
    );
  }
}

class _CardStat extends StatelessWidget {
  const _CardStat({
    required this.label,
    required this.value,
    required this.tint,
  });

  final String label;
  final String value;
  final Color tint;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Expanded(
      child: Column(
        children: <Widget>[
          Text(
            label.toUpperCase(),
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: NoboType.micro.copyWith(
              color: c.inkTertiary,
              fontSize: 8.5,
              letterSpacing: 0.4,
            ),
          ),
          const SizedBox(height: 3),
          Text(
            value,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            textAlign: TextAlign.center,
            style: NoboType.numeric(
              NoboType.label.copyWith(
                color: tint,
                fontSize: 12.5,
                fontWeight: FontWeight.w700,
              ),
            ),
          ),
        ],
      ),
    );
  }
}

class _CardButton extends StatelessWidget {
  const _CardButton({
    required this.icon,
    required this.label,
    required this.onTap,
    this.tint,
  });

  final IconData icon;
  final String label;
  final VoidCallback onTap;
  final Color? tint;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final Color tone = tint ?? c.inkSecondary;
    return GestureDetector(
      onTap: onTap,
      behavior: HitTestBehavior.opaque,
      child: Container(
        padding: EdgeInsets.symmetric(
          horizontal: label.isEmpty ? NoboSpace.md : NoboSpace.sm,
          vertical: 9,
        ),
        decoration: BoxDecoration(
          color: tone.withValues(alpha: 0.07),
          borderRadius: NoboRadius.rMd,
          border: Border.all(color: tone.withValues(alpha: 0.18)),
        ),
        child: Row(
          mainAxisAlignment: MainAxisAlignment.center,
          children: <Widget>[
            Icon(icon, size: 14, color: tone),
            if (label.isNotEmpty) ...<Widget>[
              const SizedBox(width: 5),
              Flexible(
                child: Text(
                  label,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: NoboType.label.copyWith(
                    color: tone,
                    fontSize: 12,
                    fontWeight: FontWeight.w700,
                  ),
                ),
              ),
            ],
          ],
        ),
      ),
    );
  }
}

// ---------------------------------------------------------------------------
// Pagination footer
// ---------------------------------------------------------------------------

class _Pager extends StatelessWidget {
  const _Pager({
    required this.page,
    required this.totalPages,
    required this.pageSize,
    required this.start,
    required this.end,
    required this.total,
    required this.onPage,
    required this.onPageSize,
  });

  final int page;
  final int totalPages;
  final int pageSize;
  final int start;
  final int end;
  final int total;
  final ValueChanged<int> onPage;
  final ValueChanged<int> onPageSize;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    Widget control(IconData icon, String tooltip, VoidCallback? onTap) {
      final bool enabled = onTap != null;
      return Tooltip(
        message: tooltip,
        child: GestureDetector(
          onTap: onTap,
          behavior: HitTestBehavior.opaque,
          child: Container(
            margin: const EdgeInsets.symmetric(horizontal: 1.5),
            padding: const EdgeInsets.all(6),
            decoration: BoxDecoration(
              color: c.surface,
              borderRadius: NoboRadius.rSm,
              border: Border.all(color: c.border),
            ),
            child: Icon(
              icon,
              size: 15,
              color: enabled ? c.inkSecondary : c.borderStrong,
            ),
          ),
        ),
      );
    }

    return NoboCard(
      padding: const EdgeInsets.symmetric(
        horizontal: NoboSpace.md,
        vertical: NoboSpace.sm,
      ),
      child: Column(
        children: <Widget>[
          Row(
            children: <Widget>[
              Expanded(
                child: Text(
                  'Showing $start to $end of $total campaigns',
                  style: NoboType.caption.copyWith(color: c.inkSecondary),
                ),
              ),
              const SizedBox(width: NoboSpace.sm),
              PopupMenuButton<int>(
                initialValue: pageSize,
                onSelected: onPageSize,
                tooltip: 'Rows per page',
                itemBuilder: (BuildContext ctx) => <PopupMenuEntry<int>>[
                  for (final int n in pageSizes)
                    PopupMenuItem<int>(value: n, child: Text('$n rows')),
                ],
                child: Container(
                  padding: const EdgeInsets.symmetric(
                    horizontal: NoboSpace.sm,
                    vertical: 5,
                  ),
                  decoration: BoxDecoration(
                    color: c.surfaceSunken,
                    borderRadius: NoboRadius.rSm,
                    border: Border.all(color: c.border),
                  ),
                  child: Row(
                    children: <Widget>[
                      Text(
                        '$pageSize',
                        style: NoboType.label.copyWith(
                          color: c.ink,
                          fontSize: 11.5,
                        ),
                      ),
                      Icon(
                        Icons.expand_more_rounded,
                        size: 15,
                        color: c.inkTertiary,
                      ),
                    ],
                  ),
                ),
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.sm),
          Row(
            mainAxisAlignment: MainAxisAlignment.center,
            children: <Widget>[
              control(
                Icons.first_page_rounded,
                'First page',
                page <= 1 ? null : () => onPage(1),
              ),
              control(
                Icons.chevron_left_rounded,
                'Previous page',
                page <= 1 ? null : () => onPage(page - 1),
              ),
              Padding(
                padding: const EdgeInsets.symmetric(horizontal: NoboSpace.md),
                child: Text(
                  '$page / $totalPages',
                  style: NoboType.label.copyWith(color: c.ink, fontSize: 12),
                ),
              ),
              control(
                Icons.chevron_right_rounded,
                'Next page',
                page >= totalPages ? null : () => onPage(page + 1),
              ),
              control(
                Icons.last_page_rounded,
                'Last page',
                page >= totalPages ? null : () => onPage(totalPages),
              ),
            ],
          ),
        ],
      ),
    );
  }
}

// ---------------------------------------------------------------------------
// Loading skeletons
// ---------------------------------------------------------------------------

class _CampaignSkeletons extends StatelessWidget {
  const _CampaignSkeletons();

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Padding(
      padding: const EdgeInsets.fromLTRB(
        NoboSpace.gutter,
        NoboSpace.base,
        NoboSpace.gutter,
        0,
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          const Row(
            children: <Widget>[
              Expanded(
                child: NoboSkeleton(
                  height: 68,
                  radius: NoboRadius.md,
                ),
              ),
              SizedBox(width: NoboSpace.sm),
              Expanded(
                child: NoboSkeleton(
                  height: 68,
                  radius: NoboRadius.md,
                ),
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.md),
          const Row(
            children: <Widget>[
              Expanded(
                child: NoboSkeleton(
                  height: 68,
                  radius: NoboRadius.md,
                ),
              ),
              SizedBox(width: NoboSpace.sm),
              Expanded(
                child: NoboSkeleton(
                  height: 68,
                  radius: NoboRadius.md,
                ),
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.base),
          for (int i = 0; i < 3; i++) ...<Widget>[
            const NoboCard(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  NoboSkeleton(width: 180, height: 15),
                  SizedBox(height: NoboSpace.sm),
                  NoboSkeleton(width: 110, height: 11),
                  SizedBox(height: NoboSpace.md),
                  NoboSkeleton(
                    height: 52,
                    radius: NoboRadius.md,
                  ),
                ],
              ),
            ),
            const SizedBox(height: NoboSpace.md),
          ],
          Text(
            'Syncing campaigns and live metrics with Meta Ads…',
            style: NoboType.caption.copyWith(color: c.inkTertiary),
          ),
        ],
      ),
    );
  }
}

// ---------------------------------------------------------------------------
// Custom date range
// ---------------------------------------------------------------------------

class _CustomRangeSheet extends StatefulWidget {
  const _CustomRangeSheet();

  @override
  State<_CustomRangeSheet> createState() => _CustomRangeSheetState();
}

class _CustomRangeSheetState extends State<_CustomRangeSheet> {
  late DateTime _start = DateTime.now().subtract(const Duration(days: 7));
  late DateTime _end = DateTime.now();

  Future<void> _pick({required bool start}) async {
    final DateTime initial = start ? _start : _end;
    final DateTime? picked = await showDatePicker(
      context: context,
      initialDate: initial,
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
          subtitle: 'Filter campaigns and live performance insights',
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
              _DateRow(
                label: 'Start date (since)',
                value: adsDateTime(_start).split(',').first,
                onTap: () => unawaited(_pick(start: true)),
              ),
              const SizedBox(height: NoboSpace.sm),
              _DateRow(
                label: 'End date (until)',
                value: adsDateTime(_end).split(',').first,
                onTap: () => unawaited(_pick(start: false)),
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
                      label: 'Apply range',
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

class _DateRow extends StatelessWidget {
  const _DateRow({
    required this.label,
    required this.value,
    required this.onTap,
  });

  final String label;
  final String value;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        AdsFieldLabel(label),
        NoboCard(
          radius: NoboRadius.md,
          padding: const EdgeInsets.symmetric(
            horizontal: NoboSpace.md,
            vertical: NoboSpace.md,
          ),
          onTap: onTap,
          child: Row(
            children: <Widget>[
              Icon(
                Icons.calendar_today_rounded,
                size: 15,
                color: c.inkTertiary,
              ),
              const SizedBox(width: NoboSpace.sm),
              Expanded(
                child: Text(
                  value,
                  style: NoboType.body.copyWith(
                    color: c.ink,
                    fontSize: 14,
                    fontWeight: FontWeight.w600,
                  ),
                ),
              ),
              Icon(
                Icons.edit_calendar_rounded,
                size: 17,
                color: c.primary,
              ),
            ],
          ),
        ),
      ],
    );
  }
}
