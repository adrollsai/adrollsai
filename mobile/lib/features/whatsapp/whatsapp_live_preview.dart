import 'package:flutter/material.dart';

import '../../core/design/nobo_colors.dart';
import '../../core/design/nobo_metrics.dart';
import '../../core/design/nobo_type.dart';
import 'whatsapp_templates.dart';
import 'whatsapp_text.dart';

/// `components/WhatsAppLivePreview.tsx` — the "Your template" card.
///
/// This is the panel the web page opens from *Preview Full Template* and *Preview
/// WhatsApp Card*: a phone-shaped render of a Meta template message, with the
/// header media, the body with `{{1}}`-style placeholders filled from samples,
/// the footer, the timestamp and the button row. It is deliberately a plain
/// reusable widget — nothing here sends, and the growth tools' broadcast composer
/// renders the same card.
///
/// Every colour is WhatsApp's own rather than the app's brand ramp, because this
/// widget's whole job is to look like the message that will land on the
/// customer's phone: body ink, muted footer grey and the `#008069` button green.
class WhatsAppLivePreview extends StatelessWidget {
  const WhatsAppLivePreview({
    required this.bodyText,
    this.headerType,
    this.headerText = '',
    this.headerMediaUrl = '',
    this.sampleLeadName = 'Alex Morgan',
    this.samplePropertyTitle = 'Premium Package / Catalog',
    this.sampleBusinessName = 'AI Assistant',
    this.quickReplyButtons = const <String>[],
    this.ctaUrlText = '',
    this.ctaUrl = '',
    this.ctaPhoneText = '',
    this.ctaPhone = '',
    this.footerText = '',
    this.buttons = const <WhatsAppTemplateButton>[],
    this.showTimestamp = true,
    super.key,
  });

  /// `TEXT`, `IMAGE`, `VIDEO`, `DOCUMENT` — anything else renders no header.
  final String? headerType;
  final String headerText;
  final String headerMediaUrl;

  /// The template body, `{{1}}`-style placeholders still in it.
  final String bodyText;

  final String sampleLeadName;
  final String samplePropertyTitle;
  final String sampleBusinessName;

  final List<String> quickReplyButtons;
  final String ctaUrlText;
  final String ctaUrl;
  final String ctaPhoneText;
  final String ctaPhone;

  final String footerText;

  /// Meta's own button list. When it is empty the quick-reply / CTA fields are
  /// used instead, exactly as the web component falls back.
  final List<WhatsAppTemplateButton> buttons;

  final bool showTimestamp;

  /// WhatsApp's message ink (`#111b21`) and muted grey (`#667781`).
  static const Color _whatsappInk = Color(0xFF111B21);
  static const Color _whatsappMuted = Color(0xFF667781);
  static const Color _whatsappFaint = Color(0xFF8696A0);
  static const Color _whatsappButton = Color(0xFF008069);
  static const Color _whatsappCanvas = Color(0xFFF5F6F8);

  String get _normalisedHeader => (headerType ?? 'NONE').toUpperCase();

  /// Fills the placeholders the way the web component does, so the preview shows
  /// plausible sentences instead of `{{2}}`.
  String get _filledBody {
    if (bodyText.trim().isEmpty) return '';
    return bodyText
        .replaceAll(RegExp(r'\{\{1\}\}'), sampleLeadName)
        .replaceAll(RegExp(r'\{\{2\}\}'), samplePropertyTitle)
        .replaceAll(RegExp(r'\{\{3\}\}'), sampleBusinessName)
        .replaceAll(RegExp(r'\{\{(\d+)\}\}'), 'Sample Value');
  }

  List<String> get _validQuickReplies => quickReplyButtons
      .map((String b) => b.trim())
      .where((String b) => b.isNotEmpty)
      .toList(growable: false);

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;

    return DecoratedBox(
      decoration: BoxDecoration(
        color: _whatsappCanvas,
        borderRadius: NoboRadius.rXl,
        border: Border.all(color: c.border),
      ),
      child: Padding(
        padding: const EdgeInsets.all(NoboSpace.base),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            Padding(
              padding: const EdgeInsets.only(left: NoboSpace.xs, bottom: NoboSpace.sm),
              child: Text(
                'YOUR TEMPLATE',
                style: NoboType.micro.copyWith(
                  color: const Color(0xFF4B5563),
                  fontWeight: FontWeight.w700,
                ),
              ),
            ),
            DecoratedBox(
              decoration: BoxDecoration(
                color: c.surface,
                borderRadius: NoboRadius.rLg,
                border: Border.all(color: c.border),
                boxShadow: NoboElevation.low,
              ),
              child: ClipRRect(
                borderRadius: NoboRadius.rLg,
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  mainAxisSize: MainAxisSize.min,
                  children: <Widget>[
                    ..._header(context, c),
                    Padding(
                      padding: const EdgeInsets.all(NoboSpace.base),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        mainAxisSize: MainAxisSize.min,
                        children: <Widget>[
                          _body(c),
                          if (footerText.trim().isNotEmpty) ...<Widget>[
                            const SizedBox(height: NoboSpace.sm),
                            Padding(
                              padding: const EdgeInsets.only(top: NoboSpace.xs),
                              child: Text(
                                footerText,
                                style: NoboType.caption.copyWith(
                                  color: _whatsappMuted,
                                  fontSize: 11,
                                ),
                              ),
                            ),
                          ],
                          if (showTimestamp) ...<Widget>[
                            const SizedBox(height: NoboSpace.xs),
                            Align(
                              alignment: Alignment.centerRight,
                              child: Text(
                                TimeOfDay.now().format(context),
                                style: NoboType.caption.copyWith(
                                  color: _whatsappFaint,
                                  fontSize: 10,
                                  fontWeight: FontWeight.w500,
                                ),
                              ),
                            ),
                          ],
                        ],
                      ),
                    ),
                    ..._buttons(c),
                  ],
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _body(NoboColors c) {
    if (_filledBody.trim().isEmpty) {
      return Text(
        'Your message template body text will appear here…',
        style: NoboType.caption.copyWith(
          color: _whatsappFaint,
          fontStyle: FontStyle.italic,
        ),
      );
    }
    return WhatsAppFormattedText(
      _filledBody,
      style: NoboType.body.copyWith(
        color: _whatsappInk,
        fontSize: 13,
        height: 1.46,
      ),
      linkStyle: NoboType.body.copyWith(
        color: _whatsappButton,
        fontSize: 13,
        height: 1.46,
        fontWeight: FontWeight.w600,
        decoration: TextDecoration.underline,
        decorationColor: _whatsappButton,
      ),
      strikeStyle: NoboType.body.copyWith(
        color: _whatsappMuted,
        fontSize: 13,
        height: 1.46,
      ),
    );
  }

  List<Widget> _header(BuildContext context, NoboColors c) {
    switch (_normalisedHeader) {
      case 'TEXT':
        if (headerText.trim().isEmpty) return const <Widget>[];
        return <Widget>[
          Padding(
            padding: const EdgeInsets.fromLTRB(
              NoboSpace.base,
              NoboSpace.base,
              NoboSpace.base,
              NoboSpace.sm,
            ),
            child: Text(
              headerText,
              style: NoboType.bodyStrong.copyWith(
                color: _whatsappInk,
                fontSize: 14,
                height: 1.2,
                fontWeight: FontWeight.w700,
              ),
            ),
          ),
          Divider(height: 1, color: c.hairline),
        ];
      case 'IMAGE':
        return <Widget>[
          AspectRatio(
            aspectRatio: 16 / 9,
            child: headerMediaUrl.trim().isEmpty
                ? _mediaPlaceholder(
                    c,
                    icon: Icons.image_outlined,
                    tint: _whatsappButton,
                    title: 'IMAGE HEADER',
                    caption: '(Selected from Assets when sending)',
                  )
                : _networkImage(headerMediaUrl),
          ),
        ];
      case 'VIDEO':
        return <Widget>[
          AspectRatio(
            aspectRatio: 16 / 9,
            child: ColoredBox(
              color: _whatsappInk,
              child: Center(
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  children: <Widget>[
                    const Icon(
                      Icons.play_circle_outline_rounded,
                      size: 34,
                      color: NoboBrand.whatsapp,
                    ),
                    const SizedBox(height: NoboSpace.xs),
                    Text(
                      headerMediaUrl.trim().isEmpty
                          ? 'VIDEO HEADER (MP4)'
                          : 'VIDEO HEADER SELECTED',
                      style: NoboType.micro.copyWith(
                        color: Colors.white,
                        fontSize: 11,
                        fontWeight: FontWeight.w700,
                      ),
                    ),
                    const SizedBox(height: 2),
                    Text(
                      headerMediaUrl.trim().isEmpty
                          ? '(Selected from Assets when sending)'
                          : _shortUrl(headerMediaUrl),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: NoboType.caption.copyWith(
                        color: const Color(0xFF94A3B8),
                        fontSize: 9.5,
                      ),
                    ),
                  ],
                ),
              ),
            ),
          ),
        ];
      case 'DOCUMENT':
        return <Widget>[
          Padding(
            padding: const EdgeInsets.all(NoboSpace.md),
            child: Row(
              children: <Widget>[
                Container(
                  width: 36,
                  height: 36,
                  decoration: const BoxDecoration(
                    color: Color(0xFFEA4335),
                    borderRadius: NoboRadius.rSm,
                  ),
                  child: const Icon(
                    Icons.description_outlined,
                    size: 18,
                    color: Colors.white,
                  ),
                ),
                const SizedBox(width: NoboSpace.md),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    mainAxisSize: MainAxisSize.min,
                    children: <Widget>[
                      Text(
                        'Brochure_Document.pdf',
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: NoboType.caption.copyWith(
                          color: _whatsappInk,
                          fontSize: 12,
                          fontWeight: FontWeight.w700,
                        ),
                      ),
                      Text(
                        '1 page · PDF Document',
                        style: NoboType.caption.copyWith(
                          color: _whatsappMuted,
                          fontSize: 9.5,
                        ),
                      ),
                    ],
                  ),
                ),
              ],
            ),
          ),
        ];
      default:
        return const <Widget>[];
    }
  }

  List<Widget> _buttons(NoboColors c) {
    if (buttons.isNotEmpty) {
      return <Widget>[
        Divider(height: 1, color: c.hairline),
        for (final WhatsAppTemplateButton button in buttons)
          _buttonRow(
            c,
            icon: button.isUrl
                ? Icons.open_in_new_rounded
                : button.isPhone
                ? Icons.phone_outlined
                : Icons.subdirectory_arrow_left_rounded,
            label: button.text,
          ),
      ];
    }

    final List<String> quick = _validQuickReplies;
    final List<Widget> rows = <Widget>[];
    if (quick.isNotEmpty) {
      for (final String label in quick) {
        rows.add(
          _buttonRow(
            c,
            icon: Icons.subdirectory_arrow_left_rounded,
            label: label,
          ),
        );
      }
    }
    if (ctaUrlText.trim().isNotEmpty) {
      rows.add(
        _buttonRow(
          c,
          icon: Icons.open_in_new_rounded,
          label: ctaUrlText,
        ),
      );
    }
    if (ctaPhoneText.trim().isNotEmpty) {
      rows.add(
        _buttonRow(
          c,
          icon: Icons.phone_outlined,
          label: ctaPhoneText,
        ),
      );
    }
    if (rows.isEmpty) return const <Widget>[];
    return <Widget>[Divider(height: 1, color: c.hairline), ...rows];
  }

  Widget _buttonRow(
    NoboColors c, {
    required IconData icon,
    required String label,
  }) {
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.symmetric(
        horizontal: NoboSpace.md,
        vertical: NoboSpace.sm + 2,
      ),
      decoration: BoxDecoration(
        border: Border(bottom: BorderSide(color: c.hairline)),
      ),
      child: Row(
        mainAxisAlignment: MainAxisAlignment.center,
        children: <Widget>[
          Icon(icon, size: 13, color: _whatsappButton),
          const SizedBox(width: 6),
          Flexible(
            child: Text(
              label,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: NoboType.label.copyWith(
                color: _whatsappButton,
                fontSize: 13,
                fontWeight: FontWeight.w600,
              ),
            ),
          ),
        ],
      ),
    );
  }

  Widget _mediaPlaceholder(
    NoboColors c, {
    required IconData icon,
    required Color tint,
    required String title,
    required String caption,
  }) {
    return ColoredBox(
      color: const Color(0xFFF0F2F5),
      child: Center(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            Icon(icon, size: 30, color: tint),
            const SizedBox(height: NoboSpace.xs),
            Text(
              title,
              style: NoboType.micro.copyWith(
                color: _whatsappInk,
                fontSize: 11,
                fontWeight: FontWeight.w700,
              ),
            ),
            const SizedBox(height: 2),
            Text(
              caption,
              textAlign: TextAlign.center,
              style: NoboType.caption.copyWith(
                color: _whatsappMuted,
                fontSize: 9.5,
              ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _networkImage(String url) {
    return Image.network(
      url,
      fit: BoxFit.cover,
      errorBuilder:
          (BuildContext context, Object error, StackTrace? stack) =>
              _mediaPlaceholder(
                context.nobo,
                icon: Icons.broken_image_outlined,
                tint: _whatsappButton,
                title: 'IMAGE HEADER',
                caption: 'This image could not be loaded.',
              ),
    );
  }

  String _shortUrl(String url) {
    final Uri? uri = Uri.tryParse(url);
    if (uri == null) return url;
    final String last = uri.pathSegments.isEmpty ? uri.host : uri.pathSegments.last;
    return last.isEmpty ? url : last;
  }
}
