import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:image_picker/image_picker.dart';

import '../../core/design/nobo_colors.dart';
import '../../core/design/nobo_metrics.dart';
import '../../core/design/nobo_type.dart';
import '../../core/providers.dart';
import '../../core/utils/json.dart';
import '../../data/workspace_source.dart';

/// Something attached to an agent message.
///
/// Three kinds, because the web app's composer offers three different ones and
/// they mean different things to the agent:
///
///  * [AgentAttachmentKind.file] — a new reference the owner just picked. It is
///    uploaded to R2 first, then described in the prompt by name and URL.
///  * [AgentAttachmentKind.asset] — a creative that already exists in the
///    workspace library. Nothing is uploaded; the URL is already public.
///  * [AgentAttachmentKind.catalogue] — a catalogue/inventory row. This carries
///    an **id**, which is the only thing every downstream tool (creative prompts,
///    campaign launches, per-item rules) actually keys on.
@immutable
class AgentAttachment {
  const AgentAttachment({
    required this.kind,
    required this.label,
    this.subtitle,
    this.url,
    this.id,
    this.mimeType,
    this.sizeBytes,
    this.localPath,
  });

  final AgentAttachmentKind kind;
  final String label;
  final String? subtitle;
  final String? url;
  final String? id;
  final String? mimeType;
  final int? sizeBytes;

  /// Set only for a just-picked file that has not been uploaded yet.
  final String? localPath;

  bool get needsUpload =>
      kind == AgentAttachmentKind.file && url == null && localPath != null;

  IconData get icon => switch (kind) {
    AgentAttachmentKind.catalogue => Icons.inventory_2_outlined,
    AgentAttachmentKind.asset => Icons.perm_media_outlined,
    AgentAttachmentKind.file => Icons.attach_file_rounded,
  };
}

enum AgentAttachmentKind { file, asset, catalogue }

/// The prompt header the web app's `buildAttachmentPrompt` produces.
///
/// The engine parses this rather than a structured field, so the exact shape
/// matters: a `[Attached File: …]` line, an optional `URL:` line, a blank line,
/// then `Instruction:` and whatever the owner typed.
String buildAttachmentPrompt(
  AgentAttachment attachment,
  String instruction, {
  String fallback = 'Please inspect this file and help me process it.',
}) {
  final String type = attachment.mimeType ?? attachment.kind.name;
  final List<String> lines = <String>[
    '[Attached File: ${attachment.label} ($type)]',
    if (attachment.url != null) 'URL: ${attachment.url}',
    if (attachment.id != null) 'Catalogue ID: ${attachment.id}',
    '',
    'Instruction: ${instruction.trim().isEmpty ? fallback : instruction.trim()}',
  ];
  return lines.join('\n');
}

/// Appends catalogue context to an outgoing prompt.
///
/// The web app's `withCatalogue` does the same thing: the agent is told which
/// rows the owner was pointing at, by id, so it never has to guess a search term.
String withCatalogueContext(String prompt, List<AgentAttachment> catalogue) {
  if (catalogue.isEmpty) return prompt;
  final String rows = catalogue
      .map((AgentAttachment a) => '- ${a.label} (id: ${a.id})')
      .join('\n');
  return '$prompt\n\n[Catalogue context — these exact items:]\n$rows';
}

// ---------------------------------------------------------------------------
// Catalogue (inventory) data
// ---------------------------------------------------------------------------

/// One row of the catalogue, as the picker shows it.
@immutable
class CatalogueItem {
  const CatalogueItem({
    required this.id,
    required this.title,
    this.subtitle,
  });

  final String id;
  final String title;
  final String? subtitle;

  factory CatalogueItem.fromJson(Map<String, dynamic> json) {
    // The endpoint has returned a bare array, `{properties: []}` and
    // `{inventory: []}` at different times; the row itself is the catalogue
    // record, so read the obvious display fields defensively.
    return CatalogueItem(
      id: jStrOr(json['id']),
      title: jStrOr(
        json['title'] ?? json['name'] ?? json['product_name'],
        'Untitled item',
      ),
      subtitle: jStr(json['address'] ?? json['category'] ?? json['price']),
    );
  }
}

/// The catalogue, from the same `/api/inventory` endpoint the Catalogue tab and
/// the web picker use — so the picker can never show a different catalogue from
/// the one the owner browses.
final FutureProvider<List<CatalogueItem>> catalogueItemsProvider =
    FutureProvider<List<CatalogueItem>>((Ref ref) async {
      if (ref.watch(demoModeProvider)) return const <CatalogueItem>[];
      try {
        final Map<String, dynamic> body = await ref
            .watch(noboHttpProvider)
            .getJson('/api/inventory');
        final Object? rows =
            body['properties'] ?? body['inventory'] ?? body['items'] ?? body;
        if (rows is! List) return const <CatalogueItem>[];
        return rows
            .whereType<Map<String, dynamic>>()
            .map(CatalogueItem.fromJson)
            .where((CatalogueItem i) => i.id.isNotEmpty)
            .toList(growable: false);
      } catch (_) {
        return const <CatalogueItem>[];
      }
    }, name: 'catalogueItems');

// ---------------------------------------------------------------------------
// Pickers
// ---------------------------------------------------------------------------

/// Bottom sheet listing the workspace asset library.
///
/// Mirrors the web app's FileManagerDrawer as far as a phone needs it: pick an
/// existing creative instead of leaving the conversation to go find it.
///
/// No `WidgetRef` is passed in on purpose. Watching a provider through another
/// widget's ref registers the dependency on *that* widget's element, so this
/// sheet would never be rebuilt when the data arrived and would sit on its
/// loading spinner forever. A `ConsumerWidget` gets its own ref and its own
/// rebuild.
Future<AgentAttachment?> showAssetPickerSheet({
  required BuildContext context,
}) {
  return showModalBottomSheet<AgentAttachment>(
    context: context,
    isScrollControlled: true,
    backgroundColor: Colors.transparent,
    builder: (BuildContext ctx) => const _AssetPickerSheet(),
  );
}

class _AssetPickerSheet extends ConsumerWidget {
  const _AssetPickerSheet();

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final NoboColors c = context.nobo;
    final AsyncValue<List<AssetSeed>> async = ref.watch(assetsProvider);
    final List<AssetSeed> assets = (async.value ?? const <AssetSeed>[])
        .where((AssetSeed a) => a.playable != null)
        .toList(growable: false);

    return _SheetShell(
      title: 'Your asset library',
      subtitle: 'Pick a creative already in this workspace.',
      child: SizedBox(
        height: MediaQuery.sizeOf(context).height * 0.55,
        child: async.isLoading
            ? const Center(child: CircularProgressIndicator(strokeWidth: 2))
            : assets.isEmpty
            ? Padding(
                padding: const EdgeInsets.all(NoboSpace.xl),
                child: Text(
                  'No finished assets yet. Generate one in Creation, then attach '
                  'it here.',
                  style: NoboType.body.copyWith(color: c.inkSecondary),
                ),
              )
            : ListView.separated(
                padding: const EdgeInsets.fromLTRB(
                  NoboSpace.gutter,
                  0,
                  NoboSpace.gutter,
                  NoboSpace.xl,
                ),
                itemCount: assets.length,
                separatorBuilder: (_, _) => Divider(height: 1, color: c.hairline),
                itemBuilder: (BuildContext ctx, int i) {
                  final AssetSeed a = assets[i];
                  return ListTile(
                    contentPadding: EdgeInsets.zero,
                    leading: Container(
                      width: 44,
                      height: 44,
                      decoration: BoxDecoration(
                        color: c.surfaceSunken,
                        borderRadius: BorderRadius.circular(NoboRadius.sm),
                      ),
                      child: Icon(
                        a.isVideo
                            ? Icons.play_circle_outline_rounded
                            : Icons.image_outlined,
                        size: 20,
                        color: c.inkSecondary,
                      ),
                    ),
                    title: Text(
                      a.title ?? (a.isVideo ? 'Video' : 'Image'),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: NoboType.body.copyWith(color: c.ink),
                    ),
                    subtitle: Text(
                      a.isVideo ? 'Video' : 'Image',
                      style: NoboType.caption.copyWith(color: c.inkTertiary),
                    ),
                    trailing: Icon(
                      Icons.add_circle_outline_rounded,
                      size: 19,
                      color: c.primary,
                    ),
                    onTap: () => Navigator.of(ctx).pop(
                      AgentAttachment(
                        kind: AgentAttachmentKind.asset,
                        label: a.title ?? 'Asset ${a.id}',
                        subtitle: a.isVideo ? 'Video' : 'Image',
                        url: a.playable,
                        mimeType: a.isVideo ? 'video' : 'image',
                      ),
                    ),
                  );
                },
              ),
      ),
    );
  }
}

/// Bottom sheet for attaching catalogue rows as context.
Future<List<AgentAttachment>?> showCataloguePickerSheet({
  required BuildContext context,
  required List<AgentAttachment> selected,
}) {
  return showModalBottomSheet<List<AgentAttachment>>(
    context: context,
    isScrollControlled: true,
    backgroundColor: Colors.transparent,
    builder: (BuildContext ctx) => _CataloguePickerSheet(initial: selected),
  );
}

class _CataloguePickerSheet extends ConsumerStatefulWidget {
  const _CataloguePickerSheet({required this.initial});

  final List<AgentAttachment> initial;

  @override
  ConsumerState<_CataloguePickerSheet> createState() =>
      _CataloguePickerSheetState();
}

class _CataloguePickerSheetState extends ConsumerState<_CataloguePickerSheet> {
  late final Set<String> _chosen = <String>{
    for (final AgentAttachment a in widget.initial)
      if (a.id != null) a.id!,
  };
  final TextEditingController _query = TextEditingController();

  @override
  void dispose() {
    _query.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final AsyncValue<List<CatalogueItem>> async = ref.watch(
      catalogueItemsProvider,
    );
    final List<CatalogueItem> all = async.value ?? const <CatalogueItem>[];
    final String q = _query.text.trim().toLowerCase();
    final List<CatalogueItem> shown = q.isEmpty
        ? all
        : all
              .where(
                (CatalogueItem i) =>
                    i.title.toLowerCase().contains(q) ||
                    (i.subtitle ?? '').toLowerCase().contains(q),
              )
              .toList(growable: false);

    return _SheetShell(
      title: 'Attach catalogue items',
      subtitle:
          'The agent gets these exact rows as context, not a search term it has '
          'to guess.',
      trailing: TextButton(
        onPressed: () {
          final List<AgentAttachment> out = <AgentAttachment>[
            for (final CatalogueItem i in all)
              if (_chosen.contains(i.id))
                AgentAttachment(
                  kind: AgentAttachmentKind.catalogue,
                  label: i.title,
                  subtitle: i.subtitle,
                  id: i.id,
                ),
          ];
          Navigator.of(context).pop(out);
        },
        child: Text(
          _chosen.isEmpty ? 'None' : 'Attach ${_chosen.length}',
          style: NoboType.label,
        ),
      ),
      child: Column(
        children: <Widget>[
          Padding(
            padding: const EdgeInsets.fromLTRB(
              NoboSpace.gutter,
              0,
              NoboSpace.gutter,
              NoboSpace.sm,
            ),
            child: TextField(
              controller: _query,
              onChanged: (_) => setState(() {}),
              style: NoboType.body.copyWith(color: c.ink),
              cursorColor: c.primary,
              decoration: InputDecoration(
                isDense: true,
                filled: true,
                fillColor: c.surfaceSunken,
                prefixIcon: Icon(
                  Icons.search_rounded,
                  size: 18,
                  color: c.inkTertiary,
                ),
                hintText: 'Search the catalogue',
                hintStyle: NoboType.body.copyWith(color: c.inkTertiary),
                border: const OutlineInputBorder(
                  borderRadius: NoboRadius.rMd,
                  borderSide: BorderSide.none,
                ),
              ),
            ),
          ),
          SizedBox(
            height: MediaQuery.sizeOf(context).height * 0.42,
            child: async.isLoading
                ? const Center(child: CircularProgressIndicator(strokeWidth: 2))
                : shown.isEmpty
                ? Padding(
                    padding: const EdgeInsets.all(NoboSpace.xl),
                    child: Text(
                      all.isEmpty
                          ? 'Your catalogue is empty. Add products in the '
                                'Catalogue tab first.'
                          : 'Nothing matches “${_query.text}”.',
                      style: NoboType.body.copyWith(color: c.inkSecondary),
                    ),
                  )
                : ListView.builder(
                    padding: const EdgeInsets.fromLTRB(
                      NoboSpace.gutter,
                      0,
                      NoboSpace.gutter,
                      NoboSpace.xl,
                    ),
                    itemCount: shown.length,
                    itemBuilder: (BuildContext ctx, int i) {
                      final CatalogueItem item = shown[i];
                      final bool on = _chosen.contains(item.id);
                      return CheckboxListTile(
                        value: on,
                        onChanged: (bool? v) => setState(() {
                          if (v == true) {
                            _chosen.add(item.id);
                          } else {
                            _chosen.remove(item.id);
                          }
                        }),
                        controlAffinity: ListTileControlAffinity.trailing,
                        contentPadding: EdgeInsets.zero,
                        activeColor: c.primary,
                        title: Text(
                          item.title,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: NoboType.body.copyWith(color: c.ink),
                        ),
                        subtitle: item.subtitle == null
                            ? null
                            : Text(
                                item.subtitle!,
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: NoboType.caption.copyWith(
                                  color: c.inkTertiary,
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

/// Shared chrome for the two pickers: grab handle, title, subtitle, optional
/// trailing action, then the body.
class _SheetShell extends StatelessWidget {
  const _SheetShell({
    required this.title,
    required this.subtitle,
    required this.child,
    this.trailing,
  });

  final String title;
  final String subtitle;
  final Widget child;
  final Widget? trailing;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Container(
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
            Padding(
              padding: const EdgeInsets.fromLTRB(
                NoboSpace.gutter,
                NoboSpace.base,
                NoboSpace.gutter,
                NoboSpace.md,
              ),
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: <Widget>[
                        Text(
                          title,
                          style: NoboType.subtitle.copyWith(color: c.ink),
                        ),
                        const SizedBox(height: 2),
                        Text(
                          subtitle,
                          style: NoboType.caption.copyWith(
                            color: c.inkSecondary,
                            height: 1.45,
                          ),
                        ),
                      ],
                    ),
                  ),
                  if (trailing != null) trailing!,
                ],
              ),
            ),
            child,
          ],
        ),
      ),
    );
  }
}

/// Picks a photo or video from the device and uploads it to R2.
///
/// The web app's attach button accepts any file. A phone's picker for arbitrary
/// documents needs a storage-access plugin; media is what this product actually
/// attaches (a reference photo, a clip to match), and `image_picker` does that
/// with no extra permission beyond the system photo picker.
Future<AgentAttachment?> pickAndUploadAttachment({
  required BuildContext context,
  required WidgetRef ref,
}) async {
  final XFile? picked = await ImagePicker().pickMedia();
  if (picked == null) return null;

  final String mime = picked.mimeType ?? '';
  final bool isVideo = mime.startsWith('video/');
  final List<int> bytes = await picked.readAsBytes();

  final String url = await ref
      .read(workspaceRepositoryProvider)
      .uploadAsset(
        bytes: bytes,
        fileName: picked.name,
        contentType: mime.isEmpty
            ? (isVideo ? 'video/mp4' : 'image/jpeg')
            : mime,
        folder: 'agent-attachments',
      );

  return AgentAttachment(
    kind: AgentAttachmentKind.file,
    label: picked.name,
    subtitle: isVideo ? 'Video' : 'Image',
    url: url,
    mimeType: mime.isEmpty ? (isVideo ? 'video' : 'image') : mime,
    sizeBytes: bytes.length,
  );
}
