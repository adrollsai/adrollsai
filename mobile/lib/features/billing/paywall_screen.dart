/// THE PAYMENT WALL — what an account sees instead of the dashboard.
///
/// The web app's wall is `/dashboard/onboarding`: an unpaid account that asks for
/// any dashboard page is redirected there (`middleware.ts:215-219`), and the last
/// step of that page is the plan. On a phone the two are separate screens, so the
/// wall gets its own route ([Routes.paywall]) and says the four things the web
/// page says, in the same order:
///
/// 1. what is blocked, and why;
/// 2. what this account is on now — plan, status, both credit wallets, whether
///    the one-per-user trial has already been claimed;
/// 3. the plans and their prices, with the same feature lists the billing page
///    shows (`features/settings/team_billing_screens.dart`);
/// 4. the actions, which are the web page's actions and nothing else.
///
/// **Nothing here takes money.** Razorpay Checkout is a browser script — cards,
/// UPI and net-banking in a hosted window that has no native equivalent — so
/// every purchase button opens the dashboard's billing page in the browser and
/// says so plainly on screen. That is the same hand-off the billing, usage, team
/// and onboarding screens already make, and it is why there is no webview here.
///
/// The restore affordance exists because that hand-off leaves the app: a customer
/// who has just paid in the browser comes back to this screen and re-reads the
/// account. If the payment is visible, the router's gate lets them straight in.
library;

import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:intl/intl.dart';
import 'package:url_launcher/url_launcher.dart';

import '../../app/router.dart';
import '../../core/config/nobo_env.dart';
import '../../core/design/nobo_colors.dart';
import '../../core/design/nobo_metrics.dart';
import '../../core/design/nobo_type.dart';
import '../../core/providers.dart';
import '../../core/ui/adaptive.dart';
import '../../core/ui/controls.dart';
import '../../core/ui/feedback.dart';
import '../../core/ui/navigation.dart';
import '../../core/ui/surfaces.dart';
import '../../core/utils/json.dart';
import '../../data/models/profile.dart';
import 'paywall_gate.dart';

/// The dashboard page that actually sells — the browser checkout host.
const String _billingPath = '/dashboard/billing';

/// The app's toast. Same shape as every other screen's.
void _snack(BuildContext context, String message) {
  if (!context.mounted) return;
  final NoboColors c = context.nobo;
  ScaffoldMessenger.of(context)
    ..hideCurrentSnackBar()
    ..showSnackBar(
      SnackBar(
        content: Text(
          message,
          style: NoboType.caption.copyWith(color: c.inkInverse),
        ),
        behavior: SnackBarBehavior.floating,
        backgroundColor: c.navy,
        duration: const Duration(seconds: 4),
      ),
    );
}

/// `1,840` — grouped digits, no trailing zeros.
String _num(num value) => NumberFormat('#,##0.##').format(value);

String _fmtDate(DateTime when) => DateFormat('d MMM yyyy').format(when);

/// `active` → `Active`. The profile stores the lower-case column value.
String _titleCase(String value) {
  final String trimmed = value.trim();
  if (trimmed.isEmpty) return trimmed;
  return '${trimmed[0].toUpperCase()}${trimmed.substring(1)}';
}

/// What the wall shows about the account: the billing page's own figures, from
/// the same endpoint (`/api/subscription/usage`), so the two screens cannot
/// disagree about the plan.
@immutable
class _AccountPlan {
  const _AccountPlan({
    required this.planName,
    required this.credits,
    required this.callingCredits,
    required this.isUnlimited,
    required this.isManagedClient,
    required this.hasPurchasedTrial,
    required this.resetDate,
  });

  final String planName;
  final double credits;
  final double callingCredits;
  final bool isUnlimited;
  final bool isManagedClient;
  final bool hasPurchasedTrial;
  final DateTime? resetDate;

  factory _AccountPlan.fromUsage(Map<String, dynamic> usage) {
    return _AccountPlan(
      planName: jStrOr(usage['planName'], 'Free Plan'),
      credits: jDbl(usage['credits']),
      callingCredits: jDbl(usage['callingCredits']),
      isUnlimited: jBool(usage['isUnlimited']),
      isManagedClient: jBool(usage['isManagedClient']),
      hasPurchasedTrial: jBool(usage['hasPurchasedTrial']),
      resetDate: jDate(usage['resetDate']),
    );
  }

  /// Demo mode: the seeded profile is the only source, so nothing is invented.
  factory _AccountPlan.fromProfile(NoboProfile? profile) {
    return _AccountPlan(
      planName: 'Free Plan',
      credits: profile?.credits ?? 0,
      callingCredits: profile?.callingCredits ?? 0,
      isUnlimited: false,
      isManagedClient: false,
      hasPurchasedTrial: false,
      resetDate: null,
    );
  }
}

/// The wall.
class PaywallScreen extends ConsumerStatefulWidget {
  const PaywallScreen({super.key});

  @override
  ConsumerState<PaywallScreen> createState() => _PaywallScreenState();
}

class _PaywallScreenState extends ConsumerState<PaywallScreen> {
  bool _loadingPlan = true;
  bool _checking = false;
  Object? _planError;
  _AccountPlan? _plan;

  @override
  void initState() {
    super.initState();
    if (ref.read(demoModeProvider)) {
      // No billing service behind a demo build: the seeded profile is all there
      // is, so there is nothing to fetch and nothing to spin on.
      _loadingPlan = false;
    } else {
      unawaited(_loadPlan(first: true));
    }
  }

  Future<void> _loadPlan({bool first = false}) async {
    if (!first && mounted) setState(() => _planError = null);
    try {
      final Map<String, dynamic> usage = await ref
          .read(workspaceRepositoryProvider)
          .subscriptionUsage(limit: 1);
      if (!mounted) return;
      setState(() {
        _plan = _AccountPlan.fromUsage(usage);
        _loadingPlan = false;
        _planError = null;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _planError = e;
        _loadingPlan = false;
      });
    }
  }

  /// Opens the dashboard's billing page. Razorpay Checkout only exists there.
  Future<void> _openCheckout() async {
    final Uri uri = Uri.parse('${NoboEnv.apiBaseUrl}$_billingPath');
    bool opened = false;
    try {
      opened = await launchUrl(uri, mode: LaunchMode.externalApplication);
    } catch (e) {
      debugPrint('paywall: could not open the dashboard: $e');
    }
    if (!opened && mounted) {
      _snack(context, 'No browser app is available on this device.');
    }
  }

  /// "I have paid" — re-reads the account and, if the payment is now visible,
  /// lets the gate move this screen out of the way.
  Future<void> _restore() async {
    setState(() => _checking = true);
    try {
      await ref.read(accountProvider.notifier).refresh();
      ref.invalidate(dashboardEntitlementProvider);
      final DashboardEntitlement entitlement = await ref.read(
        dashboardEntitlementProvider.future,
      );
      final PaywallDecision decision = entitlement.decision;
      await _loadPlan();
      if (!mounted) return;
      if (decision.mustPay) {
        _snack(
          context,
          decision.isTeamMember || decision.isWhitelisted
              ? 'Access is tied to the agency that pays for this workspace. '
                    'Ask its owner to confirm the plan is active.'
              : 'No active plan or trial is visible on this account yet. '
                    'If the payment just went through, give it a minute and '
                    'try again.',
        );
        return;
      }
      _snack(context, 'Access restored. Opening your workspace…');
      context.go(Routes.analytics);
    } catch (e) {
      if (!mounted) return;
      _snack(context, 'We could not check your account. Please try again.');
    } finally {
      if (mounted) setState(() => _checking = false);
    }
  }

  Future<void> _signOut() async {
    final bool ok = await showNoboConfirm(
      context: context,
      title: 'Sign out?',
      message:
          'Nothing on this account changes — you can sign back in at any time '
          'with the same email and password.',
      confirmLabel: 'Sign out',
      destructive: true,
    );
    if (!ok || !mounted) return;
    await ref.read(accountProvider.notifier).signOut();
    if (!mounted) return;
    context.go(Routes.login);
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final bool demo = ref.watch(demoModeProvider);
    final NoboProfile? profile = ref.watch(accountProvider).value;
    final PaywallDecision? decision = ref
        .watch(dashboardEntitlementProvider)
        .value
        ?.decision;
    final _AccountPlan? plan = demo
        ? _AccountPlan.fromProfile(profile)
        : _plan;

    return Scaffold(
      backgroundColor: c.canvas,
      body: SafeArea(
        bottom: false,
        child: RefreshIndicator(
          color: c.primary,
          backgroundColor: c.surface,
          onRefresh: demo ? () async {} : () => _loadPlan(),
          child: ListView(
            physics: const AlwaysScrollableScrollPhysics(),
            // No page gutter here: [NoboPageHeader] already carries it.
            padding: EdgeInsets.zero,
            children: <Widget>[
              const NoboPageHeader(
                eyebrow: 'Payment required',
                title: 'Your workspace is paused',
                subtitle:
                    'Everything in Nobogent runs on a plan. Start one below to '
                    'open the dashboard again.',
              ),
              Padding(
                padding: const EdgeInsets.fromLTRB(
                  NoboSpace.gutter,
                  0,
                  NoboSpace.gutter,
                  NoboSpace.giant,
                ),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    _blockedCard(c, decision),
                    const SizedBox(height: NoboSpace.base),
                    const NoboSectionHeader(
                      title: 'This account today',
                      eyebrow: 'Plan & trial',
                    ),
                    _planCard(c, plan, decision, demo),
                    const NoboSectionHeader(
                      title: 'Plans',
                      eyebrow: 'Enterprise platform',
                    ),
                    ..._plans(c, plan),
                    const SizedBox(height: NoboSpace.base),
                    _browserCard(c),
                    const SizedBox(height: NoboSpace.lg),
                    NoboButton(
                      label: 'I have paid — re-check my account',
                      icon: Icons.refresh_rounded,
                      expand: true,
                      loading: _checking,
                      onPressed: _checking ? null : () => unawaited(_restore()),
                    ),
                    const SizedBox(height: NoboSpace.sm),
                    NoboButton(
                      label: 'Sign out',
                      icon: Icons.logout_rounded,
                      variant: NoboButtonVariant.outline,
                      expand: true,
                      onPressed: () => unawaited(_signOut()),
                    ),
                    const SizedBox(height: NoboSpace.md),
                    Center(
                      child: Text(
                        'Need support or a custom package? Message us on '
                        'WhatsApp at +91 98726 69935.',
                        textAlign: TextAlign.center,
                        style: NoboType.caption.copyWith(
                          color: c.inkTertiary,
                          height: 1.5,
                        ),
                      ),
                    ),
                  ],
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  // --- What is blocked, and why --------------------------------------------

  Widget _blockedCard(NoboColors c, PaywallDecision? decision) {
    return NoboCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Container(
                width: 34,
                height: 34,
                decoration: BoxDecoration(
                  color: c.dangerWash,
                  borderRadius: NoboRadius.rSm,
                ),
                child: Icon(
                  Icons.lock_outline_rounded,
                  size: 18,
                  color: c.danger,
                ),
              ),
              const SizedBox(width: NoboSpace.md),
              Expanded(
                child: Text(
                  'Everything is locked until a plan is active',
                  style: NoboType.subtitle.copyWith(color: c.ink),
                ),
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.md),
          _lockedRow(c, Icons.home_outlined, 'Home and analytics',
              'Spend, results and what needs you'),
          _lockedRow(c, Icons.smart_toy_outlined, 'NOBO AI',
              'The agent that runs the busywork'),
          _lockedRow(c, Icons.auto_awesome_outlined, 'Creation',
              'Images, videos and reels from a brief'),
          _lockedRow(c, Icons.bolt_outlined, 'Ads',
              'Meta campaigns, budgets and the launchpad'),
          _lockedRow(c, Icons.people_outline_rounded, 'CRM and WhatsApp',
              'Leads, conversations and broadcasts'),
          const SizedBox(height: NoboSpace.md),
          Text(
            _reasonText(decision),
            style: NoboType.caption.copyWith(
              color: c.inkSecondary,
              height: 1.5,
            ),
          ),
        ],
      ),
    );
  }

  Widget _lockedRow(
    NoboColors c,
    IconData icon,
    String title,
    String detail,
  ) {
    return Padding(
      padding: const EdgeInsets.only(bottom: 7),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Padding(
            padding: const EdgeInsets.only(top: 1),
            child: Icon(icon, size: 14, color: c.inkTertiary),
          ),
          const SizedBox(width: NoboSpace.sm),
          Expanded(
            child: Text.rich(
              TextSpan(
                children: <InlineSpan>[
                  TextSpan(
                    text: '$title — ',
                    style: NoboType.body.copyWith(
                      color: c.ink,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                  TextSpan(
                    text: detail,
                    style: NoboType.body.copyWith(color: c.inkSecondary),
                  ),
                ],
              ),
            ),
          ),
        ],
      ),
    );
  }

  /// The wall's whole justification, in the account's own terms.
  String _reasonText(PaywallDecision? decision) {
    final String status = decision?.status ?? '';
    switch (decision?.reason) {
      case PaywallReason.whitelisted:
      case PaywallReason.paid:
      case PaywallReason.teamMember:
        return 'This account’s records say access is already paid for. Re-check '
            'the account below — if the workspace still does not open, its '
            'subscription row needs attention on the dashboard.';
      case PaywallReason.noProfile:
        return 'This sign-in has no workspace record yet, so there is nothing to '
            'open. Re-check the account below, or sign out and sign in again.';
      case PaywallReason.unpaid:
        return _statusReasons[status] ??
            'No plan and no active trial are on this account, so the dashboard '
                'stays closed until one is. That is the only thing standing '
                'between you and the workspace.';
      case null:
        return 'Checking what this account is entitled to…';
    }
  }

  // --- What the account is on now ------------------------------------------

  Widget _planCard(
    NoboColors c,
    _AccountPlan? plan,
    PaywallDecision? decision,
    bool demo,
  ) {
    if (demo) {
      return const NoboEmptyState(
        icon: Icons.credit_card_outlined,
        title: 'The demo build has no subscription',
        message:
            'This build runs on the seeded demo workspace, so there is no plan, '
            'no trial and no billing records behind it. Sign in with your own '
            'account to see what it is on.',
        compact: true,
      );
    }
    if (_loadingPlan) {
      return const SizedBox(
        height: 150,
        child: NoboLoading(label: 'Reading your plan…'),
      );
    }
    if (_planError != null) {
      return const NoboInlineError(
        message:
            'The plan details could not be read just now. The wall still '
            'stands; try again in a moment.',
      );
    }
    if (plan == null) {
      return const NoboEmptyState(
        icon: Icons.credit_card_outlined,
        title: 'No plan record to show',
        message:
            'This account has no subscription row yet. Starting a plan on the '
            'dashboard creates one and fills this card in.',
        compact: true,
      );
    }

    final String status = (decision?.status.isNotEmpty ?? false)
        ? _titleCase(decision!.status)
        : 'No plan';
    final bool paid = !(decision?.mustPay ?? true);
    return NoboCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Wrap(
            spacing: 6,
            runSpacing: 6,
            children: <Widget>[
              NoboPill(
                label: status,
                tone: paid ? NoboPillTone.positive : NoboPillTone.danger,
                icon: paid ? Icons.check_circle_rounded : Icons.error_outline,
                dense: true,
              ),
              if (decision?.isTeamMember ?? false)
                const NoboPill(
                  label: 'Team member',
                  tone: NoboPillTone.accent,
                  dense: true,
                ),
              if (plan.hasPurchasedTrial)
                const NoboPill(
                  label: 'Trial already used',
                  tone: NoboPillTone.caution,
                  dense: true,
                ),
            ],
          ),
          const SizedBox(height: NoboSpace.sm),
          Text(plan.planName, style: NoboType.headline.copyWith(color: c.ink)),
          const SizedBox(height: 4),
          Text(
            plan.isManagedClient
                ? 'Your plan and credits are provisioned by your agency or '
                      'service provider.'
                : 'The plan on this account, and what is left of what it buys.',
            style: NoboType.caption.copyWith(
              color: c.inkSecondary,
              height: 1.5,
            ),
          ),
          const SizedBox(height: NoboSpace.base),
          _statRow(
            c,
            Icons.toll_rounded,
            'AI credits',
            plan.isUnlimited ? 'Unlimited' : '${_num(plan.credits)} credits',
            c.accent,
          ),
          _statRow(
            c,
            Icons.phone_in_talk_rounded,
            'AI calling credits',
            plan.callingCredits > 0
                ? '${_num(plan.callingCredits)} credits'
                : 'None left',
            c.positive,
          ),
          if (plan.resetDate != null)
            _statRow(
              c,
              Icons.event_available_rounded,
              'Usage resets',
              _fmtDate(plan.resetDate!),
              c.info,
            ),
          const SizedBox(height: NoboSpace.sm),
          Text(
            'Calls draw on the calling credits; creatives, videos and the agent '
            'draw on the AI credits. The two wallets are separate and never '
            'convert into each other.',
            style: NoboType.caption.copyWith(
              color: c.inkTertiary,
              height: 1.45,
            ),
          ),
        ],
      ),
    );
  }

  Widget _statRow(
    NoboColors c,
    IconData icon,
    String label,
    String value,
    Color tone,
  ) {
    return Padding(
      padding: const EdgeInsets.only(bottom: 6),
      child: Row(
        children: <Widget>[
          Icon(icon, size: 13, color: tone),
          const SizedBox(width: 6),
          Expanded(
            child: Text(
              label,
              style: NoboType.caption.copyWith(color: c.inkSecondary),
            ),
          ),
          const SizedBox(width: NoboSpace.sm),
          Text(
            value,
            style: NoboType.numeric(
              NoboType.bodyStrong,
            ).copyWith(color: c.ink),
          ),
        ],
      ),
    );
  }

  // --- The plans -----------------------------------------------------------

  List<Widget> _plans(NoboColors c, _AccountPlan? plan) {
    return <Widget>[
      _trialCard(c, plan),
      const SizedBox(height: NoboSpace.md),
      _monthlyCard(c),
      const SizedBox(height: NoboSpace.md),
      NoboButton(
        label: 'Recharge credits in the browser',
        icon: Icons.toll_rounded,
        variant: NoboButtonVariant.outline,
        expand: true,
        onPressed: () => unawaited(_openCheckout()),
      ),
    ];
  }

  Widget _trialCard(NoboColors c, _AccountPlan? plan) {
    final bool claimed = plan?.hasPurchasedTrial ?? false;
    final Color onCard = c.onNavy;
    return NoboCard(
      color: c.navy,
      border: false,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Wrap(
            spacing: 6,
            runSpacing: 6,
            children: <Widget>[
              const NoboPill(
                label: 'Special 7-day trial',
                tone: NoboPillTone.credit,
                dense: true,
              ),
              const NoboPill(
                label: 'Once per user',
                tone: NoboPillTone.neutral,
                dense: true,
              ),
              if (claimed)
                const NoboPill(
                  label: 'Already claimed',
                  tone: NoboPillTone.danger,
                  dense: true,
                ),
            ],
          ),
          const SizedBox(height: NoboSpace.md),
          Text(
            '7 days all-access growth trial',
            style: NoboType.headline.copyWith(color: onCard),
          ),
          const SizedBox(height: 4),
          Text(
            'The whole stack for a week: AI video ads, the creative studio, the '
            'WhatsApp chatbot and automated Meta ad launches.',
            style: NoboType.caption.copyWith(
              color: onCard.withValues(alpha: 0.72),
              height: 1.5,
            ),
          ),
          const SizedBox(height: NoboSpace.md),
          _trialBullet(c, '7 full days access'),
          _trialBullet(c, '1,000 platform credits'),
          _trialBullet(c, '15 AI creatives + 2 AI videos'),
          _trialBullet(c, 'WhatsApp bot & Meta ads'),
          const SizedBox(height: NoboSpace.base),
          Row(
            crossAxisAlignment: CrossAxisAlignment.end,
            children: <Widget>[
              Text(
                '₹999',
                style: NoboType.numeric(
                  NoboType.title,
                ).copyWith(color: onCard),
              ),
              const SizedBox(width: NoboSpace.sm),
              Expanded(
                child: Padding(
                  padding: const EdgeInsets.only(bottom: 4),
                  child: Text(
                    '+ 18% GST · ₹1,179 total',
                    style: NoboType.caption.copyWith(
                      color: onCard.withValues(alpha: 0.7),
                    ),
                  ),
                ),
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.md),
          NoboButton(
            label: claimed
                ? 'Trial already claimed'
                : 'Claim the 7-day trial in the browser',
            icon: claimed
                ? Icons.block_rounded
                : Icons.shopping_bag_outlined,
            expand: true,
            variant: claimed
                ? NoboButtonVariant.outline
                : NoboButtonVariant.primary,
            onPressed: claimed ? null : () => unawaited(_openCheckout()),
          ),
          const SizedBox(height: NoboSpace.sm),
          Text(
            'Valid 7 days · one purchase per user · checkout completes in your '
            'browser',
            style: NoboType.caption.copyWith(
              color: onCard.withValues(alpha: 0.6),
            ),
          ),
        ],
      ),
    );
  }

  Widget _trialBullet(NoboColors c, String text) {
    return Padding(
      padding: const EdgeInsets.only(bottom: 5),
      child: Row(
        children: <Widget>[
          Icon(
            Icons.check_circle_rounded,
            size: 13,
            color: c.onNavy.withValues(alpha: 0.85),
          ),
          const SizedBox(width: NoboSpace.sm),
          Expanded(
            child: Text(
              text,
              style: NoboType.caption.copyWith(
                color: c.onNavy.withValues(alpha: 0.85),
                height: 1.4,
              ),
            ),
          ),
        ],
      ),
    );
  }

  Widget _monthlyCard(NoboColors c) {
    return NoboCard(
      padding: EdgeInsets.zero,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Container(
            width: double.infinity,
            padding: const EdgeInsets.symmetric(
              horizontal: NoboSpace.base,
              vertical: NoboSpace.md,
            ),
            color: c.navy,
            child: Text(
              '1 MONTH PLAN',
              style: NoboType.micro.copyWith(color: c.onNavy),
            ),
          ),
          Padding(
            padding: const EdgeInsets.all(NoboSpace.base),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Row(
                  crossAxisAlignment: CrossAxisAlignment.end,
                  children: <Widget>[
                    Text(
                      '₹9,999',
                      style: NoboType.numeric(
                        NoboType.title,
                      ).copyWith(color: c.ink),
                    ),
                    const SizedBox(width: NoboSpace.sm),
                    Expanded(
                      child: Padding(
                        padding: const EdgeInsets.only(bottom: 4),
                        child: Text(
                          '+ 18% GST',
                          style: NoboType.caption.copyWith(
                            color: c.inkTertiary,
                          ),
                        ),
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: NoboSpace.md),
                Text(
                  'INCLUDED IN THIS PLAN',
                  style: NoboType.micro.copyWith(color: c.inkTertiary),
                ),
                const SizedBox(height: NoboSpace.sm),
                for (final String feature in _monthlyFeatures)
                  Padding(
                    padding: const EdgeInsets.only(bottom: 7),
                    child: Row(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: <Widget>[
                        Icon(
                          Icons.check_circle_rounded,
                          size: 13,
                          color: c.positive,
                        ),
                        const SizedBox(width: NoboSpace.sm),
                        Expanded(
                          child: Text(
                            feature,
                            style: NoboType.body.copyWith(
                              color: c.ink,
                              fontWeight: FontWeight.w500,
                            ),
                          ),
                        ),
                      ],
                    ),
                  ),
                const SizedBox(height: NoboSpace.sm),
                NoboButton(
                  label: 'Start the 1-month plan in the browser',
                  icon: Icons.shopping_bag_outlined,
                  expand: true,
                  onPressed: () => unawaited(_openCheckout()),
                ),
                const SizedBox(height: NoboSpace.sm),
                Text(
                  'All prices are exclusive of 18% GST. Cancel anytime — there '
                  'is no long-term lock-in.',
                  style: NoboType.caption.copyWith(color: c.inkTertiary),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }

  // --- The hand-off --------------------------------------------------------

  Widget _browserCard(NoboColors c) {
    return NoboCard(
      color: c.surfaceSunken,
      border: false,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Icon(Icons.open_in_new_rounded, size: 15, color: c.inkSecondary),
              const SizedBox(width: 6),
              Expanded(
                child: Text(
                  'Checkout completes in your browser',
                  style: NoboType.label.copyWith(color: c.ink),
                ),
              ),
            ],
          ),
          const SizedBox(height: 6),
          Text(
            'Nobogent takes payment through Razorpay Checkout — cards, UPI and '
            'net-banking in a hosted window that exists only on the web. Every '
            'purchase button above opens your dashboard’s billing page, where '
            'the same plans, prices and credit packs are waiting. This screen '
            'never charges a card, and the app comes back to this one when you '
            'return.',
            style: NoboType.caption.copyWith(
              color: c.inkSecondary,
              height: 1.5,
            ),
          ),
          const SizedBox(height: NoboSpace.sm),
          Text(
            '${NoboEnv.apiBaseUrl}$_billingPath',
            style: NoboType.caption.copyWith(color: c.inkTertiary),
          ),
        ],
      ),
    );
  }
}

/// The features the billing page's 1-month card lists. Same wording, trimmed to
/// what a phone card can carry without becoming a wall of its own.
const List<String> _monthlyFeatures = <String>[
  '50 AI images · 10 AI videos',
  '5 users, each with their own login',
  'WhatsApp AI chatbot & Business API',
  'Advanced CRM and Meta ads management',
  'AI landing pages with free hosting',
];

/// The statuses that send an account to the wall, said in the customer's terms
/// rather than as a database column.
const Map<String, String> _statusReasons = <String, String>{
  'expired':
      'The paid period on this account has ended, so the dashboard is closed '
          'again. Renewing below reopens it — nothing has been deleted.',
  'past_due':
      'A payment on this account did not go through, so access is paused until '
          'it does. Nothing has been deleted.',
  'inactive':
      'The plan on this account is switched off, so the dashboard is closed. '
          'Starting a plan below reopens it with everything still in place.',
  'cancelled':
      'This account’s plan was cancelled, so the dashboard is closed again. '
          'Starting a plan below reopens it with everything still in place.',
};
