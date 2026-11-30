import '../../core/utils/json.dart';

/// The signed-in workspace/tenant. Mirrors the `profiles` table, which is the
/// root of all tenancy in Nobogent (every other row carries `user_id`).
class NoboProfile {
  const NoboProfile({
    required this.id,
    required this.email,
    required this.fullName,
    required this.businessName,
    required this.role,
    required this.avatarUrl,
    required this.logoUrl,
    required this.credits,
    required this.subscriptionPlan,
    required this.subscriptionStatus,
    required this.contactNumber,
    required this.industry,
    required this.onboardingCompleted,
    required this.clientFeatures,
    required this.parentId,
    required this.agencyId,
    required this.enableDistribution,
    required this.callingCredits,
  });

  final String id;
  final String? email;
  final String? fullName;
  final String? businessName;
  final String role;
  final String? avatarUrl;
  final String? logoUrl;
  final double credits;
  final String? subscriptionPlan;
  final String? subscriptionStatus;
  final String? contactNumber;
  final String? industry;
  final bool onboardingCompleted;
  final List<String> clientFeatures;

  /// Who this account belongs to, when it is a team member rather than the owner.
  ///
  /// The server treats `agency_id` as the newer name and `parent_id` as the
  /// legacy one; either can be set, so both are read and the workspace id is
  /// resolved from whichever is present.
  final String? parentId;
  final String? agencyId;

  /// Whether the lead-distribution surface is switched on for this account.
  /// The web app shows a "Distribute" tab only when this is true.
  final bool enableDistribution;

  /// Calling balance, kept separate from generation `credits`.
  final double callingCredits;

  /// The workspace this account's rows belong to.
  String get workspaceId =>
      (agencyId?.isNotEmpty ?? false) ? agencyId! : (parentId ?? id);

  /// True for the role that works leads but does not own the business.
  bool get isFieldAgent => role == 'agent' || role == 'team_member';

  bool get isOwnerRole =>
      role == 'super_admin' ||
      role == 'agency' ||
      role == 'admin' ||
      role == 'client';

  /// True when the account may manage other accounts (the web app's
  /// "Accounts" settings row).
  bool get canManageAccounts => role == 'super_admin' || role == 'agency';

  /// The AI agent is currently restricted to super-admin accounts server-side.
  /// The client surfaces this honestly rather than failing with a raw 403.
  bool get canUseAgent => role == 'super_admin';

  String get displayName {
    final String? n = (fullName?.trim().isNotEmpty ?? false)
        ? fullName!.trim()
        : null;
    if (n != null) return n;
    final String? b = (businessName?.trim().isNotEmpty ?? false)
        ? businessName!.trim()
        : null;
    if (b != null) return b;
    return email?.split('@').first ?? 'there';
  }

  /// First name only, for greetings.
  String get firstName => displayName.split(RegExp(r'\s+')).first;

  String get workspaceName =>
      (businessName?.trim().isNotEmpty ?? false) ? businessName! : 'Your workspace';

  factory NoboProfile.fromJson(Map<String, dynamic> json) {
    return NoboProfile(
      id: jStrOr(json['id']),
      email: jStr(json['email']),
      fullName: jStr(json['full_name']),
      businessName: jStr(json['business_name']),
      role: jStrOr(json['role'], 'client'),
      avatarUrl: jStr(json['avatar_url']),
      logoUrl: jStr(json['logo_url']),
      credits: jDbl(json['credits']),
      subscriptionPlan: jStr(json['subscription_plan']),
      subscriptionStatus: jStr(json['subscription_status']),
      contactNumber: jStr(json['contact_number']),
      industry: jStr(json['industry']),
      onboardingCompleted: jBool(json['onboarding_completed']),
      clientFeatures: jListStrs(json['client_features']),
      parentId: jStr(json['parent_id']),
      agencyId: jStr(json['agency_id']),
      enableDistribution: jBool(json['enable_distribution']),
      callingCredits: jDbl(json['calling_credits']),
    );
  }
}
