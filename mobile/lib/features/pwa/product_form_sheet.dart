import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/design/nobo_colors.dart';
import '../../core/design/nobo_metrics.dart';
import '../../core/design/nobo_type.dart';
import '../../core/providers.dart';
import '../../core/ui/adaptive.dart';
import '../../data/repositories/auth_repository.dart';
import '../../data/workspace_source.dart';
import 'pwa_widgets.dart';

/// Create/edit form for a catalog product.
///
/// The field set is the web page's add/edit modal (`app/dashboard/page.tsx`),
/// minus the two controls that need a column this app cannot write: the internal
/// tags (a `configurations` JSON key) and the photo/video/PDF uploaders (which
/// upload to R2 in the browser — the native library does that from the Assets
/// tab, against the same products). Everything the modal can save is here:
/// title, details, YouTube URL, location, price, type, cover image and the
/// "Show on Custom Landing Page" switch.
///
/// Returns `true` when something was saved so the caller can refresh.
Future<bool?> showProductFormSheet({
  required BuildContext context,
  ProjectSeed? existing,
}) {
  return showNoboSheet<bool>(
    context: context,
    builder: (BuildContext ctx) => _ProductFormSheet(existing: existing),
  );
}

class _ProductFormSheet extends ConsumerStatefulWidget {
  const _ProductFormSheet({this.existing});

  final ProjectSeed? existing;

  @override
  ConsumerState<_ProductFormSheet> createState() => _ProductFormSheetState();
}

class _ProductFormSheetState extends ConsumerState<_ProductFormSheet> {
  late final TextEditingController _title = TextEditingController(
    text: widget.existing?.title ?? '',
  );
  late final TextEditingController _address = TextEditingController(
    text: widget.existing?.address ?? '',
  );
  late final TextEditingController _price = TextEditingController(
    text: _initialPrice(),
  );
  late final TextEditingController _type = TextEditingController(
    text: widget.existing?.type ?? '',
  );
  late final TextEditingController _description = TextEditingController(
    text: widget.existing?.description ?? '',
  );
  late final TextEditingController _image = TextEditingController(
    text: widget.existing?.cover ?? '',
  );

  /// The product's YouTube link. `ProjectSeed` is deliberately narrow, so this
  /// one column is read on demand when the sheet opens for an existing product
  /// — the same field the web modal prefills from `editProp.youtube_url`.
  final TextEditingController _youtube = TextEditingController();
  bool _youtubeTouched = false;

  late bool _onLandingPage = widget.existing?.onLandingPage ?? true;

  bool _saving = false;
  String? _error;

  /// `price` is stored as text; show only the numeric part back to the editor.
  String _initialPrice() {
    final String raw = widget.existing?.price ?? '';
    final String digits = raw.replaceAll(RegExp(r'[^0-9.]'), '');
    return digits;
  }

  @override
  void initState() {
    super.initState();
    final ProjectSeed? existing = widget.existing;
    if (existing != null) {
      _loadYoutube(existing.id);
    }
  }

  Future<void> _loadYoutube(String id) async {
    final String? url = await ref
        .read(workspaceRepositoryProvider)
        .projectYoutubeUrl(id);
    if (!mounted || url == null || _youtubeTouched) return;
    setState(() => _youtube.text = url);
  }

  @override
  void dispose() {
    _title.dispose();
    _address.dispose();
    _price.dispose();
    _type.dispose();
    _description.dispose();
    _image.dispose();
    _youtube.dispose();
    super.dispose();
  }

  Future<void> _save() async {
    final String title = _title.text.trim();
    if (title.isEmpty) {
      setState(() => _error = 'A product name is required.');
      return;
    }
    setState(() {
      _saving = true;
      _error = null;
    });

    final num? price = num.tryParse(_price.text.trim());
    final String? image = _image.text.trim().isEmpty
        ? null
        : _image.text.trim();

    try {
      final repo = ref.read(workspaceRepositoryProvider);
      final ProjectSeed? existing = widget.existing;
      if (existing == null) {
        await repo.createProject(
          title: title,
          address: _address.text,
          price: price,
          description: _description.text,
          propertyType: _type.text,
          imageUrl: image,
          youtubeUrl: _youtube.text,
          showOnLandingPage: _onLandingPage,
        );
      } else {
        await repo.updateProject(
          existing.id,
          title: title,
          address: _address.text,
          price: price,
          description: _description.text,
          propertyType: _type.text,
          imageUrl: image ?? '',
          youtubeUrl: _youtube.text,
          showOnLandingPage: _onLandingPage,
        );
      }
      if (!mounted) return;
      Navigator.of(context).pop(true);
    } on NoboFailure catch (e) {
      if (!mounted) return;
      setState(() {
        _error = e.message;
        _saving = false;
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final bool editing = widget.existing != null;

    return SingleChildScrollView(
      padding: EdgeInsets.fromLTRB(
        NoboSpace.gutter,
        NoboSpace.xs,
        NoboSpace.gutter,
        NoboSpace.lg + MediaQuery.viewInsetsOf(context).bottom,
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          NoboSheetHeader(
            title: editing ? 'Edit Product' : 'Add Product',
            subtitle: editing
                ? 'Update details, photos, or documents for this product'
                : 'Add a new property or product to your active inventory',
            onClose: () => Navigator.of(context).pop(false),
          ),
          const SizedBox(height: NoboSpace.sm),
          _Field(
            label: 'Title',
            controller: _title,
            hint: 'e.g. Luxury Villa Setup',
            required: true,
            textCapitalization: TextCapitalization.words,
          ),
          _Field(
            label: 'Details',
            controller: _description,
            hint: 'Features, pricing, or specifications…',
            maxLines: 4,
            textCapitalization: TextCapitalization.sentences,
          ),
          _Field(
            label: 'YouTube video URL',
            controller: _youtube,
            hint: 'e.g. https://www.youtube.com/watch?v=…',
            keyboardType: TextInputType.url,
            helper: 'Used for video creatives and the product page.',
            onChanged: (_) => _youtubeTouched = true,
          ),
          _Field(
            label: 'Location',
            controller: _address,
            hint: 'Sector 82, Mohali',
            textCapitalization: TextCapitalization.words,
          ),
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Expanded(
                child: _Field(
                  label: 'Price',
                  controller: _price,
                  hint: '8650000',
                  keyboardType: TextInputType.number,
                  inputFormatters: <TextInputFormatter>[
                    FilteringTextInputFormatter.allow(RegExp(r'[0-9.]')),
                  ],
                  helper: 'Numbers only — shown as ₹86.50 L.',
                ),
              ),
              const SizedBox(width: NoboSpace.sm),
              Expanded(
                child: _Field(
                  label: 'Type',
                  controller: _type,
                  hint: 'Premium floors',
                  textCapitalization: TextCapitalization.words,
                ),
              ),
            ],
          ),
          _Field(
            label: 'Cover image URL',
            controller: _image,
            hint: 'https://…',
            keyboardType: TextInputType.url,
            helper: 'Leave blank to use your brand logo.',
          ),
          PwaCard(
            padding: const EdgeInsets.symmetric(
              horizontal: NoboSpace.md,
              vertical: NoboSpace.xxs,
            ),
            child: Row(
              children: <Widget>[
                Icon(
                  Icons.grid_view_outlined,
                  size: 16,
                  color: c.inkTertiary,
                ),
                const SizedBox(width: NoboSpace.sm),
                Expanded(
                  child: Text(
                    'Show on Custom Landing Page',
                    style: NoboType.label.copyWith(color: c.ink),
                  ),
                ),
                SizedBox(
                  width: 46,
                  child: Switch(
                    value: _onLandingPage,
                    onChanged: (bool v) =>
                        setState(() => _onLandingPage = v),
                    activeThumbColor: Colors.white,
                    activeTrackColor: c.primary,
                    inactiveThumbColor: Colors.white,
                    inactiveTrackColor: c.surfaceSunken,
                    materialTapTargetSize: MaterialTapTargetSize.shrinkWrap,
                  ),
                ),
              ],
            ),
          ),
          if (_error != null) ...<Widget>[
            const SizedBox(height: NoboSpace.sm),
            Container(
              padding: const EdgeInsets.all(NoboSpace.md),
              decoration: BoxDecoration(
                color: c.dangerWash,
                borderRadius: NoboRadius.rSm,
              ),
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Icon(
                    Icons.error_outline_rounded,
                    size: 15,
                    color: c.danger,
                  ),
                  const SizedBox(width: NoboSpace.sm),
                  Expanded(
                    child: Text(
                      _error!,
                      style: NoboType.caption.copyWith(color: c.danger),
                    ),
                  ),
                ],
              ),
            ),
          ],
          const SizedBox(height: NoboSpace.base),
          PwaPrimaryButton(
            label: editing ? 'Save Changes' : 'Save Product',
            icon: editing ? Icons.check_rounded : Icons.add_rounded,
            loading: _saving,
            onPressed: _saving ? null : _save,
          ),
          const SizedBox(height: NoboSpace.md),
        ],
      ),
    );
  }
}

class _Field extends StatelessWidget {
  const _Field({
    required this.label,
    required this.controller,
    this.hint,
    this.helper,
    this.maxLines = 1,
    this.keyboardType,
    this.inputFormatters,
    this.textCapitalization = TextCapitalization.none,
    this.required = false,
    this.onChanged,
  });

  final String label;
  final TextEditingController controller;
  final String? hint;
  final String? helper;
  final int maxLines;
  final TextInputType? keyboardType;
  final List<TextInputFormatter>? inputFormatters;
  final TextCapitalization textCapitalization;
  final bool required;
  final ValueChanged<String>? onChanged;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Padding(
      padding: const EdgeInsets.only(bottom: NoboSpace.sm),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Flexible(
                child: Text(
                  label.toUpperCase(),
                  style: NoboType.micro.copyWith(color: c.inkTertiary),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
              ),
              if (required)
                Text(' *', style: NoboType.micro.copyWith(color: c.danger)),
            ],
          ),
          const SizedBox(height: 4),
          TextField(
            controller: controller,
            maxLines: maxLines,
            keyboardType: keyboardType,
            inputFormatters: inputFormatters,
            textCapitalization: textCapitalization,
            onChanged: onChanged,
            style: NoboType.body.copyWith(color: c.ink),
            cursorColor: c.primary,
            decoration: InputDecoration(
              isDense: true,
              hintText: hint,
              hintStyle: NoboType.body.copyWith(color: c.inkTertiary),
            ),
          ),
          if (helper != null)
            Padding(
              padding: const EdgeInsets.only(top: 3),
              child: Text(
                helper!,
                style: NoboType.caption.copyWith(color: c.inkTertiary),
              ),
            ),
        ],
      ),
    );
  }
}
