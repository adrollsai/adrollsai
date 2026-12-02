import 'package:flutter/material.dart';

import '../design/nobo_colors.dart';
import '../design/nobo_metrics.dart';
import '../design/nobo_type.dart';
import '../platform/nobo_platform.dart';

/// One destination.
///
/// The web app runs eleven tabs in a horizontally-scrolling bar. That works with
/// a mouse and a 1440px window; on a 360px phone it means the bar is a scroll
/// strip where the current section is usually off-screen, and two of the eleven
/// are admin surfaces an owner opens once a week. So the phone bar is five
/// fixed destinations — Home, Catalogue, NOBO AI, CRM, Account — and everything
/// else lives behind Account, which opens a right-hand drawer.
///
/// [branchIndex] is what makes this safe: the router keeps a fixed set of
/// branches, and a destination points at the branch it opens. Moving a
/// destination into the drawer therefore never renumbers the others, which is
/// the bug that makes role-filtered tab bars jump to the wrong screen. `-1` means
/// "not a branch" — the destination is a drawer action rather than a route.
class NoboDestination {
  const NoboDestination({
    required this.label,
    required this.icon,
    required this.iconSelected,
    this.route = '',
    this.branchIndex = -1,
    this.badge,
    this.requiresDistribution = false,
    this.opensAccountDrawer = false,
    this.emphasised = false,
    this.description,
  });

  final String label;
  final IconData icon;
  final IconData iconSelected;

  /// The web path this mirrors. Empty for the Account action.
  final String route;

  /// Index into the router's `StatefulShellBranch` list, or `-1`.
  final int branchIndex;

  /// Small uppercase badge drawn on the icon, as the web app does for Nobo AI.
  final String? badge;

  /// Only shown when the account has lead distribution switched on.
  final bool requiresDistribution;

  /// True for the Account item: it opens the drawer instead of navigating.
  final bool opensAccountDrawer;

  /// Rendered as the bar's raised centre action rather than a plain tab.
  final bool emphasised;

  /// One line of helper text, used in the drawer where there is room for it.
  final String? description;

  /// The web app hides every administrative tab from the staff role that works
  /// the leads. Their day is Home, Catalogue, CRM, WhatsApp, Assets and their own
  /// Account; the owner's business-level surfaces are not theirs to see.
  static const Set<String> _fieldAgentTabs = <String>{
    'Home',
    'Catalogue',
    'CRM',
    'WhatsApp',
    'Assets',
    'Account',
  };

  /// Mirrors the web app's `featureKeyMap`: a client account sees a tab only
  /// when that feature is listed for it.
  static const Map<String, String> _featureKeys = <String, String>{
    'Home': 'analytics',
    'Catalogue': 'inventory',
    'Creation': 'creation',
    'Ads': 'ads',
    'CRM': 'crm',
    'WhatsApp': 'whatsapp',
  };

  /// Visibility for a given account, using the same three rules the web app
  /// applies: role, distribution switch, then per-client feature list.
  bool visibleFor({
    required String? role,
    required bool distributionEnabled,
    required List<String> clientFeatures,
    required String? featureOwnerRole,
  }) {
    if (requiresDistribution && !distributionEnabled) return false;

    final String r = (role ?? '').toLowerCase();

    if (r == 'agent' || r == 'team_member') {
      return _fieldAgentTabs.contains(label);
    }

    if (r == 'client' && clientFeatures.isNotEmpty) {
      final String? key = _featureKeys[label];
      if (key != null && !clientFeatures.contains(key)) return false;
    }

    // The web app additionally requires an agency/super-admin role for the
    // distribution surface, because it hands leads between accounts.
    if (requiresDistribution &&
        featureOwnerRole != 'super_admin' &&
        featureOwnerRole != 'agency') {
      return false;
    }

    return true;
  }
}

/// The five fixed destinations in the phone bar, in this order.
///
/// NOBO AI sits in the middle deliberately: it is the product, and the one
/// surface worth a thumb-reachable, visually raised position rather than a slot
/// in a list of equals.
const List<NoboDestination> noboDestinations = <NoboDestination>[
  NoboDestination(
    label: 'Home',
    route: '/analytics',
    icon: Icons.home_outlined,
    iconSelected: Icons.home_rounded,
    branchIndex: 0,
  ),
  NoboDestination(
    label: 'Catalogue',
    route: '/catalog',
    icon: Icons.grid_view_outlined,
    iconSelected: Icons.grid_view_rounded,
    branchIndex: 3,
  ),
  NoboDestination(
    label: 'NOBO AI',
    route: '/nobogent',
    icon: Icons.smart_toy_outlined,
    iconSelected: Icons.smart_toy_rounded,
    branchIndex: 1,
    emphasised: true,
    // The web app marks the agent as alpha: it is the newest and least settled
    // surface, and the owner should see that at a glance.
    badge: 'Alpha',
  ),
  NoboDestination(
    label: 'CRM',
    route: '/crm',
    icon: Icons.people_outline_rounded,
    iconSelected: Icons.people_rounded,
    branchIndex: 6,
  ),
  NoboDestination(
    label: 'Account',
    icon: Icons.account_circle_outlined,
    iconSelected: Icons.account_circle_rounded,
    opensAccountDrawer: true,
  ),
];

/// Everything that moved into the Account drawer, in a working order rather than
/// the web app's bar order: the surfaces an owner uses weekly first, the
/// administration after.
const List<NoboDestination> accountDrawerDestinations = <NoboDestination>[
  NoboDestination(
    label: 'CEO',
    route: '/ceo',
    icon: Icons.workspace_premium_outlined,
    iconSelected: Icons.workspace_premium_rounded,
    branchIndex: 2,
    description: 'The business view: spend, results, what needs you',
  ),
  NoboDestination(
    label: 'Creation',
    route: '/creation',
    icon: Icons.auto_awesome_outlined,
    iconSelected: Icons.auto_awesome,
    branchIndex: 4,
    description: 'Images, videos and reels from a brief',
  ),
  NoboDestination(
    label: 'Ads',
    route: '/ads',
    icon: Icons.bolt_outlined,
    iconSelected: Icons.bolt_rounded,
    branchIndex: 5,
    description: 'Meta campaigns, budgets and the AI launchpad',
  ),
  NoboDestination(
    label: 'WhatsApp',
    route: '/whatsapp',
    icon: Icons.chat_bubble_outline_rounded,
    iconSelected: Icons.chat_bubble_rounded,
    branchIndex: 7,
    description: 'Conversations, broadcasts and automations',
  ),
  NoboDestination(
    label: 'Distribute',
    route: '/distribute',
    icon: Icons.share_outlined,
    iconSelected: Icons.share_rounded,
    branchIndex: 8,
    requiresDistribution: true,
    description: 'Hand leads between agents and accounts',
  ),
  NoboDestination(
    label: 'Assets',
    route: '/assets',
    icon: Icons.grid_on_outlined,
    iconSelected: Icons.grid_on_rounded,
    branchIndex: 9,
    description: 'Everything produced, and where it was used',
  ),
  NoboDestination(
    label: 'Profile & settings',
    route: '/profile',
    icon: Icons.person_outline_rounded,
    iconSelected: Icons.person_rounded,
    branchIndex: 10,
    description: 'Your account, team, billing and every setting',
  ),
];


/// The phone's bottom navigation: five fixed destinations, nothing to scroll.
///
/// The web app's eleven-tab scrolling bar was the wrong shape for a phone — the
/// section you were in was usually outside the visible strip. Five items fit a
/// 360px screen exactly (72px each), so every destination is always reachable
/// and the current one is never ambiguous.
///
/// NOBO AI is rendered as a raised gradient button in the centre slot. That is a
/// deliberate hierarchy choice, not decoration: it is the surface the product
/// exists for, it is the one an owner opens most often, and it is the one that is
/// still alpha — three reasons it should not look like a fourth peer of CRM.
///
/// Platform behaviour differs, appearance does not: Android items ripple, iOS
/// items use the tap-dip the platform expects.
class NoboBottomNav extends StatelessWidget {
  const NoboBottomNav({
    required this.destinations,
    required this.selectedBranchIndex,
    required this.onBranchSelected,
    required this.onAccountTap,
    required this.accountOpen,
    super.key,
  });

  /// The destinations this account may see, already filtered by role.
  final List<NoboDestination> destinations;

  /// Which branch is active, or null when the active screen is not one of the
  /// five — every drawer destination reports null, and the bar then marks
  /// Account as the active group instead of showing nothing selected.
  final int? selectedBranchIndex;

  final ValueChanged<int> onBranchSelected;

  /// Invoked by the Account item, which opens the drawer instead of routing.
  final VoidCallback onAccountTap;

  /// Whether the Account drawer is open right now, so the item reads as active.
  final bool accountOpen;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final bool onDrawerRoute = selectedBranchIndex == null;

    return DecoratedBox(
      decoration: BoxDecoration(
        color: c.surface,
        border: Border(top: BorderSide(color: c.border)),
      ),
      child: SafeArea(
        top: false,
        child: SizedBox(
          height: 62,
          child: Row(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: <Widget>[
              for (final NoboDestination d in destinations)
                Expanded(
                  child: d.opensAccountDrawer
                      ? _AccountItem(
                          destination: d,
                          selected: onDrawerRoute || accountOpen,
                          onTap: onAccountTap,
                        )
                      : d.emphasised
                      ? _AiItem(
                          destination: d,
                          selected: d.branchIndex == selectedBranchIndex,
                          onTap: () => onBranchSelected(d.branchIndex),
                        )
                      : _NavItem(
                          destination: d,
                          selected: d.branchIndex == selectedBranchIndex,
                          onTap: () => onBranchSelected(d.branchIndex),
                        ),
                ),
            ],
          ),
        ),
      ),
    );
  }
}

/// The centre NOBO AI slot: a raised gradient disc, with the label beneath.
///
/// The disc is the agent's own brand — the violet→pink gradient the orb and the
/// "Get started" button already use — so the most important destination in the
/// app is recognisable without reading its label.
class _AiItem extends StatefulWidget {
  const _AiItem({
    required this.destination,
    required this.selected,
    required this.onTap,
  });

  final NoboDestination destination;
  final bool selected;
  final VoidCallback onTap;

  @override
  State<_AiItem> createState() => _AiItemState();
}

class _AiItemState extends State<_AiItem> {
  bool _down = false;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final NoboDestination d = widget.destination;

    final Widget content = Column(
      mainAxisAlignment: MainAxisAlignment.center,
      children: <Widget>[
        Container(
          width: 40,
          height: 40,
          decoration: BoxDecoration(
            shape: BoxShape.circle,
            gradient: const LinearGradient(
              begin: Alignment.topLeft,
              end: Alignment.bottomRight,
              colors: <Color>[
                Color(0xFF7C3AED),
                Color(0xFFA855F7),
                Color(0xFFEC4899),
              ],
              stops: <double>[0, 0.48, 1],
            ),
            boxShadow: <BoxShadow>[
              BoxShadow(
                color: const Color(0xFF7C3AED).withValues(
                  alpha: widget.selected ? 0.42 : 0.26,
                ),
                blurRadius: widget.selected ? 16 : 10,
                offset: const Offset(0, 4),
              ),
            ],
          ),
          child: Icon(
            widget.selected ? d.iconSelected : d.icon,
            size: 21,
            color: Colors.white,
          ),
        ),
        const SizedBox(height: 2),
        Text(
          d.label,
          style: NoboType.caption.copyWith(
            fontSize: 9.5,
            height: 1.05,
            fontWeight: widget.selected ? FontWeight.w700 : FontWeight.w600,
            color: widget.selected ? c.accent : c.inkSecondary,
          ),
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
        ),
      ],
    );

    return Semantics(
      button: true,
      selected: widget.selected,
      label: d.label,
      child: GestureDetector(
        onTapDown: (_) => setState(() => _down = true),
        onTapUp: (_) => setState(() => _down = false),
        onTapCancel: () => setState(() => _down = false),
        onTap: widget.onTap,
        behavior: HitTestBehavior.opaque,
        child: AnimatedScale(
          scale: _down ? 0.94 : 1,
          duration: NoboMotion.instant,
          curve: NoboMotion.standard,
          child: content,
        ),
      ),
    );
  }
}

/// The Account slot. Reads as active whenever the drawer is open *or* the current
/// screen is one of the destinations that live inside it — otherwise every screen
/// behind the drawer would show no selection at all.
class _AccountItem extends StatelessWidget {
  const _AccountItem({
    required this.destination,
    required this.selected,
    required this.onTap,
  });

  final NoboDestination destination;
  final bool selected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final NoboDestination d = destination;

    final Widget inner = Container(
      padding: const EdgeInsets.symmetric(vertical: 5),
      decoration: BoxDecoration(
        color: selected ? c.primaryWash : Colors.transparent,
        borderRadius: NoboRadius.rMd,
      ),
      child: Column(
        mainAxisAlignment: MainAxisAlignment.center,
        children: <Widget>[
          Icon(
            selected ? d.iconSelected : d.icon,
            size: 21,
            color: selected ? c.primary : c.inkTertiary,
          ),
          const SizedBox(height: 3),
          Text(
            d.label,
            style: NoboType.caption.copyWith(
              fontSize: 9.5,
              height: 1.1,
              fontWeight: selected ? FontWeight.w700 : FontWeight.w500,
              color: selected ? c.primary : c.inkTertiary,
            ),
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
          ),
        ],
      ),
    );

    return Semantics(
      button: true,
      selected: selected,
      label: 'Account menu',
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 4),
        child: Material(
          color: Colors.transparent,
          borderRadius: NoboRadius.rMd,
          clipBehavior: Clip.antiAlias,
          child: InkWell(
            onTap: onTap,
            borderRadius: NoboRadius.rMd,
            splashFactory: NoboPlatform.isAndroid
                ? InkSparkle.splashFactory
                : NoSplash.splashFactory,
            child: inner,
          ),
        ),
      ),
    );
  }
}

class _NavItem extends StatefulWidget {
  const _NavItem({
    required this.destination,
    required this.selected,
    required this.onTap,
  });

  final NoboDestination destination;
  final bool selected;
  final VoidCallback onTap;

  @override
  State<_NavItem> createState() => _NavItemState();
}

class _NavItemState extends State<_NavItem> {
  bool _down = false;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final Color tint = widget.selected ? c.primary : c.inkTertiary;

    final Widget inner = Container(
      width: 70,
      padding: const EdgeInsets.symmetric(vertical: 5),
      decoration: BoxDecoration(
        // The web app marks the active tab with a light blue rounded block.
        color: widget.selected ? c.primaryWash : Colors.transparent,
        borderRadius: NoboRadius.rMd,
      ),
      child: Column(
        mainAxisAlignment: MainAxisAlignment.center,
        children: <Widget>[
          Stack(
            clipBehavior: Clip.none,
            children: <Widget>[
              Icon(
                widget.selected
                    ? widget.destination.iconSelected
                    : widget.destination.icon,
                size: 21,
                color: tint,
              ),
              if (widget.destination.badge != null)
                Positioned(
                  top: -5,
                  right: -13,
                  child: Container(
                    padding: const EdgeInsets.symmetric(
                      horizontal: 3,
                      vertical: 1,
                    ),
                    decoration: const BoxDecoration(
                      color: NoboBrand.amber500,
                      borderRadius: NoboRadius.rPill,
                    ),
                    child: Text(
                      widget.destination.badge!.toUpperCase(),
                      style: NoboType.micro.copyWith(
                        fontSize: 6.5,
                        height: 1.15,
                        letterSpacing: 0.3,
                        fontWeight: FontWeight.w700,
                        color: NoboBrand.slate950,
                      ),
                    ),
                  ),
                ),
            ],
          ),
          const SizedBox(height: 3),
          Text(
            widget.destination.label,
            style: NoboType.caption.copyWith(
              fontSize: 10,
              height: 1.1,
              fontWeight: widget.selected ? FontWeight.w700 : FontWeight.w500,
              color: tint,
            ),
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
          ),
        ],
      ),
    );

    final Widget tappable = NoboPlatform.isAndroid
        ? Material(
            color: Colors.transparent,
            borderRadius: NoboRadius.rMd,
            clipBehavior: Clip.antiAlias,
            child: InkWell(
              onTap: widget.onTap,
              borderRadius: NoboRadius.rMd,
              splashFactory: InkSparkle.splashFactory,
              child: inner,
            ),
          )
        : GestureDetector(
            onTapDown: (_) => setState(() => _down = true),
            onTapUp: (_) => setState(() => _down = false),
            onTapCancel: () => setState(() => _down = false),
            onTap: widget.onTap,
            behavior: HitTestBehavior.opaque,
            child: AnimatedOpacity(
              opacity: _down ? 0.55 : 1,
              duration: NoboMotion.instant,
              child: inner,
            ),
          );

    return Semantics(
      button: true,
      selected: widget.selected,
      label: widget.destination.label,
      child: tappable,
    );
  }
}

/// The page header the web app uses on every dashboard screen: a large bold
/// title, an optional grey subtitle, and trailing circular actions.
class NoboPageHeader extends StatelessWidget {
  const NoboPageHeader({
    required this.title,
    this.subtitle,
    this.actions = const <Widget>[],
    this.eyebrow,
    this.leading,
    super.key,
  });

  final String title;
  final String? subtitle;
  final List<Widget> actions;

  /// Small light-blue uppercase label above the title, as on Analytics.
  final String? eyebrow;
  final Widget? leading;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final bool ios = NoboPlatform.isIOS;

    return Padding(
      padding: const EdgeInsets.fromLTRB(
        NoboSpace.gutter,
        NoboSpace.sm,
        NoboSpace.gutter,
        NoboSpace.md,
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          if (eyebrow != null) ...<Widget>[
            Container(
              padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 2),
              decoration: BoxDecoration(
                color: c.primaryWash,
                borderRadius: NoboRadius.rPill,
              ),
              child: Text(
                eyebrow!.toUpperCase(),
                style: NoboType.micro.copyWith(
                  color: c.primary,
                  fontSize: 9.5,
                  letterSpacing: 0.5,
                ),
              ),
            ),
            const SizedBox(height: NoboSpace.sm),
          ],
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              if (leading != null) ...<Widget>[
                leading!,
                const SizedBox(width: NoboSpace.sm),
              ],
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Text(
                      title,
                      style: NoboType.title.copyWith(
                        color: c.ink,
                        fontSize: ios ? 22 : 21,
                        fontWeight: FontWeight.w700,
                        height: 1.18,
                        letterSpacing: -0.42,
                      ),
                    ),
                    if (subtitle != null) ...<Widget>[
                      const SizedBox(height: 2),
                      Text(
                        subtitle!,
                        style: NoboType.caption.copyWith(
                          color: c.inkSecondary,
                          fontSize: 11.5,
                          height: 1.4,
                        ),
                      ),
                    ],
                  ],
                ),
              ),
              if (actions.isNotEmpty) ...<Widget>[
                const SizedBox(width: NoboSpace.sm),
                Column(
                  children: <Widget>[
                    for (int i = 0; i < actions.length; i++) ...<Widget>[
                      if (i > 0) const SizedBox(height: NoboSpace.sm),
                      actions[i],
                    ],
                  ],
                ),
              ],
            ],
          ),
        ],
      ),
    );
  }
}

/// The circular icon button the web app places in page headers (refresh).
class NoboCircleAction extends StatelessWidget {
  const NoboCircleAction({
    required this.icon,
    required this.onTap,
    this.tooltip,
    this.size = 40,
    super.key,
  });

  final IconData icon;
  final VoidCallback? onTap;
  final String? tooltip;
  final double size;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final Widget button = Container(
      width: size,
      height: size,
      decoration: BoxDecoration(
        color: c.surface,
        shape: BoxShape.circle,
        border: Border.all(color: c.border),
        boxShadow: NoboElevation.low,
      ),
      child: Icon(icon, size: size * 0.45, color: c.inkSecondary),
    );

    final Widget tappable = NoboPlatform.isAndroid
        ? Material(
            color: Colors.transparent,
            shape: const CircleBorder(),
            clipBehavior: Clip.antiAlias,
            child: InkWell(
              onTap: onTap,
              customBorder: const CircleBorder(),
              child: button,
            ),
          )
        : GestureDetector(
            onTap: onTap,
            behavior: HitTestBehavior.opaque,
            child: button,
          );

    final Widget sized = SizedBox(width: size, height: size, child: tappable);
    return tooltip == null ? sized : Tooltip(message: tooltip!, child: sized);
  }
}
