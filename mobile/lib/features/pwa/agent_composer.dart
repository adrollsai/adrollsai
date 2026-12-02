import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../core/design/nobo_colors.dart';
import '../../core/design/nobo_metrics.dart';
import '../../core/design/nobo_type.dart';
import '../../core/providers.dart';
import '../../data/models/agent.dart';
import 'agent_attachments.dart';
import 'create_panel.dart';
import 'dictate_button.dart';
import 'file_manager_sheet.dart';
import 'skills_drawer.dart';

/// The agent composer, with the web app's full toolbar.
///
/// The web version (`AgentChat.tsx`) puts six controls in one row under the text
/// box, in this order:
///
///  * **＋** attach a file
///  * **open folder** pick from the asset library
///  * **package** attach catalogue items as context, with a count badge
///  * **mic** dictate
///  * **Create** seed a creative job as a conversation
///  * **rocket** run in the background, then **send/stop**
///
/// On a phone that row does not fit at 360 dp, and the web app itself hides two
/// of its own controls below `sm` for exactly this reason. So the less-common
/// actions collapse into a single overflow button, while attach, assets and send
/// stay on the row — those are the three that were reported missing, and they are
/// the three used on every message.
///
/// Everything the composer collects is folded into the prompt text before it is
/// sent, using the same `[Attached File: …]` header and catalogue block the web
/// app builds. One string leaves this widget; nothing downstream needs to know
/// about attachments.
class AgentComposer extends ConsumerStatefulWidget {
  const AgentComposer({
    required this.controller,
    required this.onSend,
    this.focusNode,
    this.busy = false,
    this.hint = 'Ask Nobo anything…',
    this.showSafeArea = true,
    super.key,
  });

  final TextEditingController controller;
  final FocusNode? focusNode;

  /// Receives the fully-composed prompt.
  final ValueChanged<String> onSend;

  /// A turn is running: send stays available (it steers) but the icon changes.
  final bool busy;

  final String hint;
  final bool showSafeArea;

  @override
  ConsumerState<AgentComposer> createState() => _AgentComposerState();
}

class _AgentComposerState extends ConsumerState<AgentComposer> {
  final List<AgentAttachment> _attachments = <AgentAttachment>[];
  bool _uploading = false;

  bool get _busy => _uploading;

  Future<void> _attachFile() async {
    if (_busy) return;
    setState(() => _uploading = true);
    try {
      final AgentAttachment? a = await pickAndUploadAttachment(
        context: context,
        ref: ref,
      );
      if (a != null && mounted) setState(() => _attachments.add(a));
    } catch (e) {
      if (mounted) _snack('That file could not be attached: $e');
    } finally {
      if (mounted) setState(() => _uploading = false);
    }
  }

  Future<void> _attachAsset() async {
    // The web app's folder button opens the full FileManagerDrawer, not a plain
    // picker: search, folder filters, preview, rename, delete, then pick.
    final AgentAttachment? a = await showFileManagerSheet(context: context);
    if (a != null && mounted) setState(() => _attachments.add(a));
  }

  Future<void> _attachCatalogue() async {
    final List<AgentAttachment>? chosen = await showCataloguePickerSheet(
      context: context,
      selected: _attachments
          .where((AgentAttachment a) => a.kind == AgentAttachmentKind.catalogue)
          .toList(growable: false),
    );
    if (chosen == null || !mounted) return;
    setState(() {
      _attachments.removeWhere(
        (AgentAttachment a) => a.kind == AgentAttachmentKind.catalogue,
      );
      _attachments.addAll(chosen);
    });
  }

  /// Turns the box plus its attachments into the single string the agent reads.
  String _compose() {
    final String text = widget.controller.text.trim();
    final List<AgentAttachment> catalogue = _attachments
        .where((AgentAttachment a) => a.kind == AgentAttachmentKind.catalogue)
        .toList(growable: false);
    final List<AgentAttachment> files = _attachments
        .where((AgentAttachment a) => a.kind != AgentAttachmentKind.catalogue)
        .toList(growable: false);

    String prompt = text;
    for (final AgentAttachment a in files) {
      prompt = prompt.isEmpty
          ? buildAttachmentPrompt(a, '')
          : '$prompt\n\n${buildAttachmentPrompt(a, text)}';
    }
    if (files.isNotEmpty && text.isNotEmpty) {
      // `buildAttachmentPrompt` already carries the instruction, so drop the
      // duplicated leading copy and keep one clean instruction at the end.
      prompt = files.length == 1
          ? buildAttachmentPrompt(files.single, text)
          : '${files.map((AgentAttachment a) => '[Attached File: ${a.label} (${a.mimeType ?? a.kind.name})]\nURL: ${a.url}').join('\n\n')}\n\nInstruction: $text';
    }
    return withCatalogueContext(prompt, catalogue);
  }

  void _send() {
    if (_busy) return;
    final String prompt = _compose();
    if (prompt.trim().isEmpty) return;
    widget.controller.clear();
    setState(() => _attachments.clear());
    widget.onSend(prompt);
  }

  void _snack(String message) {
    if (!mounted) return;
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
        ),
      );
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final int catalogueCount = _attachments
        .where((AgentAttachment a) => a.kind == AgentAttachmentKind.catalogue)
        .length;
    final bool canSend =
        !_busy &&
        (widget.controller.text.trim().isNotEmpty ||
            _attachments.isNotEmpty);

    return Container(
      decoration: BoxDecoration(
        color: c.surface,
        border: Border(top: BorderSide(color: c.border)),
      ),
      padding: EdgeInsets.fromLTRB(
        NoboSpace.md,
        NoboSpace.sm,
        NoboSpace.md,
        (widget.showSafeArea ? NoboSpace.sm : NoboSpace.xs) +
            MediaQuery.viewInsetsOf(context).bottom,
      ),
      child: SafeArea(
        top: false,
        bottom: widget.showSafeArea && MediaQuery.viewInsetsOf(context).bottom == 0,
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            // ---- Attachment chips ------------------------------------
            if (_attachments.isNotEmpty)
              Padding(
                padding: const EdgeInsets.only(bottom: NoboSpace.sm),
                child: Wrap(
                  spacing: 6,
                  runSpacing: 6,
                  children: <Widget>[
                    for (final AgentAttachment a in _attachments)
                      _AttachmentChip(
                        attachment: a,
                        onRemove: () => setState(
                          () => _attachments.remove(a),
                        ),
                      ),
                  ],
                ),
              ),

            if (_uploading)
              Padding(
                padding: const EdgeInsets.only(bottom: NoboSpace.sm),
                child: Row(
                  children: <Widget>[
                    SizedBox(
                      width: 12,
                      height: 12,
                      child: CircularProgressIndicator(
                        strokeWidth: 1.6,
                        color: c.primary,
                      ),
                    ),
                    const SizedBox(width: NoboSpace.sm),
                    Text(
                      'Uploading attachment…',
                      style: NoboType.caption.copyWith(color: c.inkSecondary),
                    ),
                  ],
                ),
              ),

            // ---- Text box --------------------------------------------
            Container(
              decoration: BoxDecoration(
                color: c.surfaceSunken,
                borderRadius: BorderRadius.circular(NoboRadius.lg),
                border: Border.all(color: c.border),
              ),
              padding: const EdgeInsets.fromLTRB(
                NoboSpace.md,
                NoboSpace.sm,
                NoboSpace.md,
                NoboSpace.xs,
              ),
              child: Column(
                children: <Widget>[
                  TextField(
                    controller: widget.controller,
                    focusNode: widget.focusNode,
                    minLines: 1,
                    maxLines: 5,
                    textCapitalization: TextCapitalization.sentences,
                    textInputAction: TextInputAction.newline,
                    style: NoboType.body.copyWith(color: c.ink, fontSize: 14),
                    cursorColor: c.primary,
                    onChanged: (_) => setState(() {}),
                    onSubmitted: (_) => _send(),
                    decoration: InputDecoration(
                      isDense: true,
                      filled: false,
                      border: InputBorder.none,
                      enabledBorder: InputBorder.none,
                      focusedBorder: InputBorder.none,
                      contentPadding: const EdgeInsets.symmetric(vertical: 6),
                      hintText: widget.hint,
                      hintStyle: NoboType.body.copyWith(
                        color: c.inkTertiary,
                        fontSize: 14,
                      ),
                    ),
                  ),

                  Divider(height: 1, color: c.border),

                  // ---- Toolbar ----------------------------------------
                  Row(
                    children: <Widget>[
                      _ToolButton(
                        icon: Icons.add_rounded,
                        tooltip: 'Attach a photo or video',
                        onTap: _busy ? null : () => unawaited(_attachFile()),
                      ),
                      _ToolButton(
                        icon: Icons.folder_open_rounded,
                        tooltip: 'Pick from your asset library',
                        onTap: () => unawaited(_attachAsset()),
                      ),
                      _ToolButton(
                        icon: Icons.inventory_2_outlined,
                        tooltip: 'Attach catalogue items as context',
                        badge: catalogueCount == 0 ? null : '$catalogueCount',
                        onTap: () => unawaited(_attachCatalogue()),
                      ),
                      // Dictation sits where the web app puts it: between the
                      // catalogue button and Create.
                      DictateButton(
                        disabled: widget.busy,
                        onText: (String text) {
                          final String existing = widget.controller.text;
                          widget.controller.text = existing.isEmpty
                              ? text
                              : '$existing $text';
                          setState(() {});
                        },
                      ),
                      // Create + background, folded on a phone. Both are
                      // secondary to sending a message.
                      _ToolButton(
                        icon: Icons.more_horiz_rounded,
                        tooltip: 'More',
                        onTap: () => unawaited(_showMore()),
                      ),
                      const Spacer(),
                      Semantics(
                        button: true,
                        label: widget.busy ? 'Steer this run' : 'Send',
                        child: InkWell(
                          borderRadius: NoboRadius.rPill,
                          onTap: canSend ? _send : null,
                          child: Container(
                            width: 34,
                            height: 34,
                            decoration: BoxDecoration(
                              color: canSend ? c.primary : c.surface,
                              shape: BoxShape.circle,
                              border: Border.all(
                                color: canSend ? c.primary : c.border,
                              ),
                            ),
                            child: Icon(
                              Icons.arrow_upward_rounded,
                              size: 18,
                              color: canSend ? c.onPrimary : c.inkTertiary,
                            ),
                          ),
                        ),
                      ),
                    ],
                  ),
                ],
              ),
            ),
            const SizedBox(height: 4),
            Padding(
              padding: const EdgeInsets.only(left: 4),
              child: Text(
                widget.busy
                    ? 'Steering the running turn — your message lands at the next step.'
                    : 'Nobo AI can make mistakes.',
                style: NoboType.caption.copyWith(
                  color: c.inkTertiary,
                  fontSize: 10,
                ),
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
              ),
            ),
          ],
        ),
      ),
    );
  }

  Future<void> _showMore() async {
    final NoboColors c = context.nobo;
    await showModalBottomSheet<void>(
      context: context,
      backgroundColor: Colors.transparent,
      builder: (BuildContext ctx) => Container(
        decoration: BoxDecoration(
          color: c.surface,
          borderRadius: NoboRadius.rSheetTop,
        ),
        child: SafeArea(
          top: false,
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              const SizedBox(height: NoboSpace.sm),
              Container(
                width: 36,
                height: 4,
                decoration: BoxDecoration(
                  color: c.borderStrong,
                  borderRadius: NoboRadius.rPill,
                ),
              ),
              const SizedBox(height: NoboSpace.sm),
              ListTile(
                leading: Icon(Icons.auto_awesome_rounded, color: c.accent),
                title: Text(
                  'Start a creative job',
                  style: NoboType.body.copyWith(color: c.ink),
                ),
                subtitle: Text(
                  'Seed a Creation job as a conversation you can keep editing',
                  style: NoboType.caption.copyWith(color: c.inkSecondary),
                ),
                onTap: () async {
                  Navigator.of(ctx).pop();
                  // The web app's CreatePanel: dimensions, reference, then a
                  // brief that becomes the first message of a session.
                  final String? brief = await showCreatePanel(context: context);
                  if (brief != null && brief.trim().isNotEmpty) {
                    widget.controller.text = brief;
                    if (mounted) setState(() {});
                  }
                },
              ),
              ListTile(
                leading: Icon(Icons.school_outlined, color: c.inkSecondary),
                title: Text(
                  'Skills',
                  style: NoboType.body.copyWith(color: c.ink),
                ),
                subtitle: Text(
                  'What the agent can do, and how to ask for it',
                  style: NoboType.caption.copyWith(color: c.inkSecondary),
                ),
                onTap: () {
                  Navigator.of(ctx).pop();
                  unawaited(showSkillsDrawer(context: context));
                },
              ),
              ListTile(
                leading: Icon(Icons.search_rounded, color: c.inkSecondary),
                title: Text(
                  'Browse the catalogue',
                  style: NoboType.body.copyWith(color: c.ink),
                ),
                onTap: () {
                  Navigator.of(ctx).pop();
                  unawaited(_attachCatalogue());
                },
              ),
              ListTile(
                leading: Icon(Icons.perm_media_outlined, color: c.inkSecondary),
                title: Text(
                  'Open the asset library',
                  style: NoboType.body.copyWith(color: c.ink),
                ),
                onTap: () {
                  Navigator.of(ctx).pop();
                  unawaited(_attachAsset());
                },
              ),
              const SizedBox(height: NoboSpace.sm),
            ],
          ),
        ),
      ),
    );
  }
}

/// A 34 dp hit area with an optional count badge.
class _ToolButton extends StatelessWidget {
  const _ToolButton({
    required this.icon,
    required this.tooltip,
    required this.onTap,
    this.badge,
  });

  final IconData icon;
  final String tooltip;
  final VoidCallback? onTap;
  final String? badge;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Tooltip(
      message: tooltip,
      child: InkWell(
        borderRadius: NoboRadius.rSm,
        onTap: onTap,
        child: SizedBox(
          width: 36,
          height: 36,
          child: Stack(
            clipBehavior: Clip.none,
            alignment: Alignment.center,
            children: <Widget>[
              Icon(
                icon,
                size: 19,
                color: onTap == null ? c.inkTertiary : c.inkSecondary,
              ),
              if (badge != null)
                Positioned(
                  top: 0,
                  right: 0,
                  child: Container(
                    padding: const EdgeInsets.symmetric(
                      horizontal: 4,
                      vertical: 1,
                    ),
                    decoration: BoxDecoration(
                      color: c.primary,
                      borderRadius: NoboRadius.rPill,
                    ),
                    child: Text(
                      badge!,
                      style: NoboType.micro.copyWith(
                        fontSize: 8,
                        color: c.onPrimary,
                        letterSpacing: 0,
                      ),
                    ),
                  ),
                ),
            ],
          ),
        ),
      ),
    );
  }
}

/// The little removable chip that shows what is attached.
class _AttachmentChip extends StatelessWidget {
  const _AttachmentChip({required this.attachment, required this.onRemove});

  final AgentAttachment attachment;
  final VoidCallback onRemove;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Container(
      padding: const EdgeInsets.fromLTRB(8, 5, 5, 5),
      constraints: const BoxConstraints(maxWidth: 230),
      decoration: BoxDecoration(
        color: c.primaryWash,
        borderRadius: NoboRadius.rSm,
        border: Border.all(color: c.primary.withValues(alpha: 0.18)),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          Icon(attachment.icon, size: 13, color: c.primary),
          const SizedBox(width: 5),
          Flexible(
            child: Text(
              attachment.label,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: NoboType.caption.copyWith(
                color: c.primaryPressed,
                fontSize: 11,
                fontWeight: FontWeight.w600,
              ),
            ),
          ),
          const SizedBox(width: 2),
          InkWell(
            onTap: onRemove,
            borderRadius: NoboRadius.rXs,
            child: Padding(
              padding: const EdgeInsets.all(2),
              child: Icon(Icons.close_rounded, size: 13, color: c.primary),
            ),
          ),
        ],
      ),
    );
  }
}

/// Sidebar for the agent surface.
///
/// The web app docks a 256 dp session sidebar beside the chat on anything wider
/// than a tablet, and overlays it below that. A phone is always the overlay case,
/// so it becomes a [Drawer] — same contents, opened by the same gesture.
class AgentSidebar extends ConsumerWidget {
  const AgentSidebar({
    required this.onNewSession,
    required this.onOpenSession,
    this.currentSessionId,
    super.key,
  });

  final VoidCallback onNewSession;
  final ValueChanged<String> onOpenSession;
  final String? currentSessionId;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final NoboColors c = context.nobo;
    final List<AgentSessionLite> sessions = ref
        .watch(agentSessionListProvider);

    return Drawer(
      backgroundColor: c.surface,
      child: SafeArea(
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: <Widget>[
            Padding(
              padding: const EdgeInsets.fromLTRB(
                NoboSpace.base,
                NoboSpace.base,
                NoboSpace.base,
                NoboSpace.sm,
              ),
              child: Row(
                children: <Widget>[
                  Icon(Icons.smart_toy_rounded, size: 20, color: c.accent),
                  const SizedBox(width: NoboSpace.sm),
                  Text(
                    'Nobo AI',
                    style: NoboType.subtitle.copyWith(color: c.ink),
                  ),
                  const Spacer(),
                  Container(
                    padding: const EdgeInsets.symmetric(
                      horizontal: 6,
                      vertical: 2,
                    ),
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
                ],
              ),
            ),
            Padding(
              padding: const EdgeInsets.symmetric(
                horizontal: NoboSpace.base,
                vertical: NoboSpace.sm,
              ),
              child: FilledButton.icon(
                onPressed: () {
                  Navigator.of(context).pop();
                  onNewSession();
                },
                icon: const Icon(Icons.add_rounded, size: 17),
                label: const Text('New session'),
                style: FilledButton.styleFrom(
                  backgroundColor: c.navy,
                  foregroundColor: c.onNavy,
                  minimumSize: const Size.fromHeight(42),
                  shape: RoundedRectangleBorder(
                    borderRadius: BorderRadius.circular(NoboRadius.md),
                  ),
                ),
              ),
            ),
            Padding(
              padding: const EdgeInsets.fromLTRB(
                NoboSpace.base,
                NoboSpace.md,
                NoboSpace.base,
                NoboSpace.xs,
              ),
              child: Text(
                'RECENT',
                style: NoboType.micro.copyWith(
                  color: c.inkTertiary,
                  fontSize: 9.5,
                  letterSpacing: 0.6,
                ),
              ),
            ),
            Expanded(
              child: sessions.isEmpty
                  ? Padding(
                      padding: const EdgeInsets.all(NoboSpace.base),
                      child: Text(
                        'No sessions yet.',
                        style: NoboType.caption.copyWith(color: c.inkTertiary),
                      ),
                    )
                  : ListView.builder(
                      padding: const EdgeInsets.symmetric(
                        horizontal: NoboSpace.sm,
                      ),
                      itemCount: sessions.length,
                      itemBuilder: (BuildContext ctx, int i) {
                        final AgentSessionLite s = sessions[i];
                        final bool active = s.id == currentSessionId;
                        return InkWell(
                          borderRadius: NoboRadius.rSm,
                          onTap: () {
                            Navigator.of(context).pop();
                            onOpenSession(s.id);
                          },
                          child: Container(
                            padding: const EdgeInsets.symmetric(
                              horizontal: NoboSpace.sm,
                              vertical: NoboSpace.sm,
                            ),
                            decoration: BoxDecoration(
                              color: active ? c.primaryWash : null,
                              borderRadius: NoboRadius.rSm,
                            ),
                            child: Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: <Widget>[
                                Text(
                                  s.title,
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: NoboType.body.copyWith(
                                    color: active ? c.primaryPressed : c.ink,
                                    fontWeight: active
                                        ? FontWeight.w600
                                        : FontWeight.w400,
                                  ),
                                ),
                                Text(
                                  s.subtitle,
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: NoboType.caption.copyWith(
                                    color: c.inkTertiary,
                                    fontSize: 10.5,
                                  ),
                                ),
                              ],
                            ),
                          ),
                        );
                      },
                    ),
            ),
            Divider(height: 1, color: c.hairline),
            ListTile(
              dense: true,
              leading: Icon(Icons.person_outline_rounded,
                  size: 18, color: c.inkSecondary),
              title: Text(
                'Profile & settings',
                style: NoboType.body.copyWith(color: c.ink),
              ),
              onTap: () {
                Navigator.of(context).pop();
                context.go('/profile');
              },
            ),
          ],
        ),
      ),
    );
  }
}

/// Minimal projections the sidebar renders, kept separate from the full
/// `AgentSession` model so the sidebar never has to load message history.
@immutable
class AgentSessionLite {
  const AgentSessionLite({
    required this.id,
    required this.title,
    required this.subtitle,
  });

  final String id;
  final String title;
  final String subtitle;
}

/// The sidebar's session list, derived from the shared sessions provider.
final Provider<List<AgentSessionLite>> agentSessionListProvider =
    Provider<List<AgentSessionLite>>((Ref ref) {
      final DateTime now = DateTime.now();
      return ref
          .watch(sessionsProvider)
          .maybeWhen(
            data: (List<AgentSession> list) => list,
            orElse: () => const <AgentSession>[],
          )
          .map((AgentSession s) {
            final Duration age = now.difference(s.updatedAt);
            final String when = age.inMinutes < 1
                ? 'just now'
                : age.inMinutes < 60
                ? '${age.inMinutes}m ago'
                : age.inHours < 24
                ? '${age.inHours}h ago'
                : '${age.inDays}d ago';
            return AgentSessionLite(
              id: s.id,
              title: s.title,
              subtitle: '${s.state.name} · $when',
            );
          })
          .toList(growable: false);
    }, name: 'agentSessionList');

/// Kept for the import in `pwa_widgets.dart` consumers.
typedef AgentComposerCallback = ValueChanged<String>;

/// Re-exported so callers do not need to import the model file directly.
const AgentAttachmentKind fileAttachment = AgentAttachmentKind.file;
