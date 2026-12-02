import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:image_picker/image_picker.dart';

import '../../core/design/nobo_colors.dart';
import '../../core/design/nobo_metrics.dart';
import '../../core/design/nobo_type.dart';
import '../../core/providers.dart';
import '../../core/ui/adaptive.dart';
import '../../core/ui/controls.dart';
import '../../core/ui/feedback.dart';
import '../../core/ui/surfaces.dart';
import '../../data/repositories/nobo_failure.dart';
import '../pwa/agent_attachments.dart';
import '../shared/selects.dart';
import 'ads_api.dart';
import 'ads_creative_picker.dart';
import 'ads_map_picker.dart';
import 'ads_models.dart';
import 'ads_widgets.dart';

/// The **AI Launchpad** — the web app's New Campaign modal
/// (`{isModalOpen && …}` in `app/dashboard/ads/page.tsx`).
///
/// The web modal is one long scroll, in this order, and so is this:
///
///  1. a retargeting notice when it was opened from a source campaign;
///  2. **products from inventory** (optional — promote the brand instead);
///  3. **mix & match creatives**: library, a campaign-ready batch, or an upload,
///     then the campaign name and the copywriting prompt;
///  4. **campaign settings**: the goal (which decides the destination), the
///     conversion event, the WhatsApp number, the landing page, the website URL,
///     the Meta dataset/pixel, the target locations (city search *or* pins),
///     the remarketing toggle and its audience checklist, then gender, daily
///     budget and the age range;
///  5. **lead form questions** for an instant-form campaign: the standard fields
///     the form asks for, plus custom questions;
///  6. the **blocker list** — every reason the Launch button is disabled, stated
///     in the sheet rather than left to a greyed-out button;
///  7. the launch button itself, which reports the background job's real
///     progress instead of assuming success.
Future<bool?> showLaunchSheet({
  required BuildContext context,
  AdCampaign? remarketSource,
}) {
  return showNoboSheet<bool>(
    context: context,
    expand: true,
    builder: (BuildContext ctx) => _LaunchSheet(remarketSource: remarketSource),
  );
}

class _LaunchSheet extends ConsumerStatefulWidget {
  const _LaunchSheet({this.remarketSource});

  final AdCampaign? remarketSource;

  @override
  ConsumerState<_LaunchSheet> createState() => _LaunchSheetState();
}

class _LaunchSheetState extends ConsumerState<_LaunchSheet> {
  final TextEditingController _campaignName = TextEditingController();
  final TextEditingController _instructions = TextEditingController();
  final TextEditingController _linkUrl = TextEditingController();
  final TextEditingController _budget = TextEditingController(text: '500');
  final TextEditingController _citySearch = TextEditingController();
  final TextEditingController _questionLabel = TextEditingController();

  // Destination and goal.
  String _goal = 'leads';
  String _conversionEvent = 'LEAD';
  String _campaignType = 'instant_form';
  String _leadLandingType = 'website';
  String _selectedLandingPageId = '';
  String _attachedFormName = '';

  // Creatives and products.
  final List<SelectedCreative> _creatives = <SelectedCreative>[];
  final List<CatalogueItem> _products = <CatalogueItem>[];
  bool _uploading = false;

  // Audience.
  final List<MetaLocation> _locations = <MetaLocation>[];
  List<DroppedPin> _pins = <DroppedPin>[];
  List<LocationOption> _cityResults = const <LocationOption>[];
  bool _searchingCity = false;
  Timer? _cityDebounce;
  int _locationTab = 0; // 0 = cities, 1 = pins
  String _gender = 'All';
  int _ageMin = 18;
  int _ageMax = 65;

  // Pixel and remarketing.
  String? _pixelId;
  bool _remarketing = false;
  final Set<String> _audienceIds = <String>{};

  // Lead form.
  List<String> _formFields = <String>[...defaultLeadFormFields];
  final List<CustomQuestion> _questions = <CustomQuestion>[];
  bool _addingQuestion = false;

  // Launch.
  bool _submitting = false;
  String? _jobId;
  String _jobStatus = 'idle';
  String _jobMessage = '';
  Timer? _jobPoll;

  @override
  void initState() {
    super.initState();
    final AdsAccountProfile profile =
        ref.read(adsAccountProfileProvider).value ??
        const AdsAccountProfile.empty();
    _linkUrl.text = profile.catalogueUrl ?? '';
    _pixelId = profile.pixelId;
    if (widget.remarketSource != null) {
      // A retargeting launch targets saved audiences, so it needs no radius.
      _remarketing = true;
    }
  }

  @override
  void dispose() {
    _cityDebounce?.cancel();
    _jobPoll?.cancel();
    _campaignName.dispose();
    _instructions.dispose();
    _linkUrl.dispose();
    _budget.dispose();
    _citySearch.dispose();
    _questionLabel.dispose();
    super.dispose();
  }

  // ---------------------------------------------------------------------
  // Small helpers
  // ---------------------------------------------------------------------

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
          duration: const Duration(seconds: 5),
        ),
      );
  }

  void _chooseGoal(String id) {
    final CampaignGoalDef def = campaignGoals.firstWhere(
      (CampaignGoalDef g) => g.id == id,
      orElse: () => campaignGoals.first,
    );
    setState(() {
      _goal = id;
      // The goal can never disagree with the destination: choosing Conversions
      // is what makes the pixel required, and the two must not drift.
      _campaignType = def.campaignType;
    });
  }

  void _toggleFormField(String id) {
    setState(() {
      if (_formFields.contains(id)) {
        if (_formFields.length == 1) {
          _snack('A lead form needs at least one field.');
          return;
        }
        _formFields = _formFields.where((String f) => f != id).toList();
        return;
      }
      _formFields = <String>[..._formFields, id];
    });
  }

  Future<void> _pickCreatives({required bool groups}) async {
    final List<SelectedCreative>? picked = await showAssetSelectorSheet(
      context: context,
      selected: _creatives,
      groupsFirst: groups,
    );
    if (picked == null || !mounted) return;
    setState(() {
      _creatives
        ..clear()
        ..addAll(picked);
    });
  }

  Future<void> _uploadFiles() async {
    final XFile? file = await ImagePicker().pickMedia();
    if (file == null || !mounted) return;
    setState(() => _uploading = true);
    try {
      final List<int> bytes = await file.readAsBytes();
      final String type = file.mimeType ?? 'image/jpeg';
      final String url = await ref
          .read(workspaceRepositoryProvider)
          .uploadAsset(
            bytes: bytes,
            fileName: file.name,
            contentType: type,
          );
      if (!mounted) return;
      setState(() {
        _creatives.add(
          SelectedCreative(
            uid: 'local_${DateTime.now().microsecondsSinceEpoch}',
            name: file.name,
            previewUrl: url,
            isVideo: type.startsWith('video'),
            sourceType: 'local',
          ),
        );
      });
      _snack('Uploaded ${file.name}.');
    } catch (e) {
      _snack('Upload failed: ${mapError(e).message}');
    } finally {
      if (mounted) setState(() => _uploading = false);
    }
  }

  void _onCityQueryChanged(String value) {
    _cityDebounce?.cancel();
    if (value.trim().length < 3) {
      setState(() => _cityResults = const <LocationOption>[]);
      return;
    }
    _cityDebounce = Timer(const Duration(milliseconds: 500), () {
      unawaited(_searchCities(value));
    });
  }

  Future<void> _searchCities(String value) async {
    setState(() => _searchingCity = true);
    try {
      final List<LocationOption> results = await ref
          .read(adsApiProvider)
          .searchLocations(value);
      if (!mounted) return;
      setState(() {
        _cityResults = results;
        _searchingCity = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _cityResults = const <LocationOption>[];
        _searchingCity = false;
      });
      _snack('Location search failed: ${mapError(e).message}');
    }
  }

  void _addLocation(LocationOption option) {
    setState(() {
      // Meta treats India (1021145) and "India" as separate keys; keeping both
      // doubles the audience and breaks the radius, so the web page removes the
      // duplicate pair and so does this.
      List<MetaLocation> current = _locations;
      if (option.key == '1021145') {
        current = current
            .where((MetaLocation l) => l.location.key != '1726')
            .toList();
      } else if (option.key == '1726') {
        current = current
            .where((MetaLocation l) => l.location.key != '1021145')
            .toList();
      }
      if (current.any((MetaLocation l) => l.location.key == option.key)) return;
      _locations
        ..clear()
        ..addAll(<MetaLocation>[
          ...current,
          MetaLocation(location: option),
        ]);
      _cityResults = const <LocationOption>[];
      _citySearch.clear();
    });
  }

  // ---------------------------------------------------------------------
  // Launch
  // ---------------------------------------------------------------------

  bool get _audienceOnly =>
      (_remarketing && _audienceIds.isNotEmpty) ||
      widget.remarketSource != null;

  int get _minBudget {
    final String currency =
        ref.read(adsAccountProfileProvider).value?.currency ?? 'INR';
    return currency == 'INR' ? 100 : 5;
  }

  List<String> _blockers(AdsAccountHealth? health, AdsAccountProfile profile) {
    final List<String> blockers = <String>[];
    if (!profile.hasAdAccount) {
      blockers.add(
        'No Meta ad account connected. Connect one in Profile settings first.',
      );
    } else if (health == null) {
      blockers.add(
        'The Meta ad account has not been verified yet. Use Force check on the '
        'Ads page.',
      );
    } else if (health.error != null) {
      blockers.add('Meta account verification failed: ${health.error}');
    } else {
      if (!health.canLaunchAccount) {
        blockers.add(
          'Meta reports account status ${health.accountStatus ?? 'unknown'}; '
          'resolve billing, a policy hold or identity verification first.',
        );
      }
      if (!health.hasPaymentMethod) {
        blockers.add(
          'No payment method on the ad account. Meta will not serve a campaign '
          'without one.',
        );
      }
      if (_campaignType == 'instant_form' && !health.leadgenTosAccepted) {
        blockers.add(
          'Page Lead Generation terms are not accepted for this Page.',
        );
      }
    }
    if ((profile.pageId ?? '').isEmpty) {
      blockers.add('No Facebook Page is connected to this workspace.');
    }
    if (_locations.isEmpty && _pins.isEmpty && !_audienceOnly) {
      blockers.add(
        'No target location. Add a city or drop a pin so Meta knows where to '
        'show the ad.',
      );
    }
    if (_creatives.isEmpty) {
      blockers.add(
        'No creative selected. Pick one from the library or upload a file.',
      );
    }
    final int budget = int.tryParse(_budget.text.trim()) ?? 0;
    if (budget < _minBudget) {
      blockers.add('The daily budget must be at least $_minBudget.');
    }
    if (_campaignType == 'website_conversion' &&
        (_pixelId ?? '').isEmpty &&
        (profile.pixelId ?? '').isEmpty) {
      blockers.add(
        'A Meta dataset or pixel is required for a conversions campaign.',
      );
    }
    if (_campaignType == 'whatsapp_chat' &&
        profile.whatsappNumbers.isEmpty) {
      blockers.add(
        'No connected WhatsApp number. Connect your WABA in Profile settings.',
      );
    }
    return blockers;
  }

  Future<void> _launch(AdsAccountProfile profile) async {
    if (_submitting) return;
    setState(() {
      _submitting = true;
      _jobMessage = '';
    });
    try {
      final int budget = int.tryParse(_budget.text.trim()) ?? _minBudget;
      final List<String> assetIds = <String>[];
      final List<String> creativeUrls = <String>[];
      final List<String> creativeProductIds = <String>[];
      final List<AdCopy> copies = <AdCopy>[];

      for (final SelectedCreative creative in _creatives) {
        final String id = creative.assetId ?? '';
        if (id.isNotEmpty) assetIds.add(id);
        if (creative.previewUrl.isNotEmpty) {
          creativeUrls.add(creative.previewUrl);
        }
        String? mappedProductId = creative.mappedProductId;
        mappedProductId ??= _products.isNotEmpty ? _products.first.id : null;
        if (mappedProductId != null) creativeProductIds.add(mappedProductId);

        CatalogueItem? product;
        for (final CatalogueItem p in _products) {
          if (p.id == mappedProductId) {
            product = p;
            break;
          }
        }
        copies.add(
          AdCopy.forProduct(
            productTitle: product?.title,
            productDescription: product?.subtitle,
            businessName: profile.businessName,
            phone: profile.contactNumber,
          ),
        );
      }

      final AdsLaunchPayload payload = AdsLaunchPayload(
        adAccountId: profile.adAccountId ?? '',
        pageId: profile.pageId ?? '',
        currency: profile.currency,
        campaignType: _campaignType,
        campaignGoal: _goal,
        campaignName: _campaignName.text,
        customInstructions: _instructions.text,
        dailyBudget: budget,
        gender: _gender,
        ageMin: _ageMin,
        ageMax: _ageMax,
        linkUrl: _linkUrl.text.trim(),
        privacyPolicyUrl: '',
        conversionEvent: normaliseConversionEvent(_conversionEvent),
        optimizeForConversions: _goal == 'quality_leads',
        metaLocations: _locations,
        droppedPins: _pins,
        creativeUrls: creativeUrls,
        assetIds: assetIds,
        creativeProductIds: creativeProductIds,
        inventoryIds: _products.map((CatalogueItem p) => p.id).toList(),
        customQuestions: _questions,
        formFields: _formFields,
        leadFormHeadline: profile.businessName ?? '',
        leadFormGreeting:
            'Please verify your details below to receive the complete pricing '
            'sheet and direct brochure.',
        leadFormCompletionTitle: "Thank you! You're all set.",
        leadFormCompletionBody:
            'Our specialist will share the details on WhatsApp shortly.',
        adCopies: copies,
        pixelId: _pixelId,
        whatsappNumber: profile.whatsappNumbers.isEmpty
            ? null
            : profile.whatsappNumbers.first,
        customAudienceIds: _audienceIds.toList(growable: false),
        sourceCampaignId: widget.remarketSource?.id,
        sourceCampaignName: widget.remarketSource?.name,
      );

      final Map<String, dynamic> body = await ref
          .read(adsApiProvider)
          .launch(payload);

      if (!mounted) return;
      final String? message = body['message'] as String?;
      if (body['duplicate'] == true) {
        _snack(
          message ??
              'An identical campaign launched moments ago, so this one was not '
                  'created again. Check Meta Ads Manager before retrying.',
        );
        Navigator.of(context).pop(true);
        return;
      }
      final String jobId = (body['jobId'] as String?) ?? '';
      if (body['untracked'] == true) {
        _snack(
          message ??
              'Launch started, but live progress tracking is unavailable. Check '
                  'Meta Ads Manager shortly for the result.',
        );
        Navigator.of(context).pop(true);
        return;
      }
      if (jobId.isEmpty) {
        _snack(message ?? 'Campaign launched.');
        Navigator.of(context).pop(true);
        return;
      }
      setState(() {
        _jobId = jobId;
        _jobStatus = 'queued';
        _jobMessage = 'Campaign queued. Launching in the background…';
        _submitting = false;
      });
      _startPolling(jobId);
    } catch (e) {
      if (!mounted) return;
      setState(() => _submitting = false);
      _snack('Launch failed: ${mapError(e).message}');
    }
  }

  /// The launch is a background job, so the sheet reports the job's real state
  /// rather than assuming success the moment the request returned.
  void _startPolling(String jobId) {
    _jobPoll?.cancel();
    _jobPoll = Timer.periodic(const Duration(seconds: 5), (Timer _) {
      unawaited(_poll(jobId));
    });
    unawaited(_poll(jobId));
  }

  Future<void> _poll(String jobId) async {
    try {
      final LaunchJob job = await ref.read(adsApiProvider).jobStatus(jobId);
      if (!mounted) return;
      if (job.isComplete) {
        _jobPoll?.cancel();
        setState(() {
          _jobStatus = 'completed';
          _jobMessage = job.message.isEmpty
              ? 'Campaign launched successfully.'
              : job.message;
        });
        _snack(_jobMessage);
        Navigator.of(context).pop(true);
        return;
      }
      if (job.isFailed) {
        _jobPoll?.cancel();
        setState(() {
          _jobStatus = 'failed';
          _jobMessage = job.message.isEmpty
              ? 'Meta rejected the campaign request. Your launch credit has been '
                    'refunded.'
              : job.message;
        });
        return;
      }
      setState(() {
        _jobStatus = job.status;
        _jobMessage = job.status == 'processing'
            ? 'Meta is building the campaign…'
            : 'Queued. Waiting for a worker…';
      });
    } catch (e) {
      if (!mounted) return;
      _jobPoll?.cancel();
      setState(() {
        _jobStatus = 'failed';
        _jobMessage =
            'Could not confirm the launch. Check Meta Ads Manager before '
            'retrying — the campaign may still have been created.';
      });
    }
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
    final AdsAccountProfile profile =
        profileAsync.value ?? const AdsAccountProfile.empty();
    final AdsAccountHealth? health = ref.watch(adsAccountHealthProvider).value;
    final List<CatalogueItem> catalogue =
        ref.watch(catalogueItemsProvider).value ?? const <CatalogueItem>[];
    final List<MetaPixel> pixels =
        ref.watch(adsPixelsProvider).value ?? const <MetaPixel>[];
    final ({List<LandingPage> pages, Map<String, String> formNames}) landing =
        ref.watch(adsLandingPagesProvider).value ??
        (
          pages: const <LandingPage>[],
          formNames: const <String, String>{},
        );

    final bool busy = _submitting || (_jobId != null && _jobStatus != 'failed');
    final List<String> blockers = _blockers(health, profile);
    final String launchLabel = switch (_jobStatus) {
      'queued' => 'Queued — waiting for a worker…',
      'processing' => 'Meta is building the campaign…',
      'completed' => 'Launched',
      _ => widget.remarketSource != null
          ? 'Launch Retargeting Campaign'
          : 'Launch Smart Campaign',
    };

    return Column(
      mainAxisSize: MainAxisSize.min,
      children: <Widget>[
        NoboSheetHeader(
          title: widget.remarketSource != null
              ? 'AI Retargeting Launchpad'
              : 'AI Launchpad',
          subtitle: widget.remarketSource != null
              ? 'Retarget the leads this campaign already produced'
              : 'Creatives, audience and budget — Meta does the rest',
          onClose: () => Navigator.of(context).pop(),
        ),
        Flexible(
          child: ListView(
            padding: const EdgeInsets.fromLTRB(
              NoboSpace.gutter,
              0,
              NoboSpace.gutter,
              NoboSpace.lg,
            ),
            children: <Widget>[
              if (widget.remarketSource != null) ...<Widget>[
                AdsBanner(
                  tone: AdsBannerTone.info,
                  title: 'Retargeting CRM qualified leads',
                  message:
                      'This campaign will retarget the leads in your CRM at the '
                      'Qualified, Appointment Booked, Appointment Done or Closed '
                      'stages of “${widget.remarketSource!.name}”.',
                ),
                const SizedBox(height: NoboSpace.lg),
              ],
              if (profileAsync.hasError) ...<Widget>[
                WebSectionError(
                  error: profileAsync.error!,
                  title: 'Your Meta settings could not be read',
                  onRetry: () => ref.invalidate(adsAccountProfileProvider),
                ),
                const SizedBox(height: NoboSpace.lg),
              ],

              // ---------------------------------------------------------------
              // Products
              // ---------------------------------------------------------------
              AdsFormSection(
                title: 'Select products from inventory (optional)',
                icon: Icons.bolt_rounded,
                caption:
                    'Pick one or more products when this campaign promotes '
                    'specific inventory. Promoting your general brand or service? '
                    'Skip it.',
                trailing: _products.isEmpty
                    ? null
                    : GestureDetector(
                        onTap: () => setState(_products.clear),
                        behavior: HitTestBehavior.opaque,
                        child: Text(
                          'Clear selection',
                          style: NoboType.caption.copyWith(
                            color: c.caution,
                            fontSize: 11,
                            fontWeight: FontWeight.w600,
                          ),
                        ),
                      ),
                children: <Widget>[
                  ProductSearchableSelect(
                    label: 'Catalogue product',
                    hint: 'Add a product from your catalogue',
                    onChanged: (CatalogueItem? item) {
                      if (item == null) return;
                      setState(() {
                        if (!_products.any(
                          (CatalogueItem p) => p.id == item.id,
                        )) {
                          _products.add(item);
                        }
                      });
                    },
                  ),
                  if (_products.isNotEmpty) ...<Widget>[
                    const SizedBox(height: NoboSpace.sm),
                    Wrap(
                      spacing: NoboSpace.sm,
                      runSpacing: NoboSpace.sm,
                      children: <Widget>[
                        for (final CatalogueItem product in _products)
                          _Chip(
                            label: product.title,
                            onRemove: () => setState(
                              () => _products.removeWhere(
                                (CatalogueItem p) => p.id == product.id,
                              ),
                            ),
                          ),
                      ],
                    ),
                  ],
                ],
              ),
              const SizedBox(height: NoboSpace.xl),

              // ---------------------------------------------------------------
              // Creatives
              // ---------------------------------------------------------------
              AdsFormSection(
                title: 'Mix & match creatives',
                icon: Icons.image_outlined,
                children: <Widget>[
                  Row(
                    children: <Widget>[
                      Expanded(
                        child: NoboButton(
                          label: 'Library assets',
                          variant: NoboButtonVariant.outline,
                          icon: Icons.photo_library_outlined,
                          expand: true,
                          onPressed: () =>
                              unawaited(_pickCreatives(groups: false)),
                        ),
                      ),
                      const SizedBox(width: NoboSpace.sm),
                      Expanded(
                        child: NoboButton(
                          label: 'Campaign-ready',
                          icon: Icons.dynamic_feed_outlined,
                          expand: true,
                          onPressed: () =>
                              unawaited(_pickCreatives(groups: true)),
                        ),
                      ),
                    ],
                  ),
                  const SizedBox(height: NoboSpace.sm),
                  NoboButton(
                    label: _uploading ? 'Uploading…' : 'Upload custom files',
                    variant: NoboButtonVariant.ghost,
                    icon: Icons.upload_rounded,
                    loading: _uploading,
                    expand: true,
                    onPressed: _uploading ? null : () => unawaited(_uploadFiles()),
                  ),
                  const SizedBox(height: NoboSpace.base),
                  AdsFieldLabel(
                    'Campaign name (optional)',
                    trailing: Text(
                      'AI auto-generated if empty',
                      style: NoboType.caption.copyWith(
                        color: c.primary,
                        fontSize: 9.5,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                  ),
                  NoboTextField(
                    controller: _campaignName,
                    hint: 'E.g. [Webinar] Real estate AI masterclass…',
                  ),
                  const SizedBox(height: NoboSpace.base),
                  AdsFieldLabel(
                    'Custom copywriting prompt (optional)',
                    trailing: Text(
                      'AI powered',
                      style: NoboType.caption.copyWith(
                        color: c.inkTertiary,
                        fontSize: 9.5,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                  ),
                  NoboTextField(
                    controller: _instructions,
                    hint:
                        'E.g. Highlight 10+ years in luxury properties, mention '
                        'zero brokerage, add a strong WhatsApp call to action…',
                    maxLines: 3,
                  ),
                  if (_creatives.isNotEmpty) ...<Widget>[
                    const SizedBox(height: NoboSpace.base),
                    AdsFieldLabel('Attached creatives (${_creatives.length})'),
                    for (final SelectedCreative creative in _creatives)
                      SelectedCreativeRow(
                        creative: creative,
                        products: catalogue,
                        onRemove: () => setState(
                          () => _creatives.removeWhere(
                            (SelectedCreative x) => x.uid == creative.uid,
                          ),
                        ),
                        onMapProduct: (CatalogueItem? item) {
                          setState(() {
                            final int index = _creatives.indexWhere(
                              (SelectedCreative x) => x.uid == creative.uid,
                            );
                            if (index < 0) return;
                            _creatives[index] = _creatives[index].copyWith(
                              mappedProductId: item?.id ?? '',
                            );
                          });
                        },
                      ),
                  ],
                ],
              ),
              const SizedBox(height: NoboSpace.xl),

              // ---------------------------------------------------------------
              // Campaign settings
              // ---------------------------------------------------------------
              AdsFormSection(
                title: 'Campaign goal',
                icon: Icons.flag_outlined,
                caption: 'What Meta optimises for.',
                children: <Widget>[
                  for (final CampaignGoalDef goal in campaignGoals)
                    Padding(
                      padding: const EdgeInsets.only(bottom: NoboSpace.sm),
                      child: _GoalTile(
                        goal: goal,
                        selected: _goal == goal.id,
                        onTap: () => _chooseGoal(goal.id),
                      ),
                    ),
                  if (_goal == 'conversions')
                    AdsChoiceField<String>(
                      label: 'Conversion event',
                      options: <({String value, String label})>[
                        for (final ConversionEventDef e in conversionEvents)
                          (value: e.value, label: e.optionLabel),
                      ],
                      value: normaliseConversionEvent(_conversionEvent),
                      onChanged: (String v) =>
                          setState(() => _conversionEvent = v),
                    ),
                  if (_goal == 'quality_leads')
                    const AdsBanner(
                      tone: AdsBannerTone.positive,
                      title: 'Higher-intent form',
                      message:
                          'Meta asks people to review and confirm their details '
                          'before submitting: fewer leads, but the ones most '
                          'likely to answer. Best once you have a month of lead '
                          'history.',
                    ),
                ],
              ),
              const SizedBox(height: NoboSpace.base),

              if (_campaignType == 'whatsapp_chat')
                Padding(
                  padding: const EdgeInsets.only(bottom: NoboSpace.base),
                  child: profile.whatsappNumbers.isEmpty
                      ? const AdsBanner(
                          tone: AdsBannerTone.danger,
                          title: 'No connected WhatsApp number',
                          message:
                              'Connect your WhatsApp Business account in Profile '
                              'settings, then relaunch this campaign.',
                        )
                      : AdsChoiceField<String>(
                          label: 'Connected WhatsApp number',
                          options: <({String value, String label})>[
                            for (final String n in profile.whatsappNumbers)
                              (value: n, label: n),
                          ],
                          value: profile.whatsappNumbers.first,
                          icon: Icons.chat_outlined,
                          onChanged: (String _) {},
                        ),
                ),

              if (_campaignType == 'instant_form')
                Padding(
                  padding: const EdgeInsets.only(bottom: NoboSpace.base),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      const AdsFieldLabel('After form submission, land the lead on'),
                      NoboSegmented<int>(
                        segments: const <({int value, String label})>[
                          (value: 0, label: 'Website'),
                          (value: 1, label: 'WhatsApp'),
                        ],
                        selected: _leadLandingType == 'website' ? 0 : 1,
                        onChanged: (int v) => setState(
                          () => _leadLandingType = v == 0 ? 'website' : 'whatsapp',
                        ),
                      ),
                    ],
                  ),
                ),

              if (_campaignType == 'website_conversion') ...<Widget>[
                Padding(
                  padding: const EdgeInsets.only(bottom: NoboSpace.base),
                  child: AdsChoiceField<String>(
                    label: 'Target landing page',
                    options: <({String value, String label})>[
                      (value: '', label: '— Choose a landing page —'),
                      for (final LandingPage page in landing.pages)
                        (value: page.id, label: page.label),
                    ],
                    value: _selectedLandingPageId,
                    hint: 'Choose a landing page',
                    icon: Icons.web_outlined,
                    onChanged: (String id) {
                      setState(() {
                        _selectedLandingPageId = id;
                        if (id.isEmpty) {
                          _attachedFormName = '';
                          return;
                        }
                        for (final LandingPage page in landing.pages) {
                          if (page.id != id) continue;
                          final String host =
                              (profile.customDomain ?? '').isNotEmpty
                              ? profile.customDomain!
                              : 'app.nobogent.com/shared';
                          _linkUrl.text = 'https://$host/${page.slug}';
                          final String? formId = page.formId;
                          _attachedFormName = formId == null
                              ? 'Default form (Name, WhatsApp, City)'
                              : (landing.formNames[formId] ??
                                    'Qualification form');
                          if ((page.pixelId ?? '').isNotEmpty) {
                            _pixelId = page.pixelId;
                          }
                        }
                      });
                    },
                  ),
                ),
                if (_attachedFormName.isNotEmpty)
                  Padding(
                    padding: const EdgeInsets.only(bottom: NoboSpace.base),
                    child: AdsBanner(
                      tone: AdsBannerTone.info,
                      title: 'Attached qualification form',
                      message: _attachedFormName,
                    ),
                  ),
              ],

              Padding(
                padding: const EdgeInsets.only(bottom: NoboSpace.base),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    const AdsFieldLabel('Website URL'),
                    NoboTextField(
                      controller: _linkUrl,
                      hint: 'https://yourwebsite.com',
                      keyboardType: TextInputType.url,
                    ),
                  ],
                ),
              ),

              AdsFormSection(
                title: 'Meta dataset / pixel',
                icon: Icons.track_changes_rounded,
                caption:
                    'Connect a dataset or pixel so conversions are attributed '
                    'and Meta can optimise for them.',
                children: <Widget>[
                  if (pixels.isEmpty)
                    Text(
                      'No datasets or pixels found on this ad account. Meta can '
                      'create one from the web app’s Auto-Create action.',
                      style: NoboType.caption.copyWith(
                        color: c.inkTertiary,
                        height: 1.4,
                      ),
                    )
                  else
                    AdsChoiceField<String>(
                      label: 'Dataset or pixel',
                      options: <({String value, String label})>[
                        (value: '', label: '— Choose a dataset / pixel —'),
                        for (final MetaPixel p in pixels)
                          (value: p.id, label: p.label),
                      ],
                      value: _pixelId ?? '',
                      hint: 'Choose a dataset or pixel',
                      icon: Icons.track_changes_rounded,
                      onChanged: (String id) =>
                          setState(() => _pixelId = id.isEmpty ? null : id),
                    ),
                  if (_campaignType == 'website_conversion' &&
                      (_pixelId ?? '').isEmpty) ...<Widget>[
                    const SizedBox(height: NoboSpace.sm),
                    const AdsBanner(
                      tone: AdsBannerTone.caution,
                      title: 'A pixel is required here',
                      message:
                          'Website conversion campaigns cannot run without a '
                          'Meta dataset or pixel.',
                    ),
                  ],
                  if ((_pixelId ?? '').isNotEmpty) ...<Widget>[
                    const SizedBox(height: NoboSpace.sm),
                    AdsBanner(
                      tone: AdsBannerTone.positive,
                      title: 'Connected to ads',
                      message:
                          'Meta will attribute conversions to '
                          '${_pixelName(pixels, _pixelId!)}.',
                    ),
                  ],
                ],
              ),
              const SizedBox(height: NoboSpace.xl),

              // ---------------------------------------------------------------
              // Locations
              // ---------------------------------------------------------------
              AdsFormSection(
                title: 'Target locations',
                icon: Icons.place_outlined,
                caption:
                    'Broad geographic targeting. A remarketing audience can '
                    'replace it entirely.',
                trailing: _locations.isEmpty && _pins.isEmpty
                    ? null
                    : Text(
                        '${_locations.length + _pins.length} active',
                        style: NoboType.caption.copyWith(
                          color: c.primary,
                          fontSize: 10.5,
                          fontWeight: FontWeight.w700,
                        ),
                      ),
                children: <Widget>[
                  NoboSegmented<int>(
                    segments: const <({int value, String label})>[
                      (value: 0, label: 'Search cities'),
                      (value: 1, label: 'Map pin'),
                    ],
                    selected: _locationTab,
                    onChanged: (int v) => setState(() => _locationTab = v),
                  ),
                  const SizedBox(height: NoboSpace.md),
                  if (_locationTab == 0) ...<Widget>[
                    if (_locations.isNotEmpty) ...<Widget>[
                      Wrap(
                        spacing: NoboSpace.sm,
                        runSpacing: NoboSpace.sm,
                        children: <Widget>[
                          for (int i = 0; i < _locations.length; i++)
                            _LocationChip(
                              location: _locations[i],
                              onRadius: (int r) => setState(() {
                                _locations[i] = _locations[i].copyWith(
                                  radius: r.clamp(17, 80),
                                );
                              }),
                              onRemove: () => setState(
                                () => _locations.removeAt(i),
                              ),
                            ),
                        ],
                      ),
                      const SizedBox(height: NoboSpace.md),
                    ],
                    NoboTextField(
                      controller: _citySearch,
                      hint: 'Search city…',
                      prefixIcon: Icons.place_outlined,
                      onChanged: _onCityQueryChanged,
                      suffix: _searchingCity
                          ? const Padding(
                              padding: EdgeInsets.all(12),
                              child: SizedBox(
                                width: 14,
                                height: 14,
                                child: CircularProgressIndicator(strokeWidth: 2),
                              ),
                            )
                          : null,
                    ),
                    if (_cityResults.isNotEmpty) ...<Widget>[
                      const SizedBox(height: NoboSpace.sm),
                      NoboCard(
                        padding: EdgeInsets.zero,
                        child: Column(
                          children: <Widget>[
                            for (final LocationOption option in _cityResults)
                              InkWell(
                                onTap: () => _addLocation(option),
                                child: Padding(
                                  padding: const EdgeInsets.symmetric(
                                    horizontal: NoboSpace.md,
                                    vertical: NoboSpace.md,
                                  ),
                                  child: Row(
                                    children: <Widget>[
                                      Expanded(
                                        child: Column(
                                          crossAxisAlignment:
                                              CrossAxisAlignment.start,
                                          children: <Widget>[
                                            Text(
                                              option.name,
                                              style: NoboType.label.copyWith(
                                                color: c.ink,
                                                fontSize: 12.5,
                                              ),
                                            ),
                                            Text(
                                              option.subtitle,
                                              style: NoboType.caption.copyWith(
                                                color: c.inkTertiary,
                                                fontSize: 10,
                                              ),
                                            ),
                                          ],
                                        ),
                                      ),
                                      Icon(
                                        Icons.add_circle_outline_rounded,
                                        size: 17,
                                        color: c.primary,
                                      ),
                                    ],
                                  ),
                                ),
                              ),
                          ],
                        ),
                      ),
                    ],
                  ] else
                    AdsMapPicker(
                      pins: _pins,
                      onPinsChange: (List<DroppedPin> pins) =>
                          setState(() => _pins = pins),
                    ),
                ],
              ),
              const SizedBox(height: NoboSpace.xl),

              // ---------------------------------------------------------------
              // Remarketing
              // ---------------------------------------------------------------
              _RemarketingBlock(
                enabled: _remarketing,
                onToggle: (bool v) => setState(() => _remarketing = v),
                selected: _audienceIds,
                onToggleAudience: (String id, bool on) => setState(() {
                  if (on) {
                    _audienceIds.add(id);
                  } else {
                    _audienceIds.remove(id);
                  }
                }),
              ),
              const SizedBox(height: NoboSpace.xl),

              // ---------------------------------------------------------------
              // Audience details
              // ---------------------------------------------------------------
              AdsFormSection(
                title: 'Audience and budget',
                icon: Icons.tune_rounded,
                children: <Widget>[
                  AdsChoiceField<String>(
                    label: 'Gender',
                    options: <({String value, String label})>[
                      for (final String g in genderOptions)
                        (value: g, label: g),
                    ],
                    value: _gender,
                    onChanged: (String v) => setState(() => _gender = v),
                  ),
                  const SizedBox(height: NoboSpace.base),
                  AdsFieldLabel(
                    'Daily budget (${currencySymbol(profile.currency)})',
                    trailing: Text(
                      'min ${money(_minBudget.toDouble(), profile.currency)}',
                      style: NoboType.caption.copyWith(
                        color: c.inkTertiary,
                        fontSize: 9.5,
                      ),
                    ),
                  ),
                  NoboTextField(
                    controller: _budget,
                    hint: '500',
                    keyboardType: TextInputType.number,
                    prefixIcon: Icons.currency_rupee_rounded,
                    onChanged: (String _) => setState(() {}),
                  ),
                  const SizedBox(height: NoboSpace.base),
                  Row(
                    children: <Widget>[
                      Expanded(
                        child: AdsChoiceField<int>(
                          label: 'Min age',
                          options: <({int value, String label})>[
                            for (int age = 18; age <= 65; age++)
                              (value: age, label: '$age'),
                          ],
                          value: _ageMin,
                          onChanged: (int v) => setState(() {
                            _ageMin = v;
                            if (_ageMax < v) _ageMax = v;
                          }),
                        ),
                      ),
                      const SizedBox(width: NoboSpace.sm),
                      Expanded(
                        child: AdsChoiceField<int>(
                          label: 'Max age',
                          options: <({int value, String label})>[
                            for (int age = _ageMin; age <= 65; age++)
                              (
                                value: age,
                                label: age == 65 ? '65+' : '$age',
                              ),
                          ],
                          value: _ageMax,
                          onChanged: (int v) => setState(() => _ageMax = v),
                        ),
                      ),
                    ],
                  ),
                ],
              ),
              const SizedBox(height: NoboSpace.xl),

              // ---------------------------------------------------------------
              // Lead form
              // ---------------------------------------------------------------
              if (_campaignType == 'instant_form') ...<Widget>[
                AdsFormSection(
                  title: 'Lead form questions',
                  icon: Icons.assignment_outlined,
                  caption:
                      'The form asks: '
                      '${_formFields.map((String id) => leadFormField(id)?.label ?? id).join(', ')}.',
                  trailing: GestureDetector(
                    onTap: () => setState(
                      () => _formFields = <String>[...defaultLeadFormFields],
                    ),
                    behavior: HitTestBehavior.opaque,
                    child: Text(
                      'Reset to default',
                      style: NoboType.caption.copyWith(
                        color: c.primary,
                        fontSize: 10.5,
                        fontWeight: FontWeight.w700,
                      ),
                    ),
                  ),
                  children: <Widget>[
                    Wrap(
                      spacing: 6,
                      runSpacing: 6,
                      children: <Widget>[
                        for (final LeadFormFieldDef field in leadFormFields)
                          _ToggleChip(
                            label: field.label,
                            on: _formFields.contains(field.id),
                            onTap: () => _toggleFormField(field.id),
                          ),
                      ],
                    ),
                    if (_formFields.contains('PHONE')) ...<Widget>[
                      const SizedBox(height: NoboSpace.sm),
                      Text(
                        'Meta labels the mobile field “Phone number”; it still '
                        'captures the WhatsApp number.',
                        style: NoboType.caption.copyWith(
                          color: c.inkTertiary,
                          fontSize: 10.5,
                          height: 1.4,
                        ),
                      ),
                    ],
                    const SizedBox(height: NoboSpace.base),
                    for (int i = 0; i < _questions.length; i++)
                      Padding(
                        padding: const EdgeInsets.only(bottom: NoboSpace.sm),
                        child: _QuestionRow(
                          question: _questions[i],
                          onRemove: () =>
                              setState(() => _questions.removeAt(i)),
                        ),
                      ),
                    if (!_addingQuestion) ...<Widget>[
                      Wrap(
                        spacing: 6,
                        runSpacing: 6,
                        children: <Widget>[
                          for (final QuestionPreset preset in questionPresets)
                            _ToggleChip(
                              label: preset.label,
                              on: _questions.any(
                                (CustomQuestion q) =>
                                    q.label == questionPreset(preset.key).label,
                              ),
                              onTap: () => setState(() {
                                final CustomQuestion q = questionPreset(
                                  preset.key,
                                );
                                final bool exists = _questions.any(
                                  (CustomQuestion x) => x.label == q.label,
                                );
                                if (exists) {
                                  _questions.removeWhere(
                                    (CustomQuestion x) => x.label == q.label,
                                  );
                                } else {
                                  _questions.add(q);
                                }
                              }),
                            ),
                          _ToggleChip(
                            label: 'Custom question',
                            on: false,
                            onTap: () =>
                                setState(() => _addingQuestion = true),
                          ),
                        ],
                      ),
                    ] else
                      _QuestionEditor(
                        label: _questionLabel,
                        onCancel: () => setState(() {
                          _addingQuestion = false;
                          _questionLabel.clear();
                        }),
                        onSave: (CustomQuestion question) => setState(() {
                          _questions.add(question);
                          _addingQuestion = false;
                          _questionLabel.clear();
                        }),
                      ),
                  ],
                ),
                const SizedBox(height: NoboSpace.xl),
              ],

              // ---------------------------------------------------------------
              // Blockers and job progress
              // ---------------------------------------------------------------
              if (_jobMessage.isNotEmpty)
                Padding(
                  padding: const EdgeInsets.only(bottom: NoboSpace.md),
                  child: AdsBanner(
                    tone: _jobStatus == 'failed'
                        ? AdsBannerTone.danger
                        : _jobStatus == 'completed'
                        ? AdsBannerTone.positive
                        : AdsBannerTone.info,
                    title: _jobStatus == 'failed'
                        ? 'Launch could not be confirmed'
                        : _jobStatus == 'completed'
                        ? 'Campaign launched'
                        : 'Launching',
                    message: _jobMessage,
                  ),
                ),
              if (blockers.isNotEmpty && _jobId == null)
                AdsBanner(
                  tone: AdsBannerTone.caution,
                  title: blockers.length == 1
                      ? 'One thing is stopping this launch'
                      : '${blockers.length} things are stopping this launch',
                  message:
                      '${blockers.map((String b) => '• $b').join('\n')}\n\n'
                      'Fix these and the launch button becomes active.',
                ),
            ],
          ),
        ),
        AdsSheetFooter(
          label: launchLabel,
          loading: busy,
          icon: Icons.bolt_rounded,
          onPressed: blockers.isEmpty && !busy && _jobId == null
              ? () => unawaited(_launch(profile))
              : null,
        ),
      ],
    );
  }

  String _pixelName(List<MetaPixel> pixels, String id) {
    for (final MetaPixel p in pixels) {
      if (p.id == id) return p.name;
    }
    return id;
  }
}

// ---------------------------------------------------------------------------
// Pieces
// ---------------------------------------------------------------------------

class _GoalTile extends StatelessWidget {
  const _GoalTile({
    required this.goal,
    required this.selected,
    required this.onTap,
  });

  final CampaignGoalDef goal;
  final bool selected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return GestureDetector(
      onTap: onTap,
      behavior: HitTestBehavior.opaque,
      child: Container(
        width: double.infinity,
        padding: const EdgeInsets.all(NoboSpace.md),
        decoration: BoxDecoration(
          color: selected ? c.primaryWash : c.surface,
          borderRadius: NoboRadius.rLg,
          border: Border.all(
            color: selected ? c.primary : c.border,
            width: selected ? 1.6 : 1,
          ),
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Row(
              children: <Widget>[
                Expanded(
                  child: Text(
                    goal.label,
                    style: NoboType.label.copyWith(
                      color: selected ? c.primary : c.ink,
                      fontSize: 13,
                    ),
                  ),
                ),
                Icon(
                  selected
                      ? Icons.check_circle_rounded
                      : Icons.radio_button_unchecked_rounded,
                  size: 15,
                  color: selected ? c.primary : c.borderStrong,
                ),
              ],
            ),
            const SizedBox(height: 3),
            Text(
              goal.blurb,
              style: NoboType.caption.copyWith(
                color: c.inkSecondary,
                fontSize: 11,
                height: 1.4,
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _Chip extends StatelessWidget {
  const _Chip({required this.label, required this.onRemove});

  final String label;
  final VoidCallback onRemove;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Container(
      padding: const EdgeInsets.fromLTRB(10, 5, 5, 5),
      decoration: BoxDecoration(
        color: c.cautionWash,
        borderRadius: NoboRadius.rMd,
        border: Border.all(color: c.caution.withValues(alpha: 0.3)),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 190),
            child: Text(
              label,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: NoboType.label.copyWith(
                color: c.caution,
                fontSize: 11.5,
              ),
            ),
          ),
          GestureDetector(
            onTap: onRemove,
            behavior: HitTestBehavior.opaque,
            child: Padding(
              padding: const EdgeInsets.all(3),
              child: Icon(Icons.close_rounded, size: 13, color: c.caution),
            ),
          ),
        ],
      ),
    );
  }
}

class _LocationChip extends StatefulWidget {
  const _LocationChip({
    required this.location,
    required this.onRadius,
    required this.onRemove,
  });

  final MetaLocation location;
  final ValueChanged<int> onRadius;
  final VoidCallback onRemove;

  @override
  State<_LocationChip> createState() => _LocationChipState();
}

class _LocationChipState extends State<_LocationChip> {
  late final TextEditingController _radius = TextEditingController(
    text: '${widget.location.radius}',
  );

  @override
  void dispose() {
    _radius.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final bool isCity = widget.location.location.type == 'city';
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
      decoration: BoxDecoration(
        color: c.primaryWash,
        borderRadius: NoboRadius.rMd,
        border: Border.all(color: c.primary.withValues(alpha: 0.3)),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          Icon(Icons.place, size: 12, color: c.primary),
          const SizedBox(width: 4),
          ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 130),
            child: Text(
              widget.location.location.name,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: NoboType.label.copyWith(color: c.primary, fontSize: 11.5),
            ),
          ),
          if (isCity) ...<Widget>[
            const SizedBox(width: 6),
            SizedBox(
              width: 34,
              child: TextField(
                controller: _radius,
                keyboardType: TextInputType.number,
                textAlign: TextAlign.center,
                inputFormatters: <TextInputFormatter>[
                  FilteringTextInputFormatter.digitsOnly,
                ],
                onSubmitted: (String v) =>
                    widget.onRadius(int.tryParse(v) ?? 20),
                style: NoboType.numeric(
                  NoboType.label.copyWith(color: c.primary, fontSize: 11.5),
                ),
                decoration: const InputDecoration(
                  isDense: true,
                  border: InputBorder.none,
                  contentPadding: EdgeInsets.zero,
                ),
              ),
            ),
            Text(
              'km',
              style: NoboType.caption.copyWith(
                color: c.inkTertiary,
                fontSize: 9.5,
              ),
            ),
          ],
          GestureDetector(
            onTap: widget.onRemove,
            behavior: HitTestBehavior.opaque,
            child: Padding(
              padding: const EdgeInsets.all(3),
              child: Icon(Icons.close_rounded, size: 13, color: c.primary),
            ),
          ),
        ],
      ),
    );
  }
}

class _ToggleChip extends StatelessWidget {
  const _ToggleChip({
    required this.label,
    required this.on,
    required this.onTap,
  });

  final String label;
  final bool on;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return GestureDetector(
      onTap: onTap,
      behavior: HitTestBehavior.opaque,
      child: Container(
        padding: const EdgeInsets.symmetric(
          horizontal: NoboSpace.md,
          vertical: 6,
        ),
        decoration: BoxDecoration(
          color: on ? c.primary : c.surface,
          borderRadius: NoboRadius.rPill,
          border: Border.all(color: on ? c.primary : c.border),
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            Icon(
              on ? Icons.check_rounded : Icons.add_rounded,
              size: 11,
              color: on ? c.onPrimary : c.inkSecondary,
            ),
            const SizedBox(width: 3),
            Text(
              label,
              style: NoboType.label.copyWith(
                color: on ? c.onPrimary : c.inkSecondary,
                fontSize: 11,
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _QuestionRow extends StatelessWidget {
  const _QuestionRow({required this.question, required this.onRemove});

  final CustomQuestion question;
  final VoidCallback onRemove;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return NoboCard(
      padding: const EdgeInsets.all(NoboSpace.md),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Text(
                  question.label,
                  style: NoboType.label.copyWith(color: c.ink, fontSize: 12.5),
                ),
                const SizedBox(height: 4),
                Wrap(
                  spacing: 5,
                  runSpacing: 4,
                  children: <Widget>[
                    Container(
                      padding: const EdgeInsets.symmetric(
                        horizontal: 7,
                        vertical: 2,
                      ),
                      decoration: BoxDecoration(
                        color: c.primaryWash,
                        borderRadius: NoboRadius.rPill,
                      ),
                      child: Text(
                        question.isChoice ? 'Multiple choice' : 'Short answer',
                        style: NoboType.micro.copyWith(
                          color: c.primary,
                          fontSize: 8.5,
                        ),
                      ),
                    ),
                    for (final String option in question.options)
                      Container(
                        padding: const EdgeInsets.symmetric(
                          horizontal: 7,
                          vertical: 2,
                        ),
                        decoration: BoxDecoration(
                          color: c.surfaceSunken,
                          borderRadius: NoboRadius.rPill,
                        ),
                        child: Text(
                          option,
                          style: NoboType.caption.copyWith(
                            color: c.inkSecondary,
                            fontSize: 9.5,
                          ),
                        ),
                      ),
                  ],
                ),
              ],
            ),
          ),
          GestureDetector(
            onTap: onRemove,
            behavior: HitTestBehavior.opaque,
            child: Padding(
              padding: const EdgeInsets.all(5),
              child: Icon(
                Icons.close_rounded,
                size: 15,
                color: c.inkTertiary,
              ),
            ),
          ),
        ],
      ),
    );
  }
}

class _QuestionEditor extends StatefulWidget {
  const _QuestionEditor({
    required this.label,
    required this.onCancel,
    required this.onSave,
  });

  final TextEditingController label;
  final VoidCallback onCancel;
  final ValueChanged<CustomQuestion> onSave;

  @override
  State<_QuestionEditor> createState() => _QuestionEditorState();
}

class _QuestionEditorState extends State<_QuestionEditor> {
  bool _multipleChoice = false;
  final List<TextEditingController> _options = <TextEditingController>[
    TextEditingController(),
  ];

  @override
  void dispose() {
    for (final TextEditingController c in _options) {
      c.dispose();
    }
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return NoboCard(
      padding: const EdgeInsets.all(NoboSpace.md),
      color: c.surfaceSunken,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          NoboTextField(
            controller: widget.label,
            hint: 'Question text…',
            onChanged: (String _) => setState(() {}),
          ),
          const SizedBox(height: NoboSpace.sm),
          NoboSegmented<int>(
            segments: const <({int value, String label})>[
              (value: 0, label: 'Short answer'),
              (value: 1, label: 'Multiple choice'),
            ],
            selected: _multipleChoice ? 1 : 0,
            onChanged: (int v) => setState(() => _multipleChoice = v == 1),
          ),
          if (_multipleChoice) ...<Widget>[
            const SizedBox(height: NoboSpace.sm),
            for (int i = 0; i < _options.length; i++)
              Padding(
                padding: const EdgeInsets.only(bottom: 6),
                child: Row(
                  children: <Widget>[
                    Expanded(
                      child: NoboTextField(
                        controller: _options[i],
                        hint: 'Option ${i + 1}',
                      ),
                    ),
                    GestureDetector(
                      onTap: () {
                        if (_options.length == 1) return;
                        setState(() {
                          _options.removeAt(i).dispose();
                        });
                      },
                      behavior: HitTestBehavior.opaque,
                      child: Padding(
                        padding: const EdgeInsets.all(8),
                        child: Icon(
                          Icons.remove_circle_outline_rounded,
                          size: 17,
                          color: c.inkTertiary,
                        ),
                      ),
                    ),
                  ],
                ),
              ),
            GestureDetector(
              onTap: () => setState(
                () => _options.add(TextEditingController()),
              ),
              behavior: HitTestBehavior.opaque,
              child: Row(
                children: <Widget>[
                  Icon(
                    Icons.add_circle_outline_rounded,
                    size: 14,
                    color: c.primary,
                  ),
                  const SizedBox(width: 4),
                  Text(
                    'Add another option',
                    style: NoboType.label.copyWith(
                      color: c.primary,
                      fontSize: 11.5,
                    ),
                  ),
                ],
              ),
            ),
          ],
          const SizedBox(height: NoboSpace.md),
          Row(
            children: <Widget>[
              Expanded(
                child: NoboButton(
                  label: 'Cancel',
                  variant: NoboButtonVariant.ghost,
                  expand: true,
                  onPressed: widget.onCancel,
                ),
              ),
              const SizedBox(width: NoboSpace.sm),
              Expanded(
                child: NoboButton(
                  label: 'Save question',
                  expand: true,
                  onPressed: widget.label.text.trim().isEmpty
                      ? null
                      : () => widget.onSave(
                          CustomQuestion(
                            label: widget.label.text.trim(),
                            type: _multipleChoice
                                ? 'MULTIPLE_CHOICE'
                                : 'SHORT_ANSWER',
                            options: _multipleChoice
                                ? _options
                                      .map(
                                        (TextEditingController c) =>
                                            c.text.trim(),
                                      )
                                      .where((String o) => o.isNotEmpty)
                                      .toList(growable: false)
                                : const <String>[],
                          ),
                        ),
                ),
              ),
            ],
          ),
        ],
      ),
    );
  }
}

class _RemarketingBlock extends ConsumerWidget {
  const _RemarketingBlock({
    required this.enabled,
    required this.onToggle,
    required this.selected,
    required this.onToggleAudience,
  });

  final bool enabled;
  final ValueChanged<bool> onToggle;
  final Set<String> selected;
  final void Function(String id, bool on) onToggleAudience;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final NoboColors c = context.nobo;
    final AsyncValue<List<CustomAudience>> async = ref.watch(
      adsCustomAudiencesProvider,
    );
    final List<CustomAudience> audiences =
        async.value ?? const <CustomAudience>[];

    return NoboCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Row(
                      children: <Widget>[
                        Icon(Icons.people_alt_outlined, size: 15, color: c.primary),
                        const SizedBox(width: 5),
                        Text(
                          'Run as remarketing campaign',
                          style: NoboType.label.copyWith(
                            color: c.ink,
                            fontSize: 12.5,
                          ),
                        ),
                      ],
                    ),
                    const SizedBox(height: 3),
                    Text(
                      'Target your existing Meta custom audiences instead of '
                      'broad geographic targeting.',
                      style: NoboType.caption.copyWith(
                        color: c.inkSecondary,
                        fontSize: 11,
                        height: 1.4,
                      ),
                    ),
                  ],
                ),
              ),
              Switch(
                value: enabled,
                onChanged: onToggle,
                activeThumbColor: Colors.white,
                activeTrackColor: c.primary,
              ),
            ],
          ),
          if (enabled) ...<Widget>[
            const SizedBox(height: NoboSpace.md),
            if (async.isLoading)
              const Padding(
                padding: EdgeInsets.symmetric(vertical: NoboSpace.sm),
                child: NoboLoading(label: 'Fetching audiences…'),
              )
            else if (async.hasError)
              WebSectionError(
                error: async.error!,
                title: 'Custom audiences could not be loaded',
                onRetry: () => ref.invalidate(adsCustomAudiencesProvider),
              )
            else if (audiences.isEmpty)
              Text(
                'No custom audiences found in this ad account. Create or upload '
                'one in Profile → Audiences first.',
                style: NoboType.caption.copyWith(
                  color: c.inkTertiary,
                  height: 1.4,
                ),
              )
            else
              for (final CustomAudience audience in audiences)
                Padding(
                  padding: const EdgeInsets.only(bottom: 6),
                  child: _AudienceRow(
                    audience: audience,
                    checked: selected.contains(audience.id),
                    onToggle: (bool on) =>
                        onToggleAudience(audience.id, on),
                  ),
                ),
          ],
        ],
      ),
    );
  }
}

class _AudienceRow extends StatelessWidget {
  const _AudienceRow({
    required this.audience,
    required this.checked,
    required this.onToggle,
  });

  final CustomAudience audience;
  final bool checked;
  final ValueChanged<bool> onToggle;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return GestureDetector(
      onTap: () => onToggle(!checked),
      behavior: HitTestBehavior.opaque,
      child: Container(
        padding: const EdgeInsets.all(NoboSpace.sm),
        decoration: BoxDecoration(
          color: checked ? c.primaryWash : c.surface,
          borderRadius: NoboRadius.rMd,
          border: Border.all(
            color: checked ? c.primary.withValues(alpha: 0.4) : c.border,
          ),
        ),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Icon(
              checked
                  ? Icons.check_box_rounded
                  : Icons.check_box_outline_blank_rounded,
              size: 17,
              color: checked ? c.primary : c.inkTertiary,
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
                          audience.name,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: NoboType.label.copyWith(
                            color: c.ink,
                            fontSize: 12,
                          ),
                        ),
                      ),
                      Text(
                        audience.subtype.replaceAll('_', ' ').toUpperCase(),
                        style: NoboType.micro.copyWith(
                          color: c.inkTertiary,
                          fontSize: 8.5,
                        ),
                      ),
                    ],
                  ),
                  if (audience.description != null) ...<Widget>[
                    const SizedBox(height: 1),
                    Text(
                      audience.description!,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: NoboType.caption.copyWith(
                        color: c.inkTertiary,
                        fontSize: 10,
                      ),
                    ),
                  ],
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}
