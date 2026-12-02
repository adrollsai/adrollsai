/// Business skills — the agent tab's drawer, ported as a bottom sheet.
///
/// The web component (`components/agent/SkillsDrawer.tsx`) is a drawer over
/// `/api/agent/skills`, a thin Next.js route on the `agent_skills` table:
///
///   GET     -> `{skills: [{id, name, description, source_filename, enabled,
///              created_at, updated_at}], needsMigration?}`
///   POST    -> upsert on `(user_id, name)` from a pasted body or a text file
///   PATCH   -> `{id, enabled | name | description | content}`
///   DELETE  -> `?id=<uuid>`
///
/// A skill is a written procedure the business owns — listing style,
/// qualification script, brand voice. The one-line description rides in every
/// prompt; the body is fetched only when the task matches, so twenty skills cost
/// twenty sentences, not twenty documents. That is why this sheet shows the
/// summary, never the text.
///
/// `?impersonate=<uuid>` lets a super admin edit a tenant's skills; the same
/// query parameter is honoured here for callers that hold one.
///
/// Three web controls are deliberately not reproduced, because this build has no
/// honest path to them and faking them would be worse than leaving them out:
///
/// * the enable/disable power toggle (PATCH) and single-row delete (DELETE) —
///   `NoboHttp` exposes GET, POST, multipart and SSE only, and a port may not
///   change it. The enabled state is still shown on every row, and re-saving a
///   skill with the same name re-enables it server-side.
/// * attaching a `.md`/`.txt` file — the multipart branch of POST needs a file
///   picker this app does not ship. Pasting the procedure does the same thing to
///   the stored record (the route extracts text and never keeps the binary).
library;

import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/design/nobo_colors.dart';
import '../../core/design/nobo_metrics.dart';
import '../../core/design/nobo_type.dart';
import '../../core/providers.dart';
import '../../core/ui/adaptive.dart';
import '../../core/ui/controls.dart';
import '../../core/ui/feedback.dart';
import '../../core/utils/json.dart';
import '../../data/repositories/nobo_failure.dart';
import 'pwa_widgets.dart';

/// One row of `GET /api/agent/skills`.
@immutable
class AgentSkill {
  const AgentSkill({
    required this.id,
    required this.name,
    required this.description,
    required this.enabled,
    this.sourceFilename,
    this.updatedAt,
  });

  factory AgentSkill.fromJson(Map<String, dynamic> json) {
    return AgentSkill(
      id: jStrOr(json['id']),
      name: jStrOr(json['name'], 'Untitled skill'),
      description: jStrOr(json['description']),
      // The column defaults to true server-side; a missing key must not read as
      // "the agent ignores this".
      enabled: jBool(json['enabled'], fallback: true),
      sourceFilename: jStr(json['source_filename']),
      updatedAt: jDate(json['updated_at']),
    );
  }

  final String id;
  final String name;
  final String description;
  final bool enabled;
  final String? sourceFilename;
  final DateTime? updatedAt;
}

/// Opens the business-skills sheet.
///
/// [impersonateId] mirrors the web component's `?impersonate=` parameter: a
/// super admin inspecting a tenant passes that tenant's id. Omit it and the
/// route acts for the signed-in account.
Future<void> showSkillsDrawer({
  required BuildContext context,
  String? impersonateId,
}) async {
  await showNoboSheet<void>(
    context: context,
    builder: (BuildContext ctx) => _SkillsSheet(impersonateId: impersonateId),
  );
}

class _SkillsSheet extends ConsumerStatefulWidget {
  const _SkillsSheet({this.impersonateId});

  final String? impersonateId;

  @override
  ConsumerState<_SkillsSheet> createState() => _SkillsSheetState();
}

class _SkillsSheetState extends ConsumerState<_SkillsSheet> {
  static const String _path = '/api/agent/skills';

  final TextEditingController _name = TextEditingController();
  final TextEditingController _description = TextEditingController();
  final TextEditingController _content = TextEditingController();

  List<AgentSkill> _skills = const <AgentSkill>[];
  bool _loading = true;
  bool _busy = false;

  /// The table is missing: the route reports it rather than failing, and the
  /// sheet says exactly what is wrong instead of showing an empty list.
  bool _needsMigration = false;

  /// A failure that stops the sheet rendering a list at all.
  Object? _loadError;

  /// A failure from the add form, shown inline so the list stays visible.
  String? _actionError;
  String? _notice;
  bool _showForm = false;

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  @override
  void dispose() {
    _name.dispose();
    _description.dispose();
    _content.dispose();
    super.dispose();
  }

  Map<String, String>? get _impersonateQuery => widget.impersonateId == null
      ? null
      : <String, String>{'impersonate': widget.impersonateId!};

  Future<void> _load() async {
    // Demo mode never reaches the backend (see PORTING_GUIDE): the sheet renders
    // the empty state that explains why, rather than a request that cannot work.
    if (ref.read(demoModeProvider)) {
      if (!mounted) return;
      setState(() {
        _skills = const <AgentSkill>[];
        _needsMigration = false;
        _loadError = null;
        _loading = false;
      });
      return;
    }

    setState(() {
      _loading = true;
      _loadError = null;
    });

    try {
      final Map<String, dynamic> body = await ref
          .read(noboHttpProvider)
          .getJson(_path, query: _impersonateQuery);
      if (!mounted) return;
      setState(() {
        _needsMigration = jBool(body['needsMigration']);
        _skills = jListMaps(body['skills'])
            .map(AgentSkill.fromJson)
            .where((AgentSkill s) => s.id.isNotEmpty)
            .toList(growable: false);
        _loading = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _loadError = e;
        _loading = false;
      });
    }
  }

  Future<void> _save() async {
    final String content = _content.text.trim();
    if (content.isEmpty) {
      setState(() {
        _actionError =
            'Paste the procedure first — the agent has nothing to follow yet.';
      });
      return;
    }

    final String name = _name.text.trim();
    final String description = _description.text.trim();

    setState(() {
      _busy = true;
      _actionError = null;
      _notice = null;
    });

    try {
      final Map<String, dynamic> body = await ref
          .read(noboHttpProvider)
          .postJson(
            _path,
            <String, dynamic>{
              'content': content,
              if (name.isNotEmpty) 'name': name,
              if (description.isNotEmpty) 'description': description,
              if (widget.impersonateId != null)
                'impersonate': widget.impersonateId,
            },
            query: _impersonateQuery,
          );
      if (!mounted) return;
      // The route infers a name from the first heading when none was given, so
      // echo back whichever one the record actually got.
      final String saved = jStrOr(body['name'], name.isEmpty ? 'skill' : name);
      setState(() {
        _notice = 'Saved “$saved” — the agent uses it from your next message.';
        _busy = false;
        _showForm = false;
      });
      _name.clear();
      _description.clear();
      _content.clear();
      await _load();
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _actionError = mapError(e).message;
        _busy = false;
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final bool demo = ref.watch(demoModeProvider);

    return Padding(
      padding: EdgeInsets.only(bottom: MediaQuery.viewInsetsOf(context).bottom),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          NoboSheetHeader(
            title: 'Business skills',
            subtitle:
                'Teach the agent how your business does things. It sees the '
                'one-line summary in every message and only reads the full text '
                'when the task matches.',
            onClose: () => Navigator.of(context).pop(),
          ),
          if (_loading)
            const SizedBox(
              height: 180,
              child: NoboLoading(label: 'Opening your skills…'),
            )
          else if (_loadError != null)
            Padding(
              padding: const EdgeInsets.only(bottom: NoboSpace.lg),
              child: NoboErrorState(
                error: _loadError!,
                onRetry: () => unawaited(_load()),
              ),
            )
          else
            Flexible(child: _book(context, c, demo: demo)),
        ],
      ),
    );
  }

  Widget _book(BuildContext context, NoboColors c, {required bool demo}) {
    final bool empty = _skills.isEmpty;
    // Nothing above the list in demo mode: no add affordance (the backend is not
    // called) and usually no notices, so skip the sliver rather than render an
    // empty padded gap.
    final bool hasLead =
        _needsMigration || _actionError != null || _notice != null || !demo;

    return CustomScrollView(
      slivers: <Widget>[
        if (hasLead) SliverToBoxAdapter(child: _lead(c, demo: demo)),
        if (empty)
          SliverToBoxAdapter(child: _emptyState(demo: demo))
        else
          SliverPadding(
            padding: const EdgeInsets.symmetric(horizontal: NoboSpace.gutter),
            sliver: SliverList.separated(
              itemCount: _skills.length,
              separatorBuilder: (BuildContext ctx, int i) =>
                  const SizedBox(height: NoboSpace.sm),
              itemBuilder: (BuildContext ctx, int i) =>
                  _SkillRow(skill: _skills[i]),
            ),
          ),
        const SliverToBoxAdapter(child: SizedBox(height: NoboSpace.xl)),
      ],
    );
  }

  /// Notices, the add affordance and the add form — everything above the list.
  Widget _lead(NoboColors c, {required bool demo}) {
    return Padding(
      padding: const EdgeInsets.fromLTRB(
        NoboSpace.gutter,
        0,
        NoboSpace.gutter,
        NoboSpace.base,
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: <Widget>[
          if (_needsMigration)
            _Strip(
              message:
                  'Skills storage is not set up on this database yet — the '
                  'agent_skills table is missing.',
              fg: c.caution,
              bg: c.cautionWash,
              icon: Icons.warning_amber_rounded,
            ),
          if (_actionError != null)
            _Strip(
              message: _actionError!,
              fg: c.danger,
              bg: c.dangerWash,
              icon: Icons.error_outline_rounded,
            ),
          if (_notice != null)
            _Strip(
              message: _notice!,
              fg: c.positive,
              bg: c.positiveWash,
              icon: Icons.check_circle_outline_rounded,
            ),
          if (!demo && !_showForm)
            PwaPrimaryButton(
              label: 'Add a skill',
              icon: Icons.upload_file_rounded,
              height: 44,
              onPressed: () => setState(() {
                _showForm = true;
                _actionError = null;
                _notice = null;
              }),
            ),
          if (!demo && _showForm) ...<Widget>[
            NoboTextField(
              controller: _name,
              label: 'Name',
              hint: 'Listing writing style',
              textCapitalization: TextCapitalization.sentences,
            ),
            const SizedBox(height: NoboSpace.md),
            NoboTextField(
              controller: _description,
              label: 'When should the agent use it?',
              hint: 'When writing property descriptions',
              textCapitalization: TextCapitalization.sentences,
              maxLines: 2,
            ),
            const SizedBox(height: NoboSpace.md),
            NoboTextField(
              controller: _content,
              label: 'Procedure',
              hint: 'Paste the exact wording, the rules, the examples.',
              textCapitalization: TextCapitalization.sentences,
              maxLines: 6,
            ),
            const SizedBox(height: NoboSpace.sm),
            Text(
              'Attaching a file is a web-only path on this build — pasting the '
              'text stores exactly what the app would have extracted from it.',
              style: NoboType.caption.copyWith(color: c.inkTertiary),
            ),
            const SizedBox(height: NoboSpace.md),
            Row(
              mainAxisAlignment: MainAxisAlignment.end,
              children: <Widget>[
                NoboButton(
                  label: 'Cancel',
                  variant: NoboButtonVariant.ghost,
                  size: NoboButtonSize.small,
                  onPressed: _busy
                      ? null
                      : () => setState(() {
                          _showForm = false;
                          _actionError = null;
                        }),
                ),
                const SizedBox(width: NoboSpace.sm),
                NoboButton(
                  label: 'Save',
                  icon: Icons.check_rounded,
                  size: NoboButtonSize.small,
                  loading: _busy,
                  onPressed: _busy ? null : () => unawaited(_save()),
                ),
              ],
            ),
          ],
        ],
      ),
    );
  }

  Widget _emptyState({required bool demo}) {
    if (demo) {
      return const NoboEmptyState(
        compact: true,
        icon: Icons.workspaces_outline,
        title: 'Skills need a live workspace',
        message:
            'This build is running on the demo dataset, so there is no skills '
            'store to read. Sign in to your workspace and the procedures the '
            'agent follows appear here.',
      );
    }
    return NoboEmptyState(
      compact: true,
      icon: Icons.menu_book_outlined,
      title: 'No skills yet',
      message:
          'Add your first procedure — how you write a listing, how you qualify '
          'a lead, how your brand sounds — and the agent will follow it.',
      actionLabel: _showForm ? null : 'Add a skill',
      onAction: _showForm
          ? null
          : () => setState(() {
              _showForm = true;
              _actionError = null;
              _notice = null;
            }),
    );
  }
}

/// One skill: the summary the agent carries in every prompt, and whether it is
/// switched on. The body of the procedure is never fetched here — that is the
/// whole point of the design.
class _SkillRow extends StatelessWidget {
  const _SkillRow({required this.skill});

  final AgentSkill skill;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final DateTime? updated = skill.updatedAt;
    final String? source = skill.sourceFilename;

    return Opacity(
      // The web fades a disabled skill to 60%; the state is also spelled out in
      // the pill, because colour alone is not a label.
      opacity: skill.enabled ? 1 : 0.6,
      child: Container(
        padding: const EdgeInsets.all(NoboSpace.md),
        decoration: BoxDecoration(
          color: c.surface,
          borderRadius: NoboRadius.rSm,
          border: Border.all(color: c.border),
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Expanded(
                  child: Text(
                    skill.name,
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                    style: NoboType.bodyStrong.copyWith(color: c.ink),
                  ),
                ),
                const SizedBox(width: NoboSpace.sm),
                NoboPill(
                  label: skill.enabled ? 'On' : 'Paused',
                  tone: skill.enabled
                      ? NoboPillTone.positive
                      : NoboPillTone.neutral,
                  icon: skill.enabled
                      ? Icons.power_settings_new_rounded
                      : Icons.power_off_rounded,
                  dense: true,
                ),
              ],
            ),
            if (skill.description.isNotEmpty) ...<Widget>[
              const SizedBox(height: 3),
              Text(
                skill.description,
                maxLines: 2,
                overflow: TextOverflow.ellipsis,
                style: NoboType.caption.copyWith(color: c.inkTertiary),
              ),
            ],
            if (source != null || updated != null) ...<Widget>[
              const SizedBox(height: 6),
              Text(
                <String>[
                  if (source != null) source,
                  if (updated != null) 'Updated ${_shortDate(updated)}',
                ].join(' · '),
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: NoboType.caption.copyWith(
                  color: c.inkTertiary,
                  fontSize: 11,
                ),
              ),
            ],
          ],
        ),
      ),
    );
  }
}

const List<String> _months = <String>[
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

String _shortDate(DateTime d) => '${d.day} ${_months[d.month - 1]}';

/// Inline notice strip — warning, failure or confirmation, all the same shape.
class _Strip extends StatelessWidget {
  const _Strip({
    required this.message,
    required this.fg,
    required this.bg,
    this.icon,
  });

  final String message;
  final Color fg;
  final Color bg;
  final IconData? icon;

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.only(bottom: NoboSpace.sm),
      child: Container(
        padding: const EdgeInsets.all(NoboSpace.md),
        decoration: BoxDecoration(
          color: bg,
          borderRadius: NoboRadius.rSm,
          border: Border.all(color: fg.withValues(alpha: 0.25)),
        ),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            if (icon != null) ...<Widget>[
              Icon(icon, size: 14, color: fg),
              const SizedBox(width: NoboSpace.sm),
            ],
            Expanded(
              child: Text(
                message,
                style: NoboType.caption.copyWith(color: fg),
              ),
            ),
          ],
        ),
      ),
    );
  }
}
