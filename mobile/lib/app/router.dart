import 'dart:async';

import 'package:flutter/cupertino.dart' show CupertinoPage;
import 'package:flutter/foundation.dart' show kDebugMode;
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:supabase_flutter/supabase_flutter.dart';

import '../core/platform/nobo_platform.dart';
import '../core/config/nobo_env.dart';
import '../core/providers.dart';
import '../core/ui/navigation.dart';
import '../data/models/profile.dart';
import '../features/auth/login_screen.dart';
import '../features/create/session_screen.dart';
import '../features/crm/crm_screen.dart';
import '../features/crm/lead_screen.dart';
import '../features/media/media_viewer_screen.dart';
import '../features/pwa/ads_screen.dart';
import '../features/pwa/agent_screen.dart';
import '../features/pwa/analytics_screen.dart';
import '../features/pwa/assets_screen.dart';
import '../features/pwa/catalog_screen.dart';
import '../features/pwa/ceo_screen.dart';
import '../features/pwa/creation_screen.dart';
import '../features/pwa/gbp_screens.dart';
import '../features/pwa/notifications_screen.dart';
import '../features/pwa/whatsapp_screen.dart';
import '../features/settings/call_recording_sync_screen.dart';
import '../features/settings/profile_hub_screen.dart';
import '../features/settings/settings_screen.dart';

/// Route paths. These mirror the web app's dashboard URLs so the two products
/// share one vocabulary.
abstract final class Routes {
  const Routes._();

  static const String login = '/login';

  // --- The eleven bottom-bar destinations, in the web app's order --------
  static const String analytics = '/analytics';
  static const String nobogent = '/nobogent';
  static const String ceo = '/ceo';
  static const String catalog = '/catalog';
  static const String creation = '/creation';
  static const String ads = '/ads';
  static const String crm = '/crm';
  static const String whatsapp = '/whatsapp';
  static const String distribute = '/distribute';
  static const String assets = '/assets';
  static const String profile = '/profile';

  // --- Reachable but not advertised in the bar --------------------------
  //
  // The web app removed GBP Suite and GBP Audit from its navigation because the
  // feature is not in use, but kept both routes working. Same here: the screens
  // still open from a link or a deep link, they are simply not in the bar.
  static const String gbp = '/gbp';
  static const String gbpAudit = '/gbp-audit';

  // --- Settings ---------------------------------------------------------
  static const String settings = '/settings';

  /// The call-recording feature's own page. Reached from a row in the profile,
  /// exactly like the web app's other settings rows.
  static const String callRecordingSync = '/settings/call-recording';

  static const String notifications = '/notifications';
  static String session(String id) => '/session/$id';
  static String project(String id) => '/project/$id';
  static String lead(String id) => '/lead/$id';
  static String media(String url) => '/media?src=${Uri.encodeComponent(url)}';
  static String whatsappChat(String id) => '/whatsapp/chat/$id';
}

/// Wraps a screen in the platform's own page transition: Cupertino's horizontal
/// slide with interactive back-swipe on iOS, Material's predictive-back-aware
/// transition on Android.
Page<void> _noboPage<T>({
  required Widget child,
  required GoRouterState state,
}) {
  if (NoboPlatform.isIOS) {
    return CupertinoPage<void>(key: state.pageKey, child: child);
  }
  return MaterialPage<void>(key: state.pageKey, child: child);
}

/// One branch per destination in the web app's navigation, in the same order.
///
/// The branch list is **fixed** and never filtered: role-based hiding happens in
/// the bottom bar, which maps a visible destination back to its
/// [NoboDestination.branchIndex]. Filtering the branches themselves would
/// renumber every index the moment an account's role changed.
StatefulShellBranch _branch(String path, Widget screen) {
  return StatefulShellBranch(
    routes: <RouteBase>[
      GoRoute(
        path: path,
        pageBuilder: (BuildContext context, GoRouterState state) =>
            _noboPage<void>(state: state, child: screen),
      ),
    ],
  );
}

/// Where a cold start lands.
///
/// The web app sends you to Analytics after sign-in, and so does this — except in
/// a debug build that explicitly names a route:
///
///   flutter run --dart-define=NOBO_INITIAL_ROUTE=/settings/call-recording
///
/// That exists for the same reason [NoboEnv.forceIosExperience] does: a settings
/// page four taps deep cannot be screenshot-verified on a device otherwise.
/// `kDebugMode` means it can never reach a release build.
String _initialLocation() {
  const String override = String.fromEnvironment('NOBO_INITIAL_ROUTE');
  if (kDebugMode && override.isNotEmpty) return override;
  return Routes.analytics;
}

final Provider<GoRouter> routerProvider = Provider<GoRouter>((Ref ref) {
  // Drives GoRouter's re-evaluation when the session appears or disappears.
  final _AuthRefresh refresh = _AuthRefresh(ref);

  final GoRouter router = GoRouter(
    initialLocation: _initialLocation(),
    refreshListenable: refresh,
    // Auth guard: an unauthenticated user only ever sees the sign-in screen.
    // Demo builds skip it so the interface can be reviewed without credentials.
    redirect: (BuildContext context, GoRouterState state) {
      final bool demo = ref.read(demoModeProvider);
      if (demo) return null;
      final bool signedIn =
          ref.read(authRepositoryProvider).currentSession != null;
      final bool onLogin = state.matchedLocation == Routes.login;
      if (!signedIn && !onLogin) return Routes.login;
      if (signedIn && onLogin) return Routes.analytics;
      return null;
    },
    routes: <RouteBase>[
      GoRoute(
        path: Routes.login,
        pageBuilder: (BuildContext context, GoRouterState state) =>
            _noboPage<void>(state: state, child: const LoginScreen()),
      ),
      StatefulShellRoute.indexedStack(
        builder:
            (
              BuildContext context,
              GoRouterState state,
              StatefulNavigationShell shell,
            ) => AppShell(navigationShell: shell),
        branches: <StatefulShellBranch>[
          // 0
          _branch(Routes.analytics, const AnalyticsScreen()),
          // 1
          _branch(Routes.nobogent, const AgentScreen()),
          // 2
          _branch(Routes.ceo, const CeoScreen()),
          // 3
          _branch(Routes.catalog, const CatalogScreen()),
          // 4
          _branch(Routes.creation, const CreationScreen()),
          // 5
          _branch(Routes.ads, const AdsScreen()),
          // 6
          _branch(Routes.crm, const CrmScreen()),
          // 7
          _branch(Routes.whatsapp, const WhatsAppScreen()),
          // 8 — the web app's route forwards to the CRM, where lead
          // distribution is actually implemented. Same here.
          _branch(Routes.distribute, const CrmScreen()),
          // 9
          _branch(Routes.assets, const AssetsScreen()),
          // 10
          _branch(Routes.profile, const ProfileHubScreen()),
        ],
      ),
      GoRoute(
        path: '/session/:id',
        pageBuilder: (BuildContext context, GoRouterState state) =>
            _noboPage<void>(
              state: state,
              child: SessionScreen(
                sessionId: state.pathParameters['id']!,
                initialPrompt: state.uri.queryParameters['prompt'],
                initialTitle: state.uri.queryParameters['title'],
              ),
            ),
      ),
      GoRoute(
        path: '/lead/:id',
        pageBuilder: (BuildContext context, GoRouterState state) =>
            _noboPage<void>(
              state: state,
              child: LeadScreen(leadId: state.pathParameters['id']!),
            ),
      ),
      GoRoute(
        path: Routes.notifications,
        pageBuilder: (BuildContext context, GoRouterState state) =>
            _noboPage<void>(
              state: state,
              child: const NotificationsScreen(),
            ),
      ),
      GoRoute(
        path: '/whatsapp/chat/:id',
        pageBuilder: (BuildContext context, GoRouterState state) =>
            _noboPage<void>(
              state: state,
              child: WhatsAppThreadScreen(
                chatId: state.pathParameters['id']!,
                title: state.uri.queryParameters['name'] ?? 'Conversation',
              ),
            ),
      ),
      GoRoute(
        path: Routes.settings,
        pageBuilder: (BuildContext context, GoRouterState state) =>
            _noboPage<void>(state: state, child: const SettingsScreen()),
      ),
      GoRoute(
        path: Routes.callRecordingSync,
        pageBuilder: (BuildContext context, GoRouterState state) =>
            _noboPage<void>(
              state: state,
              child: const CallRecordingSyncScreen(),
            ),
      ),
      // Kept reachable but un-advertised, matching the web app.
      GoRoute(
        path: Routes.gbp,
        pageBuilder: (BuildContext context, GoRouterState state) =>
            _noboPage<void>(state: state, child: const GbpScreen()),
      ),
      GoRoute(
        path: Routes.gbpAudit,
        pageBuilder: (BuildContext context, GoRouterState state) =>
            _noboPage<void>(state: state, child: const GbpAuditScreen()),
      ),
      GoRoute(
        path: '/media',
        pageBuilder: (BuildContext context, GoRouterState state) =>
            _noboPage<void>(
              state: state,
              child: MediaViewerScreen(
                source: state.uri.queryParameters['src'] ?? '',
                isVideo: state.uri.queryParameters['video'] == '1',
              ),
            ),
      ),
    ],
  );
  ref.onDispose(() {
    refresh.dispose();
    router.dispose();
  });
  return router;
});

/// The persistent shell: the web app's bottom bar, filtered to what this account
/// may see, always visible so the current section is never ambiguous.
class AppShell extends ConsumerWidget {
  const AppShell({required this.navigationShell, super.key});

  final StatefulNavigationShell navigationShell;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final NoboProfile? profile = ref.watch(accountProvider).value;
    final String? role = profile?.role;

    final List<NoboDestination> visible = noboDestinations
        .where(
          (NoboDestination d) => d.visibleFor(
            role: role,
            distributionEnabled: profile?.enableDistribution ?? false,
            clientFeatures: profile?.clientFeatures ?? const <String>[],
            featureOwnerRole: role,
          ),
        )
        .toList(growable: false);

    // A deep link can land on a branch the bar does not show. Rather than
    // highlight the wrong tab, the bar shows nothing selected.
    final int currentBranch = navigationShell.currentIndex;
    final bool reachable = visible.any(
      (NoboDestination d) => d.branchIndex == currentBranch,
    );

    return Scaffold(
      body: SafeArea(bottom: false, child: navigationShell),
      bottomNavigationBar: NoboBottomNav(
        destinations: visible,
        selectedBranchIndex: reachable ? currentBranch : null,
        onBranchSelected: (int branchIndex) => navigationShell.goBranch(
          branchIndex,
          initialLocation: branchIndex == navigationShell.currentIndex,
        ),
      ),
    );
  }
}

/// Bridges Supabase auth changes into a [Listenable] for GoRouter.
class _AuthRefresh extends ChangeNotifier {
  _AuthRefresh(Ref ref) {
    // A demo build has no Supabase session to follow, and subscribing would
    // construct the auth repository against a backend that was never started.
    if (ref.read(demoModeProvider) || !NoboEnv.supabaseReady) return;
    _sub = ref.read(authRepositoryProvider).changes.listen((_) {
      notifyListeners();
    });
  }

  StreamSubscription<AuthState>? _sub;

  @override
  void dispose() {
    _sub?.cancel();
    super.dispose();
  }
}
