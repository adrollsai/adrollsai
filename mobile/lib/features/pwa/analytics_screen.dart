import 'dart:async';

import 'package:flutter/cupertino.dart'
    show CupertinoDatePicker, CupertinoDatePickerMode, CupertinoPageRoute;
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:supabase_flutter/supabase_flutter.dart' show SupabaseClient;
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
import '../../core/ui/navigation.dart';
import '../../core/ui/surfaces.dart';
import '../../core/utils/format.dart';
import '../../data/models/profile.dart';
import '../../data/workspace_source.dart';
import '../crm/crm_modals.dart';
import '../shared/selects.dart';
import 'pwa_widgets.dart';

/// Analytics — the web app's `/dashboard/analytics` (5,140 lines of
/// `app/dashboard/analytics/page.tsx`), ported section by section.
///
/// The page is one screen with five sub-tabs, and the phone keeps that shape
/// because the tabs are how the web app separates five different questions:
///
///   * **Analytics Dashboard** — seven clickable KPI tiles, the pipeline stage
///     distribution and the fresh/ongoing inflow board. Every tile opens the
///     filtered lead list behind it ("Click to view list →").
///   * **Action Manager** — one card per sales rep with Pending / Schedule /
///     Today counts per action type.
///   * **Action Report** — attempts per rep per action type, counted from
///     `lead_history` in the selected window.
///   * **Lead Mgr** — the rep × stage matrix.
///   * **Leaderboard** — the four boards (follow-up, lead status, source,
///     campaign/project).
///
/// Every number comes from the same two sources the web page reads:
/// `leadsProvider` (the `leads` table) for lead state, and `lead_history`
/// scoped to the window for follow-up attempts. Two fields the web page reads
/// that the phone's [LeadSeed] projection does not carry are resolved
/// separately and only where a section genuinely needs them:
///
///   * `leads.assigned_to`, through [WorkspaceRepository.leads] — the same rows
///     `leadsProvider` maps, read once to build an id → assignee map so the
///     employee matrices can credit a rep. In a single-seat workspace every lead
///     belongs to the owner, exactly as [isLeadAssignedToRep] decides on the web.
///   * `custom_fields` (`next_action_type`, `last_call_dnp`, `reopened_count`,
///     per-signal lead scoring). None of it is in the phone projection, so the
///     affected columns render zero rather than a guess, and the sections say
///     so once instead of pretending.
///
/// Demo mode has no backend: the roster is the signed-in account and there is no
/// `lead_history`, so the attempt columns read zero while the lead-state numbers
/// are real. That is the honest rendering, not a stub.
class AnalyticsScreen extends ConsumerStatefulWidget {
  const AnalyticsScreen({super.key});

  @override
  ConsumerState<AnalyticsScreen> createState() => _AnalyticsScreenState();
}

class _AnalyticsScreenState extends ConsumerState<AnalyticsScreen> {
  _AnalyticsTab _tab = _AnalyticsTab.analytics;
  _Duration _duration = _Duration.all;
  DateTime? _singleDate;
  DateTime? _startDate;
  DateTime? _endDate;

  /// `null` means every rep, which is the web app's "Me / All Team Members".
  String? _agentId;

  final TextEditingController _repSearch = TextEditingController();

  bool _showPending = true;
  bool _showSchedule = true;
  bool _showToday = true;

  _Roster _roster = _Roster.empty;
  bool _rosterLoading = true;
  Object? _rosterError;

  _FollowupTally _tally = _FollowupTally.empty;
  String? _tallyWindowKey;
  bool _tallyLoading = false;
  Object? _tallyError;

  @override
  void initState() {
    super.initState();
    unawaited(_loadRoster());
  }

  @override
  void dispose() {
    _repSearch.dispose();
    super.dispose();
  }

  _Window get _window => _Window.resolve(
    duration: _duration,
    singleDate: _singleDate,
    startDate: _startDate,
    endDate: _endDate,
  );

  /// Reads the workspace roster (people and each lead's assignee) once.
  ///
  /// Demo mode answers immediately with the signed-in account: there is no team
  /// route to call, and a single-seat workspace owns all of its own leads.
  Future<void> _loadRoster() async {
    if (mounted) {
      setState(() {
        _rosterLoading = true;
        _rosterError = null;
      });
    }

    if (ref.read(demoModeProvider)) {
      final NoboProfile? me = ref.read(accountProvider).value;
      if (!mounted) return;
      setState(() {
        _roster = _Roster.single(
          id: me?.id ?? _Roster.soleOwnerId,
          name: me?.displayName ?? 'You',
          role: me?.role ?? 'admin',
        );
        _rosterLoading = false;
        // The roster is what names the people in `lead_history`, so a fresh one
        // means the tally has to be read again even for the same window.
        _tallyWindowKey = null;
      });
      unawaited(_loadTally(_window));
      return;
    }

    try {
      final List<_Rep> reps = await ref
          .read(workspaceRepositoryProvider)
          .teamMembers()
          .then(_rosterFromTeamRows);
      final NoboProfile? me = ref.read(accountProvider).value;
      final List<NoboLeadRow> rows = await _assignedRows();

      if (!mounted) return;
      setState(() {
        _roster = _Roster(
          reps: _ensureOwnerRow(reps, me),
          assigneeByLeadId: <String, String>{
            for (final NoboLeadRow row in rows)
              if (row.assigneeId != null) row.id: row.assigneeId!,
          },
          singleSeat: false,
        );
        _rosterLoading = false;
        _tallyWindowKey = null;
      });
      unawaited(_loadTally(_window));
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _rosterError = e;
        _rosterLoading = false;
      });
    }
  }

  /// The same `leads` rows `leadsProvider` maps, read for `assigned_to` only.
  Future<List<NoboLeadRow>> _assignedRows() async {
    final List<Map<String, dynamic>> raw = await ref
        .read(supabaseClientProvider)
        .from('leads')
        .select('id, assigned_to')
        .order('created_at', ascending: false)
        .limit(1000);
    return <NoboLeadRow>[
      for (final Map<String, dynamic> row in raw)
        if ((row['id'] as Object?) != null)
          NoboLeadRow(
            id: '${row['id']}',
            assigneeId: row['assigned_to'] as String?,
          ),
    ];
  }

  /// Follow-up attempts inside [window], read from `lead_history`.
  ///
  /// Mirrors the web page's own query: rows are scoped to the workspace's people
  /// *and* the selected window server-side, so a narrower range no longer shows
  /// the newest N rows of all time.
  Future<void> _loadTally(_Window window) async {
    final String key = window.key;
    if (key == _tallyWindowKey) return;
    _tallyWindowKey = key;

    if (ref.read(demoModeProvider)) {
      if (!mounted) return;
      setState(() {
        _tally = _FollowupTally.empty;
        _tallyLoading = false;
        _tallyError = null;
      });
      return;
    }

    if (mounted) {
      setState(() {
        _tallyLoading = true;
        _tallyError = null;
      });
    }

    try {
      final List<String> ids = _roster.reps
          .map((_Rep r) => r.id)
          .where((String id) => id.isNotEmpty)
          .toList(growable: false);
      final SupabaseClient client = ref.read(supabaseClientProvider);
      final List<Map<String, dynamic>> rows = await client
          .from('lead_history')
          .select(
            'id, lead_id, user_id, actor_id, action_type, description, '
            'created_at',
          )
          .inFilter('user_id', ids.isEmpty ? <String>[''] : ids)
          .gte('created_at', window.startIso ?? '2000-01-01T00:00:00Z')
          .lte('created_at', window.endIso ?? '2100-01-01T00:00:00Z')
          .order('created_at', ascending: false)
          .limit(2000);

      if (!mounted) return;
      setState(() {
        _tally = _FollowupTally.fromHistory(
          rows: rows,
          window: window,
          knownRepIds: ids.toSet(),
        );
        _tallyLoading = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _tallyError = e;
        _tallyLoading = false;
      });
    }
  }

  Future<void> _refresh() async {
    ref.invalidate(leadsProvider);
    ref.invalidate(projectsProvider);
    ref.invalidate(assetsProvider);
    _tallyWindowKey = null;
    await _loadRoster();
    await ref
        .read(leadsProvider.future)
        .catchError((Object _) => const <LeadSeed>[]);
  }

  void _setWindow(_Window next) {
    unawaited(_loadTally(next));
  }

  Future<void> _pickCustomDate() async {
    final _DateSelection? picked = await showNoboSheet<_DateSelection>(
      context: context,
      builder: (BuildContext ctx) => _CustomDateSheet(
        single: _singleDate,
        start: _startDate,
        end: _endDate,
      ),
    );
    if (picked == null) return;
    setState(() {
      _singleDate = picked.single;
      _startDate = picked.start;
      _endDate = picked.end;
    });
    _setWindow(_window);
  }

  void _openLeads(String title, String subtitle, List<_Lead> leads) {
    unawaited(
      Navigator.of(context).push<void>(
        _noboRoute(
          _LeadDrilldownScreen(
            title: title,
            subtitle: subtitle,
            leads: leads,
            reps: _roster.reps,
          ),
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final AsyncValue<List<LeadSeed>> leadsAsync = ref.watch(leadsProvider);
    final NoboProfile? profile = ref.watch(accountProvider).value;
    final List<ProjectSeed> projects =
        ref.watch(projectsProvider).value ?? const <ProjectSeed>[];

    final List<LeadSeed> seeds = leadsAsync.value ?? const <LeadSeed>[];
    final List<_Lead> all = <_Lead>[
      for (final LeadSeed seed in seeds)
        _Lead(seed: seed, assigneeId: _roster.assigneeFor(seed.id)),
    ];
    final _Window window = _window;
    final List<_Lead> visible = _filterLeads(all, window: window, agentId: _agentId);

    return RefreshIndicator(
      onRefresh: _refresh,
      color: c.primary,
      backgroundColor: c.surface,
      child: ListView(
        physics: const AlwaysScrollableScrollPhysics(),
        padding: EdgeInsets.zero,
        children: <Widget>[
          NoboPageHeader(
            eyebrow: 'Sales Analytics',
            title: 'Hi, ${profile?.workspaceName ?? 'there'}',
            subtitle:
                'Filter, sort, and drilldown into live sales metrics & employee '
                'matrices.',
            actions: <Widget>[
              NoboCircleAction(
                icon: Icons.notifications_none_rounded,
                onTap: () => context.push(Routes.notifications),
                tooltip: 'Notifications',
              ),
            ],
          ),
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: NoboSpace.gutter),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                SearchableSelect<String>(
                  label: 'Sales rep',
                  hint: 'All Sales Reps',
                  value: _agentId,
                  options: <SelectOption<String>>[
                    for (final _Rep rep in _roster.reps)
                      SelectOption<String>(
                        value: rep.id,
                        label: rep.name,
                        subtitle: rep.role,
                      ),
                  ],
                  onChanged: (String? id) {
                    setState(() => _agentId = id);
                  },
                ),
                const SizedBox(height: NoboSpace.md),
                _RangeRow(
                  duration: _duration,
                  onChanged: (_Duration next) {
                    setState(() {
                      _duration = next;
                      _singleDate = null;
                      _startDate = null;
                      _endDate = null;
                    });
                    _setWindow(_window);
                  },
                ),
                const SizedBox(height: NoboSpace.md),
                Row(
                  children: <Widget>[
                    Expanded(
                      child: _DateButton(
                        label: window.customLabel ?? 'Custom Date',
                        active: window.isCustom,
                        onTap: _pickCustomDate,
                      ),
                    ),
                    const SizedBox(width: NoboSpace.sm),
                    PwaIconCircle(
                      icon: Icons.refresh_rounded,
                      size: 44,
                      filled: false,
                      tooltip: 'Refresh Analytics Data',
                      onTap: () => unawaited(_refresh()),
                    ),
                  ],
                ),
                const SizedBox(height: NoboSpace.base),
                _TabStrip(
                  active: _tab,
                  onChanged: (_AnalyticsTab next) {
                    setState(() => _tab = next);
                  },
                ),
                if (_tab == _AnalyticsTab.actionManager ||
                    _tab == _AnalyticsTab.leadManager) ...<Widget>[
                  const SizedBox(height: NoboSpace.md),
                  PwaSearchField(
                    hint: 'Search rep name…',
                    controller: _repSearch,
                    onChanged: (_) => setState(() {}),
                    trailing: _repSearch.text.isEmpty
                        ? null
                        : NoboIconButton(
                            icon: Icons.close_rounded,
                            size: 30,
                            tooltip: 'Clear rep search',
                            onPressed: () {
                              _repSearch.clear();
                              setState(() {});
                            },
                          ),
                  ),
                ],
                const SizedBox(height: NoboSpace.base),
                ..._body(
                  context: context,
                  leadsAsync: leadsAsync,
                  seeds: seeds,
                  visible: visible,
                  window: window,
                  projects: projects,
                ),
              ],
            ),
          ),
          const SizedBox(height: NoboSpace.xxl),
        ],
      ),
    );
  }

  List<Widget> _body({
    required BuildContext context,
    required AsyncValue<List<LeadSeed>> leadsAsync,
    required List<LeadSeed> seeds,
    required List<_Lead> visible,
    required _Window window,
    required List<ProjectSeed> projects,
  }) {
    if (leadsAsync.hasError && seeds.isEmpty) {
      return <Widget>[
        WebSectionError(
          error: leadsAsync.error!,
          title: 'Analytics could not load your leads',
          onRetry: () => unawaited(_refresh()),
        ),
      ];
    }
    if (leadsAsync.isLoading && seeds.isEmpty) {
      return const <Widget>[_AnalyticsSkeleton()];
    }
    if (seeds.isEmpty) {
      return <Widget>[
        NoboEmptyState(
          title: 'No leads to analyse yet',
          message:
              'These boards count leads, calls and follow-ups. Once your first '
              'lead lands — from an ad, a form or the CRM — the metrics here '
              'fill in on their own.',
          icon: Icons.insights_rounded,
          actionLabel: 'Open the CRM',
          onAction: () => context.push(Routes.crm),
        ),
      ];
    }

    return switch (_tab) {
      _AnalyticsTab.analytics => <Widget>[
        _DashboardTab(
          leads: visible,
          window: window,
          onOpenLeads: _openLeads,
        ),
      ],
      _AnalyticsTab.actionManager => <Widget>[
        _ActionManagerTab(
          leads: visible,
          reps: _roster.reps,
          rosterLoading: _rosterLoading,
          rosterError: _rosterError,
          showPending: _showPending,
          showSchedule: _showSchedule,
          showToday: _showToday,
          repQuery: _repSearch.text,
          agentId: _agentId,
          onAgentChanged: (String? id) => setState(() => _agentId = id),
          onTogglePending: (bool v) => setState(() => _showPending = v),
          onToggleSchedule: (bool v) => setState(() => _showSchedule = v),
          onToggleToday: (bool v) => setState(() => _showToday = v),
          onOpenLeads: _openLeads,
          onRetryRoster: () => unawaited(_loadRoster()),
          onClearRepSearch: () {
            _repSearch.clear();
            setState(() {});
          },
        ),
      ],
      _AnalyticsTab.actionReport => <Widget>[
        _ActionReportTab(
          leads: visible,
          reps: _roster.reps,
          window: window,
          tally: _tally,
          tallyLoading: _tallyLoading,
          tallyError: _tallyError,
          onOpenLeads: _openLeads,
          onRetryTally: () {
            _tallyWindowKey = null;
            unawaited(_loadTally(window));
          },
        ),
      ],
      _AnalyticsTab.leadManager => <Widget>[
        _LeadManagerTab(
          leads: visible,
          reps: _roster.reps,
          window: window,
          repQuery: _repSearch.text,
          rosterLoading: _rosterLoading,
          rosterError: _rosterError,
          onOpenLeads: _openLeads,
          onRetryRoster: () => unawaited(_loadRoster()),
        ),
      ],
      _AnalyticsTab.leaderboard => <Widget>[
        _LeaderboardTab(
          leads: visible,
          reps: _roster.reps,
          projects: projects,
          tally: _tally,
          onOpenLeads: _openLeads,
          onRefresh: () => unawaited(_refresh()),
        ),
      ],
    };
  }
}

// ---------------------------------------------------------------------------
// Controls
// ---------------------------------------------------------------------------

/// The web app's sub-navigation bar: five tabs, the active one filled blue.
class _TabStrip extends StatelessWidget {
  const _TabStrip({required this.active, required this.onChanged});

  final _AnalyticsTab active;
  final ValueChanged<_AnalyticsTab> onChanged;

  @override
  Widget build(BuildContext context) {
    return SizedBox(
      height: 44,
      child: ListView.separated(
        scrollDirection: Axis.horizontal,
        padding: EdgeInsets.zero,
        itemCount: _AnalyticsTab.values.length,
        separatorBuilder: (BuildContext _, int _) =>
            const SizedBox(width: NoboSpace.sm),
        itemBuilder: (BuildContext context, int i) {
          final _AnalyticsTab tab = _AnalyticsTab.values[i];
          return _TabChip(
            label: tab.label,
            icon: tab.icon,
            active: tab == active,
            onTap: () => onChanged(tab),
          );
        },
      ),
    );
  }
}

class _TabChip extends StatelessWidget {
  const _TabChip({
    required this.label,
    required this.icon,
    required this.active,
    required this.onTap,
  });

  final String label;
  final IconData icon;
  final bool active;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return GestureDetector(
      onTap: onTap,
      behavior: HitTestBehavior.opaque,
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: NoboSpace.base),
        alignment: Alignment.center,
        decoration: BoxDecoration(
          color: active ? c.primary : c.surface,
          borderRadius: NoboRadius.rPill,
          border: Border.all(color: active ? Colors.transparent : c.border),
          boxShadow: active ? NoboElevation.low : null,
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            Icon(icon, size: 15, color: active ? c.onPrimary : c.inkSecondary),
            const SizedBox(width: 6),
            Text(
              label,
              style: NoboType.label.copyWith(
                fontSize: 13,
                color: active ? c.onPrimary : c.inkSecondary,
                fontWeight: FontWeight.w600,
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// The duration row — Today / 7 Days / 30 Days / This Month / Last Month /
/// All Time, the active pill white with a blue label.
class _RangeRow extends StatelessWidget {
  const _RangeRow({required this.duration, required this.onChanged});

  final _Duration duration;
  final ValueChanged<_Duration> onChanged;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return SizedBox(
      height: 40,
      child: ListView.separated(
        scrollDirection: Axis.horizontal,
        padding: EdgeInsets.zero,
        itemCount: _Duration.values.length,
        separatorBuilder: (BuildContext _, int _) => const SizedBox(width: 6),
        itemBuilder: (BuildContext context, int i) {
          final _Duration value = _Duration.values[i];
          final bool active = value == duration;
          return GestureDetector(
            onTap: () => onChanged(value),
            behavior: HitTestBehavior.opaque,
            child: Container(
              alignment: Alignment.center,
              padding: const EdgeInsets.symmetric(horizontal: NoboSpace.base),
              decoration: BoxDecoration(
                color: active ? c.surface : Colors.transparent,
                borderRadius: NoboRadius.rPill,
                border: Border.all(
                  color: active ? c.border : Colors.transparent,
                ),
                boxShadow: active ? NoboElevation.low : null,
              ),
              child: Text(
                value.label,
                style: NoboType.label.copyWith(
                  fontSize: 13,
                  color: active ? c.primary : c.inkSecondary,
                  fontWeight: active ? FontWeight.w700 : FontWeight.w500,
                ),
              ),
            ),
          );
        },
      ),
    );
  }
}

class _DateButton extends StatelessWidget {
  const _DateButton({
    required this.label,
    required this.active,
    required this.onTap,
  });

  final String label;
  final bool active;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return PwaCard(
      radius: NoboRadius.lg,
      padding: const EdgeInsets.symmetric(
        horizontal: NoboSpace.base,
        vertical: 11,
      ),
      color: active ? c.primary : null,
      border: !active,
      onTap: onTap,
      child: Row(
        children: <Widget>[
          Icon(
            Icons.calendar_today_outlined,
            size: 15,
            color: active ? c.onPrimary : c.inkSecondary,
          ),
          const SizedBox(width: NoboSpace.sm),
          Expanded(
            child: Text(
              label,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: NoboType.label.copyWith(
                color: active ? c.onPrimary : c.ink,
                fontSize: 13,
              ),
            ),
          ),
        ],
      ),
    );
  }
}

// ---------------------------------------------------------------------------
// TAB 1 — Analytics Dashboard
// ---------------------------------------------------------------------------

class _DashboardTab extends StatelessWidget {
  const _DashboardTab({
    required this.leads,
    required this.window,
    required this.onOpenLeads,
  });

  final List<_Lead> leads;
  final _Window window;
  final _OpenLeads onOpenLeads;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final List<_Lead> dnp = <_Lead>[
      for (final _Lead l in leads)
        if (l.dnp > 0) l,
    ];
    final List<_Lead> expert = <_Lead>[
      for (final _Lead l in leads)
        if (l.wantsExpert) l,
    ];
    final List<_Lead> reopened = <_Lead>[
      for (final _Lead l in leads)
        if (l.reopened) l,
    ];
    final List<_Lead> followUp = <_Lead>[
      for (final _Lead l in leads)
        if (l.nextAction != null) l,
    ];
    final List<_Lead> duplicates = _duplicateLeads(leads);
    final List<_Lead> unassigned = <_Lead>[
      for (final _Lead l in leads)
        if (l.assigneeId == null) l,
    ];
    final List<_Lead> fresh = _inCategory(leads, _LeadCategory.fresh);
    final List<_Lead> ongoing = _inCategory(leads, _LeadCategory.ongoing);
    final List<_Lead> notInterested = _inCategory(
      leads,
      _LeadCategory.notInterested,
    );

    final List<Widget> tiles = <Widget>[
      PwaStatTile(
        label: 'Total Leads',
        value: '${leads.length}',
        tint: c.ink,
        icon: Icons.groups_outlined,
        onTap: () => onOpenLeads(
          'Total Leads',
          'All ${leads.length} active leads (${window.label})',
          leads,
        ),
      ),
      PwaStatTile(
        label: 'Connect Expert',
        value: '${expert.length}',
        tint: c.positive,
        icon: Icons.auto_awesome_outlined,
        badge: _HotBadge(tint: c.positive),
        onTap: () => onOpenLeads(
          'Connect with Expert Requests',
          'High-intent leads that asked to speak to an expert',
          expert,
        ),
      ),
      PwaStatTile(
        label: 'Reopened (⏰³)',
        value: '${reopened.length}',
        tint: NoboBrand.rose500,
        icon: Icons.history_rounded,
        onTap: () => onOpenLeads(
          'Reopened Leads',
          'Leads whose notes record a reopen',
          reopened,
        ),
      ),
      PwaStatTile(
        label: 'Follow-up',
        value: '${followUp.length}',
        tint: c.caution,
        icon: Icons.sync_rounded,
        onTap: () => onOpenLeads(
          'Follow-up Scheduled',
          'Leads with a next action date',
          followUp,
        ),
      ),
      PwaStatTile(
        label: 'Duplicate',
        value: '${duplicates.length}',
        tint: NoboBrand.purple500,
        icon: Icons.error_outline_rounded,
        onTap: () => onOpenLeads(
          'Duplicate Contacts',
          'Leads sharing a phone number',
          duplicates,
        ),
      ),
      PwaStatTile(
        label: 'Unassigned',
        value: '${unassigned.length}',
        tint: c.ink,
        icon: Icons.person_outline_rounded,
        onTap: () => onOpenLeads(
          'Unassigned Leads',
          'Leads waiting for a sales rep',
          unassigned,
        ),
      ),
      PwaStatTile(
        label: 'DNP Count',
        value: '${dnp.length}',
        tint: c.danger,
        icon: Icons.phone_disabled_rounded,
        onTap: () => onOpenLeads(
          'DNP / Didn’t Pick',
          'Leads with a DNP attempt in the selected duration',
          dnp,
        ),
      ),
    ];

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        for (int i = 0; i < tiles.length; i += 2) ...<Widget>[
          // `CrossAxisAlignment.stretch` needs a bounded height, and a Column
          // inside a scroll view gives none — without the IntrinsicHeight the
          // Row is handed infinite constraints and the render tree asserts.
          // IntrinsicHeight lets a pair of tiles share the taller one's height,
          // which is what the web app's grid does.
          IntrinsicHeight(
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: <Widget>[
                Expanded(child: tiles[i]),
                const SizedBox(width: NoboSpace.md),
                Expanded(
                  child: i + 1 < tiles.length
                      ? tiles[i + 1]
                      : const SizedBox.shrink(),
                ),
              ],
            ),
          ),
          if (i + 2 < tiles.length) const SizedBox(height: NoboSpace.md),
        ],
        const SizedBox(height: NoboSpace.lg),
        _StageDistributionCard(
          leads: leads,
          fresh: fresh,
          ongoing: ongoing,
          notInterested: notInterested,
          onOpenLeads: onOpenLeads,
        ),
        const SizedBox(height: NoboSpace.lg),
        _InflowCard(leads: leads, onOpenLeads: onOpenLeads),
      ],
    );
  }
}

/// Pipeline Stage Distribution — the summary pills plus one row per stage.
class _StageDistributionCard extends StatelessWidget {
  const _StageDistributionCard({
    required this.leads,
    required this.fresh,
    required this.ongoing,
    required this.notInterested,
    required this.onOpenLeads,
  });

  final List<_Lead> leads;
  final List<_Lead> fresh;
  final List<_Lead> ongoing;
  final List<_Lead> notInterested;
  final _OpenLeads onOpenLeads;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final List<_StageCount> stages = _stageCounts(leads);

    return PwaCard(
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
                      'Pipeline Stage Distribution',
                      style: NoboType.subtitle.copyWith(color: c.ink),
                    ),
                    const SizedBox(height: 2),
                    Text(
                      'Tap any stage or bucket to filter & inspect leads',
                      style: NoboType.caption.copyWith(color: c.inkSecondary),
                    ),
                  ],
                ),
              ),
              const NoboPill(
                label: 'Interactive',
                tone: NoboPillTone.brand,
                dense: true,
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.md),
          Row(
            children: <Widget>[
              Expanded(
                child: _BucketTile(
                  label: 'Fresh Leads',
                  count: fresh.length,
                  tint: c.primary,
                  onTap: () => onOpenLeads(
                    'Fresh Leads',
                    'Fresh & new incoming leads (${fresh.length})',
                    fresh,
                  ),
                ),
              ),
              const SizedBox(width: NoboSpace.sm),
              Expanded(
                child: _BucketTile(
                  label: 'Ongoing',
                  count: ongoing.length,
                  tint: c.info,
                  onTap: () => onOpenLeads(
                    'Ongoing Leads',
                    'Active ongoing pipeline leads (${ongoing.length})',
                    ongoing,
                  ),
                ),
              ),
              const SizedBox(width: NoboSpace.sm),
              Expanded(
                child: _BucketTile(
                  label: 'Not Interested',
                  count: notInterested.length,
                  tint: c.danger,
                  onTap: () => onOpenLeads(
                    'Not Interested',
                    'Lost / inactive / dealer leads (${notInterested.length})',
                    notInterested,
                  ),
                ),
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.md),
          for (final _StageCount stage in stages) ...<Widget>[
            PwaCard(
              radius: NoboRadius.md,
              color: c.surfaceSunken,
              border: false,
              padding: const EdgeInsets.symmetric(
                horizontal: NoboSpace.md,
                vertical: 10,
              ),
              onTap: () => onOpenLeads(
                stage.name,
                '${stage.leads.length} leads in stage: ${stage.name}',
                stage.leads,
              ),
              child: Row(
                children: <Widget>[
                  Container(
                    width: 9,
                    height: 9,
                    decoration: BoxDecoration(
                      color: _categoryTint(context, stage.category),
                      shape: BoxShape.circle,
                    ),
                  ),
                  const SizedBox(width: NoboSpace.sm),
                  Expanded(
                    child: Text(
                      stage.name,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: NoboType.label.copyWith(color: c.ink),
                    ),
                  ),
                  Text(
                    stage.category.label.toUpperCase(),
                    style: NoboType.micro.copyWith(
                      color: c.inkTertiary,
                      fontSize: 9,
                      letterSpacing: 0.4,
                    ),
                  ),
                  const SizedBox(width: NoboSpace.sm),
                  Text(
                    '${stage.leads.length}',
                    style: NoboType.numeric(
                      NoboType.label.copyWith(color: c.ink),
                    ),
                  ),
                ],
              ),
            ),
            const SizedBox(height: 6),
          ],
        ],
      ),
    );
  }
}

class _BucketTile extends StatelessWidget {
  const _BucketTile({
    required this.label,
    required this.count,
    required this.tint,
    required this.onTap,
  });

  final String label;
  final int count;
  final Color tint;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return PwaCard(
      radius: NoboRadius.md,
      color: tint.withValues(alpha: 0.07),
      border: false,
      padding: const EdgeInsets.symmetric(
        horizontal: NoboSpace.md,
        vertical: 10,
      ),
      onTap: onTap,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Text(
            label.toUpperCase(),
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: NoboType.micro.copyWith(
              color: tint,
              fontSize: 9,
              letterSpacing: 0.4,
            ),
          ),
          const SizedBox(height: 2),
          Text(
            '$count',
            style: NoboType.numeric(
              NoboType.subtitle.copyWith(color: c.ink, fontSize: 18),
            ),
          ),
        ],
      ),
    );
  }
}

/// Fresh & Ongoing Inflow — the three inflow tiles.
class _InflowCard extends StatelessWidget {
  const _InflowCard({required this.leads, required this.onOpenLeads});

  final List<_Lead> leads;
  final _OpenLeads onOpenLeads;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final List<_Lead> fresh = _inCategory(leads, _LeadCategory.fresh);
    final List<_Lead> ongoing = _inCategory(leads, _LeadCategory.ongoing);
    final List<_Lead> recent = <_Lead>[
      for (final _Lead l in leads)
        if (l.createdAt != null &&
            DateTime.now().difference(l.createdAt!).inHours <= 24)
          l,
    ];

    return PwaCard(
      padding: const EdgeInsets.all(NoboSpace.base),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Expanded(
                child: Text(
                  'Fresh & Ongoing Inflow',
                  style: NoboType.subtitle.copyWith(color: c.ink),
                ),
              ),
              const NoboPill(
                label: 'Interactive',
                tone: NoboPillTone.positive,
                dense: true,
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.md),
          Row(
            children: <Widget>[
              Expanded(
                child: _InflowTile(
                  label: 'Fresh Leads',
                  count: fresh.length,
                  tint: c.positive,
                  onTap: () => onOpenLeads(
                    'Fresh Leads (New)',
                    'Untouched fresh incoming leads (${fresh.length})',
                    fresh,
                  ),
                ),
              ),
              const SizedBox(width: NoboSpace.md),
              Expanded(
                child: _InflowTile(
                  label: 'Ongoing Leads',
                  count: ongoing.length,
                  tint: c.info,
                  onTap: () => onOpenLeads(
                    'Ongoing Leads',
                    'Active leads in ongoing stages (${ongoing.length})',
                    ongoing,
                  ),
                ),
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.md),
          _InflowTile(
            label: 'Created ≤ 1 Day',
            count: recent.length,
            tint: c.caution,
            wide: true,
            onTap: () => onOpenLeads(
              'Recent Leads (≤ 1 Day)',
              'Leads created within the last 24 hours',
              recent,
            ),
          ),
        ],
      ),
    );
  }
}

class _InflowTile extends StatelessWidget {
  const _InflowTile({
    required this.label,
    required this.count,
    required this.tint,
    required this.onTap,
    this.wide = false,
  });

  final String label;
  final int count;
  final Color tint;
  final VoidCallback onTap;
  final bool wide;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return PwaCard(
      radius: NoboRadius.md,
      border: false,
      color: tint.withValues(alpha: 0.07),
      padding: const EdgeInsets.all(NoboSpace.md),
      onTap: onTap,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Expanded(
                child: Text(
                  label.toUpperCase(),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: NoboType.micro.copyWith(
                    color: tint,
                    fontSize: 9,
                    letterSpacing: 0.4,
                  ),
                ),
              ),
              if (wide)
                Text(
                  'Click to view →',
                  style: NoboType.caption.copyWith(
                    color: tint,
                    fontSize: 10.5,
                    fontWeight: FontWeight.w600,
                  ),
                ),
            ],
          ),
          const SizedBox(height: 2),
          Text(
            '$count',
            style: NoboType.numeric(
              NoboType.headline.copyWith(color: c.ink, fontSize: 22),
            ),
          ),
          if (!wide) ...<Widget>[
            const SizedBox(height: 4),
            Text(
              'Click to view →',
              style: NoboType.caption.copyWith(
                color: tint,
                fontSize: 10.5,
                fontWeight: FontWeight.w600,
              ),
            ),
          ],
        ],
      ),
    );
  }
}

class _HotBadge extends StatelessWidget {
  const _HotBadge({required this.tint});

  final Color tint;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 3),
      decoration: BoxDecoration(
        color: tint.withValues(alpha: 0.12),
        borderRadius: NoboRadius.rPill,
      ),
      child: Text(
        'HOT',
        style: NoboType.micro.copyWith(
          color: tint,
          fontSize: 9,
          letterSpacing: 0.4,
        ),
      ),
    );
  }
}

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------

/// Skeletons matching the real tile geometry, so the grid does not jump.
class _AnalyticsSkeleton extends StatelessWidget {
  const _AnalyticsSkeleton();

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        for (int row = 0; row < 3; row++) ...<Widget>[
          Row(
            children: <Widget>[
              for (int col = 0; col < 2; col++) ...<Widget>[
                const Expanded(
                  child: PwaCard(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: <Widget>[
                        NoboSkeleton(width: 70, height: 9),
                        SizedBox(height: NoboSpace.md),
                        NoboSkeleton(width: 46, height: 22),
                        SizedBox(height: NoboSpace.md),
                        NoboSkeleton(width: 96, height: 9),
                      ],
                    ),
                  ),
                ),
                if (col == 0) const SizedBox(width: NoboSpace.md),
              ],
            ],
          ),
          const SizedBox(height: NoboSpace.md),
        ],
        const SizedBox(height: NoboSpace.sm),
        Text(
          'Loading interactive metrics…',
          style: NoboType.caption.copyWith(color: c.inkTertiary),
        ),
      ],
    );
  }
}

// ---------------------------------------------------------------------------
// Shared plumbing: route helper, callbacks and models
// ---------------------------------------------------------------------------

/// Opens the drill-down list behind a tile, a matrix cell or a board row.
typedef _OpenLeads =
    void Function(String title, String subtitle, List<_Lead> leads);

/// The web app pushes lead drill-downs into a modal drawer; on a phone the
/// equivalent is a pushed screen, which is what [NoboPlatform] gives us.
Route<void> _noboRoute(Widget child) {
  if (NoboPlatform.isIOS) {
    return CupertinoPageRoute<void>(builder: (BuildContext _) => child);
  }
  return MaterialPageRoute<void>(builder: (BuildContext _) => child);
}

/// The five sub-tabs, in the web app's order and wording.
enum _AnalyticsTab {
  analytics('Analytics Dashboard', Icons.bar_chart_rounded),
  actionManager('Action Manager', Icons.check_box_outlined),
  actionReport('Action Report', Icons.description_outlined),
  leadManager('Lead Mgr', Icons.groups_outlined),
  leaderboard('Leaderboard', Icons.emoji_events_rounded);

  const _AnalyticsTab(this.label, this.icon);

  final String label;
  final IconData icon;
}

/// The duration row. Labels and semantics are the web page's own.
enum _Duration {
  today('Today'),
  sevenDays('7 Days'),
  thirtyDays('30 Days'),
  thisMonth('This Month'),
  lastMonth('Last Month'),
  all('All Time');

  const _Duration(this.label);

  final String label;
}

/// A calendar window, resolved once per build.
///
/// The web app resolves cutoffs in the profile's timezone through `Intl`. The
/// phone compares local calendar days, which is the same answer for the user
/// holding it — and `startIso`/`endIso` are what the `lead_history` query is
/// scoped by.
@immutable
class _Window {
  const _Window({
    required this.start,
    required this.end,
    required this.label,
    this.customLabel,
  });

  /// First instant included, or `null` for "all time".
  final DateTime? start;

  /// Last instant included, or `null` for "all time".
  final DateTime? end;

  /// The word the boards print: "All Time", "7 Days", "07 Feb 2026 → …".
  final String label;

  /// The label shown on the Custom Date button while a custom window is active.
  final String? customLabel;

  bool get isCustom => customLabel != null;

  bool get isFiltered => start != null || end != null;

  String get key => '${start?.toIso8601String() ?? ''}/'
      '${end?.toIso8601String() ?? ''}';

  String? get startIso => start?.toUtc().toIso8601String();

  String? get endIso => end?.toUtc().toIso8601String();

  bool contains(DateTime? value) {
    if (!isFiltered) return true;
    if (value == null) return false;
    if (start != null && value.isBefore(start!)) return false;
    if (end != null && value.isAfter(end!)) return false;
    return true;
  }

  /// True when any of [values] lands inside the window — the web app's
  /// "Activity In" rule, which matches a lead on any of its dates.
  bool containsAny(Iterable<DateTime?> values) {
    if (!isFiltered) return true;
    for (final DateTime? value in values) {
      if (value == null) continue;
      if (contains(value)) return true;
    }
    return false;
  }

  static _Window resolve({
    required _Duration duration,
    required DateTime? singleDate,
    required DateTime? startDate,
    required DateTime? endDate,
  }) {
    final DateTime now = DateTime.now();
    final DateTime today = DateTime(now.year, now.month, now.day);

    if (singleDate != null) {
      final DateTime day = DateTime(
        singleDate.year,
        singleDate.month,
        singleDate.day,
      );
      return _Window(
        start: day,
        end: DateTime(day.year, day.month, day.day, 23, 59, 59, 999),
        label: _isoDay(day),
        customLabel: 'Date: ${_isoDay(day)}',
      );
    }
    if (startDate != null && endDate != null) {
      final DateTime from = DateTime(
        startDate.year,
        startDate.month,
        startDate.day,
      );
      final DateTime to = DateTime(endDate.year, endDate.month, endDate.day,
          23, 59, 59, 999);
      return _Window(
        start: from,
        end: to,
        label: '${_isoDay(from)} → ${_isoDay(to)}',
        customLabel: '${_isoDay(from)} → ${_isoDay(to)}',
      );
    }

    return switch (duration) {
      _Duration.today => _Window(
        start: today,
        end: DateTime(today.year, today.month, today.day, 23, 59, 59, 999),
        label: 'Today',
      ),
      _Duration.sevenDays => _Window(
        start: today.subtract(const Duration(days: 6)),
        end: DateTime(today.year, today.month, today.day, 23, 59, 59, 999),
        label: '7 Days',
      ),
      _Duration.thirtyDays => _Window(
        start: today.subtract(const Duration(days: 29)),
        end: DateTime(today.year, today.month, today.day, 23, 59, 59, 999),
        label: '30 Days',
      ),
      _Duration.thisMonth => _Window(
        start: DateTime(today.year, today.month, 1),
        end: DateTime(today.year, today.month, today.day, 23, 59, 59, 999),
        label: 'This Month',
      ),
      _Duration.lastMonth => _Window(
        start: DateTime(today.year, today.month - 1, 1),
        end: DateTime(today.year, today.month, 0, 23, 59, 59, 999),
        label: 'Last Month',
      ),
      _Duration.all => const _Window(
        start: null,
        end: null,
        label: 'All Time',
      ),
    };
  }
}

String _isoDay(DateTime d) =>
    '${d.year.toString().padLeft(4, '0')}-'
    '${d.month.toString().padLeft(2, '0')}-'
    '${d.day.toString().padLeft(2, '0')}';

/// One sales rep — the web page's `allSalesReps` entry.
@immutable
class _Rep {
  const _Rep({required this.id, required this.name, required this.role});

  final String id;
  final String name;
  final String role;
}

/// Who is in the workspace, and which lead belongs to whom.
@immutable
class _Roster {
  const _Roster({
    required this.reps,
    required this.assigneeByLeadId,
    required this.singleSeat,
  });

  static const String soleOwnerId = 'demo-user';

  final List<_Rep> reps;
  final Map<String, String> assigneeByLeadId;

  /// A workspace with one person owns every lead that has no assignee recorded,
  /// which is exactly how the web app's `isLeadAssignedToRep` resolves a
  /// single-seat tenant.
  final bool singleSeat;

  String? assigneeFor(String leadId) {
    final String? assigned = assigneeByLeadId[leadId];
    if (assigned != null && assigned.isNotEmpty) return assigned;
    if (singleSeat && reps.isNotEmpty) return reps.first.id;
    return null;
  }

  static const _Roster empty = _Roster(
    reps: <_Rep>[],
    assigneeByLeadId: <String, String>{},
    singleSeat: true,
  );

  factory _Roster.single({
    required String id,
    required String name,
    required String role,
  }) {
    return _Roster(
      reps: <_Rep>[_Rep(id: id, name: name, role: role)],
      assigneeByLeadId: const <String, String>{},
      singleSeat: true,
    );
  }
}

List<_Rep> _rosterFromTeamRows(List<Map<String, dynamic>> rows) {
  final List<_Rep> reps = <_Rep>[];
  for (final Map<String, dynamic> row in rows) {
    final String id = '${row['id'] ?? ''}';
    if (id.isEmpty) continue;
    final String name = _firstNonEmpty(<Object?>[
      row['business_name'],
      row['full_name'],
      row['email'],
    ], 'Sales Rep');
    reps.add(
      _Rep(
        id: id,
        name: name,
        role: '${row['role'] ?? 'agent'}',
      ),
    );
  }
  reps.sort(
    (_Rep a, _Rep b) => a.name.toLowerCase().compareTo(b.name.toLowerCase()),
  );
  return reps;
}

/// The owner is always a row on the web page when the workspace has no team
/// route at all, so a deployment without `/api/team` still charts something.
List<_Rep> _ensureOwnerRow(List<_Rep> reps, NoboProfile? me) {
  if (me == null) return reps;
  for (final _Rep rep in reps) {
    if (rep.id == me.id) return reps;
  }
  return <_Rep>[
    ...reps,
    _Rep(id: me.id, name: me.displayName, role: me.role),
  ];
}

String _firstNonEmpty(List<Object?> values, String fallback) {
  for (final Object? value in values) {
    if (value is String && value.trim().isNotEmpty) return value.trim();
  }
  return fallback;
}

/// One lead as Analytics reads it.
@immutable
class _Lead {
  const _Lead({required this.seed, required this.assigneeId});

  final LeadSeed seed;
  final String? assigneeId;

  String get id => seed.id;

  String get name => seed.name.isEmpty ? 'Unknown prospect' : seed.name;

  String? get phone => seed.phone;

  String get rawStage => seed.stage.trim();

  String get stage => rawStage.isEmpty ? 'New Lead' : rawStage;

  String get stageLower => stage.toLowerCase();

  DateTime? get createdAt => seed.createdAt;

  DateTime? get nextAction => seed.nextFollowup;

  int get dnp => seed.dnp;

  String? get notes => seed.notes;

  String? get source =>
      (seed.source?.trim().isNotEmpty ?? false) ? seed.source!.trim() : null;

  String? get lastCallStatus =>
      (seed.lastCallStatus?.trim().isNotEmpty ?? false)
      ? seed.lastCallStatus!.trim()
      : null;

  String? get projectId => seed.projectId;

  /// The web app's win rule: either stage field matching a win hint.
  bool get isWon => _wonHints.any(stageLower.contains);

  _LeadCategory get category => _categorize(this);

  /// "High-intent" is a note/source signal on the web too — there is no column
  /// for it — so the same text match is applied to the fields the phone has.
  bool get wantsExpert {
    final String haystack = '${notes ?? ''} ${source ?? ''}'.toLowerCase();
    return haystack.contains('connect with expert') ||
        haystack.contains('connect_expert') ||
        haystack.contains('talk to expert') ||
        haystack.contains('talk to an expert') ||
        haystack.contains('call with expert') ||
        haystack.contains('talk_expert');
  }

  /// `reopened_count` lives in `custom_fields`, which this projection does not
  /// carry, so the reopen marker the CRM writes into the notes is the signal.
  bool get reopened {
    final String haystack = (notes ?? '').toLowerCase();
    return haystack.contains('reopen') || haystack.contains('🔄');
  }

  bool get lastStatusDnp {
    final String? status = lastCallStatus?.toUpperCase();
    return (status?.contains('DNP') ?? false) || dnp > 0;
  }

  bool get isVisited => stageLower.contains('visit done') ||
      stageLower.contains('revisit done');

  /// The latest remark the CRM keeps on the lead, trimmed for a row.
  String? get lastRemark {
    final String? raw = notes;
    if (raw == null || raw.trim().isEmpty) return null;
    return raw.trim().replaceAll(RegExp(r'\s+'), ' ');
  }

  /// The lead score, over the signals this projection carries.
  ///
  /// `calculateLeadScore` awards 40 points for answered qualifying questions,
  /// 30 for a booked appointment, 15 for a "talk to an expert" click and 15 for
  /// viewing a property. The clicks live in `custom_fields` (not available
  /// here); the appointment shows in the stage and the property shows in
  /// `project_id`, so those two are scored and the rest is honestly zero.
  int get leadScore {
    final int propertyType =
        (projectId?.trim().isNotEmpty ?? false) ? 1 : 0;
    final int answered = propertyType;
    final bool allAnswered = answered >= 3;
    final int questionScore = allAnswered
        ? 40
        : ((answered / 3) * 40).round();
    final bool booked = _appointmentStages.contains(stageLower) || isWon;
    return questionScore + (booked ? 30 : 0);
  }

  /// The next action type. The web reads `custom_fields.next_action_type`; with
  /// no such field the CRM's own writer and the web page both default to Call.
  _NextActionType get nextActionKind => _NextActionType.call;

  /// `pending` / `schedule` / `today`, the Action Manager's three buckets.
  ///
  /// The web app withholds an action from `pending` when a follow-up was already
  /// logged on or after the scheduled day. That needs `custom_fields.last_followup_at`,
  /// so the phone uses the date alone — a scheduled day in the past is pending.
  _ActionBucket get actionBucket {
    final DateTime? next = nextAction;
    if (next == null) return _ActionBucket.none;
    final DateTime now = DateTime.now();
    final DateTime today = DateTime(now.year, now.month, now.day);
    final DateTime day = DateTime(next.year, next.month, next.day);
    if (day.isAtSameMomentAs(today)) return _ActionBucket.today;
    if (day.isAfter(today)) return _ActionBucket.schedule;
    return _ActionBucket.pending;
  }

  bool get isClosedForActions =>
      category == _LeadCategory.notInterested ||
      category == _LeadCategory.trash ||
      isWon ||
      stageLower == 'closed';
}

/// One `leads` row, read for its assignee only.
@immutable
class NoboLeadRow {
  const NoboLeadRow({required this.id, required this.assigneeId});

  final String id;
  final String? assigneeId;
}

/// The web app's `categorizeLeadStage` buckets.
enum _LeadCategory {
  fresh('fresh'),
  ongoing('ongoing'),
  notInterested('not_interested'),
  trash('trash');

  const _LeadCategory(this.label);

  final String label;
}

enum _ActionBucket { none, pending, schedule, today }

const Set<String> _wonHints = <String>{
  'won',
  'token',
  'deal /',
  'deal/',
  'closed',
  'booking deposit',
  'delivered',
};

const Set<String> _appointmentStages = <String>{
  'appointment booked',
  'visit planned',
  'visit done',
  'revisit done',
  'deal/token',
  'negotiation',
};

const Set<String> _freshStages = <String>{
  'new',
  'new lead',
  'new inquiry',
  'unprocessed',
  'uncontacted',
  'fresh',
  'new_lead',
};

const List<String> _notInterestedHints = <String>[
  'lost',
  'lost/ni',
  'not interested',
  'not_interested',
  'junk',
  'unqualified',
  'disqualified',
  'dealer',
  'broker',
  'postponed',
  'already purchased',
  'different requirement',
  'wrong number',
  'fake',
  'unresponsive',
];

const List<String> _canonicalStageOrder = <String>[
  'new lead',
  'new',
  'contacted',
  'requirement taken',
  'qualified',
  'appointment booked',
  'visit planned',
  'visit done',
  'revisit done',
  'meeting scheduled',
  'meeting done',
  'negotiation',
  'deal/token',
  'deal won',
  'follow up later',
  'lost/ni',
  'lost / disqualified',
  'unresponsive',
  'never picked',
];

_LeadCategory _categorize(_Lead lead) {
  final String raw = lead.stageLower;
  if (raw == 'trash' || raw == 'deleted' || raw == 'archived') {
    return _LeadCategory.trash;
  }
  if (raw.isEmpty || _freshStages.contains(raw)) {
    return lead.nextAction != null ? _LeadCategory.ongoing : _LeadCategory.fresh;
  }
  for (final String hint in _notInterestedHints) {
    if (raw.contains(hint)) return _LeadCategory.notInterested;
  }
  return _LeadCategory.ongoing;
}

List<_Lead> _inCategory(List<_Lead> leads, _LeadCategory category) => <_Lead>[
  for (final _Lead l in leads)
    if (l.category == category) l,
];

Color _categoryTint(BuildContext context, _LeadCategory category) {
  final NoboColors c = context.nobo;
  return switch (category) {
    _LeadCategory.fresh => c.primary,
    _LeadCategory.notInterested => c.danger,
    _LeadCategory.trash => c.inkTertiary,
    _LeadCategory.ongoing => c.accent,
  };
}

/// One row of the stage distribution board.
@immutable
class _StageCount {
  const _StageCount({
    required this.name,
    required this.category,
    required this.leads,
  });

  final String name;
  final _LeadCategory category;
  final List<_Lead> leads;
}

List<_StageCount> _stageCounts(List<_Lead> leads) {
  final Map<String, List<_Lead>> buckets = <String, List<_Lead>>{};
  for (final _Lead lead in leads) {
    final String key = lead.stage;
    buckets.putIfAbsent(key, () => <_Lead>[]).add(lead);
  }
  final List<String> names = buckets.keys.toList(growable: false)
    ..sort((String a, String b) {
      final int ai = _canonicalStageOrder.indexOf(a.toLowerCase());
      final int bi = _canonicalStageOrder.indexOf(b.toLowerCase());
      if (ai >= 0 && bi >= 0) return ai.compareTo(bi);
      if (ai >= 0) return -1;
      if (bi >= 0) return 1;
      return a.toLowerCase().compareTo(b.toLowerCase());
    });
  return <_StageCount>[
    for (final String name in names)
      _StageCount(
        name: name,
        category: _categorize(buckets[name]!.first),
        leads: buckets[name]!,
      ),
  ];
}

/// Leads sharing a phone number, the web app's "Duplicate" tile.
List<_Lead> _duplicateLeads(List<_Lead> leads) {
  final Map<String, List<_Lead>> byPhone = <String, List<_Lead>>{};
  for (final _Lead lead in leads) {
    final String digits =
        (lead.phone ?? '').replaceAll(RegExp(r'[^0-9]'), '');
    final String tail = digits.length > 10
        ? digits.substring(digits.length - 10)
        : digits;
    if (tail.length < 7) continue;
    byPhone.putIfAbsent(tail, () => <_Lead>[]).add(lead);
  }
  return <_Lead>[
    for (final List<_Lead> group in byPhone.values)
      if (group.length > 1) ...group,
  ];
}

/// Applies the rep filter and then the date window — the web app's
/// `filteredLeads`, in the same order.
List<_Lead> _filterLeads(
  List<_Lead> leads, {
  required _Window window,
  required String? agentId,
}) {
  Iterable<_Lead> list = leads;
  if (agentId != null) {
    list = list.where((_Lead l) => l.assigneeId == agentId);
  }
  if (window.isFiltered) {
    // "Activity In": created, or its scheduled action, or a recorded call.
    list = list.where(
      (_Lead l) => window.containsAny(<DateTime?>[
        l.createdAt,
        l.nextAction,
      ]),
    );
  }
  return list.toList(growable: false);
}

// ---------------------------------------------------------------------------
// Custom date / range sheet
// ---------------------------------------------------------------------------

/// What the custom-date sheet hands back.
@immutable
class _DateSelection {
  const _DateSelection({this.single, this.start, this.end});

  final DateTime? single;
  final DateTime? start;
  final DateTime? end;
}

/// The web app's date popover: a Single Date / Date Range switch, the pickers,
/// "Clear Filter" and "Apply Filter".
class _CustomDateSheet extends StatefulWidget {
  const _CustomDateSheet({this.single, this.start, this.end});

  final DateTime? single;
  final DateTime? start;
  final DateTime? end;

  @override
  State<_CustomDateSheet> createState() => _CustomDateSheetState();
}

class _CustomDateSheetState extends State<_CustomDateSheet> {
  late DateTime? _single = widget.single;
  late DateTime? _start = widget.start;
  late DateTime? _end = widget.end;
  late bool _rangeMode = widget.start != null && widget.end != null;

  Future<DateTime?> _pick(DateTime? current) => _pickCalendarDay(
    context,
    current,
  );

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final bool hasSelection = _single != null || (_start != null && _end != null);

    return Column(
      mainAxisSize: MainAxisSize.min,
      children: <Widget>[
        NoboSheetHeader(
          title: 'Filter by Date',
          subtitle: _rangeMode
              ? 'Every board on this page follows this window.'
              : 'One day, or a range — the boards follow it.',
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
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              NoboSegmented<int>(
                segments: const <({int value, String label})>[
                  (value: 0, label: 'Single Date'),
                  (value: 1, label: 'Date Range'),
                ],
                selected: _rangeMode ? 1 : 0,
                onChanged: (int next) {
                  setState(() {
                    _rangeMode = next == 1;
                    if (_rangeMode) {
                      _single = null;
                    } else {
                      _start = null;
                      _end = null;
                    }
                  });
                },
              ),
              const SizedBox(height: NoboSpace.base),
              if (!_rangeMode)
                _DateField(
                  label: 'Select specific date',
                  value: _single,
                  onTap: () async {
                    final DateTime? picked = await _pick(_single);
                    if (picked == null) return;
                    setState(() => _single = picked);
                  },
                )
              else ...<Widget>[
                _DateField(
                  label: 'Start date',
                  value: _start,
                  onTap: () async {
                    final DateTime? picked = await _pick(_start);
                    if (picked == null) return;
                    setState(() => _start = picked);
                  },
                ),
                const SizedBox(height: NoboSpace.sm),
                _DateField(
                  label: 'End date',
                  value: _end,
                  onTap: () async {
                    final DateTime? picked = await _pick(_end);
                    if (picked == null) return;
                    setState(() => _end = picked);
                  },
                ),
              ],
              const SizedBox(height: NoboSpace.lg),
              Row(
                children: <Widget>[
                  Expanded(
                    child: NoboButton(
                      label: 'Clear filter',
                      variant: NoboButtonVariant.ghost,
                      size: NoboButtonSize.small,
                      onPressed: () => Navigator.of(context).pop(
                        const _DateSelection(),
                      ),
                    ),
                  ),
                  const SizedBox(width: NoboSpace.sm),
                  Expanded(
                    child: NoboButton(
                      label: 'Apply filter',
                      size: NoboButtonSize.small,
                      onPressed: hasSelection
                          ? () => Navigator.of(context).pop(
                              _DateSelection(
                                single: _single,
                                start: _start,
                                end: _end,
                              ),
                            )
                          : null,
                    ),
                  ),
                ],
              ),
              const SizedBox(height: NoboSpace.sm),
              Text(
                '“Clear filter” returns the boards to the duration pill above.',
                style: NoboType.caption.copyWith(color: c.inkTertiary),
              ),
            ],
          ),
        ),
      ],
    );
  }
}

class _DateField extends StatelessWidget {
  const _DateField({
    required this.label,
    required this.value,
    required this.onTap,
  });

  final String label;
  final DateTime? value;
  final Future<void> Function() onTap;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return NoboCard(
      radius: NoboRadius.md,
      onTap: () => unawaited(onTap()),
      child: Row(
        children: <Widget>[
          Icon(Icons.calendar_today_outlined, size: 15, color: c.primary),
          const SizedBox(width: NoboSpace.sm),
          Expanded(
            child: Text(
              value == null ? label : _isoDay(value!),
              style: NoboType.bodyStrong.copyWith(
                color: value == null ? c.inkTertiary : c.ink,
                fontWeight: value == null ? FontWeight.w400 : FontWeight.w600,
              ),
            ),
          ),
        ],
      ),
    );
  }
}

// ---------------------------------------------------------------------------
// TAB 2 — Action Manager
// ---------------------------------------------------------------------------

/// The five action types the Action Manager matrix prints, in the web order.
enum _NextActionType {
  call('Call'),
  visit('Visit'),
  revisit('Revisit'),
  closing('Closing Meeting'),
  home('Home Meeting');

  const _NextActionType(this.label);

  final String label;
}

class _ActionManagerTab extends StatelessWidget {
  const _ActionManagerTab({
    required this.leads,
    required this.reps,
    required this.rosterLoading,
    required this.rosterError,
    required this.showPending,
    required this.showSchedule,
    required this.showToday,
    required this.repQuery,
    required this.agentId,
    required this.onAgentChanged,
    required this.onTogglePending,
    required this.onToggleSchedule,
    required this.onToggleToday,
    required this.onOpenLeads,
    required this.onRetryRoster,
    required this.onClearRepSearch,
  });

  final List<_Lead> leads;
  final List<_Rep> reps;
  final bool rosterLoading;
  final Object? rosterError;
  final bool showPending;
  final bool showSchedule;
  final bool showToday;
  final String repQuery;
  final String? agentId;
  final ValueChanged<String?> onAgentChanged;
  final ValueChanged<bool> onTogglePending;
  final ValueChanged<bool> onToggleSchedule;
  final ValueChanged<bool> onToggleToday;
  final _OpenLeads onOpenLeads;
  final VoidCallback onRetryRoster;
  final VoidCallback onClearRepSearch;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final String query = repQuery.trim().toLowerCase();
    final List<_Rep> rows = <_Rep>[
      for (final _Rep rep in reps)
        if ((agentId == null || rep.id == agentId) &&
            (query.isEmpty || rep.name.toLowerCase().contains(query)))
          rep,
    ];

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        PwaCard(
          padding: const EdgeInsets.all(NoboSpace.base),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              SearchableSelect<String>(
                label: 'User',
                hint: 'Me / All Team Members',
                value: agentId,
                options: <SelectOption<String>>[
                  for (final _Rep rep in reps)
                    SelectOption<String>(
                      value: rep.id,
                      label: rep.name,
                      subtitle: rep.role,
                    ),
                ],
                onChanged: onAgentChanged,
              ),
              const SizedBox(height: NoboSpace.md),
              Row(
                children: <Widget>[
                  _TogglePill(
                    label: 'Pending',
                    tint: c.caution,
                    active: showPending,
                    onTap: () => onTogglePending(!showPending),
                  ),
                  const SizedBox(width: NoboSpace.sm),
                  _TogglePill(
                    label: 'Schedule',
                    tint: NoboBrand.violet600,
                    active: showSchedule,
                    onTap: () => onToggleSchedule(!showSchedule),
                  ),
                  const SizedBox(width: NoboSpace.sm),
                  _TogglePill(
                    label: 'Today',
                    tint: c.positive,
                    active: showToday,
                    onTap: () => onToggleToday(!showToday),
                  ),
                ],
              ),
              const SizedBox(height: NoboSpace.sm),
              Text(
                'Each scheduled action shows as a Call: the phone’s lead '
                'projection carries no next-action type, so the Visit, '
                'Revisit and meeting rows stay empty.',
                style: NoboType.caption.copyWith(color: c.inkTertiary),
              ),
            ],
          ),
        ),
        const SizedBox(height: NoboSpace.base),
        if (rosterLoading)
          const _AnalyticsSkeleton()
        else if (rosterError != null)
          WebSectionError(
            error: rosterError!,
            title: 'The team could not be loaded',
            onRetry: onRetryRoster,
          )
        else if (rows.isEmpty)
          NoboEmptyState(
            title: repQuery.trim().isEmpty
                ? 'No sales rep in this workspace yet'
                : 'No sales rep matches “${repQuery.trim()}”',
            message: repQuery.trim().isEmpty
                ? 'The Action Manager shows one card per person in the '
                      'workspace. Add a teammate and their queue appears here.'
                : 'The Action Manager shows one card per person in the '
                      'workspace. Clear the search to see everyone again.',
            icon: Icons.person_search_rounded,
            actionLabel: repQuery.trim().isEmpty ? null : 'Show everyone',
            onAction: repQuery.trim().isEmpty ? null : onClearRepSearch,
            compact: true,
          )
        else
          for (final _Rep rep in rows) ...<Widget>[
            _RepActionCard(
              rep: rep,
              leads: <_Lead>[
                for (final _Lead lead in leads)
                  if (lead.assigneeId == rep.id) lead,
              ],
              showPending: showPending,
              showSchedule: showSchedule,
              showToday: showToday,
              onOpenLeads: onOpenLeads,
            ),
            const SizedBox(height: NoboSpace.base),
          ],
      ],
    );
  }
}

class _TogglePill extends StatelessWidget {
  const _TogglePill({
    required this.label,
    required this.tint,
    required this.active,
    required this.onTap,
  });

  final String label;
  final Color tint;
  final bool active;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Expanded(
      child: GestureDetector(
        onTap: onTap,
        behavior: HitTestBehavior.opaque,
        child: Container(
          padding: const EdgeInsets.symmetric(vertical: 9),
          alignment: Alignment.center,
          decoration: BoxDecoration(
            color: active ? tint.withValues(alpha: 0.12) : c.surfaceSunken,
            borderRadius: NoboRadius.rSm,
            border: Border.all(
              color: active ? tint.withValues(alpha: 0.45) : c.border,
            ),
          ),
          child: Row(
            mainAxisAlignment: MainAxisAlignment.center,
            children: <Widget>[
              Icon(
                active
                    ? Icons.check_box_rounded
                    : Icons.check_box_outline_blank_rounded,
                size: 14,
                color: active ? tint : c.inkTertiary,
              ),
              const SizedBox(width: 5),
              Text(
                label,
                style: NoboType.label.copyWith(
                  fontSize: 12,
                  color: active ? tint : c.inkSecondary,
                  fontWeight: active ? FontWeight.w700 : FontWeight.w500,
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// One rep's Action Manager card: Type × P/S/T, tap any number for the leads.
class _RepActionCard extends StatelessWidget {
  const _RepActionCard({
    required this.rep,
    required this.leads,
    required this.showPending,
    required this.showSchedule,
    required this.showToday,
    required this.onOpenLeads,
  });

  final _Rep rep;
  final List<_Lead> leads;
  final bool showPending;
  final bool showSchedule;
  final bool showToday;
  final _OpenLeads onOpenLeads;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;

    final Map<_NextActionType, Map<_ActionBucket, List<_Lead>>> buckets =
        <_NextActionType, Map<_ActionBucket, List<_Lead>>>{
          for (final _NextActionType type in _NextActionType.values)
            type: <_ActionBucket, List<_Lead>>{
              _ActionBucket.pending: <_Lead>[],
              _ActionBucket.schedule: <_Lead>[],
              _ActionBucket.today: <_Lead>[],
            },
        };

    for (final _Lead lead in leads) {
      if (lead.isClosedForActions) continue;
      final _ActionBucket bucket = lead.actionBucket;
      if (bucket == _ActionBucket.none) continue;
      buckets[lead.nextActionKind]![bucket]!.add(lead);
    }

    int count(_NextActionType type, _ActionBucket bucket) =>
        buckets[type]![bucket]!.length;

    int total(_ActionBucket bucket) {
      int sum = 0;
      for (final _NextActionType type in _NextActionType.values) {
        sum += count(type, bucket);
      }
      return sum;
    }

    List<_Lead> allOf(_ActionBucket bucket) => <_Lead>[
      for (final _NextActionType type in _NextActionType.values)
        ...buckets[type]![bucket]!,
    ];

    const List<_ActionBucket> shown = <_ActionBucket>[
      _ActionBucket.pending,
      _ActionBucket.schedule,
      _ActionBucket.today,
    ];

    return PwaCard(
      padding: const EdgeInsets.all(NoboSpace.base),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          const PwaLabel('Emp Name'),
          const SizedBox(height: 2),
          Text(rep.name, style: NoboType.subtitle.copyWith(color: c.ink)),
          const SizedBox(height: NoboSpace.sm),
          DecoratedBox(
            decoration: BoxDecoration(
              border: Border(top: BorderSide(color: c.hairline)),
            ),
            child: Column(
              children: <Widget>[
                Padding(
                  padding: const EdgeInsets.symmetric(vertical: 8),
                  child: Row(
                    children: <Widget>[
                      Expanded(
                        flex: 3,
                        child: Text(
                          'Type',
                          style: NoboType.micro.copyWith(
                            color: c.inkTertiary,
                            fontSize: 9.5,
                          ),
                        ),
                      ),
                      if (showPending)
                        _BucketHeader(label: 'P', tint: c.caution),
                      if (showSchedule)
                        const _BucketHeader(
                          label: 'S',
                          tint: NoboBrand.violet600,
                        ),
                      if (showToday)
                        _BucketHeader(label: 'T', tint: c.positive),
                    ],
                  ),
                ),
                for (final _NextActionType type in _NextActionType.values)
                  Padding(
                    padding: const EdgeInsets.symmetric(vertical: 6),
                    child: Row(
                      children: <Widget>[
                        Expanded(
                          flex: 3,
                          child: Text(
                            type.label,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: NoboType.label.copyWith(color: c.ink),
                          ),
                        ),
                        if (showPending)
                          _BucketCell(
                            count: count(type, _ActionBucket.pending),
                            tint: c.caution,
                            onTap: () => onOpenLeads(
                              '${rep.name} - Pending ${type.label}',
                              'Pending ${type.label} actions',
                              buckets[type]![_ActionBucket.pending]!,
                            ),
                          ),
                        if (showSchedule)
                          _BucketCell(
                            count: count(type, _ActionBucket.schedule),
                            tint: NoboBrand.violet600,
                            onTap: () => onOpenLeads(
                              '${rep.name} - Scheduled ${type.label}',
                              'Scheduled ${type.label} actions',
                              buckets[type]![_ActionBucket.schedule]!,
                            ),
                          ),
                        if (showToday)
                          _BucketCell(
                            count: count(type, _ActionBucket.today),
                            tint: c.positive,
                            onTap: () => onOpenLeads(
                              '${rep.name} - Today ${type.label}',
                              'Today’s ${type.label} actions',
                              buckets[type]![_ActionBucket.today]!,
                            ),
                          ),
                      ],
                    ),
                  ),
              ],
            ),
          ),
          const SizedBox(height: NoboSpace.md),
          PwaCard(
            radius: NoboRadius.md,
            color: c.surfaceSunken,
            border: false,
            padding: const EdgeInsets.symmetric(
              horizontal: NoboSpace.md,
              vertical: 12,
            ),
            child: Row(
              children: <Widget>[
                Expanded(
                  flex: 3,
                  child: Text(
                    'TOTAL',
                    style: NoboType.micro.copyWith(
                      color: c.ink,
                      fontSize: 9.5,
                    ),
                  ),
                ),
                if (showPending)
                  _BucketCell(
                    count: total(_ActionBucket.pending),
                    tint: c.caution,
                    bold: true,
                    onTap: () => onOpenLeads(
                      '${rep.name} - All Pending Actions',
                      'Total ${total(_ActionBucket.pending)} pending actions',
                      allOf(_ActionBucket.pending),
                    ),
                  ),
                if (showSchedule)
                  _BucketCell(
                    count: total(_ActionBucket.schedule),
                    tint: NoboBrand.violet600,
                    bold: true,
                    onTap: () => onOpenLeads(
                      '${rep.name} - All Scheduled Actions',
                      'Total ${total(_ActionBucket.schedule)} scheduled actions',
                      allOf(_ActionBucket.schedule),
                    ),
                  ),
                if (showToday)
                  _BucketCell(
                    count: total(_ActionBucket.today),
                    tint: c.positive,
                    bold: true,
                    onTap: () => onOpenLeads(
                      '${rep.name} - All Today Actions',
                      'Total ${total(_ActionBucket.today)} today actions',
                      allOf(_ActionBucket.today),
                    ),
                  ),
              ],
            ),
          ),
          if (shown.isNotEmpty && total(_ActionBucket.pending) == 0)
            Padding(
              padding: const EdgeInsets.only(top: NoboSpace.sm),
              child: Text(
                'Nothing overdue for ${rep.name}.',
                style: NoboType.caption.copyWith(color: c.inkTertiary),
              ),
            ),
        ],
      ),
    );
  }
}

class _BucketHeader extends StatelessWidget {
  const _BucketHeader({required this.label, required this.tint});

  final String label;
  final Color tint;

  @override
  Widget build(BuildContext context) {
    return SizedBox(
      width: 52,
      child: Text(
        label,
        textAlign: TextAlign.center,
        style: NoboType.micro.copyWith(
          color: tint,
          fontSize: 11,
          letterSpacing: 0,
        ),
      ),
    );
  }
}

class _BucketCell extends StatelessWidget {
  const _BucketCell({
    required this.count,
    required this.tint,
    required this.onTap,
    this.bold = false,
  });

  final int count;
  final Color tint;
  final VoidCallback onTap;
  final bool bold;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return SizedBox(
      width: 52,
      child: GestureDetector(
        onTap: count > 0 ? onTap : null,
        behavior: HitTestBehavior.opaque,
        child: Container(
          padding: const EdgeInsets.symmetric(vertical: 4),
          alignment: Alignment.center,
          decoration: BoxDecoration(
            color: count > 0 ? tint.withValues(alpha: 0.10) : null,
            borderRadius: NoboRadius.rXs,
          ),
          child: Text(
            '$count',
            style: NoboType.numeric(
              NoboType.label.copyWith(
                color: count > 0 ? tint : c.inkTertiary,
                fontSize: bold ? 15 : 13,
                fontWeight: count > 0 ? FontWeight.w700 : FontWeight.w400,
              ),
            ),
          ),
        ),
      ),
    );
  }
}

// ---------------------------------------------------------------------------
// Follow-up accounting
// ---------------------------------------------------------------------------

/// The seven attempt categories the Action Report prints.
enum _ActionKind {
  calls('Connected Calls', '📞'),
  dnp('DNP (Did Not Pick)', '📵'),
  visits('Visits', '🏠'),
  revisits('Re-visits', '🔄'),
  closingMeetings('Closing Meetings', '💼'),
  homeMeetings('Home Meetings', '🏡'),
  whatsapp('WhatsApp Followups', '💬');

  const _ActionKind(this.label, this.glyph);

  final String label;
  final String glyph;
}

Color _actionTint(BuildContext context, _ActionKind kind) {
  final NoboColors c = context.nobo;
  return switch (kind) {
    _ActionKind.calls => c.primary,
    _ActionKind.dnp => c.danger,
    _ActionKind.visits => NoboBrand.purple500,
    _ActionKind.revisits => c.accent,
    _ActionKind.closingMeetings => c.caution,
    _ActionKind.homeMeetings => c.positive,
    _ActionKind.whatsapp => c.positive,
  };
}

/// Per-rep follow-up attempts inside a window, from `lead_history`.
///
/// The web page routes this through `utils/followup-activity.ts`, whose rules
/// are: a row happened at `created_at` (never at a date quoted in its text), it
/// is classified by `action_type`/description, it is credited to the human who
/// did it (`actor_id`) rather than the row's owner, and two matching rows on the
/// same lead inside five minutes are one follow-up. All four rules are applied
/// here too, so the Action Report and the Leaderboard cannot disagree.
class _FollowupTally {
  const _FollowupTally({
    required this.countsByRep,
    required this.leadIdsByRep,
    required this.leadLookup,
  });

  static const _FollowupTally empty = _FollowupTally(
    countsByRep: <String, Map<_ActionKind, int>>{},
    leadIdsByRep: <String, Map<_ActionKind, Set<String>>>{},
    leadLookup: <String, _Lead>{},
  );

  final Map<String, Map<_ActionKind, int>> countsByRep;
  final Map<String, Map<_ActionKind, Set<String>>> leadIdsByRep;

  /// The leads these rows point at, so a cell can open its list.
  final Map<String, _Lead> leadLookup;

  int countFor(String repId, _ActionKind kind) =>
      countsByRep[repId]?[kind] ?? 0;

  int totalFor(String repId) {
    final Map<_ActionKind, int>? counts = countsByRep[repId];
    if (counts == null) return 0;
    int sum = 0;
    for (final int value in counts.values) {
      sum += value;
    }
    return sum;
  }

  int get grandTotal {
    int sum = 0;
    for (final String repId in countsByRep.keys) {
      sum += totalFor(repId);
    }
    return sum;
  }

  List<_Lead> leadsFor(String repId, _ActionKind kind) {
    final Set<String>? ids = leadIdsByRep[repId]?[kind];
    if (ids == null || ids.isEmpty) return const <_Lead>[];
    return <_Lead>[
      for (final String id in ids)
        if (leadLookup[id] != null) leadLookup[id]!,
    ];
  }

  List<_Lead> allLeadsFor(String repId) {
    final Map<_ActionKind, Set<String>>? byKind = leadIdsByRep[repId];
    if (byKind == null) return const <_Lead>[];
    final Set<String> ids = <String>{};
    for (final Set<String> group in byKind.values) {
      ids.addAll(group);
    }
    return <_Lead>[
      for (final String id in ids)
        if (leadLookup[id] != null) leadLookup[id]!,
    ];
  }

  static _FollowupTally fromHistory({
    required List<Map<String, dynamic>> rows,
    required _Window window,
    required Set<String> knownRepIds,
    Map<String, _Lead> leads = const <String, _Lead>{},
  }) {
    final Map<String, Map<_ActionKind, int>> counts =
        <String, Map<_ActionKind, int>>{};
    final Map<String, Map<_ActionKind, Set<String>>> leadIdsByRep =
        <String, Map<_ActionKind, Set<String>>>{};
    final Map<String, List<({_ActionKind kind, DateTime at})>> seenByLead =
        <String, List<({_ActionKind kind, DateTime at})>>{};

    for (final String repId in knownRepIds) {
      counts[repId] = <_ActionKind, int>{
        for (final _ActionKind kind in _ActionKind.values) kind: 0,
      };
      leadIdsByRep[repId] = <_ActionKind, Set<String>>{
        for (final _ActionKind kind in _ActionKind.values) kind: <String>{},
      };
    }

    for (final Map<String, dynamic> row in rows) {
      final DateTime? at = DateTime.tryParse('${row['created_at'] ?? ''}');
      if (at == null) continue;
      if (window.containsAny(<DateTime?>[at]) == false) continue;

      final _ActionKind? kind = _classifyHistoryRow(row);
      if (kind == null) continue;

      final String? actor = row['actor_id'] as String?;
      final String? owner = row['user_id'] as String?;
      final String? repId = (actor != null && counts.containsKey(actor))
          ? actor
          : (owner != null && counts.containsKey(owner))
          ? owner
          : null;
      if (repId == null) continue;

      final String? leadId = row['lead_id'] as String?;

      if (leadId != null) {
        final List<({_ActionKind kind, DateTime at})> seen =
            seenByLead.putIfAbsent(
              leadId,
              () => <({_ActionKind kind, DateTime at})>[],
            );
        final bool duplicate = seen.any(
          (({_ActionKind kind, DateTime at}) e) =>
              e.kind == kind &&
              e.at.difference(at).inMilliseconds.abs() < 5 * 60 * 1000,
        );
        if (duplicate) continue;
        seen.add((kind: kind, at: at));
      }

      final Map<_ActionKind, int>? repCounts = counts[repId];
      if (repCounts == null) continue;
      repCounts[kind] = (repCounts[kind] ?? 0) + 1;
      if (leadId != null) {
        leadIdsByRep[repId]?.putIfAbsent(kind, () => <String>{}).add(leadId);
      }
    }

    return _FollowupTally(
      countsByRep: counts,
      leadIdsByRep: leadIdsByRep,
      leadLookup: leads,
    );
  }

  /// Re-points the tally at the leads a section is currently showing.
  _FollowupTally withLeads(Map<String, _Lead> leads) => _FollowupTally(
    countsByRep: countsByRep,
    leadIdsByRep: leadIdsByRep,
    leadLookup: leads,
  );
}

_ActionKind? _classifyHistoryRow(Map<String, dynamic> row) {
  final String type = '${row['action_type'] ?? ''}'.toUpperCase();
  final String description = '${row['description'] ?? ''}'.toLowerCase();

  if (type == 'DNP' ||
      description.contains('dnp') ||
      description.contains('not picked') ||
      description.contains('did not pick')) {
    return _ActionKind.dnp;
  }

  final RegExp followup = RegExp(
    r'followup\s*\(([^)]+)\)',
    caseSensitive: false,
  );
  final RegExpMatch? match = followup.firstMatch(description);
  if (match != null) return _classifyFollowupType(match.group(1) ?? '');

  switch (type) {
    case 'SITE_VISIT':
      return _ActionKind.visits;
    case 'REVISIT':
      return _ActionKind.revisits;
    case 'MEETING':
      return _ActionKind.closingMeetings;
    case 'WHATSAPP':
    case 'WHATSAPP_CHAT':
      return _ActionKind.whatsapp;
    case 'STATUS_CHANGE':
      return description.contains('followup') ||
              description.contains('call') ||
              description.contains('feedback')
          ? _ActionKind.calls
          : null;
    case 'CALL':
    case 'CALL_LOG':
    case 'OUTBOUND_CALL':
    case 'CALL_FEEDBACK':
    case 'FOLLOWUP':
      return _ActionKind.calls;
  }

  if (description.contains('whatsapp')) return _ActionKind.whatsapp;
  if (description.contains('call') ||
      description.contains('followup') ||
      description.contains('feedback')) {
    return _ActionKind.calls;
  }
  return null;
}

_ActionKind _classifyFollowupType(String raw) {
  final String type = raw.toLowerCase().trim();
  if (type.contains('revisit') || type.contains('re-visit')) {
    return _ActionKind.revisits;
  }
  if (type.contains('closing')) return _ActionKind.closingMeetings;
  if (type.contains('home')) return _ActionKind.homeMeetings;
  if (type.contains('visit') || type.contains('site')) return _ActionKind.visits;
  if (type.contains('whatsapp')) return _ActionKind.whatsapp;
  return _ActionKind.calls;
}

/// The platform's own calendar: Material date picker on Android, the wheel on
/// iOS, exactly as the CRM's own pickers do it.
Future<DateTime?> _pickCalendarDay(
  BuildContext context,
  DateTime? current,
) async {
  final DateTime now = DateTime.now();
  final DateTime first = DateTime(now.year - 5);
  final DateTime last = DateTime(now.year + 2);
  final DateTime seed = current ?? now;

  if (!NoboPlatform.isIOS) {
    return showDatePicker(
      context: context,
      initialDate: seed,
      firstDate: first,
      lastDate: last,
    );
  }

  DateTime selected = seed;
  final DateTime? picked = await showNoboSheet<DateTime>(
    context: context,
    builder: (BuildContext ctx) => SafeArea(
      top: false,
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          NoboSheetHeader(
            title: 'Pick a day',
            onClose: () => Navigator.of(ctx).pop(),
          ),
          SizedBox(
            height: 216,
            child: CupertinoDatePicker(
              mode: CupertinoDatePickerMode.date,
              initialDateTime: seed,
              minimumDate: first,
              maximumDate: last,
              onDateTimeChanged: (DateTime value) => selected = value,
            ),
          ),
          Padding(
            padding: const EdgeInsets.fromLTRB(
              NoboSpace.gutter,
              NoboSpace.sm,
              NoboSpace.gutter,
              NoboSpace.lg,
            ),
            child: NoboButton(
              label: 'Use this day',
              expand: true,
              onPressed: () => Navigator.of(ctx).pop(selected),
            ),
          ),
        ],
      ),
    ),
  );
  return picked;
}

// ---------------------------------------------------------------------------
// TAB 3 — Action Report
// ---------------------------------------------------------------------------

class _ActionReportTab extends StatelessWidget {
  const _ActionReportTab({
    required this.leads,
    required this.reps,
    required this.window,
    required this.tally,
    required this.tallyLoading,
    required this.tallyError,
    required this.onOpenLeads,
    required this.onRetryTally,
  });

  final List<_Lead> leads;
  final List<_Rep> reps;
  final _Window window;
  final _FollowupTally tally;
  final bool tallyLoading;
  final Object? tallyError;
  final _OpenLeads onOpenLeads;
  final VoidCallback onRetryTally;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final Map<String, _Lead> leadLookup = <String, _Lead>{
      for (final _Lead lead in leads) lead.id: lead,
    };
    final _FollowupTally scoped = tally.withLeads(leadLookup);
    final List<_Rep> rows = <_Rep>[...reps]
      ..sort(
        (_Rep a, _Rep b) =>
            scoped.totalFor(b.id).compareTo(scoped.totalFor(a.id)),
      );

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Container(
          width: double.infinity,
          padding: const EdgeInsets.all(NoboSpace.base),
          decoration: const BoxDecoration(
            gradient: LinearGradient(
              colors: <Color>[NoboBrand.blue700, NoboBrand.slate900],
            ),
            borderRadius: NoboRadius.rLg,
            boxShadow: NoboElevation.medium,
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Wrap(
                spacing: NoboSpace.sm,
                runSpacing: NoboSpace.xs,
                crossAxisAlignment: WrapCrossAlignment.center,
                children: <Widget>[
                  Container(
                    padding: const EdgeInsets.symmetric(
                      horizontal: 8,
                      vertical: 3,
                    ),
                    decoration: BoxDecoration(
                      color: Colors.white.withValues(alpha: 0.18),
                      borderRadius: NoboRadius.rPill,
                    ),
                    child: Text(
                      'ATTEMPTED ACTIONS REPORT',
                      style: NoboType.micro.copyWith(
                        color: Colors.white,
                        fontSize: 9,
                        letterSpacing: 0.6,
                      ),
                    ),
                  ),
                  Text(
                    'Filter by date & sales rep',
                    style: NoboType.caption.copyWith(
                      color: Colors.white.withValues(alpha: 0.75),
                    ),
                  ),
                ],
              ),
              const SizedBox(height: NoboSpace.sm),
              Text(
                'Agent Action Attempt Analytics',
                style: NoboType.headline.copyWith(
                  color: Colors.white,
                  fontSize: 20,
                ),
              ),
              const SizedBox(height: 4),
              Text(
                'Connected calls, site visits, meetings and DNPs attempted by '
                'each sales rep.',
                style: NoboType.caption.copyWith(
                  color: Colors.white.withValues(alpha: 0.78),
                ),
              ),
              const SizedBox(height: NoboSpace.md),
              Container(
                padding: const EdgeInsets.symmetric(
                  horizontal: NoboSpace.md,
                  vertical: 6,
                ),
                decoration: BoxDecoration(
                  color: Colors.white.withValues(alpha: 0.12),
                  borderRadius: NoboRadius.rMd,
                  border: Border.all(
                    color: Colors.white.withValues(alpha: 0.16),
                  ),
                ),
                child: Text(
                  'Range: ${window.label}',
                  style: NoboType.caption.copyWith(
                    color: Colors.white,
                    fontWeight: FontWeight.w600,
                  ),
                ),
              ),
            ],
          ),
        ),
        const SizedBox(height: NoboSpace.base),
        PwaCard(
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
                          'Agent Action Attempts',
                          style: NoboType.subtitle.copyWith(color: c.ink),
                        ),
                        const SizedBox(height: 2),
                        Text(
                          'Attempts punched by each sales rep — tap a number to '
                          'open its leads.',
                          style: NoboType.caption.copyWith(
                            color: c.inkSecondary,
                          ),
                        ),
                      ],
                    ),
                  ),
                  const SizedBox(width: NoboSpace.sm),
                  NoboPill(
                    label: '${scoped.grandTotal} total',
                    tone: NoboPillTone.brand,
                    dense: true,
                  ),
                ],
              ),
              const SizedBox(height: NoboSpace.md),
              if (tallyError != null)
                WebSectionError(
                  error: tallyError!,
                  title: 'Follow-up attempts could not be counted',
                  onRetry: onRetryTally,
                )
              else if (tallyLoading)
                const _AnalyticsSkeleton()
              else ...<Widget>[
                Wrap(
                  spacing: NoboSpace.sm,
                  runSpacing: NoboSpace.sm,
                  children: <Widget>[
                    for (final _ActionKind kind in _ActionKind.values)
                      _AttemptTile(
                        kind: kind,
                        count: _totalForKind(scoped, rows, kind),
                        onTap: () => onOpenLeads(
                          kind.label,
                          'Total ${_totalForKind(scoped, rows, kind)} '
                              '${kind.label.toLowerCase()} across '
                              '${_leadsForKind(scoped, rows, kind).length} '
                              'leads',
                          _leadsForKind(scoped, rows, kind),
                        ),
                      ),
                  ],
                ),
                const SizedBox(height: NoboSpace.base),
                if (rows.isEmpty)
                  const NoboEmptyState(
                    title: 'No rep to report on yet',
                    message:
                        'This report breaks attempts down per person. Once the '
                        'workspace has a team, each rep gets a row here.',
                    icon: Icons.groups_outlined,
                    compact: true,
                  )
                else
                  for (final _Rep rep in rows) ...<Widget>[
                    _RepAttemptBlock(
                      rep: rep,
                      tally: scoped,
                      onOpenLeads: onOpenLeads,
                    ),
                    const SizedBox(height: NoboSpace.md),
                  ],
                const SizedBox(height: NoboSpace.xs),
                Text(
                  'Attempts are counted from lead_history in the selected '
                  'window: a row counts at its own timestamp, once, credited to '
                  'the person who logged it.',
                  style: NoboType.caption.copyWith(color: c.inkTertiary),
                ),
              ],
            ],
          ),
        ),
      ],
    );
  }
}

int _totalForKind(_FollowupTally tally, List<_Rep> reps, _ActionKind kind) {
  int sum = 0;
  for (final _Rep rep in reps) {
    sum += tally.countFor(rep.id, kind);
  }
  return sum;
}

List<_Lead> _leadsForKind(
  _FollowupTally tally,
  List<_Rep> reps,
  _ActionKind kind,
) {
  final Map<String, _Lead> seen = <String, _Lead>{};
  for (final _Rep rep in reps) {
    for (final _Lead lead in tally.leadsFor(rep.id, kind)) {
      seen[lead.id] = lead;
    }
  }
  return seen.values.toList(growable: false);
}

class _AttemptTile extends StatelessWidget {
  const _AttemptTile({
    required this.kind,
    required this.count,
    required this.onTap,
  });

  final _ActionKind kind;
  final int count;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final Color tint = _actionTint(context, kind);
    return GestureDetector(
      onTap: count > 0 ? onTap : null,
      behavior: HitTestBehavior.opaque,
      child: Container(
        width: 148,
        padding: const EdgeInsets.all(NoboSpace.md),
        decoration: BoxDecoration(
          color: tint.withValues(alpha: 0.08),
          borderRadius: NoboRadius.rMd,
          border: Border.all(color: tint.withValues(alpha: 0.30)),
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Text(
              '${kind.glyph} ${kind.label}'.toUpperCase(),
              maxLines: 2,
              style: NoboType.micro.copyWith(
                color: tint,
                fontSize: 9,
                letterSpacing: 0.4,
              ),
            ),
            const SizedBox(height: 4),
            Text(
              '$count',
              style: NoboType.numeric(
                NoboType.headline.copyWith(color: c.ink, fontSize: 20),
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _RepAttemptBlock extends StatelessWidget {
  const _RepAttemptBlock({
    required this.rep,
    required this.tally,
    required this.onOpenLeads,
  });

  final _Rep rep;
  final _FollowupTally tally;
  final _OpenLeads onOpenLeads;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final int total = tally.totalFor(rep.id);

    return PwaCard(
      radius: NoboRadius.md,
      color: c.surfaceSunken,
      border: false,
      padding: const EdgeInsets.all(NoboSpace.md),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Text(
                      rep.name,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: NoboType.label.copyWith(color: c.ink),
                    ),
                    Text(
                      rep.role,
                      style: NoboType.caption.copyWith(color: c.inkTertiary),
                    ),
                  ],
                ),
              ),
              NoboPill(
                label: '$total',
                tone: total > 0 ? NoboPillTone.positive : NoboPillTone.neutral,
                dense: true,
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.sm),
          Wrap(
            spacing: 6,
            runSpacing: 6,
            children: <Widget>[
              for (final _ActionKind kind in _ActionKind.values)
                _CountChip(
                  label: kind.glyph,
                  count: tally.countFor(rep.id, kind),
                  tint: _actionTint(context, kind),
                  onTap: () => onOpenLeads(
                    '${rep.name} - ${kind.label}',
                    '${tally.countFor(rep.id, kind)} '
                        '${kind.label.toLowerCase()} across '
                        '${tally.leadsFor(rep.id, kind).length} leads by '
                        '${rep.name}',
                    tally.leadsFor(rep.id, kind),
                  ),
                ),
            ],
          ),
        ],
      ),
    );
  }
}

class _CountChip extends StatelessWidget {
  const _CountChip({
    required this.label,
    required this.count,
    required this.tint,
    required this.onTap,
  });

  final String label;
  final int count;
  final Color tint;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return GestureDetector(
      onTap: count > 0 ? onTap : null,
      behavior: HitTestBehavior.opaque,
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
        decoration: BoxDecoration(
          color: count > 0
              ? tint.withValues(alpha: 0.12)
              : c.surface,
          borderRadius: NoboRadius.rXs,
          border: Border.all(
            color: count > 0 ? tint.withValues(alpha: 0.32) : c.border,
          ),
        ),
        child: Text(
          '$label $count',
          style: NoboType.numeric(
            NoboType.caption.copyWith(
              color: count > 0 ? tint : c.inkTertiary,
              fontSize: 11,
              fontWeight: count > 0 ? FontWeight.w700 : FontWeight.w400,
            ),
          ),
        ),
      ),
    );
  }
}

// ---------------------------------------------------------------------------
// TAB 5 — Leaderboard
// ---------------------------------------------------------------------------

class _LeaderboardTab extends StatelessWidget {
  const _LeaderboardTab({
    required this.leads,
    required this.reps,
    required this.projects,
    required this.tally,
    required this.onOpenLeads,
    required this.onRefresh,
  });

  final List<_Lead> leads;
  final List<_Rep> reps;
  final List<ProjectSeed> projects;
  final _FollowupTally tally;
  final _OpenLeads onOpenLeads;
  final VoidCallback onRefresh;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final Map<String, _Lead> lookup = <String, _Lead>{
      for (final _Lead lead in leads) lead.id: lead,
    };
    final _FollowupTally scoped = tally.withLeads(lookup);

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Container(
          width: double.infinity,
          padding: const EdgeInsets.all(NoboSpace.base),
          decoration: const BoxDecoration(
            gradient: LinearGradient(
              colors: <Color>[NoboBrand.slate900, NoboBrand.violet600],
            ),
            borderRadius: NoboRadius.rLg,
            boxShadow: NoboElevation.medium,
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Row(
                children: <Widget>[
                  const Icon(
                    Icons.emoji_events_rounded,
                    size: 22,
                    color: NoboBrand.amber500,
                  ),
                  const SizedBox(width: NoboSpace.sm),
                  Expanded(
                    child: Text(
                      'Sales & Lead Performance Leaderboard',
                      style: NoboType.subtitle.copyWith(
                        color: Colors.white,
                        fontSize: 16,
                      ),
                    ),
                  ),
                ],
              ),
              const SizedBox(height: NoboSpace.sm),
              Text(
                'Rankings across sales reps, lead action stages, traffic '
                'sources and campaigns.',
                style: NoboType.caption.copyWith(
                  color: Colors.white.withValues(alpha: 0.8),
                ),
              ),
            ],
          ),
        ),
        const SizedBox(height: NoboSpace.base),
        _FollowupBoardCard(
          rows: _followupBoardRows(reps, leads, scoped),
          onOpenLeads: onOpenLeads,
          onRefresh: onRefresh,
        ),
        const SizedBox(height: NoboSpace.base),
        _StatusBoardCard(
          rows: _statusBoardRows(reps, leads),
          onOpenLeads: onOpenLeads,
          onRefresh: onRefresh,
        ),
        const SizedBox(height: NoboSpace.base),
        _SourceBoardCard(
          title: 'Source Board',
          icon: Icons.trending_up_rounded,
          rows: _sourceBoardRows(leads),
          onOpenLeads: onOpenLeads,
          onRefresh: onRefresh,
        ),
        const SizedBox(height: NoboSpace.base),
        _SourceBoardCard(
          title: 'Source Detail (Campaign / Project)',
          icon: Icons.business_outlined,
          rows: _campaignBoardRows(leads, projects),
          onOpenLeads: onOpenLeads,
          onRefresh: onRefresh,
        ),
        const SizedBox(height: NoboSpace.sm),
        Text(
          'Follow-up and stage totals follow the selected window; source and '
          'campaign boards read every lead the rep filter allows.',
          style: NoboType.caption.copyWith(color: c.inkTertiary),
        ),
      ],
    );
  }
}

@immutable
class _FollowupRow {
  const _FollowupRow({
    required this.rep,
    required this.followups,
    required this.closingMeetings,
    required this.visits,
    required this.dnp,
    required this.conversion,
    required this.leads,
  });

  final _Rep rep;
  final int followups;
  final int closingMeetings;
  final int visits;
  final int dnp;
  final String conversion;
  final List<_Lead> leads;
}

List<_FollowupRow> _followupBoardRows(
  List<_Rep> reps,
  List<_Lead> leads,
  _FollowupTally tally,
) {
  final List<_FollowupRow> rows = <_FollowupRow>[
    for (final _Rep rep in reps)
      () {
        final List<_Lead> repLeads = <_Lead>[
          for (final _Lead lead in leads)
            if (lead.assigneeId == rep.id) lead,
        ];
        final int won = repLeads.where((_Lead l) => l.isWon).length;
        final String conversion = repLeads.isEmpty
            ? '0.0'
            : ((won / repLeads.length) * 100).toStringAsFixed(1);
        return _FollowupRow(
          rep: rep,
          followups: tally.totalFor(rep.id),
          closingMeetings: tally.countFor(rep.id, _ActionKind.closingMeetings),
          visits:
              tally.countFor(rep.id, _ActionKind.visits) +
              tally.countFor(rep.id, _ActionKind.revisits),
          dnp: tally.countFor(rep.id, _ActionKind.dnp),
          conversion: conversion,
          leads: repLeads,
        );
      }(),
  ];
  rows.sort(
    (_FollowupRow a, _FollowupRow b) => b.followups.compareTo(a.followups),
  );
  return rows;
}

class _FollowupBoardCard extends StatelessWidget {
  const _FollowupBoardCard({
    required this.rows,
    required this.onOpenLeads,
    required this.onRefresh,
  });

  final List<_FollowupRow> rows;
  final _OpenLeads onOpenLeads;
  final VoidCallback onRefresh;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return _BoardCard(
      title: 'Followup Board',
      icon: Icons.emoji_events_rounded,
      iconTint: NoboBrand.amber500,
      band: c.info,
      onRefresh: onRefresh,
      columns: const <String>[
        'Rank · User',
        'Followups',
        'Closing',
        'Visits+Revisits',
        'DNP',
        'Conv. %',
      ],
      cells: <_BoardCellRow>[
        for (int i = 0; i < rows.length; i++)
          _BoardCellRow(
            label: '${_rankGlyph(i)} ${rows[i].rep.name}',
            tint: c.primary,
            values: <String>[
              '${rows[i].followups}',
              '${rows[i].closingMeetings}',
              '${rows[i].visits}',
              '${rows[i].dnp}',
              '${rows[i].conversion}%',
            ],
            onTap: () => onOpenLeads(
              '${rows[i].rep.name} - Followup Activity',
              'Assigned follow-up leads',
              rows[i].leads,
            ),
          ),
      ],
      emptyMessage:
          'No follow-up attempts in this window. Widen the date range, or log a '
          'follow-up from the CRM.',
      onEmptyAction: onRefresh,
    );
  }
}

@immutable
class _StatusRow {
  const _StatusRow({
    required this.rep,
    required this.reqTaken,
    required this.visitPlanned,
    required this.visitDone,
    required this.negotiation,
    required this.dealToken,
    required this.leads,
  });

  final _Rep rep;
  final int reqTaken;
  final int visitPlanned;
  final int visitDone;
  final int negotiation;
  final int dealToken;
  final List<_Lead> leads;
}

List<_StatusRow> _statusBoardRows(List<_Rep> reps, List<_Lead> leads) {
  bool matchStatus(_Lead lead, List<String> targets) {
    for (final String target in targets) {
      if (lead.stageLower == target.toLowerCase()) return true;
    }
    return false;
  }

  final List<_StatusRow> rows = <_StatusRow>[
    for (final _Rep rep in reps)
      () {
        final List<_Lead> repLeads = <_Lead>[
          for (final _Lead lead in leads)
            if (lead.assigneeId == rep.id) lead,
        ];
        return _StatusRow(
          rep: rep,
          reqTaken: repLeads
              .where(
                (_Lead l) =>
                    matchStatus(l, <String>['Requirement Taken', 'Contacted']),
              )
              .length,
          visitPlanned: repLeads
              .where(
                (_Lead l) => matchStatus(l, <String>[
                  'Visit Planned',
                  'Appointment booked',
                ]),
              )
              .length,
          visitDone: repLeads
              .where(
                (_Lead l) => matchStatus(l, <String>[
                  'Visit Done',
                  'Appointment done',
                ]),
              )
              .length,
          negotiation: repLeads
              .where(
                (_Lead l) =>
                    matchStatus(l, <String>['Negotiation', 'Qualified']),
              )
              .length,
          dealToken: repLeads
              .where(
                (_Lead l) =>
                    matchStatus(l, <String>['Deal/Token', 'Closed', 'Won']),
              )
              .length,
          leads: repLeads,
        );
      }(),
  ];
  rows.sort((_StatusRow a, _StatusRow b) {
    final int deal = b.dealToken.compareTo(a.dealToken);
    if (deal != 0) return deal;
    return b.negotiation.compareTo(a.negotiation);
  });
  return rows;
}

class _StatusBoardCard extends StatelessWidget {
  const _StatusBoardCard({
    required this.rows,
    required this.onOpenLeads,
    required this.onRefresh,
  });

  final List<_StatusRow> rows;
  final _OpenLeads onOpenLeads;
  final VoidCallback onRefresh;

  @override
  Widget build(BuildContext context) {
    return _BoardCard(
      title: 'Lead Status Board',
      icon: Icons.check_circle_outline_rounded,
      iconTint: NoboBrand.emerald50,
      band: NoboBrand.emerald600,
      onRefresh: onRefresh,
      columns: const <String>[
        'Rank · User',
        'Req Taken',
        'Visit Planned',
        'Visit Done',
        'Negotiation',
        'Deal/Token',
      ],
      cells: <_BoardCellRow>[
        for (int i = 0; i < rows.length; i++)
          _BoardCellRow(
            label: '${_rankGlyph(i)} ${rows[i].rep.name}',
            tint: NoboBrand.emerald600,
            values: <String>[
              '${rows[i].reqTaken}',
              '${rows[i].visitPlanned}',
              '${rows[i].visitDone}',
              '${rows[i].negotiation}',
              '${rows[i].dealToken}',
            ],
            onTap: () => onOpenLeads(
              '${rows[i].rep.name} - Stage Progression',
              'Leads by status stage',
              rows[i].leads,
            ),
          ),
      ],
      emptyMessage:
          'No assigned leads in this window, so there is nothing to rank yet.',
      onEmptyAction: onRefresh,
    );
  }
}

@immutable
class _SourceRow {
  const _SourceRow({
    required this.label,
    required this.totalLeads,
    required this.ongoing,
    required this.won,
    required this.lost,
    required this.leads,
  });

  final String label;
  final int totalLeads;
  final int ongoing;
  final int won;
  final int lost;
  final List<_Lead> leads;
}

List<_SourceRow> _sourceBoardRows(List<_Lead> leads) {
  final Map<String, List<_Lead>> buckets = <String, List<_Lead>>{};
  for (final _Lead lead in leads) {
    final String raw = lead.source ?? 'Direct / Organic';
    final String lower = raw.toLowerCase();
    final String bucket = lower.contains('whatsapp')
        ? 'WhatsApp Ad'
        : (lower.contains('facebook') || lower.contains('meta'))
        ? 'Facebook Ad'
        : lower.contains('reference')
        ? 'Reference'
        : raw;
    buckets.putIfAbsent(bucket, () => <_Lead>[]).add(lead);
  }
  return _rowsFromBuckets(buckets);
}

/// The web page's "Source Detail" board resolves a campaign through the
/// `campaigns` table. A lead on the phone carries the project it is for, not a
/// campaign id, so the board groups by project title and falls back to the
/// campaign label derived from the source.
List<_SourceRow> _campaignBoardRows(
  List<_Lead> leads,
  List<ProjectSeed> projects,
) {
  final Map<String, String> projectTitles = <String, String>{
    for (final ProjectSeed project in projects) project.id: project.title,
  };
  final Map<String, List<_Lead>> buckets = <String, List<_Lead>>{};
  for (final _Lead lead in leads) {
    final String? projectId = lead.projectId;
    final String title = (projectId != null &&
            (projectTitles[projectId]?.trim().isNotEmpty ?? false))
        ? projectTitles[projectId]!.trim()
        : _campaignLabel(lead.source);
    buckets.putIfAbsent(title, () => <_Lead>[]).add(lead);
  }
  return _rowsFromBuckets(buckets);
}

/// "Meta — Diwali offer" belongs to the campaign "Meta"; a bare name is kept.
String _campaignLabel(String? source) {
  final String raw = (source ?? '').trim();
  if (raw.isEmpty) return 'Direct Campaign';
  const List<String> separators = <String>[' — ', ' - ', ' / ', '/'];
  for (final String separator in separators) {
    if (raw.contains(separator)) {
      final String head = raw.split(separator).first.trim();
      if (head.isNotEmpty) return head;
    }
  }
  return raw;
}

List<_SourceRow> _rowsFromBuckets(Map<String, List<_Lead>> buckets) {
  final List<_SourceRow> rows = <_SourceRow>[
    for (final MapEntry<String, List<_Lead>> entry in buckets.entries)
      () {
        final int total = entry.value.length;
        final int won = entry.value.where((_Lead l) => l.isWon).length;
        final int lost = entry.value
            .where(
              (_Lead l) =>
                  l.category == _LeadCategory.notInterested ||
                  l.category == _LeadCategory.trash,
            )
            .length;
        return _SourceRow(
          label: entry.key,
          totalLeads: total,
          won: won,
          lost: lost,
          ongoing: (total - won - lost).clamp(0, total),
          leads: entry.value,
        );
      }(),
  ];
  rows.sort((_SourceRow a, _SourceRow b) => b.totalLeads.compareTo(a.totalLeads));
  return rows;
}

class _SourceBoardCard extends StatelessWidget {
  const _SourceBoardCard({
    required this.title,
    required this.icon,
    required this.rows,
    required this.onOpenLeads,
    required this.onRefresh,
  });

  final String title;
  final IconData icon;
  final List<_SourceRow> rows;
  final _OpenLeads onOpenLeads;
  final VoidCallback onRefresh;

  @override
  Widget build(BuildContext context) {
    return _BoardCard(
      title: title,
      icon: icon,
      iconTint: NoboBrand.rose50,
      band: NoboBrand.rose500,
      onRefresh: onRefresh,
      columns: const <String>[
        'Rank · Source',
        'Total',
        'Ongoing',
        'Deal/Token',
        'Lost/NI',
      ],
      cells: <_BoardCellRow>[
        for (int i = 0; i < rows.length; i++)
          _BoardCellRow(
            label: '${_rankGlyph(i)} ${rows[i].label}',
            tint: NoboBrand.rose500,
            values: <String>[
              '${rows[i].totalLeads}',
              '${rows[i].ongoing}',
              '${rows[i].won}',
              '${rows[i].lost}',
            ],
            onTap: () => onOpenLeads(
              '$title: ${rows[i].label}',
              'Leads from this source',
              rows[i].leads,
            ),
          ),
      ],
      emptyMessage:
          'No leads in this window, so there is no source to rank. Widen the '
          'date range to see the whole picture.',
      onEmptyAction: onRefresh,
    );
  }
}

String _rankGlyph(int index) => switch (index) {
  0 => '🥇',
  1 => '🥈',
  2 => '🥉',
  _ => '${index + 1}.',
};

@immutable
class _BoardCellRow {
  const _BoardCellRow({
    required this.label,
    required this.tint,
    required this.values,
    required this.onTap,
  });

  final String label;
  final Color tint;
  final List<String> values;
  final VoidCallback onTap;
}

/// One leaderboard board: a coloured band, a header row and one tappable row per
/// entrant. The first column stays fixed in width and the metrics scroll
/// horizontally, which is how a seven-column web table survives a 390 px phone.
class _BoardCard extends StatelessWidget {
  const _BoardCard({
    required this.title,
    required this.icon,
    required this.iconTint,
    required this.band,
    required this.columns,
    required this.cells,
    required this.emptyMessage,
    required this.onEmptyAction,
    this.onRefresh,
  });

  final String title;
  final IconData icon;
  final Color iconTint;
  final Color band;
  final List<String> columns;
  final List<_BoardCellRow> cells;
  final String emptyMessage;
  final VoidCallback onEmptyAction;
  final VoidCallback? onRefresh;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    const double nameWidth = 150;
    const double cellWidth = 76;

    return PwaCard(
      padding: EdgeInsets.zero,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Container(
            padding: const EdgeInsets.symmetric(
              horizontal: NoboSpace.base,
              vertical: 10,
            ),
            decoration: BoxDecoration(
              color: band,
              borderRadius: const BorderRadius.vertical(
                top: Radius.circular(NoboRadius.lg),
              ),
            ),
            child: Row(
              children: <Widget>[
                Icon(icon, size: 16, color: iconTint),
                const SizedBox(width: NoboSpace.sm),
                Expanded(
                  child: Text(
                    title,
                    maxLines: 2,
                    style: NoboType.label.copyWith(
                      color: Colors.white,
                      fontWeight: FontWeight.w700,
                    ),
                  ),
                ),
                if (onRefresh != null)
                  GestureDetector(
                    onTap: onRefresh,
                    behavior: HitTestBehavior.opaque,
                    child: Padding(
                      padding: const EdgeInsets.all(4),
                      child: Icon(
                        Icons.refresh_rounded,
                        size: 15,
                        color: Colors.white.withValues(alpha: 0.9),
                      ),
                    ),
                  ),
              ],
            ),
          ),
          if (cells.isEmpty)
            NoboEmptyState(
              title: 'Nothing to rank yet',
              message: emptyMessage,
              icon: Icons.leaderboard_outlined,
              actionLabel: 'Refresh',
              onAction: onEmptyAction,
              compact: true,
            )
          else
            SingleChildScrollView(
              scrollDirection: Axis.horizontal,
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Container(
                    color: c.surfaceSunken,
                    padding: const EdgeInsets.symmetric(
                      vertical: 8,
                      horizontal: NoboSpace.md,
                    ),
                    child: Row(
                      children: <Widget>[
                        SizedBox(
                          width: nameWidth,
                          child: Text(
                            columns.first.toUpperCase(),
                            style: NoboType.micro.copyWith(
                              color: c.inkSecondary,
                              fontSize: 9,
                              letterSpacing: 0.4,
                            ),
                          ),
                        ),
                        for (final String column in columns.skip(1))
                          SizedBox(
                            width: cellWidth,
                            child: Text(
                              column.toUpperCase(),
                              textAlign: TextAlign.center,
                              style: NoboType.micro.copyWith(
                                color: c.inkSecondary,
                                fontSize: 9,
                                letterSpacing: 0.4,
                              ),
                            ),
                          ),
                      ],
                    ),
                  ),
                  for (final _BoardCellRow row in cells)
                    GestureDetector(
                      onTap: row.onTap,
                      behavior: HitTestBehavior.opaque,
                      child: Container(
                        padding: const EdgeInsets.symmetric(
                          vertical: 9,
                          horizontal: NoboSpace.md,
                        ),
                        decoration: BoxDecoration(
                          border: Border(
                            top: BorderSide(color: c.hairline),
                          ),
                        ),
                        child: Row(
                          children: <Widget>[
                            SizedBox(
                              width: nameWidth,
                              child: Text(
                                row.label,
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: NoboType.label.copyWith(
                                  color: row.tint,
                                  fontSize: 12,
                                ),
                              ),
                            ),
                            for (final String value in row.values)
                              SizedBox(
                                width: cellWidth,
                                child: Text(
                                  value,
                                  textAlign: TextAlign.center,
                                  style: NoboType.numeric(
                                    NoboType.label.copyWith(
                                      color: c.ink,
                                      fontSize: 12,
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
            ),
        ],
      ),
    );
  }
}


/// One column of the web app's employee lead matrix.
@immutable
class _MatrixStage {
  const _MatrixStage(this.label, this.matches);

  final String label;
  final bool Function(_Lead lead) matches;
}

bool _stageIs(_Lead lead, List<String> names) {
  final String stage = lead.stageLower;
  for (final String name in names) {
    if (stage == name) return true;
  }
  return false;
}

final List<_MatrixStage> _leadManagerStages = <_MatrixStage>[
  _MatrixStage(
    'New Lead',
    (_Lead l) => _stageIs(l, <String>['new lead', 'new']),
  ),
  _MatrixStage('Ongoing', (_Lead l) => _stageIs(l, <String>['ongoing'])),
  _MatrixStage(
    'Contacted',
    (_Lead l) => _stageIs(l, <String>['contacted', 'requirement taken']),
  ),
  _MatrixStage(
    'Appointment Booked',
    (_Lead l) => _stageIs(l, <String>['appointment booked']),
  ),
  _MatrixStage('Visit Planned', (_Lead l) => _stageIs(l, <String>['visit planned'])),
  _MatrixStage(
    'Visit Done',
    (_Lead l) => _stageIs(l, <String>['visit done', 'appointment done']),
  ),
  _MatrixStage('Revisit Done', (_Lead l) => _stageIs(l, <String>['revisit done'])),
  _MatrixStage(
    'Negotiation',
    (_Lead l) => _stageIs(l, <String>['negotiation', 'deal/token']),
  ),
  _MatrixStage(
    'Lost/NI',
    (_Lead l) => _stageIs(l, <String>[
      'lost/ni',
      'closed',
      'dealer',
      'plan postponed',
      'already purchased',
    ]),
  ),
  _MatrixStage(
    'Meeting Planned',
    (_Lead l) => l.stageLower.contains('meeting planned'),
  ),
  _MatrixStage('Meeting Done', (_Lead l) => l.stageLower.contains('meeting done')),
  _MatrixStage(
    'Never Picked',
    (_Lead l) =>
        l.stageLower == 'never picked' ||
        l.stageLower.contains('dnp') ||
        l.dnp > 0,
  ),
];

class _LeadManagerTab extends StatelessWidget {
  const _LeadManagerTab({
    required this.leads,
    required this.reps,
    required this.window,
    required this.repQuery,
    required this.rosterLoading,
    required this.rosterError,
    required this.onOpenLeads,
    required this.onRetryRoster,
  });

  final List<_Lead> leads;
  final List<_Rep> reps;
  final _Window window;
  final String repQuery;
  final bool rosterLoading;
  final Object? rosterError;
  final _OpenLeads onOpenLeads;
  final VoidCallback onRetryRoster;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final String query = repQuery.trim().toLowerCase();
    final List<_Rep> rows = <_Rep>[
      for (final _Rep rep in reps)
        if (query.isEmpty || rep.name.toLowerCase().contains(query)) rep,
    ];

    final Map<_MatrixStage, List<_Lead>> workspaceTotals =
        <_MatrixStage, List<_Lead>>{
          for (final _MatrixStage stage in _leadManagerStages)
            stage: <_Lead>[
              for (final _Lead lead in leads)
                if (stage.matches(lead)) lead,
            ],
        };

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        PwaCard(
          padding: const EdgeInsets.all(NoboSpace.base),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Wrap(
                spacing: NoboSpace.sm,
                runSpacing: NoboSpace.xs,
                children: <Widget>[
                  const NoboPill(
                    label: 'Matrix Filter: Rep',
                    tone: NoboPillTone.neutral,
                    dense: true,
                  ),
                  NoboPill(
                    label: 'Activity in: ${window.label}',
                    tone: NoboPillTone.brand,
                    dense: true,
                  ),
                ],
              ),
              const SizedBox(height: NoboSpace.sm),
              Text(
                'Tap a stage count to open those leads. Totals at the bottom '
                'cover the whole workspace.',
                style: NoboType.caption.copyWith(color: c.inkSecondary),
              ),
            ],
          ),
        ),
        const SizedBox(height: NoboSpace.base),
        if (rosterLoading)
          const _AnalyticsSkeleton()
        else if (rosterError != null)
          WebSectionError(
            error: rosterError!,
            title: 'The team could not be loaded',
            onRetry: onRetryRoster,
          )
        else ...<Widget>[
          for (final _Rep rep in rows) ...<Widget>[
            _RepMatrixCard(
              rep: rep,
              leads: <_Lead>[
                for (final _Lead lead in leads)
                  if (lead.assigneeId == rep.id) lead,
              ],
              onOpenLeads: onOpenLeads,
            ),
            const SizedBox(height: NoboSpace.base),
          ],
          PwaCard(
            padding: const EdgeInsets.all(NoboSpace.base),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Row(
                  children: <Widget>[
                    Expanded(
                      child: Text(
                        'ALL SALES REPS — TOTAL',
                        style: NoboType.micro.copyWith(color: c.ink, fontSize: 10),
                      ),
                    ),
                    NoboPill(
                      label: '${leads.length}',
                      tone: NoboPillTone.positive,
                      dense: true,
                    ),
                  ],
                ),
                const SizedBox(height: NoboSpace.sm),
                for (final _MatrixStage stage in _leadManagerStages) ...<Widget>[
                  _MatrixRow(
                    label: stage.label,
                    count: workspaceTotals[stage]?.length ?? 0,
                    onTap: () => onOpenLeads(
                      'All Sales Reps - ${stage.label}',
                      'Total ${workspaceTotals[stage]?.length ?? 0} leads across '
                          'all reps',
                      workspaceTotals[stage] ?? const <_Lead>[],
                    ),
                  ),
                  const SizedBox(height: 4),
                ],
              ],
            ),
          ),
        ],
      ],
    );
  }
}

class _RepMatrixCard extends StatelessWidget {
  const _RepMatrixCard({
    required this.rep,
    required this.leads,
    required this.onOpenLeads,
  });

  final _Rep rep;
  final List<_Lead> leads;
  final _OpenLeads onOpenLeads;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return PwaCard(
      padding: const EdgeInsets.all(NoboSpace.base),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Container(
                width: 26,
                height: 26,
                alignment: Alignment.center,
                decoration: BoxDecoration(
                  color: c.primaryWash,
                  shape: BoxShape.circle,
                  border: Border.all(color: c.primary.withValues(alpha: 0.3)),
                ),
                child: Text(
                  initialsOf(rep.name),
                  style: NoboType.micro.copyWith(
                    color: c.primary,
                    fontSize: 10,
                    letterSpacing: 0,
                  ),
                ),
              ),
              const SizedBox(width: NoboSpace.sm),
              Expanded(
                child: Text(
                  rep.name,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: NoboType.label.copyWith(color: c.ink),
                ),
              ),
              NoboPill(
                label: '${leads.length}',
                tone: NoboPillTone.positive,
                dense: true,
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.sm),
          for (final _MatrixStage stage in _leadManagerStages) ...<Widget>[
            _MatrixRow(
              label: stage.label,
              count: leads.where(stage.matches).length,
              onTap: () {
                final List<_Lead> cellLeads =
                    leads.where(stage.matches).toList(growable: false);
                onOpenLeads(
                  '${rep.name} - ${stage.label}',
                  '${cellLeads.length} leads assigned to ${rep.name} in stage: '
                      '${stage.label}',
                  cellLeads,
                );
              },
            ),
            const SizedBox(height: 4),
          ],
          const SizedBox(height: NoboSpace.xs),
          _MatrixRow(
            label: 'TOTAL',
            count: leads.length,
            strong: true,
            onTap: () => onOpenLeads(
              '${rep.name} - Total Assigned Leads',
              'All ${leads.length} leads assigned to ${rep.name}',
              leads,
            ),
          ),
        ],
      ),
    );
  }
}

class _MatrixRow extends StatelessWidget {
  const _MatrixRow({
    required this.label,
    required this.count,
    required this.onTap,
    this.strong = false,
  });

  final String label;
  final int count;
  final VoidCallback onTap;
  final bool strong;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return GestureDetector(
      onTap: count > 0 ? onTap : null,
      behavior: HitTestBehavior.opaque,
      child: Container(
        padding: const EdgeInsets.symmetric(
          horizontal: NoboSpace.sm,
          vertical: 8,
        ),
        decoration: BoxDecoration(
          color: strong ? c.positiveWash : c.surfaceSunken,
          borderRadius: NoboRadius.rXs,
        ),
        child: Row(
          children: <Widget>[
            Expanded(
              child: Text(
                label,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: (strong ? NoboType.micro : NoboType.caption).copyWith(
                  color: strong ? c.ink : c.inkSecondary,
                  fontSize: strong ? 9.5 : 12.5,
                  fontWeight: strong ? FontWeight.w700 : FontWeight.w400,
                ),
              ),
            ),
            Text(
              '$count',
              style: NoboType.numeric(
                NoboType.label.copyWith(
                  color: count > 0 ? c.primary : c.inkTertiary,
                  fontSize: strong ? 15 : 13,
                  fontWeight: count > 0 ? FontWeight.w700 : FontWeight.w400,
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}




// ---------------------------------------------------------------------------
// The drill-down lead list
// ---------------------------------------------------------------------------

/// How the drill-down sorts, in the web app's wording.
enum _DrillSort {
  nextActionAsc('Next Action (earliest first)'),
  nextActionDesc('Next Action (latest first)'),
  lastAttemptDesc('Last attempt (newest first)'),
  lastAttemptAsc('Last attempt (oldest first)'),
  createdDesc('Created date (newest first)'),
  createdAsc('Created date (oldest first)'),
  nameAsc('Name (A–Z)');

  const _DrillSort(this.label);

  final String label;
}

/// The drill-down's filter drawer — the CRM's own filter set, as the web modal
/// repeats it.
@immutable
class _DrillFilters {
  const _DrillFilters({
    this.agentId,
    this.schedule = _ScheduleFilter.all,
    this.dnp = _DnpFilter.all,
    this.preset = _DatePreset.all,
    this.single,
    this.start,
    this.end,
    this.campaign,
    this.source,
    this.stage,
  });

  static const _DrillFilters none = _DrillFilters();

  /// `null` = every rep, `''` = unassigned only.
  final String? agentId;
  final _ScheduleFilter schedule;
  final _DnpFilter dnp;
  final _DatePreset preset;
  final DateTime? single;
  final DateTime? start;
  final DateTime? end;
  final String? campaign;
  final String? source;
  final String? stage;

  bool get hasDate => single != null || (start != null && end != null);

  int get activeCount {
    int count = 0;
    if (agentId != null) count++;
    if (schedule != _ScheduleFilter.all) count++;
    if (dnp != _DnpFilter.all) count++;
    if (hasDate || preset != _DatePreset.all) count++;
    if (campaign != null) count++;
    if (source != null) count++;
    if (stage != null) count++;
    return count;
  }

  _DrillFilters copyWith({
    Object? agentId = _unset,
    _ScheduleFilter? schedule,
    _DnpFilter? dnp,
    _DatePreset? preset,
    Object? single = _unset,
    Object? start = _unset,
    Object? end = _unset,
    Object? campaign = _unset,
    Object? source = _unset,
    Object? stage = _unset,
  }) {
    return _DrillFilters(
      agentId: agentId == _unset ? this.agentId : agentId as String?,
      schedule: schedule ?? this.schedule,
      dnp: dnp ?? this.dnp,
      preset: preset ?? this.preset,
      single: single == _unset ? this.single : single as DateTime?,
      start: start == _unset ? this.start : start as DateTime?,
      end: end == _unset ? this.end : end as DateTime?,
      campaign: campaign == _unset ? this.campaign : campaign as String?,
      source: source == _unset ? this.source : source as String?,
      stage: stage == _unset ? this.stage : stage as String?,
    );
  }

  /// The web app's nine filter rules, in its own order.
  bool matches(_Lead lead, {required String query}) {
    if (stage != null && lead.stageLower != stage!.toLowerCase()) return false;

    final String q = query.trim().toLowerCase();
    if (q.isNotEmpty) {
      final String haystack = <String>[
        lead.name,
        lead.phone ?? '',
        lead.stage,
        lead.notes ?? '',
        lead.source ?? '',
      ].join(' ').toLowerCase();
      if (!haystack.contains(q)) return false;
    }

    if (agentId != null) {
      if (agentId!.isEmpty) {
        if (lead.assigneeId != null) return false;
      } else if (lead.assigneeId != agentId) {
        return false;
      }
    }

    if (!_matchesDates(lead)) return false;
    if (!_matchesDnp(lead)) return false;
    if (!_matchesSchedule(lead)) return false;

    if (campaign != null && _campaignLabel(lead.source) != campaign) {
      return false;
    }
    if (source != null && (lead.source ?? 'Direct / Organic') != source) {
      return false;
    }
    return true;
  }

  bool _matchesDates(_Lead lead) {
    final DateTime now = DateTime.now();
    final DateTime today = DateTime(now.year, now.month, now.day);
    List<DateTime?> basis() => <DateTime?>[
      lead.nextAction,
      lead.createdAt,
    ];

    if (single != null) {
      final DateTime day = DateTime(single!.year, single!.month, single!.day);
      for (final DateTime? value in basis()) {
        if (value == null) continue;
        if (DateTime(value.year, value.month, value.day) == day) return true;
      }
      return false;
    }
    if (start != null && end != null) {
      final DateTime from = DateTime(start!.year, start!.month, start!.day);
      final DateTime to =
          DateTime(end!.year, end!.month, end!.day, 23, 59, 59, 999);
      for (final DateTime? value in basis()) {
        if (value == null) continue;
        if (!value.isBefore(from) && !value.isAfter(to)) return true;
      }
      return false;
    }
    if (preset == _DatePreset.all) return true;

    final DateTime windowStart = switch (preset) {
      _DatePreset.today => today,
      _DatePreset.yesterday => today.subtract(const Duration(days: 1)),
      _DatePreset.sevenDays => today.subtract(const Duration(days: 6)),
      _DatePreset.thirtyDays => today.subtract(const Duration(days: 29)),
      _DatePreset.all => today,
    };
    final DateTime windowEnd = preset == _DatePreset.yesterday
        ? DateTime(today.year, today.month, today.day)
        : DateTime(today.year, today.month, today.day, 23, 59, 59, 999);

    for (final DateTime? value in basis()) {
      if (value == null) continue;
      if (!value.isBefore(windowStart) && value.isBefore(windowEnd)) {
        return true;
      }
    }
    return false;
  }

  bool _matchesDnp(_Lead lead) {
    final int count = lead.dnp;
    return switch (dnp) {
      _DnpFilter.all => true,
      _DnpFilter.dnpOnly => count > 0,
      _DnpFilter.one => count == 1,
      _DnpFilter.two => count == 2,
      _DnpFilter.threePlus => count >= 3,
      _DnpFilter.none => count == 0,
    };
  }

  bool _matchesSchedule(_Lead lead) {
    final DateTime? next = lead.nextAction;
    if (schedule == _ScheduleFilter.all) return true;
    if (schedule == _ScheduleFilter.noAction) return next == null;
    if (next == null) return false;

    final DateTime now = DateTime.now();
    final DateTime today = DateTime(now.year, now.month, now.day);
    final DateTime day = DateTime(next.year, next.month, next.day);
    return switch (schedule) {
      _ScheduleFilter.hasAction => true,
      _ScheduleFilter.today => day == today,
      _ScheduleFilter.overdue => day.isBefore(today),
      _ScheduleFilter.upcoming => day.isAfter(today),
      _ScheduleFilter.all || _ScheduleFilter.noAction => true,
    };
  }
}

const Object _unset = Object();

enum _ScheduleFilter {
  all('All Next Actions'),
  today('Due today'),
  overdue('Overdue actions'),
  upcoming('Upcoming / future'),
  hasAction('Any scheduled action'),
  noAction('No action scheduled');

  const _ScheduleFilter(this.label);

  final String label;
}

enum _DnpFilter {
  all('All leads'),
  dnpOnly('DNP only (> 0)'),
  one('DNP 1'),
  two('DNP 2'),
  threePlus('DNP 3+ (retry queue)'),
  none('No DNP (0)');

  const _DnpFilter(this.label);

  final String label;
}

enum _DatePreset {
  all('All time'),
  today('Today'),
  yesterday('Yesterday'),
  sevenDays('Last 7 days'),
  thirtyDays('Last 30 days');

  const _DatePreset(this.label);

  final String label;
}

enum _DrillView { list, cards }

/// The lead list behind a tile, a matrix cell or a board row.
///
/// The web app opens this as a modal drawer that can expand into a full CRM
/// view; on a phone the drawer is the screen, so it is pushed and carries the
/// whole filter set, the sort, the stage pills and both list and card views.
class _LeadDrilldownScreen extends ConsumerStatefulWidget {
  const _LeadDrilldownScreen({
    required this.title,
    required this.subtitle,
    required this.leads,
    required this.reps,
  });

  final String title;
  final String subtitle;
  final List<_Lead> leads;
  final List<_Rep> reps;

  @override
  ConsumerState<_LeadDrilldownScreen> createState() =>
      _LeadDrilldownScreenState();
}

class _LeadDrilldownScreenState extends ConsumerState<_LeadDrilldownScreen> {
  final TextEditingController _query = TextEditingController();

  _DrillFilters _filters = _DrillFilters.none;
  _DrillSort _sort = _DrillSort.createdDesc;
  _DrillView _view = _DrillView.cards;
  int _pageSize = 25;
  int _page = 0;

  @override
  void initState() {
    super.initState();
    // The web app sorts the list by whatever the tile was about: an action
    // board wants the earliest next action, an attempt board the newest attempt,
    // and everything else is newest lead first.
    final String haystack =
        '${widget.title} ${widget.subtitle}'.toLowerCase();
    if (haystack.contains('attempt') ||
        haystack.contains('dnp') ||
        haystack.contains('never picked')) {
      _sort = _DrillSort.lastAttemptDesc;
    } else if (haystack.contains('schedule') ||
        haystack.contains('pending') ||
        haystack.contains('today') ||
        haystack.contains('follow-up') ||
        haystack.contains('call') ||
        haystack.contains('visit') ||
        haystack.contains('meeting')) {
      _sort = _DrillSort.nextActionAsc;
    }
  }

  @override
  void dispose() {
    _query.dispose();
    super.dispose();
  }

  /// The list this screen works on: the tile's snapshot, re-pointed at the live
  /// leads so logging a follow-up from a row updates that row's next action,
  /// stage and remark without leaving the screen.
  List<_Lead> get _source {
    final List<LeadSeed> live =
        ref.watch(leadsProvider).value ?? const <LeadSeed>[];
    if (live.isEmpty) return widget.leads;
    final Map<String, LeadSeed> byId = <String, LeadSeed>{
      for (final LeadSeed seed in live) seed.id: seed,
    };
    return <_Lead>[
      for (final _Lead lead in widget.leads)
        if (byId[lead.id] != null)
          _Lead(seed: byId[lead.id]!, assigneeId: lead.assigneeId)
        else
          lead,
    ];
  }

  List<_Lead> get _filtered {
    final List<_Lead> filtered = <_Lead>[
      for (final _Lead lead in _source)
        if (_filters.matches(lead, query: _query.text)) lead,
    ];
    filtered.sort((_Lead a, _Lead b) {
      switch (_sort) {
        case _DrillSort.nextActionAsc:
          final int tA = a.nextAction?.millisecondsSinceEpoch ?? 1 << 62;
          final int tB = b.nextAction?.millisecondsSinceEpoch ?? 1 << 62;
          return tA.compareTo(tB);
        case _DrillSort.nextActionDesc:
          final int tA = a.nextAction?.millisecondsSinceEpoch ?? 0;
          final int tB = b.nextAction?.millisecondsSinceEpoch ?? 0;
          return tB.compareTo(tA);
        case _DrillSort.lastAttemptDesc:
          final int tA = a.createdAt?.millisecondsSinceEpoch ?? 0;
          final int tB = b.createdAt?.millisecondsSinceEpoch ?? 0;
          return tB.compareTo(tA);
        case _DrillSort.lastAttemptAsc:
          final int tA = a.createdAt?.millisecondsSinceEpoch ?? (1 << 62);
          final int tB = b.createdAt?.millisecondsSinceEpoch ?? (1 << 62);
          return tA.compareTo(tB);
        case _DrillSort.createdDesc:
          final int tA = a.createdAt?.millisecondsSinceEpoch ?? 0;
          final int tB = b.createdAt?.millisecondsSinceEpoch ?? 0;
          return tB.compareTo(tA);
        case _DrillSort.createdAsc:
          final int tA = a.createdAt?.millisecondsSinceEpoch ?? 0;
          final int tB = b.createdAt?.millisecondsSinceEpoch ?? 0;
          return tA.compareTo(tB);
        case _DrillSort.nameAsc:
          return a.name.toLowerCase().compareTo(b.name.toLowerCase());
      }
    });
    return filtered;
  }

  List<String> get _stageOptions {
    final Set<String> stages = <String>{};
    for (final _Lead lead in widget.leads) {
      stages.add(lead.stage);
    }
    final List<String> list = stages.toList(growable: false)..sort();
    return list;
  }

  List<String> get _campaignOptions {
    final Set<String> campaigns = <String>{};
    for (final _Lead lead in widget.leads) {
      campaigns.add(_campaignLabel(lead.source));
    }
    final List<String> list = campaigns.toList(growable: false)..sort();
    return list;
  }

  List<String> get _sourceOptions {
    final Set<String> sources = <String>{};
    for (final _Lead lead in widget.leads) {
      sources.add(lead.source ?? 'Direct / Organic');
    }
    final List<String> list = sources.toList(growable: false)..sort();
    return list;
  }

  Future<void> _openFilters() async {
    final _DrillFilters? next = await showNoboSheet<_DrillFilters>(
      context: context,
      expand: true,
      builder: (BuildContext ctx) => _DrillFiltersSheet(
        filters: _filters,
        reps: widget.reps,
        stages: _stageOptions,
        campaigns: _campaignOptions,
        sources: _sourceOptions,
      ),
    );
    if (next == null) return;
    setState(() {
      _filters = next;
      _page = 0;
    });
  }

  Future<void> _openSort() async {
    final _DrillSort? next = await showNoboSheet<_DrillSort>(
      context: context,
      builder: (BuildContext ctx) => _SortSheet(current: _sort),
    );
    if (next == null) return;
    setState(() {
      _sort = next;
      _page = 0;
    });
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final List<_Lead> filtered = _filtered;
    final int pages =
        filtered.isEmpty ? 1 : (filtered.length / _pageSize).ceil();
    final int safePage = _page.clamp(0, pages - 1);
    final int startIndex = safePage * _pageSize;
    final int endIndex = (startIndex + _pageSize).clamp(0, filtered.length);
    final List<_Lead> visible = filtered.sublist(startIndex, endIndex);

    return Scaffold(
      backgroundColor: c.canvas,
      appBar: AppBar(
        backgroundColor: c.canvas,
        surfaceTintColor: Colors.transparent,
        leading: IconButton(
          icon: Icon(
            NoboPlatform.isIOS
                ? Icons.arrow_back_ios_new_rounded
                : Icons.arrow_back_rounded,
            size: 20,
          ),
          tooltip: 'Back',
          onPressed: () => Navigator.of(context).maybePop(),
        ),
        title: Text(
          widget.title,
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
          style: NoboType.bodyStrong.copyWith(color: c.ink),
        ),
        actions: <Widget>[
          IconButton(
            tooltip: _view == _DrillView.list
                ? 'Switch to cards'
                : 'Switch to list',
            icon: Icon(
              _view == _DrillView.list
                  ? Icons.view_agenda_outlined
                  : Icons.view_module_outlined,
              size: 20,
            ),
            onPressed: () => setState(() {
              _view = _view == _DrillView.list
                  ? _DrillView.cards
                  : _DrillView.list;
            }),
          ),
          IconButton(
            tooltip: 'Sort',
            icon: const Icon(Icons.swap_vert_rounded, size: 20),
            onPressed: () => unawaited(_openSort()),
          ),
          Stack(
            alignment: Alignment.center,
            children: <Widget>[
              IconButton(
                tooltip: 'Filters',
                icon: const Icon(Icons.filter_list_rounded, size: 20),
                onPressed: () => unawaited(_openFilters()),
              ),
              if (_filters.activeCount > 0)
                Positioned(
                  right: 6,
                  top: 6,
                  child: NoboBadge(count: _filters.activeCount),
                ),
            ],
          ),
        ],
      ),
      body: Column(
        children: <Widget>[
          Padding(
            padding: const EdgeInsets.fromLTRB(
              NoboSpace.gutter,
              NoboSpace.sm,
              NoboSpace.gutter,
              NoboSpace.sm,
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Row(
                  children: <Widget>[
                    NoboPill(
                      label: '${widget.leads.length} Leads',
                      tone: NoboPillTone.brand,
                      dense: true,
                    ),
                    const SizedBox(width: NoboSpace.sm),
                    Expanded(
                      child: Text(
                        widget.subtitle,
                        maxLines: 2,
                        style: NoboType.caption.copyWith(color: c.inkSecondary),
                      ),
                    ),
                  ],
                ),
              ],
            ),
          ),
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: NoboSpace.gutter),
            child: PwaSearchField(
              hint: 'Filter leads by name, phone, stage, notes…',
              controller: _query,
              onChanged: (_) => setState(() => _page = 0),
              trailing: _query.text.isEmpty
                  ? null
                  : NoboIconButton(
                      icon: Icons.close_rounded,
                      size: 30,
                      tooltip: 'Clear search',
                      onPressed: () {
                        _query.clear();
                        setState(() => _page = 0);
                      },
                    ),
            ),
          ),
          if (_filters.activeCount > 0)
            Padding(
              padding: const EdgeInsets.fromLTRB(
                NoboSpace.gutter,
                NoboSpace.sm,
                NoboSpace.gutter,
                0,
              ),
              child: _ActiveFilterChips(
                filters: _filters,
                reps: widget.reps,
                onChanged: (_DrillFilters next) => setState(() {
                  _filters = next;
                  _page = 0;
                }),
              ),
            ),
          Padding(
            padding: const EdgeInsets.fromLTRB(
              NoboSpace.gutter,
              NoboSpace.sm,
              NoboSpace.gutter,
              NoboSpace.sm,
            ),
            child: Row(
              children: <Widget>[
                Expanded(
                  child: Text(
                    filtered.isEmpty
                        ? '0 leads found'
                        : 'Showing ${startIndex + 1}–$endIndex of '
                              '${filtered.length}',
                    style: NoboType.caption.copyWith(color: c.inkSecondary),
                  ),
                ),
                NoboPill(
                  label: _sort.label,
                  tone: NoboPillTone.neutral,
                  dense: true,
                  icon: Icons.swap_vert_rounded,
                ),
              ],
            ),
          ),
          Padding(
            padding: const EdgeInsets.fromLTRB(
              NoboSpace.gutter,
              0,
              NoboSpace.gutter,
              NoboSpace.sm,
            ),
            child: NoboSegmented<int>(
              segments: const <({int value, String label})>[
                (value: 25, label: '25 / page'),
                (value: 50, label: '50 / page'),
                (value: 100, label: '100 / page'),
              ],
              selected: _pageSize,
              onChanged: (int next) => setState(() {
                _pageSize = next;
                _page = 0;
              }),
            ),
          ),
          Divider(height: 1, color: c.hairline),
          Expanded(
            child: filtered.isEmpty
                ? NoboEmptyState(
                    title: _filters.activeCount > 0
                        ? 'No leads match these filters'
                        : 'No leads in this list',
                    message: _filters.activeCount > 0
                        ? 'The filters are narrower than the list this tile '
                              'counts. Reset them to see all '
                              '${widget.leads.length} leads again.'
                        : 'Nothing landed in this bucket for the selected '
                              'duration. Try a wider range on the Analytics '
                              'screen.',
                    icon: Icons.filter_alt_off_rounded,
                    actionLabel: _filters.activeCount > 0
                        ? 'Reset all filters'
                        : null,
                    onAction: _filters.activeCount > 0
                        ? () => setState(() {
                            _filters = _DrillFilters.none;
                            _page = 0;
                          })
                        : null,
                  )
                : ListView.separated(
                    padding: const EdgeInsets.fromLTRB(
                      NoboSpace.gutter,
                      NoboSpace.md,
                      NoboSpace.gutter,
                      NoboSpace.xxxl,
                    ),
                    itemCount: visible.length,
                    separatorBuilder: (BuildContext _, int _) =>
                        const SizedBox(height: NoboSpace.sm),
                    itemBuilder: (BuildContext context, int i) {
                      final _Lead lead = visible[i];
                      return _view == _DrillView.list
                          ? _LeadListTile(
                              lead: lead,
                              repName: _repName(lead.assigneeId),
                            )
                          : _LeadCardTile(
                              lead: lead,
                              repName: _repName(lead.assigneeId),
                            );
                    },
                  ),
          ),
          if (pages > 1)
            Container(
              decoration: BoxDecoration(
                color: c.surface,
                border: Border(top: BorderSide(color: c.border)),
              ),
              padding: const EdgeInsets.symmetric(
                horizontal: NoboSpace.gutter,
                vertical: NoboSpace.sm,
              ),
              child: SafeArea(
                top: false,
                child: Row(
                  children: <Widget>[
                    NoboButton(
                      label: 'Prev',
                      variant: NoboButtonVariant.outline,
                      size: NoboButtonSize.small,
                      icon: Icons.chevron_left_rounded,
                      onPressed: safePage == 0
                          ? null
                          : () => setState(() => _page = safePage - 1),
                    ),
                    Expanded(
                      child: Text(
                        '${safePage + 1} / $pages',
                        textAlign: TextAlign.center,
                        style: NoboType.label.copyWith(color: c.ink),
                      ),
                    ),
                    NoboButton(
                      label: 'Next',
                      variant: NoboButtonVariant.outline,
                      size: NoboButtonSize.small,
                      trailingIcon: Icons.chevron_right_rounded,
                      onPressed: safePage >= pages - 1
                          ? null
                          : () => setState(() => _page = safePage + 1),
                    ),
                  ],
                ),
              ),
            ),
        ],
      ),
    );
  }

  String _repName(String? assigneeId) {
    if (assigneeId == null) return 'Unassigned';
    for (final _Rep rep in widget.reps) {
      if (rep.id == assigneeId) return rep.name;
    }
    return 'Unassigned';
  }
}


/// The web modal's "Active Filters" chip row.
class _ActiveFilterChips extends StatelessWidget {
  const _ActiveFilterChips({
    required this.filters,
    required this.reps,
    required this.onChanged,
  });

  final _DrillFilters filters;
  final List<_Rep> reps;
  final ValueChanged<_DrillFilters> onChanged;

  String _repLabel() {
    if (filters.agentId == null) return 'Agent';
    if (filters.agentId!.isEmpty) return 'Agent: Unassigned';
    for (final _Rep rep in reps) {
      if (rep.id == filters.agentId) return 'Agent: ${rep.name}';
    }
    return 'Agent: ${filters.agentId}';
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final List<Widget> chips = <Widget>[
      if (filters.agentId != null)
        _FilterChip(
          label: _repLabel(),
          tone: c.primary,
          onClear: () => onChanged(filters.copyWith(agentId: null)),
        ),
      if (filters.schedule != _ScheduleFilter.all)
        _FilterChip(
          label: 'Schedule: ${filters.schedule.label}',
          tone: c.accent,
          onClear: () => onChanged(
            filters.copyWith(schedule: _ScheduleFilter.all),
          ),
        ),
      if (filters.dnp != _DnpFilter.all)
        _FilterChip(
          label: 'DNP: ${filters.dnp.label}',
          tone: c.danger,
          onClear: () => onChanged(filters.copyWith(dnp: _DnpFilter.all)),
        ),
      if (filters.single != null)
        _FilterChip(
          label: 'Date: ${_isoDay(filters.single!)}',
          tone: c.info,
          onClear: () => onChanged(filters.copyWith(single: null)),
        ),
      if (filters.start != null && filters.end != null)
        _FilterChip(
          label: 'Date: ${_isoDay(filters.start!)} → ${_isoDay(filters.end!)}',
          tone: c.info,
          onClear: () =>
              onChanged(filters.copyWith(start: null, end: null)),
        ),
      if (filters.single == null &&
          (filters.start == null || filters.end == null) &&
          filters.preset != _DatePreset.all)
        _FilterChip(
          label: 'Date: ${filters.preset.label}',
          tone: c.info,
          onClear: () => onChanged(filters.copyWith(preset: _DatePreset.all)),
        ),
      if (filters.campaign != null)
        _FilterChip(
          label: 'Campaign: ${filters.campaign}',
          tone: c.primary,
          onClear: () => onChanged(filters.copyWith(campaign: null)),
        ),
      if (filters.source != null)
        _FilterChip(
          label: 'Source: ${filters.source}',
          tone: c.accent,
          onClear: () => onChanged(filters.copyWith(source: null)),
        ),
      if (filters.stage != null)
        _FilterChip(
          label: 'Stage: ${filters.stage}',
          tone: c.inkSecondary,
          onClear: () => onChanged(filters.copyWith(stage: null)),
        ),
    ];

    return SizedBox(
      height: 30,
      child: ListView.separated(
        scrollDirection: Axis.horizontal,
        padding: EdgeInsets.zero,
        itemCount: chips.length + 1,
        separatorBuilder: (BuildContext _, int _) =>
            const SizedBox(width: 6),
        itemBuilder: (BuildContext context, int i) {
          if (i == chips.length) {
            return GestureDetector(
              onTap: () => onChanged(_DrillFilters.none),
              behavior: HitTestBehavior.opaque,
              child: Center(
                child: Text(
                  'Reset all',
                  style: NoboType.caption.copyWith(
                    color: c.danger,
                    fontWeight: FontWeight.w700,
                  ),
                ),
              ),
            );
          }
          return chips[i];
        },
      ),
    );
  }
}

class _FilterChip extends StatelessWidget {
  const _FilterChip({
    required this.label,
    required this.tone,
    required this.onClear,
  });

  final String label;
  final Color tone;
  final VoidCallback onClear;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return GestureDetector(
      onTap: onClear,
      behavior: HitTestBehavior.opaque,
      child: Center(
        child: Container(
          padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
          decoration: BoxDecoration(
            color: tone.withValues(alpha: 0.10),
            borderRadius: NoboRadius.rPill,
            border: Border.all(color: tone.withValues(alpha: 0.32)),
          ),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              ConstrainedBox(
                constraints: const BoxConstraints(maxWidth: 180),
                child: Text(
                  label,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: NoboType.caption.copyWith(
                    color: c.ink,
                    fontWeight: FontWeight.w600,
                  ),
                ),
              ),
              const SizedBox(width: 4),
              Icon(Icons.close_rounded, size: 12, color: tone),
            ],
          ),
        ),
      ),
    );
  }
}

/// The drill-down's filter drawer, mirroring the web modal's CRM filter set.
class _DrillFiltersSheet extends StatefulWidget {
  const _DrillFiltersSheet({
    required this.filters,
    required this.reps,
    required this.stages,
    required this.campaigns,
    required this.sources,
  });

  final _DrillFilters filters;
  final List<_Rep> reps;
  final List<String> stages;
  final List<String> campaigns;
  final List<String> sources;

  @override
  State<_DrillFiltersSheet> createState() => _DrillFiltersSheetState();
}

class _DrillFiltersSheetState extends State<_DrillFiltersSheet> {
  late _DrillFilters _draft = widget.filters;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;

    return Column(
      mainAxisSize: MainAxisSize.min,
      children: <Widget>[
        NoboSheetHeader(
          title: 'Lead filters',
          subtitle: _draft.activeCount == 0
              ? 'Narrow the list the same way the CRM does.'
              : '${_draft.activeCount} filter'
                    '${_draft.activeCount == 1 ? '' : 's'} applied',
          onClose: () => Navigator.of(context).pop(),
          trailing: TextButton(
            onPressed: () => setState(() => _draft = _DrillFilters.none),
            child: Text(
              'Clear all',
              style: NoboType.label.copyWith(color: c.danger),
            ),
          ),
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
              SearchableSelect<String>(
                label: 'Assigned agent',
                hint: 'All team members',
                value: _draft.agentId,
                options: <SelectOption<String>>[
                  const SelectOption<String>(
                    value: '',
                    label: 'Unassigned only',
                  ),
                  for (final _Rep rep in widget.reps)
                    SelectOption<String>(
                      value: rep.id,
                      label: rep.name,
                      subtitle: rep.role,
                    ),
                ],
                onChanged: (String? id) =>
                    setState(() => _draft = _draft.copyWith(agentId: id)),
              ),
              const SizedBox(height: NoboSpace.md),
              SearchableSelect<_ScheduleFilter>(
                label: 'Action schedule',
                hint: 'All next actions',
                value: _draft.schedule,
                options: _ScheduleFilter.values
                    .map(
                      (_ScheduleFilter value) => SelectOption<_ScheduleFilter>(
                        value: value,
                        label: value.label,
                      ),
                    )
                    .toList(growable: false),
                onChanged: (_ScheduleFilter? value) => setState(
                  () => _draft = _draft.copyWith(
                    schedule: value ?? _ScheduleFilter.all,
                  ),
                ),
              ),
              const SizedBox(height: NoboSpace.md),
              SearchableSelect<_DnpFilter>(
                label: 'DNP status',
                hint: 'All leads',
                value: _draft.dnp,
                options: _DnpFilter.values
                    .map(
                      (_DnpFilter value) => SelectOption<_DnpFilter>(
                        value: value,
                        label: value.label,
                      ),
                    )
                    .toList(growable: false),
                onChanged: (_DnpFilter? value) => setState(
                  () => _draft = _draft.copyWith(dnp: value ?? _DnpFilter.all),
                ),
              ),
              const SizedBox(height: NoboSpace.md),
              SearchableSelect<_DatePreset>(
                label: 'Date',
                hint: 'All time',
                value: _draft.preset,
                options: _DatePreset.values
                    .map(
                      (_DatePreset value) => SelectOption<_DatePreset>(
                        value: value,
                        label: value.label,
                      ),
                    )
                    .toList(growable: false),
                onChanged: (_DatePreset? value) => setState(
                  () => _draft = _draft.copyWith(
                    preset: value ?? _DatePreset.all,
                  ),
                ),
              ),
              const SizedBox(height: NoboSpace.sm),
              _DateField(
                label: 'Custom day',
                value: _draft.single,
                onTap: () async {
                  final DateTime? picked = await _pickCalendarDay(
                    context,
                    _draft.single,
                  );
                  if (picked == null) return;
                  setState(
                    () => _draft = _draft.copyWith(
                      single: picked,
                      start: null,
                      end: null,
                    ),
                  );
                },
              ),
              const SizedBox(height: NoboSpace.sm),
              _DateField(
                label: 'Range from',
                value: _draft.start,
                onTap: () async {
                  final DateTime? picked = await _pickCalendarDay(
                    context,
                    _draft.start,
                  );
                  if (picked == null) return;
                  setState(
                    () => _draft = _draft.copyWith(
                      start: picked,
                      single: null,
                    ),
                  );
                },
              ),
              const SizedBox(height: NoboSpace.sm),
              _DateField(
                label: 'Range to',
                value: _draft.end,
                onTap: () async {
                  final DateTime? picked = await _pickCalendarDay(
                    context,
                    _draft.end,
                  );
                  if (picked == null) return;
                  setState(
                    () => _draft = _draft.copyWith(end: picked, single: null),
                  );
                },
              ),
              const SizedBox(height: NoboSpace.md),
              SearchableSelect<String>(
                label: 'Campaign',
                hint: 'All campaigns',
                value: _draft.campaign,
                options: <SelectOption<String>>[
                  for (final String campaign in widget.campaigns)
                    SelectOption<String>(value: campaign, label: campaign),
                ],
                onChanged: (String? value) =>
                    setState(() => _draft = _draft.copyWith(campaign: value)),
              ),
              const SizedBox(height: NoboSpace.md),
              SearchableSelect<String>(
                label: 'Lead form / source',
                hint: 'All forms / sources',
                value: _draft.source,
                options: <SelectOption<String>>[
                  for (final String source in widget.sources)
                    SelectOption<String>(value: source, label: source),
                ],
                onChanged: (String? value) =>
                    setState(() => _draft = _draft.copyWith(source: value)),
              ),
              const SizedBox(height: NoboSpace.md),
              SearchableSelect<String>(
                label: 'Stage',
                hint: 'All stages',
                value: _draft.stage,
                options: <SelectOption<String>>[
                  for (final String stage in widget.stages)
                    SelectOption<String>(value: stage, label: stage),
                ],
                onChanged: (String? value) =>
                    setState(() => _draft = _draft.copyWith(stage: value)),
              ),
              const SizedBox(height: NoboSpace.lg),
              NoboButton(
                label: 'Apply filters',
                expand: true,
                onPressed: () => Navigator.of(context).pop(_draft),
              ),
              const SizedBox(height: NoboSpace.xl),
            ],
          ),
        ),
      ],
    );
  }
}

class _SortSheet extends StatelessWidget {
  const _SortSheet({required this.current});

  final _DrillSort current;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Column(
      mainAxisSize: MainAxisSize.min,
      children: <Widget>[
        NoboSheetHeader(
          title: 'Sort leads',
          onClose: () => Navigator.of(context).pop(),
        ),
        Flexible(
          child: ListView(
            shrinkWrap: true,
            children: <Widget>[
              for (final _DrillSort sort in _DrillSort.values)
                ListTile(
                  onTap: () => Navigator.of(context).pop(sort),
                  title: Text(
                    sort.label,
                    style: NoboType.body.copyWith(
                      color: sort == current ? c.primary : c.ink,
                      fontWeight: sort == current
                          ? FontWeight.w600
                          : FontWeight.w400,
                    ),
                  ),
                  trailing: sort == current
                      ? Icon(Icons.check_rounded, size: 19, color: c.primary)
                      : null,
                ),
            ],
          ),
        ),
        const SizedBox(height: NoboSpace.base),
      ],
    );
  }
}


// ---------------------------------------------------------------------------
// Lead rows inside the drill-down
// ---------------------------------------------------------------------------

/// The compact list row: who the lead is, its stage and rep, the last remark, the
/// next action, and the web app's own quick actions.
class _LeadListTile extends StatelessWidget {
  const _LeadListTile({required this.lead, required this.repName});

  final _Lead lead;
  final String repName;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return PwaCard(
      padding: const EdgeInsets.all(NoboSpace.md),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          _LeadHeadline(lead: lead, dense: true),
          const SizedBox(height: 6),
          Wrap(
            spacing: 6,
            runSpacing: 4,
            crossAxisAlignment: WrapCrossAlignment.center,
            children: <Widget>[
              _MiniPill(
                label: lead.stage,
                tone: c.primary,
              ),
              Text(
                'Rep: $repName',
                style: NoboType.caption.copyWith(color: c.inkTertiary),
              ),
            ],
          ),
          const SizedBox(height: 6),
          if (lead.lastRemark != null)
            Text(
              lead.lastRemark!,
              maxLines: 2,
              overflow: TextOverflow.ellipsis,
              style: NoboType.caption.copyWith(
                color: c.inkSecondary,
                fontStyle: FontStyle.italic,
              ),
            )
          else
            Text(
              'No remarks recorded',
              style: NoboType.caption.copyWith(
                color: c.inkTertiary,
                fontStyle: FontStyle.italic,
              ),
            ),
          const SizedBox(height: 6),
          _NextActionLine(lead: lead),
          const SizedBox(height: NoboSpace.sm),
          Divider(height: 1, color: c.hairline),
          const SizedBox(height: NoboSpace.sm),
          _LeadActions(lead: lead, compact: true),
        ],
      ),
    );
  }
}

/// The card row: the same lead with the score badge and airier spacing.
class _LeadCardTile extends StatelessWidget {
  const _LeadCardTile({required this.lead, required this.repName});

  final _Lead lead;
  final String repName;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return PwaCard(
      padding: const EdgeInsets.all(NoboSpace.base),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Expanded(child: _LeadHeadline(lead: lead, dense: false)),
              const SizedBox(width: NoboSpace.sm),
              LeadScoreBadge(score: lead.leadScore, dense: true),
            ],
          ),
          const SizedBox(height: NoboSpace.sm),
          Wrap(
            spacing: 6,
            runSpacing: 4,
            crossAxisAlignment: WrapCrossAlignment.center,
            children: <Widget>[
              _MiniPill(label: lead.stage, tone: c.primary),
              if (lead.isVisited)
                _MiniPill(label: 'Visited', tone: c.positive),
              _MiniPill(label: 'Rep: $repName', tone: c.inkTertiary),
            ],
          ),
          if (lead.lastRemark != null) ...<Widget>[
            const SizedBox(height: NoboSpace.sm),
            Container(
              width: double.infinity,
              padding: const EdgeInsets.all(NoboSpace.sm),
              decoration: BoxDecoration(
                color: c.cautionWash,
                borderRadius: NoboRadius.rSm,
              ),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Text(
                    'LAST REMARK',
                    style: NoboType.micro.copyWith(
                      color: c.caution,
                      fontSize: 9,
                      letterSpacing: 0.5,
                    ),
                  ),
                  const SizedBox(height: 2),
                  Text(
                    lead.lastRemark!,
                    maxLines: 3,
                    overflow: TextOverflow.ellipsis,
                    style: NoboType.caption.copyWith(
                      color: c.ink,
                      fontStyle: FontStyle.italic,
                    ),
                  ),
                ],
              ),
            ),
          ],
          const SizedBox(height: NoboSpace.sm),
          _NextActionLine(lead: lead),
          const SizedBox(height: NoboSpace.md),
          _LeadActions(lead: lead, compact: false),
        ],
      ),
    );
  }
}

class _LeadHeadline extends StatelessWidget {
  const _LeadHeadline({required this.lead, required this.dense});

  final _Lead lead;
  final bool dense;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        GestureDetector(
          onTap: () => context.push(Routes.lead(lead.id)),
          behavior: HitTestBehavior.opaque,
          child: Row(
            children: <Widget>[
              Flexible(
                child: Text(
                  lead.name,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: (dense ? NoboType.label : NoboType.bodyStrong)
                      .copyWith(color: c.ink, fontSize: dense ? 13.5 : 15.5),
                ),
              ),
              if (lead.lastStatusDnp) ...<Widget>[
                const SizedBox(width: 5),
                _MiniPill(label: 'DNP', tone: c.danger),
              ],
            ],
          ),
        ),
        const SizedBox(height: 1),
        Text(
          lead.phone ?? 'No phone',
          style: NoboType.caption.copyWith(color: c.inkSecondary),
        ),
      ],
    );
  }
}

class _NextActionLine extends StatelessWidget {
  const _NextActionLine({required this.lead});

  final _Lead lead;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final DateTime? next = lead.nextAction;
    if (next == null) {
      return Text(
        'No next action scheduled',
        style: NoboType.caption.copyWith(
          color: c.inkTertiary,
          fontStyle: FontStyle.italic,
        ),
      );
    }
    final String tone = isBeforeToday(next) ? 'Overdue' : timeAgo(next);
    return Row(
      children: <Widget>[
        _MiniPill(label: lead.nextActionKind.label, tone: c.info),
        const SizedBox(width: 6),
        Expanded(
          child: Text(
            '${fullDate(next)} · $tone',
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: NoboType.caption.copyWith(color: c.inkSecondary),
          ),
        ),
      ],
    );
  }
}

class _MiniPill extends StatelessWidget {
  const _MiniPill({required this.label, required this.tone});

  final String label;
  final Color tone;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
      decoration: BoxDecoration(
        color: tone.withValues(alpha: 0.10),
        borderRadius: NoboRadius.rXs,
      ),
      child: Text(
        label,
        maxLines: 1,
        overflow: TextOverflow.ellipsis,
        style: NoboType.caption.copyWith(
          color: tone,
          fontSize: 10,
          fontWeight: FontWeight.w700,
        ),
      ),
    );
  }
}

/// Full view · History · Followup · WhatsApp · Call — the web row's actions.
class _LeadActions extends ConsumerWidget {
  const _LeadActions({required this.lead, required this.compact});

  final _Lead lead;
  final bool compact;

  static String _digits(String? phone) =>
      (phone ?? '').replaceAll(RegExp(r'[^0-9]'), '');

  Future<void> _openFollowup(BuildContext context, WidgetRef ref) async {
    final bool saved = await showUpdateFollowupSheet(
      context: context,
      ref: ref,
      leadId: lead.id,
      leadName: lead.name,
      current: lead.nextAction,
    );
    if (!saved) return;
    ref.invalidate(leadsProvider);
  }

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final NoboColors c = context.nobo;
    final String digits = _digits(lead.phone);

    return Wrap(
      spacing: 6,
      runSpacing: 6,
      children: <Widget>[
        _ActionButton(
          label: 'Full view',
          icon: Icons.open_in_new_rounded,
          tone: c.primary,
          onTap: () => context.push(Routes.lead(lead.id)),
        ),
        _ActionButton(
          label: 'History',
          icon: Icons.history_rounded,
          tone: c.inkSecondary,
          onTap: () => showLeadHistorySheet(
            context: context,
            leadId: lead.id,
            leadName: lead.name,
          ),
        ),
        _ActionButton(
          label: 'Followup',
          icon: Icons.sync_rounded,
          tone: c.onPrimary,
          filled: true,
          onTap: () => unawaited(_openFollowup(context, ref)),
        ),
        _ActionButton(
          label: 'WhatsApp',
          icon: Icons.chat_rounded,
          tone: NoboBrand.whatsappDark,
          enabled: digits.isNotEmpty,
          onTap: () => unawaited(
            _launchExternal(context, 'https://wa.me/$digits'),
          ),
        ),
        _ActionButton(
          label: 'Call',
          icon: Icons.call_rounded,
          tone: c.positive,
          enabled: digits.isNotEmpty,
          onTap: () => unawaited(_launchExternal(context, 'tel:$digits')),
        ),
      ],
    );
  }
}

class _ActionButton extends StatelessWidget {
  const _ActionButton({
    required this.label,
    required this.icon,
    required this.tone,
    required this.onTap,
    this.filled = false,
    this.enabled = true,
  });

  final String label;
  final IconData icon;
  final Color tone;
  final VoidCallback onTap;
  final bool filled;
  final bool enabled;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final Color background = !enabled
        ? c.surfaceSunken
        : filled
        ? c.primary
        : tone.withValues(alpha: 0.08);
    final Color foreground = !enabled
        ? c.inkTertiary
        : filled
        ? c.onPrimary
        : tone;

    return GestureDetector(
      onTap: enabled ? onTap : null,
      behavior: HitTestBehavior.opaque,
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 6),
        decoration: BoxDecoration(
          color: background,
          borderRadius: NoboRadius.rXs,
          border: Border.all(
            color: filled ? Colors.transparent : c.border,
          ),
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            Icon(icon, size: 13, color: foreground),
            const SizedBox(width: 4),
            Text(
              label,
              style: NoboType.caption.copyWith(
                color: foreground,
                fontSize: 11,
                fontWeight: FontWeight.w700,
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// Opens a phone or WhatsApp link, swallowing "no such app" the way the CRM
/// screen does.
Future<void> _launchExternal(BuildContext context, String url) async {
  final Uri? uri = Uri.tryParse(url);
  if (uri == null) return;
  try {
    final bool opened = await launchUrl(uri, mode: LaunchMode.externalApplication);
    if (!opened && context.mounted) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(
          content: Text('No app on this phone could open that link.'),
          behavior: SnackBarBehavior.floating,
        ),
      );
    }
  } catch (_) {
    if (!context.mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(
      const SnackBar(
        content: Text('No app on this phone could open that link.'),
        behavior: SnackBarBehavior.floating,
      ),
    );
  }
}
