import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:url_launcher/url_launcher.dart';

import '../../core/config/nobo_env.dart';
import '../../core/design/nobo_colors.dart';
import '../../core/design/nobo_metrics.dart';
import '../../core/design/nobo_type.dart';
import '../../core/providers.dart';
import '../../core/ui/media.dart';
import '../../core/ui/navigation.dart';
import '../../data/models/profile.dart';
import '../assets/asset_library_view.dart';
import 'pwa_widgets.dart';

/// Asset Library — the web app's `/dashboard/assets` page.
///
/// The screen itself lives in `lib/features/assets/`, next to the widgets it is
/// built from ([AssetLibraryView] and its product media panel, upload sheet and
/// share sheet). This file keeps the route name the router imports and the two
/// helpers below that other legacy call sites still expect.
class AssetsScreen extends StatelessWidget {
  const AssetsScreen({super.key});

  @override
  Widget build(BuildContext context) => const AssetLibraryView();
}

/// Opens the matching page in the web app, for settings that only exist there.
Future<void> _openWebProfile(String path) async {
  try {
    await launchUrl(
      Uri.parse('${NoboEnv.apiBaseUrl}$path'),
      mode: LaunchMode.externalApplication,
    );
  } catch (_) {
    // No browser available on this device.
  }
}

/// Profile — account, workspace and the web app's settings entry points.
class ProfileScreen extends ConsumerWidget {
  const ProfileScreen({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final NoboColors c = context.nobo;
    final NoboProfile? profile = ref.watch(accountProvider).value;

    return ListView(
      padding: EdgeInsets.zero,
      children: <Widget>[
        const NoboPageHeader(
          title: 'Profile',
          subtitle: 'Your workspace and account',
        ),
        Padding(
          padding: const EdgeInsets.symmetric(horizontal: NoboSpace.gutter),
          child: Column(
            children: <Widget>[
              PwaCard(
                child: Row(
                  children: <Widget>[
                    NoboAvatar(
                      name: profile?.displayName ?? 'Nobogent',
                      imageUrl: profile?.logoUrl,
                      size: 52,
                    ),
                    const SizedBox(width: NoboSpace.base),
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: <Widget>[
                          Text(
                            profile?.workspaceName ?? 'Workspace',
                            style: NoboType.subtitle.copyWith(
                              color: c.ink,
                              fontSize: 16,
                              fontWeight: FontWeight.w700,
                            ),
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                          ),
                          const SizedBox(height: 2),
                          Text(
                            profile?.email ?? '',
                            style: NoboType.caption.copyWith(
                              color: c.inkSecondary,
                            ),
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                          ),
                          const SizedBox(height: NoboSpace.sm),
                          Text(
                            '${profile?.credits.toStringAsFixed(1) ?? '0'} credits · ${profile?.role ?? ''}',
                            style: NoboType.caption.copyWith(
                              color: c.inkTertiary,
                              fontSize: 11.5,
                            ),
                          ),
                        ],
                      ),
                    ),
                  ],
                ),
              ),
              const SizedBox(height: NoboSpace.base),
              PwaCard(
                padding: EdgeInsets.zero,
                child: Column(
                  children: <Widget>[
                    _Row(
                      icon: Icons.business_outlined,
                      label: 'Business information',
                      onTap: () => _openWebProfile('/dashboard/profile'),
                    ),
                    _Row(
                      icon: Icons.palette_outlined,
                      label: 'Branding',
                      onTap: () => _openWebProfile('/dashboard/profile'),
                    ),
                    _Row(
                      icon: Icons.extension_outlined,
                      label: 'Plugins & integrations',
                      onTap: () => _openWebProfile('/dashboard/plugins'),
                    ),
                    _Row(
                      icon: Icons.notifications_none_rounded,
                      label: 'Notification preferences',
                      onTap: () => context.push('/notifications'),
                    ),
                    _Row(
                      icon: Icons.credit_card_outlined,
                      label: 'Billing & subscription',
                      onTap: () => _openWebProfile('/dashboard/billing'),
                    ),
                    _Row(
                      icon: Icons.logout_rounded,
                      label: 'Sign out',
                      danger: true,
                      last: true,
                      onTap: () async {
                        await ref.read(accountProvider.notifier).signOut();
                      },
                    ),
                  ],
                ),
              ),
            ],
          ),
        ),
        const SizedBox(height: NoboSpace.xxl),
      ],
    );
  }
}

class _Row extends StatelessWidget {
  const _Row({
    required this.icon,
    required this.label,
    this.onTap,
    this.danger = false,
    this.last = false,
  });

  final IconData icon;
  final String label;
  final VoidCallback? onTap;
  final bool danger;
  final bool last;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final Color tone = danger ? c.danger : c.ink;
    return Column(
      children: <Widget>[
        InkWell(
          onTap: onTap,
          child: Padding(
            padding: const EdgeInsets.symmetric(
              horizontal: NoboSpace.base,
              vertical: 15,
            ),
            child: Row(
              children: <Widget>[
                Icon(icon, size: 18, color: danger ? c.danger : c.inkTertiary),
                const SizedBox(width: NoboSpace.md),
                Expanded(
                  child: Text(
                    label,
                    style: NoboType.body.copyWith(color: tone, fontSize: 14.5),
                  ),
                ),
                if (!danger)
                  Icon(
                    Icons.chevron_right_rounded,
                    size: 18,
                    color: c.inkTertiary,
                  ),
              ],
            ),
          ),
        ),
        if (!last) Divider(height: 1, indent: 50, color: c.hairline),
      ],
    );
  }
}

/// A web-app section that has not been ported to native yet.
///
/// Rather than fake functionality, this states plainly what the section is and
/// links out to the full tool in the web app. Every one of these exists in the
/// PWA with the same title and subtitle.
class WebToolScreen extends StatelessWidget {
  const WebToolScreen({
    required this.title,
    required this.subtitle,
    required this.icon,
    required this.body,
    super.key,
  });

  final String title;
  final String subtitle;
  final IconData icon;
  final String body;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return ListView(
      padding: EdgeInsets.zero,
      children: <Widget>[
        NoboPageHeader(title: title, subtitle: subtitle),
        Padding(
          padding: const EdgeInsets.symmetric(horizontal: NoboSpace.gutter),
          child: PwaCard(
            child: Column(
              children: <Widget>[
                Container(
                  width: 52,
                  height: 52,
                  decoration: BoxDecoration(
                    color: c.primaryWash,
                    shape: BoxShape.circle,
                  ),
                  child: Icon(icon, size: 24, color: c.primary),
                ),
                const SizedBox(height: NoboSpace.base),
                Text(
                  '$title lives in the web app',
                  textAlign: TextAlign.center,
                  style: NoboType.subtitle.copyWith(color: c.ink),
                ),
                const SizedBox(height: 6),
                Text(
                  body,
                  textAlign: TextAlign.center,
                  style: NoboType.caption.copyWith(
                    color: c.inkSecondary,
                    height: 1.5,
                  ),
                ),
              ],
            ),
          ),
        ),
        const SizedBox(height: NoboSpace.xxl),
      ],
    );
  }
}
