import 'package:flutter/material.dart';

import '../../core/design/nobo_colors.dart';
import '../../core/design/nobo_metrics.dart';
import '../../core/design/nobo_type.dart';
import '../../core/ui/controls.dart';
import '../../core/ui/feedback.dart';
import '../../core/ui/nobo_orb.dart';
import '../../core/utils/json.dart';
import '../../data/models/agent.dart';

/// Ported from the web app's `components/agent/QuestionPanel.tsx`.
///
/// Before this existed the agent's `request_user_input` printed a card in the
/// middle of the transcript and the owner had to scroll to it, read it, and type a
/// reply into the composer — while the answer was usually one of two or three
/// obvious choices. This is the thing it should be: a prompt that comes to you,
/// offers the likely answers as buttons, still lets you type your own, lets you
/// skip, and steps through several questions without a round trip each.
///
/// The web version's `role="dialog"` / focus-trap / 1–9 keyboard shortcuts have no
/// native equivalent to port: on a phone the panel is a docked card in the
/// composer stack, so the tap targets carry the interaction instead.

/// One answer the owner can pick instead of typing.
@immutable
class QuestionOption {
  const QuestionOption({
    required this.label,
    this.description,
    this.recommended = false,
  });

  final String label;

  /// One line explaining what picking this means.
  final String? description;

  /// Renders a “Suggested” badge. Set by [normalizeQuestions] for the first
  /// option of a plain list of strings, exactly as the web does.
  final bool recommended;
}

/// One question, with whatever options came with it.
@immutable
class AgentQuestion {
  const AgentQuestion({
    required this.question,
    this.context,
    this.options = const <QuestionOption>[],
  });

  /// Reads the app's existing [AgentArtifact] as a question, so a
  /// `user_input_prompt` artifact in the transcript can be docked without a
  /// second model to keep in step.
  factory AgentQuestion.fromArtifact(AgentArtifact artifact) {
    final String question =
        (artifact.question ?? artifact.bodyText ?? artifact.title ?? '').trim();
    return AgentQuestion(
      question: question,
      context: _nonEmpty(artifact.description),
      options: _toOptions(artifact.options),
    );
  }

  final String question;

  /// Why the agent is asking — the sentence that makes the question answerable.
  final String? context;

  final List<QuestionOption> options;

  bool get hasOptions => options.isNotEmpty;
}

/// A whole request: one or more questions the agent needs answered before it can
/// carry on. The web's `QuestionPayload`.
@immutable
class QuestionPayload {
  const QuestionPayload({required this.id, required this.questions});

  /// Builds a payload from a transcript artifact. Null when the artifact is not
  /// a question, or carries no question text — an empty payload is not something
  /// worth docking.
  static QuestionPayload? fromArtifact(AgentArtifact? artifact) {
    if (artifact == null || artifact.kind != ArtifactKind.userInputPrompt) {
      return null;
    }
    final AgentQuestion question = AgentQuestion.fromArtifact(artifact);
    if (question.question.isEmpty) return null;
    return QuestionPayload(
      id: _nonEmpty(artifact.actionId) ?? question.question,
      questions: <AgentQuestion>[question],
    );
  }

  /// Stable identity for the request — resetting the walkthrough keys off this.
  final String id;

  final List<AgentQuestion> questions;

  bool get isEmpty => questions.isEmpty;
}

/// Normalises whatever the tool actually sent into a [QuestionPayload], or null
/// when there is nothing a human could usefully answer.
///
/// Tool payloads are loose in practice (`questions[]`, a single `question`, or a
/// `prompt` with `suggestedOptions`), which is exactly why the web normalises
/// rather than reading fields directly — the same defensive reading is kept here,
/// including its fallbacks and its ordering.
QuestionPayload? normalizeQuestions(Object? raw) {
  final Map<String, dynamic> m = jMap(raw);
  if (m.isEmpty) return null;

  final List<AgentQuestion> questions = <AgentQuestion>[];
  for (final Map<String, dynamic> q in jListMaps(m['questions'])) {
    final String question =
        (jStr(q['question']) ?? jStr(q['prompt']) ?? '').trim();
    if (question.isEmpty) continue;
    final Object? rawOptions =
        q['options'] is List ? q['options'] : q['suggestedOptions'];
    questions.add(
      AgentQuestion(
        question: question,
        context: _nonEmpty(jStr(q['context'])),
        options: _toOptions(rawOptions),
      ),
    );
  }

  if (questions.isEmpty) {
    final String question =
        (jStr(m['question']) ?? jStr(m['prompt']) ?? '').trim();
    if (question.isEmpty) return null;
    questions.add(
      AgentQuestion(
        question: question,
        context: _nonEmpty(jStr(m['context'])),
        options: _toOptions(m['suggestedOptions'] ?? m['options']),
      ),
    );
  }

  final String id = _nonEmpty(jStr(m['inputRequestId'])) ??
      _nonEmpty(jStr(m['actionId'])) ??
      questions.map((AgentQuestion q) => q.question).join('|');

  return QuestionPayload(id: id, questions: questions);
}

/// The agent's question, docked above the composer.
///
/// One question at a time, with “Next” stepping through the rest; the answer is
/// reported once, on the last one. Answers are cumulative, so stepping back and
/// changing an answer is allowed — the web panel behaves the same way.
class QuestionPanel extends StatefulWidget {
  const QuestionPanel({
    required this.questions,
    required this.onAnswer,
    this.payloadId = '',
    this.disabled = false,
    this.onSkip,
    super.key,
  });

  final List<AgentQuestion> questions;

  /// Called once, when the last question is answered.
  ///
  /// The map carries:
  ///  * `id` — [payloadId], so the caller can match the reply to its request;
  ///  * `questions` — the question texts, in order;
  ///  * `answers` — `[{question, answer}]`, with a null answer where the owner
  ///    moved on without answering;
  ///  * `text` — one ready-to-send message. A single question sends the answer
  ///    verbatim; several are numbered with their replies, which is what the agent
  ///    receives on the web.
  final ValueChanged<Map<String, dynamic>> onAnswer;

  final String payloadId;

  /// Freezes the controls while the reply is being sent.
  final bool disabled;

  /// Dismisses the panel without answering. Null hides the skip affordances, for
  /// a question that genuinely cannot be skipped.
  final VoidCallback? onSkip;

  @override
  State<QuestionPanel> createState() => _QuestionPanelState();
}

class _QuestionPanelState extends State<QuestionPanel> {
  final TextEditingController _custom = TextEditingController();
  final FocusNode _fieldFocus = FocusNode();

  /// Answer per question index. Cumulative on purpose: the agent gets every answer
  /// in one message, so stepping back cannot lose one.
  final Map<int, String> _answers = <int, String>{};

  int _index = 0;
  bool _touched = false;

  @override
  void didUpdateWidget(QuestionPanel oldWidget) {
    super.didUpdateWidget(oldWidget);
    // A new request resets the walkthrough; a rebuild of the same one must not.
    if (oldWidget.payloadId != widget.payloadId) {
      _index = 0;
      _touched = false;
      _answers.clear();
      _custom.clear();
    }
  }

  @override
  void dispose() {
    _custom.dispose();
    _fieldFocus.dispose();
    super.dispose();
  }

  int get _total => widget.questions.length;

  void _select({required int index, required String label}) {
    setState(() {
      _answers[index] = label;
      _custom.clear();
      _touched = false;
      if (index < _total - 1) _index = index + 1;
    });
  }

  void _submitCustom(int index) {
    final String value = _custom.text.trim();
    if (value.isEmpty) {
      // Empty is a mistake, not an answer — say so instead of failing silently.
      setState(() => _touched = true);
      _fieldFocus.requestFocus();
      return;
    }
    if (index < _total - 1) {
      _select(index: index, label: value);
      return;
    }
    setState(() {
      _answers[index] = value;
      _custom.clear();
      _touched = false;
    });
    widget.onAnswer(_compose());
  }

  void _advanceOrSubmit(int index) {
    if ((_answers[index] ?? '').trim().isEmpty) return;
    if (index < _total - 1) {
      setState(() => _index = index + 1);
      return;
    }
    widget.onAnswer(_compose());
  }

  Map<String, dynamic> _compose() {
    final List<String> questions = widget.questions
        .map((AgentQuestion q) => q.question)
        .toList(growable: false);
    final List<Map<String, dynamic>> answers = <Map<String, dynamic>>[];
    for (int i = 0; i < questions.length; i++) {
      answers.add(<String, dynamic>{
        'question': questions[i],
        'answer': _answers[i],
      });
    }

    final String text;
    if (questions.length == 1) {
      text = _answers[0] ?? '';
    } else {
      final List<String> lines = <String>[];
      for (int i = 0; i < questions.length; i++) {
        final String answer = _answers[i] ?? '(skipped)';
        lines.add('${i + 1}. ${questions[i]}\n   → $answer');
      }
      text = lines.join('\n');
    }

    return <String, dynamic>{
      'id': widget.payloadId,
      'questions': questions,
      'answers': answers,
      'text': text,
    };
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;

    // Nothing to ask: say so and offer the way out, rather than docking a card
    // with no question in it.
    if (widget.questions.isEmpty) {
      return NoboEmptyState(
        title: 'No question to answer',
        message: 'This request arrived without a question, so there is nothing to '
            'reply to. The task can carry on without an answer.',
        icon: Icons.help_outline_rounded,
        actionLabel: widget.onSkip == null ? null : 'Dismiss',
        onAction: widget.onSkip,
        compact: true,
      );
    }

    final int index = _index.clamp(0, _total - 1);
    final AgentQuestion current = widget.questions[index];
    final String? selected = _answers[index];

    return Container(
      decoration: BoxDecoration(
        color: c.surface,
        borderRadius: NoboRadius.rLg,
        border: Border.all(color: c.border),
        boxShadow: NoboElevation.low,
      ),
      clipBehavior: Clip.antiAlias,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          // ---- header ---------------------------------------------------
          Padding(
            padding: const EdgeInsets.fromLTRB(
              NoboSpace.base,
              NoboSpace.md,
              NoboSpace.sm,
              0,
            ),
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                const Padding(
                  padding: EdgeInsets.only(top: 2),
                  child: NoboOrb(
                    size: NoboOrbSize.xs,
                    state: NoboOrbState.talking,
                  ),
                ),
                const SizedBox(width: NoboSpace.sm),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      Text(
                        _total > 1
                            ? 'QUESTION ${index + 1} OF $_total'
                            : 'ONE QUICK QUESTION',
                        style: NoboType.micro.copyWith(
                          fontSize: 9.5,
                          color: c.inkTertiary,
                        ),
                      ),
                      const SizedBox(height: 2),
                      Text(
                        current.question,
                        style: NoboType.bodyStrong.copyWith(
                          fontSize: 13.5,
                          height: 1.4,
                          color: c.ink,
                        ),
                      ),
                      if (current.context != null) ...<Widget>[
                        const SizedBox(height: NoboSpace.xs),
                        Text(
                          current.context!,
                          style: NoboType.caption.copyWith(
                            fontSize: 11.5,
                            height: 1.45,
                            color: c.inkTertiary,
                          ),
                        ),
                      ],
                    ],
                  ),
                ),
                if (widget.onSkip != null)
                  NoboIconButton(
                    icon: Icons.close_rounded,
                    onPressed: widget.onSkip,
                    tooltip: 'Skip this question',
                    size: 32,
                    color: c.inkTertiary,
                  ),
              ],
            ),
          ),

          // ---- options --------------------------------------------------
          if (current.hasOptions)
            Padding(
              padding: const EdgeInsets.fromLTRB(
                NoboSpace.base,
                NoboSpace.md,
                NoboSpace.base,
                0,
              ),
              child: Column(
                children: <Widget>[
                  for (int i = 0; i < current.options.length; i++)
                    Padding(
                      padding: EdgeInsets.only(
                        bottom: i == current.options.length - 1 ? 0 : 6,
                      ),
                      child: _OptionTile(
                        option: current.options[i],
                        number: i + 1,
                        selected: selected == current.options[i].label,
                        onTap: widget.disabled
                            ? null
                            : () => _select(
                                  index: index,
                                  label: current.options[i].label,
                                ),
                      ),
                    ),
                ],
              ),
            ),

          // ---- free text ------------------------------------------------
          Padding(
            padding: const EdgeInsets.fromLTRB(
              NoboSpace.base,
              NoboSpace.md,
              NoboSpace.base,
              0,
            ),
            child: NoboTextField(
              controller: _custom,
              focusNode: _fieldFocus,
              hint: current.hasOptions
                  ? 'Or type your own answer…'
                  : 'Type your answer…',
              enabled: !widget.disabled,
              onSubmitted: (_) => _submitCustom(index),
              onChanged: (_) {
                if (_touched) setState(() => _touched = false);
              },
              errorText: _touched ? 'Type an answer, or pick one above.' : null,
              suffix: Icon(
                Icons.subdirectory_arrow_left_rounded,
                size: 16,
                color: c.inkTertiary,
              ),
            ),
          ),

          // ---- footer ---------------------------------------------------
          Padding(
            padding: const EdgeInsets.fromLTRB(
              NoboSpace.sm,
              NoboSpace.md,
              NoboSpace.base,
              NoboSpace.md,
            ),
            child: Row(
              children: <Widget>[
                if (widget.onSkip != null)
                  NoboButton(
                    label: 'Skip',
                    onPressed: widget.onSkip,
                    variant: NoboButtonVariant.ghost,
                    size: NoboButtonSize.small,
                    expand: false,
                  ),
                if (_total > 1) ...<Widget>[
                  const SizedBox(width: NoboSpace.xs),
                  NoboIconButton(
                    icon: Icons.chevron_left_rounded,
                    onPressed: index == 0
                        ? null
                        : () => setState(() => _index = index - 1),
                    tooltip: 'Previous question',
                    size: 34,
                    color: index == 0 ? c.inkTertiary : c.inkSecondary,
                  ),
                  Text(
                    '${index + 1}/$_total',
                    style: NoboType.caption.copyWith(
                      fontSize: 11,
                      color: c.inkTertiary,
                      fontFeatures: const <FontFeature>[
                        FontFeature.tabularFigures(),
                      ],
                    ),
                  ),
                  NoboIconButton(
                    icon: Icons.chevron_right_rounded,
                    onPressed: index >= _total - 1
                        ? null
                        : () => setState(() => _index = index + 1),
                    tooltip: 'Next question',
                    size: 34,
                    color: index >= _total - 1
                        ? c.inkTertiary
                        : c.inkSecondary,
                  ),
                ],
                const Spacer(),
                NoboButton(
                  label: index < _total - 1 ? 'Next' : 'Send answer',
                  onPressed: widget.disabled || (selected ?? '').trim().isEmpty
                      ? null
                      : () => _advanceOrSubmit(index),
                  size: NoboButtonSize.small,
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}

/// One option: the number it can be picked by, its label, an optional
/// explanation, and the “Suggested” badge the web shows on the likely answer.
class _OptionTile extends StatelessWidget {
  const _OptionTile({
    required this.option,
    required this.number,
    required this.selected,
    this.onTap,
  });

  final QuestionOption option;
  final int number;
  final bool selected;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final String? description = option.description;

    return Material(
      color: selected ? c.primaryWash : c.surfaceSunken,
      borderRadius: NoboRadius.rMd,
      child: InkWell(
        onTap: onTap,
        borderRadius: NoboRadius.rMd,
        child: Container(
          constraints: const BoxConstraints(minHeight: NoboSpace.minTapTarget),
          padding: const EdgeInsets.symmetric(
            horizontal: NoboSpace.md,
            vertical: NoboSpace.sm,
          ),
          decoration: BoxDecoration(
            borderRadius: NoboRadius.rMd,
            border: Border.all(
              color: selected ? c.primary : c.border,
            ),
          ),
          child: Row(
            crossAxisAlignment: CrossAxisAlignment.center,
            children: <Widget>[
              Container(
                width: 20,
                height: 20,
                alignment: Alignment.center,
                decoration: BoxDecoration(
                  color: selected ? c.surface : c.surfaceRaised,
                  borderRadius: NoboRadius.rXs,
                  border: Border.all(
                    color: selected ? c.primary : c.border,
                  ),
                ),
                child: Text(
                  '$number',
                  style: NoboType.label.copyWith(
                    fontSize: 10.5,
                    color: selected ? c.primary : c.inkTertiary,
                  ),
                ),
              ),
              const SizedBox(width: NoboSpace.md),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  mainAxisSize: MainAxisSize.min,
                  children: <Widget>[
                    Row(
                      children: <Widget>[
                        Flexible(
                          child: Text(
                            option.label,
                            style: NoboType.bodyStrong.copyWith(
                              fontSize: 13,
                              color: selected ? c.primary : c.ink,
                            ),
                          ),
                        ),
                        if (option.recommended && !selected) ...<Widget>[
                          const SizedBox(width: NoboSpace.sm),
                          const NoboPill(
                            label: 'Suggested',
                            tone: NoboPillTone.accent,
                            icon: Icons.auto_awesome,
                            dense: true,
                          ),
                        ],
                      ],
                    ),
                    if (description != null && description.trim().isNotEmpty) ...[
                      const SizedBox(height: 2),
                      Text(
                        description.trim(),
                        style: NoboType.caption.copyWith(
                          fontSize: 11.5,
                          height: 1.4,
                          color: c.inkTertiary,
                        ),
                      ),
                    ],
                  ],
                ),
              ),
              if (selected) ...<Widget>[
                const SizedBox(width: NoboSpace.sm),
                Icon(Icons.check_rounded, size: 15, color: c.primary),
              ],
            ],
          ),
        ),
      ),
    );
  }
}

/// Trims a string and treats whitespace-only as absent.
String? _nonEmpty(String? value) {
  final String? trimmed = value?.trim();
  if (trimmed == null || trimmed.isEmpty) return null;
  return trimmed;
}

/// Options arrive as strings (`['Yes', 'No']`) or objects
/// (`[{label, description, recommended}]`). Both are normalised, and an object
/// without a label is dropped rather than rendered as a blank button.
List<QuestionOption> _toOptions(Object? raw) {
  if (raw is! List) {
    final String? single = _nonEmpty(jStr(raw));
    if (single == null) return const <QuestionOption>[];
    return <QuestionOption>[
      QuestionOption(label: single, recommended: true),
    ];
  }

  final List<QuestionOption> options = <QuestionOption>[];
  for (int i = 0; i < raw.length; i++) {
    final Object? entry = raw[i];
    if (entry is String) {
      final String label = entry.trim();
      if (label.isEmpty) continue;
      options.add(QuestionOption(label: label, recommended: i == 0));
      continue;
    }
    if (entry is Map) {
      final Map<String, dynamic> m = jMap(entry);
      final String label =
          (jStr(m['label']) ?? jStr(m['value']) ?? jStr(m['title']) ?? '').trim();
      if (label.isEmpty) continue;
      options.add(
        QuestionOption(
          label: label,
          description: _nonEmpty(jStr(m['description'])),
          recommended: jBool(m['recommended']),
        ),
      );
    }
  }
  return options;
}
