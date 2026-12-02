import 'dart:async';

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
import '../../data/models/comms.dart';
import '../shared/selects.dart';
import '../whatsapp/whatsapp_chat_list.dart';
import '../whatsapp/whatsapp_growth_tools.dart';
import '../whatsapp/whatsapp_templates.dart';
import '../whatsapp/whatsapp_thread.dart';

/// WhatsApp Portal — the web app's `/dashboard/whatsapp`.
///
/// The web page is a single surface with three pieces: the conversation inbox
/// (a two-pane list + thread), a collapsed "Templates & broadcasts" panel, and
/// the WABA billing strip for admins. On a phone that becomes:
///
///   * this screen — header, the templates panel toggle, and the three portal
///     tabs (Chats / Broadcasts / Flows) that the previous port already had;
///   * `WhatsAppThreadView`, pushed per conversation, carrying the composer, the
///     template sender and the product sender;
///   * `WhatsAppGrowthTools`, opened deliberately, exactly as on the web.
///
/// Nothing is duplicated from `WhatsAppAutomationScreen`
/// (`/settings/whatsapp-automation`): that screen owns broadcasts, templates and
/// saved replies as data, and the empty states here link to it.
class WhatsAppScreen extends ConsumerStatefulWidget {
  const WhatsAppScreen({super.key});

  @override
  ConsumerState<WhatsAppScreen> createState() => _WhatsAppScreenState();
}

enum _WhatsAppTab { chats, broadcasts, flows }

class _WhatsAppScreenState extends ConsumerState<WhatsAppScreen> {
  _WhatsAppTab _tab = _WhatsAppTab.chats;
  bool _showGrowthTools = false;

  Future<void> _refresh() async {
    ref.invalidate(whatsappChatsProvider);
    ref.invalidate(broadcastsProvider);
    ref.invalidate(whatsappFlowsProvider);
    ref.invalidate(whatsappTemplatesProvider);
    try {
      await ref.read(whatsappChatsProvider.future);
    } catch (e) {
      // Each tab explains its own failure; a pull gesture has nowhere to put one.
      debugPrint('whatsapp refresh: $e');
    }
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;

    return RefreshIndicator(
      onRefresh: _refresh,
      color: c.primary,
      backgroundColor: c.surface,
      child: ListView(
        physics: const AlwaysScrollableScrollPhysics(),
        padding: EdgeInsets.zero,
        children: <Widget>[
          NoboPageHeader(
            eyebrow: 'WhatsApp',
            title: 'WhatsApp Portal',
            subtitle: 'Live customer and bot conversations',
            actions: <Widget>[
              NoboCircleAction(
                icon: Icons.refresh_rounded,
                onTap: () => unawaited(_refresh()),
                tooltip: 'Refresh',
              ),
              NoboCircleAction(
                icon: _showGrowthTools
                    ? Icons.unfold_less_rounded
                    : Icons.description_outlined,
                onTap: () =>
                    setState(() => _showGrowthTools = !_showGrowthTools),
                tooltip: 'Templates & broadcasts',
              ),
            ],
          ),
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: NoboSpace.gutter),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: <Widget>[
                GestureDetector(
                  onTap: () =>
                      setState(() => _showGrowthTools = !_showGrowthTools),
                  child: DecoratedBox(
                    decoration: BoxDecoration(
                      color: _showGrowthTools ? c.accent : c.surface,
                      borderRadius: NoboRadius.rSm,
                      border: Border.all(
                        color: _showGrowthTools ? c.accent : c.border,
                      ),
                    ),
                    child: Padding(
                      padding: const EdgeInsets.symmetric(
                        horizontal: NoboSpace.md,
                        vertical: NoboSpace.sm,
                      ),
                      child: Row(
                        children: <Widget>[
                          Icon(
                            Icons.description_outlined,
                            size: 13,
                            color: _showGrowthTools ? c.onPrimary : c.inkSecondary,
                          ),
                          const SizedBox(width: NoboSpace.xs),
                          Flexible(
                            child: Text(
                              'TEMPLATES & BROADCASTS',
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: NoboType.micro.copyWith(
                                color: _showGrowthTools
                                    ? c.onPrimary
                                    : c.inkSecondary,
                                fontSize: 10,
                              ),
                            ),
                          ),
                        ],
                      ),
                    ),
                  ),
                ),
                if (_showGrowthTools) ...<Widget>[
                  const SizedBox(height: NoboSpace.md),
                  WhatsAppGrowthTools(
                    onClose: () => setState(() => _showGrowthTools = false),
                  ),
                ],
                const SizedBox(height: NoboSpace.base),
                NoboSegmented<_WhatsAppTab>(
                  selected: _tab,
                  onChanged: (_WhatsAppTab value) => setState(() => _tab = value),
                  segments: const <({_WhatsAppTab value, String label})>[
                    (value: _WhatsAppTab.chats, label: 'Chats'),
                    (value: _WhatsAppTab.broadcasts, label: 'Broadcasts'),
                    (value: _WhatsAppTab.flows, label: 'Flows'),
                  ],
                ),
                const SizedBox(height: NoboSpace.base),
                switch (_tab) {
                  _WhatsAppTab.chats => const WhatsAppChatsTab(),
                  _WhatsAppTab.broadcasts => const _BroadcastsTab(),
                  _WhatsAppTab.flows => const _FlowsTab(),
                },
                const SizedBox(height: NoboSpace.giant),
              ],
            ),
          ),
        ],
      ),
    );
  }
}

/// Broadcast delivery, as the web page's broadcasts table shows it.
class _BroadcastsTab extends ConsumerWidget {
  const _BroadcastsTab();

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final NoboColors c = context.nobo;
    final AsyncValue<List<WhatsAppBroadcast>> async = ref.watch(
      broadcastsProvider,
    );
    final List<WhatsAppBroadcast> items =
        async.value ?? const <WhatsAppBroadcast>[];

    Widget openAutomation() => NoboButton(
      label: 'Open WhatsApp automation',
      icon: Icons.campaign_outlined,
      variant: NoboButtonVariant.tonal,
      onPressed: () =>
          unawaited(context.push<void>(Routes.whatsappAutomation)),
    );

    if (async.isLoading && items.isEmpty) {
      return const _TabSkeleton(rows: 4);
    }
    if (async.hasError && items.isEmpty) {
      return WebSectionError(
        error: async.error!,
        title: 'Broadcasts could not be loaded',
        onRetry: () => ref.invalidate(broadcastsProvider),
      );
    }
    if (items.isEmpty) {
      return Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: <Widget>[
          NoboEmptyState(
            icon: Icons.campaign_outlined,
            title: 'No broadcasts yet',
            message:
                'A broadcast is prepared in the Templates & broadcasts panel and '
                'sent once you approve the card in the agent conversation.',
            actionLabel: 'Compose a broadcast',
            onAction: () => ref.invalidate(broadcastsProvider),
          ),
          const SizedBox(height: NoboSpace.md),
          openAutomation(),
        ],
      );
    }

    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: <Widget>[
        for (final WhatsAppBroadcast broadcast in items)
          Padding(
            padding: const EdgeInsets.only(bottom: NoboSpace.sm),
            child: NoboCard(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                mainAxisSize: MainAxisSize.min,
                children: <Widget>[
                  Row(
                    children: <Widget>[
                      Expanded(
                        child: Text(
                          broadcast.title,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: NoboType.label.copyWith(
                            color: c.ink,
                            fontSize: 14,
                            fontWeight: FontWeight.w700,
                          ),
                        ),
                      ),
                      const SizedBox(width: NoboSpace.sm),
                      NoboPill(
                        label: broadcast.status.toUpperCase(),
                        tone: _broadcastTone(broadcast.status),
                        dense: true,
                      ),
                    ],
                  ),
                  const SizedBox(height: 6),
                  Row(
                    children: <Widget>[
                      Icon(
                        Icons.description_outlined,
                        size: 12,
                        color: c.inkTertiary,
                      ),
                      const SizedBox(width: 4),
                      Expanded(
                        child: Text(
                          broadcast.templateName ?? 'No template',
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: NoboType.caption.copyWith(
                            color: c.inkSecondary,
                            fontSize: 11.5,
                          ),
                        ),
                      ),
                      if (broadcast.sentAt != null)
                        Text(
                          formatChatTimestamp(broadcast.sentAt),
                          style: NoboType.caption.copyWith(
                            color: c.inkTertiary,
                            fontSize: 10,
                          ),
                        )
                      else if (broadcast.scheduledAt != null)
                        Text(
                          'Scheduled ${formatChatTimestamp(broadcast.scheduledAt)}',
                          style: NoboType.caption.copyWith(
                            color: c.inkTertiary,
                            fontSize: 10,
                          ),
                        ),
                    ],
                  ),
                ],
              ),
            ),
          ),
        const SizedBox(height: NoboSpace.sm),
        openAutomation(),
      ],
    );
  }

  NoboPillTone _broadcastTone(String status) {
    return switch (status.toLowerCase()) {
      'sent' || 'completed' || 'delivered' => NoboPillTone.positive,
      'sending' || 'running' || 'queued' => NoboPillTone.brand,
      'failed' || 'error' => NoboPillTone.danger,
      'scheduled' => NoboPillTone.caution,
      _ => NoboPillTone.neutral,
    };
  }
}

/// Qualifying flows, as the web page's automations list shows them.
class _FlowsTab extends ConsumerWidget {
  const _FlowsTab();

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final NoboColors c = context.nobo;
    final AsyncValue<List<WhatsAppFlow>> async = ref.watch(
      whatsappFlowsProvider,
    );
    final List<WhatsAppFlow> items = async.value ?? const <WhatsAppFlow>[];

    Widget openAutomation() => NoboButton(
      label: 'Manage WhatsApp automation',
      icon: Icons.account_tree_outlined,
      variant: NoboButtonVariant.tonal,
      onPressed: () =>
          unawaited(context.push<void>(Routes.whatsappAutomation)),
    );

    if (async.isLoading && items.isEmpty) {
      return const _TabSkeleton(rows: 4);
    }
    if (async.hasError && items.isEmpty) {
      return WebSectionError(
        error: async.error!,
        title: 'Automations could not be loaded',
        onRetry: () => ref.invalidate(whatsappFlowsProvider),
      );
    }
    if (items.isEmpty) {
      return Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: <Widget>[
          NoboEmptyState(
            icon: Icons.account_tree_outlined,
            title: 'No qualifying flows yet',
            message:
                'A flow asks the customer a few questions in WhatsApp and files '
                'the answers against their lead. Create one in WhatsApp '
                'automation.',
            actionLabel: 'Open WhatsApp automation',
            onAction: () =>
                unawaited(context.push<void>(Routes.whatsappAutomation)),
          ),
          const SizedBox(height: NoboSpace.md),
          openAutomation(),
        ],
      );
    }

    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: <Widget>[
        for (final WhatsAppFlow flow in items)
          Padding(
            padding: const EdgeInsets.only(bottom: NoboSpace.sm),
            child: NoboCard(
              child: Row(
                children: <Widget>[
                  Container(
                    width: 34,
                    height: 34,
                    decoration: BoxDecoration(
                      color: flow.active ? c.positiveWash : c.surfaceSunken,
                      borderRadius: NoboRadius.rSm,
                    ),
                    child: Icon(
                      Icons.account_tree_outlined,
                      size: 17,
                      color: flow.active ? c.positive : c.inkTertiary,
                    ),
                  ),
                  const SizedBox(width: NoboSpace.md),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      mainAxisSize: MainAxisSize.min,
                      children: <Widget>[
                        Text(
                          flow.title,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: NoboType.label.copyWith(
                            color: c.ink,
                            fontSize: 13.5,
                            fontWeight: FontWeight.w700,
                          ),
                        ),
                        if ((flow.description ?? '').isNotEmpty)
                          Text(
                            flow.description!,
                            maxLines: 2,
                            overflow: TextOverflow.ellipsis,
                            style: NoboType.caption.copyWith(
                              color: c.inkSecondary,
                              fontSize: 11.5,
                            ),
                          ),
                      ],
                    ),
                  ),
                  const SizedBox(width: NoboSpace.sm),
                  NoboPill(
                    label: flow.active ? 'ACTIVE' : 'OFF',
                    tone: flow.active
                        ? NoboPillTone.positive
                        : NoboPillTone.neutral,
                    dense: true,
                  ),
                ],
              ),
            ),
          ),
        const SizedBox(height: NoboSpace.sm),
        openAutomation(),
      ],
    );
  }
}

class _TabSkeleton extends StatelessWidget {
  const _TabSkeleton({this.rows = 4});

  final int rows;

  @override
  Widget build(BuildContext context) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: <Widget>[
        for (int i = 0; i < rows; i++)
          const Padding(
            padding: EdgeInsets.only(bottom: NoboSpace.sm),
            child: NoboSkeleton(height: 74, radius: NoboRadius.lg),
          ),
      ],
    );
  }
}

/// A single WhatsApp conversation, with a working reply composer.
///
/// Sending goes through `POST /api/whatsapp/chat`, which performs the Meta Cloud
/// API call and persists the outbound message, then the thread refreshes — the
/// same route and the same behaviour as the web page.
class WhatsAppThreadScreen extends StatelessWidget {
  const WhatsAppThreadScreen({
    required this.chatId,
    required this.title,
    super.key,
  });

  final String chatId;
  final String title;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Scaffold(
      backgroundColor: c.canvas,
      body: WhatsAppThreadView(chatId: chatId, title: title),
    );
  }
}
