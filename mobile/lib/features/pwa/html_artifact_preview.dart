import 'dart:async';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:path_provider/path_provider.dart';
import 'package:url_launcher/url_launcher.dart';

import '../../core/design/nobo_colors.dart';
import '../../core/design/nobo_metrics.dart';
import '../../core/design/nobo_type.dart';
import '../../core/ui/controls.dart';

/// AN HTML ARTIFACT, SHOWN HONESTLY ON A PHONE.
///
/// The web app renders `components/agent/HtmlArtifactPreview.tsx` as an
/// `<iframe srcDoc>` — a real browser engine, in a framed card, with a
/// code/preview toggle. **Flutter has no HTML renderer**, and this port may not
/// add a dependency for one, so the preview pane here does not pretend:
///
///   * the frame, the title, the code/preview toggle and the `max-h-96` scroll
///     behaviour are the same;
///   * the "preview" is a plain-text extraction of the document (tags stripped,
///     entities decoded, `<script>`/`<style>` dropped) with a note saying so, so
///     the owner can read the artifact's copy without being told it is a render;
///   * the ways to see it *rendered* are the two that actually work on a phone —
///     "Open in browser", which writes the document to a temp file and hands it
///     to the platform browser through `url_launcher`, and "Copy HTML" for
///     anywhere else it should be pasted.
///
/// This is the same decision the CEO findings card makes about a number it could
/// not measure: state the gap rather than draw something that reads like the real
/// thing. When a renderer is worth its weight, only [_previewWell] changes.
class HtmlArtifactPreview extends StatefulWidget {
  const HtmlArtifactPreview({
    required this.html,
    this.title,
    this.aspectRatio,
    super.key,
  });

  /// The artifact's markup. Treated as untrusted text: it is never executed.
  final String html;

  /// Heading shown in the frame. Falls back to the document's own `<title>`,
  /// then its first `<h1>`, then "HTML artifact".
  final String? title;

  /// Width ÷ height for the preview well. Omit for a 260 dp tall well.
  final double? aspectRatio;

  @override
  State<HtmlArtifactPreview> createState() => _HtmlArtifactPreviewState();
}

class _HtmlArtifactPreviewState extends State<HtmlArtifactPreview> {
  bool _showCode = false;
  bool _opening = false;

  // ---- derived copy ------------------------------------------------------

  String get _heading {
    final String declared = widget.title?.trim() ?? '';
    if (declared.isNotEmpty) return declared;
    final String? documentTitle = _firstMatch(
      RegExp(r'<title[^>]*>([\s\S]*?)</title>', caseSensitive: false),
    );
    if (documentTitle != null) return documentTitle;
    final String? heading = _firstMatch(
      RegExp(r'<h1[^>]*>([\s\S]*?)</h1>', caseSensitive: false),
    );
    return heading ?? 'HTML artifact';
  }

  String? _firstMatch(RegExp pattern) {
    final RegExpMatch? match = pattern.firstMatch(widget.html);
    if (match == null) return null;
    final String text = _cleanText(_decodeEntities(match.group(1) ?? ''));
    return text.isEmpty ? null : text;
  }

  String get _extracted =>
      _cleanText(_decodeEntities(_stripMarkup(widget.html)));

  /// The document as it is handed to the browser: the artifact's own markup in
  /// the same wrapper the web component uses, so a Tailwind-styled artifact
  /// looks the way it does in the dashboard.
  String get _document {
    return '<!DOCTYPE html>\n'
        '<html>\n'
        '  <head>\n'
        '    <meta charset="utf-8" />\n'
        '    <meta name="viewport" content="width=device-width, initial-scale=1" />\n'
        '    <title>${_escapeHtml(_heading)}</title>\n'
        '    <script src="https://cdn.tailwindcss.com"></script>\n'
        '  </head>\n'
        '  <body class="bg-white p-4 font-sans antialiased">\n'
        '${widget.html}\n'
        '  </body>\n'
        '</html>\n';
  }

  // ---- actions -----------------------------------------------------------

  Future<void> _openInBrowser() async {
    if (_opening) return;
    setState(() => _opening = true);
    File? file;
    try {
      final Directory dir = await getTemporaryDirectory();
      final String name =
          '${_slug(_heading)}-${DateTime.now().millisecondsSinceEpoch}.html';
      file = File('${dir.path}${Platform.pathSeparator}$name');
      await file.writeAsString(_document, flush: true);

      final bool opened = await launchUrl(
        Uri.file(file.path),
        mode: LaunchMode.externalApplication,
      );
      if (!mounted) return;
      _snack(
        opened
            ? 'Opened in your browser. The file is saved at ${file.path}.'
            : 'Nothing on this device opened an HTML file. Copy the HTML instead, '
                  'or open ${file.path} from a browser app.',
      );
    } catch (_) {
      if (!mounted) return;
      _snack(
        'This phone has no app that opens an HTML file. Copy the HTML instead '
        '— it renders anywhere you paste it.',
      );
    } finally {
      if (mounted) setState(() => _opening = false);
    }
  }

  Future<void> _copyHtml() async {
    await Clipboard.setData(ClipboardData(text: widget.html));
    if (!mounted) return;
    _snack('HTML copied to the clipboard.');
  }

  void _snack(String message) {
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

  // ---- build -------------------------------------------------------------

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    const double radius = NoboRadius.sm;

    return Container(
      decoration: BoxDecoration(
        color: c.surface,
        borderRadius: BorderRadius.circular(NoboRadius.md),
        border: Border.all(color: c.border),
      ),
      clipBehavior: Clip.antiAlias,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          _header(c),
          Container(height: 1, color: c.hairline),
          Padding(
            padding: const EdgeInsets.all(NoboSpace.md),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                _showCode ? _codeWell(c, radius) : _previewWell(c, radius),
                const SizedBox(height: NoboSpace.md),
                _actions(c),
              ],
            ),
          ),
        ],
      ),
    );
  }

  Widget _header(NoboColors c) {
    return Padding(
      padding: const EdgeInsets.fromLTRB(
        NoboSpace.md,
        NoboSpace.sm,
        NoboSpace.xs,
        NoboSpace.sm,
      ),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.center,
        children: <Widget>[
          Container(
            width: 20,
            height: 20,
            decoration: BoxDecoration(
              color: c.accentWash,
              borderRadius: NoboRadius.rXs,
            ),
            child: Icon(Icons.auto_awesome_rounded, size: 12, color: c.accent),
          ),
          const SizedBox(width: NoboSpace.sm),
          Expanded(
            child: Text(
              _heading,
              style: NoboType.label.copyWith(color: c.ink),
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
            ),
          ),
          NoboIconButton(
            icon: _showCode ? Icons.visibility_outlined : Icons.code_rounded,
            size: 32,
            onPressed: () => setState(() => _showCode = !_showCode),
            tooltip: _showCode ? 'View text preview' : 'View code',
          ),
        ],
      ),
    );
  }

  /// The honest half: what the document says, not what it looks like.
  Widget _previewWell(NoboColors c, double radius) {
    final Widget well = Container(
      width: double.infinity,
      padding: const EdgeInsets.all(NoboSpace.md),
      decoration: BoxDecoration(
        color: c.surfaceSunken,
        borderRadius: BorderRadius.circular(radius),
      ),
      child: SingleChildScrollView(
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Text(
              'TEXT PREVIEW · NOT A RENDER',
              style: NoboType.micro.copyWith(
                color: c.inkTertiary,
                fontSize: 9,
                letterSpacing: 0.6,
              ),
            ),
            const SizedBox(height: NoboSpace.xs),
            Text(
              _extracted.isEmpty
                  ? 'This document has no readable text: it is markup and '
                        'styling only. Open it in a browser to see it rendered.'
                  : _excerpt(_extracted, 900),
              style: NoboType.caption.copyWith(
                color: c.inkSecondary,
                height: 1.5,
              ),
            ),
          ],
        ),
      ),
    );

    if (widget.aspectRatio != null && widget.aspectRatio! > 0) {
      return AspectRatio(aspectRatio: widget.aspectRatio!, child: well);
    }
    return ConstrainedBox(
      constraints: const BoxConstraints(maxHeight: 260),
      child: well,
    );
  }

  Widget _codeWell(NoboColors c, double radius) {
    return Container(
      width: double.infinity,
      constraints: const BoxConstraints(maxHeight: 320),
      padding: const EdgeInsets.all(NoboSpace.md),
      decoration: BoxDecoration(
        color: c.navy,
        borderRadius: BorderRadius.circular(radius),
      ),
      child: SingleChildScrollView(
        child: SelectableText(
          widget.html.trim(),
          style: TextStyle(
            fontFamily: 'monospace',
            fontSize: 11,
            height: 1.5,
            color: c.onNavy.withValues(alpha: 0.86),
          ),
        ),
      ),
    );
  }

  Widget _actions(NoboColors c) {
    return Row(
      children: <Widget>[
        Expanded(
          child: NoboButton(
            label: 'Open in browser',
            icon: Icons.open_in_new_rounded,
            size: NoboButtonSize.small,
            variant: NoboButtonVariant.primary,
            loading: _opening,
            expand: true,
            onPressed: _opening ? null : () => unawaited(_openInBrowser()),
          ),
        ),
        const SizedBox(width: NoboSpace.sm),
        Expanded(
          child: NoboButton(
            label: 'Copy HTML',
            icon: Icons.copy_rounded,
            size: NoboButtonSize.small,
            variant: NoboButtonVariant.outline,
            expand: true,
            onPressed: () => unawaited(_copyHtml()),
          ),
        ),
      ],
    );
  }
}

// ---------------------------------------------------------------------------
// Text extraction
// ---------------------------------------------------------------------------

/// Removes everything from the markup that cannot be read as prose, and turns
/// block boundaries into line breaks so the extraction keeps the document's
/// shape instead of running every sentence together.
String _stripMarkup(String html) {
  final String withoutComments = html.replaceAll(
    RegExp(r'<!--[\s\S]*?-->'),
    ' ',
  );
  final String withoutCode = withoutComments.replaceAll(
    RegExp(
      r'<(script|style|noscript)\b[^>]*>[\s\S]*?</\1\s*>',
      caseSensitive: false,
    ),
    ' ',
  );
  final String withBreaks = withoutCode
      .replaceAll(RegExp(r'<br\s*/?>', caseSensitive: false), '\n')
      .replaceAll(
        RegExp(
          r'</(p|div|li|tr|h[1-6]|section|article|header|footer|blockquote|table|ul|ol)\s*>',
          caseSensitive: false,
        ),
        '\n',
      );
  return withBreaks.replaceAll(RegExp(r'<[^>]*>'), ' ');
}

const Map<String, String> _entities = <String, String>{
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&apos;': "'",
  '&#39;': "'",
  '&nbsp;': ' ',
  '&mdash;': '—',
  '&ndash;': '–',
  '&hellip;': '…',
  '&middot;': '·',
  '&lsquo;': '‘',
  '&rsquo;': '’',
  '&ldquo;': '“',
  '&rdquo;': '”',
  '&times;': '×',
  '&copy;': '©',
  '&rupee;': '₹',
};

String _decodeEntities(String text) {
  String out = text;
  for (final MapEntry<String, String> entry in _entities.entries) {
    out = out.replaceAll(entry.key, entry.value);
  }
  // Numeric references: `&#8377;` and `&#x20B9;`.
  out = out.replaceAllMapped(RegExp(r'&#(\d+);'), (Match m) {
    final int? code = int.tryParse(m.group(1) ?? '');
    return code == null ? m.group(0)! : String.fromCharCode(code);
  });
  return out.replaceAllMapped(RegExp(r'&#[xX]([0-9a-fA-F]+);'), (Match m) {
    final int? code = int.tryParse(m.group(1) ?? '', radix: 16);
    return code == null ? m.group(0)! : String.fromCharCode(code);
  });
}

/// Trims each line, collapses runs of whitespace and drops empty lines.
String _cleanText(String text) {
  final List<String> lines = <String>[];
  for (final String raw in text.split('\n')) {
    final String line = raw.replaceAll(RegExp(r'[ \t\u00A0]+'), ' ').trim();
    if (line.isNotEmpty) lines.add(line);
  }
  return lines.join('\n');
}

String _excerpt(String text, int limit) {
  if (text.length <= limit) return text;
  final int cut = text.lastIndexOf(' ', limit);
  final int end = cut <= 0 ? limit : cut;
  return '${text.substring(0, end).trimRight()}…';
}

String _escapeHtml(String text) => text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');

/// A filename that survives every filesystem: lower-case words, hyphens, no
/// leading or trailing separator.
String _slug(String text) {
  final String slug = text
      .toLowerCase()
      .replaceAll(RegExp(r'[^a-z0-9]+'), '-')
      .replaceAll(RegExp(r'^-+|-+$'), '');
  if (slug.isEmpty) return 'artifact';
  return slug.length > 48 ? slug.substring(0, 48) : slug;
}
