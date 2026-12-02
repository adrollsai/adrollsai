/// The six settings pages the web app renders *inside* its profile page.
///
/// `app/dashboard/profile/page.tsx` keeps an `activeSection` and swaps the body
/// under one `<h1>`. Five of those sections were reachable from the settings
/// index and the profile hub's rows only said "this lives inside Profile" —
/// true of the web page's DOM, useless to somebody holding a phone. Each is now
/// its own full page here, with the web page's own heading, fields, lists and
/// actions.
///
/// WHERE EACH ONE'S DATA COMES FROM — every screen follows its web counterpart:
///
/// * **Forms** — `GET/POST /api/forms`, `GET /api/forms/:id/registrations`.
///   Definitions live in `profiles.business_info.lead_forms`; that route is the
///   only writer, so the app does not touch the column itself.
/// * **WhatsApp** — `/api/whatsapp/health` (can this account send at all),
///   `/api/whatsapp/profile` (the Meta business profile),
///   `/api/whatsapp/templates`, `/api/whatsapp/broadcasts` and
///   `/api/whatsapp/broadcasts/worker` (resume a paused campaign).
/// * **Voice Agent** — `/api/voice/settings` (GET/POST) and `/api/voice/kyc`.
/// * **Calendar & Booking** — the `profiles` columns `google_booking_*`, which
///   the web page writes straight from the browser with
///   `supabase.from('profiles').update({...})` rather than through a route. The
///   screen reads and writes the same row through `supabaseClientProvider`.
/// * **Flagged Questions** — `GET /api/questions/list` and
///   `POST /api/questions/resolve` (dismiss, or answer into the AI context).
/// * **Terms & Compliance** — `profiles.accepted_terms`, read from the row and
///   written through `POST /api/profile/update`, exactly as the web page does.
///
/// What is deliberately *not* ported is stated above each class, so the gap is
/// visible rather than silently missing.
library;

import 'dart:async';

import 'package:flutter/cupertino.dart'
    show CupertinoDatePicker, CupertinoDatePickerMode;
import 'package:flutter/material.dart';
import 'package:flutter/services.dart' show Clipboard, ClipboardData;
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:url_launcher/url_launcher.dart';

import '../../core/config/nobo_env.dart';
import '../../core/design/nobo_colors.dart';
import '../../core/design/nobo_metrics.dart';
import '../../core/design/nobo_type.dart';
import '../../core/platform/nobo_platform.dart';
import '../../core/providers.dart';
import '../../core/ui/adaptive.dart';
import '../../core/ui/controls.dart';
import '../../core/ui/feedback.dart';
import '../../core/ui/surfaces.dart';
import '../../core/utils/json.dart';
import '../../data/repositories/nobo_failure.dart';

// ---------------------------------------------------------------------------
// Shared pieces
// ---------------------------------------------------------------------------

const EdgeInsets _pagePadding = EdgeInsets.fromLTRB(
  NoboSpace.gutter,
  0,
  NoboSpace.gutter,
  NoboSpace.giant,
);

/// The Next.js dashboard's origin — where registration links, booking pages and
/// the legal pages actually live. Taken from the configured backend base so a
/// staging build links to staging.
String get _origin {
  const String base = NoboEnv.apiBaseUrl;
  return base.endsWith('/') ? base.substring(0, base.length - 1) : base;
}

/// The app bar every settings page in this app uses: a bare back arrow and a
/// quiet title, so the content below owns the hierarchy.
AppBar _appBar(BuildContext context, String title) {
  final NoboColors c = context.nobo;
  return AppBar(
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
  );
}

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

Future<void> _copy(
  BuildContext context,
  String value,
  String confirmation,
) async {
  await Clipboard.setData(ClipboardData(text: value));
  if (!context.mounted) return;
  _snack(context, confirmation);
}

Future<void> _openUrl(BuildContext context, String url) async {
  final Uri? uri = Uri.tryParse(url);
  if (uri == null) {
    _snack(context, 'That is not a link this app can open.');
    return;
  }
  final bool opened = await launchUrl(uri, mode: LaunchMode.externalApplication);
  if (!opened && context.mounted) {
    _snack(context, 'Nothing on this phone could open that link.');
  }
}

/// A loader or an error inside a scrolling page, given a height of its own: both
/// widgets centre themselves, and a `Center` in an unbounded list cannot lay out.
Widget _bounded(Widget child, {double height = 300}) =>
    SizedBox(height: height, child: child);

String _message(Object error) => mapError(error).message;

/// PostgREST returns an embedded relation as a list or as an object depending on
/// the shape of the row; the flagged-question payload uses `leads` for the
/// prospect and `properties` for the product they asked about.
Map<String, dynamic> _firstMap(Object? value) {
  if (value is List<dynamic>) {
    return value.isEmpty ? <String, dynamic>{} : jMap(value.first);
  }
  return jMap(value);
}

/// A demo build has no account behind these routes, and the screens would
/// otherwise show a form whose Save button can only fail.
Widget _demoState(String what) => NoboEmptyState(
  icon: Icons.cloud_off_rounded,
  title: 'Needs a live workspace',
  message:
      'This build runs on the seeded demo dataset, so $what has nothing to '
      'read or write here. Sign in to your workspace and the page fills in '
      'exactly as it does on the web dashboard.',
);

/// The tracked uppercase label the web app puts above a group of rows.
class _GroupLabel extends StatelessWidget {
  const _GroupLabel(this.title, {this.hint});

  final String title;
  final String? hint;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Padding(
      padding: const EdgeInsets.only(
        top: NoboSpace.lg,
        bottom: NoboSpace.sm,
        left: 1,
      ),
      child: Row(
        children: <Widget>[
          Flexible(
            child: Text(
              title.toUpperCase(),
              style: NoboType.micro.copyWith(color: c.inkTertiary),
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
            ),
          ),
          if (hint != null) ...<Widget>[
            const SizedBox(width: 6),
            Expanded(
              child: Text(
                hint!,
                style: NoboType.caption.copyWith(
                  color: c.inkTertiary,
                  fontSize: 10,
                ),
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
              ),
            ),
          ],
        ],
      ),
    );
  }
}

/// The web app's small uppercase field label (`text-[10px] font-black`).
class _FieldLabel extends StatelessWidget {
  const _FieldLabel(this.label);

  final String label;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Padding(
      padding: const EdgeInsets.only(bottom: 5, left: 1),
      child: Text(
        label.toUpperCase(),
        style: NoboType.micro.copyWith(color: c.inkTertiary),
      ),
    );
  }
}

enum _NoteTone { neutral, caution, danger, positive }

/// The web page's coloured explainer box: one icon, one paragraph, no card
/// inside a card.
class _Note extends StatelessWidget {
  const _Note({
    required this.message,
    this.icon = Icons.info_outline_rounded,
    this.tone = _NoteTone.neutral,
  });

  final String message;
  final IconData icon;
  final _NoteTone tone;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final (Color fg, Color bg) = switch (tone) {
      _NoteTone.caution => (c.caution, c.cautionWash),
      _NoteTone.danger => (c.danger, c.dangerWash),
      _NoteTone.positive => (c.positive, c.positiveWash),
      _NoteTone.neutral => (c.inkSecondary, c.surfaceSunken),
    };
    return Container(
      padding: const EdgeInsets.symmetric(
        horizontal: NoboSpace.md,
        vertical: NoboSpace.sm + 2,
      ),
      decoration: BoxDecoration(color: bg, borderRadius: NoboRadius.rMd),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Padding(
            padding: const EdgeInsets.only(top: 1),
            child: Icon(icon, size: 14, color: fg),
          ),
          const SizedBox(width: NoboSpace.sm),
          Expanded(
            child: Text(
              message,
              style: NoboType.caption.copyWith(color: fg, height: 1.45),
            ),
          ),
        ],
      ),
    );
  }
}

/// A dense switch row — the pattern the web app uses for every boolean setting.
class _SwitchRow extends StatelessWidget {
  const _SwitchRow({
    required this.title,
    required this.detail,
    required this.value,
    required this.onChanged,
  });

  final String title;
  final String detail;
  final bool value;
  final ValueChanged<bool> onChanged;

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
                Text(
                  title,
                  style: NoboType.body.copyWith(
                    color: c.ink,
                    fontWeight: FontWeight.w600,
                  ),
                ),
                const SizedBox(height: 2),
                Text(
                  detail,
                  style: NoboType.caption.copyWith(
                    color: c.inkSecondary,
                    height: 1.4,
                  ),
                ),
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

/// Label/value line, for `NUMBER · +91 …` style metadata inside a card.
class _ValueLine extends StatelessWidget {
  const _ValueLine({
    required this.label,
    required this.value,
    this.valueColor,
    this.trailing,
  });

  final String label;
  final String value;
  final Color? valueColor;
  final Widget? trailing;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 3),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.center,
        children: <Widget>[
          Flexible(
            flex: 4,
            child: Text(
              label.toUpperCase(),
              style: NoboType.micro.copyWith(color: c.inkTertiary),
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
            ),
          ),
          const SizedBox(width: NoboSpace.sm),
          Expanded(
            flex: 5,
            child: Text(
              value,
              textAlign: TextAlign.right,
              style: NoboType.body.copyWith(
                color: valueColor ?? c.ink,
                fontWeight: FontWeight.w600,
              ),
              maxLines: 2,
              overflow: TextOverflow.ellipsis,
            ),
          ),
          if (trailing != null) ...<Widget>[
            const SizedBox(width: 4),
            trailing!,
          ],
        ],
      ),
    );
  }
}

/// A single-choice sheet, the phone equivalent of the web page's `<select>`.
Future<String?> _pickOption({
  required BuildContext context,
  required String title,
  required List<({String value, String label})> options,
  required String selected,
}) {
  return showNoboSheet<String>(
    context: context,
    builder: (BuildContext sheetContext) {
      final NoboColors c = sheetContext.nobo;
      return SafeArea(
        top: false,
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            NoboSheetHeader(
              title: title,
              onClose: () => Navigator.of(sheetContext).pop(),
            ),
            Flexible(
              child: ListView.builder(
                shrinkWrap: true,
                padding: const EdgeInsets.only(bottom: NoboSpace.base),
                itemCount: options.length,
                itemBuilder: (BuildContext itemContext, int index) {
                  final ({String value, String label}) option = options[index];
                  final bool isSelected = option.value == selected;
                  return InkWell(
                    onTap: () => Navigator.of(sheetContext).pop(option.value),
                    child: Padding(
                      padding: const EdgeInsets.symmetric(
                        horizontal: NoboSpace.gutter,
                        vertical: NoboSpace.sm + 2,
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
                              maxLines: 2,
                              overflow: TextOverflow.ellipsis,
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

/// `HH:mm` → the picker's starting point, tolerating a hand-edited value.
TimeOfDay _timeOfDay(String clock, {int fallbackHour = 9}) {
  final List<String> parts = clock.split(':');
  final int hour = parts.isEmpty ? fallbackHour : int.tryParse(parts[0]) ?? fallbackHour;
  final int minute = parts.length < 2 ? 0 : int.tryParse(parts[1]) ?? 0;
  return TimeOfDay(
    hour: hour.clamp(0, 23),
    minute: minute.clamp(0, 59),
  );
}

String _clockText(TimeOfDay time) {
  String pad(int n) => n.toString().padLeft(2, '0');
  return '${pad(time.hour)}:${pad(time.minute)}';
}

/// A time-of-day picker with each platform's own affordance: Material's dial on
/// Android, a Cupertino timer wheel in a sheet on iOS.
Future<String?> _pickClock({
  required BuildContext context,
  required String title,
  required String current,
}) async {
  final TimeOfDay initial = _timeOfDay(current);

  if (NoboPlatform.isIOS) {
    String pending = current;
    return showNoboSheet<String>(
      context: context,
      builder: (BuildContext sheetContext) {
        return SafeArea(
          top: false,
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              NoboSheetHeader(
                title: title,
                onClose: () => Navigator.of(sheetContext).pop(),
              ),
              SizedBox(
                height: 180,
                child: CupertinoDatePicker(
                  mode: CupertinoDatePickerMode.time,
                  use24hFormat: true,
                  initialDateTime: DateTime(
                    2020,
                    1,
                    1,
                    initial.hour,
                    initial.minute,
                  ),
                  onDateTimeChanged: (DateTime value) {
                    pending = _clockText(
                      TimeOfDay(hour: value.hour, minute: value.minute),
                    );
                  },
                ),
              ),
              Padding(
                padding: const EdgeInsets.fromLTRB(
                  NoboSpace.gutter,
                  NoboSpace.sm,
                  NoboSpace.gutter,
                  NoboSpace.sm,
                ),
                child: NoboButton(
                  label: 'Use this time',
                  expand: true,
                  onPressed: () => Navigator.of(sheetContext).pop(pending),
                ),
              ),
              SizedBox(height: MediaQuery.paddingOf(sheetContext).bottom),
            ],
          ),
        );
      },
    );
  }

  final TimeOfDay? picked = await showTimePicker(
    context: context,
    initialTime: initial,
    helpText: title,
  );
  return picked == null ? null : _clockText(picked);
}

// ===========================================================================
// Forms & Registrations
// ===========================================================================

/// One question on a registration form.
typedef _FormQuestion = ({String label, String type, bool required});

/// One row of `profiles.business_info.lead_forms`, as `/api/forms` returns it.
@immutable
class _LeadForm {
  const _LeadForm({
    required this.id,
    required this.slug,
    required this.title,
    required this.questions,
    required this.isActive,
    required this.registrations,
  });

  factory _LeadForm.fromJson(Map<String, dynamic> json) {
    return _LeadForm(
      id: jStrOr(json['id']),
      slug: jStrOr(json['slug']),
      title: jStrOr(json['title'], 'Untitled form'),
      questions: jListMaps(json['fields'])
          .map(
            (Map<String, dynamic> f) => (
              label: jStrOr(f['label'], 'Question'),
              type: jStrOr(f['type'], 'text'),
              required: jBool(f['required']),
            ),
          )
          .toList(growable: false),
      isActive: jBool(json['isActive'], fallback: true),
      registrations: jIntN(json['registrations']),
    );
  }

  final String id;
  final String slug;
  final String title;
  final List<_FormQuestion> questions;
  final bool isActive;

  /// Null means the count could not be read — the web app shows a dash there
  /// rather than a zero, because "we could not count" is not "nobody came".
  final int? registrations;

  String get link => '$_origin/register/$slug';
}

/// What the create sheet hands back.
typedef _FormDraft = ({
  String title,
  String description,
  String submitLabel,
  String successTitle,
  String successMessage,
});

/// FORMS & REGISTRATIONS — the owner's side of the webinar funnel.
///
/// `components/forms/FormsManager.tsx`: create a form, copy its public link (or
/// an embed snippet), and see how many people each one has brought in — every
/// registration is written as a lead tagged with the form's slug, which is what
/// makes it selectable in a broadcast audience with nothing else switched on.
///
/// NOT PORTED: closing/reopening a form and archiving it. Both are `PATCH` /
/// `DELETE /api/forms/:id`, and `NoboHttp` speaks only GET and POST — the
/// writes are left out rather than faked, and the row says so.
class FormsRegistrationsScreen extends ConsumerStatefulWidget {
  const FormsRegistrationsScreen({super.key});

  @override
  ConsumerState<FormsRegistrationsScreen> createState() =>
      _FormsRegistrationsScreenState();
}

class _FormsRegistrationsScreenState
    extends ConsumerState<FormsRegistrationsScreen> {
  bool _loading = true;
  bool _saving = false;
  Object? _error;
  List<_LeadForm> _forms = const <_LeadForm>[];

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  Future<void> _load() async {
    if (ref.read(demoModeProvider)) {
      if (!mounted) return;
      setState(() => _loading = false);
      return;
    }
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final Map<String, dynamic> res = await ref
          .read(noboHttpProvider)
          .getJson('/api/forms');
      if (!mounted) return;
      setState(() {
        _forms = jListMaps(res['forms'])
            .map(_LeadForm.fromJson)
            .toList(growable: false);
        _loading = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = e;
        _loading = false;
      });
    }
  }

  Future<void> _createForm() async {
    final _FormDraft? draft = await showNoboSheet<_FormDraft>(
      context: context,
      builder: (BuildContext sheetContext) => const _NewFormSheet(),
    );
    if (draft == null || !mounted) return;

    setState(() => _saving = true);
    try {
      await ref.read(noboHttpProvider).postJson('/api/forms', <String, dynamic>{
        'title': draft.title,
        'description': draft.description,
        'submitLabel': draft.submitLabel,
        'successTitle': draft.successTitle,
        'successMessage': draft.successMessage,
        'fields': <Map<String, dynamic>>[
          <String, dynamic>{
            'key': 'name',
            'label': 'Full name',
            'type': 'text',
            'required': true,
          },
          <String, dynamic>{
            'key': 'whatsapp_number',
            'label': 'WhatsApp number',
            'type': 'phone',
            'required': true,
            'placeholder': '+91…',
          },
          <String, dynamic>{
            'key': 'email',
            'label': 'Email',
            'type': 'email',
            'required': false,
          },
          <String, dynamic>{
            'key': 'city',
            'label': 'City',
            'type': 'text',
            'required': false,
          },
        ],
      });
      if (!mounted) return;
      _snack(context, 'Form created. Its public link is live.');
      await _load();
    } on NoboFailure catch (e) {
      if (mounted) _snack(context, e.message);
    } catch (_) {
      if (mounted) _snack(context, 'The form could not be created.');
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  Future<void> _showRegistrants(_LeadForm form) => showNoboSheet<void>(
    context: context,
    expand: true,
    builder: (BuildContext sheetContext) => _RegistrantsSheet(form: form),
  );

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Scaffold(
      backgroundColor: c.canvas,
      appBar: _appBar(context, 'Forms & Registrations'),
      body: RefreshIndicator(
        onRefresh: _load,
        color: c.primary,
        backgroundColor: c.surface,
        child: _body(c),
      ),
    );
  }

  Widget _body(NoboColors c) {
    if (ref.watch(demoModeProvider)) {
      return ListView(
        padding: _pagePadding,
        children: <Widget>[
          _demoState('your registration forms'),
        ],
      );
    }
    if (_loading) {
      return ListView(
        padding: _pagePadding,
        children: const <Widget>[
          SizedBox(height: NoboSpace.lg),
          NoboSkeleton(height: 62, radius: NoboRadius.md),
          SizedBox(height: NoboSpace.sm),
          NoboSkeleton(height: 62, radius: NoboRadius.md),
          SizedBox(height: NoboSpace.sm),
          NoboSkeleton(height: 62, radius: NoboRadius.md),
        ],
      );
    }
    if (_error != null) {
      return ListView(
        padding: _pagePadding,
        children: <Widget>[
          _bounded(NoboErrorState(error: _error!, onRetry: () => unawaited(_load()))),
        ],
      );
    }
    if (_forms.isEmpty) {
      return ListView(
        padding: _pagePadding,
        children: <Widget>[
          NoboEmptyState(
            icon: Icons.assignment_outlined,
            title: 'No registration forms yet',
            message:
                'Create one to take webinar sign-ups. You get a public link to '
                'share, and everyone who registers lands in your CRM as a lead '
                'you can broadcast to or automate on.',
            actionLabel: 'Create a form',
            onAction: () => unawaited(_createForm()),
          ),
        ],
      );
    }

    final int total = _forms.fold<int>(
      0,
      (int sum, _LeadForm f) => sum + (f.registrations ?? 0),
    );

    return ListView(
      physics: const AlwaysScrollableScrollPhysics(),
      padding: _pagePadding,
      children: <Widget>[
        Padding(
          padding: const EdgeInsets.only(bottom: NoboSpace.sm),
          child: Text(
            '${_forms.length} form${_forms.length == 1 ? '' : 's'} · '
            '$total registration${total == 1 ? '' : 's'}. Every one of them is '
            'already a lead tagged with its form.',
            style: NoboType.caption.copyWith(
              color: c.inkSecondary,
              height: 1.45,
            ),
          ),
        ),
        if (_saving)
          const Padding(
            padding: EdgeInsets.only(bottom: NoboSpace.sm),
            child: NoboProgressBar(value: 0.3, height: 3),
          ),
        NoboCard(
          padding: EdgeInsets.zero,
          child: Column(
            children: <Widget>[
              for (int i = 0; i < _forms.length; i++) ...<Widget>[
                if (i > 0) Divider(height: 1, color: c.hairline),
                _formRow(c, _forms[i]),
              ],
            ],
          ),
        ),
        const SizedBox(height: NoboSpace.base),
        NoboButton(
          label: 'New form',
          icon: Icons.add_rounded,
          variant: NoboButtonVariant.tonal,
          expand: true,
          loading: _saving,
          onPressed: _saving ? null : () => unawaited(_createForm()),
        ),
        const SizedBox(height: NoboSpace.md),
        Text(
          'Closing, reopening and archiving a form are done from the web '
          'dashboard — the app can list, share and create forms, but those two '
          'actions need a write method this client does not carry.',
          style: NoboType.caption.copyWith(
            color: c.inkTertiary,
            fontSize: 10,
            height: 1.45,
          ),
        ),
      ],
    );
  }

  Widget _formRow(NoboColors c, _LeadForm form) {
    final String count = form.registrations == null
        ? '—'
        : '${form.registrations}';
    return Padding(
      padding: const EdgeInsets.fromLTRB(
        NoboSpace.md,
        NoboSpace.md,
        NoboSpace.sm,
        NoboSpace.md,
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Expanded(
                child: Text(
                  form.title,
                  style: NoboType.subtitle.copyWith(color: c.ink),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
              ),
              const SizedBox(width: NoboSpace.sm),
              NoboPill(
                label: form.isActive ? 'Live' : 'Closed',
                dense: true,
                tone: form.isActive
                    ? NoboPillTone.positive
                    : NoboPillTone.neutral,
              ),
            ],
          ),
          const SizedBox(height: 2),
          Text(
            '/register/${form.slug} · ${form.questions.length} question'
            '${form.questions.length == 1 ? '' : 's'}',
            style: NoboType.caption.copyWith(color: c.inkTertiary),
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
          ),
          const SizedBox(height: NoboSpace.xs),
          // A Wrap, not a Row with a Spacer: four short actions beside the
          // registration count overflow at 1.3x Dynamic Type on a 320pt screen,
          // and wrapping to a second line reads better than an ellipsis.
          Wrap(
            spacing: 10,
            runSpacing: 2,
            crossAxisAlignment: WrapCrossAlignment.center,
            children: <Widget>[
              InkWell(
                onTap: () => unawaited(_showRegistrants(form)),
                borderRadius: NoboRadius.rXs,
                child: Padding(
                  padding: const EdgeInsets.symmetric(
                    horizontal: 4,
                    vertical: 3,
                  ),
                  child: Row(
                    mainAxisSize: MainAxisSize.min,
                    children: <Widget>[
                      Icon(
                        Icons.people_outline_rounded,
                        size: 13,
                        color: c.inkSecondary,
                      ),
                      const SizedBox(width: 4),
                      Text(
                        '$count registered',
                        style: NoboType.label.copyWith(color: c.inkSecondary),
                      ),
                    ],
                  ),
                ),
              ),
              _RowAction(
                icon: Icons.link_rounded,
                label: 'Link',
                onTap: () => unawaited(
                  _copy(context, form.link, 'Registration link copied.'),
                ),
              ),
              _RowAction(
                icon: Icons.code_rounded,
                label: 'Embed',
                onTap: () => unawaited(
                  _copy(
                    context,
                    '<iframe src="${form.link}?embed=1" title="Registration" '
                        'style="width:100%;border:0;min-height:620px;'
                        'overflow:hidden" loading="lazy"></iframe>',
                    'Embed snippet copied.',
                  ),
                ),
              ),
              _RowAction(
                icon: Icons.open_in_new_rounded,
                label: 'Open',
                onTap: () => unawaited(_openUrl(context, form.link)),
              ),
            ],
          ),
        ],
      ),
    );
  }
}

/// A small icon+word tap target for the actions at the end of a form row.
class _RowAction extends StatelessWidget {
  const _RowAction({
    required this.icon,
    required this.label,
    required this.onTap,
  });

  final IconData icon;
  final String label;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return InkWell(
      onTap: onTap,
      borderRadius: NoboRadius.rXs,
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 4),
        child: Row(
          children: <Widget>[
            Icon(icon, size: 13, color: c.primary),
            const SizedBox(width: 3),
            Text(label, style: NoboType.label.copyWith(color: c.primary)),
          ],
        ),
      ),
    );
  }
}

/// The create-form sheet: the four text fields the web page's composer opens
/// with, plus the starter question set it starts from.
class _NewFormSheet extends StatefulWidget {
  const _NewFormSheet();

  @override
  State<_NewFormSheet> createState() => _NewFormSheetState();
}

class _NewFormSheetState extends State<_NewFormSheet> {
  final TextEditingController _title = TextEditingController();
  final TextEditingController _description = TextEditingController();
  final TextEditingController _submitLabel = TextEditingController(
    text: 'Register',
  );
  final TextEditingController _successTitle = TextEditingController(
    text: "You're registered",
  );
  final TextEditingController _successMessage = TextEditingController(
    text:
        'We have saved your details and will send the joining link before the '
        'session.',
  );

  @override
  void dispose() {
    for (final TextEditingController controller in <TextEditingController>[
      _title,
      _description,
      _submitLabel,
      _successTitle,
      _successMessage,
    ]) {
      controller.dispose();
    }
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return SafeArea(
      top: false,
      child: Padding(
        padding: EdgeInsets.only(
          bottom: MediaQuery.viewInsetsOf(context).bottom,
        ),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            NoboSheetHeader(
              title: 'New registration form',
              subtitle:
                  'A name and a phone or email are required — reminders and '
                  'calling need a contact, and every registration has to end '
                  'up as a lead.',
              onClose: () => Navigator.of(context).pop(),
            ),
            Flexible(
              child: ListView(
                shrinkWrap: true,
                padding: const EdgeInsets.fromLTRB(
                  NoboSpace.gutter,
                  0,
                  NoboSpace.gutter,
                  NoboSpace.base,
                ),
                children: <Widget>[
                  NoboTextField(
                    controller: _title,
                    label: 'Form title',
                    hint: 'AI CEO for Real Estate — Live Webinar, 4 Dec',
                    textCapitalization: TextCapitalization.sentences,
                  ),
                  const SizedBox(height: NoboSpace.md),
                  NoboTextField(
                    controller: _description,
                    label: 'Description (optional)',
                    hint: 'What the session covers, when it is, and who it is for.',
                    maxLines: 2,
                    textCapitalization: TextCapitalization.sentences,
                  ),
                  const SizedBox(height: NoboSpace.md),
                  NoboTextField(
                    controller: _submitLabel,
                    label: 'Button label',
                    textCapitalization: TextCapitalization.sentences,
                  ),
                  const _GroupLabel('Questions every form starts with'),
                  const Wrap(
                    spacing: 5,
                    runSpacing: 5,
                    children: <Widget>[
                      NoboPill(label: 'Full name · required', dense: true),
                      NoboPill(label: 'WhatsApp number · required', dense: true),
                      NoboPill(label: 'Email', dense: true),
                      NoboPill(label: 'City', dense: true),
                    ],
                  ),
                  Padding(
                    padding: const EdgeInsets.only(top: NoboSpace.sm),
                    child: Text(
                      'The question editor (type, options, required) is part of '
                      'the web composer and is not on this screen yet. A form '
                      'created here is complete and live; edit its questions on '
                      'the dashboard.',
                      style: NoboType.caption.copyWith(
                        color: c.inkTertiary,
                        fontSize: 10,
                        height: 1.45,
                      ),
                    ),
                  ),
                  NoboTextField(
                    controller: _successTitle,
                    label: 'Thank-you title',
                    textCapitalization: TextCapitalization.sentences,
                  ),
                  const SizedBox(height: NoboSpace.md),
                  NoboTextField(
                    controller: _successMessage,
                    label: 'Thank-you message',
                    maxLines: 2,
                    textCapitalization: TextCapitalization.sentences,
                  ),
                  const SizedBox(height: NoboSpace.base),
                  NoboButton(
                    label: 'Create form',
                    icon: Icons.check_rounded,
                    expand: true,
                    onPressed: () {
                      final String title = _title.text.trim();
                      if (title.isEmpty) {
                        _snack(context, 'Give the form a title first.');
                        return;
                      }
                      Navigator.of(context).pop((
                        title: title,
                        description: _description.text.trim(),
                        submitLabel: _submitLabel.text.trim().isEmpty
                            ? 'Register'
                            : _submitLabel.text.trim(),
                        successTitle: _successTitle.text.trim(),
                        successMessage: _successMessage.text.trim(),
                      ));
                    },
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

/// WHO REGISTERED — the web page's `RegistrantsModal`.
///
/// "4 registered" is a number nobody can act on; the question behind the tap is
/// "who are they and can I reach them", so this lists the people with the lead
/// the CRM already holds behind each one.
class _RegistrantsSheet extends ConsumerStatefulWidget {
  const _RegistrantsSheet({required this.form});

  final _LeadForm form;

  @override
  ConsumerState<_RegistrantsSheet> createState() => _RegistrantsSheetState();
}

class _RegistrantsSheetState extends ConsumerState<_RegistrantsSheet> {
  bool _loading = true;
  Object? _error;
  int _total = 0;
  List<Map<String, dynamic>> _rows = const <Map<String, dynamic>>[];

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final Map<String, dynamic> res = await ref
          .read(noboHttpProvider)
          .getJson(
            '/api/forms/${widget.form.id}/registrations',
            query: const <String, String>{'limit': '50'},
          );
      if (!mounted) return;
      setState(() {
        _rows = jListMaps(res['registrants']);
        _total = jInt(res['total'], fallback: _rows.length);
        _loading = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = e;
        _loading = false;
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return SafeArea(
      top: false,
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          NoboSheetHeader(
            title: widget.form.title,
            subtitle: _loading
                ? 'Loading registrations…'
                : '$_total registered · '
                      '${_rows.length < _total ? 'showing the newest ${_rows.length}' : 'all shown'}',
            onClose: () => Navigator.of(context).pop(),
          ),
          if (_loading)
            const Padding(
              padding: EdgeInsets.all(NoboSpace.base),
              child: NoboProgressBar(value: 0.3, height: 3),
            )
          else if (_error != null)
            Padding(
              padding: const EdgeInsets.all(NoboSpace.base),
              child: NoboInlineError(message: _message(_error!)),
            )
          else if (_rows.isEmpty)
            Padding(
              padding: const EdgeInsets.all(NoboSpace.base),
              child: Text(
                'Nobody has registered through this form yet. The count on the '
                'form updates as they do.',
                style: NoboType.caption.copyWith(
                  color: c.inkSecondary,
                  height: 1.45,
                ),
              ),
            )
          else
            Flexible(
              child: ListView.separated(
                shrinkWrap: true,
                padding: const EdgeInsets.fromLTRB(
                  NoboSpace.gutter,
                  0,
                  NoboSpace.gutter,
                  NoboSpace.base,
                ),
                itemCount: _rows.length,
                separatorBuilder: (BuildContext _, int _) =>
                    Divider(height: 1, color: c.hairline),
                itemBuilder: (BuildContext itemContext, int index) {
                  final Map<String, dynamic> row = _rows[index];
                  final List<Map<String, dynamic>> answers = jListMaps(
                    row['answers'],
                  );
                  return Padding(
                    padding: const EdgeInsets.symmetric(vertical: NoboSpace.sm),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: <Widget>[
                        Text(
                          jStrOr(row['name'], 'No name'),
                          style: NoboType.bodyStrong.copyWith(color: c.ink),
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                        ),
                        Text(
                          <String>[
                            if (jStr(row['phone']) != null) jStr(row['phone'])!,
                            if (jStr(row['email']) != null) jStr(row['email'])!,
                          ].join(' · '),
                          style: NoboType.caption.copyWith(
                            color: c.inkSecondary,
                          ),
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                        ),
                        if (answers.isNotEmpty)
                          Text(
                            answers
                                .take(3)
                                .map(
                                  (Map<String, dynamic> a) =>
                                      '${jStrOr(a['label'])}: ${jStrOr(a['value'])}',
                                )
                                .join(' · '),
                            style: NoboType.caption.copyWith(
                              color: c.inkTertiary,
                              fontSize: 10,
                            ),
                            maxLines: 2,
                            overflow: TextOverflow.ellipsis,
                          ),
                      ],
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

// ===========================================================================
// WhatsApp
// ===========================================================================

/// One Meta template approval.
typedef _WaTemplate = ({
  String name,
  String status,
  String category,
  String language,
});

/// One broadcast campaign, flattened.
typedef _WaBroadcast = ({
  String id,
  String title,
  String template,
  String audience,
  String status,
  int total,
  int sent,
  int failed,
  int pending,
});

const List<({String value, String label})> _waVerticals =
    <({String value, String label})>[
      (value: 'OTHER', label: 'Other / General'),
      (value: 'AUTO', label: 'Automotive'),
      (value: 'BEAUTY', label: 'Beauty & Spa'),
      (value: 'APPAREL', label: 'Apparel & Fashion'),
      (value: 'EDU', label: 'Education'),
      (value: 'ENTERTAIN', label: 'Entertainment & Recreation'),
      (value: 'EVENT', label: 'Event Planning & Services'),
      (value: 'FINANCE', label: 'Finance & Banking'),
      (value: 'GROCERY', label: 'Grocery & Food Retail'),
      (value: 'GOVT', label: 'Government'),
      (value: 'HOTEL', label: 'Hotels & Lodging'),
      (value: 'HEALTH', label: 'Healthcare & Medical'),
      (value: 'NONPROFIT', label: 'Non-Profit Organization'),
      (value: 'PROF_SERVICES', label: 'Professional Services (e.g. Real Estate)'),
      (value: 'RETAIL', label: 'Retail Store'),
      (value: 'TRAVEL', label: 'Travel & Tourism'),
      (value: 'RESTAURANT', label: 'Restaurant & Catering'),
    ];

/// WHATSAPP AUTOMATION — the connection, the business profile, template
/// approvals and the campaigns that used them.
///
/// `components/WhatsAppSettings.tsx` is a two-column desktop page with two tabs.
/// The phone version is the same information as one scroll: can this account
/// send (health), what does the number look like to a customer (the Meta
/// profile), what can it send (templates), and what has it sent (broadcasts).
///
/// NOT PORTED, and why:
/// * Connect / disconnect a WABA — Meta Embedded Signup loads the Facebook JS
///   SDK, which does not exist in a native client.
/// * The three-button CTA editor, the template registration form and the
///   broadcast composer (audience filter, template picker, media upload) — each
///   is a multi-step wizard; the core reads and the one recovery action are
///   here instead.
/// * Drip flows: the web app itself removed them from this screen ("they now
///   live in the automation builder").
/// * The per-recipient stats modal and its CSV export.
class WhatsAppSettingsScreen extends ConsumerStatefulWidget {
  const WhatsAppSettingsScreen({super.key});

  @override
  ConsumerState<WhatsAppSettingsScreen> createState() =>
      _WhatsAppSettingsScreenState();
}

class _WhatsAppSettingsScreenState
    extends ConsumerState<WhatsAppSettingsScreen> {
  bool _loading = true;
  Object? _error;
  Map<String, dynamic>? _health;
  String? _profileNotice;
  bool _profileLoaded = false;
  bool _savingProfile = false;
  bool _resuming = false;
  List<_WaTemplate> _templates = const <_WaTemplate>[];
  List<_WaBroadcast> _broadcasts = const <_WaBroadcast>[];

  final TextEditingController _about = TextEditingController();
  final TextEditingController _description = TextEditingController();
  final TextEditingController _address = TextEditingController();
  final TextEditingController _email = TextEditingController();
  final TextEditingController _siteOne = TextEditingController();
  final TextEditingController _siteTwo = TextEditingController();
  String _vertical = 'OTHER';

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  @override
  void dispose() {
    for (final TextEditingController controller in <TextEditingController>[
      _about,
      _description,
      _address,
      _email,
      _siteOne,
      _siteTwo,
    ]) {
      controller.dispose();
    }
    super.dispose();
  }

  bool get _connected {
    final Map<String, dynamic> health = _health ?? const <String, dynamic>{};
    if (jMap(health['phone']).isNotEmpty) return true;
    return !jListStrs(
      health['blockers'],
    ).any((String b) => b.toLowerCase().contains('not connected'));
  }

  List<String> get _blockers =>
      jListStrs((_health ?? const <String, dynamic>{})['blockers']);

  List<String> get _warnings =>
      jListStrs((_health ?? const <String, dynamic>{})['warnings']);

  Future<void> _load() async {
    if (ref.read(demoModeProvider)) {
      if (!mounted) return;
      setState(() => _loading = false);
      return;
    }
    setState(() {
      _loading = true;
      _error = null;
    });

    try {
      final Map<String, dynamic> health = await ref
          .read(noboHttpProvider)
          .getJson('/api/whatsapp/health');
      if (!mounted) return;
      setState(() {
        _health = health;
        _loading = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = e;
        _loading = false;
      });
      return;
    }

    await Future.wait<void>(<Future<void>>[
      _loadProfile(),
      _loadTemplates(),
      _loadBroadcasts(),
    ]);
  }

  /// The Meta business profile only exists once a WABA is connected, and the
  /// route answers 400 when it is not — so a failure here is a note on the card,
  /// never a screen-level error.
  Future<void> _loadProfile() async {
    if (!_connected) return;
    try {
      final Map<String, dynamic> res = await ref
          .read(noboHttpProvider)
          .getJson('/api/whatsapp/profile');
      final Map<String, dynamic> profile = jMap(res['profile']);
      final List<String> sites = jListStrs(profile['websites']);
      if (!mounted) return;
      setState(() {
        _about.text = jStrOr(profile['about']);
        _description.text = jStrOr(profile['description']);
        _address.text = jStrOr(profile['address']);
        _email.text = jStrOr(profile['email']);
        _siteOne.text = sites.isNotEmpty ? sites.first : '';
        _siteTwo.text = sites.length > 1 ? sites[1] : '';
        _vertical = jStrOr(profile['vertical'], 'OTHER');
        _profileLoaded = true;
        _profileNotice = null;
      });
    } on NoboFailure catch (e) {
      if (!mounted) return;
      setState(() => _profileNotice = e.message);
    } catch (_) {
      if (!mounted) return;
      setState(
        () => _profileNotice =
            'The WhatsApp business profile could not be read just now.',
      );
    }
  }

  Future<void> _loadTemplates() async {
    try {
      final Map<String, dynamic> res = await ref
          .read(noboHttpProvider)
          .getJson('/api/whatsapp/templates');
      if (!mounted) return;
      setState(() {
        _templates = jListMaps(res['templates'])
            .map(
              (Map<String, dynamic> t) => (
                name: jStrOr(t['name'], 'template'),
                status: jStrOr(t['status'], 'UNKNOWN').toUpperCase(),
                category: jStrOr(t['category'], '—'),
                language: jStrOr(t['language'], '—'),
              ),
            )
            .toList(growable: false);
      });
    } catch (_) {
      // A template read the token cannot make is a note, not a failed page.
    }
  }

  Future<void> _loadBroadcasts() async {
    try {
      final Map<String, dynamic> res = await ref
          .read(noboHttpProvider)
          .getJson('/api/whatsapp/broadcasts');
      if (!mounted) return;
      setState(() {
        _broadcasts = jListMaps(res['broadcasts']).map((
          Map<String, dynamic> b,
        ) {
          final Map<String, dynamic> stats = jMap(b['stats']);
          return (
            id: jStrOr(b['id']),
            title: jStrOr(b['title'], 'Untitled campaign'),
            template: jStrOr(b['template_name'], '—'),
            audience: jStrOr(b['recipient_stage'], '—'),
            status: jStrOr(b['status'], 'draft').toLowerCase(),
            total: jInt(stats['total']),
            sent: jInt(stats['sent']),
            failed: jInt(stats['failed']),
            pending: jInt(stats['pending']),
          );
        }).toList(growable: false);
      });
    } catch (_) {
      // Same reasoning as the template list.
    }
  }

  Future<void> _saveProfile() async {
    setState(() => _savingProfile = true);
    try {
      await ref
          .read(noboHttpProvider)
          .postJson('/api/whatsapp/profile', <String, dynamic>{
            'about': _about.text.trim(),
            'description': _description.text.trim(),
            'address': _address.text.trim(),
            'email': _email.text.trim(),
            'vertical': _vertical,
            'websites': <String>[
              if (_siteOne.text.trim().isNotEmpty) _siteOne.text.trim(),
              if (_siteTwo.text.trim().isNotEmpty) _siteTwo.text.trim(),
            ],
          });
      if (!mounted) return;
      _snack(context, 'WhatsApp profile updated.');
      await _loadProfile();
    } on NoboFailure catch (e) {
      if (mounted) _snack(context, e.message);
    } catch (_) {
      if (mounted) _snack(context, 'The WhatsApp profile could not be saved.');
    } finally {
      if (mounted) setState(() => _savingProfile = false);
    }
  }

  /// A campaign the owner stopped needs a decision, which is the only reason the
  /// web page still shows a resume control — a healthy queue drains by itself.
  Future<void> _resume(_WaBroadcast broadcast) async {
    setState(() => _resuming = true);
    try {
      await ref
          .read(noboHttpProvider)
          .postJson('/api/whatsapp/broadcasts/worker', <String, dynamic>{
            'broadcastId': broadcast.id,
          });
      if (!mounted) return;
      _snack(context, 'Sender restarted — the queue is moving again.');
      await _loadBroadcasts();
    } on NoboFailure catch (e) {
      if (mounted) _snack(context, e.message);
    } catch (_) {
      if (mounted) _snack(context, 'The sender could not be restarted.');
    } finally {
      if (mounted) setState(() => _resuming = false);
    }
  }

  Future<void> _pickVertical() async {
    final String? choice = await _pickOption(
      context: context,
      title: 'Business category',
      options: _waVerticals,
      selected: _vertical,
    );
    if (choice != null && mounted) setState(() => _vertical = choice);
  }

  String get _verticalLabel => _waVerticals
      .firstWhere(
        (({String value, String label}) v) => v.value == _vertical,
        orElse: () => _waVerticals.first,
      )
      .label;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Scaffold(
      backgroundColor: c.canvas,
      appBar: _appBar(context, 'WhatsApp Automation'),
      body: RefreshIndicator(
        onRefresh: _load,
        color: c.primary,
        backgroundColor: c.surface,
        child: _body(c),
      ),
    );
  }

  Widget _body(NoboColors c) {
    if (ref.watch(demoModeProvider)) {
      return ListView(
        padding: _pagePadding,
        children: <Widget>[_demoState('your WhatsApp business account')],
      );
    }
    if (_loading) {
      return ListView(
        padding: _pagePadding,
        children: const <Widget>[
          SizedBox(height: NoboSpace.lg),
          NoboSkeleton(height: 84, radius: NoboRadius.md),
          SizedBox(height: NoboSpace.sm),
          NoboSkeleton(height: 54, radius: NoboRadius.md),
          SizedBox(height: NoboSpace.sm),
          NoboSkeleton(height: 120, radius: NoboRadius.md),
        ],
      );
    }
    if (_error != null) {
      return ListView(
        padding: _pagePadding,
        children: <Widget>[
          _bounded(
            NoboErrorState(error: _error!, onRetry: () => unawaited(_load())),
          ),
        ],
      );
    }

    return ListView(
      physics: const AlwaysScrollableScrollPhysics(),
      padding: _pagePadding,
      children: <Widget>[
        if (_health != null)
          Padding(
            padding: const EdgeInsets.only(top: NoboSpace.sm),
            child: Text(
              jStrOr(_health!['headline'], 'WhatsApp account status'),
              style: NoboType.caption.copyWith(
                color: c.inkSecondary,
                height: 1.45,
              ),
            ),
          ),
        const _GroupLabel('Connection'),
        _connectionCard(c),
        for (final String blocker in _blockers)
          Padding(
            padding: const EdgeInsets.only(top: NoboSpace.sm),
            child: _Note(
              message: blocker,
              icon: Icons.error_outline_rounded,
              tone: _NoteTone.danger,
            ),
          ),
        for (final String warning in _warnings.take(3))
          Padding(
            padding: const EdgeInsets.only(top: NoboSpace.sm),
            child: _Note(
              message: warning,
              icon: Icons.warning_amber_rounded,
              tone: _NoteTone.caution,
            ),
          ),
        if (_connected) ...<Widget>[
          const _GroupLabel('Business profile', hint: 'shown to every customer'),
          _profileCard(c),
        ],
        const _GroupLabel('Template approvals'),
        _templatesCard(c),
        const _GroupLabel('Broadcast campaigns'),
        _broadcastsCard(c),
        const SizedBox(height: NoboSpace.lg),
        Text(
          'Connecting or disconnecting the WhatsApp Business account, '
          'registering a new template and composing a broadcast are all done '
          'on the dashboard — Meta Embedded Signup needs a browser SDK this '
          'app does not carry.',
          style: NoboType.caption.copyWith(
            color: c.inkTertiary,
            fontSize: 10,
            height: 1.45,
          ),
        ),
      ],
    );
  }

  Widget _connectionCard(NoboColors c) {
    final Map<String, dynamic> health = _health ?? const <String, dynamic>{};
    final Map<String, dynamic> phone = jMap(health['phone']);
    final Map<String, dynamic> account = jMap(health['account']);
    final bool ok = health['ok'] == true;
    final String tier = jStrOr(health['messagingLimitTier'], '—');
    final int? daily = jIntN(health['dailyUniqueLimit']);

    return NoboCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Expanded(
                child: Text(
                  'WhatsApp Connection',
                  style: NoboType.subtitle.copyWith(color: c.ink),
                ),
              ),
              NoboPill(
                label: _connected ? (ok ? 'Ready' : 'Needs attention') : 'Off',
                dense: true,
                tone: !_connected
                    ? NoboPillTone.neutral
                    : ok
                    ? NoboPillTone.positive
                    : NoboPillTone.caution,
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.sm),
          if (!_connected)
            Text(
              'No WhatsApp business line is attached to this account. Connect '
              'one on the dashboard and this page fills in with the number, the '
              'templates Meta has approved and every campaign it has sent.',
              style: NoboType.caption.copyWith(
                color: c.inkSecondary,
                height: 1.45,
              ),
            )
          else ...<Widget>[
            _ValueLine(
              label: 'Number',
              value: jStrOr(phone['displayPhoneNumber'], '—'),
              trailing: jStr(phone['displayPhoneNumber']) == null
                  ? null
                  : _CopyIcon(
                      value: jStr(phone['displayPhoneNumber'])!,
                      confirmation: 'WhatsApp number copied.',
                    ),
            ),
            _ValueLine(
              label: 'Verified name',
              value: jStrOr(phone['verifiedName'], '—'),
            ),
            _ValueLine(
              label: 'Quality',
              value: jStrOr(phone['qualityRating'], '—'),
              valueColor: switch (jStrOr(phone['qualityRating']).toUpperCase()) {
                'GREEN' => c.positive,
                'YELLOW' => c.caution,
                'RED' => c.danger,
                _ => null,
              },
            ),
            _ValueLine(
              label: 'Daily limit',
              value: daily == null ? tier.replaceAll('TIER_', '') : '$daily',
            ),
            _ValueLine(
              label: 'Account health',
              value: jStrOr(account['healthStatus'], '—'),
            ),
            _ValueLine(
              label: 'Approved templates',
              value: '${jInt(health['approvedTemplates'])}',
            ),
          ],
        ],
      ),
    );
  }

  Widget _profileCard(NoboColors c) {
    return NoboCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          if (!_profileLoaded && _profileNotice == null)
            const Padding(
              padding: EdgeInsets.symmetric(vertical: NoboSpace.md),
              child: NoboSkeleton(height: 16),
            )
          else if (_profileNotice != null)
            NoboInlineError(message: _profileNotice!)
          else ...<Widget>[
            const _FieldLabel('About'),
            NoboTextField(
              controller: _about,
              hint: 'A short status line',
              textCapitalization: TextCapitalization.sentences,
            ),
            const SizedBox(height: NoboSpace.md),
            const _FieldLabel('Business description'),
            NoboTextField(
              controller: _description,
              hint: 'About your business…',
              maxLines: 3,
              textCapitalization: TextCapitalization.sentences,
            ),
            const SizedBox(height: NoboSpace.md),
            const _FieldLabel('Business address'),
            NoboTextField(
              controller: _address,
              hint: 'e.g. 123 Main St, New York, NY',
              textCapitalization: TextCapitalization.words,
            ),
            const SizedBox(height: NoboSpace.md),
            const _FieldLabel('Business email'),
            NoboTextField(
              controller: _email,
              hint: 'e.g. info@mybusiness.com',
              keyboardType: TextInputType.emailAddress,
            ),
            const SizedBox(height: NoboSpace.md),
            const _FieldLabel('Websites'),
            NoboTextField(
              controller: _siteOne,
              hint: 'https://www.mybusiness.com',
              keyboardType: TextInputType.url,
            ),
            const SizedBox(height: NoboSpace.sm),
            NoboTextField(
              controller: _siteTwo,
              hint: 'A second site, optional',
              keyboardType: TextInputType.url,
            ),
            const SizedBox(height: NoboSpace.md),
            const _FieldLabel('Business category'),
            NoboCard(
              color: c.surfaceSunken,
              border: false,
              padding: const EdgeInsets.symmetric(
                horizontal: NoboSpace.md,
                vertical: NoboSpace.md,
              ),
              onTap: () => unawaited(_pickVertical()),
              child: Row(
                children: <Widget>[
                  Expanded(
                    child: Text(
                      _verticalLabel,
                      style: NoboType.body.copyWith(color: c.ink),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                  ),
                  Icon(
                    Icons.expand_more_rounded,
                    size: 18,
                    color: c.inkTertiary,
                  ),
                ],
              ),
            ),
            const SizedBox(height: NoboSpace.base),
            NoboButton(
              label: 'Save profile changes',
              expand: true,
              loading: _savingProfile,
              onPressed: _savingProfile ? null : () => unawaited(_saveProfile()),
            ),
            const SizedBox(height: NoboSpace.sm),
            Text(
              'The profile photo can only be replaced from the dashboard — it '
              'is uploaded to Meta as a resumable binary file.',
              style: NoboType.caption.copyWith(
                color: c.inkTertiary,
                fontSize: 10,
                height: 1.45,
              ),
            ),
          ],
        ],
      ),
    );
  }

  Widget _templatesCard(NoboColors c) {
    if (_templates.isEmpty) {
      return NoboCard(
        child: Text(
          _connected
              ? 'No templates yet. A campaign can only send a template Meta has '
                    'approved, and they are registered from the dashboard.'
              : 'Templates appear here once a WhatsApp business line is connected.',
          style: NoboType.caption.copyWith(
            color: c.inkSecondary,
            height: 1.45,
          ),
        ),
      );
    }

    final int approved = _templates
        .where((_WaTemplate t) => t.status == 'APPROVED')
        .length;

    return NoboCard(
      padding: EdgeInsets.zero,
      child: Column(
        children: <Widget>[
          Padding(
            padding: const EdgeInsets.fromLTRB(
              NoboSpace.md,
              NoboSpace.md,
              NoboSpace.md,
              NoboSpace.sm,
            ),
            child: Row(
              children: <Widget>[
                Expanded(
                  child: Text(
                    '$approved of ${_templates.length} approved',
                    style: NoboType.caption.copyWith(color: c.inkSecondary),
                  ),
                ),
                _RowAction(
                  icon: Icons.refresh_rounded,
                  label: 'Refresh',
                  onTap: () => unawaited(_loadTemplates()),
                ),
              ],
            ),
          ),
          Divider(height: 1, color: c.hairline),
          for (int i = 0; i < _templates.length && i < 40; i++) ...<Widget>[
            if (i > 0) Divider(height: 1, color: c.hairline),
            _templateRow(c, _templates[i]),
          ],
        ],
      ),
    );
  }

  Widget _templateRow(NoboColors c, _WaTemplate template) {
    final NoboPillTone tone = switch (template.status) {
      'APPROVED' => NoboPillTone.positive,
      'PENDING' => NoboPillTone.caution,
      'REJECTED' => NoboPillTone.danger,
      _ => NoboPillTone.neutral,
    };
    return Padding(
      padding: const EdgeInsets.symmetric(
        horizontal: NoboSpace.md,
        vertical: NoboSpace.sm,
      ),
      child: Row(
        children: <Widget>[
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Text(
                  template.name,
                  style: NoboType.body.copyWith(
                    color: c.ink,
                    fontWeight: FontWeight.w600,
                    fontFeatures: const <FontFeature>[
                      FontFeature.tabularFigures(),
                    ],
                  ),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
                Text(
                  '${template.category} · ${template.language}',
                  style: NoboType.caption.copyWith(
                    color: c.inkTertiary,
                    fontSize: 10,
                  ),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
              ],
            ),
          ),
          const SizedBox(width: NoboSpace.sm),
          NoboPill(label: template.status, dense: true, tone: tone),
        ],
      ),
    );
  }

  Widget _broadcastsCard(NoboColors c) {
    if (_broadcasts.isEmpty) {
      return NoboCard(
        child: Text(
          _connected
              ? 'No broadcast campaigns yet. Compose one on the dashboard from '
                    'an approved template and a lead segment — it appears here '
                    'with its progress as it sends.'
              : 'Campaigns appear here once a WhatsApp business line is connected.',
          style: NoboType.caption.copyWith(
            color: c.inkSecondary,
            height: 1.45,
          ),
        ),
      );
    }

    return NoboCard(
      padding: EdgeInsets.zero,
      child: Column(
        children: <Widget>[
          for (int i = 0; i < _broadcasts.length && i < 25; i++) ...<Widget>[
            if (i > 0) Divider(height: 1, color: c.hairline),
            _broadcastRow(c, _broadcasts[i]),
          ],
        ],
      ),
    );
  }

  Widget _broadcastRow(NoboColors c, _WaBroadcast broadcast) {
    final double progress = broadcast.total == 0
        ? 0
        : (broadcast.sent + broadcast.failed) / broadcast.total;
    final NoboPillTone tone = switch (broadcast.status) {
      'sent' => NoboPillTone.positive,
      'processing' => NoboPillTone.brand,
      'failed' => NoboPillTone.danger,
      'partial' => NoboPillTone.caution,
      'paused' => NoboPillTone.caution,
      'cancelled' => NoboPillTone.neutral,
      _ => NoboPillTone.neutral,
    };

    return Padding(
      padding: const EdgeInsets.symmetric(
        horizontal: NoboSpace.md,
        vertical: NoboSpace.md,
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Expanded(
                child: Text(
                  broadcast.title,
                  style: NoboType.body.copyWith(
                    color: c.ink,
                    fontWeight: FontWeight.w600,
                  ),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
              ),
              const SizedBox(width: NoboSpace.sm),
              NoboPill(
                label: broadcast.status,
                dense: true,
                tone: tone,
              ),
            ],
          ),
          const SizedBox(height: 2),
          Text(
            'Template: ${broadcast.template} · Audience: ${broadcast.audience}',
            style: NoboType.caption.copyWith(
              color: c.inkTertiary,
              fontSize: 10,
            ),
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
          ),
          const SizedBox(height: NoboSpace.sm),
          NoboProgressBar(value: progress, height: 3),
          const SizedBox(height: 5),
          Row(
            children: <Widget>[
              Expanded(
                child: Text(
                  '${broadcast.sent} sent · ${broadcast.failed} failed · '
                  '${broadcast.pending} pending of ${broadcast.total}',
                  style: NoboType.caption.copyWith(color: c.inkSecondary),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
              ),
              if (broadcast.status == 'paused')
                _RowAction(
                  icon: Icons.play_arrow_rounded,
                  label: _resuming ? 'Resuming…' : 'Resume',
                  onTap: _resuming
                      ? () {}
                      : () => unawaited(_resume(broadcast)),
                ),
            ],
          ),
        ],
      ),
    );
  }
}

/// A copy button that lives at the end of a value line.
class _CopyIcon extends StatelessWidget {
  const _CopyIcon({required this.value, required this.confirmation});

  final String value;
  final String confirmation;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return InkWell(
      onTap: () => unawaited(_copy(context, value, confirmation)),
      borderRadius: NoboRadius.rXs,
      child: Padding(
        padding: const EdgeInsets.all(3),
        child: Icon(Icons.copy_rounded, size: 13, color: c.inkTertiary),
      ),
    );
  }
}

// ===========================================================================
// Voice Agent
// ===========================================================================

const List<({String value, String label})> _voices =
    <({String value, String label})>[
      (value: 'Aoede', label: 'Aoede — warm female'),
      (value: 'Kore', label: 'Kore — young female'),
      (value: 'Charon', label: 'Charon — warm male'),
      (value: 'Fenrir', label: 'Fenrir — deep male'),
      (value: 'Puck', label: 'Puck — energetic male'),
    ];

const List<({String value, String label})> _languages =
    <({String value, String label})>[
      (
        value: 'hinglish',
        label: 'Hinglish — Hindi + English mix (recommended)',
      ),
      (value: 'english', label: 'Indian English'),
      (value: 'hindi', label: 'Hindi'),
      (value: 'punjabi', label: 'Punjabi'),
      (value: 'kannada', label: 'Kannada'),
      (value: 'telugu', label: 'Telugu'),
      (value: 'tamil', label: 'Tamil'),
      (value: 'marathi', label: 'Marathi'),
      (value: 'gujarati', label: 'Gujarati'),
      (value: 'bengali', label: 'Bengali'),
    ];

/// VOICE AGENT — the telephony line, its KYC state and what every triggered
/// call says.
///
/// `components/VoiceAgentSettings.tsx` is 3,200 lines across two tabs
/// (Telephony & Lines, Voice Call Campaigns). The tab below is the part every
/// account needs; the campaign builder is a separate feature.
///
/// NOT PORTED, and why:
/// * The **Voice Call Campaigns** tab — a campaign builder with an audience
///   filter matrix, a lead preview and start/pause/delete actions. It is a
///   workflow of its own, not a setting.
/// * **Per-scenario script overrides** (`voice_scenarios`): nine call kinds,
///   each with an opening line, a full script, a voice and a language. That
///   editor is the bulk of the component; the account-wide default voice and
///   language it falls back to are here.
/// * **Voice preview playback** (`/api/voice/sample` returns audio) — playing it
///   needs an audio widget this app does not carry.
/// * The **KYC application form** (legal name, entity type, address, documents)
///   and the number provisioning flow; the verification state is shown, and the
///   TRAI email can be re-sent.
/// * The **Sarvam / Gemini engine switch**, which the route refuses to anyone
///   who is not a super admin, plus the Twilio/Vobiz credential fields for a
///   super-admin-provisioned line.
class VoiceAgentSettingsScreen extends ConsumerStatefulWidget {
  const VoiceAgentSettingsScreen({super.key});

  @override
  ConsumerState<VoiceAgentSettingsScreen> createState() =>
      _VoiceAgentSettingsScreenState();
}

class _VoiceAgentSettingsScreenState
    extends ConsumerState<VoiceAgentSettingsScreen> {
  bool _loading = true;
  bool _saving = false;
  bool _sendingKyc = false;
  Object? _error;
  Map<String, dynamic>? _settings;

  String _provider = 'vobiz';
  bool _autoCall = false;
  String _voice = 'Aoede';
  String _language = 'hinglish';

  final TextEditingController _twilioSid = TextEditingController();
  final TextEditingController _twilioToken = TextEditingController();
  final TextEditingController _twilioNumber = TextEditingController();

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  @override
  void dispose() {
    for (final TextEditingController controller in <TextEditingController>[
      _twilioSid,
      _twilioToken,
      _twilioNumber,
    ]) {
      controller.dispose();
    }
    super.dispose();
  }

  Future<void> _load() async {
    if (ref.read(demoModeProvider)) {
      if (!mounted) return;
      setState(() => _loading = false);
      return;
    }
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final Map<String, dynamic> res = await ref
          .read(noboHttpProvider)
          .getJson('/api/voice/settings');
      if (!mounted) return;
      setState(() {
        _settings = res;
        _provider = jStrOr(res['telephonyProvider'], 'vobiz') == 'twilio'
            ? 'twilio'
            : 'vobiz';
        _voice = jStrOr(res['voice_name'], 'Aoede');
        _language = jStrOr(res['default_calling_language'], 'hinglish');
        _loading = false;
      });
      // `auto_call_new_leads` is a `profiles` column rather than a key of this
      // route's payload — the web page reads it from the same row it loads for
      // the rest of the page, so the switch does too.
      final bool? autoCall = await _readAutoCall(ref);
      if (!mounted || autoCall == null) return;
      setState(() => _autoCall = autoCall);
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = e;
        _loading = false;
      });
    }
  }

  Future<void> _save() async {
    setState(() => _saving = true);
    try {
      await ref
          .read(noboHttpProvider)
          .postJson('/api/voice/settings', <String, dynamic>{
            'telephonyProvider': _provider,
            'auto_call_new_leads': _autoCall,
            'voice_name': _voice,
            'default_calling_language': _language,
            if (_provider == 'twilio') ...<String, dynamic>{
              'voice_twilio_sid': _twilioSid.text.trim(),
              'voice_twilio_token': _twilioToken.text.trim(),
              'voice_twilio_number': _twilioNumber.text.trim(),
            },
          });
      if (!mounted) return;
      _snack(context, 'Voice settings saved.');
    } on NoboFailure catch (e) {
      if (mounted) _snack(context, e.message);
    } catch (_) {
      if (mounted) _snack(context, 'Those settings could not be saved.');
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  /// The TRAI verification link is emailed by the KYC route; the web page can
  /// re-send it without re-entering the whole application.
  Future<void> _sendKycEmail() async {
    final Map<String, dynamic> kyc = jMap(_settings?['kycData']);
    final String email = jStrOr(
      kyc['email'],
      ref.read(accountProvider).value?.email ?? '',
    );
    if (email.isEmpty) {
      _snack(context, 'No email address on this account to verify.');
      return;
    }
    setState(() => _sendingKyc = true);
    try {
      await ref
          .read(noboHttpProvider)
          .postJson('/api/voice/kyc', <String, dynamic>{
            'name': jStrOr(kyc['name'] ?? kyc['fullName'], email),
            'email': email,
            'phone': jStrOr(kyc['phone'], '+919876543210'),
            'description': jStrOr(
              kyc['description'],
              'AI Voice Calling Sub-account',
            ),
          });
      if (!mounted) return;
      _snack(context, 'TRAI KYC verification email sent to $email.');
      await _load();
    } on NoboFailure catch (e) {
      if (mounted) _snack(context, e.message);
    } catch (_) {
      if (mounted) _snack(context, 'The KYC email could not be sent.');
    } finally {
      if (mounted) setState(() => _sendingKyc = false);
    }
  }

  Future<void> _pickVoice() async {
    final String? choice = await _pickOption(
      context: context,
      title: 'Default voice',
      options: _voices,
      selected: _voice,
    );
    if (choice != null && mounted) setState(() => _voice = choice);
  }

  Future<void> _pickLanguage() async {
    final String? choice = await _pickOption(
      context: context,
      title: 'Starting language',
      options: _languages,
      selected: _language,
    );
    if (choice != null && mounted) setState(() => _language = choice);
  }

  String _labelFor(List<({String value, String label})> options, String value) {
    return options
        .firstWhere(
          (({String value, String label}) o) => o.value == value,
          orElse: () => options.first,
        )
        .label;
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Scaffold(
      backgroundColor: c.canvas,
      appBar: _appBar(context, 'Voice Agent'),
      body: RefreshIndicator(
        onRefresh: _load,
        color: c.primary,
        backgroundColor: c.surface,
        child: _body(c),
      ),
    );
  }

  Widget _body(NoboColors c) {
    if (ref.watch(demoModeProvider)) {
      return ListView(
        padding: _pagePadding,
        children: <Widget>[_demoState('your voice agent')],
      );
    }
    if (_loading) {
      return ListView(
        padding: _pagePadding,
        children: const <Widget>[
          SizedBox(height: NoboSpace.lg),
          NoboSkeleton(height: 90, radius: NoboRadius.md),
          SizedBox(height: NoboSpace.sm),
          NoboSkeleton(height: 60, radius: NoboRadius.md),
          SizedBox(height: NoboSpace.sm),
          NoboSkeleton(height: 140, radius: NoboRadius.md),
        ],
      );
    }
    if (_error != null) {
      return ListView(
        padding: _pagePadding,
        children: <Widget>[
          _bounded(
            NoboErrorState(error: _error!, onRetry: () => unawaited(_load())),
          ),
        ],
      );
    }

    final Map<String, dynamic> settings = _settings ?? const <String, dynamic>{};
    final String number = jStrOr(
      settings['voiceNumber'],
      jStrOr(settings['twilioNumber'], jStrOr(settings['vobizNumber'])),
    );
    final double credits = jDbl(settings['credits']);

    return ListView(
      physics: const AlwaysScrollableScrollPhysics(),
      padding: _pagePadding,
      children: <Widget>[
        const _GroupLabel('Telephony line'),
        NoboCard(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Row(
                children: <Widget>[
                  Expanded(
                    child: Text(
                      'AI Voice Telephony',
                      style: NoboType.subtitle.copyWith(color: c.ink),
                    ),
                  ),
                  NoboPill(
                    label: _provider == 'vobiz' ? 'Vobiz' : 'Twilio',
                    dense: true,
                    tone: NoboPillTone.accent,
                  ),
                ],
              ),
              const SizedBox(height: NoboSpace.sm),
              _ValueLine(
                label: 'Line status',
                value: number.isEmpty ? 'No number assigned' : 'Online & ready',
                valueColor: number.isEmpty ? c.caution : c.positive,
              ),
              _ValueLine(
                label: 'Caller ID',
                value: number.isEmpty ? 'None' : number,
                trailing: number.isEmpty
                    ? null
                    : _CopyIcon(
                        value: number,
                        confirmation: 'Caller ID copied.',
                      ),
              ),
              _ValueLine(
                label: 'Concurrency',
                value: '${jInt(settings['concurrencyLimit'], fallback: 3)} calls',
              ),
            ],
          ),
        ),
        const _GroupLabel('Balance'),
        NoboCard(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Row(
                children: <Widget>[
                  Icon(Icons.bolt_rounded, size: 14, color: c.credit),
                  const SizedBox(width: 5),
                  Text(
                    'Nobo AI credits',
                    style: NoboType.bodyStrong.copyWith(color: c.ink),
                  ),
                  const Spacer(),
                  Text(
                    credits.toStringAsFixed(2),
                    style: NoboType.numeric(
                      NoboType.subtitle,
                    ).copyWith(color: c.ink),
                  ),
                ],
              ),
              const SizedBox(height: 2),
              Text(
                'Calls are billed at 5 credits per minute.',
                style: NoboType.caption.copyWith(color: c.inkSecondary),
              ),
              if (credits < 40) ...<Widget>[
                const SizedBox(height: NoboSpace.sm),
                const _Note(
                  message:
                      'Low balance. Recharge to stop automated calls from '
                      'pausing partway through a campaign.',
                  icon: Icons.warning_amber_rounded,
                  tone: _NoteTone.caution,
                ),
              ],
            ],
          ),
        ),
        const _GroupLabel('Telecom KYC', hint: 'TRAI, India'),
        _kycCard(c, settings),
        const _GroupLabel('Provider'),
        NoboCard(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              NoboSegmented<String>(
                selected: _provider,
                onChanged: (String value) => setState(() => _provider = value),
                segments: const <({String value, String label})>[
                  (value: 'vobiz', label: 'Vobiz (India)'),
                  (value: 'twilio', label: 'Twilio'),
                ],
              ),
              if (_provider == 'twilio') ...<Widget>[
                const SizedBox(height: NoboSpace.md),
                NoboTextField(
                  controller: _twilioSid,
                  label: 'Account SID',
                  hint: 'AC…',
                ),
                const SizedBox(height: NoboSpace.sm),
                NoboTextField(
                  controller: _twilioToken,
                  label: 'Auth token',
                  hint: 'Leave blank to keep the stored one',
                  obscure: true,
                ),
                const SizedBox(height: NoboSpace.sm),
                NoboTextField(
                  controller: _twilioNumber,
                  label: 'Caller ID number',
                  hint: '+16592137728',
                  keyboardType: TextInputType.phone,
                ),
                const SizedBox(height: NoboSpace.sm),
                Text(
                  'Include the international prefix (+1 for US/Canada, +91 for '
                  'India). These credentials are written to your profile and '
                  'never returned to the app.',
                  style: NoboType.caption.copyWith(
                    color: c.inkTertiary,
                    fontSize: 10,
                    height: 1.45,
                  ),
                ),
              ] else ...<Widget>[
                const SizedBox(height: NoboSpace.sm),
                Text(
                  'Vobiz numbers are provisioned for you once KYC is verified. '
                  'Nothing to paste: the line belongs to this workspace.',
                  style: NoboType.caption.copyWith(
                    color: c.inkSecondary,
                    height: 1.45,
                  ),
                ),
              ],
            ],
          ),
        ),
        const _GroupLabel('When a call happens'),
        NoboCard(
          padding: EdgeInsets.zero,
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: NoboSpace.base),
            child: Column(
              children: <Widget>[
                _SwitchRow(
                  title: 'Auto call new leads',
                  detail:
                      'Trigger the outbound dialer as soon as a new lead lands '
                      'in the CRM.',
                  value: _autoCall,
                  onChanged: (bool value) => setState(() => _autoCall = value),
                ),
                Divider(height: 1, color: c.hairline),
                const SizedBox(height: NoboSpace.md),
                const _FieldLabel('Default voice'),
                NoboCard(
                  color: c.surfaceSunken,
                  border: false,
                  padding: const EdgeInsets.symmetric(
                    horizontal: NoboSpace.md,
                    vertical: NoboSpace.md,
                  ),
                  onTap: () => unawaited(_pickVoice()),
                  child: Row(
                    children: <Widget>[
                      Expanded(
                        child: Text(
                          _labelFor(_voices, _voice),
                          style: NoboType.body.copyWith(color: c.ink),
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                        ),
                      ),
                      Icon(
                        Icons.expand_more_rounded,
                        size: 18,
                        color: c.inkTertiary,
                      ),
                    ],
                  ),
                ),
                const SizedBox(height: NoboSpace.md),
                const _FieldLabel('Starting language'),
                NoboCard(
                  color: c.surfaceSunken,
                  border: false,
                  padding: const EdgeInsets.symmetric(
                    horizontal: NoboSpace.md,
                    vertical: NoboSpace.md,
                  ),
                  onTap: () => unawaited(_pickLanguage()),
                  child: Row(
                    children: <Widget>[
                      Expanded(
                        child: Text(
                          _labelFor(_languages, _language),
                          style: NoboType.body.copyWith(color: c.ink),
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                        ),
                      ),
                      Icon(
                        Icons.expand_more_rounded,
                        size: 18,
                        color: c.inkTertiary,
                      ),
                    ],
                  ),
                ),
                const SizedBox(height: NoboSpace.sm),
                Text(
                  'The AI switches language on its own mid-call if the prospect '
                  'answers in another one. This is only the greeting.',
                  style: NoboType.caption.copyWith(
                    color: c.inkTertiary,
                    fontSize: 10,
                    height: 1.45,
                  ),
                ),
                const SizedBox(height: NoboSpace.base),
              ],
            ),
          ),
        ),
        const SizedBox(height: NoboSpace.base),
        NoboButton(
          label: 'Save configuration',
          icon: Icons.check_rounded,
          expand: true,
          loading: _saving,
          onPressed: _saving ? null : () => unawaited(_save()),
        ),
        const SizedBox(height: NoboSpace.md),
        Text(
          'Per-call-type scripts, voice previews and the calling-campaign '
          'builder live on the web dashboard. This page holds the account-wide '
          'line, voice and language every call falls back to.',
          style: NoboType.caption.copyWith(
            color: c.inkTertiary,
            fontSize: 10,
            height: 1.45,
          ),
        ),
      ],
    );
  }

  Widget _kycCard(NoboColors c, Map<String, dynamic> settings) {
    final String status = jStrOr(settings['kycStatus'], 'not_submitted');
    final String type = jStrOr(settings['kycType'], 'individual');
    final Map<String, dynamic> kyc = jMap(settings['kycData']);
    final bool verified = status == 'verified';
    final String name = jStrOr(
      kyc['companyName'] ?? kyc['fullName'] ?? kyc['name'],
      '',
    );
    final String email = jStrOr(kyc['email'], '');

    return NoboCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Expanded(
                child: Text(
                  verified ? 'KYC verified' : 'Telecom KYC verification',
                  style: NoboType.bodyStrong.copyWith(color: c.ink),
                ),
              ),
              NoboPill(
                label: verified
                    ? 'Verified'
                    : status == 'pending'
                    ? 'Pending'
                    : 'Action required',
                dense: true,
                tone: verified
                    ? NoboPillTone.positive
                    : NoboPillTone.caution,
              ),
            ],
          ),
          const SizedBox(height: 2),
          Text(
            verified
                ? '${type == 'business' ? 'Company' : 'Individual'} KYC profile'
                      '${name.isEmpty ? '' : ' · $name'}'
                      '${email.isEmpty ? '' : ' · $email'}'
                : 'TRAI verification is required before an Indian outbound '
                      'number can be assigned or used.',
            style: NoboType.caption.copyWith(
              color: c.inkSecondary,
              height: 1.45,
            ),
          ),
          if (!verified && _provider == 'vobiz') ...<Widget>[
            const SizedBox(height: NoboSpace.md),
            NoboButton(
              label: 'Send KYC email',
              icon: Icons.mail_outline_rounded,
              variant: NoboButtonVariant.tonal,
              size: NoboButtonSize.small,
              loading: _sendingKyc,
              onPressed: _sendingKyc ? null : () => unawaited(_sendKycEmail()),
            ),
            const SizedBox(height: NoboSpace.sm),
            Text(
              'Emails the TRAI verification link. The full application form '
              '(entity type, address, documents) is on the dashboard.',
              style: NoboType.caption.copyWith(
                color: c.inkTertiary,
                fontSize: 10,
                height: 1.45,
              ),
            ),
          ],
        ],
      ),
    );
  }
}

// ===========================================================================
// Calendar & Booking
// ===========================================================================

const List<({String value, String label})> _durations =
    <({String value, String label})>[
      (value: '15', label: '15 min'),
      (value: '30', label: '30 min'),
      (value: '45', label: '45 min'),
      (value: '60', label: '60 min'),
    ];

/// The `profiles` values behind Calendar & Booking and Terms & Compliance.
///
/// The web page writes these straight from the browser
/// (`supabase.from('profiles').update({...})`) rather than through a route, and
/// reads them back from the row it already loaded. This is the same read and the
/// same four columns, through [supabaseClientProvider]; `profiles.id` *is* the
/// user, so the filter is `.eq('id', uid)` exactly as the web page writes it.
typedef _Compliance = ({
  bool bookingEnabled,
  int bookingMinutes,
  String bookingStart,
  String bookingEnd,
  bool acceptedTerms,
});

Future<_Compliance> _readCompliance(WidgetRef ref) async {
  final String? uid = ref.read(authRepositoryProvider).currentUser?.id;
  if (uid == null) {
    throw const NoboFailure(
      NoboFailureKind.unauthorized,
      'Sign in to read these settings.',
    );
  }
  final Map<String, dynamic>? row = await ref
      .read(supabaseClientProvider)
      .from('profiles')
      .select(
        'google_booking_enabled, google_booking_duration, '
        'google_booking_hours, accepted_terms',
      )
      .eq('id', uid)
      .maybeSingle();
  final Map<String, dynamic> data = row ?? const <String, dynamic>{};
  final Map<String, dynamic> hours = jMap(data['google_booking_hours']);

  String clock(Object? value, String fallback) {
    final String text = value is String ? value.trim() : '';
    return RegExp(r'^\d{1,2}:\d{2}$').hasMatch(text) ? text : fallback;
  }

  final int minutes = jIntN(data['google_booking_duration']) ?? 30;
  return (
    bookingEnabled: data['google_booking_enabled'] == true,
    bookingMinutes: minutes > 0 ? minutes : 30,
    bookingStart: clock(hours['start'], '09:00'),
    bookingEnd: clock(hours['end'], '18:00'),
    acceptedTerms: data['accepted_terms'] == true,
  );
}

Future<void> _writeBooking(
  WidgetRef ref, {
  required bool enabled,
  required int minutes,
  required String start,
  required String end,
}) async {
  final String? uid = ref.read(authRepositoryProvider).currentUser?.id;
  if (uid == null) {
    throw const NoboFailure(
      NoboFailureKind.unauthorized,
      'Sign in to save these settings.',
    );
  }
  await ref
      .read(supabaseClientProvider)
      .from('profiles')
      .update(<String, dynamic>{
        'google_booking_enabled': enabled,
        'google_booking_duration': minutes,
        'google_booking_hours': <String, String>{'start': start, 'end': end},
      })
      .eq('id', uid);
}

/// The `profiles.auto_call_new_leads` switch, read the way the web page reads it.
///
/// Returns null when the row cannot be read — the caller then leaves the switch
/// alone rather than showing "off" for a setting it does not know.
Future<bool?> _readAutoCall(WidgetRef ref) async {
  final String? uid = ref.read(authRepositoryProvider).currentUser?.id;
  if (uid == null) return null;
  try {
    final Map<String, dynamic>? row = await ref
        .read(supabaseClientProvider)
        .from('profiles')
        .select('auto_call_new_leads')
        .eq('id', uid)
        .maybeSingle();
    return row == null ? null : row['auto_call_new_leads'] == true;
  } catch (_) {
    return null;
  }
}

/// CALENDAR & BOOKING — the public booking page, its on/off switch, and the
/// slot shape the AI books into.
/// `activeSection === 'calendar'` in the web page: a link to the booking page
/// with copy/preview, "Enable Slots Booking", the call duration and the daily
/// window, saved as four `profiles` columns.
///
/// NOT PORTED: the Google Calendar connection block. The web page itself has it
/// switched off (`{false && …}`) pending Google OAuth verification, so there is
/// nothing on screen to copy — and `google_calendar_id` is therefore not
/// written either.
class CalendarBookingScreen extends ConsumerStatefulWidget {
  const CalendarBookingScreen({super.key});

  @override
  ConsumerState<CalendarBookingScreen> createState() =>
      _CalendarBookingScreenState();
}

class _CalendarBookingScreenState extends ConsumerState<CalendarBookingScreen> {
  bool _loading = true;
  bool _saving = false;
  Object? _error;
  bool _enabled = false;
  int _minutes = 30;
  String _start = '09:00';
  String _end = '18:00';

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  Future<void> _load() async {
    if (ref.read(demoModeProvider)) {
      if (!mounted) return;
      setState(() => _loading = false);
      return;
    }
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final _Compliance fields = await _readCompliance(ref);
      if (!mounted) return;
      setState(() {
        _enabled = fields.bookingEnabled;
        _minutes = fields.bookingMinutes;
        _start = fields.bookingStart;
        _end = fields.bookingEnd;
        _loading = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = e;
        _loading = false;
      });
    }
  }

  Future<void> _save() async {
    setState(() => _saving = true);
    try {
      await _writeBooking(
        ref,
        enabled: _enabled,
        minutes: _minutes,
        start: _start,
        end: _end,
      );
      if (!mounted) return;
      _snack(context, 'Calendar booking settings saved.');
    } on NoboFailure catch (e) {
      if (mounted) _snack(context, e.message);
    } catch (_) {
      if (mounted) _snack(context, 'Those settings could not be saved.');
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  String get _bookingUrl {
    final String id = ref.read(accountProvider).value?.id ?? '';
    return '$_origin/shared/$id/booking';
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Scaffold(
      backgroundColor: c.canvas,
      appBar: _appBar(context, 'Calendar & Booking'),
      body: RefreshIndicator(
        onRefresh: _load,
        color: c.primary,
        backgroundColor: c.surface,
        child: _body(c),
      ),
    );
  }

  Widget _body(NoboColors c) {
    if (ref.watch(demoModeProvider)) {
      return ListView(
        padding: _pagePadding,
        children: <Widget>[_demoState('your booking page')],
      );
    }
    if (_loading) {
      return ListView(
        padding: _pagePadding,
        children: const <Widget>[
          SizedBox(height: NoboSpace.lg),
          NoboSkeleton(height: 74, radius: NoboRadius.md),
          SizedBox(height: NoboSpace.sm),
          NoboSkeleton(height: 60, radius: NoboRadius.md),
          SizedBox(height: NoboSpace.sm),
          NoboSkeleton(height: 110, radius: NoboRadius.md),
        ],
      );
    }
    if (_error != null) {
      return ListView(
        padding: _pagePadding,
        children: <Widget>[
          _bounded(
            NoboErrorState(error: _error!, onRetry: () => unawaited(_load())),
          ),
        ],
      );
    }

    return ListView(
      physics: const AlwaysScrollableScrollPhysics(),
      padding: _pagePadding,
      children: <Widget>[
        const _GroupLabel('Public booking page'),
        NoboCard(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Row(
                children: <Widget>[
                  Expanded(
                    child: Text(
                      'Your public booking link',
                      style: NoboType.subtitle.copyWith(color: c.ink),
                    ),
                  ),
                  const NoboPill(
                    label: 'Live',
                    dense: true,
                    tone: NoboPillTone.positive,
                  ),
                ],
              ),
              const SizedBox(height: 3),
              SelectableText(
                _bookingUrl,
                style: NoboType.caption.copyWith(
                  color: c.inkSecondary,
                  fontFeatures: const <FontFeature>[
                    FontFeature.tabularFigures(),
                  ],
                ),
              ),
              const SizedBox(height: NoboSpace.md),
              Row(
                children: <Widget>[
                  Expanded(
                    child: NoboButton(
                      label: 'Copy link',
                      icon: Icons.copy_rounded,
                      size: NoboButtonSize.small,
                      variant: NoboButtonVariant.outline,
                      onPressed: () => unawaited(
                        _copy(
                          context,
                          _bookingUrl,
                          'Booking link copied.',
                        ),
                      ),
                    ),
                  ),
                  const SizedBox(width: NoboSpace.sm),
                  Expanded(
                    child: NoboButton(
                      label: 'Open page',
                      icon: Icons.open_in_new_rounded,
                      size: NoboButtonSize.small,
                      onPressed: () => unawaited(_openUrl(context, _bookingUrl)),
                    ),
                  ),
                ],
              ),
            ],
          ),
        ),
        const _GroupLabel('Slots'),
        NoboCard(
          padding: EdgeInsets.zero,
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: NoboSpace.base),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                _SwitchRow(
                  title: 'Enable slots booking',
                  detail:
                      'Let the voice and WhatsApp agents book meetings with '
                      'leads.',
                  value: _enabled,
                  onChanged: (bool value) => setState(() => _enabled = value),
                ),
                Divider(height: 1, color: c.hairline),
                const SizedBox(height: NoboSpace.md),
                const _FieldLabel('Meeting call duration'),
                NoboSegmented<String>(
                  selected: '$_minutes',
                  onChanged: (String value) =>
                      setState(() => _minutes = int.tryParse(value) ?? 30),
                  segments: _durations,
                ),
                const SizedBox(height: NoboSpace.lg),
                Row(
                  children: <Widget>[
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: <Widget>[
                          const _FieldLabel('Start'),
                          _ClockField(
                            value: _start,
                            onTap: () async {
                              final String? picked = await _pickClock(
                                context: context,
                                title: 'Day starts',
                                current: _start,
                              );
                              if (picked != null && mounted) {
                                setState(() => _start = picked);
                              }
                            },
                          ),
                        ],
                      ),
                    ),
                    const SizedBox(width: NoboSpace.md),
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: <Widget>[
                          const _FieldLabel('End'),
                          _ClockField(
                            value: _end,
                            onTap: () async {
                              final String? picked = await _pickClock(
                                context: context,
                                title: 'Day ends',
                                current: _end,
                              );
                              if (picked != null && mounted) {
                                setState(() => _end = picked);
                              }
                            },
                          ),
                        ],
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: NoboSpace.sm),
                Text(
                  'Bookings are offered only inside this window, in your '
                  'timezone. A slot the AI cannot fit is never offered.',
                  style: NoboType.caption.copyWith(
                    color: c.inkTertiary,
                    fontSize: 10,
                    height: 1.45,
                  ),
                ),
                const SizedBox(height: NoboSpace.base),
              ],
            ),
          ),
        ),
        const SizedBox(height: NoboSpace.base),
        NoboButton(
          label: 'Save calendar settings',
          icon: Icons.check_rounded,
          expand: true,
          loading: _saving,
          onPressed: _saving ? null : () => unawaited(_save()),
        ),
        const SizedBox(height: NoboSpace.md),
        Text(
          'Google Calendar sync is switched off on the web dashboard too, '
          'pending Google verification, so double-booking protection is not '
          'offered yet on either platform.',
          style: NoboType.caption.copyWith(
            color: c.inkTertiary,
            fontSize: 10,
            height: 1.45,
          ),
        ),
      ],
    );
  }
}

/// A tappable `HH:mm` field.
class _ClockField extends StatelessWidget {
  const _ClockField({required this.value, required this.onTap});

  final String value;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return NoboCard(
      color: c.surfaceSunken,
      border: false,
      radius: NoboRadius.md,
      padding: const EdgeInsets.symmetric(
        horizontal: NoboSpace.md,
        vertical: NoboSpace.md,
      ),
      onTap: onTap,
      child: Row(
        children: <Widget>[
          Expanded(
            child: Text(
              value,
              style: NoboType.numeric(NoboType.body).copyWith(color: c.ink),
            ),
          ),
          Icon(Icons.schedule_rounded, size: 15, color: c.inkTertiary),
        ],
      ),
    );
  }
}

// ===========================================================================
// Flagged Questions
// ===========================================================================

/// One row of `/api/questions/list`.
typedef _FlaggedQuestion = ({
  String id,
  String question,
  String channel,
  DateTime? createdAt,
  String? language,
  String? translation,
  String? leadName,
  String? leadPhone,
  String? leadEmail,
  String? product,
  String? recordingUrl,
});

/// FLAGGED QUESTIONS — what the AI could not answer, and the two ways to close
/// one: dismiss it, or write the answer so it is never asked again.
///
/// `activeSection === 'flagged'`: each card carries the channel, the question,
/// the prospect it came from, the product they were asking about, the call
/// recording if there was one, and the language it was asked in. Answering
/// appends `Q: … / A: …` to the AI context and triggers a callback.
///
/// NOT PORTED: the automatic `POST /api/questions/enrich` the web page fires for
/// every question missing a language. It writes as a side effect of opening a
/// page, and firing one request per unanswered question from a phone is not the
/// same behaviour — the language and translation are shown when the list already
/// carries them.
class FlaggedQuestionsScreen extends ConsumerStatefulWidget {
  const FlaggedQuestionsScreen({super.key});

  @override
  ConsumerState<FlaggedQuestionsScreen> createState() =>
      _FlaggedQuestionsScreenState();
}

class _FlaggedQuestionsScreenState
    extends ConsumerState<FlaggedQuestionsScreen> {
  bool _loading = true;
  bool _busy = false;
  Object? _error;
  List<_FlaggedQuestion> _questions = const <_FlaggedQuestion>[];

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  Future<void> _load() async {
    if (ref.read(demoModeProvider)) {
      if (!mounted) return;
      setState(() => _loading = false);
      return;
    }
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final Map<String, dynamic> res = await ref
          .read(noboHttpProvider)
          .getJson('/api/questions/list');
      if (!mounted) return;
      setState(() {
        _questions = jListMaps(res['flaggedQuestions']).map((
          Map<String, dynamic> q,
        ) {
          final Map<String, dynamic> lead = _firstMap(q['leads']);
          final Map<String, dynamic> property = _firstMap(lead['properties']);
          return (
            id: jStrOr(q['id']),
            question: jStrOr(q['question'], 'Untitled question'),
            channel: jStrOr(q['channel'], 'voice').toLowerCase(),
            createdAt: jDate(q['created_at']),
            language: jStr(q['language']),
            translation: jStr(q['translation']),
            leadName: jStr(lead['name']),
            leadPhone: jStr(lead['phone']),
            leadEmail: jStr(lead['email']),
            product: jStr(property['title']),
            recordingUrl: jStr(lead['voice_recording_url']),
          );
        }).toList(growable: false);
        _loading = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = e;
        _loading = false;
      });
    }
  }

  Future<void> _resolve(
    _FlaggedQuestion question, {
    String? answer,
  }) async {
    setState(() => _busy = true);
    try {
      await ref
          .read(noboHttpProvider)
          .postJson('/api/questions/resolve', <String, dynamic>{
            'questionId': question.id,
            if (answer != null) 'answer': answer,
          });
      if (!mounted) return;
      _snack(
        context,
        answer == null
            ? 'Question dismissed.'
            : 'Answer saved to the AI context and a callback was queued.',
      );
      await _load();
    } on NoboFailure catch (e) {
      if (mounted) _snack(context, e.message);
    } catch (_) {
      if (mounted) {
        _snack(
          context,
          answer == null
              ? 'That question could not be dismissed.'
              : 'The answer could not be saved.',
        );
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _answer(_FlaggedQuestion question) async {
    final String? answer = await showNoboSheet<String>(
      context: context,
      builder: (BuildContext sheetContext) =>
          _AnswerSheet(question: question.question),
    );
    if (answer == null || !mounted) return;
    await _resolve(question, answer: answer);
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Scaffold(
      backgroundColor: c.canvas,
      appBar: _appBar(context, 'Flagged Questions'),
      body: RefreshIndicator(
        onRefresh: _load,
        color: c.primary,
        backgroundColor: c.surface,
        child: _body(c),
      ),
    );
  }

  Widget _body(NoboColors c) {
    if (ref.watch(demoModeProvider)) {
      return ListView(
        padding: _pagePadding,
        children: <Widget>[_demoState('the questions your AI flagged')],
      );
    }
    if (_loading) {
      return ListView(
        padding: _pagePadding,
        children: const <Widget>[
          SizedBox(height: NoboSpace.lg),
          NoboSkeleton(height: 96, radius: NoboRadius.md),
          SizedBox(height: NoboSpace.sm),
          NoboSkeleton(height: 96, radius: NoboRadius.md),
        ],
      );
    }
    if (_error != null) {
      return ListView(
        padding: _pagePadding,
        children: <Widget>[
          _bounded(
            NoboErrorState(error: _error!, onRetry: () => unawaited(_load())),
          ),
        ],
      );
    }
    if (_questions.isEmpty) {
      return ListView(
        padding: _pagePadding,
        children: <Widget>[
          NoboEmptyState(
            icon: Icons.check_circle_outline_rounded,
            title: 'All questions resolved',
            message:
                'Your AI has been answering everything successfully. When it '
                'meets something it cannot answer, the question lands here with '
                'the prospect it came from.',
            actionLabel: 'Check again',
            onAction: () => unawaited(_load()),
          ),
        ],
      );
    }

    return ListView(
      physics: const AlwaysScrollableScrollPhysics(),
      padding: _pagePadding,
      children: <Widget>[
        Padding(
          padding: const EdgeInsets.only(
            top: NoboSpace.sm,
            bottom: NoboSpace.sm,
          ),
          child: Text(
            '${_questions.length} question'
            '${_questions.length == 1 ? '' : 's'} the AI could not answer. '
            'Answering one appends it to your Business Info, so it is never '
            'asked twice.',
            style: NoboType.caption.copyWith(
              color: c.inkSecondary,
              height: 1.45,
            ),
          ),
        ),
        for (final _FlaggedQuestion question in _questions)
          Padding(
            padding: const EdgeInsets.only(bottom: NoboSpace.sm),
            child: _questionCard(c, question),
          ),
      ],
    );
  }

  Widget _questionCard(NoboColors c, _FlaggedQuestion question) {
    final bool whatsapp = question.channel == 'whatsapp';
    final bool translated =
        question.translation != null && question.translation != question.question;
    final DateTime? when = question.createdAt;

    return NoboCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Icon(
                whatsapp
                    ? Icons.chat_bubble_outline_rounded
                    : Icons.phone_in_talk_outlined,
                size: 12,
                color: whatsapp ? c.positive : c.accent,
              ),
              const SizedBox(width: 4),
              Expanded(
                child: Text(
                  '${whatsapp ? 'WhatsApp' : 'Voice call'}'
                  '${when == null ? '' : ' · ${_shortDate(when)}'}',
                  style: NoboType.micro.copyWith(color: c.inkTertiary),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
              ),
              InkWell(
                onTap: _busy ? null : () => unawaited(_resolve(question)),
                borderRadius: NoboRadius.rPill,
                child: Padding(
                  padding: const EdgeInsets.symmetric(
                    horizontal: 8,
                    vertical: 3,
                  ),
                  child: Text(
                    'Dismiss',
                    style: NoboType.label.copyWith(color: c.inkSecondary),
                  ),
                ),
              ),
            ],
          ),
          const SizedBox(height: 3),
          Text(
            '“${question.question}”',
            style: NoboType.subtitle.copyWith(color: c.ink, height: 1.35),
          ),
          if (question.leadName != null ||
              question.leadPhone != null ||
              question.product != null) ...<Widget>[
            const SizedBox(height: NoboSpace.sm),
            Container(
              width: double.infinity,
              padding: const EdgeInsets.symmetric(
                horizontal: NoboSpace.md,
                vertical: NoboSpace.sm,
              ),
              decoration: BoxDecoration(
                color: c.surfaceSunken,
                borderRadius: NoboRadius.rSm,
              ),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Text(
                    <String>[
                      'Prospect: ${question.leadName ?? 'Unknown'}',
                      if (question.leadPhone != null) question.leadPhone!,
                      if (question.leadEmail != null) question.leadEmail!,
                    ].join(' · '),
                    style: NoboType.caption.copyWith(
                      color: c.inkSecondary,
                      height: 1.4,
                    ),
                  ),
                  if (question.product != null)
                    Text(
                      'Interested in: ${question.product}',
                      style: NoboType.caption.copyWith(
                        color: c.accent,
                        height: 1.4,
                      ),
                    ),
                ],
              ),
            ),
          ],
          if (translated) ...<Widget>[
            const SizedBox(height: NoboSpace.xs),
            Text(
              'Translated: “${question.translation}”',
              style: NoboType.caption.copyWith(
                color: c.inkTertiary,
                height: 1.4,
              ),
            ),
          ],
          const SizedBox(height: NoboSpace.sm),
          // Wrap rather than Row: a detected language plus four actions is
          // already tight on a 320pt phone, and Dynamic Type must be allowed to
          // push it onto a second line instead of overflowing.
          Wrap(
            spacing: 6,
            runSpacing: 4,
            crossAxisAlignment: WrapCrossAlignment.center,
            children: <Widget>[
              if (question.language != null)
                NoboPill(
                  label: question.language!,
                  dense: true,
                  tone: NoboPillTone.neutral,
                ),
              if (question.recordingUrl != null)
                const NoboPill(
                  label: 'Recording',
                  dense: true,
                  icon: Icons.mic_none_rounded,
                  tone: NoboPillTone.accent,
                ),
              if (question.recordingUrl != null)
                _RowAction(
                  icon: Icons.play_arrow_rounded,
                  label: 'Listen',
                  onTap: () =>
                      unawaited(_openUrl(context, question.recordingUrl!)),
                ),
              _RowAction(
                icon: Icons.auto_awesome_outlined,
                label: 'Answer',
                onTap: _busy ? () {} : () => unawaited(_answer(question)),
              ),
            ],
          ),
        ],
      ),
    );
  }
}

String _shortDate(DateTime when) {
  const List<String> months = <String>[
    'Jan',
    'Feb',
    'Mar',
    'Apr',
    'May',
    'Jun',
    'Jul',
    'Aug',
    'Sep',
    'Oct',
    'Nov',
    'Dec',
  ];
  return '${when.day} ${months[when.month - 1]}';
}

/// "Write your answer" — the web page's `prompt()`, as a sheet.
class _AnswerSheet extends StatefulWidget {
  const _AnswerSheet({required this.question});

  final String question;

  @override
  State<_AnswerSheet> createState() => _AnswerSheetState();
}

class _AnswerSheetState extends State<_AnswerSheet> {
  final TextEditingController _controller = TextEditingController();

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return SafeArea(
      top: false,
      child: Padding(
        padding: EdgeInsets.only(bottom: MediaQuery.viewInsetsOf(context).bottom),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            NoboSheetHeader(
              title: 'Save an answer',
              subtitle: widget.question,
              onClose: () => Navigator.of(context).pop(),
            ),
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: NoboSpace.gutter),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Text(
                    'The answer is appended to your Business Info (the AI '
                    'context) as "Q: … / A: …", and a callback to the prospect '
                    'is triggered immediately.',
                    style: NoboType.caption.copyWith(
                      color: c.inkSecondary,
                      height: 1.45,
                    ),
                  ),
                  const SizedBox(height: NoboSpace.md),
                  NoboTextField(
                    controller: _controller,
                    hint: 'The correct answer, in the words you would use',
                    maxLines: 4,
                    autofocus: true,
                    textCapitalization: TextCapitalization.sentences,
                  ),
                  const SizedBox(height: NoboSpace.base),
                  NoboButton(
                    label: 'Save answer & call back',
                    icon: Icons.auto_awesome_outlined,
                    expand: true,
                    onPressed: () {
                      final String answer = _controller.text.trim();
                      if (answer.isEmpty) {
                        _snack(context, 'Write the answer first.');
                        return;
                      }
                      Navigator.of(context).pop(answer);
                    },
                  ),
                  const SizedBox(height: NoboSpace.base),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}

// ===========================================================================
// Terms & Privacy Compliance
// ===========================================================================

/// TERMS & PRIVACY COMPLIANCE — the one legal switch the account owes.
///
/// `activeSection === 'legal'`: the compliance paragraph (Meta, Twilio and
/// ElevenLabs are the third parties; ad spend is billed by Meta directly; calls
/// are subject to telecom rules), the two policy links, and "I accept the
/// agreements", which writes `profiles.accepted_terms` through
/// `POST /api/profile/update` exactly as the web page does.
class LegalComplianceScreen extends ConsumerStatefulWidget {
  const LegalComplianceScreen({super.key});

  @override
  ConsumerState<LegalComplianceScreen> createState() =>
      _LegalComplianceScreenState();
}

class _LegalComplianceScreenState extends ConsumerState<LegalComplianceScreen> {
  static const String _termsUrl = 'https://nobogent.com/terms-and-conditions';
  static const String _privacyUrl = 'https://nobogent.com/privacy-policy';

  bool _loading = true;
  bool _saving = false;
  Object? _error;
  bool _accepted = false;

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  Future<void> _load() async {
    if (ref.read(demoModeProvider)) {
      if (!mounted) return;
      setState(() => _loading = false);
      return;
    }
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final _Compliance fields = await _readCompliance(ref);
      if (!mounted) return;
      setState(() {
        _accepted = fields.acceptedTerms;
        _loading = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = e;
        _loading = false;
      });
    }
  }

  Future<void> _setAccepted(bool value) async {
    final bool previous = _accepted;
    setState(() {
      _accepted = value;
      _saving = true;
    });
    try {
      final String? uid = ref.read(accountProvider).value?.id;
      if (uid == null || uid.isEmpty) {
        throw const NoboFailure(
          NoboFailureKind.unauthorized,
          'Sign in to change this.',
        );
      }
      await ref
          .read(noboHttpProvider)
          .postJson('/api/profile/update', <String, dynamic>{
            'targetUserId': uid,
            'updates': <String, dynamic>{'accepted_terms': value},
          });
      if (!mounted) return;
      _snack(
        context,
        value ? 'Agreements accepted.' : 'Agreement acceptance withdrawn.',
      );
    } catch (e) {
      if (!mounted) return;
      setState(() => _accepted = previous);
      _snack(context, _message(e));
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Scaffold(
      backgroundColor: c.canvas,
      appBar: _appBar(context, 'Terms & Privacy Compliance'),
      body: RefreshIndicator(
        onRefresh: _load,
        color: c.primary,
        backgroundColor: c.surface,
        child: _body(c),
      ),
    );
  }

  Widget _body(NoboColors c) {
    if (ref.watch(demoModeProvider)) {
      return ListView(
        padding: _pagePadding,
        children: <Widget>[_demoState('your compliance record')],
      );
    }
    if (_loading) {
      return ListView(
        padding: _pagePadding,
        children: const <Widget>[
          SizedBox(height: NoboSpace.lg),
          NoboSkeleton(height: 130, radius: NoboRadius.md),
          SizedBox(height: NoboSpace.sm),
          NoboSkeleton(height: 66, radius: NoboRadius.md),
        ],
      );
    }
    if (_error != null) {
      return ListView(
        padding: _pagePadding,
        children: <Widget>[
          _bounded(
            NoboErrorState(error: _error!, onRetry: () => unawaited(_load())),
          ),
        ],
      );
    }

    return ListView(
      physics: const AlwaysScrollableScrollPhysics(),
      padding: _pagePadding,
      children: <Widget>[
        const _GroupLabel('Compliance & privacy consent'),
        NoboCard(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Text(
                'By accepting these terms you acknowledge and agree that '
                'Nobogent AI relies on third-party services (Meta, Twilio and '
                'ElevenLabs). Any ad campaign spend is billed to you directly '
                'by Meta Platforms, and virtual phone number calls are subject '
                'to standard telecom compliance guidelines. Please review the '
                'full policies for details.',
                style: NoboType.body.copyWith(
                  color: c.inkSecondary,
                  height: 1.5,
                ),
              ),
              const SizedBox(height: NoboSpace.md),
              Wrap(
                spacing: 12,
                runSpacing: 4,
                children: <Widget>[
                  _PolicyLink(
                    label: 'Terms & conditions',
                    onTap: () => unawaited(_openUrl(context, _termsUrl)),
                  ),
                  _PolicyLink(
                    label: 'Privacy policy',
                    onTap: () => unawaited(_openUrl(context, _privacyUrl)),
                  ),
                ],
              ),
            ],
          ),
        ),
        const _GroupLabel('Your agreement'),
        NoboCard(
          padding: EdgeInsets.zero,
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: NoboSpace.base),
            child: Column(
              children: <Widget>[
                _SwitchRow(
                  title: 'I accept the agreements',
                  detail:
                      'I accept the Terms & Conditions and Privacy Policy for '
                      'using Nobogent AI.',
                  value: _accepted,
                  onChanged: (bool value) => unawaited(_setAccepted(value)),
                ),
                Divider(height: 1, color: c.hairline),
                Padding(
                  padding: const EdgeInsets.symmetric(vertical: NoboSpace.md),
                  child: Row(
                    children: <Widget>[
                      Icon(
                        _accepted
                            ? Icons.verified_rounded
                            : Icons.info_outline_rounded,
                        size: 14,
                        color: _accepted ? c.positive : c.caution,
                      ),
                      const SizedBox(width: NoboSpace.sm),
                      Expanded(
                        child: Text(
                          _accepted
                              ? 'Recorded against this account. It is what the '
                                    'forms, messages and calls rely on.'
                              : 'Not accepted yet. Some flows ask for this '
                                    'before they will run.',
                          style: NoboType.caption.copyWith(
                            color: _accepted ? c.positive : c.caution,
                            height: 1.45,
                          ),
                        ),
                      ),
                      if (_saving)
                        const SizedBox(
                          width: 40,
                          child: NoboProgressBar(value: 0.4, height: 3),
                        ),
                    ],
                  ),
                ),
              ],
            ),
          ),
        ),
        const SizedBox(height: NoboSpace.base),
        Text(
          'Acceptance is stored on your profile, so it follows the account '
          'rather than the device — the web dashboard shows the same state.',
          style: NoboType.caption.copyWith(
            color: c.inkTertiary,
            fontSize: 10,
            height: 1.45,
          ),
        ),
      ],
    );
  }
}

class _PolicyLink extends StatelessWidget {
  const _PolicyLink({required this.label, required this.onTap});

  final String label;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return InkWell(
      onTap: onTap,
      borderRadius: NoboRadius.rXs,
      child: Padding(
        padding: const EdgeInsets.symmetric(vertical: 3),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            Text(label, style: NoboType.label.copyWith(color: c.primary)),
            const SizedBox(width: 3),
            Icon(Icons.open_in_new_rounded, size: 11, color: c.primary),
          ],
        ),
      ),
    );
  }
}
