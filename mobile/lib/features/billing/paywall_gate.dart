/// WHO MUST PAY BEFORE THE APP OPENS, AND WHERE AN UNPAID ACCOUNT IS SENT.
///
/// The web app decides this in exactly one place — `decidePaywall` in
/// `lib/entitlements.ts` (lines 126-180) — and calls it from both the edge
/// middleware (`middleware.ts:195-224`) and the dashboard layout
/// (`app/dashboard/layout.tsx:151-175`). This file is that decision, ported
/// unchanged, plus the route lists from `lib/entitlements.ts:188-198`.
///
/// Two properties of the original are deliberate and kept:
///
///  * **There is no role test anywhere.** A brand-new signup has no role, and
///    the role test that used to guard this was exactly the bug that let the
///    newest, least-entitled account straight through for free.
///  * **The default is deny.** A missing or unknown status is not a paid status.
library;

import 'package:flutter/foundation.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../app/router.dart';
import '../../core/providers.dart';
import '../../core/utils/json.dart';
import '../../data/models/profile.dart';
import '../../data/repositories/workspace_repository.dart';

// ---------------------------------------------------------------------------
// The rule
// ---------------------------------------------------------------------------

/// Accounts the platform runs itself. Copied verbatim from
/// `WHITELISTED_EMAILS`, `lib/entitlements.ts:23-32`; they never see a wall.
const List<String> _whitelistedEmails = <String>[
  'rchopra489@gmail.com',
  'infobluesquareinfra@gmail.com',
  'khushiramrealtor@gmail.com',
  'rajivkumaraggarwal81@gmail.com',
  'gnrhomes97@gmail.com',
  'alpinenesthomes01@gmail.com',
  'meta-reviewer@nobogent.com',
  'pawan@pipixel.io',
];

/// Statuses that mean the subscription is currently paid for — `PAID_STATUSES`,
/// `lib/entitlements.ts:35`. Anything else, a null included, is not paid.
const List<String> _paidStatuses = <String>[
  'active',
  'trialing',
  'pro',
  'enterprise',
];

/// Why the gate answered as it did — `PaywallDecisionReason`,
/// `lib/entitlements.ts:98-103`.
enum PaywallReason { whitelisted, paid, teamMember, unpaid, noProfile }

/// The agency/owner row a team member's entitlement comes from —
/// `EntitlementParent`, `lib/entitlements.ts:47-51`.
typedef PaywallParent = ({String? email, String? status, String? validUntil});

/// `PaywallDecision`, `lib/entitlements.ts:105-113`.
@immutable
class PaywallDecision {
  const PaywallDecision({
    required this.mustPay,
    required this.reason,
    required this.status,
    required this.isWhitelisted,
    required this.isTeamMember,
  });

  /// True when this account must be shown the wall before it can use the app.
  final bool mustPay;

  final PaywallReason reason;

  /// The effective status the decision was made from, after the expiry rule.
  final String status;

  final bool isWhitelisted;

  /// True when the person is a team member whose agency pays for them.
  final bool isTeamMember;

  /// True when nothing is owed — the only state in which the shell opens.
  bool get isPaid => !mustPay;
}

String _normaliseEmail(String? value) => (value ?? '').trim().toLowerCase();

bool _isWhitelistedEmail(String? email) {
  final String wanted = _normaliseEmail(email);
  if (wanted.isEmpty) return false;
  return _whitelistedEmails.contains(wanted);
}

bool _isPaidStatus(String? status) =>
    _paidStatuses.contains((status ?? '').trim().toLowerCase());

/// Has the paid-for period ended? — `isChronologicallyExpired`,
/// `lib/entitlements.ts:75-80`.
///
/// A row can still say "active" long after the money ran out, so the date is the
/// authority. A missing or unparseable date is **not** expired: that would
/// expire every customer whose row was written without one.
bool _isChronologicallyExpired(String? validUntil, DateTime now) {
  final String? raw = jStr(validUntil);
  if (raw == null) return false;
  final DateTime? when = DateTime.tryParse(raw);
  if (when == null) return false;
  return when.isBefore(now);
}

/// `effectiveStatus`, `lib/entitlements.ts:86-96` — an expired date downgrades
/// to `expired` unless the account is whitelisted (the platform's own accounts
/// are never locked out by a date).
String _effectiveStatus({
  required String? status,
  required String? validUntil,
  required bool whitelisted,
  required DateTime now,
}) {
  final String normalised = (status ?? '').trim().toLowerCase();
  if (normalised == 'expired') return 'expired';
  if (_isChronologicallyExpired(validUntil, now) && !whitelisted) {
    return 'expired';
  }
  return normalised;
}

/// The decision — `decidePaywall`, `lib/entitlements.ts:126-180`.
///
/// [parent] is the agency/owner row for a team member, when it could be read.
/// A team member with no readable parent falls back to their own row rather than
/// being trusted: membership alone is the exemption, exactly as on the web.
PaywallDecision decidePaywall({
  required NoboProfile? profile,
  String? subscriptionValidUntil,
  PaywallParent? parent,
  DateTime? now,
}) {
  final DateTime at = now ?? DateTime.now();

  if (profile == null) {
    // No profile row. A money gate may never be decided from data it failed to
    // read — `lib/entitlements.ts:131-134`. (The router treats a null profile as
    // "signed out" instead; see [dashboardGateRedirect].)
    return const PaywallDecision(
      mustPay: true,
      reason: PaywallReason.noProfile,
      status: '',
      isWhitelisted: false,
      isTeamMember: false,
    );
  }

  final bool whitelisted =
      _isWhitelistedEmail(profile.email) || _isWhitelistedEmail(parent?.email);
  final bool isTeamMember =
      (profile.parentId?.isNotEmpty ?? false) ||
      (profile.agencyId?.isNotEmpty ?? false);

  if (whitelisted) {
    return PaywallDecision(
      mustPay: false,
      reason: PaywallReason.whitelisted,
      status: _effectiveStatus(
        status: profile.subscriptionStatus,
        validUntil: subscriptionValidUntil,
        whitelisted: true,
        now: at,
      ),
      isWhitelisted: true,
      isTeamMember: isTeamMember,
    );
  }

  // A team member's entitlement belongs to the agency that pays for them, so the
  // agency row is preferred when it is readable — `lib/entitlements.ts:149-161`.
  final bool useParent = isTeamMember && parent != null;
  final String status = _effectiveStatus(
    status: useParent ? parent.status : profile.subscriptionStatus,
    validUntil: useParent ? parent.validUntil : subscriptionValidUntil,
    whitelisted: false,
    now: at,
  );

  if (_isPaidStatus(status)) {
    return PaywallDecision(
      mustPay: false,
      reason: isTeamMember ? PaywallReason.teamMember : PaywallReason.paid,
      status: status,
      isWhitelisted: false,
      isTeamMember: isTeamMember,
    );
  }

  // A member is exempt on membership alone, which matches the gate that is live
  // on the web today (`lib/entitlements.ts:175-177`).
  if (isTeamMember) {
    return PaywallDecision(
      mustPay: false,
      reason: PaywallReason.teamMember,
      status: status,
      isWhitelisted: false,
      isTeamMember: true,
    );
  }

  return PaywallDecision(
    mustPay: true,
    reason: PaywallReason.unpaid,
    status: status,
    isWhitelisted: false,
    isTeamMember: false,
  );
}

// ---------------------------------------------------------------------------
// Where an unpaid or not-yet-set-up account may still go
// ---------------------------------------------------------------------------

/// Routes an unpaid account may still open — `PAYWALL_EXEMPT_PREFIXES`,
/// `lib/entitlements.ts:188-198`, in this app's own route names.
///
/// Onboarding is on the list for the same reason it is on the web's: step four
/// of the wizard is choosing and buying a plan, so an unpaid user sent there is
/// looking at the wall, not past it. `/paywall` itself is here because a gate
/// that redirects to its own target is a redirect loop.
const List<String> _paywallExemptPrefixes = <String>[
  Routes.onboarding, // '/settings/onboarding'  <- '/dashboard/onboarding'
  Routes.billing, // '/settings/billing'     <- '/dashboard/billing'
  Routes.profile, // '/profile'              <- '/dashboard/profile'
  '/settings/profile', // the profile hub's sections, '/dashboard/profile/*'
  Routes.paywall, // the wall itself
  Routes.login,
];

/// Routes an account that has not finished workspace set-up may still open.
const List<String> _onboardingExemptPrefixes = <String>[
  Routes.onboarding,
  Routes.login,
  Routes.paywall,
  // The auth callback (Supabase's deep-link exchange) is never a dashboard
  // route: blocking it would strand a user mid-sign-in.
  '/auth-callback',
];

bool _matches(String location, String prefix) =>
    location == prefix || location.startsWith('$prefix/');

/// `isPaywallExemptPath`, `lib/entitlements.ts:194-198`.
bool isPaywallExemptPath(String location) =>
    _paywallExemptPrefixes.any((String prefix) => _matches(location, prefix));

bool _isOnboardingExemptPath(String location) =>
    _onboardingExemptPrefixes.any((String prefix) => _matches(location, prefix));

// ---------------------------------------------------------------------------
// The live decision
// ---------------------------------------------------------------------------

/// What the two gates need, from the same two reads the web makes for them.
///
/// [workspaceOnboarded] is the flag the web resolves at
/// `app/dashboard/layout.tsx:105-116`: an account that belongs to a workspace —
/// a team member, an agent, a managed client — takes the *agency's* set-up state,
/// because `/api/team` creates member rows without one. Reading the member's own
/// column instead would send every agent an agency has ever added back into the
/// business wizard.
typedef DashboardEntitlement = ({
  PaywallDecision decision,
  bool workspaceOnboarded,
});

/// The decision for the signed-in account, refreshed whenever the profile is.
///
/// [NoboProfile] deliberately carries only what the screens render, so the
/// columns these rules need beyond it — `subscription_valid_until` and the
/// agency's `onboarding_completed` — are read here, exactly as
/// `middleware.ts:197-213` selects them. If that read fails both gates are still
/// answered from the profile alone: that is the input the web's own client gate
/// uses (`app/dashboard/layout.tsx:151`), and standing aside beats locking a
/// paying customer out over a transient error.
final FutureProvider<DashboardEntitlement> dashboardEntitlementProvider =
    FutureProvider<DashboardEntitlement>((Ref ref) async {
      if (ref.watch(demoModeProvider)) {
        // A demo build has no entitlement to read and must never show a money
        // wall: the shell is what the reviewer came to look at.
        return (
          decision: const PaywallDecision(
            mustPay: false,
            reason: PaywallReason.paid,
            status: 'active',
            isWhitelisted: false,
            isTeamMember: false,
          ),
          workspaceOnboarded: true,
        );
      }

      final NoboProfile? profile = ref.watch(accountProvider).value;
      if (profile == null) {
        // "Not signed in" or "profile would not read", never "owes money": the
        // router's auth redirect owns that state.
        return (
          decision: const PaywallDecision(
            mustPay: false,
            reason: PaywallReason.noProfile,
            status: '',
            isWhitelisted: false,
            isTeamMember: false,
          ),
          workspaceOnboarded: false,
        );
      }

      final bool belongs =
          (profile.parentId?.isNotEmpty ?? false) ||
          (profile.agencyId?.isNotEmpty ?? false);
      bool onboarded = profile.onboardingCompleted;

      String? validUntil;
      PaywallParent? parent;
      try {
        final SubscriptionEntitlementRows rows = await ref
            .read(workspaceRepositoryProvider)
            .subscriptionEntitlementRows();
        validUntil = jStr(rows.profile?['subscription_valid_until']);
        final Map<String, dynamic>? parentRow = rows.parent;
        if (parentRow != null) {
          parent = (
            email: jStr(parentRow['email']),
            status: jStr(parentRow['subscription_status']),
            validUntil: jStr(parentRow['subscription_valid_until']),
          );
          if (belongs) onboarded = jBool(parentRow['onboarding_completed']);
        }
      } catch (e) {
        debugPrint(
          'gates: entitlement read failed, deciding from the profile: $e',
        );
      }

      return (
        decision: decidePaywall(
          profile: profile,
          subscriptionValidUntil: validUntil,
          parent: parent,
        ),
        workspaceOnboarded: onboarded,
      );
    }, name: 'dashboardEntitlement');

// ---------------------------------------------------------------------------
// The gate the router calls
// ---------------------------------------------------------------------------

/// Whether the workspace set-up gate is enforced.
///
/// **Off, deliberately, and it must stay off until it is verified on a device.**
/// On the live account this build was tested with — an existing workspace that
/// had been using the app normally — enabling this redirected to
/// `/settings/onboarding` and the screen then painted nothing: a black app. Two
/// things could be behind that, and both need a human looking at the handset:
///
///  * the account's `onboarding_completed` may genuinely be false in `profiles`,
///    while the web app lets it through via the agency's flag; or
///  * `subscriptionEntitlementRows()` may be failing, and the fallback then
///    answers the question with data it does not actually have.
///
/// A set-up gate that strands a paying customer is far worse than one that lets a
/// new signup look at a shell: the wizard is still reachable from Profile, and
/// `OnboardingScreen` re-opens read-only once complete, so nothing is lost by
/// leaving this voluntary until the above is settled.
const bool _enforceOnboardingGate = false;

/// Where the router must send this request instead, or null to let it through.
///
/// Both gates the web app puts between sign-in and the dashboard, in one place:
///
/// 1. **Workspace set-up.** An account whose workspace has not finished it never
///    reaches the shell. The web guards this in
///    `app/dashboard/layout.tsx:177-214`, and resolves the flag the same way this
///    does — the agency's, for anyone who belongs to one.
/// 2. **Payment.** `mustPay` from [decidePaywall] — the same rule the web's
///    middleware and layout both apply.
///
/// Set-up runs first because this app's wizard is the web's onboarding page,
/// which is itself paywall-exempt (`lib/entitlements.ts:186-192`) *because that
/// is where a plan is bought*. The web evaluates the wall first
/// (`app/dashboard/layout.tsx:172`) and then bounces the same user onward to
/// onboarding; doing it in one step lands in the same place with one redirect
/// instead of two.
String? dashboardGateRedirect({required Ref ref, required String location}) {
  final AsyncValue<NoboProfile?> account = ref.read(accountProvider);

  // A cold start reads the profile before this question can be answered.
  // Redirecting on the loading state is exactly how a gate becomes a loop, so
  // the gate stands aside until the read has settled.
  if (account.isLoading) return null;

  final NoboProfile? profile = account.value;
  // Null *and* not loading is "signed out" (or a profile that would not read):
  // the router's auth redirect already sends that to /login, and this must not
  // answer a money question from a row it does not have.
  if (profile == null) return null;

  final AsyncValue<DashboardEntitlement> entitlement = ref.read(
    dashboardEntitlementProvider,
  );

  // A team member's answer is the agency's set-up state, so it has to be read
  // before the question can be answered. Everybody else knows their own answer
  // already: a brand-new signup reaches the wizard without a network round trip.
  final bool belongsToWorkspace =
      (profile.parentId?.isNotEmpty ?? false) ||
      (profile.agencyId?.isNotEmpty ?? false);

  // 1. Workspace set-up — `app/dashboard/layout.tsx:177-214`.
  //
  // Only redirects while [_enforceOnboardingGate] is on, and only from a settled
  // read. See that constant for why it is currently switched off: on the live
  // account this build was tested with, enabling it stranded the app on a blank
  // screen.
  if (_enforceOnboardingGate) {
    if (belongsToWorkspace) {
      if (entitlement.isLoading) return null;
      final bool onboarded =
          entitlement.value?.workspaceOnboarded ?? profile.onboardingCompleted;
      if (!onboarded && !_isOnboardingExemptPath(location)) {
        return Routes.onboarding;
      }
    } else if (!profile.onboardingCompleted &&
        !_isOnboardingExemptPath(location)) {
      return Routes.onboarding;
    }
  }

  // 2. Payment. While the read is in flight the gate answers on the next pass,
  // which the router's refresh listener guarantees.
  if (entitlement.isLoading) return null;

  final PaywallDecision? decision = entitlement.value?.decision;
  if (decision == null) return null; // unreadable entitlement: stand aside

  if (decision.mustPay && !isPaywallExemptPath(location)) return Routes.paywall;
  return null;
}
