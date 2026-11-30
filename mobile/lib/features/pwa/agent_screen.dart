import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../app/router.dart';
import '../../core/design/nobo_colors.dart';
import '../../core/design/nobo_metrics.dart';
import '../../core/design/nobo_type.dart';
import '../../core/providers.dart';
import '../../core/ui/agent_widgets.dart';
import '../../core/ui/nobo_orb.dart';
import '../../core/utils/format.dart';
import '../../data/models/agent.dart';
import '../../data/models/profile.dart';
import 'agent_composer.dart';
import 'pwa_widgets.dart';

/// One of the six ways into the agent.
@immutable
class _WayIn {
  const _WayIn({
    required this.title,
    required this.hint,
    required this.prompt,
    required this.icon,
    required this.tint,
  });

  final String title;
  final String hint;
  final String prompt;
  final IconData icon;
  final Color tint;
}

/// NOBO AI — the agent surface.
///
/// Ported from the web app's `AgentWelcome.tsx` + `AgentChat.tsx`. The web version
/// is a full-screen `.dsh` surface: a 256px session sidebar beside the chat. Two
/// panes do not fit a phone, so the sidebar becomes a compact "Recent" strip under
/// the welcome content, and the conversation opens on top of it.
///
/// The welcome state is the important part, and it is deliberately not a generic
/// empty state:
///
///  * the orb greets you, because it is the product's face;
///  * one sentence says what the thing is for;
///  * **six** cards each send a real prompt through the same path the composer
///    uses — none of them is decorative, and there is no second code path to keep
///    working. The prompts are deliberately under-specified: they state the
///    outcome and stop, because the agent asks for what it needs (budget, offer,
///    audience) and a fully written brief here would replace its questions with
///    our guesses.
class AgentScreen extends ConsumerStatefulWidget {
  const AgentScreen({super.key});

  @override
  ConsumerState<AgentScreen> createState() => _AgentScreenState();
}

class _AgentScreenState extends ConsumerState<AgentScreen> {
  final TextEditingController _prompt = TextEditingController();
  final FocusNode _focus = FocusNode();
  bool _creating = false;

  /// The six ways in, copied from the web app including their tints.
  static const List<_WayIn> _ways = <_WayIn>[
    _WayIn(
      title: 'Campaign performance',
      hint: 'Which ads are working, which are wasting money',
      prompt:
          'Analyse how my Meta campaigns are performing. Tell me which ones are '
          'working, which are wasting money, and exactly what you would change.',
      icon: Icons.trending_up_rounded,
      tint: Color(0xFF0EA5E9),
    ),
    _WayIn(
      title: 'Whole business',
      hint: "Everything that's going on, in one picture",
      prompt:
          'Give me the full picture of the business right now — leads, calls, '
          'campaigns, ad spend, and anything that looks stuck or at risk. Tell me '
          'what needs my attention first.',
      icon: Icons.apartment_rounded,
      tint: Color(0xFF7C3AED),
    ),
    _WayIn(
      title: 'Team performance',
      hint: 'How each person is handling their leads',
      prompt:
          'Show me how my team is performing. For each team member, tell me how '
          'many leads they were assigned, how many they have actually contacted, '
          'how many moved forward or closed, and who is sitting on leads. Name the '
          'person who needs attention and why.',
      icon: Icons.groups_rounded,
      tint: Color(0xFF14B8A6),
    ),
    _WayIn(
      title: 'Hot leads',
      hint: 'The ones most likely to close, and why',
      prompt:
          'Go through the entire CRM and point out the leads most likely to close '
          'soon. Tell me who to contact first and why, with the evidence from '
          'their activity.',
      icon: Icons.local_fire_department_rounded,
      tint: Color(0xFFF97316),
    ),
    _WayIn(
      title: 'Meta ad campaign',
      hint: 'Quoted before anything is spent',
      prompt:
          'Create a Meta ad campaign for the business. Ask me anything you need '
          'before you quote it.',
      icon: Icons.rocket_launch_rounded,
      tint: Color(0xFFEC4899),
    ),
    _WayIn(
      title: 'WhatsApp broadcast',
      hint: 'Ask first, send nothing until approved',
      prompt:
          'Set up a WhatsApp broadcast campaign. Ask me what you need before '
          'anything is sent.',
      icon: Icons.send_rounded,
      tint: Color(0xFF22C55E),
    ),
  ];

  @override
  void dispose() {
    _prompt.dispose();
    _focus.dispose();
    super.dispose();
  }

  Future<void> _start({String? brief}) async {
    if (_creating) return;
    final String text = (brief ?? _prompt.text).trim();
    setState(() => _creating = true);
    try {
      final SessionsController ctl = ref.read(sessionsProvider.notifier);
      final AgentSession created = await ctl.create();
      if (!mounted) return;
      _prompt.clear();
      _focus.unfocus();
      unawaited(
        context.push(
          '${Routes.session(created.id)}'
          '${text.isEmpty ? '' : '?prompt=${Uri.encodeComponent(text)}'}',
        ),
      );
    } finally {
      if (mounted) setState(() => _creating = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final NoboProfile? profile = ref.watch(accountProvider).value;
    final List<AgentSession> sessions =
        ref.watch(sessionsProvider).value ?? const <AgentSession>[];
    final List<AgentSession> recent = sessions.take(4).toList(growable: false);

    return Scaffold(
      backgroundColor: c.canvas,
      // The web app docks a 256 dp sidebar beside the chat above tablet width and
      // overlays it below. A phone is always the overlay case, so it is a drawer.
      drawer: AgentSidebar(
        onNewSession: () => unawaited(_start()),
        onOpenSession: (String id) => unawaited(context.push(Routes.session(id))),
      ),
      body: Column(
        children: <Widget>[
          _sidebarBar(c),
          Expanded(
            child: ListView(
              padding: const EdgeInsets.fromLTRB(
                NoboSpace.gutter,
                NoboSpace.sm,
                NoboSpace.gutter,
                NoboSpace.xl,
              ),
              children: <Widget>[
                // ---- Welcome -------------------------------------------
                Center(child: _welcomeHeader(c)),

                const SizedBox(height: NoboSpace.xl),

                // ---- Ways in -------------------------------------------
                LayoutBuilder(
                  builder: (BuildContext context, BoxConstraints constraints) {
                    final bool twoUp = constraints.maxWidth >= 420;
                    const double gap = NoboSpace.md;
                    final double itemWidth = twoUp
                        ? (constraints.maxWidth - gap) / 2
                        : constraints.maxWidth;
                    return Wrap(
                      spacing: gap,
                      runSpacing: gap,
                      children: <Widget>[
                        for (final _WayIn way in _ways)
                          SizedBox(
                            width: itemWidth,
                            child: _SuggestionCard(
                              way: way,
                              onTap: _creating
                                  ? null
                                  : () => unawaited(_start(brief: way.prompt)),
                            ),
                          ),
                      ],
                    );
                  },
                ),

                // ---- Recent sessions -----------------------------------
                if (recent.isNotEmpty) ...<Widget>[
                  const SizedBox(height: NoboSpace.xl),
                  Row(
                    children: <Widget>[
                      PwaLabel(
                        'Recent · ${profile?.workspaceName ?? 'Workspace'}',
                      ),
                      const Spacer(),
                      if (sessions.length > recent.length)
                        Text(
                          '${sessions.length} total',
                          style: NoboType.caption.copyWith(
                            color: c.inkTertiary,
                            fontSize: 10.5,
                          ),
                        ),
                    ],
                  ),
                  const SizedBox(height: NoboSpace.sm),
                  for (final AgentSession s in recent)
                    Padding(
                      padding: const EdgeInsets.only(bottom: NoboSpace.sm),
                      child: PwaCard(
                        padding: const EdgeInsets.all(NoboSpace.md),
                        onTap: () =>
                            unawaited(context.push(Routes.session(s.id))),
                        child: Row(
                          children: <Widget>[
                            Expanded(
                              child: Column(
                                crossAxisAlignment: CrossAxisAlignment.start,
                                children: <Widget>[
                                  Text(
                                    s.title,
                                    style: NoboType.label.copyWith(
                                      color: c.ink,
                                      fontSize: 13.5,
                                      fontWeight: FontWeight.w700,
                                    ),
                                    maxLines: 1,
                                    overflow: TextOverflow.ellipsis,
                                  ),
                                  const SizedBox(height: 2),
                                  Text(
                                    timeAgo(s.updatedAt),
                                    style: NoboType.caption.copyWith(
                                      color: c.inkTertiary,
                                      fontSize: 10.5,
                                    ),
                                  ),
                                ],
                              ),
                            ),
                            const SizedBox(width: NoboSpace.sm),
                            AgentStatusPill(state: s.state),
                          ],
                        ),
                      ),
                    ),
                ],
              ],
            ),
          ),

          // The composer, with the web app's attach / assets / catalogue toolbar.
          AgentComposer(
            controller: _prompt,
            focusNode: _focus,
            busy: _creating,
            onSend: (String prompt) => unawaited(_start(brief: prompt)),
          ),
        ],
      ),
    );
  }

  /// The one piece of chrome the web app does not show on desktop: a way to open
  /// the sidebar on a phone.
  Widget _sidebarBar(NoboColors c) {
    return Container(
      decoration: BoxDecoration(
        border: Border(bottom: BorderSide(color: c.hairline)),
      ),
      padding: const EdgeInsets.fromLTRB(NoboSpace.sm, NoboSpace.sm, NoboSpace.md, NoboSpace.sm),
      child: Row(
        children: <Widget>[
          Builder(
            builder: (BuildContext ctx) => IconButton(
              onPressed: () => Scaffold.of(ctx).openDrawer(),
              icon: Icon(Icons.menu_rounded, size: 21, color: c.inkSecondary),
              tooltip: 'Sessions and tools',
            ),
          ),
          const SizedBox(width: 2),
          Text(
            'Nobo AI',
            style: NoboType.bodyStrong.copyWith(color: c.ink, fontSize: 15),
          ),
          const SizedBox(width: 6),
          Container(
            padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
            decoration: BoxDecoration(
              color: c.cautionWash,
              borderRadius: NoboRadius.rPill,
            ),
            child: Text(
              'ALPHA',
              style: NoboType.micro.copyWith(
                fontSize: 8,
                color: c.caution,
                letterSpacing: 0.5,
              ),
            ),
          ),
          const Spacer(),
          IconButton(
            onPressed: () => unawaited(context.push(Routes.notifications)),
            icon: Icon(
              Icons.notifications_none_rounded,
              size: 20,
              color: c.inkSecondary,
            ),
            tooltip: 'Notifications',
          ),
        ],
      ),
    );
  }

  /// Orb, greeting bubble, heading and blurb — the top of `AgentWelcome`.
  Widget _welcomeHeader(NoboColors c) {
    return Column(
      children: <Widget>[
        // The orb with its "Hello!" bubble tucked beside it.
        SizedBox(
          height: 104,
          child: Stack(
            clipBehavior: Clip.none,
            alignment: Alignment.center,
            children: <Widget>[
              const NoboOrb(size: NoboOrbSize.lg),
              Positioned(
                right: 0,
                top: -2,
                child: Container(
                  padding: const EdgeInsets.symmetric(
                    horizontal: 11,
                    vertical: 6,
                  ),
                  decoration: BoxDecoration(
                    color: Colors.white,
                    border: Border.all(color: const Color(0x247C3AED)),
                    borderRadius: const BorderRadius.only(
                      topLeft: Radius.circular(14),
                      topRight: Radius.circular(14),
                      bottomRight: Radius.circular(14),
                      bottomLeft: Radius.circular(6),
                    ),
                    boxShadow: const <BoxShadow>[
                      BoxShadow(
                        color: Color(0x0F0F172A),
                        blurRadius: 10,
                        offset: Offset(0, 3),
                      ),
                    ],
                  ),
                  child: const Text(
                    'Hello!',
                    style: TextStyle(
                      fontSize: 12.5,
                      fontWeight: FontWeight.w600,
                      color: Color(0xFF0F172A),
                    ),
                  ),
                ),
              ),
            ],
          ),
        ),

        const SizedBox(height: NoboSpace.lg),
        // 26px on a phone, 30px on a tablet — the web app's own breakpoint.
        Text(
          'Any tasks?',
          textAlign: TextAlign.center,
          style: NoboType.title.copyWith(
            fontSize: MediaQuery.sizeOf(context).width >= 600 ? 30 : 26,
            fontWeight: FontWeight.w700,
            letterSpacing: -0.52,
            color: c.ink,
          ),
        ),
        const SizedBox(height: NoboSpace.sm),
        ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 480),
          child: Text(
            "I'm Nobo, your marketing department. Ask for a creative, a video, a "
            "campaign — or just tell me what needs doing today. I'll quote before "
            'I spend anything.',
            textAlign: TextAlign.center,
            style: NoboType.body.copyWith(
              fontSize: 13.5,
              height: 1.62,
              color: c.inkSecondary,
            ),
          ),
        ),

        const SizedBox(height: NoboSpace.lg),
        // The gradient CTA. Violet â†’ pink with a glass arrow chip, so it reads
        // as something you press rather than a label.
        _GetStartedButton(
          onPressed: _creating ? null : () => unawaited(_start()),
        ),
      ],
    );
  }
}

/// "Get started" — the web app's `nobo-cta`.
class _GetStartedButton extends StatelessWidget {
  const _GetStartedButton({required this.onPressed});

  final VoidCallback? onPressed;

  @override
  Widget build(BuildContext context) {
    final bool enabled = onPressed != null;
    return Opacity(
      opacity: enabled ? 1 : 0.5,
      child: Material(
        color: Colors.transparent,
        child: InkWell(
          onTap: onPressed,
          borderRadius: NoboRadius.rPill,
          child: Ink(
            decoration: const BoxDecoration(
              borderRadius: NoboRadius.rPill,
              gradient: LinearGradient(
                begin: Alignment.topLeft,
                end: Alignment.bottomRight,
                colors: <Color>[
                  Color(0xFF7C3AED),
                  Color(0xFFA855F7),
                  Color(0xFFEC4899),
                ],
                stops: <double>[0, 0.48, 1],
              ),
            ),
            child: Padding(
              padding: const EdgeInsets.fromLTRB(22, 9, 9, 9),
              child: Row(
                mainAxisSize: MainAxisSize.min,
                children: <Widget>[
                  Text(
                    'Get started',
                    style: NoboType.label.copyWith(
                      fontSize: 14,
                      fontWeight: FontWeight.w600,
                      letterSpacing: -0.13,
                      color: Colors.white,
                    ),
                  ),
                  const SizedBox(width: 10),
                  Container(
                    width: 32,
                    height: 32,
                    decoration: const BoxDecoration(
                      shape: BoxShape.circle,
                      color: Color(0x33FFFFFF),
                    ),
                    child: const Icon(
                      Icons.arrow_forward_rounded,
                      size: 15,
                      color: Colors.white,
                    ),
                  ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}

/// One of the six ways in — a tinted icon tile, a title and a hint.
class _SuggestionCard extends StatelessWidget {
  const _SuggestionCard({required this.way, required this.onTap});

  final _WayIn way;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    final bool enabled = onTap != null;
    return Opacity(
      opacity: enabled ? 1 : 0.5,
      child: Material(
        color: Colors.white,
        borderRadius: BorderRadius.circular(16),
        child: InkWell(
          onTap: onTap,
          borderRadius: BorderRadius.circular(16),
          child: Ink(
            decoration: BoxDecoration(
              color: Colors.white,
              border: Border.all(color: const Color(0xFFE2E8F0)),
              borderRadius: BorderRadius.circular(16),
              boxShadow: const <BoxShadow>[
                BoxShadow(
                  color: Color(0x0A0F172A),
                  blurRadius: 3,
                  offset: Offset(0, 1),
                ),
              ],
            ),
            child: Padding(
              padding: const EdgeInsets.symmetric(
                horizontal: NoboSpace.base,
                vertical: NoboSpace.md,
              ),
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Container(
                    width: 36,
                    height: 36,
                    margin: const EdgeInsets.only(top: 2),
                    decoration: BoxDecoration(
                      // The web app paints the tile at 8% of the tint.
                      color: way.tint.withValues(alpha: 0.08),
                      borderRadius: BorderRadius.circular(12),
                    ),
                    child: Icon(way.icon, size: 17, color: way.tint),
                  ),
                  const SizedBox(width: NoboSpace.md),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: <Widget>[
                        Text(
                          way.title,
                          style: const TextStyle(
                            fontSize: 13,
                            height: 1.2,
                            fontWeight: FontWeight.w600,
                            color: Color(0xFF0F172A),
                          ),
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                        ),
                        const SizedBox(height: 3),
                        Text(
                          way.hint,
                          style: const TextStyle(
                            fontSize: 11.5,
                            height: 1.35,
                            fontWeight: FontWeight.w400,
                            color: Color(0xFF64748B),
                          ),
                          maxLines: 2,
                          overflow: TextOverflow.ellipsis,
                        ),
                      ],
                    ),
                  ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}

