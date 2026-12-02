import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:share_plus/share_plus.dart';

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
import '../../data/repositories/nobo_failure.dart';

/// ACCOUNT ACTIVITY & AUDIT HISTORY — the native port of
/// `/dashboard/profile/history`.
///
/// The web page is not a table of one thing: it stitches nine unrelated sources
/// into a single chronology — lead history (transfers, calls, notes), transfer
/// notifications, lead captures, AI assets, landing pages, ad campaigns, voice
/// campaigns, credit movements and catalogue entries — then filters, groups and
/// paginates the result in the browser.
///
/// All of that assembly stays on the server, in `/api/profile/history`, so this
/// screen makes exactly the same request the web page makes and renders the same
/// rows. Nothing is recomputed here: two clients that disagree about what
/// happened on an account is the one bug an audit log cannot afford.
///
/// The web page's "Transfers you can put back" panel is ported too, because
/// undoing a bulk transfer is an audit action, not a CRM one.
class ActivityHistoryScreen extends ConsumerStatefulWidget {
  const ActivityHistoryScreen({super.key});

  @override
  ConsumerState<ActivityHistoryScreen> createState() =>
      _ActivityHistoryScreenState();
}

class _ActivityHistoryScreenState extends ConsumerState<ActivityHistoryScreen> {
  /// Same page size the web page uses.
  static const int _perPage = 40;

  /// The web page's category pills, in its order. `creations` is a computed
  /// filter the endpoint applies itself, not a category a row can carry.
  static const List<({String id, String label})> _categories =
      <({String id, String label})>[
        (id: 'all', label: 'All'),
        (id: 'transfers', label: 'Transfers'),
        (id: 'creations', label: 'Creations'),
        (id: 'leads', label: 'Leads'),
        (id: 'assets', label: 'AI assets'),
        (id: 'landing_pages', label: 'Landing pages'),
        (id: 'campaigns', label: 'Campaigns'),
        (id: 'credits', label: 'Credits'),
      ];

  static const List<({String id, String label})> _ranges =
      <({String id, String label})>[
        (id: 'all', label: 'All time'),
        (id: 'today', label: 'Today'),
        (id: '7days', label: '7 days'),
        (id: '30days', label: '30 days'),
      ];

  final TextEditingController _search = TextEditingController();

  Timer? _debounce;
  bool _loading = true;
  bool _refreshing = false;
  Object? _error;
  _HistoryPage? _page;
  String _category = 'all';
  String _range = 'all';
  String _query = '';
  int _pageNumber = 1;

  List<_TransferBatch> _batches = const <_TransferBatch>[];
  String? _restoringBatchId;

  @override
  void initState() {
    super.initState();
    if (ref.read(demoModeProvider)) {
      // Nothing to read: the audit log is assembled by the backend, and the
      // demo build has none. Render the empty state instead of a spinner.
      _loading = false;
    } else {
      // `first` skips the leading setState, which is not legal while initState
      // is still running. `_loading` already starts true.
      unawaited(_load(first: true));
      unawaited(_loadBatches());
    }
  }

  @override
  void dispose() {
    _debounce?.cancel();
    _search.dispose();
    super.dispose();
  }

  // ---------------------------------------------------------------------
  // Data
  // ---------------------------------------------------------------------

  Future<void> _load({bool first = false}) async {
    if (!first && mounted) {
      setState(() {
        if (_page == null) {
          _loading = true;
        } else {
          _refreshing = true;
        }
        _error = null;
      });
    }

    try {
      final Map<String, dynamic> json = await ref
          .read(noboHttpProvider)
          .getJson(
            '/api/profile/history',
            query: <String, String>{
              if (_category != 'all') 'category': _category,
              if (_query.isNotEmpty) 'search': _query,
              if (_range != 'all') 'date_range': _range,
              'page': '$_pageNumber',
              'limit': '$_perPage',
            },
          );
      if (!mounted) return;
      setState(() {
        _page = _HistoryPage.fromJson(json);
        _loading = false;
        _refreshing = false;
        _error = null;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = e;
        _loading = false;
        _refreshing = false;
      });
    }
  }

  /// Bulk transfers that can still be undone. A panel that cannot read its own
  /// data must not break the page, so a failure here is silent — exactly as the
  /// web panel behaves.
  Future<void> _loadBatches() async {
    try {
      final Map<String, dynamic> json = await ref
          .read(noboHttpProvider)
          .getJson('/api/crm/bulk-transfer/reverse');
      final Object? rows = json['batches'];
      if (!mounted || rows is! List) return;
      setState(() {
        _batches = rows
            .whereType<Map<String, dynamic>>()
            .map(_TransferBatch.fromJson)
            .where((_TransferBatch b) => b.batchId.isNotEmpty)
            .toList(growable: false);
      });
    } catch (_) {
      // No reverse data for this account, or the endpoint is unavailable.
    }
  }

  Future<void> _refresh() async {
    await _load();
    await _loadBatches();
  }

  Future<void> _restoreBatch(_TransferBatch batch) async {
    final bool ok = await showNoboConfirm(
      context: context,
      title: 'Put ${batch.leadLabel} back?',
      message:
          'Each lead returns to whoever it came from, the earlier history '
          'becomes visible again, and the stage and call attempts it had are '
          'restored. Nothing is deleted — any follow-up done after the transfer '
          'stays in the history under the name of whoever did it.',
      confirmLabel: 'Put back',
    );
    if (!ok || !mounted) return;

    setState(() => _restoringBatchId = batch.batchId);
    try {
      final Map<String, dynamic> json = await ref
          .read(noboHttpProvider)
          .postJson('/api/crm/bulk-transfer/reverse', <String, dynamic>{
            'batchId': batch.batchId,
          });
      if (!mounted) return;
      _snack('Put ${_int(json['restoredCount'])} lead(s) back.');
      await _loadBatches();
      await _load();
    } catch (e) {
      if (!mounted) return;
      _snack(mapError(e).message);
    } finally {
      if (mounted) setState(() => _restoringBatchId = null);
    }
  }

  void _onSearchChanged(String value) {
    _debounce?.cancel();
    setState(() => _query = value.trim());
    _debounce = Timer(const Duration(milliseconds: 350), () {
      if (!mounted) return;
      setState(() => _pageNumber = 1);
      unawaited(_load());
    });
  }

  void _selectCategory(String id) {
    if (id == _category) return;
    setState(() {
      _category = id;
      _pageNumber = 1;
    });
    unawaited(_load());
  }

  void _selectRange(String id) {
    if (id == _range) return;
    setState(() {
      _range = id;
      _pageNumber = 1;
    });
    unawaited(_load());
  }

  void _goToPage(int page) {
    setState(() => _pageNumber = page);
    unawaited(_load());
  }

  void _resetFilters() {
    _debounce?.cancel();
    _search.clear();
    setState(() {
      _query = '';
      _category = 'all';
      _range = 'all';
      _pageNumber = 1;
    });
    unawaited(_load());
  }

  /// The web page's CSV export, handed to the platform share sheet: a phone has
  /// no download folder the owner can find again, so the file goes where they
  /// can send it.
  Future<void> _exportCsv() async {
    final List<_Activity> items =
        _page?.activities ?? const <_Activity>[];
    if (items.isEmpty) {
      _snack('There is nothing on this page to export.');
      return;
    }

    final List<String> lines = <String>[
      'Timestamp,Category,Action,Title,Description,Link',
    ];
    for (final _Activity item in items) {
      lines.add(
        <String>[
          _csv(item.at?.toIso8601String() ?? ''),
          _csv(item.category),
          _csv(item.action),
          _csv(item.title),
          _csv(item.description),
          _csv(
            item.leadId == null ? '' : '/dashboard/crm?leadId=${item.leadId}',
          ),
        ].join(','),
      );
    }

    await SharePlus.instance.share(ShareParams(text: lines.join('\n')));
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
    final _HistoryPage? page = _page;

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
          'Activity History',
          style: NoboType.bodyStrong.copyWith(color: c.ink),
        ),
        actions: <Widget>[
          if (_refreshing)
            const Padding(
              padding: EdgeInsets.symmetric(horizontal: NoboSpace.base),
              child: Center(child: NoboMarkLoader(size: 17)),
            )
          else
            IconButton(
              icon: const Icon(Icons.refresh_rounded, size: 20),
              onPressed: demo ? null : () => unawaited(_refresh()),
              tooltip: 'Refresh',
            ),
          IconButton(
            icon: const Icon(Icons.ios_share_rounded, size: 20),
            onPressed: demo ? null : () => unawaited(_exportCsv()),
            tooltip: 'Export this page as CSV',
          ),
        ],
      ),
      body: RefreshIndicator(
        color: c.primary,
        backgroundColor: c.surface,
        onRefresh: demo ? () async {} : _refresh,
        child: ListView(
          physics: const AlwaysScrollableScrollPhysics(),
          padding: const EdgeInsets.fromLTRB(
            NoboSpace.gutter,
            NoboSpace.sm,
            NoboSpace.gutter,
            NoboSpace.giant,
          ),
          children: <Widget>[
            _intro(c, page),
            const SizedBox(height: NoboSpace.base),
            if (demo)
              _demoState()
            else ...<Widget>[
              _stats(c, page),
              const SizedBox(height: NoboSpace.base),
              _filters(c, page),
              if (_batches.isNotEmpty) ...<Widget>[
                const SizedBox(height: NoboSpace.base),
                _undoPanel(c),
              ],
              // A refresh that fails must not throw away the rows already on
              // screen: the chronology stays, with the failure stated above it.
              if (_error != null && page != null) ...<Widget>[
                const SizedBox(height: NoboSpace.base),
                NoboInlineError(message: mapError(_error!).message),
              ],
              const SizedBox(height: NoboSpace.lg),
              ..._feed(c, page),
            ],
          ],
        ),
      ),
    );
  }

  Widget _intro(NoboColors c, _HistoryPage? page) {
    final String? name = page?.accountName;
    final String? email = page?.accountEmail;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Row(
          children: <Widget>[
            const NoboPill(
              label: 'Live audit',
              tone: NoboPillTone.brand,
              icon: Icons.bolt_rounded,
              dense: true,
            ),
            if (name != null) ...<Widget>[
              const SizedBox(width: 6),
              Flexible(
                child: Text(
                  email == null ? name : '$name · $email',
                  style: NoboType.caption.copyWith(color: c.inkTertiary),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
              ),
            ],
          ],
        ),
        const SizedBox(height: NoboSpace.sm),
        Text(
          'Every lead transfer, AI generation, campaign launch and credit '
          'movement on this account, newest first.',
          style: NoboType.caption.copyWith(
            color: c.inkSecondary,
            height: 1.45,
          ),
        ),
      ],
    );
  }

  Widget _stats(NoboColors c, _HistoryPage? page) {
    final _Counts counts = page?.counts ?? const _Counts();
    return Column(
      children: <Widget>[
        Row(
          children: <Widget>[
            Expanded(
              child: _StatTile(
                label: 'Total actions',
                value: counts.all,
                caption: 'In the audit log',
                icon: Icons.layers_outlined,
                tint: c.primary,
                wash: c.primaryWash,
              ),
            ),
            const SizedBox(width: NoboSpace.md),
            Expanded(
              child: _StatTile(
                label: 'Lead transfers',
                value: counts.transfers,
                caption: 'Inbound & outbound',
                icon: Icons.swap_horiz_rounded,
                tint: c.accent,
                wash: c.accentWash,
              ),
            ),
          ],
        ),
        const SizedBox(height: NoboSpace.md),
        Row(
          children: <Widget>[
            Expanded(
              child: _StatTile(
                label: 'Creations & AI',
                value: counts.creations,
                caption: 'Videos, pages, ads',
                icon: Icons.auto_awesome_rounded,
                tint: c.positive,
                wash: c.positiveWash,
              ),
            ),
            const SizedBox(width: NoboSpace.md),
            Expanded(
              child: _StatTile(
                label: 'Credit activity',
                value: counts.credits,
                caption: 'Billing events',
                icon: Icons.toll_rounded,
                tint: c.credit,
                wash: c.creditWash,
              ),
            ),
          ],
        ),
      ],
    );
  }

  Widget _filters(NoboColors c, _HistoryPage? page) {
    final _Counts counts = page?.counts ?? const _Counts();
    return NoboCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          NoboTextField(
            controller: _search,
            hint: 'Search actions, lead names, phone, descriptions…',
            prefixIcon: Icons.search_rounded,
            onChanged: _onSearchChanged,
            suffix: _query.isEmpty
                ? null
                : IconButton(
                    onPressed: () {
                      _search.clear();
                      _onSearchChanged('');
                    },
                    icon: Icon(
                      Icons.close_rounded,
                      size: 17,
                      color: c.inkTertiary,
                    ),
                    tooltip: 'Clear search',
                  ),
          ),
          const SizedBox(height: NoboSpace.base),
          Text(
            'DATE RANGE',
            style: NoboType.micro.copyWith(
              color: c.inkTertiary,
              fontSize: 9.5,
              letterSpacing: 0.7,
            ),
          ),
          const SizedBox(height: NoboSpace.sm),
          SingleChildScrollView(
            scrollDirection: Axis.horizontal,
            child: Row(
              children: <Widget>[
                for (int i = 0; i < _ranges.length; i++) ...<Widget>[
                  if (i > 0) const SizedBox(width: 6),
                  _FilterChip(
                    label: _ranges[i].label,
                    selected: _range == _ranges[i].id,
                    onTap: () => _selectRange(_ranges[i].id),
                  ),
                ],
              ],
            ),
          ),
          const SizedBox(height: NoboSpace.base),
          Text(
            'CATEGORY',
            style: NoboType.micro.copyWith(
              color: c.inkTertiary,
              fontSize: 9.5,
              letterSpacing: 0.7,
            ),
          ),
          const SizedBox(height: NoboSpace.sm),
          Wrap(
            spacing: 6,
            runSpacing: 6,
            children: <Widget>[
              for (final ({String id, String label}) category in _categories)
                _FilterChip(
                  label: category.label,
                  count: counts.forCategory(category.id),
                  selected: _category == category.id,
                  onTap: () => _selectCategory(category.id),
                ),
            ],
          ),
        ],
      ),
    );
  }

  Widget _undoPanel(NoboColors c) {
    return NoboCard(
      color: c.cautionWash,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Icon(Icons.swap_horiz_rounded, size: 14, color: c.caution),
              const SizedBox(width: 6),
              Expanded(
                child: Text(
                  'Transfers you can put back',
                  style: NoboType.label.copyWith(color: c.ink),
                ),
              ),
            ],
          ),
          const SizedBox(height: 4),
          Text(
            'Putting a transfer back returns each lead to the person it came '
            'from, makes the earlier history visible again, and restores the '
            'stage and call attempts it had.',
            style: NoboType.caption.copyWith(
              color: c.inkSecondary,
              fontSize: 11,
              height: 1.45,
            ),
          ),
          for (final _TransferBatch batch in _batches)
            Padding(
              padding: const EdgeInsets.only(top: NoboSpace.md),
              child: Row(
                children: <Widget>[
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: <Widget>[
                        Text(
                          '${batch.leadLabel}${batch.route}',
                          style: NoboType.caption.copyWith(
                            color: c.ink,
                            fontWeight: FontWeight.w600,
                          ),
                          maxLines: 2,
                        ),
                        if (batch.at != null)
                          Text(
                            timeAgo(batch.at),
                            style: NoboType.caption.copyWith(
                              color: c.inkTertiary,
                              fontSize: 10.5,
                            ),
                          ),
                      ],
                    ),
                  ),
                  const SizedBox(width: NoboSpace.sm),
                  NoboButton(
                    label: 'Put back',
                    variant: NoboButtonVariant.outline,
                    size: NoboButtonSize.small,
                    loading: _restoringBatchId == batch.batchId,
                    onPressed: _restoringBatchId == null
                        ? () => unawaited(_restoreBatch(batch))
                        : null,
                  ),
                ],
              ),
            ),
        ],
      ),
    );
  }

  Widget _demoState() {
    return const NoboEmptyState(
      icon: Icons.history_rounded,
      title: 'The audit log needs your live account',
      message:
          'This build is running on the demo workspace, so there is no backend '
          'to read transfers, AI generations and credit movements from. Sign in '
          'with your own account to see the full chronology.',
    );
  }

  List<Widget> _feed(NoboColors c, _HistoryPage? page) {
    if (_loading) {
      return <Widget>[
        const SizedBox(
          height: 220,
          child: NoboLoading(label: 'Aggregating the audit timeline…'),
        ),
      ];
    }

    if (_error != null && (page?.activities.isEmpty ?? true)) {
      return <Widget>[
        NoboErrorState(
          error: _error!,
          onRetry: () => unawaited(_load(first: true)),
        ),
      ];
    }

    final List<_Activity> items = page?.activities ?? const <_Activity>[];
    if (items.isEmpty) {
      return <Widget>[
        NoboEmptyState(
          icon: Icons.search_off_rounded,
          title: 'No events match this view',
          message: _query.isNotEmpty
              ? 'Nothing in the audit log matches “$_query”. Try another search, '
                    'or reset the filters.'
              : 'No actions have been recorded on this account in the period '
                    'you picked. Transfers, AI generations, launches and credit '
                    'movements all appear here as they happen.',
          actionLabel: 'Reset filters',
          onAction: _resetFilters,
        ),
      ];
    }

    final List<({String heading, List<_Activity> items})> groups =
        _groupByDay(items);

    return <Widget>[
      for (final ({String heading, List<_Activity> items}) group in groups)
        ...<Widget>[
          _dayHeading(c, group.heading, group.items.length),
          NoboCard(
            padding: EdgeInsets.zero,
            child: Column(
              children: <Widget>[
                for (int i = 0; i < group.items.length; i++) ...<Widget>[
                  if (i > 0) Divider(height: 1, color: c.hairline),
                  _ActivityRow(activity: group.items[i]),
                ],
              ],
            ),
          ),
          const SizedBox(height: NoboSpace.base),
        ],
      if ((page?.totalPages ?? 1) > 1) _pager(c, page),
    ];
  }

  Widget _dayHeading(NoboColors c, String heading, int count) {
    return Padding(
      padding: const EdgeInsets.only(bottom: NoboSpace.sm),
      child: Row(
        children: <Widget>[
          Icon(Icons.calendar_today_rounded, size: 12, color: c.primary),
          const SizedBox(width: 6),
          Text(
            heading,
            style: NoboType.label.copyWith(color: c.ink, fontSize: 12.5),
          ),
          const SizedBox(width: 5),
          Text(
            '($count)',
            style: NoboType.caption.copyWith(
              color: c.inkTertiary,
              fontSize: 10.5,
            ),
          ),
          const SizedBox(width: NoboSpace.sm),
          Expanded(child: Container(height: 1, color: c.border)),
        ],
      ),
    );
  }

  Widget _pager(NoboColors c, _HistoryPage? page) {
    final int current = page?.page ?? 1;
    final int total = page?.totalPages ?? 1;
    final int events = page?.total ?? 0;

    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: <Widget>[
        Text(
          'Page $current of $total · $events events in total',
          textAlign: TextAlign.center,
          style: NoboType.caption.copyWith(color: c.inkSecondary),
        ),
        const SizedBox(height: NoboSpace.sm),
        Row(
          mainAxisAlignment: MainAxisAlignment.center,
          children: <Widget>[
            NoboButton(
              label: 'Previous',
              variant: NoboButtonVariant.outline,
              size: NoboButtonSize.small,
              onPressed: current > 1 ? () => _goToPage(current - 1) : null,
            ),
            const SizedBox(width: NoboSpace.sm),
            NoboButton(
              label: 'Next',
              variant: NoboButtonVariant.outline,
              size: NoboButtonSize.small,
              onPressed: current < total ? () => _goToPage(current + 1) : null,
            ),
          ],
        ),
      ],
    );
  }

  static List<({String heading, List<_Activity> items})> _groupByDay(
    List<_Activity> items,
  ) {
    final Map<String, List<_Activity>> byHeading = <String, List<_Activity>>{};
    for (final _Activity item in items) {
      final String heading = item.at == null ? 'Undated' : dayLabel(item.at!);
      (byHeading[heading] ??= <_Activity>[]).add(item);
    }
    return <({String heading, List<_Activity> items})>[
      for (final MapEntry<String, List<_Activity>> entry in byHeading.entries)
        (heading: entry.key, items: entry.value),
    ];
  }

  static String _csv(String value) => '"${value.replaceAll('"', '""')}"';
}

// ---------------------------------------------------------------------------
// Rows and small pieces
// ---------------------------------------------------------------------------

/// One audit event. The action, its badge, the headline, the description, the
/// linked lead and the source/phone metadata are exactly the fields the web
/// card renders.
class _ActivityRow extends StatelessWidget {
  const _ActivityRow({required this.activity});

  final _Activity activity;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final ({IconData icon, Color fg, Color bg}) theme = _themeFor(
      c,
      activity.category,
    );
    final String when = activity.at == null
        ? ''
        : '${clockTime(activity.at!)} · ${timeAgo(activity.at!)}';

    return Padding(
      padding: const EdgeInsets.all(NoboSpace.base),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Container(
                width: 32,
                height: 32,
                decoration: BoxDecoration(
                  color: theme.bg,
                  borderRadius: NoboRadius.rSm,
                ),
                child: Icon(theme.icon, size: 15, color: theme.fg),
              ),
              const SizedBox(width: NoboSpace.md),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Row(
                      children: <Widget>[
                        Flexible(
                          child: Text(
                            activity.action.toUpperCase(),
                            style: NoboType.micro.copyWith(
                              color: theme.fg,
                              fontSize: 9.5,
                              letterSpacing: 0.5,
                            ),
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                          ),
                        ),
                        if (activity.badgeText != null) ...<Widget>[
                          const SizedBox(width: 5),
                          Flexible(
                            child: Text(
                              activity.badgeText!,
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
                    const SizedBox(height: 2),
                    Text(
                      activity.title,
                      style: NoboType.bodyStrong.copyWith(color: c.ink),
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                    ),
                    if (activity.description.isNotEmpty) ...<Widget>[
                      const SizedBox(height: 2),
                      Text(
                        activity.description,
                        style: NoboType.caption.copyWith(
                          color: c.inkSecondary,
                          height: 1.45,
                        ),
                        maxLines: 4,
                        overflow: TextOverflow.ellipsis,
                      ),
                    ],
                  ],
                ),
              ),
            ],
          ),
          if (activity.source != null || activity.phone != null) ...<Widget>[
            const SizedBox(height: NoboSpace.sm),
            Wrap(
              spacing: 6,
              runSpacing: 6,
              children: <Widget>[
                if (activity.source != null)
                  NoboPill(
                    label: 'Source · ${activity.source}',
                    dense: true,
                  ),
                if (activity.phone != null)
                  NoboPill(label: activity.phone!, dense: true),
              ],
            ),
          ],
          if (when.isNotEmpty || activity.leadId != null) ...<Widget>[
            const SizedBox(height: NoboSpace.sm),
            Row(
              children: <Widget>[
                if (when.isNotEmpty)
                  Icon(Icons.schedule_rounded, size: 11, color: c.inkTertiary),
                if (when.isNotEmpty) const SizedBox(width: 4),
                if (when.isNotEmpty)
                  Text(
                    when,
                    style: NoboType.caption.copyWith(
                      color: c.inkTertiary,
                      fontSize: 10.5,
                    ),
                  ),
                const Spacer(),
                if (activity.leadId != null)
                  NoboButton(
                    label: 'Open lead',
                    variant: NoboButtonVariant.ghost,
                    size: NoboButtonSize.small,
                    trailingIcon: Icons.chevron_right_rounded,
                    onPressed: () => context.push(Routes.lead(activity.leadId!)),
                  ),
              ],
            ),
          ],
        ],
      ),
    );
  }

  /// Category → icon and tint, matching the web page's colour coding.
  static ({IconData icon, Color fg, Color bg}) _themeFor(
    NoboColors c,
    String category,
  ) {
    return switch (category) {
      'transfers' => (
        icon: Icons.swap_horiz_rounded,
        fg: c.accent,
        bg: c.accentWash,
      ),
      'assets' => (
        icon: Icons.auto_awesome_rounded,
        fg: c.accent,
        bg: c.accentWash,
      ),
      'leads' => (
        icon: Icons.person_outline_rounded,
        fg: c.positive,
        bg: c.positiveWash,
      ),
      'landing_pages' => (
        icon: Icons.public_rounded,
        fg: c.primary,
        bg: c.primaryWash,
      ),
      'campaigns' => (icon: Icons.campaign_outlined, fg: c.info, bg: c.infoWash),
      'credits' => (icon: Icons.toll_rounded, fg: c.credit, bg: c.creditWash),
      'products' => (
        icon: Icons.layers_outlined,
        fg: c.accent,
        bg: c.accentWash,
      ),
      _ => (
        icon: Icons.notifications_none_rounded,
        fg: c.inkSecondary,
        bg: c.surfaceSunken,
      ),
    };
  }
}

class _StatTile extends StatelessWidget {
  const _StatTile({
    required this.label,
    required this.value,
    required this.caption,
    required this.icon,
    required this.tint,
    required this.wash,
  });

  final String label;
  final int value;
  final String caption;
  final IconData icon;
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
          Row(
            children: <Widget>[
              Expanded(
                child: Text(
                  label.toUpperCase(),
                  style: NoboType.micro.copyWith(
                    color: c.inkTertiary,
                    fontSize: 9,
                    letterSpacing: 0.5,
                  ),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
              ),
              Container(
                width: 24,
                height: 24,
                decoration: BoxDecoration(
                  color: wash,
                  borderRadius: NoboRadius.rXs,
                ),
                child: Icon(icon, size: 13, color: tint),
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.sm),
          Text(
            '$value',
            style: NoboType.numeric(
              NoboType.headline,
            ).copyWith(color: c.ink, fontSize: 20),
          ),
          Text(
            caption,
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
}

/// Filter pill. Selected reads as the single action colour; unselected is a
/// quiet sunken chip with its count.
class _FilterChip extends StatelessWidget {
  const _FilterChip({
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
            color: selected ? c.primary : c.surfaceSunken,
            borderRadius: NoboRadius.rPill,
            border: Border.all(color: selected ? c.primary : c.border),
          ),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              Text(
                label,
                style: NoboType.caption.copyWith(
                  color: selected ? c.onPrimary : c.inkSecondary,
                  fontSize: 11.5,
                  fontWeight: FontWeight.w600,
                ),
              ),
              if (count != null) ...<Widget>[
                const SizedBox(width: 5),
                Container(
                  padding: const EdgeInsets.symmetric(
                    horizontal: 5,
                    vertical: 1,
                  ),
                  decoration: BoxDecoration(
                    color: selected
                        ? c.onPrimary.withValues(alpha: 0.22)
                        : c.surface,
                    borderRadius: NoboRadius.rPill,
                  ),
                  child: Text(
                    '$count',
                    style: NoboType.caption.copyWith(
                      color: selected ? c.onPrimary : c.inkTertiary,
                      fontSize: 9.5,
                      fontWeight: FontWeight.w700,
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

// ---------------------------------------------------------------------------
// Response shapes
// ---------------------------------------------------------------------------

/// One row of `/api/profile/history`.
@immutable
class _Activity {
  const _Activity({
    required this.id,
    required this.category,
    required this.action,
    required this.title,
    required this.description,
    this.at,
    this.badgeText,
    this.leadId,
    this.source,
    this.phone,
  });

  factory _Activity.fromJson(Map<String, dynamic> json) {
    final Object? rawMeta = json['metadata'];
    final Map<String, dynamic> meta = rawMeta is Map<String, dynamic>
        ? rawMeta
        : <String, dynamic>{};
    final Object? rawBadge = json['statusBadge'];

    return _Activity(
      id: _str(json['id']),
      category: _str(json['category'], 'system'),
      action: _str(json['action'], 'Activity'),
      title: _str(json['title'], 'Account activity'),
      description: _str(json['description']),
      at: DateTime.tryParse(_str(json['timestamp']))?.toLocal(),
      badgeText: rawBadge is Map<String, dynamic>
          ? _strOrNull(rawBadge['text'])
          : null,
      leadId: _strOrNull(meta['lead_id']),
      source: _strOrNull(meta['source']),
      phone: _strOrNull(meta['phone']),
    );
  }

  final String id;
  final String category;
  final String action;
  final String title;
  final String description;
  final DateTime? at;
  final String? badgeText;

  /// Set when the row points at a lead, so the app can open that lead rather
  /// than a web URL.
  final String? leadId;
  final String? source;
  final String? phone;
}

/// The per-category totals the filter pills display.
@immutable
class _Counts {
  const _Counts({
    this.all = 0,
    this.transfers = 0,
    this.creations = 0,
    this.leads = 0,
    this.assets = 0,
    this.landingPages = 0,
    this.campaigns = 0,
    this.credits = 0,
  });

  factory _Counts.fromJson(Map<String, dynamic> json) {
    return _Counts(
      all: _int(json['all']),
      transfers: _int(json['transfers']),
      creations: _int(json['creations']),
      leads: _int(json['leads']),
      assets: _int(json['assets']),
      landingPages: _int(json['landing_pages']),
      campaigns: _int(json['campaigns']),
      credits: _int(json['credits']),
    );
  }

  final int all;
  final int transfers;
  final int creations;
  final int leads;
  final int assets;
  final int landingPages;
  final int campaigns;
  final int credits;

  int forCategory(String id) {
    return switch (id) {
      'transfers' => transfers,
      'creations' => creations,
      'leads' => leads,
      'assets' => assets,
      'landing_pages' => landingPages,
      'campaigns' => campaigns,
      'credits' => credits,
      _ => all,
    };
  }
}

@immutable
class _HistoryPage {
  const _HistoryPage({
    required this.activities,
    required this.total,
    required this.page,
    required this.totalPages,
    required this.counts,
    this.accountName,
    this.accountEmail,
  });

  factory _HistoryPage.fromJson(Map<String, dynamic> json) {
    final Object? rows = json['activities'];
    final Object? rawCounts = json['counts'];
    final Object? rawUser = json['targetUser'];
    final Map<String, dynamic> user = rawUser is Map<String, dynamic>
        ? rawUser
        : <String, dynamic>{};

    return _HistoryPage(
      activities: rows is List
          ? rows
                .whereType<Map<String, dynamic>>()
                .map(_Activity.fromJson)
                .toList(growable: false)
          : const <_Activity>[],
      total: _int(json['total']),
      page: _int(json['page'], 1),
      totalPages: _int(json['totalPages'], 1),
      counts: rawCounts is Map<String, dynamic>
          ? _Counts.fromJson(rawCounts)
          : const _Counts(),
      accountName: _strOrNull(user['name']),
      accountEmail: _strOrNull(user['email']),
    );
  }

  final List<_Activity> activities;
  final int total;
  final int page;
  final int totalPages;
  final _Counts counts;
  final String? accountName;
  final String? accountEmail;
}

/// One bulk transfer that `/api/crm/bulk-transfer/reverse` can still undo.
@immutable
class _TransferBatch {
  const _TransferBatch({
    required this.batchId,
    required this.leads,
    this.at,
    this.fromName,
    this.toName,
  });

  factory _TransferBatch.fromJson(Map<String, dynamic> json) {
    final String? at = _strOrNull(json['at']);
    return _TransferBatch(
      batchId: _str(json['batchId']),
      leads: _int(json['leads']),
      at: at == null ? null : DateTime.tryParse(at)?.toLocal(),
      fromName: _strOrNull(json['fromName']),
      toName: _strOrNull(json['toName']),
    );
  }

  final String batchId;
  final int leads;
  final DateTime? at;
  final String? fromName;
  final String? toName;

  String get leadLabel => '$leads lead${leads == 1 ? '' : 's'}';

  String get route {
    if (fromName == null && toName == null) return '';
    return ' · ${fromName ?? 'previous owner'} → ${toName ?? 'new owner'}';
  }
}

// ---------------------------------------------------------------------------
// JSON helpers
// ---------------------------------------------------------------------------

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

int _int(Object? value, [int fallback = 0]) {
  if (value is int) return value;
  if (value is num) return value.round();
  if (value is String) return int.tryParse(value.trim()) ?? fallback;
  return fallback;
}
