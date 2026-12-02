/// TEAM, SUBSCRIPTION AND USAGE — the three account pages of the web dashboard,
/// ported together because they answer one question between them: who may work
/// in this workspace, what it is paying for, and what it has spent.
///
/// All three are pushed pages with the standard back-arrow bar, and all three
/// read the same backend the browser does:
///
/// * **Team** — `GET /api/team?adminId=…`, falling back to the `profiles` rows
///   whose `parent_id`/`agency_id` is the owner. Adding a member posts to
///   `/api/team`, which is the only place that may create a login and count the
///   plan's seats.
/// * **Billing** — `GET /api/subscription/usage` for the plan name, the reset
///   date and both credit wallets, plus `profiles.subscription_status` for the
///   status itself.
/// * **Usage** — the same endpoint, which also carries the plan's quotas and
///   pages the `credit_transactions` ledger.
///
/// Two things are deliberately not reproduced, and both are stated on screen
/// rather than faked: **payments** (the web app opens Razorpay Checkout v1, a
/// browser script, so there is no in-app checkout to call) and **access
/// changes** (disabling, editing a member's login and offboarding with lead
/// reassignment are `PATCH`/`DELETE` routes, and `NoboHttp` sends neither).
/// Where the web app does those, these screens hand back to the dashboard.
library;

import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:intl/intl.dart';
import 'package:url_launcher/url_launcher.dart';

import '../../core/design/nobo_colors.dart';
import '../../core/design/nobo_metrics.dart';
import '../../core/design/nobo_type.dart';
import '../../core/platform/nobo_platform.dart';
import '../../core/providers.dart';
import '../../core/ui/adaptive.dart';
import '../../core/ui/controls.dart';
import '../../core/ui/feedback.dart';
import '../../core/ui/media.dart';
import '../../core/ui/surfaces.dart';
import '../../core/utils/json.dart';
import '../../data/models/profile.dart';
import '../../data/repositories/nobo_failure.dart';

/// Where the browser version of these pages lives.
const String _webDashboard = 'https://nobogent.com';

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

/// Pops this pushed page.
///
/// `context.pop()` throws when there is nothing beneath the route — which is the
/// case while these screens are opened directly rather than from the settings
/// index — so the Navigator gets the last word.
void _pop(BuildContext context) {
  if (context.canPop()) {
    context.pop();
    return;
  }
  unawaited(Navigator.of(context).maybePop());
}

/// Opens the equivalent dashboard page in the browser.
Future<void> _openDashboard(BuildContext context, String path) async {
  final Uri? uri = Uri.tryParse('$_webDashboard$path');
  if (uri == null) return;
  final bool opened = await launchUrl(uri, mode: LaunchMode.externalApplication);
  if (!opened && context.mounted) {
    _snack(context, 'No browser app is available on this device.');
  }
}

/// The app's toast. Same shape as every other settings screen.
void _snack(BuildContext context, String message) {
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

/// `1,840` / `1,234.5` — grouped digits, no trailing zeros.
String _num(num value) => NumberFormat('#,##0.##').format(value);

/// `1,840.00` — the rupee equivalent the usage page shows under the balance.
String _money(num value) => NumberFormat('#,##0.00').format(value);

String _fmtDate(DateTime when) => DateFormat('d MMM yyyy').format(when);

String _fmtDateTime(DateTime when) => DateFormat('d MMM, h:mm a').format(when);

/// `ai_generation` → `Ai generation`. The API's own key, made presentable.
String _titleCase(String value) {
  final String spaced = value.replaceAll('_', ' ').trim();
  if (spaced.isEmpty) return spaced;
  return '${spaced[0].toUpperCase()}${spaced.substring(1)}';
}

// ---------------------------------------------------------------------------
// Page shell
// ---------------------------------------------------------------------------

/// The standard pushed page: canvas, back arrow, one title, optional actions.
class _NoboSubPage extends StatelessWidget {
  const _NoboSubPage({
    required this.title,
    required this.child,
    this.actions = const <Widget>[],
  });

  final String title;
  final Widget child;
  final List<Widget> actions;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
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
          onPressed: () => _pop(context),
          tooltip: 'Back',
        ),
        title: Text(
          title,
          style: NoboType.bodyStrong.copyWith(color: c.ink),
        ),
        actions: actions,
      ),
      body: child,
    );
  }
}

// ---------------------------------------------------------------------------
// TEAM
// ---------------------------------------------------------------------------

/// Who has access to this workspace, and in what role.
///
/// The web page is a card grid of members with a search box, an "Add Member"
/// modal and three per-member actions. Two of the three survive the port
/// unchanged — the list and the invite — because they map onto routes the app can
/// reach. The third (disable, edit login, offboard with lead reassignment) is a
/// `PATCH`/`DELETE` pair, so tapping a member explains that and offers the
/// dashboard instead of pretending to do it.
class TeamScreen extends ConsumerStatefulWidget {
  const TeamScreen({super.key});

  @override
  ConsumerState<TeamScreen> createState() => _TeamScreenState();
}

class _TeamScreenState extends ConsumerState<TeamScreen> {
  final TextEditingController _search = TextEditingController();

  bool _loading = true;
  Object? _error;
  List<_TeamMember> _members = const <_TeamMember>[];
  String _query = '';

  @override
  void initState() {
    super.initState();
    if (ref.read(demoModeProvider)) {
      // The team list is a backend read and the demo build has no backend to
      // read from. Show the empty state rather than a spinner that never ends.
      _loading = false;
    } else {
      // `first` skips the leading setState, which is not legal while initState
      // is still running; `_loading` already starts true.
      unawaited(_load(first: true));
    }
  }

  @override
  void dispose() {
    _search.dispose();
    super.dispose();
  }

  /// The workspace whose team this is: the viewer's own, or — for a field agent —
  /// the parent they work under, exactly as the web page resolves it.
  String? _ownerId(NoboProfile? me) {
    if (me == null) return null;
    if (me.role.toLowerCase() == 'agent') {
      return me.parentId ?? me.agencyId ?? me.id;
    }
    return me.id;
  }

  Future<void> _load({bool first = false}) async {
    if (!first && mounted) {
      setState(() => _error = null);
    }
    try {
      final NoboProfile? me = ref.read(accountProvider).value;
      final List<Map<String, dynamic>> rows = await ref
          .read(workspaceRepositoryProvider)
          .teamMembers(adminId: _ownerId(me));
      if (!mounted) return;
      final List<_TeamMember> members = rows
          .map(_TeamMember.fromJson)
          .where((_TeamMember m) => m.id.isNotEmpty)
          .toList(growable: false);
      setState(() {
        _members = members;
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

  Future<void> _openAddMember() async {
    final NoboProfile? me = ref.read(accountProvider).value;
    final String? message = await showNoboSheet<String>(
      context: context,
      builder: (BuildContext ctx) => _AddMemberSheet(ownerId: _ownerId(me)),
    );
    if (message == null || !mounted) return;
    _snack(context, message);
    await _load();
  }

  Future<void> _openMember(_TeamMember member) async {
    await showNoboSheet<void>(
      context: context,
      builder: (BuildContext ctx) {
        final NoboColors c = ctx.nobo;
        return SafeArea(
          top: false,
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
                NoboSheetHeader(
                  title: member.name,
                  subtitle:
                      '${member.isAdmin ? 'Admin' : 'Agent'} · '
                      '${member.disabled ? 'access disabled' : 'active'}',
                  onClose: () => Navigator.of(ctx).pop(),
                ),
                NoboCard(
                  padding: const EdgeInsets.symmetric(
                    horizontal: NoboSpace.base,
                    vertical: NoboSpace.sm,
                  ),
                  child: Column(
                    children: <Widget>[
                      NoboMetaRow(
                        label: 'Sign-in email',
                        value: member.email ?? 'Not on record',
                        icon: Icons.alternate_email_rounded,
                      ),
                      NoboMetaRow(
                        label: 'Role',
                        value: member.isAdmin ? 'Admin' : 'Agent',
                        icon: Icons.shield_outlined,
                      ),
                      NoboMetaRow(
                        label: 'Access',
                        value: member.disabled ? 'Disabled' : 'Active',
                        icon: member.disabled
                            ? Icons.lock_outline_rounded
                            : Icons.lock_open_rounded,
                      ),
                      NoboMetaRow(
                        label: 'Added',
                        value: member.addedAt == null
                            ? 'Recently'
                            : _fmtDate(member.addedAt!),
                        icon: Icons.event_rounded,
                      ),
                    ],
                  ),
                ),
                const SizedBox(height: NoboSpace.base),
                const _WebOnlyCard(
                  title: 'Access changes run on the dashboard',
                  message:
                      'Turning access off, changing the email or password '
                      'somebody signs in with, and offboarding a member — '
                      'including handing their leads to someone else — all take '
                      'a write the app does not send. Open the team page in your '
                      'browser to do any of them.',
                  path: '/dashboard/team',
                ),
                const SizedBox(height: NoboSpace.sm),
                Center(
                  child: Text(
                    member.addedLabel,
                    style: NoboType.caption.copyWith(
                      color: c.inkTertiary,
                      fontSize: 11,
                    ),
                  ),
                ),
              ],
            ),
          ),
        );
      },
    );
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final bool demo = ref.watch(demoModeProvider);
    final NoboProfile? me = ref.watch(accountProvider).value;
    final bool canManage = me?.isOwnerRole ?? true;
    final String query = _query.trim().toLowerCase();
    final List<_TeamMember> visible = query.isEmpty
        ? _members
        : _members
              .where(
                (_TeamMember m) =>
                    m.name.toLowerCase().contains(query) ||
                    (m.email ?? '').toLowerCase().contains(query),
              )
              .toList(growable: false);

    return _NoboSubPage(
      title: 'Internal Team',
      actions: <Widget>[
        IconButton(
          icon: const Icon(Icons.refresh_rounded, size: 20),
          onPressed: demo ? null : () => unawaited(_load()),
          tooltip: 'Refresh',
        ),
      ],
      child: RefreshIndicator(
        color: c.primary,
        backgroundColor: c.surface,
        onRefresh: demo ? () async {} : _load,
        child: ListView(
          physics: const AlwaysScrollableScrollPhysics(),
          padding: const EdgeInsets.fromLTRB(
            NoboSpace.gutter,
            NoboSpace.base,
            NoboSpace.gutter,
            NoboSpace.giant,
          ),
          children: <Widget>[
            _intro(c, me, canManage, demo),
            const SizedBox(height: NoboSpace.base),
            if (!demo && _members.isNotEmpty) ...<Widget>[
              NoboTextField(
                controller: _search,
                hint: 'Search team members by name or email…',
                prefixIcon: Icons.search_rounded,
                onChanged: (String value) => setState(() => _query = value),
              ),
              const SizedBox(height: NoboSpace.base),
            ],
            ..._content(c, demo, visible, canManage),
          ],
        ),
      ),
    );
  }

  Widget _intro(
    NoboColors c,
    NoboProfile? me,
    bool canManage,
    bool demo,
  ) {
    final int active = _members
        .where((_TeamMember m) => !m.disabled)
        .length;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Text('Internal team', style: NoboType.title.copyWith(color: c.ink)),
        const SizedBox(height: 6),
        Text(
          'Manage staff roles and access for '
          '${me?.workspaceName ?? 'your workspace'}.',
          style: NoboType.body.copyWith(color: c.inkSecondary, height: 1.45),
        ),
        if (!demo && _members.isNotEmpty) ...<Widget>[
          const SizedBox(height: NoboSpace.md),
          Wrap(
            spacing: 6,
            runSpacing: 6,
            children: <Widget>[
              NoboPill(
                label:
                    '${_members.length} '
                    'member${_members.length == 1 ? '' : 's'}',
                tone: NoboPillTone.brand,
                dense: true,
              ),
              NoboPill(
                label: '$active active',
                tone: NoboPillTone.positive,
                dense: true,
              ),
              if (_members.length != active)
                NoboPill(
                  label: '${_members.length - active} disabled',
                  tone: NoboPillTone.danger,
                  dense: true,
                ),
            ],
          ),
        ],
        if (!demo && canManage) ...<Widget>[
          const SizedBox(height: NoboSpace.base),
          NoboButton(
            label: 'Add member',
            icon: Icons.person_add_alt_1_rounded,
            expand: true,
            onPressed: () => unawaited(_openAddMember()),
          ),
        ],
      ],
    );
  }

  List<Widget> _content(
    NoboColors c,
    bool demo,
    List<_TeamMember> visible,
    bool canManage,
  ) {
    if (demo) {
      return <Widget>[
        NoboEmptyState(
          icon: Icons.groups_outlined,
          title: 'The team list needs your live account',
          message:
              'This build is running on the demo workspace, so there is no '
              'backend to read members from. Sign in with your own account to '
              'see who has access and to add agents and admins.',
          actionLabel: 'How this works',
          onAction: () => unawaited(_explainTeam()),
        ),
      ];
    }

    if (_loading) {
      return <Widget>[
        const SizedBox(
          height: 220,
          child: NoboLoading(label: 'Loading your team…'),
        ),
      ];
    }

    if (_error != null) {
      return <Widget>[
        NoboErrorState(
          error: _error!,
          onRetry: () => unawaited(_load(first: true)),
        ),
      ];
    }

    if (_members.isEmpty) {
      return <Widget>[
        NoboEmptyState(
          icon: Icons.groups_outlined,
          title: 'No team members yet',
          message: canManage
              ? 'Start building your internal team by adding managers and '
                    'agents. They sign in with their own email and work the '
                    'leads you assign to them.'
              : 'Nobody has been added to this workspace yet. An owner or admin '
                    'adds managers and agents; they then sign in with their own '
                    'email and work the leads assigned to them.',
          actionLabel: canManage ? 'Add your first member' : null,
          onAction: canManage ? () => unawaited(_openAddMember()) : null,
        ),
      ];
    }

    if (visible.isEmpty) {
      return <Widget>[
        NoboEmptyState(
          icon: Icons.search_off_rounded,
          title: 'No one matches “$_query”',
          message:
              'Nothing in this team matches that name or email. Try a shorter '
              'search.',
          actionLabel: 'Clear search',
          onAction: () {
            _search.clear();
            setState(() => _query = '');
          },
        ),
      ];
    }

    return <Widget>[
      for (int i = 0; i < visible.length; i++) ...<Widget>[
        if (i > 0) const SizedBox(height: NoboSpace.md),
        _memberCard(c, visible[i]),
      ],
      const SizedBox(height: NoboSpace.lg),
      _WebOnlyCard(
        title: canManage
            ? 'Adding is here, changing is on the dashboard'
            : 'This team is read-only here',
        message: canManage
            ? 'This page adds members and shows who has access. Disabling '
                  'somebody, editing their sign-in details and offboarding a '
                  'member with lead reassignment run on the web dashboard.'
            : 'Membership and roles are managed by the owner of this workspace. '
                  'You can see who is on the team; changes happen on the '
                  'dashboard.',
        path: '/dashboard/team',
      ),
    ];
  }

  Future<void> _explainTeam() {
    return showNoboConfirm(
      context: context,
      title: 'Team management',
      message:
          'Members are people you add to this workspace. An agent works the '
          'leads you assign; an admin also manages billing, the team and every '
          'workspace asset. One plan seat covers one member.',
      confirmLabel: 'Got it',
      cancelLabel: 'Close',
    );
  }

  Widget _memberCard(NoboColors c, _TeamMember member) {
    return NoboCard(
      padding: EdgeInsets.zero,
      onTap: () => unawaited(_openMember(member)),
      child: Column(
        children: <Widget>[
          Padding(
            padding: const EdgeInsets.all(NoboSpace.base),
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                NoboAvatar(
                  name: member.name,
                  imageUrl: member.avatarUrl,
                  size: 46,
                  square: true,
                ),
                const SizedBox(width: NoboSpace.md),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      Text(
                        member.name,
                        style: NoboType.subtitle.copyWith(color: c.ink),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                      ),
                      const SizedBox(height: 5),
                      Wrap(
                        spacing: 6,
                        runSpacing: 6,
                        children: <Widget>[
                          NoboPill(
                            label: member.role.toUpperCase(),
                            tone: member.isAdmin
                                ? NoboPillTone.accent
                                : NoboPillTone.neutral,
                            dense: true,
                          ),
                          NoboPill(
                            label: member.disabled ? 'Disabled' : 'Active',
                            tone: member.disabled
                                ? NoboPillTone.danger
                                : NoboPillTone.positive,
                            dense: true,
                          ),
                        ],
                      ),
                      if (member.email != null) ...<Widget>[
                        const SizedBox(height: 5),
                        Text(
                          member.email!,
                          style: NoboType.caption.copyWith(
                            color: c.inkTertiary,
                          ),
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                        ),
                      ],
                    ],
                  ),
                ),
                const SizedBox(width: NoboSpace.sm),
                Icon(
                  Icons.chevron_right_rounded,
                  size: 19,
                  color: c.inkTertiary,
                ),
              ],
            ),
          ),
          Divider(height: 1, color: c.hairline),
          Padding(
            padding: const EdgeInsets.fromLTRB(
              NoboSpace.base,
              NoboSpace.sm,
              NoboSpace.base,
              NoboSpace.sm,
            ),
            child: Row(
              children: <Widget>[
                Icon(Icons.event_rounded, size: 12, color: c.inkTertiary),
                const SizedBox(width: 5),
                Expanded(
                  child: Text(
                    member.addedLabel,
                    style: NoboType.caption.copyWith(
                      color: c.inkTertiary,
                      fontSize: 11,
                    ),
                  ),
                ),
                Text(
                  member.isAdmin ? 'Admin access' : 'Agent access',
                  style: NoboType.caption.copyWith(
                    color: c.inkSecondary,
                    fontSize: 10,
                    fontWeight: FontWeight.w600,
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

/// One member of the workspace team: a `profiles` row whose parent is the owner.
@immutable
class _TeamMember {
  const _TeamMember({
    required this.id,
    required this.name,
    required this.email,
    required this.role,
    required this.disabled,
    required this.avatarUrl,
    required this.addedAt,
  });

  final String id;
  final String name;
  final String? email;
  final String role;
  final bool disabled;
  final String? avatarUrl;
  final DateTime? addedAt;

  bool get isAdmin => role.toLowerCase() == 'admin';

  /// "Added 12 Aug 2025" — the web page's own metadata line.
  String get addedLabel {
    final DateTime? when = addedAt;
    return when == null ? 'Added recently' : 'Added ${_fmtDate(when)}';
  }

  factory _TeamMember.fromJson(Map<String, dynamic> json) {
    return _TeamMember(
      id: jStrOr(json['id']),
      name: _memberName(json),
      email: jStr(json['email']),
      role: jStrOr(json['role'], 'agent'),
      // The API resolves this from the auth directory; a plain profile read only
      // knows the column. Either way, missing means "has access".
      disabled: jBool(json['is_disabled']),
      avatarUrl: jStr(json['avatar_url']),
      addedAt: jDate(json['created_at']),
    );
  }
}

/// The name a member is listed under. The team route writes `business_name` and
/// `full_name` in step, but older rows only carry one of them.
String _memberName(Map<String, dynamic> json) {
  final String? full = jStr(json['full_name']);
  final String? business = jStr(json['business_name']);
  final String? email = jStr(json['email']);
  return full ?? business ?? email ?? 'Team member';
}

/// The web page's "Add Member" modal, as a sheet.
///
/// Everything that decides whether this succeeds — creating the login, linking
/// it to the workspace, counting the plan's seats — happens in `POST /api/team`,
/// so the sheet collects the four fields and reports whatever the route says.
class _AddMemberSheet extends ConsumerStatefulWidget {
  const _AddMemberSheet({required this.ownerId});

  final String? ownerId;

  @override
  ConsumerState<_AddMemberSheet> createState() => _AddMemberSheetState();
}

class _AddMemberSheetState extends ConsumerState<_AddMemberSheet> {
  /// Deliberately the same floor `/api/team/update` enforces for a password
  /// reset, so "at least 8 characters" means one thing across the product.
  static const int _minPassword = 8;

  static final RegExp _emailPattern = RegExp(r'^[^\s@]+@[^\s@]+\.[^\s@]+$');

  final TextEditingController _name = TextEditingController();
  final TextEditingController _email = TextEditingController();
  final TextEditingController _password = TextEditingController();

  String _role = 'agent';
  bool _saving = false;
  String? _error;

  @override
  void dispose() {
    _name.dispose();
    _email.dispose();
    _password.dispose();
    super.dispose();
  }

  Future<void> _submit() async {
    final String name = _name.text.trim();
    final String email = _email.text.trim().toLowerCase();
    final String password = _password.text;

    if (name.isEmpty) {
      setState(() => _error = 'Give the member a name — it is what they are '
          'called across the workspace.');
      return;
    }
    if (!_emailPattern.hasMatch(email)) {
      setState(() => _error = 'That does not look like an email address. '
          'It is the address they will sign in with.');
      return;
    }
    if (password.length < _minPassword) {
      setState(() => _error = 'The password must be at least '
          '$_minPassword characters.');
      return;
    }

    setState(() {
      _saving = true;
      _error = null;
    });
    try {
      await ref
          .read(workspaceRepositoryProvider)
          .addTeamMember(
            email: email,
            password: password,
            fullName: name,
            role: _role,
            adminId: widget.ownerId,
          );
      if (!mounted) return;
      Navigator.of(context).pop(
        '$name was added as ${_role == 'admin' ? 'an admin' : 'an agent'}. '
        'They can sign in now.',
      );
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
    return Padding(
      padding: EdgeInsets.only(bottom: MediaQuery.viewInsetsOf(context).bottom),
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
            NoboSheetHeader(
              title: 'Add member',
              subtitle: 'Invite staff to manage this workspace.',
              onClose: () => Navigator.of(context).pop(),
            ),
            if (_error != null) ...<Widget>[
              NoboInlineError(message: _error!),
              const SizedBox(height: NoboSpace.md),
            ],
            NoboTextField(
              controller: _name,
              label: 'Full name',
              hint: 'e.g. Sarah Jenkins',
              textCapitalization: TextCapitalization.words,
              enabled: !_saving,
            ),
            const SizedBox(height: NoboSpace.base),
            NoboTextField(
              controller: _email,
              label: 'Email address',
              hint: 'sarah@agency.com',
              keyboardType: TextInputType.emailAddress,
              enabled: !_saving,
            ),
            const SizedBox(height: NoboSpace.base),
            NoboTextField(
              controller: _password,
              label: 'Assign password',
              hint: 'At least $_minPassword characters',
              obscure: true,
              enabled: !_saving,
            ),
            const SizedBox(height: NoboSpace.lg),
            Text('Team role', style: NoboType.label.copyWith(color: c.ink)),
            const SizedBox(height: NoboSpace.sm),
            NoboSegmented<String>(
              selected: _role,
              onChanged: (String value) => setState(() => _role = value),
              segments: const <({String value, String label})>[
                (value: 'agent', label: 'Agent'),
                (value: 'admin', label: 'Admin'),
              ],
            ),
            const SizedBox(height: NoboSpace.sm),
            Text(
              _role == 'agent'
                  ? 'Agents can manage inventory, ads and the CRM leads assigned '
                        'to them. They cannot reach billing or team settings.'
                  : 'Admins have full access to billing, team management and '
                        'every workspace asset.',
              style: NoboType.caption.copyWith(
                color: c.inkSecondary,
                height: 1.5,
              ),
            ),
            const SizedBox(height: NoboSpace.xl),
            NoboButton(
              label: 'Add member now',
              icon: Icons.person_add_alt_1_rounded,
              expand: true,
              loading: _saving,
              onPressed: _saving ? null : () => unawaited(_submit()),
            ),
            const SizedBox(height: NoboSpace.sm),
            Text(
              'They sign in with this email and password immediately — nothing '
              'is emailed, and they never set their own password.',
              style: NoboType.caption.copyWith(
                color: c.inkTertiary,
                fontSize: 11,
                height: 1.45,
              ),
            ),
          ],
        ),
      ),
    );
  }
}

// ---------------------------------------------------------------------------
// BILLING
// ---------------------------------------------------------------------------

/// What this workspace is on, and what that buys.
///
/// The web page is a status card, a prepaid rate card, a 7-day trial offer, the
/// 1-month plan with its feature list, and the trust badges under them. All of
/// that is reproduced; only the buttons that would take money are redirected —
/// they open the dashboard, because Razorpay Checkout is a browser script.
class BillingScreen extends ConsumerStatefulWidget {
  const BillingScreen({super.key});

  @override
  ConsumerState<BillingScreen> createState() => _BillingScreenState();
}

class _BillingScreenState extends ConsumerState<BillingScreen> {
  bool _loading = true;
  Object? _error;
  _BillingSnapshot? _snapshot;

  @override
  void initState() {
    super.initState();
    if (ref.read(demoModeProvider)) {
      // No subscription service in the demo build: the plan on the seeded
      // profile is all there is, so there is nothing to fetch.
      _loading = false;
    } else {
      unawaited(_load(first: true));
    }
  }

  Future<void> _load({bool first = false}) async {
    if (!first && mounted) {
      setState(() => _error = null);
    }
    try {
      final Map<String, dynamic> usage = await ref
          .read(workspaceRepositoryProvider)
          .subscriptionUsage(limit: 1);
      if (!mounted) return;
      setState(() {
        _snapshot = _BillingSnapshot.fromJson(
          usage,
          ref.read(accountProvider).value,
        );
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

  /// The one honest answer to "why can I not pay here": the web app opens
  /// Razorpay Checkout, which is a script that only runs in a browser.
  Future<void> _explainCheckout() async {
    final bool go = await showNoboConfirm(
      context: context,
      title: 'Payments run in the browser',
      message:
          'Nobogent takes payment through Razorpay Checkout — cards, UPI and '
          'net-banking in a hosted window that only exists on the web. Claim the '
          'trial, start a plan or top up credits from the dashboard. This screen '
          'shows what your plan is; it never charges for it.',
      confirmLabel: 'Open dashboard',
      cancelLabel: 'Not now',
    );
    if (!go || !mounted) return;
    await _openDashboard(context, '/dashboard/billing');
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final bool demo = ref.watch(demoModeProvider);
    final NoboProfile? me = ref.watch(accountProvider).value;
    // In demo the plan comes from the seeded profile; live it comes from the
    // usage endpoint, which is also where the reset date and both wallets live.
    final _BillingSnapshot? snap = demo
        ? _BillingSnapshot.fromProfile(me)
        : _snapshot;

    return _NoboSubPage(
      title: 'Subscription & Billing',
      actions: <Widget>[
        IconButton(
          icon: const Icon(Icons.refresh_rounded, size: 20),
          onPressed: demo ? null : () => unawaited(_load()),
          tooltip: 'Refresh',
        ),
      ],
      child: RefreshIndicator(
        color: c.primary,
        backgroundColor: c.surface,
        onRefresh: demo ? () async {} : _load,
        child: ListView(
          physics: const AlwaysScrollableScrollPhysics(),
          padding: const EdgeInsets.fromLTRB(
            NoboSpace.gutter,
            NoboSpace.base,
            NoboSpace.gutter,
            NoboSpace.giant,
          ),
          children: <Widget>[
            if (_loading)
              const SizedBox(
                height: 240,
                child: NoboLoading(label: 'Loading subscription details…'),
              )
            else if (_error != null)
              NoboErrorState(
                error: _error!,
                onRetry: () => unawaited(_load(first: true)),
              )
            else if (snap != null)
              ..._body(c, snap)
            else
              NoboEmptyState(
                icon: Icons.credit_card_outlined,
                title: 'No plan to show yet',
                message:
                    'This account has no subscription record yet. Once a plan '
                    'is started on the dashboard, it appears here with its '
                    'credits and renewal date.',
                actionLabel: 'Try again',
                onAction: () => unawaited(_load(first: true)),
              ),
          ],
        ),
      ),
    );
  }

  List<Widget> _body(NoboColors c, _BillingSnapshot snap) {
    return <Widget>[
      _statusCard(c, snap),
      const NoboSectionHeader(title: 'Prepaid usage rate card'),
      const _RateCard(onDark: false),
      const NoboSectionHeader(
        title: 'Plans',
        eyebrow: 'Enterprise platform',
      ),
      if (snap.isManagedClient)
        _managedCard(c)
      else
        _planOffer(c, snap),
      const SizedBox(height: NoboSpace.base),
      const _WebOnlyCard(
        title: 'Where payments happen',
        message:
            'Checkout is not in the app: Razorpay opens a hosted card and UPI '
            'flow in the browser. Claim the 7-day trial, start the 1-month plan '
            'or top up credits on the dashboard — the numbers here update as '
            'soon as that finishes.',
        path: '/dashboard/billing',
      ),
      const NoboSectionHeader(title: 'What is included'),
      _trustCard(c),
      const SizedBox(height: NoboSpace.base),
      _footerBar(c),
      const SizedBox(height: NoboSpace.base),
      Center(
        child: Text(
          'Need support or a custom package? Message us on WhatsApp at '
          '+91 98726 69935.',
          textAlign: TextAlign.center,
          style: NoboType.caption.copyWith(
            color: c.inkTertiary,
            fontSize: 11,
            height: 1.5,
          ),
        ),
      ),
    ];
  }

  Widget _statusCard(NoboColors c, _BillingSnapshot snap) {
    final bool paid = !snap.isFree;
    return NoboCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Wrap(
            spacing: 6,
            runSpacing: 6,
            children: <Widget>[
              const NoboPill(
                label: 'Current status',
                tone: NoboPillTone.brand,
                dense: true,
              ),
              NoboPill(
                label: snap.statusLabel,
                tone: paid ? NoboPillTone.positive : NoboPillTone.neutral,
                dense: true,
                icon: paid ? Icons.check_circle_rounded : null,
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.sm),
          Text(snap.planName, style: NoboType.title.copyWith(color: c.ink)),
          const SizedBox(height: 4),
          Text(
            snap.statusDetail,
            style: NoboType.caption.copyWith(
              color: c.inkSecondary,
              height: 1.5,
            ),
          ),
          const SizedBox(height: NoboSpace.base),
          _StatTile(
            icon: Icons.toll_rounded,
            label: 'AI credits',
            value: snap.isUnlimited
                ? 'Unlimited'
                : '${_num(snap.credits)} credits',
            tone: c.accent,
          ),
          const SizedBox(height: NoboSpace.sm),
          _StatTile(
            icon: Icons.phone_in_talk_rounded,
            label: 'AI calling credits',
            value: snap.callingCredits > 0
                ? '${_num(snap.callingCredits)} credits'
                : 'None left',
            tone: c.positive,
          ),
          if (snap.renewalDate != null && paid) ...<Widget>[
            const SizedBox(height: NoboSpace.sm),
            _StatTile(
              icon: Icons.event_available_rounded,
              label: 'Next renewal',
              value: _fmtDate(snap.renewalDate!),
              tone: c.info,
            ),
          ],
          const SizedBox(height: NoboSpace.md),
          Text(
            'The two wallets are separate: calls draw on the calling credits, '
            'creatives and videos draw on the AI credits.',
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

  Widget _managedCard(NoboColors c) {
    return NoboCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Icon(
                Icons.verified_user_outlined,
                size: 22,
                color: c.primary,
              ),
              const SizedBox(width: NoboSpace.md),
              Expanded(
                child: Text(
                  'Managed client workspace',
                  style: NoboType.subtitle.copyWith(color: c.ink),
                ),
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.md),
          Text(
            'Your subscription and the software features on it are managed by '
            'your service provider or agency administrator. Everything assigned '
            'to your account is already unlocked — there is nothing to buy here.',
            style: NoboType.body.copyWith(color: c.inkSecondary, height: 1.5),
          ),
          const SizedBox(height: NoboSpace.md),
          const NoboPill(
            label: 'Subscription active · fully licensed',
            tone: NoboPillTone.positive,
            icon: Icons.check_circle_rounded,
          ),
        ],
      ),
    );
  }

  Widget _planOffer(NoboColors c, _BillingSnapshot snap) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        _paymentOptionCard(c, snap),
        const SizedBox(height: NoboSpace.md),
        _trialCard(c, snap),
        const SizedBox(height: NoboSpace.md),
        _monthlyCard(c),
      ],
    );
  }

  /// The web page's one-time / recurring switch only changes what Razorpay
  /// charges, so here it shows which one the account is on instead of offering a
  /// choice the app cannot act on.
  Widget _paymentOptionCard(NoboColors c, _BillingSnapshot snap) {
    return NoboCard(
      color: c.surfaceSunken,
      border: false,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Icon(Icons.autorenew_rounded, size: 16, color: c.inkSecondary),
              const SizedBox(width: NoboSpace.sm),
              Expanded(
                child: Text(
                  'Payment option',
                  style: NoboType.label.copyWith(color: c.ink),
                ),
              ),
              NoboPill(
                label: snap.paymentLabel,
                tone: NoboPillTone.neutral,
                dense: true,
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.sm),
          Text(
            snap.paymentNote,
            style: NoboType.caption.copyWith(
              color: c.inkSecondary,
              height: 1.5,
            ),
          ),
        ],
      ),
    );
  }

  Widget _trialCard(NoboColors c, _BillingSnapshot snap) {
    final bool claimed = snap.hasPurchasedTrial;
    final Color onCard = c.onNavy;
    return NoboCard(
      color: c.navy,
      border: false,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Wrap(
            spacing: 6,
            runSpacing: 6,
            children: <Widget>[
              const NoboPill(
                label: 'Special 7-day trial',
                tone: NoboPillTone.credit,
                dense: true,
              ),
              const NoboPill(
                label: 'Once per user',
                tone: NoboPillTone.neutral,
                dense: true,
              ),
              if (claimed)
                const NoboPill(
                  label: 'Offer already claimed',
                  tone: NoboPillTone.danger,
                  dense: true,
                ),
            ],
          ),
          const SizedBox(height: NoboSpace.md),
          Text(
            '7 days all-access growth trial',
            style: NoboType.headline.copyWith(color: onCard),
          ),
          const SizedBox(height: 4),
          Text(
            'The whole stack for a week: AI video ads, the creative studio, the '
            'WhatsApp chatbot and automated Meta ad launches.',
            style: NoboType.caption.copyWith(
              color: onCard.withValues(alpha: 0.72),
              height: 1.5,
            ),
          ),
          const SizedBox(height: NoboSpace.md),
          _trialBullet(c, '7 full days access'),
          _trialBullet(c, '1,000 platform credits'),
          _trialBullet(c, '15 AI creatives + 2 AI videos'),
          _trialBullet(c, 'WhatsApp bot & Meta ads'),
          const SizedBox(height: NoboSpace.base),
          Row(
            crossAxisAlignment: CrossAxisAlignment.end,
            children: <Widget>[
              Text(
                '₹999',
                style: NoboType.numeric(
                  NoboType.title,
                ).copyWith(color: onCard),
              ),
              const SizedBox(width: NoboSpace.sm),
              Expanded(
                child: Padding(
                  padding: const EdgeInsets.only(bottom: 4),
                  child: Text(
                    '+ 18% GST · ₹1,179 total',
                    style: NoboType.caption.copyWith(
                      color: onCard.withValues(alpha: 0.7),
                    ),
                  ),
                ),
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.md),
          NoboButton(
            label: claimed ? 'Trial already claimed' : 'Claim 7-day trial (₹1,179)',
            icon: Icons.shopping_bag_outlined,
            expand: true,
            variant: claimed
                ? NoboButtonVariant.outline
                : NoboButtonVariant.primary,
            onPressed: claimed ? null : () => unawaited(_explainCheckout()),
          ),
          const SizedBox(height: NoboSpace.sm),
          Text(
            'Valid 7 days · one purchase per user',
            style: NoboType.caption.copyWith(
              color: onCard.withValues(alpha: 0.6),
              fontSize: 10.5,
            ),
          ),
        ],
      ),
    );
  }

  Widget _trialBullet(NoboColors c, String text) {
    return Padding(
      padding: const EdgeInsets.only(bottom: 5),
      child: Row(
        children: <Widget>[
          Icon(
            Icons.check_circle_rounded,
            size: 14,
            color: c.onNavy.withValues(alpha: 0.85),
          ),
          const SizedBox(width: NoboSpace.sm),
          Expanded(
            child: Text(
              text,
              style: NoboType.caption.copyWith(
                color: c.onNavy.withValues(alpha: 0.85),
                height: 1.4,
              ),
            ),
          ),
        ],
      ),
    );
  }

  Widget _monthlyCard(NoboColors c) {
    return NoboCard(
      padding: EdgeInsets.zero,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Container(
            width: double.infinity,
            padding: const EdgeInsets.symmetric(
              horizontal: NoboSpace.base,
              vertical: NoboSpace.md,
            ),
            color: c.navy,
            child: Text(
              '1 MONTH PLAN',
              style: NoboType.micro.copyWith(
                color: c.onNavy,
                fontSize: 10,
                letterSpacing: 0.9,
              ),
            ),
          ),
          Padding(
            padding: const EdgeInsets.all(NoboSpace.base),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Row(
                  crossAxisAlignment: CrossAxisAlignment.end,
                  children: <Widget>[
                    Text(
                      '₹9,999',
                      style: NoboType.numeric(
                        NoboType.title,
                      ).copyWith(color: c.ink),
                    ),
                    const SizedBox(width: NoboSpace.sm),
                    Expanded(
                      child: Padding(
                        padding: const EdgeInsets.only(bottom: 4),
                        child: Text(
                          '+ 18% GST',
                          style: NoboType.caption.copyWith(
                            color: c.inkTertiary,
                          ),
                        ),
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: NoboSpace.md),
                Text(
                  'INCLUDED IN THIS PLAN',
                  style: NoboType.micro.copyWith(
                    color: c.inkTertiary,
                    fontSize: 9.5,
                    letterSpacing: 0.7,
                  ),
                ),
                const SizedBox(height: NoboSpace.sm),
                for (final ({String name, String? note}) feature
                    in _planFeatures) ...<Widget>[
                  Padding(
                    padding: const EdgeInsets.only(bottom: 7),
                    child: Row(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: <Widget>[
                        Icon(
                          Icons.check_circle_rounded,
                          size: 14,
                          color: c.positive,
                        ),
                        const SizedBox(width: NoboSpace.sm),
                        Expanded(
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: <Widget>[
                              Text(
                                feature.name,
                                style: NoboType.body.copyWith(
                                  color: c.ink,
                                  fontWeight: FontWeight.w500,
                                ),
                              ),
                              if (feature.note != null)
                                Text(
                                  feature.note!,
                                  style: NoboType.caption.copyWith(
                                    color: c.inkTertiary,
                                    fontSize: 10.5,
                                  ),
                                ),
                            ],
                          ),
                        ),
                      ],
                    ),
                  ),
                ],
                const SizedBox(height: NoboSpace.sm),
                NoboButton(
                  label: 'Activate 1 month plan',
                  icon: Icons.shopping_bag_outlined,
                  expand: true,
                  onPressed: () => unawaited(_explainCheckout()),
                ),
                const SizedBox(height: NoboSpace.sm),
                Text(
                  'All prices are exclusive of 18% GST.',
                  style: NoboType.caption.copyWith(
                    color: c.inkTertiary,
                    fontSize: 10.5,
                  ),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }

  Widget _trustCard(NoboColors c) {
    return NoboCard(
      child: Column(
        children: <Widget>[
          for (int i = 0; i < _guarantees.length; i += 2) ...<Widget>[
            if (i > 0) const SizedBox(height: NoboSpace.base),
            Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Expanded(child: _guarantee(c, _guarantees[i])),
                const SizedBox(width: NoboSpace.md),
                Expanded(
                  child: i + 1 < _guarantees.length
                      ? _guarantee(c, _guarantees[i + 1])
                      : const SizedBox.shrink(),
                ),
              ],
            ),
          ],
        ],
      ),
    );
  }

  Widget _guarantee(
    NoboColors c,
    ({IconData icon, String title, String detail}) item,
  ) {
    return Row(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Icon(item.icon, size: 18, color: c.accent),
        const SizedBox(width: NoboSpace.sm),
        Expanded(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Text(item.title, style: NoboType.label.copyWith(color: c.ink)),
              const SizedBox(height: 1),
              Text(
                item.detail,
                style: NoboType.caption.copyWith(
                  color: c.inkTertiary,
                  fontSize: 10.5,
                  height: 1.35,
                ),
              ),
            ],
          ),
        ),
      ],
    );
  }

  Widget _footerBar(NoboColors c) {
    return NoboCard(
      color: c.navy,
      border: false,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Icon(Icons.star_rounded, size: 15, color: c.credit),
              const SizedBox(width: 6),
              Expanded(
                child: Text(
                  'One platform. Endless possibilities.',
                  style: NoboType.label.copyWith(color: c.onNavy),
                ),
              ),
            ],
          ),
          const SizedBox(height: 6),
          Text(
            'Save more with longer plans and power your business with AI.',
            style: NoboType.caption.copyWith(
              color: c.onNavy.withValues(alpha: 0.72),
              height: 1.45,
            ),
          ),
        ],
      ),
    );
  }
}

/// The plan's feature list, in the web page's order and wording.
const List<({String name, String? note})> _planFeatures =
    <({String name, String? note})>[
      (name: '50 AI images', note: null),
      (name: '10 AI videos', note: null),
      (name: '5 users', note: null),
      (name: 'Virtual phone number', note: 'If you use AI calling'),
      (name: 'AI calling', note: 'Recharge minutes separately'),
      (name: 'WhatsApp AI chatbot', note: null),
      (name: 'WhatsApp Business API', note: null),
      (name: 'Advanced CRM', note: null),
      (name: 'Meta ads management', note: null),
      (name: 'Inventory management', note: null),
      (name: 'Business website', note: null),
      (name: 'AI landing page generator', note: null),
      (name: 'Free hosting', note: null),
      (name: 'WhatsApp bot analytics', note: null),
    ];

/// The four promises under the plans section.
const List<({IconData icon, String title, String detail})> _guarantees =
    <({IconData icon, String title, String detail})>[
      (
        icon: Icons.verified_user_outlined,
        title: 'No setup fees',
        detail: 'Get started instantly',
      ),
      (
        icon: Icons.cloud_done_outlined,
        title: '100% secure hosting',
        detail: 'Reliable. Fast. Secure.',
      ),
      (
        icon: Icons.headset_mic_outlined,
        title: 'Priority support',
        detail: "We're here to help you grow",
      ),
      (
        icon: Icons.autorenew_rounded,
        title: 'Cancel anytime',
        detail: 'No long-term lock-in',
      ),
    ];

/// The account's plan, as the two account pages need it.
@immutable
class _BillingSnapshot {
  const _BillingSnapshot({
    required this.planKey,
    required this.planName,
    required this.status,
    required this.credits,
    required this.callingCredits,
    required this.isUnlimited,
    required this.isManagedClient,
    required this.renewalDate,
    required this.hasPurchasedTrial,
    required this.paymentType,
  });

  final String planKey;
  final String planName;
  final String? status;
  final double credits;
  final double callingCredits;
  final bool isUnlimited;
  final bool isManagedClient;
  final DateTime? renewalDate;
  final bool hasPurchasedTrial;
  final String paymentType;

  bool get isFree => planKey.isEmpty || planKey == 'free';

  String get statusLabel {
    final String raw = (status ?? '').trim();
    if (raw.isEmpty) return isFree ? 'Free plan' : 'Active';
    return _titleCase(raw);
  }

  String get statusDetail {
    if (isManagedClient) {
      return 'Provisioned by your agency or service provider.';
    }
    if (isFree) {
      return 'No paid plan is active on this account yet. The trial and the '
          '1-month plan below both start on the dashboard.';
    }
    final DateTime? renews = renewalDate;
    return renews == null
        ? 'Your plan is active. Renewal dates appear here once the subscription '
              'service reports one.'
        : 'Active until ${_fmtDate(renews)}, then it renews.';
  }

  String get paymentLabel => paymentType.toLowerCase() == 'recurring'
      ? 'Recurring · auto-renew'
      : 'One-time payment';

  String get paymentNote => paymentType.toLowerCase() == 'recurring'
      ? 'Automated recurring auto-debit. Stay uninterrupted, cancel or pause '
            'anytime.'
      : 'Pay once for your chosen billing cycle. No auto-renewal and no '
            'surprise deductions.';

  /// The billing page never shows the retired "Early Bird" plan by name, and
  /// neither does this.
  static String cleanPlanName(String raw) {
    if (raw.toLowerCase().contains('early bird')) return 'Pro Plan';
    return raw;
  }

  factory _BillingSnapshot.fromJson(
    Map<String, dynamic> usage,
    NoboProfile? profile,
  ) {
    return _BillingSnapshot(
      planKey: (profile?.subscriptionPlan ?? 'free').toLowerCase(),
      planName: cleanPlanName(jStrOr(usage['planName'], 'Free Plan')),
      status: profile?.subscriptionStatus,
      credits: jDbl(usage['credits']),
      callingCredits: jDbl(usage['callingCredits']),
      isUnlimited: jBool(usage['isUnlimited']),
      isManagedClient: jBool(usage['isManagedClient']),
      renewalDate: jDate(usage['resetDate']),
      hasPurchasedTrial: jBool(usage['hasPurchasedTrial']),
      paymentType: jStrOr(usage['paymentType'], 'one_time'),
    );
  }

  /// Demo mode: the seeded profile is the only source, so no renewal date or
  /// trial flag is invented for it.
  factory _BillingSnapshot.fromProfile(NoboProfile? profile) {
    final String key = (profile?.subscriptionPlan ?? 'free').toLowerCase();
    return _BillingSnapshot(
      planKey: key,
      planName: cleanPlanName(_planName(key)),
      status: profile?.subscriptionStatus,
      credits: profile?.credits ?? 0,
      callingCredits: profile?.callingCredits ?? 0,
      isUnlimited: false,
      isManagedClient: false,
      renewalDate: null,
      hasPurchasedTrial: false,
      paymentType: 'one_time',
    );
  }
}

String _planName(String key) {
  if (key.isEmpty || key == 'free') return 'Free Plan';
  if (key == 'trial' || key == '7-days-trial') return '7-Day Trial';
  return '${_titleCase(key)} plan';
}

// ---------------------------------------------------------------------------
// USAGE
// ---------------------------------------------------------------------------

/// The credits ledger: what the balance is, what the plan allows, and every
/// movement that got the account here.
///
/// The web page puts the glassmorphic balance beside three top-up packages, then
/// a dark rate card, then the `credit_transactions` ledger, ten events at a time.
/// The same, with the plan's quotas in between — those are returned by the same
/// endpoint and are the reason a creation fails, so leaving them out would make
/// the page answer a smaller question than the browser does.
class UsageScreen extends ConsumerStatefulWidget {
  const UsageScreen({super.key});

  @override
  ConsumerState<UsageScreen> createState() => _UsageScreenState();
}

class _UsageScreenState extends ConsumerState<UsageScreen> {
  /// The web page's ledger page size.
  static const int _pageSize = 10;

  bool _loading = true;
  bool _loadingMore = false;
  Object? _error;
  _UsageSnapshot? _snapshot;
  List<_CreditTxn> _transactions = const <_CreditTxn>[];
  int _page = 1;
  bool _hasMore = false;

  @override
  void initState() {
    super.initState();
    if (ref.read(demoModeProvider)) {
      // Credits live in the backend ledger; the demo build has none to page.
      _loading = false;
    } else {
      unawaited(_load(first: true));
    }
  }

  Future<void> _load({int page = 1, bool first = false}) async {
    if (!first && mounted) {
      setState(() {
        _error = null;
        if (page > 1) _loadingMore = true;
      });
    }
    try {
      final Map<String, dynamic> json = await ref
          .read(workspaceRepositoryProvider)
          .subscriptionUsage(page: page, limit: _pageSize);
      if (!mounted) return;
      final _UsageSnapshot snap = _UsageSnapshot.fromJson(json);
      setState(() {
        _snapshot = snap;
        _transactions = page == 1
            ? snap.transactions
            : <_CreditTxn>[..._transactions, ...snap.transactions];
        _hasMore = snap.hasMore;
        _page = page;
        _loading = false;
        _loadingMore = false;
        _error = null;
      });
    } catch (e) {
      if (!mounted) return;
      // A failed page 2 must not throw away page 1: keep the ledger that is
      // already on screen and say what went wrong instead of blanking the page.
      final bool hadData = _snapshot != null;
      setState(() {
        _error = hadData ? null : e;
        _loading = false;
        _loadingMore = false;
      });
      if (hadData) _snack(context, mapError(e).message);
    }
  }

  Future<void> _explainTopUp() async {
    final bool go = await showNoboConfirm(
      context: context,
      title: 'Top-ups run in the browser',
      message:
          'Credit packs are bought through Razorpay Checkout, a hosted card and '
          'UPI window that only exists on the web. Recharge on the dashboard — '
          'the balance and the ledger here update as soon as it completes.',
      confirmLabel: 'Open dashboard',
      cancelLabel: 'Not now',
    );
    if (!go || !mounted) return;
    await _openDashboard(context, '/dashboard/usage');
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final bool demo = ref.watch(demoModeProvider);

    return _NoboSubPage(
      title: 'Track Usage & Quotas',
      actions: <Widget>[
        IconButton(
          icon: const Icon(Icons.refresh_rounded, size: 20),
          onPressed: demo ? null : () => unawaited(_load(first: true)),
          tooltip: 'Refresh balance',
        ),
      ],
      child: RefreshIndicator(
        color: c.primary,
        backgroundColor: c.surface,
        onRefresh: demo ? () async {} : () => _load(first: true),
        child: ListView(
          physics: const AlwaysScrollableScrollPhysics(),
          padding: const EdgeInsets.fromLTRB(
            NoboSpace.gutter,
            NoboSpace.base,
            NoboSpace.gutter,
            NoboSpace.giant,
          ),
          children: _body(c, demo),
        ),
      ),
    );
  }

  List<Widget> _body(NoboColors c, bool demo) {
    if (demo) {
      return <Widget>[
        const NoboEmptyState(
          icon: Icons.toll_rounded,
          title: 'The credits ledger needs your live account',
          message:
              'This build is running on the demo workspace, so there is no '
              'backend to read a balance, a quota or a transaction from. Sign in '
              'with your own account to see what has been spent and on what.',
        ),
      ];
    }

    if (_loading) {
      return <Widget>[
        const SizedBox(
          height: 240,
          child: NoboLoading(label: 'Loading the credits ledger…'),
        ),
      ];
    }

    if (_error != null) {
      return <Widget>[
        NoboErrorState(
          error: _error!,
          onRetry: () => unawaited(_load(first: true)),
        ),
      ];
    }

    final _UsageSnapshot? snap = _snapshot;
    if (snap == null) {
      return <Widget>[
        NoboEmptyState(
          icon: Icons.toll_rounded,
          title: 'No balance to show yet',
          message:
              'This account has no ledger yet. A balance and a transaction '
              'history appear as soon as something runs or a pack is bought.',
          actionLabel: 'Try again',
          onAction: () => unawaited(_load(first: true)),
        ),
      ];
    }

    return <Widget>[
      _intro(c, snap),
      const SizedBox(height: NoboSpace.base),
      _balanceCard(c, snap),
      const SizedBox(height: NoboSpace.base),
      if (snap.isManagedClient)
        _managedAllocationCard(c)
      else ...<Widget>[
        _packages(c),
        const SizedBox(height: NoboSpace.lg),
        const _WebOnlyCard(
          title: 'Where top-ups happen',
          message:
              'Credit packs are bought on the dashboard through Razorpay '
              'Checkout, which only runs in a browser. The balance and this '
              'ledger update as soon as a pack clears.',
          path: '/dashboard/usage',
        ),
      ],
      const NoboSectionHeader(
        title: 'Quotas',
        eyebrow: 'This billing cycle',
      ),
      _quotasCard(c, snap),
      const NoboSectionHeader(title: 'Prepaid usage rate card'),
      const _RateCard(onDark: true),
      ..._spendSection(c),
      const NoboSectionHeader(title: 'Credits ledger'),
      _ledgerCard(c),
    ];
  }

  Widget _intro(NoboColors c, _UsageSnapshot snap) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Text('Workspace credits', style: NoboType.title.copyWith(color: c.ink)),
        const SizedBox(height: 6),
        Text(
          'Your prepaid balance, the quotas on your plan, and every credit that '
          'left or arrived on this account.',
          style: NoboType.body.copyWith(color: c.inkSecondary, height: 1.45),
        ),
        const SizedBox(height: NoboSpace.md),
        Wrap(
          spacing: 6,
          runSpacing: 6,
          children: <Widget>[
            NoboPill(
              label: _BillingSnapshot.cleanPlanName(snap.planName),
              tone: NoboPillTone.brand,
              dense: true,
            ),
            if (snap.isManagedClient)
              const NoboPill(
                label: 'Managed allocation',
                tone: NoboPillTone.accent,
                dense: true,
              ),
            if (snap.isUnlimited)
              const NoboPill(
                label: 'Unlimited credits',
                tone: NoboPillTone.credit,
                dense: true,
              ),
          ],
        ),
      ],
    );
  }

  Widget _balanceCard(NoboColors c, _UsageSnapshot snap) {
    final Color onCard = c.onNavy;
    return NoboCard(
      color: c.navy,
      border: false,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Container(
                width: 40,
                height: 40,
                decoration: BoxDecoration(
                  color: onCard.withValues(alpha: 0.12),
                  borderRadius: NoboRadius.rMd,
                ),
                child: Icon(Icons.toll_rounded, size: 21, color: c.credit),
              ),
              const Spacer(),
              NoboPill(
                label: snap.isUnlimited ? 'Unlimited plan' : 'Active balance',
                tone: NoboPillTone.positive,
                dense: true,
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.lg),
          Text(
            'PREPAID BALANCE',
            style: NoboType.micro.copyWith(
              color: onCard.withValues(alpha: 0.6),
              fontSize: 9.5,
              letterSpacing: 0.9,
            ),
          ),
          const SizedBox(height: 4),
          Text(
            snap.isUnlimited ? '∞' : _num(snap.credits),
            style: NoboType.numeric(
              NoboType.display,
            ).copyWith(color: onCard),
          ),
          const SizedBox(height: 2),
          Text(
            snap.isUnlimited
                ? 'Unlimited account plan'
                : '≈ ₹ ${_money(snap.credits)} INR',
            style: NoboType.bodyStrong.copyWith(
              color: onCard.withValues(alpha: 0.82),
            ),
          ),
          const SizedBox(height: NoboSpace.md),
          Divider(height: 1, color: onCard.withValues(alpha: 0.16)),
          const SizedBox(height: NoboSpace.md),
          Row(
            children: <Widget>[
              Icon(Icons.phone_in_talk_rounded, size: 14, color: c.positive),
              const SizedBox(width: 6),
              Expanded(
                child: Text(
                  snap.callingCredits > 0
                      ? 'Voice wallet: ${_num(snap.callingCredits)} calling '
                            'credits'
                      : 'Voice wallet: none left',
                  style: NoboType.caption.copyWith(
                    color: onCard.withValues(alpha: 0.82),
                  ),
                ),
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.sm),
          Text(
            'Prepaid rates are calculated live and deducted after an action '
            'runs. Calling credits are a separate wallet from the AI credits.',
            style: NoboType.caption.copyWith(
              color: onCard.withValues(alpha: 0.6),
              fontSize: 11,
              height: 1.45,
            ),
          ),
        ],
      ),
    );
  }

  Widget _managedAllocationCard(NoboColors c) {
    return NoboCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Icon(Icons.verified_user_outlined, size: 17, color: c.primary),
              const SizedBox(width: NoboSpace.sm),
              Expanded(
                child: Text(
                  'Managed workspace allocation',
                  style: NoboType.subtitle.copyWith(color: c.ink),
                ),
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.sm),
          Text(
            'Your credits are provisioned and managed by your organisation or '
            'agency partner. Each action — calls, AI creatives, messaging, '
            'campaigns — debits from that allocation.',
            style: NoboType.caption.copyWith(
              color: c.inkSecondary,
              height: 1.5,
            ),
          ),
          const SizedBox(height: NoboSpace.md),
          Text(
            'Need more credits? Ask your administrator to raise the allocation.',
            style: NoboType.caption.copyWith(
              color: c.inkTertiary,
              fontSize: 11,
            ),
          ),
        ],
      ),
    );
  }

  Widget _packages(NoboColors c) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Padding(
          padding: const EdgeInsets.only(bottom: NoboSpace.sm),
          child: Text(
            'TOP-UP CREDIT PACKAGES',
            style: NoboType.micro.copyWith(
              color: c.inkTertiary,
              fontSize: 9.5,
              letterSpacing: 0.8,
            ),
          ),
        ),
        for (int i = 0; i < _creditPacks.length; i++) ...<Widget>[
          if (i > 0) const SizedBox(height: NoboSpace.sm),
          _packCard(c, _creditPacks[i]),
        ],
      ],
    );
  }

  Widget _packCard(
    NoboColors c,
    ({
      String name,
      String credits,
      String base,
      String total,
      String note,
      bool recommended,
    })
    pack,
  ) {
    return NoboCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Flexible(
                child: Text(
                  pack.name,
                  style: NoboType.bodyStrong.copyWith(color: c.ink),
                ),
              ),
              if (pack.recommended) ...<Widget>[
                const SizedBox(width: 6),
                const NoboPill(
                  label: 'Best value',
                  tone: NoboPillTone.brand,
                  dense: true,
                ),
              ],
            ],
          ),
          const SizedBox(height: 2),
          Text(
            pack.note,
            style: NoboType.caption.copyWith(
              color: c.inkTertiary,
              fontSize: 11,
              height: 1.4,
            ),
          ),
          const SizedBox(height: NoboSpace.md),
          Row(
            crossAxisAlignment: CrossAxisAlignment.end,
            children: <Widget>[
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Text(
                      pack.credits,
                      style: NoboType.numeric(
                        NoboType.headline,
                      ).copyWith(color: c.ink),
                    ),
                    Text(
                      '${pack.total} · ${pack.base} + 18% GST',
                      style: NoboType.caption.copyWith(
                        color: c.inkSecondary,
                        fontSize: 11,
                      ),
                    ),
                  ],
                ),
              ),
              const SizedBox(width: NoboSpace.sm),
              NoboButton(
                label: 'Recharge',
                size: NoboButtonSize.small,
                variant: pack.recommended
                    ? NoboButtonVariant.primary
                    : NoboButtonVariant.outline,
                onPressed: () => unawaited(_explainTopUp()),
              ),
            ],
          ),
        ],
      ),
    );
  }

  Widget _quotasCard(NoboColors c, _UsageSnapshot snap) {
    if (snap.quotas.isEmpty) {
      return NoboCard(
        color: c.surfaceSunken,
        border: false,
        child: Text(
          'This plan reports no quotas, so everything is metered against your '
          'credit balance instead.',
          style: NoboType.caption.copyWith(color: c.inkSecondary, height: 1.5),
        ),
      );
    }
    return NoboCard(
      padding: const EdgeInsets.symmetric(
        horizontal: NoboSpace.base,
        vertical: NoboSpace.md,
      ),
      child: Column(
        children: <Widget>[
          for (int i = 0; i < snap.quotas.length; i++) ...<Widget>[
            if (i > 0) const SizedBox(height: NoboSpace.base),
            _QuotaRow(quota: snap.quotas[i]),
          ],
        ],
      ),
    );
  }

  List<Widget> _spendSection(NoboColors c) {
    final List<({String label, double spent})> spend = _spendByCategory();
    if (spend.isEmpty) return const <Widget>[];
    final double top = spend.first.spent;
    return <Widget>[
      const NoboSectionHeader(
        title: 'Spend by category',
        eyebrow: 'Across the events loaded here',
      ),
      NoboCard(
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            for (int i = 0; i < spend.length; i++) ...<Widget>[
              if (i > 0) const SizedBox(height: NoboSpace.md),
              Row(
                children: <Widget>[
                  Expanded(
                    child: Text(
                      spend[i].label,
                      style: NoboType.body.copyWith(color: c.ink),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                  ),
                  const SizedBox(width: NoboSpace.sm),
                  Text(
                    '−${_num(spend[i].spent)}',
                    style: NoboType.numeric(
                      NoboType.bodyStrong,
                    ).copyWith(color: c.danger),
                  ),
                ],
              ),
              const SizedBox(height: 5),
              NoboProgressBar(value: top <= 0 ? 0 : spend[i].spent / top),
            ],
            const SizedBox(height: NoboSpace.md),
            Text(
              'Only the ${_transactions.length} most recent ledger events are '
              'counted here — load more below for a fuller picture. Purchases '
              'are not included.',
              style: NoboType.caption.copyWith(
                color: c.inkTertiary,
                fontSize: 10.5,
                height: 1.45,
              ),
            ),
          ],
        ),
      ),
    ];
  }

  /// What the loaded ledger events spent, by category, biggest first.
  List<({String label, double spent})> _spendByCategory() {
    final Map<String, double> totals = <String, double>{};
    for (final _CreditTxn txn in _transactions) {
      if (txn.amount >= 0) continue;
      final double spent = txn.amount.abs();
      totals.update(
        txn.categoryLabel,
        (double sum) => sum + spent,
        ifAbsent: () => spent,
      );
    }
    final List<({String label, double spent})> out =
        <({String label, double spent})>[
          for (final MapEntry<String, double> entry in totals.entries)
            (label: entry.key, spent: entry.value),
        ];
    out.sort(
      (({String label, double spent}) a, ({String label, double spent}) b) =>
          b.spent.compareTo(a.spent),
    );
    return out;
  }

  Widget _ledgerCard(NoboColors c) {
    if (_transactions.isEmpty) {
      return NoboCard(
        padding: EdgeInsets.zero,
        child: NoboEmptyState(
          compact: true,
          icon: Icons.receipt_long_outlined,
          title: 'No transactions yet',
          message:
              'Recharge your balance, or use calling, chat or the campaign '
              'builder — every movement is written to this ledger as it '
              'happens.',
          actionLabel: 'Refresh balance',
          onAction: () => unawaited(_load(first: true)),
        ),
      );
    }

    return NoboCard(
      padding: EdgeInsets.zero,
      child: Column(
        children: <Widget>[
          for (int i = 0; i < _transactions.length; i++) ...<Widget>[
            if (i > 0) Divider(height: 1, color: c.hairline),
            _LedgerRow(txn: _transactions[i]),
          ],
          if (_hasMore) ...<Widget>[
            Divider(height: 1, color: c.hairline),
            Padding(
              padding: const EdgeInsets.all(NoboSpace.md),
              child: NoboButton(
                label: 'Load more transactions',
                variant: NoboButtonVariant.ghost,
                size: NoboButtonSize.small,
                expand: true,
                loading: _loadingMore,
                onPressed: _loadingMore
                    ? null
                    : () => unawaited(_load(page: _page + 1)),
              ),
            ),
          ],
        ],
      ),
    );
  }
}

/// The three top-up packs the web page sells.
const List<
  ({
    String name,
    String credits,
    String base,
    String total,
    String note,
    bool recommended,
  })
>
_creditPacks =
    <({
      String name,
      String credits,
      String base,
      String total,
      String note,
      bool recommended,
    })>[
      (
        name: '₹500 pack',
        credits: '500 credits',
        base: '₹500',
        total: '₹590',
        note: '500 credits — one credit per rupee',
        recommended: false,
      ),
      (
        name: '₹1,000 pack',
        credits: '1,000 credits',
        base: '₹1,000',
        total: '₹1,180',
        note: '1,000 credits — the popular size',
        recommended: true,
      ),
      (
        name: '₹2,000 pack',
        credits: '2,000 credits',
        base: '₹2,000',
        total: '₹2,360',
        note: '2,000 credits — best value per credit',
        recommended: false,
      ),
    ];

/// One usage snapshot: the plan, both wallets, the quotas and one ledger page.
@immutable
class _UsageSnapshot {
  const _UsageSnapshot({
    required this.planName,
    required this.credits,
    required this.callingCredits,
    required this.isUnlimited,
    required this.isManagedClient,
    required this.quotas,
    required this.transactions,
    required this.hasMore,
  });

  final String planName;
  final double credits;
  final double callingCredits;
  final bool isUnlimited;
  final bool isManagedClient;
  final List<_Quota> quotas;
  final List<_CreditTxn> transactions;
  final bool hasMore;

  factory _UsageSnapshot.fromJson(Map<String, dynamic> json) {
    // `limits` is an object keyed by quota name; its order is the order the
    // endpoint writes, which is the order the web page shows.
    final Map<String, dynamic> limits = jMap(json['limits']);
    return _UsageSnapshot(
      planName: jStrOr(json['planName'], 'Free Plan'),
      credits: jDbl(json['credits']),
      callingCredits: jDbl(json['callingCredits']),
      isUnlimited: jBool(json['isUnlimited']),
      isManagedClient: jBool(json['isManagedClient']),
      quotas: <_Quota>[
        for (final MapEntry<String, dynamic> entry in limits.entries)
          _Quota.fromEntry(entry.key, jMap(entry.value)),
      ],
      transactions: jListMaps(
        json['transactions'],
      ).map(_CreditTxn.fromJson).toList(growable: false),
      hasMore: jBool(json['hasMore']),
    );
  }
}

/// One allowance on the plan: "Campaign launches — 3 of 10 used".
@immutable
class _Quota {
  const _Quota({
    required this.key,
    required this.label,
    required this.used,
    required this.limit,
  });

  final String key;
  final String label;
  final double used;
  final double limit;

  /// The endpoint encodes "no limit" as a very large number rather than null.
  bool get unlimited => limit >= 999;

  double get ratio {
    if (unlimited || limit <= 0) return 0;
    return (used / limit).clamp(0.0, 1.0);
  }

  String get usedLabel {
    if (unlimited) return '${_num(used)} used · unlimited';
    if (key == 'storage') {
      return '${used.toStringAsFixed(used < 10 ? 2 : 1)} of ${_num(limit)} GB';
    }
    return '${_num(used)} of ${_num(limit)} used';
  }

  factory _Quota.fromEntry(String key, Map<String, dynamic> json) {
    return _Quota(
      key: key,
      label: jStrOr(json['label'], _titleCase(key)),
      used: jDbl(json['used']),
      limit: jDbl(json['limit']),
    );
  }
}

/// One `credit_transactions` row.
@immutable
class _CreditTxn {
  const _CreditTxn({
    required this.id,
    required this.description,
    required this.category,
    required this.amount,
    required this.createdAt,
  });

  final String id;
  final String description;
  final String category;
  final double amount;
  final DateTime? createdAt;

  bool get isDeduction => amount < 0;

  /// The web ledger's own vocabulary, kept identical so the app and the browser
  /// name the same event the same way.
  String get categoryLabel {
    switch (category.toLowerCase()) {
      case 'ai_generation':
        return 'AI Agent Generation';
      case 'campaign_launch':
        return 'Meta Campaign';
      default:
        return _titleCase(category);
    }
  }

  ({IconData icon, Color tone}) visual(NoboColors c) {
    switch (category.toLowerCase()) {
      case 'calling':
        return (icon: Icons.call_rounded, tone: c.primary);
      case 'whatsapp':
        return (icon: Icons.chat_bubble_rounded, tone: c.positive);
      case 'ai_generation':
        return (icon: Icons.bolt_rounded, tone: c.accent);
      case 'campaign_launch':
        return (icon: Icons.rocket_launch_rounded, tone: c.caution);
      case 'topup':
      case 'subscription':
        return (icon: Icons.add_circle_rounded, tone: c.positive);
      default:
        return (icon: Icons.toll_rounded, tone: c.inkSecondary);
    }
  }

  factory _CreditTxn.fromJson(Map<String, dynamic> json) {
    final DateTime? when = jDate(json['created_at']);
    return _CreditTxn(
      id: jStrOr(json['id'], when?.toIso8601String() ?? ''),
      description: jStrOr(json['description'], 'Credit movement'),
      category: jStrOr(json['category'], 'other'),
      amount: jDbl(json['amount']),
      createdAt: when,
    );
  }
}

// ---------------------------------------------------------------------------
// Shared pieces
// ---------------------------------------------------------------------------

/// Icon, label, figure — the three-part block both account pages use for a
/// balance, a wallet or a renewal date.
class _StatTile extends StatelessWidget {
  const _StatTile({
    required this.icon,
    required this.label,
    required this.value,
    required this.tone,
  });

  final IconData icon;
  final String label;
  final String value;
  final Color tone;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Container(
      padding: const EdgeInsets.symmetric(
        horizontal: NoboSpace.md,
        vertical: NoboSpace.md,
      ),
      decoration: BoxDecoration(
        color: c.surfaceSunken,
        borderRadius: NoboRadius.rMd,
      ),
      child: Row(
        children: <Widget>[
          Icon(icon, size: 19, color: tone),
          const SizedBox(width: NoboSpace.md),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Text(
                  label.toUpperCase(),
                  style: NoboType.micro.copyWith(
                    color: c.inkTertiary,
                    fontSize: 9.5,
                    letterSpacing: 0.7,
                  ),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
                const SizedBox(height: 2),
                Text(
                  value,
                  style: NoboType.numeric(
                    NoboType.bodyStrong,
                  ).copyWith(color: c.ink),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}

/// The prepaid rate card: the same four rates the billing and usage pages both
/// show, on a light card on one and the dark card on the other.
class _RateCard extends StatelessWidget {
  const _RateCard({required this.onDark});

  final bool onDark;

  static const List<({IconData icon, String label, String rate, String note})>
  _rates = <({IconData icon, String label, String rate, String note})>[
    (
      icon: Icons.call_rounded,
      label: 'Voice calls',
      rate: '5 credits/min',
      note: 'Prepaid outbound dials',
    ),
    (
      icon: Icons.image_outlined,
      label: 'AI images',
      rate: '10 credits/image',
      note: 'High-res creative builds',
    ),
    (
      icon: Icons.videocam_outlined,
      label: 'AI videos',
      rate: '50 credits/15 sec',
      note: 'AI presenter clips',
    ),
    (
      icon: Icons.auto_awesome_outlined,
      label: 'Other tasks',
      rate: 'As per actual',
      note: 'Automations and background ops',
    ),
  ];

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final Color ink = onDark ? c.onNavy : c.ink;
    final Color muted = ink.withValues(alpha: onDark ? 0.62 : 0.55);

    return NoboCard(
      color: onDark ? c.navy : c.surface,
      border: !onDark,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Icon(
                Icons.receipt_long_outlined,
                size: 15,
                color: onDark ? c.credit : c.accent,
              ),
              const SizedBox(width: NoboSpace.sm),
              Expanded(
                child: Text(
                  'RATES, DEDUCTED AFTER EACH ACTION',
                  style: NoboType.micro.copyWith(
                    color: muted,
                    fontSize: 9,
                    letterSpacing: 0.7,
                  ),
                ),
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.md),
          for (int i = 0; i < _rates.length; i++) ...<Widget>[
            if (i > 0) const SizedBox(height: NoboSpace.md),
            Row(
              children: <Widget>[
                Icon(_rates[i].icon, size: 15, color: muted),
                const SizedBox(width: NoboSpace.md),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      Text(
                        _rates[i].label,
                        style: NoboType.body.copyWith(color: ink),
                      ),
                      Text(
                        _rates[i].note,
                        style: NoboType.caption.copyWith(
                          color: muted,
                          fontSize: 10.5,
                        ),
                      ),
                    ],
                  ),
                ),
                const SizedBox(width: NoboSpace.sm),
                Text(
                  _rates[i].rate,
                  style: NoboType.numeric(
                    NoboType.label,
                  ).copyWith(color: ink),
                ),
              ],
            ),
          ],
        ],
      ),
    );
  }
}

/// A quota with a meter. Colour follows how close the allowance is to running
/// out, because that is the only reason a person reads this row.
class _QuotaRow extends StatelessWidget {
  const _QuotaRow({required this.quota});

  final _Quota quota;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final Color tone = quota.unlimited
        ? c.primary
        : quota.ratio >= 0.9
        ? c.danger
        : quota.ratio >= 0.7
        ? c.caution
        : c.primary;

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Row(
          children: <Widget>[
            Expanded(
              child: Text(
                quota.label,
                style: NoboType.body.copyWith(color: c.ink),
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
              ),
            ),
            const SizedBox(width: NoboSpace.sm),
            Text(
              quota.usedLabel,
              style: NoboType.caption.copyWith(
                color: tone == c.primary ? c.inkSecondary : tone,
                fontSize: 11,
                fontWeight: FontWeight.w600,
              ),
            ),
          ],
        ),
        const SizedBox(height: 6),
        NoboProgressBar(value: quota.unlimited ? 0 : quota.ratio, height: 3),
      ],
    );
  }
}

/// One ledger event: what happened, which category it belongs to, when, and what
/// it did to the balance.
class _LedgerRow extends StatelessWidget {
  const _LedgerRow({required this.txn});

  final _CreditTxn txn;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final ({IconData icon, Color tone}) visual = txn.visual(c);
    final DateTime? when = txn.createdAt;
    final String meta = when == null
        ? txn.categoryLabel
        : '${txn.categoryLabel} · ${_fmtDateTime(when)}';

    return Padding(
      padding: const EdgeInsets.symmetric(
        horizontal: NoboSpace.base,
        vertical: NoboSpace.md,
      ),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Container(
            width: 34,
            height: 34,
            decoration: BoxDecoration(
              color: c.surfaceSunken,
              borderRadius: NoboRadius.rSm,
            ),
            child: Icon(visual.icon, size: 17, color: visual.tone),
          ),
          const SizedBox(width: NoboSpace.md),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Text(
                  txn.description,
                  style: NoboType.body.copyWith(
                    color: c.ink,
                    fontWeight: FontWeight.w500,
                  ),
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                ),
                const SizedBox(height: 2),
                Text(
                  meta,
                  style: NoboType.caption.copyWith(
                    color: c.inkTertiary,
                    fontSize: 10.5,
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
              Text(
                '${txn.isDeduction ? '' : '+'}${_num(txn.amount)}',
                style: NoboType.numeric(NoboType.bodyStrong).copyWith(
                  color: txn.isDeduction ? c.danger : c.positive,
                ),
              ),
              Text(
                'credits',
                style: NoboType.caption.copyWith(
                  color: c.inkTertiary,
                  fontSize: 10,
                ),
              ),
            ],
          ),
        ],
      ),
    );
  }
}

/// The honest card for the things a native build cannot do: open the dashboard.
class _WebOnlyCard extends StatelessWidget {
  const _WebOnlyCard({
    required this.title,
    required this.message,
    required this.path,
  });

  final String title;
  final String message;
  final String path;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return NoboCard(
      color: c.surfaceSunken,
      border: false,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Icon(Icons.language_rounded, size: 15, color: c.inkSecondary),
              const SizedBox(width: NoboSpace.sm),
              Expanded(
                child: Text(
                  title,
                  style: NoboType.label.copyWith(color: c.ink),
                ),
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.sm),
          Text(
            message,
            style: NoboType.caption.copyWith(
              color: c.inkSecondary,
              height: 1.5,
            ),
          ),
          const SizedBox(height: NoboSpace.md),
          NoboButton(
            label: 'Open on the web',
            icon: Icons.open_in_new_rounded,
            size: NoboButtonSize.small,
            variant: NoboButtonVariant.outline,
            onPressed: () => unawaited(_openDashboard(context, path)),
          ),
        ],
      ),
    );
  }
}
