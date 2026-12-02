import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../core/design/nobo_colors.dart';
import '../../core/design/nobo_metrics.dart';
import '../../core/design/nobo_theme.dart';
import '../../core/design/nobo_type.dart';
import '../../core/platform/nobo_platform.dart';
import '../../core/providers.dart';
import '../../core/ui/adaptive.dart';
import '../../core/ui/controls.dart';
import '../../core/ui/feedback.dart';
import '../../core/ui/navigation.dart';
import '../../core/utils/format.dart';
import '../../data/repositories/auth_repository.dart';
import '../../data/repositories/workspace_repository.dart';
import '../../data/workspace_source.dart';
import 'pwa_widgets.dart';

/// Notifications & Alerts — the web app's `/dashboard/notifications`.
///
/// The web page is two tabs, and so is this: the alerts feed (filtered, with the
/// per-row actions) and the delivery matrix that decides which channel — in-app,
/// email, WhatsApp — carries each category of alert.
class NotificationsScreen extends ConsumerStatefulWidget {
  const NotificationsScreen({super.key});

  @override
  ConsumerState<NotificationsScreen> createState() =>
      _NotificationsScreenState();
}

/// The page's two tabs (`?tab=preferences` on the web).
enum _Tab { feed, preferences }

/// The web filter row: All Alerts / Unread / Reminders / Leads / System.
///
/// The native feed has no `reminder` type to filter on — [NoticeKind] splits the
/// same events into approvals, questions and completed/failed task results — so
/// the middle filter is the two kinds that are genuinely waiting on the owner,
/// and completed/failed results sit under System next to the announcements they
/// arrive with.
enum _FeedFilter { all, unread, needsYou, leads, system }

/// The three delivery channels of the preference matrix.
enum _Channel {
  push('Push', 'In-App Push', Icons.smartphone_rounded),
  email('Email', 'Email alerts', Icons.mail_outline_rounded),
  whatsapp('WhatsApp', 'WhatsApp', Icons.chat_bubble_outline_rounded);

  const _Channel(this.label, this.legend, this.icon);

  /// Short name used on the toggle chips.
  final String label;

  /// Full name used in the banner's channel legend.
  final String legend;
  final IconData icon;
}

/// One row of the preference matrix (`NOTIFICATION_CATEGORIES` on the web).
typedef _Category = ({
  String key,
  String title,
  String badge,
  String description,
  IconData icon,
});

const List<_Category> _categories = <_Category>[
  (
    key: 'fresh_lead',
    title: 'Fresh Lead Alerts',
    badge: 'New lead',
    description:
        'A brand-new lead arrived from Meta Ads, the landing page, 99acres, '
        'Housing.com or Magicbricks.',
    icon: Icons.person_add_alt_1_outlined,
  ),
  (
    key: 'lead_assigned',
    title: 'Lead Assignments & Transfers',
    badge: 'Assignment',
    description: 'A lead was assigned or transferred to you or a teammate.',
    icon: Icons.how_to_reg_outlined,
  ),
  (
    key: 'meeting_booked',
    title: 'Site Visits & Meeting Bookings',
    badge: 'Booking',
    description:
        'A prospect booked a site visit, a callback or a calendar appointment.',
    icon: Icons.event_available_outlined,
  ),
  (
    key: 'expert_escalation',
    title: 'Hot Leads & Expert Escalations',
    badge: 'Hot priority',
    description:
        'A call or chat detected high interest, an urgent question or a request '
        'for an expert.',
    icon: Icons.local_fire_department_outlined,
  ),
  (
    key: 'crm_reminder',
    title: 'Follow-up & Task Reminders',
    badge: 'Reminders',
    description:
        'Scheduled follow-up alarms, pending lead notices and daily task alerts.',
    icon: Icons.schedule_outlined,
  ),
  (
    key: 'system_update',
    title: 'System & Campaign Reports',
    badge: 'Reports',
    description:
        'EOD reports, WhatsApp broadcast completions and AI video render '
        'updates.',
    icon: Icons.auto_awesome_outlined,
  ),
  (
    key: 'approval_request',
    title: 'Approval Requests',
    badge: 'Approval',
    description:
        'Something is waiting on your decision before it can run: ad spend, a '
        'broadcast, a published page.',
    icon: Icons.shield_outlined,
  ),
  (
    key: 'call_outcome',
    title: 'Call Outcomes',
    badge: 'Calls',
    description:
        'An AI call finished, was missed, or a lead asked for a human, with the '
        'outcome and the next step.',
    icon: Icons.call_outlined,
  ),
  (
    key: 'credits_low',
    title: 'Credits Running Low',
    badge: 'Credits',
    description:
        'AI or calling credits are nearly exhausted, so work stops until they '
        'are topped up.',
    icon: Icons.account_balance_wallet_outlined,
  ),
  (
    key: 'automation_failure',
    title: 'Automation & Publish Failures',
    badge: 'Failure',
    description:
        'A flow, a scheduled job or a publish attempt failed and needs a person '
        'to look at it.',
    icon: Icons.warning_amber_rounded,
  ),
];

/// The recommended starting point for each role — `DEFAULT_ADMIN_PREFERENCES`
/// and `DEFAULT_AGENT_PREFERENCES` on the web. Shown before (or instead of) a
/// saved answer, so the matrix is never a wall of switches already off.
const Map<String, NotificationChannelSetting> _adminDefaults =
    <String, NotificationChannelSetting>{
      'fresh_lead': (push: true, email: true, whatsapp: true),
      'lead_assigned': (push: true, email: false, whatsapp: false),
      'meeting_booked': (push: true, email: true, whatsapp: true),
      'expert_escalation': (push: true, email: true, whatsapp: true),
      'crm_reminder': (push: true, email: false, whatsapp: false),
      'system_update': (push: true, email: false, whatsapp: false),
      'approval_request': (push: true, email: true, whatsapp: true),
      'call_outcome': (push: true, email: false, whatsapp: false),
      'credits_low': (push: true, email: true, whatsapp: false),
      'automation_failure': (push: true, email: true, whatsapp: false),
    };

const Map<String, NotificationChannelSetting> _agentDefaults =
    <String, NotificationChannelSetting>{
      'fresh_lead': (push: true, email: true, whatsapp: false),
      'lead_assigned': (push: true, email: true, whatsapp: false),
      'meeting_booked': (push: true, email: true, whatsapp: false),
      'expert_escalation': (push: true, email: true, whatsapp: false),
      'crm_reminder': (push: true, email: false, whatsapp: false),
      'system_update': (push: true, email: false, whatsapp: false),
      'approval_request': (push: true, email: true, whatsapp: false),
      'call_outcome': (push: true, email: true, whatsapp: false),
      'credits_low': (push: false, email: false, whatsapp: false),
      'automation_failure': (push: true, email: false, whatsapp: false),
    };

const NotificationChannelSetting _allChannelsOff = (
  push: false,
  email: false,
  whatsapp: false,
);

class _NotificationsScreenState extends ConsumerState<NotificationsScreen> {
  _Tab _tab = _Tab.feed;
  _FeedFilter _filter = _FeedFilter.all;

  /// What this session has already marked read or removed.
  ///
  /// The web page updates its list optimistically and only then talks to the
  /// server; the same overlay keeps a tap feeling immediate here, keeps the read
  /// state visible until the next fetch, and is the only thing that exists in
  /// demo mode, where there is no backend to write to.
  final Set<String> _readHere = <String>{};
  final Set<String> _removedHere = <String>{};

  /// The edited matrix. `null` until the server answers (or forever in demo),
  /// in which case the role's recommended defaults are rendered instead.
  Map<String, NotificationChannelSetting>? _channels;
  bool _prefsLoading = true;
  String? _prefsError;
  bool? _serverIsAdmin;
  bool _dirty = false;
  bool _saving = false;
  bool _sendingTest = false;

  @override
  void initState() {
    super.initState();
    unawaited(_loadPreferences());
  }

  // -------------------------------------------------------------------------
  // Reading
  // -------------------------------------------------------------------------

  bool get _demo => ref.read(demoModeProvider);

  /// `isUserAdminRole` from the web: admin, super_admin and agency all own the
  /// workspace, and only they may route an alert to WhatsApp.
  bool _roleIsAdmin(String? role) {
    final String clean = (role ?? '').toLowerCase().trim();
    return clean == 'admin' || clean == 'super_admin' || clean == 'agency';
  }

  Map<String, NotificationChannelSetting> _defaultsFor(bool isAdmin) =>
      isAdmin ? _adminDefaults : _agentDefaults;

  Map<String, NotificationChannelSetting> _channelsFor(bool isAdmin) =>
      _channels ?? _defaultsFor(isAdmin);

  Future<void> _loadPreferences() async {
    if (_demo) {
      if (mounted) setState(() => _prefsLoading = false);
      return;
    }
    try {
      final NotificationPreferences prefs = await ref
          .read(workspaceRepositoryProvider)
          .notificationPreferences();
      if (!mounted) return;
      setState(() {
        // An empty answer means this account has never chosen: keep the
        // recommended defaults on screen rather than a matrix of blanks.
        _channels = prefs.channels.isEmpty ? null : prefs.channels;
        _serverIsAdmin = prefs.isAdmin;
        _prefsLoading = false;
        _prefsError = null;
        _dirty = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _prefsLoading = false;
        _prefsError = e is NoboFailure
            ? e.message
            : 'Your saved channels could not be loaded, so the recommended '
                  'defaults are shown.';
      });
    }
  }

  Future<void> _refresh() async {
    ref.invalidate(noticesProvider);
    await ref
        .read(noticesProvider.future)
        .catchError((Object _) => const <NoticeSeed>[]);
    if (!_demo) await _loadPreferences();
  }

  // -------------------------------------------------------------------------
  // Feed actions
  // -------------------------------------------------------------------------

  bool _isRead(NoticeSeed notice) =>
      notice.read || _readHere.contains(notice.id);

  bool _matches(NoticeSeed notice, _FeedFilter filter) => switch (filter) {
    _FeedFilter.all => true,
    _FeedFilter.unread => !_isRead(notice),
    _FeedFilter.needsYou =>
      notice.kind == NoticeKind.approval || notice.kind == NoticeKind.question,
    _FeedFilter.leads => notice.kind == NoticeKind.lead,
    _FeedFilter.system =>
      notice.kind == NoticeKind.done ||
          notice.kind == NoticeKind.failed ||
          notice.kind == NoticeKind.system,
  };

  /// The web page's row click: mark it read, then open what it points at.
  ///
  /// A notification row carries no `action_link` in [NoticeSeed], but the
  /// approval and question rows do carry the session they came from, so a tap
  /// still lands on the thing that needs the owner.
  void _open(NoticeSeed notice) {
    if (!_isRead(notice)) unawaited(_markRead(notice.id));
    final String? sessionId = notice.sessionId;
    if (sessionId == null || sessionId.isEmpty) return;
    unawaited(context.push<void>('/session/$sessionId'));
  }

  Future<void> _markRead(String id) async {
    setState(() => _readHere.add(id));
    if (_demo) return;
    try {
      await ref.read(workspaceRepositoryProvider).markNotificationRead(id);
    } catch (e) {
      if (!mounted) return;
      setState(() => _readHere.remove(id));
      _toast(_messageFor(e, 'That alert could not be marked as read.'));
    }
  }

  Future<void> _markAllRead(List<NoticeSeed> feed) async {
    final List<String> ids = feed
        .where((NoticeSeed n) => !_isRead(n))
        .map((NoticeSeed n) => n.id)
        .toList(growable: false);
    if (ids.isEmpty) return;
    setState(() => _readHere.addAll(ids));
    if (_demo) return;
    try {
      await ref.read(workspaceRepositoryProvider).markAllNotificationsRead();
      _toast('All notifications marked as read.');
    } catch (e) {
      if (!mounted) return;
      setState(() => _readHere.removeAll(ids));
      _toast(_messageFor(e, 'They could not all be marked as read.'));
    }
  }

  Future<void> _delete(NoticeSeed notice) async {
    setState(() => _removedHere.add(notice.id));
    if (_demo) return;
    try {
      await ref.read(workspaceRepositoryProvider).deleteNotification(notice.id);
    } catch (e) {
      if (!mounted) return;
      setState(() => _removedHere.remove(notice.id));
      _toast(_messageFor(e, 'That alert could not be removed.'));
    }
  }

  Future<void> _clearAll(List<NoticeSeed> feed) async {
    final bool ok = await showNoboConfirm(
      context: context,
      title: 'Clear all notifications?',
      message:
          'Every alert in this feed is removed for good. Lead follow-up '
          'reminders and team updates keep arriving afterwards.',
      confirmLabel: 'Clear all',
      destructive: true,
    );
    if (!ok || !mounted) return;

    final List<String> ids = feed
        .map((NoticeSeed n) => n.id)
        .toList(growable: false);
    setState(() => _removedHere.addAll(ids));
    if (_demo) {
      _toast('Feed cleared for this session.');
      return;
    }
    try {
      await ref.read(workspaceRepositoryProvider).clearNotifications();
      _toast('All notifications cleared.');
    } catch (e) {
      if (!mounted) return;
      setState(() => _removedHere.removeAll(ids));
      _toast(_messageFor(e, 'The feed could not be cleared.'));
    }
  }

  // -------------------------------------------------------------------------
  // Preference actions
  // -------------------------------------------------------------------------

  void _toggle(String key, _Channel channel, bool isAdmin) {
    if (channel == _Channel.whatsapp && !isAdmin) {
      _toast('WhatsApp alerts are available to admin accounts only.');
      return;
    }
    final Map<String, NotificationChannelSetting> next =
        Map<String, NotificationChannelSetting>.of(_channelsFor(isAdmin));
    final NotificationChannelSetting setting = next[key] ?? _allChannelsOff;
    next[key] = switch (channel) {
      _Channel.push => (
        push: !setting.push,
        email: setting.email,
        whatsapp: setting.whatsapp,
      ),
      _Channel.email => (
        push: setting.push,
        email: !setting.email,
        whatsapp: setting.whatsapp,
      ),
      _Channel.whatsapp => (
        push: setting.push,
        email: setting.email,
        whatsapp: !setting.whatsapp,
      ),
    };
    setState(() {
      _channels = next;
      _dirty = true;
    });
  }

  Future<void> _savePreferences(bool isAdmin) async {
    final Map<String, NotificationChannelSetting> draft = _channelsFor(isAdmin);
    if (_demo) {
      setState(() => _dirty = false);
      _toast('Kept for this session — sign in to store them on your account.');
      return;
    }
    setState(() => _saving = true);
    try {
      final NotificationPreferences saved = await ref
          .read(workspaceRepositoryProvider)
          .saveNotificationPreferences(draft);
      if (!mounted) return;
      setState(() {
        _channels = saved.channels.isEmpty ? null : saved.channels;
        _serverIsAdmin = saved.isAdmin;
        _dirty = false;
        _prefsError = null;
      });
      _toast('Notification preferences saved.');
    } catch (e) {
      if (!mounted) return;
      _toast(_messageFor(e, 'Your preferences could not be saved.'));
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  Future<void> _resetPreferences() async {
    final bool ok = await showNoboConfirm(
      context: context,
      title: 'Reset notification channels?',
      message:
          'Every category goes back to the recommended defaults for your role.',
      confirmLabel: 'Reset',
    );
    if (!ok || !mounted) return;

    if (_demo) {
      setState(() {
        _channels = null;
        _dirty = false;
      });
      _toast('Defaults restored for this session.');
      return;
    }
    setState(() => _saving = true);
    try {
      final NotificationPreferences reset = await ref
          .read(workspaceRepositoryProvider)
          .resetNotificationPreferences();
      if (!mounted) return;
      setState(() {
        _channels = reset.channels.isEmpty ? null : reset.channels;
        _serverIsAdmin = reset.isAdmin;
        _dirty = false;
        _prefsError = null;
      });
      _toast('Preferences reset to defaults.');
    } catch (e) {
      if (!mounted) return;
      _toast(_messageFor(e, 'The defaults could not be restored.'));
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  Future<void> _sendTestAlert() async {
    if (_demo) {
      _toast('Test alerts need a signed-in workspace.');
      return;
    }
    setState(() => _sendingTest = true);
    try {
      await ref.read(workspaceRepositoryProvider).sendTestNotification();
      if (!mounted) return;
      _toast('Test notification dispatched — check this device.');
      ref.invalidate(noticesProvider);
    } catch (e) {
      if (!mounted) return;
      _toast(_messageFor(e, 'The test alert could not be sent.'));
    } finally {
      if (mounted) setState(() => _sendingTest = false);
    }
  }

  // -------------------------------------------------------------------------
  // Chrome
  // -------------------------------------------------------------------------

  String _messageFor(Object error, String fallback) =>
      error is NoboFailure ? error.message : fallback;

  void _toast(String message) {
    if (!mounted) return;
    final NoboColors c = context.nobo;
    ScaffoldMessenger.of(context)
      ..hideCurrentSnackBar()
      ..showSnackBar(
        SnackBar(
          content: Text(
            message,
            style: NoboType.body.copyWith(color: c.onNavy),
          ),
          behavior: SnackBarBehavior.floating,
          backgroundColor: c.navy,
        ),
      );
  }

  @override
  Widget build(BuildContext context) {
    // This screen is deliberately light-only.
    //
    // It is a pushed route rather than a tab, so it had no Scaffold — which meant
    // no app bar, no back affordance, and a Material background that followed the
    // app's dark setting. The result read as a broken page rather than a page.
    // The owner asked for it to stay light, and a notification feed is a reading
    // surface where a sudden dark sheet after a light one is disorienting, so the
    // light palette is pinned here rather than inherited.
    return Theme(
      data: NoboTheme.material(brightness: Brightness.light),
      child: Builder(
        builder: (BuildContext lightContext) {
          final NoboColors c = lightContext.nobo;
          return Scaffold(
            backgroundColor: c.canvas,
            appBar: AppBar(
              backgroundColor: c.surface,
              surfaceTintColor: Colors.transparent,
              elevation: 0,
              scrolledUnderElevation: 0.5,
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
                'Notifications',
                style: NoboType.bodyStrong.copyWith(color: c.ink),
              ),
            ),
            body: _body(lightContext, c),
          );
        },
      ),
    );
  }

  Widget _body(BuildContext context, NoboColors c) {
    final AsyncValue<List<NoticeSeed>> async = ref.watch(noticesProvider);
    final String? role = ref.watch(accountProvider).value?.role;
    final bool isAdmin = _serverIsAdmin ?? _roleIsAdmin(role);

    final List<NoticeSeed> feed = (async.value ?? const <NoticeSeed>[])
        .where((NoticeSeed n) => !_removedHere.contains(n.id))
        .toList(growable: false);
    final int unread = feed.where((NoticeSeed n) => !_isRead(n)).length;
    final List<NoticeSeed> shown = feed
        .where((NoticeSeed n) => _matches(n, _filter))
        .toList(growable: false);

    return RefreshIndicator(
      onRefresh: _refresh,
      color: c.primary,
      backgroundColor: c.surface,
      child: CustomScrollView(
        physics: const AlwaysScrollableScrollPhysics(),
        slivers: <Widget>[
          SliverToBoxAdapter(
            child: _header(c, unread, isAdmin),
          ),
          if (_tab == _Tab.feed)
            ..._feedSlivers(c, async, feed, shown, unread)
          else
            ..._preferenceSlivers(c, isAdmin),
          const SliverToBoxAdapter(child: SizedBox(height: NoboSpace.giant)),
        ],
      ),
    );
  }

  Widget _header(NoboColors c, int unread, bool isAdmin) {
    final bool feed = _tab == _Tab.feed;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        NoboPageHeader(
          title: 'Notifications & Alerts',
          subtitle: feed
              ? (unread == 0
                    ? 'You are all caught up'
                    : '$unread unread · lead events, assignments, follow-ups')
              : 'Choose which alerts reach you, and where.',
          actions: <Widget>[
            if (feed)
              NoboCircleAction(
                icon: Icons.refresh_rounded,
                onTap: () => unawaited(_refresh()),
                tooltip: 'Refresh notifications',
              ),
          ],
        ),
        Padding(
          padding: const EdgeInsets.fromLTRB(
            NoboSpace.gutter,
            0,
            NoboSpace.gutter,
            NoboSpace.md,
          ),
          child: NoboSegmented<_Tab>(
            segments: <({_Tab value, String label})>[
              (value: _Tab.feed, label: feed && unread > 0
                  ? 'Alerts feed · $unread'
                  : 'Alerts feed'),
              (value: _Tab.preferences, label: 'Preferences'),
            ],
            selected: _tab,
            onChanged: (_Tab tab) => setState(() => _tab = tab),
          ),
        ),
      ],
    );
  }

  // -------------------------------------------------------------------------
  // Feed
  // -------------------------------------------------------------------------

  List<Widget> _feedSlivers(
    NoboColors c,
    AsyncValue<List<NoticeSeed>> async,
    List<NoticeSeed> feed,
    List<NoticeSeed> shown,
    int unread,
  ) {
    return <Widget>[
      SliverToBoxAdapter(child: _filterRow(c, feed, unread)),
      SliverToBoxAdapter(child: _feedToolbar(feed, unread)),
      if (async.isLoading && !async.hasValue)
        const SliverToBoxAdapter(
          child: SizedBox(height: 200, child: PwaLoading()),
        )
      else if (async.hasError && !async.hasValue)
        SliverToBoxAdapter(
          child: NoboErrorState(
            error: async.error!,
            onRetry: () => ref.invalidate(noticesProvider),
          ),
        )
      else if (shown.isEmpty)
        SliverToBoxAdapter(child: _emptyCard(c))
      else
        SliverList.builder(
          itemCount: shown.length,
          itemBuilder: (BuildContext context, int index) {
            final NoticeSeed notice = shown[index];
            return Padding(
              padding: const EdgeInsets.fromLTRB(
                NoboSpace.gutter,
                0,
                NoboSpace.gutter,
                NoboSpace.sm,
              ),
              child: _NoticeRow(
                notice: notice,
                read: _isRead(notice),
                onOpen: () => _open(notice),
                onMarkRead: () => unawaited(_markRead(notice.id)),
                onDelete: () => unawaited(_delete(notice)),
              ),
            );
          },
        ),
    ];
  }

  Widget _filterRow(NoboColors c, List<NoticeSeed> feed, int unread) {
    final List<({_FeedFilter value, String label, int count})> filters =
        <({_FeedFilter value, String label, int count})>[
          (value: _FeedFilter.all, label: 'All alerts', count: feed.length),
          (value: _FeedFilter.unread, label: 'Unread', count: unread),
          (
            value: _FeedFilter.needsYou,
            label: 'Needs you',
            count: feed.where((NoticeSeed n) => _matches(n, _FeedFilter.needsYou)).length,
          ),
          (
            value: _FeedFilter.leads,
            label: 'Leads',
            count: feed.where((NoticeSeed n) => _matches(n, _FeedFilter.leads)).length,
          ),
          (
            value: _FeedFilter.system,
            label: 'System',
            count: feed.where((NoticeSeed n) => _matches(n, _FeedFilter.system)).length,
          ),
        ];

    return SingleChildScrollView(
      scrollDirection: Axis.horizontal,
      padding: const EdgeInsets.fromLTRB(
        NoboSpace.gutter,
        0,
        NoboSpace.gutter,
        NoboSpace.sm,
      ),
      child: Row(
        children: <Widget>[
          for (final ({_FeedFilter value, String label, int count}) filter
              in filters)
            Padding(
              padding: const EdgeInsets.only(right: 6),
              child: PwaFilterPill(
                label: filter.label,
                count: filter.count,
                selected: _filter == filter.value,
                onTap: () => setState(() => _filter = filter.value),
              ),
            ),
        ],
      ),
    );
  }

  Widget _feedToolbar(List<NoticeSeed> feed, int unread) {
    if (feed.isEmpty) return const SizedBox.shrink();
    return Padding(
      padding: const EdgeInsets.fromLTRB(
        NoboSpace.gutter,
        0,
        NoboSpace.gutter,
        NoboSpace.md,
      ),
      child: Wrap(
        spacing: NoboSpace.sm,
        runSpacing: NoboSpace.sm,
        children: <Widget>[
          if (unread > 0)
            NoboButton(
              label: 'Mark all read',
              icon: Icons.done_all_rounded,
              variant: NoboButtonVariant.tonal,
              size: NoboButtonSize.small,
              onPressed: () => unawaited(_markAllRead(feed)),
            ),
          NoboButton(
            label: 'Clear all',
            icon: Icons.delete_outline_rounded,
            variant: NoboButtonVariant.outline,
            size: NoboButtonSize.small,
            onPressed: () => unawaited(_clearAll(feed)),
          ),
        ],
      ),
    );
  }

  Widget _emptyCard(NoboColors c) {
    final bool filtered = _filter != _FeedFilter.all;
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: NoboSpace.gutter),
      child: PwaCard(
        child: NoboEmptyState(
          compact: true,
          icon: Icons.inbox_rounded,
          title: 'No notifications in this filter',
          message: filtered
              ? 'Nothing matches this filter right now. Switch back to All '
                    'alerts, or choose which alerts you want delivered.'
              : 'You are completely caught up. New lead follow-up reminders and '
                    'team updates appear here automatically.',
          actionLabel: filtered
              ? 'Show all alerts'
              : 'Manage notification preferences',
          onAction: () {
            if (filtered) {
              setState(() => _filter = _FeedFilter.all);
            } else {
              setState(() => _tab = _Tab.preferences);
            }
          },
        ),
      ),
    );
  }

  // -------------------------------------------------------------------------
  // Preferences
  // -------------------------------------------------------------------------

  List<Widget> _preferenceSlivers(NoboColors c, bool isAdmin) {
    return <Widget>[
      SliverToBoxAdapter(
        child: Padding(
          padding: const EdgeInsets.fromLTRB(
            NoboSpace.gutter,
            0,
            NoboSpace.gutter,
            NoboSpace.md,
          ),
          child: _banner(c, isAdmin),
        ),
      ),
      SliverToBoxAdapter(
        child: Padding(
          padding: const EdgeInsets.fromLTRB(
            NoboSpace.gutter,
            0,
            NoboSpace.gutter,
            NoboSpace.md,
          ),
          child: _saveBar(c, isAdmin),
        ),
      ),
      if (_prefsLoading)
        const SliverToBoxAdapter(
          child: SizedBox(height: 180, child: PwaLoading()),
        )
      else
        SliverList.builder(
          itemCount: _categories.length,
          itemBuilder: (BuildContext context, int index) {
            final _Category category = _categories[index];
            final NotificationChannelSetting setting =
                _channelsFor(isAdmin)[category.key] ?? _allChannelsOff;
            return Padding(
              padding: const EdgeInsets.fromLTRB(
                NoboSpace.gutter,
                0,
                NoboSpace.gutter,
                NoboSpace.sm,
              ),
              child: _CategoryCard(
                category: category,
                setting: setting,
                isAdmin: isAdmin,
                onToggle: (_Channel channel) =>
                    _toggle(category.key, channel, isAdmin),
              ),
            );
          },
        ),
    ];
  }

  Widget _banner(NoboColors c, bool isAdmin) {
    return Container(
      padding: const EdgeInsets.all(NoboSpace.md),
      decoration: BoxDecoration(
        color: c.navy,
        borderRadius: NoboRadius.rLg,
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Icon(Icons.tune_rounded, size: 15, color: c.onNavy),
              const SizedBox(width: 6),
              Expanded(
                child: Text(
                  'Multi-channel dispatcher',
                  style: NoboType.headline.copyWith(color: c.onNavy),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
              ),
            ],
          ),
          const SizedBox(height: 4),
          Text(
            'Choose which channels deliver each category of alert.',
            style: NoboType.caption.copyWith(
              color: c.onNavy.withValues(alpha: 0.72),
            ),
          ),
          if (!isAdmin) ...<Widget>[
            const SizedBox(height: 4),
            Text(
              'WhatsApp alerts are reserved for admin accounts.',
              style: NoboType.caption.copyWith(color: c.caution),
            ),
          ],
          const SizedBox(height: NoboSpace.sm),
          Wrap(
            spacing: 6,
            runSpacing: 6,
            children: <Widget>[
              for (final _Channel channel in _Channel.values)
                _legendChip(
                  c,
                  channel,
                  muted: channel == _Channel.whatsapp && !isAdmin,
                ),
            ],
          ),
        ],
      ),
    );
  }

  Widget _legendChip(NoboColors c, _Channel channel, {required bool muted}) {
    final Color fg = c.onNavy.withValues(alpha: muted ? 0.45 : 0.92);
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
      decoration: BoxDecoration(
        color: c.onNavy.withValues(alpha: muted ? 0.05 : 0.12),
        borderRadius: NoboRadius.rPill,
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          Icon(channel.icon, size: 12, color: fg),
          const SizedBox(width: 4),
          Text(channel.legend, style: NoboType.caption.copyWith(color: fg)),
        ],
      ),
    );
  }

  Widget _saveBar(NoboColors c, bool isAdmin) {
    final bool blocked = _saving || _sendingTest;
    return PwaCard(
      padding: const EdgeInsets.all(NoboSpace.md),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Icon(
                _dirty
                    ? Icons.error_outline_rounded
                    : Icons.check_circle_outline_rounded,
                size: 14,
                color: _dirty ? c.caution : c.positive,
              ),
              const SizedBox(width: 5),
              Expanded(
                child: Text(
                  _dirty ? 'You have unsaved changes' : 'Settings up to date',
                  style: NoboType.label.copyWith(
                    color: _dirty ? c.caution : c.inkSecondary,
                  ),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
              ),
            ],
          ),
          if (_prefsError != null) ...<Widget>[
            const SizedBox(height: NoboSpace.sm),
            NoboInlineError(message: _prefsError!),
          ],
          const SizedBox(height: NoboSpace.md),
          NoboButton(
            label: 'Save preferences',
            icon: Icons.save_outlined,
            variant: NoboButtonVariant.primary,
            size: NoboButtonSize.small,
            expand: true,
            loading: _saving,
            onPressed: _saving || !_dirty
                ? null
                : () => unawaited(_savePreferences(isAdmin)),
          ),
          const SizedBox(height: NoboSpace.sm),
          Wrap(
            spacing: NoboSpace.sm,
            runSpacing: NoboSpace.sm,
            children: <Widget>[
              NoboButton(
                label: 'Send test alert',
                icon: Icons.send_rounded,
                variant: NoboButtonVariant.tonal,
                size: NoboButtonSize.small,
                loading: _sendingTest,
                onPressed: blocked ? null : () => unawaited(_sendTestAlert()),
              ),
              NoboButton(
                label: 'Reset defaults',
                icon: Icons.restart_alt_rounded,
                variant: NoboButtonVariant.outline,
                size: NoboButtonSize.small,
                onPressed: blocked ? null : () => unawaited(_resetPreferences()),
              ),
            ],
          ),
        ],
      ),
    );
  }
}

/// One notification row: kind badge, relative time, title, message, and the two
/// actions the web page puts on every row that can take them.
class _NoticeRow extends StatelessWidget {
  const _NoticeRow({
    required this.notice,
    required this.read,
    required this.onOpen,
    required this.onMarkRead,
    required this.onDelete,
  });

  final NoticeSeed notice;
  final bool read;
  final VoidCallback onOpen;
  final VoidCallback onMarkRead;
  final VoidCallback onDelete;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final (IconData icon, String badge, Color tone) = switch (notice.kind) {
      NoticeKind.approval => (
        Icons.shield_outlined,
        'Approval',
        c.danger,
      ),
      NoticeKind.question => (
        Icons.help_outline_rounded,
        'Question',
        c.primary,
      ),
      NoticeKind.done => (
        Icons.check_circle_outline_rounded,
        'Completed',
        c.positive,
      ),
      NoticeKind.failed => (
        Icons.error_outline_rounded,
        'Failed',
        c.caution,
      ),
      NoticeKind.lead => (
        Icons.person_add_alt_1_outlined,
        'Lead alert',
        c.primary,
      ),
      NoticeKind.system => (
        Icons.info_outline_rounded,
        'System',
        c.inkSecondary,
      ),
    };

    final String? body = notice.body?.trim();

    return PwaCard(
      onTap: onOpen,
      padding: const EdgeInsets.fromLTRB(
        NoboSpace.md,
        NoboSpace.sm,
        NoboSpace.xs,
        NoboSpace.sm,
      ),
      color: read
          ? null
          : Color.alphaBlend(c.primary.withValues(alpha: 0.05), c.surface),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Container(
            width: 30,
            height: 30,
            decoration: BoxDecoration(
              color: tone.withValues(alpha: 0.10),
              borderRadius: NoboRadius.rSm,
            ),
            child: Icon(icon, size: 16, color: tone),
          ),
          const SizedBox(width: NoboSpace.sm),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Row(
                  children: <Widget>[
                    Flexible(
                      child: Text(
                        badge.toUpperCase(),
                        style: NoboType.micro.copyWith(color: tone),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                      ),
                    ),
                    const SizedBox(width: 5),
                    Text(
                      timeAgo(notice.createdAt),
                      style: NoboType.caption.copyWith(color: c.inkTertiary),
                      maxLines: 1,
                    ),
                    if (!read) ...<Widget>[
                      const SizedBox(width: 5),
                      Container(
                        width: 6,
                        height: 6,
                        decoration: BoxDecoration(
                          color: c.primary,
                          shape: BoxShape.circle,
                        ),
                      ),
                    ],
                  ],
                ),
                const SizedBox(height: 2),
                Text(
                  notice.title,
                  style: NoboType.body.copyWith(
                    color: c.ink,
                    fontWeight: read ? FontWeight.w500 : FontWeight.w700,
                  ),
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                ),
                if (body != null && body.isNotEmpty) ...<Widget>[
                  const SizedBox(height: 1),
                  Text(
                    body,
                    style: NoboType.caption.copyWith(
                      color: c.inkSecondary,
                      height: 1.4,
                    ),
                    maxLines: 3,
                    overflow: TextOverflow.ellipsis,
                  ),
                ],
              ],
            ),
          ),
          const SizedBox(width: NoboSpace.xxs),
          Column(
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              if (!read)
                _RowAction(
                  icon: Icons.check_circle_outline_rounded,
                  tooltip: 'Mark as read',
                  onTap: onMarkRead,
                ),
              _RowAction(
                icon: Icons.delete_outline_rounded,
                tooltip: 'Delete notification',
                onTap: onDelete,
              ),
            ],
          ),
        ],
      ),
    );
  }
}

/// A quiet 28pt icon action. The web page uses 24pt icon buttons on each row and
/// relies on the row itself for the primary action, so these stay small and
/// grey until the row is what the owner is looking at.
class _RowAction extends StatelessWidget {
  const _RowAction({
    required this.icon,
    required this.tooltip,
    required this.onTap,
  });

  final IconData icon;
  final String tooltip;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Tooltip(
      message: tooltip,
      child: GestureDetector(
        onTap: onTap,
        behavior: HitTestBehavior.opaque,
        child: Padding(
          padding: const EdgeInsets.all(6),
          child: Icon(icon, size: 17, color: c.inkTertiary),
        ),
      ),
    );
  }
}

/// One category of the preference matrix with its three channel switches.
class _CategoryCard extends StatelessWidget {
  const _CategoryCard({
    required this.category,
    required this.setting,
    required this.isAdmin,
    required this.onToggle,
  });

  final _Category category;
  final NotificationChannelSetting setting;
  final bool isAdmin;
  final ValueChanged<_Channel> onToggle;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return PwaCard(
      padding: const EdgeInsets.all(NoboSpace.md),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Container(
                width: 30,
                height: 30,
                decoration: BoxDecoration(
                  color: c.surfaceSunken,
                  borderRadius: NoboRadius.rSm,
                ),
                child: Icon(category.icon, size: 16, color: c.inkSecondary),
              ),
              const SizedBox(width: NoboSpace.sm),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Row(
                      children: <Widget>[
                        Flexible(
                          child: Text(
                            category.title,
                            style: NoboType.bodyStrong.copyWith(color: c.ink),
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                          ),
                        ),
                        const SizedBox(width: 5),
                        Text(
                          category.badge.toUpperCase(),
                          style: NoboType.micro.copyWith(color: c.inkTertiary),
                          maxLines: 1,
                        ),
                      ],
                    ),
                    const SizedBox(height: 1),
                    Text(
                      category.description,
                      style: NoboType.caption.copyWith(
                        color: c.inkSecondary,
                        height: 1.4,
                      ),
                      maxLines: 3,
                      overflow: TextOverflow.ellipsis,
                    ),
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
              for (final _Channel channel in _Channel.values)
                if (channel != _Channel.whatsapp || isAdmin)
                  _ChannelChip(
                    channel: channel,
                    on: switch (channel) {
                      _Channel.push => setting.push,
                      _Channel.email => setting.email,
                      _Channel.whatsapp => setting.whatsapp,
                    },
                    adminOnly: channel == _Channel.whatsapp && isAdmin,
                    onTap: () => onToggle(channel),
                  ),
            ],
          ),
        ],
      ),
    );
  }
}

/// A channel switch, drawn as a chip rather than a slab of iOS switches: ten
/// categories × three channels is thirty switches, and thirty switches is the
/// clutter this screen was pulled up for.
class _ChannelChip extends StatelessWidget {
  const _ChannelChip({
    required this.channel,
    required this.on,
    required this.adminOnly,
    required this.onTap,
  });

  final _Channel channel;
  final bool on;
  final bool adminOnly;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final Color tone = switch (channel) {
      _Channel.push => c.primary,
      _Channel.email => c.accent,
      _Channel.whatsapp => c.positive,
    };
    final Color fg = on ? tone : c.inkTertiary;

    return GestureDetector(
      onTap: onTap,
      behavior: HitTestBehavior.opaque,
      child: Semantics(
        button: true,
        selected: on,
        label: '${channel.label} ${on ? 'on' : 'off'}',
        child: Container(
          padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 6),
          decoration: BoxDecoration(
            color: on ? tone.withValues(alpha: 0.10) : c.surfaceSunken,
            borderRadius: NoboRadius.rPill,
            border: Border.all(
              color: on ? tone.withValues(alpha: 0.35) : c.border,
            ),
          ),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              Icon(channel.icon, size: 12, color: fg),
              const SizedBox(width: 5),
              Text(channel.label, style: NoboType.label.copyWith(color: fg)),
              if (adminOnly) ...<Widget>[
                const SizedBox(width: 4),
                Text(
                  'ADMIN',
                  style: NoboType.micro.copyWith(color: fg, letterSpacing: 0.4),
                ),
              ],
            ],
          ),
        ),
      ),
    );
  }
}
