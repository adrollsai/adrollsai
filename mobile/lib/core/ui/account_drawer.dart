import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../app/router.dart';
import '../../core/providers.dart';
import '../../data/models/profile.dart';
import '../design/nobo_colors.dart';
import '../design/nobo_metrics.dart';
import '../design/nobo_type.dart';
import 'controls.dart';
import 'navigation.dart';

/// The Account drawer: everything that is not one of the five bottom-bar
/// destinations.
///
/// ## Why a right-hand drawer rather than more tabs
///
/// The web app runs eleven tabs in a horizontal bar. On a 1440px window that is
/// fine. On a 360px phone it means half of them are always off-screen, and two of
/// the eleven (Accounts, Pages) are administration an owner opens maybe weekly.
/// Making the phone bar five destinations and putting the rest here buys three
/// things:
///
///  * the five that matter are always visible and thumb-reachable;
///  * the drawer has room for a *description* under each label, so a destination
///    explains itself instead of relying on an icon the owner has to learn;
///  * the account identity — who is signed in, which workspace, credits — can sit
///    at the top, which is where people look for it.
///
/// It opens from the right because the content is secondary to the tab you are on:
/// a left drawer reads as "the app's main navigation", a right drawer as "more,
/// without losing where I am".
class AccountDrawer extends ConsumerWidget {
  const AccountDrawer({required this.currentBranchIndex, super.key});

  /// The branch the shell is currently showing, so the matching row can be
  /// marked and the drawer does not pretend you are somewhere you are not.
  final int currentBranchIndex;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final NoboColors c = context.nobo;
    final NoboProfile? profile = ref.watch(accountProvider).value;
    final String? role = profile?.role;

    final List<NoboDestination> items = accountDrawerDestinations
        .where(
          (NoboDestination d) => d.visibleFor(
            role: role,
            distributionEnabled: profile?.enableDistribution ?? false,
            clientFeatures: profile?.clientFeatures ?? const <String>[],
            featureOwnerRole: role,
          ),
        )
        .toList(growable: false);

    return Drawer(
      backgroundColor: c.canvas,
      width: MediaQuery.sizeOf(context).width * 0.86,
      child: SafeArea(
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: <Widget>[
            _header(context, c, profile),
            Expanded(
              child: ListView(
                padding: const EdgeInsets.fromLTRB(
                  NoboSpace.md,
                  NoboSpace.xs,
                  NoboSpace.md,
                  NoboSpace.lg,
                ),
                children: <Widget>[
                  const _SectionLabel('WORKSPACE'),
                  for (final NoboDestination d in items)
                    _DrawerRow(
                      destination: d,
                      selected: d.branchIndex == currentBranchIndex,
                      onTap: () {
                        Navigator.of(context).pop();
                        // `goBranch` is not reachable from here, so the row
                        // pushes the branch's route through the router, which
                        // switches the shell to that branch.
                        context.go(d.route);
                      },
                    ),
                  const SizedBox(height: NoboSpace.md),
                  const _SectionLabel('APPEARANCE'),
                  const _AppearanceTiles(),
                  const SizedBox(height: NoboSpace.md),
                  const _SectionLabel('YOU'),
                  _LinkRow(
                    icon: Icons.notifications_none_rounded,
                    label: 'Notifications',
                    description: 'Approvals, questions and workspace updates',
                    onTap: () {
                      Navigator.of(context).pop();
                      context.push(Routes.notifications);
                    },
                  ),
                  _LinkRow(
                    icon: Icons.settings_outlined,
                    label: 'App settings',
                    description: 'Appearance, backend and sign out',
                    onTap: () {
                      Navigator.of(context).pop();
                      context.push(Routes.settings);
                    },
                  ),
                ],
              ),
            ),
            _footer(c),
          ],
        ),
      ),
    );
  }

  /// Who is signed in. This is the reason the drawer exists as much as the extra
  /// destinations are: on the web the account lives in a corner of a topbar that
  /// a phone does not have.
  Widget _header(BuildContext context, NoboColors c, NoboProfile? profile) {
    return Container(
      padding: const EdgeInsets.fromLTRB(
        NoboSpace.base,
        NoboSpace.base,
        NoboSpace.xs,
        NoboSpace.base,
      ),
      decoration: BoxDecoration(
        border: Border(bottom: BorderSide(color: c.border)),
      ),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Text(
                  profile?.displayName ?? 'Your account',
                  style: NoboType.subtitle.copyWith(color: c.ink),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
                if (profile?.email != null)
                  Text(
                    profile!.email!,
                    style: NoboType.caption.copyWith(color: c.inkTertiary),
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
                        label: '${profile.credits.toStringAsFixed(0)} credits',
                        tone: NoboPillTone.credit,
                        dense: true,
                      ),
                  ],
                ),
              ],
            ),
          ),
          IconButton(
            onPressed: () => Navigator.of(context).pop(),
            icon: Icon(Icons.close_rounded, size: 20, color: c.inkSecondary),
            tooltip: 'Close',
          ),
        ],
      ),
    );
  }

  Widget _footer(NoboColors c) {
    return Container(
      padding: const EdgeInsets.fromLTRB(
        NoboSpace.base,
        NoboSpace.sm,
        NoboSpace.base,
        NoboSpace.sm,
      ),
      decoration: BoxDecoration(
        border: Border(top: BorderSide(color: c.border)),
      ),
      child: Text(
        'Nobogent · the AI business command center',
        style: NoboType.micro.copyWith(
          color: c.inkTertiary,
          fontSize: 9,
          letterSpacing: 0.3,
        ),
      ),
    );
  }
}

class _SectionLabel extends StatelessWidget {
  const _SectionLabel(this.text);

  final String text;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Padding(
      padding: const EdgeInsets.fromLTRB(
        NoboSpace.sm,
        NoboSpace.sm,
        NoboSpace.sm,
        NoboSpace.xs,
      ),
      child: Text(
        text,
        style: NoboType.micro.copyWith(
          color: c.inkTertiary,
          letterSpacing: 0.7,
        ),
      ),
    );
  }
}

/// The app-wide appearance switch.
///
/// Deliberately here and not buried in Settings: "make the whole app dark" is
/// something people reach for while looking at a screen that is too bright, which
/// means the account menu — one tap from anywhere — is where they look for it.
///
/// Three states, because "follow my phone" is the right default and a two-way
/// switch cannot express it.
class _AppearanceTiles extends ConsumerWidget {
  const _AppearanceTiles();

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final NoboColors c = context.nobo;
    final ThemeMode mode = ref.watch(themeModeProvider);

    const List<({ThemeMode value, String label, IconData icon})> modes =
        <({ThemeMode value, String label, IconData icon})>[
          (
            value: ThemeMode.system,
            label: 'Auto',
            icon: Icons.brightness_auto_rounded,
          ),
          (
            value: ThemeMode.light,
            label: 'Light',
            icon: Icons.light_mode_rounded,
          ),
          (
            value: ThemeMode.dark,
            label: 'Dark',
            icon: Icons.dark_mode_rounded,
          ),
        ];

    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: NoboSpace.sm),
      child: Container(
        padding: const EdgeInsets.all(3),
        decoration: BoxDecoration(
          color: c.surfaceSunken,
          borderRadius: NoboRadius.rMd,
        ),
        child: Row(
          children: <Widget>[
            for (final ({ThemeMode value, String label, IconData icon}) m
                in modes)
              Expanded(
                child: Semantics(
                  button: true,
                  selected: mode == m.value,
                  label: '${m.label} appearance',
                  child: GestureDetector(
                    onTap: () =>
                        ref.read(themeModeProvider.notifier).set(m.value),
                    behavior: HitTestBehavior.opaque,
                    child: AnimatedContainer(
                      duration: NoboMotion.fast,
                      curve: NoboMotion.standard,
                      padding: const EdgeInsets.symmetric(vertical: 7),
                      decoration: BoxDecoration(
                        color: mode == m.value
                            ? c.surface
                            : Colors.transparent,
                        borderRadius: NoboRadius.rSm,
                        boxShadow: mode == m.value
                            ? NoboElevation.low
                            : NoboElevation.none,
                      ),
                      child: Column(
                        children: <Widget>[
                          Icon(
                            m.icon,
                            size: 16,
                            color: mode == m.value
                                ? c.primary
                                : c.inkTertiary,
                          ),
                          const SizedBox(height: 2),
                          Text(
                            m.label,
                            style: NoboType.caption.copyWith(
                              fontSize: 10,
                              fontWeight: mode == m.value
                                  ? FontWeight.w700
                                  : FontWeight.w500,
                              color: mode == m.value
                                  ? c.primary
                                  : c.inkSecondary,
                            ),
                          ),
                        ],
                      ),
                    ),
                  ),
                ),
              ),
          ],
        ),
      ),
    );
  }
}

/// A drawer destination that maps to a shell branch.
class _DrawerRow extends StatelessWidget {
  const _DrawerRow({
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

    return Padding(
      padding: const EdgeInsets.only(bottom: 2),
      child: Material(
        color: selected ? c.primaryWash : Colors.transparent,
        borderRadius: NoboRadius.rMd,
        clipBehavior: Clip.antiAlias,
        child: InkWell(
          onTap: onTap,
          child: Padding(
            padding: const EdgeInsets.symmetric(
              horizontal: NoboSpace.sm,
              vertical: NoboSpace.sm + 2,
            ),
            child: Row(
              children: <Widget>[
                Container(
                  width: 32,
                  height: 32,
                  decoration: BoxDecoration(
                    color: selected ? c.surface : c.surfaceSunken,
                    borderRadius: BorderRadius.circular(NoboRadius.sm),
                  ),
                  child: Icon(
                    selected ? d.iconSelected : d.icon,
                    size: 17,
                    color: selected ? c.primary : c.inkSecondary,
                  ),
                ),
                const SizedBox(width: NoboSpace.md),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      Text(
                        d.label,
                        style: NoboType.body.copyWith(
                          color: selected ? c.primaryPressed : c.ink,
                          fontWeight: FontWeight.w600,
                        ),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                      ),
                      if (d.description != null)
                        Text(
                          d.description!,
                          style: NoboType.caption.copyWith(
                            color: c.inkTertiary,
                            fontSize: 10,
                            height: 1.3,
                          ),
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                        ),
                    ],
                  ),
                ),
                if (selected)
                  Icon(
                    Icons.check_circle_rounded,
                    size: 15,
                    color: c.primary,
                  )
                else
                  Icon(
                    Icons.chevron_right_rounded,
                    size: 17,
                    color: c.inkTertiary,
                  ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

/// A drawer row that pushes a full-screen route rather than switching branch.
class _LinkRow extends StatelessWidget {
  const _LinkRow({
    required this.icon,
    required this.label,
    required this.description,
    required this.onTap,
  });

  final IconData icon;
  final String label;
  final String description;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Padding(
      padding: const EdgeInsets.only(bottom: 2),
      child: Material(
        color: Colors.transparent,
        borderRadius: NoboRadius.rMd,
        clipBehavior: Clip.antiAlias,
        child: InkWell(
          onTap: onTap,
          child: Padding(
            padding: const EdgeInsets.symmetric(
              horizontal: NoboSpace.sm,
              vertical: NoboSpace.sm + 2,
            ),
            child: Row(
              children: <Widget>[
                Container(
                  width: 32,
                  height: 32,
                  decoration: BoxDecoration(
                    color: c.surfaceSunken,
                    borderRadius: BorderRadius.circular(NoboRadius.sm),
                  ),
                  child: Icon(icon, size: 17, color: c.inkSecondary),
                ),
                const SizedBox(width: NoboSpace.md),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      Text(
                        label,
                        style: NoboType.body.copyWith(
                          color: c.ink,
                          fontWeight: FontWeight.w600,
                        ),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                      ),
                      Text(
                        description,
                        style: NoboType.caption.copyWith(
                          color: c.inkTertiary,
                          fontSize: 10,
                          height: 1.3,
                        ),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                      ),
                    ],
                  ),
                ),
                Icon(
                  Icons.chevron_right_rounded,
                  size: 17,
                  color: c.inkTertiary,
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

