import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/design/nobo_colors.dart';
import '../../core/design/nobo_metrics.dart';
import '../../core/design/nobo_type.dart';
import '../../core/providers.dart';
import '../../core/ui/adaptive.dart';
import '../../core/ui/controls.dart';
import '../../core/ui/feedback.dart';
import '../../core/ui/media.dart';
import '../../core/ui/surfaces.dart';
import '../../data/workspace_source.dart';
import '../shared/selects.dart';
import 'creation_service.dart';

/// The web app's "AI Creative Engine" — Batch Mode.
///
/// Five steps in the web modal (`setup` → `angles` → `templates` → `rendering` →
/// `done`), kept in that order and with the same two network calls:
/// `/api/agent/strategy` for the hooks, then one `/api/chat` per selected hook
/// with a `/api/background-worker` kick each.
Future<void> showBatchFlowSheet({required BuildContext context}) {
  return showNoboSheet<void>(
    context: context,
    expand: true,
    builder: (BuildContext ctx) => const _BatchFlowSheet(),
  );
}

/// The five steps of the web modal. `done` is the web's `'final'` — `final` is a
/// reserved word in Dart, so the constant cannot carry that name.
enum _BatchStep { setup, angles, templates, rendering, done }

class _BatchFlowSheet extends ConsumerStatefulWidget {
  const _BatchFlowSheet();

  @override
  ConsumerState<_BatchFlowSheet> createState() => _BatchFlowSheetState();
}

class _BatchFlowSheetState extends ConsumerState<_BatchFlowSheet> {
  _BatchStep _step = _BatchStep.setup;
  String? _productId;
  int _quantity = 5;
  final TextEditingController _instructions = TextEditingController();
  final Set<String> _excluded = <String>{};

  List<BatchAngle> _angles = const <BatchAngle>[];
  final Set<int> _selectedAngles = <int>{};

  bool _busy = false;
  String? _error;
  List<({String title, String taskId})> _rendered =
      const <({String title, String taskId})>[];
  int _queued = 0;

  @override
  void dispose() {
    _instructions.dispose();
    super.dispose();
  }

  ProjectSeed? get _product {
    final List<ProjectSeed> rows =
        ref.read(projectsProvider).value ?? const <ProjectSeed>[];
    for (final ProjectSeed row in rows) {
      if (row.id == _productId) return row;
    }
    return null;
  }

  bool get _canAdvance => switch (_step) {
    _BatchStep.setup =>
      _productId != null || _instructions.text.trim().isNotEmpty,
    _BatchStep.angles => _selectedAngles.isNotEmpty,
    _BatchStep.templates => true,
    _BatchStep.rendering => false,
    _BatchStep.done => true,
  };

  String get _primaryLabel => switch (_step) {
    _BatchStep.setup => 'Next: Strategy Review',
    _BatchStep.angles => 'Next: Choose Template (${_selectedAngles.length})',
    _BatchStep.templates =>
      'Generate ${_selectedAngles.length} Creatives (4:5)',
    _BatchStep.rendering => 'Rendering…',
    _BatchStep.done => 'Done',
  };

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final int stepNumber = switch (_step) {
      _BatchStep.setup => 1,
      _BatchStep.angles => 2,
      _BatchStep.templates => 3,
      _BatchStep.rendering => 4,
      _BatchStep.done => 5,
    };

    return Column(
      mainAxisSize: MainAxisSize.min,
      children: <Widget>[
        Padding(
          padding: const EdgeInsets.fromLTRB(
            NoboSpace.gutter,
            NoboSpace.md,
            NoboSpace.sm,
            0,
          ),
          child: Row(
            children: <Widget>[
              Icon(Icons.auto_awesome, size: 20, color: c.primary),
              const SizedBox(width: NoboSpace.sm),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  mainAxisSize: MainAxisSize.min,
                  children: <Widget>[
                    Text(
                      'AI Creative Engine',
                      style: NoboType.headline.copyWith(
                        color: c.ink,
                        fontSize: 19,
                      ),
                    ),
                    const SizedBox(height: 2),
                    Text(
                      'STEP $stepNumber OF 5',
                      style: NoboType.micro.copyWith(
                        color: c.inkTertiary,
                        fontSize: 9,
                        letterSpacing: 0.9,
                      ),
                    ),
                  ],
                ),
              ),
              NoboIconButton(
                icon: Icons.close_rounded,
                tooltip: 'Close',
                onPressed: () => Navigator.of(context).pop(),
              ),
            ],
          ),
        ),
        if (_error != null)
          Padding(
            padding: const EdgeInsets.fromLTRB(
              NoboSpace.gutter,
              NoboSpace.sm,
              NoboSpace.gutter,
              0,
            ),
            child: NoboInlineError(message: _error!),
          ),
        Flexible(
          child: ListView(
            padding: const EdgeInsets.fromLTRB(
              NoboSpace.gutter,
              NoboSpace.md,
              NoboSpace.gutter,
              NoboSpace.base,
            ),
            children: <Widget>[
              switch (_step) {
                _BatchStep.setup => _setup(),
                _BatchStep.angles => _anglesStep(),
                _BatchStep.templates => _templatesStep(),
                _BatchStep.rendering => _renderingStep(),
                _BatchStep.done => _finalStep(),
              },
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
              NoboSpace.md,
              NoboSpace.gutter,
              NoboSpace.base,
            ),
            child: Row(
              children: <Widget>[
                if (_step != _BatchStep.setup && _step != _BatchStep.rendering)
                  NoboButton(
                    label: 'Back',
                    variant: NoboButtonVariant.tonal,
                    onPressed: () => setState(() {
                      _step = switch (_step) {
                        _BatchStep.angles => _BatchStep.setup,
                        _BatchStep.templates => _BatchStep.angles,
                        _BatchStep.done => _StepFallback.of(_step),
                        _ => _BatchStep.setup,
                      };
                    }),
                  )
                else
                  const SizedBox.shrink(),
                const Spacer(),
                NoboButton(
                  label: _primaryLabel,
                  loading: _busy,
                  onPressed: _canAdvance && !_busy ? _advance : null,
                ),
              ],
            ),
          ),
        ),
      ],
    );
  }

  // ---- step 1 -------------------------------------------------------------

  Widget _setup() {
    final NoboColors c = context.nobo;
    final List<ProjectSeed> rows =
        ref.watch(projectsProvider).value ?? const <ProjectSeed>[];
    final ProjectSeed? product = _product;

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Row(
          children: <Widget>[
            Expanded(
              child: Text(
                '1. SELECT TARGET PRODUCT OR CUSTOM BRAND MODE',
                style: NoboType.micro.copyWith(
                  color: c.inkTertiary,
                  fontSize: 9,
                  letterSpacing: 0.9,
                ),
              ),
            ),
            if (product != null)
              TextButton(
                onPressed: () => setState(() {
                  _productId = null;
                  _excluded.clear();
                }),
                child: Text(
                  'Reset to Brand Mode',
                  style: NoboType.caption.copyWith(
                    color: c.primary,
                    fontWeight: FontWeight.w600,
                  ),
                ),
              ),
          ],
        ),
        const SizedBox(height: NoboSpace.sm),
        SearchableSelect<String>(
          hint: 'Brand / Custom Mode — no product',
          value: _productId,
          options: <SelectOption<String>>[
            for (final ProjectSeed row in rows)
              SelectOption<String>(
                value: row.id,
                label: row.title,
                subtitle: row.address ?? row.price,
              ),
          ],
          onChanged: (String? id) => setState(() {
            _productId = id;
            _excluded.clear();
          }),
        ),
        const SizedBox(height: NoboSpace.lg),

        if (product != null) ...<Widget>[
          Text(
            '2. ASSETS & LOGO TO INCLUDE',
            style: NoboType.micro.copyWith(
              color: c.inkTertiary,
              fontSize: 9,
              letterSpacing: 0.9,
            ),
          ),
          const SizedBox(height: NoboSpace.sm),
          _IncludeStrip(
            product: product,
            excluded: _excluded,
            onToggle: (String url) => setState(() {
              if (!_excluded.remove(url)) _excluded.add(url);
            }),
          ),
          const SizedBox(height: NoboSpace.lg),
        ],

        Text(
          'QUANTITY',
          style: NoboType.micro.copyWith(
            color: c.inkTertiary,
            fontSize: 9,
            letterSpacing: 0.9,
          ),
        ),
        const SizedBox(height: NoboSpace.sm),
        NoboSegmented<int>(
          segments: <({int value, String label})>[
            for (final int q in <int>[3, 5, 10, 15]) (value: q, label: '$q'),
          ],
          selected: _quantity,
          onChanged: (int q) => setState(() => _quantity = q),
        ),
        const SizedBox(height: NoboSpace.lg),

        Text(
          product != null
              ? 'ADDITIONAL CONTEXT (OPTIONAL)'
              : 'CUSTOM CAMPAIGN INSTRUCTIONS',
          style: NoboType.micro.copyWith(
            color: c.inkTertiary,
            fontSize: 9,
            letterSpacing: 0.9,
          ),
        ),
        const SizedBox(height: NoboSpace.sm),
        NoboTextField(
          controller: _instructions,
          maxLines: 4,
          hint: product != null
              ? 'e.g. Focus on key benefits, customer satisfaction, high ROI, or '
                    'signature feature highlights…'
              : 'e.g. Create high-converting creative angles highlighting our key '
                    'capabilities, client results, automation speed, and trusted '
                    'industry expertise…',
          onChanged: (String _) => setState(() {}),
          errorText: product == null && _instructions.text.trim().isEmpty
              ? 'Required when no product is selected'
              : null,
        ),
        if (product == null) ...<Widget>[
          const SizedBox(height: NoboSpace.sm),
          Text(
            'AI will generate multiple angles from your instructions, create '
            'images, and write ad copy using your business info.',
            style: NoboType.caption.copyWith(
              color: c.inkSecondary,
              height: 1.4,
            ),
          ),
        ],
      ],
    );
  }

  // ---- step 2 -------------------------------------------------------------

  Widget _anglesStep() {
    final NoboColors c = context.nobo;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Row(
          children: <Widget>[
            Expanded(
              child: Text(
                'SELECT HOOKS TO RENDER',
                style: NoboType.micro.copyWith(
                  color: c.primary,
                  fontSize: 9.5,
                  letterSpacing: 0.9,
                ),
              ),
            ),
            TextButton(
              onPressed: _busy ? null : () => unawaited(_generateAngles()),
              child: Text(
                'More Options',
                style: NoboType.caption.copyWith(
                  color: c.primary,
                  fontWeight: FontWeight.w600,
                ),
              ),
            ),
          ],
        ),
        const SizedBox(height: NoboSpace.sm),
        for (int i = 0; i < _angles.length; i++)
          Padding(
            padding: const EdgeInsets.only(bottom: NoboSpace.md),
            child: _AngleCard(
              angle: _angles[i],
              selected: _selectedAngles.contains(i),
              onTap: () => setState(() {
                if (!_selectedAngles.remove(i)) _selectedAngles.add(i);
              }),
            ),
          ),
        if (_angles.isEmpty)
          NoboEmptyState(
            title: 'No angles yet',
            message:
                'Ask for the strategy again and five hooks will appear here to '
                'choose from.',
            icon: Icons.bolt_rounded,
            actionLabel: 'Generate angles',
            onAction: () => unawaited(_generateAngles()),
          ),
      ],
    );
  }

  // ---- step 3 -------------------------------------------------------------

  Widget _templatesStep() {
    final NoboColors c = context.nobo;
    return NoboCard(
      color: c.primaryWash,
      border: false,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Icon(Icons.auto_awesome, size: 15, color: c.primary),
              const SizedBox(width: NoboSpace.sm),
              Expanded(
                child: Text(
                  'Design references come from your own library',
                  style: NoboType.label.copyWith(
                    color: c.ink,
                    fontWeight: FontWeight.w700,
                  ),
                ),
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.sm),
          Text(
            'Creatives are built from the references you uploaded, from your '
            'brand kit, and from the product data in your account. Nothing is '
            'borrowed from another business.',
            style: NoboType.caption.copyWith(
              color: c.inkSecondary,
              height: 1.5,
            ),
          ),
        ],
      ),
    );
  }

  // ---- step 4 -------------------------------------------------------------

  Widget _renderingStep() {
    final NoboColors c = context.nobo;
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: NoboSpace.xxl),
      child: Column(
        children: <Widget>[
          SizedBox(
            width: 72,
            height: 72,
            child: CircularProgressIndicator(
              strokeWidth: 4,
              color: c.primary,
              backgroundColor: c.primaryWash,
            ),
          ),
          const SizedBox(height: NoboSpace.lg),
          Text(
            'Batch Rendering Pipeline',
            style: NoboType.subtitle.copyWith(
              color: c.ink,
              fontWeight: FontWeight.w700,
            ),
          ),
          const SizedBox(height: NoboSpace.sm),
          Text(
            'Generating ${_selectedAngles.length} variations in high-fidelity '
            '4:5 aspect ratio. This may take up to 60 seconds…'
            '${_queued > 0 ? '\n\n$_queued of '
                      '${_selectedAngles.length} queued.' : ''}',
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

  // ---- step 5 -------------------------------------------------------------

  Widget _finalStep() {
    final NoboColors c = context.nobo;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        NoboCard(
          color: c.positiveWash,
          border: false,
          child: Column(
            children: <Widget>[
              Text(
                'Batch generation complete! Preview tasks below.',
                textAlign: TextAlign.center,
                style: NoboType.label.copyWith(
                  color: c.positive,
                  fontWeight: FontWeight.w700,
                ),
              ),
              const SizedBox(height: 4),
              Text(
                'GENERATED ASSETS WILL BE SAVED TO YOUR “CAMPAIGN READY” '
                'BUCKET.',
                textAlign: TextAlign.center,
                style: NoboType.micro.copyWith(
                  color: c.positive,
                  fontSize: 9,
                  letterSpacing: 0.8,
                ),
              ),
            ],
          ),
        ),
        const SizedBox(height: NoboSpace.base),
        for (final ({String title, String taskId}) item in _rendered)
          Padding(
            padding: const EdgeInsets.only(bottom: NoboSpace.md),
            child: NoboCard(
              child: Row(
                children: <Widget>[
                  Container(
                    width: 56,
                    height: 56,
                    decoration: BoxDecoration(
                      color: c.surfaceSunken,
                      borderRadius: NoboRadius.rMd,
                    ),
                    child: Icon(
                      Icons.image_outlined,
                      size: 22,
                      color: c.inkTertiary,
                    ),
                  ),
                  const SizedBox(width: NoboSpace.md),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      mainAxisSize: MainAxisSize.min,
                      children: <Widget>[
                        Text(
                          item.title.toUpperCase(),
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: NoboType.label.copyWith(
                            color: c.ink,
                            fontSize: 12,
                            fontWeight: FontWeight.w700,
                          ),
                        ),
                        const SizedBox(height: 2),
                        Text(
                          'Task ID: ${item.taskId}',
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: NoboType.caption.copyWith(
                            color: c.inkTertiary,
                          ),
                        ),
                        const SizedBox(height: NoboSpace.sm),
                        const Wrap(
                          spacing: 6,
                          runSpacing: 4,
                          children: <Widget>[
                            NoboPill(
                              label: 'Render Queued',
                              tone: NoboPillTone.brand,
                              dense: true,
                            ),
                            NoboPill(
                              label: 'Campaign Ready',
                              tone: NoboPillTone.neutral,
                              dense: true,
                            ),
                          ],
                        ),
                      ],
                    ),
                  ),
                  Icon(Icons.check_circle_outline, size: 20, color: c.positive),
                ],
              ),
            ),
          ),
      ],
    );
  }

  // ---- actions ------------------------------------------------------------

  Future<void> _advance() async {
    switch (_step) {
      case _BatchStep.setup:
        await _generateAngles();
      case _BatchStep.angles:
        setState(() => _step = _BatchStep.templates);
      case _BatchStep.templates:
        await _render();
      case _BatchStep.rendering:
        break;
      case _BatchStep.done:
        if (mounted) Navigator.of(context).pop();
    }
  }

  Future<void> _generateAngles() async {
    if (ref.read(demoModeProvider)) {
      setState(() {
        _error =
            'Creative angles need a signed-in workspace — this build is running '
            'on demo data, so there is no strategy service behind it.';
      });
      return;
    }
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final ProjectSeed? product = _product;
      final List<BatchAngle> angles =
          await CreationService(ref.read(noboHttpProvider)).strategy(
            productId: _productId,
            productTitle: product?.title ?? '',
            quantity: '$_quantity',
            instructions: _instructions.text.trim(),
            previousAngles: _angles
                .map((BatchAngle angle) => angle.title)
                .join(', '),
            creativeCategory: 'Premium',
            businessInfo: '',
            businessName: ref.read(accountProvider).value?.businessName ?? '',
            missionStatement: '',
          );
      if (!mounted) return;
      setState(() {
        _angles = <BatchAngle>[..._angles, ...angles];
        _step = _BatchStep.angles;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = 'The strategy service could not produce angles just now. Try again.';
      });
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _render() async {
    if (ref.read(demoModeProvider)) {
      setState(() {
        _error =
            'Batch rendering needs a signed-in workspace — this build is running '
            'on demo data.';
      });
      return;
    }
    setState(() {
      _step = _BatchStep.rendering;
      _busy = true;
      _error = null;
      _queued = 0;
    });

    final ProjectSeed? product = _product;
    final String title =
        product?.title ??
        ref.read(accountProvider).value?.businessName ??
        'Brand Creative';
    final String description =
        product?.description ??
        ref.read(accountProvider).value?.businessName ??
        '';
    final String logo = ref.read(accountProvider).value?.logoUrl ?? '';
    final String contact = ref.read(accountProvider).value?.contactNumber ?? '';
    final String userId = ref.read(accountProvider).value?.id ?? '';

    final CreationService service = CreationService(ref.read(noboHttpProvider));
    final List<({String title, String taskId})> done =
        <({String title, String taskId})>[];
    final List<BatchAngle> chosen = <BatchAngle>[
      for (int i = 0; i < _angles.length; i++)
        if (_selectedAngles.contains(i)) _angles[i],
    ];

    for (final BatchAngle angle in chosen) {
      try {
        final String? cover = product?.cover;
        final ImageStartResult start = await service.startBatchCreative(
          propertyTitle: title,
          propertyDescription: description,
          propertyPrice: product?.price ?? '',
          propertyLocation: product?.address ?? '',
          styleAesthetic: '${angle.title} - ${angle.visualConcept}',
          userInstructions: <String>[
            if (_instructions.text.trim().isNotEmpty) _instructions.text.trim(),
            if (angle.visualConcept.isNotEmpty)
              'Visual Concept to follow: ${angle.visualConcept}',
          ].join('\n'),
          propImages: <String>[
            if (cover != null && cover.isNotEmpty && !_excluded.contains(cover))
              cover,
          ],
          contactNumber: contact,
          logoUrl: _excluded.contains(logo) ? '' : logo,
          excludedImages: _excluded.toList(growable: false),
          isBrandOnly: product == null,
        );
        final String? taskId = start.taskId;
        if (taskId == null || taskId.isEmpty) continue;
        service.fireBackgroundWorker(
          userId: userId,
          productId: _productId,
          propertyTitle: title,
          taskId: taskId,
          caption: start.caption,
          ratio: '4:5',
        );
        done.add((title: angle.title, taskId: taskId));
        if (mounted) setState(() => _queued = done.length);
      } catch (_) {
        // One angle failing must not sink the batch; the web page toasts and
        // carries on, and the final list shows what was queued.
        continue;
      }
    }

    if (!mounted) return;
    setState(() {
      _rendered = done;
      _step = _BatchStep.done;
      _busy = false;
      if (done.isEmpty) {
        _error =
            'None of the angles could be queued. Check your connection and try '
            'again.';
      }
    });
  }
}

/// The web keeps `rendering` out of the Back chain; this says so in one place.
abstract final class _StepFallback {
  static _BatchStep of(_BatchStep step) =>
      step == _BatchStep.done ? _BatchStep.templates : _BatchStep.setup;
}

class _AngleCard extends StatelessWidget {
  const _AngleCard({
    required this.angle,
    required this.selected,
    required this.onTap,
  });

  final BatchAngle angle;
  final bool selected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Semantics(
      button: true,
      selected: selected,
      label: angle.title,
      child: GestureDetector(
        onTap: onTap,
        behavior: HitTestBehavior.opaque,
        child: Container(
          padding: const EdgeInsets.all(NoboSpace.base),
          decoration: BoxDecoration(
            color: selected ? c.primaryWash : c.surface,
            borderRadius: NoboRadius.rXl,
            border: Border.all(
              color: selected ? c.primary : c.border,
              width: 2,
            ),
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Expanded(
                    child: Text(
                      angle.title,
                      style: NoboType.label.copyWith(
                        color: c.ink,
                        fontSize: 13,
                        fontWeight: FontWeight.w700,
                      ),
                    ),
                  ),
                  const SizedBox(width: NoboSpace.sm),
                  Container(
                    width: 20,
                    height: 20,
                    decoration: BoxDecoration(
                      color: selected ? c.primary : c.surface,
                      shape: BoxShape.circle,
                      border: Border.all(
                        color: selected ? c.primary : c.borderStrong,
                        width: 2,
                      ),
                    ),
                    child: selected
                        ? Icon(
                            Icons.check_rounded,
                            size: 12,
                            color: c.onPrimary,
                          )
                        : null,
                  ),
                ],
              ),
              if (angle.brief.isNotEmpty) ...<Widget>[
                const SizedBox(height: NoboSpace.sm),
                Text(
                  angle.brief,
                  style: NoboType.caption.copyWith(
                    color: c.inkSecondary,
                    height: 1.45,
                  ),
                ),
              ],
              if (angle.visualConcept.isNotEmpty) ...<Widget>[
                const SizedBox(height: NoboSpace.sm),
                DecoratedBox(
                  decoration: BoxDecoration(
                    color: c.surface,
                    borderRadius: NoboRadius.rMd,
                    border: Border.all(color: c.hairline),
                  ),
                  child: Padding(
                    padding: const EdgeInsets.all(NoboSpace.sm),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      mainAxisSize: MainAxisSize.min,
                      children: <Widget>[
                        Text(
                          'VISUAL CONCEPT',
                          style: NoboType.micro.copyWith(
                            color: c.inkTertiary,
                            fontSize: 8.5,
                            letterSpacing: 0.9,
                          ),
                        ),
                        const SizedBox(height: 3),
                        Text(
                          '“${angle.visualConcept}”',
                          style: NoboType.caption.copyWith(
                            color: c.ink,
                            fontStyle: FontStyle.italic,
                            fontWeight: FontWeight.w600,
                          ),
                        ),
                      ],
                    ),
                  ),
                ),
              ],
            ],
          ),
        ),
      ),
    );
  }
}

/// "2. Assets & Logo to Include" — the product's photos and the brand logo, each
/// switchable off.
class _IncludeStrip extends ConsumerWidget {
  const _IncludeStrip({
    required this.product,
    required this.excluded,
    required this.onToggle,
  });

  final ProjectSeed product;
  final Set<String> excluded;
  final ValueChanged<String> onToggle;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final NoboColors c = context.nobo;
    final String logo = ref.watch(accountProvider).value?.logoUrl ?? '';
    final List<({String url, String label})> items =
        <({String url, String label})>[
          if ((product.cover ?? '').isNotEmpty)
            (url: product.cover!, label: '1'),
          if (logo.isNotEmpty) (url: logo, label: 'Logo'),
        ];
    if (items.isEmpty) {
      return Text(
        'This product has no photos and your profile has no logo, so the batch '
        'will be composed from the brief alone.',
        style: NoboType.caption.copyWith(color: c.inkSecondary),
      );
    }
    final int included = items
        .where((({String url, String label}) i) => !excluded.contains(i.url))
        .length;

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Text(
          '$included of ${items.length} assets will be sent to the AI model. '
          'Tap to exclude or include.',
          style: NoboType.caption.copyWith(color: c.inkTertiary),
        ),
        const SizedBox(height: NoboSpace.sm),
        Wrap(
          spacing: NoboSpace.sm,
          runSpacing: NoboSpace.sm,
          children: <Widget>[
            for (final ({String url, String label}) item in items)
              GestureDetector(
                onTap: () => onToggle(item.url),
                child: SizedBox(
                  width: 64,
                  height: 64,
                  child: Stack(
                    children: <Widget>[
                      Positioned.fill(
                        child: ClipRRect(
                          borderRadius: NoboRadius.rMd,
                          child: NoboMediaTile(
                            source: item.url,
                            radius: 0,
                            aspectRatio: 1,
                          ),
                        ),
                      ),
                      Positioned.fill(
                        child: IgnorePointer(
                          child: DecoratedBox(
                            decoration: BoxDecoration(
                              borderRadius: NoboRadius.rMd,
                              border: Border.all(
                                color: excluded.contains(item.url)
                                    ? c.danger
                                    : c.primary,
                                width: 2,
                              ),
                              color: excluded.contains(item.url)
                                  ? c.danger.withValues(alpha: 0.3)
                                  : Colors.transparent,
                            ),
                            child: Icon(
                              excluded.contains(item.url)
                                  ? Icons.close_rounded
                                  : Icons.check_rounded,
                              size: 16,
                              color: Colors.white,
                            ),
                          ),
                        ),
                      ),
                    ],
                  ),
                ),
              ),
          ],
        ),
      ],
    );
  }
}
