import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:url_launcher/url_launcher.dart';

import '../../app/router.dart';
import '../../core/design/nobo_colors.dart';
import '../../core/design/nobo_metrics.dart';
import '../../core/design/nobo_type.dart';
import '../../core/providers.dart';
import '../../core/ui/adaptive.dart';
import '../../core/ui/controls.dart';
import '../../core/ui/media.dart';
import '../../core/ui/navigation.dart';
import '../../core/ui/surfaces.dart';
import '../../data/models/profile.dart';

/// One row in the settings index — a destination.
///
/// The web app's `components/profile/SettingsIndex.tsx` is the pattern: a set of
/// collapsible category cards, each a short list of one-purpose rows, each row
/// opening its own page. This is that, on a phone.
@immutable
class _SettingsLink {
  const _SettingsLink({
    required this.label,
    required this.hint,
    required this.icon,
    this.route,
    this.webPath,
    this.section,
    this.badge,
    this.ownerOnly = true,
  });

  final String label;
  final String hint;
  final IconData icon;

  /// A native screen.
  final String? route;

  /// The equivalent web page, used when there is no native screen yet. Opening
  /// the real page in the browser is honest; a stub that looks finished is not.
  final String? webPath;

  /// Which in-page section this targets, for rows the web app renders inline on
  /// its profile hub rather than on their own route.
  final String? section;

  final String? badge;

  /// The web app gates every administrative row to the owner roles and leaves
  /// personal rows open to everyone. Only two links ever carried a roles list,
  /// which is how an under-privileged account ends up seeing admin options — so
  /// here the default is "owner only" and personal rows opt out.
  final bool ownerOnly;
}

@immutable
class _SettingsCategory {
  const _SettingsCategory({
    required this.title,
    required this.blurb,
    required this.links,
  });

  final String title;
  final String blurb;
  final List<_SettingsLink> links;
}

/// PROFILE — the settings hub.
///
/// Replaces the flat settings list with the web app's categorised index, and
/// adds the one destination the native app has that the web app does not: Call
/// Recording Sync, which gets its own page exactly like every other row here.
class ProfileHubScreen extends ConsumerStatefulWidget {
  const ProfileHubScreen({super.key});

  @override
  ConsumerState<ProfileHubScreen> createState() => _ProfileHubScreenState();
}

class _ProfileHubScreenState extends ConsumerState<ProfileHubScreen> {
  /// Same storage key as the web app, so the shape you left the page in is the
  /// shape it comes back in.
  static const String _storageKey = 'nobogent_settings_collapsed';

  final Map<String, bool> _collapsed = <String, bool>{};

  @override
  void initState() {
    super.initState();
    unawaited(_restoreCollapsed());
  }

  Future<void> _restoreCollapsed() async {
    try {
      final SharedPreferences prefs = await SharedPreferences.getInstance();
      final String? raw = prefs.getString(_storageKey);
      if (raw == null || raw.isEmpty) return;
      final Object? decoded = jsonDecode(raw);
      if (decoded is! Map<String, dynamic>) return;
      if (!mounted) return;
      setState(() {
        for (final MapEntry<String, dynamic> e in decoded.entries) {
          _collapsed[e.key] = e.value == true;
        }
      });
    } catch (_) {
      // A first visit has nothing stored; the defaults are all expanded.
    }
  }

  Future<void> _toggle(String id) async {
    setState(() => _collapsed[id] = !(_collapsed[id] ?? false));
    try {
      final SharedPreferences prefs = await SharedPreferences.getInstance();
      await prefs.setString(_storageKey, jsonEncode(_collapsed));
    } catch (_) {
      // Storage may be full; the toggle still works for this session.
    }
  }

  List<_SettingsCategory> get _categories => const <_SettingsCategory>[
    _SettingsCategory(
      title: 'Growth & Lead Capture',
      blurb: 'Where leads come from and what happens to them next',
      links: <_SettingsLink>[
        _SettingsLink(
          label: 'CRM & Pipeline',
          hint: 'Every lead, its stage and what happens next',
          icon: Icons.people_outline_rounded,
          route: '/crm',
        ),
        _SettingsLink(
          label: 'Forms & Registrations',
          hint: 'Webinar and event sign-ups, each one a lead',
          icon: Icons.assignment_outlined,
          section: 'forms',
          badge: 'New',
        ),
        _SettingsLink(
          label: 'Automations',
          hint: 'Follow-ups, drip sequences and AI calling',
          icon: Icons.account_tree_outlined,
          webPath: '/dashboard/automations',
        ),
        _SettingsLink(
          label: 'WhatsApp Automation',
          hint: 'Templates, broadcasts and inbound replies',
          icon: Icons.chat_bubble_outline_rounded,
          webPath: '/dashboard/whatsapp-automation',
        ),
      ],
    ),
    _SettingsCategory(
      title: 'AI & Conversation',
      blurb: 'How the agent calls and books people',
      links: <_SettingsLink>[
        _SettingsLink(
          label: 'Nobo AI',
          hint: 'Talk to the agent and review what it has done',
          icon: Icons.smart_toy_outlined,
          route: '/nobogent',
        ),
        _SettingsLink(
          label: 'Voice Agent',
          hint: 'Voice, language and the script it speaks',
          icon: Icons.phone_in_talk_outlined,
          section: 'voice',
        ),
        _SettingsLink(
          label: 'Calendar & Booking',
          hint: 'Available slots and how bookings are confirmed',
          icon: Icons.calendar_month_outlined,
          section: 'calendar',
        ),
      ],
    ),
    _SettingsCategory(
      title: 'Device & Calling',
      blurb: 'Your phone, your call log, your recordings',
      links: <_SettingsLink>[
        _SettingsLink(
          label: 'Call Recording Sync',
          hint: 'Attach the recordings your phone makes to the right lead',
          icon: Icons.mic_none_rounded,
          route: Routes.callRecordingSync,
          badge: 'New',
        ),
      ],
    ),
    _SettingsCategory(
      title: 'Brand & Content',
      blurb: 'What the AI is allowed to look like',
      links: <_SettingsLink>[
        _SettingsLink(
          label: 'Brand Kit',
          hint: 'Colour, artwork the AI copies, and the rules it follows',
          icon: Icons.palette_outlined,
          webPath: '/dashboard/profile/brand',
        ),
        _SettingsLink(
          label: 'Creation Automation',
          hint: 'What gets produced automatically, and when',
          icon: Icons.auto_awesome_outlined,
          webPath: '/dashboard/profile/creation-automation',
        ),
        _SettingsLink(
          label: 'Pipeline Stages',
          hint: 'Rename and reorder the stages your leads move through',
          icon: Icons.view_kanban_outlined,
          webPath: '/dashboard/profile/stages',
        ),
        _SettingsLink(
          label: 'Audiences',
          hint: 'Saved groups of leads for campaigns',
          icon: Icons.groups_outlined,
          webPath: '/dashboard/profile/audiences',
        ),
      ],
    ),
    _SettingsCategory(
      title: 'Team & Accounts',
      blurb: 'Who can work the leads, and which accounts you manage',
      links: <_SettingsLink>[
        _SettingsLink(
          label: 'Team Management',
          hint: 'Agents, permissions and assignment',
          icon: Icons.group_outlined,
          webPath: '/dashboard/team',
        ),
        _SettingsLink(
          label: 'Accounts',
          hint: 'Every client account and what is in it',
          icon: Icons.apartment_outlined,
          webPath: '/dashboard/accounts',
        ),
      ],
    ),
    _SettingsCategory(
      title: 'Billing & Usage',
      blurb: 'What you pay and what you have used',
      links: <_SettingsLink>[
        _SettingsLink(
          label: 'Subscription & Billing',
          hint: 'Plan, invoices and card',
          icon: Icons.credit_card_outlined,
          webPath: '/dashboard/billing',
        ),
        _SettingsLink(
          label: 'Track Usage & Quotas',
          hint: 'Credits spent on images, video, calls and messages',
          icon: Icons.bar_chart_outlined,
          webPath: '/dashboard/usage',
        ),
      ],
    ),
    _SettingsCategory(
      title: 'Activity, Notifications & Compliance',
      blurb: 'What happened, what to be told about, and the legal bits',
      links: <_SettingsLink>[
        _SettingsLink(
          label: 'Account Activity & Audit History',
          hint: 'Lead transfers, AI generations, launches and credits',
          icon: Icons.history_rounded,
          webPath: '/dashboard/profile/history',
        ),
        _SettingsLink(
          label: 'Notifications',
          hint: 'Which alerts reach you and where',
          icon: Icons.notifications_none_rounded,
          route: Routes.notifications,
          ownerOnly: false,
        ),
        _SettingsLink(
          label: 'Plugins & Integrations',
          hint: 'Webhooks and connections to other systems',
          icon: Icons.extension_outlined,
          webPath: '/dashboard/plugins',
        ),
        _SettingsLink(
          label: 'Flagged Questions',
          hint: 'Answers the AI was unsure about',
          icon: Icons.help_outline_rounded,
          section: 'flagged',
        ),
        _SettingsLink(
          label: 'Terms & Privacy Compliance',
          hint: 'The policy attached to every form and message',
          icon: Icons.shield_outlined,
          section: 'legal',
        ),
      ],
    ),
  ];

  /// The native app talks to the same backend as the web dashboard, so a
  /// handoff URL is simply the live product.
  String _webUrl(String path) => 'https://nobogent.com$path';

  Future<void> _openLink(_SettingsLink link) async {
    final String? path = link.webPath;
    if (path == null) {
      if (link.section != null) await _explainInline(link);
      return;
    }

    final bool go = await showNoboConfirm(
      context: context,
      title: link.label,
      message:
          'This page is part of the web dashboard and is not built into the app '
          'yet. It opens in your browser, signed in as you.',
      confirmLabel: 'Open in browser',
    );
    if (!go || !mounted) return;

    final Uri? uri = Uri.tryParse(_webUrl(path));
    if (uri == null) return;
    final bool ok = await launchUrl(uri, mode: LaunchMode.externalApplication);
    if (!ok && mounted) _snack('No browser app is available on this device.');
  }

  /// The web app renders a few settings as sections *inside* the profile page
  /// rather than as their own route. There is no standalone URL to hand off to,
  /// so say that plainly instead of opening the top of the dashboard.
  Future<void> _explainInline(_SettingsLink link) {
    return showNoboConfirm(
      context: context,
      title: link.label,
      message:
          'On the web dashboard this lives inside the Profile page rather than '
          'on its own screen, so there is no direct link to open. Open Profile '
          'on nobogent.com and look for the "${link.section}" section.',
      confirmLabel: 'Got it',
      cancelLabel: 'Close',
    );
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

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final NoboProfile? profile = ref.watch(accountProvider).value;
    final bool isOwner = profile?.isOwnerRole ?? true;

    final List<_SettingsCategory> visible = _categories
        .map(
          (_SettingsCategory cat) => _SettingsCategory(
            title: cat.title,
            blurb: cat.blurb,
            links: cat.links
                .where((_SettingsLink l) => !l.ownerOnly || isOwner)
                .toList(growable: false),
          ),
        )
        .where((_SettingsCategory cat) => cat.links.isNotEmpty)
        .toList(growable: false);

    return RefreshIndicator(
      onRefresh: () async {
        ref.invalidate(accountProvider);
        await ref.read(accountProvider.future).catchError((Object _) => null);
      },
      color: c.primary,
      backgroundColor: c.surface,
      child: ListView(
        physics: const AlwaysScrollableScrollPhysics(),
        padding: EdgeInsets.zero,
        children: <Widget>[
          NoboPageHeader(
            eyebrow: 'Account',
            title: profile?.displayName ?? 'Profile',
            subtitle: 'Your account, your team and every setting in one place.',
            actions: <Widget>[
              NoboCircleAction(
                icon: Icons.settings_outlined,
                onTap: () => context.push(Routes.settings),
                tooltip: 'App settings',
              ),
            ],
          ),
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: NoboSpace.gutter),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                _accountCard(c, profile),
                const SizedBox(height: NoboSpace.base),
                for (final _SettingsCategory category in visible) ...<Widget>[
                  _categoryCard(c, category),
                  const SizedBox(height: NoboSpace.md),
                ],
                const SizedBox(height: NoboSpace.sm),
                Center(
                  child: Text(
                    'Rows marked “Web” open that dashboard page in your browser '
                    '— they are not built into the app yet.',
                    textAlign: TextAlign.center,
                    style: NoboType.caption.copyWith(
                      color: c.inkTertiary,
                      fontSize: 11,
                      height: 1.5,
                    ),
                  ),
                ),
                const SizedBox(height: NoboSpace.giant),
              ],
            ),
          ),
        ],
      ),
    );
  }

  Widget _accountCard(NoboColors c, NoboProfile? profile) {
    return NoboCard(
      child: Row(
        children: <Widget>[
          NoboAvatar(
            name: profile?.displayName ?? 'Nobogent',
            imageUrl: profile?.avatarUrl,
            size: 52,
          ),
          const SizedBox(width: NoboSpace.base),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Text(
                  profile?.displayName ?? 'Not signed in',
                  style: NoboType.subtitle.copyWith(color: c.ink),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
                if (profile?.email != null)
                  Text(
                    profile!.email!,
                    style: NoboType.caption.copyWith(color: c.inkSecondary),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                  ),
                const SizedBox(height: NoboSpace.sm),
                Wrap(
                  spacing: 6,
                  runSpacing: 6,
                  children: <Widget>[
                    if (profile != null)
                      NoboPill(
                        label: profile.workspaceName,
                        tone: NoboPillTone.neutral,
                        dense: true,
                      ),
                    if (profile != null)
                      NoboPill(
                        label: profile.role.toUpperCase(),
                        tone: NoboPillTone.brand,
                        dense: true,
                      ),
                    if (profile != null)
                      NoboPill(
                        label: '${profile.credits.toStringAsFixed(0)} credits',
                        tone: NoboPillTone.credit,
                        dense: true,
                      ),
                    if (profile != null && profile.callingCredits > 0)
                      NoboPill(
                        label:
                            '${profile.callingCredits.toStringAsFixed(0)} '
                            'calling',
                        tone: NoboPillTone.positive,
                        dense: true,
                      ),
                  ],
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }

  Widget _categoryCard(NoboColors c, _SettingsCategory category) {
    final String id = category.title;
    final bool collapsed = _collapsed[id] ?? false;

    return NoboCard(
      padding: EdgeInsets.zero,
      child: Column(
        children: <Widget>[
          InkWell(
            onTap: () => unawaited(_toggle(id)),
            child: Padding(
              padding: const EdgeInsets.fromLTRB(
                NoboSpace.base,
                NoboSpace.md,
                NoboSpace.md,
                NoboSpace.md,
              ),
              child: Row(
                children: <Widget>[
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: <Widget>[
                        Row(
                          children: <Widget>[
                            Flexible(
                              child: Text(
                                category.title,
                                style: NoboType.bodyStrong.copyWith(
                                  color: c.ink,
                                  fontWeight: FontWeight.w700,
                                ),
                              ),
                            ),
                            const SizedBox(width: 6),
                            Container(
                              padding: const EdgeInsets.symmetric(
                                horizontal: 6,
                                vertical: 1,
                              ),
                              decoration: BoxDecoration(
                                color: c.surfaceSunken,
                                borderRadius: NoboRadius.rPill,
                              ),
                              child: Text(
                                '${category.links.length}',
                                style: NoboType.caption.copyWith(
                                  color: c.inkSecondary,
                                  fontSize: 10,
                                  fontWeight: FontWeight.w700,
                                ),
                              ),
                            ),
                          ],
                        ),
                        Text(
                          category.blurb,
                          style: NoboType.caption.copyWith(
                            color: c.inkTertiary,
                            fontSize: 11,
                          ),
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                        ),
                      ],
                    ),
                  ),
                  AnimatedRotation(
                    turns: collapsed ? -0.25 : 0,
                    duration: NoboMotion.fast,
                    child: Icon(
                      Icons.expand_more_rounded,
                      size: 18,
                      color: c.inkTertiary,
                    ),
                  ),
                ],
              ),
            ),
          ),
          if (!collapsed) ...<Widget>[
            Divider(height: 1, color: c.hairline),
            for (int i = 0; i < category.links.length; i++) ...<Widget>[
              if (i > 0)
                Divider(height: 1, color: c.hairline, indent: NoboSpace.base),
              _linkRow(c, category.links[i]),
            ],
          ],
        ],
      ),
    );
  }

  Widget _linkRow(NoboColors c, _SettingsLink link) {
    final bool isNative = link.route != null;
    return InkWell(
      onTap: () {
        final String? route = link.route;
        if (route != null) {
          context.go(route);
          return;
        }
        unawaited(_openLink(link));
      },
      child: Padding(
        padding: const EdgeInsets.symmetric(
          horizontal: NoboSpace.base,
          vertical: NoboSpace.md,
        ),
        child: Row(
          children: <Widget>[
            Container(
              padding: const EdgeInsets.all(8),
              decoration: BoxDecoration(
                color: c.surfaceSunken,
                borderRadius: BorderRadius.circular(NoboRadius.md),
              ),
              child: Icon(link.icon, size: 17, color: c.inkSecondary),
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
                          link.label,
                          style: NoboType.body.copyWith(
                            color: c.ink,
                            fontWeight: FontWeight.w600,
                          ),
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                        ),
                      ),
                      if (link.badge != null) ...<Widget>[
                        const SizedBox(width: 6),
                        Container(
                          padding: const EdgeInsets.symmetric(
                            horizontal: 5,
                            vertical: 1,
                          ),
                          decoration: BoxDecoration(
                            color: c.primaryWash,
                            borderRadius: NoboRadius.rPill,
                          ),
                          child: Text(
                            link.badge!.toUpperCase(),
                            style: NoboType.micro.copyWith(
                              color: c.primary,
                              fontSize: 8,
                              letterSpacing: 0.5,
                            ),
                          ),
                        ),
                      ],
                    ],
                  ),
                  Text(
                    link.hint,
                    style: NoboType.caption.copyWith(
                      color: c.inkTertiary,
                      fontSize: 11,
                      height: 1.35,
                    ),
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                  ),
                ],
              ),
            ),
            const SizedBox(width: NoboSpace.sm),
            if (!isNative)
              Padding(
                padding: const EdgeInsets.only(right: 2),
                child: Icon(
                  Icons.open_in_new_rounded,
                  size: 12,
                  color: c.inkTertiary,
                ),
              ),
            Text(
              isNative ? 'Open' : 'Web',
              style: NoboType.caption.copyWith(
                color: c.inkTertiary,
                fontSize: 10,
                fontWeight: FontWeight.w700,
              ),
            ),
          ],
        ),
      ),
    );
  }
}
