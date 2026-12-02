import 'package:intl/intl.dart';

import '../../core/utils/json.dart';

/// Wire models and the closed vocabularies behind the AI Ads Manager
/// (`app/dashboard/ads/page.tsx`).
///
/// Everything here mirrors what `/api/meta-ads/*` actually returns — the field
/// names are the route's field names, not a tidied-up version of them — so the
/// screen can render the web page's figures verbatim instead of re-deriving
/// them. The vocabularies (goals, conversion events, lead-form fields) are a
/// direct port of `lib/ads/campaign-plan.ts`, which is the single place the web
/// app decides what a launched campaign is.

// ---------------------------------------------------------------------------
// Currency and number formatting
// ---------------------------------------------------------------------------

/// Meta reports in the ad account's own currency. The web page maps the same
/// five symbols, so a riyal campaign does not print a rupee sign.
String currencySymbol(String code) => switch (code.toUpperCase()) {
  'INR' => '₹',
  'AED' => 'د.إ',
  'GBP' => '£',
  'EUR' => '€',
  _ => r'$',
};

final NumberFormat _grouped = NumberFormat.decimalPattern('en_IN');

/// `₹1,23,456` — Meta's own Indian grouping, as the web page prints it.
String money(double amount, String currency, {int decimals = 0}) {
  final String sign = currencySymbol(currency);
  final String body = decimals > 0
      ? NumberFormat.decimalPatternDigits(
          locale: 'en_IN',
          decimalDigits: decimals,
        ).format(amount)
      : _grouped.format(amount.round());
  return '$sign$body';
}

/// `1,23,456`
String grouped(num value) => _grouped.format(value);

// ---------------------------------------------------------------------------
// Campaigns
// ---------------------------------------------------------------------------

/// The per-campaign metrics block `/api/meta-ads/campaigns` attaches.
class AdMetrics {
  const AdMetrics({
    required this.spend,
    required this.impressions,
    required this.clicks,
    required this.ctr,
    required this.cpc,
    required this.cpm,
    required this.results,
    required this.cpl,
    required this.resultType,
  });

  const AdMetrics.zero()
    : spend = 0,
      impressions = 0,
      clicks = 0,
      ctr = 0,
      cpc = 0,
      cpm = 0,
      results = 0,
      cpl = null,
      resultType = 'Leads';

  final double spend;
  final int impressions;
  final int clicks;
  final double ctr;
  final double cpc;
  final double cpm;
  final int results;
  final double? cpl;
  final String resultType;

  factory AdMetrics.fromJson(Map<String, dynamic> json) => AdMetrics(
    spend: jDbl(json['spend']),
    impressions: jInt(json['impressions']),
    clicks: jInt(json['clicks']),
    ctr: jDbl(json['ctr']),
    cpc: jDbl(json['cpc']),
    cpm: jDbl(json['cpm']),
    results: jInt(json['results']),
    cpl: jDblN(json['cpl']),
    resultType: _resultLabel(jStrOr(json['resultType'], 'leads')),
  );

  /// The route reports a machine label (`leads`, `whatsapp`); the table prints
  /// the human one directly under the count.
  static String _resultLabel(String raw) {
    final String v = raw.toLowerCase();
    if (v.contains('whatsapp') || v.contains('conversation')) {
      return 'Conversations';
    }
    if (v.contains('lead')) return 'Leads';
    if (v.isEmpty) return 'Leads';
    return raw[0].toUpperCase() + raw.substring(1);
  }
}

/// One row of Meta Ads Manager, exactly as the campaigns route returns it.
class AdCampaign {
  const AdCampaign({
    required this.id,
    required this.name,
    required this.status,
    required this.objective,
    required this.dailyBudget,
    required this.lifetimeBudget,
    required this.budgetRemaining,
    required this.createdTime,
    required this.startTime,
    required this.metrics,
  });

  final String id;
  final String name;
  final String status;
  final String objective;

  /// Meta reports budget in minor units (paise), which the web page divides by
  /// 100 before printing.
  final double? dailyBudget;
  final double? lifetimeBudget;
  final double? budgetRemaining;
  final DateTime? createdTime;
  final DateTime? startTime;
  final AdMetrics metrics;

  bool get isActive => status.toUpperCase() == 'ACTIVE';
  bool get isPaused => status.toUpperCase() == 'PAUSED';

  /// Only ACTIVE and PAUSED may be flipped. Meta also answers ARCHIVED,
  /// DELETED, IN_PROCESS, PENDING_REVIEW and WITH_ISSUES, and treating every
  /// non-ACTIVE state as "off" made the toggle ask Meta to activate a campaign
  /// that was still in review.
  bool get canToggle => isActive || isPaused;

  /// `OUTCOME_LEADS` → `leads`, the chip the web table prints under the name.
  String get objectiveLabel {
    final String v = objective.toUpperCase().replaceFirst('OUTCOME_', '');
    return v.toLowerCase();
  }

  String budgetLabel(String currency) {
    final double? daily = dailyBudget;
    if (daily != null && daily > 0) {
      return '${money(daily / 100, currency)}/day';
    }
    final double? lifetime = lifetimeBudget;
    if (lifetime != null && lifetime > 0) {
      return '${money(lifetime / 100, currency)} total';
    }
    return 'Ad set budget';
  }

  /// Results prefer Meta's conversion count and fall back to the CRM lead count,
  /// which is what the owner actually sees in the CRM.
  int resultsWith(int crmLeads) =>
      metrics.results > 0 ? metrics.results : crmLeads;

  double? cplFor(int crmLeads) {
    final double? direct = metrics.cpl;
    if (direct != null && direct > 0) return direct;
    final int results = resultsWith(crmLeads);
    if (results <= 0 || metrics.spend <= 0) return null;
    return metrics.spend / results;
  }

  factory AdCampaign.fromJson(Map<String, dynamic> json) => AdCampaign(
    id: jStrOr(json['id']),
    name: jStrOr(json['name'], 'Untitled campaign'),
    status: jStrOr(json['status'], 'PAUSED').toUpperCase(),
    objective: jStrOr(json['objective'], 'OUTCOME_LEADS'),
    dailyBudget: jDblN(json['daily_budget']),
    lifetimeBudget: jDblN(json['lifetime_budget']),
    budgetRemaining: jDblN(json['budget_remaining']),
    createdTime: jDate(json['created_time']),
    startTime: jDate(json['start_time']),
    metrics: json['metrics'] is Map<String, dynamic>
        ? AdMetrics.fromJson(json['metrics'] as Map<String, dynamic>)
        : const AdMetrics.zero(),
  );
}

/// The tenant's Meta wiring, read from its `profiles` row the way the web page
/// reads it before any campaign call.
class AdsAccountProfile {
  const AdsAccountProfile({
    required this.businessName,
    required this.currency,
    required this.adAccountId,
    required this.pageId,
    required this.pixelId,
    required this.customDomain,
    required this.catalogueUrl,
    required this.contactNumber,
    required this.whatsappNumbers,
  });

  const AdsAccountProfile.empty()
    : businessName = null,
      currency = 'INR',
      adAccountId = null,
      pageId = null,
      pixelId = null,
      customDomain = null,
      catalogueUrl = null,
      contactNumber = null,
      whatsappNumbers = const <String>[];

  final String? businessName;
  final String currency;
  final String? adAccountId;
  final String? pageId;
  final String? pixelId;
  final String? customDomain;
  final String? catalogueUrl;
  final String? contactNumber;
  final List<String> whatsappNumbers;

  bool get hasAdAccount => (adAccountId ?? '').isNotEmpty;
}

/// `/api/meta-ads/check-account` — the four health tiles plus the warning
/// banners the page renders underneath them.
class AdsAccountHealth {
  const AdsAccountHealth({
    required this.accountStatus,
    required this.hasPaymentMethod,
    required this.balance,
    required this.prepaidBalance,
    required this.fundingSource,
    required this.currency,
    required this.leadgenTosAccepted,
    required this.certificationRequired,
    required this.certificationMessage,
    required this.error,
  });

  final int? accountStatus;
  final bool hasPaymentMethod;
  final double? balance;
  final double? prepaidBalance;
  final String? fundingSource;
  final String? currency;
  final bool leadgenTosAccepted;
  final bool certificationRequired;
  final String? certificationMessage;

  /// Present when Meta refused the health call itself, which blocks a launch.
  final String? error;

  /// Meta still serves ads on these codes; only a genuinely dead account
  /// (2 disabled, 3 unsettled, 101 closed, …) should block a launch.
  static const List<int> launchableStatuses = <int>[1, 7, 8, 9, 100];

  bool get isActive => accountStatus == 1;

  bool get canLaunchAccount {
    final int? code = accountStatus;
    if (code == null) return false;
    return launchableStatuses.contains(code);
  }

  factory AdsAccountHealth.fromJson(Map<String, dynamic> json) {
    final Map<String, dynamic> tos = jMap(json['leadgenTos']);
    final Map<String, dynamic> tosInner = jMap(tos['leadgen_tos']);
    final Map<String, dynamic> funding = jMap(json['funding_source_details']);
    return AdsAccountHealth(
      accountStatus: jIntN(json['account_status']),
      hasPaymentMethod: jBool(json['has_payment_method']),
      balance: jDblN(json['balance']),
      prepaidBalance: jDblN(json['prepaid_balance']),
      fundingSource: jStr(funding['display_string']),
      currency: jStr(json['currency']),
      leadgenTosAccepted: jBool(tosInner['accepted']),
      certificationRequired: jBool(json['certificationRequired']),
      certificationMessage: jStr(json['certificationMessage']),
      error: jStr(json['error']),
    );
  }
}

/// A Meta location — the search-locations route returns exactly these keys.
class LocationOption {
  const LocationOption({
    required this.key,
    required this.name,
    required this.type,
    required this.region,
    required this.countryCode,
  });

  final String key;
  final String name;
  final String type;
  final String? region;
  final String? countryCode;

  String get subtitle {
    final String r = (region ?? '').trim();
    final String c = (countryCode ?? '').trim();
    final String t = type.trim();
    final String where = <String>[if (r.isNotEmpty) r, if (c.isNotEmpty) c]
        .join(', ');
    return where.isEmpty ? '($t)' : '$where ($t)';
  }

  factory LocationOption.fromJson(Map<String, dynamic> json) => LocationOption(
    key: jStrOr(json['key']),
    name: jStrOr(json['name'], 'Unknown location'),
    type: jStrOr(json['type'], 'city'),
    region: jStr(json['region']),
    countryCode: jStr(json['country_code']),
  );
}

/// A city (or region) with its Meta radius, in kilometres.
class MetaLocation {
  const MetaLocation({required this.location, this.radius = 20});

  final LocationOption location;
  final int radius;

  MetaLocation copyWith({int? radius}) =>
      MetaLocation(location: location, radius: radius ?? this.radius);

  Map<String, dynamic> toJson() => <String, dynamic>{
    'location': <String, dynamic>{
      'key': location.key,
      'name': location.name,
      'type': location.type,
      if (location.region != null) 'region': location.region,
      if (location.countryCode != null)
        'country_code': location.countryCode,
    },
    'radius': radius,
  };
}

/// A pin dropped in the map-or-search picker (`components/ads/MapLocationPicker`).
class DroppedPin {
  const DroppedPin({
    required this.id,
    required this.latitude,
    required this.longitude,
    required this.radius,
    required this.name,
    this.address,
  });

  final String id;
  final double latitude;
  final double longitude;
  final int radius;
  final String name;
  final String? address;

  DroppedPin copyWith({int? radius, String? name, String? address}) => DroppedPin(
    id: id,
    latitude: latitude,
    longitude: longitude,
    radius: radius ?? this.radius,
    name: name ?? this.name,
    address: address ?? this.address,
  );

  Map<String, dynamic> toJson() => <String, dynamic>{
    'id': id,
    'latitude': latitude,
    'longitude': longitude,
    'radius': radius,
    'name': name,
    if (address != null) 'address': address,
  };
}

/// One creative attached to a launch, from the library, a campaign-ready batch
/// or a file the owner uploaded.
class SelectedCreative {
  const SelectedCreative({
    required this.uid,
    required this.name,
    required this.previewUrl,
    required this.isVideo,
    this.assetId,
    this.thumbnailUrl,
    this.mappedProductId,
    this.sourceType = 'asset',
  });

  final String uid;
  final String name;
  final String previewUrl;
  final bool isVideo;
  final String? assetId;
  final String? thumbnailUrl;
  final String? mappedProductId;
  final String sourceType;

  SelectedCreative copyWith({String? mappedProductId}) => SelectedCreative(
    uid: uid,
    name: name,
    previewUrl: previewUrl,
    isVideo: isVideo,
    assetId: assetId,
    thumbnailUrl: thumbnailUrl,
    mappedProductId: mappedProductId ?? this.mappedProductId,
    sourceType: sourceType,
  );

  /// The poster a [LazyVideo] shows before it spends a decoder.
  String? get posterUrl => thumbnailUrl ?? (isVideo ? null : previewUrl);
}

/// A Meta custom audience, for the retargeting checklist.
class CustomAudience {
  const CustomAudience({
    required this.id,
    required this.name,
    required this.subtype,
    required this.description,
  });

  final String id;
  final String name;
  final String subtype;
  final String? description;

  factory CustomAudience.fromJson(Map<String, dynamic> json) => CustomAudience(
    id: jStrOr(json['id']),
    name: jStrOr(json['name'], 'Untitled audience'),
    subtype: jStrOr(json['subtype'], 'CUSTOM'),
    description: jStr(json['description']),
  );
}

/// A published landing page the conversions goal can point at
/// (`landing_pages`), which is what supplies the URL, the attached form and the
/// page's own pixel in the web modal.
class LandingPage {
  const LandingPage({
    required this.id,
    required this.slug,
    required this.title,
    required this.formId,
    required this.pixelId,
  });

  final String id;
  final String slug;
  final String title;
  final String? formId;
  final String? pixelId;

  String get label => slug.isNotEmpty ? '/$slug' : title;

  factory LandingPage.fromJson(Map<String, dynamic> json) => LandingPage(
    id: jStrOr(json['id']),
    slug: jStrOr(json['slug'] ?? json['product_name'] ?? json['title']),
    title: jStrOr(json['title'] ?? json['product_name'], 'Landing page'),
    formId: jStr(json['form_id']),
    pixelId: jStr(json['pixel_id']),
  );
}

/// A Meta dataset or pixel on the ad account.
class MetaPixel {
  const MetaPixel({
    required this.id,
    required this.name,
    required this.isDataset,
  });

  final String id;
  final String name;
  final bool isDataset;

  factory MetaPixel.fromJson(Map<String, dynamic> json) => MetaPixel(
    id: jStrOr(json['id']),
    name: jStrOr(json['name'], 'Pixel'),
    isDataset: jBool(json['is_dataset']),
  );

  String get label => '$name ${isDataset ? '📊 (Dataset)' : '🎯 (Pixel)'} ($id)';
}

// ---------------------------------------------------------------------------
// Insights
// ---------------------------------------------------------------------------

/// The summary block of `/api/meta-ads/campaign-insights`.
class AdInsightSummary {
  const AdInsightSummary({
    required this.spend,
    required this.impressions,
    required this.clicks,
    required this.ctr,
    required this.inlineLinkClickCtr,
    required this.cpc,
    required this.cpm,
    required this.leads,
    required this.landingPageViews,
  });

  const AdInsightSummary.zero()
    : spend = 0,
      impressions = 0,
      clicks = 0,
      ctr = 0,
      inlineLinkClickCtr = 0,
      cpc = 0,
      cpm = 0,
      leads = 0,
      landingPageViews = 0;

  final double spend;
  final int impressions;
  final int clicks;
  final double ctr;
  final double inlineLinkClickCtr;
  final double cpc;
  final double cpm;
  final int leads;
  final int landingPageViews;

  double get linkCtr => inlineLinkClickCtr > 0 ? inlineLinkClickCtr : ctr;
  double get costPerResult => leads > 0 ? spend / leads : 0;

  factory AdInsightSummary.fromJson(Map<String, dynamic> json) =>
      AdInsightSummary(
        spend: jDbl(json['spend']),
        impressions: jInt(json['impressions']),
        clicks: jInt(json['clicks']),
        ctr: jDbl(json['ctr']),
        inlineLinkClickCtr: jDbl(json['inlineLinkClickCtr']),
        cpc: jDbl(json['cpc']),
        cpm: jDbl(json['cpm']),
        leads: jInt(json['leads']),
        landingPageViews: jInt(json['landingPageViews']),
      );
}

/// One day of the daily log / trend chart.
class AdDailyPoint {
  const AdDailyPoint({
    required this.date,
    required this.spend,
    required this.impressions,
    required this.clicks,
    required this.ctr,
    required this.inlineLinkClickCtr,
    required this.cpm,
    required this.leads,
    required this.landingPageViews,
  });

  final String date;
  final double spend;
  final int impressions;
  final int clicks;
  final double ctr;
  final double inlineLinkClickCtr;
  final double cpm;
  final int leads;
  final int landingPageViews;

  double get linkCtr => inlineLinkClickCtr > 0 ? inlineLinkClickCtr : ctr;

  DateTime? get when => DateTime.tryParse(date);

  factory AdDailyPoint.fromJson(Map<String, dynamic> json) => AdDailyPoint(
    date: jStrOr(json['date']),
    spend: jDbl(json['spend']),
    impressions: jInt(json['impressions']),
    clicks: jInt(json['clicks']),
    ctr: jDbl(json['ctr']),
    inlineLinkClickCtr: jDbl(json['inlineLinkClickCtr']),
    cpm: jDbl(json['cpm']),
    leads: jInt(json['leads']),
    landingPageViews: jInt(json['landingPageViews']),
  );
}

/// One ad in the creative-performance table.
class AdCreativeInsight {
  const AdCreativeInsight({
    required this.adId,
    required this.adName,
    required this.thumbnail,
    required this.spend,
    required this.clicks,
    required this.ctr,
    required this.inlineLinkClickCtr,
    required this.cpm,
    required this.leads,
  });

  final String adId;
  final String adName;
  final String thumbnail;
  final double spend;
  final int clicks;
  final double ctr;
  final double inlineLinkClickCtr;
  final double cpm;
  final int leads;

  double get linkCtr => inlineLinkClickCtr > 0 ? inlineLinkClickCtr : ctr;
  double? get costPerLead => leads > 0 ? spend / leads : null;

  /// A thumbnail that ends in a video extension is played, not painted.
  bool get isVideo {
    final String t = thumbnail.toLowerCase().split('?').first;
    return t.endsWith('.mp4') || t.endsWith('.mov') || t.endsWith('.webm');
  }

  factory AdCreativeInsight.fromJson(Map<String, dynamic> json) =>
      AdCreativeInsight(
        adId: jStrOr(json['adId']),
        adName: jStrOr(json['adName'], 'Ad'),
        thumbnail: jStrOr(json['thumbnail']),
        spend: jDbl(json['spend']),
        clicks: jInt(json['clicks']),
        ctr: jDbl(json['ctr']),
        inlineLinkClickCtr: jDbl(json['inlineLinkClickCtr']),
        cpm: jDbl(json['cpm']),
        leads: jInt(json['leads']),
      );
}

/// The whole `/api/meta-ads/campaign-insights` payload.
class CampaignInsights {
  const CampaignInsights({
    required this.resultType,
    required this.summary,
    required this.daily,
    required this.creatives,
  });

  final String resultType;
  final AdInsightSummary summary;
  final List<AdDailyPoint> daily;
  final List<AdCreativeInsight> creatives;

  /// WhatsApp campaigns count conversations, not leads.
  bool get isWhatsApp => resultType.toLowerCase().contains('whatsapp');

  String get resultNoun => isWhatsApp ? 'Conversation' : 'Lead';

  factory CampaignInsights.fromJson(Map<String, dynamic> json) =>
      CampaignInsights(
        resultType: jStrOr(json['resultType'], 'leads'),
        summary: AdInsightSummary.fromJson(jMap(json['summary'])),
        daily: jListMaps(json['dailyBreakdown'])
            .map(AdDailyPoint.fromJson)
            .toList(growable: false),
        creatives: jListMaps(json['creativeInsights'])
            .map(AdCreativeInsight.fromJson)
            .toList(growable: false),
      );
}

// ---------------------------------------------------------------------------
// AI diagnosis (`/api/meta-ads/analyze-campaign`)
// ---------------------------------------------------------------------------

/// One creative verdict inside a diagnosis.
class AdCreativeVerdict {
  const AdCreativeVerdict({
    required this.name,
    required this.badge,
    required this.badgeLabel,
    required this.verdict,
    required this.spend,
    required this.ctr,
    required this.cpc,
    required this.leads,
  });

  final String name;
  final String badge;
  final String badgeLabel;
  final String verdict;
  final double spend;
  final double ctr;
  final double cpc;
  final int leads;

  factory AdCreativeVerdict.fromJson(Map<String, dynamic> json) =>
      AdCreativeVerdict(
        name: jStrOr(json['name'], 'Creative'),
        badge: jStrOr(json['badge'], 'steady'),
        badgeLabel: jStrOr(json['badge_label']),
        verdict: jStrOr(json['verdict']),
        spend: jDbl(json['spend']),
        ctr: jDbl(json['ctr']),
        cpc: jDbl(json['cpc']),
        leads: jInt(json['leads']),
      );
}

/// A recommended action, with the 1-click execution the web page offers.
class AdRecommendation {
  const AdRecommendation({
    required this.id,
    required this.priority,
    required this.title,
    required this.reason,
    required this.instruction,
    required this.expectedImpact,
    required this.actionType,
    required this.targetAdId,
    required this.targetAdName,
  });

  final String id;
  final String priority;
  final String title;
  final String? reason;
  final String? instruction;
  final String? expectedImpact;
  final String? actionType;
  final String? targetAdId;
  final String? targetAdName;

  bool get isUrgent => priority.toLowerCase() == 'urgent';
  bool get isHigh => priority.toLowerCase() == 'high';

  /// Only "pause this ad" can be executed from the phone; every other
  /// recommendation is an instruction for Meta Ads Manager.
  bool get canExecute =>
      (actionType ?? '').toUpperCase() == 'PAUSE_AD' &&
      (targetAdId ?? '').isNotEmpty;

  /// The key the screen tracks execution state by.
  String get actionKey => id.isNotEmpty ? id : (targetAdId ?? title);

  factory AdRecommendation.fromJson(Map<String, dynamic> json) =>
      AdRecommendation(
        id: jStrOr(json['id']),
        priority: jStrOr(json['priority'], 'medium'),
        title: jStrOr(json['title'], 'Recommendation'),
        reason: jStr(json['reason']),
        instruction: jStr(json['instruction']),
        expectedImpact: jStr(json['expected_impact']),
        actionType: jStr(json['action_type']),
        targetAdId: jStr(json['target_ad_id']),
        targetAdName: jStr(json['target_ad_name']),
      );
}

/// One saved diagnosis.
class AdAnalysisRecord {
  const AdAnalysisRecord({
    required this.id,
    required this.createdAt,
    required this.analysisText,
    required this.metrics,
    required this.recommendations,
  });

  final String id;
  final DateTime? createdAt;
  final String analysisText;
  final Map<String, dynamic> metrics;
  final List<AdRecommendation> recommendations;

  double get spend => jDbl(metrics['spend']);
  double get ctr => jDbl(metrics['ctr']);
  double get cpc => jDbl(metrics['cpc']);
  double get cpl => jDbl(metrics['cpl']);
  int get leads => jInt(metrics['leads']);
  int get crmLeads => jInt(metrics['crmLeads']);
  bool get isWhatsApp => jBool(metrics['isWhatsApp']);
  String get overallHealth => jStrOr(metrics['overallHealth'], 'watch');

  List<AdCreativeVerdict> get creativeBreakdown =>
      jListMaps(metrics['creativeBreakdown'])
          .map(AdCreativeVerdict.fromJson)
          .toList(growable: false);

  factory AdAnalysisRecord.fromJson(Map<String, dynamic> json) =>
      AdAnalysisRecord(
        id: jStrOr(json['id']),
        createdAt: jDate(json['created_at']),
        analysisText: jStrOr(json['analysis_text']),
        metrics: jMap(json['metrics']),
        recommendations: jListMaps(json['recommendations'])
            .map(AdRecommendation.fromJson)
            .toList(growable: false),
      );
}

// ---------------------------------------------------------------------------
// The Strategist (`/api/meta-ads/optimize-campaign`)
// ---------------------------------------------------------------------------

/// One measured creative inside a strategy analysis.
class AdStrategyCreative {
  const AdStrategyCreative({
    required this.adId,
    required this.adName,
    required this.verdict,
    required this.why,
    required this.spendPaise,
    required this.results,
    required this.ctrPct,
  });

  final String adId;
  final String adName;
  final String verdict;
  final String why;
  final double spendPaise;
  final int results;
  final double? ctrPct;

  double get spend => spendPaise / 100;

  String get verdictLabel => switch (verdict) {
    'winner' => 'Scale this',
    'loser' => 'Stop this',
    'too_early' => 'Too early',
    _ => 'Holding',
  };

  factory AdStrategyCreative.fromJson(Map<String, dynamic> json) =>
      AdStrategyCreative(
        adId: jStrOr(json['adId']),
        adName: jStrOr(json['adName'], 'Ad'),
        verdict: jStrOr(json['verdict'], 'holding'),
        why: jStrOr(json['why']),
        spendPaise: jDbl(json['spendPaise']),
        results: jInt(json['results']),
        ctrPct: jDblN(json['ctrPct']),
      );
}

/// The measured half of the analysis: what the creatives actually did.
class AdStrategyAnalysis {
  const AdStrategyAnalysis({
    required this.window,
    required this.summary,
    required this.creatives,
  });

  const AdStrategyAnalysis.empty()
    : window = '',
      summary = '',
      creatives = const <AdStrategyCreative>[];

  final String window;
  final String summary;
  final List<AdStrategyCreative> creatives;

  bool get isEmpty => window.isEmpty && summary.isEmpty && creatives.isEmpty;

  factory AdStrategyAnalysis.fromJson(Map<String, dynamic> json) =>
      AdStrategyAnalysis(
        window: jStrOr(json['window']),
        summary: jStrOr(json['summary']),
        creatives: jListMaps(json['creatives'])
            .map(AdStrategyCreative.fromJson)
            .toList(growable: false),
      );
}

/// A suggested angle from the Strategist, and — after generation — a generated
/// creative that can be pushed to the campaign.
class AdVariation {
  const AdVariation({
    required this.title,
    required this.imagePrompt,
    required this.headline,
    required this.primaryText,
    required this.description,
    required this.imageUrl,
    required this.caption,
    required this.assetId,
    required this.isVideo,
  });

  final String title;
  final String imagePrompt;
  final String headline;
  final String primaryText;
  final String description;
  final String imageUrl;
  final String caption;
  final String assetId;
  final bool isVideo;

  factory AdVariation.fromJson(Map<String, dynamic> json) => AdVariation(
    title: jStrOr(json['title'], 'Variation'),
    imagePrompt: jStrOr(json['image_prompt']),
    headline: jStrOr(json['headline']),
    primaryText: jStrOr(json['primary_text']),
    description: jStrOr(json['description']),
    imageUrl: jStrOr(json['image_url'] ?? json['url']),
    caption: jStrOr(json['caption']),
    assetId: jStrOr(json['asset_id'] ?? json['id']),
    isVideo: jBool(json['is_video']) ||
        jStrOr(json['type']).toLowerCase() == 'video',
  );

  Map<String, dynamic> toPushPayload() => <String, dynamic>{
    if (assetId.isNotEmpty) 'asset_id': assetId,
    if (assetId.isNotEmpty) 'id': assetId,
    'title': title,
    'headline': headline,
    'primary_text': primaryText,
    'description': description,
    'caption': caption,
    'image_url': imageUrl,
    'url': imageUrl,
    'type': isVideo ? 'video' : 'image',
  };
}

// ---------------------------------------------------------------------------
// Leads
// ---------------------------------------------------------------------------

/// A CRM lead that a campaign produced (`CampaignLeadsModal`).
class CampaignLead {
  const CampaignLead({
    required this.id,
    required this.name,
    required this.phone,
    required this.email,
    required this.stage,
    required this.assignedTo,
    required this.createdAt,
    required this.notes,
    required this.lastRemark,
  });

  final String id;
  final String name;
  final String? phone;
  final String? email;
  final String stage;
  final String? assignedTo;
  final DateTime? createdAt;
  final String? notes;
  final String? lastRemark;

  String get displayName => name.trim().isEmpty ? 'Anonymous Lead' : name;

  /// Digits only, for the `wa.me` and `tel:` links.
  String get dialable => (phone ?? '').replaceAll(RegExp(r'[^\d+]'), '');

  factory CampaignLead.fromJson(Map<String, dynamic> json) {
    final Map<String, dynamic> cf = jMap(json['custom_fields']);
    final String? remark =
        jStr(cf['last_remark']) ??
        jStr(cf['last_followup_remark']) ??
        jStr(json['notes']);
    return CampaignLead(
      id: jStrOr(json['id']),
      name: jStrOr(json['name']),
      phone: jStr(json['phone']),
      email: jStr(json['email']),
      stage: jStrOr(json['pipeline_stage'] ?? json['status'], 'New Lead'),
      assignedTo: jStr(json['assigned_to']),
      createdAt: jDate(json['created_at']),
      notes: jStr(json['notes']),
      lastRemark: remark,
    );
  }
}

// ---------------------------------------------------------------------------
// Launch job
// ---------------------------------------------------------------------------

/// `/api/meta-ads/campaign-job-status`.
class LaunchJob {
  const LaunchJob({required this.status, required this.message});

  final String status;
  final String message;

  bool get isComplete => status == 'completed';
  bool get isFailed => status == 'failed' || status == 'unknown';

  factory LaunchJob.fromJson(Map<String, dynamic> json) => LaunchJob(
    status: jStrOr(json['status'], 'unknown'),
    message: jStrOr(json['message']),
  );
}

// ---------------------------------------------------------------------------
// The closed vocabularies — a port of `lib/ads/campaign-plan.ts`
// ---------------------------------------------------------------------------

/// A standard lead-form field. `id` is what the modal stores, `label` is what we
/// call it, and `metaLabel` is what Meta draws on the form itself.
class LeadFormFieldDef {
  const LeadFormFieldDef({
    required this.id,
    required this.label,
    required this.metaLabel,
    this.hint,
  });

  final String id;
  final String label;
  final String metaLabel;
  final String? hint;
}

const List<LeadFormFieldDef> leadFormFields = <LeadFormFieldDef>[
  LeadFormFieldDef(id: 'FULL_NAME', label: 'Full Name', metaLabel: 'Full name'),
  LeadFormFieldDef(
    id: 'PHONE',
    label: 'WhatsApp Number',
    metaLabel: 'Phone number',
    hint: 'Meta calls this "Phone number"; it captures the mobile with country '
        'code, which is what the WhatsApp follow-up uses.',
  ),
  LeadFormFieldDef(id: 'CITY', label: 'City', metaLabel: 'City'),
  LeadFormFieldDef(id: 'EMAIL', label: 'Email', metaLabel: 'Email'),
  LeadFormFieldDef(id: 'STATE', label: 'State', metaLabel: 'State'),
  LeadFormFieldDef(id: 'ZIP', label: 'Postal Code', metaLabel: 'Zip'),
  LeadFormFieldDef(id: 'COUNTRY', label: 'Country', metaLabel: 'Country'),
  LeadFormFieldDef(
    id: 'COMPANY_NAME',
    label: 'Company',
    metaLabel: 'Company name',
  ),
  LeadFormFieldDef(id: 'JOB_TITLE', label: 'Job Title', metaLabel: 'Job title'),
  LeadFormFieldDef(
    id: 'DATE_TIME',
    label: 'Preferred Date & Time',
    metaLabel: 'Date / time',
  ),
];

/// Name + mobile + city, and deliberately not email: the email field is the
/// single biggest drop-off on an instant form, and every downstream step here
/// keys off the phone number and the city.
const List<String> defaultLeadFormFields = <String>[
  'FULL_NAME',
  'PHONE',
  'CITY',
];

LeadFormFieldDef? leadFormField(String id) {
  final String key = id.toUpperCase();
  for (final LeadFormFieldDef f in leadFormFields) {
    if (f.id == key) return f;
  }
  return null;
}

/// What Meta optimises for — the goal picker at the top of Campaign Settings.
class CampaignGoalDef {
  const CampaignGoalDef({
    required this.id,
    required this.label,
    required this.blurb,
    required this.campaignType,
  });

  final String id;
  final String label;
  final String blurb;

  /// Which destination the goal implies. The goal can never disagree with it.
  final String campaignType;
}

const List<CampaignGoalDef> campaignGoals = <CampaignGoalDef>[
  CampaignGoalDef(
    id: 'leads',
    label: 'Leads',
    blurb: 'An instant form on Facebook. Meta finds people who fill it in.',
    campaignType: 'instant_form',
  ),
  CampaignGoalDef(
    id: 'quality_leads',
    label: 'High-intent leads',
    blurb: 'Same instant form, but Meta optimises for leads that qualify — '
        'fewer, better.',
    campaignType: 'instant_form',
  ),
  CampaignGoalDef(
    id: 'conversions',
    label: 'Conversions',
    blurb: 'Send traffic to your site and optimise for a real conversion event '
        'on your pixel.',
    campaignType: 'website_conversion',
  ),
  CampaignGoalDef(
    id: 'whatsapp',
    label: 'WhatsApp chats',
    blurb: 'The ad opens a WhatsApp conversation with your number.',
    campaignType: 'whatsapp_chat',
  ),
];

/// Meta's own `custom_event_type` values — a typo here is an API error, so the
/// list is closed and the server re-validates against it.
class ConversionEventDef {
  const ConversionEventDef({
    required this.value,
    required this.label,
    this.hint,
  });

  final String value;
  final String label;
  final String? hint;

  String get optionLabel => hint == null ? label : '$label — $hint';
}

const List<ConversionEventDef> conversionEvents = <ConversionEventDef>[
  ConversionEventDef(
    value: 'LEAD',
    label: 'Lead',
    hint: 'Form submit, enquiry or callback request',
  ),
  ConversionEventDef(
    value: 'COMPLETE_REGISTRATION',
    label: 'Complete registration',
    hint: 'Sign-up finished',
  ),
  ConversionEventDef(
    value: 'CONTACT',
    label: 'Contact',
    hint: 'Phone, WhatsApp or email click',
  ),
  ConversionEventDef(
    value: 'SCHEDULE',
    label: 'Schedule',
    hint: 'Site visit or appointment booked',
  ),
  ConversionEventDef(
    value: 'SUBMIT_APPLICATION',
    label: 'Submit application',
    hint: 'Application sent',
  ),
  ConversionEventDef(
    value: 'PURCHASE',
    label: 'Purchase',
    hint: 'Booking amount or payment',
  ),
  ConversionEventDef(
    value: 'INITIATE_CHECKOUT',
    label: 'Initiate checkout',
    hint: 'Checkout started',
  ),
  ConversionEventDef(
    value: 'ADD_TO_CART',
    label: 'Add to cart',
    hint: 'Shortlist / cart added',
  ),
  ConversionEventDef(
    value: 'VIEW_CONTENT',
    label: 'View content',
    hint: 'Key page viewed',
  ),
  ConversionEventDef(
    value: 'SUBSCRIBE',
    label: 'Subscribe',
    hint: 'Paid or trial subscription started',
  ),
];

String normaliseConversionEvent(String raw) {
  final String v = raw.trim().toUpperCase();
  for (final ConversionEventDef e in conversionEvents) {
    if (e.value == v) return v;
  }
  return 'LEAD';
}

/// A custom question the client adds on top of the standard fields.
class CustomQuestion {
  const CustomQuestion({
    required this.label,
    required this.type,
    this.options = const <String>[],
  });

  final String label;

  /// `SHORT_ANSWER` or `MULTIPLE_CHOICE`.
  final String type;
  final List<String> options;

  bool get isChoice => type == 'MULTIPLE_CHOICE';

  Map<String, dynamic> toJson() => <String, dynamic>{
    'label': label,
    'type': type,
    if (options.isNotEmpty) 'options': options,
  };

  factory CustomQuestion.fromJson(Map<String, dynamic> json) => CustomQuestion(
    label: jStrOr(json['label']),
    type: jStrOr(json['type'], 'SHORT_ANSWER'),
    options: jListStrs(json['options']),
  );
}

/// The four question presets the web page offers as chips.
class QuestionPreset {
  const QuestionPreset({required this.key, required this.label});

  final String key;
  final String label;
}

const List<QuestionPreset> questionPresets = <QuestionPreset>[
  QuestionPreset(key: 'budget', label: 'Budget'),
  QuestionPreset(key: 'type', label: 'Property Type'),
  QuestionPreset(key: 'timeline', label: 'Timeline'),
  QuestionPreset(key: 'visit', label: 'Visit Time'),
];

/// The preset bodies, copied from the web page's `handleAddPresetQuestion`.
CustomQuestion questionPreset(String key) => switch (key) {
  'budget' => const CustomQuestion(
    label: 'What is your budget?',
    type: 'MULTIPLE_CHOICE',
    options: <String>[
      'Under 50 Lacs',
      '50 Lacs - 1 Cr',
      '1 Cr - 2 Cr',
      'Above 2 Cr',
    ],
  ),
  'type' => const CustomQuestion(
    label: 'What kind of property are you looking for?',
    type: 'MULTIPLE_CHOICE',
    options: <String>['Apartment', 'Villa', 'Plot', 'Commercial'],
  ),
  'timeline' => const CustomQuestion(
    label: 'When are you planning to buy?',
    type: 'MULTIPLE_CHOICE',
    options: <String>['Immediately', 'Within 3 months', 'Within 6 months', 'Just exploring'],
  ),
  'visit' => const CustomQuestion(
    label: 'When would you like to visit the site?',
    type: 'MULTIPLE_CHOICE',
    options: <String>['Today', 'Tomorrow', 'This weekend', 'Weekday evening'],
  ),
  _ => const CustomQuestion(label: '', type: 'SHORT_ANSWER'),
};

/// The audience choices the ad set offers.
const List<String> genderOptions = <String>['All', 'Male', 'Female'];

/// The date presets the toolbar and the stats sheet share. `value` is the Meta
/// `date_preset`; `label` is the web menu copy.
class DatePreset {
  const DatePreset({required this.value, required this.label});

  final String value;
  final String label;
}

const List<DatePreset> campaignDatePresets = <DatePreset>[
  DatePreset(value: 'maximum', label: 'Lifetime (All Time)'),
  DatePreset(value: 'today', label: 'Today'),
  DatePreset(value: 'yesterday', label: 'Yesterday'),
  DatePreset(value: 'last_7d', label: 'Last 7 Days'),
  DatePreset(value: 'last_14d', label: 'Last 14 Days'),
  DatePreset(value: 'last_30d', label: 'Last 30 Days'),
  DatePreset(value: 'this_month', label: 'This Month'),
  DatePreset(value: 'last_month', label: 'Last Month'),
  DatePreset(value: 'custom', label: 'Custom Range…'),
];

/// The shorter list the campaign stats sheet offers.
const List<DatePreset> statsDatePresets = <DatePreset>[
  DatePreset(value: 'maximum', label: 'All Time'),
  DatePreset(value: 'today', label: 'Today'),
  DatePreset(value: 'yesterday', label: 'Yesterday'),
  DatePreset(value: 'last_7d', label: 'Last 7 Days'),
  DatePreset(value: 'last_30d', label: 'Last 30 Days'),
  DatePreset(value: 'this_month', label: 'This Month'),
  DatePreset(value: 'custom', label: 'Custom'),
];

/// How the campaign list orders, as the web sort menu words it.
class CampaignSort {
  const CampaignSort({required this.value, required this.label});

  final String value;
  final String label;
}

const List<CampaignSort> campaignSorts = <CampaignSort>[
  CampaignSort(value: 'active', label: 'Active First'),
  CampaignSort(value: 'spend_high', label: 'Spend: High to Low'),
  CampaignSort(value: 'results_high', label: 'Results: Most Leads'),
  CampaignSort(value: 'cpl_low', label: 'CPL: Lowest Cost'),
  CampaignSort(value: 'newest', label: 'Newest Created'),
  CampaignSort(value: 'name_asc', label: 'Name: A to Z'),
];

/// Rows per page — the web footer's dropdown.
const List<int> pageSizes = <int>[10, 20, 50, 100];
