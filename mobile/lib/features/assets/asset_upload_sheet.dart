import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:image_picker/image_picker.dart';

import '../../core/design/nobo_colors.dart';
import '../../core/design/nobo_metrics.dart';
import '../../core/design/nobo_type.dart';
import '../../core/ui/adaptive.dart';
import '../../core/ui/controls.dart';
import '../../data/models/asset.dart' show AssetKind;
import '../../data/repositories/auth_repository.dart';
import '../pwa/agent_attachments.dart';
import '../shared/selects.dart';
import 'asset_library_data.dart';
import 'asset_library_models.dart';

/// One file waiting to be uploaded, with the choices made for it.
@immutable
class UploadIntent {
  const UploadIntent({
    required this.file,
    this.projectId,
    this.instructions,
  });

  final XFile file;
  final String? projectId;
  final String? instructions;

  /// `''` clears the choice, which is why this does not use `??` on emptiness.
  UploadIntent copyWith({String? projectId, String? instructions}) {
    return UploadIntent(
      file: file,
      projectId: projectId ?? this.projectId,
      instructions: instructions ?? this.instructions,
    );
  }

  String? get cleanProjectId {
    final String value = (projectId ?? '').trim();
    return value.isEmpty ? null : value;
  }

  String? get cleanInstructions {
    final String value = (instructions ?? '').trim();
    return value.isEmpty ? null : value;
  }
}

/// The web app's largest permitted upload — 1 GB, images and video alike.
const int kMaxUploadBytes = 1024 * 1024 * 1024;

/// What an upload session did, for the screen that started it.
@immutable
class UploadOutcome {
  const UploadOutcome({required this.uploaded, required this.problems});

  final int uploaded;
  final List<String> problems;
}

/// The web page's "Asset Upload Settings" modal.
///
/// Every file keeps its own product and copywriting instruction, and one row at
/// the top applies a choice to all of them at once — the same quick-apply the
/// web modal offers, because configuring eight files one at a time is the reason
/// people give up and upload them unlinked.
///
/// The upload runs here rather than after the sheet closes: the owner watches
/// each file land, which is the only feedback this flow has.
Future<UploadOutcome?> showAssetUploadSheet({
  required BuildContext context,
  required List<XFile> files,
}) {
  return showNoboSheet<UploadOutcome>(
    context: context,
    expand: true,
    isDismissible: false,
    builder: (BuildContext ctx) => _UploadSheet(files: files),
  );
}

class _UploadSheet extends ConsumerStatefulWidget {
  const _UploadSheet({required this.files});

  final List<XFile> files;

  @override
  ConsumerState<_UploadSheet> createState() => _UploadSheetState();
}

class _UploadSheetState extends ConsumerState<_UploadSheet> {
  late final List<UploadIntent> _items = <UploadIntent>[
    for (final XFile file in widget.files) UploadIntent(file: file),
  ];
  late final Map<int, TextEditingController> _instructionFields =
      <int, TextEditingController>{
        for (int i = 0; i < widget.files.length; i++)
          i: TextEditingController(),
      };

  final TextEditingController _bulkInstructions = TextEditingController();

  String? _bulkProjectId;
  bool _uploading = false;
  String? _progress;
  final Map<String, int> _sizes = <String, int>{};

  @override
  void initState() {
    super.initState();
    unawaited(_measure());
  }

  @override
  void dispose() {
    _bulkInstructions.dispose();
    for (final TextEditingController field in _instructionFields.values) {
      field.dispose();
    }
    super.dispose();
  }

  /// Reads each file's size once, so the sheet can show it and refuse a huge
  /// file before a byte is uploaded.
  Future<void> _measure() async {
    for (final UploadIntent item in _items) {
      try {
        final int bytes = await item.file.length();
        if (!mounted) return;
        setState(() => _sizes[item.file.path] = bytes);
      } catch (_) {
        // A size that cannot be read is not fatal; the upload will report it.
      }
    }
  }

  void _applyToAll({String? projectId, String? instructions}) {
    setState(() {
      for (int i = 0; i < _items.length; i++) {
        _items[i] = _items[i].copyWith(
          projectId: projectId,
          instructions: instructions,
        );
      }
    });
  }

  Future<void> _start() async {
    final AssetLibraryApi api = ref.read(assetLibraryApiProvider);
    int uploaded = 0;
    final List<String> problems = <String>[];

    setState(() {
      _uploading = true;
      _progress = null;
    });

    for (int i = 0; i < _items.length; i++) {
      final UploadIntent item = _items[i];
      final String name = item.file.name;
      if (!mounted) return;
      setState(
        () => _progress = 'Uploading ${i + 1} of ${_items.length} · $name',
      );
      try {
        final int bytes = await item.file.length();
        if (bytes > kMaxUploadBytes) {
          problems.add(
            '“$name” is too large — videos and photos up to 1 GB only.',
          );
          continue;
        }

        final AssetMediaKind kind = _kindOf(item.file);
        if (kind.isDocument) {
          problems.add(
            '“$name” is a document. Documents are attached to a product from '
            'the product media panel, not from the library.',
          );
          continue;
        }

        final String contentType = _contentTypeFor(name, kind);
        final bool video = kind.isVideo;

        // Videos go to `temp/raw-videos` and are transcoded and registered by
        // the server; images are registered here directly. This is the same
        // split the web app's upload queue makes.
        final String url = await api.repository.uploadAsset(
          bytes: await item.file.readAsBytes(),
          fileName: name,
          contentType: contentType,
          folder: video ? 'temp/raw-videos' : 'library',
        );

        if (video) {
          await api.compressVideo(
            tempUrl: url,
            fileName: name,
            contentType: contentType,
            bytes: bytes,
            projectId: item.cleanProjectId,
            instructions: item.cleanInstructions,
          );
        } else {
          await api.repository.createAssetRow(
            url: url,
            kind: AssetKind.image,
            projectId: item.cleanProjectId,
            caption: 'Uploaded: $name',
            extraMetadata: <String, dynamic>{
              'custom_instructions': item.cleanInstructions,
            },
          );
        }
        uploaded += 1;
      } catch (e) {
        problems.add('“$name” — ${mapError(e).message}');
      }
    }

    if (!mounted) return;
    setState(() {
      _uploading = false;
      _progress = null;
    });
    Navigator.of(context).pop(
      UploadOutcome(uploaded: uploaded, problems: problems),
    );
  }

  /// Which kind a picked file is: extension first, then the picker's MIME type.
  AssetMediaKind _kindOf(XFile file) {
    final AssetMediaKind? fromName = mediaKindOf(file.name);
    if (fromName != null) return fromName;
    return (file.mimeType ?? '').startsWith('video/')
        ? AssetMediaKind.video
        : AssetMediaKind.image;
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;

    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: <Widget>[
        NoboSheetHeader(
          title: 'Asset upload settings',
          subtitle:
              '${_items.length} file${_items.length == 1 ? '' : 's'} ready to upload',
          onClose: _uploading ? null : () => Navigator.of(context).pop(),
        ),
        Divider(height: 1, color: c.hairline),
        Flexible(
          child: ListView(
            padding: const EdgeInsets.fromLTRB(
              NoboSpace.gutter,
              NoboSpace.base,
              NoboSpace.gutter,
              NoboSpace.base,
            ),
            children: <Widget>[
              Container(
                padding: const EdgeInsets.all(NoboSpace.base),
                decoration: BoxDecoration(
                  color: c.surfaceSunken,
                  borderRadius: NoboRadius.rLg,
                  border: Border.all(color: c.border),
                ),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: <Widget>[
                    Text(
                      '⚡ QUICK APPLY TO ALL FILES',
                      style: NoboType.micro.copyWith(color: c.inkSecondary),
                    ),
                    const SizedBox(height: NoboSpace.sm),
                    ProductSearchableSelect(
                      value: _bulkProjectId,
                      hint: 'No product (unlinked)',
                      enabled: !_uploading,
                      onChanged: (CatalogueItem? item) {
                        setState(() => _bulkProjectId = item?.id);
                        _applyToAll(projectId: item?.id ?? '');
                      },
                    ),
                    const SizedBox(height: NoboSpace.sm),
                    NoboTextField(
                      controller: _bulkInstructions,
                      hint: 'Copywriting instruction for all…',
                      enabled: !_uploading,
                      onChanged: (String value) =>
                          _applyToAll(instructions: value),
                    ),
                  ],
                ),
              ),
              const SizedBox(height: NoboSpace.base),
              Text(
                'CONFIGURE EACH ASSET (${_items.length})',
                style: NoboType.micro.copyWith(color: c.inkTertiary),
              ),
              const SizedBox(height: NoboSpace.sm),
              for (int i = 0; i < _items.length; i++)
                Padding(
                  padding: const EdgeInsets.only(bottom: NoboSpace.sm),
                  child: _fileCard(context, i),
                ),
              if (_progress != null) ...<Widget>[
                const SizedBox(height: NoboSpace.sm),
                NoboPill(label: _progress!, tone: NoboPillTone.brand),
              ],
            ],
          ),
        ),
        Divider(height: 1, color: c.hairline),
        Padding(
          padding: const EdgeInsets.all(NoboSpace.gutter),
          child: Row(
            children: <Widget>[
              Expanded(
                child: NoboButton(
                  label: 'Cancel',
                  variant: NoboButtonVariant.ghost,
                  expand: true,
                  onPressed: _uploading
                      ? null
                      : () => Navigator.of(context).pop(),
                ),
              ),
              const SizedBox(width: NoboSpace.sm),
              Expanded(
                child: NoboButton(
                  label: 'Start upload (${_items.length})',
                  expand: true,
                  loading: _uploading,
                  onPressed: _uploading ? null : () => unawaited(_start()),
                ),
              ),
            ],
          ),
        ),
      ],
    );
  }

  Widget _fileCard(BuildContext context, int index) {
    final NoboColors c = context.nobo;
    final UploadIntent item = _items[index];
    final int? bytes = _sizes[item.file.path];
    final bool video = _kindOf(item.file).isVideo;

    return Container(
      padding: const EdgeInsets.all(NoboSpace.md),
      decoration: BoxDecoration(
        color: c.surfaceSunken,
        borderRadius: NoboRadius.rLg,
        border: Border.all(color: c.border),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: <Widget>[
          Row(
            children: <Widget>[
              Icon(
                video ? Icons.movie_outlined : Icons.image_outlined,
                size: 15,
                color: c.primary,
              ),
              const SizedBox(width: 6),
              Expanded(
                child: Text(
                  item.file.name,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: NoboType.label.copyWith(color: c.ink, fontSize: 12.5),
                ),
              ),
              const SizedBox(width: NoboSpace.sm),
              Text(
                bytes == null ? '…' : megabytesLabel(bytes),
                style: NoboType.caption.copyWith(
                  color: c.inkTertiary,
                  fontSize: 11,
                ),
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.sm),
          Text(
            'MAPPED PRODUCT',
            style: NoboType.micro.copyWith(color: c.inkTertiary, fontSize: 9),
          ),
          const SizedBox(height: NoboSpace.xs),
          ProductSearchableSelect(
            value: item.projectId,
            hint: 'No product linked (upload as-is)',
            enabled: !_uploading,
            onChanged: (CatalogueItem? picked) => setState(() {
              _items[index] = _items[index].copyWith(
                projectId: picked?.id ?? '',
              );
            }),
          ),
          const SizedBox(height: NoboSpace.sm),
          NoboTextField(
            controller: _instructionFields[index]!,
            enabled: !_uploading,
            hint: 'Custom instructions for this asset (optional)…',
            onChanged: (String value) => setState(() {
              _items[index] = _items[index].copyWith(instructions: value);
            }),
          ),
        ],
      ),
    );
  }
}

String _contentTypeFor(String name, AssetMediaKind kind) {
  final String extension = extensionOf(name);
  if (extension.isEmpty) {
    return switch (kind) {
      AssetMediaKind.image => 'image/jpeg',
      AssetMediaKind.video => 'video/mp4',
      AssetMediaKind.document => 'application/pdf',
    };
  }
  return switch (kind) {
    AssetMediaKind.image => 'image/$extension',
    AssetMediaKind.video => 'video/$extension',
    AssetMediaKind.document => 'application/octet-stream',
  };
}
