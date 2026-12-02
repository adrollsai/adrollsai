import 'package:flutter/foundation.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:intl/intl.dart';

import '../../core/providers.dart';
import '../../core/utils/json.dart';
import '../../data/repositories/nobo_failure.dart';

/// Meta templates and the text handling the WhatsApp conversation needs.
///
/// `app/dashboard/whatsapp/page.tsx` reads its template list from
/// `GET /api/whatsapp/templates` and keeps the whole component tree — body,
/// footer, header format and buttons — in `components`. The same route is read
/// here through [NoboHttp] and flattened into [WhatsAppTemplate], because the
/// phone app only ever needs those four pieces.
///
/// The fallback copy maps are the web page's own (`TEMPLATE_BODY_MAP` and
/// `TEMPLATE_BUTTONS_MAP`): a conversation that was sent a template keeps the
/// string `Sent Template: lead_intake_welcome_1` as its message text, so the
/// body has to be recoverable even when Meta no longer returns that template.

/// One button of a template (`components[BUTTONS].buttons[]`).
@immutable
class WhatsAppTemplateButton {
  const WhatsAppTemplateButton({
    required this.type,
    required this.text,
    this.url,
    this.phoneNumber,
  });

  /// `QUICK_REPLY`, `URL`, `PHONE_NUMBER`, …
  final String type;
  final String text;
  final String? url;
  final String? phoneNumber;

  bool get isUrl => type.toUpperCase() == 'URL' || (url ?? '').isNotEmpty;

  bool get isPhone =>
      type.toUpperCase() == 'PHONE_NUMBER' || (phoneNumber ?? '').isNotEmpty;

  factory WhatsAppTemplateButton.fromJson(Map<String, dynamic> json) {
    return WhatsAppTemplateButton(
      type: jStrOr(json['type'], 'QUICK_REPLY'),
      text: jStrOr(json['text'] ?? json['title'], 'Action'),
      url: jStr(json['url']),
      phoneNumber: jStr(json['phone_number']),
    );
  }
}

/// A template Meta holds for this WhatsApp Business account.
@immutable
class WhatsAppTemplate {
  const WhatsAppTemplate({
    required this.name,
    required this.language,
    required this.status,
    required this.category,
    this.body = '',
    this.footer = '',
    this.headerText = '',
    this.headerFormat,
    this.buttons = const <WhatsAppTemplateButton>[],
  });

  final String name;
  final String language;
  final String status;
  final String category;
  final String body;
  final String footer;
  final String headerText;

  /// `IMAGE`, `VIDEO`, `DOCUMENT` — null for a text or headerless template.
  final String? headerFormat;
  final List<WhatsAppTemplateButton> buttons;

  bool get isApproved => status.toUpperCase() == 'APPROVED';

  /// `{{1}}`, `{{2}}`, … in ascending order, as the customiser lists them.
  List<int> get variables {
    final Set<int> found = <int>{};
    for (final RegExpMatch m in RegExp(
      r'\{\{\s*(\d+)\s*\}\}',
    ).allMatches(body)) {
      final int? n = int.tryParse(m.group(1) ?? '');
      if (n != null && n > 0) found.add(n);
    }
    final List<int> sorted = found.toList()..sort();
    return sorted;
  }

  /// One field per `{{n}}` the body can carry: a body using `{{1}}` and `{{3}}`
  /// but not `{{2}}` still needs three inputs, because Meta sends a positional
  /// list.
  int get variableCount => variables.isEmpty ? 0 : variables.last;

  factory WhatsAppTemplate.fromJson(Map<String, dynamic> json) {
    final List<Map<String, dynamic>> components =
        (json['components'] is List ? json['components'] as List<dynamic> : const <dynamic>[])
            .whereType<Map<String, dynamic>>()
            .toList(growable: false);

    Map<String, dynamic>? part(String name) {
      for (final Map<String, dynamic> c in components) {
        if (jStrOr(c['type']).toUpperCase() == name) return c;
      }
      return null;
    }

    final Map<String, dynamic>? header = part('HEADER');
    final Map<String, dynamic>? buttons = part('BUTTONS');
    final List<WhatsAppTemplateButton> parsedButtons =
        (buttons?['buttons'] is List
                ? buttons!['buttons'] as List<dynamic>
                : const <dynamic>[])
            .whereType<Map<String, dynamic>>()
            .map(WhatsAppTemplateButton.fromJson)
            .toList(growable: false);

    final String? format = jStr(header?['format']);

    return WhatsAppTemplate(
      name: jStrOr(json['name'], 'unnamed_template'),
      language: jStrOr(json['language'], 'en'),
      status: jStrOr(json['status'], 'PENDING'),
      category: jStrOr(json['category'], 'MARKETING'),
      body: jStrOr(part('BODY')?['text'], ''),
      footer: jStrOr(part('FOOTER')?['text'], ''),
      headerText: jStrOr(header?['text'], ''),
      headerFormat: format?.toUpperCase(),
      buttons: parsedButtons,
    );
  }
}

/// What `/api/whatsapp/templates` answered, plus the honesty note the web page
/// prints above the gallery when Meta did not answer for this account.
@immutable
class WhatsAppTemplateGallery {
  const WhatsAppTemplateGallery({
    required this.templates,
    this.note = '',
  });

  final List<WhatsAppTemplate> templates;
  final String note;

  List<WhatsAppTemplate> get approved =>
      templates.where((WhatsAppTemplate t) => t.isApproved).toList(growable: false);

  static const WhatsAppTemplateGallery empty = WhatsAppTemplateGallery(
    templates: <WhatsAppTemplate>[],
  );
}

/// The account's Meta templates. Read once and shared by the thread's template
/// picker, the growth tools gallery and the broadcast composer — the web page
/// does exactly that with one `templates` state array.
final FutureProvider<WhatsAppTemplateGallery> whatsappTemplatesProvider =
    FutureProvider<WhatsAppTemplateGallery>((Ref ref) async {
      if (ref.watch(demoModeProvider)) return WhatsAppTemplateGallery.empty;
      try {
        final Map<String, dynamic> body = await ref
            .watch(noboHttpProvider)
            .getJson('/api/whatsapp/templates');
        final Object? rows = body['templates'];
        final List<WhatsAppTemplate> templates =
            (rows is List ? rows : const <dynamic>[])
                .whereType<Map<String, dynamic>>()
                .map(WhatsAppTemplate.fromJson)
                .toList(growable: false);

        // `source: fallback_unconfigured` means no WABA is connected and the
        // route handed back example templates. The web page labels those rather
        // than passing them off as approved ones, and so does this.
        final String note = switch (body['source']) {
          'fallback_unconfigured' =>
            'No WhatsApp Business account is connected yet, so these are '
                'example templates — nothing here can be sent.',
          _ =>
            jStr(body['error']) == null
                ? ''
                : 'Meta did not answer: ${jStr(body['error'])}',
        };

        return WhatsAppTemplateGallery(templates: templates, note: note);
      } catch (e) {
        throw mapError(e);
      }
    }, name: 'whatsappTemplates');

// ---------------------------------------------------------------------------
// Template text resolution
// ---------------------------------------------------------------------------

/// Pre-approved bodies, keyed by template name — the web page's
/// `TEMPLATE_BODY_MAP`.
const Map<String, String> kWhatsAppTemplateBodies = <String, String>{
  'auto_lead_welcome':
      'Hi {{1}}, thank you for reaching out to {{2}}. We have received your '
          'inquiry and our team will get back to you shortly. In the meantime, '
          'if you have any questions, feel free to reply directly to this '
          'message!',
  'auto_drip_followup_24h':
      'Hi {{1}}, just checking in on your request with {{2}} from yesterday. '
          'Do you have any questions or would you like to schedule a quick call '
          'to discuss how we can help you?',
  'auto_drip_followup_48h':
      'Hello {{1}}, we’d love to help you get started at {{2}}. Let us know if '
          'you’d like to book a demo slot or speak with one of our '
          'representatives.',
  'auto_reminder_24h':
      'Hi {{1}}, this is a quick reminder of your scheduled appointment with '
          '{{2}} tomorrow. We look forward to speaking with you!',
  'auto_reminder_4h':
      'Hi {{1}}, looking forward to our appointment today in 4 hours. Please '
          'let us know if you need to reschedule.',
  'auto_reminder_1h':
      'Hi {{1}}, our meeting starts in 1 hour. We look forward to connecting '
          'with you shortly!',
  'auto_reminder_15m':
      'Hi {{1}}, we are starting in 15 minutes! Please get ready for our call.',
  'universal_followup_v2':
      'Hi {{1}}, hope you’re having a good day! Following up from {{2}} '
          'regarding {{3}}. {{4}} Would you like me to share more details or '
          'arrange a quick call?',
  'universal_breakup_followup':
      'Hi {{1}}, hope you’re doing well! Following up from {{2}} regarding '
          '{{3}}. Should we keep your inquiry active, or are you all sorted for '
          'now?',
  'hello_world': 'Welcome and thank you for choosing {{2}}. How can we help '
      'you today?',
  'lead_auto_response':
      'Thank you for reaching out to {{2}}! We have received your request and '
          'our team will connect with you shortly.',
  'quick_followup':
      'Hi {{1}}, following up on your inquiry with {{2}}. Let us know if you '
          'have any questions!',
  'lead_intake_welcome_1':
      'Hi {{1}}, thanks for reaching out to {{2}}! We received your inquiry '
          'regarding {{3}}. Would you like to schedule a quick call or have the '
          'brochure sent over?',
  'booking_confirmation_generic':
      'Hi {{1}}, this is a confirmation for your appointment with {{2}} '
          'regarding {{3}}. Please let us know if you need to reschedule.',
  'sakhsi':
      'Hi! Sakshi here, your Dubai property advisor. You had enquired about '
          'Dubai properties with us earlier.\n\n*Best time to look again:* homes '
          'from just 5% down payment, easy monthly plans, tax-free rental '
          'income.\n*Offers closing this month ‼️*\nClick “Interested” and I’ll '
          'send you the best options',
  'marq':
      '*✨ Pay 40% now, 60% on possession.*\n\nStop renting ordinary. Own '
          'Aerocity’s finest G+22 luxury living! 🚀\n\nThe Marq, PR-7 Airport '
          'Rd: 3, 4 & 5 BHKs (2525-5050 sqft).\n\n📞 Call HOMCOM REALTORS: '
          '+919779278117',
};

/// The web page's `TEMPLATE_BUTTONS_MAP`: the button labels a previewed template
/// carries when Meta returns no `BUTTONS` component for it.
const Map<String, List<String>> kWhatsAppTemplateButtons =
    <String, List<String>>{
      'investment_inquiry': <String>['View Properties'],
      'auto_drip_followup_48h': <String>['Connect with Expert'],
      'sakhsi': <String>['Interested!'],
      'marq': <String>['View Payment Plan'],
    };

/// Header images the web page falls back to when a template message's media is
/// missing from the database and its name is one of these two campaigns.
const Map<String, String> kWhatsAppTemplateImages = <String, String>{
  'sakhsi':
      'https://pub-c9b2fd77f9484acab7c67cf5c62e7d37.r2.dev/library/'
          '68b55a31-a16d-454d-a20f-11adabf590b0/1789877891600-5percent.jpg',
  'marq':
      'https://pub-c9b2fd77f9484acab7c67cf5c62e7d37.r2.dev/user_assets/'
          '9bbf6e51-283e-48d1-bbb4-8dc546cc74b2/kie_gen_1789882406376_h3h4kp.png',
};

/// A message that turns out to be a template, expanded for display.
typedef ResolvedTemplateMessage = ({
  String templateName,
  String bodyText,
  List<String> buttons,
});

/// Fills `{{1}}`…`{{4}}` the way the web page does when it prints a template a
/// conversation already received.
String fillTemplateBody(
  String body, {
  String? leadName,
  String? businessName,
}) {
  return body
      .replaceAll(RegExp(r'\{\{1\}\}'), (leadName ?? '').trim().isEmpty
          ? 'there'
          : leadName!.trim())
      .replaceAll(RegExp(r'\{\{2\}\}'), (businessName ?? '').trim().isEmpty
          ? 'our team'
          : businessName!.trim())
      .replaceAll(RegExp(r'\{\{3\}\}'), 'your inquiry')
      .replaceAll(RegExp(r'\{\{4\}\}'), 'soon');
}

/// Detects a stored template reference and expands it — the web page's
/// `resolveTemplateContent`.
///
/// A sent template is persisted as `Sent Template: <name>`, and an inbound one
/// can arrive as `📋 Template: <name>`. Anything else is matched against the
/// bodies Meta returned, which is how a template whose reference was stripped is
/// still recognised.
ResolvedTemplateMessage? resolveTemplateMessage({
  required String text,
  required List<WhatsAppTemplate> templates,
  String? leadName,
  String? businessName,
}) {
  if (text.trim().isEmpty) return null;

  String templateName = '';
  if (text.startsWith('Sent Template:')) {
    templateName = text.replaceFirst('Sent Template:', '').trim();
  } else if (text.startsWith('📋 Template:')) {
    templateName = text.replaceFirst('📋 Template:', '').trim();
  } else {
    final String trimmed = text.trim();
    for (final WhatsAppTemplate template in templates) {
      final String cleanBody = template.body
          .replaceAll(RegExp(r'\{\{\d+\}\}'), '')
          .trim();
      if (cleanBody.isEmpty) continue;
      // A short body such as “test” must match the whole message, not a
      // substring of a longer one — the web page draws the same line at 15.
      if (cleanBody.length < 15) {
        if (trimmed == cleanBody) {
          templateName = template.name;
          break;
        }
        continue;
      }
      final String head = cleanBody.substring(
        0,
        cleanBody.length < 35 ? cleanBody.length : 35,
      );
      if (trimmed.contains(head)) {
        templateName = template.name;
        break;
      }
    }
  }

  if (templateName.isEmpty) return null;

  WhatsAppTemplate? meta;
  for (final WhatsAppTemplate template in templates) {
    if (template.name == templateName) {
      meta = template;
      break;
    }
  }

  String rawBody = (meta?.body ?? '').trim();
  if (rawBody.isEmpty) {
    rawBody = kWhatsAppTemplateBodies[templateName] ?? text;
  }

  List<String> buttons = (meta?.buttons ?? const <WhatsAppTemplateButton>[])
      .map((WhatsAppTemplateButton b) => b.text)
      .where((String s) => s.trim().isNotEmpty)
      .toList(growable: false);
  if (buttons.isEmpty) {
    buttons =
        kWhatsAppTemplateButtons[templateName] ?? const <String>[];
  }

  return (
    templateName: templateName,
    bodyText: fillTemplateBody(
      rawBody,
      leadName: leadName,
      businessName: businessName,
    ),
    buttons: buttons,
  );
}

/// The image a template message shows when its own media URL is missing.
String? templateFallbackImage(String? templateName, String? text) {
  final String name = (templateName ?? '').toLowerCase();
  final String body = (text ?? '').toLowerCase();
  if (name == 'sakhsi' || body.contains('sakhsi')) {
    return kWhatsAppTemplateImages['sakhsi'];
  }
  if (name == 'marq' || body.contains('marq') || body.contains('the marq')) {
    return kWhatsAppTemplateImages['marq'];
  }
  return null;
}

// ---------------------------------------------------------------------------
// Interactive buttons embedded in message text
// ---------------------------------------------------------------------------

typedef ExtractedButton = ({String label, String? url});

/// Pulls the button affordances the bot writes into its own message text
/// (`[Button: Book a visit -> https://…]`, `[Options: Yes, No]`, …).
///
/// Returns the message with those markers removed, exactly as the web page's
/// extraction block does, so the bubble shows prose plus a button row.
({String text, List<ExtractedButton> buttons}) extractInteractiveButtons(
  String input,
) {
  String text = input;
  final List<ExtractedButton> buttons = <ExtractedButton>[];

  final RegExp cta = RegExp(
    r'\[Button:\s*([^\]]+?)\s*->\s*(https?://[^\]]+)\]',
    caseSensitive: false,
  );
  for (final RegExpMatch m in cta.allMatches(text)) {
    buttons.add((label: (m.group(1) ?? '').trim(), url: (m.group(2) ?? '').trim()));
  }
  text = text.replaceAll(cta, '').trim();

  final RegExp multi = RegExp(r'\[Buttons?:\s*([^\]]+)\]', caseSensitive: false);
  for (final RegExpMatch m in multi.allMatches(text)) {
    for (final String raw in (m.group(1) ?? '').split('|')) {
      final String part = raw.trim();
      if (part.isEmpty) continue;
      final int arrow = part.indexOf('->');
      if (arrow > 0) {
        buttons.add((
          label: part.substring(0, arrow).trim(),
          url: part.substring(arrow + 2).trim(),
        ));
      } else {
        buttons.add((label: part, url: null));
      }
    }
  }
  text = text.replaceAll(multi, '').trim();

  final RegExp options = RegExp(
    r'\[Options?:\s*([^\]]+)\]',
    caseSensitive: false,
  );
  for (final RegExpMatch m in options.allMatches(text)) {
    for (final String raw in (m.group(1) ?? '').split(',')) {
      final String part = raw.trim();
      if (part.isNotEmpty) buttons.add((label: part, url: null));
    }
  }
  text = text.replaceAll(options, '').trim();

  final RegExp single = RegExp(
    r'\[(?:Interactive Button|Quick Reply|Button):\s*([^\]]+)\]',
    caseSensitive: false,
  );
  for (final RegExpMatch m in single.allMatches(text)) {
    final String label = (m.group(1) ?? '').trim();
    if (label.isNotEmpty) buttons.add((label: label, url: null));
  }
  text = text.replaceAll(single, '').trim();

  text = text
      .replaceFirst(RegExp(r'^\[Weekly Follow-up\s*#?\d*\]\s*', caseSensitive: false), '')
      .trim();
  if (text.startsWith('[Image Product Card]')) {
    text = text.replaceFirst('[Image Product Card]', '').trim();
  }

  return (text: text, buttons: buttons);
}

/// The placeholders a media-only message carries in `message_text`.
bool isMediaPlaceholderText(String text) {
  return const <String>[
    '[image]',
    '[video]',
    '[audio]',
    '[sticker]',
    '[document]',
  ].contains(text.trim().toLowerCase());
}

// ---------------------------------------------------------------------------
// Dates, worded the way the web page words them
// ---------------------------------------------------------------------------

bool _sameDay(DateTime a, DateTime b) =>
    a.year == b.year && a.month == b.month && a.day == b.day;

/// `Today, 10:45 AM` · `Yesterday, 4:30 PM` · `25 Jul, 10:45 AM`.
String formatChatTimestamp(DateTime? when, {DateTime? now}) {
  if (when == null) return '';
  final DateTime today = now ?? DateTime.now();
  final String time = DateFormat('h:mm a').format(when);

  if (_sameDay(when, today)) return 'Today, $time';
  if (_sameDay(when, today.subtract(const Duration(days: 1)))) {
    return 'Yesterday, $time';
  }
  if (when.year == today.year) {
    return '${DateFormat('d MMM').format(when)}, $time';
  }
  return '${DateFormat('d MMM yy').format(when)}, $time';
}

/// The pill that separates one day's messages from the next.
String messageDateHeader(DateTime? when, {DateTime? now}) {
  if (when == null) return '';
  final DateTime today = now ?? DateTime.now();

  if (_sameDay(when, today)) return 'Today';
  if (_sameDay(when, today.subtract(const Duration(days: 1)))) {
    return 'Yesterday';
  }
  if (when.year == today.year) {
    return DateFormat('EEE, MMM d').format(when);
  }
  return DateFormat('MMM d, yyyy').format(when);
}

/// The chat list's compact stamp: `10:45 AM` today, else `25 Jul`.
String formatChatListStamp(DateTime? when, {DateTime? now}) {
  if (when == null) return '';
  final DateTime today = now ?? DateTime.now();
  if (_sameDay(when, today)) return DateFormat('h:mm a').format(when);
  if (when.year == today.year) return DateFormat('d MMM').format(when);
  return DateFormat('d MMM yy').format(when);
}
