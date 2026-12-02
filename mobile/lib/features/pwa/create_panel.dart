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
import '../../core/utils/json.dart';
import 'pwa_widgets.dart';

/// Create — the creative-job starter, as a bottom sheet.
///
/// The web app anchors this panel above the composer (see
/// `components/agent/CreatePanel.tsx`) so the conversation stays visible behind
/// it. A phone has no room for a docked panel, so the same controls live in a
/// sheet and the sheet returns the composed brief instead of sending it itself —
/// the caller decides where the message goes.
///
/// Returns the composed prompt, or `null` when the owner dismissed the sheet.
Future<String?> showCreatePanel({required BuildContext context}) {
  return showNoboSheet<String>(
    context: context,
    builder: (BuildContext ctx) => const _CreatePanel(),
  );
}

// ---------------------------------------------------------------------------
// The three kinds the web panel offers, and the sizes each accepts
// ---------------------------------------------------------------------------

enum _Kind { image, video, voiceover }

enum _RefMode { random, pick, none }

const List<({_Kind id, String label, String hint, IconData icon})> _kinds =
    <({_Kind id, String label, String hint, IconData icon})>[
      (
        id: _Kind.image,
        label: 'Image',
        hint: 'poster, ad still',
        icon: Icons.image_outlined,
      ),
      (
        id: _Kind.video,
        label: 'Video',
        hint: 'script, voice, b-roll',
        icon: Icons.movie_outlined,
      ),
      (
        id: _Kind.voiceover,
        label: 'Voiceover',
        hint: 'narration only',
        icon: Icons.mic_none_rounded,
      ),
    ];

const Map<_Kind, List<String>> _ratios = <_Kind, List<String>>{
  _Kind.image: <String>['4:5', '9:16', '1:1', '16:9'],
  _Kind.video: <String>['9:16', '16:9', '1:1'],
  _Kind.voiceover: <String>[],
};

const Map<_Kind, String> _intentLabel = <_Kind, String>{
  _Kind.image: 'image creative',
  _Kind.video: 'video reel',
  _Kind.voiceover: 'voiceover',
};

// ---------------------------------------------------------------------------
// Reference catalogue — the same endpoint the web panel reads
// ---------------------------------------------------------------------------

/// One reference creative the panel can point at.
///
/// The web panel keeps only `id`, `name`, `category` and `thumb` from
/// `/api/agent/reference-templates`; the categories are what makes the choice
/// meaningful to the agent, so they travel with the id in the composed brief.
@immutable
class _ReferenceTemplate {
  const _ReferenceTemplate({
    required this.id,
    required this.name,
    required this.category,
    this.thumb,
  });

  final String id;
  final String name;
  final String? category;
  final String? thumb;

  static _ReferenceTemplate? tryParse(Map<String, dynamic> json) {
    final String id = jStrOr(json['id']);
    if (id.isEmpty) return null;
    return _ReferenceTemplate(
      id: id,
      name: jStrOr(json['name'], 'Reference creative'),
      category: jStr(json['category']),
      thumb: jStr(json['thumb']) ?? jStr(json['url']),
    );
  }
}

/// The reference catalogue.
///
/// Demo mode returns nothing rather than calling a backend that is not
/// configured — the panel then explains that it can design from the brand
/// profile instead, which is a real option on that screen ("Brand only").
final FutureProvider<List<_ReferenceTemplate>> _referenceTemplatesProvider =
    FutureProvider<List<_ReferenceTemplate>>((Ref ref) async {
      if (ref.watch(demoModeProvider)) return const <_ReferenceTemplate>[];
      final Map<String, dynamic> body = await ref
          .watch(noboHttpProvider)
          .getJson('/api/agent/reference-templates');
      final Object? rows = body['templates'];
      if (rows is! List) return const <_ReferenceTemplate>[];
      return rows
          .whereType<Map<String, dynamic>>()
          .map(_ReferenceTemplate.tryParse)
          .whereType<_ReferenceTemplate>()
          .toList(growable: false);
    }, name: 'referenceTemplates');

// ---------------------------------------------------------------------------
// The sheet
// ---------------------------------------------------------------------------

class _CreatePanel extends ConsumerStatefulWidget {
  const _CreatePanel();

  @override
  ConsumerState<_CreatePanel> createState() => _CreatePanelState();
}

class _CreatePanelState extends ConsumerState<_CreatePanel> {
  _Kind _kind = _Kind.image;
  String _ratio = '9:16';
  String _resolution = '720p';
  int _seconds = 15;
  _RefMode _refMode = _RefMode.random;
  String? _templateId;
  final TextEditingController _brief = TextEditingController();

  @override
  void dispose() {
    _brief.dispose();
    super.dispose();
  }

  List<String> get _sizes => _ratios[_kind]!;

  /// The web panel refuses to start a "choose one" job until a reference is
  /// picked — the request would otherwise be ambiguous.
  bool get _canStart => !(_refMode == _RefMode.pick && _templateId == null);

  void _submit(List<_ReferenceTemplate> templates) {
    _ReferenceTemplate? chosen;
    for (final _ReferenceTemplate t in templates) {
      if (t.id == _templateId) {
        chosen = t;
        break;
      }
    }

    final String? businessName = ref
        .read(accountProvider)
        .value
        ?.businessName;

    Navigator.of(context).pop(
      _buildCreateIntent(
        kind: _kind,
        ratio: _ratio,
        resolution: _resolution,
        seconds: _seconds,
        refMode: _refMode,
        reference: chosen,
        brief: _brief.text,
        businessName: businessName,
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    // Only read when it can be shown: the catalogue is a network call, and a
    // sheet that fires it on open would spend a request the owner never uses.
    final AsyncValue<List<_ReferenceTemplate>> async = _refMode == _RefMode.pick
        ? ref.watch(_referenceTemplatesProvider)
        : const AsyncData<List<_ReferenceTemplate>>(<_ReferenceTemplate>[]);
    final List<_ReferenceTemplate> templates =
        async.value ?? const <_ReferenceTemplate>[];

    final String? chosenId = templates.any(
      (_ReferenceTemplate t) => t.id == _templateId,
    )
        ? _templateId
        : null;

    return Padding(
      padding: EdgeInsets.only(bottom: MediaQuery.viewInsetsOf(context).bottom),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          // Header: the sparkle marks this as an AI affordance, as on the web.
          Padding(
            padding: const EdgeInsets.fromLTRB(
              NoboSpace.gutter,
              NoboSpace.xs,
              NoboSpace.sm,
              0,
            ),
            child: Row(
              children: <Widget>[
                Icon(Icons.auto_awesome_rounded, size: 16, color: c.accent),
                const SizedBox(width: NoboSpace.sm),
                Expanded(
                  child: Text(
                    'Create',
                    style: NoboType.subtitle.copyWith(color: c.ink),
                  ),
                ),
                NoboIconButton(
                  icon: Icons.close_rounded,
                  onPressed: () => Navigator.of(context).pop(),
                  tooltip: 'Close',
                  size: 40,
                ),
              ],
            ),
          ),
          Flexible(
            child: SingleChildScrollView(
              padding: const EdgeInsets.fromLTRB(
                NoboSpace.gutter,
                NoboSpace.md,
                NoboSpace.gutter,
                NoboSpace.base,
              ),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  _kindRow(),
                  if (_sizes.isNotEmpty) ...<Widget>[
                    const SizedBox(height: NoboSpace.base),
                    _sizeSection(),
                  ],
                  if (_kind != _Kind.voiceover) ...<Widget>[
                    const SizedBox(height: NoboSpace.base),
                    _referenceSection(async, templates, chosenId),
                  ],
                  const SizedBox(height: NoboSpace.base),
                  _briefSection(),
                ],
              ),
            ),
          ),
          // Footer: one primary action, plus the reassurance the web panel puts
          // next to it so nobody fears a charge from opening a panel.
          Container(
            decoration: BoxDecoration(
              border: Border(top: BorderSide(color: c.hairline)),
            ),
            padding: const EdgeInsets.fromLTRB(
              NoboSpace.gutter,
              NoboSpace.md,
              NoboSpace.gutter,
              NoboSpace.md,
            ),
            child: Row(
              children: <Widget>[
                Expanded(
                  child: Text(
                    'Nothing is charged until you approve the plan.',
                    style: NoboType.caption.copyWith(color: c.inkSecondary),
                  ),
                ),
                const SizedBox(width: NoboSpace.md),
                NoboButton(
                  label: 'Start',
                  onPressed: _canStart ? () => _submit(templates) : null,
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }

  // ---- what ------------------------------------------------------------

  Widget _kindRow() {
    return Row(
      children: <Widget>[
        for (int i = 0; i < _kinds.length; i++) ...<Widget>[
          if (i > 0) const SizedBox(width: NoboSpace.sm),
          Expanded(
            child: _KindTile(
              label: _kinds[i].label,
              hint: _kinds[i].hint,
              icon: _kinds[i].icon,
              selected: _kind == _kinds[i].id,
              onTap: () => setState(() {
                _kind = _kinds[i].id;
                // Each kind has its own ratio list; keep the selection valid.
                final List<String> sizes = _ratios[_kinds[i].id]!;
                _ratio = sizes.isEmpty ? '' : sizes.first;
              }),
            ),
          ),
        ],
      ],
    );
  }

  // ---- size ------------------------------------------------------------

  Widget _sizeSection() {
    final NoboColors c = context.nobo;
    final bool isVideo = _kind == _Kind.video;

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        const PwaLabel('Size'),
        const SizedBox(height: NoboSpace.sm),
        NoboSegmented<String>(
          segments: <({String value, String label})>[
            for (final String r in _sizes) (value: r, label: r),
          ],
          selected: _ratio,
          onChanged: (String v) => setState(() => _ratio = v),
        ),
        if (isVideo) ...<Widget>[
          const SizedBox(height: NoboSpace.sm),
          Row(
            children: <Widget>[
              Expanded(
                child: NoboSegmented<String>(
                  segments: const <({String value, String label})>[
                    (value: '480p', label: '480p'),
                    (value: '720p', label: '720p'),
                  ],
                  selected: _resolution,
                  onChanged: (String v) => setState(() => _resolution = v),
                ),
              ),
              const SizedBox(width: NoboSpace.md),
              Text(
                '${_seconds}s',
                style: NoboType.numeric(
                  NoboType.label,
                ).copyWith(color: c.inkSecondary),
              ),
            ],
          ),
          SliderTheme(
            data: SliderTheme.of(context).copyWith(
              activeTrackColor: c.primary,
              inactiveTrackColor: c.surfaceSunken,
              thumbColor: c.primary,
              overlayColor: c.primaryWash,
              trackHeight: 3,
              thumbShape: const RoundSliderThumbShape(enabledThumbRadius: 8),
            ),
            child: Slider(
              value: _seconds.toDouble(),
              min: 5,
              max: 30,
              divisions: 5,
              label: '${_seconds}s',
              onChanged: (double v) => setState(() => _seconds = v.round()),
            ),
          ),
        ],
      ],
    );
  }

  // ---- reference -------------------------------------------------------

  Widget _referenceSection(
    AsyncValue<List<_ReferenceTemplate>> async,
    List<_ReferenceTemplate> templates,
    String? chosenId,
  ) {
    final NoboColors c = context.nobo;

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        const PwaLabel('Reference'),
        const SizedBox(height: NoboSpace.sm),
        NoboSegmented<_RefMode>(
          segments: const <({_RefMode value, String label})>[
            (value: _RefMode.random, label: 'Pick for me'),
            (value: _RefMode.pick, label: 'Choose one'),
            (value: _RefMode.none, label: 'Brand only'),
          ],
          selected: _refMode,
          onChanged: (_RefMode v) => setState(() => _refMode = v),
        ),
        if (_refMode == _RefMode.pick) ...<Widget>[
          const SizedBox(height: NoboSpace.sm),
          if (async.isLoading)
            SizedBox(
              height: 148,
              child: GridView.builder(
                padding: EdgeInsets.zero,
                physics: const NeverScrollableScrollPhysics(),
                gridDelegate:
                    const SliverGridDelegateWithFixedCrossAxisCount(
                      crossAxisCount: 4,
                      mainAxisSpacing: 6,
                      crossAxisSpacing: 6,
                      childAspectRatio: 3 / 4,
                    ),
                itemCount: 8,
                itemBuilder: (BuildContext ctx, int i) => const NoboSkeleton(
                  height: double.infinity,
                  radius: NoboRadius.sm,
                ),
              ),
            )
          else if (async.hasError)
            NoboErrorState(
              error: async.error!,
              onRetry: () => ref.invalidate(_referenceTemplatesProvider),
            )
          else if (templates.isEmpty)
            Text(
              'No reference creatives are available here yet. Choose “Pick for '
              'me” and the agent will find one that fits the brief, or “Brand '
              'only” to design from your profile.',
              style: NoboType.caption.copyWith(color: c.inkSecondary),
            )
          else
            SizedBox(
              height: 148,
              child: GridView.builder(
                padding: EdgeInsets.zero,
                gridDelegate:
                    const SliverGridDelegateWithFixedCrossAxisCount(
                      crossAxisCount: 4,
                      mainAxisSpacing: 6,
                      crossAxisSpacing: 6,
                      childAspectRatio: 3 / 4,
                    ),
                itemCount: templates.length,
                itemBuilder: (BuildContext ctx, int i) {
                  final _ReferenceTemplate t = templates[i];
                  final bool active = t.id == chosenId;
                  return DecoratedBox(
                    decoration: BoxDecoration(
                      borderRadius: NoboRadius.rSm,
                      border: Border.all(
                        color: active ? c.ink : Colors.transparent,
                        width: 2,
                      ),
                    ),
                    child: NoboMediaTile(
                      source: t.thumb,
                      radius: NoboRadius.sm,
                      aspectRatio: 3 / 4,
                      onTap: () => setState(() => _templateId = t.id),
                      badge: active
                          ? Container(
                              width: 16,
                              height: 16,
                              decoration: BoxDecoration(
                                color: c.ink,
                                shape: BoxShape.circle,
                              ),
                              child: Icon(
                                Icons.check_rounded,
                                size: 10,
                                color: c.surface,
                              ),
                            )
                          : null,
                    ),
                  );
                },
              ),
            ),
        ],
      ],
    );
  }

  // ---- brief -----------------------------------------------------------

  Widget _briefSection() {
    final NoboColors c = context.nobo;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Row(
          crossAxisAlignment: CrossAxisAlignment.baseline,
          textBaseline: TextBaseline.alphabetic,
          children: <Widget>[
            const PwaLabel('Brief'),
            const SizedBox(width: NoboSpace.xs),
            Text(
              'optional',
              style: NoboType.micro.copyWith(
                color: c.inkTertiary,
                fontWeight: FontWeight.w400,
              ),
            ),
          ],
        ),
        const SizedBox(height: NoboSpace.sm),
        // The web placeholder is a real brief, not "Type here": it shows the
        // level of detail the agent needs (offer, place, price, voice).
        NoboTextField(
          controller: _brief,
          hint: 'Diwali offer, 3BHK in Mohali, under 1.2 crore, Hinglish voice',
          maxLines: 2,
          textCapitalization: TextCapitalization.sentences,
        ),
      ],
    );
  }
}

/// One "what am I making" segment. The web panel stacks an icon, a label and a
/// hint in a bordered box; a selected box inverts to the ink colour rather than
/// turning green, so selection never reads as validation.
class _KindTile extends StatelessWidget {
  const _KindTile({
    required this.label,
    required this.hint,
    required this.icon,
    required this.selected,
    required this.onTap,
  });

  final String label;
  final String hint;
  final IconData icon;
  final bool selected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final Color fg = selected ? c.surface : c.ink;

    return Semantics(
      button: true,
      selected: selected,
      label: '$label — $hint',
      child: GestureDetector(
        onTap: onTap,
        behavior: HitTestBehavior.opaque,
        child: AnimatedContainer(
          duration: NoboMotion.fast,
          curve: NoboMotion.standard,
          padding: const EdgeInsets.symmetric(
            horizontal: NoboSpace.sm,
            vertical: 10,
          ),
          decoration: BoxDecoration(
            color: selected ? c.ink : Colors.transparent,
            borderRadius: NoboRadius.rSm,
            border: Border.all(color: selected ? c.ink : c.border),
          ),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              Icon(icon, size: 16, color: fg),
              const SizedBox(height: 3),
              Text(
                label,
                textAlign: TextAlign.center,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: NoboType.label.copyWith(
                  color: fg,
                  fontSize: 12.5,
                  fontWeight: FontWeight.w600,
                ),
              ),
              Text(
                hint,
                textAlign: TextAlign.center,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: NoboType.caption.copyWith(
                  fontSize: 10.5,
                  color: fg.withValues(alpha: selected ? 0.75 : 0.6),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

// ---------------------------------------------------------------------------
// The message a submission turns into
// ---------------------------------------------------------------------------

/// Port of `buildCreateIntent` (`lib/agent/create-intent.ts`).
///
/// Kept a pure function, and kept word-for-word: this string is what the agent
/// parses, including the single stop for approval before any billable
/// generation. Rewording it would change behaviour, not just copy.
String _buildCreateIntent({
  required _Kind kind,
  required String ratio,
  required String resolution,
  required int seconds,
  required _RefMode refMode,
  required _ReferenceTemplate? reference,
  required String brief,
  String? businessName,
}) {
  final List<String> lines = <String>[
    'New creation — ${_intentLabel[kind]}',
  ];

  if (ratio.isNotEmpty) lines.add('Dimensions: $ratio');
  if (kind == _Kind.video) {
    lines.add('Resolution: $resolution, about ${seconds}s');
  }

  if (kind != _Kind.voiceover) {
    if (refMode == _RefMode.pick && reference != null) {
      final String? category = reference.category;
      final String cat = (category == null || category.isEmpty)
          ? ''
          : ', $category';
      lines.add(
        'Reference: "${reference.name}" (${reference.id}$cat) — keep its layout '
        'and type treatment, replace the place and brand with mine.',
      );
    } else if (refMode == _RefMode.none) {
      lines.add('Reference: none — design it from the brand profile.');
    } else {
      lines.add(
        'Reference: none given — pick one reference creative that fits the '
        'brief, say which you picked and why, and keep its layout and type '
        'treatment while replacing the place and brand with mine.',
      );
    }
  }

  final String trimmed = brief.trim();
  final String business = (businessName ?? '').trim();
  lines.add(
    'Brief: ${trimmed.isNotEmpty ? trimmed : 'use my business profile${business.isEmpty ? '' : ' ($business)'}'}',
  );

  // What counts as "prepared" differs per kind: the point is that the owner
  // reviews real material, not a promise, and that the expensive artefact is
  // the thing behind the gate.
  final String prepare = switch (kind) {
    _Kind.video =>
      'Write the script, choose the voice and generate the voiceover audio as '
          'a preview, pick the dimensions and the reference, and list the shots.',
    _Kind.image =>
      'Write the exact headline and sub-copy, choose the reference creative, '
          'and state the dimensions and the layout you will follow.',
    _Kind.voiceover =>
      'Write the script and state the voice, language and read speed you will '
          'use.',
  };

  lines.add(
    '$prepare Then stop exactly once — right before the first paid generation '
    '— and call request_human_approval with the whole plan (script, voice, '
    'dimensions, reference, cost) so I can approve it. A sandbox or HTML '
    'mock-up is not the deliverable for this job: the real asset is the '
    'generated image/video/audio, and that waits for my approval.',
  );

  return lines.join('\n');
}
