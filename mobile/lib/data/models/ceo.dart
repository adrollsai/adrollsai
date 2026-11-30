import '../../core/utils/json.dart';

/// One recurring job the business runs on its own — the "daily marketing"
/// surface on the CEO tab.
///
/// Read straight from `business_routines`, which the web app's
/// `lib/agent/ceo-today.ts` also reads. A database that predates the routines
/// migration has no such table; [CeoToday.needsMigration] reports that instead
/// of showing an empty screen as if the owner had switched everything off.
class CeoRoutine {
  const CeoRoutine({
    required this.id,
    required this.name,
    required this.cadence,
    required this.enabled,
    required this.dailyCreditCap,
    required this.approvalPolicy,
    required this.nextRunAt,
    required this.lastRunAt,
  });

  final String id;
  final String name;

  /// `daily`, `weekly`, … — free text server-side.
  final String cadence;
  final bool enabled;
  final num dailyCreditCap;

  /// `ask` when the routine pauses for a yes before spending; `auto` otherwise.
  final String approvalPolicy;

  final DateTime? nextRunAt;
  final DateTime? lastRunAt;

  bool get asksBeforeSpending => approvalPolicy.toLowerCase() != 'auto';

  String get cadenceLabel => switch (cadence.toLowerCase()) {
    'daily' => 'every day',
    'weekly' => 'every week',
    'hourly' => 'every hour',
    final String other => other.isEmpty ? 'on a schedule' : other,
  };

  factory CeoRoutine.fromJson(Map<String, dynamic> json) {
    return CeoRoutine(
      id: jStrOr(json['id']),
      name: jStrOr(json['name'], 'Daily marketing'),
      cadence: jStrOr(json['cadence'], 'daily'),
      enabled: jBool(json['enabled']),
      dailyCreditCap: jDbl(json['daily_credit_cap']),
      approvalPolicy: jStrOr(json['approval_policy'], 'ask'),
      nextRunAt: jDate(json['next_run_at']),
      lastRunAt: jDate(json['last_run_at']),
    );
  }
}

/// Today's run of a routine, from `routine_runs`.
class CeoRun {
  const CeoRun({
    required this.id,
    required this.status,
    required this.creditsSpent,
    required this.error,
    required this.createdAt,
  });

  final String id;
  final String status;
  final num creditsSpent;
  final String? error;
  final DateTime? createdAt;

  bool get failed => error != null && error!.isNotEmpty;

  factory CeoRun.fromJson(Map<String, dynamic> json) {
    return CeoRun(
      id: jStrOr(json['id']),
      status: jStrOr(json['status'], 'unknown'),
      creditsSpent: jDbl(json['credits_spent']),
      error: jStr(json['error']),
      createdAt: jDate(json['created_at']),
    );
  }
}

/// Everything the CEO tab paints.
class CeoToday {
  const CeoToday({
    required this.businessName,
    required this.credits,
    required this.callingCredits,
    required this.routines,
    required this.todayRun,
    required this.pendingApprovals,
    required this.activeSessions,
    required this.needsMigration,
    required this.dateLabel,
  });

  final String? businessName;
  final num credits;
  final num callingCredits;
  final List<CeoRoutine> routines;
  final CeoRun? todayRun;

  /// Agent approvals waiting on the owner.
  final int pendingApprovals;

  /// Harness sessions still open, which is what "Needs you" counts.
  final int activeSessions;

  /// True when `business_routines` is absent from the database.
  final bool needsMigration;

  final String dateLabel;

  /// The routine whose status the card shows: the first enabled one, else the
  /// first one, matching the web app's choice.
  CeoRoutine? get primaryRoutine {
    for (final CeoRoutine r in routines) {
      if (r.enabled) return r;
    }
    return routines.isEmpty ? null : routines.first;
  }

  bool get routineRunning => primaryRoutine?.enabled ?? false;

  /// Things genuinely blocking the owner, per the same rule the app uses
  /// everywhere else: approvals plus sessions that asked a question.
  int get needsYou => pendingApprovals + activeSessions;

  static CeoToday empty() {
    final DateTime now = DateTime.now();
    return CeoToday(
      businessName: null,
      credits: 0,
      callingCredits: 0,
      routines: const <CeoRoutine>[],
      todayRun: null,
      pendingApprovals: 0,
      activeSessions: 0,
      needsMigration: false,
      dateLabel: _label(now),
    );
  }

  factory CeoToday.fromParts({
    required Map<String, dynamic>? profile,
    required List<Map<String, dynamic>> routines,
    required Map<String, dynamic>? todayRun,
    required int pendingApprovals,
    required int activeSessions,
    required bool needsMigration,
    DateTime? now,
  }) {
    return CeoToday(
      businessName: jStr(profile?['business_name']),
      credits: jDbl(profile?['credits']),
      callingCredits: jDbl(profile?['calling_credits']),
      routines: routines.map(CeoRoutine.fromJson).toList(growable: false),
      todayRun: todayRun == null ? null : CeoRun.fromJson(todayRun),
      pendingApprovals: pendingApprovals,
      activeSessions: activeSessions,
      needsMigration: needsMigration,
      dateLabel: _label(now ?? DateTime.now()),
    );
  }

  static String _label(DateTime now) {
    const List<String> months = <String>[
      'January', 'February', 'March', 'April', 'May', 'June',
      'July', 'August', 'September', 'October', 'November', 'December',
    ];
    const List<String> days = <String>[
      'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday',
      'Sunday',
    ];
    return '${days[now.weekday - 1]} · ${now.day} ${months[now.month - 1]}';
  }
}
