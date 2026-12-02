import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/design/nobo_colors.dart';
import '../../core/design/nobo_metrics.dart';
import '../../core/design/nobo_type.dart';
import '../../core/providers.dart';
import '../../core/ui/controls.dart';
import '../../core/ui/media.dart';
import '../../core/ui/surfaces.dart';
import '../shared/media_widgets.dart';
import '../shared/selects.dart';
import 'creation_controller.dart';
import 'creation_models.dart';
import 'creation_providers.dart';
import 'creation_widgets.dart';

/// The web app's "AI Creator Workspace" overlay.
///
/// The web page opens this as `fixed inset-0 z-[100]` on top of the settings
/// view, and everything after the first message happens inside it: the five
/// concepts, the script review, the voiceover gate, the pre-flight review and the
/// launch buttons. It is reproduced as an in-tree overlay — the same mode switch
/// — so the transcript survives closing it, exactly as the web page's `messages`
/// state does.
class CreationChatWorkspace extends ConsumerWidget {
  const CreationChatWorkspace({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final NoboColors c = context.nobo;
    final CreationState state = ref.watch(creationProvider);
    final CreationController controller = ref.read(creationProvider.notifier);

    return ColoredBox(
      color: c.canvas,
      // No SafeArea: the shell already insets the top, and the bottom nav sits
      // below this overlay, so the composer is never under a system bar.
      child: Column(
        children: <Widget>[
          DecoratedBox(
            decoration: BoxDecoration(
              color: c.surface,
              border: Border(bottom: BorderSide(color: c.hairline)),
            ),
            child: Padding(
              padding: const EdgeInsets.fromLTRB(
                NoboSpace.gutter,
                NoboSpace.sm,
                NoboSpace.sm,
                NoboSpace.sm,
              ),
              child: Row(
                children: <Widget>[
                  Icon(Icons.auto_awesome, size: 18, color: c.primary),
                  const SizedBox(width: NoboSpace.sm),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      mainAxisSize: MainAxisSize.min,
                      children: <Widget>[
                        Text(
                          'AI Creator Workspace',
                          style: NoboType.subtitle.copyWith(
                            color: c.ink,
                            fontSize: 14,
                            fontWeight: FontWeight.w700,
                          ),
                        ),
                        const SizedBox(height: 2),
                        Text(
                          state.thinking
                              ? 'AI IS THINKING…'
                              : 'INTERACTIVE SCRIPT & CONCEPT EDITOR',
                          style: NoboType.micro.copyWith(
                            color: c.inkTertiary,
                            fontSize: 8.5,
                            letterSpacing: 1.1,
                          ),
                        ),
                      ],
                    ),
                  ),
                  NoboIconButton(
                    icon: Icons.close_rounded,
                    tooltip: 'Close workspace',
                    size: 36,
                    onPressed: controller.closeChat,
                  ),
                ],
              ),
            ),
          ),
          Expanded(
            child: ListView.builder(
              padding: const EdgeInsets.fromLTRB(
                NoboSpace.gutter,
                NoboSpace.base,
                NoboSpace.gutter,
                NoboSpace.base,
              ),
              itemCount: state.messages.length + (state.thinking ? 1 : 0),
              itemBuilder: (BuildContext ctx, int index) {
                if (index >= state.messages.length) {
                  return _ThinkingBubble(step: state.step);
                }
                final CreativeMessage message = state.messages[index];
                return Padding(
                  padding: const EdgeInsets.only(bottom: NoboSpace.lg),
                  child: _MessageBubble(
                    key: ValueKey<int>(message.id),
                    message: message,
                    isLast: index == state.messages.length - 1,
                  ),
                );
              },
            ),
          ),
          const CreationComposer(inChat: true),
        ],
      ),
    );
  }
}

class _MessageBubble extends ConsumerWidget {
  const _MessageBubble({
    required this.message,
    required this.isLast,
    super.key,
  });

  final CreativeMessage message;
  final bool isLast;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final NoboColors c = context.nobo;
    final bool mine = message.fromUser;

    return Row(
      mainAxisAlignment: mine ? MainAxisAlignment.end : MainAxisAlignment.start,
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        if (!mine) ...<Widget>[
          _BotAvatar(color: c.primary),
          const SizedBox(width: NoboSpace.sm),
        ],
        Flexible(
          child: Column(
            crossAxisAlignment: mine
                ? CrossAxisAlignment.end
                : CrossAxisAlignment.start,
            children: <Widget>[
              Container(
                padding: const EdgeInsets.symmetric(
                  horizontal: NoboSpace.base,
                  vertical: NoboSpace.md,
                ),
                decoration: BoxDecoration(
                  color: mine
                      ? c.navy
                      : (message.isError ? c.dangerWash : c.surface),
                  borderRadius: BorderRadius.only(
                    topLeft: const Radius.circular(NoboRadius.xl),
                    topRight: const Radius.circular(NoboRadius.xl),
                    bottomLeft: Radius.circular(mine ? NaboRadiusValue.xl : 6),
                    bottomRight: Radius.circular(mine ? 6 : NaboRadiusValue.xl),
                  ),
                  border: mine
                      ? null
                      : Border.all(
                          color: message.isError ? c.danger : c.hairline,
                        ),
                ),
                child: Text(
                  message.text,
                  style: NoboType.body.copyWith(
                    color: mine
                        ? c.onNavy
                        : (message.isError ? c.danger : c.ink),
                    fontSize: 13.5,
                    height: 1.5,
                  ),
                ),
              ),
              if (message.mediaUrl != null) ...<Widget>[
                const SizedBox(height: NoboSpace.sm),
                _GeneratedMedia(message: message),
              ],
              if (message.concepts.isNotEmpty) ...<Widget>[
                const SizedBox(height: NoboSpace.md),
                for (int i = 0; i < message.concepts.length; i++)
                  Padding(
                    padding: const EdgeInsets.only(bottom: NoboSpace.md),
                    child: _ConceptCard(
                      concept: message.concepts[i],
                      index: i,
                      onTap: () => unawaited(
                        ref
                            .read(creationProvider.notifier)
                            .selectConcept(
                              message.concepts[i],
                              refImages: message.refImages,
                              imageDescriptions: message.imageDescriptions,
                            ),
                      ),
                    ),
                  ),
              ],
              if (message.isError && message.failedConcept != null) ...<Widget>[
                const SizedBox(height: NoboSpace.sm),
                _ScriptFailureCard(message: message),
              ],
              if (message.script != null) ...<Widget>[
                const SizedBox(height: NoboSpace.md),
                _ScriptReviewCard(message: message, isLast: isLast),
              ],
            ],
          ),
        ),
        if (mine) ...<Widget>[
          const SizedBox(width: NoboSpace.sm),
          _UserAvatar(color: c.surfaceSunken, ink: c.inkSecondary),
        ],
      ],
    );
  }
}

/// Radii for the bubble's speaking corner. Kept as a number so the two
/// `Radius.circular` calls cannot drift.
abstract final class NaboRadiusValue {
  static const double xl = NoboRadius.xl;
}

class _BotAvatar extends StatelessWidget {
  const _BotAvatar({required this.color});

  final Color color;

  @override
  Widget build(BuildContext context) {
    return Container(
      width: 30,
      height: 30,
      decoration: BoxDecoration(
        gradient: LinearGradient(
          colors: <Color>[color, context.nobo.accent],
          begin: Alignment.topLeft,
          end: Alignment.bottomRight,
        ),
        shape: BoxShape.circle,
      ),
      child: const Icon(
        Icons.smart_toy_outlined,
        size: 15,
        color: Colors.white,
      ),
    );
  }
}

class _UserAvatar extends StatelessWidget {
  const _UserAvatar({required this.color, required this.ink});

  final Color color;
  final Color ink;

  @override
  Widget build(BuildContext context) {
    return Container(
      width: 30,
      height: 30,
      decoration: BoxDecoration(color: color, shape: BoxShape.circle),
      child: Icon(Icons.person_outline_rounded, size: 15, color: ink),
    );
  }
}

class _GeneratedMedia extends StatelessWidget {
  const _GeneratedMedia({required this.message});

  final CreativeMessage message;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final String url = message.mediaUrl!;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        ClipRRect(
          borderRadius: NoboRadius.rXl,
          child: SizedBox(
            width: 240,
            child: message.mediaIsVideo
                ? LazyVideo(
                    url: url,
                    autoPlay: true,
                    aspectRatio: 9 / 16,
                    posterUrl: url,
                  )
                : NoboMediaTile(
                    source: url,
                    aspectRatio: 1,
                    radius: 0,
                    onTap: () => unawaited(
                      showImagePreviewModal(context: context, url: url),
                    ),
                  ),
          ),
        ),
        const SizedBox(height: NoboSpace.sm),
        Row(
          children: <Widget>[
            NoboButton(
              label: message.mediaIsVideo ? 'Open video' : 'View full size',
              icon: Icons.open_in_full_rounded,
              size: NoboButtonSize.small,
              variant: NoboButtonVariant.tonal,
              onPressed: () => unawaited(
                showImagePreviewModal(
                  context: context,
                  url: url,
                  isVideo: message.mediaIsVideo,
                ),
              ),
            ),
            const SizedBox(width: NoboSpace.sm),
            NoboButton(
              label: 'Edit this',
              icon: Icons.tune_rounded,
              size: NoboButtonSize.small,
              variant: NoboButtonVariant.ghost,
              onPressed: () {
                ProviderScope.containerOf(
                  context,
                  listen: false,
                ).read(creationProvider.notifier).attachImage(url);
                creationSnack(
                  context,
                  'Attached to the composer — describe the change and send.',
                );
              },
            ),
          ],
        ),
        const SizedBox(height: NoboSpace.xs),
        Text(
          message.mediaIsVideo
              ? 'Video creatives land in Assets when the render finishes.'
              : 'Tap the image to open it full size, or attach it to edit.',
          style: NoboType.caption.copyWith(
            color: c.inkTertiary,
            fontSize: 10.5,
          ),
        ),
      ],
    );
  }
}

class _ConceptCard extends StatelessWidget {
  const _ConceptCard({
    required this.concept,
    required this.index,
    required this.onTap,
  });

  final CreativeConcept concept;
  final int index;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return NoboCard(
      onTap: onTap,
      radius: NoboRadius.xl,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Text(
                'CONCEPT ${index + 1}',
                style: NoboType.micro.copyWith(
                  color: c.inkTertiary,
                  fontSize: 8.5,
                  letterSpacing: 0.9,
                ),
              ),
              const Spacer(),
              NoboPill(
                label: concept.pill,
                tone: NoboPillTone.brand,
                dense: true,
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.sm),
          Text(
            concept.headline,
            style: NoboType.label.copyWith(
              color: c.ink,
              fontSize: 13,
              fontWeight: FontWeight.w700,
            ),
          ),
          if (concept.hook.isNotEmpty) ...<Widget>[
            const SizedBox(height: NoboSpace.sm),
            DecoratedBox(
              decoration: BoxDecoration(
                color: c.surfaceSunken,
                borderRadius: NoboRadius.rMd,
              ),
              child: Padding(
                padding: const EdgeInsets.all(NoboSpace.md),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  mainAxisSize: MainAxisSize.min,
                  children: <Widget>[
                    Text(
                      '3S HOOK',
                      style: NoboType.micro.copyWith(
                        color: c.primary,
                        fontSize: 8.5,
                        letterSpacing: 0.9,
                      ),
                    ),
                    const SizedBox(height: 3),
                    Text(
                      concept.hook,
                      style: NoboType.caption.copyWith(
                        color: c.inkSecondary,
                        fontStyle: FontStyle.italic,
                        height: 1.45,
                      ),
                    ),
                  ],
                ),
              ),
            ),
          ],
          if (concept.description.isNotEmpty) ...<Widget>[
            const SizedBox(height: NoboSpace.sm),
            Text(
              concept.description,
              style: NoboType.caption.copyWith(
                color: c.inkSecondary,
                height: 1.45,
              ),
            ),
          ],
          if (concept.visualConcept.isNotEmpty) ...<Widget>[
            const SizedBox(height: NoboSpace.sm),
            Row(
              children: <Widget>[
                Icon(Icons.auto_awesome, size: 11, color: c.primary),
                const SizedBox(width: 4),
                Expanded(
                  child: Text(
                    concept.visualConcept,
                    style: NoboType.micro.copyWith(
                      color: c.inkTertiary,
                      fontSize: 9,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                ),
              ],
            ),
          ],
        ],
      ),
    );
  }
}

class _ScriptFailureCard extends ConsumerWidget {
  const _ScriptFailureCard({required this.message});

  final CreativeMessage message;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final NoboColors c = context.nobo;
    final bool unauthorized = message.text.toLowerCase().contains(
      'unauthorized',
    );

    return NoboCard(
      color: c.dangerWash,
      border: false,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Icon(Icons.error_outline_rounded, size: 15, color: c.danger),
              const SizedBox(width: NoboSpace.sm),
              Text(
                'SCRIPT GENERATION FAILED',
                style: NoboType.micro.copyWith(
                  color: c.danger,
                  fontSize: 9,
                  letterSpacing: 0.9,
                ),
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.sm),
          Text(
            unauthorized
                ? 'Your session briefly expired. Retrying below will refresh '
                      'your credentials and generate your script.'
                : 'The AI Creative Director could not finish the script because '
                      'of high demand. Your instructions and concept details are '
                      'saved — you can retry safely.',
            style: NoboType.caption.copyWith(
              color: c.inkSecondary,
              height: 1.45,
            ),
          ),
          const SizedBox(height: NoboSpace.md),
          NoboButton(
            label: 'Retry Script Generation 🔄',
            icon: Icons.refresh_rounded,
            variant: NoboButtonVariant.danger,
            size: NoboButtonSize.small,
            expand: true,
            onPressed: () => unawaited(
              ref.read(creationProvider.notifier).retryScript(message.id),
            ),
          ),
        ],
      ),
    );
  }
}

/// The script review card — the screen's core editing surface.
class _ScriptReviewCard extends ConsumerWidget {
  const _ScriptReviewCard({required this.message, required this.isLast});

  final CreativeMessage message;
  final bool isLast;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final NoboColors c = context.nobo;
    final CreationState state = ref.watch(creationProvider);
    final CreationController controller = ref.read(creationProvider.notifier);
    final CreativeScript script = message.script!;

    return NoboCard(
      radius: NoboRadius.xl,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          // Header
          Row(
            children: <Widget>[
              Container(
                width: 30,
                height: 30,
                decoration: BoxDecoration(
                  color: c.primaryWash,
                  borderRadius: NoboRadius.rSm,
                ),
                child: Icon(Icons.movie_outlined, size: 15, color: c.primary),
              ),
              const SizedBox(width: NoboSpace.sm),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  mainAxisSize: MainAxisSize.min,
                  children: <Widget>[
                    Text(
                      'UGC SCRIPT DRAFT',
                      style: NoboType.micro.copyWith(
                        color: c.inkTertiary,
                        fontSize: 8.5,
                        letterSpacing: 0.9,
                      ),
                    ),
                    const SizedBox(height: 2),
                    Text(
                      script.title,
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                      style: NoboType.label.copyWith(
                        color: c.ink,
                        fontSize: 13,
                        fontWeight: FontWeight.w700,
                      ),
                    ),
                  ],
                ),
              ),
              const SizedBox(width: NoboSpace.sm),
              NoboPill(
                label: script.durationLabel,
                tone: NoboPillTone.positive,
                dense: true,
              ),
            ],
          ),
          const NoboDivider(vertical: NoboSpace.md),

          // Scenes, or the single-scene pair.
          if (script.scenes.length > 1)
            for (int i = 0; i < script.scenes.length; i++)
              Padding(
                padding: const EdgeInsets.only(bottom: NoboSpace.md),
                child: _SceneEditor(
                  index: i,
                  scene: script.scenes[i],
                  language: state.language,
                  onChanged: () {
                    script.dialogue = script.scenes
                        .map((CreativeScriptScene s) => s.dialogue)
                        .join(' ');
                    controller.markScriptEdited();
                  },
                ),
              )
          else ...<Widget>[
            _FieldLabel(
              icon: Icons.image_outlined,
              label: 'VISUAL ACTION SEQUENCE (9:16 UGC)',
              color: c.primary,
            ),
            const SizedBox(height: NoboSpace.xs),
            _EditableArea(
              initial: script.visuals,
              minLines: 3,
              onChanged: (String value) {
                script.visuals = value;
                controller.markScriptEdited();
              },
            ),
            const SizedBox(height: NoboSpace.md),
            _FieldLabel(
              icon: Icons.person_outline_rounded,
              label:
                  'CONVERSATIONAL AUDIO/DIALOGUE '
                  '(${creationLanguageLabel(state.language)})',
              color: c.accent,
            ),
            const SizedBox(height: NoboSpace.xs),
            _EditableArea(
              initial: script.dialogue,
              minLines: 3,
              italic: true,
              onChanged: (String value) {
                script.dialogue = value;
                controller.markScriptEdited();
              },
            ),
          ],

          // Suggested caption
          const SizedBox(height: NoboSpace.md),
          _FieldLabel(
            icon: Icons.dashboard_customize_outlined,
            label: 'SOCIAL MEDIA AD CAPTION',
            color: c.inkSecondary,
          ),
          const SizedBox(height: NoboSpace.xs),
          _EditableArea(
            initial: script.finalCaption,
            minLines: 3,
            onChanged: (String value) {
              script.finalCaption = value;
              controller.markScriptEdited();
            },
          ),

          // Prompt review
          if (message.prompts != null &&
              message.prompts!.isNotEmpty) ...<Widget>[
            const NoboDivider(vertical: NoboSpace.md),
            DecoratedBox(
              decoration: BoxDecoration(
                color: c.primaryWash,
                borderRadius: NoboRadius.rMd,
              ),
              child: Padding(
                padding: const EdgeInsets.all(NoboSpace.md),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  mainAxisSize: MainAxisSize.min,
                  children: <Widget>[
                    Text(
                      '✨ REVIEW & EDIT AI PROMPTS',
                      style: NoboType.micro.copyWith(
                        color: c.primary,
                        fontSize: 9.5,
                        letterSpacing: 0.9,
                      ),
                    ),
                    const SizedBox(height: 4),
                    Text(
                      'The AI generated these physical scene prompts for '
                      'Bytedance Seedance. You can customize them before '
                      'generating.',
                      style: NoboType.caption.copyWith(
                        color: c.inkSecondary,
                        height: 1.4,
                      ),
                    ),
                  ],
                ),
              ),
            ),
            const SizedBox(height: NoboSpace.md),
            for (int i = 0; i < message.prompts!.length; i++)
              Padding(
                padding: const EdgeInsets.only(bottom: NoboSpace.md),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Text(
                      'SCENE ${i + 1} PROMPT',
                      style: NoboType.micro.copyWith(
                        color: c.primary,
                        fontSize: 8.5,
                        letterSpacing: 0.9,
                      ),
                    ),
                    const SizedBox(height: NoboSpace.xs),
                    _EditableArea(
                      initial: message.prompts![i],
                      minLines: 3,
                      onChanged: (String value) =>
                          controller.setPrompt(message.id, i, value),
                    ),
                  ],
                ),
              ),
          ],

          // Reference images
          const NoboDivider(vertical: NoboSpace.md),
          Row(
            children: <Widget>[
              Text(
                'REFERENCE IMAGES',
                style: NoboType.micro.copyWith(
                  color: c.inkTertiary,
                  fontSize: 8.5,
                  letterSpacing: 0.9,
                ),
              ),
              const SizedBox(width: NoboSpace.sm),
              Expanded(
                child: Text(
                  'Used as the video background/scene',
                  textAlign: TextAlign.right,
                  style: NoboType.caption.copyWith(
                    color: c.inkTertiary,
                    fontSize: 9.5,
                  ),
                ),
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.sm),
          Wrap(
            spacing: NoboSpace.sm,
            runSpacing: NoboSpace.sm,
            children: <Widget>[
              for (int i = 0; i < message.refImages.length; i++)
                _ReferenceThumbChip(
                  url: message.refImages[i],
                  index: i,
                  onRemove: () {
                    message.refImages = <String>[
                      for (int j = 0; j < message.refImages.length; j++)
                        if (j != i) message.refImages[j],
                    ];
                    controller.markScriptEdited();
                  },
                ),
              _AddReferenceButton(message: message),
            ],
          ),

          // Voice selection — only at the script gate, as on the web.
          if (message.grokStep == GrokStep.scriptReview) ...<Widget>[
            const SizedBox(height: NoboSpace.md),
            _VoicePicker(state: state),
          ],

          // Rendered voiceover
          if (message.audioUrl != null) ...<Widget>[
            const SizedBox(height: NoboSpace.md),
            CreationAudioTile(
              label:
                  'GEMINI 3.8 FLASH VOICEOVER AUDIO ('
                  '${state.voiceId.toUpperCase()})',
              url: message.audioUrl,
            ),
          ],

          // Pre-flight review
          if ((message.grokStep == GrokStep.ttsReview ||
                  (message.prompts != null &&
                      message.grokStep != GrokStep.completed)) &&
              message.script != null) ...<Widget>[
            const SizedBox(height: NoboSpace.md),
            _PreflightCard(message: message, state: state),
          ],

          // Actions
          if (isLast) ...<Widget>[
            const NoboDivider(vertical: NoboSpace.md),
            _ActionRow(message: message, state: state),
          ],
        ],
      ),
    );
  }
}

class _SceneEditor extends StatelessWidget {
  const _SceneEditor({
    required this.index,
    required this.scene,
    required this.language,
    required this.onChanged,
  });

  final int index;
  final CreativeScriptScene scene;
  final String language;
  final VoidCallback onChanged;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return DecoratedBox(
      decoration: BoxDecoration(
        color: c.surfaceSunken,
        borderRadius: NoboRadius.rXl,
        border: Border.all(color: c.hairline),
      ),
      child: Padding(
        padding: const EdgeInsets.all(NoboSpace.md),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            NoboPill(
              label: 'Scene ${index + 1} (15s)',
              tone: NoboPillTone.brand,
              dense: true,
            ),
            const SizedBox(height: NoboSpace.sm),
            _FieldLabel(
              icon: Icons.image_outlined,
              label: 'VISUALS',
              color: c.primary,
            ),
            const SizedBox(height: NoboSpace.xs),
            _EditableArea(
              initial: scene.visuals,
              minLines: 2,
              onChanged: (String value) {
                scene.visuals = value;
                onChanged();
              },
            ),
            const SizedBox(height: NoboSpace.sm),
            _FieldLabel(
              icon: Icons.person_outline_rounded,
              label: 'DIALOGUE (${creationLanguageLabel(language)})',
              color: c.accent,
            ),
            const SizedBox(height: NoboSpace.xs),
            _EditableArea(
              initial: scene.dialogue,
              minLines: 3,
              italic: true,
              onChanged: (String value) {
                scene.dialogue = value;
                onChanged();
              },
            ),
          ],
        ),
      ),
    );
  }
}

class _FieldLabel extends StatelessWidget {
  const _FieldLabel({
    required this.icon,
    required this.label,
    required this.color,
  });

  final IconData icon;
  final String label;
  final Color color;

  @override
  Widget build(BuildContext context) {
    return Row(
      children: <Widget>[
        Icon(icon, size: 10, color: color),
        const SizedBox(width: 4),
        Expanded(
          child: Text(
            label,
            style: NoboType.micro.copyWith(
              color: color,
              fontSize: 8.5,
              letterSpacing: 0.9,
            ),
          ),
        ),
      ],
    );
  }
}

/// A bordered multi-line editor seeded from the model.
///
/// The controller is created once, from [initial], and never re-read from the
/// model — the model is the thing this widget writes to, so seeding it again on
/// every rebuild would fight the caret.
class _EditableArea extends StatefulWidget {
  const _EditableArea({
    required this.initial,
    required this.onChanged,
    this.minLines = 2,
    this.italic = false,
  });

  final String initial;
  final ValueChanged<String> onChanged;
  final int minLines;
  final bool italic;

  @override
  State<_EditableArea> createState() => _EditableAreaState();
}

class _EditableAreaState extends State<_EditableArea> {
  late final TextEditingController _controller = TextEditingController(
    text: widget.initial,
  );

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return DecoratedBox(
      decoration: BoxDecoration(
        color: c.surfaceSunken,
        borderRadius: NoboRadius.rMd,
        border: Border.all(color: c.border),
      ),
      child: Padding(
        padding: const EdgeInsets.symmetric(
          horizontal: NoboSpace.md,
          vertical: NoboSpace.sm,
        ),
        child: TextField(
          controller: _controller,
          minLines: widget.minLines,
          maxLines: widget.minLines + 4,
          onChanged: widget.onChanged,
          style: NoboType.caption.copyWith(
            color: c.ink,
            fontSize: 12.5,
            height: 1.45,
            fontStyle: widget.italic ? FontStyle.italic : FontStyle.normal,
          ),
          cursorColor: c.primary,
          decoration: const InputDecoration(
            isDense: true,
            filled: false,
            border: InputBorder.none,
            enabledBorder: InputBorder.none,
            focusedBorder: InputBorder.none,
            contentPadding: EdgeInsets.zero,
          ),
        ),
      ),
    );
  }
}

class _ReferenceThumbChip extends StatelessWidget {
  const _ReferenceThumbChip({
    required this.url,
    required this.index,
    required this.onRemove,
  });

  final String url;
  final int index;
  final VoidCallback onRemove;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return SizedBox(
      width: 52,
      height: 52,
      child: Stack(
        children: <Widget>[
          Positioned.fill(
            child: ClipRRect(
              borderRadius: NoboRadius.rMd,
              child: NoboMediaTile(
                source: url,
                radius: 0,
                aspectRatio: 1,
                onTap: () => unawaited(
                  showImagePreviewModal(context: context, url: url),
                ),
              ),
            ),
          ),
          Positioned(
            left: 0,
            right: 0,
            bottom: 0,
            child: IgnorePointer(
              child: ColoredBox(
                color: Colors.black.withValues(alpha: 0.45),
                child: Text(
                  'IMG ${index + 1}',
                  textAlign: TextAlign.center,
                  style: NoboType.micro.copyWith(
                    color: Colors.white,
                    fontSize: 7.5,
                    letterSpacing: 0.4,
                  ),
                ),
              ),
            ),
          ),
          Positioned(
            top: 0,
            right: 0,
            child: Semantics(
              button: true,
              label: 'Delete image',
              child: GestureDetector(
                onTap: onRemove,
                child: Container(
                  margin: const EdgeInsets.all(2),
                  width: 16,
                  height: 16,
                  decoration: BoxDecoration(
                    color: c.danger,
                    shape: BoxShape.circle,
                  ),
                  child: const Icon(
                    Icons.close_rounded,
                    size: 10,
                    color: Colors.white,
                  ),
                ),
              ),
            ),
          ),
        ],
      ),
    );
  }
}

class _AddReferenceButton extends ConsumerStatefulWidget {
  const _AddReferenceButton({required this.message});

  final CreativeMessage message;

  @override
  ConsumerState<_AddReferenceButton> createState() =>
      _AddReferenceButtonState();
}

class _AddReferenceButtonState extends ConsumerState<_AddReferenceButton> {
  bool _uploading = false;

  Future<void> _add() async {
    if (_uploading) return;
    setState(() => _uploading = true);
    try {
      final List<PickedCreationPhoto> picked = await pickCreationPhotos();
      if (picked.isEmpty || !mounted) return;
      final String url = await ref
          .read(workspaceRepositoryProvider)
          .uploadAsset(
            bytes: picked.first.bytes,
            fileName:
                'ref-addition-${DateTime.now().millisecondsSinceEpoch}.jpg',
            contentType: picked.first.mime,
            folder: 'references',
          );
      if (!mounted) return;
      widget.message.refImages = <String>[...widget.message.refImages, url];
      ref.read(creationProvider.notifier).markScriptEdited();
      creationSnack(context, 'Reference image added! 📸');
    } catch (_) {
      if (!mounted) return;
      creationSnack(context, 'That reference could not be uploaded.');
    } finally {
      if (mounted) setState(() => _uploading = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Semantics(
      button: true,
      label: 'Add reference image',
      child: GestureDetector(
        onTap: () => unawaited(_add()),
        child: Container(
          width: 52,
          height: 52,
          decoration: BoxDecoration(
            borderRadius: NoboRadius.rMd,
            border: Border.all(color: c.borderStrong, width: 2),
          ),
          child: Column(
            mainAxisAlignment: MainAxisAlignment.center,
            children: <Widget>[
              Icon(
                _uploading ? Icons.hourglass_top_rounded : Icons.add_rounded,
                size: 15,
                color: c.inkTertiary,
              ),
              Text(
                'ADD',
                style: NoboType.micro.copyWith(
                  color: c.inkTertiary,
                  fontSize: 7.5,
                  letterSpacing: 0.4,
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// Accent + persona + a sample clip, at the Grok script gate.
class _VoicePicker extends ConsumerWidget {
  const _VoicePicker({required this.state});

  final CreationState state;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final NoboColors c = context.nobo;
    final CreationController controller = ref.read(creationProvider.notifier);
    final CreationVoice? voice = _voiceById(state.voiceId);
    final String? sample = voice == null
        ? null
        : creationVoiceSampleUrl(voice, state.accent);

    return DecoratedBox(
      decoration: BoxDecoration(
        color: c.accentWash,
        borderRadius: NoboRadius.rXl,
        border: Border.all(color: c.accent.withValues(alpha: 0.25)),
      ),
      child: Padding(
        padding: const EdgeInsets.all(NoboSpace.md),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Row(
              children: <Widget>[
                Icon(Icons.mic_none_rounded, size: 14, color: c.accent),
                const SizedBox(width: NoboSpace.xs),
                Expanded(
                  child: Text(
                    'CHOOSE '
                    '${state.presenter == PresenterMode.avatar ? 'AVATAR ' : ''}'
                    'VOICE & ACCENT',
                    style: NoboType.micro.copyWith(
                      color: c.accent,
                      fontSize: 9,
                      letterSpacing: 0.9,
                    ),
                  ),
                ),
              ],
            ),
            const SizedBox(height: NoboSpace.sm),
            NoboSegmented<VoiceAccent>(
              segments: const <({VoiceAccent value, String label})>[
                (value: VoiceAccent.indian, label: '🇮🇳 Indian'),
                (value: VoiceAccent.american, label: '🇺🇸 American'),
              ],
              selected: state.accent,
              onChanged: controller.setAccent,
            ),
            const SizedBox(height: NoboSpace.sm),
            SearchableSelect<String>(
              hint: 'Choose a voice',
              value: state.voiceId,
              options: <SelectOption<String>>[
                for (final CreationVoice option in kCreationVoices)
                  SelectOption<String>(
                    value: option.id,
                    label: option.id,
                    subtitle: option.descriptor(state.accent),
                  ),
              ],
              onChanged: (String? id) {
                if (id != null) controller.setVoice(id);
              },
            ),
            if (sample != null) ...<Widget>[
              const SizedBox(height: NoboSpace.sm),
              CreationAudioTile(
                label:
                    'PREVIEW VOICE SAMPLE (${state.voiceId.toUpperCase()} · '
                    '${state.accent.label.toUpperCase()})',
                url: sample,
              ),
            ],
            if (state.presenter == PresenterMode.avatar) ...<Widget>[
              const SizedBox(height: NoboSpace.sm),
              Text(
                'Your avatar will speak with this voice, and the voiceover '
                'continues seamlessly across every B-roll with no silent gaps.',
                style: NoboType.caption.copyWith(
                  color: c.accent,
                  fontSize: 11,
                  height: 1.4,
                ),
              ),
            ],
          ],
        ),
      ),
    );
  }
}

CreationVoice? _voiceById(String id) {
  for (final CreationVoice voice in kCreationVoices) {
    if (voice.id == id) return voice;
  }
  return null;
}

/// "Ready to generate — review": everything about to be paid for, in one place.
class _PreflightCard extends StatelessWidget {
  const _PreflightCard({required this.message, required this.state});

  final CreativeMessage message;
  final CreationState state;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final CreativeScript script = message.script!;
    final int referenceCount = message.refImages.length;

    return DecoratedBox(
      decoration: BoxDecoration(
        color: c.positiveWash,
        borderRadius: NoboRadius.rXl,
        border: Border.all(color: c.positive.withValues(alpha: 0.3)),
      ),
      child: Padding(
        padding: const EdgeInsets.all(NoboSpace.md),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Row(
              children: <Widget>[
                Icon(Icons.check_circle_outline, size: 13, color: c.positive),
                const SizedBox(width: NoboSpace.xs),
                Expanded(
                  child: Text(
                    'READY TO GENERATE — REVIEW',
                    style: NoboType.micro.copyWith(
                      color: c.positive,
                      fontSize: 9,
                      letterSpacing: 0.9,
                    ),
                  ),
                ),
                const NoboPill(
                  label: 'Grok Imagine 1.5',
                  tone: NoboPillTone.positive,
                  dense: true,
                ),
              ],
            ),
            const SizedBox(height: NoboSpace.sm),
            _PreflightRow(
              label: 'Script',
              value: script.dialogue.isNotEmpty
                  ? script.dialogue
                  : (script.concept?.description ?? '—'),
            ),
            _PreflightRow(
              label: 'Voice',
              value:
                  '${state.voiceId} · '
                  '${state.accent == VoiceAccent.indian ? 'Indian accent' : 'American accent'}'
                  ' · ${creationLanguageLabel(state.language)}'
                  '${state.presenter == PresenterMode.avatar ? ' · avatar speaks it' : ' · voiceover'}',
            ),
            _PreflightRow(
              label: 'Dimensions',
              value: '${state.ratio} vertical · ${state.duration}s · 720p',
            ),
            _PreflightRow(
              label: 'Reference',
              value: referenceCount > 0
                  ? '$referenceCount image${referenceCount == 1 ? '' : 's'}'
                        '${state.productId != null ? ' · product selected' : ''}'
                  : 'none — generated from the script',
            ),
            _PreflightRow(
              label: 'Cost',
              value:
                  '≈ ${estimateGrokVideoCredits(state.duration)} credits '
                  '(charged on delivery)',
              strong: true,
            ),
          ],
        ),
      ),
    );
  }
}

class _PreflightRow extends StatelessWidget {
  const _PreflightRow({
    required this.label,
    required this.value,
    this.strong = false,
  });

  final String label;
  final String value;
  final bool strong;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Padding(
      padding: const EdgeInsets.only(bottom: 6),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          SizedBox(
            width: 78,
            child: Text(
              label.toUpperCase(),
              style: NoboType.micro.copyWith(
                color: c.positive,
                fontSize: 8.5,
                letterSpacing: 0.8,
              ),
            ),
          ),
          Expanded(
            child: Text(
              value,
              maxLines: strong ? 2 : 4,
              overflow: TextOverflow.ellipsis,
              style: NoboType.caption.copyWith(
                color: c.ink,
                fontSize: 11.5,
                height: 1.4,
                fontWeight: strong ? FontWeight.w700 : FontWeight.w400,
              ),
            ),
          ),
        ],
      ),
    );
  }
}

/// The four launch/tweak actions the web renders on the newest message.
class _ActionRow extends ConsumerWidget {
  const _ActionRow({required this.message, required this.state});

  final CreativeMessage message;
  final CreationState state;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final CreationController controller = ref.read(creationProvider.notifier);
    final bool busy = state.thinking;

    final Widget primary;
    if (message.grokStep == GrokStep.scriptReview) {
      primary = NoboButton(
        label: 'Approve Script & Generate Voiceover 🎙️',
        icon: Icons.mic_none_rounded,
        expand: true,
        loading: busy,
        onPressed: busy
            ? null
            : () => unawaited(controller.generateVoiceover(message.id)),
      );
    } else if (message.grokStep == GrokStep.ttsReview) {
      primary = NoboButton(
        label:
            'Approve Voiceover & Generate Grok '
            '${state.presenter == PresenterMode.avatar ? 'Avatar ' : ''}Video 🎬',
        icon: Icons.auto_awesome,
        expand: true,
        loading: busy,
        onPressed: busy
            ? null
            : () => unawaited(controller.approveGrokVideo(message.id)),
      );
    } else if (message.prompts != null) {
      primary = NoboButton(
        label: 'Confirm & Launch Video Task 🚀',
        icon: Icons.auto_awesome,
        expand: true,
        loading: busy,
        onPressed: busy
            ? null
            : () => unawaited(controller.approveSeedance(message.id)),
      );
    } else {
      primary = NoboButton(
        label: 'Review Final Prompts 👁️',
        icon: Icons.auto_awesome,
        expand: true,
        loading: busy,
        onPressed: busy
            ? null
            : () => unawaited(controller.reviewPrompts(message.id)),
      );
    }

    return Column(
      children: <Widget>[
        if (message.grokStep == GrokStep.ttsReview) ...<Widget>[
          NoboButton(
            label: '✏️ Tweak Script',
            variant: NoboButtonVariant.tonal,
            expand: true,
            size: NoboButtonSize.small,
            onPressed: busy ? null : () => controller.tweakScript(message.id),
          ),
          const SizedBox(height: NoboSpace.sm),
        ],
        primary,
        const SizedBox(height: NoboSpace.sm),
        NoboButton(
          label: 'Generate Again 🔄',
          icon: Icons.refresh_rounded,
          variant: NoboButtonVariant.ghost,
          size: NoboButtonSize.small,
          expand: true,
          onPressed: busy
              ? null
              : () => unawaited(controller.generateVariation(message.id)),
        ),
      ],
    );
  }
}

class _ThinkingBubble extends StatelessWidget {
  const _ThinkingBubble({required this.step});

  final String step;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Row(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Container(
          width: 30,
          height: 30,
          decoration: BoxDecoration(
            color: c.primaryWash,
            shape: BoxShape.circle,
            border: Border.all(color: c.primary.withValues(alpha: 0.25)),
          ),
          child: Icon(Icons.hourglass_top_rounded, size: 15, color: c.primary),
        ),
        const SizedBox(width: NoboSpace.sm),
        Expanded(
          child: NoboCard(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Row(
                  children: <Widget>[
                    Icon(Icons.auto_awesome, size: 13, color: c.primary),
                    const SizedBox(width: NoboSpace.xs),
                    Text(
                      'AI is crafting…',
                      style: NoboType.label.copyWith(
                        color: c.ink,
                        fontWeight: FontWeight.w700,
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: NoboSpace.xs),
                Text(
                  step.isEmpty ? 'Working…' : step,
                  style: NoboType.caption.copyWith(
                    color: c.primary,
                    fontWeight: FontWeight.w500,
                    height: 1.4,
                  ),
                ),
                const SizedBox(height: NoboSpace.sm),
                Text(
                  'You can lock your phone. We’ll notify you when it’s done.',
                  style: NoboType.caption.copyWith(
                    color: c.inkTertiary,
                    fontSize: 10.5,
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
