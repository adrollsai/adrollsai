import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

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
import '../../data/repositories/nobo_failure.dart';

/// AUDIENCE GROUPS — the native port of `/dashboard/audiences`
/// ("Audience Group Maker").
///
/// A saved audience is a named set of lead filters that the WhatsApp broadcasts,
/// the AI voice campaigns and the flows all select on. The web page lets an owner
/// build one by picking campaigns, lead forms, stages, sources and a date range,
/// watch a live count while they do it, inspect who is in it afterwards, and
/// re-sync it when new leads arrive.
///
/// Everything that decides *membership* stays on the server, so the app calls the
/// same three routes the web app calls and cannot drift from it:
///
///   GET  /api/audiences              — the saved groups
///   POST /api/audiences              — create (no `id`) or re-sync (with `id`)
///   POST /api/audiences/count        — the live count and a member preview
///   GET  /api/crm/audiences/metadata — the campaign/form/stage/source vocabulary
///
/// The only thing that does not go through those routes is deletion, because the
/// HTTP client this app ships with has no DELETE verb; see
/// [WorkspaceRepository.deleteAudienceGroup] for why the row is removed through
/// PostgREST instead, scoped to the signed-in owner.
class AudiencesScreen extends ConsumerStatefulWidget {
  const AudiencesScreen({super.key});

  @override
  ConsumerState<AudiencesScreen> createState() => _AudiencesScreenState();
}

class _AudiencesScreenState extends ConsumerState<AudiencesScreen> {
  final TextEditingController _search = TextEditingController();

  bool _loading = true;
  Object? _error;
  List<_Audience> _audiences = const <_Audience>[];
  _AudienceMetadata _metadata = const _AudienceMetadata();
  String _query = '';
  String? _busyId;

  @override
  void initState() {
    super.initState();
    if (ref.read(demoModeProvider)) {
      _loading = false;
    } else {
      // No leading setState here: `_loading` already starts true, and setState
      // must not run while initState is still on the stack.
      unawaited(_load(first: true));
    }
  }

  @override
  void dispose() {
    _search.dispose();
    super.dispose();
  }

  // ---------------------------------------------------------------------
  // Data
  // ---------------------------------------------------------------------

  Future<void> _load({bool first = false}) async {
    if (!first && mounted) {
      setState(() {
        if (_audiences.isEmpty) {
          _loading = true;
        }
        _error = null;
      });
    }

    try {
      final Map<String, dynamic> list = await ref
          .read(noboHttpProvider)
          .getJson('/api/audiences');
      // The filter vocabulary is a convenience: if that one route is down the
      // saved groups still list, they simply cannot be edited.
      _AudienceMetadata metadata = _metadata;
      try {
        final Map<String, dynamic> meta = await ref
            .read(noboHttpProvider)
            .getJson('/api/crm/audiences/metadata');
        metadata = _AudienceMetadata.fromJson(meta);
      } catch (_) {
        // Keep whatever vocabulary we already had.
      }
      if (!mounted) return;
      setState(() {
        _audiences = _readAudiences(list);
        _metadata = metadata;
        _loading = false;
        _error = null;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = e;
        _loading = false;
      });
    }
  }

  static List<_Audience> _readAudiences(Map<String, dynamic> json) {
    final Object? rows = json['audiences'];
    if (rows is! List) {
      throw const NoboFailure(
        NoboFailureKind.server,
        'The audience list came back in a shape this app does not understand.',
      );
    }
    return rows
        .whereType<Map<String, dynamic>>()
        .map(_Audience.fromJson)
        .where((_Audience a) => a.id.isNotEmpty)
        .toList(growable: false);
  }

  Future<void> _openBuilder({_Audience? existing}) async {
    final String? message = await showNoboSheet<String>(
      context: context,
      builder: (BuildContext ctx) => _AudienceBuilderSheet(
        metadata: _metadata,
        existing: existing,
      ),
    );
    if (message == null || !mounted) return;
    _snack(message);
    await _load();
  }

  Future<void> _showMembers(_Audience audience) async {
    await showNoboSheet<void>(
      context: context,
      builder: (BuildContext ctx) => _MembersSheet(audience: audience),
    );
  }

  /// Re-evaluates an existing group. The web app does this by re-posting the
  /// group's own filters with its `id`, which re-tags the matching leads and
  /// rewrites the stored count.
  Future<void> _sync(_Audience audience) async {
    setState(() => _busyId = audience.id);
    try {
      final Map<String, dynamic> json = await ref
          .read(noboHttpProvider)
          .postJson('/api/audiences', <String, dynamic>{
            'id': audience.id,
            'name': audience.name,
            'description': audience.description,
            'filters': audience.filters.toJson(),
          });
      if (!mounted) return;
      final Object? saved = json['audience'];
      final int count = saved is Map<String, dynamic>
          ? _int(saved['leadCount'])
          : audience.leadCount;
      setState(() => _busyId = null);
      _snack('“${audience.name}” refreshed · $count leads.');
      await _load();
    } catch (e) {
      if (!mounted) return;
      setState(() => _busyId = null);
      _snack(mapError(e).message);
    }
  }

  Future<void> _delete(_Audience audience) async {
    final bool ok = await showNoboConfirm(
      context: context,
      title: 'Delete “${audience.name}”?',
      message:
          'The saved group and its filter rules are removed. The leads '
          'themselves stay in your CRM — only the group disappears.',
      confirmLabel: 'Delete',
      destructive: true,
    );
    if (!ok || !mounted) return;

    setState(() => _busyId = audience.id);
    try {
      await ref.read(workspaceRepositoryProvider).deleteAudienceGroup(
        audience.id,
      );
      if (!mounted) return;
      setState(() {
        _audiences = _audiences
            .where((_Audience a) => a.id != audience.id)
            .toList(growable: false);
        _busyId = null;
      });
      _snack('Audience group deleted.');
    } catch (e) {
      if (!mounted) return;
      setState(() => _busyId = null);
      _snack(mapError(e).message);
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
          duration: const Duration(seconds: 4),
        ),
      );
  }

  // ---------------------------------------------------------------------
  // Build
  // ---------------------------------------------------------------------

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final bool demo = ref.watch(demoModeProvider);
    final String query = _query.toLowerCase();
    final List<_Audience> visible = query.isEmpty
        ? _audiences
        : _audiences
              .where(
                (_Audience a) =>
                    a.name.toLowerCase().contains(query) ||
                    a.description.toLowerCase().contains(query),
              )
              .toList(growable: false);

    return Scaffold(
      backgroundColor: c.canvas,
      appBar: AppBar(
        leading: IconButton(
          icon: Icon(
            NoboPlatform.isIOS
                ? Icons.arrow_back_ios_new_rounded
                : Icons.arrow_back_rounded,
            size: 20,
          ),
          onPressed: () => context.pop(),
          tooltip: 'Back',
        ),
        title: Text(
          'Audience Groups',
          style: NoboType.bodyStrong.copyWith(color: c.ink),
        ),
        actions: <Widget>[
          IconButton(
            icon: const Icon(Icons.refresh_rounded, size: 20),
            onPressed: demo ? null : () => unawaited(_load()),
            tooltip: 'Refresh',
          ),
          IconButton(
            icon: const Icon(Icons.add_rounded, size: 22),
            onPressed: demo ? null : () => unawaited(_openBuilder()),
            tooltip: 'New audience group',
          ),
        ],
      ),
      body: RefreshIndicator(
        color: c.primary,
        backgroundColor: c.surface,
        onRefresh: demo ? () async {} : _load,
        child: ListView(
          physics: const AlwaysScrollableScrollPhysics(),
          padding: const EdgeInsets.fromLTRB(
            NoboSpace.gutter,
            NoboSpace.sm,
            NoboSpace.gutter,
            NoboSpace.giant,
          ),
          children: <Widget>[
            if (demo)
              _demoState()
            else if (_loading && _audiences.isEmpty)
              const SizedBox(
                height: 260,
                child: NoboLoading(label: 'Loading your audience groups…'),
              )
            else if (_error != null && _audiences.isEmpty)
              NoboErrorState(
                error: _error!,
                onRetry: () => unawaited(_load(first: true)),
              )
            else ...<Widget>[
              // A failed refresh keeps the groups already loaded and states the
              // failure above them, rather than replacing the page with an error.
              if (_error != null && _audiences.isNotEmpty) ...<Widget>[
                NoboInlineError(message: mapError(_error!).message),
                const SizedBox(height: NoboSpace.base),
              ],
              _metrics(c),
              const SizedBox(height: NoboSpace.base),
              NoboCard(
                padding: const EdgeInsets.symmetric(
                  horizontal: NoboSpace.md,
                  vertical: NoboSpace.xs,
                ),
                child: NoboTextField(
                  controller: _search,
                  hint: 'Search saved audience groups…',
                  prefixIcon: Icons.search_rounded,
                  onChanged: (String value) =>
                      setState(() => _query = value.trim()),
                  suffix: _query.isEmpty
                      ? null
                      : IconButton(
                          onPressed: () {
                            _search.clear();
                            setState(() => _query = '');
                          },
                          icon: Icon(
                            Icons.close_rounded,
                            size: 17,
                            color: c.inkTertiary,
                          ),
                          tooltip: 'Clear search',
                        ),
                ),
              ),
              const SizedBox(height: NoboSpace.base),
              if (_audiences.isEmpty)
                NoboEmptyState(
                  icon: Icons.groups_outlined,
                  title: 'No audience groups yet',
                  message:
                      'An audience group bundles leads from a campaign, a '
                      'stage, a source or a date range into one list you can '
                      'reuse across WhatsApp, voice calling and flows.',
                  actionLabel: 'Create your first group',
                  onAction: () => unawaited(_openBuilder()),
                )
              else if (visible.isEmpty)
                NoboEmptyState(
                  icon: Icons.search_off_rounded,
                  title: 'No group matches that search',
                  message:
                      'Nothing saved is called or described as “$_query”. '
                      'Clear the search to see all ${_audiences.length} groups.',
                  actionLabel: 'Clear search',
                  onAction: () {
                    _search.clear();
                    setState(() => _query = '');
                  },
                )
              else
                for (final _Audience audience in visible) ...<Widget>[
                  _AudienceCard(
                    audience: audience,
                    busy: _busyId == audience.id,
                    anyBusy: _busyId != null,
                    onOpen: () => unawaited(_showMembers(audience)),
                    onEdit: () => unawaited(_openBuilder(existing: audience)),
                    onSync: () => unawaited(_sync(audience)),
                    onDelete: () => unawaited(_delete(audience)),
                  ),
                  const SizedBox(height: NoboSpace.md),
                ],
              if (_audiences.isNotEmpty) ...<Widget>[
                const SizedBox(height: NoboSpace.xs),
                NoboButton(
                  label: 'Create audience group',
                  icon: Icons.add_rounded,
                  expand: true,
                  onPressed: () => unawaited(_openBuilder()),
                ),
                const SizedBox(height: NoboSpace.md),
                Text(
                  'Audience groups are what the WhatsApp broadcasts, the AI '
                  'voice campaigns and the flows select their contacts from, '
                  'so a group only needs building once.',
                  textAlign: TextAlign.center,
                  style: NoboType.caption.copyWith(
                    color: c.inkTertiary,
                    fontSize: 11,
                    height: 1.5,
                  ),
                ),
              ],
            ],
          ],
        ),
      ),
    );
  }

  Widget _metrics(NoboColors c) {
    final int leads = _metadata.totalLeads;
    return Row(
      children: <Widget>[
        Expanded(
          child: _Metric(
            icon: Icons.layers_outlined,
            value: '${_audiences.length}',
            label: 'Groups',
            tint: c.primary,
            wash: c.primaryWash,
          ),
        ),
        const SizedBox(width: NoboSpace.sm),
        Expanded(
          child: _Metric(
            icon: Icons.people_outline_rounded,
            value: '$leads',
            label: 'Leads',
            tint: c.positive,
            wash: c.positiveWash,
          ),
        ),
        const SizedBox(width: NoboSpace.sm),
        Expanded(
          child: _Metric(
            icon: Icons.campaign_outlined,
            value: '${_metadata.campaigns.length}',
            label: 'Campaigns',
            tint: c.accent,
            wash: c.accentWash,
          ),
        ),
      ],
    );
  }

  Widget _demoState() {
    return const NoboEmptyState(
      icon: Icons.groups_outlined,
      title: 'Audience groups need your live account',
      message:
          'This build is running on the demo workspace, so there is no backend '
          'to read saved groups from. Sign in with your own account to build '
          'segments for WhatsApp, voice calling and flows.',
    );
  }
}

// ---------------------------------------------------------------------------
// List pieces
// ---------------------------------------------------------------------------

class _Metric extends StatelessWidget {
  const _Metric({
    required this.icon,
    required this.value,
    required this.label,
    required this.tint,
    required this.wash,
  });

  final IconData icon;
  final String value;
  final String label;
  final Color tint;
  final Color wash;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return NoboCard(
      padding: const EdgeInsets.all(NoboSpace.md),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Container(
            width: 26,
            height: 26,
            decoration: BoxDecoration(
              color: wash,
              borderRadius: NoboRadius.rXs,
            ),
            child: Icon(icon, size: 14, color: tint),
          ),
          const SizedBox(height: NoboSpace.sm),
          Text(
            value,
            style: NoboType.numeric(
              NoboType.headline,
            ).copyWith(color: c.ink, fontSize: 19),
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
          ),
          Text(
            label.toUpperCase(),
            style: NoboType.micro.copyWith(
              color: c.inkTertiary,
              fontSize: 8.5,
              letterSpacing: 0.4,
            ),
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
          ),
        ],
      ),
    );
  }
}

/// One saved group: name, size, a plain-language summary of its rules, and the
/// four things you can do with it.
class _AudienceCard extends StatelessWidget {
  const _AudienceCard({
    required this.audience,
    required this.busy,
    required this.anyBusy,
    required this.onOpen,
    required this.onEdit,
    required this.onSync,
    required this.onDelete,
  });

  final _Audience audience;
  final bool busy;
  final bool anyBusy;
  final VoidCallback onOpen;
  final VoidCallback onEdit;
  final VoidCallback onSync;
  final VoidCallback onDelete;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final _AudienceFilters f = audience.filters;
    final bool all = f.matchMode == 'AND';

    return NoboCard(
      padding: EdgeInsets.zero,
      onTap: anyBusy ? null : onOpen,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Padding(
            padding: const EdgeInsets.fromLTRB(
              NoboSpace.base,
              NoboSpace.base,
              NoboSpace.base,
              NoboSpace.md,
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Expanded(
                      child: Text(
                        audience.name,
                        style: NoboType.subtitle.copyWith(
                          color: c.ink,
                          fontSize: 15.5,
                        ),
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                      ),
                    ),
                    const SizedBox(width: NoboSpace.sm),
                    NoboPill(
                      label: '${audience.leadCount} leads',
                      tone: NoboPillTone.positive,
                      dense: true,
                    ),
                  ],
                ),
                const SizedBox(height: 3),
                Text(
                  audience.description.isEmpty
                      ? 'Custom lead segment'
                      : audience.description,
                  style: NoboType.caption.copyWith(
                    color: audience.description.isEmpty
                        ? c.inkTertiary
                        : c.inkSecondary,
                    fontStyle: audience.description.isEmpty
                        ? FontStyle.italic
                        : FontStyle.normal,
                    height: 1.4,
                  ),
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                ),
                const SizedBox(height: NoboSpace.md),
                Wrap(
                  spacing: 6,
                  runSpacing: 6,
                  children: <Widget>[
                    NoboPill(
                      label: all ? 'Match all (AND)' : 'Match any (OR)',
                      tone: all ? NoboPillTone.accent : NoboPillTone.brand,
                      dense: true,
                    ),
                    if (f.campaigns.isNotEmpty)
                      NoboPill(
                        label: _countLabel(f.campaigns.length, 'campaign'),
                        dense: true,
                      ),
                    if (f.forms.isNotEmpty)
                      NoboPill(
                        label: _countLabel(f.forms.length, 'form'),
                        dense: true,
                      ),
                    if (f.pipelineStages.isNotEmpty)
                      NoboPill(
                        label: _countLabel(f.pipelineStages.length, 'stage'),
                        dense: true,
                      ),
                    if (f.sources.isNotEmpty)
                      NoboPill(
                        label: _countLabel(f.sources.length, 'source'),
                        dense: true,
                      ),
                    if (f.dateRange != 'all')
                      NoboPill(
                        label: _dateRangeLabel(f.dateRange),
                        dense: true,
                        tone: NoboPillTone.caution,
                      ),
                    if (audience.leadCount == 0)
                      const NoboPill(
                        label: 'No leads match yet',
                        dense: true,
                        tone: NoboPillTone.caution,
                      ),
                  ],
                ),
              ],
            ),
          ),
          Divider(height: 1, color: c.hairline),
          Padding(
            padding: const EdgeInsets.fromLTRB(
              NoboSpace.sm,
              NoboSpace.xs,
              NoboSpace.xs,
              NoboSpace.xs,
            ),
            child: Row(
              children: <Widget>[
                _MiniAction(
                  icon: Icons.visibility_outlined,
                  label: 'View leads',
                  tint: c.primary,
                  onTap: anyBusy ? null : onOpen,
                ),
                _MiniAction(
                  icon: Icons.edit_outlined,
                  label: 'Edit',
                  tint: c.inkSecondary,
                  onTap: anyBusy ? null : onEdit,
                ),
                _MiniAction(
                  icon: Icons.sync_rounded,
                  label: 'Sync',
                  tint: c.positive,
                  onTap: anyBusy ? null : onSync,
                  busy: busy,
                ),
                const Spacer(),
                NoboIconButton(
                  icon: Icons.delete_outline_rounded,
                  size: 34,
                  color: anyBusy ? c.inkTertiary : c.danger,
                  onPressed: anyBusy ? null : onDelete,
                  tooltip: 'Delete audience group',
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }

  static String _countLabel(int count, String noun) =>
      '$count $noun${count == 1 ? '' : 's'}';
}

class _MiniAction extends StatelessWidget {
  const _MiniAction({
    required this.icon,
    required this.label,
    required this.tint,
    this.onTap,
    this.busy = false,
  });

  final IconData icon;
  final String label;
  final Color tint;
  final VoidCallback? onTap;
  final bool busy;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final Color fg = onTap == null ? c.inkTertiary : tint;
    return Semantics(
      button: true,
      label: label.isEmpty ? 'Delete audience group' : label,
      child: InkWell(
        onTap: onTap,
        borderRadius: NoboRadius.rSm,
        child: Padding(
          padding: const EdgeInsets.symmetric(
            horizontal: NoboSpace.sm,
            vertical: 7,
          ),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              if (busy)
                NoboMarkLoader(size: 13, color: fg)
              else
                Icon(icon, size: 13, color: fg),
              if (label.isNotEmpty) ...<Widget>[
                const SizedBox(width: 4),
                Text(
                  label,
                  style: NoboType.caption.copyWith(
                    color: fg,
                    fontSize: 11.5,
                    fontWeight: FontWeight.w600,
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

// ---------------------------------------------------------------------------
// Builder sheet
// ---------------------------------------------------------------------------

/// Create or edit a group. The same controls as the web modal, stacked for a
/// phone: name, description, live count, match logic, then one multi-select per
/// filter family, then the date range and manual numbers.
class _AudienceBuilderSheet extends ConsumerStatefulWidget {
  const _AudienceBuilderSheet({required this.metadata, this.existing});

  final _AudienceMetadata metadata;
  final _Audience? existing;

  @override
  ConsumerState<_AudienceBuilderSheet> createState() =>
      _AudienceBuilderSheetState();
}

class _AudienceBuilderSheetState extends ConsumerState<_AudienceBuilderSheet> {
  /// The web app's fixed stage list, used until the workspace reports its own.
  static const List<String> _defaultStages = <String>[
    'New',
    'Contacted',
    'Interested',
    'Qualified',
    'Visit Planned',
    'Lost/NI',
  ];

  static const List<({String id, String label})> _ranges =
      <({String id, String label})>[
        (id: 'all', label: 'All time'),
        (id: '7d', label: 'Last 7 days'),
        (id: '30d', label: 'Last 30 days'),
        (id: '90d', label: 'Last 90 days'),
      ];

  late final TextEditingController _name = TextEditingController(
    text: widget.existing?.name ?? '',
  );
  late final TextEditingController _description = TextEditingController(
    text: widget.existing?.description ?? '',
  );
  late final TextEditingController _phones = TextEditingController();
  late final TextEditingController _campaignSearch = TextEditingController();
  late final TextEditingController _formSearch = TextEditingController();

  late final Set<String> _campaigns = <String>{
    ...?widget.existing?.filters.campaigns,
  };
  late final Set<String> _forms = <String>{...?widget.existing?.filters.forms};
  late final Set<String> _sources = <String>{
    ...?widget.existing?.filters.sources,
  };
  late final Set<String> _stages = <String>{
    ...?widget.existing?.filters.pipelineStages,
  };

  late String _matchMode = widget.existing?.filters.matchMode ?? 'OR';
  late String _dateRange = widget.existing?.filters.dateRange ?? 'all';

  Timer? _debounce;
  bool _counting = false;
  int? _count;
  List<_PreviewLead> _preview = const <_PreviewLead>[];
  bool _saving = false;
  String? _error;

  @override
  void initState() {
    super.initState();
    // The live meter is the first thing the sheet shows; evaluate once the
    // sheet is on screen rather than blocking its presentation.
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      unawaited(_evaluate());
    });
  }

  @override
  void dispose() {
    _debounce?.cancel();
    _name.dispose();
    _description.dispose();
    _phones.dispose();
    _campaignSearch.dispose();
    _formSearch.dispose();
    super.dispose();
  }

  Map<String, dynamic> _filtersJson() {
    return <String, dynamic>{
      'matchMode': _matchMode,
      'campaigns': _campaigns.toList(growable: false),
      'forms': _forms.toList(growable: false),
      'sources': _sources.toList(growable: false),
      'pipelineStages': _stages.toList(growable: false),
      // Carried through untouched: this screen has no picker for them, but an
      // edit must not silently drop rules the group already had.
      'propertyIds': widget.existing?.filters.propertyIds ?? const <String>[],
      'csvAudiences': widget.existing?.filters.csvAudiences ?? const <String>[],
      'dateRange': _dateRange,
      'startDate': widget.existing?.filters.startDate,
      'endDate': widget.existing?.filters.endDate,
    };
  }

  List<String> _phoneList() {
    return _phones.text
        .split(RegExp(r'[\n,]+'))
        .map((String p) => p.trim())
        .where((String p) => p.isNotEmpty)
        .toList(growable: false);
  }

  void _scheduleCount() {
    _debounce?.cancel();
    _debounce = Timer(const Duration(milliseconds: 350), () {
      if (!mounted) return;
      unawaited(_evaluate());
    });
  }

  Future<void> _evaluate() async {
    setState(() => _counting = true);
    try {
      final Map<String, dynamic> json = await ref
          .read(noboHttpProvider)
          .postJson('/api/audiences/count', <String, dynamic>{
            'filters': _filtersJson(),
            'manualPhoneNumbers': _phoneList(),
          });
      if (!mounted) return;
      setState(() {
        _count = _int(json['count']);
        _preview = _readPreview(json['previewLeads']);
        _counting = false;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() => _counting = false);
    }
  }

  static List<_PreviewLead> _readPreview(Object? rows) {
    if (rows is! List) return const <_PreviewLead>[];
    return rows
        .whereType<Map<String, dynamic>>()
        .map(_PreviewLead.fromJson)
        .toList(growable: false);
  }

  void _toggle(Set<String> target, String value) {
    setState(() {
      if (target.contains(value)) {
        target.remove(value);
      } else {
        target.add(value);
      }
    });
    _scheduleCount();
  }

  Future<void> _save() async {
    final String name = _name.text.trim();
    if (name.isEmpty) {
      setState(
        () => _error = 'Give the group a name so you can find it again.',
      );
      return;
    }

    setState(() {
      _saving = true;
      _error = null;
    });

    try {
      final Map<String, dynamic> json = await ref
          .read(noboHttpProvider)
          .postJson('/api/audiences', <String, dynamic>{
            if (widget.existing != null) 'id': widget.existing!.id,
            'name': name,
            'description': _description.text.trim(),
            'filters': _filtersJson(),
            'manualPhoneNumbers': _phoneList(),
          });
      if (!mounted) return;
      final String message =
          _strOrNull(json['message']) ?? 'Audience group “$name” saved.';
      Navigator.of(context).pop(message);
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _saving = false;
        _error = mapError(e).message;
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final bool editing = widget.existing != null;
    final String sample = _preview.isEmpty
        ? ''
        : _preview
              .take(2)
              .map((_PreviewLead lead) => lead.name)
              .join(' · ');

    return Padding(
      padding: EdgeInsets.only(
        bottom: MediaQuery.viewInsetsOf(context).bottom,
      ),
      child: SingleChildScrollView(
        padding: const EdgeInsets.fromLTRB(
          NoboSpace.gutter,
          0,
          NoboSpace.gutter,
          NoboSpace.xl,
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Row(
              children: <Widget>[
                Expanded(
                  child: Text(
                    editing ? 'Edit audience group' : 'New audience group',
                    style: NoboType.subtitle.copyWith(color: c.ink),
                  ),
                ),
                IconButton(
                  onPressed: () => Navigator.of(context).pop(),
                  icon: Icon(Icons.close_rounded, color: c.inkSecondary),
                  tooltip: 'Close',
                ),
              ],
            ),
            Text(
              'Pick the rules once. The group then selects the same contacts '
              'everywhere it is used.',
              style: NoboType.caption.copyWith(
                color: c.inkSecondary,
                height: 1.45,
              ),
            ),
            const SizedBox(height: NoboSpace.base),

            NoboTextField(
              controller: _name,
              label: 'Audience group name',
              hint: 'e.g. Anmol Avenue leads',
              textCapitalization: TextCapitalization.words,
              onChanged: (_) {
                if (_error != null) setState(() => _error = null);
              },
            ),
            const SizedBox(height: NoboSpace.md),
            NoboTextField(
              controller: _description,
              label: 'Description (optional)',
              hint: 'What this group is for',
              textCapitalization: TextCapitalization.sentences,
            ),
            const SizedBox(height: NoboSpace.base),

            _meter(c, sample),
            const SizedBox(height: NoboSpace.base),

            Text(
              'FILTER MATCHING LOGIC',
              style: NoboType.micro.copyWith(
                color: c.inkTertiary,
                fontSize: 9.5,
                letterSpacing: 0.7,
              ),
            ),
            const SizedBox(height: NoboSpace.sm),
            NoboSegmented<String>(
              selected: _matchMode,
              onChanged: (String value) {
                setState(() => _matchMode = value);
                _scheduleCount();
              },
              segments: const <({String value, String label})>[
                (value: 'OR', label: 'Match any (OR)'),
                (value: 'AND', label: 'Match all (AND)'),
              ],
            ),
            const SizedBox(height: NoboSpace.xs),
            Text(
              _matchMode == 'OR'
                  ? 'A lead joins if it matches any one of the filters below.'
                  : 'A lead joins only if it matches every filter family you '
                        'select.',
              style: NoboType.caption.copyWith(
                color: c.inkTertiary,
                fontSize: 11,
                height: 1.45,
              ),
            ),

            const SizedBox(height: NoboSpace.lg),
            _sectionTitle(c, 'Pipeline stages'),
            _chipWrap(
              values: widget.metadata.stages.isEmpty
                  ? _defaultStages
                  : <String>[
                      for (final _NamedCount stage in widget.metadata.stages)
                        stage.name,
                    ],
              selected: _stages,
            ),

            const SizedBox(height: NoboSpace.lg),
            _sectionTitle(c, 'Lead sources'),
            widget.metadata.sources.isEmpty
                ? _hint(c, 'No lead sources recorded yet. They appear as leads arrive.')
                : _chipWrap(
                    values: <String>[
                      for (final _NamedCount source in widget.metadata.sources)
                        source.name,
                    ],
                    selected: _sources,
                    counts: <String, int>{
                      for (final _NamedCount source in widget.metadata.sources)
                        source.name: source.count,
                    },
                  ),

            const SizedBox(height: NoboSpace.lg),
            _sectionTitle(c, 'Meta ad campaigns'),
            NoboTextField(
              controller: _campaignSearch,
              hint: 'Search campaigns…',
              prefixIcon: Icons.search_rounded,
              onChanged: (String value) => setState(() {}),
            ),
            const SizedBox(height: NoboSpace.sm),
            _boundedChipBox(
              c,
              values: _filteredNames(widget.metadata.campaigns, _campaignSearch.text),
              selected: _campaigns,
              counts: <String, int>{
                for (final _NamedCount campaign in widget.metadata.campaigns)
                  campaign.name: campaign.count,
              },
              emptyMessage: 'No campaigns match that search.',
            ),

            const SizedBox(height: NoboSpace.lg),
            _sectionTitle(c, 'Lead forms'),
            NoboTextField(
              controller: _formSearch,
              hint: 'Search lead forms…',
              prefixIcon: Icons.search_rounded,
              onChanged: (String value) => setState(() {}),
            ),
            const SizedBox(height: NoboSpace.sm),
            _boundedChipBox(
              c,
              values: _filteredNames(widget.metadata.forms, _formSearch.text),
              selected: _forms,
              counts: <String, int>{
                for (final _NamedCount form in widget.metadata.forms)
                  form.name: form.count,
              },
              emptyMessage: 'No lead forms match that search.',
            ),

            const SizedBox(height: NoboSpace.lg),
            _sectionTitle(c, 'Lead created'),
            Wrap(
              spacing: 6,
              runSpacing: 6,
              children: <Widget>[
                for (final ({String id, String label}) range in _ranges)
                  _SelectChip(
                    label: range.label,
                    selected: _dateRange == range.id,
                    onTap: () {
                      setState(() => _dateRange = range.id);
                      _scheduleCount();
                    },
                  ),
              ],
            ),
            if (widget.existing?.filters.dateRange == 'custom')
              _hint(
                c,
                'This group uses custom dates '
                '(${widget.existing?.filters.startDate ?? '…'} → '
                '${widget.existing?.filters.endDate ?? '…'}). Choosing a range '
                'above replaces them.',
              ),

            const SizedBox(height: NoboSpace.lg),
            _sectionTitle(c, 'Extra phone numbers (optional)'),
            NoboTextField(
              controller: _phones,
              hint: '+91 98724 90091, 98153 17537',
              maxLines: 3,
              keyboardType: TextInputType.multiline,
              onChanged: (_) => _scheduleCount(),
            ),
            const SizedBox(height: NoboSpace.xs),
            _hint(
              c,
              'Comma or new-line separated. These numbers join the group even '
              'if they match none of the rules above.',
            ),

            if (_error != null) ...<Widget>[
              const SizedBox(height: NoboSpace.base),
              NoboInlineError(message: _error!),
            ],

            const SizedBox(height: NoboSpace.lg),
            Row(
              children: <Widget>[
                Expanded(
                  child: NoboButton(
                    label: 'Cancel',
                    variant: NoboButtonVariant.outline,
                    expand: true,
                    onPressed: () => Navigator.of(context).pop(),
                  ),
                ),
                const SizedBox(width: NoboSpace.md),
                Expanded(
                  flex: 2,
                  child: NoboButton(
                    label: _count == null
                        ? 'Save group'
                        : 'Save group (${_count!} leads)',
                    icon: Icons.check_rounded,
                    expand: true,
                    loading: _saving,
                    onPressed: _saving ? null : () => unawaited(_save()),
                  ),
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }

  Widget _meter(NoboColors c, String sample) {
    final int total = widget.metadata.totalLeads;
    final double share = (total <= 0 || _count == null)
        ? 0
        : (_count! / total).clamp(0.0, 1.0);

    return Container(
      padding: const EdgeInsets.all(NoboSpace.md),
      decoration: BoxDecoration(
        color: c.primaryWash,
        borderRadius: NoboRadius.rMd,
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Icon(Icons.groups_rounded, size: 16, color: c.primary),
              const SizedBox(width: NoboSpace.sm),
              Expanded(
                child: Text(
                  'LIVE AUDIENCE METER',
                  style: NoboType.micro.copyWith(
                    color: c.primary,
                    fontSize: 9,
                    letterSpacing: 0.6,
                  ),
                ),
              ),
              if (_counting) NoboMarkLoader(size: 14, color: c.primary),
            ],
          ),
          const SizedBox(height: 4),
          Text(
            _counting
                ? 'Calculating leads…'
                : _count == null
                ? 'Calculating…'
                : '$_count leads match this audience',
            style: NoboType.subtitle.copyWith(color: c.ink, fontSize: 15),
          ),
          if (!_counting && _count != null && total > 0)
            Text(
              '${(share * 100).toStringAsFixed(share >= 0.1 ? 0 : 1)}% of the '
              '$total leads in this workspace',
              style: NoboType.caption.copyWith(
                color: c.inkSecondary,
                fontSize: 10.5,
              ),
            ),
          if (sample.isNotEmpty)
            Text(
              'e.g. $sample',
              style: NoboType.caption.copyWith(
                color: c.inkTertiary,
                fontSize: 10.5,
              ),
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
            ),
        ],
      ),
    );
  }

  Widget _sectionTitle(NoboColors c, String title) {
    return Padding(
      padding: const EdgeInsets.only(bottom: NoboSpace.sm),
      child: Text(
        title.toUpperCase(),
        style: NoboType.micro.copyWith(
          color: c.inkTertiary,
          fontSize: 9.5,
          letterSpacing: 0.7,
        ),
      ),
    );
  }

  Widget _hint(NoboColors c, String message) {
    return Padding(
      padding: const EdgeInsets.only(top: 4),
      child: Text(
        message,
        style: NoboType.caption.copyWith(
          color: c.inkTertiary,
          fontSize: 10.5,
          height: 1.45,
        ),
      ),
    );
  }

  Widget _chipWrap({
    required List<String> values,
    required Set<String> selected,
    Map<String, int> counts = const <String, int>{},
  }) {
    return Wrap(
      spacing: 6,
      runSpacing: 6,
      children: <Widget>[
        for (final String value in values)
          _SelectChip(
            label: value,
            count: counts[value],
            selected: selected.contains(value),
            onTap: () => _toggle(selected, value),
          ),
      ],
    );
  }

  Widget _boundedChipBox(
    NoboColors c, {
    required List<String> values,
    required Set<String> selected,
    required Map<String, int> counts,
    required String emptyMessage,
  }) {
    if (values.isEmpty) return _hint(c, emptyMessage);
    return Container(
      constraints: const BoxConstraints(maxHeight: 168),
      padding: const EdgeInsets.all(NoboSpace.sm),
      decoration: BoxDecoration(
        color: c.surfaceSunken,
        borderRadius: NoboRadius.rSm,
        border: Border.all(color: c.border),
      ),
      child: SingleChildScrollView(
        child: Wrap(
          spacing: 6,
          runSpacing: 6,
          children: <Widget>[
            for (final String value in values)
              _SelectChip(
                label: value,
                count: counts[value],
                selected: selected.contains(value),
                onTap: () => _toggle(selected, value),
              ),
          ],
        ),
      ),
    );
  }

  static List<String> _filteredNames(List<_NamedCount> source, String query) {
    final String needle = query.trim().toLowerCase();
    return <String>[
      for (final _NamedCount item in source)
        if (needle.isEmpty || item.name.toLowerCase().contains(needle))
          item.name,
    ];
  }
}

/// Multi-select chip. Selected reads as the action colour so a filled group of
/// chips is legible at a glance.
class _SelectChip extends StatelessWidget {
  const _SelectChip({
    required this.label,
    required this.selected,
    required this.onTap,
    this.count,
  });

  final String label;
  final bool selected;
  final VoidCallback onTap;
  final int? count;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Semantics(
      button: true,
      selected: selected,
      label: label,
      child: InkWell(
        onTap: onTap,
        borderRadius: NoboRadius.rPill,
        child: Container(
          padding: const EdgeInsets.symmetric(
            horizontal: NoboSpace.md,
            vertical: 6,
          ),
          decoration: BoxDecoration(
            color: selected ? c.primary : c.surface,
            borderRadius: NoboRadius.rPill,
            border: Border.all(color: selected ? c.primary : c.border),
          ),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              if (selected) ...<Widget>[
                Icon(Icons.check_rounded, size: 11, color: c.onPrimary),
                const SizedBox(width: 4),
              ],
              Text(
                label,
                style: NoboType.caption.copyWith(
                  color: selected ? c.onPrimary : c.inkSecondary,
                  fontSize: 11.5,
                  fontWeight: selected ? FontWeight.w600 : FontWeight.w500,
                ),
              ),
              if (count != null && count! > 0) ...<Widget>[
                const SizedBox(width: 5),
                Text(
                  '$count',
                  style: NoboType.caption.copyWith(
                    color: selected ? c.onPrimary : c.inkTertiary,
                    fontSize: 9.5,
                    fontWeight: FontWeight.w700,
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

// ---------------------------------------------------------------------------
// Members sheet
// ---------------------------------------------------------------------------

/// Who is actually in a group. The web app answers this by re-running the
/// group's filters through `/api/audiences/count`, so the app does the same
/// rather than reading a stale stored count.
class _MembersSheet extends ConsumerStatefulWidget {
  const _MembersSheet({required this.audience});

  final _Audience audience;

  @override
  ConsumerState<_MembersSheet> createState() => _MembersSheetState();
}

class _MembersSheetState extends ConsumerState<_MembersSheet> {
  bool _loading = true;
  Object? _error;
  int _count = 0;
  List<_PreviewLead> _leads = const <_PreviewLead>[];

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      unawaited(_load());
    });
  }

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final Map<String, dynamic> json = await ref
          .read(noboHttpProvider)
          .postJson('/api/audiences/count', <String, dynamic>{
            'filters': widget.audience.filters.toJson(),
          });
      if (!mounted) return;
      final Object? rows = json['previewLeads'];
      setState(() {
        _count = _int(json['count']);
        _leads = rows is List
            ? rows
                  .whereType<Map<String, dynamic>>()
                  .map(_PreviewLead.fromJson)
                  .toList(growable: false)
            : const <_PreviewLead>[];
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

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;

    // One scroll view for the whole sheet: a phone sheet that nests a list
    // inside a scrollable cannot be dragged closed, and the member preview is
    // capped at 50 rows by the route anyway.
    return SingleChildScrollView(
      padding: const EdgeInsets.fromLTRB(
        NoboSpace.gutter,
        0,
        NoboSpace.gutter,
        NoboSpace.xl,
      ),
      child: Column(
        mainAxisSize: MainAxisSize.min,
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
                      widget.audience.name,
                      style: NoboType.subtitle.copyWith(color: c.ink),
                    ),
                    Text(
                      _loading
                          ? 'Counting the leads in this group…'
                          : '$_count verified leads · showing '
                                '${_leads.length}',
                      style: NoboType.caption.copyWith(color: c.inkSecondary),
                    ),
                  ],
                ),
              ),
              IconButton(
                onPressed: () => Navigator.of(context).pop(),
                icon: Icon(Icons.close_rounded, color: c.inkSecondary),
                tooltip: 'Close',
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.sm),
          ..._body(c),
          const SizedBox(height: NoboSpace.base),
          NoboButton(
            label: 'Close',
            variant: NoboButtonVariant.outline,
            expand: true,
            onPressed: () => Navigator.of(context).pop(),
          ),
        ],
      ),
    );
  }

  List<Widget> _body(NoboColors c) {
    if (_loading) {
      return const <Widget>[
        SizedBox(
          height: 180,
          child: NoboLoading(label: 'Loading member contacts…'),
        ),
      ];
    }
    if (_error != null) {
      return <Widget>[
        SizedBox(
          height: 220,
          child: NoboErrorState(
            error: _error!,
            onRetry: () => unawaited(_load()),
          ),
        ),
      ];
    }
    if (_leads.isEmpty) {
      return const <Widget>[
        NoboEmptyState(
          compact: true,
          icon: Icons.person_off_outlined,
          title: 'Nobody matches yet',
          message:
              'No lead in this workspace matches the rules this group was saved '
              'with. Edit the group and widen a filter, or sync it once new '
              'leads have arrived.',
        ),
      ];
    }

    return <Widget>[
      for (int i = 0; i < _leads.length; i++) ...<Widget>[
        if (i > 0) Divider(height: 1, color: c.hairline),
        _MemberRow(lead: _leads[i]),
      ],
    ];
  }
}

class _MemberRow extends StatelessWidget {
  const _MemberRow({required this.lead});

  final _PreviewLead lead;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: NoboSpace.md),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Container(
            width: 30,
            height: 30,
            decoration: BoxDecoration(
              color: c.primaryWash,
              borderRadius: NoboRadius.rXs,
            ),
            child: Icon(
              Icons.person_outline_rounded,
              size: 15,
              color: c.primary,
            ),
          ),
          const SizedBox(width: NoboSpace.md),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Text(
                  lead.name,
                  style: NoboType.bodyStrong.copyWith(color: c.ink),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
                Text(
                  lead.phone,
                  style: NoboType.caption.copyWith(
                    color: c.inkSecondary,
                    fontSize: 11.5,
                  ),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
              ],
            ),
          ),
          const SizedBox(width: NoboSpace.sm),
          Column(
            crossAxisAlignment: CrossAxisAlignment.end,
            children: <Widget>[
              NoboPill(label: lead.stage, dense: true),
              if (lead.campaign.isNotEmpty) ...<Widget>[
                const SizedBox(height: 4),
                SizedBox(
                  width: 120,
                  child: Text(
                    lead.campaign,
                    textAlign: TextAlign.right,
                    style: NoboType.caption.copyWith(
                      color: c.inkTertiary,
                      fontSize: 10,
                    ),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                  ),
                ),
              ],
            ],
          ),
        ],
      ),
    );
  }
}

// ---------------------------------------------------------------------------
// Response shapes
// ---------------------------------------------------------------------------

/// The rules a saved group is defined by — the same object the web app stores in
/// `automations.description`.
@immutable
class _AudienceFilters {
  const _AudienceFilters({
    this.matchMode = 'OR',
    this.campaigns = const <String>[],
    this.forms = const <String>[],
    this.sources = const <String>[],
    this.pipelineStages = const <String>[],
    this.propertyIds = const <String>[],
    this.csvAudiences = const <String>[],
    this.dateRange = 'all',
    this.startDate,
    this.endDate,
  });

  factory _AudienceFilters.fromJson(Map<String, dynamic> json) {
    return _AudienceFilters(
      matchMode: _str(json['matchMode'], 'OR') == 'AND' ? 'AND' : 'OR',
      campaigns: _strings(json['campaigns']),
      forms: _strings(json['forms']),
      sources: _strings(json['sources']),
      pipelineStages: _strings(json['pipelineStages']),
      propertyIds: _strings(json['propertyIds']),
      csvAudiences: _strings(json['csvAudiences']),
      dateRange: _str(json['dateRange'], 'all'),
      startDate: _strOrNull(json['startDate']),
      endDate: _strOrNull(json['endDate']),
    );
  }

  final String matchMode;
  final List<String> campaigns;
  final List<String> forms;
  final List<String> sources;
  final List<String> pipelineStages;
  final List<String> propertyIds;
  final List<String> csvAudiences;
  final String dateRange;
  final String? startDate;
  final String? endDate;

  Map<String, dynamic> toJson() {
    return <String, dynamic>{
      'matchMode': matchMode,
      'campaigns': campaigns,
      'forms': forms,
      'sources': sources,
      'pipelineStages': pipelineStages,
      'propertyIds': propertyIds,
      'csvAudiences': csvAudiences,
      'dateRange': dateRange,
      'startDate': startDate,
      'endDate': endDate,
    };
  }
}

@immutable
class _Audience {
  const _Audience({
    required this.id,
    required this.name,
    required this.description,
    required this.filters,
    required this.leadCount,
    this.syncedAt,
  });

  factory _Audience.fromJson(Map<String, dynamic> json) {
    final Object? rawFilters = json['filters'];
    final String? synced = _strOrNull(json['last_synced_at']);
    return _Audience(
      id: _str(json['id']),
      name: _str(json['name'], 'Untitled group'),
      description: _str(json['description']),
      filters: rawFilters is Map<String, dynamic>
          ? _AudienceFilters.fromJson(rawFilters)
          : const _AudienceFilters(),
      leadCount: _int(json['leadCount']),
      syncedAt: synced == null ? null : DateTime.tryParse(synced)?.toLocal(),
    );
  }

  final String id;
  final String name;
  final String description;
  final _AudienceFilters filters;
  final int leadCount;
  final DateTime? syncedAt;
}

@immutable
class _NamedCount {
  const _NamedCount({required this.name, required this.count});

  factory _NamedCount.fromJson(Map<String, dynamic> json) {
    return _NamedCount(name: _str(json['name']), count: _int(json['count']));
  }

  final String name;
  final int count;
}

/// The workspace's filter vocabulary, from `/api/crm/audiences/metadata`.
@immutable
class _AudienceMetadata {
  const _AudienceMetadata({
    this.totalLeads = 0,
    this.campaigns = const <_NamedCount>[],
    this.forms = const <_NamedCount>[],
    this.sources = const <_NamedCount>[],
    this.stages = const <_NamedCount>[],
  });

  factory _AudienceMetadata.fromJson(Map<String, dynamic> json) {
    return _AudienceMetadata(
      totalLeads: _int(json['totalLeads']),
      campaigns: _namedCounts(json['campaigns']),
      forms: _namedCounts(json['forms']),
      sources: _namedCounts(json['sources']),
      stages: _namedCounts(json['stages']),
    );
  }

  static List<_NamedCount> _namedCounts(Object? rows) {
    if (rows is! List) return const <_NamedCount>[];
    return rows
        .whereType<Map<String, dynamic>>()
        .map(_NamedCount.fromJson)
        .where((_NamedCount n) => n.name.isNotEmpty)
        .toList(growable: false);
  }

  final int totalLeads;
  final List<_NamedCount> campaigns;
  final List<_NamedCount> forms;
  final List<_NamedCount> sources;
  final List<_NamedCount> stages;
}

/// One row of the member preview the count route returns.
@immutable
class _PreviewLead {
  const _PreviewLead({
    required this.id,
    required this.name,
    required this.phone,
    required this.stage,
    required this.campaign,
  });

  factory _PreviewLead.fromJson(Map<String, dynamic> json) {
    final String campaign = _strOrNull(json['campaign']) ?? '';
    return _PreviewLead(
      id: _str(json['id']),
      name: _str(json['name'], 'Unnamed lead'),
      phone: _strOrNull(json['phone']) ?? 'No number',
      stage: _strOrNull(json['stage']) ?? 'New',
      campaign: campaign == '—' ? '' : campaign,
    );
  }

  final String id;
  final String name;
  final String phone;
  final String stage;
  final String campaign;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

String _dateRangeLabel(String id) {
  return switch (id) {
    '7d' => 'Last 7 days',
    '30d' => 'Last 30 days',
    '90d' => 'Last 90 days',
    'custom' => 'Custom dates',
    _ => 'All time',
  };
}

String _str(Object? value, [String fallback = '']) {
  if (value is String && value.trim().isNotEmpty) return value.trim();
  if (value is num) return value.toString();
  return fallback;
}

String? _strOrNull(Object? value) {
  if (value == null) return null;
  final String text = value.toString().trim();
  return text.isEmpty ? null : text;
}

List<String> _strings(Object? value) {
  if (value is! List) return const <String>[];
  return value
      .whereType<String>()
      .map((String s) => s.trim())
      .where((String s) => s.isNotEmpty)
      .toList(growable: false);
}

int _int(Object? value, [int fallback = 0]) {
  if (value is int) return value;
  if (value is num) return value.round();
  if (value is String) return int.tryParse(value.trim()) ?? fallback;
  return fallback;
}
