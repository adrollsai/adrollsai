import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:url_launcher/url_launcher.dart';

import '../../app/router.dart';
import '../../core/design/nobo_colors.dart';
import '../../core/design/nobo_metrics.dart';
import '../../core/design/nobo_type.dart';
import '../../core/platform/nobo_platform.dart';
import '../../core/providers.dart';
import '../../core/ui/adaptive.dart';
import '../../core/ui/controls.dart';
import '../../core/ui/feedback.dart';
import '../../core/ui/nobo_mark_loader.dart';
import '../../core/ui/surfaces.dart';
import '../../core/utils/format.dart';
import '../../core/utils/json.dart';
import '../../data/repositories/auth_repository.dart';

/// TWO PAGES FROM THE WEB APP'S AUTOMATION SUITE:
///
/// * `app/dashboard/automations/page.tsx` → [AutomationsScreen].
///   That page is a 77-line wrapper: an error boundary and a `Suspense`
///   fallback wrapped around `FlowsPage` in `app/dashboard/flows/page.tsx`,
///   which is the real thing — a header with the live count, channel tabs, the
///   "Your Workspace Flows" directory with its All/Active/Paused filter, and a
///   pause/activate switch, a duplicate and a delete on every row.
/// * `app/dashboard/whatsapp-automation/page.tsx` → [WhatsAppAutomationScreen].
///   Another wrapper, around `components/WhatsAppSettings.tsx`. That file is
///   138 KB and mostly the WhatsApp *connection* surface — Meta credentials,
///   embedded signup, the business profile editor, catalogue buttons. Only the
///   automation half is ported here: Broadcast campaigns, Meta template
///   approvals, and the saved reply automations (`whatsapp_flows`) that fire on
///   their own. Connecting a number stays in the web app, because it needs a
///   Facebook JS SDK popup that has no native equivalent.
///
/// Everything on both screens is live data, and the switches write to the same
/// rows the web app writes:
///
/// | What | Read | Write |
/// |---|---|---|
/// | A flow | `automations` row titled `Flow: <name>` (`GET /api/flows`) | `is_active` |
/// | A reply automation | `whatsapp_flows` (`GET /api/whatsapp/flows`) | `is_active` |
/// | A broadcast | `whatsapp_broadcasts` + its progress counters | read-only here |
/// | Meta templates | `GET /api/whatsapp/templates` (Meta Graph API) | read-only here |
///
/// Flows are *built* on the web app's canvas and broadcasts are composed in its
/// audience picker. Neither is offered here: those routes authenticate with the
/// dashboard's own cookie session, which a native client cannot present, and
/// both are multi-step editors that would be a second, worse implementation of
/// the same screen. Each place that needs them says so and opens the dashboard.
class AutomationsScreen extends ConsumerStatefulWidget {
  const AutomationsScreen({super.key});

  @override
  ConsumerState<AutomationsScreen> createState() => _AutomationsScreenState();
}

/// The header's channel filter — the phone version of the web suite's tab bar.
///
/// There are seven tabs on the web (`Flows`, `AI Calling`, `DM Automations`,
/// Instagram Comments, Facebook Comments, `Drip Sequences`, `Unified
/// Analytics`). Four of them are the same list of flows seen through a channel
/// lens, so on a phone that is one list with a filter rather than seven tabs
/// that each hide the others. Analytics is the one that does not fit: it is a
/// cross-channel dashboard with its own charts, and it is not ported.
enum _AutomationFilter { all, aiCalling, followUps, comments }

enum _FlowTag {
  aiCalling('AI calling', Icons.phone_in_talk_rounded),
  followUp('Drip follow-up', Icons.timelapse_rounded),
  comments('Comments & DMs', Icons.mode_comment_outlined),
  messaging('Messaging', Icons.chat_bubble_outline_rounded);

  const _FlowTag(this.label, this.icon);

  final String label;
  final IconData icon;
}

// ---------------------------------------------------------------------------
// Providers
//
// Each one returns an empty list in demo mode without touching the backend,
// which is the rule every list provider in `core/providers.dart` follows — and
// it means a demo account sees these screens' empty states rather than an
// error.
// ---------------------------------------------------------------------------

final FutureProvider<List<_AutomationFlow>> _automationFlowsProvider =
    FutureProvider<List<_AutomationFlow>>((Ref ref) async {
      if (ref.watch(demoModeProvider)) return const <_AutomationFlow>[];
      final List<Map<String, dynamic>> rows = await ref
          .watch(workspaceRepositoryProvider)
          .automationFlowRows();
      return rows.map(_AutomationFlow.fromRow).toList(growable: false);
    }, name: 'automationFlows');

final FutureProvider<List<_BroadcastProgress>> _broadcastProgressProvider =
    FutureProvider<List<_BroadcastProgress>>((Ref ref) async {
      if (ref.watch(demoModeProvider)) return const <_BroadcastProgress>[];
      final List<Map<String, dynamic>> rows = await ref
          .watch(workspaceRepositoryProvider)
          .whatsappBroadcastRows();
      return rows.map(_BroadcastProgress.fromRow).toList(growable: false);
    }, name: 'whatsappBroadcastProgress');

final FutureProvider<List<_ReplyAutomation>> _replyAutomationsProvider =
    FutureProvider<List<_ReplyAutomation>>((Ref ref) async {
      if (ref.watch(demoModeProvider)) return const <_ReplyAutomation>[];
      final List<Map<String, dynamic>> rows = await ref
          .watch(workspaceRepositoryProvider)
          .whatsappAutomationRows();
      return rows.map(_ReplyAutomation.fromRow).toList(growable: false);
    }, name: 'whatsappReplyAutomations');

typedef _TemplateCatalogue = ({List<_MetaTemplate> templates, String source});

final FutureProvider<_TemplateCatalogue> _templatesProvider =
    FutureProvider<_TemplateCatalogue>((Ref ref) async {
      if (ref.watch(demoModeProvider)) {
        return (templates: const <_MetaTemplate>[], source: 'demo');
      }
      final Map<String, dynamic> json = await ref
          .watch(noboHttpProvider)
          .getJson('/api/whatsapp/templates');
      return (
        templates: jListMaps(
          json['templates'],
        ).map(_MetaTemplate.fromJson).toList(growable: false),
        source: jStrOr(json['source'], 'unknown'),
      );
    }, name: 'whatsappTemplates');

// ---------------------------------------------------------------------------
// Models
// ---------------------------------------------------------------------------

/// One step of a flow — a node of the canvas document, flattened.
@immutable
class _FlowStep {
  const _FlowStep({
    required this.title,
    required this.description,
    required this.type,
    required this.branch,
  });

  final String title;
  final String description;
  final String type;
  final String branch;

  factory _FlowStep.fromNode(Map<String, dynamic> node) {
    // A node saved by the canvas carries its label in `data.title`; one written
    // by the runner carries `title`. Both shapes exist in the table.
    final Map<String, dynamic> data = jMap(node['data']);
    final String title = jStrOr(
      node['title'],
      jStrOr(data['title'], 'Step'),
    ).trim();
    return _FlowStep(
      title: title.isEmpty ? 'Step' : title,
      description: jStrOr(node['description'], jStrOr(data['description'])).trim(),
      type: jStrOr(node['type']),
      branch: jStrOr(node['branch'], 'main'),
    );
  }

  String get branchLabel => switch (branch) {
    'true' => 'If yes',
    'false' => 'If no',
    _ => '',
  };
}

/// One automation flow, as the directory lists it.
@immutable
class _AutomationFlow {
  const _AutomationFlow({
    required this.id,
    required this.name,
    required this.description,
    required this.active,
    required this.triggerLabel,
    required this.steps,
    required this.tags,
    required this.runs,
    required this.completed,
    required this.lastTriggeredAt,
  });

  final String id;
  final String name;
  final String description;
  final bool active;
  final String triggerLabel;
  final List<_FlowStep> steps;
  final List<_FlowTag> tags;
  final int runs;
  final int completed;
  final DateTime? lastTriggeredAt;

  factory _AutomationFlow.fromRow(Map<String, dynamic> row) {
    final Map<String, dynamic> payload = _decodeJsonObject(
      jStrOr(row['description']),
    );
    final Map<String, dynamic> trigger = jMap(payload['trigger']);
    final List<Map<String, dynamic>> nodes = _flowNodes(payload);
    final Map<String, dynamic> stats = _decodeJsonObject(
      jStrOr(row['stats']),
    );

    // `POST /api/flows` writes `Flow: <name>`; the description is the runner's
    // own document and its `name` is the copy the owner typed.
    final String titleName = jStrOr(row['title'])
        .replaceFirst(RegExp(r'^Flow:\s*'), '')
        .trim();
    final String name = jStrOr(payload['name'], titleName).trim();
    final String triggerType = jStrOr(trigger['type']);

    final List<_FlowStep> steps = nodes
        .map(_FlowStep.fromNode)
        .toList(growable: false);
    final List<_FlowTag> tags = _tagsForFlow(triggerType, nodes);

    return _AutomationFlow(
      id: jStrOr(row['id']),
      name: name.isEmpty ? 'Untitled automation' : name,
      description: jStrOr(payload['description']).trim(),
      active: jBool(row['is_active'], fallback: true),
      triggerLabel: jStrOr(
        trigger['label'],
        _triggerLabelFor(triggerType),
      ).trim(),
      steps: steps,
      tags: tags.isEmpty ? const <_FlowTag>[_FlowTag.messaging] : tags,
      runs: jInt(stats['runs']),
      completed: jInt(stats['completed']),
      lastTriggeredAt: jDate(stats['lastTriggeredAt']),
    );
  }

  String get stepLabel => '${steps.length} step${steps.length == 1 ? '' : 's'}';
}

/// A broadcast campaign plus the sender's progress counters.
@immutable
class _BroadcastProgress {
  const _BroadcastProgress({
    required this.id,
    required this.title,
    required this.templateName,
    required this.audience,
    required this.status,
    required this.createdAt,
    required this.total,
    required this.sent,
    required this.failed,
    required this.blocked,
    required this.pending,
    required this.clicked,
    required this.pauseReason,
  });

  final String id;
  final String title;
  final String templateName;
  final String audience;
  final String status;
  final DateTime? createdAt;
  final int total;
  final int sent;
  final int failed;
  final int blocked;
  final int pending;
  final int clicked;
  final String? pauseReason;

  factory _BroadcastProgress.fromRow(Map<String, dynamic> row) {
    return _BroadcastProgress(
      id: jStrOr(row['id']),
      title: jStrOr(row['title'], 'Untitled broadcast'),
      templateName: jStrOr(row['template_name'], 'no template'),
      audience: jStrOr(row['recipient_stage'], 'all leads'),
      status: jStrOr(row['status'], 'draft').toLowerCase(),
      createdAt: jDate(row['created_at']),
      total: jInt(row['total_recipients']),
      sent: jInt(row['sent_count']),
      failed: jInt(row['failed_count']),
      blocked: jInt(row['blocked_count']),
      pending: jInt(row['pending_count']),
      clicked: jInt(row['clicked_count']),
      pauseReason: jStr(row['pause_reason'])?.trim(),
    );
  }

  int get done => sent + failed + blocked;

  double get progress => total == 0 ? 0 : (done / total).clamp(0.0, 1.0);

  int get percent => (progress * 100).round();
}

/// An approved Meta template — what a broadcast can actually send.
@immutable
class _MetaTemplate {
  const _MetaTemplate({
    required this.name,
    required this.status,
    required this.category,
    required this.language,
    required this.body,
  });

  final String name;
  final String status;
  final String category;
  final String language;
  final String body;

  factory _MetaTemplate.fromJson(Map<String, dynamic> json) {
    final List<Map<String, dynamic>> components = jListMaps(json['components']);
    Map<String, dynamic> bodyComponent = const <String, dynamic>{};
    for (final Map<String, dynamic> component in components) {
      if (jStrOr(component['type']).toUpperCase() == 'BODY') {
        bodyComponent = component;
        break;
      }
    }
    return _MetaTemplate(
      name: jStrOr(json['name'], 'untitled_template'),
      status: jStrOr(json['status'], 'unknown').toUpperCase(),
      category: jStrOr(json['category'], 'unknown').toUpperCase(),
      language: jStrOr(json['language'], '—'),
      body: jStrOr(bodyComponent['text']).trim(),
    );
  }
}

/// One saved reply automation: a template plus the delay before it sends.
@immutable
class _ReplyAutomation {
  const _ReplyAutomation({
    required this.id,
    required this.title,
    required this.description,
    required this.templateName,
    required this.campaign,
    required this.delayMinutes,
    required this.active,
  });

  final String id;
  final String title;
  final String description;
  final String templateName;
  final String campaign;
  final int delayMinutes;
  final bool active;

  factory _ReplyAutomation.fromRow(Map<String, dynamic> row) {
    return _ReplyAutomation(
      id: jStrOr(row['id']),
      title: jStrOr(row['title'], 'Untitled reply'),
      description: jStrOr(row['description']).trim(),
      templateName: jStrOr(row['template_name']).trim(),
      campaign: jStrOr(row['campaign_name'], 'All').trim(),
      delayMinutes: jInt(row['delay_minutes']),
      active: jBool(row['is_active']),
    );
  }

  String get delayLabel {
    if (delayMinutes <= 0) return 'sends straight away';
    if (delayMinutes < 60) return 'sends $delayMinutes min after';
    final int hours = (delayMinutes / 60).round();
    return 'sends ${hours}h after';
  }
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

const EdgeInsets _pagePadding = EdgeInsets.fromLTRB(
  NoboSpace.gutter,
  0,
  NoboSpace.gutter,
  NoboSpace.giant,
);

AppBar _appBar(BuildContext context, String title) {
  final NoboColors c = context.nobo;
  return AppBar(
    backgroundColor: c.canvas,
    surfaceTintColor: Colors.transparent,
    elevation: 0,
    leading: IconButton(
      icon: Icon(
        NoboPlatform.isIOS
            ? Icons.arrow_back_ios_new_rounded
            : Icons.arrow_back_rounded,
        size: 20,
      ),
      onPressed: () => context.pop(),
    ),
    title: Text(title, style: NoboType.bodyStrong.copyWith(color: c.ink)),
  );
}

void _snack(BuildContext context, String message) {
  if (!context.mounted) return;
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

/// Hands a web-only step over to the dashboard, in the browser, signed in as
/// the same person — the pattern the profile hub already uses for the one
/// destination it cannot build natively.
Future<void> _openWebDashboard(
  BuildContext context, {
  required String title,
  required String path,
  required String reason,
}) async {
  final bool go = await showNoboConfirm(
    context: context,
    title: title,
    message: '$reason\n\nIt opens in your browser, signed in as you.',
    confirmLabel: 'Open in browser',
  );
  if (!go || !context.mounted) return;

  final Uri? uri = Uri.tryParse('https://nobogent.com$path');
  if (uri == null) return;
  final bool launched = await launchUrl(
    uri,
    mode: LaunchMode.externalApplication,
  );
  if (!launched && context.mounted) {
    _snack(context, 'No browser app is available on this device.');
  }
}

/// `description` and `stats` are both `text` columns holding JSON, and a row
/// written by an older build can hold anything at all, so a bad one is read as
/// "no document" instead of failing the whole list.
Map<String, dynamic> _decodeJsonObject(String raw) {
  if (raw.trim().isEmpty) return <String, dynamic>{};
  try {
    return jMap(jsonDecode(raw));
  } catch (e) {
    debugPrint('automations: unreadable JSON column ($e)');
    return <String, dynamic>{};
  }
}

List<Map<String, dynamic>> _flowNodes(Map<String, dynamic> payload) {
  final List<Map<String, dynamic>> xy = jListMaps(payload['xyNodes']);
  if (xy.isNotEmpty) return xy;
  return jListMaps(payload['nodes']);
}

List<_FlowTag> _tagsForFlow(
  String triggerType,
  List<Map<String, dynamic>> nodes,
) {
  final List<String> types = <String>[
    triggerType,
    for (final Map<String, dynamic> node in nodes) jStrOr(node['type']),
  ];
  final Set<_FlowTag> tags = <_FlowTag>{};
  for (final String type in types) {
    final String t = type.toLowerCase();
    if (t.contains('ai_call') || t.contains('ai_qualify')) {
      tags.add(_FlowTag.aiCalling);
    }
    if (t == 'action_follow_up' || t.contains('delay')) {
      tags.add(_FlowTag.followUp);
    }
    if (t.contains('_ig_') ||
        t.contains('_fb_') ||
        t.contains('instagram') ||
        t.contains('facebook') ||
        t.contains('messenger')) {
      tags.add(_FlowTag.comments);
    }
    if (t.contains('whatsapp')) tags.add(_FlowTag.messaging);
  }
  return tags.toList(growable: false);
}

String _triggerLabelFor(String type) => switch (type) {
  'trigger_meta_ad' => 'Meta ad lead',
  'trigger_ig_dm' => 'Instagram DM',
  'trigger_ig_comment' => 'Instagram comment',
  'trigger_ig_story_mention' => 'Instagram story mention',
  'trigger_fb_lead_ad' => 'Facebook lead form',
  'trigger_fb_comment' => 'Facebook comment',
  'trigger_fb_messenger' => 'Facebook Messenger',
  'trigger_whatsapp_inbound' => 'Inbound WhatsApp message',
  'trigger_whatsapp_ctwa' => 'Click-to-WhatsApp ad',
  'trigger_whatsapp_template_button' => 'WhatsApp template button',
  'trigger_ai_call_request' => 'AI call request',
  'trigger_campaign_audience' => 'Existing campaign audience',
  'trigger_csv_audience' => 'Uploaded CSV list',
  'trigger_custom_audience_group' => 'Saved audience group',
  'trigger_portal_lead' => 'Portal lead (Housing / 99acres)',
  'trigger_crm_lead' => 'CRM lead or stage change',
  'trigger_webhook' => 'Inbound webhook',
  'whatsapp_broadcast' => 'WhatsApp broadcast',
  _ => 'No trigger set',
};

IconData _stepIcon(String type) {
  final String t = type.toLowerCase();
  if (t.contains('ai_call')) return Icons.phone_in_talk_rounded;
  if (t.contains('whatsapp')) return Icons.chat_rounded;
  if (t.contains('delay')) return Icons.schedule_rounded;
  if (t.contains('follow_up')) return Icons.timelapse_rounded;
  if (t.contains('qualify')) return Icons.fact_check_outlined;
  if (t.contains('condition') || t.contains('split')) {
    return Icons.call_split_rounded;
  }
  if (t.contains('crm_stage') || t.contains('tag')) {
    return Icons.alt_route_rounded;
  }
  if (t.contains('assign')) return Icons.person_add_alt_1_outlined;
  if (t.contains('notify')) return Icons.notifications_active_outlined;
  if (t.contains('ig_') || t.contains('fb_') || t.contains('messenger')) {
    return Icons.mode_comment_outlined;
  }
  if (t.contains('email')) return Icons.mail_outline_rounded;
  if (t.contains('webhook')) return Icons.link_rounded;
  return Icons.bolt_rounded;
}

String _capitalise(String value) {
  if (value.isEmpty) return value;
  return '${value[0].toUpperCase()}${value.substring(1)}';
}

/// A rounded glyph tile — the icon chip every row on the web pages leads with.
class _GlyphTile extends StatelessWidget {
  const _GlyphTile({
    required this.icon,
    required this.foreground,
    required this.background,
    this.size = 36,
  });

  final IconData icon;
  final Color foreground;
  final Color background;
  final double size;

  @override
  Widget build(BuildContext context) {
    return Container(
      width: size,
      height: size,
      decoration: BoxDecoration(
        color: background,
        borderRadius: BorderRadius.circular(NoboRadius.md),
      ),
      child: Icon(icon, size: size * 0.5, color: foreground),
    );
  }
}

/// One line of explanation in a card, for the states a list cannot show.
class _HintCard extends StatelessWidget {
  const _HintCard({
    required this.icon,
    required this.message,
    this.tone = NoboPillTone.neutral,
  });

  final IconData icon;
  final String message;
  final NoboPillTone tone;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final Color fg = switch (tone) {
      NoboPillTone.caution => c.caution,
      NoboPillTone.danger => c.danger,
      NoboPillTone.positive => c.positive,
      NoboPillTone.brand => c.primary,
      _ => c.inkTertiary,
    };
    return NoboCard(
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Icon(icon, size: 16, color: fg),
          const SizedBox(width: NoboSpace.md),
          Expanded(
            child: Text(
              message,
              style: NoboType.caption.copyWith(
                color: c.inkSecondary,
                height: 1.5,
              ),
            ),
          ),
        ],
      ),
    );
  }
}

/// Three placeholder cards, so the shape of the list is visible while it loads.
class _LoadingCards extends StatelessWidget {
  const _LoadingCards();

  static const int _count = 3;

  @override
  Widget build(BuildContext context) {
    return Column(
      children: <Widget>[
        for (int i = 0; i < _count; i++)
          const Padding(
            padding: EdgeInsets.only(bottom: NoboSpace.sm),
            child: NoboCard(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  NoboSkeleton(width: 200, height: 15),
                  SizedBox(height: NoboSpace.md),
                  NoboSkeleton(height: 11),
                  SizedBox(height: NoboSpace.sm),
                  NoboSkeleton(width: 140, height: 11),
                ],
              ),
            ),
          ),
      ],
    );
  }
}

// ---------------------------------------------------------------------------
// 1 · Automations
// ---------------------------------------------------------------------------

class _AutomationsScreenState extends ConsumerState<AutomationsScreen> {
  _AutomationFilter _filter = _AutomationFilter.all;
  final Set<String> _busy = <String>{};

  Future<void> _refresh() async {
    ref.invalidate(_automationFlowsProvider);
    try {
      await ref.read(_automationFlowsProvider.future);
    } catch (e) {
      // The list renders the failure itself; a RefreshIndicator has nowhere to
      // put it.
      debugPrint('automations refresh: $e');
    }
  }

  bool _matches(_AutomationFlow flow) => switch (_filter) {
    _AutomationFilter.all => true,
    _AutomationFilter.aiCalling => flow.tags.contains(_FlowTag.aiCalling),
    _AutomationFilter.followUps => flow.tags.contains(_FlowTag.followUp),
    _AutomationFilter.comments => flow.tags.contains(_FlowTag.comments),
  };

  Future<void> _toggle(_AutomationFlow flow, bool active) async {
    if (_busy.contains(flow.id)) return;
    setState(() => _busy.add(flow.id));
    try {
      await ref
          .read(workspaceRepositoryProvider)
          .setAutomationFlowActive(flow.id, active);
      if (!mounted) return;
      ref.invalidate(_automationFlowsProvider);
      _snack(
        context,
        active
            ? '“${flow.name}” is live — it will run on the next matching lead.'
            : '“${flow.name}” paused. Nothing new will start.',
      );
    } catch (e) {
      if (!mounted) return;
      _snack(
        context,
        e is NoboFailure ? e.message : 'That switch could not be saved.',
      );
    } finally {
      if (mounted) setState(() => _busy.remove(flow.id));
    }
  }

  Future<void> _delete(_AutomationFlow flow) async {
    final bool go = await showNoboConfirm(
      context: context,
      title: 'Delete this automation?',
      message:
          '“${flow.name}” and every step in it are removed. Leads it already '
          'reached stay in your CRM, with the messages it sent, and this cannot '
          'be undone.',
      confirmLabel: 'Delete',
      destructive: true,
    );
    if (!go || !mounted) return;

    setState(() => _busy.add(flow.id));
    try {
      await ref.read(workspaceRepositoryProvider).deleteAutomationFlow(flow.id);
      if (!mounted) return;
      ref.invalidate(_automationFlowsProvider);
      _snack(context, 'Automation deleted.');
    } catch (e) {
      if (!mounted) return;
      _snack(
        context,
        e is NoboFailure ? e.message : 'That automation could not be deleted.',
      );
    } finally {
      if (mounted) setState(() => _busy.remove(flow.id));
    }
  }

  Future<void> _openFlow(_AutomationFlow flow) async {
    await showNoboSheet<void>(
      context: context,
      builder: (BuildContext ctx) => _FlowSheet(
        flow: flow,
        busy: _busy.contains(flow.id),
        onToggle: () {
          Navigator.of(ctx).pop();
          unawaited(_toggle(flow, !flow.active));
        },
        onDelete: () {
          Navigator.of(ctx).pop();
          unawaited(_delete(flow));
        },
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final AsyncValue<List<_AutomationFlow>> async = ref.watch(
      _automationFlowsProvider,
    );
    final List<_AutomationFlow> all = async.value ?? const <_AutomationFlow>[];
    final int live = all.where((_AutomationFlow f) => f.active).length;

    return Scaffold(
      backgroundColor: c.canvas,
      appBar: _appBar(context, 'Automations'),
      body: RefreshIndicator(
        onRefresh: _refresh,
        color: c.primary,
        backgroundColor: c.surface,
        child: ListView(
          physics: const AlwaysScrollableScrollPhysics(),
          padding: _pagePadding,
          children: <Widget>[
            const SizedBox(height: NoboSpace.base),
            _hero(c, total: all.length, live: live),
            const SizedBox(height: NoboSpace.md),
            _marketingAutomationRow(c),
            const SizedBox(height: NoboSpace.lg),
            NoboSegmented<_AutomationFilter>(
              selected: _filter,
              onChanged: (_AutomationFilter value) =>
                  setState(() => _filter = value),
              segments: const <({_AutomationFilter value, String label})>[
                (value: _AutomationFilter.all, label: 'All'),
                (value: _AutomationFilter.aiCalling, label: 'AI calls'),
                (value: _AutomationFilter.followUps, label: 'Follow-ups'),
                (value: _AutomationFilter.comments, label: 'Comments'),
              ],
            ),
            const SizedBox(height: NoboSpace.base),
            _listArea(c, async),
            const SizedBox(height: NoboSpace.xl),
            _runnerNote(c),
          ],
        ),
      ),
    );
  }

  Widget _hero(NoboColors c, {required int total, required int live}) {
    return NoboCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              _GlyphTile(
                icon: Icons.account_tree_rounded,
                foreground: c.accent,
                background: c.accentWash,
                size: 44,
              ),
              const SizedBox(width: NoboSpace.md),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Text(
                      'Automations',
                      style: NoboType.subtitle.copyWith(color: c.ink),
                    ),
                    const SizedBox(height: 3),
                    Text(
                      'All-in-one marketing and lead conversion automation: AI '
                      'calling, DM triggers, comment auto-responders and drip '
                      'sequences.',
                      style: NoboType.caption.copyWith(
                        color: c.inkSecondary,
                        height: 1.45,
                      ),
                    ),
                  ],
                ),
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.md),
          Wrap(
            spacing: 6,
            runSpacing: 6,
            children: <Widget>[
              NoboPill(
                label: '$live active',
                dense: true,
                tone: live > 0 ? NoboPillTone.positive : NoboPillTone.neutral,
                icon: live > 0 ? Icons.bolt_rounded : null,
              ),
              NoboPill(
                label:
                    '$total automation${total == 1 ? '' : 's'} in this workspace',
                dense: true,
                tone: NoboPillTone.neutral,
              ),
            ],
          ),
        ],
      ),
    );
  }

  /// The overlap with `app/dashboard/profile/automation/page.tsx`, which is
  /// already native as `ProfileAutomationScreen` — linked, never rebuilt.
  Widget _marketingAutomationRow(NoboColors c) {
    return NoboCard(
      padding: EdgeInsets.zero,
      onTap: () => context.push(Routes.profileAutomation),
      child: Padding(
        padding: const EdgeInsets.symmetric(
          horizontal: NoboSpace.base,
          vertical: NoboSpace.md,
        ),
        child: Row(
          children: <Widget>[
            Icon(Icons.published_with_changes_rounded, size: 17, color: c.inkTertiary),
            const SizedBox(width: NoboSpace.md),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Text(
                    'Marketing automation',
                    style: NoboType.body.copyWith(color: c.ink),
                  ),
                  const SizedBox(height: 1),
                  Text(
                    'Daily creative, the video reel, the weekly WhatsApp '
                    'check-in and the calling window',
                    style: NoboType.caption.copyWith(
                      color: c.inkTertiary,
                      fontSize: 11,
                      height: 1.4,
                    ),
                  ),
                ],
              ),
            ),
            Icon(Icons.chevron_right_rounded, size: 18, color: c.inkTertiary),
          ],
        ),
      ),
    );
  }

  Widget _listArea(NoboColors c, AsyncValue<List<_AutomationFlow>> async) {
    return async.when(
      loading: () => const _LoadingCards(),
      error: (Object error, StackTrace _) => NoboErrorState(
        error: error,
        onRetry: () => ref.invalidate(_automationFlowsProvider),
      ),
      data: (List<_AutomationFlow> flows) {
        if (flows.isEmpty) {
          return NoboEmptyState(
            icon: Icons.account_tree_outlined,
            title: 'No automation flows found',
            message:
                'Create your first automation in the web Flow Studio — start '
                'from one of the pre-built pipelines there, or draw your own. '
                'Anything you build shows up here with its switch.',
            actionLabel: 'Open Flow Studio',
            onAction: () => unawaited(
              _openWebDashboard(
                context,
                title: 'Flow Studio',
                path: '/dashboard/flows/studio',
                reason:
                    'Flows are drawn on the visual canvas, which is a web '
                    'editor. Nothing you have here changes.',
              ),
            ),
          );
        }

        final List<_AutomationFlow> shown = flows
            .where(_matches)
            .toList(growable: false);
        if (shown.isEmpty) {
          return NoboEmptyState(
            compact: true,
            icon: Icons.filter_alt_off_outlined,
            title: 'Nothing in this filter',
            message:
                'None of your ${flows.length} automation'
                '${flows.length == 1 ? '' : 's'} uses this channel yet.',
            actionLabel: 'Show all',
            onAction: () => setState(() => _filter = _AutomationFilter.all),
          );
        }

        final List<_AutomationFlow> page = shown.take(60).toList(growable: false);
        return Column(
          children: <Widget>[
            for (final _AutomationFlow flow in page)
              Padding(
                padding: const EdgeInsets.only(bottom: NoboSpace.sm),
                child: _FlowCard(
                  flow: flow,
                  busy: _busy.contains(flow.id),
                  onOpen: () => unawaited(_openFlow(flow)),
                  onToggle: (bool value) => unawaited(_toggle(flow, value)),
                ),
              ),
            if (shown.length > page.length)
              Padding(
                padding: const EdgeInsets.all(NoboSpace.md),
                child: Text(
                  '+${shown.length - page.length} more automations',
                  style: NoboType.caption.copyWith(color: c.inkTertiary),
                ),
              ),
          ],
        );
      },
    );
  }

  Widget _runnerNote(NoboColors c) {
    return DecoratedBox(
      decoration: BoxDecoration(
        color: c.surfaceSunken,
        borderRadius: BorderRadius.circular(NoboRadius.lg),
      ),
      child: Padding(
        padding: const EdgeInsets.all(NoboSpace.base),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Row(
              children: <Widget>[
                Icon(Icons.shield_outlined, size: 15, color: c.inkSecondary),
                const SizedBox(width: NoboSpace.sm),
                Text(
                  'How these run',
                  style: NoboType.label.copyWith(color: c.ink),
                ),
              ],
            ),
            const SizedBox(height: NoboSpace.sm),
            Text(
              'A live automation starts when its trigger happens — a new lead, '
              'an answered message, a comment — and works through its steps on '
              'its own. Pausing one stops anything new from starting; steps '
              'already in flight finish.\n\n'
              'Editing the steps, and the AI Flow Architect that writes them '
              'for you, live in the web Flow Studio. The switch here is the '
              'same switch you see there.',
              style: NoboType.caption.copyWith(
                color: c.inkSecondary,
                height: 1.5,
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _FlowCard extends StatelessWidget {
  const _FlowCard({
    required this.flow,
    required this.busy,
    required this.onOpen,
    required this.onToggle,
  });

  final _AutomationFlow flow;
  final bool busy;
  final VoidCallback onOpen;
  final ValueChanged<bool> onToggle;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final _FlowTag lead = flow.tags.first;
    final List<_FlowStep> preview = flow.steps.take(3).toList(growable: false);

    return NoboCard(
      onTap: onOpen,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              _GlyphTile(
                icon: lead.icon,
                foreground: flow.active ? c.positive : c.inkTertiary,
                background: flow.active ? c.positiveWash : c.surfaceSunken,
                size: 40,
              ),
              const SizedBox(width: NoboSpace.md),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Text(
                      flow.name,
                      style: NoboType.bodyStrong.copyWith(color: c.ink),
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                    ),
                    const SizedBox(height: 2),
                    Text(
                      flow.description.isEmpty
                          ? flow.triggerLabel
                          : flow.description,
                      style: NoboType.caption.copyWith(
                        color: c.inkSecondary,
                        fontSize: 11.5,
                        height: 1.4,
                      ),
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                    ),
                  ],
                ),
              ),
              const SizedBox(width: NoboSpace.sm),
              if (busy)
                Padding(
                  padding: const EdgeInsets.all(NoboSpace.sm),
                  child: NoboMarkLoader(
                    size: 18,
                    color: c.inkTertiary,
                    semanticLabel: 'Saving',
                  ),
                )
              else
                Switch.adaptive(
                  value: flow.active,
                  activeThumbColor: c.positive,
                  onChanged: onToggle,
                ),
            ],
          ),
          const SizedBox(height: NoboSpace.md),
          _stepPreview(c, preview),
          const SizedBox(height: NoboSpace.md),
          Wrap(
            spacing: 6,
            runSpacing: 6,
            children: <Widget>[
              NoboPill(
                label: flow.active ? 'Active' : 'Paused',
                dense: true,
                tone: flow.active ? NoboPillTone.positive : NoboPillTone.caution,
              ),
              for (final _FlowTag tag in flow.tags)
                NoboPill(label: tag.label, dense: true),
              NoboPill(
                label: '${flow.steps.length} step'
                    '${flow.steps.length == 1 ? '' : 's'}',
                dense: true,
              ),
              if (flow.runs > 0)
                NoboPill(
                  label: '${compactCount(flow.runs)} runs',
                  dense: true,
                  tone: NoboPillTone.brand,
                ),
              if (flow.lastTriggeredAt != null)
                NoboPill(
                  label: 'Last ${timeAgo(flow.lastTriggeredAt)}',
                  dense: true,
                ),
            ],
          ),
        ],
      ),
    );
  }

  Widget _stepPreview(NoboColors c, List<_FlowStep> preview) {
    if (preview.isEmpty) {
      return Text(
        'This automation has no steps yet — add them in the web Flow Studio.',
        style: NoboType.caption.copyWith(color: c.caution, fontSize: 11.5),
      );
    }
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Row(
          children: <Widget>[
            Icon(Icons.play_circle_outline_rounded, size: 13, color: c.accent),
            const SizedBox(width: 5),
            Expanded(
              child: Text(
                flow.triggerLabel,
                style: NoboType.caption.copyWith(
                  color: c.accent,
                  fontSize: 11,
                  fontWeight: FontWeight.w600,
                ),
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
              ),
            ),
          ],
        ),
        const SizedBox(height: 6),
        for (final _FlowStep step in preview)
          Padding(
            padding: const EdgeInsets.only(bottom: 3),
            child: Row(
              children: <Widget>[
                Icon(_stepIcon(step.type), size: 12, color: c.inkTertiary),
                const SizedBox(width: 6),
                Expanded(
                  child: Text(
                    step.title,
                    style: NoboType.caption.copyWith(
                      color: c.inkSecondary,
                      fontSize: 11.5,
                    ),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                  ),
                ),
                if (step.branchLabel.isNotEmpty)
                  Text(
                    step.branchLabel,
                    style: NoboType.caption.copyWith(
                      color: c.inkTertiary,
                      fontSize: 10,
                    ),
                  ),
              ],
            ),
          ),
        if (flow.steps.length > preview.length)
          Padding(
            padding: const EdgeInsets.only(left: 18, top: 2),
            child: Text(
              '+${flow.steps.length - preview.length} more',
              style: NoboType.caption.copyWith(
                color: c.inkTertiary,
                fontSize: 10.5,
              ),
            ),
          ),
      ],
    );
  }
}

class _FlowSheet extends StatelessWidget {
  const _FlowSheet({
    required this.flow,
    required this.busy,
    required this.onToggle,
    required this.onDelete,
  });

  final _AutomationFlow flow;
  final bool busy;
  final VoidCallback onToggle;
  final VoidCallback onDelete;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;

    return SafeArea(
      top: false,
      child: ListView(
        shrinkWrap: true,
        padding: const EdgeInsets.fromLTRB(
          NoboSpace.gutter,
          0,
          NoboSpace.gutter,
          NoboSpace.lg,
        ),
        children: <Widget>[
          NoboSheetHeader(
            title: flow.name,
            subtitle: flow.description.isEmpty
                ? flow.triggerLabel
                : flow.description,
            onClose: () => Navigator.of(context).pop(),
          ),
          const SizedBox(height: NoboSpace.md),
          Wrap(
            spacing: 6,
            runSpacing: 6,
            children: <Widget>[
              NoboPill(
                label: flow.active ? 'Active' : 'Paused',
                dense: true,
                tone: flow.active ? NoboPillTone.positive : NoboPillTone.caution,
              ),
              for (final _FlowTag tag in flow.tags)
                NoboPill(label: tag.label, dense: true),
              if (flow.runs > 0)
                NoboPill(
                  label: '${compactCount(flow.runs)} runs',
                  dense: true,
                  tone: NoboPillTone.brand,
                ),
              if (flow.completed > 0)
                NoboPill(
                  label: '${compactCount(flow.completed)} completed',
                  dense: true,
                ),
            ],
          ),
          const SizedBox(height: NoboSpace.lg),
          Text(
            'TRIGGER',
            style: NoboType.micro.copyWith(color: c.inkTertiary, fontSize: 9.5),
          ),
          const SizedBox(height: NoboSpace.xs),
          Text(
            flow.triggerLabel,
            style: NoboType.body.copyWith(color: c.ink),
          ),
          const SizedBox(height: NoboSpace.lg),
          Text(
            'STEPS · ${flow.steps.length}',
            style: NoboType.micro.copyWith(color: c.inkTertiary, fontSize: 9.5),
          ),
          const SizedBox(height: NoboSpace.md),
          if (flow.steps.isEmpty)
            Text(
              'No steps are saved on this automation yet.',
              style: NoboType.caption.copyWith(color: c.inkSecondary),
            )
          else
            for (int i = 0; i < flow.steps.length; i++)
              _StepRow(index: i + 1, step: flow.steps[i]),
          const SizedBox(height: NoboSpace.lg),
          NoboButton(
            label: flow.active ? 'Pause this automation' : 'Turn this on',
            icon: flow.active
                ? Icons.pause_rounded
                : Icons.play_arrow_rounded,
            variant: flow.active
                ? NoboButtonVariant.outline
                : NoboButtonVariant.primary,
            expand: true,
            loading: busy,
            onPressed: busy ? null : onToggle,
          ),
          const SizedBox(height: NoboSpace.sm),
          NoboButton(
            label: 'Delete automation',
            icon: Icons.delete_outline_rounded,
            variant: NoboButtonVariant.danger,
            expand: true,
            onPressed: busy ? null : onDelete,
          ),
          const SizedBox(height: NoboSpace.md),
          Text(
            'To change the steps, open this flow in the web Flow Studio. '
            'Everything here reads the same row.',
            style: NoboType.caption.copyWith(
              color: c.inkTertiary,
              fontSize: 11,
              height: 1.45,
            ),
          ),
        ],
      ),
    );
  }
}

class _StepRow extends StatelessWidget {
  const _StepRow({required this.index, required this.step});

  final int index;
  final _FlowStep step;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Padding(
      padding: const EdgeInsets.only(bottom: NoboSpace.md),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Container(
            width: 24,
            height: 24,
            alignment: Alignment.center,
            decoration: BoxDecoration(
              color: c.accentWash,
              borderRadius: BorderRadius.circular(NoboRadius.xs),
            ),
            child: Text(
              '$index',
              style: NoboType.numeric(
                NoboType.caption.copyWith(
                  color: c.accent,
                  fontWeight: FontWeight.w700,
                  fontSize: 11,
                ),
              ),
            ),
          ),
          const SizedBox(width: NoboSpace.md),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Row(
                  children: <Widget>[
                    Icon(_stepIcon(step.type), size: 13, color: c.inkTertiary),
                    const SizedBox(width: 5),
                    Expanded(
                      child: Text(
                        step.title,
                        style: NoboType.bodyStrong.copyWith(
                          color: c.ink,
                          fontSize: 13.5,
                        ),
                      ),
                    ),
                    if (step.branchLabel.isNotEmpty)
                      NoboPill(
                        label: step.branchLabel,
                        dense: true,
                        tone: NoboPillTone.accent,
                      ),
                  ],
                ),
                if (step.description.isNotEmpty) ...<Widget>[
                  const SizedBox(height: 2),
                  Text(
                    step.description,
                    style: NoboType.caption.copyWith(
                      color: c.inkSecondary,
                      fontSize: 11.5,
                      height: 1.45,
                    ),
                  ),
                ],
              ],
            ),
          ),
        ],
      ),
    );
  }
}

// ---------------------------------------------------------------------------
// 2 · WhatsApp automation
// ---------------------------------------------------------------------------

/// The three automation surfaces left in `WhatsAppSettings.tsx`. Its own tab
/// bar is `['broadcasts', 'templates']` — the drip and qualification tabs were
/// removed from the web component on purpose (their comment: "keeping
/// half-built copies of the automation editor here meant three places to fix
/// the same bug"), and the rows those two used to render, `whatsapp_flows`,
/// are ported here as Replies.
enum _WaTab { broadcasts, templates, replies }

class WhatsAppAutomationScreen extends ConsumerStatefulWidget {
  const WhatsAppAutomationScreen({super.key});

  @override
  ConsumerState<WhatsAppAutomationScreen> createState() =>
      _WhatsAppAutomationScreenState();
}

class _WhatsAppAutomationScreenState
    extends ConsumerState<WhatsAppAutomationScreen> {
  _WaTab _tab = _WaTab.broadcasts;
  final Set<String> _busy = <String>{};

  Future<void> _refresh() async {
    ref.invalidate(_broadcastProgressProvider);
    ref.invalidate(_templatesProvider);
    ref.invalidate(_replyAutomationsProvider);
    try {
      await Future.wait<Object?>(<Future<Object?>>[
        ref.read(_broadcastProgressProvider.future),
        ref.read(_templatesProvider.future),
        ref.read(_replyAutomationsProvider.future),
      ]);
    } catch (e) {
      // Each tab shows its own failure; the pull gesture has nowhere to put one.
      debugPrint('whatsapp automation refresh: $e');
    }
  }

  Future<void> _toggleReply(_ReplyAutomation reply, bool active) async {
    if (_busy.contains(reply.id)) return;
    setState(() => _busy.add(reply.id));
    try {
      await ref
          .read(workspaceRepositoryProvider)
          .setWhatsAppAutomationActive(reply.id, active);
      if (!mounted) return;
      ref.invalidate(_replyAutomationsProvider);
      _snack(
        context,
        active
            ? '“${reply.title}” will ${reply.delayLabel}.'
            : '“${reply.title}” paused. It will not send.',
      );
    } catch (e) {
      if (!mounted) return;
      _snack(
        context,
        e is NoboFailure ? e.message : 'That switch could not be saved.',
      );
    } finally {
      if (mounted) setState(() => _busy.remove(reply.id));
    }
  }

  Future<void> _deleteReply(_ReplyAutomation reply) async {
    final bool go = await showNoboConfirm(
      context: context,
      title: 'Delete this reply automation?',
      message:
          '“${reply.title}” stops sending immediately and is removed. Messages '
          'it already sent stay in each conversation.',
      confirmLabel: 'Delete',
      destructive: true,
    );
    if (!go || !mounted) return;

    setState(() => _busy.add(reply.id));
    try {
      await ref
          .read(workspaceRepositoryProvider)
          .deleteWhatsAppAutomation(reply.id);
      if (!mounted) return;
      ref.invalidate(_replyAutomationsProvider);
      _snack(context, 'Reply automation deleted.');
    } catch (e) {
      if (!mounted) return;
      _snack(
        context,
        e is NoboFailure ? e.message : 'That reply could not be deleted.',
      );
    } finally {
      if (mounted) setState(() => _busy.remove(reply.id));
    }
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;

    return Scaffold(
      backgroundColor: c.canvas,
      appBar: _appBar(context, 'WhatsApp Automation'),
      body: RefreshIndicator(
        onRefresh: _refresh,
        color: c.primary,
        backgroundColor: c.surface,
        child: ListView(
          physics: const AlwaysScrollableScrollPhysics(),
          padding: _pagePadding,
          children: <Widget>[
            const SizedBox(height: NoboSpace.base),
            _hero(c),
            const SizedBox(height: NoboSpace.lg),
            NoboSegmented<_WaTab>(
              selected: _tab,
              onChanged: (_WaTab value) => setState(() => _tab = value),
              segments: const <({_WaTab value, String label})>[
                (value: _WaTab.broadcasts, label: 'Broadcasts'),
                (value: _WaTab.templates, label: 'Templates'),
                (value: _WaTab.replies, label: 'Replies'),
              ],
            ),
            const SizedBox(height: NoboSpace.base),
            switch (_tab) {
              _WaTab.broadcasts => _broadcasts(),
              _WaTab.templates => _templates(),
              _WaTab.replies => _replies(),
            },
            const SizedBox(height: NoboSpace.xl),
            _connectNote(c),
          ],
        ),
      ),
    );
  }

  Widget _hero(NoboColors c) {
    return NoboCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              _GlyphTile(
                icon: Icons.chat_rounded,
                foreground: NoboBrand.whatsappDark,
                background: NoboBrand.whatsapp.withValues(alpha: 0.14),
                size: 44,
              ),
              const SizedBox(width: NoboSpace.md),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Text(
                      'WhatsApp Automation',
                      style: NoboType.subtitle.copyWith(color: c.ink),
                    ),
                    const SizedBox(height: 3),
                    Text(
                      'Templates, broadcast campaigns, and the replies that go '
                      'out on their own — all on your workspace number.',
                      style: NoboType.caption.copyWith(
                        color: c.inkSecondary,
                        height: 1.45,
                      ),
                    ),
                  ],
                ),
              ),
            ],
          ),
        ],
      ),
    );
  }

  // ---- Broadcasts ---------------------------------------------------------

  Widget _broadcasts() {
    final AsyncValue<List<_BroadcastProgress>> async = ref.watch(
      _broadcastProgressProvider,
    );

    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: <Widget>[
        NoboSectionHeader(
          title: 'Broadcast campaigns',
          action: 'New',
          onAction: () => unawaited(
            _openWebDashboard(
              context,
              title: 'Compose a broadcast',
              path: '/dashboard/whatsapp-automation',
              reason:
                  'Launching a broadcast means choosing an audience from your '
                  'leads, campaigns and CSV lists, picking the approved '
                  'template and mapping its variables. That composer is a web '
                  'screen; the campaign you launch appears here with its '
                  'progress.',
            ),
          ),
        ),
        async.when(
          loading: () => const _LoadingCards(),
          error: (Object error, StackTrace _) => NoboErrorState(
            error: error,
            onRetry: () => ref.invalidate(_broadcastProgressProvider),
          ),
          data: (List<_BroadcastProgress> items) {
            if (items.isEmpty) {
              return NoboEmptyState(
                icon: Icons.campaign_outlined,
                title: 'No broadcast campaigns yet',
                message:
                    'A broadcast sends one approved template to a slice of your '
                    'leads. Compose it in the web dashboard — its delivery '
                    'report, including why Meta refused any send, appears here.',
                actionLabel: 'Open the composer',
                onAction: () => unawaited(
                  _openWebDashboard(
                    context,
                    title: 'Compose a broadcast',
                    path: '/dashboard/whatsapp-automation',
                    reason:
                        'Audience selection and template mapping live in the '
                        'web composer. Nothing here changes.',
                  ),
                ),
              );
            }
            return Column(
              children: <Widget>[
                for (final _BroadcastProgress item in items)
                  Padding(
                    padding: const EdgeInsets.only(bottom: NoboSpace.sm),
                    child: _BroadcastCard(broadcast: item),
                  ),
              ],
            );
          },
        ),
      ],
    );
  }

  // ---- Templates ----------------------------------------------------------

  Widget _templates() {
    final AsyncValue<_TemplateCatalogue> async = ref.watch(_templatesProvider);

    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: <Widget>[
        NoboSectionHeader(
          title: 'Meta template approvals',
          action: 'Register',
          onAction: () => unawaited(
            _openWebDashboard(
              context,
              title: 'Register a template',
              path: '/dashboard/whatsapp-automation',
              reason:
                  'A template is submitted to Meta for review with its header '
                  'media, body variables and buttons, and the web screen shows '
                  'a live WhatsApp preview while you write it.',
            ),
          ),
        ),
        async.when(
          loading: () => const _LoadingCards(),
          error: (Object error, StackTrace _) => NoboErrorState(
            error: error,
            onRetry: () => ref.invalidate(_templatesProvider),
          ),
          data: (_TemplateCatalogue catalogue) {
            if (catalogue.templates.isEmpty) {
              return NoboEmptyState(
                icon: Icons.description_outlined,
                title: 'No Meta templates found',
                message:
                    'Templates are reviewed by Meta before they can be sent, '
                    'and none exist on this number yet. Connect your WhatsApp '
                    'Business account, or submit one for review, in the web '
                    'dashboard.',
                actionLabel: 'Open in browser',
                onAction: () => unawaited(
                  _openWebDashboard(
                    context,
                    title: 'WhatsApp settings',
                    path: '/dashboard/whatsapp-automation',
                    reason:
                        'Connecting a number uses Meta embedded signup, which '
                        'needs a browser popup. Nothing here changes.',
                  ),
                ),
              );
            }

            return Column(
              children: <Widget>[
                if (catalogue.source != 'meta')
                  const Padding(
                    padding: EdgeInsets.only(bottom: NoboSpace.sm),
                    child: _HintCard(
                      icon: Icons.info_outline_rounded,
                      tone: NoboPillTone.caution,
                      message:
                          'These are Meta\'s own sandbox templates, not yours — '
                          'the route falls back to them when no WhatsApp '
                          'Business account is connected. Broadcasts cannot go '
                          'out until one is.',
                    ),
                  ),
                for (final _MetaTemplate template in catalogue.templates)
                  Padding(
                    padding: const EdgeInsets.only(bottom: NoboSpace.sm),
                    child: _TemplateCard(template: template),
                  ),
              ],
            );
          },
        ),
      ],
    );
  }

  // ---- Replies ------------------------------------------------------------

  Widget _replies() {
    final AsyncValue<List<_ReplyAutomation>> async = ref.watch(
      _replyAutomationsProvider,
    );

    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: <Widget>[
        const NoboSectionHeader(title: 'Inbound replies & follow-ups'),
        async.when(
          loading: () => const _LoadingCards(),
          error: (Object error, StackTrace _) => NoboErrorState(
            error: error,
            onRetry: () => ref.invalidate(_replyAutomationsProvider),
          ),
          data: (List<_ReplyAutomation> items) {
            if (items.isEmpty) {
              return NoboEmptyState(
                icon: Icons.reply_all_rounded,
                title: 'No reply automations yet',
                message:
                    'A reply automation sends one approved template a set '
                    'number of minutes after a campaign message, so a lead who '
                    'answers gets an answer without anyone watching. Nothing is '
                    'sent on its own until one exists.',
                actionLabel: 'Open in browser',
                onAction: () => unawaited(
                  _openWebDashboard(
                    context,
                    title: 'WhatsApp automation',
                    path: '/dashboard/whatsapp-automation',
                    reason:
                        'Reply automations are saved from the web dashboard, '
                        'where the template and its delay are chosen together. '
                        'Once one exists, its switch is here.',
                  ),
                ),
              );
            }

            final int live = items
                .where((_ReplyAutomation r) => r.active)
                .length;
            return Column(
              children: <Widget>[
                Padding(
                  padding: const EdgeInsets.only(bottom: NoboSpace.sm),
                  child: _HintCard(
                    icon: Icons.reply_rounded,
                    message:
                        '${items.length} saved repl'
                        '${items.length == 1 ? 'y' : 'ies'}, $live sending '
                        'automatically. A reply only goes to a lead who wrote '
                        'in first, so nothing here messages a stranger.',
                  ),
                ),
                for (final _ReplyAutomation reply in items)
                  Padding(
                    padding: const EdgeInsets.only(bottom: NoboSpace.sm),
                    child: _ReplyCard(
                      reply: reply,
                      busy: _busy.contains(reply.id),
                      onToggle: (bool value) =>
                          unawaited(_toggleReply(reply, value)),
                      onDelete: () => unawaited(_deleteReply(reply)),
                    ),
                  ),
              ],
            );
          },
        ),
      ],
    );
  }

  Widget _connectNote(NoboColors c) {
    return DecoratedBox(
      decoration: BoxDecoration(
        color: c.surfaceSunken,
        borderRadius: BorderRadius.circular(NoboRadius.lg),
      ),
      child: Padding(
        padding: const EdgeInsets.all(NoboSpace.base),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Row(
              children: <Widget>[
                Icon(Icons.vpn_key_outlined, size: 15, color: c.inkSecondary),
                const SizedBox(width: NoboSpace.sm),
                Text(
                  'What stays on the web',
                  style: NoboType.label.copyWith(color: c.ink),
                ),
              ],
            ),
            const SizedBox(height: NoboSpace.sm),
            Text(
              'Connecting a WhatsApp Business number, the business profile, '
              'catalogue buttons and audience composition are all web '
              'screens — the first needs Meta\'s embedded signup popup and the '
              'rest are long forms with live previews.\n\n'
              'Everything that runs on its own is here: the campaigns with '
              'their delivery counts, the approved templates, and each reply '
              'automation with its switch.',
              style: NoboType.caption.copyWith(
                color: c.inkSecondary,
                height: 1.5,
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _BroadcastCard extends StatelessWidget {
  const _BroadcastCard({required this.broadcast});

  final _BroadcastProgress broadcast;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final (NoboPillTone tone, String label) = _status(broadcast.status);
    final String? reason = broadcast.pauseReason;

    return NoboCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Expanded(
                child: Text(
                  broadcast.title,
                  style: NoboType.bodyStrong.copyWith(color: c.ink),
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                ),
              ),
              const SizedBox(width: NoboSpace.sm),
              NoboPill(label: label, dense: true, tone: tone),
            ],
          ),
          const SizedBox(height: 3),
          Text(
            'Template ${broadcast.templateName} · Audience ${broadcast.audience}',
            style: NoboType.caption.copyWith(
              color: c.inkTertiary,
              fontSize: 10.5,
            ),
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
          ),
          if (broadcast.total > 0) ...<Widget>[
            const SizedBox(height: NoboSpace.md),
            Row(
              children: <Widget>[
                Expanded(
                  child: Text(
                    'Delivered ${compactCount(broadcast.sent)} of '
                    '${compactCount(broadcast.total)}',
                    style: NoboType.caption.copyWith(color: c.inkSecondary),
                  ),
                ),
                Text(
                  '${broadcast.percent}% complete',
                  style: NoboType.numeric(
                    NoboType.caption.copyWith(
                      color: c.ink,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                ),
              ],
            ),
            const SizedBox(height: 6),
            NoboProgressBar(value: broadcast.progress, height: 6),
            const SizedBox(height: NoboSpace.sm),
            Wrap(
              spacing: 6,
              runSpacing: 6,
              children: <Widget>[
                if (broadcast.failed > 0)
                  NoboPill(
                    label: '${compactCount(broadcast.failed)} failed',
                    dense: true,
                    tone: NoboPillTone.danger,
                  ),
                if (broadcast.blocked > 0)
                  NoboPill(
                    label: '${compactCount(broadcast.blocked)} blocked',
                    dense: true,
                    tone: NoboPillTone.caution,
                  ),
                if (broadcast.pending > 0)
                  NoboPill(
                    label: '${compactCount(broadcast.pending)} waiting',
                    dense: true,
                    tone: NoboPillTone.brand,
                  ),
                if (broadcast.clicked > 0)
                  NoboPill(
                    label: '${compactCount(broadcast.clicked)} clicked',
                    dense: true,
                    tone: NoboPillTone.accent,
                    icon: Icons.touch_app_outlined,
                  ),
              ],
            ),
          ],
          if (reason != null && reason.isNotEmpty) ...<Widget>[
            const SizedBox(height: NoboSpace.sm),
            DecoratedBox(
              decoration: BoxDecoration(
                color: tone == NoboPillTone.danger
                    ? c.dangerWash
                    : c.cautionWash,
                borderRadius: NoboRadius.rSm,
              ),
              child: Padding(
                padding: const EdgeInsets.symmetric(
                  horizontal: NoboSpace.md,
                  vertical: NoboSpace.sm,
                ),
                child: Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Icon(
                      Icons.error_outline_rounded,
                      size: 13,
                      color: tone == NoboPillTone.danger ? c.danger : c.caution,
                    ),
                    const SizedBox(width: NoboSpace.sm),
                    Expanded(
                      child: Text(
                        reason,
                        style: NoboType.caption.copyWith(
                          color: tone == NoboPillTone.danger
                              ? c.danger
                              : c.caution,
                          fontSize: 11,
                          height: 1.45,
                        ),
                      ),
                    ),
                  ],
                ),
              ),
            ),
          ],
          if (broadcast.createdAt != null) ...<Widget>[
            const SizedBox(height: NoboSpace.sm),
            Text(
              'Created ${fullDate(broadcast.createdAt!)}',
              style: NoboType.caption.copyWith(
                color: c.inkTertiary,
                fontSize: 10,
              ),
            ),
          ],
        ],
      ),
    );
  }

  /// Meta's own vocabulary for a campaign's state, mapped onto the palette's
  /// meaning so "paused" never looks like "sent".
  (NoboPillTone, String) _status(String status) => switch (status) {
    'sent' => (NoboPillTone.positive, 'Sent'),
    'processing' || 'sending' => (NoboPillTone.brand, 'Sending'),
    'paused' => (NoboPillTone.caution, 'Paused'),
    'partial' => (NoboPillTone.caution, 'Partly sent'),
    'failed' => (NoboPillTone.danger, 'Failed'),
    'cancelled' => (NoboPillTone.neutral, 'Cancelled'),
    _ => (NoboPillTone.neutral, _capitalise(status)),
  };
}

class _TemplateCard extends StatelessWidget {
  const _TemplateCard({required this.template});

  final _MetaTemplate template;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final (NoboPillTone tone, String label) = switch (template.status) {
      'APPROVED' => (NoboPillTone.positive, 'Approved'),
      'PENDING' => (NoboPillTone.caution, 'In review'),
      'REJECTED' => (NoboPillTone.danger, 'Rejected'),
      _ => (NoboPillTone.neutral, _capitalise(template.status.toLowerCase())),
    };

    return NoboCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Expanded(
                child: Text(
                  template.name,
                  style: NoboType.numeric(
                    NoboType.bodyStrong.copyWith(
                      color: c.ink,
                      fontSize: 13.5,
                    ),
                  ),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
              ),
              const SizedBox(width: NoboSpace.sm),
              NoboPill(label: label, dense: true, tone: tone),
            ],
          ),
          const SizedBox(height: 3),
          Text(
            '${template.category} · ${template.language}',
            style: NoboType.micro.copyWith(
              color: c.inkTertiary,
              fontSize: 9.5,
            ),
          ),
          if (template.body.isNotEmpty) ...<Widget>[
            const SizedBox(height: NoboSpace.sm),
            DecoratedBox(
              decoration: BoxDecoration(
                color: c.surfaceSunken,
                borderRadius: NoboRadius.rSm,
              ),
              child: Padding(
                padding: const EdgeInsets.all(NoboSpace.md),
                child: Text(
                  template.body,
                  style: NoboType.caption.copyWith(
                    color: c.inkSecondary,
                    height: 1.45,
                  ),
                  maxLines: 4,
                  overflow: TextOverflow.ellipsis,
                ),
              ),
            ),
          ],
        ],
      ),
    );
  }
}

class _ReplyCard extends StatelessWidget {
  const _ReplyCard({
    required this.reply,
    required this.busy,
    required this.onToggle,
    required this.onDelete,
  });

  final _ReplyAutomation reply;
  final bool busy;
  final ValueChanged<bool> onToggle;
  final VoidCallback onDelete;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;

    return NoboCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              _GlyphTile(
                icon: Icons.reply_all_rounded,
                foreground: reply.active ? c.positive : c.inkTertiary,
                background: reply.active ? c.positiveWash : c.surfaceSunken,
                size: 36,
              ),
              const SizedBox(width: NoboSpace.md),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Text(
                      reply.title,
                      style: NoboType.bodyStrong.copyWith(color: c.ink),
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                    ),
                    const SizedBox(height: 2),
                    Text(
                      reply.description.isEmpty
                          ? 'Sends ${reply.templateName.isEmpty ? 'an approved template' : reply.templateName} ${reply.delayLabel}.'
                          : reply.description,
                      style: NoboType.caption.copyWith(
                        color: c.inkSecondary,
                        fontSize: 11.5,
                        height: 1.4,
                      ),
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                    ),
                  ],
                ),
              ),
              const SizedBox(width: NoboSpace.sm),
              if (busy)
                Padding(
                  padding: const EdgeInsets.all(NoboSpace.sm),
                  child: NoboMarkLoader(
                    size: 18,
                    color: c.inkTertiary,
                    semanticLabel: 'Saving',
                  ),
                )
              else
                Switch.adaptive(
                  value: reply.active,
                  activeThumbColor: c.positive,
                  onChanged: onToggle,
                ),
            ],
          ),
          const SizedBox(height: NoboSpace.md),
          Row(
            children: <Widget>[
              Expanded(
                child: Wrap(
                  spacing: 6,
                  runSpacing: 6,
                  children: <Widget>[
                    NoboPill(
                      label: reply.active ? 'Sending' : 'Paused',
                      dense: true,
                      tone: reply.active
                          ? NoboPillTone.positive
                          : NoboPillTone.neutral,
                    ),
                    if (reply.templateName.isNotEmpty)
                      NoboPill(label: reply.templateName, dense: true),
                    NoboPill(label: reply.delayLabel, dense: true),
                    NoboPill(label: 'Campaign ${reply.campaign}', dense: true),
                  ],
                ),
              ),
              const SizedBox(width: NoboSpace.sm),
              NoboIconButton(
                icon: Icons.delete_outline_rounded,
                onPressed: busy ? null : onDelete,
                tooltip: 'Delete reply automation',
                size: 34,
                color: c.inkTertiary,
              ),
            ],
          ),
        ],
      ),
    );
  }
}
