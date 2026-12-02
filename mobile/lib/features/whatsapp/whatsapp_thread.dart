import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:url_launcher/url_launcher.dart';

import '../../app/router.dart';
import '../../core/design/nobo_colors.dart';
import '../../core/design/nobo_metrics.dart';
import '../../core/design/nobo_type.dart';
import '../../core/providers.dart';
import '../../core/ui/adaptive.dart';
import '../../core/ui/controls.dart';
import '../../core/ui/feedback.dart';
import '../../core/ui/media.dart';
import '../../core/ui/surfaces.dart';
import '../../data/models/comms.dart';
import '../../data/repositories/nobo_failure.dart';
import '../../data/workspace_source.dart';
import '../pwa/agent_attachments.dart';
import '../shared/media_widgets.dart';
import '../shared/selects.dart';
import 'whatsapp_live_preview.dart';
import 'whatsapp_template_media_picker.dart';
import 'whatsapp_templates.dart';
import 'whatsapp_text.dart';

/// One WhatsApp conversation: the web page's right-hand chat pane.
///
/// The web app is a two-pane desktop surface (list on the left, thread on the
/// right). On a phone the thread is its own page — the porting guide's rule for
/// every two-pane web layout — so this widget is pushed from the chat list and
/// owns the header, the messages and the composer.
///
/// Everything here mirrors `app/dashboard/whatsapp/page.tsx`:
///
///   * the header's `Connected to <number>` line and the CRM lead panel;
///   * message bubbles with the web app's own WhatsApp palette, template badges,
///     inline media, quick-reply buttons, timestamps and delivery ticks;
///   * day separators, exactly where the web page breaks on calendar day;
///   * the composer, including the 24-hour service-window rule: free-form replies
///     stop being allowed once the customer has been silent for a day, and the
///     only way back is a pre-approved template.
class WhatsAppThreadView extends ConsumerStatefulWidget {
  const WhatsAppThreadView({
    required this.chatId,
    required this.title,
    super.key,
  });

  final String chatId;
  final String title;

  @override
  ConsumerState<WhatsAppThreadView> createState() =>
      _WhatsAppThreadViewState();
}

class _WhatsAppThreadViewState extends ConsumerState<WhatsAppThreadView> {
  final TextEditingController _input = TextEditingController();
  final ScrollController _scroll = ScrollController();
  bool _sending = false;
  bool _showLead = false;
  String? _error;

  @override
  void dispose() {
    _input.dispose();
    _scroll.dispose();
    super.dispose();
  }

  WhatsAppChat? get _chat {
    final List<WhatsAppChat> chats =
        ref.read(whatsappChatsProvider).value ?? const <WhatsAppChat>[];
    for (final WhatsAppChat chat in chats) {
      if (chat.id == widget.chatId) return chat;
    }
    return null;
  }

  LeadSeed? get _lead {
    final String? leadId = _chat?.leadId;
    if (leadId == null || leadId.isEmpty) return null;
    for (final LeadSeed lead
        in ref.watch(leadsProvider).value ?? const <LeadSeed>[]) {
      if (lead.id == leadId) return lead;
    }
    return null;
  }

  Future<void> _refresh() async {
    ref.invalidate(whatsappMessagesProvider(widget.chatId));
    ref.invalidate(whatsappChatsProvider);
    try {
      await ref.read(whatsappMessagesProvider(widget.chatId).future);
    } catch (e) {
      debugPrint('whatsapp thread refresh: $e');
    }
  }

  Future<void> _sendText() async {
    final String text = _input.text.trim();
    if (text.isEmpty || _sending) return;
    setState(() {
      _sending = true;
      _error = null;
    });
    try {
      await ref
          .read(workspaceRepositoryProvider)
          .sendWhatsAppText(chatId: widget.chatId, text: text);
      _input.clear();
      if (!mounted) return;
      ref.invalidate(whatsappMessagesProvider(widget.chatId));
      ref.invalidate(whatsappChatsProvider);
      setState(() => _sending = false);
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _sending = false;
        _error = e is NoboFailure
            ? e.message
            : 'That message could not be sent. Try again.';
      });
    }
  }

  Future<void> _openTemplateSheet() async {
    final WhatsAppChat? chat = _chat;
    final bool? sent = await showNoboSheet<bool>(
      context: context,
      builder: (BuildContext ctx) => _TemplateComposerSheet(
        chatId: widget.chatId,
        chatName: chat?.displayName ?? widget.title,
        chatPhone: chat?.phone ?? '',
        leadName: _lead?.name,
      ),
    );
    if (sent != true || !mounted) return;
    ref.invalidate(whatsappMessagesProvider(widget.chatId));
    ref.invalidate(whatsappChatsProvider);
    ScaffoldMessenger.maybeOf(context)?.showSnackBar(
      const SnackBar(content: Text('Template message sent.')),
    );
  }

  Future<void> _openProductSheet() async {
    final bool? sent = await showNoboSheet<bool>(
      context: context,
      builder: (BuildContext ctx) => _ProductSenderSheet(chatId: widget.chatId),
    );
    if (sent != true || !mounted) return;
    ref.invalidate(whatsappMessagesProvider(widget.chatId));
    ref.invalidate(whatsappChatsProvider);
    ScaffoldMessenger.maybeOf(context)?.showSnackBar(
      const SnackBar(content: Text('Product details sent.')),
    );
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final AsyncValue<List<WhatsAppMessage>> async = ref.watch(
      whatsappMessagesProvider(widget.chatId),
    );
    final List<WhatsAppMessage> messages = _dedupe(
      async.value ?? const <WhatsAppMessage>[],
    );
    final LeadSeed? lead = _lead;
    final String name = _chat?.displayName ?? widget.title;
    final String phone = _chat?.phone ?? '';

    return Column(
      children: <Widget>[
        _header(c, name, phone, lead),
        if (_showLead && lead != null) _leadPanel(c, lead),
        if (_error != null)
          Padding(
            padding: const EdgeInsets.fromLTRB(
              NoboSpace.gutter,
              NoboSpace.sm,
              NoboSpace.gutter,
              0,
            ),
            child: NoboInlineError(
              message: _error!,
              onDismiss: () => setState(() => _error = null),
            ),
          ),
        Expanded(
          child: async.isLoading && messages.isEmpty
              ? const _ThreadSkeleton()
              : async.hasError && messages.isEmpty
              ? Padding(
                  padding: const EdgeInsets.all(NoboSpace.gutter),
                  child: WebSectionError(
                    error: async.error!,
                    title: 'This conversation could not be loaded',
                    onRetry: () => unawaited(_refresh()),
                  ),
                )
              : _messageList(c, messages),
        ),
        _composer(c, messages),
      ],
    );
  }

  List<WhatsAppMessage> _dedupe(List<WhatsAppMessage> rows) {
    final Set<String> seen = <String>{};
    final List<WhatsAppMessage> unique = <WhatsAppMessage>[];
    for (final WhatsAppMessage message in rows) {
      if (seen.add(message.id)) unique.add(message);
    }
    return unique;
  }

  Widget _header(NoboColors c, String name, String phone, LeadSeed? lead) {
    return DecoratedBox(
      decoration: BoxDecoration(
        color: c.surface,
        border: Border(bottom: BorderSide(color: c.border)),
      ),
      child: SafeArea(
        bottom: false,
        child: Padding(
          padding: const EdgeInsets.fromLTRB(
            NoboSpace.sm,
            NoboSpace.sm,
            NoboSpace.sm,
            NoboSpace.sm,
          ),
          child: Row(
            children: <Widget>[
              NoboIconButton(
                icon: Icons.arrow_back_rounded,
                tooltip: 'Back to conversations',
                onPressed: () => context.pop(),
              ),
              const SizedBox(width: NoboSpace.xs),
              NoboAvatar(name: name, size: 34),
              const SizedBox(width: NoboSpace.sm),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  mainAxisSize: MainAxisSize.min,
                  children: <Widget>[
                    Text(
                      name,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: NoboType.label.copyWith(
                        color: c.ink,
                        fontSize: 14,
                        fontWeight: FontWeight.w700,
                      ),
                    ),
                    Row(
                      children: <Widget>[
                        Container(
                          width: 5,
                          height: 5,
                          decoration: const BoxDecoration(
                            color: NoboBrand.whatsapp,
                            shape: BoxShape.circle,
                          ),
                        ),
                        const SizedBox(width: 5),
                        Expanded(
                          child: Text(
                            phone.isEmpty ? 'Connected' : 'Connected to $phone',
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: NoboType.caption.copyWith(
                              color: c.positive,
                              fontSize: 9.5,
                              fontWeight: FontWeight.w700,
                            ),
                          ),
                        ),
                      ],
                    ),
                  ],
                ),
              ),
              if (lead != null)
                NoboIconButton(
                  icon: Icons.person_outline_rounded,
                  tooltip: _showLead ? 'Hide lead info' : 'Show lead info',
                  filled: _showLead,
                  onPressed: () => setState(() => _showLead = !_showLead),
                ),
              const SizedBox(width: NoboSpace.xxs),
              NoboIconButton(
                icon: Icons.refresh_rounded,
                tooltip: 'Refresh conversation',
                onPressed: () => unawaited(_refresh()),
              ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _leadPanel(NoboColors c, LeadSeed lead) {
    return DecoratedBox(
      decoration: BoxDecoration(
        color: c.primaryWash,
        border: Border(bottom: BorderSide(color: c.border)),
      ),
      child: Padding(
        padding: const EdgeInsets.fromLTRB(
          NoboSpace.gutter,
          NoboSpace.md,
          NoboSpace.gutter,
          NoboSpace.md,
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            Row(
              children: <Widget>[
                Expanded(
                  child: Text(
                    'CRM LEAD DETAILS',
                    style: NoboType.micro.copyWith(color: c.ink),
                  ),
                ),
                Icon(
                  _showLead
                      ? Icons.keyboard_arrow_up_rounded
                      : Icons.keyboard_arrow_down_rounded,
                  size: 18,
                  color: c.inkTertiary,
                ),
              ],
            ),
            const SizedBox(height: NoboSpace.sm),
            Wrap(
              spacing: NoboSpace.md,
              runSpacing: NoboSpace.sm,
              children: <Widget>[
                _leadField(c, 'Name', lead.name),
                _leadField(c, 'Phone', lead.phone ?? '—'),
                _leadField(c, 'Stage', lead.stage),
                _leadField(c, 'Source', lead.source ?? 'WhatsApp'),
              ],
            ),
            if ((lead.notes ?? '').trim().isNotEmpty) ...<Widget>[
              const SizedBox(height: NoboSpace.sm),
              Text(
                'ACTIVITY & CALL LOGS',
                style: NoboType.micro.copyWith(color: c.inkTertiary),
              ),
              const SizedBox(height: NoboSpace.xs),
              Text(
                lead.notes!.trim(),
                maxLines: 6,
                overflow: TextOverflow.ellipsis,
                style: NoboType.caption.copyWith(
                  color: c.inkSecondary,
                  height: 1.45,
                ),
              ),
            ],
            const SizedBox(height: NoboSpace.sm),
            NoboButton(
              label: 'Open lead in CRM',
              icon: Icons.open_in_new_rounded,
              variant: NoboButtonVariant.ghost,
              size: NoboButtonSize.small,
              onPressed: () =>
                  unawaited(context.push<void>(Routes.lead(lead.id))),
            ),
          ],
        ),
      ),
    );
  }

  Widget _leadField(NoboColors c, String label, String value) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      mainAxisSize: MainAxisSize.min,
      children: <Widget>[
        Text(label.toUpperCase(), style: NoboType.micro.copyWith(color: c.inkTertiary)),
        Text(
          value,
          style: NoboType.caption.copyWith(
            color: c.ink,
            fontWeight: FontWeight.w700,
          ),
        ),
      ],
    );
  }

  Widget _messageList(NoboColors c, List<WhatsAppMessage> messages) {
    if (messages.isEmpty) {
      return SingleChildScrollView(
        padding: const EdgeInsets.all(NoboSpace.gutter),
        child: NoboEmptyState(
          icon: Icons.forum_outlined,
          title: 'No messages in this conversation yet',
          message:
              'Send a template message to open the 24-hour window, or reply '
              'below if the customer wrote in today.',
          actionLabel: 'Send a template',
          onAction: () => unawaited(_openTemplateSheet()),
        ),
      );
    }

    final List<WhatsAppTemplate> templates =
        ref.watch(whatsappTemplatesProvider).value?.templates ??
        const <WhatsAppTemplate>[];
    final LeadSeed? lead = _lead;

    return ListView.builder(
      controller: _scroll,
      padding: const EdgeInsets.fromLTRB(
        NoboSpace.md,
        NoboSpace.md,
        NoboSpace.md,
        NoboSpace.xl,
      ),
      itemCount: messages.length,
      itemBuilder: (BuildContext context, int index) {
        final WhatsAppMessage message = messages[index];
        final bool newDay = index == 0 ||
            !_sameDay(messages[index - 1].at, message.at);
        return Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            if (newDay) _dayHeader(c, message.at),
            WhatsAppMessageBubble(
              message: message,
              templates: templates,
              leadName: lead?.name ?? _chat?.displayName,
              businessName: null,
            ),
          ],
        );
      },
    );
  }

  bool _sameDay(DateTime? a, DateTime? b) {
    if (a == null || b == null) return false;
    return a.year == b.year && a.month == b.month && a.day == b.day;
  }

  Widget _dayHeader(NoboColors c, DateTime? at) {
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: NoboSpace.md),
      child: Center(
        child: DecoratedBox(
          decoration: BoxDecoration(
            color: c.surface,
            borderRadius: NoboRadius.rPill,
            border: Border.all(color: c.border),
          ),
          child: Padding(
            padding: const EdgeInsets.symmetric(
              horizontal: NoboSpace.md,
              vertical: NoboSpace.xxs + 1,
            ),
            child: Text(
              messageDateHeader(at).toUpperCase(),
              style: NoboType.micro.copyWith(
                color: c.inkSecondary,
                fontSize: 9.5,
              ),
            ),
          ),
        ),
      ),
    );
  }

  Widget _composer(NoboColors c, List<WhatsAppMessage> messages) {
    final bool windowOpen = _isWindowOpen(messages);

    return DecoratedBox(
      decoration: BoxDecoration(
        color: c.surface,
        border: Border(top: BorderSide(color: c.border)),
      ),
      child: SafeArea(
        top: false,
        child: Padding(
          padding: const EdgeInsets.fromLTRB(
            NoboSpace.md,
            NoboSpace.sm,
            NoboSpace.md,
            NoboSpace.sm,
          ),
          child: windowOpen ? _composerFields(c) : _closedWindow(c),
        ),
      ),
    );
  }

  /// Meta's rule: a business may send free-form messages for 24 hours after the
  /// customer's last message. The web page reads the same boundary off
  /// `lastInboundMessage`; after it passes, only a template re-opens the window.
  bool _isWindowOpen(List<WhatsAppMessage> messages) {
    for (final WhatsAppMessage message in messages.reversed) {
      if (!message.inbound) continue;
      final DateTime? at = message.at;
      if (at == null) return false;
      return DateTime.now().difference(at) < const Duration(hours: 24);
    }
    return false;
  }

  Widget _composerFields(NoboColors c) {
    return Row(
      crossAxisAlignment: CrossAxisAlignment.end,
      children: <Widget>[
        Expanded(
          child: DecoratedBox(
            decoration: BoxDecoration(
              color: c.surfaceSunken,
              borderRadius: NoboRadius.rPill,
              border: Border.all(color: c.border),
            ),
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: NoboSpace.base),
              child: TextField(
                controller: _input,
                minLines: 1,
                maxLines: 4,
                textCapitalization: TextCapitalization.sentences,
                style: NoboType.body.copyWith(color: c.ink, fontSize: 14.5),
                cursorColor: c.primary,
                onChanged: (_) => setState(() {}),
                onSubmitted: (_) => unawaited(_sendText()),
                decoration: InputDecoration(
                  isDense: true,
                  filled: false,
                  border: InputBorder.none,
                  enabledBorder: InputBorder.none,
                  focusedBorder: InputBorder.none,
                  contentPadding: const EdgeInsets.symmetric(vertical: 12),
                  hintText: 'Type a WhatsApp message…',
                  hintStyle: NoboType.body.copyWith(
                    color: c.inkTertiary,
                    fontSize: 14.5,
                  ),
                ),
              ),
            ),
          ),
        ),
        const SizedBox(width: NoboSpace.xs),
        NoboIconButton(
          icon: Icons.description_outlined,
          tooltip: 'Send a template message',
          filled: true,
          onPressed: () => unawaited(_openTemplateSheet()),
        ),
        NoboIconButton(
          icon: Icons.inventory_2_outlined,
          tooltip: 'Send product details',
          filled: true,
          onPressed: () => unawaited(_openProductSheet()),
        ),
        const SizedBox(width: NoboSpace.xs),
        SizedBox(
          width: 44,
          height: 44,
          child: Material(
            color: _input.text.trim().isEmpty || _sending
                ? c.surfaceSunken
                : NoboBrand.whatsapp,
            shape: const CircleBorder(),
            child: InkWell(
              customBorder: const CircleBorder(),
              onTap: _input.text.trim().isEmpty || _sending
                  ? null
                  : () => unawaited(_sendText()),
              child: Center(
                child: _sending
                    ? const SizedBox(
                        width: 16,
                        height: 16,
                        child: CircularProgressIndicator(strokeWidth: 2),
                      )
                    : Icon(
                        Icons.send_rounded,
                        size: 19,
                        color: _input.text.trim().isEmpty
                            ? c.inkTertiary
                            : Colors.white,
                      ),
              ),
            ),
          ),
        ),
      ],
    );
  }

  Widget _closedWindow(NoboColors c) {
    return NoboCard(
      color: c.cautionWash,
      border: false,
      padding: const EdgeInsets.all(NoboSpace.md),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          Row(
            children: <Widget>[
              Icon(Icons.warning_amber_rounded, size: 16, color: c.caution),
              const SizedBox(width: NoboSpace.sm),
              Expanded(
                child: Text(
                  '24H SERVICE WINDOW CLOSED',
                  style: NoboType.micro.copyWith(
                    color: c.ink,
                    fontWeight: FontWeight.w700,
                  ),
                ),
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.xxs),
          Text(
            'Free-form replies are locked. Send a pre-approved template '
            'message to resume.',
            style: NoboType.caption.copyWith(color: c.inkSecondary),
          ),
          const SizedBox(height: NoboSpace.sm),
          NoboButton(
            label: 'Send template to resume',
            icon: Icons.send_outlined,
            onPressed: () => unawaited(_openTemplateSheet()),
          ),
        ],
      ),
    );
  }
}

/// One message bubble, styled with the web app's own WhatsApp palette.
///
/// The web page resolves a great deal more than the raw text before it draws a
/// bubble — a stored template reference is expanded back into its body and
/// buttons, `[Options: …]` markers become a button row, a media message may carry
/// its image only inside the text, and an outbound message always shows double
/// ticks. All of that lives here so the thread and any future surface share it.
class WhatsAppMessageBubble extends StatelessWidget {
  const WhatsAppMessageBubble({
    required this.message,
    this.templates = const <WhatsAppTemplate>[],
    this.leadName,
    this.businessName,
    super.key,
  });

  final WhatsAppMessage message;
  final List<WhatsAppTemplate> templates;
  final String? leadName;
  final String? businessName;

  static const Color _ink = Color(0xFF111B21);
  static const Color _outbound = Color(0xFFD9FDD3);
  static const Color _tick = Color(0xFF53BDEB);
  static const Color _whatsappMuted = Color(0xFF667781);

  bool get _outboundMessage => !message.inbound;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;

    final ResolvedTemplateMessage? template = resolveTemplateMessage(
      text: message.text ?? '',
      templates: templates,
      leadName: leadName,
      businessName: businessName,
    );

    final String raw = template?.bodyText ?? (message.text ?? '');
    final ({String text, List<ExtractedButton> buttons}) extraction =
        extractInteractiveButtons(raw);
    final String text = extraction.text;

    final String? mediaUrl = (message.mediaUrl ?? '').trim().isEmpty
        ? null
        : message.mediaUrl!.trim();
    final String? fallbackImage = mediaUrl == null
        ? templateFallbackImage(template?.templateName, message.text)
        : null;
    final String? imageUrl = mediaUrl ?? fallbackImage;
    final String mediaType = (message.mediaType ?? '').toLowerCase();
    final bool isImage =
        imageUrl != null &&
        (mediaType == 'image' ||
            mediaType == 'sticker' ||
            mediaType.isEmpty ||
            fallbackImage != null);
    final bool hasText =
        text.trim().isNotEmpty && !isMediaPlaceholderText(text);

    return Align(
      alignment: _outboundMessage ? Alignment.centerRight : Alignment.centerLeft,
      child: Container(
        constraints: BoxConstraints(
          maxWidth: MediaQuery.sizeOf(context).width * 0.84,
        ),
        margin: const EdgeInsets.only(bottom: NoboSpace.sm),
        padding: const EdgeInsets.fromLTRB(
          NoboSpace.md,
          NoboSpace.sm,
          NoboSpace.md,
          NoboSpace.sm,
        ),
        decoration: BoxDecoration(
          color: _outboundMessage ? _outbound : c.surface,
          borderRadius: BorderRadius.only(
            topLeft: Radius.circular(_outboundMessage ? NoboRadius.md : 4),
            topRight: Radius.circular(_outboundMessage ? 4 : NoboRadius.md),
            bottomLeft: const Radius.circular(NoboRadius.md),
            bottomRight: const Radius.circular(NoboRadius.md),
          ),
          border: _outboundMessage ? null : Border.all(color: c.border),
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            if (template != null) _templateBadge(c, template.templateName),
            if (isImage) _image(context, imageUrl),
            if (mediaUrl != null && mediaType == 'video')
              Padding(
                padding: const EdgeInsets.only(bottom: NoboSpace.sm),
                child: ClipRRect(
                  borderRadius: NoboRadius.rSm,
                  child: LazyVideo(url: mediaUrl, aspectRatio: 16 / 9),
                ),
              ),
            if (mediaUrl != null && mediaType == 'audio')
              _attachmentRow(
                c,
                icon: Icons.graphic_eq_rounded,
                label: 'Voice note',
                url: mediaUrl,
              ),
            if (mediaUrl != null && mediaType == 'document')
              _attachmentRow(
                c,
                icon: Icons.description_outlined,
                label: 'View document',
                url: mediaUrl,
              ),
            if (hasText)
              WhatsAppFormattedText(
                text,
                style: NoboType.body.copyWith(
                  color: _ink,
                  fontSize: 13.5,
                  height: 1.42,
                ),
                strikeStyle: NoboType.body.copyWith(
                  color: _whatsappMuted,
                  fontSize: 13.5,
                  height: 1.42,
                ),
              ),
            if (!hasText && !isImage && mediaUrl == null)
              Text(
                text.trim().isEmpty ? '[Media message]' : text,
                style: NoboType.caption.copyWith(
                  color: _whatsappMuted,
                  fontStyle: FontStyle.italic,
                ),
              ),
            if (template != null && template.buttons.isNotEmpty)
              _buttonColumn(
                context,
                c,
                <ExtractedButton>[
                  for (final String label in template.buttons)
                    (label: label, url: null),
                ],
              ),
            if (extraction.buttons.isNotEmpty)
              _buttonColumn(context, c, extraction.buttons),
            _meta(c),
          ],
        ),
      ),
    );
  }

  Widget _templateBadge(NoboColors c, String templateName) {
    return Padding(
      padding: const EdgeInsets.only(bottom: NoboSpace.sm),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          Row(
            children: <Widget>[
              Flexible(
                child: Container(
                  padding: const EdgeInsets.symmetric(
                    horizontal: NoboSpace.sm,
                    vertical: 2,
                  ),
                  decoration: BoxDecoration(
                    color: c.positiveWash,
                    borderRadius: NoboRadius.rXs,
                    border: Border.all(color: c.positive.withValues(alpha: 0.35)),
                  ),
                  child: Text(
                    '📋 TEMPLATE MESSAGE',
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: NoboType.micro.copyWith(
                      color: c.positive,
                      fontSize: 9,
                      fontWeight: FontWeight.w700,
                    ),
                  ),
                ),
              ),
              const SizedBox(width: NoboSpace.sm),
              Flexible(
                child: Text(
                  templateName,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: NoboType.caption.copyWith(
                    color: _whatsappMuted,
                    fontSize: 9,
                    fontWeight: FontWeight.w700,
                  ),
                ),
              ),
            ],
          ),
          const SizedBox(height: 6),
          Divider(height: 1, color: c.ink.withValues(alpha: 0.08)),
        ],
      ),
    );
  }

  Widget _image(BuildContext context, String url) {
    return Padding(
      padding: const EdgeInsets.only(bottom: NoboSpace.sm),
      child: ClipRRect(
        borderRadius: NoboRadius.rSm,
        child: GestureDetector(
          onTap: () => unawaited(
            showImagePreviewModal(context: context, url: url),
          ),
          child: ConstrainedBox(
            constraints: BoxConstraints(
              maxHeight: MediaQuery.sizeOf(context).width * 0.7,
            ),
            child: Image.network(
              url,
              fit: BoxFit.cover,
              width: double.infinity,
              errorBuilder:
                  (BuildContext context, Object error, StackTrace? stack) =>
                      const _AttachmentNotice(
                        message: 'This image could not be loaded.',
                      ),
            ),
          ),
        ),
      ),
    );
  }

  Widget _attachmentRow(
    NoboColors c, {
    required IconData icon,
    required String label,
    required String url,
  }) {
    return Padding(
      padding: const EdgeInsets.only(bottom: NoboSpace.sm),
      child: GestureDetector(
        onTap: () => unawaited(_openExternally(url)),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            Icon(icon, size: 15, color: c.positive),
            const SizedBox(width: 5),
            Text(
              label,
              style: NoboType.caption.copyWith(
                color: c.positive,
                fontWeight: FontWeight.w700,
              ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _buttonColumn(
    BuildContext context,
    NoboColors c,
    List<ExtractedButton> buttons,
  ) {
    return Padding(
      padding: const EdgeInsets.only(top: NoboSpace.sm),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          Divider(height: 1, color: c.ink.withValues(alpha: 0.08)),
          const SizedBox(height: NoboSpace.sm),
          for (final ExtractedButton button in buttons)
            Padding(
              padding: const EdgeInsets.only(bottom: 6),
              child: DecoratedBox(
                decoration: BoxDecoration(
                  color: c.surface,
                  borderRadius: NoboRadius.rSm,
                  border: Border.all(
                    color: NoboBrand.whatsapp.withValues(alpha: 0.3),
                  ),
                ),
                child: InkWell(
                  borderRadius: NoboRadius.rSm,
                  onTap: () {
                    final String? url = button.url;
                    if (url != null && url.isNotEmpty) {
                      unawaited(_openExternally(url));
                      return;
                    }
                    ScaffoldMessenger.maybeOf(context)
                      ?..hideCurrentSnackBar()
                      ..showSnackBar(
                        SnackBar(
                          content: Text('Interactive option: “${button.label}”'),
                        ),
                      );
                  },
                  child: Padding(
                    padding: const EdgeInsets.symmetric(
                      horizontal: NoboSpace.md,
                      vertical: NoboSpace.sm,
                    ),
                    child: Row(
                      mainAxisAlignment: MainAxisAlignment.center,
                      children: <Widget>[
                        Icon(
                          button.url != null && button.url!.isNotEmpty
                              ? Icons.link_rounded
                              : Icons.radio_button_unchecked,
                          size: 13,
                          color: NoboBrand.whatsappDark,
                        ),
                        const SizedBox(width: 6),
                        Flexible(
                          child: Text(
                            button.label,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: NoboType.caption.copyWith(
                              color: NoboBrand.whatsappDark,
                              fontWeight: FontWeight.w700,
                            ),
                          ),
                        ),
                      ],
                    ),
                  ),
                ),
              ),
            ),
        ],
      ),
    );
  }

  Widget _meta(NoboColors c) {
    return Padding(
      padding: const EdgeInsets.only(top: NoboSpace.xxs),
      child: Row(
        mainAxisAlignment: MainAxisAlignment.end,
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          Text(
            formatChatTimestamp(message.at),
            style: NoboType.caption.copyWith(
              color: _whatsappMuted,
              fontSize: 9.5,
              fontWeight: FontWeight.w500,
            ),
          ),
          if (_outboundMessage) ...<Widget>[
            const SizedBox(width: 3),
            const Icon(Icons.done_all_rounded, size: 14, color: _tick),
          ],
        ],
      ),
    );
  }

  Future<void> _openExternally(String url) async {
    final Uri? uri = Uri.tryParse(url);
    if (uri == null) return;
    try {
      await launchUrl(uri, mode: LaunchMode.externalApplication);
    } catch (e) {
      debugPrint('whatsapp attachment could not be opened: $e');
    }
  }
}

class _AttachmentNotice extends StatelessWidget {
  const _AttachmentNotice({required this.message});

  final String message;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return DecoratedBox(
      decoration: BoxDecoration(
        color: c.surfaceSunken,
        borderRadius: NoboRadius.rSm,
      ),
      child: Padding(
        padding: const EdgeInsets.all(NoboSpace.md),
        child: Row(
          children: <Widget>[
            Icon(Icons.image_not_supported_outlined, size: 16, color: c.inkTertiary),
            const SizedBox(width: NoboSpace.sm),
            Expanded(
              child: Text(
                message,
                style: NoboType.caption.copyWith(color: c.inkSecondary),
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _ThreadSkeleton extends StatelessWidget {
  const _ThreadSkeleton();

  @override
  Widget build(BuildContext context) {
    return ListView(
      padding: const EdgeInsets.all(NoboSpace.gutter),
      children: <Widget>[
        for (int i = 0; i < 6; i++)
          Padding(
            padding: const EdgeInsets.only(bottom: NoboSpace.md),
            child: Align(
              alignment: i.isEven
                  ? Alignment.centerLeft
                  : Alignment.centerRight,
              child: NoboSkeleton(
                width: i.isEven ? 210 : 170,
                height: 52,
                radius: NoboRadius.md,
              ),
            ),
          ),
      ],
    );
  }
}

/// The template sender — the web page's *Send WhatsApp Template* modal.
///
/// Picking a template reads its `HEADER` component to know whether Meta demands
/// image, video or document media, shows [WhatsAppTemplateMediaPicker] for it,
/// builds one field per `{{n}}` placeholder, and renders the message with
/// [WhatsAppLivePreview] before it is sent. Sending is the same
/// `POST /api/whatsapp/chat` call the web page makes, with the template payload
/// instead of free-form text.
class _TemplateComposerSheet extends ConsumerStatefulWidget {
  const _TemplateComposerSheet({
    required this.chatId,
    required this.chatName,
    required this.chatPhone,
    this.leadName,
  });

  final String chatId;
  final String chatName;
  final String chatPhone;
  final String? leadName;

  @override
  ConsumerState<_TemplateComposerSheet> createState() =>
      _TemplateComposerSheetState();
}

class _TemplateComposerSheetState
    extends ConsumerState<_TemplateComposerSheet> {
  final List<TextEditingController> _vars = <TextEditingController>[];
  String _selected = 'hello_world';
  bool _custom = false;
  final TextEditingController _customName = TextEditingController();
  final TextEditingController _customLanguage = TextEditingController(text: 'en_US');
  String _headerMediaUrl = '';
  bool _sending = false;

  @override
  void dispose() {
    for (final TextEditingController controller in _vars) {
      controller.dispose();
    }
    _customName.dispose();
    _customLanguage.dispose();
    super.dispose();
  }

  String _businessName() {
    final String name = ref.watch(accountProvider).value?.businessName ?? '';
    return name.trim().isEmpty ? 'our team' : name.trim();
  }

  WhatsAppTemplate? _template(List<WhatsAppTemplate> all) {
    for (final WhatsAppTemplate template in all) {
      if (template.name == _selected) return template;
    }
    return null;
  }

  void _syncVars(int count) {
    while (_vars.length < count) {
      _vars.add(TextEditingController());
    }
  }

  String _varOr(int index, String fallback) {
    if (index <= _vars.length) {
      final String typed = _vars[index - 1].text.trim();
      if (typed.isNotEmpty) return typed;
    }
    return fallback;
  }

  Future<void> _send(WhatsAppTemplate? template) async {
    final String name = _custom ? _customName.text.trim() : _selected;
    if (name.isEmpty) {
      _snack('Enter the template name Meta gave it.');
      return;
    }

    // Meta takes the values positionally, so only the placeholders the template
    // actually declares are sent — the web page builds `varArray` from its own
    // `detectedTemplateVars` for the same reason.
    final List<String> values = <String>[
      for (final int index
          in template?.variables ?? const <int>[])
        _varOr(
          index,
          switch (index) {
            1 => widget.leadName ?? widget.chatName,
            2 => _businessName(),
            3 => 'your inquiry',
            _ => 'details',
          },
        ),
    ];

    setState(() => _sending = true);
    try {
      await ref.read(noboHttpProvider).postJson(
        '/api/whatsapp/chat',
        <String, dynamic>{
          'chatId': widget.chatId,
          'templateName': name,
          'language': _custom
              ? (_customLanguage.text.trim().isEmpty
                    ? 'en_US'
                    : _customLanguage.text.trim())
              : (template?.language ?? 'en_US'),
          'headerMediaUrl': _headerMediaUrl,
          'variableValues': values,
        },
      );
      if (!mounted) return;
      Navigator.of(context).pop(true);
    } catch (e) {
      if (!mounted) return;
      setState(() => _sending = false);
      _snack(
        e is NoboFailure
            ? e.message
            : 'The template could not be sent. Try again.',
      );
    }
  }

  void _snack(String message) {
    ScaffoldMessenger.maybeOf(context)
      ?..hideCurrentSnackBar()
      ..showSnackBar(SnackBar(content: Text(message)));
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final AsyncValue<WhatsAppTemplateGallery> async = ref.watch(
      whatsappTemplatesProvider,
    );
    final WhatsAppTemplateGallery gallery =
        async.value ?? WhatsAppTemplateGallery.empty;
    final List<WhatsAppTemplate> all = <WhatsAppTemplate>[
      const WhatsAppTemplate(
        name: 'hello_world',
        language: 'en_US',
        status: 'APPROVED',
        category: 'UTILITY',
        body: 'Welcome and thank you for choosing {{2}}. How can we help you '
            'today?',
      ),
      ...gallery.approved.where((WhatsAppTemplate t) => t.name != 'hello_world'),
    ];
    final WhatsAppTemplate? chosen = _template(all);
    _syncVars(chosen?.variableCount ?? 0);

    final String previewBody = chosen == null
        ? 'Hello {{1}}, here is an update regarding {{2}}.'
        : chosen.body;
    String filledPreview = previewBody;
    for (int i = 1; i <= (chosen?.variableCount ?? 0); i++) {
      filledPreview = filledPreview.replaceAll(
        '{{$i}}',
        _varOr(i, i == 1 ? widget.chatName : i == 2 ? _businessName() : '…'),
      );
    }

    return SizedBox(
      height: MediaQuery.sizeOf(context).height * 0.9,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: <Widget>[
          NoboSheetHeader(
            title: 'Send WhatsApp template',
            subtitle: 'Re-opens the 24-hour customer service window',
            onClose: () => Navigator.of(context).pop(),
          ),
          Expanded(
            child: ListView(
              padding: const EdgeInsets.fromLTRB(
                NoboSpace.gutter,
                0,
                NoboSpace.gutter,
                NoboSpace.xl,
              ),
              children: <Widget>[
                if (async.hasError)
                  Padding(
                    padding: const EdgeInsets.only(bottom: NoboSpace.md),
                    child: WebSectionError(
                      error: async.error!,
                      title: 'Templates could not be listed',
                      onRetry: () => ref.invalidate(whatsappTemplatesProvider),
                    ),
                  ),
                if (gallery.note.isNotEmpty)
                  Padding(
                    padding: const EdgeInsets.only(bottom: NoboSpace.md),
                    child: Text(
                      gallery.note,
                      style: NoboType.caption.copyWith(
                        color: c.caution,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                  ),
                SearchableSelect<String>(
                  label: 'Approved template',
                  options: <SelectOption<String>>[
                    for (final WhatsAppTemplate template in all)
                      SelectOption<String>(
                        value: template.name,
                        label: template.name,
                        subtitle: '${template.language} · ${template.category}',
                      ),
                    const SelectOption<String>(
                      value: '__custom__',
                      label: 'Custom template…',
                      subtitle: 'Type the name Meta gave it',
                    ),
                  ],
                  value: _custom ? '__custom__' : _selected,
                  hint: 'Choose a template',
                  onChanged: (String? value) {
                    setState(() {
                      _custom = value == '__custom__';
                      if (!_custom && value != null) _selected = value;
                      _headerMediaUrl = '';
                    });
                  },
                ),
                if (_custom) ...<Widget>[
                  const SizedBox(height: NoboSpace.md),
                  NoboTextField(
                    controller: _customName,
                    hint: 'e.g. follow_up_offer',
                    label: 'Template name',
                    onChanged: (_) => setState(() {}),
                  ),
                  const SizedBox(height: NoboSpace.sm),
                  NoboTextField(
                    controller: _customLanguage,
                    hint: 'en_US',
                    label: 'Language',
                  ),
                ],
                if (chosen != null &&
                    chosen.headerFormat != null &&
                    <String>['IMAGE', 'VIDEO', 'DOCUMENT']
                        .contains(chosen.headerFormat)) ...<Widget>[
                  const SizedBox(height: NoboSpace.md),
                  WhatsAppTemplateMediaPicker(
                    headerType: chosen.headerFormat!,
                    mediaUrl: _headerMediaUrl,
                    onMediaSelect: (String url) =>
                        setState(() => _headerMediaUrl = url),
                  ),
                ],
                if ((chosen?.variableCount ?? 0) > 0) ...<Widget>[
                  const SizedBox(height: NoboSpace.md),
                  Text(
                    'CUSTOMISE VARIABLES (${chosen!.variableCount} DETECTED)',
                    style: NoboType.micro.copyWith(color: c.inkTertiary),
                  ),
                  const SizedBox(height: NoboSpace.sm),
                  for (int i = 1; i <= chosen.variableCount; i++) ...<Widget>[
                    NoboTextField(
                      controller: _vars[i - 1],
                      label: 'Variable {{$i}} value',
                      hint: switch (i) {
                        1 => widget.leadName ?? widget.chatName,
                        2 => _businessName(),
                        3 => 'your inquiry',
                        _ => 'details',
                      },
                      onChanged: (_) => setState(() {}),
                    ),
                    Padding(
                      padding: const EdgeInsets.only(top: NoboSpace.xs),
                      child: Wrap(
                        spacing: NoboSpace.xs,
                        children: <Widget>[
                          _preset('Name', widget.leadName ?? widget.chatName, i),
                          _preset('Business', _businessName(), i),
                          _preset('Phone', widget.chatPhone, i),
                          _preset('Inquiry', 'your inquiry', i),
                        ],
                      ),
                    ),
                    const SizedBox(height: NoboSpace.md),
                  ],
                ],
                const SizedBox(height: NoboSpace.sm),
                WhatsAppLivePreview(
                  headerType: chosen?.headerFormat,
                  headerText: '',
                  headerMediaUrl: _headerMediaUrl,
                  bodyText: filledPreview,
                  sampleLeadName: widget.leadName ?? widget.chatName,
                  sampleBusinessName: _businessName(),
                  buttons: chosen?.buttons ?? const <WhatsAppTemplateButton>[],
                  footerText: chosen?.footer ?? '',
                ),
              ],
            ),
          ),
          DecoratedBox(
            decoration: BoxDecoration(
              color: c.surface,
              border: Border(top: BorderSide(color: c.border)),
            ),
            child: Padding(
              padding: const EdgeInsets.all(NoboSpace.gutter),
              child: Row(
                children: <Widget>[
                  Expanded(
                    child: NoboButton(
                      label: 'Cancel',
                      variant: NoboButtonVariant.ghost,
                      onPressed: () => Navigator.of(context).pop(),
                    ),
                  ),
                  const SizedBox(width: NoboSpace.sm),
                  Expanded(
                    flex: 2,
                    child: NoboButton(
                      label: 'Send template',
                      icon: Icons.send_outlined,
                      loading: _sending,
                      onPressed: _sending
                          ? null
                          : () => unawaited(_send(chosen)),
                    ),
                  ),
                ],
              ),
            ),
          ),
        ],
      ),
    );
  }

  Widget _preset(String label, String value, int index) {
    if (value.trim().isEmpty) return const SizedBox.shrink();
    return NoboButton(
      label: label,
      variant: NoboButtonVariant.outline,
      size: NoboButtonSize.small,
      onPressed: () => setState(() {
        _vars[index - 1].text = value;
      }),
    );
  }
}

/// The web page's *Select & Send Product Details* drawer.
///
/// Reads the same inventory the Catalogue tab reads ([catalogueItemsProvider]) and
/// posts the choice to `/api/whatsapp/send-products`, which builds the product
/// card message server-side.
class _ProductSenderSheet extends ConsumerStatefulWidget {
  const _ProductSenderSheet({required this.chatId});

  final String chatId;

  @override
  ConsumerState<_ProductSenderSheet> createState() => _ProductSenderSheetState();
}

class _ProductSenderSheetState extends ConsumerState<_ProductSenderSheet> {
  String? _selectedId;
  bool _sending = false;

  Future<void> _send() async {
    final String? id = _selectedId;
    if (id == null || _sending) return;
    setState(() => _sending = true);
    try {
      await ref
          .read(noboHttpProvider)
          .postJson('/api/whatsapp/send-products', <String, dynamic>{
            'chatId': widget.chatId,
            'propertyId': id,
          });
      if (!mounted) return;
      Navigator.of(context).pop(true);
    } catch (e) {
      if (!mounted) return;
      setState(() => _sending = false);
      ScaffoldMessenger.maybeOf(context)?.showSnackBar(
        SnackBar(
          content: Text(
            e is NoboFailure
                ? e.message
                : 'The product could not be sent. Try again.',
          ),
        ),
      );
    }
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final AsyncValue<List<CatalogueItem>> async = ref.watch(
      catalogueItemsProvider,
    );
    final List<CatalogueItem> items =
        async.value ?? const <CatalogueItem>[];

    return SizedBox(
      height: MediaQuery.sizeOf(context).height * 0.72,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: <Widget>[
          NoboSheetHeader(
            title: 'Send product details',
            subtitle:
                '${items.length} product${items.length == 1 ? '' : 's'} in your '
                'inventory',
            onClose: () => Navigator.of(context).pop(),
          ),
          Expanded(
            child: async.isLoading
                ? const Center(child: NoboLoading(label: 'Loading inventory…'))
                : async.hasError
                ? Padding(
                    padding: const EdgeInsets.all(NoboSpace.gutter),
                    child: WebSectionError(
                      error: async.error!,
                      title: 'Your inventory could not be read',
                      onRetry: () => ref.invalidate(catalogueItemsProvider),
                    ),
                  )
                : items.isEmpty
                ? Padding(
                    padding: const EdgeInsets.all(NoboSpace.gutter),
                    child: NoboEmptyState(
                      icon: Icons.inventory_2_outlined,
                      title: 'No products in the inventory yet',
                      message:
                          'Add a product in the Catalogue tab and it can be sent '
                          'as a WhatsApp product card.',
                      actionLabel: 'Open catalogue',
                      onAction: () => unawaited(context.push<void>(Routes.catalog)),
                    ),
                  )
                : ListView.separated(
                    padding: const EdgeInsets.fromLTRB(
                      NoboSpace.gutter,
                      0,
                      NoboSpace.gutter,
                      NoboSpace.xl,
                    ),
                    itemCount: items.length,
                    separatorBuilder: (_, _) =>
                        const SizedBox(height: NoboSpace.sm),
                    itemBuilder: (BuildContext context, int index) {
                      final CatalogueItem item = items[index];
                      final bool selected = item.id == _selectedId;
                      return NoboCard(
                        radius: NoboRadius.md,
                        color: selected ? NoboBrand.violet50 : null,
                        border: true,
                        onTap: () => setState(() => _selectedId = item.id),
                        child: Row(
                          children: <Widget>[
                            Icon(
                              selected
                                  ? Icons.radio_button_checked_rounded
                                  : Icons.radio_button_unchecked_rounded,
                              size: 18,
                              color: selected
                                  ? NoboBrand.violet600
                                  : c.inkTertiary,
                            ),
                            const SizedBox(width: NoboSpace.md),
                            Expanded(
                              child: Column(
                                crossAxisAlignment: CrossAxisAlignment.start,
                                mainAxisSize: MainAxisSize.min,
                                children: <Widget>[
                                  Text(
                                    item.title,
                                    maxLines: 1,
                                    overflow: TextOverflow.ellipsis,
                                    style: NoboType.label.copyWith(
                                      color: c.ink,
                                      fontWeight: FontWeight.w700,
                                    ),
                                  ),
                                  if ((item.subtitle ?? '').isNotEmpty)
                                    Text(
                                      item.subtitle!,
                                      maxLines: 1,
                                      overflow: TextOverflow.ellipsis,
                                      style: NoboType.caption.copyWith(
                                        color: c.inkSecondary,
                                      ),
                                    ),
                                ],
                              ),
                            ),
                          ],
                        ),
                      );
                    },
                  ),
          ),
          DecoratedBox(
            decoration: BoxDecoration(
              color: c.surface,
              border: Border(top: BorderSide(color: c.border)),
            ),
            child: Padding(
              padding: const EdgeInsets.all(NoboSpace.gutter),
              child: NoboButton(
                label: 'Send product details',
                icon: Icons.inventory_2_outlined,
                loading: _sending,
                onPressed: _selectedId == null || _sending
                    ? null
                    : () => unawaited(_send()),
              ),
            ),
          ),
        ],
      ),
    );
  }
}
