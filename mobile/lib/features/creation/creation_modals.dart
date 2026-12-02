import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/design/nobo_colors.dart';
import '../../core/design/nobo_metrics.dart';
import '../../core/design/nobo_type.dart';
import '../../core/providers.dart';
import '../../core/ui/adaptive.dart';
import '../../core/ui/controls.dart';
import '../../core/ui/feedback.dart';
import '../../core/ui/media.dart';
import '../../core/ui/surfaces.dart';
import '../../data/workspace_source.dart';
import '../shared/media_widgets.dart';
import '../shared/selects.dart';
import 'creation_controller.dart';
import 'creation_models.dart';
import 'creation_providers.dart';
import 'creation_widgets.dart';

/// The four pickers the web Creation page opens, as native sheets.
///
/// Each one is the same information and the same actions as its web counterpart
/// (`Select Created Asset`, `Presenter Configuration`, `Reference Styles
/// Library`, `Your Reference Library`); the web's centred overlays become bottom
/// sheets because that is how a phone presents a choice over a page.

// ---------------------------------------------------------------------------
// 1. Select Created Asset
// ---------------------------------------------------------------------------

/// The web's "Select Created Asset": pick a generated photo to edit.
Future<String?> showCreatedAssetSheet(BuildContext context) {
  return showNoboSheet<String>(
    context: context,
    builder: (BuildContext ctx) => const _CreatedAssetSheet(),
  );
}

class _CreatedAssetSheet extends ConsumerWidget {
  const _CreatedAssetSheet();

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final AsyncValue<List<AssetSeedView>> async = ref.watch(
      _createdPhotosProvider,
    );
    final List<AssetSeedView> photos = async.value ?? const <AssetSeedView>[];

    return Column(
      mainAxisSize: MainAxisSize.min,
      children: <Widget>[
        NoboSheetHeader(
          title: 'Select Created Asset',
          subtitle: 'Select a generated photo to edit with custom instructions',
          onClose: () => Navigator.of(context).pop(),
        ),
        SizedBox(
          height: MediaQuery.sizeOf(context).height * 0.5,
          child: async.isLoading
              ? const _GridSkeleton()
              : async.hasError
              ? Padding(
                  padding: const EdgeInsets.all(NoboSpace.gutter),
                  child: WebSectionError(
                    error: async.error!,
                    title: 'Your creative assets could not be listed',
                    onRetry: () => ref.invalidate(assetsProvider),
                  ),
                )
              : photos.isEmpty
              ? NoboEmptyState(
                  title: 'No Photo Assets Found',
                  message:
                      'Generate some creatives first to select and edit them '
                      'from here.',
                  icon: Icons.image_outlined,
                  actionLabel: 'Back to Creation',
                  onAction: () => Navigator.of(context).pop(),
                )
              : GridView.builder(
                  padding: const EdgeInsets.fromLTRB(
                    NoboSpace.gutter,
                    0,
                    NoboSpace.gutter,
                    NoboSpace.xl,
                  ),
                  gridDelegate: const SliverGridDelegateWithFixedCrossAxisCount(
                    crossAxisCount: 2,
                    mainAxisSpacing: NoboSpace.md,
                    crossAxisSpacing: NoboSpace.md,
                    childAspectRatio: 0.78,
                  ),
                  itemCount: photos.length,
                  itemBuilder: (BuildContext ctx, int i) {
                    final AssetSeedView photo = photos[i];
                    return _AssetPickCard(
                      photo: photo,
                      onTap: () => Navigator.of(ctx).pop(photo.url),
                    );
                  },
                ),
        ),
      ],
    );
  }
}

/// The photo assets the picker offers: stills only, and only ones with a URL.
typedef AssetSeedView = ({String id, String url, String caption});

final FutureProvider<List<AssetSeedView>> _createdPhotosProvider =
    FutureProvider<List<AssetSeedView>>((Ref ref) async {
      final List<AssetSeed> all = await ref.watch(assetsProvider.future);
      return <AssetSeedView>[
        for (final AssetSeed asset in all)
          if (!asset.isVideo && (asset.playable ?? asset.preview) != null)
            (
              id: asset.id,
              url: (asset.playable ?? asset.preview)!,
              caption: asset.title ?? asset.caption ?? 'Generated Photo',
            ),
      ];
    }, name: 'creationCreatedPhotos');

class _AssetPickCard extends StatelessWidget {
  const _AssetPickCard({required this.photo, required this.onTap});

  final AssetSeedView photo;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return NoboCard(
      padding: EdgeInsets.zero,
      onTap: onTap,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Expanded(
            child: NoboMediaTile(source: photo.url, radius: 0, aspectRatio: 1),
          ),
          Padding(
            padding: const EdgeInsets.symmetric(
              horizontal: NoboSpace.sm,
              vertical: NoboSpace.sm,
            ),
            child: Text(
              photo.caption,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: NoboType.caption.copyWith(
                color: c.inkSecondary,
                fontSize: 10.5,
                fontWeight: FontWeight.w600,
              ),
            ),
          ),
        ],
      ),
    );
  }
}

// ---------------------------------------------------------------------------
// 2. Presenter Configuration
// ---------------------------------------------------------------------------

/// The web's "Presenter Configuration": which character speaks, and with what
/// voice.
Future<void> showPresenterConfigSheet(BuildContext context) {
  return showNoboSheet<void>(
    context: context,
    builder: (BuildContext ctx) => const _PresenterConfigSheet(),
  );
}

class _PresenterConfigSheet extends ConsumerStatefulWidget {
  const _PresenterConfigSheet();

  @override
  ConsumerState<_PresenterConfigSheet> createState() =>
      _PresenterConfigSheetState();
}

class _PresenterConfigSheetState extends ConsumerState<_PresenterConfigSheet> {
  bool _uploadingAvatar = false;
  bool _uploadingVideo = false;

  Future<void> _upload({required bool video}) async {
    final String? userId = ref.read(accountProvider).value?.id;
    if (userId == null || userId.isEmpty) {
      creationSnack(
        context,
        'Your workspace profile is not loaded yet. Try again in a moment.',
      );
      return;
    }
    setState(() {
      if (video) {
        _uploadingVideo = true;
      } else {
        _uploadingAvatar = true;
      }
    });
    try {
      final PickedCreationPhoto file = video
          ? await pickCreationVideo()
          : (await pickCreationPhotos()).first;
      if (!mounted) return;

      final String url = await ref
          .read(workspaceRepositoryProvider)
          .uploadAsset(
            bytes: file.bytes,
            fileName:
                '${video ? 'character' : 'avatar'}-$userId-'
                '${DateTime.now().millisecondsSinceEpoch}.'
                '${video ? 'mp4' : 'jpg'}',
            contentType: file.mime,
            folder: 'logos',
          );
      if (!mounted) return;

      // `/api/profile/update` is the route the web page writes these four
      // columns through. See the report: a repository method would be better.
      await ref.read(noboHttpProvider).postJson(
        '/api/profile/update',
        <String, dynamic>{
          'targetUserId': userId,
          'updates': <String, dynamic>{
            if (video) 'character_url': url else 'avatar_url': url,
          },
        },
      );
      if (!mounted) return;

      ref.invalidate(presenterAssetsProvider);
      ref
          .read(creationProvider.notifier)
          .setPresenter(video ? PresenterMode.video : PresenterMode.avatar);
      creationSnack(
        context,
        video
            ? 'Reference video uploaded and trimmed successfully!'
            : 'Avatar photo uploaded successfully!',
      );
    } catch (e) {
      if (!mounted) return;
      creationSnack(
        context,
        video
            ? 'The reference video could not be uploaded.'
            : 'The avatar photo could not be uploaded.',
      );
    } finally {
      if (mounted) {
        setState(() {
          if (video) {
            _uploadingVideo = false;
          } else {
            _uploadingAvatar = false;
          }
        });
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final CreationState state = ref.watch(creationProvider);
    final PresenterAssets assets =
        ref.watch(presenterAssetsProvider).value ?? PresenterAssets.empty;
    final CreationController controller = ref.read(creationProvider.notifier);

    final bool missingForVideo =
        state.presenter == PresenterMode.video && !assets.hasVideoVoice;
    final bool missingForAvatar =
        state.presenter == PresenterMode.avatar && !assets.hasAvatarVoice;
    final bool missingAnything = !assets.hasAvatar && !assets.hasReferenceVideo;

    return Column(
      mainAxisSize: MainAxisSize.min,
      children: <Widget>[
        NoboSheetHeader(
          title: 'Presenter Configuration',
          subtitle: 'Select presenter type for video generation',
          onClose: () => Navigator.of(context).pop(),
        ),
        Flexible(
          child: ListView(
            padding: const EdgeInsets.fromLTRB(
              NoboSpace.gutter,
              0,
              NoboSpace.gutter,
              NoboSpace.base,
            ),
            children: <Widget>[
              Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Expanded(
                    child: _PresenterCard(
                      label: 'Reference Video',
                      status: assets.hasReferenceVideo
                          ? 'Configured'
                          : 'Not Uploaded',
                      thumbUrl: assets.characterUrl,
                      icon: Icons.videocam_outlined,
                      tint: c.accent,
                      selected: state.presenter == PresenterMode.video,
                      enabled: assets.hasReferenceVideo,
                      onTap: () {
                        if (assets.hasReferenceVideo) {
                          controller.setPresenter(PresenterMode.video);
                        } else {
                          creationSnack(
                            context,
                            'Upload a character reference video first!',
                          );
                        }
                      },
                    ),
                  ),
                  const SizedBox(width: NoboSpace.sm),
                  Expanded(
                    child: _PresenterCard(
                      label: 'Avatar Photo',
                      status: assets.hasAvatar ? 'Configured' : 'Not Uploaded',
                      thumbUrl: assets.avatarUrl,
                      icon: Icons.person_outline_rounded,
                      tint: c.primary,
                      selected: state.presenter == PresenterMode.avatar,
                      enabled: assets.hasAvatar,
                      onTap: () {
                        if (assets.hasAvatar) {
                          controller.setPresenter(PresenterMode.avatar);
                        } else {
                          creationSnack(
                            context,
                            'Upload a presenter avatar photo first!',
                          );
                        }
                      },
                    ),
                  ),
                  const SizedBox(width: NoboSpace.sm),
                  Expanded(
                    child: _PresenterCard(
                      label: 'No Presenter',
                      status: 'Generic Video',
                      thumbUrl: null,
                      icon: Icons.block_rounded,
                      tint: c.inkSecondary,
                      selected: state.presenter == PresenterMode.none,
                      enabled: true,
                      onTap: () => controller.setPresenter(PresenterMode.none),
                    ),
                  ),
                ],
              ),
              const SizedBox(height: NoboSpace.base),

              if (missingAnything ||
                  state.presenter == PresenterMode.video ||
                  state.presenter == PresenterMode.avatar) ...<Widget>[
                const SizedBox(height: NoboSpace.sm),
                _MissingAssetsPanel(
                  showAvatarUpload:
                      !assets.hasAvatar ||
                      state.presenter == PresenterMode.avatar,
                  showVideoUpload:
                      !assets.hasReferenceVideo ||
                      state.presenter == PresenterMode.video,
                  uploadingAvatar: _uploadingAvatar,
                  uploadingVideo: _uploadingVideo,
                  hasAvatar: assets.hasAvatar,
                  hasReferenceVideo: assets.hasReferenceVideo,
                  onUploadAvatar: () => unawaited(_upload(video: false)),
                  onUploadVideo: () => unawaited(_upload(video: true)),
                  hasAvatarVoice: assets.hasAvatarVoice,
                  hasVideoVoice: assets.hasVideoVoice,
                  presenter: state.presenter,
                  showVideoWarning: missingForVideo && state.useUploadedAudio,
                  showAvatarWarning: missingForAvatar && state.useUploadedAudio,
                  showDefaultVoiceNote:
                      state.presenter != PresenterMode.none &&
                      !state.useUploadedAudio,
                ),
              ],

              if (state.presenter != PresenterMode.none) ...<Widget>[
                const SizedBox(height: NoboSpace.base),
                NoboCard(
                  padding: const EdgeInsets.symmetric(
                    horizontal: NoboSpace.md,
                    vertical: NoboSpace.md,
                  ),
                  child: Row(
                    children: <Widget>[
                      Expanded(
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          mainAxisSize: MainAxisSize.min,
                          children: <Widget>[
                            Text(
                              'VOICE CLONING',
                              style: NoboType.micro.copyWith(
                                color: c.inkTertiary,
                                fontSize: 9,
                                letterSpacing: 0.9,
                              ),
                            ),
                            const SizedBox(height: 3),
                            Text(
                              'Use my uploaded voice sample',
                              style: NoboType.label.copyWith(
                                color: c.ink,
                                fontWeight: FontWeight.w600,
                              ),
                            ),
                          ],
                        ),
                      ),
                      Switch.adaptive(
                        value: state.useUploadedAudio,
                        activeTrackColor: c.primary,
                        onChanged: controller.setUseUploadedAudio,
                      ),
                    ],
                  ),
                ),
              ],
            ],
          ),
        ),
        DecoratedBox(
          decoration: BoxDecoration(
            border: Border(top: BorderSide(color: c.hairline)),
          ),
          child: Padding(
            padding: const EdgeInsets.fromLTRB(
              NoboSpace.gutter,
              NoboSpace.md,
              NoboSpace.gutter,
              NoboSpace.base,
            ),
            child: Row(
              children: <Widget>[
                Expanded(
                  child: NoboButton(
                    label: 'Save & Close',
                    onPressed: () => Navigator.of(context).pop(),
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

class _PresenterCard extends StatelessWidget {
  const _PresenterCard({
    required this.label,
    required this.status,
    required this.thumbUrl,
    required this.icon,
    required this.tint,
    required this.selected,
    required this.enabled,
    required this.onTap,
  });

  final String label;
  final String status;
  final String? thumbUrl;
  final IconData icon;
  final Color tint;
  final bool selected;
  final bool enabled;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Semantics(
      button: true,
      selected: selected,
      enabled: enabled,
      label: '$label — $status',
      child: GestureDetector(
        onTap: onTap,
        behavior: HitTestBehavior.opaque,
        child: AnimatedOpacity(
          duration: NoboMotion.fast,
          opacity: enabled ? 1 : 0.5,
          child: Container(
            padding: const EdgeInsets.symmetric(vertical: NoboSpace.md),
            decoration: BoxDecoration(
              color: selected ? tint.withValues(alpha: 0.08) : c.surfaceSunken,
              borderRadius: NoboRadius.rLg,
              border: Border.all(
                color: selected ? tint : c.border,
                width: selected ? 2 : 1,
              ),
            ),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: <Widget>[
                Stack(
                  clipBehavior: Clip.none,
                  children: <Widget>[
                    ClipOval(
                      child: SizedBox(
                        width: 40,
                        height: 40,
                        child: thumbUrl == null
                            ? ColoredBox(
                                color: c.surface,
                                child: Icon(icon, size: 18, color: tint),
                              )
                            : NoboMediaTile(
                                source: thumbUrl,
                                radius: 0,
                                aspectRatio: 1,
                              ),
                      ),
                    ),
                    if (selected)
                      Positioned(
                        top: -2,
                        right: -2,
                        child: Container(
                          width: 16,
                          height: 16,
                          decoration: BoxDecoration(
                            color: tint,
                            shape: BoxShape.circle,
                            border: Border.all(color: c.surface, width: 1.5),
                          ),
                          child: const Icon(
                            Icons.check_rounded,
                            size: 9,
                            color: Colors.white,
                          ),
                        ),
                      ),
                  ],
                ),
                const SizedBox(height: NoboSpace.sm),
                Text(
                  label,
                  textAlign: TextAlign.center,
                  maxLines: 2,
                  style: NoboType.label.copyWith(
                    color: c.ink,
                    fontSize: 11.5,
                    fontWeight: FontWeight.w700,
                  ),
                ),
                const SizedBox(height: 2),
                Text(
                  status,
                  textAlign: TextAlign.center,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: NoboType.caption.copyWith(
                    color: c.inkTertiary,
                    fontSize: 9.5,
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

class _MissingAssetsPanel extends StatelessWidget {
  const _MissingAssetsPanel({
    required this.showAvatarUpload,
    required this.showVideoUpload,
    required this.uploadingAvatar,
    required this.uploadingVideo,
    required this.hasAvatar,
    required this.hasReferenceVideo,
    required this.onUploadAvatar,
    required this.onUploadVideo,
    required this.hasAvatarVoice,
    required this.hasVideoVoice,
    required this.presenter,
    required this.showVideoWarning,
    required this.showAvatarWarning,
    required this.showDefaultVoiceNote,
  });

  final bool showAvatarUpload;
  final bool showVideoUpload;
  final bool uploadingAvatar;
  final bool uploadingVideo;
  final bool hasAvatar;
  final bool hasReferenceVideo;
  final VoidCallback onUploadAvatar;
  final VoidCallback onUploadVideo;
  final bool hasAvatarVoice;
  final bool hasVideoVoice;
  final PresenterMode presenter;
  final bool showVideoWarning;
  final bool showAvatarWarning;
  final bool showDefaultVoiceNote;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return NoboCard(
      padding: const EdgeInsets.all(NoboSpace.md),
      color: c.cautionWash,
      border: false,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Icon(Icons.error_outline_rounded, size: 16, color: c.caution),
              const SizedBox(width: NoboSpace.sm),
              Expanded(
                child: Text(
                  'Missing Required Presenter Assets',
                  style: NoboType.label.copyWith(
                    color: c.caution,
                    fontWeight: FontWeight.w700,
                  ),
                ),
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.md),
          if (showAvatarUpload)
            Padding(
              padding: const EdgeInsets.only(bottom: NoboSpace.sm),
              child: NoboButton(
                label: hasAvatar
                    ? 'Update Avatar Photo'
                    : 'Upload Avatar Photo',
                icon: Icons.person_add_alt_1_outlined,
                variant: NoboButtonVariant.outline,
                size: NoboButtonSize.small,
                loading: uploadingAvatar,
                onPressed: uploadingAvatar ? null : onUploadAvatar,
                expand: true,
              ),
            ),
          if (showVideoUpload)
            Padding(
              padding: const EdgeInsets.only(bottom: NoboSpace.sm),
              child: NoboButton(
                label: hasReferenceVideo
                    ? 'Update Ref Video'
                    : 'Upload Ref Video',
                icon: Icons.videocam_outlined,
                variant: NoboButtonVariant.outline,
                size: NoboButtonSize.small,
                loading: uploadingVideo,
                onPressed: uploadingVideo ? null : onUploadVideo,
                expand: true,
              ),
            ),
          // The two voice slots need an audio picker this app does not ship. The
          // web page's copy is kept, followed by the honest reason.
          _VoiceSlotRow(
            label: hasVideoVoice
                ? 'Video Voice Loaded'
                : 'Upload Video Voice (Audio)',
            loaded: hasVideoVoice,
            visible:
                presenter == PresenterMode.video ||
                (!hasReferenceVideo && !hasAvatar),
          ),
          _VoiceSlotRow(
            label: hasAvatarVoice
                ? 'Avatar Voice Loaded'
                : 'Upload Avatar Voice (Audio)',
            loaded: hasAvatarVoice,
            visible:
                presenter == PresenterMode.avatar ||
                (!hasReferenceVideo && !hasAvatar),
          ),
          if (showVideoWarning) ...<Widget>[
            const SizedBox(height: NoboSpace.sm),
            const _Warning(
              '⚠️ Cloning voice for video requires a video voice audio sample. '
              'Upload an audio sample (up to 15s MP3/WAV) to proceed.',
            ),
          ],
          if (showAvatarWarning) ...<Widget>[
            const SizedBox(height: NoboSpace.sm),
            const _Warning(
              '⚠️ Cloning voice for avatar requires an avatar voice audio '
              'sample. Upload an audio sample (up to 15s MP3/WAV) to proceed.',
            ),
          ],
          if (showDefaultVoiceNote) ...<Widget>[
            const SizedBox(height: NoboSpace.sm),
            const _Warning(
              'ℹ️ Video will be generated using the model’s default voice.',
            ),
          ],
        ],
      ),
    );
  }
}

class _VoiceSlotRow extends StatelessWidget {
  const _VoiceSlotRow({
    required this.label,
    required this.loaded,
    required this.visible,
  });

  final String label;
  final bool loaded;
  final bool visible;

  @override
  Widget build(BuildContext context) {
    if (!visible) return const SizedBox.shrink();
    final NoboColors c = context.nobo;
    return Padding(
      padding: const EdgeInsets.only(bottom: NoboSpace.sm),
      child: DecoratedBox(
        decoration: BoxDecoration(
          color: c.surface.withValues(alpha: 0.6),
          borderRadius: NoboRadius.rSm,
          border: Border.all(color: c.border),
        ),
        child: Padding(
          padding: const EdgeInsets.symmetric(
            horizontal: NoboSpace.md,
            vertical: NoboSpace.sm,
          ),
          child: Row(
            children: <Widget>[
              Icon(
                loaded ? Icons.check_circle_outline : Icons.mic_none_rounded,
                size: 15,
                color: loaded ? c.positive : c.inkTertiary,
              ),
              const SizedBox(width: NoboSpace.sm),
              Expanded(
                child: Text(
                  label,
                  style: NoboType.caption.copyWith(
                    color: c.inkSecondary,
                    fontSize: 11,
                    fontWeight: FontWeight.w600,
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

class _Warning extends StatelessWidget {
  const _Warning(this.message);

  final String message;

  @override
  Widget build(BuildContext context) {
    return Text(
      message,
      style: NoboType.caption.copyWith(
        color: context.nobo.inkSecondary,
        fontSize: 10.5,
        fontWeight: FontWeight.w600,
        height: 1.4,
      ),
    );
  }
}

// ---------------------------------------------------------------------------
// 3. Reference Styles Library
// ---------------------------------------------------------------------------

/// The web's "Reference Styles Library" — the grid of the account's own
/// references, used as a style source.
Future<void> showStyleGallerySheet(BuildContext context) {
  return showNoboSheet<void>(
    context: context,
    builder: (BuildContext ctx) => const _StyleGallerySheet(),
  );
}

class _StyleGallerySheet extends ConsumerWidget {
  const _StyleGallerySheet();

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final NoboColors c = context.nobo;
    final CreationState state = ref.watch(creationProvider);
    final CreationController controller = ref.read(creationProvider.notifier);
    final AsyncValue<List<CreationReference>> async = ref.watch(
      creationReferencesProvider,
    );
    final List<CreationReference> references =
        async.value ?? const <CreationReference>[];
    final bool video = state.mode == CreationMode.video;

    return Column(
      mainAxisSize: MainAxisSize.min,
      children: <Widget>[
        Padding(
          padding: const EdgeInsets.fromLTRB(
            NoboSpace.gutter,
            NoboSpace.md,
            NoboSpace.sm,
            0,
          ),
          child: Row(
            children: <Widget>[
              Icon(Icons.photo_library_outlined, size: 18, color: c.primary),
              const SizedBox(width: NoboSpace.sm),
              Expanded(
                child: Text(
                  'Reference Styles Library',
                  style: NoboType.headline.copyWith(color: c.ink, fontSize: 18),
                ),
              ),
              NoboIconButton(
                icon: Icons.close_rounded,
                tooltip: 'Close',
                onPressed: () => Navigator.of(context).pop(),
              ),
            ],
          ),
        ),
        Padding(
          padding: const EdgeInsets.fromLTRB(
            NoboSpace.gutter,
            0,
            NoboSpace.gutter,
            NoboSpace.md,
          ),
          child: Row(
            children: <Widget>[
              Expanded(
                child: Text(
                  video
                      ? 'Select up to 2 reference images '
                            '(${state.localRefs.length}/2 selected)'
                      : 'Select a style layout for image generation',
                  style: NoboType.caption.copyWith(color: c.inkSecondary),
                ),
              ),
              NoboButton(
                label: 'Upload New',
                icon: Icons.upload_rounded,
                size: NoboButtonSize.small,
                variant: NoboButtonVariant.tonal,
                onPressed: () =>
                    unawaited(_uploadReference(context, ref, video: video)),
              ),
            ],
          ),
        ),
        SizedBox(
          height: MediaQuery.sizeOf(context).height * 0.55,
          child: async.isLoading
              ? const _GridSkeleton()
              : async.hasError
              ? Padding(
                  padding: const EdgeInsets.all(NoboSpace.gutter),
                  child: WebSectionError(
                    error: async.error!,
                    title: 'Your reference library could not be loaded',
                    onRetry: () => ref.invalidate(creationReferencesProvider),
                  ),
                )
              : references.isEmpty
              ? NoboEmptyState(
                  title: 'Your Reference Library is Empty',
                  message:
                      'Upload style reference images directly or save custom '
                      'uploaded ones to build your personal library.',
                  icon: Icons.image_outlined,
                  actionLabel: 'Upload a reference',
                  onAction: () =>
                      unawaited(_uploadReference(context, ref, video: false)),
                )
              : GridView.builder(
                  padding: const EdgeInsets.fromLTRB(
                    NoboSpace.gutter,
                    0,
                    NoboSpace.gutter,
                    NoboSpace.xl,
                  ),
                  gridDelegate: const SliverGridDelegateWithFixedCrossAxisCount(
                    crossAxisCount: 2,
                    mainAxisSpacing: NoboSpace.md,
                    crossAxisSpacing: NoboSpace.md,
                    childAspectRatio: 0.82,
                  ),
                  itemCount: references.length,
                  itemBuilder: (BuildContext ctx, int i) {
                    final CreationReference reference = references[i];
                    final bool selected = video
                        ? state.localRefs.contains(reference.url)
                        : state.referenceId == reference.id;
                    return _StyleCard(
                      reference: reference,
                      selected: selected,
                      onPreview: () => unawaited(
                        showImagePreviewModal(
                          context: context,
                          url: reference.url,
                          title: 'Reference Style - ${reference.categoryLabel}',
                        ),
                      ),
                      onSelect: () {
                        if (video) {
                          if (!selected && state.localRefs.length >= 2) {
                            creationSnack(
                              context,
                              'You can select up to 2 reference images.',
                            );
                            return;
                          }
                          controller.toggleLocalRef(reference.url);
                          return;
                        }
                        controller.setLibraryReference(reference);
                        Navigator.of(context).pop();
                        creationSnack(context, 'Applied reference style! 💎');
                      },
                    );
                  },
                ),
        ),
      ],
    );
  }

  Future<void> _uploadReference(
    BuildContext context,
    WidgetRef ref, {
    required bool video,
  }) async {
    final CreationController controller = ref.read(creationProvider.notifier);
    try {
      final List<PickedCreationPhoto> picked = await pickCreationPhotos();
      if (picked.isEmpty || !context.mounted) return;
      final String url = await ref
          .read(workspaceRepositoryProvider)
          .uploadAsset(
            bytes: picked.first.bytes,
            fileName: 'reference-${DateTime.now().millisecondsSinceEpoch}.jpg',
            contentType: picked.first.mime,
            folder: 'references',
          );
      if (!context.mounted) return;
      if (video) {
        controller.addLocalRef(url);
        creationSnack(context, 'Reference image added! 📸');
      } else {
        controller.setUploadedStyle(url, name: picked.first.name);
        Navigator.of(context).pop();
        creationSnack(context, 'Applied reference style! 💎');
      }
    } catch (_) {
      if (!context.mounted) return;
      creationSnack(context, 'That reference could not be uploaded.');
    }
  }
}

class _StyleCard extends StatelessWidget {
  const _StyleCard({
    required this.reference,
    required this.selected,
    required this.onPreview,
    required this.onSelect,
  });

  final CreationReference reference;
  final bool selected;
  final VoidCallback onPreview;
  final VoidCallback onSelect;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return NoboCard(
      padding: EdgeInsets.zero,
      radius: NoboRadius.lg,
      onTap: onPreview,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Expanded(
            child: Stack(
              children: <Widget>[
                Positioned.fill(
                  child: NoboMediaTile(
                    source: reference.url,
                    radius: 0,
                    aspectRatio: 1,
                  ),
                ),
                const Positioned(
                  top: NoboSpace.sm,
                  left: NoboSpace.sm,
                  child: NoboPill(
                    label: 'Library Item',
                    tone: NoboPillTone.accent,
                    dense: true,
                  ),
                ),
                if (selected)
                  Positioned(
                    top: NoboSpace.sm,
                    right: NoboSpace.sm,
                    child: Container(
                      width: 18,
                      height: 18,
                      decoration: BoxDecoration(
                        color: c.accent,
                        shape: BoxShape.circle,
                      ),
                      child: const Icon(
                        Icons.check_rounded,
                        size: 11,
                        color: Colors.white,
                      ),
                    ),
                  ),
              ],
            ),
          ),
          Padding(
            padding: const EdgeInsets.all(NoboSpace.sm),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              mainAxisSize: MainAxisSize.min,
              children: <Widget>[
                Text(
                  reference.categoryLabel,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: NoboType.label.copyWith(
                    color: c.ink,
                    fontSize: 12,
                    fontWeight: FontWeight.w700,
                  ),
                ),
                const SizedBox(height: NoboSpace.sm),
                NoboButton(
                  label: selected ? 'Deselect' : 'Select',
                  size: NoboButtonSize.small,
                  variant: selected
                      ? NoboButtonVariant.tonal
                      : NoboButtonVariant.primary,
                  expand: true,
                  onPressed: onSelect,
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}

// ---------------------------------------------------------------------------
// 4. Your Reference Library
// ---------------------------------------------------------------------------

/// The web's "Your Reference Library": pick which of the account's own designs
/// this creative is built from, or let the AI compose the layout.
Future<void> showReferenceLibrarySheet(BuildContext context) {
  return showNoboSheet<void>(
    context: context,
    builder: (BuildContext ctx) => const _ReferenceLibrarySheet(),
  );
}

class _ReferenceLibrarySheet extends ConsumerStatefulWidget {
  const _ReferenceLibrarySheet();

  @override
  ConsumerState<_ReferenceLibrarySheet> createState() =>
      _ReferenceLibrarySheetState();
}

class _ReferenceLibrarySheetState
    extends ConsumerState<_ReferenceLibrarySheet> {
  final TextEditingController _query = TextEditingController();

  @override
  void dispose() {
    _query.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final CreationState state = ref.watch(creationProvider);
    final CreationController controller = ref.read(creationProvider.notifier);
    final AsyncValue<List<CreationReference>> async = ref.watch(
      creationReferencesProvider,
    );
    final List<CreationReference> all =
        async.value ?? const <CreationReference>[];
    final bool autoSelected = state.activeReferenceUrl == null;
    final String query = _query.text.trim().toLowerCase();
    final List<CreationReference> shown = query.isEmpty
        ? all
        : all
              .where(
                (CreationReference reference) =>
                    reference.categoryLabel.toLowerCase().contains(query) ||
                    reference.category.toLowerCase().contains(query),
              )
              .toList(growable: false);

    return Column(
      mainAxisSize: MainAxisSize.min,
      children: <Widget>[
        Padding(
          padding: const EdgeInsets.fromLTRB(
            NoboSpace.gutter,
            NoboSpace.md,
            NoboSpace.sm,
            0,
          ),
          child: Row(
            children: <Widget>[
              Icon(Icons.auto_awesome, size: 18, color: c.primary),
              const SizedBox(width: NoboSpace.sm),
              Expanded(
                child: Text(
                  'Your Reference Library',
                  style: NoboType.headline.copyWith(color: c.ink, fontSize: 18),
                ),
              ),
              NoboBadge(count: all.length, color: c.primary),
              NoboIconButton(
                icon: Icons.close_rounded,
                tooltip: 'Close',
                onPressed: () => Navigator.of(context).pop(),
              ),
            ],
          ),
        ),
        Padding(
          padding: const EdgeInsets.fromLTRB(
            NoboSpace.gutter,
            0,
            NoboSpace.gutter,
            NoboSpace.md,
          ),
          child: Text(
            'Pick one of the designs you uploaded, or let the AI compose the '
            'layout from your brand kit.',
            style: NoboType.caption.copyWith(color: c.inkSecondary),
          ),
        ),
        Padding(
          padding: const EdgeInsets.fromLTRB(
            NoboSpace.gutter,
            0,
            NoboSpace.gutter,
            NoboSpace.md,
          ),
          child: NoboTextField(
            controller: _query,
            hint: 'Search your references…',
            prefixIcon: Icons.search_rounded,
            onChanged: (String _) => setState(() {}),
            suffix: _query.text.isEmpty
                ? null
                : NoboIconButton(
                    icon: Icons.close_rounded,
                    size: 32,
                    tooltip: 'Clear search',
                    onPressed: () {
                      _query.clear();
                      setState(() {});
                    },
                  ),
          ),
        ),
        Flexible(
          child: async.isLoading
              ? const Padding(
                  padding: EdgeInsets.all(NoboSpace.gutter),
                  child: _GridSkeleton(),
                )
              : async.hasError
              ? Padding(
                  padding: const EdgeInsets.all(NoboSpace.gutter),
                  child: WebSectionError(
                    error: async.error!,
                    title: 'Your reference library could not be loaded',
                    onRetry: () => ref.invalidate(creationReferencesProvider),
                  ),
                )
              : ListView(
                  padding: const EdgeInsets.fromLTRB(
                    NoboSpace.gutter,
                    0,
                    NoboSpace.gutter,
                    NoboSpace.base,
                  ),
                  children: <Widget>[
                    if (query.isEmpty)
                      _AutoLayoutCard(
                        selected: autoSelected,
                        onTap: () {
                          controller.resetReference();
                          Navigator.of(context).pop();
                          creationSnack(context, 'Applied Auto AI Layout 🪄');
                        },
                      ),
                    if (shown.isEmpty) ...<Widget>[
                      NoboEmptyState(
                        title: 'No references of your own yet',
                        message:
                            'Creatives are built from the references you upload, '
                            'your brand kit and your own product data. Upload a '
                            'design you like and it will be used.',
                        icon: Icons.dashboard_customize_outlined,
                        actionLabel: 'Upload a reference',
                        onAction: () => unawaited(_uploadStyle(context, ref)),
                      ),
                    ] else
                      for (int i = 0; i < shown.length; i++)
                        Padding(
                          padding: const EdgeInsets.only(bottom: NoboSpace.md),
                          child: _LibraryRow(
                            reference: shown[i],
                            index: i,
                            selected:
                                state.referenceId == shown[i].id ||
                                state.referenceUrl == shown[i].url,
                            onPreview: () => unawaited(
                              showImagePreviewModal(
                                context: context,
                                url: shown[i].url,
                                title:
                                    'Your reference ${shown[i].categoryLabel}',
                              ),
                            ),
                            onSelect: () {
                              controller.setLibraryReference(shown[i]);
                              Navigator.of(context).pop();
                              creationSnack(
                                context,
                                'Selected your own reference 💎',
                              );
                            },
                          ),
                        ),
                  ],
                ),
        ),
        DecoratedBox(
          decoration: BoxDecoration(
            border: Border(top: BorderSide(color: c.hairline)),
          ),
          child: Padding(
            padding: const EdgeInsets.fromLTRB(
              NoboSpace.gutter,
              NoboSpace.md,
              NoboSpace.gutter,
              NoboSpace.base,
            ),
            child: Row(
              children: <Widget>[
                Expanded(
                  child: NoboButton(
                    label: 'Gallery',
                    icon: Icons.photo_library_outlined,
                    size: NoboButtonSize.small,
                    variant: NoboButtonVariant.ghost,
                    onPressed: () {
                      Navigator.of(context).pop();
                      unawaited(showStyleGallerySheet(context));
                    },
                  ),
                ),
                if (state.activeReferenceUrl != null)
                  Expanded(
                    child: NoboButton(
                      label: 'Reset to Auto',
                      size: NoboButtonSize.small,
                      variant: NoboButtonVariant.ghost,
                      onPressed: () {
                        controller.resetReference();
                        Navigator.of(context).pop();
                        creationSnack(context, 'Applied Auto AI Layout 🪄');
                      },
                    ),
                  ),
                const SizedBox(width: NoboSpace.sm),
                NoboButton(
                  label: 'Done',
                  size: NoboButtonSize.small,
                  onPressed: () => Navigator.of(context).pop(),
                ),
              ],
            ),
          ),
        ),
      ],
    );
  }

  Future<void> _uploadStyle(BuildContext context, WidgetRef ref) async {
    final CreationController controller = ref.read(creationProvider.notifier);
    try {
      final List<PickedCreationPhoto> picked = await pickCreationPhotos();
      if (picked.isEmpty || !context.mounted) return;
      final String url = await ref
          .read(workspaceRepositoryProvider)
          .uploadAsset(
            bytes: picked.first.bytes,
            fileName: 'reference-${DateTime.now().millisecondsSinceEpoch}.jpg',
            contentType: picked.first.mime,
            folder: 'references',
          );
      if (!context.mounted) return;
      controller.setUploadedStyle(url, name: picked.first.name);
      Navigator.of(context).pop();
      creationSnack(context, 'Applied reference style! 💎');
    } catch (_) {
      if (!context.mounted) return;
      creationSnack(context, 'That reference could not be uploaded.');
    }
  }
}

class _AutoLayoutCard extends StatelessWidget {
  const _AutoLayoutCard({required this.selected, required this.onTap});

  final bool selected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Padding(
      padding: const EdgeInsets.only(bottom: NoboSpace.md),
      child: NoboCard(
        onTap: onTap,
        color: selected ? c.primaryWash : null,
        child: Row(
          children: <Widget>[
            Container(
              width: 40,
              height: 40,
              decoration: BoxDecoration(
                color: c.primary,
                borderRadius: NoboRadius.rMd,
              ),
              child: Icon(Icons.auto_awesome, size: 20, color: c.onPrimary),
            ),
            const SizedBox(width: NoboSpace.md),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                mainAxisSize: MainAxisSize.min,
                children: <Widget>[
                  Row(
                    children: <Widget>[
                      const NoboPill(
                        label: 'Default AI',
                        tone: NoboPillTone.brand,
                        dense: true,
                      ),
                      if (selected) ...<Widget>[
                        const SizedBox(width: 6),
                        Icon(
                          Icons.check_circle_outline,
                          size: 13,
                          color: c.primary,
                        ),
                        const SizedBox(width: 3),
                        Text(
                          'Active',
                          style: NoboType.caption.copyWith(
                            color: c.primary,
                            fontSize: 10,
                            fontWeight: FontWeight.w600,
                          ),
                        ),
                      ],
                    ],
                  ),
                  const SizedBox(height: 4),
                  Text(
                    'Auto AI Layout',
                    style: NoboType.label.copyWith(
                      color: c.ink,
                      fontWeight: FontWeight.w700,
                    ),
                  ),
                  const SizedBox(height: 2),
                  Text(
                    'AI dynamically crafts the optimal composition & typography '
                    'tailored to your product.',
                    style: NoboType.caption.copyWith(
                      color: c.inkSecondary,
                      height: 1.4,
                    ),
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

class _LibraryRow extends StatelessWidget {
  const _LibraryRow({
    required this.reference,
    required this.index,
    required this.selected,
    required this.onPreview,
    required this.onSelect,
  });

  final CreationReference reference;
  final int index;
  final bool selected;
  final VoidCallback onPreview;
  final VoidCallback onSelect;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return NoboCard(
      padding: EdgeInsets.zero,
      radius: NoboRadius.lg,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Stack(
            children: <Widget>[
              AspectRatio(
                aspectRatio: 4 / 3,
                child: NoboMediaTile(
                  source: reference.url,
                  radius: 0,
                  aspectRatio: 4 / 3,
                ),
              ),
              Positioned(
                top: NoboSpace.sm,
                left: NoboSpace.sm,
                child: NoboPill(
                  label: reference.category.toUpperCase(),
                  tone: NoboPillTone.neutral,
                  dense: true,
                ),
              ),
              Positioned(
                top: NoboSpace.sm,
                right: NoboSpace.sm,
                child: NoboIconButton(
                  icon: Icons.visibility_outlined,
                  size: 32,
                  tooltip: 'Preview Full Size',
                  onPressed: onPreview,
                ),
              ),
            ],
          ),
          Padding(
            padding: const EdgeInsets.all(NoboSpace.md),
            child: Row(
              children: <Widget>[
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    mainAxisSize: MainAxisSize.min,
                    children: <Widget>[
                      Text(
                        'Your reference ${index + 1}',
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: NoboType.label.copyWith(
                          color: c.ink,
                          fontSize: 12,
                          fontWeight: FontWeight.w700,
                        ),
                      ),
                      const SizedBox(height: 2),
                      Text(
                        'Uploaded by you',
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                        style: NoboType.caption.copyWith(color: c.inkTertiary),
                      ),
                    ],
                  ),
                ),
                const SizedBox(width: NoboSpace.sm),
                NoboButton(
                  label: selected ? 'Selected Style' : 'Select Template',
                  icon: selected ? Icons.check_rounded : null,
                  size: NoboButtonSize.small,
                  variant: selected
                      ? NoboButtonVariant.primary
                      : NoboButtonVariant.tonal,
                  onPressed: onSelect,
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}

// ---------------------------------------------------------------------------
// Shared bits
// ---------------------------------------------------------------------------

class _GridSkeleton extends StatelessWidget {
  const _GridSkeleton();

  @override
  Widget build(BuildContext context) {
    return GridView.builder(
      padding: const EdgeInsets.all(NoboSpace.gutter),
      physics: const NeverScrollableScrollPhysics(),
      gridDelegate: const SliverGridDelegateWithFixedCrossAxisCount(
        crossAxisCount: 2,
        mainAxisSpacing: NoboSpace.md,
        crossAxisSpacing: NoboSpace.md,
        childAspectRatio: 0.85,
      ),
      itemCount: 6,
      itemBuilder: (BuildContext ctx, int i) =>
          const NoboSkeleton(height: double.infinity, radius: NoboRadius.lg),
    );
  }
}
