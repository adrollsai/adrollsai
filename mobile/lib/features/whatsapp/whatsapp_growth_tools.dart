import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../app/router.dart';
import '../../core/design/nobo_colors.dart';
import '../../core/design/nobo_metrics.dart';
import '../../core/design/nobo_type.dart';
import '../../core/providers.dart';
import '../../core/ui/adaptive.dart';
import '../../core/ui/controls.dart';
import '../../core/ui/feedback.dart';
import '../../core/ui/surfaces.dart';
import '../../core/utils/json.dart';
import '../../data/repositories/nobo_failure.dart';
import '../shared/selects.dart';
import 'whatsapp_live_preview.dart';
import 'whatsapp_templates.dart';
import 'whatsapp_text.dart';

/// `components/whatsapp/WhatsAppGrowthTools.tsx` — the template gallery and the
/// broadcast composer.
///
/// The web page keeps both panels closed by default because the tab's day-to-day
/// job is conversations; the same toggle is reproduced here ("Templates &
/// broadcasts"). Two rules from that component survive the port verbatim:
///
///   * templates are read from `GET /api/whatsapp/templates` — the same route the
///     conversation's send picker uses, so a template listed here is the template
///     that can be sent, in the same WABA;
///   * the broadcast composer does **not** send. A bulk message goes through the
///     review gate in the agent conversation, so the last step is *Prepare for
///     approval*: it states the audience, the rendered message and the count, and
///     hands that instruction over rather than messaging anybody.
class WhatsAppGrowthTools extends ConsumerStatefulWidget {
  const WhatsAppGrowthTools({this.onClose, super.key});

  final VoidCallback? onClose;

  @override
  ConsumerState<WhatsAppGrowthTools> createState() =>
      _WhatsAppGrowthToolsState();
}

enum _GrowthSection { templates, broadcast }

class _WhatsAppGrowthToolsState extends ConsumerState<WhatsAppGrowthTools> {
  _GrowthSection _section = _GrowthSection.templates;

  // ── new template form ──────────────────────────────────────────────────────
  final TextEditingController _name = TextEditingController();
  final TextEditingController _body = TextEditingController();
  final TextEditingController _buttonLabel = TextEditingController();
  final FocusNode _nameFocus = FocusNode();
  String _category = 'MARKETING';
  bool _submitting = false;

  // ── broadcast composer ─────────────────────────────────────────────────────
  WhatsAppAudiences? _audiences;
  bool _audiencesTried = false;
  String _audienceKey = 'all';
  String _templateName = '';
  final List<TextEditingController> _variables = <TextEditingController>[];
  WhatsAppAudiencePreview? _preview;
  bool _previewing = false;

  @override
  void dispose() {
    _name.dispose();
    _body.dispose();
    _buttonLabel.dispose();
    _nameFocus.dispose();
    for (final TextEditingController controller in _variables) {
      controller.dispose();
    }
    super.dispose();
  }

  bool get _demo => ref.read(demoModeProvider);

  void _snack(String message) {
    ScaffoldMessenger.maybeOf(context)
      ?..hideCurrentSnackBar()
      ..showSnackBar(SnackBar(content: Text(message)));
  }

  Future<void> _loadAudiences() async {
    if (_audiencesTried || _demo) {
      _audiencesTried = true;
      return;
    }
    _audiencesTried = true;
    try {
      final Map<String, dynamic> body = await ref
          .read(noboHttpProvider)
          .getJson('/api/whatsapp/audiences');
      if (!mounted) return;
      setState(() => _audiences = WhatsAppAudiences.fromJson(body));
    } catch (e) {
      debugPrint('whatsapp audiences: $e');
    }
  }

  Future<void> _submitTemplate() async {
    if (_name.text.trim().isEmpty || _body.text.trim().isEmpty) {
      _snack('A template needs a name and message text.');
      return;
    }
    setState(() => _submitting = true);
    try {
      final Map<String, dynamic> answer = await ref
          .read(noboHttpProvider)
          .postJson('/api/whatsapp/templates', <String, dynamic>{
            'name': _name.text.trim(),
            'category': _category,
            'bodyText': _body.text.trim(),
            if (_buttonLabel.text.trim().isNotEmpty)
              'buttons': <Map<String, String>>[
                <String, String>{
                  'type': 'QUICK_REPLY',
                  'text': _buttonLabel.text.trim(),
                },
              ],
          });
      final String status = jStrOr(
        answer['status'] ?? (answer['template'] is Map<String, dynamic>
            ? (answer['template'] as Map<String, dynamic>)['status']
            : null),
      ).toUpperCase();
      if (!mounted) return;
      _name.clear();
      _body.clear();
      _buttonLabel.clear();
      setState(() {
        _category = 'MARKETING';
        _submitting = false;
      });
      ref.invalidate(whatsappTemplatesProvider);
      _snack(
        status == 'APPROVED'
            ? 'Meta approved this template.'
            : 'Submitted to Meta for review${status.isEmpty ? '' : ' (status: $status)'}. '
                  'It cannot be broadcast until Meta approves it.',
      );
    } catch (e) {
      if (!mounted) return;
      setState(() => _submitting = false);
      _snack(
        e is NoboFailure
            ? e.message
            : 'The template could not be submitted.',
      );
    }
  }

  /// The two audience shapes the composer can address: a pipeline category, or a
  /// saved audience / registration form slug.
  Map<String, dynamic> _audiencePayload() {
    if (_audienceKey.startsWith('stage:')) {
      return <String, dynamic>{'recipientStage': _audienceKey.substring(6)};
    }
    if (_audienceKey.startsWith('audience:')) {
      return <String, dynamic>{
        'recipientCsvAudience': _audienceKey.substring(9),
      };
    }
    return <String, dynamic>{'recipientStage': 'All'};
  }

  String _audienceLabel() {
    if (_audienceKey == 'all') return 'every lead in this account';
    if (_audienceKey.startsWith('stage:')) {
      return 'leads in the “${_audienceKey.substring(6)}” category';
    }
    final String slug = _audienceKey.substring(9);
    WhatsAppAudienceForm? form;
    for (final WhatsAppAudienceForm f
        in _audiences?.forms ?? const <WhatsAppAudienceForm>[]) {
      if (f.slug == slug) form = f;
    }
    if (form == null) return 'the “$slug” list';
    return form.isRegistrationForm
        ? 'everyone registered for “${form.title}”'
        : 'the “${form.title}” list';
  }

  Future<void> _previewAudience() async {
    setState(() => _previewing = true);
    try {
      final Map<String, dynamic> body = await ref
          .read(noboHttpProvider)
          .postJson('/api/whatsapp/broadcasts/preview', _audiencePayload());
      if (!mounted) return;
      setState(() {
        _preview = WhatsAppAudiencePreview.fromJson(body);
        _previewing = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() => _previewing = false);
      _snack(
        e is NoboFailure
            ? e.message
            : 'The audience could not be worked out.',
      );
    }
  }

  /// Fills `{{1}}`, `{{2}}` … for the preview only, exactly as the web composer
  /// does — including leaving an unfilled placeholder visible.
  String _renderBody(String body, WhatsAppAudienceSample? lead) {
    String filled = body.replaceAllMapped(RegExp(r'\{\{\s*(\d+)\s*\}\}'), (
      Match match,
    ) {
      final int index = int.tryParse(match.group(1) ?? '') ?? 0;
      if (index <= 0 || index > _variables.length) return match.group(0)!;
      final String value = _variables[index - 1].text.trim();
      return value.isEmpty ? '{{$index}}' : value;
    });
    filled = filled.replaceAllMapped(
      RegExp(r'\{\{\s*lead\.name\s*\}\}', caseSensitive: false),
      (_) => lead?.name ?? '{{lead.name}}',
    );
    return filled.replaceAllMapped(
      RegExp(r'\{\{\s*lead\.phone\s*\}\}', caseSensitive: false),
      (_) => lead?.phone ?? '{{lead.phone}}',
    );
  }

  Future<void> _prepareForApproval(WhatsAppTemplate? chosen) async {
    if (chosen == null) {
      _snack('Choose a template first.');
      return;
    }
    final WhatsAppAudiencePreview? preview = _preview;
    if (preview == null || preview.validPhoneCount == 0) {
      _snack('Check the audience first — there is nobody with a usable number yet.');
      return;
    }

    final int placeholders = chosen.variableCount;
    final String instruction = <String>[
      'Prepare a WhatsApp broadcast for approval. Do not send it until I '
          'approve the card.',
      'Template: ${chosen.name}'
          '${chosen.language.isEmpty ? '' : ' (${chosen.language})'}',
      'Audience: ${_audienceLabel()} — ${preview.validPhoneCount} reachable of '
          '${preview.totalMatching} matching '
          '(${preview.missingPhoneCount} have no usable number).',
      placeholders == 0
          ? 'The template has no variables.'
          : 'Template variables: '
                '${List<String>.generate(placeholders, (int i) => '{{${i + 1}}}='
                    '${_variables.length > i && _variables[i].text.trim().isNotEmpty ? _variables[i].text.trim() : '(ask me)'}').join(', ')}',
      'Show me the approval card with the audience, the rendered message and '
          'the count.',
    ].join('\n');

    await showNoboSheet<void>(
      context: context,
      builder: (BuildContext ctx) => _ApprovalHandoffSheet(
        instruction: instruction,
        agentRoute: Routes.nobogent,
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;

    return NoboCard(
      padding: EdgeInsets.zero,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          Padding(
            padding: const EdgeInsets.fromLTRB(
              NoboSpace.base,
              NoboSpace.md,
              NoboSpace.base,
              NoboSpace.md,
            ),
            child: Row(
              children: <Widget>[
                Icon(Icons.description_outlined, size: 15, color: c.accent),
                const SizedBox(width: NoboSpace.sm),
                Expanded(
                  child: Text(
                    'Templates & broadcasts',
                    style: NoboType.label.copyWith(
                      color: c.ink,
                      fontSize: 14,
                      fontWeight: FontWeight.w700,
                    ),
                  ),
                ),
                if (widget.onClose != null)
                  NoboButton(
                    label: 'Close',
                    variant: NoboButtonVariant.ghost,
                    size: NoboButtonSize.small,
                    onPressed: widget.onClose,
                  ),
              ],
            ),
          ),
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: NoboSpace.base),
            child: NoboSegmented<_GrowthSection>(
              selected: _section,
              onChanged: (_GrowthSection value) {
                setState(() => _section = value);
                if (value == _GrowthSection.broadcast) {
                  unawaited(_loadAudiences());
                }
              },
              segments: const <({_GrowthSection value, String label})>[
                (value: _GrowthSection.templates, label: 'Template gallery'),
                (value: _GrowthSection.broadcast, label: 'Broadcast composer'),
              ],
            ),
          ),
          const SizedBox(height: NoboSpace.md),
          Divider(height: 1, color: c.hairline),
          Padding(
            padding: const EdgeInsets.all(NoboSpace.base),
            child: _section == _GrowthSection.templates
                ? _templates(c)
                : _broadcast(c),
          ),
        ],
      ),
    );
  }

  // ── template gallery ───────────────────────────────────────────────────────

  Widget _templates(NoboColors c) {
    final AsyncValue<WhatsAppTemplateGallery> async = ref.watch(
      whatsappTemplatesProvider,
    );
    final WhatsAppTemplateGallery gallery =
        async.value ?? WhatsAppTemplateGallery.empty;

    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      mainAxisSize: MainAxisSize.min,
      children: <Widget>[
        if (gallery.note.isNotEmpty) ...<Widget>[
          _Note(
            icon: Icons.shield_outlined,
            message: gallery.note,
            tint: c.caution,
            wash: c.cautionWash,
          ),
          const SizedBox(height: NoboSpace.md),
        ],
        if (async.isLoading)
          const SizedBox(
            height: 120,
            child: Center(child: NoboLoading(label: 'Loading templates from Meta…')),
          )
        else if (async.hasError)
          WebSectionError(
            error: async.error!,
            title: 'Templates could not be loaded',
            onRetry: () => ref.invalidate(whatsappTemplatesProvider),
          )
        else if (gallery.templates.isEmpty)
          NoboEmptyState(
            compact: true,
            icon: Icons.description_outlined,
            title: 'No WhatsApp templates yet',
            message:
                'Create one below — Meta reviews it before it can be used, and '
                'nothing is messaged until it is approved.',
            actionLabel: 'Write a template',
            onAction: () => _nameFocus.requestFocus(),
          )
        else
          for (final WhatsAppTemplate template in gallery.templates) ...<Widget>[
            _TemplateCard(template: template),
            const SizedBox(height: NoboSpace.sm),
          ],
        const SizedBox(height: NoboSpace.sm),
        Divider(height: 1, color: c.hairline),
        const SizedBox(height: NoboSpace.md),
        Text('NEW TEMPLATE', style: NoboType.micro.copyWith(color: c.inkTertiary)),
        const SizedBox(height: NoboSpace.sm),
        NoboTextField(
          controller: _name,
          focusNode: _nameFocus,
          hint: 'template_name (lowercase, underscores)',
        ),
        const SizedBox(height: NoboSpace.sm),
        NoboSegmented<String>(
          selected: _category,
          onChanged: (String value) => setState(() => _category = value),
          segments: const <({String value, String label})>[
            (value: 'MARKETING', label: 'Marketing'),
            (value: 'UTILITY', label: 'Utility'),
          ],
        ),
        const SizedBox(height: NoboSpace.sm),
        NoboTextField(
          controller: _body,
          hint: 'Hi {{1}}, this is {{2}} — here is what you asked for.',
          maxLines: 3,
        ),
        const SizedBox(height: NoboSpace.sm),
        NoboTextField(
          controller: _buttonLabel,
          hint: 'Optional quick-reply button label',
        ),
        const SizedBox(height: NoboSpace.md),
        NoboButton(
          label: 'Submit to Meta',
          icon: Icons.upload_rounded,
          variant: NoboButtonVariant.primary,
          loading: _submitting,
          onPressed: _submitting ? null : () => unawaited(_submitTemplate()),
        ),
        const SizedBox(height: NoboSpace.sm),
        Text(
          'Submitting creates a template for review. It messages nobody, and '
          'Meta decides when — or whether — it is usable.',
          style: NoboType.caption.copyWith(color: c.inkTertiary),
        ),
      ],
    );
  }

  // ── broadcast composer ─────────────────────────────────────────────────────

  Widget _broadcast(NoboColors c) {
    final WhatsAppTemplateGallery gallery =
        ref.watch(whatsappTemplatesProvider).value ??
        WhatsAppTemplateGallery.empty;
    final List<WhatsAppTemplate> approved = gallery.approved;

    WhatsAppTemplate? chosen;
    for (final WhatsAppTemplate template in approved) {
      if (template.name == _templateName) chosen = template;
    }

    final List<SelectOption<String>> audienceOptions = <SelectOption<String>>[
      SelectOption<String>(
        value: 'all',
        label: 'Every lead in this account',
        subtitle: _audiences == null
            ? null
            : '${_audiences!.reachableTotal} reachable',
      ),
      for (final WhatsAppAudienceCategory category
          in _audiences?.categories ?? const <WhatsAppAudienceCategory>[])
        SelectOption<String>(
          value: 'stage:${category.name}',
          label: category.name,
          subtitle:
              '${category.reachable} reachable of ${category.count}',
        ),
      for (final WhatsAppAudienceForm form
          in _audiences?.forms ?? const <WhatsAppAudienceForm>[])
        SelectOption<String>(
          value: 'audience:${form.slug}',
          label: form.isRegistrationForm ? '🎟 ${form.title}' : form.title,
          subtitle: '${form.reachable} reachable',
        ),
    ];

    _syncVariableFields(chosen?.variableCount ?? 0);

    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      mainAxisSize: MainAxisSize.min,
      children: <Widget>[
        SearchableSelect<String>(
          label: 'Audience',
          options: audienceOptions,
          value: _audienceKey,
          hint: 'Every lead in this account',
          onChanged: (String? value) => setState(() {
            _audienceKey = value ?? 'all';
            _preview = null;
          }),
        ),
        const SizedBox(height: NoboSpace.md),
        SearchableSelect<String>(
          label: 'Template (approved only)',
          options: <SelectOption<String>>[
            for (final WhatsAppTemplate template in approved)
              SelectOption<String>(
                value: template.name,
                label: template.name,
                subtitle: '${template.language} · ${template.category}',
              ),
          ],
          value: _templateName.isEmpty ? null : _templateName,
          hint: approved.isEmpty ? 'No approved template yet' : 'Choose a template…',
          enabled: approved.isNotEmpty,
          onChanged: (String? value) => setState(() {
            _templateName = value ?? '';
            _preview = null;
          }),
        ),
        if (approved.isEmpty) ...<Widget>[
          const SizedBox(height: NoboSpace.md),
          _Note(
            icon: Icons.info_outline_rounded,
            message:
                'No approved template on this account yet. A broadcast can only '
                'use a template Meta has approved — create one in the gallery '
                'and wait for its verdict.',
            tint: c.caution,
            wash: c.cautionWash,
          ),
        ],
        if (chosen != null && chosen.variableCount > 0) ...<Widget>[
          const SizedBox(height: NoboSpace.md),
          Text(
            'TEMPLATE VARIABLES',
            style: NoboType.micro.copyWith(color: c.inkTertiary),
          ),
          const SizedBox(height: NoboSpace.sm),
          for (int index = 1; index <= chosen.variableCount; index++) ...<Widget>[
            NoboTextField(
              controller: _variables[index - 1],
              hint: '{{$index}} value',
              onChanged: (_) => setState(() {}),
            ),
            const SizedBox(height: NoboSpace.sm),
          ],
        ],
        const SizedBox(height: NoboSpace.md),
        Row(
          children: <Widget>[
            Expanded(
              child: NoboButton(
                label: 'Check the audience',
                icon: Icons.send_outlined,
                variant: NoboButtonVariant.tonal,
                loading: _previewing,
                onPressed: _previewing
                    ? null
                    : () => unawaited(_previewAudience()),
              ),
            ),
          ],
        ),
        if (_preview != null) ...<Widget>[
          const SizedBox(height: NoboSpace.sm),
          Text(
            '${_preview!.validPhoneCount} reachable of '
            '${_preview!.totalMatching} matching'
            '${_preview!.missingPhoneCount > 0 ? ' · ${_preview!.missingPhoneCount} with no usable number' : ''}',
            style: NoboType.caption.copyWith(
              color: c.inkSecondary,
              fontWeight: FontWeight.w600,
            ),
          ),
        ],
        if (_preview != null &&
            _preview!.samples.isNotEmpty &&
            chosen != null) ...<Widget>[
          const SizedBox(height: NoboSpace.md),
          Text(
            'WHAT ${_preview!.samples.first.name.toUpperCase()} WOULD RECEIVE',
            style: NoboType.micro.copyWith(color: c.inkTertiary),
          ),
          const SizedBox(height: NoboSpace.sm),
          WhatsAppLivePreview(
            bodyText: _renderBody(chosen.body, _preview!.samples.first),
            headerType: chosen.headerFormat,
            headerText: chosen.headerText,
            buttons: chosen.buttons,
            footerText: chosen.footer,
            sampleLeadName: _preview!.samples.first.name,
            showTimestamp: false,
          ),
          const SizedBox(height: NoboSpace.sm),
          Text(
            'to ${_preview!.samples.first.name} · '
            '${_preview!.samples.first.formattedPhone.isEmpty ? _preview!.samples.first.phone : _preview!.samples.first.formattedPhone}',
            style: NoboType.caption.copyWith(color: c.inkTertiary),
          ),
        ],
        const SizedBox(height: NoboSpace.md),
        Divider(height: 1, color: c.hairline),
        const SizedBox(height: NoboSpace.md),
        NoboButton(
          label: 'Prepare for approval',
          icon: Icons.shield_outlined,
          variant: NoboButtonVariant.primary,
          onPressed: chosen == null || _preview == null
              ? null
              : () => unawaited(_prepareForApproval(chosen)),
        ),
        const SizedBox(height: NoboSpace.sm),
        Text(
          'This does not send anything. A bulk message goes through the approval '
          'card in the agent conversation, with the audience, the message and the '
          'count in front of you — that is the gate, and there is no way round it '
          'here.',
          style: NoboType.caption.copyWith(color: c.inkTertiary),
        ),
      ],
    );
  }

  /// Keeps one controller per detected placeholder, the way the web composer
  /// keeps one `variables[i]` per `{{i}}`.
  ///
  /// Only ever grows: a controller is bound to a live [NoboTextField], so
  /// disposing one while a shorter template is selected would tear the field out
  /// from under the frame that is being built. Surplus controllers are disposed
  /// with the state.
  void _syncVariableFields(int count) {
    while (_variables.length < count) {
      _variables.add(TextEditingController());
    }
  }
}

class _TemplateCard extends StatelessWidget {
  const _TemplateCard({required this.template});

  final WhatsAppTemplate template;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final String status = template.status.toUpperCase();
    final NoboPillTone tone = switch (status) {
      'APPROVED' => NoboPillTone.positive,
      'REJECTED' => NoboPillTone.danger,
      'PENDING' => NoboPillTone.caution,
      _ => NoboPillTone.neutral,
    };
    final IconData statusIcon = switch (status) {
      'APPROVED' => Icons.verified_outlined,
      'REJECTED' => Icons.cancel_outlined,
      _ => Icons.schedule_rounded,
    };

    return NoboCard(
      padding: const EdgeInsets.all(NoboSpace.md),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  mainAxisSize: MainAxisSize.min,
                  children: <Widget>[
                    Text(
                      template.name,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: NoboType.label.copyWith(
                        color: c.ink,
                        fontWeight: FontWeight.w700,
                      ),
                    ),
                    Text(
                      '${template.language} · ${template.category}',
                      style: NoboType.caption.copyWith(
                        color: c.inkTertiary,
                        fontSize: 10,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                  ],
                ),
              ),
              const SizedBox(width: NoboSpace.sm),
              NoboPill(label: status, tone: tone, icon: statusIcon, dense: true),
            ],
          ),
          if (template.body.trim().isNotEmpty) ...<Widget>[
            const SizedBox(height: NoboSpace.sm),
            WhatsAppFormattedText(
              template.body,
              style: NoboType.caption.copyWith(
                color: c.inkSecondary,
                fontSize: 11.5,
                height: 1.45,
              ),
            ),
          ],
          if (template.buttons.isNotEmpty) ...<Widget>[
            const SizedBox(height: NoboSpace.sm),
            Wrap(
              spacing: NoboSpace.xs,
              runSpacing: NoboSpace.xs,
              children: <Widget>[
                for (final WhatsAppTemplateButton button in template.buttons)
                  NoboPill(
                    label: button.text,
                    tone: NoboPillTone.brand,
                    dense: true,
                  ),
              ],
            ),
          ],
        ],
      ),
    );
  }
}

class _Note extends StatelessWidget {
  const _Note({
    required this.icon,
    required this.message,
    required this.tint,
    required this.wash,
  });

  final IconData icon;
  final String message;
  final Color tint;
  final Color wash;

  @override
  Widget build(BuildContext context) {
    return DecoratedBox(
      decoration: BoxDecoration(
        color: wash,
        borderRadius: NoboRadius.rMd,
      ),
      child: Padding(
        padding: const EdgeInsets.all(NoboSpace.md),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Icon(icon, size: 14, color: tint),
            const SizedBox(width: NoboSpace.sm),
            Expanded(
              child: Text(
                message,
                style: NoboType.caption.copyWith(
                  color: tint,
                  fontWeight: FontWeight.w600,
                  height: 1.4,
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// The hand-off that replaces the web composer's `window.location.href`.
///
/// The web page opens `/dashboard/agent?ask=<instruction>`; the native app has no
/// query-driven agent entry point, so the instruction is shown, copyable, and the
/// agent tab is one tap away. Nothing is sent — the gate stays where it lives.
class _ApprovalHandoffSheet extends StatelessWidget {
  const _ApprovalHandoffSheet({
    required this.instruction,
    required this.agentRoute,
  });

  final String instruction;
  final String agentRoute;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Padding(
      padding: const EdgeInsets.fromLTRB(
        NoboSpace.gutter,
        0,
        NoboSpace.gutter,
        NoboSpace.xl,
      ),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: <Widget>[
          NoboSheetHeader(
            title: 'Prepare for approval',
            subtitle: 'Hand this to the agent conversation',
            onClose: () => Navigator.of(context).pop(),
          ),
          const SizedBox(height: NoboSpace.md),
          DecoratedBox(
            decoration: BoxDecoration(
              color: c.surfaceSunken,
              borderRadius: NoboRadius.rMd,
              border: Border.all(color: c.border),
            ),
            child: Padding(
              padding: const EdgeInsets.all(NoboSpace.md),
              child: Text(
                instruction,
                style: NoboType.caption.copyWith(
                  color: c.ink,
                  height: 1.5,
                ),
              ),
            ),
          ),
          const SizedBox(height: NoboSpace.md),
          Row(
            children: <Widget>[
              Expanded(
                child: NoboButton(
                  label: 'Copy instruction',
                  icon: Icons.copy_rounded,
                  variant: NoboButtonVariant.tonal,
                  onPressed: () {
                    unawaited(
                      Clipboard.setData(ClipboardData(text: instruction)),
                    );
                    Navigator.of(context).pop();
                    ScaffoldMessenger.maybeOf(context)?.showSnackBar(
                      const SnackBar(
                        content: Text(
                          'Instruction copied. Paste it into the Nobo AI '
                          'conversation to get the approval card.',
                        ),
                      ),
                    );
                  },
                ),
              ),
              const SizedBox(width: NoboSpace.sm),
              Expanded(
                child: NoboButton(
                  label: 'Open Nobo AI',
                  icon: Icons.arrow_forward_rounded,
                  onPressed: () {
                    Navigator.of(context).pop();
                    unawaited(context.push<void>(agentRoute));
                  },
                ),
              ),
            ],
          ),
        ],
      ),
    );
  }
}

// ---------------------------------------------------------------------------
// Audience payloads
// ---------------------------------------------------------------------------

@immutable
class WhatsAppAudienceCategory {
  const WhatsAppAudienceCategory({
    required this.name,
    required this.count,
    required this.reachable,
  });

  final String name;
  final int count;
  final int reachable;

  factory WhatsAppAudienceCategory.fromJson(Map<String, dynamic> json) =>
      WhatsAppAudienceCategory(
        name: jStrOr(json['name'], 'Unnamed'),
        count: jInt(json['count']),
        reachable: jInt(json['reachable']),
      );
}

@immutable
class WhatsAppAudienceForm {
  const WhatsAppAudienceForm({
    required this.slug,
    required this.title,
    required this.isRegistrationForm,
    required this.count,
    required this.reachable,
  });

  final String slug;
  final String title;
  final bool isRegistrationForm;
  final int count;
  final int reachable;

  factory WhatsAppAudienceForm.fromJson(Map<String, dynamic> json) =>
      WhatsAppAudienceForm(
        slug: jStrOr(json['slug'], ''),
        title: jStrOr(json['title'], 'Audience'),
        isRegistrationForm: jBool(json['isRegistrationForm']),
        count: jInt(json['count']),
        reachable: jInt(json['reachable']),
      );
}

@immutable
class WhatsAppAudiences {
  const WhatsAppAudiences({
    required this.total,
    required this.reachableTotal,
    required this.categories,
    required this.forms,
  });

  final int total;
  final int reachableTotal;
  final List<WhatsAppAudienceCategory> categories;
  final List<WhatsAppAudienceForm> forms;

  factory WhatsAppAudiences.fromJson(Map<String, dynamic> json) =>
      WhatsAppAudiences(
        total: jInt(json['total']),
        reachableTotal: jInt(json['reachableTotal']),
        categories:
            (json['categories'] is List ? json['categories'] as List<dynamic> : const <dynamic>[])
                .whereType<Map<String, dynamic>>()
                .map(WhatsAppAudienceCategory.fromJson)
                .toList(growable: false),
        forms:
            (json['forms'] is List ? json['forms'] as List<dynamic> : const <dynamic>[])
                .whereType<Map<String, dynamic>>()
                .map(WhatsAppAudienceForm.fromJson)
                .toList(growable: false),
      );
}

@immutable
class WhatsAppAudienceSample {
  const WhatsAppAudienceSample({
    required this.id,
    required this.name,
    required this.phone,
    required this.formattedPhone,
    required this.stage,
    required this.source,
  });

  final String id;
  final String name;
  final String phone;
  final String formattedPhone;
  final String stage;
  final String source;

  factory WhatsAppAudienceSample.fromJson(Map<String, dynamic> json) =>
      WhatsAppAudienceSample(
        id: jStrOr(json['id'], ''),
        name: jStrOr(json['name'], 'A lead'),
        phone: jStrOr(json['phone'], ''),
        formattedPhone: jStrOr(json['formattedPhone'], ''),
        stage: jStrOr(json['stage'], ''),
        source: jStrOr(json['source'], ''),
      );
}

@immutable
class WhatsAppAudiencePreview {
  const WhatsAppAudiencePreview({
    required this.totalMatching,
    required this.validPhoneCount,
    required this.missingPhoneCount,
    required this.samples,
  });

  final int totalMatching;
  final int validPhoneCount;
  final int missingPhoneCount;
  final List<WhatsAppAudienceSample> samples;

  factory WhatsAppAudiencePreview.fromJson(Map<String, dynamic> json) =>
      WhatsAppAudiencePreview(
        totalMatching: jInt(json['totalMatching']),
        validPhoneCount: jInt(json['validPhoneCount']),
        missingPhoneCount: jInt(json['missingPhoneCount']),
        samples:
            (json['sampleLeads'] is List ? json['sampleLeads'] as List<dynamic> : const <dynamic>[])
                .whereType<Map<String, dynamic>>()
                .map(WhatsAppAudienceSample.fromJson)
                .toList(growable: false),
      );
}
