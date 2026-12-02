import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:supabase_flutter/supabase_flutter.dart';

import '../../core/providers.dart';
import '../../core/utils/json.dart';
import '../../data/models/comms.dart';
import '../../data/remote/nobo_http.dart';
import '../../data/repositories/nobo_failure.dart';
import '../../data/repositories/workspace_repository.dart';
import 'ads_models.dart';

/// Every route and table the AI Ads Manager reads.
///
/// The screen never builds a URL: this class is the one place that knows the
/// path, the query parameter names and the shape each route answers with, which
/// is what keeps the native screen from drifting away from
/// `app/dashboard/ads/page.tsx`. All of them are the web page's own calls:
///
///   GET  /api/meta-ads/campaigns            — the list, with live metrics
///   GET  /api/meta-ads/check-account        — account health and funds
///   GET  /api/meta-ads/campaign-insights    — one campaign's performance
///   GET  /api/meta-ads/analyze-campaign     — saved AI diagnoses
///   POST /api/meta-ads/analyze-campaign     — run a new one
///   GET  /api/meta-ads/custom-audiences     — the retargeting checklist
///   GET  /api/meta-ads/search-locations     — Meta geolocation search
///   POST /api/meta-ads/update-status        — pause / activate
///   POST /api/meta-ads/delete-campaign      — permanent delete
///   GET  /api/meta-ads/campaign-job-status  — launch progress
///   POST /api/meta-ads/launch-campaign      — launch an instant-form campaign
///   POST /api/meta-ads/launch-remarketing   — launch from a source campaign
///   POST /api/facebook/pixels               — datasets and pixels on the account
///   POST /api/meta-ads/confirm-leadgen-tos  — "I have already accepted"
///   POST /api/meta-ads/optimize-campaign    — Strategist: analyse, generate
///   POST /api/meta-ads/push-optimized-ads   — push generated ads to the campaign
class AdsApi {
  AdsApi({
    required NoboHttp http,
    required SupabaseClient db,
    required WorkspaceRepository workspace,
  }) : _http = http,
       _db = db,
       _workspace = workspace;

  final NoboHttp _http;
  final SupabaseClient _db;
  final WorkspaceRepository _workspace;

  // ---------------------------------------------------------------------
  // The tenant's Meta wiring
  // ---------------------------------------------------------------------

  /// The columns the web page reads from `profiles` before anything else.
  ///
  /// [NoboProfile] deliberately carries only what the shell needs, so the ads
  /// page reads its own row: the ad account, the page, the pixel, the currency
  /// and the numbers a WhatsApp campaign can start from.
  Future<AdsAccountProfile> accountProfile() async {
    try {
      final String owner = await _workspace.workspaceOwnerId();
      final Map<String, dynamic> row = await _db
          .from('profiles')
          .select(
            'business_name, currency, ad_account_id, selected_page_id, '
            'pixel_id, custom_domain, contact_number, whatsapp_phone_number, '
            'business_info',
          )
          .eq('id', owner)
          .single();

      String? pageId = jStr(row['selected_page_id']);
      if (pageId == null || pageId.isEmpty) {
        // The web page falls back to the first connected Page in business_info.
        final Map<String, dynamic> info = jMap(row['business_info']);
        final List<Map<String, dynamic>> pages = jListMaps(info['selected_pages']);
        if (pages.isNotEmpty) pageId = jStr(pages.first['id']);
      }

      final String? domain = jStr(row['custom_domain']);
      final String? contact = jStr(row['contact_number']);
      final String? whatsapp = jStr(row['whatsapp_phone_number']);

      return AdsAccountProfile(
        businessName: jStr(row['business_name']),
        currency: jStrOr(row['currency'], 'INR'),
        adAccountId: jStr(row['ad_account_id']),
        pageId: pageId,
        pixelId: jStr(row['pixel_id']),
        customDomain: domain,
        catalogueUrl: domain != null && domain.isNotEmpty
            ? 'https://$domain'
            : 'https://app.nobogent.com/shared/$owner',
        contactNumber: contact,
        whatsappNumbers: <String>{
          if (whatsapp != null && whatsapp.isNotEmpty) whatsapp,
          if (contact != null && contact.isNotEmpty) contact,
        }.toList(growable: false),
      );
    } catch (e) {
      debugPrint('AdsApi.accountProfile: $e');
      return const AdsAccountProfile.empty();
    }
  }

  // ---------------------------------------------------------------------
  // Campaigns
  // ---------------------------------------------------------------------

  Future<List<AdCampaign>> campaigns({
    required String datePreset,
    String since = '',
    String until = '',
  }) async {
    final Map<String, String> query = <String, String>{
      'date_preset': datePreset.isEmpty ? 'maximum' : datePreset,
      if (since.isNotEmpty) 'since': since,
      if (until.isNotEmpty) 'until': until,
    };
    final Map<String, dynamic> body = await _http.getJson(
      '/api/meta-ads/campaigns',
      query: query,
    );
    final Object? rows = body['campaigns'];
    if (rows is! List) {
      throw const FormatException('The campaign list came back unreadable.');
    }
    return rows
        .whereType<Map<String, dynamic>>()
        .map(AdCampaign.fromJson)
        .where((AdCampaign c) => c.id.isNotEmpty)
        .toList(growable: false);
  }

  /// The workspace's own `campaigns` rows, mapped into the same view model.
  ///
  /// This is the fallback for an account whose Meta wiring is not connected yet
  /// (the campaigns route answers `{campaigns: []}` there) and it is also what
  /// the demo build shows. It cannot carry live metrics, which is why the screen
  /// labels such rows honestly.
  List<AdCampaign> fromWorkspaceRows(List<NoboCampaign> rows) =>
      workspaceRowsToCampaigns(rows);

  /// How many CRM leads each campaign produced.
  ///
  /// The web page counts `leads` rows by `campaign_id` and, because older rows
  /// predate that column, by `ad_name`/`form_name` containing the campaign name.
  Future<Map<String, int>> leadCounts(List<AdCampaign> campaigns) async {
    if (campaigns.isEmpty) return <String, int>{};
    try {
      final String owner = await _workspace.workspaceOwnerId();
      final List<Map<String, dynamic>> rows = await _db
          .from('leads')
          .select('campaign_id, ad_name, form_name')
          .eq('user_id', owner)
          .order('created_at', ascending: false)
          .limit(4000);

      final Map<String, int> counts = <String, int>{};
      for (final AdCampaign c in campaigns) {
        final String name = c.name.toLowerCase();
        int n = 0;
        for (final Map<String, dynamic> lead in rows) {
          final String id = jStrOr(lead['campaign_id']);
          if (id.isNotEmpty && id == c.id) {
            n++;
            continue;
          }
          if (name.isEmpty) continue;
          final String adName = jStrOr(lead['ad_name']).toLowerCase();
          final String formName = jStrOr(lead['form_name']).toLowerCase();
          if ((adName.isNotEmpty && adName.contains(name)) ||
              (formName.isNotEmpty && formName.contains(name))) {
            n++;
          }
        }
        counts[c.id] = n;
      }
      return counts;
    } catch (e) {
      debugPrint('AdsApi.leadCounts: $e');
      return <String, int>{};
    }
  }

  // ---------------------------------------------------------------------
  // Leads a campaign produced
  // ---------------------------------------------------------------------

  /// The CRM leads for one campaign — `CampaignLeadsModal`'s query.
  ///
  /// Two rules come straight from the web component, and both matter:
  ///
  ///  * the read is scoped to the workspace, because a Meta campaign id can
  ///    reappear under a different tenant and the panel used to mix the two;
  ///  * rows are matched by `campaign_id` first and, for the older leads that
  ///    predate that column, by `ad_name`/`form_name` containing the campaign
  ///    name.
  Future<List<CampaignLead>> campaignLeads({
    required String campaignId,
    required String campaignName,
    int limit = 300,
  }) async {
    try {
      final String owner = await _workspace.workspaceOwnerId();
      const String columns =
          'id, name, phone, email, status, pipeline_stage, assigned_to, '
          'created_at, notes, campaign_id, form_name, ad_name, custom_fields';

      final List<Map<String, dynamic>> direct = await _db
          .from('leads')
          .select(columns)
          .eq('user_id', owner)
          .eq('campaign_id', campaignId)
          .order('created_at', ascending: false)
          .limit(limit);

      List<Map<String, dynamic>> rows = direct;
      if (rows.isEmpty && campaignName.trim().isNotEmpty) {
        final String safe = campaignName
            .replaceAll(RegExp(r'[,&%]'), ' ')
            .replaceAll(RegExp(r'\s+'), ' ')
            .trim();
        rows = await _db
            .from('leads')
            .select(columns)
            .eq('user_id', owner)
            .or(
              'form_name.ilike.%$safe%,ad_name.ilike.%$safe%,'
              'notes.ilike.%$safe%',
            )
            .order('created_at', ascending: false)
            .limit(limit);
      }

      return rows
          .map(CampaignLead.fromJson)
          .where((CampaignLead l) => l.id.isNotEmpty)
          .toList(growable: false);
    } catch (e) {
      throw mapError(e);
    }
  }

  /// Reassigns a lead to a team member (or to nobody).
  Future<void> assignLead(String leadId, String? agentId) async {
    try {
      await _db
          .from('leads')
          .update(<String, dynamic>{'assigned_to': agentId})
          .eq('id', leadId);
    } catch (e) {
      throw mapError(e);
    }
  }

  Future<List<Map<String, dynamic>>> teamMembers() =>
      _workspace.teamMembers();

  // ---------------------------------------------------------------------
  // Account health
  // ---------------------------------------------------------------------

  Future<AdsAccountHealth> accountHealth({
    required String adAccountId,
    String? pageId,
  }) async {
    final Map<String, dynamic> body = await _http.getJson(
      '/api/meta-ads/check-account',
      query: <String, String>{
        'adAccountId': adAccountId,
        if (pageId != null && pageId.isNotEmpty) 'pageId': pageId,
      },
    );
    return AdsAccountHealth.fromJson(body);
  }

  /// The "I've already accepted" button on the outstanding Lead Ads TOS banner.
  Future<void> confirmLeadgenTos({String? pageId}) async {
    await _http.postJson('/api/meta-ads/confirm-leadgen-tos', <String, dynamic>{
      if (pageId != null && pageId.isNotEmpty) 'pageId': pageId,
    });
  }

  // ---------------------------------------------------------------------
  // Creatives, pixels and audiences
  // ---------------------------------------------------------------------

  Future<List<MetaPixel>> pixels(String adAccountId) async {
    final Map<String, dynamic> body = await _http.postJson(
      '/api/facebook/pixels',
      <String, dynamic>{'adAccountId': adAccountId},
    );
    return jListMaps(
      body['pixels'],
    ).map(MetaPixel.fromJson).where((MetaPixel p) => p.id.isNotEmpty).toList(
      growable: false,
    );
  }

  /// `Auto-Create` — the web page's one-click dataset creation.
  Future<void> createPixel(String adAccountId) async {
    await _http.postJson('/api/meta-ads/create-pixel', <String, dynamic>{
      'adAccountId': adAccountId,
    });
  }

  Future<List<CustomAudience>> customAudiences() async {
    final Map<String, dynamic> body = await _http.getJson(
      '/api/meta-ads/custom-audiences',
    );
    return jListMaps(
      body['audiences'],
    ).map(CustomAudience.fromJson).where((CustomAudience a) => a.id.isNotEmpty).toList(
      growable: false,
    );
  }

  /// Published landing pages and their qualification-form names.
  ///
  /// The conversions goal picks a page, and the page carries its own URL, the
  /// form that qualifies the lead and — when it has one — the pixel the ad should
  /// attribute conversions to. Same two tables the web modal reads.
  Future<({List<LandingPage> pages, Map<String, String> formNames})>
  landingPages() async {
    try {
      final String owner = await _workspace.workspaceOwnerId();
      final List<Map<String, dynamic>> pageRows = await _db
          .from('landing_pages')
          .select('id, slug, title, product_name, form_id, pixel_id, created_at')
          .eq('user_id', owner)
          .order('created_at', ascending: false)
          .limit(200);
      Map<String, String> names = <String, String>{};
      try {
        final List<Map<String, dynamic>> formRows = await _db
            .from('qualification_forms')
            .select('id, name')
            .eq('user_id', owner)
            .limit(200);
        names = <String, String>{
          for (final Map<String, dynamic> row in formRows)
            if (jStrOr(row['id']).isNotEmpty)
              jStrOr(row['id']): jStrOr(row['name'], 'Qualification form'),
        };
      } catch (e) {
        debugPrint('AdsApi.landingPages forms: $e');
      }
      return (
        pages: pageRows
            .map(LandingPage.fromJson)
            .where((LandingPage p) => p.id.isNotEmpty)
            .toList(growable: false),
        formNames: names,
      );
    } catch (e) {
      debugPrint('AdsApi.landingPages: $e');
      return (
        pages: const <LandingPage>[],
        formNames: const <String, String>{},
      );
    }
  }

  Future<List<LocationOption>> searchLocations(String query) async {
    if (query.trim().length < 3) return const <LocationOption>[];
    final Map<String, dynamic> body = await _http.getJson(
      '/api/meta-ads/search-locations',
      query: <String, String>{'q': query.trim()},
    );
    return jListMaps(
      body['data'],
    ).map(LocationOption.fromJson).where((LocationOption l) => l.key.isNotEmpty).toList(
      growable: false,
    );
  }

  // ---------------------------------------------------------------------
  // Status changes
  // ---------------------------------------------------------------------

  Future<void> updateStatus({
    required String campaignId,
    required String newStatus,
  }) async {
    await _http.postJson('/api/meta-ads/update-status', <String, dynamic>{
      'campaignId': campaignId,
      'newStatus': newStatus,
    });
  }

  Future<void> deleteCampaign(String campaignId) async {
    final Map<String, dynamic> body = await _http.postJson(
      '/api/meta-ads/delete-campaign',
      <String, dynamic>{'campaignId': campaignId},
    );
    if (!jBool(body['success'])) {
      throw FormatException(jStrOr(body['error'], 'Failed to delete campaign'));
    }
  }

  // ---------------------------------------------------------------------
  // Insights and diagnosis
  // ---------------------------------------------------------------------

  Future<CampaignInsights> insights({
    required String campaignId,
    required String datePreset,
    String since = '',
    String until = '',
  }) async {
    final Map<String, String> query = <String, String>{'campaignId': campaignId};
    if (datePreset == 'custom') {
      if (since.isNotEmpty) query['since'] = since;
      if (until.isNotEmpty) query['until'] = until;
    } else {
      query['datePreset'] = datePreset;
    }
    final Map<String, dynamic> body = await _http.getJson(
      '/api/meta-ads/campaign-insights',
      query: query,
    );
    final String? error = jStr(body['error']);
    if (error != null) throw FormatException(error);
    return CampaignInsights.fromJson(body);
  }

  Future<List<AdAnalysisRecord>> analysisHistory(String campaignId) async {
    final Map<String, dynamic> body = await _http.getJson(
      '/api/meta-ads/analyze-campaign',
      query: <String, String>{'campaignId': campaignId},
    );
    final String? error = jStr(body['error']);
    if (error != null) throw FormatException(error);
    return jListMaps(
      body['history'],
    ).map(AdAnalysisRecord.fromJson).where((AdAnalysisRecord a) => a.id.isNotEmpty).toList(
      growable: false,
    );
  }

  Future<void> runAnalysis(String campaignId) async {
    final Map<String, dynamic> body = await _http.postJson(
      '/api/meta-ads/analyze-campaign',
      <String, dynamic>{'campaignId': campaignId},
    );
    final String? error = jStr(body['error']);
    if (error != null) throw FormatException(error);
  }

  // ---------------------------------------------------------------------
  // Launch
  // ---------------------------------------------------------------------

  Future<LaunchJob> jobStatus(String jobId) async {
    final Map<String, dynamic> body = await _http.getJson(
      '/api/meta-ads/campaign-job-status',
      query: <String, String>{'jobId': jobId},
    );
    return LaunchJob.fromJson(body);
  }

  /// Launch a campaign.
  ///
  /// The web page posts a `FormData`; the route also accepts JSON and reads the
  /// same field names, so this sends JSON with the names the route's JSON branch
  /// expects — `adCopyJson`/`adCopiesJson` rather than `adCopy`/`adCopies`, and
  /// `dailyBudget` rather than `dailyBudgetINR`.
  Future<Map<String, dynamic>> launch(AdsLaunchPayload payload) {
    final String path = payload.sourceCampaignId == null
        ? '/api/meta-ads/launch-campaign'
        : '/api/meta-ads/launch-remarketing';
    return _http.postJson(path, payload.toJson());
  }

  // ---------------------------------------------------------------------
  // The Strategist
  // ---------------------------------------------------------------------

  /// `step: 'analyze'` — measure the creatives and ask for angles.
  Future<AdStrategyResult> analyseForStrategy(
    String campaignId, {
    String style = 'hyper',
    String userInstructions = '',
  }) async {
    final Map<String, dynamic> body = await _http.postJson(
      '/api/meta-ads/optimize-campaign',
      <String, dynamic>{
        'campaignId': campaignId,
        'step': 'analyze',
        'style': style,
        'userInstructions': userInstructions,
      },
    );
    return AdStrategyResult.fromJson(body);
  }

  /// `step: 'generate'` — render the selected angles into creatives.
  Future<String> generateStrategyCreatives({
    required String campaignId,
    required List<AdVariation> variations,
    required List<String> winningImageUrls,
    required int count,
    required String style,
    required String userInstructions,
  }) async {
    final Map<String, dynamic> body = await _http.postJson(
      '/api/meta-ads/optimize-campaign',
      <String, dynamic>{
        'campaignId': campaignId,
        'step': 'generate',
        'variations': variations
            .map(
              (AdVariation v) => <String, dynamic>{
                'title': v.title,
                'image_prompt': v.imagePrompt,
              },
            )
            .toList(growable: false),
        'winningImageUrls': winningImageUrls,
        'count': count,
        'style': style,
        'userInstructions': userInstructions,
      },
    );
    final String batchId = jStrOr(body['batchId']);
    if (batchId.isEmpty) {
      throw FormatException(jStrOr(body['error'], 'Generation did not start.'));
    }
    return batchId;
  }

  /// The creatives a generation batch produced.
  ///
  /// The web page polls `assets` by `master_creative_id`, which is the batch id
  /// the generate step returns. There is no repository method for this read, so
  /// it goes through PostgREST directly, scoped to the signed-in owner.
  Future<List<AdVariation>> batchAssets(String batchId) async {
    try {
      final String owner = await _workspace.workspaceOwnerId();
      final List<Map<String, dynamic>> rows = await _db
          .from('assets')
          .select('id, url, type, caption, created_at')
          .eq('user_id', owner)
          .eq('master_creative_id', batchId)
          .order('created_at', ascending: false);
      return rows.map((Map<String, dynamic> row) {
        final String caption = jStrOr(row['caption']);
        final List<String> parts = caption.split('\n\n');
        return AdVariation(
          title: 'Generated Variation',
          imagePrompt: '',
          headline: parts.isNotEmpty && parts.first.isNotEmpty
              ? parts.first
              : 'AI Variation',
          primaryText: parts.length > 1 ? parts[1] : '',
          description: parts.length > 2 ? parts.sublist(2).join('\n\n') : '',
          imageUrl: jStrOr(row['url']),
          caption: caption,
          assetId: jStrOr(row['id']),
          isVideo: jStrOr(row['type']).toLowerCase() == 'video',
        );
      }).where((AdVariation v) => v.imageUrl.isNotEmpty).toList(growable: false);
    } catch (e) {
      debugPrint('AdsApi.batchAssets: $e');
      return const <AdVariation>[];
    }
  }

  /// Push generated creatives to a live campaign as new ads.
  Future<int> pushOptimizedAds({
    required String campaignId,
    required List<AdVariation> assets,
    String? leadFormId,
  }) async {
    final Map<String, dynamic> body = await _http.postJson(
      '/api/meta-ads/push-optimized-ads',
      <String, dynamic>{
        'campaignId': campaignId,
        'selectedAssets': assets
            .map((AdVariation v) => v.toPushPayload())
            .toList(growable: false),
        'leadFormId': leadFormId,
      },
    );
    final String? error = jStr(body['error']);
    if (error != null) throw FormatException(error);
    return jInt(body['pushedCount']);
  }
}

/// What `/api/meta-ads/optimize-campaign` answers to an `analyze` step.
class AdStrategyResult {
  const AdStrategyResult({
    required this.status,
    required this.message,
    required this.insight,
    required this.analysis,
    required this.variations,
    required this.winningImageUrls,
    required this.leadFormId,
  });

  const AdStrategyResult.error(String message)
    : status = 'error',
      message = message,
      insight = '',
      analysis = const AdStrategyAnalysis.empty(),
      variations = const <AdVariation>[],
      winningImageUrls = const <String>[],
      leadFormId = null;

  final String status;
  final String message;
  final String insight;
  final AdStrategyAnalysis analysis;
  final List<AdVariation> variations;
  final List<String> winningImageUrls;
  final String? leadFormId;

  bool get isSuccess => status == 'success';

  /// The route answers `insufficient_data` when the campaign has not delivered
  /// enough to judge — which is information, not a failure.
  bool get hasInsufficientData => status == 'insufficient_data';

  factory AdStrategyResult.fromJson(Map<String, dynamic> json) =>
      AdStrategyResult(
        status: jStrOr(json['status'], 'error'),
        message: jStrOr(json['message'] ?? json['error']),
        insight: jStrOr(json['insight']),
        analysis: json['analysis'] is Map<String, dynamic>
            ? AdStrategyAnalysis.fromJson(json['analysis'] as Map<String, dynamic>)
            : const AdStrategyAnalysis.empty(),
        variations: jListMaps(json['variations'])
            .map(AdVariation.fromJson)
            .toList(growable: false),
        winningImageUrls: jListStrs(json['winningImageUrls']),
        leadFormId: jStr(json['leadFormId']),
      );
}

/// Everything the launch route reads, in one immutable bag.
///
/// Two pieces of the web form are computed here rather than stored: the ad copy
/// (derived from the mapped product and the business details, exactly as
/// `generateAdCopy` does) and the lead-form config, which carries the fields the
/// client chose and the custom questions they wrote.
class AdsLaunchPayload {
  const AdsLaunchPayload({
    required this.adAccountId,
    required this.pageId,
    required this.currency,
    required this.campaignType,
    required this.campaignGoal,
    required this.campaignName,
    required this.customInstructions,
    required this.dailyBudget,
    required this.gender,
    required this.ageMin,
    required this.ageMax,
    required this.linkUrl,
    required this.privacyPolicyUrl,
    required this.conversionEvent,
    required this.optimizeForConversions,
    required this.metaLocations,
    required this.droppedPins,
    required this.creativeUrls,
    required this.assetIds,
    required this.creativeProductIds,
    required this.inventoryIds,
    required this.customQuestions,
    required this.formFields,
    required this.leadFormHeadline,
    required this.leadFormGreeting,
    required this.leadFormCompletionTitle,
    required this.leadFormCompletionBody,
    required this.adCopies,
    required this.pixelId,
    required this.whatsappNumber,
    required this.customAudienceIds,
    required this.sourceCampaignId,
    required this.sourceCampaignName,
  });

  final String adAccountId;
  final String pageId;
  final String currency;
  final String campaignType;
  final String campaignGoal;
  final String campaignName;
  final String customInstructions;
  final int dailyBudget;
  final String gender;
  final int ageMin;
  final int ageMax;
  final String linkUrl;
  final String privacyPolicyUrl;
  final String conversionEvent;
  final bool optimizeForConversions;
  final List<MetaLocation> metaLocations;
  final List<DroppedPin> droppedPins;
  final List<String> creativeUrls;
  final List<String> assetIds;
  final List<String> creativeProductIds;
  final List<String> inventoryIds;
  final List<CustomQuestion> customQuestions;
  final List<String> formFields;
  final String leadFormHeadline;
  final String leadFormGreeting;
  final String leadFormCompletionTitle;
  final String leadFormCompletionBody;
  final List<AdCopy> adCopies;
  final String? pixelId;
  final String? whatsappNumber;
  final List<String> customAudienceIds;
  final String? sourceCampaignId;
  final String? sourceCampaignName;

  Map<String, dynamic> toJson() {
    final AdCopy copy = adCopies.isNotEmpty ? adCopies.first : const AdCopy.empty();
    return <String, dynamic>{
      'adAccountId': adAccountId,
      'pageId': pageId,
      'campaignType': campaignType,
      'campaignGoal': campaignGoal,
      if (campaignName.trim().isNotEmpty) 'campaign_name': campaignName.trim(),
      if (customInstructions.trim().isNotEmpty)
        'customInstructions': customInstructions.trim(),
      'dailyBudget': dailyBudget,
      'gender': gender,
      'ageMin': ageMin,
      'ageMax': ageMax,
      'linkUrl': linkUrl,
      'privacyPolicyUrl': privacyPolicyUrl,
      'conversionEvent': conversionEvent,
      'optimizeForConversions': optimizeForConversions,
      'metaLocations': jsonEncode(
        metaLocations.map((MetaLocation l) => l.toJson()).toList(growable: false),
      ),
      if (droppedPins.isNotEmpty)
        'droppedPins': jsonEncode(
          droppedPins.map((DroppedPin p) => p.toJson()).toList(growable: false),
        ),
      'creativeUrls': creativeUrls,
      'assetIds': assetIds,
      'creativeProductIds': creativeProductIds,
      'inventoryIds': inventoryIds,
      'customQuestions': jsonEncode(
        customQuestions.map((CustomQuestion q) => q.toJson()).toList(growable: false),
      ),
      'adCopyJson': jsonEncode(copy.toJson()),
      'adCopiesJson': jsonEncode(
        adCopies.map((AdCopy c) => c.toJson()).toList(growable: false),
      ),
      if (pixelId != null && pixelId!.isNotEmpty) 'pixelId': pixelId,
      if (whatsappNumber != null && whatsappNumber!.isNotEmpty)
        'whatsappNumber': whatsappNumber,
      'customAudienceIds': customAudienceIds,
      if (sourceCampaignId != null) 'sourceCampaignId': sourceCampaignId,
      if (sourceCampaignName != null) 'sourceCampaignName': sourceCampaignName,
      if (campaignType == 'instant_form')
        'leadFormConfig': jsonEncode(
          buildLeadFormConfig(
            businessName: leadFormHeadline,
            greeting: leadFormGreeting,
            completionTitle: leadFormCompletionTitle,
            completionBody: leadFormCompletionBody,
            fields: formFields,
            questions: customQuestions,
            privacyPolicyUrl: privacyPolicyUrl,
          ),
        ),
    };
  }

  /// The `leadFormConfig` the launch route forwards to the Lead Ads API.
  ///
  /// `formType: HIGHER_INTENT` is what "high-intent leads" actually means on an
  /// instant form: a review step where the person confirms their details. It has
  /// nothing to do with how the ad set optimises, which is why the plan puts it
  /// on the form and never on the ad set.
  static Map<String, dynamic> buildLeadFormConfig({
    required String businessName,
    required String greeting,
    required String completionTitle,
    required String completionBody,
    required List<String> fields,
    required List<CustomQuestion> questions,
    required String privacyPolicyUrl,
  }) => <String, dynamic>{
    'mode': 'new',
    'formType': 'HIGHER_INTENT',
    'name':
        'High Intent Form - ${businessName.isEmpty ? 'Campaign' : businessName} - '
        '${DateTime.now().millisecondsSinceEpoch.toString().substring(7)}',
    'headline': 'Get Pricing, Floor Plans & Exclusive Offers',
    'greetingText': greeting,
    'includeCity': true,
    'standardFields': fields,
    'questions': questions
        .map((CustomQuestion q) => q.toJson())
        .toList(growable: false),
    'privacyPolicyUrl': privacyPolicyUrl,
    'privacyPolicyLinkText': 'Privacy Policy',
    'completionTitle': completionTitle,
    'completionBody': completionBody,
    'completionButtonText': 'Visit Website',
    'completionAction': 'website',
  };
}

/// The three pieces of ad copy the pipeline needs per creative.
class AdCopy {
  const AdCopy({
    required this.headline,
    required this.primaryText,
    required this.description,
  });

  const AdCopy.empty()
    : headline = 'Special Offer & Consultation',
      primaryText = '',
      description = 'Contact us today';

  final String headline;
  final String primaryText;
  final String description;

  Map<String, dynamic> toJson() => <String, dynamic>{
    'headline': headline,
    'primary_text': primaryText,
    'description': description,
  };

  /// Deterministic, no network — the web page's `generateAdCopy`.
  ///
  /// With a mapped catalogue product the copy is the product's own title and
  /// description; without one it is the business's name and number, because a
  /// brand-awareness campaign still has to say who is advertising.
  factory AdCopy.forProduct({
    String? productTitle,
    String? productDescription,
    String? businessName,
    String? phone,
  }) {
    String withContact(String base) {
      String text = base;
      if (phone != null && phone.trim().isNotEmpty) {
        text = '$text\n\n📞 ${phone.trim()}';
      }
      if (businessName != null && businessName.trim().isNotEmpty) {
        text = '$text\n🏢 ${businessName.trim()}';
      }
      return text;
    }

    final String title = (productTitle ?? '').trim();
    if (title.isEmpty) {
      final String who = (businessName ?? '').trim();
      return AdCopy(
        headline: _clamp(
          who.isEmpty ? 'Special Offer & Consultation' : 'Connect with $who',
          40,
        ),
        primaryText: withContact(
          'Connect with ${who.isEmpty ? 'our team' : who} today for exclusive '
          'details, premium services, and direct consultations.',
        ),
        description: 'Contact us today',
      );
    }

    final String description = (productDescription ?? '').trim();
    return AdCopy(
      headline: _clamp(title, 40),
      primaryText: withContact(
        _clamp(
          description.isEmpty
              ? 'Exclusive deal. Contact us for details.'
              : description,
          400,
        ),
      ),
      description: 'View pricing & details. Contact us today.',
    );
  }

  static String _clamp(String value, int max) {
    final String trimmed = value.trim();
    return trimmed.length <= max ? trimmed : trimmed.substring(0, max);
  }
}

// ---------------------------------------------------------------------------
// Providers
// ---------------------------------------------------------------------------

final Provider<AdsApi> adsApiProvider = Provider<AdsApi>((Ref ref) {
  return AdsApi(
    http: ref.watch(noboHttpProvider),
    db: ref.watch(supabaseClientProvider),
    workspace: ref.watch(workspaceRepositoryProvider),
  );
}, name: 'adsApi');

/// The tenant's Meta wiring: ad account, page, pixel, currency, numbers.
final FutureProvider<AdsAccountProfile> adsAccountProfileProvider =
    FutureProvider<AdsAccountProfile>((Ref ref) {
      if (ref.watch(demoModeProvider)) {
        return Future<AdsAccountProfile>.value(
          const AdsAccountProfile.empty(),
        );
      }
      return ref.watch(adsApiProvider).accountProfile();
    }, name: 'adsAccountProfile');

/// Account health and funds — the first ribbon on the page.
final FutureProvider<AdsAccountHealth?> adsAccountHealthProvider =
    FutureProvider<AdsAccountHealth?>((Ref ref) async {
      if (ref.watch(demoModeProvider)) return null;
      final AdsAccountProfile profile = await ref.watch(
        adsAccountProfileProvider.future,
      );
      final String? id = profile.adAccountId;
      if (id == null || id.isEmpty) return null;
      return ref
          .watch(adsApiProvider)
          .accountHealth(adAccountId: id, pageId: profile.pageId);
    }, name: 'adsAccountHealth');

/// Datasets and pixels available on the account.
final FutureProvider<List<MetaPixel>> adsPixelsProvider =
    FutureProvider<List<MetaPixel>>((Ref ref) async {
      if (ref.watch(demoModeProvider)) return const <MetaPixel>[];
      final AdsAccountProfile profile = await ref.watch(
        adsAccountProfileProvider.future,
      );
      final String? id = profile.adAccountId;
      if (id == null || id.isEmpty) return const <MetaPixel>[];
      try {
        return await ref.watch(adsApiProvider).pixels(id);
      } catch (e) {
        debugPrint('adsPixels: $e');
        return const <MetaPixel>[];
      }
    }, name: 'adsPixels');

/// The retargeting checklist, fetched when the launch sheet opens.
final FutureProvider<List<CustomAudience>> adsCustomAudiencesProvider =
    FutureProvider<List<CustomAudience>>((Ref ref) async {
      if (ref.watch(demoModeProvider)) return const <CustomAudience>[];
      try {
        return await ref.watch(adsApiProvider).customAudiences();
      } catch (e) {
        debugPrint('adsCustomAudiences: $e');
        return const <CustomAudience>[];
      }
    }, name: 'adsCustomAudiences');

/// Map the workspace's own `campaigns` rows into the ads view model.
///
/// Deliberately a free function: the demo build calls it, and building an
/// [AdsApi] there would construct a Supabase client that the demo must never
/// touch (it starts an auth auto-refresh timer and, in a widget test, leaves a
/// pending timer behind).
List<AdCampaign> workspaceRowsToCampaigns(List<NoboCampaign> rows) {
  return rows
      .map(
        (NoboCampaign c) => AdCampaign(
          id: c.metaCampaignId ?? c.id,
          name: c.name,
          status: c.status.toUpperCase(),
          objective: 'OUTCOME_LEADS',
          dailyBudget: null,
          lifetimeBudget: (c.budget ?? 0) > 0 ? (c.budget! * 100) : null,
          budgetRemaining: null,
          createdTime: c.startAt,
          startTime: c.startAt,
          metrics: const AdMetrics.zero(),
        ),
      )
      .toList(growable: false);
}

/// The date window the campaign list — and everything derived from it — is asked
/// for.
///
/// It lives in a provider rather than in the screen's own state so the list, the
/// lead counts and the summary ribbon are guaranteed to be reading the same
/// window: a date change re-fetches all three together, which is what the web
/// page's `fetchAdsData(true, preset, since, until)` does by hand.
class AdsWindowController extends Notifier<AdsCampaignQuery> {
  @override
  AdsCampaignQuery build() => const AdsCampaignQuery();

  void select(AdsCampaignQuery next) => state = next;
}

final NotifierProvider<AdsWindowController, AdsCampaignQuery>
adsWindowProvider = NotifierProvider<AdsWindowController, AdsCampaignQuery>(
  AdsWindowController.new,
  name: 'adsWindow',
);

/// The campaign list for the current date window.
final FutureProvider<List<AdCampaign>> adsCampaignsProvider =
    FutureProvider<List<AdCampaign>>((Ref ref) async {
      final AdsCampaignQuery query = ref.watch(adsWindowProvider);
      if (ref.watch(demoModeProvider)) {
        // Demo mode never calls the backend; the screen renders its empty state.
        final List<NoboCampaign> rows = await ref.watch(campaignsProvider.future);
        return workspaceRowsToCampaigns(rows);
      }
      try {
        return await ref
            .watch(adsApiProvider)
            .campaigns(
              datePreset: query.preset,
              since: query.since,
              until: query.until,
            );
      } on NoboFailure catch (e) {
        // An AUTH failure must NOT be softened into a fallback list. The Meta
        // routes authenticate a dashboard cookie only, so a Bearer-authenticated
        // native client gets a 401 and the screen then showed "no campaigns" —
        // which reads as "your campaigns are gone" rather than "this build cannot
        // read them". That was a real, reported bug. Rethrow so the screen renders
        // WebSectionError and says what actually happened.
        if (e.kind == NoboFailureKind.unauthorized ||
            e.kind == NoboFailureKind.forbidden) {
          rethrow;
        }
        debugPrint('adsCampaigns: ${e.message}');
        final List<NoboCampaign> rows = await ref
            .watch(campaignsProvider.future)
            .catchError((Object _) => const <NoboCampaign>[]);
        if (rows.isEmpty) rethrow;
        return workspaceRowsToCampaigns(rows);
      } catch (e) {
        // Not a typed failure (parsing, a malformed payload): the workspace rows
        // are still worth showing rather than an error page.
        debugPrint('adsCampaigns: $e');
        final List<NoboCampaign> rows = await ref
            .watch(campaignsProvider.future)
            .catchError((Object _) => const <NoboCampaign>[]);
        if (rows.isEmpty) rethrow;
        return workspaceRowsToCampaigns(rows);
      }
    }, name: 'adsCampaigns');

/// The date window the campaign list is asked for. A record-like value object so
/// the family key compares by value.
@immutable
class AdsCampaignQuery {
  const AdsCampaignQuery({
    this.preset = 'maximum',
    this.since = '',
    this.until = '',
  });

  final String preset;
  final String since;
  final String until;

  @override
  bool operator ==(Object other) =>
      other is AdsCampaignQuery &&
      other.preset == preset &&
      other.since == since &&
      other.until == until;

  @override
  int get hashCode => Object.hash(preset, since, until);
}

/// CRM lead counts per campaign, for the "Leads (n)" badge and the result
/// fallback when Meta has not reported a conversion count.
///
/// Derived from [adsCampaignsProvider] rather than keyed on a list, so a refresh
/// cannot accumulate one cached family instance per emitted list.
final FutureProvider<Map<String, int>> adsLeadCountsProvider =
    FutureProvider<Map<String, int>>((Ref ref) async {
      final List<AdCampaign> campaigns = await ref.watch(
        adsCampaignsProvider.future,
      );
      if (ref.watch(demoModeProvider)) return <String, int>{};
      try {
        return await ref.watch(adsApiProvider).leadCounts(campaigns);
      } catch (e) {
        debugPrint('adsLeadCounts: $e');
        return <String, int>{};
      }
    }, name: 'adsLeadCounts');

/// Landing pages and qualification-form names, for the conversions goal.
final FutureProvider<({List<LandingPage> pages, Map<String, String> formNames})>
adsLandingPagesProvider =
    FutureProvider<({List<LandingPage> pages, Map<String, String> formNames})>((
      Ref ref,
    ) async {
      if (ref.watch(demoModeProvider)) {
        return (
          pages: const <LandingPage>[],
          formNames: const <String, String>{},
        );
      }
      return ref.watch(adsApiProvider).landingPages();
    }, name: 'adsLandingPages');
