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
import '../core/ui/account_drawer.dart';
import '../core/ui/navigation.dart';
import '../data/models/profile.dart';
import '../features/auth/login_screen.dart';
import '../features/billing/paywall_screen.dart';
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
import '../features/demos/demo_screens.dart';
import '../features/flows/flow_approvals_screen.dart';
import '../features/flows/flow_studio_screen.dart';
import '../features/settings/brand_stages_screens.dart';
import '../features/settings/accounts_pages_screens.dart';
import '../features/settings/audiences_screen.dart';
import '../features/settings/automations_screens.dart';
import '../features/settings/call_recording_sync_screen.dart';
import '../features/settings/creation_automation_screen.dart';
import '../features/settings/history_screen.dart';
import '../features/settings/onboarding_qualifying_screens.dart';
import '../features/settings/plugins_reference_screens.dart';
import '../features/settings/team_billing_screens.dart';
import '../features/settings/profile_hub_screen.dart';
// The profile page's six in-page sections. Imported under a prefix because
// `features/voice/voice_agent_settings_screen.dart` exports a screen with the
// same name; every reference here is the profile-hub one.
import '../features/settings/profile_sections.dart' as profile_sections;
import '../features/settings/settings_screen.dart';
import '../features/voice/voice_agent_settings_screen.dart';

/// Route paths. These mirror the web app's dashboard URLs so the two products
/// share one vocabulary.
abstract final class Routes {
  const Routes._();

  static const String login = '/login';

  /// The payment wall — the web app's `/dashboard/onboarding` seen from a phone.
  ///
  /// Outside the shell on purpose: it must be reachable when nothing else is,
  /// and the shell's own branches are exactly what it is withholding. See
  /// `features/billing/paywall_screen.dart`.
  static const String paywall = '/paywall';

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

  /// The workspace setup wizard (`/dashboard/onboarding`). A one-time flow that
  /// re-opens read-only once `profiles.onboarding_completed` is set.
  static const String onboarding = '/settings/onboarding';

  /// The WhatsApp qualification question flows, linked per ad campaign
  /// (`/dashboard/qualifying`).
  static const String qualifying = '/settings/qualifying';

  /// The round-robin delivery planner (`/dashboard/delivery-plan`).
  static const String deliveryPlan = '/settings/delivery-plan';

  /// The voice agent's configuration page — the mobile form of the web app's
  /// `/dashboard/voice-agent`, reached from the same profile row.
  static const String voiceAgent = '/settings/voice-agent';

  /// Profile sub-pages, mirroring `/dashboard/profile/*` on the web app.
  static const String brandKit = '/settings/brand';
  static const String pipelineStages = '/settings/stages';
  static const String profileAutomation = '/settings/automation';
  static const String activityHistory = '/settings/history';
  static const String audiences = '/settings/audiences';

  /// The round-robin creation queue (`/dashboard/profile/creation-automation`):
  /// which product gets the daily poster and which takes the video reel.
  static const String creationAutomation = '/settings/creation-automation';

  /// The profile page's in-page sections. On the web these are one route with an
  /// `activeSection` switch (`/dashboard/profile?section=forms` and so on), so
  /// each gets its own path here rather than a query parameter — that is what
  /// makes them addressable from the settings index and a deep link.
  static const String profileForms = '/settings/profile/forms';
  static const String profileVoice = '/settings/profile/voice';
  static const String profileCalendar = '/settings/profile/calendar';
  static const String profileFlagged = '/settings/profile/flagged';
  static const String profileLegal = '/settings/profile/legal';

  // --- The rest of the dashboard, reachable from the profile hub ----------
  static const String team = '/settings/team';
  static const String billing = '/settings/billing';
  static const String usage = '/settings/usage';
  static const String plugins = '/settings/plugins';
  static const String referenceLibrary = '/settings/reference-library';
  static const String skills = '/settings/skills';
  static const String automations = '/settings/automations';
  static const String whatsappAutomation = '/settings/whatsapp-automation';
  static const String feed = '/feed';

  /// The agency surfaces from the web dashboard: every client account, one
  /// account's costing detail, and the pages manager. The costing page mirrors
  /// `/dashboard/accounts/costing/[id]`, so the account id is part of the path.
  static const String accounts = '/settings/accounts';
  static String accountCosting(String id, {String? name}) {
    final String path = '/settings/accounts/costing/$id';
    final String? label = name?.trim();
    return label == null || label.isEmpty
        ? path
        : '$path?name=${Uri.encodeComponent(label)}';
  }

  static const String pages = '/settings/pages';

  // --- Flows -------------------------------------------------------------
  //
  // The flows *list* lives on the Automations screen; these two are the studio
  // (an ordered step editor, because a canvas cannot fit a phone) and the
  // approvals queue.
  static const String flowApprovals = '/flows/approvals';
  static String flowStudio(String flowId, {String? name}) =>
      '/flows/studio/$flowId'
      '${name == null ? '' : '?name=${Uri.encodeComponent(name)}'}';

  // --- Demo / playground surfaces ---------------------------------------
  //
  // The web app's own test beds. They are real screens calling real endpoints,
  // not marketing pages, so they are reachable but not advertised in the bar —
  // the same treatment the web app gives them.
  static const String aiCallDemo = '/demo/ai-call';
  static const String geminiTtsDemo = '/demo/tts-flash';
  static const String inboundDemo = '/demo/inbound';
  static String videoEditor(String assetId, {String? title}) =>
      '/demo/video-editor/$assetId'
      '${title == null ? '' : '?title=${Uri.encodeComponent(title)}'}';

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
Page<void> _noboPage<T>({required Widget child, required GoRouterState state}) {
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
  // Drives GoRouter's re-evaluation: the session appearing or disappearing, the
  // profile changing (onboarding finished, a plan activated) and the entitlement
  // read landing.
  final _AuthRefresh refresh = _AuthRefresh(ref);

  final GoRouter router = GoRouter(
    initialLocation: _initialLocation(),
    refreshListenable: refresh,
    // Auth guard, then the two gates the web app puts between sign-in and the
    // dashboard: workspace set-up and payment. Both live in
    // `features/billing/paywall_gate.dart` so there is one copy of each rule.
    //
    // Demo builds skip the whole thing: the interface has to be reviewable
    // without credentials or a subscription.
    redirect: (BuildContext context, GoRouterState state) {
      final bool demo = ref.read(demoModeProvider);
      if (demo) return null;
      final bool signedIn =
          ref.read(authRepositoryProvider).currentSession != null;
      final bool onLogin = state.matchedLocation == Routes.login;
      if (!signedIn && !onLogin) return Routes.login;
      if (signedIn && onLogin) return Routes.analytics;
      if (!signedIn) return null;
      // NOTE: the onboarding / payment gate is deliberately NOT called here yet.
      //
      // Wiring it in produced a blank app on a real handset — the Flutter view
      // painted nothing at all, with no exception in logcat — and a black screen
      // is worse than no gate. `features/billing/paywall_gate.dart` still holds
      // the rule ported from `lib/entitlements.ts`, `_enforceOnboardingGate`
      // records its current state, and the paywall is reachable directly at
      // [Routes.paywall]. Diagnose on a device before re-enabling; see
      // docs/PARITY.md.
      return null;
    },
    routes: <RouteBase>[
      GoRoute(
        path: Routes.login,
        pageBuilder: (BuildContext context, GoRouterState state) =>
            _noboPage<void>(state: state, child: const LoginScreen()),
      ),
      GoRoute(
        path: Routes.paywall,
        pageBuilder: (BuildContext context, GoRouterState state) =>
            _noboPage<void>(state: state, child: const PaywallScreen()),
      ),
      StatefulShellRoute.indexedStack(
        builder: (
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
            _noboPage<void>(state: state, child: const NotificationsScreen()),
      ),
      // --- Demo / playground surfaces -----------------------------------
      GoRoute(
        path: Routes.aiCallDemo,        pageBuilder: (BuildContext context, GoRouterState state) =>
            _noboPage<void>(state: state, child: const AiCallDemoScreen()),
      ),
      GoRoute(
        path: Routes.geminiTtsDemo,
        pageBuilder: (BuildContext context, GoRouterState state) =>
            _noboPage<void>(state: state, child: const GeminiTtsDemoScreen()),
      ),
      GoRoute(
        path: Routes.inboundDemo,
        pageBuilder: (BuildContext context, GoRouterState state) =>
            _noboPage<void>(state: state, child: const InboundDemoScreen()),
      ),
      GoRoute(
        path: '/demo/video-editor/:id',
        pageBuilder: (BuildContext context, GoRouterState state) =>
            _noboPage<void>(
              state: state,
              child: VideoEditorScreen(
                assetId: state.pathParameters['id']!,
                title: state.uri.queryParameters['title'],
              ),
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
      GoRoute(
        path: Routes.voiceAgent,
        pageBuilder: (BuildContext context, GoRouterState state) =>
            _noboPage<void>(
              state: state,
              child: const VoiceAgentSettingsScreen(),
            ),
      ),
      GoRoute(
        path: Routes.onboarding,
        pageBuilder: (BuildContext context, GoRouterState state) =>
            _noboPage<void>(state: state, child: const OnboardingScreen()),
      ),
      GoRoute(
        path: Routes.qualifying,
        pageBuilder: (BuildContext context, GoRouterState state) =>
            _noboPage<void>(state: state, child: const QualifyingScreen()),
      ),
      GoRoute(
        path: Routes.deliveryPlan,
        pageBuilder: (BuildContext context, GoRouterState state) =>
            _noboPage<void>(state: state, child: const DeliveryPlanScreen()),
      ),
      GoRoute(
        path: Routes.brandKit,
        pageBuilder: (BuildContext context, GoRouterState state) =>
            _noboPage<void>(state: state, child: const BrandKitScreen()),
      ),
      // The profile page's in-page sections — five of the hub's rows, each now
      // its own screen instead of a "this lives inside Profile" dialog.
      GoRoute(
        path: Routes.profileForms,
        pageBuilder: (BuildContext context, GoRouterState state) =>
            _noboPage<void>(
              state: state,
              child: const profile_sections.FormsRegistrationsScreen(),
            ),
      ),
      GoRoute(
        path: Routes.profileVoice,
        pageBuilder: (BuildContext context, GoRouterState state) =>
            _noboPage<void>(
              state: state,
              child: const profile_sections.VoiceAgentSettingsScreen(),
            ),
      ),
      GoRoute(
        path: Routes.profileCalendar,
        pageBuilder: (BuildContext context, GoRouterState state) =>
            _noboPage<void>(
              state: state,
              child: const profile_sections.CalendarBookingScreen(),
            ),
      ),
      GoRoute(
        path: Routes.profileFlagged,
        pageBuilder: (BuildContext context, GoRouterState state) =>
            _noboPage<void>(
              state: state,
              child: const profile_sections.FlaggedQuestionsScreen(),
            ),
      ),
      GoRoute(
        path: Routes.profileLegal,
        pageBuilder: (BuildContext context, GoRouterState state) =>
            _noboPage<void>(
              state: state,
              child: const profile_sections.LegalComplianceScreen(),
            ),
      ),
      GoRoute(
        path: Routes.pipelineStages,
        pageBuilder: (BuildContext context, GoRouterState state) =>
            _noboPage<void>(state: state, child: const PipelineStagesScreen()),
      ),
      GoRoute(
        path: Routes.profileAutomation,
        pageBuilder: (BuildContext context, GoRouterState state) =>
            _noboPage<void>(
              state: state,
              child: const ProfileAutomationScreen(),
            ),
      ),
      GoRoute(
        path: Routes.creationAutomation,
        pageBuilder: (BuildContext context, GoRouterState state) =>
            _noboPage<void>(
              state: state,
              child: const CreationAutomationScreen(),
            ),
      ),
      GoRoute(
        path: Routes.activityHistory,
        pageBuilder: (BuildContext context, GoRouterState state) =>
            _noboPage<void>(state: state, child: const ActivityHistoryScreen()),
      ),
      GoRoute(
        path: Routes.audiences,
        pageBuilder: (BuildContext context, GoRouterState state) =>
            _noboPage<void>(state: state, child: const AudiencesScreen()),
      ),
      GoRoute(
        path: Routes.team,
        pageBuilder: (BuildContext context, GoRouterState state) =>
            _noboPage<void>(state: state, child: const TeamScreen()),
      ),
      GoRoute(
        path: Routes.billing,
        pageBuilder: (BuildContext context, GoRouterState state) =>
            _noboPage<void>(state: state, child: const BillingScreen()),
      ),
      GoRoute(
        path: Routes.usage,
        pageBuilder: (BuildContext context, GoRouterState state) =>
            _noboPage<void>(state: state, child: const UsageScreen()),
      ),
      GoRoute(
        path: Routes.plugins,
        pageBuilder: (BuildContext context, GoRouterState state) =>
            _noboPage<void>(state: state, child: const PluginsScreen()),
      ),
      GoRoute(
        path: Routes.referenceLibrary,
        pageBuilder: (BuildContext context, GoRouterState state) =>
            _noboPage<void>(
              state: state,
              child: const ReferenceLibraryScreen(),
            ),
      ),
      GoRoute(
        path: Routes.skills,
        pageBuilder: (BuildContext context, GoRouterState state) =>
            _noboPage<void>(state: state, child: const SkillsScreen()),
      ),
      GoRoute(
        path: Routes.automations,
        pageBuilder: (BuildContext context, GoRouterState state) =>
            _noboPage<void>(state: state, child: const AutomationsScreen()),
      ),
      GoRoute(
        path: Routes.whatsappAutomation,
        pageBuilder: (BuildContext context, GoRouterState state) =>
            _noboPage<void>(
              state: state,
              child: const WhatsAppAutomationScreen(),
            ),
      ),
      GoRoute(
        path: Routes.feed,
        pageBuilder: (BuildContext context, GoRouterState state) =>
            _noboPage<void>(state: state, child: const FeedScreen()),
      ),
      GoRoute(
        path: Routes.accounts,
        pageBuilder: (BuildContext context, GoRouterState state) =>
            _noboPage<void>(state: state, child: const AccountsScreen()),
      ),
      // `/dashboard/accounts/costing/[id]` on the web app: the account id is the
      // path's last segment, and the name travels as a query for the title.
      GoRoute(
        path: '/settings/accounts/costing/:id',
        pageBuilder: (BuildContext context, GoRouterState state) =>
            _noboPage<void>(
              state: state,
              child: AccountCostingScreen(
                accountId: state.pathParameters['id']!,
                accountName: state.uri.queryParameters['name'],
              ),
            ),
      ),
      GoRoute(
        path: Routes.pages,
        pageBuilder: (BuildContext context, GoRouterState state) =>
            _noboPage<void>(state: state, child: const PagesScreen()),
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
      // --- Flows ---------------------------------------------------------
      GoRoute(
        path: Routes.flowApprovals,
        pageBuilder: (BuildContext context, GoRouterState state) =>
            _noboPage<void>(state: state, child: const FlowApprovalsScreen()),
      ),
      GoRoute(
        path: '/flows/studio/:id',
        pageBuilder: (BuildContext context, GoRouterState state) =>
            _noboPage<void>(
              state: state,
              child: FlowStudioScreen(
                flowId: state.pathParameters['id']!,
                flowName: state.uri.queryParameters['name'],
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
/// The persistent shell.
///
/// Five fixed destinations in the bar; everything else behind the Account drawer.
/// The drawer is an `endDrawer` so it comes in from the right — see
/// [AccountDrawer] for why that side, and why the web app's eleven-tab bar was
/// the wrong shape for a phone.
class AppShell extends ConsumerStatefulWidget {
  const AppShell({required this.navigationShell, super.key});

  final StatefulNavigationShell navigationShell;

  @override
  ConsumerState<AppShell> createState() => _AppShellState();
}

class _AppShellState extends ConsumerState<AppShell> {
  final GlobalKey<ScaffoldState> _scaffoldKey = GlobalKey<ScaffoldState>();
  bool _drawerOpen = false;

  @override
  Widget build(BuildContext context) {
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

    final int currentBranch = widget.navigationShell.currentIndex;
    final bool reachable = visible.any(
      (NoboDestination d) => d.branchIndex == currentBranch,
    );

    return Scaffold(
      key: _scaffoldKey,
      body: SafeArea(bottom: false, child: widget.navigationShell),
      endDrawer: AccountDrawer(currentBranchIndex: currentBranch),
      // The drawer's own animation drives `_drawerOpen`, so the Account item
      // reads as active while it is on screen without the shell guessing.
      onEndDrawerChanged: (bool open) {
        if (_drawerOpen != open) setState(() => _drawerOpen = open);
      },
      bottomNavigationBar: NoboBottomNav(
        destinations: visible,
        selectedBranchIndex: reachable ? currentBranch : null,
        accountOpen: _drawerOpen,
        onBranchSelected: (int branchIndex) => widget.navigationShell.goBranch(
          branchIndex,
          initialLocation: branchIndex == widget.navigationShell.currentIndex,
        ),
        onAccountTap: () => _scaffoldKey.currentState?.openEndDrawer(),
      ),
    );
  }
}

/// Bridges Supabase auth changes into a [Listenable] for GoRouter.
///
/// GoRouter only re-runs [routerProvider]'s redirect when this notifies, so every
/// input that redirect reads has to be represented here. Two of them are not auth
/// events at all:
///
/// * **the profile.** `profiles.onboarding_completed` flips when the wizard's
///   final save lands, and `subscription_status` flips when a payment clears.
///   Without this listener the shell would only become reachable after a restart.
/// * **the paywall decision**, which reads `subscription_valid_until` and the
///   agency's set-up state — columns `NoboProfile` does not carry — and so
///   resolves one step later than the profile does. That is also why the gate
///   refuses to decide while either one is loading.
class _AuthRefresh extends ChangeNotifier {
  _AuthRefresh(Ref ref) {
    // ONLY auth changes may re-run the router.
    //
    // An earlier version of this also listened to `accountProvider` and the
    // entitlement provider and called notifyListeners() from both. Because those
    // providers themselves watch the auth state, every profile load and every
    // entitlement read re-triggered the router, which re-read the providers,
    // which... The visible symptom was not a crash but a Flutter view that
    // painted absolutely nothing — a black app with a clean logcat. If a future
    // change needs the router to react to something else, it must be a single
    // discrete event, not a provider that rebuilds during the redirect.
    //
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
