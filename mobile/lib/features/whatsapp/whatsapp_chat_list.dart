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
import '../../core/ui/media.dart';
import '../../core/ui/surfaces.dart';
import '../../data/models/comms.dart';
import '../shared/selects.dart';
import 'whatsapp_templates.dart';

/// The conversation list — the web page's left sidebar.
///
/// The web sidebar has one control above the list, a search box that matches a
/// name, a phone number (digits only, so `+91 98765` finds `9198765…`) or the
/// last message, and the same rule is reproduced here. Two extra filters are
/// added where the web layout has room for them and a phone does not: *All* and
/// *Unread*, with live counts. Nothing else is filterable in the data — a chat
/// row carries `recipient_name`, `recipient_phone`, `unread_count`, `lead_id` and
/// `updated_at`, and there is no assignee or label column to filter on.
class WhatsAppChatsTab extends ConsumerStatefulWidget {
  const WhatsAppChatsTab({super.key});

  @override
  ConsumerState<WhatsAppChatsTab> createState() => _WhatsAppChatsTabState();
}

class _WhatsAppChatsTabState extends ConsumerState<WhatsAppChatsTab> {
  static const int _pageSize = 40;

  final TextEditingController _search = TextEditingController();
  bool _unreadOnly = false;

  /// How many conversations are laid out. The list is built inside the screen's
  /// outer `ListView`, so it cannot be a lazy scrollable of its own — it grows a
  /// page at a time instead of mounting two hundred rows on open.
  int _limit = _pageSize;

  @override
  void dispose() {
    _search.dispose();
    super.dispose();
  }

  List<WhatsAppChat> _filtered(List<WhatsAppChat> chats) {
    final String query = _search.text.trim().toLowerCase();
    final String digits = query.replaceAll(RegExp(r'\D'), '');
    return chats.where((WhatsAppChat chat) {
      if (_unreadOnly && chat.unread <= 0) return false;
      if (query.isEmpty) return true;
      final bool nameMatch =
          (chat.name ?? '').toLowerCase().contains(query);
      final bool phoneMatch =
          chat.phone.contains(query) ||
          (digits.isNotEmpty &&
              chat.phone.replaceAll(RegExp(r'\D'), '').contains(digits));
      final bool messageMatch =
          (chat.lastMessage ?? '').toLowerCase().contains(query);
      return nameMatch || phoneMatch || messageMatch;
    }).toList(growable: false);
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final AsyncValue<List<WhatsAppChat>> async = ref.watch(
      whatsappChatsProvider,
    );
    final List<WhatsAppChat> all = async.value ?? const <WhatsAppChat>[];
    final List<WhatsAppChat> visible = _filtered(all);
    final int unreadCount =
        all.where((WhatsAppChat chat) => chat.unread > 0).length;

    if (async.isLoading && all.isEmpty) {
      return const _ChatListSkeleton();
    }
    if (async.hasError && all.isEmpty) {
      return WebSectionError(
        error: async.error!,
        title: 'Your conversations could not be loaded',
        onRetry: () => ref.invalidate(whatsappChatsProvider),
      );
    }
    if (all.isEmpty) {
      return NoboEmptyState(
        icon: Icons.inbox_outlined,
        title: 'No active conversations yet',
        message:
            'Inbound WhatsApp replies land here. A qualifying flow or a '
            'broadcast starts the conversation from the web app.',
        actionLabel: 'Check again',
        onAction: () => ref.invalidate(whatsappChatsProvider),
      );
    }

    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      mainAxisSize: MainAxisSize.min,
      children: <Widget>[
        Row(
          children: <Widget>[
            Icon(Icons.chat_bubble_outline_rounded, size: 14, color: c.positive),
            const SizedBox(width: NoboSpace.sm),
            Expanded(
              child: Text(
                'ACTIVE CHATS${_search.text.trim().isEmpty ? '' : ' (${visible.length})'}',
                style: NoboType.micro.copyWith(
                  color: c.ink,
                  fontWeight: FontWeight.w700,
                ),
              ),
            ),
            NoboButton(
              label: 'Refresh',
              icon: Icons.refresh_rounded,
              variant: NoboButtonVariant.ghost,
              size: NoboButtonSize.small,
              onPressed: () => ref.invalidate(whatsappChatsProvider),
            ),
          ],
        ),
        const SizedBox(height: NoboSpace.sm),
        NoboTextField(
          controller: _search,
          hint: 'Search leads or numbers…',
          prefixIcon: Icons.search_rounded,
          suffix: _search.text.trim().isEmpty
              ? null
              : NoboIconButton(
                  icon: Icons.close_rounded,
                  tooltip: 'Clear search',
                  size: 32,
                  onPressed: () => setState(_search.clear),
                ),
          onChanged: (_) => setState(() {}),
        ),
        const SizedBox(height: NoboSpace.sm),
        SizedBox(
          height: 34,
          child: ListView(
            scrollDirection: Axis.horizontal,
            padding: EdgeInsets.zero,
            children: <Widget>[
              GestureDetector(
                onTap: () => setState(() => _unreadOnly = false),
                child: NoboPill(
                  label: 'All (${all.length})',
                  tone: _unreadOnly ? NoboPillTone.neutral : NoboPillTone.brand,
                  dense: true,
                  icon: _unreadOnly ? null : Icons.check_rounded,
                ),
              ),
              const SizedBox(width: NoboSpace.xs),
              GestureDetector(
                onTap: () => setState(() => _unreadOnly = true),
                child: NoboPill(
                  label: 'Unread ($unreadCount)',
                  tone: _unreadOnly ? NoboPillTone.brand : NoboPillTone.neutral,
                  dense: true,
                  icon: Icons.mark_chat_unread_outlined,
                ),
              ),
            ],
          ),
        ),
        const SizedBox(height: NoboSpace.md),
        if (visible.isEmpty)
          NoboEmptyState(
            icon: Icons.search_off_rounded,
            title: 'No matching conversations',
            message:
                'No leads or numbers found for “${_search.text.trim()}”.',
            actionLabel: 'Clear search filter',
            onAction: () => setState(() {
              _search.clear();
              _unreadOnly = false;
            }),
          )
        else ...<Widget>[
          NoboCard(
            padding: EdgeInsets.zero,
            child: Column(
              children: <Widget>[
                for (int i = 0;
                    i < visible.length && i < _limit;
                    i++) ...<Widget>[
                  if (i > 0) Divider(height: 1, color: c.hairline),
                  _ChatTile(chat: visible[i]),
                ],
              ],
            ),
          ),
          if (visible.length > _limit) ...<Widget>[
            const SizedBox(height: NoboSpace.sm),
            NoboButton(
              label: 'Show ${visible.length - _limit} more conversations',
              variant: NoboButtonVariant.tonal,
              onPressed: () => setState(() => _limit += _pageSize),
            ),
          ],
        ],
      ],
    );
  }
}

class _ChatTile extends StatelessWidget {
  const _ChatTile({required this.chat});

  final WhatsAppChat chat;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final String name = chat.displayName;

    return InkWell(
      onTap: () => unawaited(
        context.push<void>(
          '${Routes.whatsappChat(chat.id)}'
          '?name=${Uri.encodeQueryComponent(name)}',
        ),
      ),
      child: Padding(
        padding: const EdgeInsets.symmetric(
          horizontal: NoboSpace.md,
          vertical: NoboSpace.md,
        ),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            NoboAvatar(name: name, size: 40),
            const SizedBox(width: NoboSpace.md),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                mainAxisSize: MainAxisSize.min,
                children: <Widget>[
                  Row(
                    crossAxisAlignment: CrossAxisAlignment.baseline,
                    textBaseline: TextBaseline.alphabetic,
                    children: <Widget>[
                      Expanded(
                        child: Text(
                          name,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: NoboType.label.copyWith(
                            color: c.ink,
                            fontSize: 13,
                            fontWeight: FontWeight.w700,
                          ),
                        ),
                      ),
                      const SizedBox(width: NoboSpace.sm),
                      Text(
                        formatChatListStamp(chat.updatedAt),
                        style: NoboType.caption.copyWith(
                          color: c.inkTertiary,
                          fontSize: 9.5,
                          fontWeight: FontWeight.w500,
                        ),
                      ),
                    ],
                  ),
                  const SizedBox(height: 2),
                  Row(
                    children: <Widget>[
                      Expanded(
                        child: Text(
                          (chat.lastMessage ?? '').trim().isEmpty
                              ? 'No messages yet'
                              : chat.lastMessage!.trim(),
                          maxLines: 2,
                          overflow: TextOverflow.ellipsis,
                          style: NoboType.caption.copyWith(
                            color: c.inkSecondary,
                            fontSize: 11.5,
                            height: 1.35,
                          ),
                        ),
                      ),
                      if (chat.unread > 0) ...<Widget>[
                        const SizedBox(width: NoboSpace.sm),
                        Container(
                          constraints: const BoxConstraints(minWidth: 20),
                          height: 20,
                          padding: const EdgeInsets.symmetric(horizontal: 5),
                          decoration: const BoxDecoration(
                            color: NoboBrand.emerald500,
                            borderRadius: NoboRadius.rPill,
                          ),
                          child: Center(
                            child: Text(
                              '${chat.unread}',
                              style: NoboType.caption.copyWith(
                                color: Colors.white,
                                fontSize: 9.5,
                                fontWeight: FontWeight.w700,
                              ),
                            ),
                          ),
                        ),
                      ],
                    ],
                  ),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _ChatListSkeleton extends StatelessWidget {
  const _ChatListSkeleton();

  @override
  Widget build(BuildContext context) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: <Widget>[
        const NoboSkeleton(height: 48, radius: NoboRadius.md),
        const SizedBox(height: NoboSpace.base),
        for (int i = 0; i < 5; i++)
          Padding(
            padding: const EdgeInsets.only(bottom: NoboSpace.sm),
            child: Row(
              children: <Widget>[
                const NoboSkeleton(width: 40, height: 40, radius: 20),
                const SizedBox(width: NoboSpace.md),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      const NoboSkeleton(width: 120, height: 12),
                      const SizedBox(height: 6),
                      NoboSkeleton(width: i.isEven ? 210 : 160, height: 10),
                    ],
                  ),
                ),
              ],
            ),
          ),
      ],
    );
  }
}
