import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:video_player/video_player.dart';

import '../../core/design/nobo_colors.dart';
import '../../core/design/nobo_metrics.dart';
import '../../core/design/nobo_type.dart';
import '../../core/providers.dart';
import '../../core/ui/controls.dart';
import '../../core/ui/feedback.dart';
import '../../core/ui/media.dart';
import '../../core/ui/surfaces.dart';
import '../../data/workspace_source.dart';
import '../shared/selects.dart';
import 'batch_flow_sheet.dart';
import 'creation_controller.dart';
import 'creation_models.dart';
import 'creation_modals.dart';
import 'creation_providers.dart';

/// The Creation screen's own sections, in the web app's order.
///
/// `app/dashboard/creation/page.tsx` is one 3,900-line component: a header card
/// holding the render configuration, a reference strip, an empty "workspace"
/// panel, and a composer. Each of those is a widget here so the screen file stays
/// a layout and this file stays the pixel work.

/// Small helper so every section reports the same way the web app's toasts do.
void creationSnack(BuildContext context, String message) {
  final ScaffoldMessengerState? messenger = ScaffoldMessenger.maybeOf(context);
  if (messenger == null) return;
  messenger
    ..hideCurrentSnackBar()
    ..showSnackBar(SnackBar(content: Text(message)));
}

/// The web app's coloured status pill (Batch Mode / Branding Active / …).
class CreationStatusPill extends StatelessWidget {
  const CreationStatusPill({
    required this.label,
    required this.background,
    required this.foreground,
    this.icon,
    this.dot = false,
    this.onTap,
    super.key,
  });

  final String label;
  final Color background;
  final Color foreground;
  final IconData? icon;
  final bool dot;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    final Widget pill = DecoratedBox(
      decoration: BoxDecoration(
        color: background,
        borderRadius: NoboRadius.rPill,
      ),
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            if (dot)
              Container(
                width: 5,
                height: 5,
                margin: const EdgeInsets.only(right: 5),
                decoration: BoxDecoration(
                  color: foreground,
                  shape: BoxShape.circle,
                ),
              )
            else if (icon != null) ...<Widget>[
              Icon(icon, size: 11, color: foreground),
              const SizedBox(width: 4),
            ],
            Text(
              label.toUpperCase(),
              style: NoboType.micro.copyWith(
                color: foreground,
                fontSize: 9,
                letterSpacing: 0.7,
                fontWeight: FontWeight.w700,
              ),
            ),
          ],
        ),
      ),
    );

    if (onTap == null) return pill;
    return Semantics(
      button: true,
      label: label,
      child: GestureDetector(
        onTap: onTap,
        behavior: HitTestBehavior.opaque,
        child: pill,
      ),
    );
  }
}

/// The header card: title, the three status pills, and the render configuration.
class CreationHeaderCard extends ConsumerWidget {
  const CreationHeaderCard({
    required this.state,
    required this.projects,
    super.key,
  });

  final CreationState state;
  final AsyncValue<List<ProjectSeed>> projects;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final NoboColors c = context.nobo;
    final CreationController controller = ref.read(creationProvider.notifier);
    final bool brandReady =
        (ref.watch(accountProvider).value?.logoUrl ?? '').isNotEmpty &&
        (ref.watch(accountProvider).value?.contactNumber ?? '').isNotEmpty;

    return DecoratedBox(
      decoration: BoxDecoration(
        color: c.surface,
        border: Border(bottom: BorderSide(color: c.border)),
        borderRadius: const BorderRadius.vertical(
          bottom: Radius.circular(NoboRadius.xxl),
        ),
      ),
      child: Padding(
        padding: const EdgeInsets.fromLTRB(
          NoboSpace.gutter,
          NoboSpace.md,
          NoboSpace.gutter,
          NoboSpace.base,
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            // Title + the pills the web keeps on the same row (it wraps them).
            Row(
              children: <Widget>[
                Icon(Icons.auto_awesome, size: 20, color: c.primary),
                const SizedBox(width: NoboSpace.sm),
                Expanded(
                  child: Text(
                    'AI Creator',
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: NoboType.headline.copyWith(
                      color: c.ink,
                      fontSize: 20,
                      fontWeight: FontWeight.w700,
                      letterSpacing: -0.4,
                    ),
                  ),
                ),
                NoboIconButton(
                  icon: Icons.refresh_rounded,
                  tooltip: 'Refresh Catalog',
                  onPressed: () {
                    ref
                      ..invalidate(projectsProvider)
                      ..invalidate(assetsProvider)
                      ..invalidate(creationReferencesProvider)
                      ..invalidate(presenterAssetsProvider);
                    creationSnack(context, 'Catalog refreshed.');
                  },
                ),
              ],
            ),
            const SizedBox(height: NoboSpace.sm),
            Wrap(
              spacing: 6,
              runSpacing: 6,
              children: <Widget>[
                CreationStatusPill(
                  label: 'Batch Mode',
                  background: c.primary,
                  foreground: c.onPrimary,
                  icon: Icons.bolt_rounded,
                  onTap: () => unawaited(showBatchFlowSheet(context: context)),
                ),
                CreationStatusPill(
                  label: '5-Min Delivery Plan',
                  background: c.accentWash,
                  foreground: c.accent,
                  icon: Icons.schedule_rounded,
                  onTap: () => creationSnack(
                    context,
                    'The 5-Minute Delivery Plan is a separate web dashboard '
                    'page, and this build has no native route for it yet.',
                  ),
                ),
                CreationStatusPill(
                  label: brandReady ? 'Branding Active' : 'Profile Incomplete',
                  background: brandReady ? c.positiveWash : c.cautionWash,
                  foreground: brandReady ? c.positive : c.caution,
                  dot: true,
                ),
              ],
            ),
            const SizedBox(height: NoboSpace.base),

            // Image | Video
            NoboSegmented<CreationMode>(
              segments: const <({CreationMode value, String label})>[
                (value: CreationMode.image, label: 'Image'),
                (value: CreationMode.video, label: 'Video'),
              ],
              selected: state.mode,
              onChanged: controller.setMode,
            ),
            const SizedBox(height: NoboSpace.sm),

            // Aspect ratio (image) or duration (video) — the web swaps the same
            // slot, so this does too.
            if (state.mode == CreationMode.image)
              NoboSegmented<String>(
                segments: <({String value, String label})>[
                  for (final CreationAspectRatio ratio in kCreationAspectRatios)
                    (value: ratio.value, label: ratio.value),
                ],
                selected: state.ratio,
                onChanged: controller.setRatio,
              )
            else
              _DurationRow(
                selected: state.duration,
                onChanged: controller.setDuration,
              ),

            // Language — video only, as on the web.
            if (state.mode == CreationMode.video) ...<Widget>[
              const SizedBox(height: NoboSpace.sm),
              SearchableSelect<String>(
                label: 'Language',
                hint: 'Choose the language',
                value: state.language,
                options: <SelectOption<String>>[
                  for (final CreationLanguage language in kCreationLanguages)
                    SelectOption<String>(
                      value: language.code,
                      label: '${language.flag} ${language.label}',
                    ),
                ],
                onChanged: (String? code) {
                  if (code != null) controller.setLanguage(code);
                },
              ),
            ],

            const SizedBox(height: NoboSpace.sm),
            _ProductField(
              projects: projects,
              selectedId: state.productId,
              onChanged: controller.setProduct,
            ),

            // Presenter settings panel — video only.
            if (state.mode == CreationMode.video) ...<Widget>[
              const SizedBox(height: NoboSpace.md),
              _PresenterPanel(state: state),
            ],

            // Row 2: the reference strip (video) or the design source (image).
            const SizedBox(height: NoboSpace.md),
            if (state.mode == CreationMode.video)
              CreationVideoReferenceRow(state: state)
            else
              CreationDesignSourceCard(state: state),
          ],
        ),
      ),
    );
  }
}

/// The web's duration pill row: 15s · 30s · 45s · 1m · 1.5m · 2m.
///
/// Six segments do not fit a 360 dp phone at a readable size, so the row scrolls
/// rather than shrinking the labels below legibility.
class _DurationRow extends StatelessWidget {
  const _DurationRow({required this.selected, required this.onChanged});

  final int selected;
  final ValueChanged<int> onChanged;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return SizedBox(
      height: 44,
      child: DecoratedBox(
        decoration: BoxDecoration(
          color: c.surfaceSunken,
          borderRadius: NoboRadius.rPill,
        ),
        child: ListView(
          scrollDirection: Axis.horizontal,
          padding: const EdgeInsets.all(3),
          children: <Widget>[
            for (final int seconds in kCreationDurations)
              Padding(
                padding: const EdgeInsets.symmetric(horizontal: 1),
                child: _DurationChip(
                  label: creationDurationLabel(seconds),
                  active: seconds == selected,
                  onTap: () => onChanged(seconds),
                ),
              ),
          ],
        ),
      ),
    );
  }
}

class _DurationChip extends StatelessWidget {
  const _DurationChip({
    required this.label,
    required this.active,
    required this.onTap,
  });

  final String label;
  final bool active;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Semantics(
      button: true,
      selected: active,
      label: label,
      child: GestureDetector(
        onTap: onTap,
        behavior: HitTestBehavior.opaque,
        child: AnimatedContainer(
          duration: NoboMotion.fast,
          curve: NoboMotion.standard,
          padding: const EdgeInsets.symmetric(horizontal: 14),
          alignment: Alignment.center,
          decoration: BoxDecoration(
            color: active ? c.surface : Colors.transparent,
            borderRadius: NoboRadius.rPill,
            boxShadow: active ? NoboElevation.low : null,
          ),
          child: Text(
            label,
            style: NoboType.label.copyWith(
              fontSize: 12,
              color: active ? c.ink : c.inkSecondary,
              fontWeight: active ? FontWeight.w700 : FontWeight.w500,
            ),
          ),
        ),
      ),
    );
  }
}

/// "-- Attach Product --": the catalogue product this job is about.
///
/// Reads `projectsProvider` rather than `catalogueItemsProvider` because the
/// web page passes its `properties` rows and uses the same id as `propertyId` on
/// every video route — the catalogue endpoint's ids are a different space.
class _ProductField extends ConsumerWidget {
  const _ProductField({
    required this.projects,
    required this.selectedId,
    required this.onChanged,
  });

  final AsyncValue<List<ProjectSeed>> projects;
  final String? selectedId;
  final ValueChanged<String?> onChanged;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final List<ProjectSeed> rows = projects.value ?? const <ProjectSeed>[];

    if (projects.hasError) {
      return WebSectionError(
        error: projects.error!,
        title: 'Your products could not be loaded',
        onRetry: () => ref.invalidate(projectsProvider),
      );
    }

    return SearchableSelect<String>(
      label: 'Product',
      hint: projects.isLoading
          ? 'Loading your products…'
          : (rows.isEmpty
                ? 'No products yet — add one in Catalogue'
                : '-- Attach Product --'),
      value: selectedId,
      enabled: !projects.isLoading && rows.isNotEmpty,
      options: <SelectOption<String>>[
        for (final ProjectSeed project in rows)
          SelectOption<String>(
            value: project.id,
            label: project.title,
            subtitle: project.address ?? project.price,
          ),
      ],
      onChanged: onChanged,
    );
  }
}

/// The web's "Presenter Character" strip: what will speak, and the way in.
class _PresenterPanel extends ConsumerWidget {
  const _PresenterPanel({required this.state});

  final CreationState state;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final NoboColors c = context.nobo;
    final PresenterAssets assets =
        ref.watch(presenterAssetsProvider).value ?? PresenterAssets.empty;
    final String? thumb = switch (state.presenter) {
      PresenterMode.video => assets.characterUrl,
      PresenterMode.avatar => assets.avatarUrl,
      PresenterMode.none => null,
    };

    return NoboCard(
      padding: const EdgeInsets.symmetric(
        horizontal: NoboSpace.md,
        vertical: NoboSpace.md,
      ),
      child: Row(
        children: <Widget>[
          Container(
            width: 34,
            height: 34,
            decoration: BoxDecoration(
              color: c.accentWash,
              borderRadius: NoboRadius.rMd,
            ),
            child: Icon(
              Icons.person_outline_rounded,
              size: 17,
              color: c.accent,
            ),
          ),
          const SizedBox(width: NoboSpace.md),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              mainAxisSize: MainAxisSize.min,
              children: <Widget>[
                Text(
                  'PRESENTER CHARACTER',
                  style: NoboType.micro.copyWith(
                    color: c.inkTertiary,
                    fontSize: 9,
                    letterSpacing: 0.9,
                  ),
                ),
                const SizedBox(height: 3),
                Text(
                  state.presenter.summary,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: NoboType.label.copyWith(
                    color: c.ink,
                    fontSize: 12.5,
                    fontWeight: FontWeight.w700,
                  ),
                ),
              ],
            ),
          ),
          if (thumb != null) ...<Widget>[
            ClipOval(
              child: SizedBox(
                width: 30,
                height: 30,
                child: NoboMediaTile(
                  source: thumb,
                  aspectRatio: 1,
                  radius: 0,
                  isVideo:
                      state.presenter == PresenterMode.video &&
                      _looksLikeVideo(thumb),
                ),
              ),
            ),
            const SizedBox(width: NoboSpace.sm),
          ],
          NoboButton(
            label: 'Configure',
            size: NoboButtonSize.small,
            variant: NoboButtonVariant.tonal,
            onPressed: () => unawaited(showPresenterConfigSheet(context)),
          ),
        ],
      ),
    );
  }
}

bool _looksLikeVideo(String url) {
  final String lower = url.toLowerCase();
  return lower.contains('.mp4') ||
      lower.contains('.webm') ||
      lower.contains('video');
}

/// Video mode's reference strip: the product's catalog photos (toggleable), the
/// owner's own picked references, an upload slot, and the library.
class CreationVideoReferenceRow extends ConsumerWidget {
  const CreationVideoReferenceRow({required this.state, super.key});

  final CreationState state;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final NoboColors c = context.nobo;
    final CreationController controller = ref.read(creationProvider.notifier);
    final List<ProjectSeed> projects =
        ref.watch(projectsProvider).value ?? const <ProjectSeed>[];

    String? cover;
    for (final ProjectSeed project in projects) {
      if (project.id == state.productId) cover = project.cover;
    }
    final bool hasCover =
        cover != null && cover.isNotEmpty && !cover.contains('placehold');

    return SizedBox(
      height: 74,
      child: ListView(
        scrollDirection: Axis.horizontal,
        padding: EdgeInsets.zero,
        children: <Widget>[
          if (hasCover)
            Padding(
              padding: const EdgeInsets.only(right: NoboSpace.sm),
              child: _ReferenceTile(
                url: cover,
                label: 'Catalog 1',
                selected: !state.deselectedCatalog.contains(cover),
                accent: c.primary,
                onTap: () => controller.toggleCatalogImage(cover!),
              ),
            ),
          for (int i = 0; i < state.localRefs.length; i++)
            Padding(
              padding: const EdgeInsets.only(right: NoboSpace.sm),
              child: _ReferenceTile(
                url: state.localRefs[i],
                label: 'Selected ${i + 1}',
                selected: true,
                accent: c.accent,
                onTap: () => controller.removeLocalRef(state.localRefs[i]),
                onRemove: () => controller.removeLocalRef(state.localRefs[i]),
              ),
            ),
          _ReferenceAction(
            icon: Icons.upload_rounded,
            label: state.localRefs.length >= 2 ? 'Max Limit' : 'Upload Ref',
            enabled: state.localRefs.length < 2,
            tint: c.primary,
            onTap: () => unawaited(_uploadLocalReference(context, ref)),
          ),
          const SizedBox(width: NoboSpace.sm),
          _ReferenceAction(
            icon: Icons.image_outlined,
            label: 'Library',
            enabled: true,
            tint: c.accent,
            onTap: () => unawaited(showStyleGallerySheet(context)),
          ),
        ],
      ),
    );
  }

  Future<void> _uploadLocalReference(
    BuildContext context,
    WidgetRef ref,
  ) async {
    final CreationController controller = ref.read(creationProvider.notifier);
    try {
      final List<PickedCreationPhoto> picked = await pickCreationPhotos();
      if (picked.isEmpty || !context.mounted) return;
      final String url = await ref
          .read(workspaceRepositoryProvider)
          .uploadAsset(
            bytes: picked.first.bytes,
            fileName:
                'ref-addition-${DateTime.now().millisecondsSinceEpoch}.jpg',
            contentType: picked.first.mime,
            folder: 'references',
          );
      if (!context.mounted) return;
      controller.addLocalRef(url);
      creationSnack(context, 'Reference image added! 📸');
    } catch (e) {
      if (!context.mounted) return;
      creationSnack(
        context,
        'That reference could not be uploaded. ${_reason(e)}',
      );
    }
  }
}

String _reason(Object error) {
  final String raw = error.toString();
  final int colon = raw.indexOf(':');
  return colon < 0 ? raw : raw.substring(colon + 1).trim();
}

/// Image mode's "Design Source" card: which reference this creative will use,
/// or that it will be composed from the brand kit.
class CreationDesignSourceCard extends ConsumerWidget {
  const CreationDesignSourceCard({required this.state, super.key});

  final CreationState state;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final NoboColors c = context.nobo;
    final CreationController controller = ref.read(creationProvider.notifier);
    final String? url = state.activeReferenceUrl;
    final int count = ref.watch(creationReferencesProvider).value?.length ?? 0;

    return NoboCard(
      padding: const EdgeInsets.symmetric(
        horizontal: NoboSpace.md,
        vertical: NoboSpace.md,
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              if (url != null)
                ClipRRect(
                  borderRadius: NoboRadius.rMd,
                  child: SizedBox(
                    width: 44,
                    height: 44,
                    child: NoboMediaTile(
                      source: url,
                      radius: 0,
                      aspectRatio: 1,
                    ),
                  ),
                )
              else
                Container(
                  width: 44,
                  height: 44,
                  decoration: BoxDecoration(
                    color: c.primaryWash,
                    borderRadius: NoboRadius.rMd,
                    border: Border.all(color: c.border),
                  ),
                  child: Icon(
                    Icons.dashboard_customize_outlined,
                    size: 20,
                    color: c.primary,
                  ),
                ),
              const SizedBox(width: NoboSpace.md),
              Expanded(
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Row(
                      children: <Widget>[
                        NoboPill(
                          label: url != null ? 'Your Reference' : 'Brand Kit',
                          tone: url != null
                              ? NoboPillTone.accent
                              : NoboPillTone.neutral,
                          dense: true,
                        ),
                        const SizedBox(width: 6),
                        // Flexible: at 1.3x type this label alone exceeded the
                        // space left by the pill on a 375 dp phone.
                        Flexible(
                          child: Text(
                            'Design Source',
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: NoboType.caption.copyWith(
                              color: c.inkTertiary,
                              fontSize: 10,
                            ),
                          ),
                        ),
                      ],
                    ),
                    const SizedBox(height: 4),
                    Text(
                      url != null
                          ? (state.referenceId != null
                                ? 'Saved from your Reference Library'
                                : 'Your uploaded reference')
                          : 'Composed by AI from your brand kit and product data',
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                      style: NoboType.label.copyWith(
                        color: c.ink,
                        fontSize: 12,
                        fontWeight: FontWeight.w700,
                      ),
                    ),
                  ],
                ),
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.md),
          Row(
            children: <Widget>[
              if (url != null) ...<Widget>[
                Expanded(
                  child: NoboButton(
                    label: 'Reset to Auto',
                    icon: Icons.close_rounded,
                    size: NoboButtonSize.small,
                    variant: NoboButtonVariant.ghost,
                    onPressed: () {
                      controller.resetReference();
                      creationSnack(context, 'Reset to Auto AI Layout 🪄');
                    },
                  ),
                ),
                const SizedBox(width: NoboSpace.sm),
              ],
              Expanded(
                child: NoboButton(
                  label: 'Your References ($count)',
                  icon: Icons.dashboard_customize_outlined,
                  size: NoboButtonSize.small,
                  onPressed: () =>
                      unawaited(showReferenceLibrarySheet(context)),
                ),
              ),
            ],
          ),
        ],
      ),
    );
  }
}

/// A 64 dp square reference thumbnail with the web's bottom label.
class _ReferenceTile extends StatelessWidget {
  const _ReferenceTile({
    required this.url,
    required this.label,
    required this.selected,
    required this.accent,
    required this.onTap,
    this.onRemove,
  });

  final String? url;
  final String label;
  final bool selected;
  final Color accent;
  final VoidCallback onTap;
  final VoidCallback? onRemove;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Semantics(
      button: true,
      selected: selected,
      label: label,
      child: GestureDetector(
        onTap: onTap,
        behavior: HitTestBehavior.opaque,
        child: AnimatedOpacity(
          duration: NoboMotion.fast,
          opacity: selected ? 1 : 0.4,
          child: Container(
            width: 64,
            height: 64,
            decoration: BoxDecoration(
              borderRadius: NoboRadius.rXl,
              border: Border.all(
                color: selected ? accent : c.border,
                width: selected ? 2 : 1,
              ),
            ),
            clipBehavior: Clip.antiAlias,
            child: Stack(
              fit: StackFit.expand,
              children: <Widget>[
                NoboMediaTile(source: url, radius: 0, aspectRatio: 1),
                Positioned(
                  left: 0,
                  right: 0,
                  bottom: 0,
                  child: ColoredBox(
                    color: Colors.black.withValues(alpha: 0.6),
                    child: Padding(
                      padding: const EdgeInsets.symmetric(vertical: 2),
                      child: Text(
                        label.toUpperCase(),
                        textAlign: TextAlign.center,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: NoboType.micro.copyWith(
                          color: Colors.white,
                          fontSize: 8,
                          letterSpacing: 0.5,
                        ),
                      ),
                    ),
                  ),
                ),
                if (selected)
                  Positioned(
                    top: 3,
                    right: 3,
                    child: Container(
                      width: 16,
                      height: 16,
                      decoration: BoxDecoration(
                        color: accent,
                        shape: BoxShape.circle,
                      ),
                      child: const Icon(
                        Icons.check_rounded,
                        size: 10,
                        color: Colors.white,
                      ),
                    ),
                  ),
                if (onRemove != null)
                  Positioned(
                    top: 0,
                    right: 0,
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
              ],
            ),
          ),
        ),
      ),
    );
  }
}

/// The web's dashed "Upload Ref" / "Library" square.
class _ReferenceAction extends StatelessWidget {
  const _ReferenceAction({
    required this.icon,
    required this.label,
    required this.enabled,
    required this.tint,
    required this.onTap,
  });

  final IconData icon;
  final String label;
  final bool enabled;
  final Color tint;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final Color foreground = enabled ? tint : c.inkTertiary;
    return Semantics(
      button: true,
      enabled: enabled,
      label: label,
      child: GestureDetector(
        onTap: enabled ? onTap : null,
        behavior: HitTestBehavior.opaque,
        child: Container(
          width: 64,
          height: 64,
          decoration: BoxDecoration(
            borderRadius: NoboRadius.rXl,
            border: Border.all(
              color: enabled ? foreground.withValues(alpha: 0.45) : c.border,
              width: 2,
            ),
            color: enabled ? null : c.surfaceSunken,
          ),
          child: Column(
            mainAxisAlignment: MainAxisAlignment.center,
            children: <Widget>[
              Icon(icon, size: 16, color: foreground),
              const SizedBox(height: 2),
              Text(
                label.toUpperCase(),
                textAlign: TextAlign.center,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: NoboType.micro.copyWith(
                  color: foreground,
                  fontSize: 8,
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

/// The panel shown while the chat workspace is closed.
class CreationEmptyWorkspace extends StatelessWidget {
  const CreationEmptyWorkspace({
    required this.messageCount,
    required this.onOpenChat,
    super.key,
  });

  final int messageCount;
  final VoidCallback onOpenChat;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Padding(
      padding: const EdgeInsets.symmetric(
        horizontal: NoboSpace.gutter,
        vertical: NoboSpace.xxl,
      ),
      child: Column(
        children: <Widget>[
          Container(
            width: 64,
            height: 64,
            decoration: BoxDecoration(
              color: c.primaryWash,
              shape: BoxShape.circle,
            ),
            child: Icon(Icons.auto_awesome, size: 30, color: c.primary),
          ),
          const SizedBox(height: NoboSpace.base),
          Text(
            'AI Creator Workspace',
            style: NoboType.subtitle.copyWith(
              color: c.ink,
              fontSize: 17,
              fontWeight: FontWeight.w700,
            ),
          ),
          const SizedBox(height: NoboSpace.sm),
          Text(
            'Configure your presenter model, aspect ratio, duration and product '
            'assets above. Then type your prompt below to start the creative '
            'process in the workspace.',
            textAlign: TextAlign.center,
            style: NoboType.caption.copyWith(
              color: c.inkSecondary,
              fontSize: 12.5,
              height: 1.5,
            ),
          ),
          if (messageCount > 0) ...<Widget>[
            const SizedBox(height: NoboSpace.lg),
            NoboButton(
              label: 'Open Active Chat ($messageCount messages)',
              icon: Icons.smart_toy_outlined,
              onPressed: onOpenChat,
            ),
          ],
        ],
      ),
    );
  }
}

/// "Images Sent to Image Model (n/16)" plus the excluded chips.
class CreationAttachmentStrip extends ConsumerWidget {
  const CreationAttachmentStrip({super.key});

  /// The hard cap the web app states next to this strip.
  static const int maxImages = 16;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final NoboColors c = context.nobo;
    final CreationController controller = ref.read(creationProvider.notifier);
    final ({
      List<({String url, String badge})> sending,
      List<({String url, String badge})> excluded,
    })
    images = controller.composerImages();
    if (images.sending.isEmpty && images.excluded.isEmpty) {
      return const SizedBox.shrink();
    }

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        if (images.sending.isNotEmpty) ...<Widget>[
          Text(
            'IMAGES SENT TO IMAGE MODEL (${images.sending.length}/$maxImages)',
            style: NoboType.micro.copyWith(
              color: c.inkTertiary,
              fontSize: 9,
              letterSpacing: 0.9,
            ),
          ),
          const SizedBox(height: NoboSpace.sm),
          Wrap(
            spacing: NoboSpace.sm,
            runSpacing: NoboSpace.sm,
            children: <Widget>[
              for (final ({String url, String badge}) item in images.sending)
                _AttachmentThumb(
                  url: item.url,
                  badge: item.badge,
                  onRemove: () => controller.toggleExcluded(item.url),
                ),
            ],
          ),
          if (images.sending.length > maxImages) ...<Widget>[
            const SizedBox(height: NoboSpace.xs),
            Text(
              '⚠️ Max images limit is $maxImages. Only the first $maxImages '
              'images will be sent.',
              style: NoboType.caption.copyWith(
                color: c.danger,
                fontSize: 10.5,
                fontWeight: FontWeight.w600,
              ),
            ),
          ],
        ],
        if (images.excluded.isNotEmpty) ...<Widget>[
          const SizedBox(height: NoboSpace.sm),
          Wrap(
            spacing: 6,
            runSpacing: 6,
            crossAxisAlignment: WrapCrossAlignment.center,
            children: <Widget>[
              Text(
                'EXCLUDED (TAP TO ADD BACK)',
                style: NoboType.micro.copyWith(
                  color: c.inkTertiary,
                  fontSize: 9,
                  letterSpacing: 0.9,
                ),
              ),
              for (final ({String url, String badge}) item in images.excluded)
                GestureDetector(
                  onTap: () => controller.toggleExcluded(item.url),
                  child: NoboPill(
                    label: item.badge,
                    icon: Icons.add_rounded,
                    dense: true,
                  ),
                ),
            ],
          ),
        ],
      ],
    );
  }
}

class _AttachmentThumb extends StatelessWidget {
  const _AttachmentThumb({
    required this.url,
    required this.badge,
    required this.onRemove,
  });

  final String url;
  final String badge;
  final VoidCallback onRemove;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return SizedBox(
      width: 64,
      height: 64,
      child: Stack(
        children: <Widget>[
          Positioned.fill(
            child: ClipRRect(
              borderRadius: NoboRadius.rLg,
              child: NoboMediaTile(source: url, radius: 0, aspectRatio: 1),
            ),
          ),
          Positioned(
            left: 0,
            right: 0,
            bottom: 0,
            child: ClipRRect(
              borderRadius: const BorderRadius.vertical(
                bottom: Radius.circular(NoboRadius.lg),
              ),
              child: ColoredBox(
                color: Colors.black.withValues(alpha: 0.6),
                child: Padding(
                  padding: const EdgeInsets.symmetric(vertical: 1),
                  child: Text(
                    badge.toUpperCase(),
                    textAlign: TextAlign.center,
                    style: NoboType.micro.copyWith(
                      color: Colors.white,
                      fontSize: 8,
                      letterSpacing: 0.5,
                    ),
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
              label: 'Exclude from generation',
              child: GestureDetector(
                onTap: onRemove,
                child: Container(
                  margin: const EdgeInsets.all(2),
                  width: 17,
                  height: 17,
                  decoration: BoxDecoration(
                    color: c.danger,
                    shape: BoxShape.circle,
                  ),
                  child: const Icon(
                    Icons.close_rounded,
                    size: 11,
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

/// The composer the web page floats above the keyboard.
class CreationComposer extends ConsumerStatefulWidget {
  const CreationComposer({this.inChat = false, super.key});

  /// In the chat workspace the web requires text or an attachment before it will
  /// send; on the main page a selected product is enough.
  final bool inChat;

  @override
  ConsumerState<CreationComposer> createState() => _CreationComposerState();
}

class _CreationComposerState extends ConsumerState<CreationComposer> {
  final TextEditingController _input = TextEditingController();
  bool _uploading = false;

  @override
  void dispose() {
    _input.dispose();
    super.dispose();
  }

  Future<void> _send() async {
    final CreationState state = ref.read(creationProvider);
    final String text = _input.text.trim();
    if (state.thinking || _uploading) return;

    // The main-page composer will send with nothing but a product selected; the
    // in-chat one requires words or a photo, exactly as the web app does.
    if (text.isEmpty && state.attachments.isEmpty) {
      if (widget.inChat || state.productId == null) {
        creationSnack(
          context,
          'Please enter instructions or select a product.',
        );
        return;
      }
    }
    _input.clear();
    await ref
        .read(creationProvider.notifier)
        .send(text, allowProductOnly: !widget.inChat);
  }

  Future<void> _attach() async {
    if (_uploading) return;
    setState(() => _uploading = true);
    try {
      final List<PickedCreationPhoto> picked = await pickCreationPhotos(
        multiple: true,
      );
      if (picked.isEmpty) return;
      final repository = ref.read(workspaceRepositoryProvider);
      final CreationController controller = ref.read(creationProvider.notifier);
      for (int i = 0; i < picked.length; i++) {
        final String url = await repository.uploadAsset(
          bytes: picked[i].bytes,
          fileName:
              'chat-upload-${DateTime.now().millisecondsSinceEpoch}-$i.jpg',
          contentType: picked[i].mime,
          folder: 'creation-uploads',
        );
        controller.attachImage(url);
      }
      if (!mounted) return;
      creationSnack(
        context,
        'Added ${picked.length} photo${picked.length == 1 ? '' : 's'} to this '
        'generation.',
      );
    } catch (e) {
      if (!mounted) return;
      creationSnack(context, 'That photo could not be uploaded. ${_reason(e)}');
    } finally {
      if (mounted) setState(() => _uploading = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final CreationState state = ref.watch(creationProvider);

    return DecoratedBox(
      decoration: BoxDecoration(
        color: c.surface,
        border: Border(top: BorderSide(color: c.border)),
      ),
      child: Padding(
        padding: const EdgeInsets.fromLTRB(
          NoboSpace.gutter,
          NoboSpace.md,
          NoboSpace.gutter,
          NoboSpace.md,
        ),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            const CreationAttachmentStrip(),
            Row(
              children: <Widget>[
                NoboIconButton(
                  icon: _uploading
                      ? Icons.hourglass_top_rounded
                      : Icons.upload_rounded,
                  tooltip: 'Upload Photo',
                  onPressed: state.thinking || _uploading ? null : _attach,
                ),
                const SizedBox(width: NoboSpace.xs),
                NoboIconButton(
                  icon: Icons.image_outlined,
                  tooltip: 'Select from created photo assets',
                  onPressed: state.thinking
                      ? null
                      : () => unawaited(_pickAsset(context)),
                ),
                const SizedBox(width: NoboSpace.sm),
                Expanded(
                  child: NoboTextField(
                    controller: _input,
                    hint: state.productId != null
                        ? "Add a prompt (e.g. 'Make it luxurious')…"
                        : 'Describe what to generate…',
                    maxLines: 3,
                    enabled: !state.thinking,
                    textCapitalization: TextCapitalization.sentences,
                    onSubmitted: (String _) => unawaited(_send()),
                  ),
                ),
                const SizedBox(width: NoboSpace.sm),
                Semantics(
                  button: true,
                  label: 'Send',
                  child: GestureDetector(
                    onTap: () => unawaited(_send()),
                    child: Container(
                      width: 44,
                      height: 44,
                      decoration: BoxDecoration(
                        color: state.thinking ? c.border : c.primary,
                        shape: BoxShape.circle,
                      ),
                      child: Icon(
                        state.thinking
                            ? Icons.hourglass_top_rounded
                            : Icons.send_rounded,
                        size: 18,
                        color: state.thinking ? c.inkTertiary : c.onPrimary,
                      ),
                    ),
                  ),
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }

  Future<void> _pickAsset(BuildContext context) async {
    // The messenger is captured before the await: a SnackBar shown through a
    // `context` that outlived the sheet is exactly the async-gap bug the
    // analyzer warns about.
    final ScaffoldMessengerState? messenger = ScaffoldMessenger.maybeOf(
      context,
    );
    final String? url = await showCreatedAssetSheet(context);
    if (url == null || !mounted) return;
    ref.read(creationProvider.notifier).attachImage(url);
    messenger
      ?..hideCurrentSnackBar()
      ..showSnackBar(
        const SnackBar(content: Text('Asset selected for editing! 📸')),
      );
  }
}

/// A small play/pause control for an audio URL.
///
/// The web drops an `<audio controls>` element in; this app has no audio-player
/// dependency, and `video_player` already ships and decodes mp3/wav, so it is
/// reused — one decoder, release on dispose, nothing autoplaying.
class CreationAudioTile extends StatefulWidget {
  const CreationAudioTile({
    required this.label,
    required this.url,
    this.trailing,
    super.key,
  });

  final String label;
  final String? url;
  final Widget? trailing;

  @override
  State<CreationAudioTile> createState() => _CreationAudioTileState();
}

class _CreationAudioTileState extends State<CreationAudioTile> {
  VideoPlayerController? _controller;
  bool _loading = false;
  bool _failed = false;

  @override
  void dispose() {
    final VideoPlayerController? controller = _controller;
    if (controller != null) unawaited(controller.dispose());
    super.dispose();
  }

  Future<void> _toggle() async {
    final String? url = widget.url;
    if (url == null || url.isEmpty || _loading) return;

    if (_controller != null) {
      final VideoPlayerController controller = _controller!;
      if (controller.value.isPlaying) {
        await controller.pause();
      } else {
        await controller.play();
      }
      if (mounted) setState(() {});
      return;
    }

    setState(() => _loading = true);
    try {
      final VideoPlayerController controller = VideoPlayerController.networkUrl(
        Uri.parse(url),
      );
      await controller.initialize();
      await controller.setVolume(1);
      await controller.play();
      controller.addListener(_onTick);
      if (!mounted) {
        await controller.dispose();
        return;
      }
      setState(() => _controller = controller);
    } catch (_) {
      if (mounted) setState(() => _failed = true);
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  void _onTick() {
    final VideoPlayerController? controller = _controller;
    if (controller == null || !mounted) return;
    if (!controller.value.isPlaying &&
        controller.value.position >= controller.value.duration &&
        controller.value.duration > Duration.zero) {
      unawaited(controller.seekTo(Duration.zero));
      setState(() {});
      return;
    }
    setState(() {});
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final VideoPlayerController? controller = _controller;
    final bool playing = controller?.value.isPlaying ?? false;
    final double progress =
        controller == null || controller.value.duration.inMilliseconds == 0
        ? 0
        : (controller.value.position.inMilliseconds /
                  controller.value.duration.inMilliseconds)
              .clamp(0.0, 1.0);

    return DecoratedBox(
      decoration: BoxDecoration(
        color: c.accentWash,
        borderRadius: NoboRadius.rLg,
        border: Border.all(color: c.accent.withValues(alpha: 0.25)),
      ),
      child: Padding(
        padding: const EdgeInsets.all(NoboSpace.md),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            Row(
              children: <Widget>[
                Expanded(
                  child: Text(
                    widget.label,
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                    style: NoboType.micro.copyWith(
                      color: c.accent,
                      fontSize: 9.5,
                      letterSpacing: 0.8,
                    ),
                  ),
                ),
                if (widget.trailing != null) widget.trailing!,
              ],
            ),
            const SizedBox(height: NoboSpace.sm),
            Row(
              children: <Widget>[
                NoboIconButton(
                  icon: _failed
                      ? Icons.error_outline_rounded
                      : playing
                      ? Icons.pause_rounded
                      : Icons.play_arrow_rounded,
                  filled: true,
                  size: 36,
                  color: c.accent,
                  tooltip: playing ? 'Pause' : 'Play',
                  onPressed: _failed || _loading
                      ? null
                      : () => unawaited(_toggle()),
                ),
                const SizedBox(width: NoboSpace.sm),
                Expanded(child: NoboProgressBar(value: progress, height: 3)),
                if (controller != null) ...<Widget>[
                  const SizedBox(width: NoboSpace.sm),
                  Text(
                    _clock(controller.value.position),
                    style: NoboType.numeric(NoboType.caption)
                        .copyWith(color: c.inkSecondary, fontSize: 11),
                  ),
                ],
              ],
            ),
            if (_failed) ...<Widget>[
              const SizedBox(height: NoboSpace.sm),
              Text(
                'This clip could not be played here. Check your connection and '
                'try again.',
                style: NoboType.caption.copyWith(color: c.inkSecondary),
              ),
            ],
          ],
        ),
      ),
    );
  }

  String _clock(Duration value) {
    final int minutes = value.inMinutes;
    final int seconds = value.inSeconds % 60;
    return '$minutes:${seconds.toString().padLeft(2, '0')}';
  }
}

/// A thin skeleton block used while a section's list is still loading.
class CreationSectionSkeleton extends StatelessWidget {
  const CreationSectionSkeleton({this.rows = 3, super.key});

  final int rows;

  @override
  Widget build(BuildContext context) {
    return Column(
      children: <Widget>[
        for (int i = 0; i < rows; i++)
          const Padding(
            padding: EdgeInsets.only(bottom: NoboSpace.sm),
            child: NoboSkeleton(height: 64, radius: NoboRadius.lg),
          ),
      ],
    );
  }
}
