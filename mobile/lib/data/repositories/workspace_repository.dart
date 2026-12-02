import 'package:flutter/foundation.dart';
import 'package:supabase_flutter/supabase_flutter.dart';

import '../models/asset.dart';
import '../models/ceo.dart';
import '../models/comms.dart';
import '../models/inbox_item.dart';
import '../models/lead.dart';
import '../models/profile.dart';
import '../models/project.dart';
import '../remote/nobo_http.dart';
import 'auth_repository.dart';

/// The `profiles` columns `app/dashboard/profile/page.tsx` edits, flattened.
///
/// [NoboProfile] carries only what the rest of the app renders — name, role,
/// plan, both wallets. The profile page itself also edits the branding block, the
/// two social links, the AI context and the daily-report switch, so it reads them
/// together rather than filling in field by field.
typedef ProfileEditorFields = ({
  String businessName,
  String contact,
  String address,
  String industry,
  String currency,
  String timezone,
  String mission,
  String businessInfo,
  String customPrompt,
  String whatsappPersonalNumber,
  String notificationEmail,
  String facebookUrl,
  String instagramUrl,
  bool eodReport,
  String? logoUrl,
  String? avatarUrl,
  String? avatarAudioUrl,
  String? characterUrl,
  String? characterAudioUrl,
});

/// One delivery switch per notification category, as the preferences route
/// stores it (`profiles.notification_preferences`).
typedef NotificationChannelSetting = ({bool push, bool email, bool whatsapp});

/// The channel matrix `app/dashboard/notifications/page.tsx` renders, plus the
/// two account facts that decide which columns it may show: an agent can never
/// turn WhatsApp on, and the route is the authority on that — not the client.
typedef NotificationPreferences = ({
  Map<String, NotificationChannelSetting> channels,
  bool isAdmin,
  String role,
});

/// Reads the workspace from Supabase PostgREST directly.
///
/// Every query filters on `user_id` explicitly. This is not belt-and-braces:
/// the audit found that the `fix_all_rls_policies` migration replaced the real
/// `auth.uid() = user_id` predicates on `leads`, `assets`, `properties` and
/// `notifications` with `USING (true)`, so RLS will happily return other
/// tenants' rows to any authenticated user. The application must scope itself.
class WorkspaceRepository {
  WorkspaceRepository({
    required SupabaseClient client,
    required AuthRepository auth,
    required NoboHttp http,
  }) : _db = client,
       _auth = auth,
       _http = http;

  final SupabaseClient _db;
  final AuthRepository _auth;
  final NoboHttp _http;

  String get _uid {
    final String? id = _auth.currentUser?.id;
    if (id == null) {
      throw const NoboFailure(
        NoboFailureKind.unauthorized,
        'Please sign in to continue.',
      );
    }
    return id;
  }

  Future<NoboProfile?> profile() async {
    final String? id = _auth.currentUser?.id;
    if (id == null) return null;
    return _auth.fetchProfile(id);
  }

  Future<List<NoboProject>> projects() async {
    try {
      final List<Map<String, dynamic>> rows = await _db
          .from('properties')
          .select()
          .eq('user_id', _uid)
          .order('created_at', ascending: false);
      return rows.map(NoboProject.fromJson).toList(growable: false);
    } catch (e) {
      throw mapError(e);
    }
  }

  Future<NoboProject?> project(String id) async {
    try {
      final Map<String, dynamic>? row = await _db
          .from('properties')
          .select()
          .eq('user_id', _uid)
          .eq('id', id)
          .maybeSingle();
      if (row == null) return null;
      return NoboProject.fromJson(row);
    } catch (e) {
      throw mapError(e);
    }
  }

  /// Every asset in the workspace, paged for the same reason [leads] is: a
  /// single capped query silently hides the rest of the library.
  Future<List<NoboAsset>> assets({
    int? projectId,
    int maxAssets = 10000,
  }) async {
    try {
      const int pageSize = 1000;
      final String uid = _uid;
      final List<Map<String, dynamic>> rows = <Map<String, dynamic>>[];
      int from = 0;
      while (rows.length < maxAssets) {
        var query = _db.from('assets').select().eq('user_id', uid);
        if (projectId != null) query = query.eq('property_id', projectId);
        final List<Map<String, dynamic>> page = await query
            .order('created_at', ascending: false)
            .range(from, from + pageSize - 1);
        rows.addAll(page);
        if (page.length < pageSize) break;
        from += pageSize;
      }
      return rows.map(NoboAsset.fromJson).toList(growable: false);
    } catch (e) {
      throw mapError(e);
    }
  }

  /// Polls a single asset so an in-flight video can be tracked to completion.
  Future<NoboAsset?> asset(String id) async {
    try {
      final Map<String, dynamic>? row = await _db
          .from('assets')
          .select()
          .eq('user_id', _uid)
          .eq('id', id)
          .maybeSingle();
      if (row == null) return null;
      return NoboAsset.fromJson(row);
    } catch (e) {
      throw mapError(e);
    }
  }

  /// Every lead in the workspace.
  ///
  /// PostgREST silently truncates a response at the server's max-row setting
  /// (Supabase's default is 1000), so a single `.limit(500)` was not just a cap
  /// the client chose — past that number the app was quietly showing a partial
  /// CRM while the totals on screen claimed to be complete. That is the worst
  /// kind of bug in a CRM: the owner cannot tell which leads are missing.
  ///
  /// So this pages with `.range()`. [maxLeads] is a runaway guard, not a product
  /// limit.
  ///
  /// ## Why the pages are fetched concurrently
  ///
  /// The first version awaited each page in turn, which for a real workspace is
  /// the difference between a tab opening and a tab appearing broken: Blue Square
  /// Infra has 16,501 leads, i.e. 17 sequential round-trips before Analytics or
  /// CRM had a single number to draw. Sequential pages made that 17 × latency.
  ///
  /// Pages are now requested in small concurrent batches, so the cost is roughly
  /// `ceil(pages / batch) × latency` instead of `pages × latency`. The batch is
  /// deliberately small (4): the point is to overlap latency, not to open 17
  /// sockets against PostgREST and get rate-limited.
  ///
  /// The projection matters as much as the batching. This used to `.select()`
  /// every column on the table — around 48 of them — and only ~20 are read by
  /// [NoboLead.fromJson]. Columns are named explicitly below; adding a field to
  /// the model means adding it here too, which is the failure mode to watch for.
  Future<List<NoboLead>> leads({int maxLeads = 20000}) async {
    try {
      const String columns =
          'id, name, phone, email, pipeline_stage, status, source, ad_name, '
          'notes, created_at, next_followup, property_id, value, budget, '
          'priority_status, voice_call_status, voice_call_summary, assigned_to, '
          'last_call_at, last_call_status, dnp_count';
      const int pageSize = 1000;
      const int concurrentPages = 4;
      final String uid = _uid;
      final List<Map<String, dynamic>> rows = <Map<String, dynamic>>[];

      Future<List<Map<String, dynamic>>> page(int index) {
        final int from = index * pageSize;
        return _db
            .from('leads')
            .select(columns)
            .eq('user_id', uid)
            // A stable secondary key: `created_at` alone has ties (bulk imports
            // insert whole batches in one statement), and ties across `.range()`
            // boundaries silently duplicate or drop rows.
            .order('created_at', ascending: false)
            .order('id', ascending: true)
            .range(from, from + pageSize - 1);
      }

      int batchStart = 0;
      bool done = false;
      while (!done && rows.length < maxLeads) {
        final List<List<Map<String, dynamic>>> pages = await Future.wait(
          <Future<List<Map<String, dynamic>>>>[
            for (int i = 0; i < concurrentPages; i++) page(batchStart + i),
          ],
        );
        for (final List<Map<String, dynamic>> p in pages) {
          rows.addAll(p);
          if (p.length < pageSize) {
            done = true;
            break;
          }
        }
        batchStart += concurrentPages;
      }
      return rows.map(NoboLead.fromJson).toList(growable: false);
    } catch (e) {
      throw mapError(e);
    }
  }

  Future<NoboLead?> lead(String id) async {
    try {
      final Map<String, dynamic>? row = await _db
          .from('leads')
          .select()
          .eq('user_id', _uid)
          .eq('id', id)
          .maybeSingle();
      if (row == null) return null;
      return NoboLead.fromJson(row);
    } catch (e) {
      throw mapError(e);
    }
  }

  Future<List<InboxItem>> notifications({int limit = 100}) async {
    try {
      final List<Map<String, dynamic>> rows = await _db
          .from('notifications')
          .select()
          .eq('user_id', _uid)
          .order('created_at', ascending: false)
          .limit(limit);
      return rows.map(InboxItem.fromNotification).toList(growable: false);
    } catch (e) {
      throw mapError(e);
    }
  }

  Future<void> markNotificationRead(String id) async {
    try {
      await _db
          .from('notifications')
          .update(<String, dynamic>{'is_read': true})
          .eq('user_id', _uid)
          .eq('id', id);
    } catch (e) {
      throw mapError(e);
    }
  }

  Future<void> markAllNotificationsRead() async {
    try {
      await _db
          .from('notifications')
          .update(<String, dynamic>{'is_read': true})
          .eq('user_id', _uid)
          .eq('is_read', false);
    } catch (e) {
      throw mapError(e);
    }
  }

  /// Removes one notification — the web page's per-row trash button
  /// (`DELETE /api/notifications?id=…`).
  ///
  /// Straight to PostgREST rather than through the route: that route performs
  /// exactly this statement, and `NoboHttp` has no DELETE verb. The `user_id`
  /// filter below *is* the route's scoping, kept because `notifications` RLS is
  /// permissive (see this class's header).
  Future<void> deleteNotification(String id) async {
    try {
      await _db.from('notifications').delete().eq('user_id', _uid).eq('id', id);
    } catch (e) {
      throw mapError(e);
    }
  }

  /// Removes every notification for this account — "Clear all"
  /// (`DELETE /api/notifications?clearAll=true`).
  Future<void> clearNotifications() async {
    try {
      await _db.from('notifications').delete().eq('user_id', _uid);
    } catch (e) {
      throw mapError(e);
    }
  }

  /// The delivery matrix the notification preferences tab renders —
  /// `GET /api/notifications/preferences`.
  ///
  /// This goes through the route for a reason: the stored value is *normalised*
  /// server side (an agent's WhatsApp column is forced to `false` no matter what
  /// a client sends), and rebuilding that rule here would let the two disagree.
  Future<NotificationPreferences> notificationPreferences() async {
    try {
      final Map<String, dynamic> json = await _http.getJson(
        '/api/notifications/preferences',
      );
      return _notificationPreferencesFrom(json);
    } catch (e) {
      throw mapError(e);
    }
  }

  /// Saves the matrix the owner edited — `POST /api/notifications/preferences`.
  ///
  /// Returns what the route normalised and stored, which is what the screen
  /// re-renders from rather than keeping its own optimistic draft.
  Future<NotificationPreferences> saveNotificationPreferences(
    Map<String, NotificationChannelSetting> channels,
  ) async {
    try {
      final Map<String, dynamic> json = await _http.postJson(
        '/api/notifications/preferences',
        <String, dynamic>{
          'preferences': <String, dynamic>{
            for (final MapEntry<String, NotificationChannelSetting> entry
                in channels.entries)
              entry.key: <String, dynamic>{
                'push': entry.value.push,
                'email': entry.value.email,
                'whatsapp': entry.value.whatsapp,
              },
          },
        },
      );
      return _notificationPreferencesFrom(json);
    } catch (e) {
      throw mapError(e);
    }
  }

  /// `POST /api/notifications/preferences { reset: true }` — back to the
  /// recommended defaults for this account's role.
  Future<NotificationPreferences> resetNotificationPreferences() async {
    try {
      final Map<String, dynamic> json = await _http.postJson(
        '/api/notifications/preferences',
        <String, dynamic>{'reset': true},
      );
      return _notificationPreferencesFrom(json);
    } catch (e) {
      throw mapError(e);
    }
  }

  /// `POST /api/test-notification` — the page's "Send Test Alert", the one way
  /// an owner can prove push delivery actually reaches this device.
  Future<void> sendTestNotification() async {
    try {
      await _http.postJson(
        '/api/test-notification',
        const <String, dynamic>{},
      );
    } catch (e) {
      throw mapError(e);
    }
  }

  /// Reads `{ isAdmin, role, preferences: { <key>: { push, email, whatsapp } } }`.
  ///
  /// A category the server did not answer for is left out of the map rather than
  /// guessed at, so the screen keeps its own recommended default for that row.
  NotificationPreferences _notificationPreferencesFrom(
    Map<String, dynamic> json,
  ) {
    final Map<String, NotificationChannelSetting> channels =
        <String, NotificationChannelSetting>{};
    final Object? rawPreferences = json['preferences'];
    if (rawPreferences is Map) {
      for (final MapEntry<Object?, Object?> entry in rawPreferences.entries) {
        final Object? setting = entry.value;
        if (setting is! Map) continue;
        channels[entry.key.toString()] = (
          push: setting['push'] == true,
          email: setting['email'] == true,
          whatsapp: setting['whatsapp'] == true,
        );
      }
    }

    final Object? role = json['role'];
    return (
      channels: channels,
      isAdmin: json['isAdmin'] == true,
      role: role is String && role.isNotEmpty ? role : 'agent',
    );
  }

  /// Writes lead activity and optionally moves the pipeline stage.
  ///
  /// Routed through `/api/crm/lead-action` rather than PostgREST because that
  /// endpoint also writes the `lead_history` audit row and the call counters,
  /// which the CRM relies on. It is one of the endpoints that accepts a Bearer
  /// token, so it works from a native client unchanged.
  Future<void> logLeadActivity({
    required String leadId,
    required String actionType,
    String? description,
    String? updateStage,
    DateTime? nextFollowup,
    bool incrementDnp = false,
  }) async {
    try {
      await _http.postJson('/api/crm/lead-action', <String, dynamic>{
        'leadId': leadId,
        'actionType': actionType,
        if (description != null) 'description': description,
        if (updateStage != null) 'updateStage': updateStage,
        if (nextFollowup != null)
          'nextFollowup': nextFollowup.toIso8601String(),
        if (incrementDnp) 'incrementDnp': true,
      });
    } catch (e) {
      throw mapError(e);
    }
  }

  /// Persists the device's asset row after a direct-to-storage upload.
  ///
  /// `linkSessionId` is written into `assets.metadata` (a jsonb column that
  /// already exists) so an asset keeps its relationship to the task session
  /// that produced it, without any schema change.
  Future<NoboAsset?> createAssetRow({
    required String url,
    required AssetKind kind,
    String? projectId,
    String? caption,
    String? sessionId,
    Map<String, dynamic> extraMetadata = const <String, dynamic>{},
  }) async {
    try {
      final Map<String, dynamic> row = await _db
          .from('assets')
          .insert(<String, dynamic>{
            'user_id': _uid,
            'url': url,
            'type': kind.name,
            'status': 'Ready',
            if (caption != null) 'caption': caption,
            if (projectId != null) 'property_id': projectId,
            'metadata': <String, dynamic>{
              ...extraMetadata,
              if (sessionId != null) 'nobo_session_id': sessionId,
              'source': 'mobile',
            },
          })
          .select()
          .single();
      return NoboAsset.fromJson(row);
    } catch (e) {
      throw mapError(e);
    }
  }

  /// Places a VoIP call to a lead from the app.
  ///
  /// This is the same server-side dial the web app's VoIP softphone performs
  /// (`POST /api/voice/vobiz/agent-call`, `action: 'dial'`): it rings the lead's
  /// phone through the workspace's Vobiz DID and records + transcribes the call.
  /// The route is super-admin gated, so the UI only offers it to owners.
  Future<Map<String, dynamic>> dialVoip({
    required String phone,
    String? leadId,
  }) async {
    try {
      return await _http.postJson(
        '/api/voice/vobiz/agent-call',
        <String, dynamic>{
          'action': 'dial',
          'toPhone': phone,
          if (leadId != null) 'leadId': leadId,
          'sessionId': 'mobile-${DateTime.now().microsecondsSinceEpoch}',
        },
      );
    } catch (e) {
      throw mapError(e);
    }
  }

  /// Ends an in-progress VoIP call so the server finalises the record.
  Future<void> endVoip({required String callUuid, String? leadId}) async {
    try {
      await _http.postJson('/api/voice/vobiz/agent-call', <String, dynamic>{
        'action': 'hangup',
        'callUuid': callUuid,
        if (leadId != null) 'leadId': leadId,
      });
    } catch (e) {
      throw mapError(e);
    }
  }

  // ---------------------------------------------------------------------
  // Ads, WhatsApp and call data
  //
  // Same rule as everywhere else: filter `user_id` explicitly, because the core
  // tables' RLS is permissive. `whatsapp_messages` has no user_id column, so it
  // is scoped through its parent chat (whose RLS *is* genuinely owner-based).
  // ---------------------------------------------------------------------

  Future<List<NoboCampaign>> campaigns() async {
    try {
      final List<Map<String, dynamic>> rows = await _db
          .from('campaigns')
          .select()
          .eq('user_id', _uid)
          .order('created_at', ascending: false)
          .limit(100);
      return rows.map(NoboCampaign.fromJson).toList(growable: false);
    } catch (e) {
      throw mapError(e);
    }
  }

  Future<List<WhatsAppChat>> whatsappChats() async {
    try {
      final List<Map<String, dynamic>> rows = await _db
          .from('whatsapp_chats')
          .select()
          .eq('user_id', _uid)
          .order('updated_at', ascending: false)
          .limit(200);
      return rows.map(WhatsAppChat.fromJson).toList(growable: false);
    } catch (e) {
      throw mapError(e);
    }
  }

  Future<List<WhatsAppMessage>> whatsappMessages(String chatId) async {
    try {
      final List<Map<String, dynamic>> rows = await _db
          .from('whatsapp_messages')
          .select()
          .eq('chat_id', chatId)
          .order('created_at', ascending: true)
          .limit(300);
      return rows.map(WhatsAppMessage.fromJson).toList(growable: false);
    } catch (e) {
      throw mapError(e);
    }
  }

  Future<List<WhatsAppBroadcast>> whatsappBroadcasts() async {
    try {
      final List<Map<String, dynamic>> rows = await _db
          .from('whatsapp_broadcasts')
          .select()
          .eq('user_id', _uid)
          .order('created_at', ascending: false)
          .limit(100);
      return rows.map(WhatsAppBroadcast.fromJson).toList(growable: false);
    } catch (e) {
      throw mapError(e);
    }
  }

  Future<List<WhatsAppFlow>> whatsappFlows() async {
    try {
      final List<Map<String, dynamic>> rows = await _db
          .from('whatsapp_flows')
          .select()
          .eq('user_id', _uid)
          .order('created_at', ascending: false)
          .limit(200);
      return rows.map(WhatsAppFlow.fromJson).toList(growable: false);
    } catch (e) {
      throw mapError(e);
    }
  }

  Future<List<NoboCallLog>> callLogs({int limit = 100}) async {
    try {
      final List<Map<String, dynamic>> rows = await _db
          .from('call_logs')
          .select()
          .eq('user_id', _uid)
          .order('created_at', ascending: false)
          .limit(limit);
      return rows.map(NoboCallLog.fromJson).toList(growable: false);
    } catch (e) {
      throw mapError(e);
    }
  }

  // ---------------------------------------------------------------------
  // CEO tab
  //
  // The web app renders this on the server through `lib/agent/ceo-today.ts`.
  // A native client has no server render step, so the same four reads happen
  // here — concurrently, and with the same tolerant shape: a database that
  // predates the routines migration reports that fact rather than showing an
  // empty screen that looks like the owner switched everything off.
  // ---------------------------------------------------------------------

  Future<CeoToday> ceoToday({DateTime? now}) async {
    final DateTime today = now ?? DateTime.now();
    final String periodKey =
        '${today.year.toString().padLeft(4, '0')}-'
        '${today.month.toString().padLeft(2, '0')}-'
        '${today.day.toString().padLeft(2, '0')}';

    final String uid = _uid;

    final List<Object?> results = await Future.wait<Object?>(<Future<Object?>>[
      _db
          .from('profiles')
          .select('business_name, credits, calling_credits')
          .eq('id', uid)
          .maybeSingle()
          .then<Object?>((Object? v) => v)
          .catchError((Object _) => null),
      _db
          .from('business_routines')
          .select(
            'id, name, cadence, enabled, next_run_at, last_run_at, '
            'daily_credit_cap, approval_policy',
          )
          .eq('user_id', uid)
          .order('created_at', ascending: true)
          .then<Object?>((Object? v) => v)
          .catchError((Object _) => null),
      _db
          .from('agent_events')
          .select('id')
          .eq('user_id', uid)
          .eq('event_type', 'PENDING_ACTION_APPROVAL')
          .eq('status', 'pending')
          .limit(50)
          .then<Object?>((Object? v) => v)
          .catchError((Object _) => const <Object?>[]),
      _db
          .from('harness_sessions')
          .select('id')
          .eq('user_id', uid)
          .order('updated_at', ascending: false)
          .limit(50)
          .then<Object?>((Object? v) => v)
          .catchError((Object _) => const <Object?>[]),
    ]);

    final Map<String, dynamic>? profile = results[0] is Map<String, dynamic>
        ? results[0] as Map<String, dynamic>
        : null;

    final Object? rawRoutines = results[1];
    final bool needsMigration = rawRoutines is! List;
    final List<Map<String, dynamic>> routines = rawRoutines is List
        ? rawRoutines
              .whereType<Map<String, dynamic>>()
              .toList(growable: false)
        : const <Map<String, dynamic>>[];

    Map<String, dynamic>? todayRun;
    if (routines.isNotEmpty) {
      try {
        final List<Object?> ids = routines
            .map((Map<String, dynamic> r) => r['id'])
            .whereType<Object>()
            .toList(growable: false);
        if (ids.isNotEmpty) {
          final Map<String, dynamic>? run = await _db
              .from('routine_runs')
              .select(
                'id, period_key, status, digest, credits_spent, error, '
                'created_at',
              )
              .inFilter('routine_id', ids)
              .eq('period_key', periodKey)
              .maybeSingle();
          todayRun = run;
        }
      } catch (e) {
        // No routines table yet, or no run for today — both are normal.
        debugPrint('ceoToday run lookup: $e');
      }
    }

    final int pendingApprovals = results[2] is List
        ? (results[2] as List<Object?>).length
        : 0;
    final int activeSessions = results[3] is List
        ? (results[3] as List<Object?>).length
        : 0;

    return CeoToday.fromParts(
      profile: profile,
      routines: routines,
      todayRun: todayRun,
      pendingApprovals: pendingApprovals,
      activeSessions: activeSessions,
      needsMigration: needsMigration,
      now: today,
    );
  }

  // ---------------------------------------------------------------------
  // Catalog (properties) mutations
  //
  // These go straight to PostgREST with the user's JWT, which is what the web
  // app's own client-side code does for this table. `properties` carries a
  // permissive RLS policy for authenticated users, so the app must set `user_id`
  // itself — and every update/delete below is additionally scoped by it, so a
  // request can never touch another tenant's row.
  // ---------------------------------------------------------------------

  Future<NoboProject> createProject({
    required String title,
    String? address,
    num? price,
    String? description,
    String? propertyType,
    String? imageUrl,
    String? youtubeUrl,
    bool showOnLandingPage = true,
  }) async {
    try {
      final Map<String, dynamic> row = await _db
          .from('properties')
          .insert(<String, dynamic>{
            'user_id': _uid,
            'title': title.trim(),
            if (address != null && address.trim().isNotEmpty)
              'address': address.trim(),
            // `price` is a text column; storing the bare number keeps it
            // parseable for display while remaining valid for the web app.
            if (price != null && price > 0) 'price': price.toString(),
            if (description != null && description.trim().isNotEmpty)
              'description': description.trim(),
            if (propertyType != null && propertyType.trim().isNotEmpty)
              'property_type': propertyType.trim(),
            if (imageUrl != null && imageUrl.trim().isNotEmpty)
              'image_url': imageUrl.trim(),
            if (youtubeUrl != null && youtubeUrl.trim().isNotEmpty)
              'youtube_url': youtubeUrl.trim(),
            'status': 'active',
            'auto_generate': false,
            'show_on_landing_page': showOnLandingPage,
          })
          .select()
          .single();
      return NoboProject.fromJson(row);
    } catch (e) {
      throw mapError(e);
    }
  }

  Future<void> updateProject(
    String id, {
    String? title,
    String? address,
    num? price,
    String? description,
    String? propertyType,
    String? imageUrl,
    String? youtubeUrl,
    bool? showOnLandingPage,
  }) async {
    try {
      await _db
          .from('properties')
          .update(<String, dynamic>{
            if (title != null) 'title': title.trim(),
            if (address != null) 'address': address.trim(),
            if (price != null) 'price': price.toString(),
            if (description != null) 'description': description.trim(),
            if (propertyType != null) 'property_type': propertyType.trim(),
            if (imageUrl != null) 'image_url': imageUrl.trim(),
            // An empty string is a deliberate clear here: the edit sheet's
            // YouTube field is emptied by deleting its text, and the web app
            // stores that as no video at all.
            if (youtubeUrl != null) 'youtube_url': youtubeUrl.trim(),
            if (showOnLandingPage != null)
              'show_on_landing_page': showOnLandingPage,
          })
          .eq('user_id', _uid)
          .eq('id', id);
    } catch (e) {
      throw mapError(e);
    }
  }

  Future<void> deleteProject(String id) async {
    try {
      await _db.from('properties').delete().eq('user_id', _uid).eq('id', id);
    } catch (e) {
      throw mapError(e);
    }
  }

  /// Removes a lead. Scoped by user_id so it can never reach another tenant.
  Future<void> deleteLead(String id) async {
    try {
      await _db.from('leads').delete().eq('user_id', _uid).eq('id', id);
    } catch (e) {
      throw mapError(e);
    }
  }

  /// Requests a presigned R2 upload URL, then uploads the bytes and records the
  /// new asset. This is the same two-step flow the web app uses.
  Future<String> uploadAsset({
    required List<int> bytes,
    required String fileName,
    required String contentType,
    String folder = 'mobile-uploads',
  }) async {
    try {
      final Map<String, dynamic> signed = await _http.postJson(
        '/api/upload/sign',
        <String, dynamic>{
          'fileName': fileName,
          'fileType': contentType,
          'folder': folder,
        },
      );
      final String? signedUrl = signed['signedUrl'] as String?;
      final String? publicUrl = signed['publicUrl'] as String?;
      if (signedUrl == null || publicUrl == null) {
        throw const NoboFailure(
          NoboFailureKind.server,
          'The upload could not be prepared.',
        );
      }
      await _http.putBytes(
        signedUrl,
        bytes,
        contentType: contentType,
      );
      return publicUrl;
    } catch (e) {
      throw mapError(e);
    }
  }

  /// Persists the catalog card's automation switches.
  Future<void> setProjectFlags(
    String id, {
    bool? autoGenerate,
    bool? showOnLandingPage,
  }) async {
    try {
      await _db
          .from('properties')
          .update(<String, dynamic>{
            if (autoGenerate != null) 'auto_generate': autoGenerate,
            if (showOnLandingPage != null)
              'show_on_landing_page': showOnLandingPage,
          })
          .eq('user_id', _uid)
          .eq('id', id);
    } catch (e) {
      throw mapError(e);
    }
  }

  /// A product's YouTube link, for the edit form to prefill.
  ///
  /// [NoboProject] and `ProjectSeed` stay narrow on purpose — every screen pays
  /// for every field they carry — so the one column the catalog's edit modal
  /// needs beyond them is read on demand, when that sheet actually opens.
  Future<String?> projectYoutubeUrl(String id) async {
    try {
      final Map<String, dynamic>? row = await _db
          .from('properties')
          .select('youtube_url')
          .eq('user_id', _uid)
          .eq('id', id)
          .maybeSingle();
      final Object? raw = row == null ? null : row['youtube_url'];
      if (raw is! String) return null;
      final String trimmed = raw.trim();
      return trimmed.isEmpty ? null : trimmed;
    } catch (e) {
      // A deployment whose `properties` predates the column simply has no video.
      debugPrint('projectYoutubeUrl: $e');
      return null;
    }
  }

  /// The public catalog link the web page's "Copy Public Catalog Link" copies.
  ///
  /// `handleCopyFilteredLink` in `app/dashboard/page.tsx` prefers the account's
  /// custom domain (`https://<custom_domain>/properties`) and falls back to the
  /// shared, owner-scoped catalog (`https://app.nobogent.com/shared/<owner>/properties`),
  /// carrying the current search as `?q=`. The owner is the workspace that pays,
  /// not the viewer — an agent shares their agency's catalog, exactly as the web
  /// page resolves it through `workspaceOwnerId`.
  ///
  /// A missing or unreadable `custom_domain` is not an error: the shared link is
  /// the documented fallback, so this only ever fails if the owner cannot be
  /// resolved at all.
  Future<String> catalogShareUrl({String? query}) async {
    final String owner = await workspaceOwnerId();

    String? domain;
    try {
      final Map<String, dynamic>? row = await _db
          .from('profiles')
          .select('custom_domain')
          .eq('id', owner)
          .maybeSingle();
      final Object? raw = row == null ? null : row['custom_domain'];
      if (raw is String && raw.trim().isNotEmpty) {
        domain = raw
            .trim()
            .replaceFirst(RegExp('^https?://'), '')
            .replaceAll(RegExp(r'/+$'), '');
      }
    } catch (e) {
      debugPrint('catalogShareUrl: no custom domain readable: $e');
    }

    final String search = (query ?? '').trim();
    final String suffix = search.isEmpty
        ? ''
        : '?q=${Uri.encodeQueryComponent(search)}';

    if (domain != null && domain.isNotEmpty) {
      return 'https://$domain/properties$suffix';
    }
    return 'https://app.nobogent.com/shared/$owner/properties$suffix';
  }

  /// Sends a WhatsApp text reply through the existing backend route, which makes
  /// the Meta Cloud API call and persists the outbound message.
  Future<void> sendWhatsAppText({
    required String chatId,
    required String text,
  }) async {
    try {
      await _http.postJson('/api/whatsapp/chat', <String, dynamic>{
        'chatId': chatId,
        'messageText': text.trim(),
      });
    } catch (e) {
      throw mapError(e);
    }
  }

  /// Soft-fails: callers may be offline; never block the UI on this.
  Future<void> safeMarkRead(String id) async {
    try {
      await markNotificationRead(id);
    } catch (e) {
      debugPrint('markRead failed: $e');
    }
  }

  // ---------------------------------------------------------------------
  // File manager (assets table)
  //
  // The web app's FileManagerDrawer reads and writes these rows directly from
  // the browser. A native client does the same here — through PostgREST with
  // the owner's JWT — and every write carries `.eq('user_id', _uid)` for the
  // same reason the reads do: `assets` RLS is permissive, so an id-only delete
  // would reach another tenant's file.
  // ---------------------------------------------------------------------

  /// Deletes one library row.
  ///
  /// Row only: the object in R2 storage is left alone, exactly as the web
  /// drawer behaves, so a mistaken delete never destroys the original file.
  Future<void> deleteAsset(String id) async {
    try {
      await _db.from('assets').delete().eq('user_id', _uid).eq('id', id);
    } catch (e) {
      throw mapError(e);
    }
  }

  /// Renames an asset's caption — the only human-editable label the `assets`
  /// table has, and what every picker shows as the file's name.
  Future<void> renameAssetCaption(String id, String caption) async {
    try {
      await _db
          .from('assets')
          .update(<String, dynamic>{'caption': caption.trim()})
          .eq('user_id', _uid)
          .eq('id', id);
    } catch (e) {
      throw mapError(e);
    }
  }

  /// The two `assets.metadata` keys the file manager groups and labels by:
  /// `folder` and `sizeBytes`.
  ///
  /// `AssetSeed` deliberately carries only what every screen needs, so folders
  /// and byte sizes are fetched separately rather than widening the seed. Only
  /// those two keys are read, and a missing or malformed `metadata` object is
  /// reported as "no folder, no size" instead of failing the whole read.
  Future<Map<String, ({String? folder, int? sizeBytes})>>
  assetFileMeta() async {
    try {
      final List<Map<String, dynamic>> rows = await _db
          .from('assets')
          .select('id, metadata')
          .eq('user_id', _uid)
          .limit(300);
      final Map<String, ({String? folder, int? sizeBytes})> out =
          <String, ({String? folder, int? sizeBytes})>{};
      for (final Map<String, dynamic> row in rows) {
        final Object? rawId = row['id'];
        if (rawId is! String || rawId.isEmpty) continue;
        final Object? rawMeta = row['metadata'];
        final Map<String, dynamic> meta = rawMeta is Map<String, dynamic>
            ? rawMeta
            : const <String, dynamic>{};
        final Object? rawFolder = meta['folder'];
        final String folder = rawFolder is String ? rawFolder.trim() : '';
        final Object? rawSize = meta['sizeBytes'];
        final int? sizeBytes = rawSize is num
            ? rawSize.toInt()
            : (rawSize is String ? int.tryParse(rawSize) : null);
        out[rawId] = (
          folder: folder.isEmpty ? null : folder,
          sizeBytes: sizeBytes,
        );
      }
      return out;
    } catch (e) {
      throw mapError(e);
    }
  }

  // ---------------------------------------------------------------------
  // Saved audience groups
  //
  // Building, listing and counting an audience all happen in the Next.js
  // routes (`/api/audiences`, `/api/audiences/count`,
  // `/api/crm/audiences/metadata`) because membership is decided across every
  // lead in the tenant, which is not something a client should compute. Only
  // removal has no route this client can reach: `NoboHttp` has no DELETE verb.
  // ---------------------------------------------------------------------

  /// Removes a saved audience group.
  ///
  /// A group is one `automations` row titled `Audience-Group: <name>`, and the
  /// web app's `DELETE /api/audiences?id=…` route deletes exactly that row —
  /// the leads the group selected are left untouched, tags included. The table
  /// has a per-owner tenant policy, so the delete is scoped by `user_id` like
  /// every other write here and can never reach another tenant's group.
  Future<void> deleteAudienceGroup(String id) async {
    try {
      await _db.from('automations').delete().eq('user_id', _uid).eq('id', id);
    } catch (e) {
      throw mapError(e);
    }
  }

  // ---------------------------------------------------------------------
  // Team, plan and credits
  //
  // The web dashboard reads all three through its own Next.js routes rather than
  // from PostgREST, and the reason applies here too: `profiles` carries the plan,
  // both credit balances and the role, and the live UPDATE policy on that table
  // permits columns the product deliberately protects — `app/api/profile/update`
  // refuses `credits`, `subscription_plan`, `subscription_status`, `role`,
  // `parent_id` and `agency_id` by name. So a plan or a seat can only be changed
  // by a route that has decided it may, never by a client that asks.
  //
  // The team *read* prefers `/api/team` for a second reason: that route resolves
  // `is_disabled` from the auth directory as well as the profile row, and an
  // account can be banned at the auth level while its profile still looks active.
  // ---------------------------------------------------------------------

  /// Who owns the team, the plan and the credits for the signed-in account.
  ///
  /// A field agent works inside somebody else's workspace, so its team, plan and
  /// ledger are the parent's — the same resolution the web team, billing and
  /// usage pages perform before they ask for anything.
  Future<String> workspaceOwnerId() async {
    final NoboProfile? me = await profile();
    if (me == null) return _uid;
    if (me.role.toLowerCase() == 'agent') {
      return me.parentId ?? me.agencyId ?? me.id;
    }
    return me.id;
  }

  /// The `profiles` rows that make up a workspace's team.
  ///
  /// There is no team table: a member is a profile whose `parent_id` — or, for
  /// the newer agency links, `agency_id` — points at the owner. Pass [adminId]
  /// when the caller already knows which workspace it is looking at, so this does
  /// not have to fetch the viewer's own row first.
  ///
  /// `/api/team` is tried first — the web page's primary path, and the only place
  /// that knows an account is disabled at the auth level. If that route is
  /// unreachable, the web page's own PostgREST fallback runs instead, so a
  /// deployment without the route still shows the team.
  Future<List<Map<String, dynamic>>> teamMembers({String? adminId}) async {
    final String owner = adminId ?? await workspaceOwnerId();

    try {
      final Map<String, dynamic> json = await _http.getJson(
        '/api/team',
        query: <String, String>{'adminId': owner},
      );
      final Object? team = json['team'];
      if (team is List) {
        return team.whereType<Map<String, dynamic>>().toList(growable: false);
      }
    } catch (e) {
      debugPrint('teamMembers: /api/team unavailable, reading profiles: $e');
    }

    try {
      final List<Map<String, dynamic>> rows = await _db
          .from('profiles')
          .select(
            'id, email, full_name, business_name, role, parent_id, agency_id, '
            'contact_number, avatar_url, created_at, is_disabled',
          )
          .or('parent_id.eq.$owner,agency_id.eq.$owner')
          .inFilter('role', <String>['admin', 'agent'])
          .order('created_at', ascending: false);
      return rows;
    } catch (e) {
      throw mapError(e);
    }
  }

  /// Adds a teammate — the web team page's "Add Member".
  ///
  /// Creating a login, linking it to this workspace and enforcing the plan's seat
  /// limit are all decisions that belong on the server (`POST /api/team`), so this
  /// posts there and lets the route's message through unchanged: "your plan limits
  /// you to N team members" is the answer the owner needs, not a generic failure.
  Future<void> addTeamMember({
    required String email,
    required String password,
    required String fullName,
    String role = 'agent',
    String? adminId,
  }) async {
    try {
      final String owner = adminId ?? await workspaceOwnerId();
      await _http.postJson('/api/team', <String, dynamic>{
        'adminId': owner,
        'email': email.trim().toLowerCase(),
        'password': password,
        'fullName': fullName.trim(),
        'role': role,
      });
    } catch (e) {
      throw mapError(e);
    }
  }

  /// The plan, both credit wallets, the quotas and the ledger in one read.
  ///
  /// `/api/subscription/usage` is the only place that resolves a member up to the
  /// workspace that actually pays, resolves the plan's limits, separates the voice
  /// wallet (`calling_credits`) from the AI credits, and pages the
  /// `credit_transactions` ledger. Rebuilding those figures from `profiles` in the
  /// app would drift from what the web dashboard shows.
  Future<Map<String, dynamic>> subscriptionUsage({
    int page = 1,
    int limit = 10,
  }) async {
    try {
      return await _http.getJson(
        '/api/subscription/usage',
        query: <String, String>{'page': '$page', 'limit': '$limit'},
      );
    } catch (e) {
      throw mapError(e);
    }
  }

  // ---------------------------------------------------------------------
  // Plugins, reference library, skills and the landing-page feed
  //
  // Four settings pages whose web implementations read `profiles`,
  // `reference_creatives`, `agent_skills` and `posts`. Two steps also need a
  // Next.js route that holds a secret (`/api/upload/sign` for R2,
  // `/api/feed/notify` for web push); those stay on the server. Every plain row
  // follows the rule the rest of this file follows: carry `.eq('user_id', _uid)`
  // on the read and on the write, because RLS on the tenant tables is
  // permissive and the application has to scope itself.
  // ---------------------------------------------------------------------

  /// The webhook credentials the Plugins page renders.
  ///
  /// The 99acres token is a column of its own; Housing.com and Magicbricks keep
  /// theirs inside `profiles.badges` behind a `__WEBHOOK_TOKEN_*__:` prefix —
  /// the same encoding the web page and the webhook routes share. `badges` also
  /// carries unrelated payloads (pipeline stages), so only those two prefixes
  /// are read.
  Future<
    ({
      String role,
      String businessName,
      String email,
      String? token99acres,
      String? housingToken,
      String? magicbricksToken,
    })
  >
  integrationCredentials() async {
    try {
      final Map<String, dynamic>? row = await _db
          .from('profiles')
          .select('role, business_name, email, badges, webhook_token_99acres')
          .eq('id', _uid)
          .maybeSingle();

      final Object? rawBadges = row == null ? null : row['badges'];
      final List<String> badges = rawBadges is List
          ? rawBadges.whereType<String>().toList(growable: false)
          : const <String>[];

      String? tokenAfter(String prefix) {
        for (final String badge in badges) {
          if (badge.startsWith(prefix)) {
            final String token = badge.substring(prefix.length).trim();
            return token.isEmpty ? null : token;
          }
        }
        return null;
      }

      final Object? raw99 = row == null ? null : row['webhook_token_99acres'];
      final Object? rawRole = row == null ? null : row['role'];
      final Object? rawBusiness = row == null ? null : row['business_name'];
      final Object? rawEmail = row == null ? null : row['email'];

      return (
        role: rawRole is String && rawRole.isNotEmpty ? rawRole : 'client',
        businessName: rawBusiness is String ? rawBusiness : '',
        email: rawEmail is String ? rawEmail : '',
        token99acres: raw99 is String && raw99.trim().isNotEmpty
            ? raw99.trim()
            : null,
        housingToken: tokenAfter('__WEBHOOK_TOKEN_HOUSING__:'),
        magicbricksToken: tokenAfter('__WEBHOOK_TOKEN_MAGICBRICKS__:'),
      );
    } catch (e) {
      throw mapError(e);
    }
  }

  /// The signed-in account's role, as the web pages read it for their guards.
  ///
  /// Defaults to `client` rather than throwing: a missing profile should not turn
  /// a settings screen into an error page.
  Future<String> accountRole() async {
    try {
      final Map<String, dynamic>? row = await _db
          .from('profiles')
          .select('role')
          .eq('id', _uid)
          .maybeSingle();
      final Object? raw = row == null ? null : row['role'];
      return raw is String && raw.isNotEmpty ? raw : 'client';
    } catch (e) {
      throw mapError(e);
    }
  }

  /// The tenant's reference creatives — the brand and design references the AI
  /// imitates when it writes copy or art direction.
  ///
  /// [sharedShelf] mirrors the web page's super-admin branch: that account's
  /// library *is* the shared shelf (`user_id IS NULL`), while every other account
  /// only ever sees its own rows. The two are never mixed, which is the point — a
  /// tenant must not imitate another business's styling.
  Future<List<({String id, String category, String url, DateTime? createdAt})>>
  referenceCreatives({bool sharedShelf = false}) async {
    try {
      var query = _db.from('reference_creatives').select();
      query = sharedShelf
          ? query.isFilter('user_id', null)
          : query.eq('user_id', _uid);
      final List<Map<String, dynamic>> rows = await query
          .order('created_at', ascending: false)
          .limit(400);
      return rows.map(_referenceFromRow).toList(growable: false);
    } catch (e) {
      throw mapError(e);
    }
  }

  /// Records one uploaded reference. The bytes are already in R2 by this point
  /// (`uploadAsset`); this is the row the library reads back.
  Future<({String id, String category, String url, DateTime? createdAt})>
  createReferenceCreative({
    required String category,
    required String url,
    bool sharedShelf = false,
  }) async {
    try {
      final Map<String, dynamic> row = await _db
          .from('reference_creatives')
          .insert(<String, dynamic>{
            'category': category,
            'url': url,
            'user_id': sharedShelf ? null : _uid,
          })
          .select()
          .single();
      return _referenceFromRow(row);
    } catch (e) {
      throw mapError(e);
    }
  }

  /// Deletes one reference row. The stored object is left alone, exactly as the
  /// web page's delete behaves — it never touches R2 either.
  Future<void> deleteReferenceCreative(
    String id, {
    bool sharedShelf = false,
  }) async {
    try {
      if (sharedShelf) {
        await _db
            .from('reference_creatives')
            .delete()
            .isFilter('user_id', null)
            .eq('id', id);
      } else {
        await _db
            .from('reference_creatives')
            .delete()
            .eq('user_id', _uid)
            .eq('id', id);
      }
    } catch (e) {
      throw mapError(e);
    }
  }

  ({String id, String category, String url, DateTime? createdAt})
  _referenceFromRow(Map<String, dynamic> row) {
    final Object? rawId = row['id'];
    final Object? rawCategory = row['category'];
    final Object? rawUrl = row['url'];
    final Object? rawCreated = row['created_at'];
    return (
      id: rawId is String ? rawId : '',
      category: rawCategory is String ? rawCategory : 'premium',
      url: rawUrl is String ? rawUrl : '',
      createdAt: rawCreated is String
          ? DateTime.tryParse(rawCreated)?.toLocal()
          : null,
    );
  }

  /// The posts the workspace's public landing-page feed shows, newest first.
  Future<
    List<
      ({
        String id,
        String title,
        String content,
        String? imageUrl,
        String? linkUrl,
        String? youtubeUrl,
        DateTime? createdAt,
      })
    >
  >
  feedPosts({int limit = 100}) async {
    try {
      final List<Map<String, dynamic>> rows = await _db
          .from('posts')
          .select()
          .eq('user_id', _uid)
          .order('created_at', ascending: false)
          .limit(limit);
      return rows.map(_postFromRow).toList(growable: false);
    } catch (e) {
      throw mapError(e);
    }
  }

  /// Publishes one feed post. The image, if there is one, is uploaded first by
  /// the caller; `status: 'published'` is what the anonymous catalogue page
  /// filters on, so anything else is invisible to visitors.
  Future<
    ({
      String id,
      String title,
      String content,
      String? imageUrl,
      String? linkUrl,
      String? youtubeUrl,
      DateTime? createdAt,
    })
  >
  createFeedPost({
    required String title,
    required String content,
    String? imageUrl,
    String? linkUrl,
    String? youtubeUrl,
  }) async {
    try {
      final Map<String, dynamic> row = await _db
          .from('posts')
          .insert(<String, dynamic>{
            'user_id': _uid,
            // The web form defaults an untitled post to "Update".
            'title': title.trim().isEmpty ? 'Update' : title.trim(),
            'content': content.trim(),
            'image_url': imageUrl,
            'link_url': (linkUrl?.trim().isEmpty ?? true)
                ? null
                : linkUrl!.trim(),
            'youtube_url': (youtubeUrl?.trim().isEmpty ?? true)
                ? null
                : youtubeUrl!.trim(),
            'status': 'published',
          })
          .select()
          .single();
      return _postFromRow(row);
    } catch (e) {
      throw mapError(e);
    }
  }

  Future<void> deleteFeedPost(String id) async {
    try {
      await _db.from('posts').delete().eq('user_id', _uid).eq('id', id);
    } catch (e) {
      throw mapError(e);
    }
  }

  /// Asks the backend to push a new post to the workspace's PWA subscribers.
  ///
  /// This is the one step that needs the server: `push_subscriptions` and the
  /// VAPID private key are service-role only. The web app treats it as
  /// best-effort too — the post is published whether or not the push lands.
  Future<void> notifyFeedSubscribers({required String postId}) async {
    try {
      await _http.postJson('/api/feed/notify', <String, dynamic>{
        'postId': postId,
        'ownerId': _uid,
      });
    } catch (e) {
      throw mapError(e);
    }
  }

  ({
    String id,
    String title,
    String content,
    String? imageUrl,
    String? linkUrl,
    String? youtubeUrl,
    DateTime? createdAt,
  })
  _postFromRow(Map<String, dynamic> row) {
    String? text(Object? value) {
      if (value is! String) return null;
      final String trimmed = value.trim();
      return trimmed.isEmpty ? null : trimmed;
    }

    final Object? rawId = row['id'];
    final Object? rawCreated = row['created_at'];
    return (
      id: rawId is String ? rawId : '',
      title: text(row['title']) ?? 'Update',
      content: text(row['content']) ?? '',
      imageUrl: text(row['image_url']),
      linkUrl: text(row['link_url']),
      youtubeUrl: text(row['youtube_url']),
      createdAt: rawCreated is String
          ? DateTime.tryParse(rawCreated)?.toLocal()
          : null,
    );
  }

  /// Switches one of the account's own skills on or off.
  ///
  /// The web page PATCHes `/api/agent/skills` for this. `NoboHttp` has no PATCH
  /// verb, so the same row update is applied directly: `agent_skills` scopes
  /// every write to `auth.uid() = user_id`, and the id is additionally filtered
  /// by `user_id` here — which is exactly what the route does server side. No
  /// permission is bypassed; the row is already the caller's own.
  Future<void> setAgentSkillEnabled(String id, {required bool enabled}) async {
    try {
      await _db
          .from('agent_skills')
          .update(<String, dynamic>{'enabled': enabled})
          .eq('user_id', _uid)
          .eq('id', id);
    } catch (e) {
      throw mapError(e);
    }
  }

  /// Removes one of the account's own skills, scoped the same way.
  Future<void> deleteAgentSkill(String id) async {
    try {
      await _db.from('agent_skills').delete().eq('user_id', _uid).eq('id', id);
    } catch (e) {
      throw mapError(e);
    }
  }

  // ---------------------------------------------------------------------
  // Automations Suite and WhatsApp automation
  //
  // Three stores, and a reason for each:
  //
  // * A **flow** — what `/dashboard/automations` lists — is one `automations`
  //   row titled `Flow: <name>` whose `description` is the JSON document the
  //   scheduler executes. `GET /api/flows` reads that row and `PUT /api/flows`
  //   rewrites it, always filtered on `user_id`. `NoboHttp` has no PUT verb, so
  //   the one thing this client changes — the on/off flag — is written here
  //   with the same `user_id` scope the route uses, exactly as the skills
  //   switch above does. Nothing else in the row is touched, so a flow's steps
  //   and trigger survive a toggle untouched.
  // * A **reply automation** is one `whatsapp_flows` row: an approved template
  //   plus the delay before it goes out. Same story — the route PUTs it, this
  //   app writes the single column it offers.
  // * A **broadcast's** progress lives in the sender's own counter columns
  //   (`total_recipients`, `sent_count`, `failed_count`, `pending_count`,
  //   `blocked_count`, `pause_reason`), which the seed shape deliberately does
  //   not carry. A phone still has to say "122 of 16,317 sent, and here is why
  //   it stopped", so the raw rows are exposed and shaped by the screen.
  //
  // The two row readers return the record unparsed, like [assetFileMeta], so
  // the flow document and the counter columns are read in one place instead of
  // growing a second shared model for them.
  // ---------------------------------------------------------------------

  /// Every flow the Automations Suite lists, newest first, unparsed.
  ///
  /// The `Flow:` title prefix is matched in Dart rather than through a `like`
  /// filter: the web app writes `Flow: ` with a space and older rows carry none,
  /// and a LIKE pattern that gets the spacing wrong returns nothing at all — an
  /// empty list that reads as "you have no automations".
  Future<List<Map<String, dynamic>>> automationFlowRows() async {
    try {
      final List<Map<String, dynamic>> rows = await _db
          .from('automations')
          .select()
          .eq('user_id', _uid)
          .order('created_at', ascending: false)
          .limit(200);
      return rows
          .where((Map<String, dynamic> row) {
            final Object? title = row['title'];
            return title is String && title.trimLeft().startsWith('Flow:');
          })
          .toList(growable: false);
    } catch (e) {
      throw mapError(e);
    }
  }

  /// Switches one flow on or off — the pause/activate control the web app's
  /// Automations Suite offers on every card.
  Future<void> setAutomationFlowActive(String id, bool active) async {
    try {
      await _db
          .from('automations')
          .update(<String, dynamic>{'is_active': active})
          .eq('user_id', _uid)
          .eq('id', id);
    } catch (e) {
      throw mapError(e);
    }
  }

  /// Deletes a flow, which is what `DELETE /api/flows?id=…` does: the row goes
  /// and the leads the flow touched are left alone.
  Future<void> deleteAutomationFlow(String id) async {
    try {
      await _db.from('automations').delete().eq('user_id', _uid).eq('id', id);
    } catch (e) {
      throw mapError(e);
    }
  }

  /// WhatsApp broadcast campaigns with the sender's progress counters, newest
  /// first, unparsed.
  Future<List<Map<String, dynamic>>> whatsappBroadcastRows() async {
    try {
      return await _db
          .from('whatsapp_broadcasts')
          .select()
          .eq('user_id', _uid)
          .order('created_at', ascending: false)
          .limit(50);
    } catch (e) {
      throw mapError(e);
    }
  }

  /// The saved WhatsApp reply automations (`whatsapp_flows`), newest first,
  /// unparsed — the list needs `delay_minutes` and `campaign_name`, which the
  /// seed shape drops.
  Future<List<Map<String, dynamic>>> whatsappAutomationRows() async {
    try {
      return await _db
          .from('whatsapp_flows')
          .select()
          .eq('user_id', _uid)
          .order('created_at', ascending: false)
          .limit(200);
    } catch (e) {
      throw mapError(e);
    }
  }

  /// Starts or stops one reply automation.
  Future<void> setWhatsAppAutomationActive(String id, bool active) async {
    try {
      await _db
          .from('whatsapp_flows')
          .update(<String, dynamic>{'is_active': active})
          .eq('user_id', _uid)
          .eq('id', id);
    } catch (e) {
      throw mapError(e);
    }
  }

  /// Removes one reply automation — `DELETE /api/whatsapp/flows?id=…`.
  Future<void> deleteWhatsAppAutomation(String id) async {
    try {
      await _db
          .from('whatsapp_flows')
          .delete()
          .eq('user_id', _uid)
          .eq('id', id);
    } catch (e) {
      throw mapError(e);
    }
  }

  // ---------------------------------------------------------------------
  // CRM lead modals
  //
  // The four modals a lead card opens on the web read and write exactly these
  // places, so the phone calls exactly these places:
  //
  // * the history timeline is the `lead_history` table (the web's
  //   LeadHistoryModal queries it from the browser),
  // * the follow-up form is `POST /api/crm/followup` — not `lead-action`,
  //   because that route is the one that writes the follow-up counters, the
  //   next-action fields, the reminder and its own history row,
  // * call feedback is `POST /api/crm/lead-action` with the extra `outcome`
  //   field, and
  // * the ad creative is `GET /api/meta-ads/video-source`.
  //
  // Both POST routes authenticate with the same Supabase bearer token the rest
  // of this file uses, so they work from a native client unchanged.
  // ---------------------------------------------------------------------

  /// The lead's audit timeline, newest first.
  ///
  /// Scoped by `lead_id` only — deliberately. `lead_history.user_id` is the
  /// *actor*, so filtering on it would hide a teammate's follow-ups in a shared
  /// workspace, and the lead id itself always comes from `leads`, which every
  /// screen already reads with `.eq('user_id', _uid)`.
  Future<List<Map<String, dynamic>>> leadHistory({
    required String leadId,
    int limit = 100,
  }) async {
    try {
      return await _db
          .from('lead_history')
          .select()
          .eq('lead_id', leadId)
          .order('created_at', ascending: false)
          .limit(limit);
    } catch (e) {
      throw mapError(e);
    }
  }

  /// Actor ids → display names, so the timeline can say *who* logged an action.
  ///
  /// Best-effort: `profiles` is owner-scoped, so a lookup that the policy
  /// refuses returns no names rather than failing the whole timeline. The
  /// timeline then falls back to the names its own rows carry.
  Future<Map<String, String>> profileNames(Iterable<String> ids) async {
    final List<String> wanted = ids
        .map((String id) => id.trim())
        .where((String id) => id.isNotEmpty)
        .toSet()
        .toList(growable: false);
    if (wanted.isEmpty) return const <String, String>{};

    try {
      final List<Map<String, dynamic>> rows = await _db
          .from('profiles')
          .select('id, full_name, business_name, email')
          .inFilter('id', wanted);
      final Map<String, String> out = <String, String>{};
      for (final Map<String, dynamic> row in rows) {
        final Object? rawId = row['id'];
        if (rawId is! String || rawId.isEmpty) continue;
        for (final String key in <String>[
          'full_name',
          'business_name',
          'email',
        ]) {
          final Object? raw = row[key];
          if (raw is! String || raw.trim().isEmpty) continue;
          final String name = key == 'email'
              ? raw.trim().split('@').first
              : raw.trim();
          if (name.isEmpty) continue;
          out[rawId] = name;
          break;
        }
      }
      return out;
    } catch (e) {
      debugPrint('profileNames: $e');
      return const <String, String>{};
    }
  }

  /// Saves the Update Followup form — `POST /api/crm/followup`.
  ///
  /// [followupAt] is sent as the local wall-clock time (`yyyy-MM-ddTHH:mm`),
  /// which is exactly what the web form's `datetime-local` input submits and
  /// what the route stores on the history row, while [nextActionAt] is sent as
  /// UTC ISO because that is what the route compares against "now" when it
  /// schedules the reminder.
  ///
  /// [writeId] is the web form's idempotency key: the route records it on the
  /// lead and acknowledges a repeat instead of writing a second follow-up.
  Future<void> updateLeadFollowup({
    required String leadId,
    required String stage,
    required DateTime followupAt,
    bool isDnp = false,
    String followupType = 'Call',
    String? clientStatus,
    String? propertyId,
    String? budget,
    String? remarks,
    String? nextRemarks,
    DateTime? nextActionAt,
    String? nextActionType,
    bool remindMe = true,
    String? writeId,
  }) async {
    final String? uid = _auth.currentUser?.id;
    try {
      await _http.postJson('/api/crm/followup', <String, dynamic>{
        'action': 'update_followup',
        'leadId': leadId,
        'isDnp': isDnp,
        'followupType': followupType,
        'followupDate': _localIso(followupAt),
        'leadStatus': stage,
        'pipelineStage': stage,
        if (clientStatus != null) 'clientStatus': clientStatus,
        if (propertyId != null && propertyId.isNotEmpty)
          'propertyId': propertyId,
        if (budget != null && budget.isNotEmpty) 'budget': budget,
        'remarks': (remarks ?? '').trim(),
        if (nextRemarks != null && nextRemarks.trim().isNotEmpty)
          'nextActionRemark': nextRemarks.trim(),
        if (nextRemarks != null && nextRemarks.trim().isNotEmpty)
          'nextRemarks': nextRemarks.trim(),
        'nextActionDate': nextActionAt?.toUtc().toIso8601String(),
        'nextActionType': nextActionAt == null
            ? null
            : (nextActionType ?? 'Call'),
        'remindMe': nextActionAt != null && remindMe,
        if (writeId != null) 'writeId': writeId,
        if (uid != null) 'userId': uid,
      });
    } catch (e) {
      throw mapError(e);
    }
  }

  /// Logs the outcome of a call — `POST /api/crm/lead-action`.
  ///
  /// The same route [logLeadActivity] posts to, carrying the `outcome` field the
  /// call-feedback modal sets: the route writes it to `leads.last_call_status`,
  /// which is what the CRM's "Last call" column and its retry logic read. A DNP
  /// outcome also increments the lead's DNP counter.
  Future<void> logLeadCallFeedback({
    required String leadId,
    required String outcome,
    String? description,
    String? updateStage,
    DateTime? nextFollowup,
    bool incrementDnp = false,
  }) async {
    try {
      await _http.postJson('/api/crm/lead-action', <String, dynamic>{
        'leadId': leadId,
        'actionType': outcome.toUpperCase() == 'DNP' ? 'DNP' : 'CALL_FEEDBACK',
        'outcome': outcome,
        if (description != null) 'description': description,
        if (updateStage != null && updateStage.trim().isNotEmpty)
          'updateStage': updateStage.trim(),
        if (nextFollowup != null)
          'nextFollowup': nextFollowup.toUtc().toIso8601String(),
        if (incrementDnp) 'incrementDnp': true,
      });
    } catch (e) {
      throw mapError(e);
    }
  }

  /// The Meta ad creative a lead came from — `GET /api/meta-ads/video-source`.
  ///
  /// Note that this route resolves the caller from the cookie session on the
  /// server, so it answers a bearer-only native call with `401` on a deployment
  /// that has not been adapted. Callers treat it as optional detail and fall
  /// back to whatever the lead row already carries.
  Future<Map<String, dynamic>> leadAdCreative({
    String? leadId,
    String? adId,
  }) async {
    try {
      return await _http.getJson(
        '/api/meta-ads/video-source',
        query: <String, String>{
          if (adId != null && adId.trim().isNotEmpty) 'adId': adId.trim(),
          if (leadId != null && leadId.trim().isNotEmpty)
            'leadId': leadId.trim(),
        },
      );
    } catch (e) {
      throw mapError(e);
    }
  }

  // ---------------------------------------------------------------------
  // The profile page
  // ---------------------------------------------------------------------

  /// One read of everything the Profile page edits beyond [NoboProfile].
  ///
  /// `profiles` has no `user_id` — the row's `id` *is* the user — so the read is
  /// scoped `.eq('id', _uid)`, exactly as [accountRole] and
  /// [integrationCredentials] already are.
  ///
  /// `business_info` is returned as the raw string, not parsed: it is a JSON blob
  /// on some accounts (and carries the notification address and the inbound
  /// receptionist config inside it), and the page has to write it back intact
  /// rather than replace it with a plain sentence.
  Future<ProfileEditorFields> profileEditorFields() async {
    try {
      final Map<String, dynamic>? row = await _db
          .from('profiles')
          .select()
          .eq('id', _uid)
          .maybeSingle();
      final Map<String, dynamic> data = row ?? const <String, dynamic>{};

      String text(String key) {
        final Object? value = data[key];
        return value is String ? value.trim() : '';
      }

      String? link(String key) {
        final String value = text(key);
        return value.isEmpty ? null : value;
      }

      final String currency = text('currency');
      final String timezone = text('timezone');
      final Object? info = data['business_info'];

      return (
        businessName: text('business_name'),
        contact: text('contact_number'),
        address: text('address'),
        industry: text('industry'),
        currency: currency.isEmpty ? 'INR' : currency,
        timezone: timezone.isEmpty ? 'Asia/Kolkata' : timezone,
        mission: text('mission_statement'),
        businessInfo: info is String ? info : '',
        customPrompt: text('custom_prompt'),
        whatsappPersonalNumber: text('whatsapp_personal_number'),
        notificationEmail: text('notification_email'),
        facebookUrl: text('facebook_url'),
        instagramUrl: text('instagram_url'),
        eodReport: data['enable_eod_report'] == true,
        logoUrl: link('logo_url'),
        avatarUrl: link('avatar_url'),
        avatarAudioUrl: link('avatar_audio_url'),
        characterUrl: link('character_url'),
        characterAudioUrl: link('character_audio_url'),
      );
    } catch (e) {
      throw mapError(e);
    }
  }

  // ---------------------------------------------------------------------
  // ONBOARDING WIZARD (`app/dashboard/onboarding/page.tsx`)
  //
  // The wizard reads one `profiles` row and writes through exactly two routes,
  // because those are the only writers the web app trusts: the AI extractor
  // (`/api/onboarding/extract-website`) and the completion route
  // (`/api/onboarding/complete`), which is also the only path that sets
  // `onboarding_completed` — a column `/api/profile/update` explicitly refuses.
  // ---------------------------------------------------------------------

  /// Everything the setup wizard prefills from. `business_info` is returned raw
  /// because it is a JSON blob on most accounts; the screen decides what to show.
  Future<OnboardingProfile> onboardingProfile() async {
    try {
      final Map<String, dynamic>? row = await _db
          .from('profiles')
          .select()
          .eq('id', _uid)
          .maybeSingle();
      final Map<String, dynamic> data = row ?? const <String, dynamic>{};

      String text(String key) {
        final Object? value = data[key];
        return value is String ? value.trim() : '';
      }

      final Object? features = data['client_features'];
      final Map<String, dynamic> featureMap = features is Map
          ? features.map((Object? k, Object? v) => MapEntry(k.toString(), v))
          : <String, dynamic>{};

      final String businessName = text('business_name');
      final String plan = text('subscription_plan');
      final String logo = text('logo_url');

      return (
        // `My Business` is the placeholder the completion route stores when the
        // customer never filled the field, so the wizard treats it as empty.
        businessName: businessName == 'My Business' ? '' : businessName,
        businessInfo: text('business_info'),
        contactNumber: text('contact_number'),
        address: text('address'),
        websiteDomain: text('custom_domain'),
        whatsappNumber: text('whatsapp_phone_number'),
        logoUrl: logo.isEmpty ? null : logo,
        metaConnected: text('facebook_token').isNotEmpty,
        whatsappConnected:
            text('whatsapp_phone_number_id').isNotEmpty ||
            text('whatsapp_phone_number').isNotEmpty,
        country: featureMap['country'] is String
            ? featureMap['country']! as String
            : 'India',
        completed: data['onboarding_completed'] == true,
        plan: plan,
        trialClaimed:
            featureMap['has_purchased_trial'] == true || plan == 'trial',
      );
    } catch (e) {
      throw mapError(e);
    }
  }

  /// `POST /api/onboarding/complete` — saves the brand profile the AI writes
  /// from, and marks the workspace onboarded.
  Future<void> completeOnboarding({
    required String companyName,
    required String country,
    required String companyDescription,
    required String logoUrl,
    required String contactNumber,
    required String address,
    required String websiteUrl,
    required String whatsappNumber,
  }) async {
    try {
      await _http.postJson('/api/onboarding/complete', <String, dynamic>{
        'companyName': companyName,
        'country': country,
        'companyDescription': companyDescription,
        'logoUrl': logoUrl,
        'contactNumber': contactNumber,
        'address': address,
        'websiteUrl': websiteUrl,
        'whatsappNumber': whatsappNumber,
        // Kept in the body because the route still reads it, but always empty:
        // the built-in design bank is no longer offered to any account.
        'selectedTemplates': const <String>[],
      });
    } catch (e) {
      throw mapError(e);
    }
  }

  /// `POST /api/onboarding/extract-website` — reads a brand off a public site.
  Future<WebsiteExtraction> extractWebsiteProfile(String url) async {
    try {
      final Map<String, dynamic> res = await _http.postJson(
        '/api/onboarding/extract-website',
        <String, dynamic>{'url': url.trim()},
      );
      final Object? raw = res['data'];
      final Map<String, dynamic> data = raw is Map
          ? raw.map((Object? k, Object? v) => MapEntry(k.toString(), v))
          : <String, dynamic>{};

      String field(String key) {
        final Object? value = data[key];
        return value is String ? value.trim() : '';
      }

      return (
        businessName: field('businessName'),
        businessInfo: field('businessInfo'),
        contactNumber: field('contactNumber'),
        address: field('businessAddress'),
        logoUrl: field('logoUrl'),
      );
    } catch (e) {
      throw mapError(e);
    }
  }

  // ---------------------------------------------------------------------
  // QUALIFICATION FLOWS (`app/dashboard/qualifying/page.tsx`)
  //
  // The page reads `profiles.qualifying_enabled` + `profiles.qualifying_questions`
  // and the `whatsapp_question_flows` table. The profile half is written through
  // `/api/profile/update`, the one route allowed to touch that row; the flow rows
  // are written here, always scoped by `user_id`.
  // ---------------------------------------------------------------------

  Future<QualifyingSettings> qualifyingSettings() async {
    try {
      final Map<String, dynamic>? row = await _db
          .from('profiles')
          .select('qualifying_enabled, qualifying_questions')
          .eq('id', _uid)
          .maybeSingle();
      final Map<String, dynamic> data = row ?? const <String, dynamic>{};
      final Object? questions = data['qualifying_questions'];
      final List<Map<String, dynamic>> list = <Map<String, dynamic>>[];
      if (questions is List) {
        for (final Object? entry in questions) {
          if (entry is Map) {
            list.add(
              entry.map((Object? k, Object? v) => MapEntry(k.toString(), v)),
            );
          }
        }
      }
      return (
        // The web app treats anything other than an explicit `false` as on.
        enabled: data['qualifying_enabled'] != false,
        questions: list,
      );
    } catch (e) {
      throw mapError(e);
    }
  }

  Future<List<Map<String, dynamic>>> questionFlows() async {
    try {
      return await _db
          .from('whatsapp_question_flows')
          .select()
          .eq('user_id', _uid)
          .order('created_at', ascending: true);
    } catch (e) {
      throw mapError(e);
    }
  }

  Future<String?> insertQuestionFlow({
    required String name,
    required String? linkedCampaignId,
    required bool isActive,
    required List<Map<String, dynamic>> questions,
  }) async {
    try {
      final Map<String, dynamic> row = await _db
          .from('whatsapp_question_flows')
          .insert(<String, dynamic>{
            'user_id': _uid,
            'name': name,
            'linked_campaign_id': linkedCampaignId,
            'is_active': isActive,
            'questions': questions,
          })
          .select('id')
          .single();
      final Object? id = row['id'];
      return id is String ? id : null;
    } catch (e) {
      throw mapError(e);
    }
  }

  Future<void> updateQuestionFlow({
    required String id,
    required String name,
    required String? linkedCampaignId,
    required bool isActive,
    required List<Map<String, dynamic>> questions,
  }) async {
    try {
      await _db
          .from('whatsapp_question_flows')
          .update(<String, dynamic>{
            'name': name,
            'linked_campaign_id': linkedCampaignId,
            'is_active': isActive,
            'questions': questions,
          })
          .eq('id', id)
          .eq('user_id', _uid);
    } catch (e) {
      throw mapError(e);
    }
  }

  Future<void> deleteQuestionFlow(String id) async {
    try {
      await _db
          .from('whatsapp_question_flows')
          .delete()
          .eq('id', id)
          .eq('user_id', _uid);
    } catch (e) {
      throw mapError(e);
    }
  }

  /// The global toggle and the mirrored copy of the default flow's questions.
  Future<void> saveQualifyingSettings({
    required bool enabled,
    required List<Map<String, dynamic>> questions,
  }) async {
    try {
      await _http.postJson('/api/profile/update', <String, dynamic>{
        'targetUserId': _uid,
        'updates': <String, dynamic>{
          'qualifying_enabled': enabled,
          'qualifying_questions': questions,
        },
      });
    } catch (e) {
      throw mapError(e);
    }
  }

  // ---------------------------------------------------------------------
  // DELIVERY PLAN (`app/dashboard/delivery-plan/page.tsx`)
  //
  // The planner needs `properties.configurations` — the JSON column that holds
  // the video round-robin switch — which [NoboProject] deliberately drops, so
  // these reads return the rows instead of the model.
  // ---------------------------------------------------------------------

  Future<List<Map<String, dynamic>>> deliveryPlanRows() async {
    try {
      return await _db
          .from('properties')
          .select()
          .eq('user_id', _uid)
          .order('created_at', ascending: false);
    } catch (e) {
      throw mapError(e);
    }
  }

  /// The newest generated creative and video per project, which is what decides
  /// whose turn it is in each round-robin.
  Future<Map<String, ({DateTime? image, DateTime? video})>>
  propertyLastAssets() async {
    try {
      final List<Map<String, dynamic>> rows = await _db
          .from('assets')
          .select('property_id, type, created_at')
          .eq('user_id', _uid)
          .order('created_at', ascending: false)
          .limit(600);

      final Map<String, ({DateTime? image, DateTime? video})> out =
          <String, ({DateTime? image, DateTime? video})>{};
      for (final Map<String, dynamic> row in rows) {
        final Object? rawId = row['property_id'];
        if (rawId is! String || rawId.isEmpty) continue;
        final Object? rawType = row['type'];
        final String type = rawType is String ? rawType : '';
        final Object? rawWhen = row['created_at'];
        final DateTime? when = rawWhen is String
            ? DateTime.tryParse(rawWhen)?.toLocal()
            : null;
        final ({DateTime? image, DateTime? video}) current =
            out[rawId] ?? (image: null, video: null);
        if (type == 'image' && current.image == null) {
          out[rawId] = (image: when, video: current.video);
        } else if (type == 'video' && current.video == null) {
          out[rawId] = (image: current.image, video: when);
        }
      }
      return out;
    } catch (e) {
      throw mapError(e);
    }
  }

  /// Enrols a new project in both rotations, exactly as the web page's quick-add
  /// does: creative on, video on, 30s Golden Luxury caption, address `Online`.
  Future<void> createDeliveryProject({
    required String title,
    required String price,
    required String description,
  }) async {
    try {
      await _db.from('properties').insert(<String, dynamic>{
        'user_id': _uid,
        'title': title.trim(),
        'price': price.trim().isEmpty ? 'Contact for Price' : price.trim(),
        'description': description.trim(),
        'address': 'Online',
        'property_type': 'Generic',
        'status': 'Active',
        'auto_generate': true,
        'configurations': _defaultRotationConfig,
      });
    } catch (e) {
      throw mapError(e);
    }
  }

  /// `yyyy-MM-ddTHH:mm` in local time — the wire shape a web
  /// `<input type="datetime-local">` submits.
  static String _localIso(DateTime d) {
    String pad2(int n) => n.toString().padLeft(2, '0');
    return '${d.year.toString().padLeft(4, '0')}-${pad2(d.month)}-'
        '${pad2(d.day)}T${pad2(d.hour)}:${pad2(d.minute)}';
  }

  /// The `properties.configurations` blob a new quick-added project gets. It is
  /// a text column of JSON, exactly as the browser writes it.
  static const String _defaultRotationConfig =
      '{"auto_gen_video":true,'
      '"auto_gen_video_settings":{"duration":30,"caption_style":"goldenLuxury"}}';

  // ---------------------------------------------------------------------
  // Accounts, costing and the pages manager
  //
  // Three web pages that answer one question between them: which accounts sit
  // under this one, what each of them costs to run, and what each of them
  // publishes. The hierarchy is `profiles` (`parent_id`/`agency_id`) — there is
  // no accounts table — the spend comes from `/api/admin/costing`, and the
  // pages are `landing_pages` + `qualification_forms`, both keyed by `user_id`.
  //
  // Writes here are the ones the web pages actually perform: the two `/api/team`
  // routes (they hold the authority checks and the credit ledger), the
  // `/api/landing-page/generate` job, and PostgREST for the columns the browser
  // patches directly (a page's slug, form, booking switch and pixel; the
  // business-landing block on `profiles`). Every PostgREST write carries
  // `.eq('user_id', _uid)` where the table has that column, for the reason in
  // this class's header: RLS on the tenant tables is permissive.
  // ---------------------------------------------------------------------

  /// The three fields every qualification form carries on the web app. Its
  /// editor pre-fills exactly these and never lets them be removed.
  static const List<Map<String, dynamic>> _qualificationBaseFields =
      <Map<String, dynamic>>[
        <String, dynamic>{'name': 'name', 'type': 'text', 'label': 'Full Name'},
        <String, dynamic>{
          'name': 'phone',
          'type': 'tel',
          'label': 'WhatsApp Number',
        },
        <String, dynamic>{'name': 'city', 'type': 'text', 'label': 'City'},
      ];

  /// One `profiles` row by id.
  ///
  /// Deliberately **not** scoped to [_uid]: the accounts page exists to read
  /// other accounts' rows, and only a super admin or an agency ever calls it.
  Future<Map<String, dynamic>?> profileRow(String id) async {
    try {
      return await _db.from('profiles').select().eq('id', id).maybeSingle();
    } catch (e) {
      throw mapError(e);
    }
  }

  /// The hierarchy `app/dashboard/accounts/page.tsx` renders, resolved the way
  /// that page resolves it.
  ///
  /// A field agent sees through its agency's eyes; a super admin sees every
  /// account on the platform except its own; an agency sees the rows whose
  /// `agency_id` or `parent_id` is its own. Any other role has no hierarchy on
  /// the web app (it is redirected to `/dashboard`), so it gets its own role and
  /// an empty list — which is what lets the screen say so instead of showing a
  /// misleading empty state.
  Future<
    ({
      String role,
      Map<String, dynamic>? viewer,
      List<Map<String, dynamic>> accounts,
    })
  >
  accountNetwork() async {
    try {
      final Map<String, dynamic>? caller = await _db
          .from('profiles')
          .select('role, agency_id, parent_id')
          .eq('id', _uid)
          .maybeSingle();

      final Object? callerRoleValue = caller == null ? null : caller['role'];
      final String callerRole = callerRoleValue is String
          ? callerRoleValue.trim().toLowerCase()
          : 'client';

      String targetId = _uid;
      if (callerRole == 'agent') {
        final Object? agency = caller == null ? null : caller['agency_id'];
        final Object? parent = caller == null ? null : caller['parent_id'];
        if (agency is String && agency.isNotEmpty) {
          targetId = agency;
        } else if (parent is String && parent.isNotEmpty) {
          targetId = parent;
        }
      }

      final Map<String, dynamic>? viewer = await _db
          .from('profiles')
          .select()
          .eq('id', targetId)
          .maybeSingle();
      final Object? roleValue = viewer == null ? null : viewer['role'];
      final String role = roleValue is String && roleValue.isNotEmpty
          ? roleValue.trim().toLowerCase()
          : 'client';

      if (role == 'super_admin') {
        final List<Map<String, dynamic>> rows = await _db
            .from('profiles')
            .select()
            .neq('id', targetId)
            .order('created_at', ascending: false)
            .limit(400);
        return (role: role, viewer: viewer, accounts: rows);
      }

      if (role == 'agency') {
        final List<Map<String, dynamic>> rows = await _db
            .from('profiles')
            .select()
            .or('agency_id.eq.$targetId,parent_id.eq.$targetId')
            .order('created_at', ascending: false)
            .limit(400);
        return (role: role, viewer: viewer, accounts: rows);
      }

      return (
        role: role,
        viewer: viewer,
        accounts: const <Map<String, dynamic>>[],
      );
    } catch (e) {
      throw mapError(e);
    }
  }

  /// `GET /api/admin/costing` — every account's attributed spend, keyed by id.
  ///
  /// Super admin only: the route answers 403 for everyone else, and that 403 is
  /// left to reach the screen rather than being turned into an empty map.
  Future<Map<String, dynamic>> adminCosting() async {
    try {
      final Map<String, dynamic> json = await _http.getJson(
        '/api/admin/costing',
      );
      final Object? raw = json['costing'];
      if (raw is! Map) return <String, dynamic>{};
      return <String, dynamic>{
        for (final MapEntry<Object?, Object?> entry in raw.entries)
          if (entry.value is Map)
            entry.key.toString(): Map<String, dynamic>.from(entry.value! as Map),
      };
    } catch (e) {
      throw mapError(e);
    }
  }

  /// `GET /api/admin/costing?userId=…` — one account's full attribution, the
  /// service breakdown included.
  Future<Map<String, dynamic>> accountCosting(String accountId) async {
    try {
      final Map<String, dynamic> json = await _http.getJson(
        '/api/admin/costing',
        query: <String, String>{'userId': accountId},
      );
      final Object? details = json['details'];
      if (details is Map) return Map<String, dynamic>.from(details);
      throw const NoboFailure(
        NoboFailureKind.notFound,
        'That account has no costing record yet.',
      );
    } catch (e) {
      throw mapError(e);
    }
  }

  /// `POST /api/team/features` — the per-account module switches.
  ///
  /// The route validates the keys against its own allow-list and answers with
  /// the sanitised list, so its message is returned rather than a made-up one.
  Future<String> saveClientFeatures({
    required String targetUserId,
    required List<String> features,
  }) async {
    try {
      final Map<String, dynamic> json = await _http.postJson(
        '/api/team/features',
        <String, dynamic>{
          'adminId': _uid,
          'targetUserId': targetUserId,
          'features': features,
        },
      );
      final Object? message = json['message'];
      return message is String && message.trim().isNotEmpty
          ? message.trim()
          : 'Permissions updated.';
    } catch (e) {
      throw mapError(e);
    }
  }

  /// `POST /api/team/credits/allocate` — move credits from this account to a
  /// child, with the ledger rows the route writes on both sides.
  Future<({String message, double clientBalance, double agencyBalance})>
  allocateCredits({required String targetUserId, required int amount}) async {
    try {
      final Map<String, dynamic> json = await _http.postJson(
        '/api/team/credits/allocate',
        <String, dynamic>{
          'adminId': _uid,
          'targetUserId': targetUserId,
          'amount': amount,
        },
      );
      final Object? message = json['message'];
      final Object? client = json['clientBalance'];
      final Object? agency = json['agencyBalance'];
      return (
        message: message is String && message.trim().isNotEmpty
            ? message.trim()
            : 'Credits transferred.',
        clientBalance: client is num
            ? client.toDouble()
            : double.tryParse('$client') ?? 0,
        agencyBalance: agency is num
            ? agency.toDouble()
            : double.tryParse('$agency') ?? 0,
      );
    } catch (e) {
      throw mapError(e);
    }
  }

  /// The accounts page's super-admin switch. `subscription_status` is one of the
  /// columns `/api/profile/update` deliberately refuses to write, which is why
  /// the web page patches it straight through PostgREST — and why this does too.
  Future<void> setSubscriptionStatus(String accountId, String status) async {
    try {
      await _db
          .from('profiles')
          .update(<String, dynamic>{'subscription_status': status})
          .eq('id', accountId);
    } catch (e) {
      throw mapError(e);
    }
  }

  /// `landing_pages` for this workspace — the pages manager's first tab.
  ///
  /// `html_content` holds a whole HTML document per row and is **not** selected:
  /// the app never renders it (that needs a web view), and twenty of them would
  /// be megabytes for a list of titles. The one thing the list takes from it —
  /// whether the page is a survey — is answered by a second, id-only query.
  Future<List<Map<String, dynamic>>> landingPages() async {
    try {
      final List<Map<String, dynamic>> rows = await _db
          .from('landing_pages')
          .select(
            'id, slug, title, product_name, form_id, booking_enabled, '
            'pixel_id, created_at',
          )
          .eq('user_id', _uid)
          .order('created_at', ascending: false);

      Set<String> surveyIds = const <String>{};
      try {
        final List<Map<String, dynamic>> flagged = await _db
            .from('landing_pages')
            .select('id')
            .eq('user_id', _uid)
            .ilike('html_content', '%data-page-type="survey"%');
        surveyIds = flagged
            .map((Map<String, dynamic> row) => row['id'])
            .whereType<String>()
            .toSet();
      } catch (_) {
        // The badge is cosmetic; a page list without it is still the page list.
      }

      return <Map<String, dynamic>>[
        for (final Map<String, dynamic> row in rows)
          <String, dynamic>{...row, 'is_survey': surveyIds.contains(row['id'])},
      ];
    } catch (e) {
      throw mapError(e);
    }
  }

  /// A one-column write on a single page — the slug, the linked form, the
  /// booking switch or the pixel. All four are the `PATCH` the web page sends.
  Future<void> updateLandingPage(
    String id,
    Map<String, dynamic> updates,
  ) async {
    try {
      await _db
          .from('landing_pages')
          .update(updates)
          .eq('user_id', _uid)
          .eq('id', id);
    } catch (e) {
      throw mapError(e);
    }
  }

  Future<void> deleteLandingPage(String id) async {
    try {
      await _db.from('landing_pages').delete().eq('user_id', _uid).eq('id', id);
    } catch (e) {
      throw mapError(e);
    }
  }

  /// Is this slug already used by another page in the workspace? The web page
  /// checks before it writes, so a rename cannot silently create a duplicate.
  Future<bool> landingSlugTaken(String slug, {String? exceptId}) async {
    try {
      var query = _db
          .from('landing_pages')
          .select('id')
          .eq('user_id', _uid)
          .eq('slug', slug);
      if (exceptId != null && exceptId.isNotEmpty) {
        query = query.neq('id', exceptId);
      }
      final Map<String, dynamic>? row = await query.maybeSingle();
      return row != null;
    } catch (e) {
      throw mapError(e);
    }
  }

  /// The workspace's qualification forms, newest first.
  Future<List<Map<String, dynamic>>> qualificationForms() async {
    try {
      return await _db
          .from('qualification_forms')
          .select('id, name, fields, custom_questions, created_at')
          .eq('user_id', _uid)
          .order('created_at', ascending: false);
    } catch (e) {
      throw mapError(e);
    }
  }

  /// Creates or updates a form. Pass [id] to update one that already exists.
  ///
  /// `fields` is always written back as the three base fields, because the web
  /// page's editor has no way to remove them either.
  Future<String> saveQualificationForm({
    String? id,
    required String name,
    required List<Map<String, dynamic>> questions,
  }) async {
    try {
      final String cleanName = name.trim();
      if (id == null || id.isEmpty) {
        await _db.from('qualification_forms').insert(<String, dynamic>{
          'user_id': _uid,
          'name': cleanName,
          'fields': _qualificationBaseFields,
          'custom_questions': questions,
        });
      } else {
        await _db
            .from('qualification_forms')
            .update(<String, dynamic>{
              'name': cleanName,
              'fields': _qualificationBaseFields,
              'custom_questions': questions,
            })
            .eq('user_id', _uid)
            .eq('id', id);
      }
      return cleanName;
    } catch (e) {
      throw mapError(e);
    }
  }

  Future<void> deleteQualificationForm(String id) async {
    try {
      await _db
          .from('qualification_forms')
          .delete()
          .eq('user_id', _uid)
          .eq('id', id);
    } catch (e) {
      throw mapError(e);
    }
  }

  /// `POST /api/landing-page/generate` with `mode: 'generate'`.
  ///
  /// The route inserts the page row, queues a `campaign_jobs` entry and answers
  /// `{success, jobId, page, publicUrl}`. The HTML lands in the row when the job
  /// finishes, which is what [landingJobStatus] is polled for — the same three
  /// second poll the web page runs.
  Future<Map<String, dynamic>> generateLandingPage({
    required String productName,
    String context = '',
    String? propertyId,
    String customInstructions = '',
    String? formId,
    String pageType = 'standard',
    String industry = 'general',
    String designTheme = 'modern_slate',
  }) async {
    try {
      return await _http.postJson(
        '/api/landing-page/generate',
        <String, dynamic>{
          'productName': productName.trim(),
          'context': context.trim(),
          'propertyId': (propertyId == null || propertyId.isEmpty)
              ? null
              : propertyId,
          'customInstructions': customInstructions.trim(),
          'formId': (formId == null || formId.isEmpty) ? null : formId,
          'mode': 'generate',
          'pageType': pageType,
          'industry': industry,
          'designTheme': designTheme,
        },
      );
    } catch (e) {
      throw mapError(e);
    }
  }

  /// The state of one generation job, as the web page polls it.
  Future<({String status, String? message})> landingJobStatus(
    String jobId,
  ) async {
    try {
      final Map<String, dynamic>? row = await _db
          .from('campaign_jobs')
          .select('status, message')
          .eq('id', jobId)
          .maybeSingle();
      final Object? status = row == null ? null : row['status'];
      final Object? message = row == null ? null : row['message'];
      return (
        status: status is String ? status.trim().toLowerCase() : 'pending',
        message: message is String && message.trim().isNotEmpty
            ? message.trim()
            : null,
      );
    } catch (e) {
      throw mapError(e);
    }
  }

  /// The `profiles` columns the pages manager needs besides the page rows: the
  /// business-landing block, and the two values its links are built from.
  Future<
    ({
      String? customDomain,
      String? adAccountId,
      String brandColor,
      bool enabled,
      String heroTitle,
      String heroSubtitle,
      bool showProducts,
    })
  >
  landingSettings() async {
    try {
      final Map<String, dynamic>? row = await _db
          .from('profiles')
          .select(
            'custom_domain, ad_account_id, brand_color, '
            'business_landing_enabled, business_landing_hero_title, '
            'business_landing_hero_subtitle, business_landing_show_products',
          )
          .eq('id', _uid)
          .maybeSingle();
      final Map<String, dynamic> data = row ?? const <String, dynamic>{};

      String text(String key) {
        final Object? value = data[key];
        return value is String ? value.trim() : '';
      }

      String? link(String key) {
        final String value = text(key);
        return value.isEmpty ? null : value;
      }

      final String color = text('brand_color');
      return (
        customDomain: link('custom_domain'),
        adAccountId: link('ad_account_id'),
        brandColor: color.isEmpty ? '#2563eb' : color,
        enabled: data['business_landing_enabled'] == true,
        heroTitle: text('business_landing_hero_title'),
        heroSubtitle: text('business_landing_hero_subtitle'),
        // The column is newer than most rows, and the web page reads a missing
        // value as "on", so anything but an explicit false shows the products.
        showProducts: data['business_landing_show_products'] != false,
      );
    } catch (e) {
      throw mapError(e);
    }
  }

  /// Saves the business-landing block. The web page writes these four columns
  /// straight to `profiles`; the route that guards the rest of the row
  /// (`/api/profile/update`) strips them, so this does the same.
  Future<void> saveBusinessLanding({
    required bool enabled,
    required String heroTitle,
    required String heroSubtitle,
    required bool showProducts,
  }) async {
    try {
      await _db
          .from('profiles')
          .update(<String, dynamic>{
            'business_landing_enabled': enabled,
            'business_landing_hero_title': heroTitle.trim(),
            'business_landing_hero_subtitle': heroSubtitle.trim(),
            'business_landing_show_products': showProducts,
          })
          .eq('id', _uid);
    } catch (e) {
      throw mapError(e);
    }
  }

  /// `POST /api/facebook/pixels` — the pixels a page may report to.
  Future<List<({String id, String name})>> metaPixelOptions(
    String adAccountId,
  ) async {
    try {
      final Map<String, dynamic> json = await _http.postJson(
        '/api/facebook/pixels',
        <String, dynamic>{'adAccountId': adAccountId},
      );
      final Object? raw = json['pixels'];
      if (raw is! List) return const <({String id, String name})>[];
      return raw
          .whereType<Map<String, dynamic>>()
          .map((Map<String, dynamic> pixel) {
            final Object? id = pixel['id'];
            final Object? name = pixel['name'];
            final String cleanId = id is String ? id.trim() : '';
            return (
              id: cleanId,
              name: name is String && name.trim().isNotEmpty
                  ? name.trim()
                  : cleanId,
            );
          })
          .where((({String id, String name}) pixel) => pixel.id.isNotEmpty)
          .toList(growable: false);
    } catch (e) {
      throw mapError(e);
    }
  }

  /// `GET /api/public/website-data` — what the public website actually serves.
  ///
  /// This is the honest phone substitute for the web page's live `<iframe>` of
  /// the site template: the same brand block and the same published listings,
  /// without a web view to render them in.
  Future<Map<String, dynamic>> publicWebsiteData() async {
    try {
      return await _http.getJson(
        '/api/public/website-data',
        query: <String, String>{'userId': _uid},
      );
    } catch (e) {
      throw mapError(e);
    }
  }

  // -------------------------------------------------------------------------
  // CRM import / export
  //
  // `components/CsvImportModal.tsx` writes `leads` rows straight from the browser
  // through the Supabase client, and `components/DownloadLeadsModal.tsx` reads
  // the same table through the CRM page's already-loaded array. Both are table
  // access, not Next.js routes, so the phone equivalent is these three methods
  // rather than a `/api/*` call.
  // -------------------------------------------------------------------------

  /// The raw `leads` rows the exporter reads, newest first.
  ///
  /// Deliberately untyped: the export's 23 columns read fields the app's
  /// [NoboLead] projection does not carry (`campaign_name`, `adset_name`,
  /// `form_name`, `csv_audience`, `custom_fields`, `booked_time`, …), and a
  /// model that grew a field per export column would be dead weight everywhere
  /// else. [ids] is the CRM view's selection, when the caller has one.
  Future<List<Map<String, dynamic>>> leadExportRows({
    List<String>? ids,
    int limit = 5000,
  }) async {
    try {
      var query = _db.from('leads').select().eq('user_id', _uid);
      final List<String> wanted = ids == null
          ? const <String>[]
          : ids
                .map((String id) => id.trim())
                .where((String id) => id.isNotEmpty)
                .toList(growable: false);
      if (wanted.isNotEmpty) query = query.inFilter('id', wanted);
      return await query.order('created_at', ascending: false).limit(limit);
    } catch (e) {
      throw mapError(e);
    }
  }

  /// Every phone number already in the workspace, for the importer's duplicate
  /// check.
  ///
  /// Only the `phone` column is fetched: the importer compares the last ten
  /// digits, which is exactly how `CsvImportModal` builds its `existingPhoneSet`
  /// from the CRM page's loaded leads — but without paging the whole table.
  Future<List<String>> leadPhones({int limit = 20000}) async {
    try {
      final List<Map<String, dynamic>> rows = await _db
          .from('leads')
          .select('phone')
          .eq('user_id', _uid)
          .limit(limit);
      return <String>[
        for (final Map<String, dynamic> row in rows)
          if (row['phone'] is String) row['phone'] as String,
      ];
    } catch (e) {
      throw mapError(e);
    }
  }

  /// Inserts imported CSV leads — the web importer's
  /// `supabase.from('leads').insert(chunk)`, in the same 100-row chunks so a
  /// large file cannot hit a statement limit half-way through.
  ///
  /// `user_id` is stamped here rather than trusted from the sheet, so an import
  /// can never write rows under another tenant — the same reason every read in
  /// this class filters on it. Returns the number of rows written.
  Future<int> insertLeads(List<Map<String, dynamic>> rows) async {
    if (rows.isEmpty) return 0;
    const int chunkSize = 100;
    try {
      int written = 0;
      for (int start = 0; start < rows.length; start += chunkSize) {
        final int end = start + chunkSize < rows.length
            ? start + chunkSize
            : rows.length;
        final List<Map<String, dynamic>> chunk = <Map<String, dynamic>>[
          for (final Map<String, dynamic> row in rows.sublist(start, end))
            <String, dynamic>{...row, 'user_id': _uid},
        ];
        await _db.from('leads').insert(chunk);
        written += chunk.length;
      }
      return written;
    } catch (e) {
      throw mapError(e);
    }
  }

  // -------------------------------------------------------------------------
  // Lead distribution groups and the softphone dialer
  //
  // The web app's Group Lead Distribution modal has no table of its own: a group
  // is an `automations` row titled `Group-Distribution: <name>` whose
  // `description` holds the whole rule as JSON, and the Meta webhook reads that
  // same row when a new lead arrives. So a group is written here exactly the way
  // the web modal writes it — same title, same JSON keys — while the JSON itself
  // is built by the caller, because that payload is the web app's contract rather
  // than a row shape this file owns.
  // -------------------------------------------------------------------------

  /// The saved distribution groups, newest first, unparsed.
  ///
  /// The prefix is matched in Dart rather than through a `like` filter for the
  /// reason [automationFlowRows] gives: the web writes the colon and the space
  /// together, older rows carry variations, and a LIKE pattern that gets it wrong
  /// returns nothing at all — an empty list that reads as "you have no groups"
  /// while the web app is listing four.
  Future<List<Map<String, dynamic>>> distributionGroupRows({
    int limit = 200,
  }) async {
    try {
      final List<Map<String, dynamic>> rows = await _db
          .from('automations')
          .select()
          .eq('user_id', _uid)
          .order('created_at', ascending: false)
          .limit(limit);
      return rows.where((Map<String, dynamic> row) {
        final Object? title = row['title'];
        return title is String &&
            title.trim().toLowerCase().startsWith('group-distribution:');
      }).toList(growable: false);
    } catch (e) {
      throw mapError(e);
    }
  }

  /// Creates or updates one distribution group rule, returning its row id.
  ///
  /// Insert and update are separate on purpose: updating keeps the row's
  /// `created_at`, which is the order the web modal lists groups in, and a group
  /// re-saved on every weight tap must not jump to the top of it.
  Future<String> saveDistributionGroupRule({
    String? automationId,
    required String title,
    required String description,
    required bool isActive,
  }) async {
    try {
      final String cleanId = (automationId ?? '').trim();
      if (cleanId.isNotEmpty) {
        await _db
            .from('automations')
            .update(<String, dynamic>{
              'title': title,
              'description': description,
              'is_active': isActive,
            })
            .eq('user_id', _uid)
            .eq('id', cleanId);
        return cleanId;
      }
      final Map<String, dynamic> row = await _db
          .from('automations')
          .insert(<String, dynamic>{
            'user_id': _uid,
            'title': title,
            'description': description,
            'is_active': isActive,
          })
          .select('id')
          .single();
      final Object? id = row['id'];
      return id is String ? id : '$id';
    } catch (e) {
      throw mapError(e);
    }
  }

  /// Removes one distribution group rule.
  ///
  /// The leads it already assigned keep their owner: deleting a rule stops future
  /// distribution, it is not a reassignment.
  Future<void> deleteDistributionGroupRule(String automationId) async {
    try {
      await _db
          .from('automations')
          .delete()
          .eq('user_id', _uid)
          .eq('id', automationId);
    } catch (e) {
      throw mapError(e);
    }
  }

  /// The leads a distribute pass may look at, unparsed.
  ///
  /// Only the columns the campaign/form/source matcher needs: `custom_fields`
  /// alone can be a kilobyte per lead, and pulling the whole account history with
  /// it is what made the web pass slow enough for its service worker to time out.
  ///
  /// [assigned] selects the other half — leads that already belong to somebody.
  /// A pass that finds nothing has to say whether matching leads do not exist or
  /// are simply already owned, and "No leads found" answers neither.
  Future<List<Map<String, dynamic>>> distributionLeadRows({
    bool assigned = false,
    int limit = 1000,
  }) async {
    try {
      var query = _db
          .from('leads')
          .select(
            'id, name, phone, source, assigned_to, campaign_id, form_id, '
            'ad_name, form_name, custom_fields, created_at',
          )
          .eq('user_id', _uid);
      query = assigned
          ? query.not('assigned_to', 'is', null)
          : query.isFilter('assigned_to', null);
      return await query.order('created_at', ascending: false).limit(limit);
    } catch (e) {
      throw mapError(e);
    }
  }

  /// Leads by id, for a distribute pass started from an explicit selection.
  Future<List<Map<String, dynamic>>> leadRowsByIds(List<String> ids) async {
    final List<String> wanted = ids
        .map((String id) => id.trim())
        .where((String id) => id.isNotEmpty)
        .toSet()
        .toList(growable: false);
    if (wanted.isEmpty) return const <Map<String, dynamic>>[];

    try {
      final List<Map<String, dynamic>> out = <Map<String, dynamic>>[];
      for (int i = 0; i < wanted.length; i += 100) {
        final int end = i + 100 > wanted.length ? wanted.length : i + 100;
        final List<Map<String, dynamic>> rows = await _db
            .from('leads')
            .select(
              'id, name, phone, source, assigned_to, campaign_id, form_id, '
              'ad_name, form_name, custom_fields, created_at',
            )
            .eq('user_id', _uid)
            .inFilter('id', wanted.sublist(i, end));
        out.addAll(rows);
      }
      return out;
    } catch (e) {
      throw mapError(e);
    }
  }

  /// Hands a batch of leads to one agent, returning how many were written.
  ///
  /// Chunks of 100, the same size the web pass uses: PostgREST carries an
  /// `in.(…)` list in the URL, and a few thousand ids in one request is a 414
  /// from the gateway rather than an update.
  Future<int> assignLeadsToAgent({
    required String agentId,
    required List<String> leadIds,
  }) async {
    if (agentId.trim().isEmpty || leadIds.isEmpty) return 0;

    int written = 0;
    try {
      for (int i = 0; i < leadIds.length; i += 100) {
        final int end = i + 100 > leadIds.length ? leadIds.length : i + 100;
        final List<String> chunk = leadIds.sublist(i, end);
        await _db
            .from('leads')
            .update(<String, dynamic>{'assigned_to': agentId})
            .eq('user_id', _uid)
            .inFilter('id', chunk);
        written += chunk.length;
      }
      return written;
    } catch (e) {
      throw mapError(e);
    }
  }

  /// The lead whose phone number ends in [tail] — the dialer's matched lead.
  ///
  /// The last ten digits are what is compared, because the same lead is stored
  /// with a country code, without one, or behind a trunk zero, and the agent types
  /// none of those. The web dialer searches unscoped and lets RLS answer; the
  /// workspace scope here is explicit, like every other read in this file.
  ///
  /// A failed lookup returns null instead of throwing: this runs on every
  /// keystroke, and "no banner" is the right outcome for a search that could not
  /// complete, where an error state would interrupt the number being typed.
  Future<Map<String, dynamic>?> leadByPhoneTail(String tail) async {
    final String digits = tail.replaceAll(RegExp(r'[^0-9]'), '');
    if (digits.isEmpty) return null;

    try {
      final List<Map<String, dynamic>> rows = await _db
          .from('leads')
          .select('id, name, phone, pipeline_stage, status')
          .eq('user_id', _uid)
          .or('phone.ilike.%$digits%,phone.eq.+91$digits')
          .limit(1);
      return rows.isEmpty ? null : rows.first;
    } catch (e) {
      debugPrint('leadByPhoneTail: $e');
      return null;
    }
  }

  /// Recent VoIP calls with the lead each one belongs to, newest first.
  ///
  /// The web dialer reads the softphone's own trail out of `lead_history`: one
  /// `REMARK` row per call whose description starts `🎙️ CALL_JSON:` and carries
  /// the AI summary and the recording URL. Rows come back unparsed with the lead
  /// row attached under `lead`, so that JSON decode happens in the single place
  /// that renders it.
  ///
  /// The description markers are matched in Dart rather than with a PostgREST
  /// `or(…)` tree: the patterns carry an emoji and spaces, and both are fragile
  /// once they are percent-encoded into a filter.
  ///
  /// Scoped to the signed-in agent, because this is a personal softphone log —
  /// the web dialer lists every row in the database, which on a shared workspace
  /// shows one agent another's call summaries.
  Future<List<Map<String, dynamic>>> recentVoipCallRows({
    int limit = 12,
  }) async {
    try {
      final List<Map<String, dynamic>> history = await _db
          .from('lead_history')
          .select('id, lead_id, created_at, description, action_type')
          .eq('user_id', _uid)
          .eq('action_type', 'REMARK')
          .order('created_at', ascending: false)
          .limit(limit * 6);

      final List<Map<String, dynamic>> calls = history
          .where((Map<String, dynamic> row) {
            final Object? raw = row['description'];
            if (raw is! String) return false;
            return raw.contains('CALL_JSON') ||
                raw.contains('Agent VoIP') ||
                raw.contains('VoIP call initiated');
          })
          .take(limit)
          .toList(growable: false);
      if (calls.isEmpty) return const <Map<String, dynamic>>[];

      final List<String> leadIds = <String>[];
      for (final Map<String, dynamic> row in calls) {
        final Object? raw = row['lead_id'];
        if (raw is String && raw.trim().isNotEmpty) leadIds.add(raw.trim());
      }

      final Map<String, Map<String, dynamic>> leads =
          <String, Map<String, dynamic>>{};
      final List<String> unique = leadIds.toSet().toList(growable: false);
      if (unique.isNotEmpty) {
        final List<Map<String, dynamic>> rows = await _db
            .from('leads')
            .select('id, name, phone, pipeline_stage')
            .eq('user_id', _uid)
            .inFilter('id', unique);
        for (final Map<String, dynamic> row in rows) {
          final Object? id = row['id'];
          if (id is String) leads[id] = row;
        }
      }

      return <Map<String, dynamic>>[
        for (final Map<String, dynamic> row in calls)
          <String, dynamic>{...row, 'lead': leads[row['lead_id']]},
      ];
    } catch (e) {
      throw mapError(e);
    }
  }

  /// The Meta campaign and form lists the distribution rule picker offers.
  ///
  /// `GroupLeadDistributionModal.tsx` reads these from `/api/meta-ads/campaigns`
  /// and `/api/facebook/forms` inside a `Promise.allSettled`, so either one
  /// failing leaves the other usable. Both are swallowed here for the same
  /// reason: Meta not being connected must not stop an owner from distributing
  /// leads by `[Source]` rule, which is the only attribution GNR HOMES had.
  ///
  /// The caller merges these with the workspace's own `campaigns` rows and the
  /// `source` values already on its leads, exactly as the web picker does.
  Future<
    ({List<Map<String, dynamic>> campaigns, List<Map<String, dynamic>> forms})
  >
  distributionSourceOptions() async {
    List<Map<String, dynamic>> campaigns = const <Map<String, dynamic>>[];
    List<Map<String, dynamic>> forms = const <Map<String, dynamic>>[];

    try {
      final Map<String, dynamic> json = await _http.getJson(
        '/api/meta-ads/campaigns',
      );
      final Object? raw = json['campaigns'];
      if (raw is List) {
        campaigns = raw.whereType<Map<String, dynamic>>().toList(
          growable: false,
        );
      }
    } catch (e) {
      debugPrint('distributionSourceOptions: campaigns unavailable: $e');
    }

    try {
      final Map<String, dynamic> json = await _http.getJson(
        '/api/facebook/forms',
      );
      final Object? raw = json['forms'];
      if (raw is List) {
        forms = raw.whereType<Map<String, dynamic>>().toList(growable: false);
      }
    } catch (e) {
      debugPrint('distributionSourceOptions: forms unavailable: $e');
    }

    return (campaigns: campaigns, forms: forms);
  }

  /// The `profiles` columns the onboarding and payment gates decide from, which
  /// [NoboProfile] does not carry: `subscription_valid_until` and
  /// `onboarding_completed` on this row, and — for a team member — the agency row
  /// that pays for them, whose own set-up state is the one that counts.
  ///
  /// These are the two reads `middleware.ts:197-213` and
  /// `app/dashboard/layout.tsx:70-116` perform before they apply either gate, and
  /// for the same reason: a row can still say "active" months after the money
  /// stopped, and a member added by an agency has no set-up state of its own. The
  /// rows come back unparsed rather than as a model because the decisions
  /// themselves live in `features/billing/paywall_gate.dart` and need nothing
  /// else from them.
  ///
  /// A parent that cannot be read is `null`, not an error: membership is what the
  /// rule keys on, and a failed second read must not become a second failure.
  Future<SubscriptionEntitlementRows> subscriptionEntitlementRows() async {
    final String uid = _uid;
    try {
      final Map<String, dynamic>? row = await _db
          .from('profiles')
          .select(
            'id, email, role, parent_id, agency_id, subscription_status, '
            'subscription_valid_until, onboarding_completed',
          )
          .eq('id', uid)
          .maybeSingle();
      if (row == null) return (profile: null, parent: null);

      final Object? rawParentId = row['parent_id'];
      final Object? rawAgencyId = row['agency_id'];
      final String? parentId = rawParentId is String && rawParentId.isNotEmpty
          ? rawParentId
          : (rawAgencyId is String && rawAgencyId.isNotEmpty ? rawAgencyId : null);

      Map<String, dynamic>? parent;
      if (parentId != null && parentId != uid) {
        try {
          parent = await _db
              .from('profiles')
              .select(
                'email, subscription_status, subscription_valid_until, '
                'onboarding_completed',
              )
              .eq('id', parentId)
              .maybeSingle();
        } catch (e) {
          debugPrint('subscriptionEntitlementRows: parent unreadable: $e');
        }
      }

      return (profile: row, parent: parent);
    } catch (e) {
      throw mapError(e);
    }
  }
}

/// The two `profiles` rows the paywall decides from — see
/// [WorkspaceRepository.subscriptionEntitlementRows].
typedef SubscriptionEntitlementRows = ({
  Map<String, dynamic>? profile,
  Map<String, dynamic>? parent,
});

/// The setup wizard's prefill, read from the `profiles` row.
typedef OnboardingProfile = ({
  String businessName,
  String businessInfo,
  String contactNumber,
  String address,
  String websiteDomain,
  String whatsappNumber,
  String? logoUrl,
  bool metaConnected,
  bool whatsappConnected,
  String country,
  bool completed,
  String plan,
  bool trialClaimed,
});

/// What `/api/onboarding/extract-website` read off a public site.
typedef WebsiteExtraction = ({
  String businessName,
  String businessInfo,
  String contactNumber,
  String address,
  String logoUrl,
});

/// The `profiles` half of the qualification settings.
typedef QualifyingSettings = ({
  bool enabled,
  List<Map<String, dynamic>> questions,
});
