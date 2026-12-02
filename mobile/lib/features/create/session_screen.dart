import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../app/router.dart';
import '../../core/design/nobo_colors.dart';
import '../../core/design/nobo_metrics.dart';
import '../../core/design/nobo_type.dart';
import '../../core/platform/nobo_platform.dart';
import '../../core/providers.dart';
import '../../core/ui/adaptive.dart';
import '../../core/ui/agent_widgets.dart';
import '../../core/ui/controls.dart';
import '../../core/ui/feedback.dart';
import '../../core/ui/orbit_mark.dart';
import '../../core/ui/surfaces.dart';
import '../../data/models/agent.dart';
import '../../data/repositories/agent_repository.dart';
import '../pwa/agent_composer.dart';
import '../pwa/agent_feed_rows.dart';
import '../pwa/approval_dock.dart';
import '../pwa/harness_details.dart';
import '../pwa/progress_tracker_card.dart';
import '../pwa/question_panel.dart';

/// A single independent task session.
///
/// Each session owns its conversation and execution context. Because the
/// backend keeps no server-side transcript, the full history is re-sent on every
/// turn — so this screen is the source of truth while it is open, and persists
/// to the device on every completed turn.
class SessionScreen extends ConsumerStatefulWidget {
  const SessionScreen({
    required this.sessionId,
    this.initialPrompt,
    this.initialTitle,
    super.key,
  });

  final String sessionId;
  final String? initialPrompt;
  final String? initialTitle;

  @override
  ConsumerState<SessionScreen> createState() => _SessionScreenState();
}

class _SessionScreenState extends ConsumerState<SessionScreen> {
  final TextEditingController _input = TextEditingController();
  final ScrollController _scroll = ScrollController();
  final FocusNode _focus = FocusNode();

  AgentSession? _session;
  bool _busy = false;
  bool _loaded = false;
  NoboFailure? _failure;
  String? _pendingActionId;

  /// Artifacts produced so far in the current turn, accumulated across tools.
  List<AgentArtifact> _turnArtifacts = const <AgentArtifact>[];

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) => _load());
  }

  @override
  void dispose() {
    _input.dispose();
    _scroll.dispose();
    _focus.dispose();
    super.dispose();
  }

  Future<void> _load() async {
    final AgentSession? s = await ref
        .read(sessionRepositoryProvider)
        .byId(widget.sessionId);
    if (!mounted) return;

    if (s == null) {
      setState(() => _loaded = true);
      return;
    }

    AgentSession working = s;
    if (widget.initialTitle != null && s.title == 'New task') {
      working = s.copyWith(title: widget.initialTitle);
    }
    setState(() {
      _session = working;
      _loaded = true;
    });

    final String? prompt = widget.initialPrompt;
    if (prompt != null && prompt.isNotEmpty && working.messages.isEmpty) {
      await _send(prompt);
    }
  }

  void _scrollToEnd() {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!_scroll.hasClients) return;
      _scroll.animateTo(
        _scroll.position.maxScrollExtent + 160,
        duration: NoboMotion.medium,
        curve: NoboMotion.standard,
      );
    });
  }

  String _id(String prefix) =>
      '$prefix-${DateTime.now().microsecondsSinceEpoch}';

  Future<void> _persist(AgentSession session) async {
    setState(() => _session = session);
    await ref.read(sessionsProvider.notifier).save(session);
  }

  Future<void> _send(String raw) async {
    final AgentSession? current = _session;
    final String text = raw.trim();
    if (current == null || text.isEmpty || _busy) return;

    _input.clear();
    unawaited(HapticFeedback.lightImpact());

    final AgentMessage userMessage = AgentMessage(
      id: _id('u'),
      role: AgentRole.user,
      text: text,
      reasoning: '',
      artifacts: const <AgentArtifact>[],
      tools: const <AgentToolCall>[],
      at: DateTime.now(),
      isStreaming: false,
      error: null,
    );

    final AgentMessage placeholder = AgentMessage(
      id: _id('a'),
      role: AgentRole.assistant,
      text: '',
      reasoning: '',
      artifacts: const <AgentArtifact>[],
      tools: const <AgentToolCall>[],
      at: DateTime.now(),
      isStreaming: true,
      error: null,
    );

    final List<AgentMessage> history = <AgentMessage>[
      ...current.messages,
      userMessage,
    ];

    AgentSession session = current.copyWith(
      messages: <AgentMessage>[...history, placeholder],
      state: SessionState.working,
      updatedAt: DateTime.now(),
      // First user message becomes the session title, like every chat product.
      title: current.messages.isEmpty
          ? _titleFrom(text)
          : current.title,
    );

    setState(() {
      _busy = true;
      _failure = null;
      _session = session;
    });
    _scrollToEnd();

    final AgentRepository agent = ref.read(agentRepositoryProvider);
    final List<AgentMessage> streaming = session.messages;
    final int index = streaming.length - 1;

    String textBuffer = '';
    String reasoningBuffer = '';
    List<AgentToolCall> tools = <AgentToolCall>[];
    List<AgentArtifact> artifacts = <AgentArtifact>[];
    _turnArtifacts = const <AgentArtifact>[];

    try {
      await for (final AgentEvent event in agent.send(
        history: history,
        prompt: text,
      )) {
        switch (event) {
          case AgentTextDelta(:final String delta):
            textBuffer += delta;
            streaming[index] = streaming[index].copyWith(text: textBuffer);
            setState(() {});
            _scrollToEnd();
          case AgentReasoningDelta(:final String delta):
            reasoningBuffer += delta;
            streaming[index] = streaming[index].copyWith(
              reasoning: reasoningBuffer,
            );
            setState(() {});
          case AgentStepStarted():
            break;
          case AgentToolStarted(:final String toolCallId, :final String toolName):
            tools = <AgentToolCall>[
              ...tools,
              AgentToolCall(
                id: toolCallId,
                name: toolName,
                label: ToolLabels.forTool(toolName),
                state: ToolRunState.running,
                detail: null,
                startedAt: DateTime.now(),
                finishedAt: null,
              ),
            ];
            streaming[index] = streaming[index].copyWith(tools: tools);
            setState(() {});
            _scrollToEnd();
          case AgentToolFinished(
            :final String toolCallId,
            artifacts: final List<AgentArtifact> incoming,
            :final bool failed,
            :final String? detail,
          ):
            tools = tools
                .map(
                  (AgentToolCall t) => t.id == toolCallId
                      ? t.copyWith(
                          state: failed
                              ? ToolRunState.failed
                              : ToolRunState.done,
                          detail: detail ?? t.detail,
                          finishedAt: DateTime.now(),
                        )
                      : t,
                )
                .toList();
            if (incoming.isNotEmpty) {
              final Set<String> seen = <String>{};
              final List<AgentArtifact> merged = <AgentArtifact>[
                ..._turnArtifacts,
                ...incoming,
              ].where((AgentArtifact a) {
                return seen.add('${a.kind}:${a.url}:${a.actionId}:${a.title}');
              }).toList(growable: false);
              _turnArtifacts = merged;
              artifacts = merged;
            }
            streaming[index] = streaming[index].copyWith(
              tools: tools,
              artifacts: artifacts,
            );
            setState(() {});
            _scrollToEnd();
          case AgentTurnComplete():
            streaming[index] = streaming[index].copyWith(isStreaming: false);
            session = session.copyWith(
              messages: List<AgentMessage>.of(streaming),
              state: _derivedState(streaming),
              updatedAt: DateTime.now(),
            );
            await _persist(session);
            setState(() {});
          case AgentTurnFailed(:final NoboFailure failure):
            streaming[index] = streaming[index].copyWith(
              isStreaming: false,
              error: failure.message,
            );
            session = session.copyWith(
              messages: List<AgentMessage>.of(streaming),
              state: failure.kind == NoboFailureKind.forbidden
                  ? SessionState.idle
                  : SessionState.failed,
              updatedAt: DateTime.now(),
            );
            await _persist(session);
            setState(() => _failure = failure);

          case AgentStreamErrored(:final String message):
            // AgentRepository normally converts this into AgentTurnFailed; the
            // branch exists so the sealed switch stays exhaustive.
            streaming[index] = streaming[index].copyWith(
              isStreaming: false,
              error: message,
            );
            session = session.copyWith(
              messages: List<AgentMessage>.of(streaming),
              state: SessionState.failed,
              updatedAt: DateTime.now(),
            );
            await _persist(session);
            setState(
              () => _failure = NoboFailure(NoboFailureKind.server, message),
            );
        }
      }
    } catch (e) {
      final NoboFailure f = mapError(e);
      streaming[index] = streaming[index].copyWith(
        isStreaming: false,
        error: f.message,
      );
      session = session.copyWith(
        messages: List<AgentMessage>.of(streaming),
        state: SessionState.failed,
        updatedAt: DateTime.now(),
      );
      await _persist(session);
      setState(() => _failure = f);
    } finally {
      // Never leave a message spinning.
      if (streaming[index].isStreaming) {
        streaming[index] = streaming[index].copyWith(isStreaming: false);
        session = session.copyWith(
          messages: List<AgentMessage>.of(streaming),
          state: _derivedState(streaming),
          updatedAt: DateTime.now(),
        );
        await _persist(session);
      }
      if (mounted) setState(() => _busy = false);
      _scrollToEnd();
    }
  }

  SessionState _derivedState(List<AgentMessage> messages) {
    final bool anyPending = messages
        .expand((AgentMessage m) => m.artifacts)
        .any((AgentArtifact a) => a.isPendingApproval || a.kind == ArtifactKind.userInputPrompt);
    if (anyPending) return SessionState.needsYou;
    return SessionState.done;
  }

  String _titleFrom(String text) {
    final String clean = text.trim().replaceAll(RegExp(r'\s+'), ' ');
    if (clean.length <= 42) return clean;
    final String cut = clean.substring(0, 42);
    final int space = cut.lastIndexOf(' ');
    return '${space > 18 ? cut.substring(0, space) : cut}…';
  }

  /// The newest approval that is still waiting for a decision, or null.
  ///
  /// The web app docks the *last* pending approval rather than the first: if the
  /// agent staged three things, the one it is actually blocked on is the newest.
  /// Anything already decided is skipped, so the dock empties as it is worked
  /// through.
  AgentArtifact? _pendingApproval() {
    final AgentSession? session = _session;
    if (session == null) return null;
    for (final AgentMessage m in session.messages.reversed) {
      for (final AgentArtifact a in m.artifacts.reversed) {
        if (a.isPendingApproval && _nonEmpty(a.actionId) != null) return a;
      }
    }
    return null;
  }

  /// The blocking decision, docked above the composer where the eye already is.
  Widget _approvalDock(AgentArtifact artifact) {
    return Padding(
      padding: const EdgeInsets.fromLTRB(
        NoboSpace.gutter,
        0,
        NoboSpace.gutter,
        NoboSpace.sm,
      ),
      child: ApprovalDock(
        approval: PendingApproval.fromArtifact(artifact)!,
        disabled: _pendingActionId != null,
        onApprove: () => _decide(artifact, true),
        onReject: () => _decide(artifact, false),
      ),
    );
  }

  /// The run-details sheet — the phone equivalent of the web app's third column.
  ///
  /// Nothing is fetched: the trajectory is projected from the messages this
  /// screen already holds, so the sheet can never disagree with the transcript
  /// behind it.
  List<HarnessDetailItem> _trajectory(AgentSession session) {
    final List<HarnessDetailItem> items = <HarnessDetailItem>[];
    for (final AgentMessage m in session.messages) {
      if (m.isUser) {
        final String prompt = _userDisplayText(m.text);
        items.add(HarnessDetailItem.prompt(prompt.isEmpty ? m.text.trim() : prompt));
        continue;
      }
      final String reasoning = m.reasoning.trim();
      if (reasoning.isNotEmpty) {
        items.add(HarnessDetailItem.reasoning(reasoning));
      }
      for (final AgentToolCall t in m.tools) {
        final String? detail = _nonEmpty(t.detail);
        items.add(
          HarnessDetailItem.tool(
            name: t.name,
            status: switch (t.state) {
              ToolRunState.running => HarnessToolStatus.running,
              ToolRunState.done => HarnessToolStatus.done,
              ToolRunState.failed => HarnessToolStatus.failed,
            },
            label: detail == null ? null : '${t.label} — $detail',
          ),
        );
      }
      if (m.hasBody) items.add(HarnessDetailItem.reply(m.text.trim()));
      final String? error = _nonEmpty(m.error);
      if (error != null) items.add(HarnessDetailItem.error(error));
    }
    return items;
  }

  /// Session state in the vocabulary the details sheet colours its dot with.
  String _statusWord(SessionState state) => switch (state) {
    SessionState.working => 'running',
    SessionState.failed => 'failed',
    SessionState.needsYou => 'waiting',
    SessionState.done => 'done',
    SessionState.idle => 'idle',
  };

  Future<void> _showRunDetails() async {
    final AgentSession? session = _session;
    if (session == null) return;
    await showHarnessDetails(
      context: context,
      title: session.title,
      status: _statusWord(session.state),
      // The model carries no workspace id. The project the task belongs to is
      // the closest durable identifier the session actually has, so it stands in
      // and falls back to the session id for a task filed nowhere.
      workspaceId: _nonEmpty(session.projectId) ?? session.id,
      items: _trajectory(session),
      // Sessions are persisted on this device, so there is a log to read — but
      // it is a local transcript, not the harness's durable event log.
      logBacked: session.messages.isNotEmpty,
    );
  }

  Future<void> _decide(AgentArtifact artifact, bool approve) async {
    final String? actionId = artifact.actionId;
    if (actionId == null || _session == null) return;
    setState(() => _pendingActionId = actionId);
    try {
      await ref
          .read(agentRepositoryProvider)
          .decide(actionId: actionId, approve: approve);
      final List<AgentMessage> messages = _session!.messages.map((
        AgentMessage m,
      ) {
        return m.copyWith(
          artifacts: m.artifacts
              .map(
                (AgentArtifact a) => a.actionId == actionId
                    ? AgentArtifact(
                        kind: a.kind,
                        title: a.title,
                        url: a.url,
                        actionId: a.actionId,
                        status: approve ? 'approved' : 'rejected',
                        description: a.description,
                        estimatedCost: a.estimatedCost,
                        actionType: a.actionType,
                        question: a.question,
                        options: a.options,
                        bodyText: a.bodyText,
                        durationSeconds: a.durationSeconds,
                      )
                    : a,
              )
              .toList(growable: false),
        );
      }).toList(growable: false);

      await _persist(
        _session!.copyWith(messages: messages, updatedAt: DateTime.now()),
      );
      if (!mounted) return;
      if (NoboPlatform.isAndroid) unawaited(HapticFeedback.mediumImpact());
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(
            approve
                ? 'Approved. Nobogent recorded your decision.'
                : 'Declined. Nothing was sent.',
          ),
          behavior: SnackBarBehavior.floating,
        ),
      );
    } on NoboFailure catch (e) {
      if (!mounted) return;
      setState(() => _failure = e);
    } finally {
      if (mounted) setState(() => _pendingActionId = null);
    }
  }

  Future<void> _rename() async {
    final AgentSession? s = _session;
    if (s == null) return;
    final TextEditingController ctl = TextEditingController(text: s.title);
    await showNoboSheet<void>(
      context: context,
      builder: (BuildContext ctx) => Padding(
        padding: EdgeInsets.only(
          left: NoboSpace.gutter,
          right: NoboSpace.gutter,
          bottom: MediaQuery.viewInsetsOf(ctx).bottom + NoboSpace.lg,
        ),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: <Widget>[
            NoboSheetHeader(
              title: 'Rename task',
              onClose: () => Navigator.of(ctx).pop(),
            ),
            NoboTextField(controller: ctl, hint: 'Task name', autofocus: true),
            const SizedBox(height: NoboSpace.base),
            NoboButton(
              label: 'Save',
              expand: true,
              onPressed: () async {
                final String name = ctl.text.trim();
                if (name.isNotEmpty) {
                  await _persist(
                    _session!.copyWith(
                      title: name,
                      updatedAt: DateTime.now(),
                    ),
                  );
                }
                if (ctx.mounted) Navigator.of(ctx).pop();
              },
            ),
          ],
        ),
      ),
    );
  }

  Future<void> _delete() async {
    final bool ok = await showNoboConfirm(
      context: context,
      title: 'Delete this task?',
      message:
          'The conversation and its outputs shelf will be removed from this '
          'device. Generated media stays in your library.',
      confirmLabel: 'Delete',
      destructive: true,
    );
    if (!ok || !mounted) return;
    await ref.read(sessionsProvider.notifier).delete(widget.sessionId);
    if (mounted) context.pop();
  }

  @override
  Widget build(BuildContext context) {
    final AgentSession? session = _session;

    if (!_loaded) {
      return Scaffold(
        backgroundColor: context.nobo.canvas,
        appBar: AppBar(),
        body: const NoboLoading(label: 'Opening task'),
      );
    }

    if (session == null) {
      return Scaffold(
        backgroundColor: context.nobo.canvas,
        appBar: AppBar(),
        body: NoboEmptyState(
          title: 'Task not found',
          message:
              'This task is no longer on this device. Sessions are stored '
              'locally, so they do not follow you between phones.',
          icon: Icons.search_off_rounded,
          actionLabel: 'Back to tasks',
          onAction: () => context.go(Routes.creation),
        ),
      );
    }

    final NoboColors c = context.nobo;
    final List<AgentArtifact> shelf = session.allArtifacts;
    final AgentArtifact? pendingApproval = _pendingApproval();

    return Scaffold(
      backgroundColor: c.canvas,
      appBar: _SessionAppBar(
        title: session.title,
        subtitle: session.projectTitle,
        onRename: _rename,
        onDelete: _delete,
        onDetails: () => unawaited(_showRunDetails()),
      ),
      body: Column(
        children: <Widget>[
          if (_failure != null)
            Padding(
              padding: const EdgeInsets.fromLTRB(
                NoboSpace.gutter,
                NoboSpace.sm,
                NoboSpace.gutter,
                0,
              ),
              child: _FailureBanner(
                failure: _failure!,
                onDismiss: () => setState(() => _failure = null),
              ),
            ),
          Expanded(
            child: session.messages.isEmpty
                ? _SessionEmpty(
                    onSuggestion: _send,
                    enabled: !_busy,
                  )
                : ListView.separated(
                    controller: _scroll,
                    padding: const EdgeInsets.fromLTRB(
                      NoboSpace.gutter,
                      NoboSpace.base,
                      NoboSpace.gutter,
                      NoboSpace.lg,
                    ),
                    itemCount: session.messages.length,
                    separatorBuilder: (_, _) =>
                        const SizedBox(height: NoboSpace.lg),
                    itemBuilder: (BuildContext context, int i) {
                      final AgentMessage m = session.messages[i];
                      if (m.isUser) {
                        return _UserTurn(
                          message: m,
                          onOpenAttachment: (_TurnAttachment a) {
                            final String? url = a.url;
                            if (url == null) return;
                            context.push(
                              '${Routes.media}?src='
                              '${Uri.encodeComponent(url)}'
                              '&video=${a.isVideo ? 1 : 0}',
                            );
                          },
                        );
                      }
                      // A question only stops being answerable once a later user
                      // turn exists — that turn is the answer.
                      final bool answered = session.messages
                          .skip(i + 1)
                          .any((AgentMessage later) => later.isUser);
                      return _AgentTurn(
                        message: m,
                        dockedApprovalId: pendingApproval?.actionId,
                        questionsDisabled: answered || _busy,
                        onApprove: (AgentArtifact a) => _decide(a, true),
                        onReject: (AgentArtifact a) => _decide(a, false),
                        onAnswer: _send,
                        onOpenMedia: (AgentArtifact a) => context.push(
                          '${Routes.media}?src='
                          '${Uri.encodeComponent(a.url ?? '')}'
                          '&video=${a.kind == ArtifactKind.videoPlayer ? 1 : 0}',
                        ),
                      );
                    },
                  ),
          ),
          if (shelf.isNotEmpty && session.messages.length > 1)
            _OutputShelf(
              artifacts: shelf,
              onOpen: (AgentArtifact a) => context.push(
                '${Routes.media}?src=${Uri.encodeComponent(a.url ?? '')}'
                '&video=${a.kind == ArtifactKind.videoPlayer ? 1 : 0}',
              ),
            ),
          if (pendingApproval != null) _approvalDock(pendingApproval),
          AgentComposer(
            controller: _input,
            focusNode: _focus,
            busy: _busy,
            hint: 'Ask Nobo anything…',
            showSafeArea: false,
            onSend: _send,
          ),
        ],
      ),
    );
  }
}

class _SessionAppBar extends StatelessWidget implements PreferredSizeWidget {
  const _SessionAppBar({
    required this.title,
    required this.subtitle,
    required this.onRename,
    required this.onDelete,
    required this.onDetails,
  });

  final String title;
  final String? subtitle;
  final VoidCallback onRename;
  final VoidCallback onDelete;

  /// Opens the run details — the web app's Trajectory column, as a sheet here.
  final VoidCallback onDetails;

  @override
  Size get preferredSize => const Size.fromHeight(58);

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return AppBar(
      toolbarHeight: 58,
      backgroundColor: c.canvas,
      surfaceTintColor: Colors.transparent,
      leading: IconButton(
        icon: Icon(
          NoboPlatform.isIOS
              ? Icons.arrow_back_ios_new_rounded
              : Icons.arrow_back_rounded,
          size: 20,
        ),
        onPressed: () => context.pop(),
        tooltip: 'Back',
      ),
      titleSpacing: 0,
      title: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        mainAxisAlignment: MainAxisAlignment.center,
        children: <Widget>[
          Text(
            title,
            style: NoboType.bodyStrong.copyWith(color: c.ink, fontSize: 15.5),
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
          ),
          if (subtitle != null)
            Text(
              subtitle!,
              style: NoboType.caption.copyWith(
                color: c.inkTertiary,
                fontSize: 11.5,
              ),
              maxLines: 1,
            ),
        ],
      ),
      actions: <Widget>[
        IconButton(
          icon: Icon(Icons.timeline_rounded, size: 20, color: c.inkSecondary),
          onPressed: onDetails,
          tooltip: 'Trajectory',
        ),
        PopupMenuButton<String>(
          icon: Icon(Icons.more_horiz_rounded, color: c.inkSecondary),
          color: c.surfaceRaised,
          shape: const RoundedRectangleBorder(borderRadius: NoboRadius.rSm),
          onSelected: (String v) {
            if (v == 'rename') onRename();
            if (v == 'delete') onDelete();
          },
          itemBuilder: (_) => <PopupMenuEntry<String>>[
            PopupMenuItem<String>(
              value: 'rename',
              child: Text('Rename', style: NoboType.body.copyWith(color: c.ink)),
            ),
            PopupMenuItem<String>(
              value: 'delete',
              child: Text(
                'Delete task',
                style: NoboType.body.copyWith(color: c.danger),
              ),
            ),
          ],
        ),
      ],
    );
  }
}

class _UserTurn extends StatelessWidget {
  const _UserTurn({required this.message, required this.onOpenAttachment});

  final AgentMessage message;

  /// Opens an attachment that the media viewer can play or show.
  final ValueChanged<_TurnAttachment> onOpenAttachment;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final List<_TurnAttachment> attachments = _parseAttachments(message.text);
    // The composer folds its attachments into the prompt as `[Attached File: …]`
    // boilerplate; the bubble shows the chips plus the words the owner typed.
    final String body = _userDisplayText(message.text);

    return Row(
      mainAxisAlignment: MainAxisAlignment.end,
      children: <Widget>[
        Flexible(
          child: Container(
            constraints: const BoxConstraints(maxWidth: 330),
            padding: const EdgeInsets.symmetric(
              horizontal: NoboSpace.base,
              vertical: NoboSpace.md,
            ),
            decoration: BoxDecoration(
              color: c.primary,
              borderRadius: const BorderRadius.only(
                topLeft: Radius.circular(NoboRadius.lg),
                topRight: Radius.circular(NoboRadius.lg),
                bottomLeft: Radius.circular(NoboRadius.lg),
                bottomRight: Radius.circular(5),
              ),
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              mainAxisSize: MainAxisSize.min,
              children: <Widget>[
                if (attachments.isNotEmpty)
                  Wrap(
                    spacing: 6,
                    runSpacing: 6,
                    children: <Widget>[
                      for (final _TurnAttachment a in attachments)
                        _UserAttachmentChip(
                          attachment: a,
                          onTap: a.canOpen
                              ? () => onOpenAttachment(a)
                              : null,
                        ),
                    ],
                  ),
                if (attachments.isNotEmpty && body.isNotEmpty)
                  const SizedBox(height: NoboSpace.sm),
                if (body.isNotEmpty)
                  Text(
                    body,
                    style: NoboType.body.copyWith(
                      color: c.onPrimary,
                      height: 1.45,
                    ),
                  ),
              ],
            ),
          ),
        ),
      ],
    );
  }
}

class _AgentTurn extends StatelessWidget {
  const _AgentTurn({
    required this.message,
    required this.dockedApprovalId,
    required this.questionsDisabled,
    required this.onApprove,
    required this.onReject,
    required this.onAnswer,
    required this.onOpenMedia,
  });

  final AgentMessage message;

  /// The approval the dock above the composer is showing. Its card in the
  /// transcript then renders as the record instead of a second pair of buttons.
  final String? dockedApprovalId;

  /// True once this turn's question has been answered (or while a turn runs).
  final bool questionsDisabled;

  final Future<void> Function(AgentArtifact artifact) onApprove;
  final Future<void> Function(AgentArtifact artifact) onReject;

  /// The one send path every answer goes through — the same one the composer
  /// uses, so an answer is just another turn.
  final ValueChanged<String> onAnswer;

  final ValueChanged<AgentArtifact> onOpenMedia;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Row(
          children: <Widget>[
            OrbitMark(
              size: 17,
              active: message.isStreaming,
              color: c.primary,
            ),
            const SizedBox(width: 7),
            Text(
              'NOBOGENT',
              style: NoboType.micro.copyWith(color: c.inkTertiary),
            ),
          ],
        ),
        const SizedBox(height: NoboSpace.sm),

        // The working — reasoning and tool rows — as one group, exactly as the
        // web transcript reads: collapsed to a line once the turn is over, open
        // while it is still happening.
        _WorkingFeed(message: message),

        if (message.isThinking)
          ThinkFeedRow(text: message.reasoning, streaming: true),

        if (message.hasBody) ...<Widget>[
          const SizedBox(height: NoboSpace.sm),
          // Replies are markdown — headings, lists, code, links — rendered the
          // way the web transcript renders them.
          agentMarkdown(context, message.text),
        ],

        if (message.artifacts.isNotEmpty) ...<Widget>[
          const SizedBox(height: NoboSpace.md),
          for (final AgentArtifact a in message.artifacts)
            Padding(
              padding: const EdgeInsets.only(bottom: NoboSpace.sm),
              child: _artifact(a),
            ),
        ],

        if (message.error != null)
          Padding(
            padding: const EdgeInsets.only(top: NoboSpace.sm),
            child: NoboInlineError(message: message.error!),
          ),
      ],
    );
  }

  /// One artifact, rendered by the widget that matches it.
  ///
  /// Video, image, WhatsApp and unknown payloads keep the existing
  /// [AgentArtifactView]; the three kinds the web app renders as first-class
  /// cards — an approval, a question and a progress tracker — are the ported
  /// components.
  Widget _artifact(AgentArtifact a) {
    switch (a.kind) {
      case ArtifactKind.actionConfirmation:
        return ActionConfirmationCard(
          artifact: a,
          hideDecisionButtons:
              a.actionId != null && a.actionId == dockedApprovalId,
          onApprove: () => onApprove(a),
          onReject: () => onReject(a),
        );
      case ArtifactKind.userInputPrompt:
        final QuestionPayload? payload = _questionPayload(a);
        if (payload == null) {
          return AgentArtifactView(artifact: a, onOpenMedia: onOpenMedia);
        }
        return QuestionPanel(
          questions: payload.questions,
          payloadId: payload.id,
          disabled: questionsDisabled,
          onAnswer: (Map<String, dynamic> answer) {
            final String text = (answer['text'] as String? ?? '').trim();
            onAnswer(text.isEmpty ? _skippedQuestion : text);
          },
          onSkip: questionsDisabled
              ? null
              : () => onAnswer(_skippedQuestion),
        );
      case ArtifactKind.progressTracker:
        return ProgressTrackerCard(steps: _progressSteps(a));
      case ArtifactKind.videoPlayer:
      case ArtifactKind.imagePreview:
      case ArtifactKind.whatsappPreview:
      case ArtifactKind.htmlSandbox:
      case ArtifactKind.unknown:
        return AgentArtifactView(artifact: a, onOpenMedia: onOpenMedia);
    }
  }
}

/// The working behind one reply: the reasoning rows and the tool rows.
///
/// Ported from the web transcript, which puts consecutive reasoning and tool
/// items into ONE group so a turn with thirty calls and thirty thoughts is a
/// single line — “12 steps of working (9 tool calls · 3 thoughts)” — instead of a
/// wall of grey lines with the answer buried somewhere in it. A turn still in
/// flight stays open, because watching it happen is the point.
class _WorkingFeed extends StatefulWidget {
  const _WorkingFeed({required this.message});

  final AgentMessage message;

  @override
  State<_WorkingFeed> createState() => _WorkingFeedState();
}

class _WorkingFeedState extends State<_WorkingFeed> {
  bool _open = false;

  @override
  Widget build(BuildContext context) {
    final AgentMessage m = widget.message;
    final bool hasThought = m.reasoning.trim().isNotEmpty;
    final int toolCount = m.tools.length;
    if (!hasThought && toolCount == 0) return const SizedBox.shrink();

    final bool expanded = _open || m.isStreaming;

    return Padding(
      padding: const EdgeInsets.only(bottom: NoboSpace.sm),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          if (!m.isStreaming)
            _WorkingToggle(
              label: expanded
                  ? 'Hide working'
                  : _describeWorking(toolCount, hasThought),
              expanded: expanded,
              onTap: () => setState(() => _open = !_open),
            ),
          if (expanded) ...<Widget>[
            if (hasThought)
              ThinkFeedRow(text: m.reasoning, streaming: m.isStreaming),
            for (final AgentToolCall t in m.tools)
              ToolFeedRow(name: t.name, detail: t.detail, state: t.state),
          ],
        ],
      ),
    );
  }

  /// What a collapsed group says: how much happened, and what kind.
  String _describeWorking(int toolCount, bool hasThought) {
    final int steps = toolCount + (hasThought ? 1 : 0);
    final String detail = <String>[
      if (toolCount > 0) '$toolCount tool call${toolCount == 1 ? '' : 's'}',
      if (hasThought) '1 thought',
    ].join(' · ');
    return '$steps step${steps == 1 ? '' : 's'} of working'
        '${detail.isEmpty ? '' : ' ($detail)'}';
  }
}

/// The disclosure line above a collapsed group of working.
class _WorkingToggle extends StatelessWidget {
  const _WorkingToggle({
    required this.label,
    required this.expanded,
    required this.onTap,
  });

  final String label;
  final bool expanded;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Material(
      color: Colors.transparent,
      borderRadius: NoboRadius.rSm,
      child: InkWell(
        onTap: onTap,
        borderRadius: NoboRadius.rSm,
        child: Semantics(
          expanded: expanded,
          child: Padding(
            padding: const EdgeInsets.symmetric(
              horizontal: NoboSpace.xs,
              vertical: NoboSpace.sm,
            ),
            child: Row(
              mainAxisSize: MainAxisSize.min,
              children: <Widget>[
                Icon(
                  expanded
                      ? Icons.expand_more_rounded
                      : Icons.chevron_right_rounded,
                  size: 14,
                  color: c.inkTertiary,
                ),
                const SizedBox(width: 4),
                Text(
                  label,
                  style: NoboType.caption.copyWith(
                    color: c.inkTertiary,
                    fontSize: 11.5,
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

class _FailureBanner extends StatelessWidget {
  const _FailureBanner({required this.failure, required this.onDismiss});

  final NoboFailure failure;
  final VoidCallback onDismiss;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final bool forbidden = failure.kind == NoboFailureKind.forbidden;
    return Container(
      padding: const EdgeInsets.all(NoboSpace.md),
      decoration: BoxDecoration(
        color: forbidden ? c.cautionWash : c.dangerWash,
        borderRadius: NoboRadius.rSm,
        border: Border.all(
          color: (forbidden ? c.caution : c.danger).withValues(alpha: 0.3),
        ),
      ),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Icon(
            forbidden ? Icons.lock_outline_rounded : Icons.error_outline_rounded,
            size: 16,
            color: forbidden ? c.caution : c.danger,
          ),
          const SizedBox(width: NoboSpace.sm),
          Expanded(
            child: Text(
              forbidden
                  ? 'Nobogent AI is limited to workspace owners right now, so '
                      'this account cannot run it yet. Nothing was charged.'
                  : failure.message,
              style: NoboType.caption.copyWith(color: c.inkSecondary),
            ),
          ),
          GestureDetector(
            onTap: onDismiss,
            child: Icon(
              Icons.close_rounded,
              size: 15,
              color: c.inkTertiary,
            ),
          ),
        ],
      ),
    );
  }
}

class _SessionEmpty extends StatelessWidget {
  const _SessionEmpty({required this.onSuggestion, required this.enabled});

  final ValueChanged<String> onSuggestion;
  final bool enabled;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    const List<String> suggestions = <String>[
      'Create a 15 second video for this project',
      'Generate five Instagram creatives',
      'Write WhatsApp follow-ups for cold leads',
      'Summarise this week across my projects',
    ];

    return SingleChildScrollView(
      padding: const EdgeInsets.all(NoboSpace.gutter),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          const SizedBox(height: NoboSpace.xxl),
          const Center(child: OrbitMark(size: 62, active: true)),
          const SizedBox(height: NoboSpace.lg),
          Center(
            child: Text(
              'What should I do?',
              style: NoboType.title.copyWith(color: c.ink, fontSize: 19),
            ),
          ),
          const SizedBox(height: NoboSpace.sm),
          Center(
            child: Text(
              'Describe the outcome you want. I will plan it, do the work, '
              'and bring you anything that needs a decision.',
              textAlign: TextAlign.center,
              style: NoboType.body.copyWith(color: c.inkSecondary),
            ),
          ),
          const SizedBox(height: NoboSpace.xl),
          for (final String s in suggestions)
            Padding(
              padding: const EdgeInsets.only(bottom: NoboSpace.sm),
              child: NoboCard(
                onTap: enabled ? () => onSuggestion(s) : null,
                padding: const EdgeInsets.symmetric(
                  horizontal: NoboSpace.base,
                  vertical: NoboSpace.md,
                ),
                child: Row(
                  children: <Widget>[
                    Icon(
                      Icons.arrow_outward_rounded,
                      size: 15,
                      color: c.inkTertiary,
                    ),
                    const SizedBox(width: NoboSpace.sm),
                    Expanded(
                      child: Text(
                        s,
                        style: NoboType.body.copyWith(color: c.inkSecondary),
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
}

/// Horizontal shelf of everything this task produced — the session's outputs
/// stay attached to the task rather than disappearing into a global library.
class _OutputShelf extends StatelessWidget {
  const _OutputShelf({required this.artifacts, required this.onOpen});

  final List<AgentArtifact> artifacts;
  final ValueChanged<AgentArtifact> onOpen;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Container(
      decoration: BoxDecoration(
        color: c.surface,
        border: Border(top: BorderSide(color: c.border)),
      ),
      padding: const EdgeInsets.symmetric(vertical: NoboSpace.md),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: NoboSpace.gutter),
            child: Text(
              'OUTPUT FROM THIS TASK',
              style: NoboType.micro.copyWith(color: c.inkTertiary),
            ),
          ),
          const SizedBox(height: NoboSpace.sm),
          SizedBox(
            height: 66,
            child: ListView.separated(
              scrollDirection: Axis.horizontal,
              padding: const EdgeInsets.symmetric(
                horizontal: NoboSpace.gutter,
              ),
              itemCount: artifacts.length,
              separatorBuilder: (_, _) => const SizedBox(width: NoboSpace.sm),
              itemBuilder: (BuildContext context, int i) {
                final AgentArtifact a = artifacts[i];
                return GestureDetector(
                  onTap: () => onOpen(a),
                  child: ClipRRect(
                    borderRadius: NoboRadius.rSm,
                    child: SizedBox(
                      width: 58,
                      height: 58,
                      child: Image.asset(
                        a.url ?? '',
                        fit: BoxFit.cover,
                        errorBuilder: (_, _, _) => ColoredBox(
                          color: c.surfaceSunken,
                          child: Icon(
                            Icons.image_outlined,
                            size: 16,
                            color: c.inkTertiary,
                          ),
                        ),
                      ),
                    ),
                  ),
                );
              },
            ),
          ),
        ],
      ),
    );
  }
}

// ---------------------------------------------------------------------------
// Attachment markers inside a user turn
// ---------------------------------------------------------------------------

/// The message sent when the owner skips a question — worded exactly as the web
/// app words it, so the agent reads the same instruction from either client.
const String _skippedQuestion =
    'Skip that question — use your best judgement and carry on.';

/// `[Attached File: name (type)]`, the header `buildAttachmentPrompt` writes and
/// the engine's `parseAttachmentMarkers` reads.
final RegExp _attachmentMarker = RegExp(
  r'\[Attached File:\s*([^()\]]+?)\s*\(([^)]+)\)\]',
  caseSensitive: false,
);

/// The `URL: …` line the composer puts under a marker.
final RegExp _attachmentUrl = RegExp(r'^\s*URL:\s*(\S+)\s*$');

/// The trailing catalogue block `withCatalogueContext` appends.
final RegExp _catalogueBlock = RegExp(r'\n*\[Catalogue context[\s\S]*$');

/// One attachment lifted back out of a turn's text.
@immutable
class _TurnAttachment {
  const _TurnAttachment({required this.name, required this.kind, this.url});

  final String name;

  /// The declared type — a MIME type for a picked file, a kind name for a
  /// library asset or a catalogue row.
  final String kind;

  final String? url;

  bool get isVideo => kind.toLowerCase().contains('video');

  /// What the chip prints after the name: a MIME type is too wide for a chip.
  String get kindLabel {
    final String k = kind.toLowerCase();
    if (k.contains('video')) return 'video';
    if (k.contains('image')) return 'image';
    if (k.contains('catalogue')) return 'catalogue';
    if (k.contains('asset')) return 'asset';
    return 'file';
  }

  IconData get icon {
    final String k = kind.toLowerCase();
    if (k.contains('video')) return Icons.movie_outlined;
    if (k.contains('image')) return Icons.image_outlined;
    if (k.contains('catalogue')) return Icons.inventory_2_outlined;
    if (k.contains('asset')) return Icons.perm_media_outlined;
    return Icons.attach_file_rounded;
  }

  /// Only media the viewer understands gets a tap target.
  bool get canOpen => url != null && (isVideo || kindLabel == 'image');
}

/// Pairs every `[Attached File: …]` marker with the `URL:` line beneath it.
///
/// A turn can carry several files, so the markers are scanned in order rather
/// than matched positionally: the first `URL:` line after a marker belongs to
/// that marker, and a marker with no URL is still an attachment (a catalogue row
/// has none).
List<_TurnAttachment> _parseAttachments(String raw) {
  final List<_TurnAttachment> out = <_TurnAttachment>[];
  String? name;
  String? kind;

  for (final String line in raw.split('\n')) {
    final RegExpMatch? marker = _attachmentMarker.firstMatch(line);
    if (marker != null) {
      final String? previous = name;
      if (previous != null) {
        out.add(_TurnAttachment(name: previous, kind: kind ?? 'file'));
      }
      name = marker.group(1)!.trim();
      kind = marker.group(2)!.trim();
      continue;
    }
    final String? pending = name;
    if (pending == null) continue;
    final RegExpMatch? url = _attachmentUrl.firstMatch(line);
    if (url == null) continue;
    out.add(
      _TurnAttachment(
        name: pending,
        kind: kind ?? 'file',
        url: url.group(1)!.trim(),
      ),
    );
    name = null;
    kind = null;
  }

  final String? last = name;
  if (last != null) {
    out.add(_TurnAttachment(name: last, kind: kind ?? 'file'));
  }
  return out;
}

/// The words the owner typed, without the composer's attachment boilerplate.
String _userDisplayText(String raw) {
  final List<String> kept = <String>[];
  for (final String line in raw.replaceFirst(_catalogueBlock, '').split('\n')) {
    if (_attachmentMarker.hasMatch(line)) continue;
    if (_attachmentUrl.hasMatch(line)) continue;
    kept.add(line);
  }
  return kept
      .join('\n')
      .replaceAll(RegExp(r'Instruction:\s*', caseSensitive: false), '')
      .trim();
}

/// Trims a string and treats whitespace-only as absent.
String? _nonEmpty(String? value) {
  final String? trimmed = value?.trim();
  if (trimmed == null || trimmed.isEmpty) return null;
  return trimmed;
}

// ---------------------------------------------------------------------------
// Artifact projections
// ---------------------------------------------------------------------------

/// A `user_input_prompt` artifact as the payload [QuestionPanel] takes.
///
/// A `QuestionPayload` is normalised from the same loose shapes a tool actually
/// emits — `questions[]`, a single `question`, a `prompt` with
/// `suggestedOptions` — so the artifact is handed to that normaliser rather than
/// read field by field here.
QuestionPayload? _questionPayload(AgentArtifact artifact) {
  final String? question =
      _nonEmpty(artifact.question) ??
      _nonEmpty(artifact.bodyText) ??
      _nonEmpty(artifact.title);
  if (question == null) return null;
  return normalizeQuestions(<String, dynamic>{
    if (_nonEmpty(artifact.actionId) != null) 'inputRequestId': artifact.actionId,
    'question': question,
    if (_nonEmpty(artifact.description) != null) 'context': artifact.description,
    if (artifact.options.isNotEmpty) 'suggestedOptions': artifact.options,
  });
}

/// The steps a `progress_tracker` artifact carries.
///
/// [AgentArtifact] has no `current` / `total` pair and no step objects, so the
/// labels come from `options` when the tool filled them in and otherwise from the
/// body text, one line per step. The artifact's `status` describes the whole job
/// rather than any single step, which is the only lifecycle signal there is.
List<ProgressStep> _progressSteps(AgentArtifact artifact) {
  final List<String> labels = artifact.options.isNotEmpty
      ? artifact.options
            .map((String s) => s.trim())
            .where((String s) => s.isNotEmpty)
            .toList(growable: false)
      : (_nonEmpty(artifact.bodyText) ?? '')
            .split('\n')
            .map(
              (String line) => line
                  .replaceFirst(RegExp(r'^\s*(?:[-*·]|\d+[.)])\s*'), '')
                  .trim(),
            )
            .where((String line) => line.isNotEmpty)
            .toList(growable: false);
  final String status = (artifact.status ?? '').trim().toLowerCase();
  return <ProgressStep>[
    for (int i = 0; i < labels.length; i++)
      ProgressStep(
        label: labels[i],
        state: _stepState(status, i, labels.length),
      ),
  ];
}

ProgressStepState _stepState(String status, int index, int total) {
  switch (status) {
    case 'completed':
    case 'complete':
    case 'done':
      return ProgressStepState.completed;
    case 'failed':
    case 'error':
      return index == total - 1
          ? ProgressStepState.failed
          : ProgressStepState.completed;
    default:
      return index == 0 ? ProgressStepState.running : ProgressStepState.pending;
  }
}

/// A user turn's attachment, as a chip inside the bubble: the kind's glyph, the
/// file's name and what kind of thing it is.
class _UserAttachmentChip extends StatelessWidget {
  const _UserAttachmentChip({required this.attachment, this.onTap});

  final _TurnAttachment attachment;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final Widget chip = Container(
      constraints: const BoxConstraints(maxWidth: 240),
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
      decoration: BoxDecoration(
        color: c.onPrimary.withValues(alpha: 0.14),
        borderRadius: NoboRadius.rSm,
        border: Border.all(color: c.onPrimary.withValues(alpha: 0.26)),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          Icon(attachment.icon, size: 13, color: c.onPrimary),
          const SizedBox(width: 5),
          Flexible(
            child: Text(
              attachment.name,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: NoboType.caption.copyWith(
                color: c.onPrimary,
                fontSize: 11,
                fontWeight: FontWeight.w600,
                fontFamily: 'monospace',
              ),
            ),
          ),
          const SizedBox(width: 5),
          Text(
            attachment.kindLabel,
            style: NoboType.micro.copyWith(
              color: c.onPrimary.withValues(alpha: 0.82),
              fontSize: 9,
              letterSpacing: 0.4,
            ),
          ),
        ],
      ),
    );

    if (onTap == null) return chip;
    return Material(
      color: Colors.transparent,
      borderRadius: NoboRadius.rSm,
      child: InkWell(
        onTap: onTap,
        borderRadius: NoboRadius.rSm,
        child: chip,
      ),
    );
  }
}
