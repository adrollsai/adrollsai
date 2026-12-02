import 'dart:async';
import 'dart:convert';
import 'dart:math';

import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:url_launcher/url_launcher.dart';

import '../../core/design/nobo_colors.dart';
import '../../core/design/nobo_metrics.dart';
import '../../core/design/nobo_type.dart';
import '../../core/platform/nobo_platform.dart';
import '../../core/providers.dart';
import '../../core/ui/adaptive.dart';
import '../../core/ui/controls.dart';
import '../../core/ui/feedback.dart';
import '../../core/ui/media.dart';
import '../../core/ui/surfaces.dart';
import '../../core/utils/format.dart';
import '../../data/models/lead.dart';
import '../../data/repositories/auth_repository.dart';
import '../../data/repositories/workspace_repository.dart';
import '../../data/workspace_source.dart';

/// The four lead modals the web CRM opens from a lead card, as phone sheets.
///
/// Same information, same order, same wording as the web components — the fields
/// and their validation are ported, the wide two-column desktop form is not.
///
/// Where each one reads and writes:
///
/// * **Update follow-up** → `POST /api/crm/followup` (the web form's own route:
///   it writes the counters, the next-action fields, the reminder and the
///   history row in one save).
/// * **Call feedback** → `POST /api/crm/lead-action` with an `outcome`, the same
///   route the web modal and [WorkspaceRepository.logLeadActivity] use.
/// * **Lead history** → the `lead_history` table, newest first, exactly the read
///   the web modal performs — plus `profiles` for actor names and the `leads`
///   row for the foundational "Lead created" card.
/// * **Ad preview** → `GET /api/meta-ads/video-source` when the lead carries no
///   media of its own, otherwise only what the lead row already has.

// ---------------------------------------------------------------------------
// Vocabulary copied from the web modals — not invented here.
// ---------------------------------------------------------------------------

const List<String> _stages = <String>[
  'New Lead',
  'Contacted',
  'Requirement Taken',
  'Visit Planned',
  'Visit Done',
  'Revisit Done',
  'Meeting Planned',
  'Meeting Done',
  'Never Picked',
  'Negotiation',
  'Deal/Token',
  'Dealer',
  'Plan Postponed',
  'Already Purchased',
  'Lost/NI',
  'Different Requirement',
  'Appointment Booked',
];

const List<String> _followupTypes = <String>[
  'Call',
  'Visit',
  'Revisit',
  'Closing Meeting',
  'Home Meeting',
  'WhatsApp',
  'Email',
];

const List<String> _nextActionTypes = <String>[
  'Call',
  'Visit',
  'Revisit',
  'Closing Meeting',
  'Home Meeting',
];

const List<String> _budgets = <String>[
  'Under 50 Lakhs',
  '50 Lakhs - 1 Crore',
  '1 Crore - 2 Crore',
  '2 Crore - 5 Crore',
  '5 Crore+',
];

/// Stage names that mean "this lead is done", per the web's
/// `isNotInterestedOrLostStage`. Plan Postponed is deliberately *not* one of
/// them: a postponed lead still gets a future follow-up.
bool _isClosedStage(String? stage) {
  final String norm = (stage ?? '').toLowerCase().trim();
  if (norm.isEmpty) return false;
  if (norm.contains('postponed')) return false;
  if (norm == 'dealer' || norm == 'lost/ni' || norm == 'lost') return true;
  if (norm == 'already purchased' || norm == 'different requirement') return true;
  if (norm == 'unqualified') return true;
  return norm.contains('not interested') ||
      norm.contains('lost') ||
      norm.contains('junk') ||
      norm.contains('dealer') ||
      norm.contains('purchased') ||
      norm.contains('fake') ||
      norm.contains('wrong') ||
      norm.contains('unresponsive');
}

bool _isPostponedStage(String? stage) =>
    (stage ?? '').toLowerCase().contains('postponed');

/// Which stages the web form treats as "fresh" (unattempted). Opening the
/// follow-up form on a fresh lead defaults the stage to Contacted, because
/// logging a conversation is itself the contact.
bool _isFreshStage(String? stage) {
  final String norm = (stage ?? '').toLowerCase().trim();
  if (norm.isEmpty) return true;
  return norm == 'new' ||
      norm == 'new lead' ||
      norm == 'new_lead' ||
      norm == 'fresh' ||
      norm == 'new inquiry' ||
      norm == 'uncontacted' ||
      norm == 'unprocessed';
}

/// The web form's `isNextActionRequired`: a next action is mandatory for an
/// active lead, and meaningless for a closed or postponed one, or once the agent
/// has said no follow-up is needed.
bool _needsNextAction({required String stage, required bool noFuture}) {
  if (noFuture) return false;
  if (_isClosedStage(stage)) return false;
  if (_isPostponedStage(stage)) return false;
  return true;
}

/// "Sat, 06 Sep 2026 · 11:00 AM" — the web's `formatFriendlyDateWithDay`, built
/// from the app's own formatters.
String _friendlyDateTime(DateTime when) =>
    '${fullDate(when)} · ${clockTime(when)}';

DateTime _tomorrowAt11(DateTime from) {
  final DateTime t = DateTime(from.year, from.month, from.day + 1, 11);
  return t;
}

/// One save, one identity — the web form's `writeId`, minted per sheet, so a
/// retry of the same save cannot create a second follow-up.
String _newWriteId() =>
    'w-${DateTime.now().microsecondsSinceEpoch}-${Random().nextInt(0x7fffffff)}';

String? _text(Object? value) {
  if (value is String) {
    final String trimmed = value.trim();
    return trimmed.isEmpty ? null : trimmed;
  }
  return null;
}

Map<String, dynamic> _asMap(Object? value) {
  Object? current = value;
  for (int i = 0; i < 3 && current is String; i++) {
    try {
      current = jsonDecode(current);
    } catch (_) {
      return const <String, dynamic>{};
    }
  }
  return current is Map<String, dynamic> ? current : const <String, dynamic>{};
}

// ---------------------------------------------------------------------------
// Shared controls
// ---------------------------------------------------------------------------

/// Small tappable chip — the web form's quick-date shortcuts.
class _Chip extends StatelessWidget {
  const _Chip({
    required this.label,
    required this.onTap,
    this.icon,
    this.selected = false,
    this.tone,
  });

  final String label;
  final VoidCallback onTap;
  final IconData? icon;
  final bool selected;
  final Color? tone;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final Color base = tone ?? c.primary;
    return GestureDetector(
      onTap: onTap,
      behavior: HitTestBehavior.opaque,
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
        decoration: BoxDecoration(
          color: selected ? base.withValues(alpha: 0.12) : c.surfaceSunken,
          borderRadius: NoboRadius.rPill,
          border: Border.all(
            color: selected ? base.withValues(alpha: 0.42) : c.border,
          ),
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            if (icon != null) ...<Widget>[
              Icon(icon, size: 12, color: selected ? base : c.inkSecondary),
              const SizedBox(width: 4),
            ],
            Flexible(
              child: Text(
                label,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: NoboType.caption.copyWith(
                  color: selected ? base : c.inkSecondary,
                  fontSize: 11.5,
                  fontWeight: FontWeight.w600,
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// Section label, the way the web form labels its blocks.
class _FieldLabel extends StatelessWidget {
  const _FieldLabel({required this.label, this.optional = false});

  final String label;
  final bool optional;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Padding(
      padding: const EdgeInsets.only(bottom: NoboSpace.sm),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Flexible(
            child: Text(
              label.toUpperCase(),
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: NoboType.micro.copyWith(color: c.inkTertiary),
            ),
          ),
          if (optional) ...<Widget>[
            const SizedBox(width: 5),
            Text(
              'OPTIONAL',
              style: NoboType.micro.copyWith(color: c.borderStrong),
            ),
          ],
        ],
      ),
    );
  }
}

/// A select that expands in place.
///
/// A phone has no room for a form's native `<select>`, and a modal-inside-a-modal
/// loses the values above it, so the list opens underneath the field where the
/// answer is already visible.
class _OptionPicker extends StatefulWidget {
  const _OptionPicker({
    required this.label,
    required this.value,
    required this.options,
    required this.onChanged,
    this.placeholder = 'Not set',
    this.optional = false,
    this.tint,
  });

  final String label;
  final String? value;
  final List<({String value, String label})> options;
  final ValueChanged<String> onChanged;
  final String placeholder;
  final bool optional;
  final Color? tint;

  @override
  State<_OptionPicker> createState() => _OptionPickerState();
}

class _OptionPickerState extends State<_OptionPicker> {
  bool _open = false;

  String get _display {
    final String? value = widget.value;
    if (value == null || value.isEmpty) return widget.placeholder;
    for (final ({String value, String label}) option in widget.options) {
      if (option.value == value) return option.label;
    }
    return value;
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final Color valueColor = widget.tint ?? c.ink;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        _FieldLabel(label: widget.label, optional: widget.optional),
        GestureDetector(
          onTap: () => setState(() => _open = !_open),
          behavior: HitTestBehavior.opaque,
          child: Container(
            padding: const EdgeInsets.symmetric(
              horizontal: NoboSpace.md,
              vertical: 12,
            ),
            decoration: BoxDecoration(
              color: c.surfaceSunken,
              borderRadius: NoboRadius.rSm,
              border: Border.all(color: c.border),
            ),
            child: Row(
              children: <Widget>[
                Expanded(
                  child: Text(
                    _display,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: NoboType.label.copyWith(
                      color: widget.value == null || widget.value!.isEmpty
                          ? c.inkTertiary
                          : valueColor,
                      fontSize: 13,
                    ),
                  ),
                ),
                Icon(
                  _open
                      ? Icons.expand_less_rounded
                      : Icons.expand_more_rounded,
                  size: 18,
                  color: c.inkTertiary,
                ),
              ],
            ),
          ),
        ),
        if (_open) ...<Widget>[
          const SizedBox(height: 6),
          ConstrainedBox(
            constraints: const BoxConstraints(maxHeight: 226),
            child: DecoratedBox(
              decoration: BoxDecoration(
                color: c.surface,
                borderRadius: NoboRadius.rSm,
                border: Border.all(color: c.border),
              ),
              child: ListView.builder(
                shrinkWrap: true,
                padding: const EdgeInsets.symmetric(vertical: 4),
                itemCount: widget.options.length,
                itemBuilder: (BuildContext context, int index) {
                  final ({String value, String label}) option =
                      widget.options[index];
                  final bool selected = option.value == widget.value;
                  return GestureDetector(
                    onTap: () {
                      widget.onChanged(option.value);
                      setState(() => _open = false);
                    },
                    behavior: HitTestBehavior.opaque,
                    child: Padding(
                      padding: const EdgeInsets.symmetric(
                        horizontal: NoboSpace.md,
                        vertical: 11,
                      ),
                      child: Row(
                        children: <Widget>[
                          Expanded(
                            child: Text(
                              option.label,
                              style: NoboType.body.copyWith(
                                color: selected ? c.primary : c.ink,
                                fontWeight: selected
                                    ? FontWeight.w600
                                    : FontWeight.w400,
                                fontSize: 14,
                              ),
                            ),
                          ),
                          if (selected)
                            Icon(
                              Icons.check_rounded,
                              size: 16,
                              color: c.primary,
                            ),
                        ],
                      ),
                    ),
                  );
                },
              ),
            ),
          ),
        ],
      ],
    );
  }
}

/// A date-and-time field with the platform's own picker behind it.
class _DateField extends StatelessWidget {
  const _DateField({
    required this.label,
    required this.value,
    required this.onChanged,
    this.optional = false,
    this.emptyLabel = 'Not scheduled',
  });

  final String label;
  final DateTime? value;
  final ValueChanged<DateTime> onChanged;
  final bool optional;
  final String emptyLabel;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final DateTime? current = value;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        _FieldLabel(label: label, optional: optional),
        GestureDetector(
          onTap: () async {
            final DateTime seed =
                current ?? DateTime.now().add(const Duration(days: 1));
            final DateTime? picked = await _pickDateTime(context, seed);
            if (picked != null) onChanged(picked);
          },
          behavior: HitTestBehavior.opaque,
          child: Container(
            padding: const EdgeInsets.symmetric(
              horizontal: NoboSpace.md,
              vertical: 12,
            ),
            decoration: BoxDecoration(
              color: c.surfaceSunken,
              borderRadius: NoboRadius.rSm,
              border: Border.all(color: c.border),
            ),
            child: Row(
              children: <Widget>[
                Icon(
                  Icons.schedule_rounded,
                  size: 15,
                  color: current == null ? c.inkTertiary : c.primary,
                ),
                const SizedBox(width: NoboSpace.sm),
                Expanded(
                  child: Text(
                    current == null ? emptyLabel : _friendlyDateTime(current),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: NoboType.label.copyWith(
                      color: current == null ? c.inkTertiary : c.ink,
                      fontSize: 13,
                    ),
                  ),
                ),
                Icon(
                  Icons.edit_calendar_outlined,
                  size: 15,
                  color: c.inkTertiary,
                ),
              ],
            ),
          ),
        ),
      ],
    );
  }
}

/// Inset notice — the web form's DNP banner and its "no follow-up" warning.
class _Notice extends StatelessWidget {
  const _Notice({
    required this.text,
    required this.icon,
    required this.tone,
    required this.wash,
  });

  final String text;
  final IconData icon;
  final Color tone;
  final Color wash;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.all(NoboSpace.md),
      decoration: BoxDecoration(
        color: wash,
        borderRadius: NoboRadius.rSm,
        border: Border.all(color: tone.withValues(alpha: 0.24)),
      ),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Icon(icon, size: 15, color: tone),
          const SizedBox(width: NoboSpace.sm),
          Expanded(
            child: Text(
              text,
              style: NoboType.caption.copyWith(color: tone, height: 1.45),
            ),
          ),
        ],
      ),
    );
  }
}

/// The platform's own date+time picker: Material on Android, the wheel on iOS.
Future<DateTime?> _pickDateTime(BuildContext context, DateTime initial) async {
  final DateTime now = DateTime.now();
  final DateTime first = DateTime(now.year - 1);
  final DateTime last = now.add(const Duration(days: 730));
  final DateTime seed = initial.isBefore(first)
      ? now
      : (initial.isAfter(last) ? last : initial);

  if (!NoboPlatform.isIOS) {
    final DateTime? date = await showDatePicker(
      context: context,
      initialDate: seed,
      firstDate: first,
      lastDate: last,
    );
    if (date == null) return null;
    if (!context.mounted) return null;
    final TimeOfDay? time = await showTimePicker(
      context: context,
      initialTime: TimeOfDay.fromDateTime(seed),
    );
    if (time == null) return null;
    return DateTime(date.year, date.month, date.day, time.hour, time.minute);
  }

  DateTime selected = seed;
  final DateTime? picked = await showNoboSheet<DateTime>(
    context: context,
    builder: (BuildContext ctx) => SafeArea(
      top: false,
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          NoboSheetHeader(
            title: 'Date & time',
            onClose: () => Navigator.of(ctx).pop(),
          ),
          SizedBox(
            height: 232,
            child: CupertinoDatePicker(
              initialDateTime: seed,
              minimumDate: first,
              maximumDate: last,
              minuteInterval: 5,
              onDateTimeChanged: (DateTime value) => selected = value,
            ),
          ),
          Padding(
            padding: const EdgeInsets.fromLTRB(
              NoboSpace.gutter,
              NoboSpace.sm,
              NoboSpace.gutter,
              NoboSpace.lg,
            ),
            child: NoboButton(
              label: 'Use this time',
              expand: true,
              onPressed: () => Navigator.of(ctx).pop(selected),
            ),
          ),
        ],
      ),
    ),
  );
  return picked;
}

/// Opens an external link, swallowing the "no such app" case.
Future<void> _launchUrl(String? url) async {
  if (url == null || url.trim().isEmpty) return;
  final Uri? uri = Uri.tryParse(url.trim());
  if (uri == null) return;
  try {
    await launchUrl(uri, mode: LaunchMode.externalApplication);
  } catch (_) {
    // No browser or dialer on this device — nothing useful to say about it.
  }
}

// ---------------------------------------------------------------------------
// 1. Update follow-up
// ---------------------------------------------------------------------------

/// Set the next follow-up and the note for it — the web app's
/// `UpdateFollowupModal`.
///
/// Returns `true` when a follow-up was saved, so the caller can refresh its
/// list; `false` when the sheet was dismissed.
Future<bool> showUpdateFollowupSheet({
  required BuildContext context,
  required WidgetRef ref,
  required String leadId,
  String? leadName,
  DateTime? current,
}) async {
  final bool? saved = await showNoboSheet<bool>(
    context: context,
    builder: (BuildContext ctx) => _UpdateFollowupSheet(
      ref: ref,
      leadId: leadId,
      leadName: leadName,
      current: current,
    ),
  );
  return saved ?? false;
}

class _UpdateFollowupSheet extends StatefulWidget {
  const _UpdateFollowupSheet({
    required this.ref,
    required this.leadId,
    this.leadName,
    this.current,
  });

  final WidgetRef ref;
  final String leadId;
  final String? leadName;
  final DateTime? current;

  @override
  State<_UpdateFollowupSheet> createState() => _UpdateFollowupSheetState();
}

class _UpdateFollowupSheetState extends State<_UpdateFollowupSheet> {
  late final TextEditingController _remarks = TextEditingController();
  late final TextEditingController _nextRemarks = TextEditingController();
  late final String _writeId = _newWriteId();

  bool _dnp = false;
  String _followupType = 'Call';
  DateTime _followupAt = DateTime.now();
  String _stage = 'Contacted';
  String _clientStatus = 'Warm';
  String _projectId = '';
  String _budget = '';
  DateTime _nextAt = _tomorrowAt11(DateTime.now());
  String _nextType = 'Call';
  bool _remindMe = true;
  bool _noFuture = false;
  bool _busy = false;
  String? _error;
  List<ProjectSeed> _projects = const <ProjectSeed>[];

  @override
  void initState() {
    super.initState();
    final DateTime? existing = widget.current;
    if (existing != null) _nextAt = existing;
    unawaited(_loadLead());
  }

  @override
  void dispose() {
    _remarks.dispose();
    _nextRemarks.dispose();
    super.dispose();
  }

  /// Seeds the form from the lead, exactly as the web modal does on open: a
  /// fresh lead defaults to Contacted, an existing one keeps its stage, project
  /// and budget.
  Future<void> _loadLead() async {
    try {
      final NoboLead? lead = await widget.ref
          .read(workspaceRepositoryProvider)
          .lead(widget.leadId);
      if (!mounted) return;
      if (lead != null) {
        setState(() {
          _stage = _isFreshStage(lead.stage) ? 'Contacted' : lead.stage;
          _projectId = lead.projectId ?? '';
          _budget = lead.budget ?? '';
        });
      }
    } on NoboFailure catch (e) {
      debugPrint('update follow-up: lead seed failed: ${e.message}');
    }

    try {
      final List<ProjectSeed> projects =
          await widget.ref.read(projectsProvider.future);
      if (!mounted) return;
      setState(() => _projects = projects);
    } catch (_) {
      // Choosing a project is optional; an empty picker is still usable.
    }
  }

  void _setNext(DateTime value) {
    setState(() {
      _nextAt = value;
      _noFuture = false;
    });
  }

  Future<void> _submit() async {
    if (_busy) return;

    final bool closed = _isClosedStage(_stage);
    final bool postponed = _isPostponedStage(_stage);
    final bool hasNext = !_noFuture;

    // "Required" is satisfied by either a date or an explicit "No Followup
    // Needed" — the web form's `isNextActionRequired` states the same rule, and
    // the two used to contradict each other there, which left Save doing
    // nothing at all.
    //
    // A next action is a commitment, so a date already in the past is treated as
    // a typo: usually a month/day mix-up or a stale value carried over from the
    // lead's previous follow-up.
    if (hasNext && !closed && !postponed) {
      final DateTime now = DateTime.now();
      if (_nextAt.isBefore(now.subtract(const Duration(minutes: 5)))) {
        setState(() {
          _error =
              'The Next Action date is in the past. Pick a future date and '
              'time for the next follow-up.';
        });
        return;
      }
      if (_nextAt.isAfter(now.add(const Duration(days: 366)))) {
        setState(() {
          _error =
              'The Next Action date is more than a year away. Check the month '
              'and day.';
        });
        return;
      }
    }

    setState(() {
      _busy = true;
      _error = null;
    });

    try {
      await widget.ref
          .read(workspaceRepositoryProvider)
          .updateLeadFollowup(
            leadId: widget.leadId,
            stage: _effectiveStage,
            followupAt: _followupAt,
            isDnp: _dnp,
            followupType: _followupType,
            clientStatus: _dnp ? null : _clientStatus,
            propertyId: _dnp ? null : _projectId,
            budget: _dnp ? null : _budget,
            remarks: _remarks.text,
            nextRemarks: _nextRemarks.text,
            nextActionAt: hasNext ? _nextAt : null,
            nextActionType: hasNext ? _nextType : null,
            remindMe: hasNext && _remindMe,
            writeId: _writeId,
          );
      widget.ref.invalidate(leadsProvider);
      if (!mounted) return;
      Navigator.of(context).pop(true);
    } on NoboFailure catch (e) {
      if (!mounted) return;
      setState(() {
        _busy = false;
        _error = e.message;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _busy = false;
        _error =
            'The follow-up could not be saved. Check your connection and try '
            'again.';
      });
    }
  }

  /// The stage actually sent: the web form never saves a bare "New Lead" as the
  /// outcome of a conversation, it saves the fact that contact was made.
  String get _effectiveStage => _isFreshStage(_stage) ? 'Contacted' : _stage;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final bool closed = _isClosedStage(_stage);
    final bool postponed = _isPostponedStage(_stage);
    final bool required = _needsNextAction(stage: _stage, noFuture: _noFuture);

    final String actionBadge = _noFuture
        ? 'No follow-up'
        : postponed
        ? 'Recommended for Plan Postponed'
        : closed
        ? 'Optional for $_stage'
        : 'Required';

    return SafeArea(
      top: false,
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          NoboSheetHeader(
            title: 'Update Followup',
            subtitle: widget.leadName == null
                ? 'Log the call, set the next action'
                : 'Lead: ${widget.leadName}',
            onClose: () => Navigator.of(context).pop(false),
          ),
          Flexible(
            child: ListView(
              padding: EdgeInsets.fromLTRB(
                NoboSpace.gutter,
                0,
                NoboSpace.gutter,
                NoboSpace.xl + MediaQuery.viewInsetsOf(context).bottom,
              ),
              children: <Widget>[
                // DNP — the web form's first control, because "they did not
                // answer" is the most common outcome and needs one tap.
                NoboCard(
                  color: _dnp ? c.cautionWash : c.surfaceSunken,
                  onTap: () => setState(() => _dnp = !_dnp),
                  child: Row(
                    children: <Widget>[
                      Icon(
                        Icons.phone_missed_rounded,
                        size: 18,
                        color: _dnp ? c.caution : c.inkSecondary,
                      ),
                      const SizedBox(width: NoboSpace.md),
                      Expanded(
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: <Widget>[
                            Text(
                              'Call Not Picked (DNP)',
                              style: NoboType.bodyStrong.copyWith(color: c.ink),
                            ),
                            const SizedBox(height: 2),
                            Text(
                              _dnp
                                  ? 'Counted as a DNP. Schedule the next attempt below.'
                                  : 'Check if the lead did not answer the call.',
                              style: NoboType.caption.copyWith(
                                color: c.inkSecondary,
                              ),
                            ),
                          ],
                        ),
                      ),
                      Switch.adaptive(
                        value: _dnp,
                        onChanged: (bool value) =>
                            setState(() => _dnp = value),
                      ),
                    ],
                  ),
                ),
                const SizedBox(height: NoboSpace.base),

                if (_dnp)
                  _Notice(
                    text:
                        'Call marked as Did Not Pick (DNP). The lead stage is '
                        'not advanced; schedule the next attempt below.',
                    icon: Icons.info_outline_rounded,
                    tone: c.caution,
                    wash: c.cautionWash,
                  )
                else ...<Widget>[
                  _OptionPicker(
                    label: 'Followup Type',
                    value: _followupType,
                    options: _plainOptions(_followupTypes),
                    onChanged: (String value) =>
                        setState(() => _followupType = value),
                  ),
                  const SizedBox(height: NoboSpace.base),
                  _DateField(
                    label: 'Followup Date & Time',
                    value: _followupAt,
                    onChanged: (DateTime value) =>
                        setState(() => _followupAt = value),
                  ),
                  const SizedBox(height: NoboSpace.base),
                  _OptionPicker(
                    label: 'Lead Status / Stage',
                    value: _stage,
                    options: _plainOptions(_stages),
                    tint: c.primary,
                    onChanged: (String value) => setState(() => _stage = value),
                  ),
                  const SizedBox(height: NoboSpace.base),
                  _OptionPicker(
                    label: 'Primary Project',
                    value: _projectId,
                    optional: true,
                    placeholder: 'No project',
                    options: <({String value, String label})>[
                      (value: '', label: 'No project'),
                      for (final ProjectSeed project in _projects)
                        (value: project.id, label: project.title),
                    ],
                    onChanged: (String value) =>
                        setState(() => _projectId = value),
                  ),
                  const SizedBox(height: NoboSpace.base),
                  _OptionPicker(
                    label: 'Budget Range',
                    value: _budget,
                    optional: true,
                    placeholder: 'No budget set',
                    options: <({String value, String label})>[
                      (value: '', label: 'No budget set'),
                      ..._plainOptions(_budgets),
                    ],
                    onChanged: (String value) =>
                        setState(() => _budget = value),
                  ),
                  const SizedBox(height: NoboSpace.base),
                  const _FieldLabel(label: 'Client Rating Status'),
                  Row(
                    children: <Widget>[
                      for (final String status in const <String>[
                        'Hot',
                        'Warm',
                        'Cold',
                      ]) ...<Widget>[
                        Expanded(
                          child: _Chip(
                            label: status == 'Hot'
                                ? '🔥 Hot'
                                : status == 'Warm'
                                ? '⚡ Warm'
                                : '❄️ Cold',
                            selected: _clientStatus == status,
                            tone: status == 'Hot'
                                ? c.danger
                                : status == 'Warm'
                                ? c.caution
                                : c.primary,
                            onTap: () =>
                                setState(() => _clientStatus = status),
                          ),
                        ),
                        if (status != 'Cold') const SizedBox(width: 6),
                      ],
                    ],
                  ),
                ],

                const SizedBox(height: NoboSpace.base),
                NoboTextField(
                  controller: _remarks,
                  label: _dnp
                      ? 'DNP call note'
                      : 'Followup detail & key discussion points',
                  hint: _dnp
                      ? 'e.g. Call rang full, tried twice, or customer hung up'
                      : 'What was discussed, requirements, timeline…',
                  maxLines: _dnp ? 1 : 3,
                ),

                const SizedBox(height: NoboSpace.lg),
                Divider(height: 1, color: c.hairline),
                const SizedBox(height: NoboSpace.base),

                Row(
                  children: <Widget>[
                    Icon(
                      Icons.schedule_rounded,
                      size: 16,
                      color: c.primary,
                    ),
                    const SizedBox(width: 6),
                    Text(
                      'Next Action Schedule',
                      style: NoboType.subtitle.copyWith(
                        color: c.ink,
                        fontSize: 15,
                      ),
                    ),
                    const Spacer(),
                    NoboPill(
                      label: actionBadge,
                      dense: true,
                      tone: _noFuture
                          ? NoboPillTone.danger
                          : postponed
                          ? NoboPillTone.caution
                          : closed
                          ? NoboPillTone.neutral
                          : NoboPillTone.brand,
                    ),
                  ],
                ),
                const SizedBox(height: NoboSpace.md),

                if (_noFuture)
                  _Notice(
                    text:
                        'No follow-up will be scheduled. Saving clears this '
                        "lead's next action.",
                    icon: Icons.block_rounded,
                    tone: c.danger,
                    wash: c.dangerWash,
                  )
                else
                  _DateField(
                    label: 'Next Action Date & Time',
                    value: _nextAt,
                    optional: !required,
                    onChanged: _setNext,
                  ),

                if (!_noFuture) ...<Widget>[
                  const SizedBox(height: NoboSpace.sm),
                  Wrap(
                    spacing: 6,
                    runSpacing: 6,
                    children: <Widget>[
                      _Chip(
                        label: '+2 Hours',
                        onTap: () => _setNext(
                          DateTime.now().add(const Duration(hours: 2)),
                        ),
                      ),
                      _Chip(
                        label: '+6 Hours',
                        onTap: () => _setNext(
                          DateTime.now().add(const Duration(hours: 6)),
                        ),
                      ),
                      _Chip(
                        label: 'Tomorrow 11 AM',
                        onTap: () => _setNext(
                          _tomorrowAt11(DateTime.now()),
                        ),
                      ),
                      _Chip(
                        label: '+2 Days',
                        onTap: () => _setNext(
                          DateTime.now().add(const Duration(days: 2)),
                        ),
                      ),
                      _Chip(
                        label: '+1 Week',
                        onTap: () => _setNext(
                          DateTime.now().add(const Duration(days: 7)),
                        ),
                      ),
                      _Chip(
                        label: '+1 Month',
                        tone: c.caution,
                        onTap: () => _setNext(_addMonths(DateTime.now(), 1)),
                      ),
                      _Chip(
                        label: '+2 Months',
                        tone: c.caution,
                        onTap: () => _setNext(_addMonths(DateTime.now(), 2)),
                      ),
                      _Chip(
                        label: '+3 Months',
                        tone: c.caution,
                        onTap: () => _setNext(_addMonths(DateTime.now(), 3)),
                      ),
                    ],
                  ),
                ],
                const SizedBox(height: NoboSpace.sm),
                _Chip(
                  label: 'No Followup Needed',
                  icon: Icons.block_rounded,
                  tone: c.danger,
                  selected: _noFuture,
                  onTap: () => setState(() {
                    _noFuture = !_noFuture;
                    if (!_noFuture) _nextAt = _tomorrowAt11(DateTime.now());
                  }),
                ),

                if (!_noFuture) ...<Widget>[
                  const SizedBox(height: NoboSpace.base),
                  _OptionPicker(
                    label: 'Next Action',
                    value: _nextType,
                    options: _plainOptions(_nextActionTypes),
                    onChanged: (String value) =>
                        setState(() => _nextType = value),
                  ),
                  const SizedBox(height: NoboSpace.base),
                  NoboTextField(
                    controller: _nextRemarks,
                    label: 'Next action remarks',
                    hint: 'e.g. Try again in the afternoon / send brochure',
                  ),
                  const SizedBox(height: NoboSpace.md),
                  Row(
                    children: <Widget>[
                      Switch.adaptive(
                        value: _remindMe,
                        onChanged: (bool value) =>
                            setState(() => _remindMe = value),
                      ),
                      const SizedBox(width: NoboSpace.sm),
                      Expanded(
                        child: Text(
                          'Send an automated reminder before the next action',
                          style: NoboType.caption.copyWith(
                            color: c.inkSecondary,
                          ),
                        ),
                      ),
                    ],
                  ),
                ],

                if (_error != null) ...<Widget>[
                  const SizedBox(height: NoboSpace.base),
                  NoboInlineError(message: _error!),
                ],

                const SizedBox(height: NoboSpace.lg),
                NoboButton(
                  label: 'Save Followup',
                  icon: Icons.check_rounded,
                  expand: true,
                  loading: _busy,
                  onPressed: _submit,
                ),
                const SizedBox(height: NoboSpace.sm),
                NoboButton(
                  label: 'Cancel',
                  variant: NoboButtonVariant.ghost,
                  expand: true,
                  onPressed: _busy
                      ? null
                      : () => Navigator.of(context).pop(false),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }

  static DateTime _addMonths(DateTime from, int months) {
    final int zeroBased = from.month - 1 + months;
    final int year = from.year + zeroBased ~/ 12;
    final int month = zeroBased % 12 + 1;
    final int lastDay = DateTime(year, month + 1, 0).day;
    final int day = from.day > lastDay ? lastDay : from.day;
    return DateTime(year, month, day, 11);
  }
}

List<({String value, String label})> _plainOptions(List<String> values) =>
    <({String value, String label})>[
      for (final String value in values) (value: value, label: value),
    ];

// ---------------------------------------------------------------------------
// 2. Lead history
// ---------------------------------------------------------------------------

/// The lead's full activity timeline — the web app's `LeadHistoryModal`.
///
/// Reads `lead_history` (newest first) exactly as the web modal does, resolves
/// the actors through `profiles` and falls back to a synthetic "Lead created"
/// card when the audit table has no creation row, which is the case for every
/// lead imported from a previous CRM.
Future<void> showLeadHistorySheet({
  required BuildContext context,
  required String leadId,
  String? leadName,
}) async {
  await showNoboSheet<void>(
    context: context,
    expand: true,
    builder: (BuildContext ctx) =>
        _LeadHistorySheet(leadId: leadId, leadName: leadName),
  );
}

class _LeadHistorySheet extends ConsumerStatefulWidget {
  const _LeadHistorySheet({required this.leadId, this.leadName});

  final String leadId;
  final String? leadName;

  @override
  ConsumerState<_LeadHistorySheet> createState() => _LeadHistorySheetState();
}

class _LeadHistorySheetState extends ConsumerState<_LeadHistorySheet> {
  bool _loading = true;
  Object? _error;
  List<_HistoryEntry> _entries = const <_HistoryEntry>[];
  Map<String, String> _names = const <String, String>{};
  String _phone = 'No phone';
  String _stage = 'New Lead';
  String? _source;
  int _tab = 0; // 0 manual · 1 AI/automated · 2 all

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

    // Demo mode has no backend to read a timeline from, so the sheet shows its
    // empty state instead of an error the reviewer cannot act on.
    if (ref.read(demoModeProvider)) {
      setState(() => _loading = false);
      return;
    }

    try {
      final WorkspaceRepository repo = ref.read(workspaceRepositoryProvider);
      final List<Map<String, dynamic>> rows = await repo.leadHistory(
        leadId: widget.leadId,
      );

      // The lead row is only needed for the header and the foundational
      // "Lead created" card, so a refused read must not fail the timeline.
      NoboLead? lead;
      try {
        lead = await repo.lead(widget.leadId);
      } on NoboFailure catch (e) {
        debugPrint('lead history: lead seed unavailable: ${e.message}');
      }

      final List<_HistoryEntry> entries = <_HistoryEntry>[
        for (final Map<String, dynamic> row in rows) _HistoryEntry.fromRow(row),
      ];

      if (lead != null) {
        _phone = lead.phone ?? 'No phone';
        _stage = lead.stage;
        _source = lead.source;
        final bool hasCreation = entries.any(
          (_HistoryEntry e) =>
              e.actionType == 'LEAD_CREATED' ||
              e.actionType == 'LEAD_IMPORT' ||
              e.description.toLowerCase().contains('lead created'),
        );
        if (!hasCreation) {
          entries.add(_HistoryEntry.creation(lead));
        }
      }

      final Set<String> actorIds = <String>{
        for (final _HistoryEntry entry in entries)
          if (entry.userId != null) entry.userId!,
      };
      final Map<String, String> names = actorIds.isEmpty
          ? const <String, String>{}
          : await repo.profileNames(actorIds);

      if (!mounted) return;
      setState(() {
        _entries = entries;
        _names = names;
        _loading = false;
        _tab = entries.any((_HistoryEntry e) => !e.isAutomated) ? 0 : 1;
      });
    } on NoboFailure catch (e) {
      if (!mounted) return;
      setState(() {
        _loading = false;
        _error = e;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _loading = false;
        _error = e;
      });
    }
  }

  List<_HistoryEntry> get _manual => _entries
      .where((_HistoryEntry entry) => !entry.isAutomated)
      .toList(growable: false);

  List<_HistoryEntry> get _automated => _entries
      .where((_HistoryEntry entry) => entry.isAutomated)
      .toList(growable: false);

  List<_HistoryEntry> get _visible => switch (_tab) {
    0 => _manual,
    1 => _automated,
    _ => _entries,
  };

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final List<_HistoryEntry> visible = _visible;

    return SafeArea(
      top: false,
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          NoboSheetHeader(
            title: widget.leadName ?? 'Lead history',
            subtitle: '$_phone · Stage: $_stage',
            onClose: () => Navigator.of(context).pop(),
            trailing: NoboIconButton(
              icon: Icons.refresh_rounded,
              size: 36,
              tooltip: 'Reload timeline',
              onPressed: _loading ? null : () => unawaited(_load()),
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
                _Chip(
                  label: 'Manual ${_manual.length}',
                  icon: Icons.person_outline_rounded,
                  selected: _tab == 0,
                  onTap: () => setState(() => _tab = 0),
                ),
                const SizedBox(width: 6),
                _Chip(
                  label: 'AI · Automated ${_automated.length}',
                  icon: Icons.auto_awesome_outlined,
                  selected: _tab == 1,
                  tone: c.accent,
                  onTap: () => setState(() => _tab = 1),
                ),
                const SizedBox(width: 6),
                _Chip(
                  label: 'All ${_entries.length}',
                  icon: Icons.history_rounded,
                  selected: _tab == 2,
                  onTap: () => setState(() => _tab = 2),
                ),
              ],
            ),
          ),
          Divider(height: 1, color: c.hairline),
          Flexible(child: _body(context, visible)),
        ],
      ),
    );
  }

  Widget _body(BuildContext context, List<_HistoryEntry> visible) {
    final Object? error = _error;
    if (_loading) {
      return const SizedBox(height: 220, child: NoboLoading(label: 'Loading timeline records…'));
    }
    if (error != null) {
      return SizedBox(
        height: 240,
        child: NoboErrorState(error: error, onRetry: () => unawaited(_load())),
      );
    }
    if (visible.isEmpty) {
      final bool manualTab = _tab == 0;
      final bool otherHasItems = manualTab
          ? _automated.isNotEmpty
          : _manual.isNotEmpty;
      return NoboEmptyState(
        compact: true,
        icon: manualTab
            ? Icons.person_outline_rounded
            : Icons.auto_awesome_outlined,
        title: manualTab
            ? 'No Manual Followups Logged Yet'
            : 'No AI or Automated Followups',
        message: manualTab
            ? 'No calls, visits, meetings, or manual notes have been logged '
                  'by sales reps for this lead yet.'
            : 'No AI voice calls, automated retry attempts, or automated '
                  'WhatsApp broadcasts recorded for this lead.',
        actionLabel: otherHasItems
            ? (manualTab
                  ? 'View ${_automated.length} AI / automated'
                  : 'View ${_manual.length} manual')
            : null,
        onAction: otherHasItems
            ? () => setState(() => _tab = manualTab ? 1 : 0)
            : null,
      );
    }

    return ListView.separated(
      padding: const EdgeInsets.fromLTRB(
        NoboSpace.gutter,
        NoboSpace.md,
        NoboSpace.gutter,
        NoboSpace.xxl,
      ),
      itemCount: visible.length,
      separatorBuilder: (_, _) => const SizedBox(height: NoboSpace.md),
      itemBuilder: (BuildContext context, int index) => _HistoryTile(
        entry: visible[index],
        names: _names,
        leadSource: _source,
      ),
    );
  }
}

/// One `lead_history` row, plus the two synthetic rows the web timeline adds.
class _HistoryEntry {
  _HistoryEntry({
    required this.actionType,
    required this.description,
    required this.createdAt,
    this.actorName,
    this.userId,
  });

  final String actionType;
  final String description;
  final DateTime? createdAt;
  final String? actorName;
  final String? userId;

  factory _HistoryEntry.fromRow(Map<String, dynamic> row) {
    final Object? rawCreated = row['created_at'];
    return _HistoryEntry(
      actionType: _text(row['action_type']) ?? _text(row['title']) ?? '',
      description: _text(row['description']) ?? _text(row['details']) ?? '',
      createdAt: rawCreated is String
          ? DateTime.tryParse(rawCreated)?.toLocal()
          : null,
      actorName: _text(row['actor_name']) ?? _text(row['performed_by']),
      userId: _text(row['user_id']) ?? _text(row['actor_id']),
    );
  }

  /// The card every imported lead gets: the web timeline always shows where the
  /// enquiry came from, even when nothing was audited.
  factory _HistoryEntry.creation(NoboLead lead) {
    final List<String> lines = <String>[
      'Lead Created from ${lead.source ?? 'Facebook'}',
      'Lead Name: ${lead.name}',
      'Contact no: ${lead.phone ?? 'N/A'}',
      'Lead Source: ${lead.source ?? 'Facebook'}',
      'Stage: ${lead.stage}',
    ];
    return _HistoryEntry(
      actionType: 'LEAD_CREATED',
      description: lines.join('\n'),
      createdAt: lead.createdAt,
      actorName: 'System',
    );
  }

  /// The web's `isAiOrAutomatedItem`, kept in step with the tokens it tests.
  bool get isAutomated {
    final String desc = description.toLowerCase();
    final String type = actionType.toUpperCase();
    final String actor = (actorName ?? '').toLowerCase();

    if (type == 'AI_VOICE_CALL') return true;
    if (desc.contains('call_json:') ||
        desc.contains('ai voice call') ||
        desc.contains('nobogent ai')) {
      return true;
    }
    if (desc.contains('ai caller') || actor.contains('ai voice')) return true;
    if (desc.contains('automated retry') ||
        desc.contains('outbound call was unanswered') ||
        desc.contains('outbound call was busy')) {
      return true;
    }
    if (desc.contains('wa_json:') || desc.contains('wa_template:')) return true;
    if (desc.contains('whatsapp welcome') ||
        desc.contains('video welcome') ||
        desc.contains('instant whatsapp')) {
      return true;
    }
    if (actor.contains('automated system')) return true;
    if (type == 'LEAD_CREATED' ||
        type == 'LEAD_IMPORT' ||
        type == 'REOPENED' ||
        type == 'SYSTEM') {
      return true;
    }
    return desc.contains('facebook ad submission') ||
        desc.contains('reopened from facebook') ||
        desc.contains('lead created from');
  }

  /// The web's `resolveDisplayActionType`: the human name for the event.
  String get displayType {
    final String raw = actionType.trim();
    final String desc = description.toLowerCase();

    if (raw == 'STATUS_CHANGE') {
      return desc.contains('followup') ? 'FOLLOWUP' : 'STAGE UPDATE';
    }
    if (raw == 'REMARK') {
      if (desc.contains('call not picked') || desc.contains('dnp')) {
        return 'CALL NOT PICKED (DNP)';
      }
      if (desc.contains('followup')) return 'FOLLOWUP';
      if (desc.contains('whatsapp')) return 'WHATSAPP';
      if (desc.contains('call initiated')) return 'OUTBOUND CALL';
      return 'REMARK / FOLLOWUP';
    }
    if (raw == 'DNP' || raw == 'CALL_NOT_PICKED') return 'CALL NOT PICKED (DNP)';
    if (raw == 'TRANSFER') return 'LEAD TRANSFERRED';
    if (raw == 'CALL' || raw == 'CALL_FEEDBACK') return 'CALL LOG';
    if (raw == 'AI_VOICE_CALL' || desc.contains('call_json:')) {
      return 'AI VOICE CALL';
    }
    if (raw == 'LEAD_CREATED') return 'LEAD CREATED';
    if (raw == 'SITE_VISIT') return 'SITE VISIT';
    if (raw == 'MEETING') return 'MEETING';
    if (raw == 'FOLLOWUP') return 'FOLLOWUP';
    if (raw == 'PRIOR_FOLLOWUPS_SUMMARY') return 'PREVIOUS CRM FOLLOWUPS';
    if (raw == 'REOPENED') return 'LEAD REOPENED';
    if (raw == 'LEAD_IMPORT') return 'LEAD IMPORTED';
    return raw.isEmpty ? 'Followup event' : raw;
  }

  /// Who did it — the web resolves actors the same way, in the same order.
  String actorLabel(String? leadSource, Map<String, String> names) {
    final String? name = actorName;
    if (name != null && name != 'Agent' && name.isNotEmpty) return name;

    final String desc = description;
    if (desc.toLowerCase().contains('call_json:')) return 'Nobogent AI Voice';
    if (actionType == 'REOPENED' ||
        actionType == 'LEAD_CREATED' ||
        desc.toLowerCase().contains('lead created from') ||
        desc.toLowerCase().contains('facebook ad submission')) {
      final String source = (leadSource ?? '').toLowerCase();
      if (source.contains('housing')) return 'System / Housing.com';
      if (source.contains('99acres')) return 'System / 99acres';
      if (source.contains('magicbricks')) return 'System / Magicbricks';
      if (leadSource != null &&
          !<String>['facebook', 'meta', 'instagram'].contains(source)) {
        return 'System / $leadSource';
      }
      return 'System / Meta Ad';
    }
    if (desc.toLowerCase().contains('whatsapp welcome')) {
      return 'Automated System';
    }
    final String? userId = this.userId;
    if (userId != null && names.containsKey(userId)) return names[userId]!;
    return 'Agent';
  }
}

class _HistoryTile extends StatelessWidget {
  const _HistoryTile({
    required this.entry,
    required this.names,
    required this.leadSource,
  });

  final _HistoryEntry entry;
  final Map<String, String> names;
  final String? leadSource;

  static (IconData, NoboPillTone) _icon(String displayType) {
    return switch (displayType) {
      'AI VOICE CALL' => (Icons.record_voice_over_outlined, NoboPillTone.accent),
      'CALL LOG' || 'OUTBOUND CALL' => (
        Icons.call_rounded,
        NoboPillTone.brand,
      ),
      'CALL NOT PICKED (DNP)' => (
        Icons.phone_missed_rounded,
        NoboPillTone.danger,
      ),
      'WHATSAPP' => (Icons.chat_bubble_outline_rounded, NoboPillTone.positive),
      'SITE VISIT' => (Icons.place_outlined, NoboPillTone.brand),
      'MEETING' => (Icons.groups_outlined, NoboPillTone.brand),
      'LEAD TRANSFERRED' => (Icons.swap_horiz_rounded, NoboPillTone.caution),
      'LEAD CREATED' || 'LEAD IMPORTED' => (
        Icons.person_add_alt_1_outlined,
        NoboPillTone.positive,
      ),
      'LEAD REOPENED' => (Icons.refresh_rounded, NoboPillTone.accent),
      'PREVIOUS CRM FOLLOWUPS' => (
        Icons.inventory_2_outlined,
        NoboPillTone.neutral,
      ),
      'STAGE UPDATE' => (Icons.alt_route_rounded, NoboPillTone.brand),
      'FOLLOWUP' => (Icons.event_available_rounded, NoboPillTone.brand),
      _ => (Icons.sticky_note_2_outlined, NoboPillTone.neutral),
    };
  }

  static String _clean(String raw) => raw
      .replaceAll(RegExp(r'Status:\s*Ongoing'), 'Stage: Requirement Taken')
      .replaceAll(RegExp(r'Lead Status\s*:\s*Ongoing'), 'Stage: Requirement Taken');

  /// Descriptions are written by several producers and some of them embed a
  /// JSON payload after a token (`CALL_JSON:`, `WA_JSON:`, `WA_TEMPLATE:`). The
  /// web renders those as rich cards; a phone shows the same facts as text.
  static String _readable(String raw) {
    final String trimmed = _clean(raw).trim();
    for (final String token in const <String>[
      'CALL_JSON:',
      'WA_JSON:',
      'WA_TEMPLATE:',
    ]) {
      final int at = trimmed.toUpperCase().indexOf(token);
      if (at == -1) continue;
      final String prefix = trimmed.substring(0, at).trim();
      final String payload = trimmed.substring(at + token.length);
      try {
        final Object? decoded = jsonDecode(payload);
        if (decoded is Map<String, dynamic>) {
          final List<String> lines = <String>[];
          void push(String key, String label) {
            final Object? value = decoded[key];
            if (value is String && value.trim().isNotEmpty) {
              lines.add('$label: ${value.trim()}');
            }
          }

          if (token == 'CALL_JSON:') {
            push('summary', 'Summary');
            final Object? transcript = decoded['transcript'];
            if (transcript is List && transcript.isNotEmpty) {
              lines.add('Transcript: ${transcript.length} turns');
            }
          } else if (token == 'WA_JSON:') {
            push('user_msg', 'Lead');
            push('bot_reply', 'Bot');
          } else {
            push('template_name', 'Template');
            push('body_text', 'Message');
          }
          if (lines.isNotEmpty) {
            return prefix.isEmpty ? lines.join('\n') : '$prefix\n${lines.join('\n')}';
          }
        }
      } catch (_) {
        // Not JSON after the token — fall through to the plain prefix.
      }
      return prefix.isEmpty ? payload.trim() : prefix;
    }
    return trimmed;
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final String type = entry.displayType;
    final (IconData icon, NoboPillTone tone) = _icon(type);
    final Color tint = switch (tone) {
      NoboPillTone.positive => c.positive,
      NoboPillTone.caution => c.caution,
      NoboPillTone.danger => c.danger,
      NoboPillTone.accent => c.accent,
      NoboPillTone.brand => c.primary,
      _ => c.inkSecondary,
    };
    final Color wash = switch (tone) {
      NoboPillTone.positive => c.positiveWash,
      NoboPillTone.caution => c.cautionWash,
      NoboPillTone.danger => c.dangerWash,
      NoboPillTone.accent => c.accentWash,
      NoboPillTone.brand => c.primaryWash,
      _ => c.surfaceSunken,
    };
    final String body = _readable(entry.description);
    final DateTime? when = entry.createdAt;

    return Row(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Column(
          children: <Widget>[
            Container(
              width: 30,
              height: 30,
              decoration: BoxDecoration(color: wash, shape: BoxShape.circle),
              child: Icon(icon, size: 15, color: tint),
            ),
            const SizedBox(height: 4),
            Container(
              width: 2,
              height: 44,
              decoration: BoxDecoration(
                color: c.hairline,
                borderRadius: NoboRadius.rPill,
              ),
            ),
          ],
        ),
        const SizedBox(width: NoboSpace.md),
        Expanded(
          child: NoboCard(
            padding: const EdgeInsets.all(NoboSpace.md),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Row(
                  children: <Widget>[
                    Expanded(
                      child: Text(
                        type,
                        style: NoboType.label.copyWith(
                          color: c.ink,
                          fontSize: 12.5,
                          fontWeight: FontWeight.w700,
                          letterSpacing: 0.2,
                        ),
                      ),
                    ),
                    if (when != null)
                      Text(
                        timeAgo(when),
                        style: NoboType.caption.copyWith(
                          color: c.inkTertiary,
                          fontSize: 11,
                        ),
                      ),
                  ],
                ),
                const SizedBox(height: 3),
                Text(
                  entry.actorLabel(leadSource, names),
                  style: NoboType.caption.copyWith(
                    color: c.inkSecondary,
                    fontSize: 11.5,
                  ),
                ),
                if (body.isNotEmpty) ...<Widget>[
                  const SizedBox(height: NoboSpace.sm),
                  Text(
                    body,
                    style: NoboType.body.copyWith(
                      color: c.inkSecondary,
                      fontSize: 13,
                      height: 1.45,
                    ),
                  ),
                ],
                if (when != null) ...<Widget>[
                  const SizedBox(height: 6),
                  Text(
                    '${fullDate(when)} · ${clockTime(when)}',
                    style: NoboType.caption.copyWith(
                      color: c.inkTertiary,
                      fontSize: 10.5,
                    ),
                  ),
                ],
              ],
            ),
          ),
        ),
      ],
    );
  }
}

// ---------------------------------------------------------------------------
// 3. Call feedback
// ---------------------------------------------------------------------------

class _Outcome {
  const _Outcome({
    required this.id,
    required this.label,
    required this.hint,
    required this.icon,
    required this.tone,
    this.stage,
    this.dnp = false,
    this.needsDate = false,
  });

  final String id;
  final String label;
  final String hint;
  final IconData icon;
  final NoboPillTone tone;
  final String? stage;
  final bool dnp;
  final bool needsDate;
}

const List<_Outcome> _outcomes = <_Outcome>[
  _Outcome(
    id: 'CONNECTED',
    label: 'Connected / Spoke',
    hint: 'Call answered, spoke with lead',
    icon: Icons.thumb_up_alt_outlined,
    tone: NoboPillTone.positive,
    stage: 'Contacted',
  ),
  _Outcome(
    id: 'DNP',
    label: 'Did Not Pick (DNP)',
    hint: 'No answer / Switched off / Busy',
    icon: Icons.phone_missed_rounded,
    tone: NoboPillTone.danger,
    dnp: true,
  ),
  _Outcome(
    id: 'CALLBACK',
    label: 'Call Back Later',
    hint: 'Customer asked to call back',
    icon: Icons.event_outlined,
    tone: NoboPillTone.caution,
    needsDate: true,
  ),
  _Outcome(
    id: 'APPOINTMENT',
    label: 'Appointment / Interested',
    hint: 'High intent / Booked visit',
    icon: Icons.check_circle_outline_rounded,
    tone: NoboPillTone.brand,
    stage: 'Appointment Booked',
  ),
  _Outcome(
    id: 'UNQUALIFIED',
    label: 'Not Interested / Wrong No',
    hint: 'Not looking or fake number',
    icon: Icons.info_outline_rounded,
    tone: NoboPillTone.neutral,
    stage: 'Lost/NI',
  ),
];

/// Log the outcome of a call — the web app's `CallFeedbackModal`.
///
/// Returns `true` when the outcome was logged.
Future<bool> showCallFeedbackSheet({
  required BuildContext context,
  required WidgetRef ref,
  required String leadId,
  String? leadName,
  String? phone,
}) async {
  final bool? saved = await showNoboSheet<bool>(
    context: context,
    builder: (BuildContext ctx) => _CallFeedbackSheet(
      ref: ref,
      leadId: leadId,
      leadName: leadName,
      phone: phone,
    ),
  );
  return saved ?? false;
}

class _CallFeedbackSheet extends StatefulWidget {
  const _CallFeedbackSheet({
    required this.ref,
    required this.leadId,
    this.leadName,
    this.phone,
  });

  final WidgetRef ref;
  final String leadId;
  final String? leadName;
  final String? phone;

  @override
  State<_CallFeedbackSheet> createState() => _CallFeedbackSheetState();
}

class _CallFeedbackSheetState extends State<_CallFeedbackSheet> {
  late final TextEditingController _notes = TextEditingController();
  _Outcome _outcome = _outcomes.first;
  String _stage = '';
  DateTime? _callbackAt;
  bool _busy = false;
  String? _error;

  @override
  void dispose() {
    _notes.dispose();
    super.dispose();
  }

  void _select(_Outcome outcome) {
    setState(() {
      _outcome = outcome;
      _error = null;
      if (outcome.stage != null) {
        _stage = outcome.stage!;
      } else {
        _stage = '';
      }
    });
  }

  Future<void> _submit() async {
    if (_busy) return;
    if (_outcome.needsDate && _callbackAt == null) {
      setState(() {
        _error = 'Pick the date and time to call back, so the reminder is set.';
      });
      return;
    }

    setState(() {
      _busy = true;
      _error = null;
    });

    final String notes = _notes.text.trim();
    try {
      await widget.ref
          .read(workspaceRepositoryProvider)
          .logLeadCallFeedback(
            leadId: widget.leadId,
            outcome: _outcome.id,
            description:
                '📞 Call Feedback: ${_outcome.label}'
                '${notes.isEmpty ? '' : ' - $notes'}',
            updateStage: _stage.isEmpty ? null : _stage,
            nextFollowup: _callbackAt,
            incrementDnp: _outcome.dnp,
          );
      widget.ref.invalidate(leadsProvider);
      if (!mounted) return;
      Navigator.of(context).pop(true);
    } on NoboFailure catch (e) {
      if (!mounted) return;
      setState(() {
        _busy = false;
        _error = e.message;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _busy = false;
        _error = 'The call log could not be saved. Please try again.';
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
            title: 'Call Logged',
            subtitle:
                '${widget.leadName ?? 'Lead'} · ${widget.phone ?? 'No phone'}'
                ' — select the outcome',
            onClose: () => Navigator.of(context).pop(false),
          ),
          Flexible(
            child: ListView(
              padding: EdgeInsets.fromLTRB(
                NoboSpace.gutter,
                0,
                NoboSpace.gutter,
                NoboSpace.xl + MediaQuery.viewInsetsOf(context).bottom,
              ),
              children: <Widget>[
                const _FieldLabel(label: 'Call outcome'),
                for (final _Outcome outcome in _outcomes) ...<Widget>[
                  _OutcomeCard(
                    outcome: outcome,
                    selected: outcome.id == _outcome.id,
                    onTap: () => _select(outcome),
                  ),
                  const SizedBox(height: 6),
                ],

                if (_outcome.needsDate) ...<Widget>[
                  const SizedBox(height: NoboSpace.sm),
                  _DateField(
                    label: 'Schedule Follow-up Reminder',
                    value: _callbackAt,
                    emptyLabel: 'Pick a date & time',
                    onChanged: (DateTime value) =>
                        setState(() => _callbackAt = value),
                  ),
                  const SizedBox(height: NoboSpace.sm),
                  Wrap(
                    spacing: 6,
                    runSpacing: 6,
                    children: <Widget>[
                      _Chip(
                        label: '+2 Hours',
                        tone: c.caution,
                        onTap: () => setState(
                          () => _callbackAt = DateTime.now().add(
                            const Duration(hours: 2),
                          ),
                        ),
                      ),
                      _Chip(
                        label: '+6 Hours',
                        tone: c.caution,
                        onTap: () => setState(
                          () => _callbackAt = DateTime.now().add(
                            const Duration(hours: 6),
                          ),
                        ),
                      ),
                      _Chip(
                        label: 'Tomorrow 11 AM',
                        onTap: () => setState(
                          () => _callbackAt = _tomorrowAt11(DateTime.now()),
                        ),
                      ),
                      _Chip(
                        label: '+2 Days',
                        onTap: () => setState(
                          () => _callbackAt = DateTime.now().add(
                            const Duration(days: 2),
                          ),
                        ),
                      ),
                    ],
                  ),
                ],

                const SizedBox(height: NoboSpace.base),
                _OptionPicker(
                  label: 'Update lead stage',
                  value: _stage,
                  optional: true,
                  placeholder: 'Leave the stage unchanged',
                  options: <({String value, String label})>[
                    (value: '', label: 'Leave the stage unchanged'),
                    ..._plainOptions(_stages),
                  ],
                  onChanged: (String value) => setState(() => _stage = value),
                ),

                const SizedBox(height: NoboSpace.base),
                NoboTextField(
                  controller: _notes,
                  label: 'Call notes / key details',
                  hint: 'e.g. Interested in 3BHK, budget 1.5Cr, call back Saturday…',
                  maxLines: 3,
                ),

                if (_error != null) ...<Widget>[
                  const SizedBox(height: NoboSpace.base),
                  NoboInlineError(message: _error!),
                ],

                const SizedBox(height: NoboSpace.lg),
                NoboButton(
                  label: 'Save Call Log',
                  icon: Icons.check_circle_outline_rounded,
                  expand: true,
                  loading: _busy,
                  onPressed: _submit,
                ),
                const SizedBox(height: NoboSpace.sm),
                NoboButton(
                  label: 'Skip Logging',
                  variant: NoboButtonVariant.ghost,
                  expand: true,
                  onPressed: _busy
                      ? null
                      : () => Navigator.of(context).pop(false),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}

class _OutcomeCard extends StatelessWidget {
  const _OutcomeCard({
    required this.outcome,
    required this.selected,
    required this.onTap,
  });

  final _Outcome outcome;
  final bool selected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final Color tint = switch (outcome.tone) {
      NoboPillTone.positive => c.positive,
      NoboPillTone.caution => c.caution,
      NoboPillTone.danger => c.danger,
      NoboPillTone.brand => c.primary,
      NoboPillTone.accent => c.accent,
      _ => c.inkSecondary,
    };
    final Color wash = switch (outcome.tone) {
      NoboPillTone.positive => c.positiveWash,
      NoboPillTone.caution => c.cautionWash,
      NoboPillTone.danger => c.dangerWash,
      NoboPillTone.brand => c.primaryWash,
      NoboPillTone.accent => c.accentWash,
      _ => c.surfaceSunken,
    };

    return NoboCard(
      onTap: onTap,
      color: selected ? wash : c.surface,
      child: Row(
        children: <Widget>[
          Container(
            width: 34,
            height: 34,
            decoration: BoxDecoration(color: wash, borderRadius: NoboRadius.rSm),
            child: Icon(outcome.icon, size: 17, color: tint),
          ),
          const SizedBox(width: NoboSpace.md),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Text(
                  outcome.label,
                  style: NoboType.bodyStrong.copyWith(color: c.ink),
                ),
                const SizedBox(height: 1),
                Text(
                  outcome.hint,
                  style: NoboType.caption.copyWith(color: c.inkSecondary),
                ),
              ],
            ),
          ),
          if (selected)
            Icon(Icons.check_circle_rounded, size: 18, color: tint),
        ],
      ),
    );
  }
}

// ---------------------------------------------------------------------------
// 4. Ad preview
// ---------------------------------------------------------------------------

/// The ad a lead came from — the web app's `LeadAdPreviewModal`.
///
/// Takes the lead as the map a list screen already holds, so it works from the
/// CRM card (`leads` row) as well as from a detail screen.
Future<void> showLeadAdPreviewSheet({
  required BuildContext context,
  required Map<String, dynamic> lead,
}) async {
  await showNoboSheet<void>(
    context: context,
    expand: true,
    builder: (BuildContext ctx) => _LeadAdPreviewSheet(lead: lead),
  );
}

class _LeadAdPreviewSheet extends ConsumerStatefulWidget {
  const _LeadAdPreviewSheet({required this.lead});

  final Map<String, dynamic> lead;

  @override
  ConsumerState<_LeadAdPreviewSheet> createState() =>
      _LeadAdPreviewSheetState();
}

class _LeadAdPreviewSheetState extends ConsumerState<_LeadAdPreviewSheet> {
  bool _loading = false;
  bool _copied = false;
  String? _mediaError;
  Map<String, dynamic> _fetched = const <String, dynamic>{};

  Map<String, dynamic> get _customFields =>
      _asMap(widget.lead['custom_fields']);

  Map<String, dynamic> get _origin {
    final Map<String, dynamic> merged = <String, dynamic>{
      ..._asMap(_customFields['meta_ad_origin']),
      ..._fetched,
    };
    return merged;
  }

  String? get _leadId => _text(widget.lead['id']);

  String? get _adId =>
      _text(_origin['ad_id']) ?? _text(_customFields['ad_id']);

  @override
  void initState() {
    super.initState();
    unawaited(_fetchCreative());
  }

  /// The web modal calls Meta for the creative when the lead carries no media
  /// of its own. That route resolves the caller from the server-side cookie
  /// session, so a bearer-only native call can be refused — in which case the
  /// sheet simply shows what the lead row already knows.
  Future<void> _fetchCreative() async {
    final Map<String, dynamic> origin = _origin;
    if (_text(origin['video_url']) != null ||
        _text(origin['image_url']) != null) {
      return;
    }
    final String? adId = _adId;
    final String? leadId = _leadId;
    if (adId == null && leadId == null) return;
    if (ref.read(demoModeProvider)) return;

    setState(() => _loading = true);
    try {
      final Map<String, dynamic> data = await ref
          .read(workspaceRepositoryProvider)
          .leadAdCreative(leadId: leadId, adId: adId);
      if (!mounted) return;
      final bool useful =
          data['success'] == true ||
          _text(data['video_url']) != null ||
          _text(data['image_url']) != null;
      setState(() {
        _loading = false;
        if (useful) {
          _fetched = data;
        } else {
          _mediaError = _text(data['error']);
        }
      });
    } on NoboFailure catch (e) {
      if (!mounted) return;
      setState(() {
        _loading = false;
        _mediaError = e.message;
      });
    }
  }

  Future<void> _copyCopy(String text) async {
    if (text.isEmpty) return;
    try {
      await Clipboard.setData(ClipboardData(text: text));
      if (!mounted) return;
      setState(() => _copied = true);
    } catch (_) {
      // Clipboard is unavailable on a locked-down build; nothing else to do.
    }
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final Map<String, dynamic> origin = _origin;
    final Map<String, dynamic> lead = widget.lead;

    final String campaign =
        _text(origin['campaign_name']) ??
        _text(lead['campaign_name']) ??
        'Meta Ad Campaign';
    final String headline =
        _text(origin['headline']) ??
        _text(origin['ad_name']) ??
        _text(lead['ad_name']) ??
        'Meta Ad Promotion';
    final String body = _text(origin['body']) ?? '';
    final String adName =
        _text(origin['ad_name']) ?? _text(lead['ad_name']) ?? 'Meta Ad Variation';
    final String adset = _text(origin['adset_name']) ?? 'Default Ad Set';
    final String? videoUrl = _text(origin['video_url']);
    final String? imageUrl = _text(origin['image_url']);
    final String? linkUrl = _text(origin['link_url']);
    final String? adId = _adId;
    final String? liveAdUrl =
        _text(origin['source_url']) ??
        (adId == null
            ? null
            : 'https://www.facebook.com/ads/library/?id=$adId');
    final String name = _text(lead['name']) ?? 'Lead';
    final String phone = _text(lead['phone']) ?? 'N/A';

    return SafeArea(
      top: false,
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          NoboSheetHeader(
            title: 'Ad Creative & Lead Origin',
            subtitle: 'Source details for $name',
            onClose: () => Navigator.of(context).pop(),
            trailing: const NoboPill(
              label: 'LIVE PREVIEW',
              tone: NoboPillTone.accent,
              dense: true,
            ),
          ),
          Flexible(
            child: ListView(
              padding: const EdgeInsets.fromLTRB(
                NoboSpace.gutter,
                0,
                NoboSpace.gutter,
                NoboSpace.xl,
              ),
              children: <Widget>[
                NoboCard(
                  color: c.surfaceSunken,
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      Row(
                        children: <Widget>[
                          Icon(
                            Icons.campaign_outlined,
                            size: 14,
                            color: c.accent,
                          ),
                          const SizedBox(width: 5),
                          Text(
                            'CAMPAIGN',
                            style: NoboType.micro.copyWith(color: c.accent),
                          ),
                          const Spacer(),
                          Flexible(
                            child: Text(
                              adset,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: NoboType.caption.copyWith(
                                color: c.inkTertiary,
                                fontSize: 11,
                              ),
                            ),
                          ),
                        ],
                      ),
                      const SizedBox(height: 4),
                      Text(
                        campaign,
                        style: NoboType.subtitle.copyWith(
                          color: c.ink,
                          fontSize: 15,
                        ),
                      ),
                    ],
                  ),
                ),
                const SizedBox(height: NoboSpace.md),

                if (_loading)
                  const SizedBox(
                    height: 160,
                    child: Center(
                      child: NoboLoading(label: 'Loading ad creative from Meta…'),
                    ),
                  )
                else if (imageUrl != null || videoUrl != null) ...<Widget>[
                  NoboMediaTile(
                    source: imageUrl ?? videoUrl,
                    isVideo: videoUrl != null,
                    aspectRatio: 4 / 3,
                    onTap: videoUrl != null || linkUrl != null
                        ? () => unawaited(_launchUrl(videoUrl ?? linkUrl))
                        : null,
                    badge: NoboPill(
                      label: videoUrl != null ? 'VIDEO AD' : 'IMAGE AD',
                      dense: true,
                      tone: NoboPillTone.accent,
                    ),
                  ),
                  if (videoUrl != null) ...<Widget>[
                    const SizedBox(height: NoboSpace.sm),
                    NoboButton(
                      label: 'Open video creative',
                      icon: Icons.play_circle_outline_rounded,
                      variant: NoboButtonVariant.outline,
                      size: NoboButtonSize.small,
                      expand: true,
                      onPressed: () => unawaited(_launchUrl(videoUrl)),
                    ),
                  ],
                ] else
                  NoboCard(
                    color: c.surfaceSunken,
                    child: Column(
                      children: <Widget>[
                        Container(
                          width: 44,
                          height: 44,
                          decoration: BoxDecoration(
                            color: c.accentWash,
                            borderRadius: NoboRadius.rSm,
                          ),
                          child: Icon(
                            Icons.visibility_outlined,
                            size: 21,
                            color: c.accent,
                          ),
                        ),
                        const SizedBox(height: NoboSpace.sm),
                        Text(
                          headline,
                          textAlign: TextAlign.center,
                          style: NoboType.bodyStrong.copyWith(color: c.ink),
                        ),
                        const SizedBox(height: 3),
                        Text(
                          _mediaError ??
                              'No creative file is stored for this lead. This '
                                  'lead responded directly to the Meta Ad copy '
                                  'below.',
                          textAlign: TextAlign.center,
                          style: NoboType.caption.copyWith(
                            color: c.inkSecondary,
                            height: 1.45,
                          ),
                        ),
                      ],
                    ),
                  ),
                const SizedBox(height: NoboSpace.md),

                NoboCard(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      Row(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: <Widget>[
                          Expanded(
                            child: Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: <Widget>[
                                Text(
                                  'AD HEADLINE',
                                  style: NoboType.micro.copyWith(
                                    color: c.accent,
                                  ),
                                ),
                                const SizedBox(height: 3),
                                Text(
                                  headline,
                                  style: NoboType.bodyStrong.copyWith(
                                    color: c.ink,
                                  ),
                                ),
                              ],
                            ),
                          ),
                          if (body.isNotEmpty) ...<Widget>[
                            const SizedBox(width: NoboSpace.sm),
                            NoboButton(
                              label: _copied ? 'Copied' : 'Copy',
                              icon: _copied
                                  ? Icons.check_rounded
                                  : Icons.copy_rounded,
                              size: NoboButtonSize.small,
                              variant: NoboButtonVariant.tonal,
                              onPressed: () => unawaited(
                                _copyCopy(
                                  <String>[headline, if (body.isNotEmpty) body]
                                      .join('\n\n'),
                                ),
                              ),
                            ),
                          ],
                        ],
                      ),
                      const SizedBox(height: NoboSpace.md),
                      if (body.isNotEmpty) ...<Widget>[
                        Text(
                          'AD COPY (PRIMARY TEXT)',
                          style: NoboType.micro.copyWith(color: c.inkTertiary),
                        ),
                        const SizedBox(height: 5),
                        Container(
                          width: double.infinity,
                          padding: const EdgeInsets.all(NoboSpace.md),
                          decoration: BoxDecoration(
                            color: c.surfaceSunken,
                            borderRadius: NoboRadius.rSm,
                            border: Border.all(color: c.border),
                          ),
                          child: Text(
                            body,
                            style: NoboType.body.copyWith(
                              color: c.inkSecondary,
                              fontSize: 13,
                              height: 1.5,
                            ),
                          ),
                        ),
                      ] else
                        Text(
                          'No custom ad body text recorded for this variation.',
                          style: NoboType.caption.copyWith(
                            color: c.inkTertiary,
                            fontStyle: FontStyle.italic,
                          ),
                        ),
                      if (linkUrl != null) ...<Widget>[
                        const SizedBox(height: NoboSpace.md),
                        Divider(height: 1, color: c.hairline),
                        const SizedBox(height: NoboSpace.md),
                        GestureDetector(
                          onTap: () => unawaited(_launchUrl(linkUrl)),
                          behavior: HitTestBehavior.opaque,
                          child: Row(
                            children: <Widget>[
                              Text(
                                'DESTINATION',
                                style: NoboType.micro.copyWith(
                                  color: c.inkTertiary,
                                ),
                              ),
                              const SizedBox(width: NoboSpace.sm),
                              Expanded(
                                child: Text(
                                  linkUrl,
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: NoboType.label.copyWith(
                                    color: c.primary,
                                    fontSize: 12,
                                  ),
                                ),
                              ),
                              Icon(
                                Icons.open_in_new_rounded,
                                size: 14,
                                color: c.primary,
                              ),
                            ],
                          ),
                        ),
                      ],
                    ],
                  ),
                ),
                const SizedBox(height: NoboSpace.md),

                Row(
                  children: <Widget>[
                    Expanded(
                      child: _Fact(
                        label: 'Ad name / variation',
                        value: adName,
                      ),
                    ),
                    const SizedBox(width: 6),
                    Expanded(
                      child: _Fact(label: 'Ad set', value: adset),
                    ),
                    const SizedBox(width: 6),
                    Expanded(
                      child: _Fact(label: 'Ad ID', value: adId ?? 'Meta Ad ID'),
                    ),
                  ],
                ),
                const SizedBox(height: NoboSpace.lg),

                Row(
                  children: <Widget>[
                    if (liveAdUrl != null)
                      Expanded(
                        child: NoboButton(
                          label: 'Live Ad',
                          icon: Icons.open_in_new_rounded,
                          variant: NoboButtonVariant.tonal,
                          expand: true,
                          onPressed: () => unawaited(_launchUrl(liveAdUrl)),
                        ),
                      ),
                    if (liveAdUrl != null) const SizedBox(width: NoboSpace.sm),
                    Expanded(
                      child: NoboButton(
                        label: 'Done',
                        expand: true,
                        onPressed: () => Navigator.of(context).pop(),
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: NoboSpace.md),
                Row(
                  children: <Widget>[
                    Icon(
                      Icons.call_outlined,
                      size: 13,
                      color: c.inkTertiary,
                    ),
                    const SizedBox(width: 5),
                    Text(
                      'Lead phone: ',
                      style: NoboType.caption.copyWith(color: c.inkTertiary),
                    ),
                    Text(
                      phone,
                      style: NoboType.caption.copyWith(
                        color: c.inkSecondary,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                  ],
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}

class _Fact extends StatelessWidget {
  const _Fact({required this.label, required this.value});

  final String label;
  final String value;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Container(
      padding: const EdgeInsets.all(NoboSpace.sm),
      decoration: BoxDecoration(
        color: c.surfaceSunken,
        borderRadius: NoboRadius.rSm,
        border: Border.all(color: c.border),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Text(
            label.toUpperCase(),
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: NoboType.micro.copyWith(
              color: c.inkTertiary,
              fontSize: 9.5,
            ),
          ),
          const SizedBox(height: 2),
          Text(
            value,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: NoboType.label.copyWith(color: c.ink, fontSize: 12),
          ),
        ],
      ),
    );
  }
}
