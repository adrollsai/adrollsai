import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:intl/intl.dart';
import 'package:url_launcher/url_launcher.dart';

import '../../core/design/nobo_colors.dart';
import '../../core/design/nobo_metrics.dart';
import '../../core/design/nobo_type.dart';
import '../../core/providers.dart';
import '../../core/ui/adaptive.dart';
import '../../core/ui/controls.dart';
import '../../core/ui/feedback.dart';
import '../../core/ui/media.dart';
import '../../core/ui/surfaces.dart';
import '../../data/models/comms.dart';
import '../../data/repositories/auth_repository.dart';
import '../../data/repositories/workspace_repository.dart';
import '../../data/workspace_source.dart';

/// The CRM's group lead distribution modal and the softphone dialer tab.
///
/// Two web components are ported here, and neither of them posts to a Next.js
/// route of its own — so the "endpoint" is the table the web writes:
///
/// * **`GroupLeadDistributionModal.tsx`** → [showGroupLeadDistributionSheet].
///   A group is an `automations` row titled `Group-Distribution: <name>` whose
///   `description` carries the whole rule as JSON, and the Meta webhook reads
///   that same row when a new lead arrives. The payload written here is the web
///   modal's, key for key ([_DistributionGroup.descriptionJson]), so a group
///   saved on a phone is read by the webhook exactly like one saved in a
///   browser. Leads are handed over by updating `leads.assigned_to` in the web's
///   own 100-row chunks.
/// * **`CrmDialerTab.tsx`** → [CrmDialerTab]. Number pad, matched-lead lookup by
///   the last ten digits, and the recent-call log with its AI summary. Telephony
///   itself is not rebuilt: the tab only reports the number it was asked to call
///   through `onCallRequested`, which the CRM screen wires to the existing
///   `showVoipSheet` (`dialVoip`).
///
/// The distribution *rules* are the three the web modal's pointer walk implies:
/// round-robin (its exact weighted resume algorithm), an even split, and manual
/// (everything to one agent).
///
/// The type ramp is used as it stands — `NoboType.body` (13), `.subtitle` (14),
/// `.caption` (10.5), `.micro` (9.5) — and no style here raises it.

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

String _text(Object? value) {
  if (value == null) return '';
  if (value is String) return value.trim();
  if (value is num || value is bool) return value.toString();
  return '';
}

/// Unwraps a jsonb column, which arrives as a map, a JSON string, or a JSON
/// string holding a JSON string.
Map<String, dynamic> _map(Object? value) {
  Object? current = value;
  for (int i = 0; i < 4 && current is String; i++) {
    final String raw = current.trim();
    if (raw.isEmpty) return const <String, dynamic>{};
    try {
      current = jsonDecode(raw);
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

List<String> _stringList(Object? value) {
  if (value is! List) return const <String>[];
  final List<String> out = <String>[];
  for (final Object? item in value) {
    final String text = _text(item);
    if (text.isNotEmpty && !out.contains(text)) out.add(text);
  }
  return out;
}

final DateFormat _stampFormat = DateFormat('d MMM, h:mm a');

String _stamp(DateTime? at) {
  if (at == null) return '';
  return _stampFormat.format(at.toLocal());
}

/// `formatCallPhone` from `utils/dialer.ts` — verbatim.
///
/// The web dialer adds `+91` to a bare ten-digit number, drops one leading trunk
/// zero, and treats an already-prefixed number as typed. The VoIP bridge is
/// dialled with exactly this string, so the arithmetic is not re-derived here.
String _formatCallPhone(String raw) {
  final String clean = raw.trim();
  if (clean.isEmpty) return '';
  if (clean.startsWith('+')) return clean;
  String digits = clean.replaceAll(RegExp(r'[^0-9]'), '');
  if (digits.isEmpty) return '';
  if (digits.length == 11 && digits.startsWith('0')) {
    digits = digits.substring(1);
  }
  if (digits.length == 10) return '+91$digits';
  if (digits.length == 12 && digits.startsWith('91')) return '+$digits';
  return '+$digits';
}

/// The last ten digits of a typed number — what the web dialer searches on.
String _phoneTail(String raw) {
  final String digits = raw.replaceAll(RegExp(r'[^0-9]'), '');
  if (digits.length <= 10) return digits;
  return digits.substring(digits.length - 10);
}

// ---------------------------------------------------------------------------
// Campaign / form / source attribution
//
// `utils/campaign-matcher.ts`, ported. The distribution pass needs it for the
// same reason the web one does: a group rule is a human string (`[Campaign]
// Ananta Aspire`), a lead carries ids and three different name fields, and only
// this matcher can say whether the two refer to the same thing. Loose substring
// matching is what made the first version of the web feature wrong, so the
// explicit rules (exact source, exact id, exact name, controlled prefix) are
// kept in the same order.
// ---------------------------------------------------------------------------

const Set<String> _ruleStopWords = <String>{
  'copy',
  'copies',
  'new',
  'ad',
  'ads',
  'campaign',
  'campaigns',
  'form',
  'forms',
  'lead',
  'leads',
  'page',
  'pages',
  'test',
  'wp',
  'office',
  'price',
  'cost',
  'budget',
  'website',
  'landing',
  'direct',
};

final RegExp _rulePrefixBracket = RegExp(
  r'^\[(form|campaign|ad|source)\]\s*',
  caseSensitive: false,
);
final RegExp _rulePrefixWord = RegExp(
  r'^(form|campaign|ad|source):\s*',
  caseSensitive: false,
);

String _normalizeRule(String? raw) {
  if (raw == null || raw.isEmpty) return '';
  return raw
      .replaceFirst(_rulePrefixBracket, '')
      .replaceFirst(_rulePrefixWord, '')
      .replaceAll(RegExp('[\u2010-\u2015\u2212]'), '-')
      .toLowerCase()
      .replaceAll(RegExp(r'\bhaymten\b'), 'hampton')
      .replaceAll(RegExp(r'\bhamyten\b'), 'hampton')
      .replaceAll(RegExp(r'[^\w\s-]'), '')
      .replaceAll(RegExp(r'\s+'), ' ')
      .trim();
}

/// The lead-side view the matcher compares against.
class _LeadContext {
  const _LeadContext({
    this.campaignId,
    this.campaignName,
    this.adName,
    this.formName,
    this.formId,
    this.adCampaignString,
    this.source,
  });

  final String? campaignId;
  final String? campaignName;
  final String? adName;
  final String? formName;
  final String? formId;
  final String? adCampaignString;
  final String? source;

  factory _LeadContext.fromRow(Map<String, dynamic> row) {
    final Map<String, dynamic> custom = _map(row['custom_fields']);
    final Map<String, dynamic> origin = _map(custom['meta_ad_origin']);

    final String originCampaign = _text(origin['campaign_name']);
    final String adName = _text(row['ad_name']);
    final String campaignName = originCampaign.isNotEmpty
        ? originCampaign
        : (_text(row['campaign_name']).isNotEmpty
              ? _text(row['campaign_name'])
              : adName);

    final String originAd = _text(origin['ad_name']);
    final String source = _text(row['source']).isNotEmpty
        ? _text(row['source'])
        : _text(custom['source']);

    return _LeadContext(
      campaignId: _text(row['campaign_id']),
      campaignName: campaignName,
      adName: adName.isNotEmpty ? adName : originAd,
      formName: _text(row['form_name']),
      formId: _text(row['form_id']),
      adCampaignString: adName,
      source: source.isEmpty ? null : source,
    );
  }
}

bool _isPrefixOfRule(String leadValue, String ruleNorm) {
  if (leadValue.isEmpty) return false;
  return leadValue.startsWith('$ruleNorm ') ||
      leadValue.startsWith('$ruleNorm-') ||
      leadValue.startsWith('$ruleNorm -');
}

bool _matchesRule(
  String rule,
  _LeadContext lead, {
  Map<String, String> idToName = const <String, String>{},
  Map<String, String> nameToId = const <String, String>{},
}) {
  final String trimmed = rule.trim();
  if (trimmed.isEmpty) return false;

  final String lower = trimmed.toLowerCase();
  final bool isExplicitForm =
      lower.startsWith('[form]') || lower.startsWith('form:');
  final bool isExplicitCamp =
      lower.startsWith('[campaign]') || lower.startsWith('campaign:');
  final bool isExplicitSource =
      lower.startsWith('[source]') || lower.startsWith('source:');

  final String cleanRule = trimmed
      .replaceFirst(_rulePrefixBracket, '')
      .replaceFirst(_rulePrefixWord, '')
      .trim();

  final String ruleNorm = _normalizeRule(cleanRule);
  if (ruleNorm.isEmpty && cleanRule.isEmpty) return false;

  final String leadCampId = _text(lead.campaignId);
  final String leadFormId = _text(lead.formId);
  final String leadCampNameNorm = _normalizeRule(lead.campaignName);
  final String leadFormNameNorm = _normalizeRule(lead.formName);
  final String leadAdNameNorm = _normalizeRule(lead.adName);
  final String leadAdCampStrNorm = _normalizeRule(lead.adCampaignString);
  final String leadSourceNorm = _normalizeRule(lead.source);

  // 0 — lead source (Housing.com, 99 Acres, Facebook, WhatsApp, …).
  if (leadSourceNorm.isNotEmpty) {
    String squeeze(String value) =>
        value.replaceAll(RegExp(r'[\s.-]'), '').replaceAll(
          RegExp(r'leads?$', caseSensitive: false),
          '',
        );
    final String cleanLeadSrc = squeeze(leadSourceNorm);
    final String cleanRuleSrc = squeeze(ruleNorm);

    bool sourceHit() {
      if (leadSourceNorm == ruleNorm) return true;
      if (cleanLeadSrc.isEmpty || cleanRuleSrc.isEmpty) return false;
      return cleanLeadSrc == cleanRuleSrc ||
          cleanLeadSrc.contains(cleanRuleSrc) ||
          cleanRuleSrc.contains(cleanLeadSrc);
    }

    if (isExplicitSource) {
      if (sourceHit()) return true;
    } else if (!isExplicitForm && !isExplicitCamp) {
      if (sourceHit()) return true;
    }
  }

  // A `[Source]` rule never falls through to campaigns or forms.
  if (isExplicitSource) return false;

  // 1 — exact id matches.
  if (leadCampId.isNotEmpty && !isExplicitForm) {
    if (leadCampId == cleanRule ||
        leadCampId == trimmed ||
        ruleNorm == leadCampId) {
      return true;
    }
  }
  if (leadFormId.isNotEmpty && !isExplicitCamp) {
    if (leadFormId == cleanRule ||
        leadFormId == trimmed ||
        ruleNorm == leadFormId) {
      return true;
    }
  }

  // 2 — id ↔ name lookup through the workspace's own campaigns.
  if (!isExplicitForm && leadCampId.isNotEmpty) {
    final String mapped = idToName[leadCampId] ?? '';
    if (mapped.isNotEmpty && _normalizeRule(mapped) == ruleNorm) return true;
  }
  if (nameToId.isNotEmpty) {
    for (final String candidate in <String>[cleanRule, trimmed]) {
      if (candidate.isEmpty) continue;
      if (nameToId.containsKey(candidate) &&
          leadCampId == nameToId[candidate]) {
        return true;
      }
    }
  }

  // 3 — exact full-name matches.
  if (!isExplicitCamp && leadFormNameNorm.isNotEmpty && ruleNorm.isNotEmpty) {
    if (leadFormNameNorm == ruleNorm) return true;
  }
  if (!isExplicitForm && leadCampNameNorm.isNotEmpty && ruleNorm.isNotEmpty) {
    if (leadCampNameNorm == ruleNorm) return true;
  }
  if (!isExplicitForm &&
      leadAdCampStrNorm.isNotEmpty &&
      ruleNorm.isNotEmpty) {
    if (leadAdCampStrNorm == ruleNorm) return true;
  }
  if (leadAdNameNorm.isNotEmpty && ruleNorm.isNotEmpty) {
    if (leadAdNameNorm == ruleNorm) return true;
  }

  // 4 — controlled word-boundary prefix ("Ananta Aspire" matches "Ananta
  // Aspire 5 September 2026" but not a reversed or stop-word match).
  if (ruleNorm.length >= 4 && !_ruleStopWords.contains(ruleNorm)) {
    if (!isExplicitForm && _isPrefixOfRule(leadCampNameNorm, ruleNorm)) {
      return true;
    }
    if (!isExplicitCamp && _isPrefixOfRule(leadFormNameNorm, ruleNorm)) {
      return true;
    }
    if (!isExplicitForm && _isPrefixOfRule(leadAdCampStrNorm, ruleNorm)) {
      return true;
    }
  }

  return false;
}

// ---------------------------------------------------------------------------
// Group model
// ---------------------------------------------------------------------------

/// One agent inside a distribution group.
class _GroupMember {
  _GroupMember({
    required this.userId,
    required this.name,
    this.weight = 1,
    this.active = true,
  });

  final String userId;
  final String name;
  int weight;
  bool active;

  static _GroupMember? fromJson(Object? raw) {
    final Map<String, dynamic> json = _map(raw);
    final String id = _text(json['userId']);
    if (id.isEmpty) return null;
    final String name = _text(json['name']);
    final Object? weight = json['weight'];
    return _GroupMember(
      userId: id,
      name: name.isEmpty ? 'Agent' : name,
      weight: weight is num ? weight.round().clamp(1, 99) : 1,
      active: json['is_active'] != false,
    );
  }

  Map<String, dynamic> toJson() => <String, dynamic>{
    'userId': userId,
    'name': name,
    'weight': weight < 1 ? 1 : weight,
    'is_active': active,
  };
}

/// A distribution rule: `automations` row `Group-Distribution: <name>`.
///
/// [descriptionJson] is the web modal's payload exactly — including the
/// `last_assigned_*` pointer the web resume logic reads on the next pass.
class _DistributionGroup {
  _DistributionGroup({
    required this.ruleId,
    required this.name,
    required this.members,
    required this.rules,
    this.automationId,
    this.campaignIds = const <String>[],
    this.formIds = const <String>[],
    this.active = true,
    this.lastUserId,
    this.lastUserName,
    this.lastAssignedAt,
  });

  factory _DistributionGroup.fromRow(Map<String, dynamic> row) {
    final Map<String, dynamic> parsed = _map(row['description']);
    final String rowId = _text(row['id']);

    final String parsedName = _text(parsed['group_name']);
    final String fallbackName = _text(row['title'])
        .replaceFirst(
          RegExp(r'^group-distribution:\s*', caseSensitive: false),
          '',
        )
        .trim();

    final List<_GroupMember> members = <_GroupMember>[];
    final Object? rawMembers = parsed['members'];
    if (rawMembers is List) {
      for (final Object? item in rawMembers) {
        final _GroupMember? member = _GroupMember.fromJson(item);
        if (member != null) members.add(member);
      }
    }

    final String parsedId = _text(parsed['id']);
    final Object? active = row['is_active'];
    final String lastAt = _text(parsed['last_assigned_at']);

    return _DistributionGroup(
      ruleId: parsedId.isNotEmpty ? parsedId : rowId,
      automationId: rowId.isEmpty ? null : rowId,
      name: parsedName.isNotEmpty
          ? parsedName
          : (fallbackName.isEmpty ? 'Distribution group' : fallbackName),
      members: members,
      rules: _stringList(parsed['campaigns']),
      campaignIds: _stringList(parsed['campaign_ids']),
      formIds: _stringList(parsed['form_ids']),
      active: active is bool ? active : true,
      lastUserId: _text(parsed['last_assigned_user_id']).isEmpty
          ? null
          : _text(parsed['last_assigned_user_id']),
      lastUserName: _text(parsed['last_assigned_user_name']).isEmpty
          ? null
          : _text(parsed['last_assigned_user_name']),
      lastAssignedAt: lastAt.isEmpty ? null : DateTime.tryParse(lastAt),
    );
  }

  final String ruleId;
  final String? automationId;
  final String name;
  final List<_GroupMember> members;
  final List<String> rules;
  final List<String> campaignIds;
  final List<String> formIds;
  final bool active;
  final String? lastUserId;
  final String? lastUserName;
  final DateTime? lastAssignedAt;

  /// The web modal's `automations.title`.
  String get title => 'Group-Distribution: ${name.trim()}';
}

/// The web modal's `automations.description`, key for key.
///
/// `last_assigned_*` is part of the payload rather than phone-side state: the
/// webhook and the next round-robin pass both read it from this row.
String _groupDescriptionJson({
  required String ruleId,
  required String name,
  required List<_GroupMember> members,
  required List<String> rules,
  required List<String> campaignIds,
  required List<String> formIds,
  String? lastUserId,
  String? lastUserName,
  DateTime? lastAssignedAt,
}) {
  return jsonEncode(<String, dynamic>{
    'id': ruleId,
    'group_name': name.trim(),
    'members': <Map<String, dynamic>>[
      for (final _GroupMember member in members) member.toJson(),
    ],
    'campaigns': rules,
    'campaign_ids': campaignIds,
    'form_ids': formIds,
    'last_assigned_user_id': lastUserId,
    'last_assigned_user_name': lastUserName,
    'last_assigned_at': lastAssignedAt?.toUtc().toIso8601String(),
  });
}

/// Which of the three distribution rules this pass applies.
enum _Rule { roundRobin, equal, manual }

extension on _Rule {
  String get label => switch (this) {
    _Rule.roundRobin => 'Round-robin',
    _Rule.equal => 'Equal split',
    _Rule.manual => 'Manual',
  };

  String get blurb => switch (this) {
    _Rule.roundRobin =>
      'Deals leads one at a time in each agent’s weight order, and resumes '
          'after whoever received the last lead — the web modal’s own pass.',
    _Rule.equal =>
      'Splits the leads into even blocks of the same size and ignores '
          'weights. The last agent takes any remainder.',
    _Rule.manual =>
      'Sends every selected lead to one agent you pick. No rotation, no '
          'weights, no resume pointer.',
  };

  IconData get icon => switch (this) {
    _Rule.roundRobin => Icons.autorenew_rounded,
    _Rule.equal => Icons.balance_rounded,
    _Rule.manual => Icons.person_pin_circle_outlined,
  };
}

/// A selectable match rule: its stored string, its display label, and — when we
/// know it — the campaign or form id the web keeps alongside it.
typedef _RuleOption = ({String label, String id, String kind});

// ---------------------------------------------------------------------------
// Group lead distribution sheet
// ---------------------------------------------------------------------------

/// The web app's `GroupLeadDistributionModal` as a phone sheet.
///
/// Four steps, which is the modal's own information: which leads, which agents,
/// which rule, and a confirmation that states the split before it happens. Pass
/// [leadIds] when the agent already chose rows on the CRM list — those arrive
/// preselected and the sheet opens on the picked-leads scope.
Future<void> showGroupLeadDistributionSheet({
  required BuildContext context,
  required WidgetRef ref,
  List<String>? leadIds,
}) {
  return showNoboSheet<void>(
    context: context,
    expand: true,
    builder: (BuildContext ctx) =>
        _DistributionSheet(ref: ref, presetLeadIds: leadIds),
  );
}

class _DistributionSheet extends StatefulWidget {
  const _DistributionSheet({required this.ref, this.presetLeadIds});

  final WidgetRef ref;
  final List<String>? presetLeadIds;

  @override
  State<_DistributionSheet> createState() => _DistributionSheetState();
}

class _DistributionSheetState extends State<_DistributionSheet> {
  static const int _stepCount = 4;

  final TextEditingController _newGroupName = TextEditingController();
  final TextEditingController _leadSearch = TextEditingController();

  bool _loading = true;
  String? _loadError;
  String? _actionError;
  bool _busy = false;
  int _step = 0;

  List<_DistributionGroup> _groups = const <_DistributionGroup>[];
  _DistributionGroup? _group;

  List<_RuleOption> _ruleOptions = const <_RuleOption>[];
  List<Map<String, dynamic>> _candidates = const <Map<String, dynamic>>[];
  List<Map<String, dynamic>> _team = const <Map<String, dynamic>>[];
  Map<String, String> _idToName = const <String, String>{};
  Map<String, String> _nameToId = const <String, String>{};

  // Working copy of the rule being edited.
  List<_GroupMember> _members = <_GroupMember>[];
  List<String> _rules = <String>[];
  List<String> _campaignIds = <String>[];
  List<String> _formIds = <String>[];

  Set<String> _picked = <String>{};
  bool _pickMode = false;
  _Rule _rule = _Rule.roundRobin;
  String? _manualAgentId;

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  @override
  void dispose() {
    _newGroupName.dispose();
    _leadSearch.dispose();
    super.dispose();
  }

  // -- loading ------------------------------------------------------------

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _loadError = null;
    });

    final WorkspaceRepository repo = widget.ref.read(
      workspaceRepositoryProvider,
    );

    try {
      final List<Map<String, dynamic>> groupRows = await repo
          .distributionGroupRows();
      final Future<List<Map<String, dynamic>>> teamFuture = repo.teamMembers();
      final Future<List<NoboCampaign>> campaignsFuture = widget.ref.read(
        campaignsProvider.future,
      );
      final Future<List<Map<String, dynamic>>> leadFuture = repo
          .distributionLeadRows();
      final Future<
        ({List<Map<String, dynamic>> campaigns, List<Map<String, dynamic>> forms})
      >
      sourceFuture = repo.distributionSourceOptions();

      final List<_DistributionGroup> groups = <_DistributionGroup>[
        for (final Map<String, dynamic> row in groupRows)
          _DistributionGroup.fromRow(row),
      ];

      // A selection handed in from the CRM list arrives as ids; the web modal
      // works from rows, so they are resolved the same way a distribute pass
      // resolves them, and leads somebody already owns are dropped for the
      // reason the web pass filters `assigned_to is null`.
      List<Map<String, dynamic>> presets = const <Map<String, dynamic>>[];
      final List<String> preset = widget.presetLeadIds ?? const <String>[];
      if (preset.isNotEmpty) {
        final List<Map<String, dynamic>> rows = await repo.leadRowsByIds(
          preset,
        );
        presets = rows
            .where((Map<String, dynamic> row) => _text(row['assigned_to']).isEmpty)
            .toList(growable: false);
      }

      final List<Map<String, dynamic>> team = await teamFuture;
      final List<Map<String, dynamic>> unassigned = await leadFuture;
      final List<NoboCampaign> workspaceCampaigns = await campaignsFuture;
      final ({
        List<Map<String, dynamic>> campaigns,
        List<Map<String, dynamic>> forms,
      })
      sources = await sourceFuture;

      if (!mounted) return;

      // Options: Meta campaigns and forms, then the workspace's own campaigns,
      // then the `source` values already on its leads — the web picker's build.
      final List<_RuleOption> options = <_RuleOption>[];
      final Set<String> seen = <String>{};
      final Map<String, String> idToName = <String, String>{};
      final Map<String, String> nameToId = <String, String>{};

      void addOption(String label, String id, String kind) {
        final String clean = label.trim();
        if (clean.isEmpty) return;
        final String key = clean.toLowerCase();
        if (!seen.add(key)) return;
        options.add((label: clean, id: id.trim(), kind: kind));
      }

      for (final Map<String, dynamic> row in sources.campaigns) {
        final String id = _text(row['id']);
        final String name = _text(row['name']);
        if (id.isNotEmpty && name.isNotEmpty) {
          idToName[id] = name;
          nameToId[name] = id;
        }
        if (name.isNotEmpty) addOption(name, id, 'campaign');
      }
      for (final Map<String, dynamic> row in sources.forms) {
        final String id = _text(row['id']);
        final String name = _text(row['name']);
        if (name.isNotEmpty) addOption(name, id, 'form');
      }
      for (final NoboCampaign campaign in workspaceCampaigns) {
        idToName.putIfAbsent(campaign.id, () => campaign.name);
        nameToId.putIfAbsent(campaign.name, () => campaign.id);
        addOption(campaign.name, campaign.id, 'campaign');
      }
      for (final Map<String, dynamic> row in <Map<String, dynamic>>[
        ...unassigned,
        ...presets,
      ]) {
        final String source = _text(row['source']);
        if (source.isNotEmpty) addOption(source, '', 'source');
      }

      options.sort(
        (_RuleOption a, _RuleOption b) =>
            a.label.toLowerCase().compareTo(b.label.toLowerCase()),
      );

      setState(() {
        _groups = groups;
        _ruleOptions = options;
        _team = team;
        _idToName = idToName;
        _nameToId = nameToId;
        _candidates = _mergeLeads(presets, unassigned);
        _picked = <String>{for (final Map<String, dynamic> row in presets) _text(row['id'])};
        _pickMode = presets.isNotEmpty;
        _loading = false;
        _group = groups.isEmpty ? null : groups.first;
      });
      _adoptGroup(_group);
    } on NoboFailure catch (e) {
      if (!mounted) return;
      setState(() {
        _loadError = e.message;
        _loading = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _loadError = '$e';
        _loading = false;
      });
    }
  }

  /// The union of two lead row lists, by id.
  ///
  /// A lead handed in as a preset is almost always unassigned too, so it arrives
  /// twice. Left in, the confirm step would count it twice and the split would
  /// hand the same row to two agents — the second write silently winning.
  List<Map<String, dynamic>> _mergeLeads(
    List<Map<String, dynamic>> first,
    List<Map<String, dynamic>> second,
  ) {
    final Map<String, Map<String, dynamic>> byId =
        <String, Map<String, dynamic>>{};
    for (final Map<String, dynamic> row in <Map<String, dynamic>>[
      ...first,
      ...second,
    ]) {
      final String id = _text(row['id']);
      if (id.isEmpty) continue;
      byId.putIfAbsent(id, () => row);
    }
    return byId.values.toList(growable: false);
  }

  /// Copies a saved group into the working fields.
  void _adoptGroup(_DistributionGroup? group) {    setState(() {
      _group = group;
      _members = <_GroupMember>[
        for (final _GroupMember member in group?.members ?? const <_GroupMember>[])
          _GroupMember(
            userId: member.userId,
            name: member.name,
            weight: member.weight,
            active: member.active,
          ),
      ];
      _rules = <String>[...?group?.rules];
      _campaignIds = <String>[...?group?.campaignIds];
      _formIds = <String>[...?group?.formIds];
      _manualAgentId = _members.isEmpty ? null : _members.first.userId;
      if (group == null) {
        _picked = <String>{};
        _pickMode = false;
        _newGroupName.clear();
      }
    });
  }

  // -- derived ------------------------------------------------------------

  bool get _isNewGroup => _group == null;

  String get _groupName =>
      (_group?.name ?? _newGroupName.text.trim()).trim();

  List<_GroupMember> get _activeMembers => <_GroupMember>[
    for (final _GroupMember member in _members)
      if (member.active) member,
  ];

  /// The leads this pass will touch.
  ///
  /// In matching mode it is the web pass's own filter: unassigned, and matching
  /// at least one of the group's rules. In picked mode it is exactly what the
  /// agent ticked.
  List<Map<String, dynamic>> get _targetLeads {
    if (_pickMode) {
      return <Map<String, dynamic>>[
        for (final Map<String, dynamic> row in _candidates)
          if (_picked.contains(_text(row['id']))) row,
      ];
    }
    if (_rules.isEmpty) return const <Map<String, dynamic>>[];
    return <Map<String, dynamic>>[
      for (final Map<String, dynamic> row in _candidates)
        if (_text(row['assigned_to']).isEmpty && _leadMatches(row)) row,
    ];
  }

  bool _leadMatches(Map<String, dynamic> row) {
    final String campaignId = _text(row['campaign_id']);
    final String formId = _text(row['form_id']);
    if (campaignId.isNotEmpty && _campaignIds.contains(campaignId)) return true;
    if (formId.isNotEmpty && _formIds.contains(formId)) return true;

    final _LeadContext lead = _LeadContext.fromRow(row);
    for (final String rule in _rules) {
      if (_matchesRule(
        rule,
        lead,
        idToName: _idToName,
        nameToId: _nameToId,
      )) {
        return true;
      }
    }
    return false;
  }

  /// Why the current step cannot continue, in the web modal's own voice — or
  /// null when it can.
  String? get _blocker {
    switch (_step) {
      case 0:
        if (_groupName.isEmpty) {
          return _isNewGroup
              ? 'Name this group before you continue.'
              : 'This group has no name yet.';
        }
        if (!_pickMode && _rules.isEmpty) {
          return 'Add at least one campaign, form or source to match leads.';
        }
        if (_targetLeads.isEmpty) {
          return _pickMode
              ? 'Tick at least one lead to distribute.'
              : 'No unassigned leads match these rules right now.';
        }
        return null;
      case 1:
        if (_members.isEmpty) {
          return 'Add at least one team member to this group.';
        }
        if (_activeMembers.isEmpty) {
          return 'Every member in this group is switched off. Enable at least '
              'one to distribute leads.';
        }
        return null;
      case 2:
        if (_rule == _Rule.manual && _manualAgentId == null) {
          return 'Choose the agent every lead should go to.';
        }
        return null;
      default:
        return null;
    }
  }

  List<Map<String, dynamic>> get _visibleLeads {
    final String query = _leadSearch.text.trim().toLowerCase();
    if (query.isEmpty) return _candidates;
    return <Map<String, dynamic>>[
      for (final Map<String, dynamic> row in _candidates)
        if (_text(row['name']).toLowerCase().contains(query) ||
            _text(row['phone']).toLowerCase().contains(query) ||
            _text(row['source']).toLowerCase().contains(query))
          row,
    ];
  }

  // -- distribution -------------------------------------------------------

  /// Plans the split without writing anything, so the confirm step and the
  /// actual pass cannot disagree.
  ({
    Map<String, List<String>> byAgent,
    String? lastUserId,
    String? lastName,
  })
  _plan(List<String> leadIds) {
    final List<_GroupMember> active = _activeMembers;
    final Map<String, List<String>> byAgent = <String, List<String>>{
      for (final _GroupMember member in active) member.userId: <String>[],
    };
    String? lastUserId;
    String? lastName;

    if (active.isEmpty || leadIds.isEmpty) {
      return (byAgent: byAgent, lastUserId: null, lastName: null);
    }

    switch (_rule) {
      case _Rule.manual:
        _GroupMember? chosen;
        for (final _GroupMember member in active) {
          if (member.userId == _manualAgentId) {
            chosen = member;
            break;
          }
        }
        final _GroupMember target = chosen ?? active.first;
        byAgent[target.userId]!.addAll(leadIds);
        lastUserId = target.userId;
        lastName = target.name;

      case _Rule.equal:
        // Contiguous blocks of the same size; the remainder goes to the agents
        // at the front of the list, so the split is deterministic.
        final int each = leadIds.length ~/ active.length;
        int remainder = leadIds.length % active.length;
        int cursor = 0;
        for (final _GroupMember member in active) {
          final int take = each + (remainder > 0 ? 1 : 0);
          if (remainder > 0) remainder--;
          if (take <= 0) continue;
          final int end = cursor + take > leadIds.length
              ? leadIds.length
              : cursor + take;
          if (cursor >= end) break;
          byAgent[member.userId]!.addAll(leadIds.sublist(cursor, end));
          lastUserId = member.userId;
          lastName = member.name;
          cursor = end;
        }

      case _Rule.roundRobin:
        // The web pass: each agent appears in the pool once per unit of weight,
        // and the walk resumes after whoever got the previous lead.
        final List<_GroupMember> pool = <_GroupMember>[];
        for (final _GroupMember member in active) {
          final int weight = member.weight < 1 ? 1 : member.weight;
          for (int i = 0; i < weight; i++) {
            pool.add(member);
          }
        }
        if (pool.isEmpty) break;

        int pointer = 0;
        final String? last = _group?.lastUserId;
        if (last != null) {
          final int index = pool.indexWhere(
            (_GroupMember member) => member.userId == last,
          );
          if (index != -1) pointer = (index + 1) % pool.length;
        }
        for (final String id in leadIds) {
          final _GroupMember member = pool[pointer];
          byAgent[member.userId]!.add(id);
          lastUserId = member.userId;
          lastName = member.name;
          pointer = (pointer + 1) % pool.length;
        }
    }

    return (byAgent: byAgent, lastUserId: lastUserId, lastName: lastName);
  }

  Future<void> _distribute() async {
    final List<Map<String, dynamic>> leads = _targetLeads;
    final List<String> leadIds = <String>[
      for (final Map<String, dynamic> row in leads) _text(row['id']),
    ];

    if (leadIds.isEmpty || _blocker != null) {
      setState(() => _actionError = _blocker ?? 'There is nothing to distribute.');
      return;
    }

    setState(() {
      _busy = true;
      _actionError = null;
    });

    final WorkspaceRepository repo = widget.ref.read(
      workspaceRepositoryProvider,
    );
    final ScaffoldMessengerState messenger = ScaffoldMessenger.of(context);
    final NavigatorState navigator = Navigator.of(context);

    try {
      final ({
        Map<String, List<String>> byAgent,
        String? lastUserId,
        String? lastName,
      })
      plan = _plan(leadIds);

      // 1 — persist the rule first, so a new group exists (and gets a row id)
      // before anything is assigned to its members. This is the web modal's
      // `saveGroupRuleToDb` on create.
      final String ruleId =
          _group?.ruleId ?? 'grp_${DateTime.now().millisecondsSinceEpoch}';
      final String title = 'Group-Distribution: $_groupName';
      final bool isActive = _group?.active ?? true;

      final String description = _groupDescriptionJson(
        ruleId: ruleId,
        name: _groupName,
        members: _members,
        rules: _rules,
        campaignIds: _campaignIds,
        formIds: _formIds,
        lastUserId: _group?.lastUserId,
        lastUserName: _group?.lastUserName,
        lastAssignedAt: _group?.lastAssignedAt,
      );

      final String automationId = await repo.saveDistributionGroupRule(
        automationId: _group?.automationId,
        title: title,
        description: description,
        isActive: isActive,
      );

      // 2 — hand the leads over, one agent at a time, in the web's 100-row
      // chunks (the repository owns the chunking).
      int written = 0;
      for (final MapEntry<String, List<String>> entry in plan.byAgent.entries) {
        if (entry.value.isEmpty) continue;
        written += await repo.assignLeadsToAgent(
          agentId: entry.key,
          leadIds: entry.value,
        );
      }

      if (written == 0) {
        throw const NoboFailure(
          NoboFailureKind.unknown,
          'No lead could be reassigned. Nothing was changed.',
        );
      }

      // 3 — record who received the last lead, which is where the next
      // round-robin pass resumes from.
      final String after = _groupDescriptionJson(
        ruleId: ruleId,
        name: _groupName,
        members: _members,
        rules: _rules,
        campaignIds: _campaignIds,
        formIds: _formIds,
        lastUserId: plan.lastUserId,
        lastUserName: plan.lastName,
        lastAssignedAt: DateTime.now(),
      );

      await repo.saveDistributionGroupRule(
        automationId: automationId,
        title: title,
        description: after,
        isActive: isActive,
      );

      widget.ref.invalidate(leadsProvider);

      if (!mounted) return;
      messenger.showSnackBar(
        SnackBar(
          content: Text(
            'Distributed $written lead${written == 1 ? '' : 's'} across '
            '${plan.byAgent.values.where((List<String> ids) => ids.isNotEmpty).length} '
            'agent(s) in "$_groupName".',
          ),
        ),
      );
      navigator.pop();
    } on NoboFailure catch (e) {
      if (!mounted) return;
      setState(() {
        _actionError = e.message;
        _busy = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _actionError = '$e';
        _busy = false;
      });
    }
  }

  // -- build --------------------------------------------------------------

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;

    if (_loading) {
      return const Padding(
        padding: EdgeInsets.all(NoboSpace.xxl),
        child: NoboLoading(label: 'Loading distribution groups…'),
      );
    }

    if (_loadError != null) {
      return Padding(
        padding: const EdgeInsets.all(NoboSpace.base),
        child: NoboErrorState(error: _loadError!, onRetry: () => unawaited(_load())),
      );
    }

    return Column(
      mainAxisSize: MainAxisSize.min,
      children: <Widget>[
        NoboSheetHeader(
          title: 'Group lead distribution',
          subtitle: 'Step ${_step + 1} of $_stepCount · $_stepTitle',
          onClose: () => Navigator.of(context).pop(),
        ),
        if (_actionError != null)
          Padding(
            padding: const EdgeInsets.fromLTRB(
              NoboSpace.gutter,
              0,
              NoboSpace.gutter,
              NoboSpace.md,
            ),
            child: NoboInlineError(
              message: _actionError!,
              onDismiss: () => setState(() => _actionError = null),
            ),
          ),
        Flexible(
          child: ListView(
            padding: const EdgeInsets.fromLTRB(
              NoboSpace.gutter,
              0,
              NoboSpace.gutter,
              NoboSpace.sm,
            ),
            children: switch (_step) {
              0 => _leadsStep(c),
              1 => _agentsStep(c),
              2 => _ruleStep(c),
              _ => _confirmStep(c),
            },
          ),
        ),
        _footer(c),
      ],
    );
  }

  String get _stepTitle => switch (_step) {
    0 => 'Leads',
    1 => 'Agents',
    2 => 'Rule',
    _ => 'Confirm',
  };

  Widget _footer(NoboColors c) {
    final String? blocker = _blocker;
    final bool last = _step == _stepCount - 1;
    final int count = _targetLeads.length;

    return DecoratedBox(
      decoration: BoxDecoration(
        color: c.surface,
        border: Border(top: BorderSide(color: c.hairline)),
      ),
      child: Padding(
        padding: EdgeInsets.fromLTRB(
          NoboSpace.gutter,
          NoboSpace.md,
          NoboSpace.gutter,
          NoboSpace.md + MediaQuery.viewInsetsOf(context).bottom,
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            if (blocker != null) ...<Widget>[
              Text(
                blocker,
                style: NoboType.caption.copyWith(color: c.caution),
              ),
              const SizedBox(height: NoboSpace.sm),
            ],
            Row(
              children: <Widget>[
                if (_step > 0)
                  Expanded(
                    child: NoboButton(
                      label: 'Back',
                      variant: NoboButtonVariant.outline,
                      onPressed: _busy
                          ? null
                          : () => setState(() => _step = _step - 1),
                    ),
                  ),
                if (_step > 0) const SizedBox(width: NoboSpace.sm),
                Expanded(
                  flex: 2,
                  child: NoboButton(
                    label: last
                        ? 'Distribute $count lead${count == 1 ? '' : 's'}'
                        : 'Continue',
                    icon: last ? Icons.send_rounded : null,
                    loading: _busy,
                    onPressed: blocker != null || _busy
                        ? null
                        : () {
                            if (last) {
                              unawaited(_distribute());
                            } else {
                              setState(() => _step = _step + 1);
                            }
                          },
                  ),
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }

  /// The group picker: a saved rule, or a new one.
  List<Widget> _groupPicker(NoboColors c) {
    return <Widget>[
      Text('GROUP', style: NoboType.micro.copyWith(color: c.inkTertiary)),
      const SizedBox(height: NoboSpace.sm),
      Wrap(
        spacing: NoboSpace.sm,
        runSpacing: NoboSpace.sm,
        children: <Widget>[
          for (final _DistributionGroup group in _groups)
            _Choice(
              label: group.name,
              selected: _group?.ruleId == group.ruleId,
              onTap: _busy ? null : () => _adoptGroup(group),
            ),
          _Choice(
            label: 'New group',
            icon: Icons.add_rounded,
            selected: _isNewGroup,
            onTap: _busy ? null : () => _adoptGroup(null),
          ),
        ],
      ),
      if (_isNewGroup) ...<Widget>[
        const SizedBox(height: NoboSpace.md),
        NoboTextField(
          controller: _newGroupName,
          label: 'Group name',
          hint: 'e.g. Ananta Aspire — Meta leads',
          textCapitalization: TextCapitalization.words,
          onChanged: (_) => setState(() {}),
        ),
      ],
      if (_group != null && _group!.lastUserName != null) ...<Widget>[
        const SizedBox(height: NoboSpace.sm),
        Text(
          'Last lead went to ${_group!.lastUserName}'
          '${_group!.lastAssignedAt == null ? '' : ' · ${_stamp(_group!.lastAssignedAt)}'}'
          ' — round-robin resumes after them.',
          style: NoboType.caption.copyWith(color: c.inkTertiary),
        ),
      ],
    ];
  }

  // -- step 1: leads ------------------------------------------------------

  List<Widget> _leadsStep(NoboColors c) {
    final List<Map<String, dynamic>> targets = _targetLeads;

    return <Widget>[
      ..._groupPicker(c),
      const SizedBox(height: NoboSpace.lg),
      Text('WHICH LEADS', style: NoboType.micro.copyWith(color: c.inkTertiary)),
      const SizedBox(height: NoboSpace.sm),
      NoboSegmented<bool>(
        segments: <({bool value, String label})>[
          (value: false, label: 'Matching rules'),
          (value: true, label: 'Pick leads'),
        ],
        selected: _pickMode,
        onChanged: _busy ? (_) {} : (bool value) => setState(() => _pickMode = value),
      ),
      const SizedBox(height: NoboSpace.md),
      if (!_pickMode)
        _rulesEditor(c)
      else ...<Widget>[
        NoboTextField(
          controller: _leadSearch,
          hint: 'Search name, phone or source',
          prefixIcon: Icons.search_rounded,
          onChanged: (_) => setState(() {}),
        ),
        const SizedBox(height: NoboSpace.sm),
        if (_candidates.isEmpty)
          const NoboEmptyState(
            compact: true,
            icon: Icons.people_outline_rounded,
            title: 'Every lead is already assigned',
            message:
                'There are no unassigned leads in this workspace, so there is '
                'nothing for this group to distribute. New leads arriving from '
                'Meta will land here.',
          )
        else
          SizedBox(
            height: 300,
            child: ListView.builder(
              shrinkWrap: true,
              itemCount: _visibleLeads.length,
              itemBuilder: (BuildContext ctx, int index) {
                final Map<String, dynamic> row = _visibleLeads[index];
                final String id = _text(row['id']);
                final bool checked = _picked.contains(id);
                return _LeadCheckRow(
                  name: _text(row['name']).isEmpty ? 'Unnamed lead' : _text(row['name']),
                  phone: _text(row['phone']),
                  source: _text(row['source']),
                  checked: checked,
                  onChanged: _busy
                      ? null
                      : (bool value) => setState(() {
                          if (value) {
                            _picked.add(id);
                          } else {
                            _picked.remove(id);
                          }
                        }),
                );
              },
            ),
          ),
      ],
      const SizedBox(height: NoboSpace.md),
      Text(
        _pickMode
            ? '${_picked.length} of ${_candidates.length} unassigned leads selected.'
            : '${targets.length} unassigned lead${targets.length == 1 ? '' : 's'} '
                  'match this group’s rules.',
        style: NoboType.caption.copyWith(color: c.inkSecondary),
      ),
    ];
  }

  /// The campaign / form / source rules a matching pass filters on.
  Widget _rulesEditor(NoboColors c) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Text(
          'Leads must match one of these. A rule is stored the way the web '
          'modal stores it — `[Campaign] …`, `[Form] …` or `[Source] …`.',
          style: NoboType.caption.copyWith(color: c.inkSecondary),
        ),
        const SizedBox(height: NoboSpace.sm),
        if (_rules.isEmpty)
          NoboCard(
            padding: const EdgeInsets.all(NoboSpace.md),
            child: Text(
              'No rules yet — this group would match every unassigned lead.',
              style: NoboType.caption.copyWith(color: c.inkTertiary),
            ),
          )
        else
          Wrap(
            spacing: NoboSpace.sm,
            runSpacing: NoboSpace.sm,
            children: <Widget>[
              for (final String rule in _rules)
                InputChip(
                  label: Text(
                    rule,
                    style: NoboType.caption.copyWith(color: c.ink),
                  ),
                  onDeleted: _busy ? null : () => setState(() => _removeRule(rule)),
                  deleteIconColor: c.inkTertiary,
                  backgroundColor: c.surfaceSunken,
                  side: BorderSide(color: c.border),
                  labelPadding: const EdgeInsets.symmetric(horizontal: 2),
                ),
            ],
          ),
        const SizedBox(height: NoboSpace.md),
        if (_ruleOptions.isEmpty)
          Text(
            'No campaigns, forms or sources are known for this workspace yet. '
            'Leads imported from a CSV carry their own source once they arrive.',
            style: NoboType.caption.copyWith(color: c.inkTertiary),
          )
        else
          SizedBox(
            height: 220,
            child: ListView.builder(
              shrinkWrap: true,
              itemCount: _ruleOptions.length,
              itemBuilder: (BuildContext ctx, int index) {
                final _RuleOption option = _ruleOptions[index];
                final String stored = _storeRule(option);
                final bool added = _rules.contains(stored);
                return _RuleRow(
                  label: option.label,
                  kind: option.kind,
                  added: added,
                  onTap: _busy
                      ? null
                      : () => setState(() {
                          if (added) {
                            _removeRule(stored);
                          } else {
                            _rules.add(stored);
                            if (option.kind == 'campaign' && option.id.isNotEmpty) {
                              _campaignIds.add(option.id);
                            }
                            if (option.kind == 'form' && option.id.isNotEmpty) {
                              _formIds.add(option.id);
                            }
                          }
                        }),
                );
              },
            ),
          ),
      ],
    );
  }

  String _storeRule(_RuleOption option) => switch (option.kind) {
    'campaign' => '[Campaign] ${option.label}',
    'form' => '[Form] ${option.label}',
    'source' => '[Source] ${option.label}',
    _ => option.label,
  };

  void _removeRule(String rule) {
    _rules.remove(rule);
    final String lower = rule.toLowerCase();
    for (final _RuleOption option in _ruleOptions) {
      if (option.id.isNotEmpty && _storeRule(option).toLowerCase() == lower) {
        _campaignIds.remove(option.id);
        _formIds.remove(option.id);
      }
    }
  }

  // -- step 2: agents -----------------------------------------------------

  List<Widget> _agentsStep(NoboColors c) {
    final Set<String> memberIds = <String>{
      for (final _GroupMember member in _members) member.userId,
    };
    final List<Map<String, dynamic>> available = <Map<String, dynamic>>[
      for (final Map<String, dynamic> row in _team)
        if (!memberIds.contains(_teamId(row))) row,
    ];

    return <Widget>[
      Text(
        'Leads are shared between the members of this group. Weights only '
        'matter for round-robin: an agent on weight 2 takes two leads for every '
        'one an agent on weight 1 takes.',
        style: NoboType.caption.copyWith(color: c.inkSecondary),
      ),
      const SizedBox(height: NoboSpace.md),
      if (_team.isEmpty)
        const NoboEmptyState(
          compact: true,
          icon: Icons.groups_outlined,
          title: 'This workspace has no team yet',
          message:
              'A distribution group shares leads between agents. Invite a '
              'teammate first, then come back and add them here.',
        )
      else if (_members.isEmpty)
        const NoboEmptyState(
          compact: true,
          icon: Icons.person_add_alt_1_outlined,
          title: 'No agents in this group',
          message: 'Add at least one teammate from the list below to continue.',
        ),
      for (final _GroupMember member in _members)
        Padding(
          padding: const EdgeInsets.only(bottom: NoboSpace.sm),
          child: _MemberRow(
            name: member.name,
            weight: member.weight,
            active: member.active,
            showWeight: _rule == _Rule.roundRobin,
            onToggle: _busy
                ? null
                : (bool value) => setState(() => member.active = value),
            onDecrement: _busy || member.weight <= 1
                ? null
                : () => setState(() => member.weight = member.weight - 1),
            onIncrement: _busy || member.weight >= 99
                ? null
                : () => setState(() => member.weight = member.weight + 1),
            onRemove: _busy
                ? null
                : () => setState(() => _members.remove(member)),
          ),
        ),
      if (available.isNotEmpty) ...<Widget>[
        const SizedBox(height: NoboSpace.sm),
        Text(
          'ADD A TEAMMATE',
          style: NoboType.micro.copyWith(color: c.inkTertiary),
        ),
        const SizedBox(height: NoboSpace.sm),
        for (final Map<String, dynamic> row in available)
          Padding(
            padding: const EdgeInsets.only(bottom: NoboSpace.sm),
            child: NoboCard(
              padding: const EdgeInsets.all(NoboSpace.sm),
              onTap: _busy
                  ? null
                  : () => setState(
                      () => _members.add(
                        _GroupMember(userId: _teamId(row), name: _teamName(row)),
                      ),
                    ),
              child: Row(
                children: <Widget>[
                  NoboAvatar(name: _teamName(row), size: 28),
                  const SizedBox(width: NoboSpace.sm),
                  Expanded(
                    child: Text(
                      _teamName(row),
                      style: NoboType.body.copyWith(color: c.ink),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                  ),
                  Icon(Icons.add_rounded, size: 16, color: c.primary),
                ],
              ),
            ),
          ),
      ],
    ];
  }

  String _teamId(Map<String, dynamic> row) => _text(row['id']);

  String _teamName(Map<String, dynamic> row) {
    final String name = _text(row['full_name']);
    if (name.isNotEmpty) return name;
    final String business = _text(row['business_name']);
    if (business.isNotEmpty) return business;
    final String email = _text(row['email']);
    if (email.isNotEmpty) return email;
    return 'Agent';
  }

  // -- step 3: rule -------------------------------------------------------

  List<Widget> _ruleStep(NoboColors c) {
    return <Widget>[
      Text(
        'How should these ${_targetLeads.length} leads be shared?',
        style: NoboType.subtitle.copyWith(color: c.ink),
      ),
      const SizedBox(height: NoboSpace.md),
      for (final _Rule rule in _Rule.values)
        Padding(
          padding: const EdgeInsets.only(bottom: NoboSpace.sm),
          child: NoboCard(
            padding: const EdgeInsets.all(NoboSpace.md),
            onTap: _busy ? null : () => setState(() => _rule = rule),
            color: _rule == rule ? c.primaryWash : null,
            border: true,
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Icon(
                  rule.icon,
                  size: 18,
                  color: _rule == rule ? c.primary : c.inkTertiary,
                ),
                const SizedBox(width: NoboSpace.sm),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      Text(
                        rule.label,
                        style: NoboType.subtitle.copyWith(
                          color: _rule == rule ? c.primary : c.ink,
                        ),
                      ),
                      const SizedBox(height: 2),
                      Text(
                        rule.blurb,
                        style: NoboType.caption.copyWith(color: c.inkSecondary),
                      ),
                    ],
                  ),
                ),
                if (_rule == rule)
                  Icon(Icons.check_circle_rounded, size: 18, color: c.primary),
              ],
            ),
          ),
        ),
      if (_rule == _Rule.manual) ...<Widget>[
        const SizedBox(height: NoboSpace.md),
        Text(
          'WHO RECEIVES THEM',
          style: NoboType.micro.copyWith(color: c.inkTertiary),
        ),
        const SizedBox(height: NoboSpace.sm),
        for (final _GroupMember member in _activeMembers)
          Padding(
            padding: const EdgeInsets.only(bottom: NoboSpace.sm),
            child: _Choice(
              label: member.name,
              selected: _manualAgentId == member.userId,
              onTap: _busy
                  ? null
                  : () => setState(() => _manualAgentId = member.userId),
            ),
          ),
      ],
    ];
  }

  // -- step 4: confirm ----------------------------------------------------

  List<Widget> _confirmStep(NoboColors c) {
    final List<Map<String, dynamic>> leads = _targetLeads;
    final ({
      Map<String, List<String>> byAgent,
      String? lastUserId,
      String? lastName,
    })
    plan = _plan(<String>[
      for (final Map<String, dynamic> row in leads) _text(row['id']),
    ]);

    final Map<String, String> names = <String, String>{
      for (final _GroupMember member in _members) member.userId: member.name,
    };
    final List<MapEntry<String, List<String>>> split = <MapEntry<String, List<String>>>[
      for (final MapEntry<String, List<String>> entry in plan.byAgent.entries)
        if (entry.value.isNotEmpty) entry,
    ];

    return <Widget>[
      NoboCard(
        padding: EdgeInsets.zero,
        child: Column(
          children: <Widget>[
            Padding(
              padding: const EdgeInsets.all(NoboSpace.md),
              child: Column(
                children: <Widget>[
                  NoboMetaRow(label: 'Group', value: _groupName),
                  NoboMetaRow(
                    label: 'Leads',
                    value: '${leads.length} unassigned',
                  ),
                  NoboMetaRow(
                    label: 'Agents',
                    value: '${_activeMembers.length} active',
                  ),
                  NoboMetaRow(label: 'Rule', value: _rule.label),
                ],
              ),
            ),
            if (split.isNotEmpty) ...<Widget>[
              Divider(height: 1, color: c.hairline),
              Padding(
                padding: const EdgeInsets.all(NoboSpace.md),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Text(
                      'THIS SPLIT',
                      style: NoboType.micro.copyWith(color: c.inkTertiary),
                    ),
                    const SizedBox(height: NoboSpace.sm),
                    for (final MapEntry<String, List<String>> entry in split)
                      Padding(
                        padding: const EdgeInsets.only(bottom: NoboSpace.xs),
                        child: Row(
                          children: <Widget>[
                            NoboAvatar(
                              name: names[entry.key] ?? 'Agent',
                              size: 24,
                            ),
                            const SizedBox(width: NoboSpace.sm),
                            Expanded(
                              child: Text(
                                names[entry.key] ?? 'Agent',
                                style: NoboType.body.copyWith(color: c.ink),
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                              ),
                            ),
                            Text(
                              '${entry.value.length}',
                              style: NoboType.numeric(
                                NoboType.bodyStrong,
                              ).copyWith(color: c.ink),
                            ),
                          ],
                        ),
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
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Icon(Icons.info_outline_rounded, size: 14, color: c.inkTertiary),
          const SizedBox(width: NoboSpace.sm),
          Expanded(
            child: Text(
              _pickMode
                  ? 'Only the ${leads.length} leads you ticked change owner. '
                        'Leads already assigned to an agent are never reassigned '
                        'by a distribution pass.'
                  : 'Same rule the web app uses: only unassigned leads that '
                        'match this group’s campaigns, forms or sources are '
                        'touched — a colleague’s book of business is never moved.',
              style: NoboType.caption.copyWith(color: c.inkTertiary),
            ),
          ),
        ],
      ),
    ];
  }
}

// ---------------------------------------------------------------------------
// Small controls shared by the sheet's steps
// ---------------------------------------------------------------------------

class _Choice extends StatelessWidget {
  const _Choice({
    required this.label,
    required this.selected,
    this.onTap,
    this.icon,
  });

  final String label;
  final bool selected;
  final VoidCallback? onTap;
  final IconData? icon;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Material(
      color: selected ? c.primaryWash : c.surfaceSunken,
      borderRadius: NoboRadius.rSm,
      child: InkWell(
        onTap: onTap,
        borderRadius: NoboRadius.rSm,
        child: Container(
          constraints: const BoxConstraints(minHeight: NoboSpace.minTapTarget - 8),
          padding: const EdgeInsets.symmetric(
            horizontal: NoboSpace.md,
            vertical: NoboSpace.sm,
          ),
          decoration: BoxDecoration(
            borderRadius: NoboRadius.rSm,
            border: Border.all(
              color: selected ? c.primary : c.border,
            ),
          ),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              if (icon != null) ...<Widget>[
                Icon(
                  icon,
                  size: 14,
                  color: selected ? c.primary : c.inkSecondary,
                ),
                const SizedBox(width: NoboSpace.xs),
              ],
              Flexible(
                child: Text(
                  label,
                  style: NoboType.label.copyWith(
                    color: selected ? c.primary : c.ink,
                  ),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _LeadCheckRow extends StatelessWidget {
  const _LeadCheckRow({
    required this.name,
    required this.phone,
    required this.source,
    required this.checked,
    this.onChanged,
  });

  final String name;
  final String phone;
  final String source;
  final bool checked;
  final ValueChanged<bool>? onChanged;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return InkWell(
      onTap: onChanged == null ? null : () => onChanged!(!checked),
      child: Padding(
        padding: const EdgeInsets.symmetric(vertical: NoboSpace.sm),
        child: Row(
          children: <Widget>[
            Icon(
              checked
                  ? Icons.check_circle_rounded
                  : Icons.radio_button_unchecked_rounded,
              size: 20,
              color: checked ? c.primary : c.borderStrong,
            ),
            const SizedBox(width: NoboSpace.sm),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Text(
                    name,
                    style: NoboType.body.copyWith(color: c.ink),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                  ),
                  if (phone.isNotEmpty || source.isNotEmpty)
                    Text(
                      <String>[
                        if (phone.isNotEmpty) phone,
                        if (source.isNotEmpty) source,
                      ].join(' · '),
                      style: NoboType.caption.copyWith(color: c.inkTertiary),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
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

class _RuleRow extends StatelessWidget {
  const _RuleRow({
    required this.label,
    required this.kind,
    required this.added,
    this.onTap,
  });

  final String label;
  final String kind;
  final bool added;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return InkWell(
      onTap: onTap,
      child: Padding(
        padding: const EdgeInsets.symmetric(vertical: NoboSpace.sm),
        child: Row(
          children: <Widget>[
            Expanded(
              child: Text(
                label,
                style: NoboType.body.copyWith(color: c.ink),
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
              ),
            ),
            const SizedBox(width: NoboSpace.sm),
            NoboPill(
              label: kind,
              dense: true,
              tone: switch (kind) {
                'campaign' => NoboPillTone.brand,
                'form' => NoboPillTone.accent,
                _ => NoboPillTone.caution,
              },
            ),
            const SizedBox(width: NoboSpace.sm),
            Icon(
              added ? Icons.check_circle_rounded : Icons.add_circle_outline_rounded,
              size: 18,
              color: added ? c.positive : c.inkTertiary,
            ),
          ],
        ),
      ),
    );
  }
}

class _MemberRow extends StatelessWidget {
  const _MemberRow({
    required this.name,
    required this.weight,
    required this.active,
    required this.showWeight,
    this.onToggle,
    this.onDecrement,
    this.onIncrement,
    this.onRemove,
  });

  final String name;
  final int weight;
  final bool active;
  final bool showWeight;
  final ValueChanged<bool>? onToggle;
  final VoidCallback? onDecrement;
  final VoidCallback? onIncrement;
  final VoidCallback? onRemove;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return NoboCard(
      padding: const EdgeInsets.all(NoboSpace.sm),
      child: Row(
        children: <Widget>[
          NoboAvatar(name: name, size: 30),
          const SizedBox(width: NoboSpace.sm),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Text(
                  name,
                  style: NoboType.body.copyWith(
                    color: active ? c.ink : c.inkTertiary,
                  ),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
                Text(
                  active ? 'Receiving leads' : 'Switched off',
                  style: NoboType.caption.copyWith(color: c.inkTertiary),
                ),
              ],
            ),
          ),
          if (showWeight) ...<Widget>[
            _StepGlyph(
              icon: Icons.remove_rounded,
              onTap: onDecrement,
              tooltip: 'Lower weight',
            ),
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: NoboSpace.xs),
              child: Text(
                '$weight',
                style: NoboType.numeric(
                  NoboType.bodyStrong,
                ).copyWith(color: active ? c.ink : c.inkTertiary),
              ),
            ),
            _StepGlyph(
              icon: Icons.add_rounded,
              onTap: onIncrement,
              tooltip: 'Raise weight',
            ),
          ],
          const SizedBox(width: NoboSpace.xs),
          Switch.adaptive(
            value: active,
            onChanged: onToggle,
            materialTapTargetSize: MaterialTapTargetSize.shrinkWrap,
          ),
          IconButton(
            onPressed: onRemove,
            icon: Icon(Icons.close_rounded, size: 16, color: c.inkTertiary),
            tooltip: 'Remove',
            visualDensity: VisualDensity.compact,
          ),
        ],
      ),
    );
  }
}

class _StepGlyph extends StatelessWidget {
  const _StepGlyph({required this.icon, required this.tooltip, this.onTap});

  final IconData icon;
  final String tooltip;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return IconButton(
      onPressed: onTap,
      icon: Icon(
        icon,
        size: 16,
        color: onTap == null ? c.borderStrong : c.inkSecondary,
      ),
      tooltip: tooltip,
      visualDensity: VisualDensity.compact,
      constraints: const BoxConstraints(minWidth: 28, minHeight: 28),
      padding: EdgeInsets.zero,
    );
  }
}

// ---------------------------------------------------------------------------
// CrmDialerTab — the softphone dialer surface
// ---------------------------------------------------------------------------

/// The web app's `CrmDialerTab`: number pad, CRM lead match, recent calls.
///
/// Telephony is not rebuilt here. The tab reports the number it was asked to
/// call through [onCallRequested], and the CRM screen hands that to the existing
/// `showVoipSheet` — the same server-side Vobiz dial, recording and transcript
/// the web softphone triggers, and the same sheet the lead cards already use.
///
/// Recent calls are scoped to the signed-in agent by
/// [WorkspaceRepository.recentVoipCallRows]; the web dialer lists every row in
/// the database, which on a shared workspace shows one agent's call summaries to
/// another.
class CrmDialerTab extends ConsumerStatefulWidget {
  const CrmDialerTab({required this.onCallRequested, super.key});

  /// Called with the formatted number (`+91…`) when the agent taps Call.
  final ValueChanged<String> onCallRequested;

  @override
  ConsumerState<CrmDialerTab> createState() => _CrmDialerTabState();
}

/// The web dialer's 3×4 pad, sub-labels included.
const List<({String digit, String sub})> _dialpad = <({String digit, String sub})>[
  (digit: '1', sub: ''),
  (digit: '2', sub: 'ABC'),
  (digit: '3', sub: 'DEF'),
  (digit: '4', sub: 'GHI'),
  (digit: '5', sub: 'JKL'),
  (digit: '6', sub: 'MNO'),
  (digit: '7', sub: 'PQRS'),
  (digit: '8', sub: 'TUV'),
  (digit: '9', sub: 'WXYZ'),
  (digit: '*', sub: ''),
  (digit: '0', sub: '+'),
  (digit: '#', sub: ''),
];

class _CrmDialerTabState extends ConsumerState<CrmDialerTab> {
  final TextEditingController _number = TextEditingController();
  final TextEditingController _leadSearch = TextEditingController();
  final FocusNode _numberFocus = FocusNode();

  Timer? _debounce;
  bool _searching = false;
  Map<String, dynamic>? _matched;

  bool _loadingRecents = true;
  String? _recentsError;
  List<_RecentCall> _recents = const <_RecentCall>[];

  @override
  void initState() {
    super.initState();
    unawaited(_loadRecents());
  }

  @override
  void dispose() {
    _debounce?.cancel();
    _number.dispose();
    _leadSearch.dispose();
    _numberFocus.dispose();
    super.dispose();
  }

  // -- number handling ----------------------------------------------------

  void _append(String digit) {
    final String next = '${_number.text}$digit';
    if (next.length > 15) return;
    _number.value = TextEditingValue(
      text: next,
      selection: TextSelection.collapsed(offset: next.length),
    );
    _onNumberChanged(next);
  }

  void _backspace() {
    final String current = _number.text;
    if (current.isEmpty) return;
    final String next = current.substring(0, current.length - 1);
    _number.value = TextEditingValue(
      text: next,
      selection: TextSelection.collapsed(offset: next.length),
    );
    _onNumberChanged(next);
  }

  void _onNumberChanged(String raw) {
    final String clean = raw.replaceAll(RegExp(r'[^*#0-9+]'), '');
    if (clean != raw) {
      _number.value = TextEditingValue(
        text: clean,
        selection: TextSelection.collapsed(offset: clean.length),
      );
    }

    _debounce?.cancel();
    final String tail = _phoneTail(clean);
    if (tail.length < 8) {
      setState(() {
        _matched = null;
        _searching = false;
      });
      return;
    }

    setState(() => _searching = true);
    _debounce = Timer(
      const Duration(milliseconds: 350),
      () => unawaited(_lookup(tail)),
    );
  }

  /// The web dialer searches on every keystroke; the debounce is the phone's
  /// equivalent of React's effect cleanup, and the repository swallows a failed
  /// lookup so a dropped request never interrupts the number being typed.
  Future<void> _lookup(String tail) async {
    final Map<String, dynamic>? row = await ref
        .read(workspaceRepositoryProvider)
        .leadByPhoneTail(tail);
    if (!mounted || _phoneTail(_number.text) != tail) return;
    setState(() {
      _matched = row;
      _searching = false;
    });
  }

  void _call() {
    final String phone = _formatCallPhone(_number.text);
    if (phone.isEmpty) return;
    _numberFocus.unfocus();
    widget.onCallRequested(phone);
  }

  void _useNumber(String raw, {Map<String, dynamic>? match}) {
    final String digits = raw.replaceAll(RegExp(r'[^*#0-9+]'), '');
    _number.value = TextEditingValue(
      text: digits,
      selection: TextSelection.collapsed(offset: digits.length),
    );
    setState(() {
      _matched = match;
      _searching = false;
    });
  }

  // -- recent calls -------------------------------------------------------

  Future<void> _loadRecents() async {
    setState(() {
      _loadingRecents = true;
      _recentsError = null;
    });
    try {
      final List<Map<String, dynamic>> rows = await ref
          .read(workspaceRepositoryProvider)
          .recentVoipCallRows();
      if (!mounted) return;
      setState(() {
        _recents = <_RecentCall>[
          for (final Map<String, dynamic> row in rows)
            _RecentCall.fromRow(row),
        ];
        _loadingRecents = false;
      });
    } on NoboFailure catch (e) {
      if (!mounted) return;
      setState(() {
        _recentsError = e.message;
        _loadingRecents = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _recentsError = '$e';
        _loadingRecents = false;
      });
    }
  }

  Future<void> _openRecording(String url) async {
    final Uri? uri = Uri.tryParse(url);
    if (uri == null) return;
    try {
      await launchUrl(uri, mode: LaunchMode.externalApplication);
    } catch (_) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(content: Text('That recording could not be opened.')),
      );
    }
  }

  // -- build --------------------------------------------------------------

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final String typed = _number.text;

    return ListView(
      padding: const EdgeInsets.fromLTRB(
        NoboSpace.gutter,
        NoboSpace.base,
        NoboSpace.gutter,
        NoboSpace.giant,
      ),
      children: <Widget>[
        _lineBanner(c),
        const SizedBox(height: NoboSpace.base),
        _dialpadCard(c, typed),
        const SizedBox(height: NoboSpace.base),
        _leadPicker(c),
        const SizedBox(height: NoboSpace.base),
        _recentsCard(c),
      ],
    );
  }

  Widget _lineBanner(NoboColors c) {
    return NoboCard(
      color: c.navy,
      border: false,
      child: Row(
        children: <Widget>[
          Container(
            padding: const EdgeInsets.all(NoboSpace.sm),
            decoration: BoxDecoration(
              color: c.primary,
              borderRadius: NoboRadius.rSm,
            ),
            child: Icon(Icons.phone_rounded, size: 18, color: c.onPrimary),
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
                        'VoIP softphone',
                        style: NoboType.subtitle.copyWith(color: c.onNavy),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                      ),
                    ),
                    const SizedBox(width: NoboSpace.sm),
                    const NoboPill(
                      label: 'Active line',
                      tone: NoboPillTone.positive,
                      dense: true,
                    ),
                  ],
                ),
                const SizedBox(height: 2),
                Text(
                  'Calls go out through your workspace number and are '
                  'recorded and transcribed.',
                  style: NoboType.caption.copyWith(
                    color: c.onNavy.withValues(alpha: 0.72),
                  ),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }

  Widget _dialpadCard(NoboColors c, String typed) {
    final bool ready = _formatCallPhone(typed).isNotEmpty;

    return NoboCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Text(
            'DESTINATION PHONE',
            style: NoboType.micro.copyWith(color: c.inkTertiary),
          ),
          const SizedBox(height: NoboSpace.xs),
          Container(
            padding: const EdgeInsets.symmetric(
              horizontal: NoboSpace.md,
              vertical: NoboSpace.sm,
            ),
            decoration: BoxDecoration(
              color: c.surfaceSunken,
              borderRadius: NoboRadius.rSm,
              border: NoboBorder.all(c.border),
            ),
            child: Row(
              children: <Widget>[
                Text(
                  '+91',
                  style: NoboType.numeric(
                    NoboType.title,
                  ).copyWith(color: c.inkTertiary),
                ),
                const SizedBox(width: NoboSpace.xs),
                Expanded(
                  child: TextField(
                    controller: _number,
                    focusNode: _numberFocus,
                    keyboardType: TextInputType.phone,
                    onChanged: _onNumberChanged,
                    onSubmitted: (_) => _call(),
                    style: NoboType.numeric(NoboType.title).copyWith(color: c.ink),
                    cursorColor: c.primary,
                    decoration: InputDecoration(
                      isDense: true,
                      border: InputBorder.none,
                      hintText: 'Enter 10-digit number…',
                      hintStyle: NoboType.body.copyWith(color: c.inkTertiary),
                      contentPadding: EdgeInsets.zero,
                    ),
                    inputFormatters: <TextInputFormatter>[
                      FilteringTextInputFormatter.allow(RegExp(r'[0-9*#+]')),
                      LengthLimitingTextInputFormatter(15),
                    ],
                  ),
                ),
                if (typed.isNotEmpty)
                  IconButton(
                    onPressed: _backspace,
                    icon: Icon(Icons.backspace_outlined, size: 18, color: c.inkSecondary),
                    tooltip: 'Backspace',
                    visualDensity: VisualDensity.compact,
                  ),
              ],
            ),
          ),
          if (_searching) ...<Widget>[
            const SizedBox(height: NoboSpace.sm),
            Row(
              children: <Widget>[
                Icon(Icons.search_rounded, size: 13, color: c.inkTertiary),
                const SizedBox(width: NoboSpace.xs),
                Text(
                  'Searching the CRM…',
                  style: NoboType.caption.copyWith(color: c.inkTertiary),
                ),
              ],
            ),
          ] else if (_matched != null) ...<Widget>[
            const SizedBox(height: NoboSpace.sm),
            _matchedBanner(c, _matched!),
          ] else if (typed.length >= 10) ...<Widget>[
            const SizedBox(height: NoboSpace.sm),
            Text(
              'Number not in the CRM. The call is still placed and logged '
              'against your agent session.',
              style: NoboType.caption.copyWith(color: c.inkTertiary),
            ),
          ],
          const SizedBox(height: NoboSpace.md),
          for (int row = 0; row < 4; row++)
            Padding(
              padding: EdgeInsets.only(bottom: row == 3 ? 0 : NoboSpace.sm),
              child: Row(
                children: <Widget>[
                  for (int column = 0; column < 3; column++)
                    if (row * 3 + column < _dialpad.length) ...<Widget>[
                      if (column > 0) const SizedBox(width: NoboSpace.sm),
                      Expanded(
                        child: _DialKey(
                          digit: _dialpad[row * 3 + column].digit,
                          sub: _dialpad[row * 3 + column].sub,
                          onTap: () => _append(_dialpad[row * 3 + column].digit),
                        ),
                      ),
                    ],
                ],
              ),
            ),
          const SizedBox(height: NoboSpace.base),
          NoboButton(
            label: 'Call via workspace line',
            icon: Icons.phone_in_talk_rounded,
            expand: true,
            onPressed: ready ? _call : null,
          ),
        ],
      ),
    );
  }

  Widget _matchedBanner(NoboColors c, Map<String, dynamic> lead) {
    final String name = _text(lead['name']);
    final String stage = _text(lead['pipeline_stage']);
    final String status = _text(lead['status']);

    return Container(
      padding: const EdgeInsets.all(NoboSpace.md),
      decoration: BoxDecoration(
        color: c.positiveWash,
        borderRadius: NoboRadius.rSm,
        border: NoboBorder.all(c.positive),
      ),
      child: Row(
        children: <Widget>[
          Icon(Icons.person_rounded, size: 15, color: c.positive),
          const SizedBox(width: NoboSpace.sm),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Text(
                  'MATCHED CRM LEAD',
                  style: NoboType.micro.copyWith(color: c.positive),
                ),
                Text(
                  name.isEmpty ? 'Unnamed lead' : name,
                  style: NoboType.bodyStrong.copyWith(color: c.ink),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
                if (stage.isNotEmpty || status.isNotEmpty)
                  Text(
                    'Stage: ${stage.isNotEmpty ? stage : status}',
                    style: NoboType.caption.copyWith(color: c.inkSecondary),
                  ),
              ],
            ),
          ),
        ],
      ),
    );
  }

  Widget _leadPicker(NoboColors c) {
    final AsyncValue<List<LeadSeed>> async = ref.watch(leadsProvider);
    final String query = _leadSearch.text.trim().toLowerCase();

    return NoboCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Icon(Icons.contacts_outlined, size: 15, color: c.inkSecondary),
              const SizedBox(width: NoboSpace.sm),
              Expanded(
                child: Text(
                  'Pick from the CRM',
                  style: NoboType.subtitle.copyWith(color: c.ink),
                ),
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.sm),
          NoboTextField(
            controller: _leadSearch,
            hint: 'Search a lead to dial',
            prefixIcon: Icons.search_rounded,
            onChanged: (_) => setState(() {}),
          ),
          const SizedBox(height: NoboSpace.sm),
          async.when(
            loading: () => const Padding(
              padding: EdgeInsets.symmetric(vertical: NoboSpace.base),
              child: NoboLoading(label: 'Loading leads…'),
            ),
            error: (Object error, StackTrace _) => NoboInlineError(
              message: 'The lead list could not be loaded. $error',
            ),
            data: (List<LeadSeed> leads) {
              final List<LeadSeed> withPhone = <LeadSeed>[
                for (final LeadSeed lead in leads)
                  if ((lead.phone ?? '').trim().isNotEmpty &&
                      (query.isEmpty ||
                          lead.name.toLowerCase().contains(query) ||
                          (lead.phone ?? '').toLowerCase().contains(query)))
                    lead,
              ];

              if (leads.isEmpty) {
                return const NoboEmptyState(
                  compact: true,
                  icon: Icons.contacts_outlined,
                  title: 'No leads yet',
                  message:
                      'Import a CSV or connect Meta and leads will be dialable '
                      'from here.',
                );
              }
              if (withPhone.isEmpty) {
                return const NoboEmptyState(
                  compact: true,
                  icon: Icons.phone_disabled_rounded,
                  title: 'No lead matches that',
                  message:
                      'None of your leads with a phone number match this '
                      'search. Try a different name or number.',
                );
              }

              return SizedBox(
                height: 200,
                child: ListView.builder(
                  shrinkWrap: true,
                  itemCount: withPhone.length,
                  itemBuilder: (BuildContext ctx, int index) {
                    final LeadSeed lead = withPhone[index];
                    return _LeadCheckRow(
                      name: lead.name,
                      phone: lead.phone ?? '',
                      source: lead.stage,
                      checked: _phoneTail(lead.phone ?? '') ==
                          _phoneTail(_number.text),
                      onChanged: (_) => _useNumber(lead.phone ?? ''),
                    );
                  },
                ),
              );
            },
          ),
        ],
      ),
    );
  }

  Widget _recentsCard(NoboColors c) {
    return NoboCard(
      padding: EdgeInsets.zero,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Padding(
            padding: const EdgeInsets.all(NoboSpace.md),
            child: Row(
              children: <Widget>[
                Icon(Icons.history_rounded, size: 15, color: c.inkSecondary),
                const SizedBox(width: NoboSpace.sm),
                Expanded(
                  child: Text(
                    'Recent VoIP calls',
                    style: NoboType.subtitle.copyWith(color: c.ink),
                  ),
                ),
                NoboIconButton(
                  icon: Icons.refresh_rounded,
                  size: 32,
                  tooltip: 'Refresh',
                  onPressed: _loadingRecents
                      ? null
                      : () => unawaited(_loadRecents()),
                ),
              ],
            ),
          ),
          Divider(height: 1, color: c.hairline),
          if (_loadingRecents)
            const Padding(
              padding: EdgeInsets.all(NoboSpace.xl),
              child: NoboLoading(label: 'Loading recent calls…'),
            )
          else if (_recentsError != null)
            Padding(
              padding: const EdgeInsets.all(NoboSpace.md),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  NoboInlineError(message: _recentsError!),
                  const SizedBox(height: NoboSpace.sm),
                  NoboButton(
                    label: 'Try again',
                    variant: NoboButtonVariant.outline,
                    size: NoboButtonSize.small,
                    onPressed: () => unawaited(_loadRecents()),
                  ),
                ],
              ),
            )
          else if (_recents.isEmpty)
            const Padding(
              padding: EdgeInsets.all(NoboSpace.md),
              child: NoboEmptyState(
                compact: true,
                icon: Icons.phone_forwarded_outlined,
                title: 'No calls logged yet',
                message:
                    'Dial a number above. Every call through your workspace '
                    'line is recorded, transcribed and summarised here.',
              ),
            )
          else
            for (final _RecentCall call in _recents)
              _RecentCallRow(
                call: call,
                onRedial: () => _useNumber(call.phone),
                onPlay: call.recordingUrl == null
                    ? null
                    : () => unawaited(_openRecording(call.recordingUrl!)),
              ),
        ],
      ),
    );
  }
}

/// One `lead_history` row, parsed the way the web dialer parses it.
class _RecentCall {
  const _RecentCall({
    required this.id,
    required this.name,
    required this.phone,
    required this.summary,
    this.recordingUrl,
    this.at,
  });

  factory _RecentCall.fromRow(Map<String, dynamic> row) {
    final Map<String, dynamic> lead = _map(row['lead']);
    final String description = _text(row['description']);

    String summary = 'VoIP call';
    String? recording;

    const String marker = '🎙️ CALL_JSON:';
    if (description.startsWith(marker)) {
      try {
        final Map<String, dynamic> parsed = _map(
          description.replaceFirst(marker, '').trim(),
        );
        final String parsedSummary = _text(parsed['summary']);
        if (parsedSummary.isNotEmpty) summary = parsedSummary;
        final String url = _text(parsed['recording_url']);
        if (url.isNotEmpty) recording = url;
      } catch (_) {
        // A malformed marker leaves the default summary in place, which is
        // what the web dialer does rather than dropping the row.
      }
    } else if (description.isNotEmpty) {
      summary = description;
    }

    final String name = _text(lead['name']);
    return _RecentCall(
      id: _text(row['id']),
      name: name.isEmpty ? 'Contact' : name,
      phone: _text(lead['phone']),
      summary: summary,
      recordingUrl: recording,
      at: DateTime.tryParse(_text(row['created_at'])),
    );
  }

  final String id;
  final String name;
  final String phone;
  final String summary;
  final String? recordingUrl;
  final DateTime? at;
}

class _RecentCallRow extends StatelessWidget {
  const _RecentCallRow({
    required this.call,
    required this.onRedial,
    this.onPlay,
  });

  final _RecentCall call;
  final VoidCallback onRedial;
  final VoidCallback? onPlay;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Padding(
      padding: const EdgeInsets.fromLTRB(
        NoboSpace.md,
        NoboSpace.sm,
        NoboSpace.sm,
        NoboSpace.sm,
      ),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Row(
                  children: <Widget>[
                    Flexible(
                      child: Text(
                        call.name,
                        style: NoboType.bodyStrong.copyWith(color: c.ink),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                      ),
                    ),
                    if (call.phone.isNotEmpty) ...<Widget>[
                      const SizedBox(width: NoboSpace.sm),
                      Text(
                        call.phone,
                        style: NoboType.numeric(
                          NoboType.caption,
                        ).copyWith(color: c.inkTertiary),
                      ),
                    ],
                  ],
                ),
                const SizedBox(height: 2),
                Text(
                  call.summary,
                  style: NoboType.caption.copyWith(color: c.inkSecondary),
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                ),
                if (call.at != null || call.recordingUrl != null) ...<Widget>[
                  const SizedBox(height: NoboSpace.xs),
                  Row(
                    children: <Widget>[
                      if (call.at != null)
                        Text(
                          _stamp(call.at),
                          style: NoboType.caption.copyWith(color: c.inkTertiary),
                        ),
                      if (call.at != null && call.recordingUrl != null)
                        Text(
                          ' · ',
                          style: NoboType.caption.copyWith(color: c.inkTertiary),
                        ),
                      if (call.recordingUrl != null)
                        GestureDetector(
                          onTap: onPlay,
                          child: Text(
                            'Recording',
                            style: NoboType.caption.copyWith(
                              color: c.primary,
                              fontWeight: FontWeight.w600,
                            ),
                          ),
                        ),
                    ],
                  ),
                ],
              ],
            ),
          ),
          const SizedBox(width: NoboSpace.sm),
          NoboIconButton(
            icon: Icons.phone_rounded,
            size: 34,
            tooltip: call.phone.isEmpty ? 'Redial' : 'Redial ${call.phone}',
            onPressed: call.phone.isEmpty ? null : onRedial,
          ),
        ],
      ),
    );
  }
}

class _DialKey extends StatelessWidget {
  const _DialKey({
    required this.digit,
    required this.sub,
    required this.onTap,
  });

  final String digit;
  final String sub;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Material(
      color: c.surfaceSunken,
      borderRadius: NoboRadius.rMd,
      child: InkWell(
        onTap: onTap,
        borderRadius: NoboRadius.rMd,
        child: Container(
          height: 52,
          alignment: Alignment.center,
          decoration: BoxDecoration(
            borderRadius: NoboRadius.rMd,
            border: NoboBorder.all(c.border),
          ),
          child: Column(
            mainAxisAlignment: MainAxisAlignment.center,
            children: <Widget>[
              Text(
                digit,
                style: NoboType.numeric(
                  NoboType.title,
                ).copyWith(color: c.ink),
              ),
              if (sub.isNotEmpty)
                Text(
                  sub,
                  style: NoboType.micro.copyWith(color: c.inkTertiary),
                ),
            ],
          ),
        ),
      ),
    );
  }
}
