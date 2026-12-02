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
import '../../data/repositories/nobo_failure.dart';
import '../shared/media_widgets.dart';
import 'ads_api.dart';
import 'ads_creative_picker.dart';
import 'ads_models.dart';
import 'ads_widgets.dart';

/// The **AdRolls Strategist** — the web page's `orchestrator` modal.
///
/// The web flow is a stepped conversation with Andromeda, and the steps are the
/// same here:
///
///  1. **Strategy** — either "Deep AI Analysis", which measures what the
///     existing creatives actually did before suggesting anything, or "Manual
///     selection", which pushes creatives you already have;
///  2. **Assets** — the measured analysis (per-creative verdicts), the AI's
///     strategy insight, the angles it proposes, the visual style and how many
///     variations to render;
///  3. **Review** — the generated creatives, picked and then pushed to the live
///     campaign as new ads;
///  4. **Done**.
///
/// Generation is asynchronous on the server (it returns a batch id and renders
/// into the asset library), so the sheet polls the batch and shows what arrives.
Future<void> showStrategistSheet({
  required BuildContext context,
  required AdCampaign campaign,
  required String currency,
}) {
  return showNoboSheet<void>(
    context: context,
    expand: true,
    builder: (BuildContext ctx) =>
        _StrategistSheet(campaign: campaign, currency: currency),
  );
}

enum _Stage { setup, analyzing, presenting, generating, reviewing, pushing, done }

class _StrategistSheet extends ConsumerStatefulWidget {
  const _StrategistSheet({required this.campaign, required this.currency});

  final AdCampaign campaign;
  final String currency;

  @override
  ConsumerState<_StrategistSheet> createState() => _StrategistSheetState();
}

class _StrategistSheetState extends ConsumerState<_StrategistSheet> {
  _Stage _stage = _Stage.setup;
  Object? _error;
  String _insight = '';
  AdStrategyAnalysis _analysis = const AdStrategyAnalysis.empty();
  List<AdVariation> _variations = const <AdVariation>[];
  List<AdVariation> _generated = const <AdVariation>[];
  final Set<int> _selectedAngles = <int>{};
  final Set<String> _selectedAssets = <String>{};
  String _style = 'hyper';
  int _count = 5;
  final String _instructions = '';
  String? _batchId;
  String? _leadFormId;
  List<String> _winningImageUrls = const <String>[];
  int _pushed = 0;
  Timer? _poll;

  @override
  void dispose() {
    _poll?.cancel();
    super.dispose();
  }

  // ---------------------------------------------------------------------
  // Strategy
  // ---------------------------------------------------------------------

  Future<void> _startAnalysis() async {
    setState(() {
      _stage = _Stage.analyzing;
      _error = null;
    });
    try {
      final AdStrategyResult result = await ref
          .read(adsApiProvider)
          .analyseForStrategy(
            widget.campaign.id,
            style: _style,
            userInstructions: _instructions,
          );
      if (!mounted) return;
      if (!result.isSuccess) {
        setState(() {
          _stage = _Stage.setup;
          _error = result.hasInsufficientData
              ? result.message.isEmpty
                    ? 'This campaign does not have enough active delivery data '
                          'to optimize yet.'
                    : result.message
              : result.message.isEmpty
              ? 'The analysis failed.'
              : result.message;
        });
        return;
      }
      setState(() {
        _insight = result.insight;
        _analysis = result.analysis;
        _variations = result.variations;
        _winningImageUrls = result.winningImageUrls;
        _leadFormId = result.leadFormId;
        _selectedAngles
          ..clear()
          ..addAll(
            List<int>.generate(result.variations.length, (int i) => i),
          );
        _stage = _Stage.presenting;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _stage = _Stage.setup;
        _error = mapError(e).message;
      });
    }
  }

  Future<void> _generate() async {
    setState(() {
      _stage = _Stage.generating;
      _error = null;
    });
    try {
      final String batchId = await ref
          .read(adsApiProvider)
          .generateStrategyCreatives(
            campaignId: widget.campaign.id,
            variations: <AdVariation>[
              for (int i = 0; i < _variations.length; i++)
                if (_selectedAngles.contains(i)) _variations[i],
            ],
            winningImageUrls: _winningImageUrls,
            count: _count,
            style: _style,
            userInstructions: _instructions,
          );
      if (!mounted) return;
      setState(() => _batchId = batchId);
      _startPolling(batchId);
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _stage = _Stage.presenting;
        _error = mapError(e).message;
      });
    }
  }

  /// The server renders into the asset library under the batch id, so the sheet
  /// polls that batch until the requested number of creatives has arrived.
  void _startPolling(String batchId) {
    _poll?.cancel();
    _poll = Timer.periodic(const Duration(seconds: 8), (Timer _) {
      unawaited(_pollBatch(batchId));
    });
    unawaited(_pollBatch(batchId));
  }

  Future<void> _pollBatch(String batchId) async {
    final List<AdVariation> assets = await ref
        .read(adsApiProvider)
        .batchAssets(batchId);
    if (!mounted) return;
    if (assets.isEmpty) return;
    setState(() {
      _generated = assets;
      _selectedAssets
        ..clear()
        ..addAll(assets.map((AdVariation a) => a.assetId));
      _stage = _Stage.reviewing;
    });
    _poll?.cancel();
  }

  // ---------------------------------------------------------------------
  // Manual selection
  // ---------------------------------------------------------------------

  Future<void> _pickManually() async {
    final List<SelectedCreative>? picked = await showAssetSelectorSheet(
      context: context,
      selected: const <SelectedCreative>[],
    );
    if (picked == null || picked.isEmpty || !mounted) return;
    setState(() {
      _generated = picked
          .map(
            (SelectedCreative c) => AdVariation(
              title: c.name,
              imagePrompt: '',
              headline: '',
              primaryText: '',
              description: '',
              imageUrl: c.previewUrl,
              caption: '',
              assetId: c.assetId ?? '',
              isVideo: c.isVideo,
            ),
          )
          .toList(growable: false);
      _selectedAssets
        ..clear()
        ..addAll(_generated.map((AdVariation a) => a.assetId));
      _stage = _Stage.reviewing;
    });
  }

  // ---------------------------------------------------------------------
  // Push
  // ---------------------------------------------------------------------

  Future<void> _push() async {
    setState(() {
      _stage = _Stage.pushing;
      _error = null;
    });
    try {
      final int pushed = await ref
          .read(adsApiProvider)
          .pushOptimizedAds(
            campaignId: widget.campaign.id,
            assets: <AdVariation>[
              for (final AdVariation a in _generated)
                if (_selectedAssets.contains(a.assetId)) a,
            ],
            leadFormId: _leadFormId,
          );
      if (!mounted) return;
      setState(() {
        _pushed = pushed;
        _stage = _Stage.done;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _stage = _Stage.reviewing;
        _error = mapError(e).message;
      });
    }
  }

  // ---------------------------------------------------------------------
  // Build
  // ---------------------------------------------------------------------

  int get _stepIndex => switch (_stage) {
    _Stage.setup || _Stage.analyzing => 1,
    _Stage.presenting || _Stage.generating => 2,
    _Stage.reviewing || _Stage.pushing => 3,
    _Stage.done => 4,
  };

  @override
  Widget build(BuildContext context) {
    return Column(
      mainAxisSize: MainAxisSize.min,
      children: <Widget>[
        NoboSheetHeader(
          title: 'AdRolls Strategist',
          subtitle: 'Andromeda optimization · ${widget.campaign.name}',
          onClose: () => Navigator.of(context).pop(),
        ),
        Padding(
          padding: const EdgeInsets.fromLTRB(
            NoboSpace.gutter,
            0,
            NoboSpace.gutter,
            NoboSpace.md,
          ),
          child: AdsStepRail(
            steps: const <String>['Strategy', 'Assets', 'Review', 'Done'],
            current: _stepIndex,
          ),
        ),
        Flexible(
          child: ListView(
            padding: const EdgeInsets.fromLTRB(
              NoboSpace.gutter,
              0,
              NoboSpace.gutter,
              NoboSpace.base,
            ),
            children: <Widget>[
              if (_error != null) ...<Widget>[
                AdsBanner(
                  tone: AdsBannerTone.danger,
                  title: 'The Strategist stopped',
                  message: '$_error',
                ),
                const SizedBox(height: NoboSpace.md),
              ],
              switch (_stage) {
                _Stage.setup => _setup(context),
                _Stage.analyzing => _spinner(
                  context,
                  title: 'Andromeda is thinking…',
                  detail:
                      'Analyzing past performance, competitor angles and visual '
                      'DNA, then judging what each creative actually did.',
                ),
                _Stage.presenting => _presenting(context),
                _Stage.generating => _spinner(
                  context,
                  title: 'Crafting your new variations…',
                  detail:
                      'This takes a minute or two. The creatives land in your '
                      'library automatically, and appear here when they arrive.',
                  progress: true,
                ),
                _Stage.reviewing => _reviewing(context),
                _Stage.pushing => _spinner(
                  context,
                  title: 'Pushing to Meta…',
                  detail:
                      'Creating the new ads inside this campaign and inheriting '
                      'its form, link and tracking.',
                ),
                _Stage.done => _done(context),
              },
            ],
          ),
        ),
        if (_stage == _Stage.presenting)
          AdsSheetFooter(
            label: 'Generate ${_selectedAngles.length * _count} crops',
            icon: Icons.auto_awesome_rounded,
            onPressed: _selectedAngles.isEmpty ? null : () => unawaited(_generate()),
          ),
        if (_stage == _Stage.reviewing)
          AdsSheetFooter(
            label: _selectedAssets.isEmpty
                ? 'Select at least one creative'
                : 'Push ${_selectedAssets.length} ads to Meta',
            icon: Icons.cloud_upload_outlined,
            onPressed: _selectedAssets.isEmpty ? null : () => unawaited(_push()),
          ),
        if (_stage == _Stage.done)
          AdsSheetFooter(
            label: 'Close',
            icon: Icons.check_rounded,
            onPressed: () => Navigator.of(context).pop(),
          ),
      ],
    );
  }

  Widget _setup(BuildContext context) {
    final NoboColors c = context.nobo;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Text(
          'The measurement comes first. Andromeda reads what this campaign’s '
          'creatives actually did, then tells you which angles to keep — and '
          'only then renders new ones.',
          style: NoboType.body.copyWith(
            color: c.inkSecondary,
            fontSize: 13,
            height: 1.5,
          ),
        ),
        const SizedBox(height: NoboSpace.base),
        _ChoiceCard(
          icon: Icons.auto_awesome_rounded,
          title: 'Deep AI analysis',
          body:
              'Measure the live creatives, judge each one, and propose the '
              'highest-performing angles automatically.',
          accent: c.accent,
          onTap: () => unawaited(_startAnalysis()),
        ),
        const SizedBox(height: NoboSpace.sm),
        _ChoiceCard(
          icon: Icons.video_library_outlined,
          title: 'Manual selection',
          body:
              'Pick creatives you already have and publish them straight into '
              'this campaign.',
          accent: c.primary,
          onTap: () => unawaited(_pickManually()),
        ),
      ],
    );
  }

  Widget _spinner(
    BuildContext context, {
    required String title,
    required String detail,
    bool progress = false,
  }) {
    final NoboColors c = context.nobo;
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: NoboSpace.xxl),
      child: Column(
        children: <Widget>[
          const NoboLoading(),
          const SizedBox(height: NoboSpace.base),
          Text(
            title,
            textAlign: TextAlign.center,
            style: NoboType.subtitle.copyWith(color: c.ink, fontSize: 15),
          ),
          const SizedBox(height: 6),
          Text(
            detail,
            textAlign: TextAlign.center,
            style: NoboType.caption.copyWith(
              color: c.inkTertiary,
              height: 1.5,
            ),
          ),
          if (progress) ...<Widget>[
            const SizedBox(height: NoboSpace.base),
            NoboButton(
              label: 'Check now',
              variant: NoboButtonVariant.outline,
              size: NoboButtonSize.small,
              icon: Icons.refresh_rounded,
              onPressed: _batchId == null
                  ? null
                  : () => unawaited(_pollBatch(_batchId!)),
            ),
          ],
        ],
      ),
    );
  }

  Widget _presenting(BuildContext context) {
    final NoboColors c = context.nobo;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        if (!_analysis.isEmpty) ...<Widget>[
          NoboCard(
            padding: const EdgeInsets.all(NoboSpace.md),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Row(
                  children: <Widget>[
                    Expanded(
                      child: Text(
                        'WHAT THE CREATIVES ACTUALLY DID',
                        style: NoboType.micro.copyWith(
                          color: c.inkTertiary,
                          fontSize: 9,
                        ),
                      ),
                    ),
                    Text(
                      _analysis.window,
                      style: NoboType.micro.copyWith(
                        color: c.inkTertiary,
                        fontSize: 9,
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 6),
                Text(
                  _analysis.summary,
                  style: NoboType.body.copyWith(
                    color: c.inkSecondary,
                    fontSize: 12.5,
                    height: 1.45,
                  ),
                ),
                const SizedBox(height: NoboSpace.sm),
                for (final AdStrategyCreative creative
                    in _analysis.creatives.take(6))
                  _VerdictRow(creative: creative, currency: widget.currency),
              ],
            ),
          ),
          const SizedBox(height: NoboSpace.md),
        ],
        if (_insight.isNotEmpty)
          Container(
            width: double.infinity,
            padding: const EdgeInsets.all(NoboSpace.base),
            decoration: BoxDecoration(
              color: c.accentWash,
              borderRadius: NoboRadius.rLg,
              border: Border.all(color: c.accent.withValues(alpha: 0.25)),
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Row(
                  children: <Widget>[
                    Icon(Icons.auto_awesome_rounded, size: 13, color: c.accent),
                    const SizedBox(width: 5),
                    Text(
                      'AI STRATEGY INSIGHT',
                      style: NoboType.micro.copyWith(
                        color: c.accent,
                        fontSize: 9.5,
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 6),
                Text(
                  '“$_insight”',
                  style: NoboType.body.copyWith(
                    color: c.ink,
                    fontSize: 13,
                    height: 1.5,
                    fontStyle: FontStyle.italic,
                  ),
                ),
              ],
            ),
          ),
        const SizedBox(height: NoboSpace.md),
        AdsFieldLabel(
          'Select angles to generate (${_selectedAngles.length} of '
          '${_variations.length})',
          trailing: GestureDetector(
            onTap: () => unawaited(_startAnalysis()),
            behavior: HitTestBehavior.opaque,
            child: Row(
              children: <Widget>[
                Icon(Icons.refresh_rounded, size: 11, color: c.accent),
                const SizedBox(width: 3),
                Text(
                  'Generate more',
                  style: NoboType.label.copyWith(
                    color: c.accent,
                    fontSize: 10,
                  ),
                ),
              ],
            ),
          ),
        ),
        for (int i = 0; i < _variations.length; i++)
          Padding(
            padding: const EdgeInsets.only(bottom: NoboSpace.sm),
            child: GestureDetector(
              onTap: () => setState(() {
                if (!_selectedAngles.remove(i)) _selectedAngles.add(i);
              }),
              behavior: HitTestBehavior.opaque,
              child: Container(
                padding: const EdgeInsets.all(NoboSpace.md),
                decoration: BoxDecoration(
                  color: _selectedAngles.contains(i)
                      ? c.accentWash
                      : c.surface,
                  borderRadius: NoboRadius.rLg,
                  border: Border.all(
                    color: _selectedAngles.contains(i)
                        ? c.accent
                        : c.border,
                    width: _selectedAngles.contains(i) ? 1.6 : 1,
                  ),
                ),
                child: Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: <Widget>[
                          Text(
                            _variations[i].title,
                            style: NoboType.label.copyWith(
                              color: c.ink,
                              fontSize: 12.5,
                            ),
                          ),
                          if (_variations[i].imagePrompt.isNotEmpty) ...<Widget>[
                            const SizedBox(height: 3),
                            Text(
                              _variations[i].imagePrompt,
                              maxLines: 3,
                              overflow: TextOverflow.ellipsis,
                              style: NoboType.caption.copyWith(
                                color: c.inkTertiary,
                                fontSize: 10.5,
                                height: 1.4,
                              ),
                            ),
                          ],
                        ],
                      ),
                    ),
                    const SizedBox(width: NoboSpace.sm),
                    Icon(
                      _selectedAngles.contains(i)
                          ? Icons.check_circle_rounded
                          : Icons.radio_button_unchecked_rounded,
                      size: 16,
                      color: _selectedAngles.contains(i)
                          ? c.accent
                          : c.borderStrong,
                    ),
                  ],
                ),
              ),
            ),
          ),
        const SizedBox(height: NoboSpace.md),
        Row(
          children: <Widget>[
            Expanded(
              child: AdsChoiceField<String>(
                label: 'Visual style',
                options: const <({String value, String label})>[
                  (value: 'hyper', label: 'Hyper (ad-grade)'),
                  (value: 'organic', label: 'Organic (feed-native)'),
                ],
                value: _style,
                onChanged: (String v) => setState(() => _style = v),
              ),
            ),
            const SizedBox(width: NoboSpace.sm),
            Expanded(
              child: AdsChoiceField<int>(
                label: 'Total variations',
                options: const <({int value, String label})>[
                  (value: 3, label: '3 variants'),
                  (value: 5, label: '5 variants'),
                  (value: 8, label: '8 variants'),
                  (value: 10, label: '10 variants'),
                  (value: 15, label: '15 variants'),
                  (value: 20, label: '20 variants'),
                ],
                value: _count,
                onChanged: (int v) => setState(() => _count = v),
              ),
            ),
          ],
        ),
        const SizedBox(height: NoboSpace.sm),
        GestureDetector(
          onTap: () => setState(() {
            _stage = _Stage.setup;
            _insight = '';
            _variations = const <AdVariation>[];
            _selectedAngles.clear();
          }),
          behavior: HitTestBehavior.opaque,
          child: Padding(
            padding: const EdgeInsets.symmetric(vertical: NoboSpace.sm),
            child: Text(
              '← Change strategy',
              style: NoboType.label.copyWith(
                color: c.inkTertiary,
                fontSize: 11,
              ),
            ),
          ),
        ),
      ],
    );
  }

  Widget _reviewing(BuildContext context) {
    final NoboColors c = context.nobo;
    if (_generated.isEmpty) {
      return NoboEmptyState(
        title: 'No creatives to review yet',
        message:
            'Nothing has arrived for this batch. Generation writes into the '
            'asset library, so it can take a minute — check again, or pick '
            'creatives manually.',
        icon: Icons.hourglass_empty_rounded,
        actionLabel: 'Pick manually',
        onAction: () => unawaited(_pickManually()),
        compact: true,
      );
    }
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        AdsFieldLabel(
          'Generated creatives (${_generated.length})',
          trailing: GestureDetector(
            onTap: () => unawaited(_pickManually()),
            behavior: HitTestBehavior.opaque,
            child: Text(
              'Pick from library',
              style: NoboType.label.copyWith(
                color: c.primary,
                fontSize: 10,
              ),
            ),
          ),
        ),
        GridView.builder(
          shrinkWrap: true,
          physics: const NeverScrollableScrollPhysics(),
          gridDelegate: const SliverGridDelegateWithFixedCrossAxisCount(
            crossAxisCount: 3,
            mainAxisSpacing: 6,
            crossAxisSpacing: 6,
          ),
          itemCount: _generated.length,
          itemBuilder: (BuildContext ctx, int i) {
            final AdVariation asset = _generated[i];
            final bool selected = _selectedAssets.contains(asset.assetId);
            return GestureDetector(
              onTap: () {
                setState(() {
                  if (!_selectedAssets.remove(asset.assetId)) {
                    _selectedAssets.add(asset.assetId);
                  }
                });
              },
              onLongPress: () => unawaited(
                showImagePreviewModal(
                  context: context,
                  url: asset.imageUrl,
                  isVideo: asset.isVideo,
                  title: asset.headline.isEmpty ? asset.title : asset.headline,
                ),
              ),
              child: Stack(
                fit: StackFit.expand,
                children: <Widget>[
                  if (asset.isVideo)
                    LazyVideo(url: asset.imageUrl, aspectRatio: 1)
                  else
                    NoboMediaTile(
                      source: asset.imageUrl,
                      aspectRatio: 1,
                      radius: NoboRadius.md,
                    ),
                  DecoratedBox(
                    decoration: BoxDecoration(
                      borderRadius: NoboRadius.rMd,
                      border: Border.all(
                        color: selected ? c.primary : Colors.transparent,
                        width: selected ? 2.5 : 0,
                      ),
                    ),
                  ),
                  if (selected)
                    Positioned(
                      top: 5,
                      right: 5,
                      child: Container(
                        padding: const EdgeInsets.all(2),
                        decoration: const BoxDecoration(
                          color: NoboBrand.blue600,
                          shape: BoxShape.circle,
                        ),
                        child: const Icon(
                          Icons.check_rounded,
                          size: 13,
                          color: Colors.white,
                        ),
                      ),
                    ),
                ],
              ),
            );
          },
        ),
        const SizedBox(height: NoboSpace.md),
        Text(
          'Long-press a creative to preview it full screen. Pushing creates new '
          'ads inside this campaign and inherits its form, link and tracking.',
          style: NoboType.caption.copyWith(
            color: c.inkTertiary,
            fontSize: 10.5,
            height: 1.4,
          ),
        ),
      ],
    );
  }

  Widget _done(BuildContext context) {
    final NoboColors c = context.nobo;
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: NoboSpace.xl),
      child: Column(
        children: <Widget>[
          Container(
            width: 56,
            height: 56,
            decoration: BoxDecoration(
              color: c.positiveWash,
              borderRadius: NoboRadius.rLg,
            ),
            child: Icon(
              Icons.check_circle_rounded,
              size: 30,
              color: c.positive,
            ),
          ),
          const SizedBox(height: NoboSpace.base),
          Text(
            _pushed == 1 ? '1 ad is live' : '$_pushed ads are live',
            textAlign: TextAlign.center,
            style: NoboType.subtitle.copyWith(color: c.ink),
          ),
          const SizedBox(height: 6),
          Text(
            'They are inside “${widget.campaign.name}” and inherit its form, '
            'link and tracking. Meta starts delivering them subject to the '
            'campaign’s schedule.',
            textAlign: TextAlign.center,
            style: NoboType.caption.copyWith(
              color: c.inkSecondary,
              height: 1.5,
            ),
          ),
        ],
      ),
    );
  }
}

class _ChoiceCard extends StatelessWidget {
  const _ChoiceCard({
    required this.icon,
    required this.title,
    required this.body,
    required this.accent,
    required this.onTap,
  });

  final IconData icon;
  final String title;
  final String body;
  final Color accent;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return NoboCard(
      onTap: onTap,
      padding: const EdgeInsets.all(NoboSpace.base),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Container(
            width: 40,
            height: 40,
            decoration: BoxDecoration(
              color: accent.withValues(alpha: 0.12),
              borderRadius: NoboRadius.rMd,
            ),
            child: Icon(icon, size: 20, color: accent),
          ),
          const SizedBox(width: NoboSpace.md),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Text(
                  title,
                  style: NoboType.subtitle.copyWith(
                    color: c.ink,
                    fontSize: 14,
                  ),
                ),
                const SizedBox(height: 3),
                Text(
                  body,
                  style: NoboType.caption.copyWith(
                    color: c.inkSecondary,
                    fontSize: 11.5,
                    height: 1.45,
                  ),
                ),
              ],
            ),
          ),
          Icon(
            Icons.chevron_right_rounded,
            size: 18,
            color: c.inkTertiary,
          ),
        ],
      ),
    );
  }
}

class _VerdictRow extends StatelessWidget {
  const _VerdictRow({required this.creative, required this.currency});

  final AdStrategyCreative creative;
  final String currency;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final (Color tone, String label) = switch (creative.verdict) {
      'winner' => (c.positive, 'Scale this'),
      'loser' => (c.danger, 'Stop this'),
      'too_early' => (c.inkSecondary, 'Too early'),
      _ => (c.caution, 'Holding'),
    };
    return Padding(
      padding: const EdgeInsets.only(top: 6),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Container(
            padding: const EdgeInsets.symmetric(horizontal: 5, vertical: 2),
            margin: const EdgeInsets.only(top: 2),
            decoration: BoxDecoration(
              color: tone.withValues(alpha: 0.12),
              borderRadius: NoboRadius.rXs,
            ),
            child: Text(
              label,
              style: NoboType.micro.copyWith(
                color: tone,
                fontSize: 8,
                letterSpacing: 0.3,
              ),
            ),
          ),
          const SizedBox(width: NoboSpace.sm),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Text(
                  creative.adName,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: NoboType.label.copyWith(color: c.ink, fontSize: 11.5),
                ),
                Text(
                  creative.why,
                  style: NoboType.caption.copyWith(
                    color: c.inkSecondary,
                    fontSize: 10,
                    height: 1.35,
                  ),
                ),
              ],
            ),
          ),
          const SizedBox(width: NoboSpace.sm),
          Column(
            crossAxisAlignment: CrossAxisAlignment.end,
            children: <Widget>[
              Text(
                money(creative.spend, currency, decimals: 0),
                style: NoboType.numeric(
                  NoboType.label.copyWith(color: c.ink, fontSize: 11),
                ),
              ),
              Text(
                '${creative.results} enq · '
                '${creative.ctrPct == null ? 'no ctr' : '${creative.ctrPct!.toStringAsFixed(2)}% ctr'}',
                style: NoboType.caption.copyWith(
                  color: c.inkTertiary,
                  fontSize: 9,
                ),
              ),
            ],
          ),
        ],
      ),
    );
  }
}
