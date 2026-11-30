import 'package:flutter/material.dart';

import '../design/nobo_colors.dart';
import '../design/nobo_metrics.dart';
import '../design/nobo_type.dart';
import '../platform/nobo_platform.dart';

/// One destination, mirroring the web app's navigation exactly.
///
/// Labels, icons, order and role gates are taken from the PWA's
/// `components/BottomNav.tsx` so the native app uses the same vocabulary and the
/// same sequence the owner already knows.
///
/// [branchIndex] is what makes role filtering safe: the router keeps a fixed set
/// of branches, and a destination points at the branch it opens. Hiding a
/// destination therefore never renumbers the others, which is the bug that makes
/// role-filtered tab bars jump to the wrong screen.
class NoboDestination {
  const NoboDestination({
    required this.label,
    required this.route,
    required this.icon,
    required this.iconSelected,
    required this.branchIndex,
    this.badge,
    this.requiresDistribution = false,
  });

  final String label;
  final String route;
  final IconData icon;
  final IconData iconSelected;

  /// Index into the router's `StatefulShellBranch` list.
  final int branchIndex;

  /// Small uppercase badge drawn on the icon, as the web app does for Nobo AI.
  final String? badge;

  /// Only shown when the account has lead distribution switched on.
  final bool requiresDistribution;

  /// The web app hides every administrative tab from the staff role that works
  /// the leads. Their day is Analytics, Catalog, CRM, WhatsApp, Assets and their
  /// own Profile; the owner's business-level surfaces are not theirs to see.
  static const Set<String> _fieldAgentTabs = <String>{
    'Analytics',
    'Catalog',
    'CRM',
    'WhatsApp',
    'Assets',
    'Profile',
  };

  /// Mirrors the web app's `featureKeyMap`: a client account sees a tab only
  /// when that feature is listed for it.
  static const Map<String, String> _featureKeys = <String, String>{
    'Analytics': 'analytics',
    'Catalog': 'inventory',
    'Creation': 'creation',
    'Ads': 'ads',
    'CRM': 'crm',
    'WhatsApp': 'whatsapp',
  };

  /// Visibility for a given account, using the same three rules the web app
  /// applies: role, distribution switch, then per-client feature list.
  bool visibleFor({required String? role, required bool distributionEnabled, required List<String> clientFeatures, required String? featureOwnerRole}) {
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

/// The web app's eleven destinations, in the web app's order.
///
/// Taken from `components/BottomNav.tsx`, including the two tabs the native app
/// was missing (CEO and Distribute) and excluding the two the web app no longer
/// advertises (GBP Suite and GBP Audit — their screens still exist, they are
/// simply not in the bar).
///
/// Nothing is reordered and nothing is merged. The mobile bar scrolls
/// horizontally exactly as the web app's does.
const List<NoboDestination> noboDestinations = <NoboDestination>[
  NoboDestination(
    label: 'Analytics',
    route: '/analytics',
    icon: Icons.bar_chart_outlined,
    iconSelected: Icons.bar_chart_rounded,
    branchIndex: 0,
  ),
  NoboDestination(
    label: 'Nobo AI',
    route: '/nobogent',
    icon: Icons.smart_toy_outlined,
    iconSelected: Icons.smart_toy_rounded,
    branchIndex: 1,
    // The web app marks the agent as alpha, because it is the newest and least
    // settled surface and the owner should see that at a glance.
    badge: 'Alpha',
  ),
  NoboDestination(
    label: 'CEO',
    route: '/ceo',
    icon: Icons.workspace_premium_outlined,
    iconSelected: Icons.workspace_premium_rounded,
    branchIndex: 2,
  ),
  NoboDestination(
    label: 'Catalog',
    route: '/catalog',
    icon: Icons.grid_view_outlined,
    iconSelected: Icons.grid_view_rounded,
    branchIndex: 3,
  ),
  NoboDestination(
    label: 'Creation',
    route: '/creation',
    icon: Icons.auto_awesome_outlined,
    iconSelected: Icons.auto_awesome,
    branchIndex: 4,
  ),
  NoboDestination(
    label: 'Ads',
    route: '/ads',
    icon: Icons.bolt_outlined,
    iconSelected: Icons.bolt_rounded,
    branchIndex: 5,
  ),
  NoboDestination(
    label: 'CRM',
    route: '/crm',
    icon: Icons.people_outline_rounded,
    iconSelected: Icons.people_rounded,
    branchIndex: 6,
  ),
  NoboDestination(
    label: 'WhatsApp',
    route: '/whatsapp',
    icon: Icons.chat_bubble_outline_rounded,
    iconSelected: Icons.chat_bubble_rounded,
    branchIndex: 7,
  ),
  NoboDestination(
    label: 'Distribute',
    route: '/distribute',
    icon: Icons.share_outlined,
    iconSelected: Icons.share_rounded,
    branchIndex: 8,
    requiresDistribution: true,
  ),
  NoboDestination(
    label: 'Assets',
    route: '/assets',
    icon: Icons.grid_on_outlined,
    iconSelected: Icons.grid_on_rounded,
    branchIndex: 9,
  ),
  NoboDestination(
    label: 'Profile',
    route: '/profile',
    icon: Icons.person_outline_rounded,
    iconSelected: Icons.person_rounded,
    branchIndex: 10,
  ),
];

/// The web app's bottom navigation, reproduced.
///
/// Unlike the web version this keeps the **active** destination scrolled into
/// view, because on a phone the act of "not seeing which tab I'm on" was the
/// single most confusing part of the mobile web app.
///
/// Platform behaviour differs, appearance does not: Android items ripple,
/// iOS items use the tap-dip the platform expects.
class NoboBottomNav extends StatefulWidget {
  const NoboBottomNav({
    required this.destinations,
    required this.selectedBranchIndex,
    required this.onBranchSelected,
    super.key,
  });

  /// The destinations this account may see, already filtered by role.
  final List<NoboDestination> destinations;

  /// Which of the router's branches is active, or null when the active screen is
  /// not reachable from the bar (a deep link into a hidden tab).
  final int? selectedBranchIndex;

  final ValueChanged<int> onBranchSelected;

  @override
  State<NoboBottomNav> createState() => _NoboBottomNavState();
}

class _NoboBottomNavState extends State<NoboBottomNav> {
  final ScrollController _controller = ScrollController();

  int get _selectedVisibleIndex => widget.selectedBranchIndex == null
      ? -1
      : widget.destinations.indexWhere(
          (NoboDestination d) => d.branchIndex == widget.selectedBranchIndex,
        );

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) => _revealActive());
  }

  @override
  void didUpdateWidget(NoboBottomNav old) {
    super.didUpdateWidget(old);
    if (old.selectedBranchIndex != widget.selectedBranchIndex) _revealActive();
  }

  void _revealActive() {
    if (!_controller.hasClients) return;
    final int index = _selectedVisibleIndex;
    if (index < 0) return;
    const double itemWidth = 78;
    final double target = (index * itemWidth) - (itemWidth * 1.6);
    final double clamped = target.clamp(
      0.0,
      _controller.position.maxScrollExtent,
    );
    _controller.animateTo(
      clamped,
      duration: NoboMotion.medium,
      curve: NoboMotion.standard,
    );
  }

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final int selected = _selectedVisibleIndex;
    return DecoratedBox(
      decoration: BoxDecoration(
        color: c.surface.withValues(alpha: 0.97),
        border: Border(top: BorderSide(color: c.border)),
      ),
      child: SafeArea(
        top: false,
        child: SizedBox(
          height: 60,
          child: ListView.builder(
            controller: _controller,
            scrollDirection: Axis.horizontal,
            physics: const BouncingScrollPhysics(),
            padding: const EdgeInsets.symmetric(horizontal: NoboSpace.sm),
            itemCount: widget.destinations.length,
            itemBuilder: (BuildContext context, int i) {
              final NoboDestination destination = widget.destinations[i];
              return _NavItem(
                destination: destination,
                selected: i == selected,
                onTap: () => widget.onBranchSelected(destination.branchIndex),
              );
            },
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
        NoboSpace.md,
        NoboSpace.gutter,
        NoboSpace.base,
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          if (eyebrow != null) ...<Widget>[
            Container(
              padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
              decoration: BoxDecoration(
                color: c.primaryWash,
                borderRadius: NoboRadius.rPill,
              ),
              child: Text(
                eyebrow!.toUpperCase(),
                style: NoboType.micro.copyWith(
                  color: c.primary,
                  fontSize: 10,
                  letterSpacing: 0.6,
                ),
              ),
            ),
            const SizedBox(height: NoboSpace.md),
          ],
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              if (leading != null) ...<Widget>[
                leading!,
                const SizedBox(width: NoboSpace.md),
              ],
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Text(
                      title,
                      style: NoboType.headline.copyWith(
                        color: c.ink,
                        fontSize: ios ? 30 : 28,
                        fontWeight: FontWeight.w700,
                        height: 1.15,
                        letterSpacing: -0.5,
                      ),
                    ),
                    if (subtitle != null) ...<Widget>[
                      const SizedBox(height: 5),
                      Text(
                        subtitle!,
                        style: NoboType.body.copyWith(
                          color: c.inkSecondary,
                          fontSize: 14,
                          height: 1.35,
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
