import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:url_launcher/url_launcher.dart';

import '../../core/design/nobo_colors.dart';
import '../../core/design/nobo_metrics.dart';
import '../../core/design/nobo_type.dart';
import '../../core/platform/nobo_platform.dart';
import '../../core/providers.dart';
import '../../core/ui/adaptive.dart';
import '../../core/ui/controls.dart';
import '../../core/ui/feedback.dart';
import '../../core/ui/surfaces.dart';
import '../../data/repositories/auth_repository.dart';

/// THREE PROFILE SETTINGS PAGES, ported from the web dashboard:
///
/// * `app/dashboard/profile/brand/page.tsx`      → [BrandKitScreen]
/// * `app/dashboard/profile/stages/page.tsx`     → [PipelineStagesScreen]
/// * `app/dashboard/profile/automation/page.tsx` → [ProfileAutomationScreen]
///
/// All three are read and written through the Next.js routes, never through
/// PostgREST: `profiles` has an UPDATE policy that lets a signed-in user write
/// columns the web app deliberately protects, so the write has to go through the
/// route that filters them. Brand data and pipeline stages both live on the
/// `profiles` row — the palette as the first `creative_directive` on the playbook,
/// the stages as JSON inside `profiles.badges` behind a `__PIPELINE_STAGES__:`
/// prefix. Automation is the one `tenant_automations` row every cron reads.
class _SettingsPage extends StatelessWidget {
  const _SettingsPage({required this.title, required this.child});

  final String title;
  final Widget child;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Scaffold(
      backgroundColor: c.canvas,
      appBar: AppBar(
        leading: IconButton(
          icon: Icon(
            NoboPlatform.isIOS
                ? Icons.arrow_back_ios_new_rounded
                : Icons.arrow_back_rounded,
            size: 20,
          ),
          onPressed: () => context.pop(),
        ),
        title: Text(title, style: NoboType.bodyStrong.copyWith(color: c.ink)),
      ),
      body: child,
    );
  }
}

const EdgeInsets _pagePadding = EdgeInsets.fromLTRB(
  NoboSpace.gutter,
  0,
  NoboSpace.gutter,
  NoboSpace.giant,
);

void _snack(BuildContext context, String message) {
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
        duration: const Duration(seconds: 4),
      ),
    );
}

/// Card heading + one line of explanation, which is how every block on the web
/// pages introduces itself.
class _CardIntro extends StatelessWidget {
  const _CardIntro({
    required this.title,
    required this.description,
    this.icon,
  });

  final String title;
  final String description;
  final IconData? icon;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Row(
          children: <Widget>[
            if (icon != null) ...<Widget>[
              Icon(icon, size: 15, color: c.accent),
              const SizedBox(width: NoboSpace.sm),
            ],
            Expanded(
              child: Text(title, style: NoboType.subtitle.copyWith(color: c.ink)),
            ),
          ],
        ),
        const SizedBox(height: NoboSpace.xs),
        Text(
          description,
          style: NoboType.caption.copyWith(color: c.inkSecondary, height: 1.45),
        ),
      ],
    );
  }
}

/// A titled row whose value opens a picker sheet. Used for every `<select>` the
/// web pages render — a sheet is the phone's native form of one.
class _ValueRow extends StatelessWidget {
  const _ValueRow({
    required this.label,
    required this.value,
    this.onTap,
  }) : hint = null;

  final String label;
  final String value;
  final VoidCallback? onTap;
  final String? hint;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final Widget row = Row(
      children: <Widget>[
        Expanded(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Text(label, style: NoboType.body.copyWith(color: c.ink)),
              if (hint != null)
                Text(
                  hint!,
                  style: NoboType.caption.copyWith(
                    color: c.inkTertiary,
                    fontSize: 11,
                  ),
                ),
            ],
          ),
        ),
        const SizedBox(width: NoboSpace.md),
        Text(
          value,
          style: NoboType.bodyStrong.copyWith(
            color: onTap == null ? c.inkSecondary : c.primary,
          ),
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
        ),
        if (onTap != null) ...<Widget>[
          const SizedBox(width: 2),
          Icon(Icons.expand_more_rounded, size: 17, color: c.inkTertiary),
        ],
      ],
    );

    return Padding(
      padding: const EdgeInsets.symmetric(vertical: NoboSpace.xs),
      child: onTap == null
          ? row
          : InkWell(onTap: onTap, borderRadius: NoboRadius.rSm, child: row),
    );
  }
}

/// A switch with a title and a reason — the shape both the automation features
/// and the billing toggle use. `warning` is the amber line the web page shows
/// when a feature cannot run because something is not connected.
class _SwitchRow extends StatelessWidget {
  const _SwitchRow({
    required this.title,
    required this.detail,
    required this.value,
    required this.onChanged,
    this.warning,
  });

  final String title;
  final String detail;
  final bool value;
  final ValueChanged<bool>? onChanged;
  final String? warning;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: NoboSpace.md),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Text(title, style: NoboType.bodyStrong.copyWith(color: c.ink)),
                const SizedBox(height: 2),
                Text(
                  detail,
                  style: NoboType.caption.copyWith(
                    color: c.inkSecondary,
                    height: 1.4,
                  ),
                ),
                if (warning != null) ...<Widget>[
                  const SizedBox(height: NoboSpace.sm),
                  Row(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      Icon(
                        Icons.error_outline_rounded,
                        size: 13,
                        color: c.caution,
                      ),
                      const SizedBox(width: 5),
                      Expanded(
                        child: Text(
                          warning!,
                          style: NoboType.caption.copyWith(
                            color: c.caution,
                            fontSize: 11,
                            height: 1.4,
                          ),
                        ),
                      ),
                    ],
                  ),
                ],
              ],
            ),
          ),
          const SizedBox(width: NoboSpace.md),
          Switch.adaptive(value: value, onChanged: onChanged),
        ],
      ),
    );
  }
}

/// Scrollable option sheet. Every grouped choice on these pages goes through it,
/// so no screen calls `showModalBottomSheet` itself.
Future<T?> _pickOption<T>({
  required BuildContext context,
  required String title,
  required List<({T value, String label})> options,
  required T selected,
}) {
  return showNoboSheet<T>(
    context: context,
    builder: (BuildContext ctx) {
      final NoboColors c = ctx.nobo;
      return SafeArea(
        top: false,
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            NoboSheetHeader(
              title: title,
              onClose: () => Navigator.of(ctx).pop(),
            ),
            Flexible(
              child: ListView.builder(
                shrinkWrap: true,
                padding: const EdgeInsets.only(bottom: NoboSpace.base),
                itemCount: options.length,
                itemBuilder: (BuildContext itemCtx, int index) {
                  final ({T value, String label}) option = options[index];
                  final bool isSelected = option.value == selected;
                  return InkWell(
                    onTap: () => Navigator.of(ctx).pop(option.value),
                    child: Padding(
                      padding: const EdgeInsets.symmetric(
                        horizontal: NoboSpace.gutter,
                        vertical: NoboSpace.md,
                      ),
                      child: Row(
                        children: <Widget>[
                          Expanded(
                            child: Text(
                              option.label,
                              style: NoboType.body.copyWith(
                                color: isSelected ? c.primary : c.ink,
                                fontWeight: isSelected
                                    ? FontWeight.w600
                                    : FontWeight.w400,
                              ),
                            ),
                          ),
                          if (isSelected)
                            Icon(
                              Icons.check_rounded,
                              size: 17,
                              color: c.primary,
                            ),
                        ],
                      ),
                    ),
                  );
                },
              ),
            ),
          ],
        ),
      );
    },
  );
}

/// Handoff to the web dashboard for the one destination these pages link to
/// that has no native screen yet — the same pattern the profile hub uses.
Future<void> _openWebPage(
  BuildContext context, {
  required String title,
  required String path,
}) async {
  final bool go = await showNoboConfirm(
    context: context,
    title: title,
    message:
        'This page is part of the web dashboard and is not built into the app '
        'yet. It opens in your browser, signed in as you.',
    confirmLabel: 'Open in browser',
  );
  if (!go || !context.mounted) return;

  final Uri? uri = Uri.tryParse('https://nobogent.com$path');
  if (uri == null) return;
  final bool ok = await launchUrl(uri, mode: LaunchMode.externalApplication);
  if (!ok && context.mounted) {
    _snack(context, 'No browser app is available on this device.');
  }
}

// ---------------------------------------------------------------------------
// 1 · Brand kit
// ---------------------------------------------------------------------------

final FutureProvider<_BrandKit> _brandKitProvider = FutureProvider<_BrandKit>((
  Ref ref,
) async {
  final Map<String, dynamic> json = await ref
      .watch(noboHttpProvider)
      .getJson('/api/profile/brand-kit');
  return _BrandKit.fromJson(json);
}, name: 'brandKit');

/// What the brand kit route reads: `profiles.brand_color`, the business name,
/// and the standing `creative_directives` the image pipeline obeys.
@immutable
class _BrandKit {
  const _BrandKit({
    required this.businessName,
    required this.palette,
    required this.rulesText,
    required this.hasStoredPalette,
  });

  final String businessName;
  final List<_PaletteEntry> palette;
  final String rulesText;

  /// False when the account has never saved a palette. The page still edits a
  /// default colour in that case, but it says so first.
  final bool hasStoredPalette;

  bool get isEmpty => !hasStoredPalette && rulesText.trim().isEmpty;

  factory _BrandKit.fromJson(Map<String, dynamic> json) {
    final Object? rawPalette = json['palette'];
    final List<_PaletteEntry> stored = rawPalette is List
        ? <_PaletteEntry>[
            for (final Object? item in rawPalette)
              if (item is Map<String, dynamic>) _PaletteEntry.fromJson(item),
          ]
        : const <_PaletteEntry>[];
    final String brandColor = (json['brandColor'] as String? ?? '').trim();

    return _BrandKit(
      businessName: (json['businessName'] as String? ?? '').trim(),
      // Same fallback as the web page: an unset kit starts from brand_color, or
      // the neutral slate the dashboard defaults to.
      palette: stored.isEmpty
          ? <_PaletteEntry>[
              _PaletteEntry(
                hex: brandColor.isEmpty ? '#0F172A' : brandColor.toUpperCase(),
                role: 'primary',
              ),
            ]
          : stored,
      rulesText: json['rulesText'] as String? ?? '',
      hasStoredPalette: stored.isNotEmpty,
    );
  }
}

@immutable
class _PaletteEntry {
  const _PaletteEntry({required this.hex, required this.role});

  final String hex;
  final String role;

  factory _PaletteEntry.fromJson(Map<String, dynamic> json) => _PaletteEntry(
    hex: (json['hex'] as String? ?? '').trim().toUpperCase(),
    role: (json['role'] as String? ?? '').trim(),
  );
}

final RegExp _hexPattern = RegExp(r'^#[0-9a-fA-F]{6}$');

bool _isHex(String value) => _hexPattern.hasMatch(value.trim());

Color? _parseHex(String value) {
  final String body = value.trim().replaceFirst('#', '');
  if (body.length != 6) return null;
  final int? parsed = int.tryParse(body, radix: 16);
  if (parsed == null) return null;
  return Color(0xFF000000 | parsed);
}

String _hexOf(Color color) {
  final String body = (color.toARGB32() & 0xFFFFFF)
      .toRadixString(16)
      .padLeft(6, '0');
  return '#${body.toUpperCase()}';
}

/// Mirrors `cleanPalette()` in `app/api/profile/brand-kit/route.ts` exactly, so
/// what the screen shows after saving is what the server stored.
List<_PaletteEntry> _cleanPalette(List<_PaletteEntry> entries) {
  final List<_PaletteEntry> out = <_PaletteEntry>[];
  for (final _PaletteEntry entry in entries) {
    final String hex = entry.hex.trim().toUpperCase();
    if (!_isHex(hex)) continue;
    final String role = entry.role.replaceAll(RegExp(r'\s+'), ' ').trim();
    if (out.any((_PaletteEntry kept) => kept.hex == hex)) continue;
    out.add(
      _PaletteEntry(
        hex: hex,
        role: role.length > 48 ? role.substring(0, 48) : role,
      ),
    );
    if (out.length >= 8) break;
  }
  return out;
}

/// BRAND KIT — an ordered palette plus free-text rules.
///
/// A brand is not one colour. One client's is scarlet primary, charcoal, wisteria
/// blue and off-white, with the logo spectrum allowed only as thin stripes,
/// balanced roughly 60/25/15. So the kit is a list of `{hex, role}` — the job of
/// each colour said in the owner's own words — and the server composes that into
/// the single rule the image gate enforces.
class BrandKitScreen extends ConsumerWidget {
  const BrandKitScreen({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final AsyncValue<_BrandKit> async = ref.watch(_brandKitProvider);
    return _SettingsPage(
      title: 'Brand Kit',
      child: async.when(
        loading: () => const NoboLoading(label: 'Loading your brand kit…'),
        error: (Object error, StackTrace _) => NoboErrorState(
          error: error,
          onRetry: () => ref.invalidate(_brandKitProvider),
        ),
        data: (_BrandKit kit) => _BrandKitEditor(kit: kit),
      ),
    );
  }
}

class _BrandKitEditor extends ConsumerStatefulWidget {
  const _BrandKitEditor({required this.kit});

  final _BrandKit kit;

  @override
  ConsumerState<_BrandKitEditor> createState() => _BrandKitEditorState();
}

class _BrandKitEditorState extends ConsumerState<_BrandKitEditor> {
  static const int _maxColours = 8;
  static const int _maxRules = 20;

  late List<_PaletteEntry> _entries = List<_PaletteEntry>.of(
    widget.kit.palette,
  );
  late final TextEditingController _rules = TextEditingController(
    text: widget.kit.rulesText,
  );

  bool _saving = false;
  bool _justSaved = false;
  String? _error;

  @override
  void dispose() {
    _rules.dispose();
    super.dispose();
  }

  // ---- state ---------------------------------------------------------------

  void _addColour() {
    if (_entries.length >= _maxColours) return;
    setState(() {
      _entries = <_PaletteEntry>[
        ..._entries,
        _PaletteEntry(
          hex: '#FFFFFF',
          role: _entries.isEmpty ? 'primary' : 'accent',
        ),
      ];
      _error = null;
    });
  }

  void _removeColour(int index) {
    if (_entries.length <= 1) return;
    setState(() {
      _entries = <_PaletteEntry>[
        for (int i = 0; i < _entries.length; i++)
          if (i != index) _entries[i],
      ];
    });
  }

  Future<void> _editEntry(int index) async {
    final _PaletteEntry? edited = await showNoboSheet<_PaletteEntry>(
      context: context,
      builder: (BuildContext ctx) =>
          _PaletteEntrySheet(entry: _entries[index], index: index),
    );
    if (edited == null || !mounted) return;
    setState(() {
      _entries = <_PaletteEntry>[
        for (int i = 0; i < _entries.length; i++) i == index ? edited : _entries[i],
      ];
      _error = null;
    });
  }

  Future<void> _save() async {
    final List<_PaletteEntry> cleaned = _cleanPalette(_entries);
    if (cleaned.isEmpty) {
      setState(
        () => _error = 'Add at least one colour (like #E13C3C) before saving.',
      );
      return;
    }

    setState(() {
      _saving = true;
      _error = null;
    });
    try {
      await ref
          .read(noboHttpProvider)
          .postJson('/api/profile/brand-kit', <String, dynamic>{
            'palette': <Map<String, dynamic>>[
              for (final _PaletteEntry entry in cleaned)
                <String, dynamic>{'hex': entry.hex, 'role': entry.role},
            ],
            'rulesText': _rules.text,
            'brandColor': cleaned.first.hex,
          });
      if (!mounted) return;
      setState(() {
        _entries = cleaned;
        _justSaved = true;
      });
      _snack(context, 'Brand kit saved. New creatives will follow it.');
      unawaited(
        Future<void>.delayed(const Duration(milliseconds: 2500), () {
          if (mounted) setState(() => _justSaved = false);
        }),
      );
    } on NoboFailure catch (e) {
      if (mounted) setState(() => _error = e.message);
    } catch (_) {
      if (mounted) setState(() => _error = 'Could not save the brand kit.');
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  // ---- build ---------------------------------------------------------------

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final int colourCount = _entries
        .where((_PaletteEntry entry) => _isHex(entry.hex))
        .length;
    final int ruleCount = _rules.text
        .split('\n')
        .where((String line) => line.trim().isNotEmpty)
        .length;

    return ListView(
      padding: _pagePadding,
      children: <Widget>[
        Text(
          'What the AI follows for every image and video'
          '${widget.kit.businessName.isEmpty ? '' : ' — ${widget.kit.businessName}'}. '
          'Used by the agent and by the Creation tab.',
          style: NoboType.caption.copyWith(color: c.inkSecondary, height: 1.5),
        ),
        const SizedBox(height: NoboSpace.base),
        if (widget.kit.isEmpty) ...<Widget>[
          _emptyCard(c),
          const SizedBox(height: NoboSpace.md),
        ],
        _paletteCard(c, colourCount),
        const SizedBox(height: NoboSpace.md),
        _rulesCard(c),
        if (_error != null) ...<Widget>[
          const SizedBox(height: NoboSpace.md),
          NoboInlineError(
            message: _error!,
            onDismiss: () => setState(() => _error = null),
          ),
        ],
        const SizedBox(height: NoboSpace.base),
        NoboButton(
          label: _saving
              ? 'Saving…'
              : (_justSaved ? 'Saved' : 'Save brand kit'),
          icon: _justSaved ? Icons.check_rounded : Icons.save_rounded,
          loading: _saving,
          expand: true,
          onPressed: _saving ? null : () => unawaited(_save()),
        ),
        const SizedBox(height: NoboSpace.sm),
        Text(
          '${_countLabel(colourCount, 'colour')}'
          '${ruleCount == 0 ? '' : ' · ${_countLabel(ruleCount, 'rule')}'}',
          style: NoboType.caption.copyWith(color: c.inkTertiary, fontSize: 11),
        ),
        const SizedBox(height: NoboSpace.xl),
        _whereItIsUsed(c),
      ],
    );
  }

  static String _countLabel(int count, String noun) =>
      '$count $noun${count == 1 ? '' : 's'}';

  Widget _emptyCard(NoboColors c) {
    return NoboCard(
      color: c.surfaceSunken,
      border: false,
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Icon(Icons.palette_outlined, size: 18, color: c.primary),
          const SizedBox(width: NoboSpace.md),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Text(
                  'No brand kit yet',
                  style: NoboType.bodyStrong.copyWith(color: c.ink),
                ),
                const SizedBox(height: 2),
                Text(
                  'Nothing is hardcoded, so an account with no palette and no '
                  'rules produces no brand instruction at all — every image and '
                  'video is generated without guidance. Start with the one '
                  'colour you would recognise the business by.',
                  style: NoboType.caption.copyWith(
                    color: c.inkSecondary,
                    height: 1.45,
                  ),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }

  Widget _paletteCard(NoboColors c, int colourCount) {
    return NoboCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          const _CardIntro(
            icon: Icons.palette_outlined,
            title: 'Palette',
            description:
                'The first colour is the primary. Give each one its job — '
                '“primary accent, CTAs”, “dark backgrounds”, “accents only as '
                'thin stripes”.',
          ),
          const SizedBox(height: NoboSpace.sm),
          for (int i = 0; i < _entries.length; i++) ...<Widget>[
            if (i > 0) Divider(height: 1, color: c.hairline),
            _paletteRow(c, i),
          ],
          const SizedBox(height: NoboSpace.md),
          _paletteStrip(c),
          const SizedBox(height: NoboSpace.md),
          NoboButton(
            label: _entries.length >= _maxColours
                ? 'Eight colours is the limit'
                : 'Add colour',
            icon: Icons.add_rounded,
            size: NoboButtonSize.small,
            variant: NoboButtonVariant.outline,
            expand: true,
            onPressed: _entries.length >= _maxColours ? null : _addColour,
          ),
          if (colourCount == 0) ...<Widget>[
            const SizedBox(height: NoboSpace.sm),
            Text(
              'No colour is valid yet. A colour looks like #E13C3C.',
              style: NoboType.caption.copyWith(
                color: c.danger,
                fontSize: 11,
              ),
            ),
          ],
        ],
      ),
    );
  }

  Widget _paletteRow(NoboColors c, int index) {
    final _PaletteEntry entry = _entries[index];
    final Color? swatch = _parseHex(entry.hex);
    final bool canRemove = _entries.length > 1;

    return InkWell(
      onTap: () => unawaited(_editEntry(index)),
      child: Padding(
        padding: const EdgeInsets.symmetric(vertical: NoboSpace.md),
        child: Row(
          children: <Widget>[
            Container(
              width: 42,
              height: 42,
              decoration: BoxDecoration(
                color: swatch ?? c.surfaceSunken,
                borderRadius: NoboRadius.rMd,
                border: Border.all(
                  color: swatch == null ? c.danger : c.border,
                ),
              ),
              child: swatch == null
                  ? Icon(
                      Icons.question_mark_rounded,
                      size: 15,
                      color: c.inkTertiary,
                    )
                  : null,
            ),
            const SizedBox(width: NoboSpace.md),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Row(
                    children: <Widget>[
                      Flexible(
                        child: Text(
                          entry.hex.isEmpty ? 'No colour' : entry.hex,
                          style: NoboType.bodyStrong.copyWith(color: c.ink),
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                        ),
                      ),
                      if (index == 0) ...<Widget>[
                        const SizedBox(width: 6),
                        const NoboPill(
                          label: 'Primary',
                          dense: true,
                          tone: NoboPillTone.brand,
                        ),
                      ],
                    ],
                  ),
                  const SizedBox(height: 1),
                  Text(
                    entry.role.trim().isEmpty
                        ? (index == 0
                              ? 'No job set — say what this colour is for'
                              : 'No job set')
                        : entry.role,
                    style: NoboType.caption.copyWith(
                      color: entry.role.trim().isEmpty
                          ? c.inkTertiary
                          : c.inkSecondary,
                      fontSize: 11,
                      height: 1.4,
                    ),
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                  ),
                ],
              ),
            ),
            const SizedBox(width: NoboSpace.xs),
            IconButton(
              onPressed: canRemove ? () => _removeColour(index) : null,
              tooltip: 'Remove colour',
              icon: Icon(
                Icons.delete_outline_rounded,
                size: 18,
                color: canRemove ? c.inkTertiary : c.borderStrong,
              ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _paletteStrip(NoboColors c) {
    final List<_PaletteEntry> valid = <_PaletteEntry>[
      for (final _PaletteEntry entry in _entries)
        if (_isHex(entry.hex)) entry,
    ];
    if (valid.isEmpty) {
      return Text(
        'The balance bar appears once at least one colour is valid.',
        style: NoboType.caption.copyWith(color: c.inkTertiary, fontSize: 11),
      );
    }

    return Container(
      height: 14,
      decoration: BoxDecoration(
        borderRadius: NoboRadius.rPill,
        border: Border.all(color: c.border),
      ),
      child: ClipRRect(
        borderRadius: NoboRadius.rPill,
        child: Row(
          children: <Widget>[
            for (final _PaletteEntry entry in valid)
              Expanded(
                child: ColoredBox(
                  color: _parseHex(entry.hex) ?? c.surfaceSunken,
                ),
              ),
          ],
        ),
      ),
    );
  }

  Widget _rulesCard(NoboColors c) {
    return NoboCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          const _CardIntro(
            icon: Icons.auto_awesome_rounded,
            title: 'Brand rules',
            description:
                'One rule per line, in your own words. These are enforced on '
                'every image and video.',
          ),
          const SizedBox(height: NoboSpace.md),
          NoboTextField(
            controller: _rules,
            maxLines: 6,
            hint:
                'About 60% neutral, 25% primary, 15% secondary\n'
                'Accent colours only as thin stripes\n'
                'Headlines heavy condensed, tight tracking\n'
                'No gradients on text, no neon, no stock handshakes',
            onChanged: (String _) => setState(() {}),
          ),
          const SizedBox(height: NoboSpace.sm),
          Text(
            'Up to $_maxRules rules. Blank lines are ignored.',
            style: NoboType.caption.copyWith(color: c.inkTertiary, fontSize: 11),
          ),
        ],
      ),
    );
  }

  Widget _whereItIsUsed(NoboColors c) {
    return DecoratedBox(
      decoration: BoxDecoration(
        color: c.surfaceSunken,
        borderRadius: BorderRadius.circular(NoboRadius.lg),
      ),
      child: Padding(
        padding: const EdgeInsets.all(NoboSpace.base),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Row(
              children: <Widget>[
                Icon(
                  Icons.visibility_outlined,
                  size: 15,
                  color: c.inkSecondary,
                ),
                const SizedBox(width: NoboSpace.sm),
                Text(
                  'Where this is used',
                  style: NoboType.label.copyWith(color: c.ink),
                ),
              ],
            ),
            const SizedBox(height: NoboSpace.sm),
            Text(
              'The palette is saved as the first standing rule — “Brand palette '
              '(use ONLY these)” — so the image pipeline treats the colours as '
              'the whole allowed set, with secondary and accent colours never '
              'the dominant fill. Your own rules follow it. Saving replaces the '
              'section, so deleting a rule or clearing a colour actually removes '
              'it instead of leaving a stale one behind.',
              style: NoboType.caption.copyWith(
                color: c.inkSecondary,
                height: 1.5,
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// One colour's editor: a hex field, the job it does, and a row of quick picks
/// (the web page uses the browser's own `<input type="color">`, which the phone
/// does not have — this is the same job done with the app's palette).
class _PaletteEntrySheet extends StatefulWidget {
  const _PaletteEntrySheet({required this.entry, required this.index});

  final _PaletteEntry entry;
  final int index;

  @override
  State<_PaletteEntrySheet> createState() => _PaletteEntrySheetState();
}

class _PaletteEntrySheetState extends State<_PaletteEntrySheet> {
  late final TextEditingController _hex = TextEditingController(
    text: widget.entry.hex,
  );
  late final TextEditingController _role = TextEditingController(
    text: widget.entry.role,
  );

  static const List<Color> _quickPicks = <Color>[
    NoboBrand.slate900,
    Color(0xFF000000),
    Color(0xFFFFFFFF),
    NoboBrand.slate500,
    NoboBrand.slate200,
    NoboBrand.blue600,
    NoboBrand.violet600,
    NoboBrand.purple500,
    NoboBrand.pink500,
    NoboBrand.rose500,
    NoboBrand.amber500,
    NoboBrand.emerald500,
  ];

  @override
  void dispose() {
    _hex.dispose();
    _role.dispose();
    super.dispose();
  }

  void _done() {
    final String raw = _hex.text.trim().toUpperCase();
    final String hex = raw.isEmpty || raw.startsWith('#') ? raw : '#$raw';
    Navigator.of(context).pop(
      _PaletteEntry(
        hex: hex.isEmpty ? '#000000' : hex,
        role: _role.text.replaceAll(RegExp(r'\s+'), ' ').trim(),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final Color? preview = _parseHex(_hex.text);

    return SafeArea(
      top: false,
      child: Padding(
        padding: const EdgeInsets.fromLTRB(
          NoboSpace.gutter,
          0,
          NoboSpace.gutter,
          NoboSpace.base,
        ),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            NoboSheetHeader(
              title: widget.index == 0
                  ? 'Primary colour'
                  : 'Colour ${widget.index + 1}',
              subtitle: widget.index == 0
                  ? 'The one colour the business is recognised by'
                  : 'A supporting colour and what it may be used for',
              onClose: () => Navigator.of(context).pop(),
            ),
            Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Container(
                  width: 46,
                  height: 46,
                  decoration: BoxDecoration(
                    color: preview ?? c.surfaceSunken,
                    borderRadius: NoboRadius.rMd,
                    border: Border.all(
                      color: preview == null ? c.danger : c.border,
                    ),
                  ),
                  child: preview == null
                      ? Icon(
                          Icons.question_mark_rounded,
                          size: 16,
                          color: c.inkTertiary,
                        )
                      : null,
                ),
                const SizedBox(width: NoboSpace.md),
                Expanded(
                  child: NoboTextField(
                    controller: _hex,
                    hint: '#E13C3C',
                    textCapitalization: TextCapitalization.characters,
                    onChanged: (String _) => setState(() {}),
                    onSubmitted: (String _) => _done(),
                  ),
                ),
              ],
            ),
            const SizedBox(height: NoboSpace.md),
            NoboTextField(
              controller: _role,
              label: 'Its job',
              hint: widget.index == 0
                  ? 'primary accent, CTAs'
                  : 'secondary / accent / background',
              onSubmitted: (String _) => _done(),
            ),
            const SizedBox(height: NoboSpace.base),
            Text(
              'QUICK PICKS',
              style: NoboType.micro.copyWith(
                color: c.inkTertiary,
                fontSize: 9.5,
                letterSpacing: 0.7,
              ),
            ),
            const SizedBox(height: NoboSpace.sm),
            Wrap(
              spacing: NoboSpace.sm,
              runSpacing: NoboSpace.sm,
              children: <Widget>[
                for (final Color swatch in _quickPicks)
                  Semantics(
                    button: true,
                    label: 'Use ${_hexOf(swatch)}',
                    child: InkWell(
                      onTap: () => setState(() => _hex.text = _hexOf(swatch)),
                      borderRadius: NoboRadius.rSm,
                      child: Container(
                        width: 32,
                        height: 32,
                        decoration: BoxDecoration(
                          color: swatch,
                          borderRadius: NoboRadius.rSm,
                          border: Border.all(
                            color: _hexOf(swatch) == _hex.text.trim().toUpperCase()
                                ? c.ink
                                : c.border,
                            width: _hexOf(swatch) ==
                                    _hex.text.trim().toUpperCase()
                                ? 2
                                : 1,
                          ),
                        ),
                      ),
                    ),
                  ),
              ],
            ),
            const SizedBox(height: NoboSpace.lg),
            NoboButton(label: 'Done', expand: true, onPressed: _done),
          ],
        ),
      ),
    );
  }
}

// ---------------------------------------------------------------------------
// 2 · Pipeline stages and Meta CAPI
// ---------------------------------------------------------------------------

final FutureProvider<List<_PipelineStage>> _stagesProvider =
    FutureProvider<List<_PipelineStage>>((Ref ref) async {
      final Map<String, dynamic> json = await ref
          .watch(noboHttpProvider)
          .getJson('/api/profile/pipeline-stages');
      final Object? raw = json['stages'];
      if (raw is! List) return const <_PipelineStage>[];
      return <_PipelineStage>[
        for (final Object? item in raw)
          if (item is Map<String, dynamic>) _PipelineStage(item),
      ];
    }, name: 'pipelineStages');

/// One stage as the web app stores it in `profiles.badges`.
///
/// The raw map is kept and only the fields this screen edits are layered on top:
/// `color`, `badgeBg`, `badgeText` and `description` are written back untouched,
/// so saving the pipeline here never strips a stage's CRM badge styling.
@immutable
class _PipelineStage {
  const _PipelineStage(this.raw);

  final Map<String, dynamic> raw;

  String get id {
    final Object? value = raw['id'];
    return value is String && value.isNotEmpty ? value : name.toLowerCase();
  }

  String get name {
    final Object? value = raw['name'];
    return value is String && value.isNotEmpty ? value : 'Untitled stage';
  }

  String get category {
    final Object? value = raw['category'];
    return value is String && value.isNotEmpty ? value : 'ongoing';
  }

  bool get capiEnabled => raw['enableCapi'] == true;

  String get capiEventName {
    final Object? value = raw['capiEventName'];
    if (value is String && value.trim().isNotEmpty) return value.trim();
    return name;
  }

  bool get isCustom => raw['isCustom'] == true;

  _PipelineStage copyWith({
    String? category,
    bool? capiEnabled,
    String? capiEventName,
  }) {
    return _PipelineStage(<String, dynamic>{
      ...raw,
      if (category != null) 'category': category,
      if (capiEnabled != null) 'enableCapi': capiEnabled,
      if (capiEventName != null) 'capiEventName': capiEventName,
    });
  }
}

Map<String, dynamic> _stageJson(
  String id,
  String name,
  String category, {
  String? event,
  bool capi = false,
}) {
  return <String, dynamic>{
    'id': id,
    'name': name,
    'category': category,
    'enableCapi': capi,
    if (event != null) 'capiEventName': event,
  };
}

const List<({String value, String label})> _categoryOptions =
    <({String value, String label})>[
      (value: 'fresh', label: 'Fresh Leads'),
      (value: 'ongoing', label: 'Ongoing Pipeline'),
      (value: 'not_interested', label: 'Not Interested / Lost'),
    ];

String _categoryLabel(String category) {
  for (final ({String value, String label}) option in _categoryOptions) {
    if (option.value == category) return option.label;
  }
  return category == 'trash' ? 'Trash' : 'Ongoing Pipeline';
}

NoboPillTone _categoryTone(String category) => switch (category) {
  'fresh' => NoboPillTone.positive,
  'not_interested' => NoboPillTone.danger,
  'trash' => NoboPillTone.neutral,
  _ => NoboPillTone.brand,
};

Color _categoryColor(NoboColors c, String category) => switch (category) {
  'fresh' => c.positive,
  'not_interested' => c.danger,
  'trash' => c.inkTertiary,
  _ => c.primary,
};

@immutable
class _StagePreset {
  const _StagePreset({
    required this.label,
    required this.icon,
    required this.description,
    required this.stages,
  });

  final String label;
  final String icon;
  final String description;
  final List<Map<String, dynamic>> stages;
}

/// The four one-click templates from `utils/pipeline-stages.ts`.
final List<_StagePreset> _stagePresets = <_StagePreset>[
  _StagePreset(
    label: 'Universal Business',
    icon: '💼',
    description:
        'Standard B2B / B2C sales pipeline for agencies, consultancies, '
        'services, and software.',
    stages: <Map<String, dynamic>>[
      _stageJson('new_lead', 'New Lead', 'fresh', event: 'Lead'),
      _stageJson('contacted', 'Contacted', 'ongoing', event: 'Contact'),
      _stageJson('qualified', 'Qualified', 'ongoing', event: 'Contact'),
      _stageJson(
        'meeting_scheduled',
        'Meeting Scheduled',
        'ongoing',
        capi: true,
        event: 'Schedule',
      ),
      _stageJson(
        'meeting_done',
        'Meeting Done',
        'ongoing',
        capi: true,
        event: 'Contact',
      ),
      _stageJson(
        'proposal_sent',
        'Proposal Sent',
        'ongoing',
        capi: true,
        event: 'InitiateCheckout',
      ),
      _stageJson(
        'negotiation',
        'Negotiation',
        'ongoing',
        capi: true,
        event: 'InitiateCheckout',
      ),
      _stageJson(
        'deal_won',
        'Deal Won',
        'ongoing',
        capi: true,
        event: 'Purchase',
      ),
      _stageJson(
        'follow_up_later',
        'Follow Up Later',
        'ongoing',
        event: 'Contact',
      ),
      _stageJson(
        'unresponsive',
        'Unresponsive',
        'not_interested',
        event: 'Contact',
      ),
      _stageJson(
        'lost_disqualified',
        'Lost / Disqualified',
        'not_interested',
        event: 'Contact',
      ),
    ],
  ),
  _StagePreset(
    label: 'Real Estate & Properties',
    icon: '🏢',
    description:
        'Designed for property developers, brokers, and realtors with site '
        'visit tracking.',
    stages: <Map<String, dynamic>>[
      _stageJson('new_lead', 'New Lead', 'fresh', event: 'Lead'),
      _stageJson('contacted', 'Contacted', 'ongoing', event: 'Contact'),
      _stageJson(
        'requirement_taken',
        'Requirement Taken',
        'ongoing',
        event: 'Contact',
      ),
      _stageJson(
        'visit_planned',
        'Site Visit Planned',
        'ongoing',
        capi: true,
        event: 'Schedule',
      ),
      _stageJson(
        'visit_done',
        'Site Visit Done',
        'ongoing',
        capi: true,
        event: 'Contact',
      ),
      _stageJson('revisit_done', 'Revisit Done', 'ongoing', event: 'Contact'),
      _stageJson(
        'negotiation',
        'Negotiation',
        'ongoing',
        capi: true,
        event: 'InitiateCheckout',
      ),
      _stageJson(
        'deal_token',
        'Deal / Token Paid',
        'ongoing',
        capi: true,
        event: 'Purchase',
      ),
      _stageJson(
        'broker_channel_partner',
        'Channel Partner / Broker',
        'not_interested',
        event: 'Contact',
      ),
      _stageJson(
        'lost_ni',
        'Lost / Not Interested',
        'not_interested',
        event: 'Contact',
      ),
    ],
  ),
  _StagePreset(
    label: 'Healthcare & Clinics',
    icon: '🩺',
    description:
        'Patient consultation, appointment, and clinical treatment plan '
        'workflows.',
    stages: <Map<String, dynamic>>[
      _stageJson('new_inquiry', 'New Patient Inquiry', 'fresh', event: 'Lead'),
      _stageJson(
        'consultation_scheduled',
        'Consultation Booked',
        'ongoing',
        capi: true,
        event: 'Schedule',
      ),
      _stageJson(
        'consultation_completed',
        'Consultation Completed',
        'ongoing',
        capi: true,
        event: 'Contact',
      ),
      _stageJson(
        'treatment_proposed',
        'Treatment Plan Proposed',
        'ongoing',
        capi: true,
        event: 'InitiateCheckout',
      ),
      _stageJson(
        'treatment_started',
        'Treatment In Progress',
        'ongoing',
        capi: true,
        event: 'Purchase',
      ),
      _stageJson(
        'no_show',
        'No Show / Rescheduled',
        'ongoing',
        event: 'Contact',
      ),
      _stageJson(
        'discharged_lost',
        'Declined / Out of Scope',
        'not_interested',
        event: 'Contact',
      ),
    ],
  ),
  _StagePreset(
    label: 'Automotive & Dealerships',
    icon: '🚗',
    description:
        'Showrooms, test drives, finance approval, and vehicle delivery '
        'tracking.',
    stages: <Map<String, dynamic>>[
      _stageJson('new_lead', 'New Vehicle Inquiry', 'fresh', event: 'Lead'),
      _stageJson('contacted', 'Buyer Contacted', 'ongoing', event: 'Contact'),
      _stageJson(
        'test_drive_booked',
        'Test Drive Scheduled',
        'ongoing',
        capi: true,
        event: 'Schedule',
      ),
      _stageJson(
        'test_drive_done',
        'Test Drive Completed',
        'ongoing',
        capi: true,
        event: 'Contact',
      ),
      _stageJson(
        'finance_discussion',
        'Finance / Loan Application',
        'ongoing',
        capi: true,
        event: 'InitiateCheckout',
      ),
      _stageJson(
        'booking_deposit',
        'Booking Deposit Paid',
        'ongoing',
        capi: true,
        event: 'Purchase',
      ),
      _stageJson(
        'delivered',
        'Vehicle Delivered',
        'ongoing',
        capi: true,
        event: 'Purchase',
      ),
      _stageJson(
        'lost_sale',
        'Lost Sale / Bought Other Model',
        'not_interested',
        event: 'Contact',
      ),
    ],
  ),
];

/// PIPELINE STAGES — the statuses a lead moves through, which CRM section each
/// one belongs to, and which of them fire a Meta conversion event.
class PipelineStagesScreen extends ConsumerWidget {
  const PipelineStagesScreen({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final AsyncValue<List<_PipelineStage>> async = ref.watch(_stagesProvider);
    return _SettingsPage(
      title: 'Pipeline Stages',
      child: async.when(
        loading: () => const NoboLoading(label: 'Loading your pipeline…'),
        error: (Object error, StackTrace _) => NoboErrorState(
          error: error,
          onRetry: () => ref.invalidate(_stagesProvider),
        ),
        data: (List<_PipelineStage> stages) => _StagesEditor(stages: stages),
      ),
    );
  }
}

class _StagesEditor extends ConsumerStatefulWidget {
  const _StagesEditor({required this.stages});

  final List<_PipelineStage> stages;

  @override
  ConsumerState<_StagesEditor> createState() => _StagesEditorState();
}

class _StagesEditorState extends ConsumerState<_StagesEditor> {
  late List<_PipelineStage> _stages = List<_PipelineStage>.of(widget.stages);

  bool _saving = false;
  bool _adding = false;
  String _newCategory = 'ongoing';
  bool _newCapi = false;
  String? _error;

  final TextEditingController _newName = TextEditingController();
  final TextEditingController _newEvent = TextEditingController(
    text: 'Schedule',
  );

  @override
  void dispose() {
    _newName.dispose();
    _newEvent.dispose();
    super.dispose();
  }

  // ---- writes --------------------------------------------------------------

  void _fail(String message) => setState(() => _error = message);

  Future<void> _save(List<_PipelineStage> next) async {
    setState(() {
      _saving = true;
      _error = null;
    });
    try {
      await ref
          .read(noboHttpProvider)
          .postJson('/api/profile/pipeline-stages', <String, dynamic>{
            'stages': <Map<String, dynamic>>[
              for (final _PipelineStage stage in next) stage.raw,
            ],
          });
      if (!mounted) return;
      setState(() => _stages = next);
    } on NoboFailure catch (e) {
      if (mounted) setState(() => _error = e.message);
    } catch (_) {
      if (mounted) {
        setState(() => _error = 'The pipeline stages could not be saved.');
      }
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  List<_PipelineStage> _replace(
    _PipelineStage original,
    _PipelineStage updated,
  ) {
    return <_PipelineStage>[
      for (final _PipelineStage stage in _stages)
        stage.id == original.id ? updated : stage,
    ];
  }

  Future<void> _addStage() async {
    final String name = _newName.text.trim();
    if (name.isEmpty) {
      _fail('Give the new stage a name first.');
      return;
    }
    if (_stages.any(
      (_PipelineStage stage) => stage.name.trim().toLowerCase() ==
          name.toLowerCase(),
    )) {
      _fail('A stage with this name already exists.');
      return;
    }

    final String slug = name
        .toLowerCase()
        .replaceAll(RegExp(r'\s+'), '_')
        .replaceAll(RegExp(r'[^a-z0-9_]'), '');
    final String event = _newEvent.text.trim();
    final _PipelineStage stage = _PipelineStage(<String, dynamic>{
      'id': slug.isEmpty
          ? 'stage_${DateTime.now().millisecondsSinceEpoch}'
          : slug,
      'name': name,
      'category': _newCategory,
      'enableCapi': _newCapi,
      if (_newCapi) 'capiEventName': event.isEmpty ? name : event,
      'isCustom': true,
    });

    await _save(<_PipelineStage>[..._stages, stage]);
    if (!mounted || _error != null) return;
    setState(() {
      _adding = false;
      _newCategory = 'ongoing';
      _newCapi = false;
      _newName.clear();
      _newEvent.text = 'Schedule';
    });
    _snack(context, '“${stage.name}” added to the pipeline.');
  }

  Future<void> _deleteStage(_PipelineStage stage) async {
    if (_stages.length <= 1) {
      _fail('You must keep at least one pipeline stage.');
      return;
    }
    final bool ok = await showNoboConfirm(
      context: context,
      title: 'Delete stage?',
      message:
          'Are you sure you want to delete stage “${stage.name}”? Leads already '
          'sitting in it keep the name until someone moves them.',
      confirmLabel: 'Delete',
      destructive: true,
    );
    if (!ok || !mounted) return;
    await _save(<_PipelineStage>[
      for (final _PipelineStage existing in _stages)
        if (existing.id != stage.id) existing,
    ]);
  }

  Future<void> _toggleCapi(_PipelineStage stage, bool value) async {
    await _save(
      _replace(
        stage,
        stage.copyWith(capiEnabled: value, capiEventName: stage.capiEventName),
      ),
    );
  }

  Future<void> _pickCategory(_PipelineStage stage) async {
    final String? picked = await _pickOption<String>(
      context: context,
      title: 'CRM section for “${stage.name}”',
      selected: stage.category,
      options: _categoryOptions,
    );
    if (picked == null || picked == stage.category || !mounted) return;
    await _save(_replace(stage, stage.copyWith(category: picked)));
  }

  Future<void> _editEventName(_PipelineStage stage) async {
    final TextEditingController controller = TextEditingController(
      text: stage.capiEventName,
    );
    final String? picked = await showNoboSheet<String>(
      context: context,
      builder: (BuildContext ctx) {
        final NoboColors c = ctx.nobo;
        void submit() {
          final String value = controller.text.trim();
          Navigator.of(ctx).pop(value.isEmpty ? stage.name : value);
        }

        return SafeArea(
          top: false,
          child: Padding(
            padding: const EdgeInsets.fromLTRB(
              NoboSpace.gutter,
              0,
              NoboSpace.gutter,
              NoboSpace.base,
            ),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                NoboSheetHeader(
                  title: 'Meta event name',
                  subtitle:
                      'Sent to the Conversions API when a lead reaches '
                      '“${stage.name}”.',
                  onClose: () => Navigator.of(ctx).pop(),
                ),
                NoboTextField(
                  controller: controller,
                  hint: 'e.g. Schedule',
                  textCapitalization: TextCapitalization.words,
                  onSubmitted: (String _) => submit(),
                ),
                const SizedBox(height: NoboSpace.sm),
                Text(
                  'Meta’s standard events: Lead, Schedule, Contact, '
                  'CompleteRegistration, InitiateCheckout, Purchase, '
                  'ViewContent — or Custom.',
                  style: NoboType.caption.copyWith(
                    color: c.inkTertiary,
                    fontSize: 11,
                    height: 1.45,
                  ),
                ),
                const SizedBox(height: NoboSpace.base),
                NoboButton(label: 'Save event', expand: true, onPressed: submit),
              ],
            ),
          ),
        );
      },
    );
    controller.dispose();
    if (picked == null || !mounted) return;
    await _save(
      _replace(stage, stage.copyWith(capiEventName: picked, capiEnabled: true)),
    );
  }

  Future<void> _resetToDefaults() async {
    final bool ok = await showNoboConfirm(
      context: context,
      title: 'Reset to Universal Business?',
      message:
          'Reset all pipeline stages to Universal Business defaults? Any custom '
          'stages will be removed.',
      confirmLabel: 'Reset',
      destructive: true,
    );
    if (!ok || !mounted) return;
    await _save(<_PipelineStage>[
      for (final Map<String, dynamic> raw in _stagePresets.first.stages)
        _PipelineStage(raw),
    ]);
  }

  Future<void> _loadPreset(_StagePreset preset) async {
    final bool ok = await showNoboConfirm(
      context: context,
      title: 'Load “${preset.label}”?',
      message:
          'Load the “${preset.label}” pipeline template? It replaces the stages '
          'you have now, and you can customise it afterwards.',
      confirmLabel: 'Load template',
    );
    if (!ok || !mounted) return;
    await _save(<_PipelineStage>[
      for (final Map<String, dynamic> raw in preset.stages) _PipelineStage(raw),
    ]);
  }

  // ---- build ---------------------------------------------------------------

  int _count(String category) => _stages
      .where((_PipelineStage stage) => stage.category == category)
      .length;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final int capiActive = _stages
        .where((_PipelineStage stage) => stage.capiEnabled)
        .length;

    return ListView(
      padding: _pagePadding,
      children: <Widget>[
        Text(
          'Lead statuses, the CRM section each one belongs to, and the Meta '
          'Conversion API events a stage fires when a lead reaches it.',
          style: NoboType.caption.copyWith(color: c.inkSecondary, height: 1.5),
        ),
        const SizedBox(height: NoboSpace.base),
        Row(
          children: <Widget>[
            Expanded(
              child: NoboButton(
                label: 'Reset defaults',
                icon: Icons.refresh_rounded,
                variant: NoboButtonVariant.outline,
                size: NoboButtonSize.small,
                onPressed: _saving ? null : () => unawaited(_resetToDefaults()),
              ),
            ),
            const SizedBox(width: NoboSpace.sm),
            Expanded(
              child: NoboButton(
                label: _saving ? 'Saving…' : 'Save settings',
                icon: Icons.save_rounded,
                size: NoboButtonSize.small,
                loading: _saving,
                onPressed: _saving ? null : () => unawaited(_save(_stages)),
              ),
            ),
          ],
        ),
        if (_error != null) ...<Widget>[
          const SizedBox(height: NoboSpace.md),
          NoboInlineError(
            message: _error!,
            onDismiss: () => setState(() => _error = null),
          ),
        ],
        const SizedBox(height: NoboSpace.lg),
        _stats(c, capiActive),
        const SizedBox(height: NoboSpace.lg),
        _presetsCard(c),
        const SizedBox(height: NoboSpace.md),
        _stagesCard(c),
        const SizedBox(height: NoboSpace.xl),
        _footnote(c),
      ],
    );
  }

  Widget _stats(NoboColors c, int capiActive) {
    return Column(
      children: <Widget>[
        Row(
          children: <Widget>[
            Expanded(
              child: _StatTile(
                label: 'Total stages',
                value: '${_stages.length}',
              ),
            ),
            const SizedBox(width: NoboSpace.sm),
            Expanded(
              child: _StatTile(
                label: 'Fresh bucket',
                value: '${_count('fresh')}',
                tone: _StatTone.brand,
              ),
            ),
          ],
        ),
        const SizedBox(height: NoboSpace.sm),
        Row(
          children: <Widget>[
            Expanded(
              child: _StatTile(
                label: 'Ongoing bucket',
                value: '${_count('ongoing')}',
                tone: _StatTone.accent,
              ),
            ),
            const SizedBox(width: NoboSpace.sm),
            Expanded(
              child: _StatTile(
                label: 'Meta CAPI triggers',
                value: '$capiActive active',
                tone: _StatTone.positive,
              ),
            ),
          ],
        ),
      ],
    );
  }

  Widget _presetsCard(NoboColors c) {
    return NoboCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          const _CardIntro(
            icon: Icons.auto_awesome_rounded,
            title: 'One-click industry templates',
            description:
                'Tap a template to switch the whole workflow. Every stage stays '
                'editable afterwards.',
          ),
          const SizedBox(height: NoboSpace.md),
          for (int i = 0; i < _stagePresets.length; i++) ...<Widget>[
            if (i > 0) const SizedBox(height: NoboSpace.sm),
            _presetTile(c, _stagePresets[i]),
          ],
        ],
      ),
    );
  }

  Widget _presetTile(NoboColors c, _StagePreset preset) {
    return InkWell(
      onTap: _saving ? null : () => unawaited(_loadPreset(preset)),
      borderRadius: NoboRadius.rMd,
      child: Container(
        padding: const EdgeInsets.all(NoboSpace.md),
        decoration: BoxDecoration(
          color: c.surfaceSunken,
          borderRadius: NoboRadius.rMd,
          border: Border.all(color: c.border),
        ),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Text(preset.icon, style: const TextStyle(fontSize: 17)),
            const SizedBox(width: NoboSpace.md),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Text(
                    preset.label,
                    style: NoboType.label.copyWith(color: c.ink),
                  ),
                  const SizedBox(height: 1),
                  Text(
                    preset.description,
                    style: NoboType.caption.copyWith(
                      color: c.inkSecondary,
                      fontSize: 11,
                      height: 1.4,
                    ),
                  ),
                ],
              ),
            ),
            const SizedBox(width: NoboSpace.sm),
            Text(
              '${preset.stages.length}',
              style: NoboType.numeric(
                NoboType.caption,
              ).copyWith(color: c.inkTertiary, fontSize: 11),
            ),
          ],
        ),
      ),
    );
  }

  Widget _stagesCard(NoboColors c) {
    return NoboCard(
      padding: EdgeInsets.zero,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Padding(
            padding: const EdgeInsets.all(NoboSpace.base),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                const _CardIntro(
                  title: 'Configured stages',
                  description:
                      'Map each stage to its primary CRM section and choose '
                      'whether it dispatches a Meta conversion event.',
                ),
                const SizedBox(height: NoboSpace.md),
                NoboButton(
                  label: _adding ? 'Close the form' : 'Add custom stage',
                  icon: _adding ? Icons.close_rounded : Icons.add_rounded,
                  variant: _adding
                      ? NoboButtonVariant.outline
                      : NoboButtonVariant.primary,
                  size: NoboButtonSize.small,
                  expand: true,
                  onPressed: () => setState(() => _adding = !_adding),
                ),
                if (_adding) ...<Widget>[
                  const SizedBox(height: NoboSpace.md),
                  _addForm(c),
                ],
              ],
            ),
          ),
          Divider(height: 1, color: c.hairline),
          if (_stages.isEmpty)
            Padding(
              padding: const EdgeInsets.only(top: NoboSpace.lg),
              child: NoboEmptyState(
                compact: true,
                icon: Icons.view_kanban_outlined,
                title: 'No pipeline stages yet',
                message:
                    'A lead has to be somewhere. Add your first stage, or load '
                    'one of the industry templates above to start from a full '
                    'workflow.',
                actionLabel: 'Add custom stage',
                onAction: () => setState(() => _adding = true),
              ),
            )
          else
            for (int i = 0; i < _stages.length; i++) ...<Widget>[
              if (i > 0) Divider(height: 1, color: c.hairline),
              _stageRow(c, _stages[i]),
            ],
          const SizedBox(height: NoboSpace.sm),
        ],
      ),
    );
  }

  Widget _addForm(NoboColors c) {
    return Container(
      padding: const EdgeInsets.all(NoboSpace.md),
      decoration: BoxDecoration(
        color: c.surfaceSunken,
        borderRadius: NoboRadius.rMd,
        border: Border.all(color: c.primary.withValues(alpha: 0.35)),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Text(
            'Create a pipeline stage',
            style: NoboType.label.copyWith(color: c.ink),
          ),
          const SizedBox(height: NoboSpace.md),
          NoboTextField(
            controller: _newName,
            label: 'Stage name',
            hint: 'e.g. Virtual Demo Done',
            textCapitalization: TextCapitalization.words,
          ),
          const SizedBox(height: NoboSpace.md),
          _ValueRow(
            label: 'CRM section',
            value: _categoryLabel(_newCategory),
            onTap: () => unawaited(_pickNewCategory()),
          ),
          Divider(height: 1, color: c.hairline),
          _SwitchRow(
            title: 'Send to Meta',
            detail: 'Dispatch a Conversions API event on this stage.',
            value: _newCapi,
            onChanged: (bool value) => setState(() => _newCapi = value),
          ),
          if (_newCapi) ...<Widget>[
            const SizedBox(height: NoboSpace.xs),
            NoboTextField(
              controller: _newEvent,
              label: 'Meta event name',
              hint: 'e.g. Schedule',
              textCapitalization: TextCapitalization.words,
            ),
          ],
          const SizedBox(height: NoboSpace.md),
          Row(
            children: <Widget>[
              Expanded(
                child: NoboButton(
                  label: 'Cancel',
                  variant: NoboButtonVariant.ghost,
                  size: NoboButtonSize.small,
                  onPressed: _saving
                      ? null
                      : () => setState(() => _adding = false),
                ),
              ),
              const SizedBox(width: NoboSpace.sm),
              Expanded(
                child: NoboButton(
                  label: 'Save & add stage',
                  size: NoboButtonSize.small,
                  loading: _saving,
                  onPressed: _saving ? null : () => unawaited(_addStage()),
                ),
              ),
            ],
          ),
        ],
      ),
    );
  }

  Future<void> _pickNewCategory() async {
    final String? picked = await _pickOption<String>(
      context: context,
      title: 'CRM section',
      selected: _newCategory,
      options: _categoryOptions,
    );
    if (picked == null || !mounted) return;
    setState(() => _newCategory = picked);
  }

  Widget _stageRow(NoboColors c, _PipelineStage stage) {
    return Padding(
      padding: const EdgeInsets.fromLTRB(
        NoboSpace.base,
        NoboSpace.md,
        NoboSpace.sm,
        NoboSpace.md,
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Container(
                width: 9,
                height: 9,
                decoration: BoxDecoration(
                  color: _categoryColor(c, stage.category),
                  shape: BoxShape.circle,
                ),
              ),
              const SizedBox(width: NoboSpace.sm),
              Expanded(
                child: Text(
                  stage.name,
                  style: NoboType.bodyStrong.copyWith(color: c.ink),
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                ),
              ),
              if (stage.isCustom) ...<Widget>[
                const NoboPill(
                  label: 'Custom',
                  dense: true,
                  tone: NoboPillTone.accent,
                ),
                const SizedBox(width: NoboSpace.xxs),
              ],
              IconButton(
                onPressed: _saving ? null : () => unawaited(_deleteStage(stage)),
                tooltip: 'Delete stage',
                icon: Icon(
                  Icons.delete_outline_rounded,
                  size: 18,
                  color: c.inkTertiary,
                ),
              ),
            ],
          ),
          Padding(
            padding: const EdgeInsets.only(left: 17, right: NoboSpace.sm),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                InkWell(
                  onTap: _saving ? null : () => unawaited(_pickCategory(stage)),
                  borderRadius: NoboRadius.rXs,
                  child: Padding(
                    padding: const EdgeInsets.symmetric(vertical: 3),
                    child: Row(
                      children: <Widget>[
                        NoboPill(
                          label: _categoryLabel(stage.category),
                          dense: true,
                          tone: _categoryTone(stage.category),
                        ),
                        const SizedBox(width: 4),
                        Icon(
                          Icons.expand_more_rounded,
                          size: 15,
                          color: c.inkTertiary,
                        ),
                      ],
                    ),
                  ),
                ),
                Row(
                  children: <Widget>[
                    Icon(
                      Icons.bolt_rounded,
                      size: 15,
                      color: stage.capiEnabled ? c.credit : c.inkTertiary,
                    ),
                    const SizedBox(width: 5),
                    Expanded(
                      child: Text(
                        stage.capiEnabled
                            ? 'Sent to Meta on this stage'
                            : 'Not dispatched to Meta',
                        style: NoboType.caption.copyWith(
                          color: stage.capiEnabled
                              ? c.inkSecondary
                              : c.inkTertiary,
                          fontSize: 11,
                        ),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                      ),
                    ),
                    Switch.adaptive(
                      value: stage.capiEnabled,
                      onChanged: _saving
                          ? null
                          : (bool value) => unawaited(
                              _toggleCapi(stage, value),
                            ),
                    ),
                  ],
                ),
                if (stage.capiEnabled)
                  InkWell(
                    onTap: _saving
                        ? null
                        : () => unawaited(_editEventName(stage)),
                    borderRadius: NoboRadius.rXs,
                    child: Padding(
                      padding: const EdgeInsets.only(bottom: NoboSpace.sm),
                      child: Row(
                        children: <Widget>[
                          Expanded(
                            child: Text(
                              'Meta event · ${stage.capiEventName}',
                              style: NoboType.label.copyWith(color: c.primary),
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                            ),
                          ),
                          Icon(
                            Icons.edit_outlined,
                            size: 13,
                            color: c.primary,
                          ),
                        ],
                      ),
                    ),
                  ),
              ],
            ),
          ),
        ],
      ),
    );
  }

  Widget _footnote(NoboColors c) {
    return DecoratedBox(
      decoration: BoxDecoration(
        color: c.surfaceSunken,
        borderRadius: BorderRadius.circular(NoboRadius.lg),
      ),
      child: Padding(
        padding: const EdgeInsets.all(NoboSpace.base),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Row(
              children: <Widget>[
                Icon(Icons.info_outline_rounded, size: 15, color: c.inkSecondary),
                const SizedBox(width: NoboSpace.sm),
                Text(
                  'How these are stored',
                  style: NoboType.label.copyWith(color: c.ink),
                ),
              ],
            ),
            const SizedBox(height: NoboSpace.sm),
            Text(
              'The stages are saved as JSON inside the profile’s badges, behind '
              'a __PIPELINE_STAGES__: prefix, so they survive alongside the '
              'account’s other badges and need no extra table. Every change is '
              'written immediately; “Save settings” simply re-sends the list.\n\n'
              'Stage names are not renamed here. Each lead stores its stage as '
              'text, so renaming one would leave every lead already sitting in '
              'it behind — the web dashboard does not offer it either. Deleting '
              'a custom stage and adding the new name is the safe way round.',
              style: NoboType.caption.copyWith(
                color: c.inkSecondary,
                height: 1.5,
              ),
            ),
          ],
        ),
      ),
    );
  }
}

enum _StatTone { neutral, brand, accent, positive }

class _StatTile extends StatelessWidget {
  const _StatTile({
    required this.label,
    required this.value,
    this.tone = _StatTone.neutral,
  });

  final String label;
  final String value;
  final _StatTone tone;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final (Color bg, Color fg) = switch (tone) {
      _StatTone.brand => (c.primaryWash, c.primary),
      _StatTone.accent => (c.accentWash, c.accent),
      _StatTone.positive => (c.positiveWash, c.positive),
      _StatTone.neutral => (c.surface, c.inkSecondary),
    };

    return Container(
      padding: const EdgeInsets.all(NoboSpace.md),
      decoration: BoxDecoration(
        color: bg,
        borderRadius: NoboRadius.rLg,
        border: Border.all(color: c.border),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Text(
            label.toUpperCase(),
            style: NoboType.micro.copyWith(
              color: fg,
              fontSize: 9.5,
              letterSpacing: 0.6,
            ),
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
          ),
          const SizedBox(height: 2),
          Text(
            value,
            style: NoboType.numeric(
              NoboType.headline,
            ).copyWith(color: c.ink),
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
          ),
        ],
      ),
    );
  }
}

// ---------------------------------------------------------------------------
// 3 · Profile automation
// ---------------------------------------------------------------------------

final FutureProvider<_AutomationPanel> _automationProvider =
    FutureProvider<_AutomationPanel>((Ref ref) async {
      final Map<String, dynamic> json = await ref
          .watch(noboHttpProvider)
          .getJson('/api/automation/settings');
      final Object? raw = json['settings'];
      if (raw is! Map<String, dynamic>) {
        throw const NoboFailure(
          NoboFailureKind.server,
          'Your automation settings could not be read.',
        );
      }
      return _AutomationPanel(
        settings: _AutomationSettings.fromJson(raw),
        whatsappConnected: json['whatsappConnected'] == true,
        deliveryNumber: (json['deliveryNumber'] as String?)?.trim(),
        telephonyConfigured: json['telephonyConfigured'] == true,
      );
    }, name: 'automationSettings');

/// The single `tenant_automations` row every cron reads.
@immutable
class _AutomationSettings {
  const _AutomationSettings({
    required this.masterEnabled,
    required this.dailyCreative,
    required this.videoReel,
    required this.weeklyWhatsapp,
    required this.aiCalling,
    required this.websiteAutobuild,
    required this.timezone,
    required this.creativeHour,
    required this.videoCadenceDays,
    required this.weeklySendDow,
    required this.callWindowStart,
    required this.callWindowEnd,
    required this.callMaxAttempts,
    required this.billAutomation,
  });

  final bool masterEnabled;
  final bool dailyCreative;
  final bool videoReel;
  final bool weeklyWhatsapp;
  final bool aiCalling;
  final bool websiteAutobuild;
  final String timezone;
  final int creativeHour;
  final int videoCadenceDays;
  final int weeklySendDow;
  final int callWindowStart;
  final int callWindowEnd;
  final int callMaxAttempts;
  final bool billAutomation;

  factory _AutomationSettings.fromJson(Map<String, dynamic> json) {
    return _AutomationSettings(
      masterEnabled: json['master_enabled'] == true,
      dailyCreative: json['daily_creative'] == true,
      videoReel: json['video_reel'] == true,
      weeklyWhatsapp: json['weekly_whatsapp'] == true,
      aiCalling: json['ai_calling'] == true,
      websiteAutobuild: json['website_autobuild'] == true,
      timezone: (json['timezone'] as String? ?? '').trim().isEmpty
          ? 'Asia/Kolkata'
          : (json['timezone'] as String).trim(),
      creativeHour: _intOr(json['creative_hour_local'], 9, 0, 23),
      videoCadenceDays: _intOr(json['video_cadence_days'], 3, 1, 30),
      weeklySendDow: _intOr(json['weekly_send_dow'], 1, 0, 6),
      callWindowStart: _intOr(json['call_window_start'], 10, 0, 23),
      callWindowEnd: _intOr(json['call_window_end'], 19, 0, 23),
      callMaxAttempts: _intOr(json['call_max_attempts'], 3, 1, 60),
      billAutomation: json['bill_automation'] == true,
    );
  }

  _AutomationSettings copyWith({
    bool? masterEnabled,
    bool? dailyCreative,
    bool? videoReel,
    bool? weeklyWhatsapp,
    bool? aiCalling,
    bool? websiteAutobuild,
    int? creativeHour,
    int? videoCadenceDays,
    int? weeklySendDow,
    int? callWindowStart,
    int? callWindowEnd,
    int? callMaxAttempts,
    bool? billAutomation,
  }) {
    return _AutomationSettings(
      masterEnabled: masterEnabled ?? this.masterEnabled,
      dailyCreative: dailyCreative ?? this.dailyCreative,
      videoReel: videoReel ?? this.videoReel,
      weeklyWhatsapp: weeklyWhatsapp ?? this.weeklyWhatsapp,
      aiCalling: aiCalling ?? this.aiCalling,
      websiteAutobuild: websiteAutobuild ?? this.websiteAutobuild,
      timezone: timezone,
      creativeHour: creativeHour ?? this.creativeHour,
      videoCadenceDays: videoCadenceDays ?? this.videoCadenceDays,
      weeklySendDow: weeklySendDow ?? this.weeklySendDow,
      callWindowStart: callWindowStart ?? this.callWindowStart,
      callWindowEnd: callWindowEnd ?? this.callWindowEnd,
      callMaxAttempts: callMaxAttempts ?? this.callMaxAttempts,
      billAutomation: billAutomation ?? this.billAutomation,
    );
  }
}

int _intOr(Object? value, int fallback, int min, int max) {
  if (value is int) return value.clamp(min, max);
  if (value is num) return value.round().clamp(min, max);
  if (value is String) {
    final int? parsed = int.tryParse(value.trim());
    if (parsed != null) return parsed.clamp(min, max);
  }
  return fallback;
}

const List<String> _dow = <String>[
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
];

const List<int> _videoCadences = <int>[1, 2, 3, 4, 5, 7, 14];

String _hourLabel(int hour) {
  final int suffixHour = hour % 12 == 0 ? 12 : hour % 12;
  return '$suffixHour:00 ${hour < 12 ? 'AM' : 'PM'}';
}

/// PROFILE AUTOMATION — the switchboard for everything the account does
/// unattended: daily creative, the video reel, the weekly WhatsApp check-in, AI
/// calling and the website build.
class ProfileAutomationScreen extends ConsumerWidget {
  const ProfileAutomationScreen({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final AsyncValue<_AutomationPanel> async = ref.watch(_automationProvider);
    return _SettingsPage(
      title: 'Marketing Automation',
      child: async.when(
        loading: () => const NoboLoading(
          label: 'Loading automation settings…',
        ),
        error: (Object error, StackTrace _) => NoboErrorState(
          error: error,
          onRetry: () => ref.invalidate(_automationProvider),
        ),
        data: (_AutomationPanel panel) => _AutomationEditor(panel: panel),
      ),
    );
  }
}

class _AutomationEditor extends ConsumerStatefulWidget {
  const _AutomationEditor({required this.panel});

  final _AutomationPanel panel;

  @override
  ConsumerState<_AutomationEditor> createState() => _AutomationEditorState();
}

class _AutomationEditorState extends ConsumerState<_AutomationEditor> {
  late _AutomationSettings _settings = widget.panel.settings;
  bool _dirty = false;

  bool get _off => !_settings.masterEnabled;

  void _apply(_AutomationSettings next) {
    setState(() {
      _settings = next;
      _dirty = true;
    });
  }

  Future<void> _pickHour({
    required String title,
    required int current,
    required _AutomationSettings Function(int hour) apply,
  }) async {
    final int? picked = await _pickOption<int>(
      context: context,
      title: title,
      selected: current,
      options: <({int value, String label})>[
        for (int hour = 0; hour < 24; hour++)
          (value: hour, label: _hourLabel(hour)),
      ],
    );
    if (picked == null || picked == current || !mounted) return;
    _apply(apply(picked));
  }

  Future<void> _pickVideoCadence() async {
    final int? picked = await _pickOption<int>(
      context: context,
      title: 'Video every',
      selected: _settings.videoCadenceDays,
      options: <({int value, String label})>[
        for (final int days in _videoCadences)
          (value: days, label: '$days day${days == 1 ? '' : 's'}'),
      ],
    );
    if (picked == null || picked == _settings.videoCadenceDays || !mounted) {
      return;
    }
    _apply(_settings.copyWith(videoCadenceDays: picked));
  }

  Future<void> _pickWeekday() async {
    final int? picked = await _pickOption<int>(
      context: context,
      title: 'Weekly check-in on',
      selected: _settings.weeklySendDow,
      options: <({int value, String label})>[
        for (int day = 0; day < _dow.length; day++)
          (value: day, label: _dow[day]),
      ],
    );
    if (picked == null || picked == _settings.weeklySendDow || !mounted) {
      return;
    }
    _apply(_settings.copyWith(weeklySendDow: picked));
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;

    return ListView(
      padding: _pagePadding,
      children: <Widget>[
        Text(
          'Your department runs by default. Switch off anything you would '
          'rather handle yourself.',
          style: NoboType.caption.copyWith(color: c.inkSecondary, height: 1.5),
        ),
        const SizedBox(height: NoboSpace.base),
        _writeGapCard(c),
        const SizedBox(height: NoboSpace.md),
        _masterCard(c),
        const SizedBox(height: NoboSpace.md),
        Opacity(
          opacity: _off ? 0.5 : 1,
          child: IgnorePointer(
            ignoring: _off,
            child: Column(
              children: <Widget>[
                _featuresCard(c),
                const SizedBox(height: NoboSpace.md),
                _timingCard(c),
              ],
            ),
          ),
        ),
        const SizedBox(height: NoboSpace.md),
        NoboCard(
          padding: EdgeInsets.zero,
          child: InkWell(
            onTap: () => unawaited(
              _openWebPage(
                context,
                title: 'Product rotation',
                path: '/dashboard/profile/creation-automation',
              ),
            ),
            child: Padding(
              padding: const EdgeInsets.symmetric(
                horizontal: NoboSpace.base,
                vertical: NoboSpace.md,
              ),
              child: Row(
                children: <Widget>[
                  Icon(Icons.tune_rounded, size: 16, color: c.inkTertiary),
                  const SizedBox(width: NoboSpace.md),
                  Expanded(
                    child: Text(
                      'Product rotation',
                      style: NoboType.body.copyWith(color: c.ink),
                    ),
                  ),
                  Icon(
                    Icons.open_in_new_rounded,
                    size: 13,
                    color: c.inkTertiary,
                  ),
                ],
              ),
            ),
          ),
        ),
        const SizedBox(height: NoboSpace.base),
        const NoboButton(
          label: 'Save changes',
          icon: Icons.save_rounded,
          expand: true,
          onPressed: null,
        ),
        const SizedBox(height: NoboSpace.sm),
        Text(
          _dirty
              ? 'Unsaved changes — they stay on this screen until the app can '
                    'send them.'
              : 'These are the settings every scheduled run currently uses.',
          style: NoboType.caption.copyWith(
            color: _dirty ? c.caution : c.inkTertiary,
            fontSize: 11,
            height: 1.45,
          ),
        ),
        const SizedBox(height: NoboSpace.xl),
        _howItRuns(c),
      ],
    );
  }

  /// The one honest thing to say about this page: the endpoint takes PATCH, and
  /// `NoboHttp` has GET and POST. A Save button that never sends anything would
  /// be worse than a page that says so.
  Widget _writeGapCard(NoboColors c) {
    return NoboCard(
      color: c.cautionWash,
      border: false,
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Icon(Icons.lock_outline_rounded, size: 17, color: c.caution),
          const SizedBox(width: NoboSpace.md),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Text(
                  'Read-only for now',
                  style: NoboType.bodyStrong.copyWith(color: c.ink),
                ),
                const SizedBox(height: 2),
                Text(
                  'This policy is saved with a PATCH request and the app cannot '
                  'send one yet, so the switches below show what is running '
                  'rather than change it. Turn a feature off on the web '
                  'dashboard and it takes effect on the next run.',
                  style: NoboType.caption.copyWith(
                    color: c.inkSecondary,
                    height: 1.45,
                  ),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }

  Widget _masterCard(NoboColors c) {
    return NoboCard(
      color: _off ? c.dangerWash : c.positiveWash,
      border: false,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Icon(
                _off
                    ? Icons.pause_circle_outline_rounded
                    : Icons.play_circle_outline_rounded,
                size: 20,
                color: _off ? c.danger : c.positive,
              ),
              const SizedBox(width: NoboSpace.md),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Text(
                      'Run my marketing automatically',
                      style: NoboType.subtitle.copyWith(color: c.ink),
                    ),
                    const SizedBox(height: 2),
                    Text(
                      _off
                          ? 'Everything below is paused. Nothing is generated, '
                                'sent or called.'
                          : 'Your workflow is live and running on schedule.',
                      style: NoboType.caption.copyWith(
                        color: c.inkSecondary,
                        height: 1.45,
                      ),
                    ),
                  ],
                ),
              ),
              const SizedBox(width: NoboSpace.sm),
              Switch.adaptive(
                value: _settings.masterEnabled,
                onChanged: (bool value) =>
                    _apply(_settings.copyWith(masterEnabled: value)),
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.sm),
          Wrap(
            spacing: 6,
            runSpacing: 6,
            children: <Widget>[
              NoboPill(
                label: _off ? 'Paused' : 'Live',
                dense: true,
                tone: _off ? NoboPillTone.danger : NoboPillTone.positive,
              ),
              NoboPill(
                label: _settings.timezone,
                dense: true,
                tone: NoboPillTone.neutral,
              ),
            ],
          ),
        ],
      ),
    );
  }

  Widget _featuresCard(NoboColors c) {
    final String? whatsappWarning =
        widget.panel.whatsappConnected
        ? null
        : 'WhatsApp is not connected — this will stay idle until it is.';
    final String? telephonyWarning = widget.panel.telephonyConfigured
        ? null
        : 'No phone number assigned — calls cannot be placed yet.';
    final String? delivery = widget.panel.deliveryNumber;

    return NoboCard(
      child: Column(
        children: <Widget>[
          _SwitchRow(
            title: 'Daily creative',
            detail:
                'One AI creative per day for your next property in rotation, '
                'with WhatsApp copy, sent to your number.',
            value: _settings.dailyCreative,
            onChanged: (bool value) =>
                _apply(_settings.copyWith(dailyCreative: value)),
          ),
          Divider(height: 1, color: c.hairline),
          _SwitchRow(
            title: 'Video reel',
            detail:
                'A 30-second vertical commercial for one property, on a cadence '
                'you choose.',
            value: _settings.videoReel,
            warning: whatsappWarning,
            onChanged: (bool value) =>
                _apply(_settings.copyWith(videoReel: value)),
          ),
          Divider(height: 1, color: c.hairline),
          _SwitchRow(
            title: 'Weekly WhatsApp check-in',
            detail:
                'A weekly template message to leads that have not booked yet.',
            value: _settings.weeklyWhatsapp,
            warning: whatsappWarning,
            onChanged: (bool value) =>
                _apply(_settings.copyWith(weeklyWhatsapp: value)),
          ),
          Divider(height: 1, color: c.hairline),
          _SwitchRow(
            title: 'AI calling',
            detail:
                'Calls fresh leads that have not booked or answered, on a fixed '
                'cadence.',
            value: _settings.aiCalling,
            warning: telephonyWarning,
            onChanged: (bool value) =>
                _apply(_settings.copyWith(aiCalling: value)),
          ),
          Divider(height: 1, color: c.hairline),
          _SwitchRow(
            title: 'Website',
            detail:
                'Builds and keeps your listing website live, indexed by Google.',
            value: _settings.websiteAutobuild,
            onChanged: (bool value) =>
                _apply(_settings.copyWith(websiteAutobuild: value)),
          ),
          if (widget.panel.whatsappConnected) ...<Widget>[
            Divider(height: 1, color: c.hairline),
            Padding(
              padding: const EdgeInsets.only(top: NoboSpace.md),
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Icon(
                    Icons.chat_bubble_outline_rounded,
                    size: 14,
                    color: c.positive,
                  ),
                  const SizedBox(width: NoboSpace.sm),
                  Expanded(
                    child: Text(
                      delivery == null || delivery.isEmpty
                          ? 'WhatsApp is connected.'
                          : 'WhatsApp is connected — deliveries go to $delivery.',
                      style: NoboType.caption.copyWith(
                        color: c.inkSecondary,
                        fontSize: 11,
                        height: 1.4,
                      ),
                    ),
                  ),
                ],
              ),
            ),
          ],
        ],
      ),
    );
  }

  Widget _timingCard(NoboColors c) {
    return NoboCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          _CardIntro(
            icon: Icons.schedule_rounded,
            title: 'Timing',
            description:
                'All times are local to ${_settings.timezone}.',
          ),
          const SizedBox(height: NoboSpace.sm),
          _ValueRow(
            label: 'Daily creative goes out at',
            value: _hourLabel(_settings.creativeHour),
            onTap: () => unawaited(
              _pickHour(
                title: 'Daily creative goes out at',
                current: _settings.creativeHour,
                apply: (int hour) => _settings.copyWith(creativeHour: hour),
              ),
            ),
          ),
          Divider(height: 1, color: c.hairline),
          _ValueRow(
            label: 'Video every',
            value:
                '${_settings.videoCadenceDays} '
                'day${_settings.videoCadenceDays == 1 ? '' : 's'}',
            onTap: () => unawaited(_pickVideoCadence()),
          ),
          Divider(height: 1, color: c.hairline),
          _ValueRow(
            label: 'Weekly check-in on',
            value: _dow[_settings.weeklySendDow],
            onTap: () => unawaited(_pickWeekday()),
          ),
          Divider(height: 1, color: c.hairline),
          _CallWindowRow(
            start: _settings.callWindowStart,
            end: _settings.callWindowEnd,
            onStart: () => unawaited(
              _pickHour(
                title: 'Calls start at',
                current: _settings.callWindowStart,
                apply: (int hour) => _settings.copyWith(callWindowStart: hour),
              ),
            ),
            onEnd: () => unawaited(
              _pickHour(
                title: 'Calls stop at',
                current: _settings.callWindowEnd,
                apply: (int hour) => _settings.copyWith(callWindowEnd: hour),
              ),
            ),
          ),
          Divider(height: 1, color: c.hairline),
          _MaxAttemptsField(
            value: _settings.callMaxAttempts,
            onChanged: (int attempts) =>
                _apply(_settings.copyWith(callMaxAttempts: attempts)),
          ),
          Divider(height: 1, color: c.hairline),
          _SwitchRow(
            title: 'Charge credits for generated work',
            detail:
                'Creative costs 10 credits, video 50 per 15-second clip. Turn '
                'off if these are included in your plan. When your balance runs '
                'out, generation pauses.',
            value: _settings.billAutomation,
            onChanged: (bool value) =>
                _apply(_settings.copyWith(billAutomation: value)),
          ),
        ],
      ),
    );
  }

  Widget _howItRuns(NoboColors c) {
    return DecoratedBox(
      decoration: BoxDecoration(
        color: c.surfaceSunken,
        borderRadius: BorderRadius.circular(NoboRadius.lg),
      ),
      child: Padding(
        padding: const EdgeInsets.all(NoboSpace.base),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Row(
              children: <Widget>[
                Icon(Icons.shield_outlined, size: 15, color: c.inkSecondary),
                const SizedBox(width: NoboSpace.sm),
                Text(
                  'What this row controls',
                  style: NoboType.label.copyWith(color: c.ink),
                ),
              ],
            ),
            const SizedBox(height: NoboSpace.sm),
            Text(
              'One policy row per account drives every unattended run, so '
              'switching the master off stops all of it at once — nothing is '
              'generated, sent or called, and nothing already produced is '
              'deleted. The individual switches only choose which parts of the '
              'workflow run while the master is on.',
              style: NoboType.caption.copyWith(
                color: c.inkSecondary,
                height: 1.5,
              ),
            ),
          ],
        ),
      ),
    );
  }
}

@immutable
class _AutomationPanel {
  const _AutomationPanel({
    required this.settings,
    required this.whatsappConnected,
    required this.deliveryNumber,
    required this.telephonyConfigured,
  });

  final _AutomationSettings settings;
  final bool whatsappConnected;
  final String? deliveryNumber;
  final bool telephonyConfigured;
}

/// "Call between 10:00 AM and 7:00 PM" — two pickers on one row.
class _CallWindowRow extends StatelessWidget {
  const _CallWindowRow({
    required this.start,
    required this.end,
    required this.onStart,
    required this.onEnd,
  });

  final int start;
  final int end;
  final VoidCallback onStart;
  final VoidCallback onEnd;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: NoboSpace.xs),
      child: Row(
        children: <Widget>[
          Expanded(
            child: Text(
              'Call between',
              style: NoboType.body.copyWith(color: c.ink),
            ),
          ),
          _TimeChip(label: _hourLabel(start), onTap: onStart),
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: 6),
            child: Text(
              'and',
              style: NoboType.caption.copyWith(color: c.inkTertiary),
            ),
          ),
          _TimeChip(label: _hourLabel(end), onTap: onEnd),
        ],
      ),
    );
  }
}

class _TimeChip extends StatelessWidget {
  const _TimeChip({required this.label, required this.onTap});

  final String label;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Semantics(
      button: true,
      label: label,
      child: InkWell(
        onTap: onTap,
        borderRadius: NoboRadius.rSm,
        child: Container(
          padding: const EdgeInsets.symmetric(
            horizontal: NoboSpace.sm,
            vertical: 5,
          ),
          decoration: BoxDecoration(
            color: c.primaryWash,
            borderRadius: NoboRadius.rSm,
          ),
          child: Text(
            label,
            style: NoboType.label.copyWith(color: c.primary, fontSize: 12),
          ),
        ),
      ),
    );
  }
}

/// The one free-number field on the page. The route clamps to 1–60, so does this.
class _MaxAttemptsField extends StatefulWidget {
  const _MaxAttemptsField({required this.value, required this.onChanged});

  final int value;
  final ValueChanged<int> onChanged;

  @override
  State<_MaxAttemptsField> createState() => _MaxAttemptsFieldState();
}

class _MaxAttemptsFieldState extends State<_MaxAttemptsField> {
  late final TextEditingController _controller = TextEditingController(
    text: '${widget.value}',
  );

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: NoboSpace.md),
      child: Row(
        children: <Widget>[
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Text(
                  'Maximum call attempts per lead',
                  style: NoboType.body.copyWith(color: c.ink),
                ),
                const SizedBox(height: 2),
                Text(
                  'Between 1 and 60. A lead that never answers stops being '
                  'dialled after this many tries.',
                  style: NoboType.caption.copyWith(
                    color: c.inkTertiary,
                    fontSize: 11,
                    height: 1.4,
                  ),
                ),
              ],
            ),
          ),
          const SizedBox(width: NoboSpace.md),
          SizedBox(
            width: 72,
            child: NoboTextField(
              controller: _controller,
              keyboardType: TextInputType.number,
              onChanged: (String raw) {
                final int? parsed = int.tryParse(raw.trim());
                if (parsed == null || parsed < 1 || parsed > 60) return;
                widget.onChanged(parsed);
              },
            ),
          ),
        ],
      ),
    );
  }
}
