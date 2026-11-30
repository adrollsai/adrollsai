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

  Future<List<NoboAsset>> assets({int limit = 120, String? projectId}) async {
    try {
      var query = _db.from('assets').select().eq('user_id', _uid);
      if (projectId != null) {
        query = query.eq('property_id', projectId);
      }
      final List<Map<String, dynamic>> rows = await query
          .order('created_at', ascending: false)
          .limit(limit);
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

  Future<List<NoboLead>> leads({int limit = 500}) async {
    try {
      final List<Map<String, dynamic>> rows = await _db
          .from('leads')
          .select()
          .eq('user_id', _uid)
          .order('created_at', ascending: false)
          .limit(limit);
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
            'status': 'active',
            'auto_generate': false,
            'show_on_landing_page': true,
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
}
