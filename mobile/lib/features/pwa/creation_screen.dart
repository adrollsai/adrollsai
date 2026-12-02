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
import '../../core/ui/surfaces.dart';
import '../../data/workspace_source.dart';
import '../creation/creation_controller.dart';
import '../creation/creation_providers.dart';
import '../creation/creation_widgets.dart';
import '../creation/creative_chat_sheet.dart';

/// Creation — the creative production pipeline.
///
/// Port of `app/dashboard/creation/page.tsx`, in the web app's order:
///
///  1. the header card — "AI Creator" with the Batch Mode / 5-Minute Delivery
///     Plan / Branding Active pills, then the render configuration (Image|Video,
///     aspect ratio or duration, language, product, presenter);
///  2. the reference strip (video) or the design-source card (image);
///  3. the workspace panel, which offers the transcript when there is one;
///  4. the composer;
///  5. the chat workspace, over the top, carrying the pipeline itself:
///     concepts → script → voiceover → pre-flight review → render.
///
/// `flutter analyze` runs clean on this file; the state machine lives in
/// `lib/features/creation/creation_controller.dart` and every stage is a separate
/// gate so nothing billable happens without an explicit tap.
class CreationScreen extends ConsumerStatefulWidget {
  const CreationScreen({super.key});

  @override
  ConsumerState<CreationScreen> createState() => _CreationScreenState();
}

class _CreationScreenState extends ConsumerState<CreationScreen> {
  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final CreationState state = ref.watch(creationProvider);
    final CreationController controller = ref.read(creationProvider.notifier);
    final AsyncValue<List<ProjectSeed>> projects = ref.watch(projectsProvider);

    return Stack(
      children: <Widget>[
        Column(
          children: <Widget>[
            Expanded(
              child: RefreshIndicator(
                onRefresh: () async {
                  ref
                    ..invalidate(projectsProvider)
                    ..invalidate(assetsProvider)
                    ..invalidate(creationReferencesProvider)
                    ..invalidate(presenterAssetsProvider);
                  await ref.read(projectsProvider.future);
                },
                child: ListView(
                  padding: EdgeInsets.zero,
                  children: <Widget>[
                    CreationHeaderCard(state: state, projects: projects),
                    if (state.videoReady)
                      Padding(
                        padding: const EdgeInsets.fromLTRB(
                          NoboSpace.gutter,
                          NoboSpace.md,
                          NoboSpace.gutter,
                          0,
                        ),
                        child: _VideoReadyBanner(
                          onOpenAssets: () {
                            controller.dismissVideoReady();
                            context.go(Routes.assets);
                          },
                          onDismiss: controller.dismissVideoReady,
                        ),
                      ),
                    if (projects.hasError && !projects.isLoading)
                      Padding(
                        padding: const EdgeInsets.fromLTRB(
                          NoboSpace.gutter,
                          NoboSpace.md,
                          NoboSpace.gutter,
                          0,
                        ),
                        child: NoboInlineError(
                          message:
                              'Your catalogue could not be refreshed. Product '
                              'selection and product photos will be missing '
                              'until it loads.',
                          onDismiss: () => ref.invalidate(projectsProvider),
                        ),
                      ),
                    CreationEmptyWorkspace(
                      messageCount: state.messages.length,
                      onOpenChat: controller.openChat,
                    ),
                    const SizedBox(height: NoboSpace.giant),
                  ],
                ),
              ),
            ),
            const CreationComposer(),
          ],
        ),
        // The chat workspace is a mode, not a page: closing it keeps the
        // transcript and the configuration, exactly as the web overlay does.
        if (state.chatOpen)
          Positioned.fill(
            child: ColoredBox(
              color: c.canvas,
              child: const CreationChatWorkspace(),
            ),
          ),
      ],
    );
  }
}

/// Shown when `/api/video/sync` reports a finished render.
class _VideoReadyBanner extends StatelessWidget {
  const _VideoReadyBanner({
    required this.onOpenAssets,
    required this.onDismiss,
  });

  final VoidCallback onOpenAssets;
  final VoidCallback onDismiss;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return NoboCard(
      color: c.positiveWash,
      border: false,
      child: Row(
        children: <Widget>[
          Icon(Icons.movie_outlined, size: 18, color: c.positive),
          const SizedBox(width: NoboSpace.sm),
          Expanded(
            child: Text(
              '🎬 AI Video is ready in your Assets!',
              style: NoboType.label.copyWith(
                color: c.positive,
                fontWeight: FontWeight.w700,
              ),
            ),
          ),
          NoboButton(
            label: 'Open Assets',
            size: NoboButtonSize.small,
            variant: NoboButtonVariant.tonal,
            onPressed: onOpenAssets,
          ),
          const SizedBox(width: NoboSpace.xs),
          NoboIconButton(
            icon: Icons.close_rounded,
            size: 32,
            tooltip: 'Dismiss',
            onPressed: onDismiss,
          ),
        ],
      ),
    );
  }
}
