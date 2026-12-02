import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../app/router.dart';
import '../../core/design/nobo_colors.dart';
import '../../core/design/nobo_metrics.dart';
import '../../core/design/nobo_type.dart';
import '../../core/providers.dart';
import '../../core/ui/controls.dart';
import '../../core/ui/feedback.dart';
import '../../core/ui/navigation.dart';
import '../../core/ui/surfaces.dart';
import '../../data/models/ceo.dart';
import '../../data/models/profile.dart';
import 'ceo_findings_card.dart';

/// The CEO tab.
///
/// This is the business-level view of the same work the agent does: what the
/// owner pays for, what ran today, and what is still waiting on them. The web
/// app renders it on the server; here the same four reads happen through
/// [ceoTodayProvider], including its tolerance for a database that predates the
/// routines migration.
///
/// Two wallets are shown as two separate chips, which is the one piece of
/// copy the web app is emphatic about: `credits` pays for creatives and the
/// daily work, `calling_credits` pays for AI phone calls. One combined balance
/// once made a business with plenty of AI credit and no call minutes look
/// emptied, and the first time calls stopped it looked like a billing fault.
class CeoScreen extends ConsumerWidget {
  const CeoScreen({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final NoboColors c = context.nobo;
    final NoboProfile? profile = ref.watch(accountProvider).value;
    final AsyncValue<CeoToday> async = ref.watch(ceoTodayProvider);
    final CeoToday data = async.value ?? CeoToday.empty();
    final CeoRoutine? routine = data.primaryRoutine;

    return RefreshIndicator(
      onRefresh: () async {
        ref.invalidate(ceoTodayProvider);
        ref.invalidate(accountProvider);
        await ref
            .read(ceoTodayProvider.future)
            .catchError((Object _) => CeoToday.empty());
      },
      color: c.primary,
      backgroundColor: c.surface,
      child: ListView(
        physics: const AlwaysScrollableScrollPhysics(),
        padding: EdgeInsets.zero,
        children: <Widget>[
          NoboPageHeader(
            eyebrow: data.dateLabel,
            title: data.businessName ?? profile?.workspaceName ?? 'Your business',
            subtitle:
                'Your marketing person. It does the day\'s work, asks before it '
                'spends, and reports back in plain numbers.',
            actions: <Widget>[
              NoboCircleAction(
                icon: Icons.refresh_rounded,
                onTap: () => ref.invalidate(ceoTodayProvider),
                tooltip: 'Refresh',
              ),
            ],
          ),

          Padding(
            padding: const EdgeInsets.symmetric(horizontal: NoboSpace.gutter),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                // ---- Wallets ------------------------------------------
                Wrap(
                  spacing: 6,
                  runSpacing: 6,
                  children: <Widget>[
                    _WalletChip(
                      icon: Icons.toll_rounded,
                      value: data.credits,
                      label: 'AI credits',
                      fg: c.ink,
                      bg: c.surfaceSunken,
                      hint: 'Creatives, videos and the daily work',
                    ),
                    _WalletChip(
                      icon: Icons.call_rounded,
                      value: data.callingCredits,
                      label: 'calling',
                      fg: c.positive,
                      bg: c.positiveWash,
                      hint: 'The separate wallet AI phone calls draw on',
                    ),
                  ],
                ),

                const SizedBox(height: NoboSpace.base),

                if (data.needsMigration) ...<Widget>[
                  _Banner(
                    icon: Icons.warning_amber_rounded,
                    tone: c.caution,
                    wash: c.cautionWash,
                    message:
                        'The daily engine is not set up on this database yet. '
                        'Run the business-routines migration on the web app, '
                        'then pull to refresh.',
                  ),
                  const SizedBox(height: NoboSpace.md),
                ],

                // ---- Needs you ----------------------------------------
                if (data.needsYou > 0) ...<Widget>[
                  NoboCard(
                    color: c.primaryWash,
                    border: false,
                    onTap: () => context.go(Routes.nobogent),
                    child: Row(
                      children: <Widget>[
                        Container(
                          width: 38,
                          height: 38,
                          decoration: BoxDecoration(
                            color: c.surface,
                            borderRadius: BorderRadius.circular(NoboRadius.sm),
                          ),
                          child: Icon(
                            Icons.pan_tool_alt_outlined,
                            size: 18,
                            color: c.primary,
                          ),
                        ),
                        const SizedBox(width: NoboSpace.md),
                        Expanded(
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: <Widget>[
                              Text(
                                '${data.needsYou} waiting on you',
                                style: NoboType.bodyStrong.copyWith(
                                  color: c.primaryPressed,
                                ),
                              ),
                              Text(
                                'Approvals and questions the agent will not '
                                'decide without you.',
                                style: NoboType.caption.copyWith(
                                  color: c.primary,
                                  fontSize: 11,
                                  height: 1.4,
                                ),
                              ),
                            ],
                          ),
                        ),
                        Icon(
                          Icons.chevron_right_rounded,
                          size: 18,
                          color: c.primary,
                        ),
                      ],
                    ),
                  ),
                  const SizedBox(height: NoboSpace.base),
                ],

                // ---- Yesterday, in findings ----------------------------
                //
                // The web CEO page puts the daily report directly above the
                // engine card, and so does this: first what the numbers said
                // yesterday, then what is scheduled to run today. Where the work
                // is already resolved it is one tap away; where it is a judgement
                // call it stays advice.
                const CeoFindingsCard(),

                const SizedBox(height: NoboSpace.base),

                // ---- Daily marketing ----------------------------------
                NoboCard(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      Row(
                        children: <Widget>[
                          Icon(
                            Icons.event_repeat_rounded,
                            size: 16,
                            color: c.inkTertiary,
                          ),
                          const SizedBox(width: NoboSpace.sm),
                          Expanded(
                            child: Text(
                              'Your daily marketing',
                              style: NoboType.bodyStrong.copyWith(color: c.ink),
                            ),
                          ),
                          NoboPill(
                            label: data.routineRunning ? 'ON' : 'OFF',
                            dense: true,
                            tone: data.routineRunning
                                ? NoboPillTone.positive
                                : NoboPillTone.neutral,
                          ),
                        ],
                      ),
                      const SizedBox(height: NoboSpace.md),
                      if (async.isLoading && routine == null)
                        const NoboProgressBar(value: 0.02, height: 3)
                      else if (routine == null)
                        Text(
                          data.needsMigration
                              ? 'Nothing scheduled — the routines table is '
                                    'missing from this database.'
                              : 'Nothing scheduled yet. Start it from the web app '
                                    'or ask the agent to set up your daily '
                                    'marketing.',
                          style: NoboType.caption.copyWith(
                            color: c.inkSecondary,
                            height: 1.5,
                          ),
                        )
                      else ...<Widget>[
                        _Kv(
                          label: 'Today',
                          value: data.todayRun == null
                              ? 'has not started yet'
                              : data.todayRun!.status,
                          emphasis: data.todayRun?.failed ?? false,
                        ),
                        _Kv(
                          label: 'Spent today',
                          value:
                              '${_num(data.todayRun?.creditsSpent ?? 0)}'
                              '${routine.dailyCreditCap > 0 ? ' of ${_num(routine.dailyCreditCap)}' : ''}'
                              ' credits',
                        ),
                        _Kv(
                          label: 'How often',
                          value:
                              '${routine.cadenceLabel} · '
                              '${routine.asksBeforeSpending ? 'asks you before it spends' : 'spends within its daily cap'}',
                        ),
                        if (routine.nextRunAt != null)
                          _Kv(
                            label: 'Next run',
                            value: _when(routine.nextRunAt!),
                          ),
                        if (data.todayRun?.error != null)
                          Padding(
                            padding: const EdgeInsets.only(top: NoboSpace.sm),
                            child: Text(
                              data.todayRun!.error!,
                              style: NoboType.caption.copyWith(
                                color: c.danger,
                                height: 1.4,
                              ),
                            ),
                          ),
                      ],
                      const SizedBox(height: NoboSpace.md),
                      NoboButton(
                        label: 'Talk to the CEO',
                        icon: Icons.smart_toy_rounded,
                        variant: NoboButtonVariant.primary,
                        expand: true,
                        onPressed: () => context.go(Routes.nobogent),
                      ),
                    ],
                  ),
                ),

                const SizedBox(height: NoboSpace.base),

                // ---- Routines list ------------------------------------
                if (data.routines.length > 1) ...<Widget>[
                  const NoboSectionHeader(title: 'All routines'),
                  NoboCard(
                    padding: EdgeInsets.zero,
                    child: Column(
                      children: <Widget>[
                        for (int i = 0; i < data.routines.length; i++) ...<Widget>[
                          if (i > 0) Divider(height: 1, color: c.hairline),
                          Padding(
                            padding: const EdgeInsets.symmetric(
                              horizontal: NoboSpace.base,
                              vertical: NoboSpace.md,
                            ),
                            child: Row(
                              children: <Widget>[
                                Icon(
                                  routineIcon(data.routines[i].cadence),
                                  size: 16,
                                  color: c.inkTertiary,
                                ),
                                const SizedBox(width: NoboSpace.md),
                                Expanded(
                                  child: Column(
                                    crossAxisAlignment:
                                        CrossAxisAlignment.start,
                                    children: <Widget>[
                                      Text(
                                        data.routines[i].name,
                                        style: NoboType.body.copyWith(
                                          color: c.ink,
                                        ),
                                      ),
                                      Text(
                                        data.routines[i].cadenceLabel,
                                        style: NoboType.caption.copyWith(
                                          color: c.inkTertiary,
                                          fontSize: 11,
                                        ),
                                      ),
                                    ],
                                  ),
                                ),
                                NoboPill(
                                  label: data.routines[i].enabled ? 'ON' : 'OFF',
                                  dense: true,
                                  tone: data.routines[i].enabled
                                      ? NoboPillTone.positive
                                      : NoboPillTone.neutral,
                                ),
                              ],
                            ),
                          ),
                        ],
                      ],
                    ),
                  ),
                ],

                const SizedBox(height: NoboSpace.xl),
                Text(
                  'This tab is the business-level view: what you are spending, '
                  'what ran today, and what your marketing person needs a '
                  'decision on. The day-to-day conversation lives in Nobo AI.',
                  style: NoboType.caption.copyWith(
                    color: c.inkTertiary,
                    height: 1.5,
                  ),
                ),
                const SizedBox(height: NoboSpace.giant),
              ],
            ),
          ),
        ],
      ),
    );
  }

  static IconData routineIcon(String cadence) => switch (cadence.toLowerCase()) {
    'daily' => Icons.today_rounded,
    'weekly' => Icons.date_range_rounded,
    'hourly' => Icons.schedule_rounded,
    _ => Icons.event_repeat_rounded,
  };

  static String _num(num value) {
    final int i = value.round();
    final String s = i.toString();
    if (s.length <= 3) return s;
    // Indian digit grouping: last three, then pairs.
    final String last3 = s.substring(s.length - 3);
    final String rest = s.substring(0, s.length - 3);
    final StringBuffer buf = StringBuffer();
    for (int k = 0; k < rest.length; k++) {
      final int fromEnd = rest.length - k;
      buf.write(rest[k]);
      if (fromEnd > 1 && fromEnd % 2 == 1) buf.write(',');
    }
    return '${buf.toString()},$last3';
  }

  static String _when(DateTime at) {
    final Duration d = at.difference(DateTime.now());
    if (d.inMinutes < 0) return 'due';
    if (d.inMinutes < 60) return 'in ${d.inMinutes} min';
    if (d.inHours < 24) return 'in ${d.inHours}h';
    return 'in ${d.inDays}d';
  }
}

/// One of the two wallets. Deliberately its own chip rather than a merged
/// balance — see the class comment on [CeoScreen].
class _WalletChip extends StatelessWidget {
  const _WalletChip({
    required this.icon,
    required this.value,
    required this.label,
    required this.fg,
    required this.bg,
    required this.hint,
  });

  final IconData icon;
  final num value;
  final String label;
  final Color fg;
  final Color bg;
  final String hint;

  @override
  Widget build(BuildContext context) {
    return Tooltip(
      message: hint,
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: NoboSpace.md, vertical: 7),
        decoration: BoxDecoration(
          color: bg,
          borderRadius: NoboRadius.rPill,
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            Icon(icon, size: 13, color: fg),
            const SizedBox(width: 5),
            Text(
              CeoScreen._num(value),
              style: NoboType.numeric(NoboType.label).copyWith(color: fg),
            ),
            const SizedBox(width: 4),
            Text(
              label,
              style: NoboType.caption.copyWith(
                color: fg.withValues(alpha: 0.7),
                fontSize: 11,
                fontWeight: FontWeight.w600,
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// Small label/value pair, matching the web app's `<dl>` treatment.
class _Kv extends StatelessWidget {
  const _Kv({
    required this.label,
    required this.value,
    this.emphasis = false,
  });

  final String label;
  final String value;
  final bool emphasis;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Padding(
      padding: const EdgeInsets.only(bottom: NoboSpace.sm),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Text(
            label.toUpperCase(),
            style: NoboType.micro.copyWith(
              color: c.inkTertiary,
              fontSize: 9.5,
              letterSpacing: 0.6,
            ),
          ),
          const SizedBox(height: 1),
          Text(
            value,
            style: NoboType.body.copyWith(
              color: emphasis ? c.danger : c.ink,
            ),
          ),
        ],
      ),
    );
  }
}

class _Banner extends StatelessWidget {
  const _Banner({
    required this.icon,
    required this.tone,
    required this.wash,
    required this.message,
  });

  final IconData icon;
  final Color tone;
  final Color wash;
  final String message;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.all(NoboSpace.md),
      decoration: BoxDecoration(color: wash, borderRadius: NoboRadius.rSm),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Icon(icon, size: 16, color: tone),
          const SizedBox(width: NoboSpace.sm),
          Expanded(
            child: Text(
              message,
              style: NoboType.caption.copyWith(color: tone, height: 1.45),
            ),
          ),
        ],
      ),
    );
  }
}
