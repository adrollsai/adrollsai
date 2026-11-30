import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:supabase_flutter/supabase_flutter.dart';

import '../data/demo/demo_workspace.dart';
import '../data/live_workspace.dart';
import '../data/local/session_repository.dart';
import '../data/models/agent.dart';
import '../data/models/call_recording.dart';
import '../data/models/ceo.dart';
import '../data/models/comms.dart';
import '../data/models/profile.dart';
import '../data/remote/nobo_http.dart';
import '../data/repositories/agent_repository.dart';
import '../data/repositories/auth_repository.dart';
import '../data/repositories/call_recording_repository.dart';
import '../data/repositories/workspace_repository.dart';
import '../data/workspace_source.dart';
import 'config/nobo_env.dart';

// ---------------------------------------------------------------------------
// Infrastructure
// ---------------------------------------------------------------------------

/// The Supabase client.
///
/// `Supabase.instance` **throws an assertion** when `Supabase.initialize` has not
/// run, which is a fatal error in a widget tree rather than a caught exception.
/// A demo build with no credentials never initialises it, yet the repositories
/// below are still constructed (the call-recording screen, for one, builds against
/// the workspace repository whether or not the shell is showing seeded data).
///
/// So when Supabase is not ready this returns a detached client pointed at a
/// loopback URL. It never authenticates and every query fails — but in demo mode
/// nothing queries it, and the alternative is a red error screen on launch.
final Provider<SupabaseClient> supabaseClientProvider = Provider<SupabaseClient>(
  (Ref ref) {
    if (NoboEnv.supabaseReady) return Supabase.instance.client;
    debugPrint(
      'Supabase is not initialised; using a detached client. '
      'Workspace data will be seeded demo data.',
    );
    return SupabaseClient('https://uninitialised.invalid', 'uninitialised');
  },
  name: 'supabaseClient',
);

final Provider<AuthRepository> authRepositoryProvider =
    Provider<AuthRepository>(
      (Ref ref) => AuthRepository(ref.watch(supabaseClientProvider)),
      name: 'authRepository',
    );

final Provider<NoboHttp> noboHttpProvider = Provider<NoboHttp>((Ref ref) {
  final NoboHttp http = NoboHttp(auth: ref.watch(authRepositoryProvider));
  ref.onDispose(http.dispose);
  return http;
}, name: 'noboHttp');

final Provider<WorkspaceRepository> workspaceRepositoryProvider =
    Provider<WorkspaceRepository>(
      (Ref ref) => WorkspaceRepository(
        client: ref.watch(supabaseClientProvider),
        auth: ref.watch(authRepositoryProvider),
        http: ref.watch(noboHttpProvider),
      ),
      name: 'workspaceRepository',
    );

final Provider<AgentRepository> agentRepositoryProvider =
    Provider<AgentRepository>(
      (Ref ref) => AgentRepository(
        http: ref.watch(noboHttpProvider),
        auth: ref.watch(authRepositoryProvider),
      ),
      name: 'agentRepository',
    );

final Provider<SessionRepository> sessionRepositoryProvider =
    Provider<SessionRepository>((Ref ref) => SessionRepository(),
        name: 'sessionRepository');

/// Owns everything behind the "Call Recording Sync" setting: the device scan,
/// the lead matching, the upload and the on-device receipt list.
final Provider<CallRecordingRepository> callRecordingRepositoryProvider =
    Provider<CallRecordingRepository>(
      (Ref ref) => CallRecordingRepository(
        http: ref.watch(noboHttpProvider),
        workspace: ref.watch(workspaceRepositoryProvider),
      ),
      name: 'callRecordingRepository',
    );

/// True when the app must run on the seeded dataset: either explicitly asked
/// for, or because no Supabase credentials were compiled in.
final Provider<bool> demoModeProvider = Provider<bool>(
  (Ref ref) => NoboEnv.demoMode || !NoboEnv.isConfigured,
  name: 'demoMode',
);

final Provider<WorkspaceSource> workspaceSourceProvider =
    Provider<WorkspaceSource>((Ref ref) {
      if (ref.watch(demoModeProvider)) return const DemoWorkspace();
      return LiveWorkspace(ref.watch(workspaceRepositoryProvider));
    }, name: 'workspaceSource');

// ---------------------------------------------------------------------------
// Appearance
// ---------------------------------------------------------------------------

/// User's appearance preference. [ThemeMode.system] follows the OS, which is
/// what both platforms expect by default.
class ThemeModeController extends Notifier<ThemeMode> {
  ThemeModeController({this.initial = ThemeMode.system});

  final ThemeMode initial;

  @override
  ThemeMode build() => initial;

  void set(ThemeMode mode) => state = mode;

  void cycle() {
    state = switch (state) {
      ThemeMode.system => ThemeMode.light,
      ThemeMode.light => ThemeMode.dark,
      ThemeMode.dark => ThemeMode.system,
    };
  }
}

final NotifierProvider<ThemeModeController, ThemeMode> themeModeProvider =
    NotifierProvider<ThemeModeController, ThemeMode>(
      ThemeModeController.new,
      name: 'themeMode',
    );

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

/// How far a cold start has got.
///
/// The app paints before it is initialised — the splash is on screen while
/// credentials, preferences and the backend are still being wired up — so
/// "the UI exists" and "the app is usable" are two different moments.
enum NoboBootPhase {
  /// Flutter is painting, but the data layer may not be ready to serve a query.
  starting,

  /// Everything the first screen needs is in place; the splash may lift.
  ready,
}

/// Owns [NoboBootPhase]. The boot sequence drives it; the splash gate reads it.
class NoboBootController extends Notifier<NoboBootPhase> {
  @override
  NoboBootPhase build() => NoboBootPhase.starting;

  void markReady() {
    if (state != NoboBootPhase.ready) state = NoboBootPhase.ready;
  }
}

final NotifierProvider<NoboBootController, NoboBootPhase> noboBootPhaseProvider =
    NotifierProvider<NoboBootController, NoboBootPhase>(
      NoboBootController.new,
      name: 'bootPhase',
    );

// ---------------------------------------------------------------------------
// Session / account
// ---------------------------------------------------------------------------

/// Supabase auth state stream — drives redirects and data invalidation.
final StreamProvider<AuthState> authStateProvider = StreamProvider<AuthState>(
  (Ref ref) => ref.watch(authRepositoryProvider).changes,
  name: 'authState',
);

/// True once a session exists. In demo mode always true, so the shell renders.
final Provider<bool> signedInProvider = Provider<bool>((Ref ref) {
  if (ref.watch(demoModeProvider)) return true;
  final AuthState? s = ref.watch(authStateProvider).value;
  return (s?.session ?? ref.watch(authRepositoryProvider).currentSession) !=
      null;
}, name: 'signedIn');

/// Holds the signed-in tenant profile and reacts to Supabase auth changes.
class AccountController extends AsyncNotifier<NoboProfile?> {
  @override
  Future<NoboProfile?> build() async {
    // Check demo mode first: in demo there is no Supabase instance to touch.
    if (ref.watch(demoModeProvider)) {
      return const NoboProfile(
        id: 'demo-user',
        email: 'demo@nobogent.com',
        fullName: 'Aarav Sharma',
        businessName: 'Nobogent Realty',
        role: 'super_admin',
        avatarUrl: null,
        logoUrl: null,
        credits: 1840,
        subscriptionPlan: 'growth',
        subscriptionStatus: 'active',
        contactNumber: '+91 90000 00000',
        industry: 'Real estate',
        onboardingCompleted: true,
        clientFeatures: <String>[],
        parentId: null,
        agencyId: null,
        enableDistribution: true,
        callingCredits: 240,
      );
    }

    // React to sign-in / sign-out / token refresh so cached workspace data is
    // dropped the moment the account changes.
    final AuthRepository auth = ref.watch(authRepositoryProvider);
    ref.listen<AsyncValue<AuthState>>(authStateProvider, (
      AsyncValue<AuthState>? prev,
      AsyncValue<AuthState> next,
    ) {
      final String? before = prev?.value?.session?.user.id;
      final String? after = next.value?.session?.user.id;
      if (before != after) {
        ref.invalidate(sessionsProvider);
        ref.invalidate(projectsProvider);
        ref.invalidate(assetsProvider);
        ref.invalidate(leadsProvider);
        ref.invalidate(noticesProvider);
      }
    });

    final User? user = auth.currentUser;
    if (user == null) return null;
    try {
      return await auth.fetchProfile(user.id);
    } catch (_) {
      return null;
    }
  }

  Future<void> signIn(String email, String password) async {
    state = const AsyncValue<NoboProfile?>.loading();
    final AuthRepository auth = ref.read(authRepositoryProvider);
    state = await AsyncValue.guard(() => auth.signIn(email, password));
  }

  Future<void> signUp({
    required String email,
    required String password,
    required String fullName,
    required String businessName,
  }) async {
    state = const AsyncValue<NoboProfile?>.loading();
    final AuthRepository auth = ref.read(authRepositoryProvider);
    state = await AsyncValue.guard(
      () => auth.signUp(
        email: email,
        password: password,
        fullName: fullName,
        businessName: businessName,
      ),
    );
  }

  Future<void> signOut() async {
    if (ref.read(demoModeProvider)) {
      state = const AsyncValue<NoboProfile?>.data(null);
      return;
    }
    await ref.read(authRepositoryProvider).signOut();
    ref.invalidate(sessionsProvider);
    state = const AsyncValue<NoboProfile?>.data(null);
  }

  Future<void> refresh() async {
    final AuthRepository auth = ref.read(authRepositoryProvider);
    final User? user = auth.currentUser;
    if (user == null) {
      state = const AsyncValue<NoboProfile?>.data(null);
      return;
    }
    state = await AsyncValue.guard(() => auth.fetchProfile(user.id));
  }
}

final AsyncNotifierProvider<AccountController, NoboProfile?> accountProvider =
    AsyncNotifierProvider<AccountController, NoboProfile?>(
      AccountController.new,
      name: 'account',
    );

// ---------------------------------------------------------------------------
// Workspace data
// ---------------------------------------------------------------------------

final FutureProvider<List<ProjectSeed>> projectsProvider =
    FutureProvider<List<ProjectSeed>>(
      (Ref ref) => ref.watch(workspaceSourceProvider).projects(),
      name: 'projects',
    );

final FutureProvider<List<AssetSeed>> assetsProvider =
    FutureProvider<List<AssetSeed>>(
      (Ref ref) => ref.watch(workspaceSourceProvider).assets(),
      name: 'assets',
    );

final FutureProvider<List<LeadSeed>> leadsProvider =
    FutureProvider<List<LeadSeed>>(
      (Ref ref) => ref.watch(workspaceSourceProvider).leads(),
      name: 'leads',
    );

final FutureProvider<List<NoticeSeed>> noticesProvider =
    FutureProvider<List<NoticeSeed>>(
      (Ref ref) => ref.watch(workspaceSourceProvider).notices(),
      name: 'notices',
    );

final assetsForProjectProvider =
    FutureProvider.family<List<AssetSeed>, String?>((Ref ref, String? id) async {
      final List<AssetSeed> all = await ref.watch(assetsProvider.future);
      if (id == null) return all;
      return all.where((AssetSeed a) => a.projectId == id).toList();
    }, name: 'assetsForProject');

// ---------------------------------------------------------------------------
// Ads and communications
// ---------------------------------------------------------------------------

final FutureProvider<List<NoboCampaign>> campaignsProvider =
    FutureProvider<List<NoboCampaign>>((Ref ref) {
      if (ref.watch(demoModeProvider)) {
        return Future.value(const <NoboCampaign>[]);
      }
      return ref.watch(workspaceRepositoryProvider).campaigns();
    }, name: 'campaigns');

final FutureProvider<List<WhatsAppChat>> whatsappChatsProvider =
    FutureProvider<List<WhatsAppChat>>((Ref ref) {
      if (ref.watch(demoModeProvider)) {
        return Future.value(const <WhatsAppChat>[]);
      }
      return ref.watch(workspaceRepositoryProvider).whatsappChats();
    }, name: 'whatsappChats');

final FutureProvider<List<WhatsAppBroadcast>> broadcastsProvider =
    FutureProvider<List<WhatsAppBroadcast>>((Ref ref) {
      if (ref.watch(demoModeProvider)) {
        return Future.value(const <WhatsAppBroadcast>[]);
      }
      return ref.watch(workspaceRepositoryProvider).whatsappBroadcasts();
    }, name: 'broadcasts');

final FutureProvider<List<WhatsAppFlow>> whatsappFlowsProvider =
    FutureProvider<List<WhatsAppFlow>>((Ref ref) {
      if (ref.watch(demoModeProvider)) {
        return Future.value(const <WhatsAppFlow>[]);
      }
      return ref.watch(workspaceRepositoryProvider).whatsappFlows();
    }, name: 'whatsappFlows');

final FutureProvider<List<NoboCallLog>> callLogsProvider =
    FutureProvider<List<NoboCallLog>>((Ref ref) {
      if (ref.watch(demoModeProvider)) {
        return Future.value(const <NoboCallLog>[]);
      }
      return ref.watch(workspaceRepositoryProvider).callLogs();
    }, name: 'callLogs');

/// The CEO tab's daily payload. Loaded from the same tables the web app's
/// server component reads, and never fatal: a failure renders the empty state
/// with the date and the engine controls, which is more useful than an error
/// page.
final FutureProvider<CeoToday> ceoTodayProvider = FutureProvider<CeoToday>((
  Ref ref,
) async {
  if (ref.watch(demoModeProvider)) return CeoToday.empty();
  try {
    return await ref.watch(workspaceRepositoryProvider).ceoToday();
  } catch (_) {
    return CeoToday.empty();
  }
}, name: 'ceoToday');

final whatsappMessagesProvider =
    FutureProvider.family<List<WhatsAppMessage>, String>((
      Ref ref,
      String chatId,
    ) {
      if (ref.watch(demoModeProvider)) {
        return Future.value(const <WhatsAppMessage>[]);
      }
      return ref.watch(workspaceRepositoryProvider).whatsappMessages(chatId);
    }, name: 'whatsappMessages');

// ---------------------------------------------------------------------------
// Task sessions
// ---------------------------------------------------------------------------

/// Owns every task session. Persistence is device-local by design — see
/// [SessionRepository] for the reasoning.
class SessionsController extends AsyncNotifier<List<AgentSession>> {
  @override
  Future<List<AgentSession>> build() async {
    final SessionRepository repo = ref.watch(sessionRepositoryProvider);
    if (ref.watch(demoModeProvider)) {
      await repo.seedIfEmpty(demoSessions());
    }
    return repo.all();
  }

  Future<AgentSession> create({String? projectId, String? projectTitle}) async {
    final DateTime now = DateTime.now();
    final AgentSession session = AgentSession(
      id: 's-${now.microsecondsSinceEpoch}',
      title: 'New task',
      projectId: projectId,
      projectTitle: projectTitle,
      createdAt: now,
      updatedAt: now,
      messages: const <AgentMessage>[],
      state: SessionState.idle,
    );
    final SessionRepository repo = ref.read(sessionRepositoryProvider);
    await repo.upsert(session);
    state = AsyncValue<List<AgentSession>>.data(await repo.all());
    return session;
  }

  Future<void> save(AgentSession session) async {
    final SessionRepository repo = ref.read(sessionRepositoryProvider);
    await repo.upsert(session);
    state = AsyncValue<List<AgentSession>>.data(await repo.all());
  }

  Future<void> delete(String id) async {
    final SessionRepository repo = ref.read(sessionRepositoryProvider);
    await repo.delete(id);
    state = AsyncValue<List<AgentSession>>.data(await repo.all());
  }

  Future<void> rename(String id, String title) async {
    final List<AgentSession> current =
        state.value ?? const <AgentSession>[];
    final int i = current.indexWhere((AgentSession s) => s.id == id);
    if (i < 0) return;
    await save(current[i].copyWith(title: title));
  }
}

final AsyncNotifierProvider<SessionsController, List<AgentSession>>
sessionsProvider =
    AsyncNotifierProvider<SessionsController, List<AgentSession>>(
      SessionsController.new,
      name: 'sessions',
    );

/// Convenience: sessions that still need the owner, newest first.
final Provider<List<AgentSession>> actionNeededSessionsProvider =
    Provider<List<AgentSession>>((Ref ref) {
      final List<AgentSession> all =
          ref.watch(sessionsProvider).value ?? const <AgentSession>[];
      return all
          .where(
            (AgentSession s) =>
                s.state == SessionState.needsYou || s.pendingApprovals > 0,
          )
          .toList(growable: false);
    }, name: 'actionNeededSessions');

/// Total number of things that genuinely block the owner — pending approvals and
/// unanswered agent questions.
///
/// Deliberately excludes unread notification updates: the tab badge must agree
/// with the Inbox header's "N waiting on you" count. Two different numbers on
/// screen at once is worse than a slightly quieter badge.
final Provider<int> attentionCountProvider = Provider<int>((Ref ref) {
  final List<AgentSession> sessions = ref.watch(actionNeededSessionsProvider);
  final int approvals = sessions.fold<int>(
    0,
    (int sum, AgentSession s) => sum + s.pendingApprovals,
  );
  final int questions = sessions.fold<int>(
    0,
    (int sum, AgentSession s) =>
        sum +
        s.messages
            .expand((AgentMessage m) => m.artifacts)
            .where((AgentArtifact a) => a.kind == ArtifactKind.userInputPrompt)
            .length,
  );
  return approvals + questions;
}, name: 'attentionCount');

/// Deterministic clock label helper for greetings.
final Provider<String> greetingProvider = Provider<String>((Ref ref) {
  final int h = DateTime.now().hour;
  if (h < 5) return 'Working late';
  if (h < 12) return 'Good morning';
  if (h < 17) return 'Good afternoon';
  return 'Good evening';
}, name: 'greeting');

// Kept for imports that only need the type.
typedef AuthStateStream = Stream<AuthState>;

// ---------------------------------------------------------------------------
// Call recording sync
//
// The feature is deliberately modelled as a chain of small providers rather
// than one screen-level state object: the permission snapshot, the folder
// listing, the preview and the history each have their own lifetime, and the
// screen needs to show a stale-but-useful value while one of them refreshes.
// ---------------------------------------------------------------------------

/// Holds the user's durable choices for the feature.
class CallRecordingSettingsController
    extends AsyncNotifier<CallRecordingSyncSettings> {
  @override
  Future<CallRecordingSyncSettings> build() {
    return ref.watch(callRecordingRepositoryProvider).loadSettings();
  }

  /// Replaces the stored settings.
  ///
  /// Deliberately not called `update`: `AsyncNotifier` already defines one with
  /// a completely different meaning, and shadowing it silently changes what
  /// `ref.read(...).notifier.update(...)` does for anyone reading this file.
  Future<void> setSettings(CallRecordingSyncSettings next) async {
    state = AsyncValue<CallRecordingSyncSettings>.data(next);
    await ref.read(callRecordingRepositoryProvider).saveSettings(next);
  }

  /// Applies a change on top of the current settings.
  Future<void> patch(CallRecordingSyncSettings Function(
    CallRecordingSyncSettings current,
  ) change) async {
    final CallRecordingSyncSettings current =
        state.value ?? const CallRecordingSyncSettings();
    await setSettings(change(current));
  }
}

final AsyncNotifierProvider<
  CallRecordingSettingsController,
  CallRecordingSyncSettings
>
callRecordingSettingsProvider =
    AsyncNotifierProvider<
      CallRecordingSettingsController,
      CallRecordingSyncSettings
    >(CallRecordingSettingsController.new, name: 'callRecordingSettings');

/// Current device permission state. Refreshed when the screen becomes visible
/// again, because "All files access" is granted outside the app.
final FutureProvider<CallRecordingPermissions> callRecordingPermissionsProvider =
    FutureProvider<CallRecordingPermissions>(
      (Ref ref) => ref.watch(callRecordingRepositoryProvider).permissions(),
      name: 'callRecordingPermissions',
    );

/// OEM recorder folders present on this phone.
final FutureProvider<List<RecordingDirectory>>
recordingDirectoriesProvider = FutureProvider<List<RecordingDirectory>>(
  (Ref ref) async {
    final CallRecordingSyncSettings settings =
        await ref.watch(callRecordingSettingsProvider.future);
    if (!settings.enabled) return const <RecordingDirectory>[];
    return ref.watch(callRecordingRepositoryProvider).directories();
  },
  name: 'recordingDirectories',
);

/// What the next sync would upload — the preview the user approves.
final FutureProvider<List<RecordingMatch>> recordingPreviewProvider =
    FutureProvider<List<RecordingMatch>>(
      (Ref ref) async {
        final CallRecordingSyncSettings settings = await ref.watch(
          callRecordingSettingsProvider.future,
        );
        final CallRecordingPermissions perms = await ref.watch(
          callRecordingPermissionsProvider.future,
        );
        if (!settings.enabled || !perms.canReadRecordings) {
          return const <RecordingMatch>[];
        }
        return ref.watch(callRecordingRepositoryProvider).preview(
          settings: settings,
        );
      },
      name: 'recordingPreview',
    );

/// On-device receipts from previous syncs.
final FutureProvider<List<RecordingSyncRecord>> recordingSyncHistoryProvider =
    FutureProvider<List<RecordingSyncRecord>>(
      (Ref ref) => ref.watch(callRecordingRepositoryProvider).history(),
      name: 'recordingSyncHistory',
    );