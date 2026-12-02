import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:url_launcher/url_launcher.dart';

import '../../core/design/nobo_colors.dart';
import '../../core/design/nobo_metrics.dart';
import '../../core/design/nobo_type.dart';
import '../../core/ui/adaptive.dart';
import '../../core/ui/controls.dart';
import '../../core/ui/feedback.dart';
import '../../core/ui/surfaces.dart';
import '../../core/utils/format.dart';
import '../../core/utils/json.dart';
import '../../data/repositories/nobo_failure.dart';
import '../shared/selects.dart';
import 'ads_api.dart';
import 'ads_models.dart';
import 'ads_widgets.dart';

/// `CampaignLeadsModal` — the CRM leads one campaign produced.
///
/// The web component shows the campaign's identity and its two counts (CRM leads
/// and Meta's own reported conversions), then a searchable, filterable list of
/// leads with the assignee, the last follow-up remark and the four quick actions:
/// call, WhatsApp, reassign, and open in the CRM. All of that is here; the
/// separate `LeadHistoryModal` it can open is replaced by the CRM lead screen,
/// which holds the same timeline plus the ability to log against it.
Future<void> showCampaignLeadsSheet({
  required BuildContext context,
  required AdCampaign campaign,
  required String currency,
  int crmLeads = 0,
}) {
  return showNoboSheet<void>(
    context: context,
    expand: true,
    builder: (BuildContext ctx) => _CampaignLeadsSheet(
      campaign: campaign,
      currency: currency,
      crmLeads: crmLeads,
    ),
  );
}

class _CampaignLeadsSheet extends ConsumerStatefulWidget {
  const _CampaignLeadsSheet({
    required this.campaign,
    required this.currency,
    required this.crmLeads,
  });

  final AdCampaign campaign;
  final String currency;
  final int crmLeads;

  @override
  ConsumerState<_CampaignLeadsSheet> createState() =>
      _CampaignLeadsSheetState();
}

class _CampaignLeadsSheetState extends ConsumerState<_CampaignLeadsSheet> {
  static const int _pageSize = 25;

  final TextEditingController _search = TextEditingController();

  bool _loading = true;
  Object? _error;
  List<CampaignLead> _leads = const <CampaignLead>[];
  Map<String, String> _agents = <String, String>{};
  int _visible = _pageSize;
  String _stage = 'ALL';
  String _agent = 'ALL';
  String _sort = 'newest';
  String? _assigningId;

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  @override
  void dispose() {
    _search.dispose();
    super.dispose();
  }

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final AdsApi api = ref.read(adsApiProvider);
      final List<CampaignLead> leads = await api.campaignLeads(
        campaignId: widget.campaign.id,
        campaignName: widget.campaign.name,
      );
      Map<String, String> agents = <String, String>{};
      try {
        final List<Map<String, dynamic>> team = await api.teamMembers();
        agents = <String, String>{
          for (final Map<String, dynamic> m in team)
            if (jStrOr(m['id']).isNotEmpty)
              jStrOr(m['id']): jStrOr(
                m['business_name'] ?? m['full_name'] ?? m['email'],
                'Agent',
              ),
        };
      } catch (e) {
        debugPrint('CampaignLeads team: $e');
      }
      if (!mounted) return;
      setState(() {
        _leads = leads;
        _agents = agents;
        _visible = _pageSize;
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
        ),
      );
  }

  Future<void> _assign(CampaignLead lead, String? agentId) async {
    setState(() => _assigningId = lead.id);
    try {
      await ref.read(adsApiProvider).assignLead(lead.id, agentId);
      if (!mounted) return;
      setState(() {
        _leads = _leads
            .map(
              (CampaignLead l) => l.id == lead.id
                  ? CampaignLead(
                      id: l.id,
                      name: l.name,
                      phone: l.phone,
                      email: l.email,
                      stage: l.stage,
                      assignedTo: agentId,
                      createdAt: l.createdAt,
                      notes: l.notes,
                      lastRemark: l.lastRemark,
                    )
                  : l,
            )
            .toList(growable: false);
      });
      _snack(
        agentId == null
            ? 'Lead is unassigned.'
            : 'Assigned to ${_agents[agentId] ?? 'the selected agent'}.',
      );
    } catch (e) {
      _snack(mapError(e).message);
    } finally {
      if (mounted) setState(() => _assigningId = null);
    }
  }

  List<CampaignLead> get _arranged {
    final String q = _search.text.trim().toLowerCase();
    final List<CampaignLead> rows = _leads.where((CampaignLead l) {
      if (_stage != 'ALL' && l.stage != _stage) return false;
      if (_agent == 'unassigned') {
        if ((l.assignedTo ?? '').isNotEmpty) return false;
      } else if (_agent != 'ALL' && l.assignedTo != _agent) {
        return false;
      }
      if (q.isEmpty) return true;
      return l.displayName.toLowerCase().contains(q) ||
          (l.phone ?? '').contains(q) ||
          (l.email ?? '').toLowerCase().contains(q) ||
          (l.notes ?? '').toLowerCase().contains(q) ||
          (l.lastRemark ?? '').toLowerCase().contains(q);
    }).toList();

    rows.sort((CampaignLead a, CampaignLead b) {
      switch (_sort) {
        case 'oldest':
          return (a.createdAt ?? DateTime(0)).compareTo(
            b.createdAt ?? DateTime(0),
          );
        case 'name':
          return a.displayName.toLowerCase().compareTo(
            b.displayName.toLowerCase(),
          );
        case 'stage':
          return a.stage.toLowerCase().compareTo(b.stage.toLowerCase());
        default:
          return (b.createdAt ?? DateTime(0)).compareTo(
            a.createdAt ?? DateTime(0),
          );
      }
    });
    return rows;
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final List<CampaignLead> rows = _arranged;
    final List<CampaignLead> shown = rows.take(_visible).toList(growable: false);
    final List<String> stages = <String>{
      for (final CampaignLead l in _leads) l.stage,
    }.toList()..sort();

    return Column(
      mainAxisSize: MainAxisSize.min,
      children: <Widget>[
        NoboSheetHeader(
          title: widget.campaign.name,
          subtitle:
              '${widget.crmLeads > 0 ? widget.crmLeads : _leads.length} CRM '
              'leads · ID ${widget.campaign.id}',
          trailing: NoboIconButton(
            icon: Icons.refresh_rounded,
            tooltip: 'Refresh leads',
            onPressed: _loading ? null : () => unawaited(_load()),
          ),
          onClose: () => Navigator.of(context).pop(),
        ),
        Padding(
          padding: const EdgeInsets.fromLTRB(
            NoboSpace.gutter,
            0,
            NoboSpace.gutter,
            NoboSpace.sm,
          ),
          child: Column(
            children: <Widget>[
              NoboTextField(
                controller: _search,
                hint: 'Search by name, phone or remark…',
                prefixIcon: Icons.search_rounded,
                onChanged: (String _) => setState(() => _visible = _pageSize),
              ),
              const SizedBox(height: NoboSpace.sm),
              Row(
                children: <Widget>[
                  Expanded(
                    child: AdsChoiceField<String>(
                      options: <({String value, String label})>[
                        (value: 'ALL', label: 'All stages (${_leads.length})'),
                        for (final String s in stages) (value: s, label: s),
                      ],
                      value: _stage,
                      icon: Icons.filter_alt_outlined,
                      onChanged: (String v) => setState(() {
                        _stage = v;
                        _visible = _pageSize;
                      }),
                    ),
                  ),
                  const SizedBox(width: NoboSpace.sm),
                  Expanded(
                    child: AdsChoiceField<String>(
                      options: <({String value, String label})>[
                        (value: 'ALL', label: 'All assigned'),
                        (value: 'unassigned', label: 'Unassigned'),
                        for (final MapEntry<String, String> e in _agents.entries)
                          (value: e.key, label: e.value),
                      ],
                      value: _agent,
                      icon: Icons.person_outline_rounded,
                      onChanged: (String v) => setState(() {
                        _agent = v;
                        _visible = _pageSize;
                      }),
                    ),
                  ),
                ],
              ),
              const SizedBox(height: NoboSpace.sm),
              AdsChoiceField<String>(
                options: const <({String value, String label})>[
                  (value: 'newest', label: 'Newest first'),
                  (value: 'oldest', label: 'Oldest first'),
                  (value: 'name', label: 'Name (A–Z)'),
                  (value: 'stage', label: 'Stage'),
                ],
                value: _sort,
                icon: Icons.swap_vert_rounded,
                onChanged: (String v) => setState(() => _sort = v),
              ),
            ],
          ),
        ),
        Flexible(
          child: _loading
              ? const Padding(
                  padding: EdgeInsets.all(NoboSpace.lg),
                  child: NoboLoading(label: 'Loading campaign leads from CRM…'),
                )
              : _error != null
              ? WebSectionError(
                  error: _error!,
                  title: 'These leads could not be loaded',
                  onRetry: () => unawaited(_load()),
                )
              : rows.isEmpty
              ? NoboEmptyState(
                  title: _search.text.trim().isEmpty &&
                          _stage == 'ALL' &&
                          _agent == 'ALL'
                      ? 'No leads yet from this campaign'
                      : 'No leads match these filters',
                  message: _search.text.trim().isEmpty &&
                          _stage == 'ALL' &&
                          _agent == 'ALL'
                      ? 'Leads appear here as soon as Meta delivers a form '
                            'submission and it syncs into the CRM. Check Meta '
                            'Leads Center if you expect some already.'
                      : 'Clear the search and filters to see the campaign’s '
                            'leads again.',
                  icon: Icons.people_outline_rounded,
                  actionLabel: _search.text.trim().isEmpty &&
                          _stage == 'ALL' &&
                          _agent == 'ALL'
                      ? null
                      : 'Reset filters',
                  onAction: () => setState(() {
                    _search.clear();
                    _stage = 'ALL';
                    _agent = 'ALL';
                    _visible = _pageSize;
                  }),
                  compact: true,
                )
              : ListView(
                  padding: const EdgeInsets.fromLTRB(
                    NoboSpace.gutter,
                    0,
                    NoboSpace.gutter,
                    NoboSpace.base,
                  ),
                  children: <Widget>[
                    for (final CampaignLead lead in shown)
                      Padding(
                        padding: const EdgeInsets.only(bottom: NoboSpace.sm),
                        child: _LeadRow(
                          lead: lead,
                          agents: _agents,
                          assigning: _assigningId == lead.id,
                          onAssign: (String? id) => unawaited(_assign(lead, id)),
                          onOpen: () {
                            Navigator.of(context).pop();
                            context.push<void>('/lead/${lead.id}');
                          },
                        ),
                      ),
                    if (rows.length > shown.length)
                      Padding(
                        padding: const EdgeInsets.only(top: NoboSpace.sm),
                        child: NoboButton(
                          label:
                              'Load more leads (${rows.length - shown.length} '
                              'remaining)',
                          variant: NoboButtonVariant.outline,
                          icon: Icons.expand_more_rounded,
                          expand: true,
                          onPressed: () =>
                              setState(() => _visible += _pageSize),
                        ),
                      ),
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
                    'Showing ${shown.length} of ${widget.crmLeads > 0 ? widget.crmLeads : _leads.length} '
                    'campaign leads',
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
}

class _LeadRow extends StatelessWidget {
  const _LeadRow({
    required this.lead,
    required this.agents,
    required this.assigning,
    required this.onAssign,
    required this.onOpen,
  });

  final CampaignLead lead;
  final Map<String, String> agents;
  final bool assigning;
  final ValueChanged<String?> onAssign;
  final VoidCallback onOpen;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final String? assignedTo = lead.assignedTo;
    return NoboCard(
      padding: const EdgeInsets.all(NoboSpace.md),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Container(
                width: 34,
                height: 34,
                alignment: Alignment.center,
                decoration: BoxDecoration(
                  color: c.primary,
                  borderRadius: NoboRadius.rMd,
                ),
                child: Text(
                  lead.displayName.substring(0, 1).toUpperCase(),
                  style: NoboType.label.copyWith(
                    color: c.onPrimary,
                    fontSize: 14,
                    fontWeight: FontWeight.w700,
                  ),
                ),
              ),
              const SizedBox(width: NoboSpace.sm),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Text(
                      lead.displayName,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: NoboType.label.copyWith(
                        color: c.ink,
                        fontSize: 13.5,
                      ),
                    ),
                    const SizedBox(height: 3),
                    Wrap(
                      spacing: 5,
                      runSpacing: 4,
                      children: <Widget>[
                        NoboPill(
                          label: lead.stage,
                          tone: _stageTone(lead.stage),
                          dense: true,
                        ),
                        NoboPill(
                          label: assignedTo == null
                              ? 'Unassigned'
                              : (agents[assignedTo] ?? 'Assigned'),
                          tone: assignedTo == null
                              ? NoboPillTone.neutral
                              : NoboPillTone.brand,
                          dense: true,
                          icon: Icons.person_outline_rounded,
                        ),
                      ],
                    ),
                    const SizedBox(height: 5),
                    Wrap(
                      spacing: NoboSpace.md,
                      runSpacing: 3,
                      children: <Widget>[
                        if (lead.phone != null)
                          Text(
                            lead.phone!,
                            style: NoboType.caption.copyWith(
                              color: c.inkSecondary,
                              fontSize: 11,
                            ),
                          ),
                        if (lead.email != null)
                          Text(
                            lead.email!,
                            style: NoboType.caption.copyWith(
                              color: c.inkSecondary,
                              fontSize: 11,
                            ),
                          ),
                        Text(
                          adsDateTime(lead.createdAt),
                          style: NoboType.caption.copyWith(
                            color: c.inkTertiary,
                            fontSize: 10.5,
                          ),
                        ),
                      ],
                    ),
                    if ((lead.lastRemark ?? '').isNotEmpty) ...<Widget>[
                      const SizedBox(height: 6),
                      Container(
                        padding: const EdgeInsets.symmetric(
                          horizontal: NoboSpace.sm,
                          vertical: 5,
                        ),
                        decoration: BoxDecoration(
                          color: c.surfaceSunken,
                          borderRadius: NoboRadius.rSm,
                        ),
                        child: Row(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: <Widget>[
                            Icon(
                              Icons.chat_bubble_outline_rounded,
                              size: 12,
                              color: c.inkTertiary,
                            ),
                            const SizedBox(width: 5),
                            Expanded(
                              child: Text(
                                lead.lastRemark!,
                                maxLines: 2,
                                overflow: TextOverflow.ellipsis,
                                style: NoboType.caption.copyWith(
                                  color: c.inkSecondary,
                                  fontSize: 10.5,
                                ),
                              ),
                            ),
                          ],
                        ),
                      ),
                    ],
                  ],
                ),
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.sm),
          Wrap(
            spacing: 6,
            runSpacing: 6,
            children: <Widget>[
              if (lead.dialable.isNotEmpty)
                _LeadAction(
                  icon: Icons.call_outlined,
                  label: 'Call',
                  onTap: () => unawaited(
                    launchUrl(
                      Uri.parse('tel:${lead.dialable}'),
                      mode: LaunchMode.externalApplication,
                    ),
                  ),
                ),
              if (lead.dialable.isNotEmpty)
                _LeadAction(
                  icon: Icons.send_outlined,
                  label: 'WhatsApp',
                  tint: NoboBrand.whatsapp,
                  onTap: () => unawaited(
                    launchUrl(
                      Uri.parse('https://wa.me/${lead.dialable}'),
                      mode: LaunchMode.externalApplication,
                    ),
                  ),
                ),
              _LeadAction(
                icon: Icons.person_add_alt_1_outlined,
                label: assigning ? 'Saving…' : 'Assign',
                onTap: assigning
                    ? null
                    : () => unawaited(_pickAgent(context)),
              ),
              _LeadAction(
                icon: Icons.open_in_new_rounded,
                label: 'Open in CRM',
                onTap: onOpen,
              ),
            ],
          ),
          if ((lead.notes ?? '').isNotEmpty) ...<Widget>[
            const SizedBox(height: 4),
            Text(
              excerpt(lead.notes, max: 90),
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

  Future<void> _pickAgent(BuildContext context) async {
    final String? picked = await showNoboSheet<String>(
      context: context,
      builder: (BuildContext ctx) => _AgentPicker(
        agents: agents,
        current: lead.assignedTo,
      ),
    );
    if (picked == null) return;
    onAssign(picked == 'unassigned' ? null : picked);
  }

  static NoboPillTone _stageTone(String stage) {
    switch (stage.toLowerCase()) {
      case 'new lead':
        return NoboPillTone.brand;
      case 'contacted':
      case 'follow up':
        return NoboPillTone.caution;
      case 'qualified':
      case 'won':
      case 'closed / won':
        return NoboPillTone.positive;
      case 'lost':
        return NoboPillTone.danger;
      case 'site visit':
      case 'site visit done':
      case 'negotiation':
        return NoboPillTone.accent;
      default:
        return NoboPillTone.neutral;
    }
  }
}

class _AgentPicker extends StatelessWidget {
  const _AgentPicker({required this.agents, required this.current});

  final Map<String, String> agents;
  final String? current;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Column(
      mainAxisSize: MainAxisSize.min,
      children: <Widget>[
        NoboSheetHeader(
          title: 'Assign this lead',
          subtitle: 'Who follows up on it',
          onClose: () => Navigator.of(context).pop(),
        ),
        Flexible(
          child: ListView(
            shrinkWrap: true,
            padding: const EdgeInsets.fromLTRB(
              NoboSpace.gutter,
              0,
              NoboSpace.gutter,
              NoboSpace.base,
            ),
            children: <Widget>[
              for (final MapEntry<String, String> entry in agents.entries)
                ListTile(
                  contentPadding: EdgeInsets.zero,
                  leading: Icon(
                    Icons.person_outline_rounded,
                    size: 19,
                    color: c.inkSecondary,
                  ),
                  title: Text(
                    entry.value,
                    style: NoboType.body.copyWith(color: c.ink),
                  ),
                  trailing: current == entry.key
                      ? Icon(Icons.check_rounded, size: 19, color: c.primary)
                      : null,
                  onTap: () => Navigator.of(context).pop(entry.key),
                ),
              ListTile(
                contentPadding: EdgeInsets.zero,
                leading: Icon(
                  Icons.person_off_outlined,
                  size: 19,
                  color: c.inkTertiary,
                ),
                title: Text(
                  'Unassigned',
                  style: NoboType.body.copyWith(color: c.inkSecondary),
                ),
                onTap: () => Navigator.of(context).pop('unassigned'),
              ),
            ],
          ),
        ),
      ],
    );
  }
}

class _LeadAction extends StatelessWidget {
  const _LeadAction({
    required this.icon,
    required this.label,
    required this.onTap,
    this.tint,
  });

  final IconData icon;
  final String label;
  final VoidCallback? onTap;
  final Color? tint;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final Color tone = tint ?? c.primary;
    return GestureDetector(
      onTap: onTap,
      behavior: HitTestBehavior.opaque,
      child: Container(
        padding: const EdgeInsets.symmetric(
          horizontal: NoboSpace.sm,
          vertical: 6,
        ),
        decoration: BoxDecoration(
          color: tone.withValues(alpha: 0.09),
          borderRadius: NoboRadius.rSm,
          border: Border.all(color: tone.withValues(alpha: 0.2)),
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            Icon(icon, size: 12, color: tone),
            const SizedBox(width: 4),
            Text(
              label,
              style: NoboType.label.copyWith(color: tone, fontSize: 11),
            ),
          ],
        ),
      ),
    );
  }
}
