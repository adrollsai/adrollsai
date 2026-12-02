import 'dart:async';

import 'package:flutter/gestures.dart';
import 'package:flutter/material.dart';
import 'package:url_launcher/url_launcher.dart';

import '../../core/design/nobo_colors.dart';

/// WhatsApp's own inline markup, rendered as text.
///
/// The web page (`app/dashboard/whatsapp/page.tsx`,
/// `renderFormattedWhatsAppText`) splits every line on
/// `https?://… | *bold* | _italic_ | ~strike~` and styles the pieces. This is the
/// same tokenizer expressed as inline spans, so a bubble reads on the phone
/// exactly as it does in the browser — including the double and triple asterisks
/// the Meta template editor produces, which WhatsApp treats as `*bold*`.
///
/// Links are tappable and open through `url_launcher`, as the web page's `<a>`s
/// do. A link inside a bubble must not swallow the tap that selects the
/// conversation, so the recogniser is attached to the link span alone.
class WhatsAppFormattedText extends StatefulWidget {
  const WhatsAppFormattedText(
    this.text, {
    required this.style,
    this.linkStyle,
    this.strikeStyle,
    this.onOpenLink,
    this.textAlign = TextAlign.start,
    super.key,
  });

  /// The raw message body, `{{1}}` placeholders already filled by the caller.
  final String text;

  /// Body type. Bold, italic, strike and link are derived from it.
  final TextStyle style;

  /// Blue-600 underline in the web app; defaults to a semibold primary tone.
  final TextStyle? linkStyle;

  /// The web app draws strikethrough text in slate-500 rather than body ink.
  final TextStyle? strikeStyle;

  /// Overrides opening the URL externally — used where the caller wants to hand
  /// the link to an in-app viewer instead.
  final ValueChanged<Uri>? onOpenLink;

  final TextAlign textAlign;

  @override
  State<WhatsAppFormattedText> createState() => _WhatsAppFormattedTextState();
}

class _WhatsAppFormattedTextState extends State<WhatsAppFormattedText> {
  /// `https?://…` or a delimited `*bold*` / `_italic_` / `~strike~` run. Tokens
  /// never contain a newline, so line structure survives parsing untouched.
  static final RegExp _token = RegExp(
    r'''(https?://[^\s<>"']+|\*[^*\n]+\*|_[^_\n]+_|~[^~\n]+~)''',
  );

  final List<TapGestureRecognizer> _recognizers = <TapGestureRecognizer>[];
  List<InlineSpan> _spans = const <InlineSpan>[];

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    // Colours come from the theme extension, which is only readable once the
    // element is mounted — hence here rather than in `initState`.
    _spans = _parse();
  }

  @override
  void didUpdateWidget(WhatsAppFormattedText oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.text != widget.text ||
        oldWidget.style != widget.style ||
        oldWidget.linkStyle != widget.linkStyle ||
        oldWidget.strikeStyle != widget.strikeStyle) {
      _spans = _parse();
    }
  }

  @override
  void dispose() {
    _disposeRecognizers();
    super.dispose();
  }

  void _disposeRecognizers() {
    for (final TapGestureRecognizer recognizer in _recognizers) {
      recognizer.dispose();
    }
    _recognizers.clear();
  }

  List<InlineSpan> _parse() {
    _disposeRecognizers();

    final NoboColors c = context.nobo;
    final TextStyle base = widget.style;
    final TextStyle strong = base.copyWith(fontWeight: FontWeight.w700);
    final TextStyle italic = base.copyWith(fontStyle: FontStyle.italic);
    final TextStyle struck = (widget.strikeStyle ?? base).copyWith(
      decoration: TextDecoration.lineThrough,
    );
    final TextStyle link =
        widget.linkStyle ??
        base.copyWith(
          color: c.primary,
          fontWeight: FontWeight.w600,
          decoration: TextDecoration.underline,
          decorationColor: c.primary,
        );

    // Meta's editor emits `**text**` and `***text***`; WhatsApp renders both as
    // bold, so they are collapsed before the tokens are read.
    final String normalised = widget.text.replaceAll(RegExp(r'\*{2,3}'), '*');
    final List<InlineSpan> spans = <InlineSpan>[];

    int cursor = 0;
    for (final RegExpMatch match in _token.allMatches(normalised)) {
      if (match.start > cursor) {
        spans.add(
          TextSpan(text: normalised.substring(cursor, match.start), style: base),
        );
      }
      final String token = match.group(0)!;
      if (token.startsWith('http://') || token.startsWith('https://')) {
        spans.add(_linkSpan(token, link));
      } else if (token.length > 2 && token.startsWith('*') && token.endsWith('*')) {
        spans.add(
          TextSpan(text: token.substring(1, token.length - 1), style: strong),
        );
      } else if (token.length > 2 && token.startsWith('_') && token.endsWith('_')) {
        spans.add(
          TextSpan(text: token.substring(1, token.length - 1), style: italic),
        );
      } else if (token.length > 2 && token.startsWith('~') && token.endsWith('~')) {
        spans.add(
          TextSpan(text: token.substring(1, token.length - 1), style: struck),
        );
      } else {
        spans.add(TextSpan(text: token, style: base));
      }
      cursor = match.end;
    }

    if (cursor < normalised.length) {
      spans.add(TextSpan(text: normalised.substring(cursor), style: base));
    }
    return spans;
  }

  InlineSpan _linkSpan(String url, TextStyle style) {
    final Uri? uri = Uri.tryParse(url);
    if (uri == null) return TextSpan(text: url, style: style);

    final TapGestureRecognizer recognizer = TapGestureRecognizer()
      ..onTap = () => unawaited(_open(uri));
    _recognizers.add(recognizer);
    return TextSpan(text: url, style: style, recognizer: recognizer);
  }

  Future<void> _open(Uri uri) async {
    final ValueChanged<Uri>? handler = widget.onOpenLink;
    if (handler != null) {
      handler(uri);
      return;
    }
    try {
      await launchUrl(uri, mode: LaunchMode.externalApplication);
    } catch (e) {
      debugPrint('whatsapp link could not be opened: $e');
    }
  }

  @override
  Widget build(BuildContext context) {
    return Text.rich(TextSpan(children: _spans), textAlign: widget.textAlign);
  }
}
