/// ACCOUNTS, ACCOUNT COSTING AND LANDING PAGES — three agency surfaces from the
/// web dashboard, ported together because they are one chain: the accounts page
/// lists who sits under this workspace, an account's costing page says what that
/// account costs to run, and the pages manager says what it publishes.
///
/// Where every value comes from, confirmed against the web sources:
///
/// * **Accounts** — `app/dashboard/accounts/page.tsx` reads `profiles` directly.
///   There is no accounts table: a row belongs to this hierarchy when its
///   `agency_id`/`parent_id` is the viewer's workspace. A `super_admin` sees
///   every account except its own, an `agency` sees its children, and every
///   other role is redirected to `/dashboard` — so this screen says that instead
///   of painting an empty list.
/// * **Costing** — `GET /api/admin/costing` (a map keyed by account id, for the
///   strip under each account) and `GET /api/admin/costing?userId=…` (the
///   per-service breakdown). Both are super-admin only, and the route's own 403
///   message is what gets shown.
/// * **Pages** — `landing_pages` and `qualification_forms` filtered by
///   `user_id`, the `profiles.business_landing_*` block, `POST
///   /api/landing-page/generate` for a new page, `campaign_jobs` for that job,
///   `POST /api/facebook/pixels` for the pixel list, and
///   `GET /api/public/website-data` for what the public site serves.
///
/// Two things are deliberately not reproduced, and both are stated on screen
/// rather than faked:
///
/// * **Impersonation** — the web page's "Team" and "Access" buttons open
///   `/dashboard/team?impersonate=…` and `/dashboard?impersonate=…`, which swap
///   the account the whole site is signed in as. The app is signed in as one
///   account and has no workspace switch, so those hand back to the browser.
/// * **The conversational lander editor** — its preview is an `<iframe>` of the
///   generated page with an injected click-to-edit script, plus an HTML code
///   editor. Both need a web view, which is not a dependency of this app. The
///   manager ports the list, the settings, the generator and the deletes, and
///   hands visual editing to the dashboard.
library;

import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart' show Clipboard, ClipboardData;
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:intl/intl.dart';
import 'package:share_plus/share_plus.dart';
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
import '../../core/ui/media.dart';
import '../../core/ui/surfaces.dart';
import '../../core/utils/json.dart';
import '../../data/models/profile.dart';
import '../../data/models/project.dart';
import '../../data/repositories/nobo_failure.dart';
import '../../data/repositories/workspace_repository.dart';

/// The web app, which is where anything the app cannot do itself still happens.
const String _webHost = 'https://nobogent.com';

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

/// Pops a pushed page. `context.pop()` throws when nothing is beneath the route
/// — the case when a screen is opened directly — so the Navigator decides.
void _pop(BuildContext context) {
  if (context.canPop()) {
    context.pop();
    return;
  }
  unawaited(Navigator.of(context).maybePop());
}

void _snack(BuildContext context, String message) {
  if (!context.mounted) return;
  final NoboColors c = context.nobo;
  ScaffoldMessenger.of(context)
    ..hideCurrentSnackBar()
    ..showSnackBar(
      SnackBar(
        content: Text(message, style: NoboType.caption.copyWith(color: c.inkInverse)),
        behavior: SnackBarBehavior.floating,
        backgroundColor: c.navy,
        duration: const Duration(seconds: 4),
      ),
    );
}

/// Opens an absolute URL in whatever the platform uses for links.
Future<void> _launch(BuildContext context, String url) async {
  final Uri? uri = Uri.tryParse(url);
  if (uri == null) return;
  final bool opened = await launchUrl(uri, mode: LaunchMode.externalApplication);
  if (!opened && context.mounted) {
    _snack(context, 'No browser app is available on this device.');
  }
}

/// Explains why something is browser-only, then opens that dashboard page.
Future<void> _handOff(
  BuildContext context,
  String path, {
  required String title,
  required String why,
}) async {
  final bool go = await showNoboConfirm(
    context: context,
    title: title,
    message: why,
    confirmLabel: 'Open in browser',
    cancelLabel: 'Not now',
  );
  if (!go || !context.mounted) return;
  await _launch(context, '$_webHost$path');
}

Future<void> _copy(BuildContext context, String value, String done) async {
  await Clipboard.setData(ClipboardData(text: value));
  if (context.mounted) _snack(context, done);
}

/// `1,840` / `1,234.5` — grouped digits, no trailing zeros.
String _num(num value) => NumberFormat('#,##0.##').format(value);

/// `1,840.00` — rupees, to the paisa, as the costing page prints them.
String _money(num value) => NumberFormat('#,##0.00').format(value);

/// `12.3456` — dollars to four places, which is what the API returns.
String _usd(num value) => NumberFormat('#,##0.0000').format(value);

String _fmtDate(DateTime when) => DateFormat('d MMM yyyy').format(when);

/// `ai_generation` → `Ai generation`.
String _titleCase(String value) {
  final String spaced = value.replaceAll('_', ' ').trim();
  if (spaced.isEmpty) return spaced;
  return '${spaced[0].toUpperCase()}${spaced.substring(1)}';
}

String _str(Object? value) => value is String ? value.trim() : '';

String? _optStr(Object? value) {
  final String text = _str(value);
  return text.isEmpty ? null : text;
}

/// The eight characters of a uuid that fit on a phone without wrapping.
String _shortId(String id) => id.length <= 8 ? id : id.substring(0, 8);

/// The hierarchy link a `profiles` row carries. The server treats `agency_id`
/// as the newer name and `parent_id` as the legacy one, and either can be set.
String _parentOf(Map<String, dynamic> row) {
  final String agency = _str(row['agency_id']);
  if (agency.isNotEmpty) return agency;
  return _str(row['parent_id']);
}

String _accountName(Map<String, dynamic> row, [String fallback = 'Account']) {
  final String business = _str(row['business_name']);
  if (business.isNotEmpty) return business;
  final String full = _str(row['full_name']);
  if (full.isNotEmpty) return full;
  final String email = _str(row['email']);
  return email.isNotEmpty ? email : fallback;
}

/// The web page's own reading of "is this subscription running".
bool _isActiveStatus(String? status) {
  final String value = (status ?? '').toLowerCase();
  return value == 'active' || value == 'trialing' || value == 'pro';
}

// ---------------------------------------------------------------------------
// Page shell
// ---------------------------------------------------------------------------

/// The standard pushed page: canvas, back arrow, one title, optional actions.
class _Page extends StatelessWidget {
  const _Page({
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
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
        ),
        actions: actions,
      ),
      body: child,
    );
  }
}

/// A small platform-shaped switch.
///
/// There is no switch in `core/ui/controls.dart`; the web page uses a 44×24
/// rounded track with a white knob, and this is that at the same size.
class _Toggle extends StatelessWidget {
  const _Toggle({required this.value, this.onChanged, this.label});

  final bool value;
  final ValueChanged<bool>? onChanged;
  final String? label;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final ValueChanged<bool>? handler = onChanged;
    return Semantics(
      toggled: value,
      button: true,
      label: label,
      child: GestureDetector(
        onTap: handler == null ? null : () => handler(!value),
        behavior: HitTestBehavior.opaque,
        child: AnimatedContainer(
          duration: NoboMotion.fast,
          curve: NoboMotion.standard,
          width: 42,
          height: 24,
          padding: const EdgeInsets.symmetric(horizontal: 2.5),
          alignment: value ? Alignment.centerRight : Alignment.centerLeft,
          decoration: BoxDecoration(
            color: value ? c.primary : c.borderStrong,
            borderRadius: NoboRadius.rPill,
            boxShadow: NoboElevation.none,
          ),
          child: DecoratedBox(
            decoration: BoxDecoration(
              color: c.surface,
              borderRadius: NoboRadius.rPill,
              boxShadow: NoboElevation.low,
            ),
            child: const SizedBox(width: 19, height: 19),
          ),
        ),
      ),
    );
  }
}

/// A tappable "label → value" row inside a card, used for the per-page and
/// per-account settings that the web pages render as a select or a link.
class _SettingRow extends StatelessWidget {
  const _SettingRow({
    required this.label,
    required this.value,
    this.icon,
    this.onTap,
    this.trailing,
  });

  final String label;
  final String value;
  final IconData? icon;
  final VoidCallback? onTap;
  final Widget? trailing;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final Widget row = Padding(
      padding: const EdgeInsets.symmetric(
        horizontal: NoboSpace.base,
        vertical: NoboSpace.sm,
      ),
      child: Row(
        children: <Widget>[
          if (icon != null) ...<Widget>[
            Icon(icon, size: 14, color: c.inkTertiary),
            const SizedBox(width: NoboSpace.sm),
          ],
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Text(
                  label.toUpperCase(),
                  style: NoboType.micro.copyWith(color: c.inkTertiary),
                ),
                Text(
                  value,
                  style: NoboType.label.copyWith(color: c.ink),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
              ],
            ),
          ),
          if (trailing != null) trailing!,
          if (onTap != null)
            Icon(Icons.chevron_right_rounded, size: 18, color: c.inkTertiary),
        ],
      ),
    );
    if (onTap == null) return row;
    return InkWell(onTap: onTap, child: row);
  }
}

/// Says, in place, that a piece of the web page needs a browser — and offers to
/// open it. Never a dead end, never a fake control.
class _BrowserCard extends StatelessWidget {
  const _BrowserCard({
    required this.title,
    required this.message,
    required this.path,
    this.actionLabel = 'Open the dashboard',
  });

  final String title;
  final String message;
  final String path;
  final String actionLabel;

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
              Icon(Icons.open_in_new_rounded, size: 13, color: c.inkSecondary),
              const SizedBox(width: 6),
              Expanded(
                child: Text(
                  title,
                  style: NoboType.label.copyWith(color: c.ink),
                ),
              ),
            ],
          ),
          const SizedBox(height: 4),
          Text(
            message,
            style: NoboType.caption.copyWith(
              color: c.inkSecondary,
              height: 1.45,
            ),
          ),
          const SizedBox(height: NoboSpace.sm),
          NoboButton(
            label: actionLabel,
            size: NoboButtonSize.small,
            variant: NoboButtonVariant.outline,
            trailingIcon: Icons.arrow_forward_rounded,
            onPressed: () => unawaited(_launch(context, '$_webHost$path')),
          ),
        ],
      ),
    );
  }
}

/// The module switches the web accounts page offers per client account
/// (`AVAILABLE_MODULES` in `app/dashboard/accounts/page.tsx`).
const List<({String id, String label, String description, IconData icon})>
_accountModules = <({String id, String label, String description, IconData icon})>[
  (
    id: 'analytics',
    label: 'Analytics & EOD reports',
    description: 'Performance dashboard and the daily end-of-day metrics.',
    icon: Icons.insights_rounded,
  ),
  (
    id: 'inventory',
    label: 'Offerings / catalog',
    description: 'Portfolio items, products or service listings.',
    icon: Icons.inventory_2_outlined,
  ),
  (
    id: 'creation',
    label: 'AI creative studio',
    description: 'Marketing videos, ad copy and visuals.',
    icon: Icons.auto_awesome_rounded,
  ),
  (
    id: 'ads',
    label: 'Ad manager & campaigns',
    description: 'Launch and monitor Meta Facebook and Instagram campaigns.',
    icon: Icons.campaign_outlined,
  ),
  (
    id: 'crm',
    label: 'CRM & pipeline leads',
    description: 'Track leads, move stages, notes and follow-ups.',
    icon: Icons.people_outline_rounded,
  ),
  (
    id: 'whatsapp',
    label: 'WhatsApp automation',
    description: 'Welcome drips, templates and messaging.',
    icon: Icons.chat_bubble_outline_rounded,
  ),
  (
    id: 'voice_agent',
    label: 'AI voice calling',
    description: 'Outbound AI calls and appointment setting.',
    icon: Icons.phone_in_talk_outlined,
  ),
  (
    id: 'flows',
    label: 'Lead qualification flows',
    description: 'Interactive qualification flows and chatbot trees.',
    icon: Icons.account_tree_outlined,
  ),
  (
    id: 'team',
    label: 'Team management',
    description: 'Team members, sales agents and lead assignment.',
    icon: Icons.groups_outlined,
  ),
];

// ---------------------------------------------------------------------------
// ACCOUNTS
// ---------------------------------------------------------------------------

/// Every account in this workspace's network, and what is in each of them.
///
/// The web page is a two-level hierarchy: partner cards with their client rows
/// nested under them, a search box, and — for a super admin — a costing strip
/// under each row. On a phone the hierarchy stays, and the per-account actions
/// move into a sheet rather than being five buttons crammed into a card.
class AccountsScreen extends ConsumerStatefulWidget {
  const AccountsScreen({super.key});

  @override
  ConsumerState<AccountsScreen> createState() => _AccountsScreenState();
}

class _AccountsScreenState extends ConsumerState<AccountsScreen> {
  final TextEditingController _search = TextEditingController();

  bool _loading = true;
  Object? _error;
  bool _costingUnavailable = false;
  String _role = 'client';
  Map<String, dynamic>? _viewer;
  List<Map<String, dynamic>> _accounts = const <Map<String, dynamic>>[];
  Map<String, dynamic> _costing = const <String, dynamic>{};
  String _query = '';

  @override
  void initState() {
    super.initState();
    if (ref.read(demoModeProvider)) {
      // The hierarchy is a backend read and the demo build has no backend.
      _loading = false;
    } else {
      unawaited(_load(first: true));
    }
  }

  @override
  void dispose() {
    _search.dispose();
    super.dispose();
  }

  Future<void> _load({bool first = false}) async {
    if (!first && mounted) setState(() => _error = null);
    try {
      final WorkspaceRepository repo = ref.read(workspaceRepositoryProvider);
      final ({
        String role,
        Map<String, dynamic>? viewer,
        List<Map<String, dynamic>> accounts,
      })
      network = await repo.accountNetwork();

      Map<String, dynamic> costing = const <String, dynamic>{};
      bool costingFailed = false;
      if (network.role == 'super_admin') {
        try {
          costing = await repo.adminCosting();
        } catch (_) {
          // Attribution is a column on the list, not the list itself: a super
          // admin without the route still sees every account.
          costingFailed = true;
        }
      }

      if (!mounted) return;
      setState(() {
        _role = network.role;
        _viewer = network.viewer;
        _accounts = network.accounts;
        _costing = costing;
        _costingUnavailable = costingFailed;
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

  bool get _canManage => _role == 'super_admin' || _role == 'agency';

  /// Root accounts, each with the children whose parent it is. A row whose
  /// parent is not in the list is a root for this view, exactly as the web
  /// page's `buildTree` decides.
  List<({Map<String, dynamic> root, List<Map<String, dynamic>> children})>
  _tree() {
    final Set<String> ids = <String>{
      for (final Map<String, dynamic> row in _accounts) _str(row['id']),
    };
    final Map<String, List<Map<String, dynamic>>> children =
        <String, List<Map<String, dynamic>>>{};
    final List<Map<String, dynamic>> roots = <Map<String, dynamic>>[];
    for (final Map<String, dynamic> row in _accounts) {
      final String parent = _parentOf(row);
      if (parent.isEmpty || !ids.contains(parent)) {
        roots.add(row);
      } else {
        children.putIfAbsent(parent, () => <Map<String, dynamic>>[]).add(row);
      }
    }
    return <({Map<String, dynamic> root, List<Map<String, dynamic>> children})>[
      for (final Map<String, dynamic> root in roots)
        (
          root: root,
          children:
              children[_str(root['id'])] ?? const <Map<String, dynamic>>[],
        ),
    ];
  }

  List<({Map<String, dynamic> root, List<Map<String, dynamic>> children})>
  _visibleTree() {
    final List<({Map<String, dynamic> root, List<Map<String, dynamic>> children})>
    all = _tree();
    final String query = _query.trim().toLowerCase();
    if (query.isEmpty) return all;
    bool matches(Map<String, dynamic> row) =>
        _accountName(row, '').toLowerCase().contains(query) ||
        _str(row['email']).toLowerCase().contains(query);
    return all
        .where(
          (({Map<String, dynamic> root, List<Map<String, dynamic>> children})
                  group) =>
              matches(group.root) || group.children.any(matches),
        )
        .toList(growable: false);
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final bool demo = ref.watch(demoModeProvider);

    return _Page(
      title: 'Accounts',
      actions: <Widget>[
        IconButton(
          icon: const Icon(Icons.refresh_rounded, size: 20),
          onPressed: demo ? null : () => unawaited(_load()),
          tooltip: 'Refresh accounts',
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
            _intro(c, demo),
            const SizedBox(height: NoboSpace.base),
            if (!demo && _accounts.isNotEmpty) ...<Widget>[
              NoboTextField(
                controller: _search,
                hint: 'Search organisations or users…',
                prefixIcon: Icons.search_rounded,
                onChanged: (String value) => setState(() => _query = value),
              ),
              const SizedBox(height: NoboSpace.base),
            ],
            ..._content(c, demo),
          ],
        ),
      ),
    );
  }

  Widget _intro(NoboColors c, bool demo) {
    final List<({Map<String, dynamic> root, List<Map<String, dynamic>> children})>
    all = _tree();
    final int partners = all.length;
    final int clients = all.fold<int>(
      0,
      (
        int total,
        ({Map<String, dynamic> root, List<Map<String, dynamic>> children})
        group,
      ) => total + group.children.length,
    );

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Text('Platform hierarchy', style: NoboType.title.copyWith(color: c.ink)),
        const SizedBox(height: 6),
        Text(
          'Oversee every partner, client account and team member in your '
          'network — and what each of them holds.',
          style: NoboType.body.copyWith(color: c.inkSecondary, height: 1.45),
        ),
        if (!demo) ...<Widget>[
          const SizedBox(height: NoboSpace.md),
          Wrap(
            spacing: 6,
            runSpacing: 6,
            children: <Widget>[
              NoboPill(
                label: _viewer == null
                    ? _role.toUpperCase()
                    : _accountName(_viewer!, _role).toUpperCase(),
                tone: NoboPillTone.accent,
                dense: true,
              ),
              if (_canManage) ...<Widget>[
                NoboPill(
                  label: '$partners partner${partners == 1 ? '' : 's'}',
                  tone: NoboPillTone.brand,
                  dense: true,
                ),
                NoboPill(
                  label: '$clients client${clients == 1 ? '' : 's'}',
                  tone: NoboPillTone.neutral,
                  dense: true,
                ),
              ],
            ],
          ),
        ],
        if (!demo && _canManage) ...<Widget>[
          const SizedBox(height: NoboSpace.base),
          NoboButton(
            label: _role == 'super_admin'
                ? 'Add agency partner'
                : 'Add client account',
            icon: Icons.add_rounded,
            expand: true,
            onPressed: () => unawaited(_openCreate()),
          ),
        ],
        if (!demo && _costingUnavailable) ...<Widget>[
          const SizedBox(height: NoboSpace.sm),
          Text(
            'Cost attribution is not available right now — the accounts '
            'themselves are up to date.',
            style: NoboType.caption.copyWith(
              color: c.inkTertiary,
              height: 1.45,
            ),
          ),
        ],
      ],
    );
  }

  List<Widget> _content(NoboColors c, bool demo) {
    if (demo) {
      return <Widget>[
        const NoboEmptyState(
          icon: Icons.apartment_outlined,
          title: 'The account hierarchy needs your live account',
          message:
              'This build is running on the demo workspace, so there is no '
              'backend to read partner and client accounts from. Sign in with '
              'your own account — an agency or a super admin — to see the '
              'accounts under it.',
        ),
      ];
    }

    if (_loading) {
      return <Widget>[
        const SizedBox(
          height: 220,
          child: NoboLoading(label: 'Loading the account hierarchy…'),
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

    if (!_canManage) {
      // The web app redirects these roles to `/dashboard`: the page is not an
      // empty list for them, it is not their page at all.
      return <Widget>[
        NoboEmptyState(
          icon: Icons.apartment_outlined,
          title: 'Accounts belong to agency owners',
          message:
              'On the web dashboard this page is for agency and super-admin '
              'accounts; every other role is sent back to the dashboard. Sign '
              'in with the agency that manages this workspace to see the '
              'accounts underneath it.',
          actionLabel: 'What this page shows',
          onAction: () => unawaited(_explainHierarchy()),
        ),
      ];
    }

    if (_accounts.isEmpty) {
      return <Widget>[
        NoboEmptyState(
          icon: Icons.apartment_outlined,
          title: 'No accounts yet',
          message:
              'Your network hierarchy is empty. Add a partner — an agency you '
              'manage — or a client account directly, and it appears here with '
              'its credits and what it has spent.',
          actionLabel: 'Add your first account',
          onAction: () => unawaited(_openCreate()),
        ),
      ];
    }

    final List<({Map<String, dynamic> root, List<Map<String, dynamic>> children})>
    visible = _visibleTree();
    if (visible.isEmpty) {
      return <Widget>[
        NoboEmptyState(
          icon: Icons.search_off_rounded,
          title: 'No account matches “$_query”',
          message:
              'Nothing in this hierarchy matches that name or email. Try a '
              'shorter search.',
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
        _partnerCard(c, visible[i].root, visible[i].children),
      ],
      const SizedBox(height: NoboSpace.base),
      const _BrowserCard(
        title: 'Signed-in-as views run in the browser',
        message:
            'Opening another account’s workspace — “Access” — and editing its '
            'team switch the account the whole dashboard is signed in as. The '
            'app stays signed in as you, so those two open on the web.',
        path: '/dashboard/accounts',
      ),
    ];
  }

  Future<void> _explainHierarchy() {
    return showNoboConfirm(
      context: context,
      title: 'What this page shows',
      message:
          'A partner is an agency you manage; a client account sits under a '
          'partner or directly under you. Each row shows the credits it holds '
          'and, for a super admin, what its usage has cost to run.',
      confirmLabel: 'Got it',
      cancelLabel: 'Close',
    );
  }

  Widget _partnerCard(
    NoboColors c,
    Map<String, dynamic> root,
    List<Map<String, dynamic>> children,
  ) {
    final String id = _str(root['id']);
    final Map<String, dynamic>? cost = _costing[id] is Map<String, dynamic>
        ? _costing[id] as Map<String, dynamic>
        : null;
    final String status = _str(root['subscription_status']);

    return NoboCard(
      padding: EdgeInsets.zero,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: <Widget>[
          InkWell(
            onTap: () => unawaited(_openAccount(root, isChild: false)),
            child: Padding(
              padding: const EdgeInsets.all(NoboSpace.base),
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  NoboAvatar(
                    name: _accountName(root),
                    imageUrl: _optStr(root['logo_url']),
                    size: 42,
                    square: true,
                  ),
                  const SizedBox(width: NoboSpace.md),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: <Widget>[
                        Text(
                          _accountName(root, 'Root account'),
                          style: NoboType.subtitle.copyWith(color: c.ink),
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                        ),
                        const SizedBox(height: 5),
                        Wrap(
                          spacing: 5,
                          runSpacing: 5,
                          children: <Widget>[
                            NoboPill(
                              label: _str(root['role']).toUpperCase(),
                              tone: NoboPillTone.accent,
                              dense: true,
                            ),
                            NoboPill(
                              label: _str(root['company_name']).isEmpty
                                  ? 'Standard workspace'
                                  : _str(root['company_name']),
                              tone: NoboPillTone.neutral,
                              dense: true,
                            ),
                            NoboPill(
                              label: '${_num(jDbl(root['credits']))} credits',
                              tone: NoboPillTone.brand,
                              icon: Icons.bolt_rounded,
                              dense: true,
                            ),
                            if (_role == 'super_admin' && status.isNotEmpty)
                              NoboPill(
                                label: _isActiveStatus(status)
                                    ? 'Active'
                                    : 'Stopped',
                                tone: _isActiveStatus(status)
                                    ? NoboPillTone.positive
                                    : NoboPillTone.danger,
                                dense: true,
                              ),
                          ],
                        ),
                        const SizedBox(height: 5),
                        Text(
                          _str(root['email']).isEmpty
                              ? 'No email on record'
                              : _str(root['email']),
                          style: NoboType.caption.copyWith(
                            color: c.inkTertiary,
                          ),
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                        ),
                        if (cost != null) ...<Widget>[
                          const SizedBox(height: 6),
                          _costStrip(c, cost),
                        ],
                      ],
                    ),
                  ),
                  const SizedBox(width: NoboSpace.xs),
                  Icon(
                    Icons.chevron_right_rounded,
                    size: 19,
                    color: c.inkTertiary,
                  ),
                ],
              ),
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
            child: Wrap(
              spacing: 6,
              runSpacing: 6,
              children: <Widget>[
                if (_role == 'super_admin' && cost != null)
                  NoboButton(
                    label: 'Costing',
                    icon: Icons.bar_chart_rounded,
                    size: NoboButtonSize.small,
                    variant: NoboButtonVariant.outline,
                    onPressed: () => unawaited(_openCosting(root)),
                  ),
                NoboButton(
                  label: 'Team',
                  icon: Icons.groups_outlined,
                  size: NoboButtonSize.small,
                  variant: NoboButtonVariant.outline,
                  onPressed: () => unawaited(_handOffTeam(root)),
                ),
                NoboButton(
                  label: 'Access',
                  icon: Icons.open_in_new_rounded,
                  size: NoboButtonSize.small,
                  variant: NoboButtonVariant.ghost,
                  onPressed: () => unawaited(_handOffAccess(root)),
                ),
              ],
            ),
          ),
          if (children.isNotEmpty) ...<Widget>[
            Divider(height: 1, color: c.hairline),
            for (final Map<String, dynamic> child in children)
              _childRow(c, child),
          ],
        ],
      ),
    );
  }

  Widget _childRow(NoboColors c, Map<String, dynamic> child) {
    final String id = _str(child['id']);
    final Map<String, dynamic>? cost = _costing[id] is Map<String, dynamic>
        ? _costing[id] as Map<String, dynamic>
        : null;
    final String role = _str(child['role']).toLowerCase();

    return InkWell(
      onTap: () => unawaited(_openAccount(child, isChild: true)),
      child: Padding(
        padding: const EdgeInsets.fromLTRB(
          NoboSpace.base,
          NoboSpace.md,
          NoboSpace.base,
          NoboSpace.md,
        ),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Padding(
              padding: const EdgeInsets.only(top: 2),
              child: Icon(
                Icons.subdirectory_arrow_right_rounded,
                size: 14,
                color: c.inkTertiary,
              ),
            ),
            const SizedBox(width: NoboSpace.sm),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Text(
                    _accountName(child, 'Client account'),
                    style: NoboType.bodyStrong.copyWith(color: c.ink),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                  ),
                  const SizedBox(height: 4),
                  Wrap(
                    spacing: 5,
                    runSpacing: 5,
                    children: <Widget>[
                      NoboPill(
                        label: role.toUpperCase(),
                        tone: role == 'client'
                            ? NoboPillTone.positive
                            : NoboPillTone.caution,
                        dense: true,
                      ),
                      NoboPill(
                        label: _str(child['company_name']).isEmpty
                            ? 'Client account'
                            : _str(child['company_name']),
                        tone: NoboPillTone.neutral,
                        dense: true,
                      ),
                      NoboPill(
                        label: '${_num(jDbl(child['credits']))} credits',
                        tone: NoboPillTone.brand,
                        icon: Icons.bolt_rounded,
                        dense: true,
                      ),
                    ],
                  ),
                  const SizedBox(height: 3),
                  Text(
                    _str(child['email']),
                    style: NoboType.caption.copyWith(color: c.inkTertiary),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                  ),
                  if (cost != null) ...<Widget>[
                    const SizedBox(height: 5),
                    _costStrip(c, cost),
                  ],
                ],
              ),
            ),
            const SizedBox(width: NoboSpace.xs),
            Icon(Icons.chevron_right_rounded, size: 18, color: c.inkTertiary),
          ],
        ),
      ),
    );
  }

  /// The web page's costing line: rupees first, dollars in brackets.
  Widget _costStrip(NoboColors c, Map<String, dynamic> cost) {
    final double inr = jDbl(cost['totalCostInr']);
    final double usd = jDbl(cost['totalCostUsd']);
    return InkWell(
      onTap: () => unawaited(_openCostBreakdown(cost)),
      borderRadius: NoboRadius.rSm,
      child: DecoratedBox(
        decoration: BoxDecoration(
          color: c.surfaceSunken,
          borderRadius: NoboRadius.rSm,
        ),
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 4),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              Icon(Icons.payments_outlined, size: 11, color: c.primary),
              const SizedBox(width: 4),
              Flexible(
                child: Text(
                  'Cost Rs. ${_money(inr)} (\$${_num(usd)})',
                  style: NoboType.caption.copyWith(
                    color: c.inkSecondary,
                    fontWeight: FontWeight.w600,
                  ),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  /// The hover tooltip under the web page's costing line, as a sheet: what the
  /// total is made of. The full attribution is a page of its own.
  Future<void> _openCostBreakdown(Map<String, dynamic> cost) async {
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
                  title: 'Cost attribution',
                  subtitle:
                      'Rs. ${_money(jDbl(cost['totalCostInr']))} · '
                      '\$${_num(jDbl(cost['totalCostUsd']))} USD',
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
                        label: 'Kie video generation',
                        value: '${jInt(cost['videosCount'])}',
                        icon: Icons.movie_outlined,
                      ),
                      NoboMetaRow(
                        label: 'Lambda render',
                        value: '${jInt(cost['rendersCount'])}',
                        icon: Icons.layers_outlined,
                      ),
                      NoboMetaRow(
                        label: 'Kie image generation',
                        value: '${jInt(cost['imagesCount'])}',
                        icon: Icons.image_outlined,
                      ),
                      NoboMetaRow(
                        label: 'Campaign launches',
                        value: '${jInt(cost['campaignsCount'])}',
                        icon: Icons.campaign_outlined,
                      ),
                      NoboMetaRow(
                        label: 'WhatsApp messages',
                        value: '${jInt(cost['messagesCount'])}',
                        icon: Icons.chat_bubble_outline_rounded,
                      ),
                    ],
                  ),
                ),
                const SizedBox(height: NoboSpace.sm),
                Text(
                  'Counts are the resource usage each attribution is calculated '
                  'from — credits consumed, seconds rendered, launches and '
                  'messages dispatched.',
                  style: NoboType.caption.copyWith(
                    color: c.inkTertiary,
                    height: 1.45,
                  ),
                ),
              ],
            ),
          ),
        );
      },
    );
  }

  Future<void> _openCosting(Map<String, dynamic> row) async {
    final String id = _str(row['id']);
    if (id.isEmpty) return;
    unawaited(context.push(Routes.accountCosting(id, name: _accountName(row, ''))));
  }

  Future<void> _handOffTeam(Map<String, dynamic> row) {
    return _handOff(
      context,
      '/dashboard/team?impersonate=${_str(row['id'])}',
      title: 'Team for ${_accountName(row, 'this account')}',
      why:
          'The web dashboard opens that account’s team page signed in as them. '
          'Switching which account the app is signed in as is a web-only flow, '
          'so the team for another account opens in your browser.',
    );
  }

  Future<void> _handOffAccess(Map<String, dynamic> row) {
    return _handOff(
      context,
      '/dashboard?impersonate=${_str(row['id'])}',
      title: 'Open ${_accountName(row, 'this account')}',
      why:
          '“Access” opens that account’s whole workspace as them — it swaps the '
          'account the dashboard is signed in as. The app stays signed in as '
          'you, so this one opens in your browser.',
    );
  }

  Future<void> _openAccount(
    Map<String, dynamic> row, {
    required bool isChild,
  }) async {
    final String id = _str(row['id']);
    final bool superAdmin = _role == 'super_admin';
    final String status = _str(row['subscription_status']);

    await showNoboSheet<void>(
      context: context,
      builder: (BuildContext ctx) {
        final NoboColors c = ctx.nobo;
        void close() => Navigator.of(ctx).pop();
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
                  title: _accountName(row, 'Account'),
                  subtitle:
                      '${_str(row['role']).isEmpty ? 'client' : _str(row['role'])}'
                      ' · ${isChild ? 'client account' : 'partner account'}',
                  onClose: close,
                ),
                NoboCard(
                  padding: const EdgeInsets.symmetric(
                    horizontal: NoboSpace.base,
                    vertical: NoboSpace.sm,
                  ),
                  child: Column(
                    children: <Widget>[
                      NoboMetaRow(
                        label: 'Email',
                        value: _str(row['email']).isEmpty
                            ? 'Not on record'
                            : _str(row['email']),
                        icon: Icons.alternate_email_rounded,
                      ),
                      NoboMetaRow(
                        label: 'Workspace',
                        value: _str(row['company_name']).isEmpty
                            ? 'Standard workspace'
                            : _str(row['company_name']),
                        icon: Icons.business_outlined,
                      ),
                      NoboMetaRow(
                        label: 'Credits',
                        value: _num(jDbl(row['credits'])),
                        icon: Icons.bolt_rounded,
                      ),
                      NoboMetaRow(
                        label: 'Subscription',
                        value: status.isEmpty
                            ? 'Not set'
                            : _titleCase(status),
                        icon: Icons.credit_card_outlined,
                      ),
                      NoboMetaRow(
                        label: 'Account ID',
                        value: _shortId(id),
                        icon: Icons.fingerprint_rounded,
                      ),
                      NoboMetaRow(
                        label: 'Created',
                        value: jDate(row['created_at']) == null
                            ? 'Not on record'
                            : _fmtDate(jDate(row['created_at'])!),
                        icon: Icons.event_rounded,
                      ),
                    ],
                  ),
                ),
                if (superAdmin) ...<Widget>[
                  const SizedBox(height: NoboSpace.md),
                  NoboCard(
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
                              Text(
                                'Subscription running',
                                style: NoboType.label.copyWith(color: c.ink),
                              ),
                              const SizedBox(height: 2),
                              Text(
                                _isActiveStatus(status)
                                    ? 'Active — the account can work and spend.'
                                    : 'Stopped — the account is suspended.',
                                style: NoboType.caption.copyWith(
                                  color: c.inkTertiary,
                                  height: 1.4,
                                ),
                              ),
                            ],
                          ),
                        ),
                        const SizedBox(width: NoboSpace.sm),
                        _Toggle(
                          value: _isActiveStatus(status),
                          label: 'Subscription running',
                          onChanged: (bool next) {
                            close();
                            unawaited(_setSubscription(row, next));
                          },
                        ),
                      ],
                    ),
                  ),
                ],
                const SizedBox(height: NoboSpace.md),
                if (superAdmin)
                  NoboButton(
                    label: 'Costing details',
                    icon: Icons.bar_chart_rounded,
                    variant: NoboButtonVariant.tonal,
                    expand: true,
                    onPressed: () {
                      close();
                      unawaited(_openCosting(row));
                    },
                  ),
                if (superAdmin) const SizedBox(height: NoboSpace.sm),
                if (isChild) ...<Widget>[
                  NoboButton(
                    label: 'Feature access',
                    icon: Icons.tune_rounded,
                    variant: NoboButtonVariant.tonal,
                    expand: true,
                    onPressed: () {
                      close();
                      unawaited(_openFeatures(row));
                    },
                  ),
                  const SizedBox(height: NoboSpace.sm),
                  NoboButton(
                    label: 'Allocate credits',
                    icon: Icons.savings_outlined,
                    variant: NoboButtonVariant.tonal,
                    expand: true,
                    onPressed: () {
                      close();
                      unawaited(_openCredits(row));
                    },
                  ),
                  const SizedBox(height: NoboSpace.sm),
                ],
                NoboButton(
                  label: 'Team',
                  icon: Icons.groups_outlined,
                  variant: NoboButtonVariant.outline,
                  expand: true,
                  onPressed: () {
                    close();
                    unawaited(_handOffTeam(row));
                  },
                ),
                const SizedBox(height: NoboSpace.sm),
                NoboButton(
                  label: 'Open as this account',
                  icon: Icons.open_in_new_rounded,
                  variant: NoboButtonVariant.outline,
                  expand: true,
                  onPressed: () {
                    close();
                    unawaited(_handOffAccess(row));
                  },
                ),
              ],
            ),
          ),
        );
      },
    );
  }

  /// Flips `profiles.subscription_status`, which is the switch the super admin
  /// has on the web page. The UI updates first and is put back if the write
  /// fails, because a suspended account that still looks active is worse than
  /// a slow confirmation.
  Future<void> _setSubscription(Map<String, dynamic> row, bool active) async {
    final String id = _str(row['id']);
    if (id.isEmpty) return;
    final String next = active ? 'active' : 'suspended';
    final Object? previous = row['subscription_status'];

    setState(() {
      row['subscription_status'] = next;
    });
    try {
      await ref
          .read(workspaceRepositoryProvider)
          .setSubscriptionStatus(id, next);
      if (!mounted) return;
      _snack(
        context,
        active
            ? '${_accountName(row, 'That account')} is active again.'
            : '${_accountName(row, 'That account')} is now suspended.',
      );
    } catch (e) {
      if (!mounted) return;
      setState(() => row['subscription_status'] = previous);
      _snack(context, mapError(e).message);
    }
  }

  Future<void> _openFeatures(Map<String, dynamic> row) async {
    final String? message = await showNoboSheet<String>(
      context: context,
      builder: (BuildContext ctx) => _FeaturesSheet(
        accountId: _str(row['id']),
        accountName: _accountName(row, 'this account'),
        initial: jListStrs(row['client_features']),
      ),
    );
    if (message == null || !mounted) return;
    _snack(context, message);
    await _load();
  }

  Future<void> _openCredits(Map<String, dynamic> row) async {
    final NoboProfile? me = ref.read(accountProvider).value;
    final ({String message, int amount})? result =
        await showNoboSheet<({String message, int amount})>(
          context: context,
          builder: (BuildContext ctx) => _CreditsSheet(
            accountId: _str(row['id']),
            accountName: _accountName(row, 'this account'),
            myBalance: me?.credits ?? 0,
            theirBalance: jDbl(row['credits']),
          ),
        );
    if (result == null || !mounted) return;
    _snack(context, result.message);
    await _load();
  }

  Future<void> _openCreate() async {
    final String? message = await showNoboSheet<String>(
      context: context,
      builder: (BuildContext ctx) => _CreateAccountSheet(
        allowedRoles: _role == 'super_admin'
            ? const <String>['agency', 'client']
            : const <String>['client'],
        creatorName: _accountName(_viewer ?? const <String, dynamic>{}, ''),
      ),
    );
    if (message == null || !mounted) return;
    _snack(context, message);
    await _load();
  }
}

// ---------------------------------------------------------------------------
// Accounts — sheets
// ---------------------------------------------------------------------------

/// The web page's "Feature Access Control" modal: which modules this client
/// account may use. Saved through `POST /api/team/features`.
class _FeaturesSheet extends ConsumerStatefulWidget {
  const _FeaturesSheet({
    required this.accountId,
    required this.accountName,
    required this.initial,
  });

  final String accountId;
  final String accountName;
  final List<String> initial;

  @override
  ConsumerState<_FeaturesSheet> createState() => _FeaturesSheetState();
}

class _FeaturesSheetState extends ConsumerState<_FeaturesSheet> {
  late List<String> _selected;
  bool _saving = false;
  String? _error;

  @override
  void initState() {
    super.initState();
    // The web page treats an empty list as "everything is allowed": an account
    // that has never been configured gets all nine modules ticked.
    _selected = widget.initial.isEmpty
        ? _accountModules
              .map((({String id, String label, String description, IconData icon}) m) => m.id)
              .toList(growable: false)
        : List<String>.of(widget.initial);
  }

  bool get _allSelected =>
      _accountModules.every(
        (({String id, String label, String description, IconData icon}) m) =>
            _selected.contains(m.id),
      );

  Future<void> _save() async {
    setState(() {
      _saving = true;
      _error = null;
    });
    try {
      final String message = await ref
          .read(workspaceRepositoryProvider)
          .saveClientFeatures(
            targetUserId: widget.accountId,
            features: _selected,
          );
      if (!mounted) return;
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
    return SafeArea(
      top: false,
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: NoboSpace.gutter),
            child: NoboSheetHeader(
              title: 'Feature access',
              subtitle: 'Modules ${widget.accountName} may use',
              onClose: () => Navigator.of(context).pop(),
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
                Row(
                  children: <Widget>[
                    Expanded(
                      child: Text(
                        'AVAILABLE MODULES',
                        style: NoboType.micro.copyWith(color: c.inkTertiary),
                      ),
                    ),
                    TextButton(
                      onPressed: _saving
                          ? null
                          : () => setState(() {
                              _selected = _allSelected
                                  ? <String>[]
                                  : _accountModules
                                        .map(
                                          (({
                                                String id,
                                                String label,
                                                String description,
                                                IconData icon,
                                              })
                                              m) => m.id,
                                        )
                                        .toList(growable: false);
                            }),
                      child: Text(
                        _allSelected ? 'Deselect all' : 'Select all',
                        style: NoboType.label.copyWith(color: c.primary),
                      ),
                    ),
                  ],
                ),
                if (_error != null) ...<Widget>[
                  NoboInlineError(message: _error!),
                  const SizedBox(height: NoboSpace.sm),
                ],
                for (final ({String id, String label, String description, IconData icon})
                    module
                    in _accountModules)
                  Padding(
                    padding: const EdgeInsets.only(bottom: 6),
                    child: _moduleRow(c, module),
                  ),
              ],
            ),
          ),
          Padding(
            padding: const EdgeInsets.fromLTRB(
              NoboSpace.gutter,
              0,
              NoboSpace.gutter,
              NoboSpace.base,
            ),
            child: NoboButton(
              label: 'Save permissions',
              icon: Icons.check_rounded,
              expand: true,
              loading: _saving,
              onPressed: _saving ? null : () => unawaited(_save()),
            ),
          ),
        ],
      ),
    );
  }

  Widget _moduleRow(
    NoboColors c,
    ({String id, String label, String description, IconData icon}) module,
  ) {
    final bool on = _selected.contains(module.id);
    return NoboCard(
      color: on ? c.primaryWash : c.surface,
      border: true,
      onTap: _saving
          ? null
          : () => setState(() {
              _selected = on
                  ? (<String>[..._selected]..remove(module.id))
                  : <String>[..._selected, module.id];
            }),
      padding: const EdgeInsets.fromLTRB(
        NoboSpace.md,
        NoboSpace.sm,
        NoboSpace.md,
        NoboSpace.sm,
      ),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Icon(module.icon, size: 15, color: on ? c.primary : c.inkTertiary),
          const SizedBox(width: NoboSpace.sm),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Text(
                  module.label,
                  style: NoboType.label.copyWith(
                    color: on ? c.primary : c.ink,
                    fontWeight: FontWeight.w700,
                  ),
                ),
                Text(
                  module.description,
                  style: NoboType.caption.copyWith(
                    color: c.inkTertiary,
                    height: 1.35,
                  ),
                ),
              ],
            ),
          ),
          const SizedBox(width: NoboSpace.sm),
          Icon(
            on ? Icons.check_circle_rounded : Icons.circle_outlined,
            size: 17,
            color: on ? c.primary : c.borderStrong,
          ),
        ],
      ),
    );
  }
}

/// The web page's "Allocate Credits" modal: move credits from this account into
/// a child. `POST /api/team/credits/allocate` writes both balances and both
/// ledger rows, so nothing is adjusted locally.
class _CreditsSheet extends ConsumerStatefulWidget {
  const _CreditsSheet({
    required this.accountId,
    required this.accountName,
    required this.myBalance,
    required this.theirBalance,
  });

  final String accountId;
  final String accountName;
  final double myBalance;
  final double theirBalance;

  @override
  ConsumerState<_CreditsSheet> createState() => _CreditsSheetState();
}

class _CreditsSheetState extends ConsumerState<_CreditsSheet> {
  static const List<int> _quickAmounts = <int>[100, 500, 1000, 5000];

  final TextEditingController _amount = TextEditingController();

  bool _sending = false;
  String? _error;

  @override
  void dispose() {
    _amount.dispose();
    super.dispose();
  }

  Future<void> _transfer() async {
    final int? amount = int.tryParse(_amount.text.trim());
    if (amount == null || amount <= 0) {
      setState(() {
        _error = 'Enter a credit amount greater than zero.';
      });
      return;
    }
    setState(() {
      _sending = true;
      _error = null;
    });
    try {
      final ({String message, double clientBalance, double agencyBalance})
      result = await ref
          .read(workspaceRepositoryProvider)
          .allocateCredits(targetUserId: widget.accountId, amount: amount);
      if (!mounted) return;
      Navigator.of(context).pop((message: result.message, amount: amount));
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _sending = false;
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
              title: 'Allocate credits',
              subtitle: 'Transfer credits to ${widget.accountName}',
              onClose: () => Navigator.of(context).pop(),
            ),
            NoboCard(
              color: c.surfaceSunken,
              border: false,
              padding: const EdgeInsets.symmetric(
                horizontal: NoboSpace.md,
                vertical: NoboSpace.sm,
              ),
              child: Column(
                children: <Widget>[
                  Row(
                    children: <Widget>[
                      Expanded(
                        child: Text(
                          'Your available balance',
                          style: NoboType.caption.copyWith(
                            color: c.inkSecondary,
                          ),
                        ),
                      ),
                      Text(
                        '${_num(widget.myBalance)} credits',
                        style: NoboType.numeric(
                          NoboType.label,
                        ).copyWith(color: c.primary),
                      ),
                    ],
                  ),
                  Divider(height: 9, color: c.hairline),
                  Row(
                    children: <Widget>[
                      Expanded(
                        child: Text(
                          'Client balance now',
                          style: NoboType.caption.copyWith(
                            color: c.inkSecondary,
                          ),
                        ),
                      ),
                      Text(
                        '${_num(widget.theirBalance)} credits',
                        style: NoboType.numeric(
                          NoboType.label,
                        ).copyWith(color: c.positive),
                      ),
                    ],
                  ),
                ],
              ),
            ),
            const SizedBox(height: NoboSpace.base),
            if (_error != null) ...<Widget>[
              NoboInlineError(message: _error!),
              const SizedBox(height: NoboSpace.md),
            ],
            NoboTextField(
              controller: _amount,
              label: 'Credit amount',
              hint: 'e.g. 500',
              keyboardType: TextInputType.number,
              enabled: !_sending,
            ),
            const SizedBox(height: NoboSpace.sm),
            Wrap(
              spacing: 6,
              runSpacing: 6,
              children: <Widget>[
                for (final int amount in _quickAmounts)
                  NoboButton(
                    label: '+$amount',
                    size: NoboButtonSize.small,
                    variant: NoboButtonVariant.outline,
                    onPressed: _sending
                        ? null
                        : () => setState(() => _amount.text = '$amount'),
                  ),
              ],
            ),
            const SizedBox(height: NoboSpace.lg),
            NoboButton(
              label: 'Transfer credits',
              icon: Icons.savings_outlined,
              expand: true,
              loading: _sending,
              onPressed: _sending ? null : () => unawaited(_transfer()),
            ),
            const SizedBox(height: NoboSpace.sm),
            Text(
              'The transfer is recorded twice — a credit for ${widget.accountName} '
              'and a debit for this account — so both ledgers stay correct.',
              style: NoboType.caption.copyWith(
                color: c.inkTertiary,
                height: 1.45,
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// The web page's create-account modal. Creating the login, linking it to this
/// workspace and counting the plan's seats are all decisions inside
/// `POST /api/team`, so the sheet collects four fields and reports the answer.
class _CreateAccountSheet extends ConsumerStatefulWidget {
  const _CreateAccountSheet({
    required this.allowedRoles,
    required this.creatorName,
  });

  final List<String> allowedRoles;
  final String creatorName;

  @override
  ConsumerState<_CreateAccountSheet> createState() =>
      _CreateAccountSheetState();
}

class _CreateAccountSheetState extends ConsumerState<_CreateAccountSheet> {
  static const int _minPassword = 6;

  static final RegExp _emailPattern = RegExp(r'^[^\s@]+@[^\s@]+\.[^\s@]+$');

  final TextEditingController _name = TextEditingController();
  final TextEditingController _email = TextEditingController();
  final TextEditingController _password = TextEditingController();

  late String _role = widget.allowedRoles.last;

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
      setState(() => _error = 'Give the account a name — it is what the client '
          'and your team will see.');
      return;
    }
    if (!_emailPattern.hasMatch(email)) {
      setState(() => _error = 'That does not look like an email address. It is '
          'what they sign in with.');
      return;
    }
    if (password.length < _minPassword) {
      setState(() => _error = 'The password must be at least $_minPassword '
          'characters.');
      return;
    }

    setState(() {
      _saving = true;
      _error = null;
    });
    try {
      final NoboProfile? me = ref.read(accountProvider).value;
      await ref
          .read(workspaceRepositoryProvider)
          .addTeamMember(
            email: email,
            password: password,
            fullName: name,
            role: _role,
            adminId: me?.id,
          );
      if (!mounted) return;
      Navigator.of(context).pop(
        '${_role == 'agency' ? 'Agency partner' : 'Client account'} '
        '“$name” is ready. They can sign in now.',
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
    final bool bothRoles = widget.allowedRoles.length > 1;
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
              title: _role == 'agency' ? 'Add agency partner' : 'Add client',
              subtitle: _role == 'agency'
                  ? 'Onboard a new agency onto your platform.'
                  : 'Create a managed account for your customer.',
              onClose: () => Navigator.of(context).pop(),
            ),
            if (_error != null) ...<Widget>[
              NoboInlineError(message: _error!),
              const SizedBox(height: NoboSpace.md),
            ],
            NoboTextField(
              controller: _name,
              label: 'Full name',
              hint: 'e.g. John Doe',
              textCapitalization: TextCapitalization.words,
              enabled: !_saving,
            ),
            const SizedBox(height: NoboSpace.base),
            NoboTextField(
              controller: _email,
              label: 'Email address',
              hint: 'client@example.com',
              keyboardType: TextInputType.emailAddress,
              enabled: !_saving,
            ),
            const SizedBox(height: NoboSpace.base),
            NoboTextField(
              controller: _password,
              label: 'Assign password',
              hint: 'Minimum $_minPassword characters',
              obscure: true,
              enabled: !_saving,
            ),
            const SizedBox(height: NoboSpace.lg),
            Text('Account role', style: NoboType.label.copyWith(color: c.ink)),
            const SizedBox(height: NoboSpace.sm),
            NoboSegmented<String>(
              selected: _role,
              onChanged: _saving
                  ? ((String _) {})
                  : (String value) => setState(() => _role = value),
              segments: <({String value, String label})>[
                if (widget.allowedRoles.contains('agency'))
                  (value: 'agency', label: 'Agency partner'),
                (value: 'client', label: 'Client account'),
              ],
            ),
            const SizedBox(height: NoboSpace.sm),
            Text(
              bothRoles
                  ? 'An agency partner is a root account that brings its own '
                        'clients. A client account sits directly under you.'
                  : 'The account sits under this workspace and signs in with '
                        'the email and password above.',
              style: NoboType.caption.copyWith(
                color: c.inkSecondary,
                height: 1.5,
              ),
            ),
            const SizedBox(height: NoboSpace.xl),
            NoboButton(
              label: 'Create account',
              icon: Icons.check_rounded,
              expand: true,
              loading: _saving,
              onPressed: _saving ? null : () => unawaited(_submit()),
            ),
            const SizedBox(height: NoboSpace.sm),
            Text(
              'Nothing is emailed: they sign in with the password you set and '
              'change it later on the dashboard.',
              style: NoboType.caption.copyWith(
                color: c.inkTertiary,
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
// ACCOUNT COSTING
// ---------------------------------------------------------------------------

/// What one account's usage actually costs, service by service.
///
/// The web page is a super-admin console: `GET /api/admin/costing?userId=…`
/// returns a `breakdown` of eight services (each with a unit count, the metric
/// it is measured in, and USD/INR), a total, and the profile it belongs to. The
/// same eight, in the same order, with the distribution and the rate card the
/// browser prints under them. Anyone who is not a super admin is refused by the
/// route itself, and the screen says so rather than showing a spinner forever.
class AccountCostingScreen extends ConsumerStatefulWidget {
  const AccountCostingScreen({
    required this.accountId,
    this.accountName,
    super.key,
  });

  final String accountId;
  final String? accountName;

  @override
  ConsumerState<AccountCostingScreen> createState() =>
      _AccountCostingScreenState();
}

class _AccountCostingScreenState extends ConsumerState<AccountCostingScreen> {
  /// The exchange rate the costing route bills at.
  static const double _inrPerUsd = 84;

  bool _loading = true;
  bool _forbidden = false;
  Object? _error;
  Map<String, dynamic>? _details;

  @override
  void initState() {
    super.initState();
    if (ref.read(demoModeProvider)) {
      _loading = false;
      _forbidden = true;
    } else {
      unawaited(_load(first: true));
    }
  }

  Future<void> _load({bool first = false}) async {
    if (!first && mounted) setState(() => _error = null);
    final NoboProfile? me = ref.read(accountProvider).value;
    if ((me?.role ?? '') != 'super_admin') {
      if (!mounted) return;
      setState(() {
        _loading = false;
        _forbidden = true;
      });
      return;
    }
    try {
      final Map<String, dynamic> details = await ref
          .read(workspaceRepositoryProvider)
          .accountCosting(widget.accountId);
      if (!mounted) return;
      setState(() {
        _details = details;
        _loading = false;
        _forbidden = false;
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

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final bool demo = ref.watch(demoModeProvider);
    final Map<String, dynamic>? details = _details;

    return _Page(
      title: widget.accountName?.trim().isNotEmpty ?? false
          ? 'Costing · ${widget.accountName!.trim()}'
          : 'Account costing',
      actions: <Widget>[
        IconButton(
          icon: const Icon(Icons.refresh_rounded, size: 20),
          onPressed: demo || _forbidden ? null : () => unawaited(_load()),
          tooltip: 'Refresh costing',
        ),
      ],
      child: RefreshIndicator(
        color: c.primary,
        backgroundColor: c.surface,
        onRefresh: demo || _forbidden ? () async {} : _load,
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
                child: NoboLoading(label: 'Loading cost attribution…'),
              )
            else if (_forbidden)
              NoboEmptyState(
                icon: Icons.shield_outlined,
                title: 'Costing is a super-admin console',
                message: demo
                    ? 'This build is running on the demo workspace, so there is '
                          'no costing service to read from. Sign in with a '
                          'super-admin account to see real spend.'
                    : 'On the web dashboard this page opens only for a '
                          'super-admin account: it attributes every tenant’s '
                          'compute spend to a service. Sign in with the '
                          'platform owner account to see it.',
                actionLabel: 'Back to accounts',
                onAction: () => _pop(context),
              )
            else if (_error != null)
              NoboErrorState(
                error: _error!,
                onRetry: () => unawaited(_load(first: true)),
              )
            else if (details == null)
              NoboEmptyState(
                icon: Icons.bar_chart_rounded,
                title: 'No costing to show yet',
                message:
                    'This account has no attributed spend. Once it generates '
                    'creatives, renders videos, launches campaigns or sends '
                    'messages, each service appears here with its unit cost.',
                actionLabel: 'Try again',
                onAction: () => unawaited(_load(first: true)),
              )
            else
              ..._body(c, details),
          ],
        ),
      ),
    );
  }

  List<Widget> _body(NoboColors c, Map<String, dynamic> details) {
    final Map<String, dynamic> breakdown = jMap(details['breakdown']);
    return <Widget>[
      _headerCard(c, details),
      const SizedBox(height: NoboSpace.base),
      const NoboSectionHeader(
        title: 'Service cost attribution',
        eyebrow: 'Calculated from actual resource usage',
      ),
      for (final _ServiceSpec spec in _serviceSpecs(c))
        Padding(
          padding: const EdgeInsets.only(bottom: 8),
          child: _serviceCard(c, spec, jMap(breakdown[spec.key])),
        ),
      const NoboSectionHeader(title: 'Cost distribution'),
      _distributionCard(c, breakdown, _dbl(details['totalCostUsd'])),
      const NoboSectionHeader(title: 'Pricing rules used'),
      _rateCard(c),
      const SizedBox(height: NoboSpace.base),
      const _BrowserCard(
        title: 'Attribution runs on the server',
        message:
            'Every figure here is mapped from real API calls and server logs to '
            'individual operations on the dashboard. Nothing is estimated in the '
            'app.',
        path: '/dashboard/accounts',
        actionLabel: 'Open accounts on the web',
      ),
    ];
  }

  Widget _headerCard(NoboColors c, Map<String, dynamic> details) {
    final DateTime? created = jDate(details['createdAt']);
    return NoboCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              NoboAvatar(
                name: jStrOr(details['businessName'], 'Account'),
                size: 42,
                square: true,
              ),
              const SizedBox(width: NoboSpace.md),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Text(
                      jStrOr(details['businessName'], 'Sub-account'),
                      style: NoboType.subtitle.copyWith(color: c.ink),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                    Text(
                      jStrOr(details['email'], 'No email on record'),
                      style: NoboType.caption.copyWith(color: c.inkTertiary),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                  ],
                ),
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.sm),
          Wrap(
            spacing: 5,
            runSpacing: 5,
            children: <Widget>[
              const NoboPill(
                label: 'Super admin console',
                tone: NoboPillTone.accent,
                dense: true,
              ),
              NoboPill(
                label: jStrOr(details['role'], 'client').toUpperCase(),
                tone: NoboPillTone.brand,
                dense: true,
              ),
              NoboPill(
                label: 'ID ${_shortId(widget.accountId)}',
                tone: NoboPillTone.neutral,
                dense: true,
              ),
              if (created != null)
                NoboPill(
                  label: 'Joined ${_fmtDate(created)}',
                  tone: NoboPillTone.neutral,
                  dense: true,
                ),
            ],
          ),
          const SizedBox(height: NoboSpace.md),
          DecoratedBox(
            decoration: BoxDecoration(
              color: c.surfaceSunken,
              borderRadius: NoboRadius.rMd,
            ),
            child: Padding(
              padding: const EdgeInsets.symmetric(
                horizontal: NoboSpace.md,
                vertical: NoboSpace.sm,
              ),
              child: Row(
                children: <Widget>[
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: <Widget>[
                        Text(
                          'TOTAL COMPUTE COST',
                          style: NoboType.micro.copyWith(
                            color: c.inkTertiary,
                          ),
                        ),
                        Text(
                          'Rs. ${_money(_dbl(details['totalCostInr']))}',
                          style: NoboType.numeric(
                            NoboType.headline,
                          ).copyWith(color: c.ink),
                        ),
                        Text(
                          '\$${_num(_dbl(details['totalCostUsd']))} USD',
                          style: NoboType.caption.copyWith(
                            color: c.inkSecondary,
                          ),
                        ),
                      ],
                    ),
                  ),
                  Icon(Icons.payments_outlined, size: 20, color: c.primary),
                ],
              ),
            ),
          ),
        ],
      ),
    );
  }

  Widget _serviceCard(
    NoboColors c,
    _ServiceSpec spec,
    Map<String, dynamic> usage,
  ) {
    final int count = jInt(usage['count']);
    final double usd = _dbl(usage['usd']);
    final double inr = usage['inr'] == null ? usd * _inrPerUsd : _dbl(usage['inr']);
    final String metric = jStrOr(usage['metric'], 'N/A');

    return NoboCard(
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          DecoratedBox(
            decoration: BoxDecoration(
              color: spec.wash,
              borderRadius: NoboRadius.rSm,
            ),
            child: Padding(
              padding: const EdgeInsets.all(7),
              child: Icon(spec.icon, size: 16, color: spec.ink),
            ),
          ),
          const SizedBox(width: NoboSpace.md),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Expanded(
                      flex: 3,
                      child: Text(
                        spec.name,
                        style: NoboType.bodyStrong.copyWith(color: c.ink),
                      ),
                    ),
                    const SizedBox(width: NoboSpace.sm),
                    // Flexible on both sides: at 1.3x Dynamic Type on a 360px
                    // screen the two amounts must shorten, not overflow.
                    Expanded(
                      flex: 2,
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.end,
                        children: <Widget>[
                          Text(
                            'Rs. ${_money(inr)}',
                            style: NoboType.numeric(
                              NoboType.bodyStrong,
                            ).copyWith(color: c.ink),
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                          ),
                          Text(
                            '\$${_usd(usd)} USD',
                            style: NoboType.caption.copyWith(
                              color: c.inkTertiary,
                            ),
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                          ),
                        ],
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 3),
                Text(
                  spec.description,
                  style: NoboType.caption.copyWith(
                    color: c.inkTertiary,
                    height: 1.4,
                  ),
                ),
                const SizedBox(height: 6),
                Divider(height: 1, color: c.hairline),
                const SizedBox(height: 6),
                Row(
                  children: <Widget>[
                    Flexible(
                      child: Text(
                        'Usage: $count units',
                        style: NoboType.caption.copyWith(
                          color: c.inkSecondary,
                          fontWeight: FontWeight.w600,
                        ),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                      ),
                    ),
                    Padding(
                      padding: const EdgeInsets.symmetric(horizontal: 6),
                      child: Icon(
                        Icons.circle,
                        size: 4,
                        color: c.borderStrong,
                      ),
                    ),
                    Flexible(
                      child: Text(
                        'Metric: $metric',
                        style: NoboType.caption.copyWith(
                          color: c.inkSecondary,
                          fontWeight: FontWeight.w600,
                        ),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                      ),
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

  Widget _distributionCard(
    NoboColors c,
    Map<String, dynamic> breakdown,
    double totalUsd,
  ) {
    double usdOf(String key) => _dbl(jMap(breakdown[key])['usd']);

    final List<({String name, double usd, Color color})> groups =
        <({String name, double usd, Color color})>[
          (
            name: 'Creative generation (Kie.ai)',
            usd: usdOf('kieVideo') + usdOf('kieImage'),
            color: c.accent,
          ),
          (
            name: 'Cloud compute (AWS Lambda)',
            usd: usdOf('lambdaRender'),
            color: c.primary,
          ),
          (name: 'Cloud storage (R2 S3)', usd: usdOf('r2Storage'), color: c.credit),
          (name: 'AI language (Gemini)', usd: usdOf('geminiLLM'), color: c.info),
          (
            name: 'Distribution (Meta, WhatsApp, Vercel)',
            usd:
                usdOf('metaCampaigns') +
                usdOf('whatsappMsgs') +
                usdOf('vercelHosting'),
            color: c.positive,
          ),
        ];

    return NoboCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Text(
            'ATTRIBUTED SHARE',
            style: NoboType.micro.copyWith(color: c.inkTertiary),
          ),
          const SizedBox(height: NoboSpace.md),
          for (int i = 0; i < groups.length; i++) ...<Widget>[
            if (i > 0) const SizedBox(height: NoboSpace.md),
            Row(
              children: <Widget>[
                Expanded(
                  child: Text(
                    groups[i].name,
                    style: NoboType.caption.copyWith(color: c.inkSecondary),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                  ),
                ),
                const SizedBox(width: NoboSpace.sm),
                Text(
                  totalUsd <= 0
                      ? '0.0%'
                      : '${((groups[i].usd / totalUsd) * 100).toStringAsFixed(1)}%',
                  style: NoboType.numeric(
                    NoboType.label,
                  ).copyWith(color: c.ink),
                ),
              ],
            ),
            const SizedBox(height: 4),
            NoboProgressBar(
              value: totalUsd <= 0
                  ? 0
                  : (groups[i].usd / totalUsd).clamp(0, 1).toDouble(),
              height: 5,
            ),
            const SizedBox(height: 3),
            Row(
              children: <Widget>[
                Expanded(
                  child: Text(
                    'Rs. ${_money(groups[i].usd * _inrPerUsd)}',
                    style: NoboType.caption.copyWith(color: c.inkTertiary),
                  ),
                ),
                Text(
                  '\$${groups[i].usd.toStringAsFixed(2)}',
                  style: NoboType.caption.copyWith(color: c.inkTertiary),
                ),
              ],
            ),
          ],
        ],
      ),
    );
  }

  Widget _rateCard(NoboColors c) {
    const List<({String label, String rate})> rules =
        <({String label, String rate})>[
          (label: 'Kie.ai video credits', rate: '\$0.005 / credit'),
          (label: 'AWS Lambda compute', rate: '\$0.000033 / sec'),
          (label: 'R2 storage hosting', rate: '\$0.015 / GB-month'),
          (label: 'Meta campaign launch', rate: '\$0.05 / launch'),
          (label: 'WhatsApp message', rate: '\$0.01 / msg'),
        ];
    return NoboCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          for (int i = 0; i < rules.length; i++) ...<Widget>[
            if (i > 0) Divider(height: 9, color: c.hairline),
            Row(
              children: <Widget>[
                Expanded(
                  child: Text(
                    rules[i].label,
                    style: NoboType.caption.copyWith(color: c.inkSecondary),
                  ),
                ),
                const SizedBox(width: NoboSpace.sm),
                Text(
                  rules[i].rate,
                  style: NoboType.caption.copyWith(
                    color: c.ink,
                    fontWeight: FontWeight.w600,
                  ),
                ),
              ],
            ),
          ],
          const SizedBox(height: NoboSpace.sm),
          Text(
            'Attributions map real-time API calls and server logs onto '
            'individual operations, so the total tracks what was actually run '
            'rather than a flat plan fee.',
            style: NoboType.caption.copyWith(
              color: c.inkTertiary,
              height: 1.45,
            ),
          ),
        ],
      ),
    );
  }

  /// The eight services the route attributes spend to, in its own order.
  List<_ServiceSpec> _serviceSpecs(NoboColors c) {
    return <_ServiceSpec>[
      _ServiceSpec(
        key: 'kieVideo',
        name: 'Kie.ai video generation',
        description:
            'Raw 15-second scenes generated through Bytedance/Seedance and Veo.',
        icon: Icons.movie_outlined,
        ink: c.accent,
        wash: c.accentWash,
      ),
      _ServiceSpec(
        key: 'lambdaRender',
        name: 'AWS Lambda video rendering',
        description:
            'Remotion composition, overlays, logo insertion and subtitles.',
        icon: Icons.layers_outlined,
        ink: c.primary,
        wash: c.primaryWash,
      ),
      _ServiceSpec(
        key: 'kieImage',
        name: 'Kie.ai image generation',
        description: 'Creative assets for ad copy and multi-creative sets.',
        icon: Icons.image_outlined,
        ink: c.positive,
        wash: c.positiveWash,
      ),
      _ServiceSpec(
        key: 'geminiLLM',
        name: 'Gemini LLM processing',
        description:
            'Script synthesis, caption formatting and ad-copy rewrites.',
        icon: Icons.psychology_outlined,
        ink: c.info,
        wash: c.infoWash,
      ),
      _ServiceSpec(
        key: 'r2Storage',
        name: 'Cloudflare R2 storage',
        description:
            'Media hosting, bucket bytes and upload operations.',
        icon: Icons.storage_outlined,
        ink: c.credit,
        wash: c.creditWash,
      ),
      _ServiceSpec(
        key: 'vercelHosting',
        name: 'Vercel bandwidth & serverless',
        description:
            'Bandwidth and edge execution for the published landing pages.',
        icon: Icons.public_rounded,
        ink: c.inkSecondary,
        wash: c.surfaceSunken,
      ),
      _ServiceSpec(
        key: 'metaCampaigns',
        name: 'Meta ads API management',
        description:
            'Launches, webhooks and automated Advantage+ campaign creation.',
        icon: Icons.campaign_outlined,
        ink: c.accent,
        wash: c.accentWash,
      ),
      _ServiceSpec(
        key: 'whatsappMsgs',
        name: 'WhatsApp dispatch routing',
        description:
            'Lead notifications and automated message dispatches.',
        icon: Icons.chat_bubble_outline_rounded,
        ink: c.positive,
        wash: c.positiveWash,
      ),
    ];
  }
}

/// A number from a JSON map, tolerating PostgREST's string-encoded numerics.
double _dbl(Object? value) {
  if (value is num) return value.toDouble();
  return double.tryParse(_str(value)) ?? 0;
}

@immutable
class _ServiceSpec {
  const _ServiceSpec({
    required this.key,
    required this.name,
    required this.description,
    required this.icon,
    required this.ink,
    required this.wash,
  });

  /// The key this service has inside the route's `breakdown` object.
  final String key;
  final String name;
  final String description;
  final IconData icon;
  final Color ink;
  final Color wash;
}

// ---------------------------------------------------------------------------
// LANDING PAGES
// ---------------------------------------------------------------------------

/// The four tabs of `app/dashboard/pages/page.tsx`, in its order.
enum _PagesTab { pages, forms, business, website }

/// The industries the generator tailors copy, trust badges and schema markup to.
const List<({String id, String label, IconData icon})> _industries =
    <({String id, String label, IconData icon})>[
      (id: 'real_estate', label: 'Real estate', icon: Icons.apartment_rounded),
      (id: 'saas', label: 'SaaS & software', icon: Icons.laptop_mac_rounded),
      (
        id: 'health',
        label: 'Health & medical',
        icon: Icons.monitor_heart_outlined,
      ),
      (id: 'agency', label: 'Agency & B2B', icon: Icons.work_outline_rounded),
      (
        id: 'fitness',
        label: 'Fitness & wellness',
        icon: Icons.fitness_center_rounded,
      ),
      (
        id: 'services',
        label: 'Home & pro services',
        icon: Icons.handyman_outlined,
      ),
      (
        id: 'ecommerce',
        label: 'E-commerce & DTC',
        icon: Icons.shopping_bag_outlined,
      ),
      (id: 'general', label: 'Custom / other', icon: Icons.auto_awesome_rounded),
    ];

/// The four visual themes the generator writes the page in.
const List<({String id, String label, String hint})> _themes =
    <({String id, String label, String hint})>[
      (
        id: 'luxury_gold',
        label: 'Luxury gold & dark',
        hint: 'Prestige & high-ticket',
      ),
      (
        id: 'modern_slate',
        label: 'Modern slate & blue',
        hint: 'Clean SaaS & B2B',
      ),
      (
        id: 'vibrant_bold',
        label: 'Vibrant emerald',
        hint: 'Growth, clinics & health',
      ),
      (
        id: 'clean_minimal',
        label: 'Clean studio white',
        hint: 'Minimalist & modern',
      ),
    ];

/// LANING PAGES — the manager for what this workspace publishes.
///
/// The web page is four tabs behind one header: the generated landing pages,
/// the qualification forms they capture leads with, the business landing page
/// settings, and the multi-page website. All four are ported, at phone density:
///
/// * **Landing pages** — the list with its page type, slug (renamable), linked
///   form, booking switch, Meta pixel, live link and delete, plus the generator.
/// * **Qualification forms** — the list with its base fields and custom
///   questions, an editor that creates and updates them, and delete.
/// * **Business landing** — the `profiles.business_landing_*` block, saved the
///   way the web page saves it, and the AI homepage if one was generated.
/// * **Multi-page website** — the live URL, sharing, and what the site is
///   currently serving, read back from `/api/public/website-data`.
///
/// What is not here is the conversational editor: its preview is an `<iframe>`
/// of the generated page and its code pane is an HTML editor, neither of which
/// this app can host. The list says so and hands back to the dashboard.
class PagesScreen extends ConsumerStatefulWidget {
  const PagesScreen({super.key});

  @override
  ConsumerState<PagesScreen> createState() => _PagesScreenState();
}

class _PagesScreenState extends ConsumerState<PagesScreen> {
  final TextEditingController _heroTitle = TextEditingController();
  final TextEditingController _heroSubtitle = TextEditingController();

  _PagesTab _tab = _PagesTab.pages;

  bool _loading = true;
  Object? _error;
  List<_LandingPage> _pages = const <_LandingPage>[];
  List<_QualForm> _forms = const <_QualForm>[];

  bool _loadingPixels = false;
  List<({String id, String name})> _pixels = const <({String id, String name})>[];

  String? _customDomain;

  bool _businessEnabled = false;
  bool _showProducts = true;
  bool _savingBusiness = false;

  bool _loadingWebsite = false;
  Object? _websiteError;
  Map<String, dynamic>? _website;

  /// Bumped to abandon a running generation poll when a newer one starts.
  int _jobToken = 0;

  @override
  void initState() {
    super.initState();
    if (ref.read(demoModeProvider)) {
      // Every tab here is a backend read; the demo build has none.
      _loading = false;
    } else {
      unawaited(_load(first: true));
    }
  }

  @override
  void dispose() {
    _jobToken++;
    _heroTitle.dispose();
    _heroSubtitle.dispose();
    super.dispose();
  }

  Future<void> _load({bool first = false}) async {
    if (!first && mounted) setState(() => _error = null);
    try {
      final WorkspaceRepository repo = ref.read(workspaceRepositoryProvider);
      final ({
        String? customDomain,
        String? adAccountId,
        String brandColor,
        bool enabled,
        String heroTitle,
        String heroSubtitle,
        bool showProducts,
      })
      settings = await repo.landingSettings();
      final List<Map<String, dynamic>> pageRows = await repo.landingPages();
      final List<Map<String, dynamic>> formRows = await repo
          .qualificationForms();
      if (!mounted) return;
      // The two hero fields are only seeded while they are still untouched, so a
      // refresh cannot overwrite a half-typed headline.
      if (_heroTitle.text.isEmpty) _heroTitle.text = settings.heroTitle;
      if (_heroSubtitle.text.isEmpty) _heroSubtitle.text = settings.heroSubtitle;
      setState(() {
        _customDomain = settings.customDomain;
        _businessEnabled = settings.enabled;
        _showProducts = settings.showProducts;
        _pages = pageRows.map(_LandingPage.fromJson).toList(growable: false);
        _forms = formRows.map(_QualForm.fromJson).toList(growable: false);
        _loading = false;
        _error = null;
      });
      final String? adAccountId = settings.adAccountId;
      if (adAccountId != null && adAccountId.isNotEmpty && _pixels.isEmpty) {
        unawaited(_loadPixels(adAccountId));
      }
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = e;
        _loading = false;
      });
    }
  }

  /// The linked pixels, when the account has one connected. A page still works
  /// without this — it reports to the profile's default pixel.
  Future<void> _loadPixels(String adAccountId) async {
    setState(() => _loadingPixels = true);
    try {
      final List<({String id, String name})> pixels = await ref
          .read(workspaceRepositoryProvider)
          .metaPixelOptions(adAccountId);
      if (!mounted) return;
      setState(() {
        _pixels = pixels;
        _loadingPixels = false;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() => _loadingPixels = false);
    }
  }

  Future<void> _loadWebsite() async {
    if (_loadingWebsite) return;
    setState(() {
      _loadingWebsite = true;
      _websiteError = null;
    });
    try {
      final Map<String, dynamic> data = await ref
          .read(workspaceRepositoryProvider)
          .publicWebsiteData();
      if (!mounted) return;
      setState(() {
        _website = data;
        _loadingWebsite = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _websiteError = e;
        _loadingWebsite = false;
      });
    }
  }

  void _selectTab(_PagesTab tab) {
    setState(() => _tab = tab);
    if (tab == _PagesTab.website && _website == null && !_loadingWebsite) {
      unawaited(_loadWebsite());
    }
  }

  String? get _ownerId => ref.read(accountProvider).value?.id;

  /// `https://{customDomain}/{slug}`, or the shared workspace path when no
  /// domain is set — the same two shapes the web page's copy button uses.
  String _pageUrl(_LandingPage page) {
    final String? domain = _customDomain;
    if (domain != null && domain.trim().isNotEmpty) {
      return 'https://${domain.trim()}/${page.slug}';
    }
    return '$_webHost/shared/${_ownerId ?? ''}/${page.slug}';
  }

  String _siteUrl() {
    final String? domain = _customDomain;
    if (domain != null && domain.trim().isNotEmpty) {
      return 'https://${domain.trim()}';
    }
    return '$_webHost/website/${_ownerId ?? ''}';
  }

  String? _formName(String? id) {
    if (id == null || id.isEmpty) return null;
    for (final _QualForm form in _forms) {
      if (form.id == id) return form.name;
    }
    return 'Form no longer exists';
  }

  String? _pixelName(String? id) {
    if (id == null || id.isEmpty) return null;
    for (final ({String id, String name}) pixel in _pixels) {
      if (pixel.id == id) return pixel.name;
    }
    return id;
  }

  _LandingPage? get _indexPage {
    for (final _LandingPage page in _pages) {
      if (page.slug == 'index') return page;
    }
    return null;
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final bool demo = ref.watch(demoModeProvider);

    return _Page(
      title: 'Landing pages',
      actions: <Widget>[
        IconButton(
          icon: const Icon(Icons.refresh_rounded, size: 20),
          onPressed: demo ? null : () => unawaited(_load()),
          tooltip: 'Refresh pages',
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
            _intro(c, demo),
            const SizedBox(height: NoboSpace.md),
            if (!demo)
              NoboSegmented<_PagesTab>(
                selected: _tab,
                onChanged: _selectTab,
                segments: const <({_PagesTab value, String label})>[
                  (value: _PagesTab.pages, label: 'Pages'),
                  (value: _PagesTab.forms, label: 'Forms'),
                  (value: _PagesTab.business, label: 'Business'),
                  (value: _PagesTab.website, label: 'Website'),
                ],
              ),
            const SizedBox(height: NoboSpace.base),
            ..._tabContent(c, demo),
          ],
        ),
      ),
    );
  }

  Widget _intro(NoboColors c, bool demo) {
    final String? domain = _customDomain;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Text(
          'Landing pages manager',
          style: NoboType.title.copyWith(color: c.ink),
        ),
        const SizedBox(height: 6),
        Text(
          'Create and optimise the pages that capture your leads, and the forms '
          'they fill in.',
          style: NoboType.body.copyWith(color: c.inkSecondary, height: 1.45),
        ),
        if (!demo && !_loading) ...<Widget>[
          const SizedBox(height: NoboSpace.md),
          Wrap(
            spacing: 6,
            runSpacing: 6,
            children: <Widget>[
              NoboPill(
                label: '${_pages.length} page${_pages.length == 1 ? '' : 's'}',
                tone: NoboPillTone.brand,
                dense: true,
              ),
              NoboPill(
                label: '${_forms.length} form${_forms.length == 1 ? '' : 's'}',
                tone: NoboPillTone.neutral,
                dense: true,
              ),
              if (domain != null && domain.trim().isNotEmpty)
                NoboPill(
                  label: domain.trim(),
                  tone: NoboPillTone.positive,
                  icon: Icons.verified_rounded,
                  dense: true,
                ),
            ],
          ),
        ],
        if (!demo && !_loading && _tab == _PagesTab.pages) ...<Widget>[
          const SizedBox(height: NoboSpace.base),
          NoboButton(
            label: 'AI lander generator',
            icon: Icons.auto_awesome_rounded,
            expand: true,
            onPressed: () => unawaited(_openGenerator()),
          ),
        ],
        if (!demo && !_loading && _tab == _PagesTab.forms) ...<Widget>[
          const SizedBox(height: NoboSpace.base),
          NoboButton(
            label: 'Custom form',
            icon: Icons.add_rounded,
            expand: true,
            onPressed: () => unawaited(_openForm()),
          ),
        ],
      ],
    );
  }

  List<Widget> _tabContent(NoboColors c, bool demo) {
    if (demo) {
      return <Widget>[
        const NoboEmptyState(
          icon: Icons.public_rounded,
          title: 'The pages manager needs your live account',
          message:
              'This build is running on the demo workspace, so there is no '
              'backend to read landing pages, forms or website settings from. '
              'Sign in with your own account to build and publish them.',
        ),
      ];
    }

    if (_loading) {
      return <Widget>[
        const SizedBox(
          height: 220,
          child: NoboLoading(label: 'Loading your pages…'),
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

    switch (_tab) {
      case _PagesTab.pages:
        return _pagesTab(c);
      case _PagesTab.forms:
        return _formsTab(c);
      case _PagesTab.business:
        return _businessTab(c);
      case _PagesTab.website:
        return _websiteTab(c);
    }
  }

  // --- Tab 1: landing pages ------------------------------------------------

  List<Widget> _pagesTab(NoboColors c) {
    if (_pages.isEmpty) {
      return <Widget>[
        NoboEmptyState(
          icon: Icons.public_rounded,
          title: 'No landing pages yet',
          message:
              'Generate a high-converting, SEO-optimised page from a product '
              'name and a short brief. The generator writes the copy, the layout '
              'and the schema markup.',
          actionLabel: 'Generate first page',
          onAction: () => unawaited(_openGenerator()),
        ),
      ];
    }

    return <Widget>[
      for (final _LandingPage page in _pages) ...<Widget>[
        _pageCard(c, page),
        const SizedBox(height: NoboSpace.md),
      ],
      const _BrowserCard(
        title: 'The visual editor runs in the browser',
        message:
            'Chat-based AI edits and click-to-edit happen inside a live preview '
            'of the page, with an HTML code pane beside it. That preview needs a '
            'browser frame, so edits are made on the dashboard — the pages, '
            'forms and settings here stay in step.',
        path: '/dashboard/pages',
      ),
    ];
  }

  Widget _pageCard(NoboColors c, _LandingPage page) {
    final String? formName = _formName(page.formId);
    return NoboCard(
      padding: EdgeInsets.zero,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: <Widget>[
          Padding(
            padding: const EdgeInsets.fromLTRB(
              NoboSpace.base,
              NoboSpace.base,
              NoboSpace.sm,
              NoboSpace.sm,
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Expanded(
                      child: Text(
                        page.productName,
                        style: NoboType.subtitle.copyWith(color: c.ink),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                      ),
                    ),
                    const SizedBox(width: 6),
                    NoboPill(
                      label: page.isSurvey ? 'Survey form' : 'Standard page',
                      tone: page.isSurvey
                          ? NoboPillTone.accent
                          : NoboPillTone.brand,
                      dense: true,
                    ),
                  ],
                ),
                if (page.title.isNotEmpty) ...<Widget>[
                  const SizedBox(height: 3),
                  Text(
                    page.title,
                    style: NoboType.caption.copyWith(
                      color: c.inkTertiary,
                      height: 1.4,
                    ),
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                  ),
                ],
                const SizedBox(height: 6),
                Row(
                  children: <Widget>[
                    Icon(
                      Icons.link_rounded,
                      size: 12,
                      color: c.inkTertiary,
                    ),
                    const SizedBox(width: 4),
                    Expanded(
                      child: Text(
                        '/${page.slug}',
                        style: NoboType.label.copyWith(color: c.inkSecondary),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                      ),
                    ),
                    NoboIconButton(
                      icon: Icons.edit_outlined,
                      size: 30,
                      tooltip: 'Rename the address',
                      onPressed: () => unawaited(_editSlug(page)),
                    ),
                    NoboIconButton(
                      icon: Icons.copy_rounded,
                      size: 30,
                      tooltip: 'Copy the live link',
                      onPressed: () => unawaited(
                        _copy(context, _pageUrl(page), 'Page link copied.'),
                      ),
                    ),
                  ],
                ),
              ],
            ),
          ),
          Divider(height: 1, color: c.hairline),
          _SettingRow(
            label: 'Linked form',
            value: formName ?? 'Default form (name, WhatsApp, city)',
            icon: Icons.assignment_outlined,
            onTap: () => unawaited(_pickForm(page)),
          ),
          Divider(height: 1, color: c.hairline),
          _SettingRow(
            label: 'Booking after submit',
            value: page.booking
                ? 'On — offer a meeting once they submit'
                : 'Off',
            icon: Icons.event_available_outlined,
            onTap: () => unawaited(_setBooking(page, !page.booking)),
            trailing: Padding(
              padding: const EdgeInsets.only(right: NoboSpace.sm),
              child: _Toggle(
                value: page.booking,
                label: 'Booking after submit',
                onChanged: (bool value) => unawaited(_setBooking(page, value)),
              ),
            ),
          ),
          Divider(height: 1, color: c.hairline),
          _SettingRow(
            label: 'Meta pixel',
            value: _loadingPixels
                ? 'Loading pixels…'
                : (_pixelName(page.pixelId) ?? 'Default profile pixel'),
            icon: Icons.track_changes_rounded,
            onTap: _loadingPixels ? null : () => unawaited(_pickPixel(page)),
          ),
          Divider(height: 1, color: c.hairline),
          Padding(
            padding: const EdgeInsets.fromLTRB(
              NoboSpace.base,
              NoboSpace.sm,
              NoboSpace.base,
              NoboSpace.sm,
            ),
            child: Wrap(
              spacing: 6,
              runSpacing: 6,
              children: <Widget>[
                NoboButton(
                  label: 'Open page',
                  icon: Icons.open_in_new_rounded,
                  size: NoboButtonSize.small,
                  variant: NoboButtonVariant.outline,
                  onPressed: () => unawaited(_launch(context, _pageUrl(page))),
                ),
                NoboButton(
                  label: 'Delete',
                  icon: Icons.delete_outline_rounded,
                  size: NoboButtonSize.small,
                  variant: NoboButtonVariant.ghost,
                  onPressed: () => unawaited(_deletePage(page)),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }

  Future<void> _setBooking(_LandingPage page, bool value) async {
    try {
      await ref
          .read(workspaceRepositoryProvider)
          .updateLandingPage(page.id, <String, dynamic>{
            'booking_enabled': value,
          });
      if (!mounted) return;
      _snack(
        context,
        value
            ? 'Booking is offered after a visitor submits.'
            : 'Booking is off for this page.',
      );
      await _load();
    } catch (e) {
      if (!mounted) return;
      _snack(context, mapError(e).message);
    }
  }

  Future<void> _pickForm(_LandingPage page) async {
    final String? choice = await _pickOption<String>(
      context: context,
      title: 'Linked form',
      subtitle: 'What this page asks a visitor for',
      selected: page.formId ?? '',
      options: <({String value, String label, String? hint})>[
        (
          value: '',
          label: 'Default form',
          hint: 'Name, WhatsApp number, city',
        ),
        for (final _QualForm form in _forms)
          (
            value: form.id,
            label: form.name,
            hint: form.questions.isEmpty
                ? 'Base fields only'
                : '${form.questions.length} custom question'
                      '${form.questions.length == 1 ? '' : 's'}',
          ),
      ],
    );
    if (choice == null || !mounted) return;
    try {
      await ref
          .read(workspaceRepositoryProvider)
          .updateLandingPage(page.id, <String, dynamic>{
            'form_id': choice.isEmpty ? null : choice,
          });
      if (!mounted) return;
      _snack(context, 'Linked form updated.');
      await _load();
    } catch (e) {
      if (mounted) _snack(context, mapError(e).message);
    }
  }

  Future<void> _pickPixel(_LandingPage page) async {
    final String? choice = await _pickOption<String>(
      context: context,
      title: 'Connected Meta pixel',
      subtitle: 'Where this page reports conversions',
      selected: page.pixelId ?? '',
      options: <({String value, String label, String? hint})>[
        (value: '', label: 'Default profile pixel', hint: null),
        for (final ({String id, String name}) pixel in _pixels)
          (value: pixel.id, label: pixel.name, hint: pixel.id),
      ],
    );
    if (choice == null || !mounted) return;
    try {
      await ref
          .read(workspaceRepositoryProvider)
          .updateLandingPage(page.id, <String, dynamic>{
            'pixel_id': choice.isEmpty ? null : choice,
          });
      if (!mounted) return;
      _snack(context, 'Pixel updated.');
      await _load();
    } catch (e) {
      if (mounted) _snack(context, mapError(e).message);
    }
  }

  Future<void> _editSlug(_LandingPage page) async {
    final String? slug = await showNoboSheet<String>(
      context: context,
      builder: (BuildContext ctx) => _SlugSheet(page: page),
    );
    if (slug == null || !mounted) return;
    try {
      final WorkspaceRepository repo = ref.read(workspaceRepositoryProvider);
      final bool taken = await repo.landingSlugTaken(slug, exceptId: page.id);
      if (!mounted) return;
      if (taken) {
        _snack(context, 'Another page already uses /$slug.');
        return;
      }
      await repo.updateLandingPage(page.id, <String, dynamic>{'slug': slug});
      if (!mounted) return;
      _snack(context, 'The page now lives at /$slug.');
      await _load();
    } catch (e) {
      if (mounted) _snack(context, mapError(e).message);
    }
  }

  Future<void> _deletePage(_LandingPage page) async {
    final bool go = await showNoboConfirm(
      context: context,
      title: 'Delete /${page.slug}?',
      message:
          'The page and its generated HTML are removed, and the live link stops '
          'working immediately. Leads it already captured stay in the CRM.',
      confirmLabel: 'Delete page',
      destructive: true,
    );
    if (!go || !mounted) return;
    try {
      await ref.read(workspaceRepositoryProvider).deleteLandingPage(page.id);
      if (!mounted) return;
      _snack(context, 'Page deleted.');
      await _load();
    } catch (e) {
      if (mounted) _snack(context, mapError(e).message);
    }
  }

  // --- Tab 2: qualification forms ------------------------------------------

  List<Widget> _formsTab(NoboColors c) {
    if (_forms.isEmpty) {
      return <Widget>[
        NoboEmptyState(
          icon: Icons.assignment_outlined,
          title: 'No forms built yet',
          message:
              'Every page can capture a name, a WhatsApp number and a city. Add '
              'a form when you need to qualify: budget, timeline, or a question '
              'that can disqualify a lead on its own.',
          actionLabel: 'Build first form',
          onAction: () => unawaited(_openForm()),
        ),
      ];
    }

    return <Widget>[
      for (final _QualForm form in _forms) ...<Widget>[
        _formCard(c, form),
        const SizedBox(height: NoboSpace.md),
      ],
    ];
  }

  Widget _formCard(NoboColors c, _QualForm form) {
    return NoboCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Expanded(
                child: Text(
                  form.name,
                  style: NoboType.subtitle.copyWith(color: c.ink),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
              ),
              NoboIconButton(
                icon: Icons.edit_outlined,
                size: 32,
                tooltip: 'Edit form',
                onPressed: () => unawaited(_openForm(form: form)),
              ),
              NoboIconButton(
                icon: Icons.delete_outline_rounded,
                size: 32,
                tooltip: 'Delete form',
                onPressed: () => unawaited(_deleteForm(form)),
              ),
            ],
          ),
          const SizedBox(height: 4),
          Text(
            'BASE FIELDS',
            style: NoboType.micro.copyWith(color: c.inkTertiary),
          ),
          const SizedBox(height: 4),
          const Wrap(
            spacing: 5,
            runSpacing: 5,
            children: <Widget>[
              NoboPill(label: 'Name', dense: true),
              NoboPill(label: 'WhatsApp', dense: true),
              NoboPill(label: 'City', dense: true),
            ],
          ),
          if (form.questions.isNotEmpty) ...<Widget>[
            const SizedBox(height: NoboSpace.sm),
            Text(
              'CUSTOM QUESTIONS (${form.questions.length})',
              style: NoboType.micro.copyWith(color: c.inkTertiary),
            ),
            const SizedBox(height: 4),
            for (final _QualQuestion question in form.questions)
              Padding(
                padding: const EdgeInsets.only(bottom: 5),
                child: DecoratedBox(
                  decoration: BoxDecoration(
                    color: c.surfaceSunken,
                    borderRadius: NoboRadius.rSm,
                  ),
                  child: Padding(
                    padding: const EdgeInsets.symmetric(
                      horizontal: NoboSpace.sm,
                      vertical: 6,
                    ),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: <Widget>[
                        Row(
                          children: <Widget>[
                            Expanded(
                              child: Text(
                                question.label,
                                style: NoboType.label.copyWith(color: c.ink),
                                maxLines: 2,
                                overflow: TextOverflow.ellipsis,
                              ),
                            ),
                            const SizedBox(width: 6),
                            NoboPill(
                              label: question.typeLabel,
                              tone: question.isChoice
                                  ? NoboPillTone.brand
                                  : NoboPillTone.neutral,
                              dense: true,
                            ),
                          ],
                        ),
                        if (question.disqualify.isNotEmpty)
                          Padding(
                            padding: const EdgeInsets.only(top: 2),
                            child: Text(
                              'Disqualifies: '
                              '${question.disqualify.join(', ')}',
                              style: NoboType.caption.copyWith(
                                color: c.danger,
                                height: 1.35,
                              ),
                            ),
                          ),
                      ],
                    ),
                  ),
                ),
              ),
          ],
        ],
      ),
    );
  }

  Future<void> _openForm({_QualForm? form}) async {
    final String? message = await showNoboSheet<String>(
      context: context,
      builder: (BuildContext ctx) => _FormSheet(form: form),
    );
    if (message == null || !mounted) return;
    _snack(context, message);
    await _load();
  }

  Future<void> _deleteForm(_QualForm form) async {
    final bool go = await showNoboConfirm(
      context: context,
      title: 'Delete “${form.name}”?',
      message:
          'Pages that use this form fall back to the default name, WhatsApp and '
          'city fields. Leads already captured are not affected.',
      confirmLabel: 'Delete form',
      destructive: true,
    );
    if (!go || !mounted) return;
    try {
      await ref.read(workspaceRepositoryProvider).deleteQualificationForm(
        form.id,
      );
      if (!mounted) return;
      _snack(context, 'Form deleted.');
      await _load();
    } catch (e) {
      if (mounted) _snack(context, mapError(e).message);
    }
  }

  // --- Tab 3: business landing page ----------------------------------------

  List<Widget> _businessTab(NoboColors c) {
    final _LandingPage? index = _indexPage;
    return <Widget>[
      NoboCard(
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Row(
              children: <Widget>[
                Icon(Icons.auto_awesome_rounded, size: 15, color: c.primary),
                const SizedBox(width: 6),
                Expanded(
                  child: Text(
                    'Business landing page',
                    style: NoboType.bodyStrong.copyWith(color: c.ink),
                  ),
                ),
              ],
            ),
            const SizedBox(height: 3),
            Text(
              'Served on your main domain instead of a plain catalogue feed.',
              style: NoboType.caption.copyWith(color: c.inkTertiary),
            ),
            const SizedBox(height: NoboSpace.md),
            Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      Text(
                        'Enable custom landing page',
                        style: NoboType.label.copyWith(color: c.ink),
                      ),
                      const SizedBox(height: 2),
                      Text(
                        'A lead-capturing page instead of the raw list of '
                        'listings.',
                        style: NoboType.caption.copyWith(
                          color: c.inkTertiary,
                          height: 1.4,
                        ),
                      ),
                    ],
                  ),
                ),
                const SizedBox(width: NoboSpace.sm),
                _Toggle(
                  value: _businessEnabled,
                  label: 'Enable custom landing page',
                  onChanged: _savingBusiness
                      ? null
                      : (bool value) =>
                            setState(() => _businessEnabled = value),
                ),
              ],
            ),
            if (_businessEnabled) ...<Widget>[
              const SizedBox(height: NoboSpace.md),
              NoboTextField(
                controller: _heroTitle,
                label: 'Hero headline',
                hint: 'e.g. Find your dream home with us',
                textCapitalization: TextCapitalization.sentences,
                enabled: !_savingBusiness,
              ),
              const SizedBox(height: NoboSpace.sm),
              NoboTextField(
                controller: _heroSubtitle,
                label: 'Hero subheadline',
                hint: 'The value you offer, the areas you serve, the hook…',
                maxLines: 3,
                textCapitalization: TextCapitalization.sentences,
                enabled: !_savingBusiness,
              ),
            ],
            const SizedBox(height: NoboSpace.md),
            Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      Text(
                        'Show inventory products',
                        style: NoboType.label.copyWith(color: c.ink),
                      ),
                      const SizedBox(height: 2),
                      Text(
                        'Listings with “show on landing page” switched on.',
                        style: NoboType.caption.copyWith(
                          color: c.inkTertiary,
                          height: 1.4,
                        ),
                      ),
                    ],
                  ),
                ),
                const SizedBox(width: NoboSpace.sm),
                _Toggle(
                  value: _showProducts,
                  label: 'Show inventory products',
                  onChanged: _savingBusiness
                      ? null
                      : (bool value) => setState(() => _showProducts = value),
                ),
              ],
            ),
            const SizedBox(height: NoboSpace.base),
            NoboButton(
              label: 'Save landing page settings',
              icon: Icons.check_rounded,
              expand: true,
              loading: _savingBusiness,
              onPressed: _savingBusiness
                  ? null
                  : () => unawaited(_saveBusiness()),
            ),
          ],
        ),
      ),
      const SizedBox(height: NoboSpace.md),
      if (index == null)
        NoboCard(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Row(
                children: <Widget>[
                  Icon(Icons.auto_awesome_rounded, size: 15, color: c.accent),
                  const SizedBox(width: 6),
                  Expanded(
                    child: Text(
                      'Generate the business homepage',
                      style: NoboType.bodyStrong.copyWith(color: c.ink),
                    ),
                  ),
                ],
              ),
              const SizedBox(height: 3),
              Text(
                'A premium homepage for your brand: mission, services, active '
                'listings and a lead form, at the root of your domain.',
                style: NoboType.caption.copyWith(
                  color: c.inkTertiary,
                  height: 1.4,
                ),
              ),
              const SizedBox(height: NoboSpace.md),
              NoboButton(
                label: 'Generate business homepage',
                icon: Icons.auto_awesome_rounded,
                expand: true,
                onPressed: () =>
                    unawaited(_openGenerator(pageType: 'business')),
              ),
            ],
          ),
        )
      else
        NoboCard(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Row(
                children: <Widget>[
                  Expanded(
                    child: Text(
                      'AI-generated homepage',
                      style: NoboType.bodyStrong.copyWith(color: c.ink),
                    ),
                  ),
                  const NoboPill(
                    label: 'Active',
                    tone: NoboPillTone.positive,
                    icon: Icons.check_circle_rounded,
                    dense: true,
                  ),
                ],
              ),
              const SizedBox(height: 3),
              Text(
                'Live at the root of your domain. Regenerating replaces the page '
                'it serves.',
                style: NoboType.caption.copyWith(
                  color: c.inkTertiary,
                  height: 1.4,
                ),
              ),
              const SizedBox(height: NoboSpace.md),
              Wrap(
                spacing: 6,
                runSpacing: 6,
                children: <Widget>[
                  NoboButton(
                    label: 'Open page',
                    icon: Icons.open_in_new_rounded,
                    size: NoboButtonSize.small,
                    variant: NoboButtonVariant.outline,
                    onPressed: () =>
                        unawaited(_launch(context, _pageUrl(index))),
                  ),
                  NoboButton(
                    label: 'Re-generate',
                    icon: Icons.refresh_rounded,
                    size: NoboButtonSize.small,
                    variant: NoboButtonVariant.tonal,
                    onPressed: () => unawaited(
                      _openGenerator(
                        pageType: 'business',
                        presetFormId: index.formId,
                      ),
                    ),
                  ),
                ],
              ),
            ],
          ),
        ),
      const SizedBox(height: NoboSpace.md),
      const _BrowserCard(
        title: 'Editing the homepage runs in the browser',
        message:
            'The web page edits the generated homepage in a live preview with a '
            'chat console. Both need a browser frame, so visual edits are made '
            'on the dashboard.',
        path: '/dashboard/pages',
      ),
    ];
  }

  Future<void> _saveBusiness() async {
    setState(() => _savingBusiness = true);
    try {
      await ref
          .read(workspaceRepositoryProvider)
          .saveBusinessLanding(
            enabled: _businessEnabled,
            heroTitle: _heroTitle.text,
            heroSubtitle: _heroSubtitle.text,
            showProducts: _showProducts,
          );
      if (!mounted) return;
      setState(() => _savingBusiness = false);
      _snack(context, 'Landing page settings saved.');
    } catch (e) {
      if (!mounted) return;
      setState(() => _savingBusiness = false);
      _snack(context, mapError(e).message);
    }
  }

  // --- Tab 4: multi-page website -------------------------------------------

  List<Widget> _websiteTab(NoboColors c) {
    final String siteUrl = _siteUrl();
    return <Widget>[
      NoboCard(
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            const Wrap(
              spacing: 6,
              runSpacing: 6,
              children: <Widget>[
                NoboPill(
                  label: 'Live & synced',
                  tone: NoboPillTone.positive,
                  icon: Icons.circle,
                  dense: true,
                ),
                NoboPill(
                  label: '15-page architecture',
                  tone: NoboPillTone.neutral,
                  dense: true,
                ),
              ],
            ),
            const SizedBox(height: NoboSpace.sm),
            Text(
              'Your business website',
              style: NoboType.headline.copyWith(color: c.ink),
            ),
            const SizedBox(height: 3),
            Text(
              'Deployed on onboarding and served from your own domain. It reads '
              'your catalogue directly, so a new listing appears without a '
              'redeploy.',
              style: NoboType.caption.copyWith(
                color: c.inkSecondary,
                height: 1.45,
              ),
            ),
            const SizedBox(height: NoboSpace.sm),
            Text(
              siteUrl,
              style: NoboType.caption.copyWith(color: c.inkTertiary),
              maxLines: 2,
              overflow: TextOverflow.ellipsis,
            ),
            const SizedBox(height: NoboSpace.md),
            Wrap(
              spacing: 6,
              runSpacing: 6,
              children: <Widget>[
                NoboButton(
                  label: 'Open site',
                  icon: Icons.open_in_new_rounded,
                  size: NoboButtonSize.small,
                  onPressed: () => unawaited(_launch(context, siteUrl)),
                ),
                NoboButton(
                  label: 'Copy link',
                  icon: Icons.copy_rounded,
                  size: NoboButtonSize.small,
                  variant: NoboButtonVariant.outline,
                  onPressed: () =>
                      unawaited(_copy(context, siteUrl, 'Website link copied.')),
                ),
                NoboButton(
                  label: 'Share',
                  icon: Icons.share_outlined,
                  size: NoboButtonSize.small,
                  variant: NoboButtonVariant.outline,
                  onPressed: () => unawaited(_shareSite(siteUrl)),
                ),
              ],
            ),
          ],
        ),
      ),
      const SizedBox(height: NoboSpace.md),
      for (final ({IconData icon, String title, String detail}) item
          in _websiteNotes) ...<Widget>[
        NoboCard(
          padding: const EdgeInsets.symmetric(
            horizontal: NoboSpace.md,
            vertical: NoboSpace.sm,
          ),
          child: Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Icon(item.icon, size: 15, color: c.primary),
              const SizedBox(width: NoboSpace.sm),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Text(
                      item.title,
                      style: NoboType.label.copyWith(color: c.ink),
                    ),
                    Text(
                      item.detail,
                      style: NoboType.caption.copyWith(
                        color: c.inkTertiary,
                        height: 1.4,
                      ),
                    ),
                  ],
                ),
              ),
            ],
          ),
        ),
        const SizedBox(height: 6),
      ],
      const NoboSectionHeader(
        title: 'What the site is serving',
        eyebrow: 'Live from your catalogue',
      ),
      _websiteDataCard(c),
      const SizedBox(height: NoboSpace.md),
      const _BrowserCard(
        title: 'The live preview is a browser frame',
        message:
            'The web page previews the site in an embedded frame at desktop and '
            'phone widths. An app cannot host that frame, so this lists exactly '
            'what the site is serving — “Open site” shows the real thing.',
        path: '/dashboard/pages',
      ),
    ];
  }

  Future<void> _shareSite(String siteUrl) async {
    await SharePlus.instance.share(
      ShareParams(
        text: 'Take a look at our listings and portfolio: $siteUrl',
      ),
    );
  }

  Widget _websiteDataCard(NoboColors c) {
    if (_loadingWebsite) {
      return const NoboCard(
        child: SizedBox(
          height: 110,
          child: NoboLoading(label: 'Reading your live website…'),
        ),
      );
    }
    if (_websiteError != null) {
      return NoboCard(
        child: NoboErrorState(
          error: _websiteError!,
          onRetry: () => unawaited(_loadWebsite()),
        ),
      );
    }
    final Map<String, dynamic>? data = _website;
    if (data == null) {
      return NoboCard(
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Text(
              'Not read yet',
              style: NoboType.bodyStrong.copyWith(color: c.ink),
            ),
            const SizedBox(height: 2),
            Text(
              'The website data is fetched when this tab opens.',
              style: NoboType.caption.copyWith(color: c.inkTertiary),
            ),
            const SizedBox(height: NoboSpace.sm),
            NoboButton(
              label: 'Read the live site',
              size: NoboButtonSize.small,
              variant: NoboButtonVariant.outline,
              onPressed: () => unawaited(_loadWebsite()),
            ),
          ],
        ),
      );
    }

    final Map<String, dynamic> site = jMap(data['site']);
    final Map<String, dynamic> brand = jMap(site['brand']);
    final Map<String, dynamic> contact = jMap(site['contact']);
    final List<Map<String, dynamic>> listings = jListMaps(data['properties']);

    return NoboCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Text(
            jStrOr(brand['name'], 'Your business'),
            style: NoboType.bodyStrong.copyWith(color: c.ink),
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
          ),
          const SizedBox(height: 3),
          Wrap(
            spacing: 5,
            runSpacing: 5,
            children: <Widget>[
              NoboPill(
                label: '${listings.length} listing'
                    '${listings.length == 1 ? '' : 's'} live',
                tone: NoboPillTone.brand,
                dense: true,
              ),
              if (jStr(contact['phoneDisplay']) != null)
                NoboPill(
                  label: jStrOr(contact['phoneDisplay'], ''),
                  tone: NoboPillTone.neutral,
                  icon: Icons.phone_outlined,
                  dense: true,
                ),
            ],
          ),
          if (listings.isEmpty) ...<Widget>[
            const SizedBox(height: NoboSpace.md),
            Text(
              'The site is up but has nothing to show: no listing is marked to '
              'appear on it, or every listing is archived or sold.',
              style: NoboType.caption.copyWith(
                color: c.inkSecondary,
                height: 1.45,
              ),
            ),
          ] else ...<Widget>[
            const SizedBox(height: NoboSpace.sm),
            for (final Map<String, dynamic> listing in listings.take(8)) ...[
              Divider(height: 9, color: c.hairline),
              Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: <Widget>[
                        Text(
                          jStrOr(listing['title'], 'Listing'),
                          style: NoboType.label.copyWith(color: c.ink),
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                        ),
                        Text(
                          jStrOr(listing['address'], 'No address on record'),
                          style: NoboType.caption.copyWith(
                            color: c.inkTertiary,
                          ),
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                        ),
                      ],
                    ),
                  ),
                  const SizedBox(width: NoboSpace.sm),
                  Text(
                    jStrOr(listing['displayPrice'], 'On request'),
                    style: NoboType.caption.copyWith(
                      color: c.inkSecondary,
                      fontWeight: FontWeight.w600,
                    ),
                    maxLines: 1,
                  ),
                ],
              ),
            ],
            if (listings.length > 8)
              Padding(
                padding: const EdgeInsets.only(top: 6),
                child: Text(
                  'and ${listings.length - 8} more on the site',
                  style: NoboType.caption.copyWith(color: c.inkTertiary),
                ),
              ),
          ],
        ],
      ),
    );
  }

  // --- The AI generator ----------------------------------------------------

  Future<void> _openGenerator({
    String pageType = 'standard',
    String? presetFormId,
  }) async {
    final ({String? jobId, String product})? result =
        await showNoboSheet<({String? jobId, String product})>(
          context: context,
          expand: true,
          builder: (BuildContext ctx) => _GeneratorSheet(
            pageType: pageType,
            presetFormId: presetFormId,
            presetName: pageType == 'business'
                ? ref.read(accountProvider).value?.businessName
                : null,
            forms: _forms,
          ),
        );
    if (result == null || !mounted) return;
    _snack(
      context,
      'Generating “${result.product}”. It appears in the list when it is done.',
    );
    await _load();
    final String? jobId = result.jobId;
    if (jobId != null && jobId.isNotEmpty) unawaited(_watchJob(jobId));
  }

  /// Polls the generation job the way the web page does: every three seconds
  /// against `campaign_jobs`, until it completes, fails, or two minutes pass.
  Future<void> _watchJob(String jobId) async {
    final int token = ++_jobToken;
    for (int attempt = 0; attempt < 40; attempt++) {
      await Future<void>.delayed(const Duration(seconds: 3));
      if (!mounted || token != _jobToken) return;
      try {
        final ({String status, String? message}) job = await ref
            .read(workspaceRepositoryProvider)
            .landingJobStatus(jobId);
        if (!mounted || token != _jobToken) return;
        if (job.status == 'completed') {
          await _load();
          if (mounted) {
            _snack(context, 'Landing page generated. Open it from the list.');
          }
          return;
        }
        if (job.status == 'failed') {
          _snack(context, job.message ?? 'The page could not be generated.');
          await _load();
          return;
        }
      } catch (e) {
        if (mounted) _snack(context, mapError(e).message);
        return;
      }
    }
    if (mounted) {
      _snack(
        context,
        'Still generating in the background — pull to refresh in a minute.',
      );
    }
  }
}

/// The three promises the website tab makes under its status card.
const List<({IconData icon, String title, String detail})> _websiteNotes =
    <({IconData icon, String title, String detail})>[
      (
        icon: Icons.sync_rounded,
        title: 'Dynamic inventory sync',
        detail:
            'Add or edit a listing and it is on the website immediately, with no '
            'redeploy.',
      ),
      (
        icon: Icons.check_circle_outline_rounded,
        title: 'Automatic unlisting',
        detail:
            'Marking a listing sold or archived takes it off the public site in '
            'real time.',
      ),
      (
        icon: Icons.alt_route_rounded,
        title: 'Direct CRM lead routing',
        detail:
            'Enquiries, valuation forms and viewing bookings land straight in '
            'your leads pipeline.',
      ),
    ];

// ---------------------------------------------------------------------------
// Landing pages — sheets
// ---------------------------------------------------------------------------

/// The live URL's last segment, renamable in place like the web page's inline
/// slug editor.
class _SlugSheet extends StatefulWidget {
  const _SlugSheet({required this.page});

  final _LandingPage page;

  @override
  State<_SlugSheet> createState() => _SlugSheetState();
}

class _SlugSheetState extends State<_SlugSheet> {
  late final TextEditingController _slug = TextEditingController(
    text: widget.page.slug,
  );

  @override
  void dispose() {
    _slug.dispose();
    super.dispose();
  }

  /// The web page's own sanitiser: lowercase, and anything that is not a letter,
  /// a digit or a dash becomes one.
  String get _clean =>
      _slug.text.trim().toLowerCase().replaceAll(RegExp(r'[^a-z0-9-]+'), '-');

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final bool valid = _clean.isNotEmpty;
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
              title: 'Page address',
              subtitle: widget.page.productName,
              onClose: () => Navigator.of(context).pop(),
            ),
            NoboTextField(
              controller: _slug,
              label: 'Slug',
              hint: 'e.g. luxury-villas-bangalore',
              onChanged: (String _) => setState(() {}),
              autofocus: true,
            ),
            const SizedBox(height: NoboSpace.sm),
            Text(
              valid ? '/$_clean' : 'A page address cannot be empty.',
              style: NoboType.caption.copyWith(
                color: valid ? c.inkSecondary : c.danger,
                height: 1.4,
              ),
            ),
            const SizedBox(height: NoboSpace.lg),
            NoboButton(
              label: 'Save address',
              icon: Icons.check_rounded,
              expand: true,
              onPressed: valid
                  ? () => Navigator.of(context).pop(_clean)
                  : null,
            ),
            const SizedBox(height: NoboSpace.sm),
            Text(
              'Changing this breaks any link already shared. The page itself is '
              'untouched.',
              style: NoboType.caption.copyWith(
                color: c.inkTertiary,
                height: 1.45,
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// The web page's "AI Landing Page & Website Studio" modal: industry, page
/// architecture, visual theme, the brief, and the form the page captures with.
class _GeneratorSheet extends ConsumerStatefulWidget {
  const _GeneratorSheet({
    required this.pageType,
    required this.forms,
    this.presetFormId,
    this.presetName,
  });

  final String pageType;
  final List<_QualForm> forms;
  final String? presetFormId;
  final String? presetName;

  @override
  ConsumerState<_GeneratorSheet> createState() => _GeneratorSheetState();
}

class _GeneratorSheetState extends ConsumerState<_GeneratorSheet> {
  final TextEditingController _product = TextEditingController();
  final TextEditingController _context = TextEditingController();
  final TextEditingController _instructions = TextEditingController();

  late String _pageType = widget.pageType;
  String _industry = 'general';
  String _theme = 'modern_slate';
  String _formId = '';
  String? _propertyId;

  List<NoboProject> _properties = const <NoboProject>[];
  bool _generating = false;
  String? _error;

  @override
  void initState() {
    super.initState();
    _formId = widget.presetFormId ?? '';
    final String? preset = widget.presetName?.trim();
    if (preset != null && preset.isNotEmpty) _product.text = preset;
    if (_pageType == 'business') _industry = 'real_estate';
    if (ref.read(demoModeProvider)) return;
    unawaited(_loadProperties());
  }

  @override
  void dispose() {
    _product.dispose();
    _context.dispose();
    _instructions.dispose();
    super.dispose();
  }

  /// The catalogue, offered as a starting point: picking a listing fills the
  /// name and the brief in, exactly as the web page's inventory select does.
  Future<void> _loadProperties() async {
    try {
      final List<NoboProject> properties = await ref
          .read(workspaceRepositoryProvider)
          .projects();
      if (!mounted) return;
      setState(() => _properties = properties);
    } catch (_) {
      // Optional: the brief can always be typed by hand.
    }
  }

  Future<void> _pickProperty() async {
    final String? choice = await _pickOption<String>(
      context: context,
      title: 'Start from a listing',
      subtitle: 'Fills the name and the brief in for you',
      selected: _propertyId ?? '',
      options: <({String value, String label, String? hint})>[
        (value: '', label: 'Start from scratch', hint: 'Type it in by hand'),
        for (final NoboProject project in _properties)
          (
            value: project.id,
            label: project.title,
            hint: project.address ?? project.priceLabel,
          ),
      ],
    );
    if (choice == null || !mounted) return;
    setState(() {
      _propertyId = choice.isEmpty ? null : choice;
      if (choice.isEmpty) return;
      for (final NoboProject project in _properties) {
        if (project.id != choice) continue;
        _product.text = project.title;
        final String? description = project.description;
        if (description != null && description.trim().isNotEmpty) {
          _context.text = description.trim();
        }
        return;
      }
    });
  }

  Future<void> _generate() async {
    final String product = _product.text.trim();
    if (_pageType != 'business' && product.isEmpty) {
      setState(() {
        _error = 'Name the product, project or service the page is for.';
      });
      return;
    }
    setState(() {
      _generating = true;
      _error = null;
    });
    try {
      final Map<String, dynamic> json = await ref
          .read(workspaceRepositoryProvider)
          .generateLandingPage(
            productName: product,
            context: _context.text,
            propertyId: _propertyId,
            customInstructions: _instructions.text,
            formId: _formId,
            pageType: _pageType,
            industry: _industry,
            designTheme: _theme,
          );
      if (!mounted) return;
      final Map<String, dynamic> page = jMap(json['page']);
      final String? name = jStr(page['product_name']);
      Navigator.of(context).pop((
        jobId: jStr(json['jobId']),
        product: name != null && name.isNotEmpty ? name : product,
      ));
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _generating = false;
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
              title: 'AI page studio',
              subtitle: 'High-converting pages for any niche',
              onClose: () => Navigator.of(context).pop(),
            ),
            const Wrap(
              spacing: 5,
              runSpacing: 5,
              children: <Widget>[
                NoboPill(
                  label: 'DeepSeek Flash',
                  tone: NoboPillTone.accent,
                  dense: true,
                ),
                NoboPill(
                  label: 'Astro ready',
                  tone: NoboPillTone.credit,
                  dense: true,
                ),
                NoboPill(
                  label: 'SEO & schema',
                  tone: NoboPillTone.positive,
                  dense: true,
                ),
              ],
            ),
            const SizedBox(height: NoboSpace.md),
            if (_error != null) ...<Widget>[
              NoboInlineError(message: _error!),
              const SizedBox(height: NoboSpace.md),
            ],
            _sectionLabel(c, '1. Industry or niche'),
            Wrap(
              spacing: 6,
              runSpacing: 6,
              children: <Widget>[
                for (final ({String id, String label, IconData icon}) industry
                    in _industries)
                  NoboButton(
                    label: industry.label,
                    icon: industry.icon,
                    size: NoboButtonSize.small,
                    variant: _industry == industry.id
                        ? NoboButtonVariant.primary
                        : NoboButtonVariant.outline,
                    onPressed: _generating
                        ? null
                        : () => setState(() => _industry = industry.id),
                  ),
              ],
            ),
            const SizedBox(height: NoboSpace.md),
            _sectionLabel(c, '2. Architecture & purpose'),
            NoboSegmented<String>(
              selected: _pageType,
              onChanged: _generating
                  ? ((String _) {})
                  : (String value) => setState(() {
                      _pageType = value;
                      if (value == 'business' && _product.text.isEmpty) {
                        final String? name = widget.presetName?.trim();
                        if (name != null && name.isNotEmpty) {
                          _product.text = name;
                        }
                      }
                    }),
              segments: const <({String value, String label})>[
                (value: 'standard', label: 'Landing'),
                (value: 'business', label: 'Website'),
                (value: 'survey', label: 'Survey'),
              ],
            ),
            const SizedBox(height: 6),
            Text(
              switch (_pageType) {
                'business' =>
                  'A full business website: services, brand story, showcase '
                      'grid and an enquiry flow.',
                'survey' =>
                  'An ultra-fast multi-step qualifier for inbound traffic, '
                      'built from the form you link below.',
                _ =>
                  'A high-converting landing page: hero call to action, dream '
                      'outcome, proof, FAQ and a capture form.',
              },
              style: NoboType.caption.copyWith(
                color: c.inkTertiary,
                height: 1.45,
              ),
            ),
            const SizedBox(height: NoboSpace.md),
            _sectionLabel(c, '3. Visual theme'),
            for (final ({String id, String label, String hint}) theme
                in _themes) ...<Widget>[
              Padding(
                padding: const EdgeInsets.only(bottom: 6),
                child: NoboCard(
                  padding: const EdgeInsets.symmetric(
                    horizontal: NoboSpace.md,
                    vertical: NoboSpace.sm,
                  ),
                  color: _theme == theme.id ? c.primaryWash : c.surface,
                  onTap: _generating
                      ? null
                      : () => setState(() => _theme = theme.id),
                  child: Row(
                    children: <Widget>[
                      Expanded(
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: <Widget>[
                            Text(
                              theme.label,
                              style: NoboType.label.copyWith(
                                color: _theme == theme.id ? c.primary : c.ink,
                                fontWeight: FontWeight.w700,
                              ),
                            ),
                            Text(
                              theme.hint,
                              style: NoboType.caption.copyWith(
                                color: c.inkTertiary,
                              ),
                            ),
                          ],
                        ),
                      ),
                      Icon(
                        _theme == theme.id
                            ? Icons.radio_button_checked_rounded
                            : Icons.radio_button_off_rounded,
                        size: 16,
                        color: _theme == theme.id ? c.primary : c.borderStrong,
                      ),
                    ],
                  ),
                ),
              ),
            ],
            if (_pageType != 'business' && _properties.isNotEmpty) ...<Widget>[
              const SizedBox(height: NoboSpace.sm),
              _SettingRow(
                label: 'Autofill from catalogue',
                value: _propertyLabel(),
                icon: Icons.inventory_2_outlined,
                onTap: _generating ? null : () => unawaited(_pickProperty()),
              ),
              const SizedBox(height: NoboSpace.sm),
            ],
            NoboTextField(
              controller: _product,
              label: _pageType == 'business'
                  ? 'Business or company name'
                  : 'Product, project or service',
              hint: 'e.g. Bioque Estates Luxury Residences',
              textCapitalization: TextCapitalization.words,
              enabled: !_generating,
            ),
            const SizedBox(height: NoboSpace.sm),
            NoboTextField(
              controller: _context,
              label: 'Core offer, benefits & proof',
              hint:
                  'What you sell, the price shape, the pain it solves, the '
                  'results you have.',
              maxLines: 3,
              textCapitalization: TextCapitalization.sentences,
              enabled: !_generating,
            ),
            const SizedBox(height: NoboSpace.sm),
            NoboTextField(
              controller: _instructions,
              label: 'Custom creative instructions',
              hint: 'e.g. emphasise limited availability, add a WhatsApp CTA',
              textCapitalization: TextCapitalization.sentences,
              enabled: !_generating,
            ),
            const SizedBox(height: NoboSpace.sm),
            _SettingRow(
              label: 'Lead capture form',
              value: _formLabel(),
              icon: Icons.assignment_outlined,
              onTap: _generating ? null : () => unawaited(_pickForm()),
            ),
            const SizedBox(height: NoboSpace.lg),
            NoboButton(
              label: 'Generate page',
              icon: Icons.auto_awesome_rounded,
              expand: true,
              loading: _generating,
              onPressed: _generating ? null : () => unawaited(_generate()),
            ),
            const SizedBox(height: NoboSpace.sm),
            Text(
              'Generation runs on the server and takes a minute or two. This '
              'screen keeps checking and tells you when the page is live.',
              style: NoboType.caption.copyWith(
                color: c.inkTertiary,
                height: 1.45,
              ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _sectionLabel(NoboColors c, String text) {
    return Padding(
      padding: const EdgeInsets.only(bottom: 6),
      child: Text(text, style: NoboType.label.copyWith(color: c.ink)),
    );
  }

  /// The picked listing's title, or the "start from scratch" label.
  String _propertyLabel() {
    final String? id = _propertyId;
    if (id == null || id.isEmpty) return 'Start from scratch';
    for (final NoboProject project in _properties) {
      if (project.id == id) return project.title;
    }
    return 'Selected listing';
  }

  /// The linked form's name, or the built-in form's fields.
  String _formLabel() {
    if (_formId.isEmpty) return 'Built-in form (name, WhatsApp, email)';
    for (final _QualForm form in widget.forms) {
      if (form.id == _formId) return form.name;
    }
    return 'Linked form';
  }

  Future<void> _pickForm() async {
    final String? choice = await _pickOption<String>(
      context: context,
      title: 'Lead capture form',
      subtitle: 'What the page asks a visitor for',
      selected: _formId,
      options: <({String value, String label, String? hint})>[
        (
          value: '',
          label: 'Built-in form',
          hint: 'Name, WhatsApp number, email',
        ),
        for (final _QualForm form in widget.forms)
          (
            value: form.id,
            label: form.name,
            hint: form.questions.isEmpty
                ? 'Base fields only'
                : '${form.questions.length} custom question'
                      '${form.questions.length == 1 ? '' : 's'}',
          ),
      ],
    );
    if (choice == null || !mounted) return;
    setState(() => _formId = choice);
  }
}

/// The web page's qualification form editor: a name, the three base fields, and
/// any number of custom questions — each either a short answer or a multiple
/// choice, optionally with options that disqualify the lead outright.
class _FormSheet extends ConsumerStatefulWidget {
  const _FormSheet({this.form});

  final _QualForm? form;

  @override
  ConsumerState<_FormSheet> createState() => _FormSheetState();
}

class _FormSheetState extends ConsumerState<_FormSheet> {
  late final TextEditingController _name = TextEditingController(
    text: widget.form?.name ?? '',
  );
  final TextEditingController _question = TextEditingController();
  final TextEditingController _options = TextEditingController();
  final TextEditingController _disqualify = TextEditingController();
  final TextEditingController _disqualifyMessage = TextEditingController();

  late List<_QualQuestion> _questions = List<_QualQuestion>.of(
    widget.form?.questions ?? const <_QualQuestion>[],
  );

  String _type = 'SHORT_ANSWER';
  int? _editing;
  bool _saving = false;
  String? _error;

  @override
  void dispose() {
    _name.dispose();
    _question.dispose();
    _options.dispose();
    _disqualify.dispose();
    _disqualifyMessage.dispose();
    super.dispose();
  }

  List<String> _split(String value) => value
      .split(',')
      .map((String part) => part.trim())
      .where((String part) => part.isNotEmpty)
      .toList(growable: false);

  void _resetDraft() {
    _question.clear();
    _options.clear();
    _disqualify.clear();
    _disqualifyMessage.clear();
    _type = 'SHORT_ANSWER';
    _editing = null;
  }

  void _addQuestion() {
    final String label = _question.text.trim();
    if (label.isEmpty) {
      setState(() => _error = 'Give the question a label first.');
      return;
    }
    final List<String> options = _type == 'MULTIPLE_CHOICE'
        ? _split(_options.text)
        : const <String>[];
    final List<String> disqualify = _type == 'MULTIPLE_CHOICE'
        ? _split(_disqualify.text)
        : const <String>[];
    final String? message = _disqualifyMessage.text.trim().isEmpty
        ? null
        : _disqualifyMessage.text.trim();

    final _QualQuestion question = _QualQuestion(
      label: label,
      type: _type,
      // The web page merges a disqualifying option into the option list when it
      // is not already there, so the option can never be unpickable.
      options: <String>[
        ...options,
        for (final String option in disqualify)
          if (!options
              .map((String o) => o.toLowerCase())
              .contains(option.toLowerCase()))
            option,
      ],
      disqualify: disqualify,
      disqualifyMessage: message,
    );

    setState(() {
      if (_editing != null) {
        _questions[_editing!] = question;
      } else {
        _questions = <_QualQuestion>[..._questions, question];
      }
      _resetDraft();
      _error = null;
    });
  }

  void _editQuestion(int index) {
    final _QualQuestion question = _questions[index];
    setState(() {
      _editing = index;
      _question.text = question.label;
      _type = question.type;
      _options.text = question.options.join(', ');
      _disqualify.text = question.disqualify.join(', ');
      _disqualifyMessage.text = question.disqualifyMessage ?? '';
    });
  }

  Future<void> _save() async {
    final String name = _name.text.trim();
    if (name.isEmpty) {
      setState(() {
        _error = 'Name the form — it is what you pick when linking a page.';
      });
      return;
    }
    setState(() {
      _saving = true;
      _error = null;
    });
    try {
      final String saved = await ref
          .read(workspaceRepositoryProvider)
          .saveQualificationForm(
            id: widget.form?.id,
            name: name,
            questions: _questions
                .map((_QualQuestion q) => q.toJson())
                .toList(growable: false),
          );
      if (!mounted) return;
      Navigator.of(context).pop(
        widget.form == null
            ? 'Form “$saved” created.'
            : 'Form “$saved” updated.',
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
    final bool choice = _type == 'MULTIPLE_CHOICE';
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
              title: widget.form == null ? 'Create form' : 'Edit form',
              subtitle: 'Name, WhatsApp and city are always asked.',
              onClose: () => Navigator.of(context).pop(),
            ),
            if (_error != null) ...<Widget>[
              NoboInlineError(message: _error!),
              const SizedBox(height: NoboSpace.md),
            ],
            NoboTextField(
              controller: _name,
              label: 'Form name',
              hint: 'e.g. Luxury lead form',
              textCapitalization: TextCapitalization.words,
              enabled: !_saving,
            ),
            const SizedBox(height: NoboSpace.lg),
            Text(
              'CUSTOM QUESTIONS (${_questions.length})',
              style: NoboType.micro.copyWith(color: c.inkTertiary),
            ),
            const SizedBox(height: 4),
            if (_questions.isEmpty)
              Text(
                'None yet. A form with no questions asks for the three base '
                'fields only.',
                style: NoboType.caption.copyWith(
                  color: c.inkTertiary,
                  height: 1.4,
                ),
              ),
            for (int i = 0; i < _questions.length; i++)
              Padding(
                padding: const EdgeInsets.only(bottom: 5),
                child: NoboCard(
                  padding: const EdgeInsets.fromLTRB(
                    NoboSpace.sm,
                    6,
                    NoboSpace.xs,
                    6,
                  ),
                  color: _editing == i ? c.primaryWash : c.surfaceSunken,
                  child: Row(
                    children: <Widget>[
                      Expanded(
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: <Widget>[
                            Text(
                              _questions[i].label,
                              style: NoboType.label.copyWith(color: c.ink),
                              maxLines: 2,
                              overflow: TextOverflow.ellipsis,
                            ),
                            Text(
                              _questions[i].isChoice
                                  ? 'Choice: ${_questions[i].options.join(', ')}'
                                  : 'Short answer',
                              style: NoboType.caption.copyWith(
                                color: c.inkTertiary,
                              ),
                              maxLines: 2,
                              overflow: TextOverflow.ellipsis,
                            ),
                          ],
                        ),
                      ),
                      NoboIconButton(
                        icon: Icons.edit_outlined,
                        size: 28,
                        tooltip: 'Edit question',
                        onPressed: () => _editQuestion(i),
                      ),
                      NoboIconButton(
                        icon: Icons.close_rounded,
                        size: 28,
                        tooltip: 'Remove question',
                        onPressed: () => setState(() {
                          _questions = <_QualQuestion>[..._questions]
                            ..removeAt(i);
                          if (_editing == i) _resetDraft();
                        }),
                      ),
                    ],
                  ),
                ),
              ),
            const SizedBox(height: NoboSpace.md),
            NoboCard(
              color: c.surfaceSunken,
              border: false,
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Text(
                    _editing == null ? 'Add a question' : 'Edit question',
                    style: NoboType.label.copyWith(color: c.ink),
                  ),
                  const SizedBox(height: NoboSpace.sm),
                  NoboTextField(
                    controller: _question,
                    hint: 'e.g. What is your budget?',
                    textCapitalization: TextCapitalization.sentences,
                    enabled: !_saving,
                  ),
                  const SizedBox(height: NoboSpace.sm),
                  NoboSegmented<String>(
                    selected: _type,
                    onChanged: (String value) => setState(() => _type = value),
                    segments: const <({String value, String label})>[
                      (value: 'SHORT_ANSWER', label: 'Short answer'),
                      (value: 'MULTIPLE_CHOICE', label: 'Multiple choice'),
                    ],
                  ),
                  if (choice) ...<Widget>[
                    const SizedBox(height: NoboSpace.sm),
                    NoboTextField(
                      controller: _options,
                      label: 'Options',
                      hint: 'Under 1 Cr, 1–2 Cr, Above 2 Cr',
                      enabled: !_saving,
                    ),
                    const SizedBox(height: NoboSpace.sm),
                    NoboTextField(
                      controller: _disqualify,
                      label: 'Disqualifying options',
                      hint: 'Any of these answers means "not a lead"',
                      enabled: !_saving,
                    ),
                    const SizedBox(height: NoboSpace.sm),
                    NoboTextField(
                      controller: _disqualifyMessage,
                      label: 'Disqualified message',
                      hint: 'Shown when they pick one of those',
                      maxLines: 2,
                      enabled: !_saving,
                    ),
                  ],
                  const SizedBox(height: NoboSpace.sm),
                  Row(
                    children: <Widget>[
                      if (_editing != null) ...<Widget>[
                        Expanded(
                          child: NoboButton(
                            label: 'Cancel',
                            size: NoboButtonSize.small,
                            variant: NoboButtonVariant.ghost,
                            onPressed: _saving
                                ? null
                                : () => setState(_resetDraft),
                          ),
                        ),
                        const SizedBox(width: 6),
                      ],
                      Expanded(
                        child: NoboButton(
                          label: _editing == null ? 'Add' : 'Update',
                          icon: Icons.add_rounded,
                          size: NoboButtonSize.small,
                          variant: NoboButtonVariant.tonal,
                          onPressed: _saving ? null : _addQuestion,
                        ),
                      ),
                    ],
                  ),
                ],
              ),
            ),
            const SizedBox(height: NoboSpace.lg),
            NoboButton(
              label: widget.form == null ? 'Create form' : 'Save form',
              icon: Icons.check_rounded,
              expand: true,
              loading: _saving,
              onPressed: _saving ? null : () => unawaited(_save()),
            ),
          ],
        ),
      ),
    );
  }
}

/// A single-choice picker sheet. Returns `null` when dismissed, and the chosen
/// `value` otherwise — `''` is a real choice (the page's default form, the
/// profile's default pixel), which is why dismissal cannot also be `''`.
Future<T?> _pickOption<T>({
  required BuildContext context,
  required String title,
  required List<({T value, String label, String? hint})> options,
  required T selected,
  String? subtitle,
}) {
  return showNoboSheet<T>(
    context: context,
    builder: (BuildContext sheetContext) {
      final NoboColors c = sheetContext.nobo;
      return SafeArea(
        top: false,
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: NoboSpace.gutter),
              child: NoboSheetHeader(
                title: title,
                subtitle: subtitle,
                onClose: () => Navigator.of(sheetContext).pop(),
              ),
            ),
            Flexible(
              child: ListView.builder(
                shrinkWrap: true,
                padding: const EdgeInsets.only(bottom: NoboSpace.base),
                itemCount: options.length,
                itemBuilder: (BuildContext itemContext, int index) {
                  final ({T value, String label, String? hint}) option =
                      options[index];
                  final bool isSelected = option.value == selected;
                  return InkWell(
                    onTap: () => Navigator.of(sheetContext).pop(option.value),
                    child: Padding(
                      padding: const EdgeInsets.symmetric(
                        horizontal: NoboSpace.gutter,
                        vertical: NoboSpace.sm,
                      ),
                      child: Row(
                        children: <Widget>[
                          Expanded(
                            child: Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: <Widget>[
                                Text(
                                  option.label,
                                  style: NoboType.body.copyWith(
                                    color: isSelected ? c.primary : c.ink,
                                    fontWeight: isSelected
                                        ? FontWeight.w600
                                        : FontWeight.w400,
                                  ),
                                ),
                                if (option.hint != null)
                                  Text(
                                    option.hint!,
                                    style: NoboType.caption.copyWith(
                                      color: c.inkTertiary,
                                    ),
                                    maxLines: 1,
                                    overflow: TextOverflow.ellipsis,
                                  ),
                              ],
                            ),
                          ),
                          if (isSelected)
                            Icon(
                              Icons.check_rounded,
                              size: 17,
                              color: c.primary,
                            ),
                        ],
                      ),
                    ),
                  );
                },
              ),
            ),
          ],
        ),
      );
    },
  );
}

// ---------------------------------------------------------------------------
// Models
// ---------------------------------------------------------------------------

/// One row of `landing_pages`, as the manager's list needs it.
@immutable
class _LandingPage {
  const _LandingPage({
    required this.id,
    required this.slug,
    required this.title,
    required this.productName,
    required this.formId,
    required this.pixelId,
    required this.booking,
    required this.isSurvey,
  });

  final String id;
  final String slug;
  final String title;
  final String productName;
  final String? formId;
  final String? pixelId;
  final bool booking;

  /// The web page's badge, derived from `data-page-type="survey"` inside the
  /// page's HTML — the app asks the same question in SQL instead of downloading
  /// the document.
  final bool isSurvey;

  factory _LandingPage.fromJson(Map<String, dynamic> json) {
    return _LandingPage(
      id: jStrOr(json['id']),
      slug: jStrOr(json['slug'], 'page'),
      title: jStrOr(json['title']),
      productName: jStrOr(json['product_name'], 'Untitled page'),
      formId: jStr(json['form_id']),
      pixelId: jStr(json['pixel_id']),
      booking: jBool(json['booking_enabled']),
      isSurvey: jBool(json['is_survey']),
    );
  }
}

/// One row of `qualification_forms`.
@immutable
class _QualForm {
  const _QualForm({
    required this.id,
    required this.name,
    required this.questions,
  });

  final String id;
  final String name;
  final List<_QualQuestion> questions;

  factory _QualForm.fromJson(Map<String, dynamic> json) {
    return _QualForm(
      id: jStrOr(json['id']),
      name: jStrOr(json['name'], 'Untitled form'),
      questions: jListMaps(
        json['custom_questions'],
      ).map(_QualQuestion.fromJson).toList(growable: false),
    );
  }
}

/// One entry of a form's `custom_questions` array.
@immutable
class _QualQuestion {
  const _QualQuestion({
    required this.label,
    required this.type,
    this.options = const <String>[],
    this.disqualify = const <String>[],
    this.disqualifyMessage,
  });

  final String label;

  /// `SHORT_ANSWER` or `MULTIPLE_CHOICE`, exactly as the web page stores it.
  final String type;
  final List<String> options;
  final List<String> disqualify;
  final String? disqualifyMessage;

  bool get isChoice => type == 'MULTIPLE_CHOICE';

  String get typeLabel => isChoice ? 'Choice' : 'Text';

  Map<String, dynamic> toJson() {
    return <String, dynamic>{
      'label': label,
      'type': type,
      if (options.isNotEmpty) 'options': options,
      if (disqualify.isNotEmpty) 'disqualify_options': disqualify,
      if (disqualifyMessage != null) 'disqualify_message': disqualifyMessage,
    };
  }

  factory _QualQuestion.fromJson(Map<String, dynamic> json) {
    return _QualQuestion(
      label: jStrOr(json['label'], 'Question'),
      type: jStrOr(json['type'], 'SHORT_ANSWER').toUpperCase(),
      options: jListStrs(json['options']),
      disqualify: jListStrs(json['disqualify_options']),
      disqualifyMessage: jStr(json['disqualify_message']),
    );
  }
}
