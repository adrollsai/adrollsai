import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:intl/intl.dart';
import 'package:path_provider/path_provider.dart';
import 'package:share_plus/share_plus.dart';

import '../../core/design/nobo_colors.dart';
import '../../core/design/nobo_metrics.dart';
import '../../core/design/nobo_type.dart';
import '../../core/providers.dart';
import '../../core/ui/adaptive.dart';
import '../../core/ui/controls.dart';
import '../../core/ui/feedback.dart';
import '../../core/ui/surfaces.dart';
import '../../data/models/comms.dart';
import '../../data/repositories/auth_repository.dart';
import '../../data/repositories/workspace_repository.dart';
import '../../data/workspace_source.dart';

/// The CRM's import and export modals as phone sheets.
///
/// Two web components are ported here, and both of them write or read the
/// `leads` table directly from the browser rather than going through a Next.js
/// route — so the phone equivalents are [WorkspaceRepository.insertLeads],
/// [WorkspaceRepository.leadExportRows] and [WorkspaceRepository.leadPhones],
/// each scoped on `user_id`:
///
/// * **`CsvImportModal.tsx`** → [showCsvImportSheet]. Column mapping, the phone
///   and email cleaning, the audience tag, the survey columns that go into
///   `custom_fields`, the duplicate check and the 100-row chunked insert are all
///   the web modal's own logic, copied over.
/// * **`DownloadLeadsModal.tsx`** → [showDownloadLeadsSheet]. The 23 export
///   columns, their default selection, the filters, the quantity limit and the
///   exact CSV byte layout (UTF-8 BOM, quoted cells, Excel phone protection,
///   formula-injection guard) are the web exporter's.
///
/// Where the phone genuinely has no equivalent, the substitution is stated at
/// the point it happens and collected in the report.
///
/// The type ramp is used as it stands — `NoboType.body` (13), `.subtitle` (14),
/// `.caption` (10.5), `.micro` (9.5) — and no style here raises it.

// ---------------------------------------------------------------------------
// Copy shared by both sheets
// ---------------------------------------------------------------------------

/// The web exporter's fallback stage list (`DownloadLeadsModal`'s `allStages`
/// when the workspace has no custom stages), used to build the filter chips.
const List<String> _webStages = <String>[
  'New Lead',
  'Requirement Taken',
  'Appointment Booked',
  'Visit Planned',
  'Visit Done',
  'Revisit Done',
  'Meeting Planned',
  'Meeting Done',
  'Negotiation',
  'Deal/Token',
  'Never Picked',
  'Dealer',
  'Plan Postponed',
  'Already Purchased',
  'Lost/NI',
  'Different Requirement',
];

/// The exporter's action-type filter, verbatim.
const List<String> _actionTypes = <String>[
  'Call',
  'Meeting',
  'Visit',
  'Follow-up',
];

final DateFormat _exportStamp = DateFormat('d MMM yyyy, h:mm a');

// ---------------------------------------------------------------------------
// Small pure helpers
// ---------------------------------------------------------------------------

String _str(Object? value) {
  if (value == null) return '';
  if (value is String) return value.trim();
  if (value is num || value is bool) return value.toString();
  return '';
}

int? _asInt(Object? value) {
  if (value is int) return value;
  if (value is num) return value.round();
  if (value is String) return int.tryParse(value.trim());
  return null;
}

/// Unwraps `custom_fields`, which is a jsonb column that arrives as a map, a
/// JSON string, or a JSON string holding a JSON string — the web modal loops for
/// exactly that reason.
Map<String, dynamic> _jsonMap(Object? value) {
  Object? current = value;
  for (int i = 0; i < 4 && current is String; i++) {
    final String text = current.trim();
    if (text.isEmpty) return const <String, dynamic>{};
    try {
      current = jsonDecode(text);
    } catch (_) {
      return const <String, dynamic>{};
    }
  }
  if (current is Map<String, dynamic>) return current;
  if (current is Map) {
    return <String, dynamic>{
      for (final MapEntry<Object?, Object?> entry in current.entries)
        if (entry.key != null) entry.key.toString(): entry.value,
    };
  }
  return const <String, dynamic>{};
}

/// `toLocaleString('en-IN')` for the three timestamp columns: the same instant,
/// in the reader's own local time, in one fixed format.
String _stamp(Object? raw) {
  final String text = _str(raw);
  if (text.isEmpty) return '';
  final DateTime? parsed = DateTime.tryParse(text);
  if (parsed == null) return text;
  return _exportStamp.format(parsed.toLocal());
}

/// The web's `sanitizePhoneNumber`, unchanged: strip `p:`/`tel:` prefixes, take
/// the first number out of a multi-number cell, and turn a bare ten-digit number
/// into `+91` because that is what the CRM's WhatsApp and dialler expect.
String? _sanitizePhone(Object? raw) {
  if (raw == null) return null;
  String clean = raw.toString().trim();
  if (clean.isEmpty) return null;
  clean = clean
      .replaceFirst(RegExp('^(p:|tel:)', caseSensitive: false), '')
      .trim();
  final List<String> parts = clean
      .split(RegExp(r'[,;/|\n]|\bor\b', caseSensitive: false))
      .map((String part) => part.trim())
      .toList(growable: false);
  final String first = (parts.isNotEmpty && parts.first.isNotEmpty)
      ? parts.first
      : clean;
  final bool hasPlus = first.startsWith('+');
  final String digits = first.replaceAll(RegExp(r'\D'), '');
  if (digits.isEmpty || digits.length < 5) return null;

  String formatted = hasPlus ? '+$digits' : digits;
  if (!formatted.startsWith('+')) {
    formatted = digits.length == 10 ? '+91$digits' : '+$digits';
  }
  return formatted;
}

/// Splits a cell that holds several numbers, so `other_phones` can keep the
/// second and third instead of dropping them.
List<String> _splitMulti(Object? raw) {
  final String text = _str(raw);
  if (text.isEmpty) return const <String>[];
  return text
      .split(RegExp(r'[,;/|\n]|\bor\b', caseSensitive: false))
      .map((String part) => part.trim())
      .where((String part) => part.isNotEmpty)
      .toList(growable: false);
}

/// The duplicate key the web importer uses: the last ten digits of a number, so
/// `+91 98450 12345`, `09845012345` and `919845012345` are the same lead.
String _phoneKey(String? phone) {
  final String digits = (phone ?? '').replaceAll(RegExp(r'\D'), '');
  return digits.length <= 10 ? digits : digits.substring(digits.length - 10);
}

/// The web modal's `parseCSVRows`, unchanged: a quote toggles (it is not an
/// escape pair), commas and line breaks only split outside quotes, `\r\n` counts
/// as one break, and an all-blank row is dropped rather than imported.
List<List<String>> _parseCsvRows(String input) {
  final List<List<String>> rows = <List<String>>[];
  List<String> row = <String>[];
  String field = '';
  bool inQuotes = false;

  for (int i = 0; i < input.length; i++) {
    final String ch = input[i];
    if (ch == '"') {
      inQuotes = !inQuotes;
    } else if (ch == ',' && !inQuotes) {
      row.add(field);
      field = '';
    } else if ((ch == '\r' || ch == '\n') && !inQuotes) {
      if (ch == '\r' && i + 1 < input.length && input[i + 1] == '\n') i++;
      row.add(field);
      if (row.any((String cell) => cell.trim().isNotEmpty)) rows.add(row);
      row = <String>[];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field.isNotEmpty || row.isNotEmpty) {
    row.add(field);
    if (row.any((String cell) => cell.trim().isNotEmpty)) rows.add(row);
  }
  return rows;
}

/// One CSV cell as the exporter writes it: always quoted, inner quotes doubled,
/// and a leading `=`, `+`, `-`, `@`, tab or CR neutralised so a spreadsheet does
/// not evaluate it as a formula.
String _csvCell(String value) {
  String safe = value;
  if (RegExp(r'^[=+\-@\t\r]').hasMatch(safe)) safe = "'$safe";
  return '"${safe.replaceAll('"', '""')}"';
}

void _toast(BuildContext context, String message) {
  final ScaffoldMessengerState? messenger = ScaffoldMessenger.maybeOf(context);
  if (messenger == null) return;
  messenger.showSnackBar(
    SnackBar(content: Text(message), behavior: SnackBarBehavior.floating),
  );
}

// ---------------------------------------------------------------------------
// 1. CSV import — `components/CsvImportModal.tsx`
// ---------------------------------------------------------------------------

/// Maps a pasted CSV onto CRM fields and imports it.
///
/// The web modal is opened by the CRM page's `<input type="file">`; a phone has
/// no file picker in this app's dependency set, so the CSV text is pasted (or
/// pulled out of the clipboard with one tap) and everything after that point —
/// mapping, validation, duplicate handling, the insert — is the same.
Future<void> showCsvImportSheet({
  required BuildContext context,
  required WidgetRef ref,
}) async {
  await showNoboSheet<void>(
    context: context,
    expand: true,
    builder: (BuildContext ctx) => _CsvImportSheet(ref: ref),
  );
}

/// One CSV line turned into a lead, plus the bits the preview table prints.
class _CsvLead {
  const _CsvLead({
    required this.name,
    required this.phone,
    required this.rawPhone,
    required this.email,
    required this.city,
    required this.customFieldCount,
    required this.row,
  });

  final String name;
  final String? phone;
  final String? rawPhone;
  final String? email;
  final String city;
  final int customFieldCount;

  /// The PostgREST payload for this lead — `user_id` is added by the repository.
  final Map<String, dynamic> row;
}

class _CsvImportSheet extends StatefulWidget {
  const _CsvImportSheet({required this.ref});

  final WidgetRef ref;

  @override
  State<_CsvImportSheet> createState() => _CsvImportSheetState();
}

class _CsvImportSheetState extends State<_CsvImportSheet> {
  final TextEditingController _paste = TextEditingController();
  final TextEditingController _audience = TextEditingController();

  /// null until the CSV has been read; the paste step is shown while it is.
  List<String>? _headers;
  List<List<String>> _rows = const <List<String>>[];

  /// The web modal's `columnMap`, keyed the same way.
  final Map<String, String> _map = <String, String>{
    'name': '',
    'phone': '',
    'email': '',
    'city': '',
    'budget': '',
    'stage': '',
    'notes': '',
  };

  /// Which of the extra columns go into `custom_fields`.
  Set<String> _custom = <String>{};

  /// Which picker is expanded, so only one list is open at a time.
  String? _open;
  bool _busy = false;
  String? _error;
  String? _duplicateNote;
  Future<Set<String>>? _existing;

  @override
  void dispose() {
    _paste.dispose();
    _audience.dispose();
    super.dispose();
  }

  int get _dataRows => _rows.isEmpty ? 0 : _rows.length - 1;

  String get _audienceName {
    final String typed = _audience.text.trim();
    return typed.isEmpty ? 'General CSV Import' : typed;
  }

  List<String> get _extraColumns => <String>[
    for (final String header in _headers ?? const <String>[])
      if (header.isNotEmpty &&
          header != _map['name'] &&
          header != _map['phone'])
        header,
  ];

  void _readCsv() {
    final String text = _paste.text;
    if (text.trim().isEmpty) {
      setState(
        () => _error =
            'Paste the CSV first. The first line has to be the column headers.',
      );
      return;
    }
    final List<List<String>> rows = _parseCsvRows(text);
    if (rows.length < 2) {
      setState(
        () => _error =
            'That CSV has no data rows. It needs a header line and at least '
            'one lead underneath it.',
      );
      return;
    }
    final List<String> headers = <String>[
      for (final String header in rows.first) header.trim(),
    ];
    setState(() {
      _error = null;
      _rows = rows;
      _headers = headers;
      _autoMap(headers);
    });
    _existing ??= _loadExistingPhones();
  }

  /// The web modal's smart auto-detection, rule for rule.
  void _autoMap(List<String> headers) {
    String lower(String header) => header.toLowerCase().trim();

    String firstWhere(bool Function(String header) test) {
      for (final String header in headers) {
        if (test(header)) return header;
      }
      return '';
    }

    final String name =
        firstWhere((String header) {
          final String h = lower(header);
          if (h.contains('budget') ||
              h.contains('price') ||
              h.contains('investment') ||
              h.contains('?')) {
            return false;
          }
          return h == 'full_name' ||
              h == 'fullname' ||
              h == 'name' ||
              h == 'lead_name' ||
              h == 'customer_name' ||
              h == 'contact_name' ||
              h == 'lead name' ||
              h == 'full name';
        });
    final String nameCol = name.isNotEmpty
        ? name
        : firstWhere((String header) {
            final String h = lower(header);
            return !h.contains('?') &&
                !h.contains('budget') &&
                !h.contains('file') &&
                h.contains('name');
          });

    final String phoneCol = firstWhere((String header) {
      final String h = lower(header);
      return h == 'phone_number' ||
          h == 'phone' ||
          h == 'mobile' ||
          h == 'contact' ||
          h == 'contacts' ||
          h == 'phone number' ||
          h.contains('phone') ||
          h.contains('mobile');
    });

    final String emailCol = firstWhere((String header) {
      final String h = lower(header);
      return h == 'email' ||
          h == 'email_address' ||
          h == 'email address' ||
          h.contains('mail');
    });

    final String cityCol = firstWhere((String header) {
      final String h = lower(header);
      return h == 'city' || h == 'location' || h == 'town' || h == 'state';
    });

    final String budgetCol = firstWhere((String header) {
      final String h = lower(header);
      return h.contains('budget') || h.contains('investment') || h.contains('price');
    });

    final String stageCol = firstWhere((String header) {
      final String h = lower(header);
      return h == 'status' ||
          h == 'stage' ||
          h == 'lead status' ||
          h == 'pipeline_stage';
    });

    final String notesCol = firstWhere((String header) {
      final String h = lower(header);
      return h == 'notes' ||
          h == 'remarks' ||
          h.contains('remarks') ||
          h.contains('comments');
    });

    _map['name'] = headers.contains(nameCol) ? nameCol : '';
    _map['phone'] = phoneCol;
    _map['email'] = emailCol;
    _map['city'] = cityCol;
    _map['budget'] = budgetCol;
    _map['stage'] = stageCol;
    _map['notes'] = notesCol;
    _custom = <String>{
      for (final String header in headers)
        if (header.isNotEmpty && header != nameCol && header != phoneCol) header,
    };
    if (_audience.text.trim().isEmpty) {
      _audience.text = 'General CSV Import';
    }
  }

  /// The web modal's `existingPhoneSet` (plus the same table read through
  /// [WorkspaceRepository.leadPhones]). A refused read degrades to "no known
  /// duplicates" and says so, rather than blocking the import.
  Future<Set<String>> _loadExistingPhones() async {
    if (widget.ref.read(demoModeProvider)) return <String>{};
    try {
      final List<String> phones = await widget.ref
          .read(workspaceRepositoryProvider)
          .leadPhones();
      final Set<String> keys = <String>{};
      for (final String phone in phones) {
        final String key = _phoneKey(phone);
        if (key.length >= 7) keys.add(key);
      }
      return keys;
    } on NoboFailure catch (e) {
      if (mounted) {
        setState(
          () => _duplicateNote =
              'Your existing leads could not be read (${e.message}), so only '
              'duplicates inside this file were removed.',
        );
      }
      return <String>{};
    }
  }

  /// Column header → index, the web modal's `headers.indexOf(...)` lookups.
  int _indexOf(String column) => column.isEmpty ? -1 : _headers!.indexOf(column);

  /// The custom-field columns, cleaned the way the web modal cleans them.
  List<({String key, int index})> _customMappings() {
    final List<({String key, int index})> out = <({String key, int index})>[];
    for (final String header in _custom) {
      if (header == _map['name'] || header == _map['phone']) continue;
      final int index = _indexOf(header);
      if (index == -1) continue;
      final String key = header
          .toLowerCase()
          .replaceAll(RegExp(r'[^a-z0-9_]'), '_')
          .replaceAll(RegExp(r'_+'), '_')
          .replaceAll(RegExp('^_|_'), '');
      out.add((key: key.isEmpty ? 'field' : key, index: index));
    }
    return out;
  }

  /// One CSV line → the row the importer writes. Mirrors the web modal's loop
  /// body exactly, including the "UAE or Indian mobile wins" phone choice.
  _CsvLead? _buildLead(List<String> cells) {
    if (cells.isEmpty) return null;
    String at(int index) => index >= 0 && index < cells.length
        ? cells[index].trim()
        : '';

    final String rawName = at(_indexOf(_map['name'] ?? ''));
    final String rawPhone = at(_indexOf(_map['phone'] ?? ''));
    final String rawEmail = at(_indexOf(_map['email'] ?? ''));
    if (rawName.isEmpty && rawPhone.isEmpty && rawEmail.isEmpty) return null;

    String? formattedPhone;
    final List<String> otherPhones = <String>[];
    if (rawPhone.isNotEmpty) {
      final List<String> valid = <String>[];
      for (final String part in _splitMulti(rawPhone)) {
        final String? clean = _sanitizePhone(part);
        if (clean != null && !valid.contains(clean)) valid.add(clean);
      }
      if (valid.isNotEmpty) {
        String? mobile;
        for (final String candidate in valid) {
          if (candidate.startsWith('+9715') ||
              (candidate.startsWith('+91') && candidate.length == 13)) {
            mobile = candidate;
            break;
          }
        }
        formattedPhone = mobile ?? valid.first;
        for (final String candidate in valid) {
          if (candidate != formattedPhone) otherPhones.add(candidate);
        }
      } else {
        formattedPhone = _sanitizePhone(rawPhone);
      }
    }

    String? cleanEmail;
    final List<String> otherEmails = <String>[];
    if (rawEmail.isNotEmpty) {
      final List<String> valid = <String>[];
      final RegExp shape = RegExp(r'^[^\s@]+@[^\s@]+\.[^\s@]+$');
      for (final String part in rawEmail.split(RegExp(r'[,;\s]+'))) {
        String candidate = part.trim();
        if (candidate.isEmpty) continue;
        candidate = candidate
            .replaceFirst(
              RegExp('^(te-mail|e-mail:|mailto:)', caseSensitive: false),
              '',
            )
            .trim();
        candidate = candidate
            .replaceFirst(RegExp(r'(www\.[a-z0-9.-]+\.[a-z]{2,})$'), '')
            .trim();
        final String lower = candidate.toLowerCase();
        if (shape.hasMatch(candidate) && !valid.contains(lower)) valid.add(lower);
      }
      if (valid.isNotEmpty) {
        cleanEmail = valid.first;
        for (int i = 1; i < valid.length; i++) {
          otherEmails.add(valid[i]);
        }
      }
    }

    final String city = at(_indexOf(_map['city'] ?? ''));
    final String budget = at(_indexOf(_map['budget'] ?? ''));
    final String notes = at(_indexOf(_map['notes'] ?? ''));
    final String rawStageText = at(_indexOf(_map['stage'] ?? ''));
    final String stage = rawStageText.isEmpty ? 'New' : rawStageText;

    final Map<String, dynamic> fields = <String, dynamic>{
      'csv_audience': _audienceName,
    };
    if (city.isNotEmpty) fields['city'] = city;
    if (otherPhones.isNotEmpty) fields['other_phones'] = otherPhones;
    if (otherEmails.isNotEmpty) fields['other_emails'] = otherEmails;

    int included = 0;
    for (final ({String key, int index}) mapping in _customMappings()) {
      final String value = at(mapping.index);
      if (value.isEmpty) continue;
      fields[mapping.key] = value;
      included++;
    }

    return _CsvLead(
      name: rawName.isEmpty ? 'Lead' : rawName,
      phone: formattedPhone ?? (rawPhone.isEmpty ? null : rawPhone),
      rawPhone: rawPhone.isEmpty ? null : rawPhone,
      email: cleanEmail ?? (rawEmail.isEmpty ? null : rawEmail),
      city: city,
      customFieldCount: included,
      row: <String, dynamic>{
        'name': rawName.isEmpty ? 'Lead' : rawName,
        'phone': formattedPhone ?? (rawPhone.isEmpty ? null : rawPhone),
        'email': cleanEmail ?? (rawEmail.isEmpty ? null : rawEmail),
        'source': 'CSV Import',
        'budget': budget.isEmpty ? null : budget,
        'status': stage,
        // The CSV's own stage column is honoured. The web modal used to hardcode
        // 'New' here, which imported thousands of "Lost/NI" rows as fresh leads
        // and corrupted every CRM chip count.
        'pipeline_stage': stage,
        'notes': notes.isEmpty ? null : notes,
        'csv_audience': _audienceName,
        'custom_fields': fields,
        'created_at': DateTime.now().toUtc().toIso8601String(),
      },
    );
  }

  List<_CsvLead> _allLeads() {
    final List<_CsvLead> out = <_CsvLead>[];
    for (int i = 1; i < _rows.length; i++) {
      final _CsvLead? lead = _buildLead(_rows[i]);
      if (lead != null) out.add(lead);
    }
    return out;
  }

  List<_CsvLead> _previewLeads() {
    final List<_CsvLead> out = <_CsvLead>[];
    for (int i = 1; i < _rows.length && out.length < 3; i++) {
      final _CsvLead? lead = _buildLead(_rows[i]);
      if (lead != null) out.add(lead);
    }
    return out;
  }

  Future<void> _import() async {
    if (_busy) return;
    if ((_map['name'] ?? '').isEmpty) {
      setState(() => _error = 'Please select the Full Name column.');
      return;
    }
    if ((_map['phone'] ?? '').isEmpty) {
      setState(() => _error = 'Please select the Phone Number column.');
      return;
    }
    if (widget.ref.read(demoModeProvider)) {
      setState(
        () => _error =
            'This build is running the demo dataset, so leads cannot be '
            'written. Sign in to a workspace to import.',
      );
      return;
    }

    setState(() {
      _busy = true;
      _error = null;
    });

    try {
      final List<_CsvLead> parsed = _allLeads();
      if (parsed.isEmpty) {
        setState(() {
          _busy = false;
          _error = 'No valid leads found in this CSV.';
        });
        return;
      }

      final Set<String> existing = await (_existing ??= _loadExistingPhones());
      final Set<String> seen = <String>{};
      final List<_CsvLead> unique = <_CsvLead>[];
      for (final _CsvLead lead in parsed) {
        final String key = _phoneKey(lead.phone);
        if (key.isNotEmpty && key.length >= 7) {
          if (!existing.contains(key) && !seen.contains(key)) {
            seen.add(key);
            unique.add(lead);
          }
        } else {
          // No usable phone: the web importer still keeps the lead.
          unique.add(lead);
        }
      }

      if (unique.isEmpty) {
        if (!mounted) return;
        Navigator.of(context).pop();
        _toast(
          context,
          'All ${parsed.length} contacts already exist in your CRM. '
          '0 duplicates added.',
        );
        return;
      }

      final int written = await widget.ref
          .read(workspaceRepositoryProvider)
          .insertLeads(<Map<String, dynamic>>[
            for (final _CsvLead lead in unique) lead.row,
          ]);
      widget.ref.invalidate(leadsProvider);

      final int skipped = parsed.length - unique.length;
      if (!mounted) return;
      Navigator.of(context).pop();
      _toast(
        context,
        'Successfully imported $written leads under "$_audienceName".'
        '${skipped > 0 ? ' ($skipped existing duplicates skipped)' : ''}',
      );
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
            'The import could not be completed. Check your connection and try '
            'again.';
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final bool mapping = _headers != null;

    return SafeArea(
      top: false,
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          NoboSheetHeader(
            title: mapping ? 'Map CSV Columns & Import' : 'Import Leads from CSV',
            subtitle: mapping
                ? 'Verify how columns map to CRM fields and select custom '
                      'survey fields to ingest.'
                : 'Paste a CSV export, then map its columns to CRM fields.',
            trailing: mapping
                ? NoboPill(
                    label: '$_dataRows ROWS DETECTED',
                    tone: NoboPillTone.positive,
                    dense: true,
                  )
                : null,
            onClose: () => Navigator.of(context).pop(),
          ),
          Divider(height: 1, color: c.hairline),
          Flexible(
            child: mapping ? _buildMapping(context) : _buildPaste(context),
          ),
        ],
      ),
    );
  }

  // ---- Step 1: the CSV itself -------------------------------------------

  Widget _buildPaste(BuildContext context) {
    final NoboColors c = context.nobo;
    return ListView(
      padding: EdgeInsets.fromLTRB(
        NoboSpace.gutter,
        NoboSpace.base,
        NoboSpace.gutter,
        NoboSpace.xl + MediaQuery.viewInsetsOf(context).bottom,
      ),
      children: <Widget>[
        NoboCard(
          color: c.surfaceSunken,
          child: Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Icon(Icons.description_outlined, size: 17, color: c.primary),
              const SizedBox(width: NoboSpace.sm),
              Expanded(
                child: Text(
                  'A phone build has no file picker, so the CSV arrives as '
                  'text: copy it from Files, Sheets or Mail and paste it here. '
                  'The first line must be the column headers.',
                  style: NoboType.caption.copyWith(
                    color: c.inkSecondary,
                    height: 1.45,
                  ),
                ),
              ),
            ],
          ),
        ),
        const SizedBox(height: NoboSpace.base),
        NoboTextField(
          controller: _paste,
          label: 'CSV content',
          hint: 'Name,Phone,Email,City…\nAarav Sharma,+91 98450 12345,…',
          maxLines: 8,
        ),
        const SizedBox(height: NoboSpace.md),
        Row(
          children: <Widget>[
            Expanded(
              child: NoboButton(
                label: 'Paste from clipboard',
                variant: NoboButtonVariant.tonal,
                size: NoboButtonSize.small,
                icon: Icons.content_paste_rounded,
                onPressed: _pasteClipboard,
              ),
            ),
            const SizedBox(width: NoboSpace.sm),
            Expanded(
              child: NoboButton(
                label: 'Clear',
                variant: NoboButtonVariant.ghost,
                size: NoboButtonSize.small,
                onPressed: () => setState(() {
                  _paste.clear();
                  _error = null;
                }),
              ),
            ),
          ],
        ),
        if (_error != null) ...<Widget>[
          const SizedBox(height: NoboSpace.base),
          NoboInlineError(message: _error!),
        ],
        const SizedBox(height: NoboSpace.lg),
        NoboButton(
          label: 'Read columns',
          icon: Icons.arrow_forward_rounded,
          expand: true,
          onPressed: _readCsv,
        ),
        const SizedBox(height: NoboSpace.sm),
        NoboButton(
          label: 'Cancel',
          variant: NoboButtonVariant.ghost,
          expand: true,
          onPressed: () => Navigator.of(context).pop(),
        ),
      ],
    );
  }

  Future<void> _pasteClipboard() async {
    try {
      final ClipboardData? data = await Clipboard.getData('text/plain');
      final String text = data?.text ?? '';
      if (text.trim().isEmpty) {
        setState(() => _error = 'The clipboard holds no text to import.');
        return;
      }
      _paste.text = text;
      setState(() => _error = null);
    } catch (_) {
      setState(() => _error = 'The clipboard could not be read on this device.');
    }
  }

  // ---- Step 2: mapping ---------------------------------------------------

  Widget _buildMapping(BuildContext context) {
    final NoboColors c = context.nobo;
    final List<String> extra = _extraColumns;
    final List<_CsvLead> preview = _previewLeads();
    final List<({String value, String label})> columns =
        <({String value, String label})>[
          (value: '', label: '— None / Skip —'),
          for (final String header in _headers!) (value: header, label: header),
        ];

    return ListView(
      padding: EdgeInsets.fromLTRB(
        NoboSpace.gutter,
        0,
        NoboSpace.gutter,
        NoboSpace.xl + MediaQuery.viewInsetsOf(context).bottom,
      ),
      children: <Widget>[
        // Audience / batch tag.
        Padding(
          padding: const EdgeInsets.only(top: NoboSpace.base),
          child: NoboCard(
            color: c.surfaceSunken,
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Row(
                  children: <Widget>[
                    Expanded(
                      child: Text(
                        'AUDIENCE / BATCH TAG',
                        style: NoboType.micro.copyWith(color: c.inkSecondary),
                      ),
                    ),
                    Flexible(
                      child: Text(
                        'Filter or broadcast to this batch later',
                        textAlign: TextAlign.right,
                        style: NoboType.caption.copyWith(color: c.inkTertiary),
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: NoboSpace.sm),
                NoboTextField(
                  controller: _audience,
                  hint: 'e.g. Bioque Estates Dubai Leads, Expo 2026',
                  onChanged: (String _) => setState(() {}),
                ),
              ],
            ),
          ),
        ),

        const NoboSectionHeader(
          title: 'Core Lead Fields',
          eyebrow: 'Name & phone are required',
          padding: EdgeInsets.only(
            top: NoboSpace.lg,
            bottom: NoboSpace.sm,
          ),
        ),
        _columnPicker(
          field: 'name',
          label: 'Full Name',
          requiredField: true,
          placeholder: '— Select Name Column —',
          options: columns,
        ),
        const SizedBox(height: NoboSpace.md),
        _columnPicker(
          field: 'phone',
          label: 'Phone Number',
          requiredField: true,
          placeholder: '— Select Phone Column —',
          options: columns,
        ),
        const SizedBox(height: NoboSpace.md),
        _columnPicker(
          field: 'email',
          label: 'Email Address',
          placeholder: '— None / Skip —',
          options: columns,
        ),
        const SizedBox(height: NoboSpace.md),
        _columnPicker(
          field: 'city',
          label: 'City / Location',
          placeholder: '— None / Skip —',
          options: columns,
        ),
        const SizedBox(height: NoboSpace.md),
        _columnPicker(
          field: 'budget',
          label: 'Planned Budget',
          placeholder: '— None / Skip —',
          options: columns,
        ),
        const SizedBox(height: NoboSpace.md),
        _columnPicker(
          field: 'stage',
          label: 'Pipeline Stage',
          placeholder: '— Default: New Lead —',
          options: columns,
        ),
        const SizedBox(height: NoboSpace.md),
        _columnPicker(
          field: 'notes',
          label: 'Notes / Remarks',
          placeholder: '— None / Skip —',
          options: columns,
        ),

        // Survey columns → custom_fields.
        if (extra.isNotEmpty) ...<Widget>[
          const SizedBox(height: NoboSpace.lg),
          NoboCard(
            color: c.accentWash,
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Row(
                  children: <Widget>[
                    Icon(Icons.auto_awesome_outlined, size: 15, color: c.accent),
                    const SizedBox(width: 6),
                    Expanded(
                      child: Text(
                        'Survey & Questionnaire Columns to Save',
                        style: NoboType.bodyStrong.copyWith(color: c.ink),
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 4),
                Text(
                  'Saved into each lead’s details (custom_fields) so no answer '
                  'from the form is lost.',
                  style: NoboType.caption.copyWith(
                    color: c.inkSecondary,
                    height: 1.45,
                  ),
                ),
                const SizedBox(height: NoboSpace.sm),
                Row(
                  children: <Widget>[
                    _Chip(
                      label: 'Select all',
                      onTap: () => setState(
                        () => _custom = <String>{...extra},
                      ),
                    ),
                    const SizedBox(width: 6),
                    _Chip(
                      label: 'Clear',
                      onTap: () => setState(() => _custom = <String>{}),
                    ),
                    const Spacer(),
                    Text(
                      '${_custom.length} of ${extra.length}',
                      style: NoboType.caption.copyWith(color: c.inkTertiary),
                    ),
                  ],
                ),
                const SizedBox(height: NoboSpace.sm),
                for (final String header in extra)
                  _CustomColumnRow(
                    header: header,
                    sample: _sampleFor(header),
                    checked: _custom.contains(header),
                    onToggle: () => setState(() {
                      if (_custom.contains(header)) {
                        _custom.remove(header);
                      } else {
                        _custom.add(header);
                      }
                    }),
                  ),
              ],
            ),
          ),
        ],

        // Preview.
        const NoboSectionHeader(
          title: 'Live Mapping Preview (First 3 Leads)',
          eyebrow: 'Verifying phone cleaning & mapping',
          padding: EdgeInsets.only(
            top: NoboSpace.lg,
            bottom: NoboSpace.sm,
          ),
        ),
        if (preview.isEmpty)
          const NoboEmptyState(
            compact: true,
            icon: Icons.table_rows_outlined,
            title: 'Nothing to preview yet',
            message:
                'No row in this file has a name, a phone or an email in the '
                'columns mapped above. Map the Full Name and Phone Number '
                'columns to see the cleaned leads.',
          )
        else
          for (int i = 0; i < preview.length; i++) ...<Widget>[
            _PreviewLeadCard(lead: preview[i], index: i + 1),
            if (i != preview.length - 1) const SizedBox(height: NoboSpace.sm),
          ],

        if (_duplicateNote != null) ...<Widget>[
          const SizedBox(height: NoboSpace.md),
          NoboCard(
            color: c.cautionWash,
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Icon(Icons.info_outline_rounded, size: 15, color: c.caution),
                const SizedBox(width: NoboSpace.sm),
                Expanded(
                  child: Text(
                    _duplicateNote!,
                    style: NoboType.caption.copyWith(
                      color: c.caution,
                      height: 1.45,
                    ),
                  ),
                ),
              ],
            ),
          ),
        ],

        if (_error != null) ...<Widget>[
          const SizedBox(height: NoboSpace.base),
          NoboInlineError(message: _error!),
        ],

        const SizedBox(height: NoboSpace.lg),
        NoboButton(
          label: _dataRows == 1
              ? 'Confirm & Import 1 Lead'
              : 'Confirm & Import $_dataRows Leads',
          icon: Icons.upload_rounded,
          expand: true,
          loading: _busy,
          onPressed: _busy ? null : _import,
        ),
        const SizedBox(height: NoboSpace.sm),
        Row(
          children: <Widget>[
            Expanded(
              child: NoboButton(
                label: 'Different CSV',
                variant: NoboButtonVariant.outline,
                size: NoboButtonSize.small,
                onPressed: _busy
                    ? null
                    : () => setState(() {
                        _headers = null;
                        _rows = const <List<String>>[];
                        _custom = <String>{};
                        _error = null;
                      }),
              ),
            ),
            const SizedBox(width: NoboSpace.sm),
            Expanded(
              child: NoboButton(
                label: 'Cancel',
                variant: NoboButtonVariant.ghost,
                size: NoboButtonSize.small,
                onPressed: _busy ? null : () => Navigator.of(context).pop(),
              ),
            ),
          ],
        ),
      ],
    );
  }

  /// The sample value the web modal prints beside a survey column: the first
  /// data row's cell for that column.
  String _sampleFor(String header) {
    final int index = _headers!.indexOf(header);
    if (index == -1) return '';
    for (int i = 1; i < _rows.length; i++) {
      final List<String> row = _rows[i];
      if (index < row.length) {
        final String value = row[index].trim();
        if (value.isNotEmpty) return value;
      }
    }
    return '';
  }

  Widget _columnPicker({
    required String field,
    required String label,
    required List<({String value, String label})> options,
    required String placeholder,
    bool requiredField = false,
  }) {
    return _Picker(
      label: label,
      value: _map[field] ?? '',
      placeholder: placeholder,
      requiredField: requiredField,
      options: options,
      open: _open == field,
      onToggle: () => setState(() => _open = _open == field ? null : field),
      onChanged: (String value) => setState(() {
        _map[field] = value;
        _open = null;
      }),
    );
  }
}

/// One survey column with its sample value and a checkbox.
class _CustomColumnRow extends StatelessWidget {
  const _CustomColumnRow({
    required this.header,
    required this.sample,
    required this.checked,
    required this.onToggle,
  });

  final String header;
  final String sample;
  final bool checked;
  final VoidCallback onToggle;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Padding(
      padding: const EdgeInsets.only(top: 6),
      child: NoboCard(
        color: checked ? c.surface : c.surfaceSunken,
        padding: const EdgeInsets.symmetric(
          horizontal: NoboSpace.md,
          vertical: 10,
        ),
        onTap: onToggle,
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Icon(
              checked
                  ? Icons.check_box_rounded
                  : Icons.check_box_outline_blank_rounded,
              size: 17,
              color: checked ? c.primary : c.inkTertiary,
            ),
            const SizedBox(width: NoboSpace.sm),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Text(
                    header,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: NoboType.bodyStrong.copyWith(color: c.ink),
                  ),
                  if (sample.isNotEmpty) ...<Widget>[
                    const SizedBox(height: 2),
                    Text(
                      'Sample: $sample',
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: NoboType.micro.copyWith(
                        color: c.inkTertiary,
                        letterSpacing: 0,
                      ),
                    ),
                  ],
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// One previewed lead: the cleaned name, the cleaned phone, and what else will
/// be written.
class _PreviewLeadCard extends StatelessWidget {
  const _PreviewLeadCard({required this.lead, required this.index});

  final _CsvLead lead;
  final int index;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final String name = lead.name.trim();
    final bool named = name.isNotEmpty && name != 'Lead';
    final String? phone = lead.phone;

    return NoboCard(
      padding: const EdgeInsets.all(NoboSpace.md),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Text(
                '#$index',
                style: NoboType.micro.copyWith(color: c.inkTertiary),
              ),
              const SizedBox(width: NoboSpace.sm),
              Expanded(
                child: Text(
                  named ? name : 'Missing Name',
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: NoboType.bodyStrong.copyWith(
                    color: named ? c.ink : c.danger,
                    fontStyle: named ? null : FontStyle.italic,
                  ),
                ),
              ),
              NoboPill(
                label: '${lead.customFieldCount} FIELDS',
                tone: NoboPillTone.accent,
                dense: true,
              ),
            ],
          ),
          const SizedBox(height: 6),
          Row(
            children: <Widget>[
              Icon(
                phone == null ? Icons.error_outline_rounded : Icons.call_rounded,
                size: 13,
                color: phone == null ? c.danger : c.positive,
              ),
              const SizedBox(width: 4),
              Expanded(
                child: Text(
                  phone ?? 'Invalid / missing phone',
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: NoboType.caption.copyWith(
                    color: phone == null ? c.danger : c.positive,
                    fontWeight: FontWeight.w600,
                  ),
                ),
              ),
            ],
          ),
          if (lead.email != null || lead.city.isNotEmpty) ...<Widget>[
            const SizedBox(height: 2),
            Text(
              <String>[
                if (lead.email != null) lead.email!,
                if (lead.city.isNotEmpty) lead.city,
              ].join(' · '),
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: NoboType.caption.copyWith(color: c.inkSecondary),
            ),
          ],
        ],
      ),
    );
  }
}

// ---------------------------------------------------------------------------
// 2. Lead export — `components/DownloadLeadsModal.tsx`
// ---------------------------------------------------------------------------

/// Presents the export options and produces the CSV.
///
/// The web modal writes a `Blob` and clicks a synthetic `<a download>`; a phone
/// has no such download shelf, so the same byte-exact CSV is handed to the three
/// places a phone can put it: the clipboard, the share sheet as text, and the
/// share sheet as a real `.csv` file written to the app's temporary directory
/// (which is how "Save to Files"/Drive/Drive-Mail is reached on both platforms).
Future<void> showDownloadLeadsSheet({
  required BuildContext context,
  required WidgetRef ref,
  List<String>? leadIds,
}) async {
  await showNoboSheet<void>(
    context: context,
    expand: true,
    builder: (BuildContext ctx) =>
        _DownloadLeadsSheet(ref: ref, leadIds: leadIds),
  );
}

/// One column the exporter can produce — `DownloadLeadsModal`'s
/// `AVAILABLE_FIELDS`, in its order and with its default selection.
class _ExportField {
  const _ExportField(
    this.id,
    this.label,
    this.category, {
    this.defaultSelected = false,
  });

  final String id;
  final String label;
  final String category;
  final bool defaultSelected;
}

const List<_ExportField> _exportFields = <_ExportField>[
  _ExportField('name', 'Full Name', 'core', defaultSelected: true),
  _ExportField('phone', 'Phone Number', 'core', defaultSelected: true),
  _ExportField('email', 'Email Address', 'core', defaultSelected: true),
  _ExportField(
    'pipeline_stage',
    'Pipeline Stage / Status',
    'pipeline',
    defaultSelected: true,
  ),
  _ExportField(
    'assigned_to_name',
    'Assigned Agent Name',
    'pipeline',
    defaultSelected: true,
  ),
  _ExportField(
    'created_at',
    'Created Date & Time',
    'core',
    defaultSelected: true,
  ),
  _ExportField(
    'source',
    'Lead Source / Platform',
    'source',
    defaultSelected: true,
  ),
  _ExportField(
    'campaign_name',
    'Campaign, AdSet & Ad Details (Full Hierarchy)',
    'source',
    defaultSelected: true,
  ),
  _ExportField('campaign_only', 'Campaign Name Only', 'source'),
  _ExportField('adset_name', 'AdSet Name', 'source'),
  _ExportField('ad_name', 'Ad Name / Headline', 'source'),
  _ExportField('form_name', 'Meta Form Name', 'source', defaultSelected: true),
  _ExportField(
    'next_followup',
    'Next Follow-up Date',
    'actions',
    defaultSelected: true,
  ),
  _ExportField(
    'next_action_type',
    'Next Action Type',
    'actions',
    defaultSelected: true,
  ),
  _ExportField(
    'dnp_count',
    'DNP (Missed Call) Count',
    'actions',
    defaultSelected: true,
  ),
  _ExportField(
    'budget',
    'Budget / Requirement',
    'pipeline',
    defaultSelected: true,
  ),
  _ExportField('location', 'Location / City', 'core', defaultSelected: true),
  _ExportField('notes', 'Notes / Remarks', 'actions', defaultSelected: true),
  _ExportField(
    'booked_time',
    'Booked Appointment Time',
    'actions',
    defaultSelected: true,
  ),
  _ExportField(
    'csv_audience',
    'CSV Audience Tag',
    'source',
    defaultSelected: true,
  ),
  _ExportField('whatsapp_enabled', 'WhatsApp Enabled', 'other'),
  _ExportField('custom_fields', 'Custom Fields (Raw JSON)', 'other'),
  _ExportField('id', 'Lead System ID', 'other'),
];

String _categoryLabel(String category) => switch (category) {
  'core' => 'Core',
  'pipeline' => 'Pipeline',
  'source' => 'Source & campaign',
  'actions' => 'Follow-ups & actions',
  _ => 'Other',
};

/// The web page's `getLeadCampaignName`, used as the exporter's fallback for the
/// campaign columns when the lead row itself carries no name.
String _leadCampaignName(
  Map<String, dynamic> lead,
  List<NoboCampaign> campaigns,
) {
  final Map<String, dynamic> custom = _jsonMap(lead['custom_fields']);
  final Map<String, dynamic> origin = _jsonMap(custom['meta_ad_origin']);
  String adName() => _str(lead['ad_name']);
  final String ad = adName();

  String campaignById(String id) {
    if (id.isEmpty) return '';
    for (final NoboCampaign campaign in campaigns) {
      if (campaign.id == id || (campaign.metaCampaignId ?? '') == id) {
        return campaign.name;
      }
    }
    return '';
  }

  final String targetId = _str(lead['campaign_id']).isNotEmpty
      ? _str(lead['campaign_id'])
      : _str(origin['campaign_id']);
  final String matched = campaignById(targetId);
  if (matched.isNotEmpty) return matched;

  if (ad.contains(' / ')) {
    final String prefix = ad.split(' / ').first.trim().toLowerCase();
    for (final NoboCampaign campaign in campaigns) {
      if (campaign.name.trim().toLowerCase() == prefix) return campaign.name;
    }
  }

  for (final String candidate in <String>[
    _str(origin['campaign_name']),
    _str(lead['campaign_name']),
  ]) {
    if (candidate.isNotEmpty) return candidate;
  }

  if (ad.isNotEmpty) {
    return ad.contains(' / ') ? ad.split(' / ').first.trim() : ad;
  }

  for (final String candidate in <String>[
    _str(origin['ad_name']),
    _str(origin['headline']),
    _str(origin['product_name']),
    _str(custom['campaign_name']),
    _str(custom['ad_name']),
    _str(custom['source_detail']),
    _str(custom['referral_ad_title']),
    _str(lead['form_name']),
  ]) {
    if (candidate.isNotEmpty) return candidate;
  }

  if (_str(lead['source']).toLowerCase().contains('whatsapp')) {
    return 'WhatsApp Direct Message';
  }
  return '';
}

/// One export column for one lead — the web modal's `resolveFieldValue`.
String _fieldValue(
  Map<String, dynamic> lead,
  String fieldId, {
  required Map<String, String> agentNames,
  required List<NoboCampaign> campaigns,
}) {
  final Map<String, dynamic> custom = _jsonMap(lead['custom_fields']);
  final Map<String, dynamic> origin = _jsonMap(custom['meta_ad_origin']);

  String firstNonEmpty(List<Object?> values) {
    for (final Object? value in values) {
      final String text = _str(value);
      if (text.isNotEmpty) return text;
    }
    return '';
  }

  switch (fieldId) {
    case 'name':
      return _str(lead['name']);
    case 'phone':
      return _str(lead['phone']);
    case 'email':
      return _str(lead['email']);
    case 'pipeline_stage':
      final String stage = _str(lead['pipeline_stage']);
      if (stage.isNotEmpty) return stage;
      final String status = _str(lead['status']);
      return status.isNotEmpty ? status : 'New Lead';
    case 'assigned_to_name':
      final String agent = _str(lead['assigned_to']);
      if (agent.isEmpty) return 'Unassigned';
      final String name = agentNames[agent] ?? '';
      return name.isEmpty ? 'Assigned Agent' : name;
    case 'created_at':
      return _stamp(
        _str(lead['facebook_created_at']).isNotEmpty
            ? lead['facebook_created_at']
            : lead['created_at'],
      );
    case 'source':
      return _str(lead['source']).isNotEmpty
          ? _str(lead['source'])
          : (_str(lead['form_name']).isNotEmpty ? 'Meta Lead Ads' : 'CRM');
    case 'campaign_name':
      String campaign = '';
      final String campaignId = _str(lead['campaign_id']);
      if (campaignId.isNotEmpty) {
        for (final NoboCampaign row in campaigns) {
          if (row.id == campaignId || (row.metaCampaignId ?? '') == campaignId) {
            campaign = row.name;
            break;
          }
        }
      }
      if (campaign.isEmpty) {
        campaign = firstNonEmpty(<Object?>[
          origin['campaign_name'],
          lead['campaign_name'],
          custom['campaign_name'],
        ]);
      }
      final String adset = firstNonEmpty(<Object?>[
        origin['adset_name'],
        lead['adset_name'],
        custom['adset_name'],
      ]);
      final String ad = firstNonEmpty(<Object?>[
        origin['ad_name'],
        origin['headline'],
        lead['ad_name'],
        custom['ad_name'],
        custom['referral_ad_title'],
      ]);

      final List<String> parts = <String>[
        if (campaign.isNotEmpty) 'Campaign: $campaign',
        if (adset.isNotEmpty) 'AdSet: $adset',
        if (ad.isNotEmpty && ad.toLowerCase() != campaign.toLowerCase())
          'Ad: $ad',
      ];
      if (parts.isNotEmpty) return parts.join(' | ');

      final String fallback = firstNonEmpty(<Object?>[
        _leadCampaignName(lead, campaigns),
        lead['ad_name'],
        lead['campaign_name'],
      ]);
      return fallback.isEmpty ? '' : 'Campaign: $fallback';
    case 'campaign_only':
      final String campaign = firstNonEmpty(<Object?>[
        () {
          final String id = _str(lead['campaign_id']);
          for (final NoboCampaign row in campaigns) {
            if (row.id == id || (row.metaCampaignId ?? '') == id) return row.name;
          }
          return '';
        }(),
        origin['campaign_name'],
        lead['campaign_name'],
        custom['campaign_name'],
      ]);
      if (campaign.isNotEmpty) return campaign;
      return firstNonEmpty(<Object?>[
        _leadCampaignName(lead, campaigns),
        lead['campaign_name'],
      ]);
    case 'adset_name':
      return firstNonEmpty(<Object?>[
        origin['adset_name'],
        lead['adset_name'],
        custom['adset_name'],
      ]);
    case 'ad_name':
      return firstNonEmpty(<Object?>[
        origin['ad_name'],
        origin['headline'],
        lead['ad_name'],
        custom['ad_name'],
        custom['referral_ad_title'],
      ]);
    case 'form_name':
      return firstNonEmpty(<Object?>[lead['form_name'], custom['form_name']]);
    case 'next_followup':
      return _stamp(
        firstNonEmpty(<Object?>[
              lead['next_action_date'],
              lead['next_followup'],
            ]).isNotEmpty
            ? (_str(lead['next_action_date']).isNotEmpty
                  ? lead['next_action_date']
                  : lead['next_followup'])
            : custom['next_action_date'],
      );
    case 'next_action_type':
      return firstNonEmpty(<Object?>[
        lead['next_action_type'],
        custom['next_action_type'],
        lead['last_followup_type'],
      ]);
    case 'dnp_count':
      int count = _asInt(lead['dnp_count']) ?? 0;
      if (count == 0) count = _asInt(custom['dnp_count']) ?? 0;
      return '$count';
    case 'budget':
      return firstNonEmpty(<Object?>[lead['budget'], custom['budget']]);
    case 'location':
      return firstNonEmpty(<Object?>[
        custom['location'],
        custom['city'],
        custom['area'],
      ]);
    case 'notes':
      return firstNonEmpty(<Object?>[
        lead['notes'],
        custom['notes'],
        custom['latest_call_notes'],
      ]);
    case 'booked_time':
      return _stamp(
        firstNonEmpty(<Object?>[
          lead['booked_time'],
          custom['booked_time'],
          custom['appointment_time'],
        ]),
      );
    case 'csv_audience':
      return _str(lead['csv_audience']);
    case 'whatsapp_enabled':
      final Object? raw = lead['whatsapp_enabled'];
      final bool on = raw == true || _str(raw).toLowerCase() == 'true';
      return on ? 'Yes' : 'No';
    case 'custom_fields':
      return custom.isEmpty ? '' : jsonEncode(custom);
    case 'id':
      return _str(lead['id']);
    default:
      return _str(lead[fieldId]);
  }
}

class _DownloadLeadsSheet extends StatefulWidget {
  const _DownloadLeadsSheet({required this.ref, this.leadIds});

  final WidgetRef ref;
  final List<String>? leadIds;

  @override
  State<_DownloadLeadsSheet> createState() => _DownloadLeadsSheetState();
}

class _DownloadLeadsSheetState extends State<_DownloadLeadsSheet> {
  final TextEditingController _search = TextEditingController();
  final TextEditingController _limit = TextEditingController();

  bool _loading = true;
  String? _error;
  List<Map<String, dynamic>> _leads = const <Map<String, dynamic>>[];
  Map<String, String> _agentNames = const <String, String>{};
  List<NoboCampaign> _campaigns = const <NoboCampaign>[];

  // Filters — the web modal's own set, minus the two that need the team and
  // campaign tables joined in (the assigned-agent and campaign multi-selects).
  Set<String> _stages = <String>{};
  Set<String> _sources = <String>{};
  String _dateRange = 'ALL';
  DateTime? _startDate;
  DateTime? _endDate;
  String _csvAudience = 'ALL';
  String _dnp = 'ALL';
  String _nextAction = 'ALL';
  String _actionType = 'ALL';
  String? _open;

  Set<String> _fields = <String>{
    for (final _ExportField field in _exportFields)
      if (field.defaultSelected) field.id,
  };
  bool _sharing = false;

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  @override
  void dispose() {
    _search.dispose();
    _limit.dispose();
    super.dispose();
  }

  bool get _scoped => widget.leadIds != null;

  String get _fileName {
    final DateTime now = DateTime.now();
    final String stamp = DateFormat('yyyy-MM-dd').format(now);
    final String time = DateFormat('HHmm').format(now);
    return 'Leads_Export_${stamp}_$time.csv';
  }

  // ---- Loading -----------------------------------------------------------

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _error = null;
    });

    // Demo mode has no `leads` table behind it, so the sheet exports the seeded
    // rows the CRM is showing — otherwise the exporter would be dead on the one
    // build a reviewer can always run.
    if (widget.ref.read(demoModeProvider)) {
      final List<LeadSeed> seeds =
          widget.ref.read(leadsProvider).value ?? const <LeadSeed>[];
      final List<Map<String, dynamic>> rows = <Map<String, dynamic>>[
        for (final LeadSeed seed in seeds)
          if (widget.leadIds == null || widget.leadIds!.contains(seed.id))
            <String, dynamic>{
              'id': seed.id,
              'name': seed.name,
              'phone': seed.phone,
              'pipeline_stage': seed.stage,
              'status': seed.stage,
              'source': seed.source,
              'created_at': seed.createdAt?.toUtc().toIso8601String(),
              'next_followup': seed.nextFollowup?.toUtc().toIso8601String(),
              'property_id': seed.projectId,
              'notes': seed.notes,
              'dnp_count': seed.dnp,
              'last_call_status': seed.lastCallStatus,
            },
      ];
      rows.sort((Map<String, dynamic> a, Map<String, dynamic> b) {
        final String left = _str(a['created_at']);
        final String right = _str(b['created_at']);
        return right.compareTo(left);
      });
      if (!mounted) return;
      setState(() {
        _leads = rows;
        _loading = false;
      });
      return;
    }

    final List<String>? ids = widget.leadIds;
    if (ids != null && ids.isEmpty) {
      setState(() {
        _leads = const <Map<String, dynamic>>[];
        _loading = false;
      });
      return;
    }

    try {
      final WorkspaceRepository repo = widget.ref.read(
        workspaceRepositoryProvider,
      );
      final List<Map<String, dynamic>> rows = await repo.leadExportRows(
        ids: ids,
      );

      Map<String, String> names = const <String, String>{};
      final Set<String> agents = <String>{
        for (final Map<String, dynamic> row in rows)
          if (_str(row['assigned_to']).isNotEmpty) _str(row['assigned_to']),
      };
      if (agents.isNotEmpty) names = await repo.profileNames(agents);

      // The campaign table is only needed to resolve a renamed campaign, so a
      // refused read leaves the lead's own campaign name in place.
      List<NoboCampaign> campaigns = const <NoboCampaign>[];
      try {
        campaigns = await widget.ref.read(campaignsProvider.future);
      } catch (_) {
        campaigns = const <NoboCampaign>[];
      }

      if (!mounted) return;
      setState(() {
        _leads = rows;
        _agentNames = names;
        _campaigns = campaigns;
        _loading = false;
      });
    } on NoboFailure catch (e) {
      if (!mounted) return;
      setState(() {
        _loading = false;
        _error = e.message;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _loading = false;
        _error =
            'Your leads could not be read. Check your connection and try again.';
      });
    }
  }

  // ---- Filtering ---------------------------------------------------------

  List<String> get _stageOptions {
    final Set<String> found = <String>{..._webStages};
    for (final Map<String, dynamic> lead in _leads) {
      final String stage = _str(lead['pipeline_stage']).isNotEmpty
          ? _str(lead['pipeline_stage'])
          : _str(lead['status']);
      if (stage.isNotEmpty) found.add(stage);
    }
    final List<String> out = found.toList(growable: false)..sort();
    return out;
  }

  List<String> get _sourceOptions => (<String>{
    for (final Map<String, dynamic> lead in _leads)
      for (final String value in <String>[
        _str(lead['form_name']),
        _str(lead['source']),
      ])
        if (value.isNotEmpty) value,
  }.toList(growable: false)..sort());

  List<String> get _audienceOptions => (<String>{
    for (final Map<String, dynamic> lead in _leads)
      if (_str(lead['csv_audience']).isNotEmpty) _str(lead['csv_audience']),
  }.toList(growable: false)..sort());

  bool _stageMatches(Map<String, dynamic> lead) {
    if (_stages.isEmpty) return true;
    final String status = _str(lead['status']).toLowerCase();
    final String stage = _str(lead['pipeline_stage']).toLowerCase();
    final String value = status.isNotEmpty ? status : stage;
    for (final String selected in _stages) {
      final String target = selected.toLowerCase();
      if (status == target || stage == target) return true;
      if (target == 'new lead' &&
          const <String>[
            'new lead',
            'new',
            'fresh',
            'uncontacted',
            '',
          ].contains(value)) {
        return true;
      }
      if (target == 'requirement taken' &&
          const <String>[
            'requirement taken',
            'requirement',
            'contacted',
            'qualified',
          ].contains(value)) {
        return true;
      }
      if (target == 'visit done' &&
          const <String>[
            'visit done',
            'visited',
            'site visit done',
          ].contains(value)) {
        return true;
      }
      if (target == 'lost/ni' &&
          const <String>[
            'lost/ni',
            'lost',
            'ni',
            'not interested',
            'unqualified',
          ].contains(value)) {
        return true;
      }
    }
    return false;
  }

  bool _createdInRange(Map<String, dynamic> lead) {
    if (_dateRange == 'ALL') return true;
    final String raw = _str(lead['facebook_created_at']).isNotEmpty
        ? _str(lead['facebook_created_at'])
        : _str(lead['created_at']);
    final DateTime? at = DateTime.tryParse(raw)?.toLocal();
    if (at == null) return false;

    final DateTime now = DateTime.now();
    final DateTime today = DateTime(now.year, now.month, now.day);
    return switch (_dateRange) {
      'TODAY' => !at.isBefore(today),
      'YESTERDAY' =>
        !at.isBefore(today.subtract(const Duration(days: 1))) &&
            at.isBefore(today),
      'LAST_7_DAYS' => at.isAfter(
        now.subtract(const Duration(days: 7)),
      ),
      'LAST_30_DAYS' => at.isAfter(
        now.subtract(const Duration(days: 30)),
      ),
      'THIS_MONTH' => !at.isBefore(DateTime(now.year, now.month)),
      'LAST_MONTH' =>
        !at.isBefore(DateTime(now.year, now.month - 1)) &&
            at.isBefore(DateTime(now.year, now.month)),
      'CUSTOM' => () {
        final DateTime? start = _startDate;
        final DateTime? end = _endDate;
        if (start != null && at.isBefore(DateTime(start.year, start.month, start.day))) {
          return false;
        }
        if (end != null &&
            at.isAfter(
              DateTime(end.year, end.month, end.day, 23, 59, 59, 999),
            )) {
          return false;
        }
        return true;
      }(),
      _ => true,
    };
  }

  bool _dnpMatches(Map<String, dynamic> lead) {
    if (_dnp == 'ALL') return true;
    final Map<String, dynamic> custom = _jsonMap(lead['custom_fields']);
    int count = _asInt(lead['dnp_count']) ?? 0;
    if (count == 0) count = _asInt(custom['dnp_count']) ?? 0;
    return switch (_dnp) {
      'NO_DNP' => count == 0,
      'DNP_ONLY' => count > 0,
      'DNP_1' => count == 1,
      'DNP_2' => count == 2,
      'DNP_3PLUS' => count >= 3,
      _ => true,
    };
  }

  bool _nextActionMatches(Map<String, dynamic> lead) {
    if (_nextAction == 'ALL') return true;
    final Map<String, dynamic> custom = _jsonMap(lead['custom_fields']);
    final String raw =
        _str(lead['next_action_date']).isNotEmpty
        ? _str(lead['next_action_date'])
        : (_str(lead['next_followup']).isNotEmpty
              ? _str(lead['next_followup'])
              : _str(custom['next_action_date']));
    final DateTime? at = DateTime.tryParse(raw)?.toLocal();
    final DateTime now = DateTime.now();
    final DateTime today = DateTime(now.year, now.month, now.day);
    final DateTime tomorrow = today.add(const Duration(days: 1));

    return switch (_nextAction) {
      'HAS_ACTION' => at != null,
      'NO_ACTION' => at == null,
      'TODAY' => at != null && !at.isBefore(today) && at.isBefore(tomorrow),
      'OVERDUE' => at != null && at.isBefore(today),
      'UPCOMING' => at != null && !at.isBefore(tomorrow),
      _ => true,
    };
  }

  bool _actionTypeMatches(Map<String, dynamic> lead) {
    if (_actionType == 'ALL') return true;
    final Map<String, dynamic> custom = _jsonMap(lead['custom_fields']);
    final String value = <String>[
      _str(lead['next_action_type']),
      _str(custom['next_action_type']),
      _str(lead['last_followup_type']),
    ].firstWhere((String candidate) => candidate.isNotEmpty, orElse: () => 'Call');
    return value.toLowerCase() == _actionType.toLowerCase();
  }

  List<Map<String, dynamic>> get _matching {
    final String query = _search.text.trim().toLowerCase();
    final List<Map<String, dynamic>> out = <Map<String, dynamic>>[];
    for (final Map<String, dynamic> lead in _leads) {
      if (query.isNotEmpty) {
        final String name = _str(lead['name']).toLowerCase();
        final String phone = _str(lead['phone']);
        final String email = _str(lead['email']).toLowerCase();
        if (!name.contains(query) &&
            !phone.contains(query) &&
            !email.contains(query)) {
          continue;
        }
      }
      if (!_stageMatches(lead)) continue;
      if (!_createdInRange(lead)) continue;
      if (_sources.isNotEmpty) {
        final String form = _str(lead['form_name']).toLowerCase();
        final String source = _str(lead['source']).toLowerCase();
        bool matched = false;
        for (final String selected in _sources) {
          final String target = selected.toLowerCase();
          if (form == target || source == target) matched = true;
        }
        if (!matched) continue;
      }
      if (_csvAudience != 'ALL' &&
          _str(lead['csv_audience']).toLowerCase() !=
              _csvAudience.toLowerCase()) {
        continue;
      }
      if (!_dnpMatches(lead)) continue;
      if (!_nextActionMatches(lead)) continue;
      if (!_actionTypeMatches(lead)) continue;
      out.add(lead);
    }
    return out;
  }

  List<Map<String, dynamic>> get _exportRows {
    final List<Map<String, dynamic>> matching = _matching;
    final int limit = int.tryParse(_limit.text.trim()) ?? 0;
    if (limit > 0 && limit < matching.length) {
      return matching.sublist(0, limit);
    }
    return matching;
  }

  List<_ExportField> get _activeFields => <_ExportField>[
    for (final _ExportField field in _exportFields)
      if (_fields.contains(field.id)) field,
  ];

  // ---- The CSV -----------------------------------------------------------

  /// The web exporter's byte layout, reproduced: a UTF-8 BOM so Excel opens it
  /// as UTF-8, `\r\n` line ends, every cell quoted, and the phone column written
  /// as `="…"` so Excel keeps a 12-digit number instead of turning it into
  /// `9.17E+11`.
  String _buildCsv(List<Map<String, dynamic>> rows) {
    final List<_ExportField> active = _activeFields;
    final String headerRow = active
        .map((_ExportField field) => _csvCell(field.label))
        .join(',');

    final List<String> lines = <String>[];
    for (final Map<String, dynamic> lead in rows) {
      final List<String> cells = <String>[];
      for (final _ExportField field in active) {
        final String value = _fieldValue(
          lead,
          field.id,
          agentNames: _agentNames,
          campaigns: _campaigns,
        );
        if (field.id == 'phone') {
          final String clean = value.trim();
          cells.add(
            clean.isEmpty ? '""' : '"=""${clean.replaceAll('"', '""')}"""',
          );
        } else {
          cells.add(_csvCell(value));
        }
      }
      lines.add(cells.join(','));
    }
    return '\uFEFF${<String>[headerRow, ...lines].join('\r\n')}';
  }

  Future<void> _copyCsv() async {
    final List<Map<String, dynamic>> rows = _exportRows;
    if (_fields.isEmpty) {
      _toast(context, 'Select at least one field to export.');
      return;
    }
    if (rows.isEmpty) {
      _toast(context, 'No leads match these filters.');
      return;
    }
    try {
      await Clipboard.setData(ClipboardData(text: _buildCsv(rows)));
      if (!mounted) return;
      _toast(
        context,
        'Copied ${rows.length} leads · ${_fields.length} columns as CSV text.',
      );
    } catch (_) {
      if (!mounted) return;
      _toast(context, 'The clipboard is not available on this device.');
    }
  }

  Future<void> _shareText() async {
    final List<Map<String, dynamic>> rows = _exportRows;
    if (rows.isEmpty) {
      _toast(context, 'No leads match these filters.');
      return;
    }
    setState(() => _sharing = true);
    try {
      await SharePlus.instance.share(
        ShareParams(
          text: _buildCsv(rows),
          subject: _fileName,
        ),
      );
      if (!mounted) return;
      setState(() => _sharing = false);
    } catch (_) {
      if (!mounted) return;
      setState(() => _sharing = false);
      _toast(context, 'The share sheet could not be opened.');
    }
  }

  /// The "download" itself: the same CSV written to a real `.csv` file in the
  /// app's temporary directory and handed to the share sheet, which is where
  /// Files, Drive, mail and AirDrop live. No ZIP: the web exporter never makes
  /// one either — a single CSV with a BOM is the whole artefact.
  Future<void> _shareFile() async {
    final List<Map<String, dynamic>> rows = _exportRows;
    if (rows.isEmpty) {
      _toast(context, 'No leads match these filters.');
      return;
    }
    setState(() => _sharing = true);
    try {
      final Directory dir = await getTemporaryDirectory();
      final File file = File('${dir.path}/$_fileName');
      await file.writeAsString(_buildCsv(rows), encoding: utf8);
      await SharePlus.instance.share(
        ShareParams(
          files: <XFile>[XFile(file.path, mimeType: 'text/csv')],
          subject: _fileName,
        ),
      );
      if (!mounted) return;
      setState(() => _sharing = false);
    } catch (_) {
      if (!mounted) return;
      setState(() => _sharing = false);
      _toast(
        context,
        'The CSV file could not be written. Copy or share the text instead.',
      );
    }
  }

  // ---- Build -------------------------------------------------------------

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return SafeArea(
      top: false,
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          NoboSheetHeader(
            title: 'Export CRM Leads',
            subtitle:
                'Download filtered leads with custom field selection & '
                'quantity limits',
            trailing: const NoboPill(
              label: 'CSV / EXCEL',
              tone: NoboPillTone.brand,
              dense: true,
            ),
            onClose: () => Navigator.of(context).pop(),
          ),
          Divider(height: 1, color: c.hairline),
          Flexible(child: _body(context)),
        ],
      ),
    );
  }

  Widget _body(BuildContext context) {
    if (_loading) {
      return const SizedBox(
        height: 260,
        child: NoboLoading(label: 'Reading your leads…'),
      );
    }
    final String? error = _error;
    if (error != null) {
      return SizedBox(
        height: 280,
        child: NoboErrorState(error: error, onRetry: () => unawaited(_load())),
      );
    }
    if (_leads.isEmpty) {
      return NoboEmptyState(
        icon: Icons.people_outline_rounded,
        title: _scoped ? 'Nothing selected to export' : 'No leads to export yet',
        message: _scoped
            ? 'Pick at least one lead in the CRM, or export the whole '
                  'pipeline instead.'
            : 'Leads appear here as soon as this workspace has any. Import a '
                  'CSV, sync a Meta form, or add a lead by hand.',
        actionLabel: 'Reload',
        onAction: () => unawaited(_load()),
      );
    }
    return _buildForm(context);
  }

  Widget _buildForm(BuildContext context) {
    final NoboColors c = context.nobo;
    final List<Map<String, dynamic>> matching = _matching;
    final List<Map<String, dynamic>> rows = _exportRows;
    final List<String> audiences = _audienceOptions;
    final List<String> sources = _sourceOptions;

    return ListView(
      padding: EdgeInsets.fromLTRB(
        NoboSpace.gutter,
        0,
        NoboSpace.gutter,
        NoboSpace.xl + MediaQuery.viewInsetsOf(context).bottom,
      ),
      children: <Widget>[
        Padding(
          padding: const EdgeInsets.only(top: NoboSpace.base),
          child: NoboCard(
            color: c.positiveWash,
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Row(
                  children: <Widget>[
                    Icon(
                      Icons.check_circle_outline_rounded,
                      size: 16,
                      color: c.positive,
                    ),
                    const SizedBox(width: 6),
                    Expanded(
                      child: Text(
                        '${matching.length} leads match filters',
                        style: NoboType.bodyStrong.copyWith(color: c.positive),
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 4),
                Text(
                  _scoped
                      ? 'Scoped to the ${widget.leadIds!.length} leads you '
                            'selected in the CRM view.'
                      : 'Filtering all ${_leads.length} leads in this '
                            'workspace.',
                  style: NoboType.caption.copyWith(
                    color: c.inkSecondary,
                    height: 1.45,
                  ),
                ),
              ],
            ),
          ),
        ),

        // 1. Filters.
        const NoboSectionHeader(
          title: '1. Filter Leads to Download',
          eyebrow: 'Leave a filter alone to include everything',
          padding: EdgeInsets.only(top: NoboSpace.lg, bottom: NoboSpace.sm),
        ),
        NoboTextField(
          controller: _search,
          hint: 'Search by name, phone number or email…',
          prefixIcon: Icons.search_rounded,
          onChanged: (String _) => setState(() {}),
        ),
        const SizedBox(height: NoboSpace.md),
        _FilterChipGroup(
          label: 'Pipeline Stage',
          allLabel: 'All pipeline stages',
          options: _stageOptions,
          selected: _stages,
          onToggle: (String value) => setState(() {
            if (_stages.contains(value)) {
              _stages.remove(value);
            } else {
              _stages.add(value);
            }
          }),
          onAll: () => setState(() => _stages = <String>{}),
        ),
        const SizedBox(height: NoboSpace.md),
        _FilterChipGroup(
          label: 'Lead Source / Form',
          allLabel: 'All sources & forms',
          options: sources,
          selected: _sources,
          onToggle: (String value) => setState(() {
            if (_sources.contains(value)) {
              _sources.remove(value);
            } else {
              _sources.add(value);
            }
          }),
          onAll: () => setState(() => _sources = <String>{}),
        ),
        const SizedBox(height: NoboSpace.md),
        _Picker(
          label: 'Created date range',
          value: _dateRange,
          placeholder: 'All time',
          options: const <({String value, String label})>[
            (value: 'ALL', label: 'All time'),
            (value: 'TODAY', label: 'Created today'),
            (value: 'YESTERDAY', label: 'Created yesterday'),
            (value: 'LAST_7_DAYS', label: 'Last 7 days'),
            (value: 'LAST_30_DAYS', label: 'Last 30 days'),
            (value: 'THIS_MONTH', label: 'This month'),
            (value: 'LAST_MONTH', label: 'Last month'),
            (value: 'CUSTOM', label: 'Custom date range…'),
          ],
          open: _open == 'date',
          onToggle: () => setState(() => _open = _open == 'date' ? null : 'date'),
          onChanged: (String value) => setState(() {
            _dateRange = value;
            _open = null;
          }),
        ),
        if (_dateRange == 'CUSTOM') ...<Widget>[
          const SizedBox(height: NoboSpace.md),
          Row(
            children: <Widget>[
              Expanded(
                child: _DateButton(
                  label: 'Start date',
                  value: _startDate,
                  onTap: () => unawaited(_pickDay(isStart: true)),
                ),
              ),
              const SizedBox(width: NoboSpace.sm),
              Expanded(
                child: _DateButton(
                  label: 'End date',
                  value: _endDate,
                  onTap: () => unawaited(_pickDay(isStart: false)),
                ),
              ),
            ],
          ),
        ],
        if (audiences.isNotEmpty) ...<Widget>[
          const SizedBox(height: NoboSpace.md),
          _Picker(
            label: 'CSV audience',
            value: _csvAudience,
            placeholder: 'All CSV audiences',
            options: <({String value, String label})>[
              (value: 'ALL', label: 'All CSV audiences'),
              for (final String audience in audiences)
                (value: audience, label: audience),
            ],
            open: _open == 'audience',
            onToggle: () => setState(
              () => _open = _open == 'audience' ? null : 'audience',
            ),
            onChanged: (String value) => setState(() {
              _csvAudience = value;
              _open = null;
            }),
          ),
        ],
        const SizedBox(height: NoboSpace.md),
        _Picker(
          label: 'DNP (missed call) status',
          value: _dnp,
          placeholder: 'All leads',
          options: const <({String value, String label})>[
            (value: 'ALL', label: 'All leads (no DNP filter)'),
            (value: 'NO_DNP', label: 'Clean leads (0 DNPs)'),
            (value: 'DNP_ONLY', label: 'Any DNP (1+ missed calls)'),
            (value: 'DNP_1', label: '1 DNP'),
            (value: 'DNP_2', label: '2 DNPs'),
            (value: 'DNP_3PLUS', label: '3+ DNPs'),
          ],
          open: _open == 'dnp',
          onToggle: () => setState(() => _open = _open == 'dnp' ? null : 'dnp'),
          onChanged: (String value) => setState(() {
            _dnp = value;
            _open = null;
          }),
        ),
        const SizedBox(height: NoboSpace.md),
        _Picker(
          label: 'Scheduled next action',
          value: _nextAction,
          placeholder: 'All leads',
          options: const <({String value, String label})>[
            (value: 'ALL', label: 'All leads'),
            (value: 'TODAY', label: 'Action due today'),
            (value: 'OVERDUE', label: 'Overdue actions'),
            (value: 'UPCOMING', label: 'Upcoming actions'),
            (value: 'HAS_ACTION', label: 'Has any scheduled action'),
            (value: 'NO_ACTION', label: 'No scheduled action'),
          ],
          open: _open == 'next',
          onToggle: () => setState(() => _open = _open == 'next' ? null : 'next'),
          onChanged: (String value) => setState(() {
            _nextAction = value;
            _open = null;
          }),
        ),
        const SizedBox(height: NoboSpace.md),
        _Picker(
          label: 'Action type',
          value: _actionType,
          placeholder: 'All action types',
          options: <({String value, String label})>[
            (value: 'ALL', label: 'All action types'),
            for (final String type in _actionTypes) (value: type, label: type),
          ],
          open: _open == 'action',
          onToggle: () =>
              setState(() => _open = _open == 'action' ? null : 'action'),
          onChanged: (String value) => setState(() {
            _actionType = value;
            _open = null;
          }),
        ),
        const SizedBox(height: NoboSpace.sm),
        Align(
          alignment: Alignment.centerLeft,
          child: _Chip(
            label: 'Clear filters',
            icon: Icons.restart_alt_rounded,
            onTap: _clearFilters,
          ),
        ),

        // 2. Quantity limit.
        const NoboSectionHeader(
          title: '2. Number of Leads to Download',
          eyebrow: 'Leave blank or 0 to export every match',
          padding: EdgeInsets.only(top: NoboSpace.lg, bottom: NoboSpace.sm),
        ),
        NoboTextField(
          controller: _limit,
          hint: 'All (${matching.length} leads)',
          keyboardType: TextInputType.number,
          onChanged: (String _) => setState(() {}),
        ),
        const SizedBox(height: NoboSpace.sm),
        Wrap(
          spacing: 6,
          runSpacing: 6,
          children: <Widget>[
            _Chip(
              label: 'All (${matching.length})',
              selected: (int.tryParse(_limit.text.trim()) ?? 0) == 0,
              onTap: () => setState(_limit.clear),
            ),
            for (final int quantity in const <int>[50, 100, 250, 500, 1000])
              if (quantity <= matching.length || matching.isEmpty)
                _Chip(
                  label: 'Top $quantity',
                  selected:
                      (int.tryParse(_limit.text.trim()) ?? 0) == quantity,
                  onTap: () =>
                      setState(() => _limit.text = quantity.toString()),
                ),
          ],
        ),

        // 3. Fields.
        NoboSectionHeader(
          title: '3. Select Fields to Include in CSV',
          eyebrow: '${_fields.length} of ${_exportFields.length} fields selected',
          action: _fields.length == _exportFields.length
              ? 'Deselect all'
              : 'Select all',
          onAction: () => setState(() {
            _fields = _fields.length == _exportFields.length
                ? <String>{}
                : <String>{for (final _ExportField f in _exportFields) f.id};
          }),
          padding: const EdgeInsets.only(top: NoboSpace.lg, bottom: NoboSpace.sm),
        ),
        for (final String category in const <String>[
          'core',
          'pipeline',
          'source',
          'actions',
          'other',
        ]) ...<Widget>[
          Padding(
            padding: const EdgeInsets.only(top: 2, bottom: 4),
            child: Text(
              _categoryLabel(category).toUpperCase(),
              style: NoboType.micro.copyWith(color: c.inkTertiary),
            ),
          ),
          Wrap(
            spacing: 6,
            runSpacing: 6,
            children: <Widget>[
              for (final _ExportField field in _exportFields)
                if (field.category == category)
                  _Chip(
                    label: field.label,
                    selected: _fields.contains(field.id),
                    onTap: () => setState(() {
                      if (_fields.contains(field.id)) {
                        _fields.remove(field.id);
                      } else {
                        _fields.add(field.id);
                      }
                    }),
                  ),
            ],
          ),
          const SizedBox(height: NoboSpace.sm),
        ],

        // 4. Output.
        const NoboSectionHeader(
          title: '4. Get the CSV',
          eyebrow: 'No file manager on a phone — copy, share text, or save',
          padding: EdgeInsets.only(top: NoboSpace.lg, bottom: NoboSpace.sm),
        ),
        NoboCard(
          color: c.surfaceSunken,
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Text(
                _fileName,
                style: NoboType.bodyStrong.copyWith(color: c.ink),
              ),
              const SizedBox(height: 2),
              Text(
                '${rows.length} leads · ${_fields.length} columns · UTF-8 CSV '
                'with Excel-safe phone numbers',
                style: NoboType.caption.copyWith(color: c.inkSecondary),
              ),
            ],
          ),
        ),
        const SizedBox(height: NoboSpace.md),
        NoboButton(
          label: 'Copy CSV to clipboard',
          icon: Icons.content_copy_rounded,
          variant: NoboButtonVariant.tonal,
          expand: true,
          onPressed: rows.isEmpty ? null : () => unawaited(_copyCsv()),
        ),
        const SizedBox(height: NoboSpace.sm),
        NoboButton(
          label: 'Share CSV as text',
          icon: Icons.ios_share_rounded,
          expand: true,
          loading: _sharing,
          onPressed: rows.isEmpty || _sharing ? null : () => unawaited(_shareText()),
        ),
        const SizedBox(height: NoboSpace.sm),
        NoboButton(
          label: 'Save / share the .csv file',
          icon: Icons.save_alt_rounded,
          variant: NoboButtonVariant.outline,
          expand: true,
          onPressed: rows.isEmpty || _sharing ? null : () => unawaited(_shareFile()),
        ),

        if (rows.isEmpty) ...<Widget>[
          const SizedBox(height: NoboSpace.base),
          NoboEmptyState(
            compact: true,
            icon: Icons.filter_alt_off_rounded,
            title: 'No leads match these filters',
            message:
                'Nothing in this view matches the filters above, so there is '
                'nothing to write into the CSV yet.',
            actionLabel: 'Clear filters',
            onAction: _clearFilters,
          ),
        ],

        const SizedBox(height: NoboSpace.lg),
        NoboButton(
          label: 'Cancel',
          variant: NoboButtonVariant.ghost,
          expand: true,
          onPressed: () => Navigator.of(context).pop(),
        ),
      ],
    );
  }

  void _clearFilters() {
    setState(() {
      _search.clear();
      _stages = <String>{};
      _sources = <String>{};
      _dateRange = 'ALL';
      _startDate = null;
      _endDate = null;
      _csvAudience = 'ALL';
      _dnp = 'ALL';
      _nextAction = 'ALL';
      _actionType = 'ALL';
      _limit.clear();
      _open = null;
    });
  }

  Future<void> _pickDay({required bool isStart}) async {
    final DateTime now = DateTime.now();
    final DateTime seed = (isStart ? _startDate : _endDate) ?? now;
    final DateTime? picked = await showDatePicker(
      context: context,
      initialDate: seed,
      firstDate: DateTime(now.year - 5),
      lastDate: DateTime(now.year + 1),
    );
    if (picked == null) return;
    setState(() {
      if (isStart) {
        _startDate = picked;
      } else {
        _endDate = picked;
      }
    });
  }
}

/// A label plus a chip per option, with an "all" chip that clears the set.
class _FilterChipGroup extends StatelessWidget {
  const _FilterChipGroup({
    required this.label,
    required this.allLabel,
    required this.options,
    required this.selected,
    required this.onToggle,
    required this.onAll,
  });

  final String label;
  final String allLabel;
  final List<String> options;
  final Set<String> selected;
  final ValueChanged<String> onToggle;
  final VoidCallback onAll;

  @override
  Widget build(BuildContext context) {
    if (options.isEmpty) return const SizedBox.shrink();
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        _FieldLabel(label: label),
        Wrap(
          spacing: 6,
          runSpacing: 6,
          children: <Widget>[
            _Chip(
              label: allLabel,
              selected: selected.isEmpty,
              onTap: onAll,
            ),
            for (final String option in options)
              _Chip(
                label: option,
                selected: selected.contains(option),
                onTap: () => onToggle(option),
              ),
          ],
        ),
      ],
    );
  }
}

/// A single date with the platform's own picker behind it.
class _DateButton extends StatelessWidget {
  const _DateButton({
    required this.label,
    required this.value,
    required this.onTap,
  });

  final String label;
  final DateTime? value;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final DateTime? current = value;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        _FieldLabel(label: label),
        NoboCard(
          color: c.surfaceSunken,
          padding: const EdgeInsets.symmetric(
            horizontal: NoboSpace.md,
            vertical: 12,
          ),
          onTap: onTap,
          child: Row(
            children: <Widget>[
              Icon(
                Icons.event_rounded,
                size: 14,
                color: current == null ? c.inkTertiary : c.primary,
              ),
              const SizedBox(width: 6),
              Expanded(
                child: Text(
                  current == null
                      ? 'Any'
                      : DateFormat('d MMM yyyy').format(current),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: NoboType.label.copyWith(
                    color: current == null ? c.inkTertiary : c.ink,
                  ),
                ),
              ),
            ],
          ),
        ),
      ],
    );
  }
}

// ---------------------------------------------------------------------------
// Shared controls
// ---------------------------------------------------------------------------

/// Small tappable chip — the exporters' and importers' option toggles.
class _Chip extends StatelessWidget {
  const _Chip({
    required this.label,
    required this.onTap,
    this.icon,
    this.selected = false,
  });

  final String label;
  final VoidCallback onTap;
  final IconData? icon;
  final bool selected;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final Color base = c.primary;
    return GestureDetector(
      onTap: onTap,
      behavior: HitTestBehavior.opaque,
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 7),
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
            Text(
              label,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: NoboType.caption.copyWith(
                color: selected ? base : c.inkSecondary,
                fontWeight: FontWeight.w600,
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// Uppercase field label, the way the web forms label their blocks.
class _FieldLabel extends StatelessWidget {
  const _FieldLabel({required this.label, this.requiredField = false});

  final String label;
  final bool requiredField;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Padding(
      padding: const EdgeInsets.only(bottom: NoboSpace.sm),
      child: Row(
        children: <Widget>[
          Flexible(
            child: Text(
              label.toUpperCase(),
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: NoboType.micro.copyWith(color: c.inkTertiary),
            ),
          ),
          if (requiredField) ...<Widget>[
            const SizedBox(width: 4),
            Text('*', style: NoboType.micro.copyWith(color: c.danger)),
          ],
        ],
      ),
    );
  }
}

/// A select that expands in place.
///
/// Same reasoning as `crm_modals.dart`'s picker: a modal-inside-a-modal hides
/// the answers above it, and the CSV mapping alone has seven of these.
class _Picker extends StatelessWidget {
  const _Picker({
    required this.label,
    required this.value,
    required this.options,
    required this.open,
    required this.onToggle,
    required this.onChanged,
    this.placeholder = 'Not set',
    this.requiredField = false,
  });

  final String label;
  final String value;
  final List<({String value, String label})> options;
  final bool open;
  final VoidCallback onToggle;
  final ValueChanged<String> onChanged;
  final String placeholder;
  final bool requiredField;

  String get _display {
    for (final ({String value, String label}) option in options) {
      if (option.value == value) return option.label;
    }
    return value.isEmpty ? placeholder : value;
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final bool empty = value.isEmpty;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        _FieldLabel(label: label, requiredField: requiredField),
        NoboCard(
          color: c.surfaceSunken,
          padding: const EdgeInsets.symmetric(
            horizontal: NoboSpace.md,
            vertical: 12,
          ),
          onTap: onToggle,
          child: Row(
            children: <Widget>[
              Expanded(
                child: Text(
                  _display,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: NoboType.label.copyWith(
                    color: empty ? c.inkTertiary : c.ink,
                  ),
                ),
              ),
              Icon(
                open ? Icons.expand_less_rounded : Icons.expand_more_rounded,
                size: 18,
                color: c.inkTertiary,
              ),
            ],
          ),
        ),
        if (open) ...<Widget>[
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
                itemCount: options.length,
                itemBuilder: (BuildContext context, int index) {
                  final ({String value, String label}) option = options[index];
                  final bool selected = option.value == value;
                  return GestureDetector(
                    onTap: () => onChanged(option.value),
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
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: NoboType.body.copyWith(
                                color: selected ? c.primary : c.ink,
                                fontWeight: selected
                                    ? FontWeight.w600
                                    : FontWeight.w400,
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
