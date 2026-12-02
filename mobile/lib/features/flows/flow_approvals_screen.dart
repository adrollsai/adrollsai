import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../core/design/nobo_colors.dart';
import '../../core/design/nobo_metrics.dart';
import '../../core/design/nobo_type.dart';
import '../../core/platform/nobo_platform.dart';
import '../../core/providers.dart';
import '../../core/ui/controls.dart';
import '../../core/ui/feedback.dart';
import '../../core/ui/surfaces.dart';
import '../../core/utils/format.dart';
import '../../core/utils/json.dart';
import '../../data/repositories/auth_repository.dart';

/// `app/dashboard/flows/approvals/page.tsx` → [FlowApprovalsScreen].
///
/// The human half of a flow. The scheduler writes one row per due step with
/// status `pending_approval`; nothing is sent until an owner says yes here. The
/// queue itself is `components/flows/PendingDeliveries.tsx`, which reads
/// `GET /api/flows/deliveries` and decides through `POST /api/flows/deliveries`.
///
/// Approving reports what actually happened, because the useful question is
/// never “was it approved?” but “did it go out, and if not, why?” — so the row
/// that was just decided stays on screen with the provider's own answer instead
/// of simply disappearing.
///
/// The Next.js route authenticates with the dashboard's SSR cookie session,
/// which a native client cannot present (`createClient()` reads `cookies()`).
/// Reads and decisions therefore fall back to the same two tables the route
/// touches — `agent_pending_deliveries` for the queue, with the identical
/// compare-and-set the server's `decideDelivery` performs — scoped to
/// `.eq('user_id', …)` like every other repository call in this app.
class FlowApprovalsScreen extends ConsumerStatefulWidget {
  const FlowApprovalsScreen({super.key});

  @override
  ConsumerState<FlowApprovalsScreen> createState() =>
      _FlowApprovalsScreenState();
}

/// How a decision reads at a glance. Mirrors the web component's `tone`.
enum _Tone { ok, warn, bad }

@immutable
class _Outcome {
  const _Outcome(this.tone, this.message);

  final _Tone tone;
  final String message;
}

/// One queued step, as the queue describes it.
@immutable
class _Delivery {
  const _Delivery({
    required this.id,
    required this.channel,
    required this.summary,
    required this.status,
    this.createdAt,
    this.toPhone,
    this.body,
    this.templateName,
    this.trigger,
    this.flowStepIndex,
    this.errorMessage,
  });

  final String id;
  final String channel;
  final String summary;
  final String status;
  final DateTime? createdAt;
  final String? toPhone;
  final String? body;
  final String? templateName;
  final String? trigger;
  final int? flowStepIndex;
  final String? errorMessage;

  bool get isCall => channel == 'call';

  bool get isPending => status == 'pending_approval';

  /// `GET /api/flows/deliveries` already carries the sentence; the table read
  /// computes the same one from the row (`describeDelivery` in `delivery.ts`).
  factory _Delivery.fromJson(Map<String, dynamic> json) {
    return _Delivery(
      id: jStrOr(json['id']),
      channel: jStrOr(json['channel'], 'whatsapp'),
      summary: jStrOr(json['summary'], 'A flow step'),
      status: jStrOr(json['status'], 'pending_approval'),
      createdAt: jDate(json['createdAt']),
      toPhone: jStr(json['toPhone']),
      body: jStr(json['body']),
      templateName: jStr(json['templateName']),
      trigger: jStr(json['trigger']),
      flowStepIndex: jIntN(json['flowStepIndex']),
      errorMessage: jStr(json['errorMessage']),
    );
  }

  /// A row of `agent_pending_deliveries`, read through PostgREST.
  factory _Delivery.fromRow(
    Map<String, dynamic> row,
    Map<String, dynamic> lead,
  ) {
    final String channel = jStrOr(row['channel'], 'whatsapp');
    final String? templateName = jStr(row['template_name'])?.trim();
    final String? leadPhone = jStr(lead['phone']);
    final String? toPhone = jStr(row['to_phone']) ?? leadPhone;
    final String? leadName = jStr(lead['name'])?.trim();
    final String who = leadName != null && leadName.isNotEmpty
        ? (leadPhone == null ? leadName : '$leadName ($leadPhone)')
        : (toPhone ?? 'a lead with no number');
    final String what = channel == 'call'
        ? 'an AI call'
        : templateName != null && templateName.isNotEmpty
        ? 'the template “$templateName”'
        : 'a WhatsApp message';
    return _Delivery(
      id: jStrOr(row['id']),
      channel: channel,
      summary: 'Send $what to $who',
      status: jStrOr(row['status'], 'pending_approval'),
      createdAt: jDate(row['created_at']),
      toPhone: toPhone,
      body: jStr(row['body']),
      templateName: templateName,
      trigger: jStr(row['trigger']),
      flowStepIndex: jIntN(row['flow_step_index']),
      errorMessage: jStr(row['error_message']),
    );
  }
}

const EdgeInsets _pagePadding = EdgeInsets.fromLTRB(
  NoboSpace.gutter,
  0,
  NoboSpace.gutter,
  NoboSpace.giant,
);

class _FlowApprovalsScreenState extends ConsumerState<FlowApprovalsScreen> {
  /// `pending_approval` is the queue; `delivered` is “show sent”, the one other
  /// lens the web page offers.
  bool _showSent = false;
  bool _loading = true;
  bool _refreshing = false;
  Object? _error;
  String? _busyId;
  List<_Delivery> _rows = const <_Delivery>[];
  final Map<String, _Outcome> _outcomes = <String, _Outcome>{};
  final List<({_Delivery delivery, _Outcome outcome})> _decided =
      <({_Delivery delivery, _Outcome outcome})>[];

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  String get _status => _showSent ? 'delivered' : 'pending_approval';

  String get _uid {
    final String? id = ref.read(authRepositoryProvider).currentUser?.id;
    if (id == null) {
      throw const NoboFailure(
        NoboFailureKind.unauthorized,
        'Please sign in to continue.',
      );
    }
    return id;
  }

  Future<void> _refresh() => _load(quiet: true);

  /// Reads the queue. `quiet` keeps the current list on screen while a refresh
  /// or a just-made decision lands, instead of replacing it with a loader.
  Future<void> _load({bool quiet = false}) async {
    setState(() {
      if (quiet) {
        _refreshing = true;
      } else {
        _loading = true;
      }
      _error = null;
    });

    List<_Delivery> rows = const <_Delivery>[];
    Object? failure;
    try {
      if (ref.read(demoModeProvider)) {
        rows = const <_Delivery>[];
      } else {
        rows = await _readViaApi();
      }
    } on NoboFailure catch (e) {
      // The route needs a cookie session the native client cannot present, so a
      // 401/403/404 here is expected — read the same rows straight from the
      // table rather than showing the queue as broken.
      if (_canReadTable(e)) {
        try {
          rows = await _readViaTable();
        } catch (tableError) {
          failure = tableError;
        }
      } else {
        failure = e;
      }
    } catch (e) {
      failure = e;
    }

    if (!mounted) return;
    setState(() {
      _rows = rows;
      _error = failure;
      _loading = false;
      _refreshing = false;
    });
  }

  /// `GET /api/flows/deliveries?status=…` — the queue the web page reads.
  Future<List<_Delivery>> _readViaApi() async {
    final Map<String, dynamic> json = await ref
        .read(noboHttpProvider)
        .getJson(
          '/api/flows/deliveries',
          query: <String, String>{'status': _status, 'limit': '50'},
        );
    return jListMaps(
      json['deliveries'],
    ).map(_Delivery.fromJson).toList(growable: false);
  }

  /// `agent_pending_deliveries`, oldest first — the same query the route's
  /// `listDeliveries` runs, plus the lead name it joins in.
  Future<List<_Delivery>> _readViaTable() async {
    final String uid = _uid;
    final List<Map<String, dynamic>> rows = await ref
        .read(supabaseClientProvider)
        .from('agent_pending_deliveries')
        .select()
        .eq('user_id', uid)
        .eq('status', _status)
        .order('created_at', ascending: true)
        .limit(50);

    final List<String> leadIds = <String>{
      for (final Map<String, dynamic> row in rows)
        if (jStrOr(row['lead_id']).isNotEmpty) jStrOr(row['lead_id']),
    }.toList(growable: false);

    final Map<String, Map<String, dynamic>> leads =
        <String, Map<String, dynamic>>{};
    if (leadIds.isNotEmpty) {
      try {
        final List<Map<String, dynamic>> leadRows = await ref
            .read(supabaseClientProvider)
            .from('leads')
            .select('id, name, phone')
            .inFilter('id', leadIds);
        for (final Map<String, dynamic> lead in leadRows) {
          leads[jStrOr(lead['id'])] = lead;
        }
      } catch (e) {
        // A missing name is cosmetic; the phone number still identifies the row.
        debugPrint('flow approvals: lead names unavailable ($e)');
      }
    }

    return rows
        .map(
          (Map<String, dynamic> row) => _Delivery.fromRow(
            row,
            leads[jStrOr(row['lead_id'])] ?? const <String, dynamic>{},
          ),
        )
        .toList(growable: false);
  }

  bool _canReadTable(NoboFailure failure) =>
      failure.kind == NoboFailureKind.unauthorized ||
      failure.kind == NoboFailureKind.forbidden ||
      failure.kind == NoboFailureKind.notFound;

  Future<void> _decide(_Delivery delivery, {required bool approve}) async {
    if (_busyId != null) return;
    setState(() => _busyId = delivery.id);

    _Outcome outcome;
    try {
      outcome = await _decideViaApi(delivery, approve: approve);
    } on NoboFailure catch (e) {
      if (_canReadTable(e)) {
        try {
          outcome = await _decideViaTable(delivery, approve: approve);
        } catch (tableError) {
          outcome = _Outcome(_Tone.bad, mapError(tableError).message);
        }
      } else {
        outcome = _Outcome(_Tone.bad, e.message);
      }
    } catch (e) {
      outcome = _Outcome(_Tone.bad, mapError(e).message);
    }

    if (!mounted) return;
    setState(() {
      _busyId = null;
      _outcomes[delivery.id] = outcome;
      _decided.insert(0, (delivery: delivery, outcome: outcome));
      if (_decided.length > 8) {
        _decided.removeRange(8, _decided.length);
      }
    });
    // A decided row leaves the pending queue.
    unawaited(_load(quiet: true));
  }

  /// `POST /api/flows/deliveries` — approving sends immediately and answers
  /// with the provider's own result.
  Future<_Outcome> _decideViaApi(
    _Delivery delivery, {
    required bool approve,
  }) async {
    final Map<String, dynamic> json = await ref
        .read(noboHttpProvider)
        .postJson('/api/flows/deliveries', <String, dynamic>{
          'deliveryId': delivery.id,
          'decision': approve ? 'approve' : 'reject',
        });
    final String status = jStrOr(json['status']);
    final _Tone tone = status == 'delivered'
        ? _Tone.ok
        : status == 'blocked' || status == 'rejected' || status == 'approved'
        ? _Tone.warn
        : _Tone.bad;
    return _Outcome(tone, jStrOr(json['message'], status.isEmpty ? 'Done.' : status));
  }

  /// The route's `decideDelivery`, done from here: the row moves to `approved`
  /// or `rejected` only while it is still `pending_approval`, so two taps — or a
  /// tap racing the scheduler — cannot both win.
  Future<_Outcome> _decideViaTable(
    _Delivery delivery, {
    required bool approve,
  }) async {
    final String uid = _uid;
    final String now = DateTime.now().toUtc().toIso8601String();
    final Map<String, dynamic> patch = approve
        ? <String, dynamic>{
            'status': 'approved',
            'approved_at': now,
            'approved_by': uid,
            'decided_at': now,
            'error_message': null,
          }
        : <String, dynamic>{
            'status': 'rejected',
            'decided_at': now,
            'approved_by': uid,
          };

    final List<Map<String, dynamic>> updated = await ref
        .read(supabaseClientProvider)
        .from('agent_pending_deliveries')
        .update(patch)
        .eq('user_id', uid)
        .eq('id', delivery.id)
        .eq('status', 'pending_approval')
        .select();

    if (updated.isEmpty) {
      return const _Outcome(
        _Tone.warn,
        'That step was decided a moment ago by something else.',
      );
    }
    return approve
        ? const _Outcome(
            _Tone.warn,
            'Approved. Not sent yet — the flow runner sends approved steps on '
            'its next pass.',
          )
        : const _Outcome(_Tone.warn, 'Rejected. Nothing was sent.');
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Scaffold(
      backgroundColor: c.canvas,
      appBar: AppBar(
        backgroundColor: c.canvas,
        surfaceTintColor: Colors.transparent,
        elevation: 0,
        leading: IconButton(
          icon: Icon(
            NoboPlatform.isIOS
                ? Icons.arrow_back_ios_new_rounded
                : Icons.arrow_back_rounded,
            size: 20,
          ),
          onPressed: () => context.pop(),
        ),
        title: Text(
          'Flow approvals',
          style: NoboType.bodyStrong.copyWith(color: c.ink),
        ),
        actions: <Widget>[
          IconButton(
            icon: Icon(Icons.refresh_rounded, size: 20, color: c.inkSecondary),
            tooltip: 'Refresh',
            onPressed: _loading || _refreshing
                ? null
                : () => unawaited(_load(quiet: true)),
          ),
          const SizedBox(width: NoboSpace.xs),
        ],
      ),
      body: RefreshIndicator(
        onRefresh: _refresh,
        color: c.primary,
        backgroundColor: c.surface,
        child: ListView(
          physics: const AlwaysScrollableScrollPhysics(),
          padding: _pagePadding,
          children: <Widget>[
            const SizedBox(height: NoboSpace.base),
            _hero(c),
            if (_error != null) ...<Widget>[
              const SizedBox(height: NoboSpace.md),
              NoboInlineError(
                message: mapError(_error!).message,
                onDismiss: () => setState(() => _error = null),
              ),
            ],
            if (_decided.isNotEmpty) ...<Widget>[
              const SizedBox(height: NoboSpace.lg),
              const NoboSectionHeader(
                eyebrow: 'Just decided',
                title: 'What you decided, and what happened',
                padding: EdgeInsets.zero,
              ),
              const SizedBox(height: NoboSpace.sm),
              for (final ({_Delivery delivery, _Outcome outcome}) entry
                  in _decided)
                Padding(
                  padding: const EdgeInsets.only(bottom: NoboSpace.sm),
                  child: _DecidedCard(
                    summary: entry.delivery.summary,
                    outcome: entry.outcome,
                  ),
                ),
            ],
            const SizedBox(height: NoboSpace.lg),
            ..._queue(c),
            const SizedBox(height: NoboSpace.xl),
            _footerNote(c),
          ],
        ),
      ),
    );
  }

  Widget _hero(NoboColors c) {
    final int waiting = _rows.where((_Delivery d) => d.isPending).length;
    return NoboCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Container(
                width: 40,
                height: 40,
                decoration: BoxDecoration(
                  color: c.accentWash,
                  borderRadius: BorderRadius.circular(NoboRadius.md),
                ),
                child: Icon(
                  Icons.verified_user_outlined,
                  size: 20,
                  color: c.accent,
                ),
              ),
              const SizedBox(width: NoboSpace.md),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Text(
                      'Answers only you can give',
                      style: NoboType.subtitle.copyWith(color: c.ink),
                    ),
                    const SizedBox(height: 2),
                    Text(
                      'Steps your flows are due to take. Nothing is sent until '
                      'you approve it — and approving shows you exactly what '
                      'the provider said.',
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
          const SizedBox(height: NoboSpace.md),
          Wrap(
            spacing: 6,
            runSpacing: 6,
            children: <Widget>[
              NoboPill(
                label: _showSent
                    ? '${_rows.length} sent'
                    : '$waiting waiting',
                dense: true,
                tone: _showSent
                    ? NoboPillTone.brand
                    : waiting > 0
                    ? NoboPillTone.caution
                    : NoboPillTone.positive,
                icon: _showSent
                    ? Icons.send_rounded
                    : waiting > 0
                    ? Icons.hourglass_bottom_rounded
                    : Icons.check_rounded,
              ),
              if (_decided.isNotEmpty)
                NoboPill(
                  label: '${_decided.length} decided just now',
                  dense: true,
                  tone: NoboPillTone.neutral,
                ),
            ],
          ),
          const SizedBox(height: NoboSpace.md),
          NoboSegmented<bool>(
            selected: _showSent,
            onChanged: (bool value) {
              if (value == _showSent) return;
              setState(() {
                _showSent = value;
                _outcomes.clear();
              });
              unawaited(_load());
            },
            segments: const <({bool value, String label})>[
              (value: false, label: 'Waiting'),
              (value: true, label: 'Sent'),
            ],
          ),
        ],
      ),
    );
  }

  List<Widget> _queue(NoboColors c) {
    if (_loading) {
      return const <Widget>[
        _SkeletonCards(),
      ];
    }
    if (_error != null && _rows.isEmpty) {
      return <Widget>[
        NoboErrorState(error: _error!, onRetry: () => unawaited(_load())),
      ];
    }
    if (_rows.isEmpty) {
      return <Widget>[
        NoboEmptyState(
          icon: _showSent
              ? Icons.send_outlined
              : Icons.check_circle_outline_rounded,
          title: _showSent
              ? 'Nothing has been sent by a flow yet.'
              : 'Nothing is waiting for you.',
          message: _showSent
              ? 'Approved steps appear here after they are dispatched.'
              : 'A step appears here when a flow is due to message or call '
                    'somebody. Approving one is the only way it goes out.',
          actionLabel: _showSent ? 'Show waiting' : 'Refresh the queue',
          onAction: () {
            if (_showSent) {
              setState(() => _showSent = false);
              unawaited(_load());
            } else {
              unawaited(_load());
            }
          },
        ),
      ];
    }
    return <Widget>[
      for (final _Delivery delivery in _rows)
        Padding(
          padding: const EdgeInsets.only(bottom: NoboSpace.sm),
          child: _DeliveryCard(
            delivery: delivery,
            busy: _busyId == delivery.id,
            outcome: _outcomes[delivery.id],
            onApprove: () => unawaited(_decide(delivery, approve: true)),
            onReject: () => unawaited(_decide(delivery, approve: false)),
          ),
        ),
    ];
  }

  Widget _footerNote(NoboColors c) {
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
                  'Why this queue exists',
                  style: NoboType.label.copyWith(color: c.ink),
                ),
              ],
            ),
            const SizedBox(height: NoboSpace.sm),
            Text(
              'A flow decides who to contact and what to say; a person decides '
              'whether it happens. Free-form WhatsApp text is only legal inside '
              'the 24-hour service window, so approving outside it is refused '
              'with the reason rather than attempted. There is no auto-approve '
              'setting — by design.',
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

class _DeliveryCard extends StatelessWidget {
  const _DeliveryCard({
    required this.delivery,
    required this.busy,
    required this.outcome,
    required this.onApprove,
    required this.onReject,
  });

  final _Delivery delivery;
  final bool busy;
  final _Outcome? outcome;
  final VoidCallback onApprove;
  final VoidCallback onReject;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final IconData channelIcon = delivery.isCall
        ? Icons.phone_in_talk_rounded
        : Icons.chat_bubble_outline_rounded;

    return NoboCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Container(
                width: 34,
                height: 34,
                decoration: BoxDecoration(
                  color: c.accentWash,
                  borderRadius: BorderRadius.circular(NoboRadius.sm),
                ),
                child: Icon(channelIcon, size: 17, color: c.accent),
              ),
              const SizedBox(width: NoboSpace.md),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Text(
                      delivery.summary,
                      style: NoboType.bodyStrong.copyWith(color: c.ink),
                    ),
                    const SizedBox(height: 3),
                    _meta(c),
                  ],
                ),
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.md),
          _payload(c),
          if (!delivery.isPending) ...<Widget>[
            const SizedBox(height: NoboSpace.sm),
            Text(
              delivery.status.toUpperCase(),
              style: NoboType.micro.copyWith(color: c.inkTertiary),
            ),
          ],
          if (delivery.errorMessage != null) ...<Widget>[
            const SizedBox(height: NoboSpace.sm),
            Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Icon(Icons.error_outline_rounded, size: 13, color: c.caution),
                const SizedBox(width: 5),
                Expanded(
                  child: Text(
                    delivery.errorMessage!,
                    style: NoboType.caption.copyWith(color: c.caution),
                  ),
                ),
              ],
            ),
          ],
          if (outcome != null) ...<Widget>[
            const SizedBox(height: NoboSpace.sm),
            Text(
              outcome!.message,
              style: NoboType.caption.copyWith(
                color: switch (outcome!.tone) {
                  _Tone.ok => c.positive,
                  _Tone.warn => c.caution,
                  _Tone.bad => c.danger,
                },
                fontWeight: FontWeight.w600,
              ),
            ),
          ],
          if (delivery.isPending) ...<Widget>[
            const SizedBox(height: NoboSpace.md),
            Row(
              children: <Widget>[
                Expanded(
                  child: NoboButton(
                    label: 'Reject',
                    icon: Icons.block_rounded,
                    variant: NoboButtonVariant.outline,
                    size: NoboButtonSize.small,
                    expand: true,
                    onPressed: busy ? null : onReject,
                  ),
                ),
                const SizedBox(width: NoboSpace.sm),
                Expanded(
                  flex: 2,
                  child: NoboButton(
                    label: 'Approve & send',
                    icon: busy ? null : Icons.check_circle_outline_rounded,
                    size: NoboButtonSize.small,
                    expand: true,
                    loading: busy,
                    onPressed: busy ? null : onApprove,
                  ),
                ),
              ],
            ),
          ],
        ],
      ),
    );
  }

  Widget _meta(NoboColors c) {
    final List<String> parts = <String>[
      if (delivery.createdAt != null)
        'queued ${timeAgo(delivery.createdAt)}',
      if (delivery.trigger != null && delivery.trigger!.isNotEmpty)
        'trigger: ${delivery.trigger}',
      if (delivery.flowStepIndex != null) 'step ${delivery.flowStepIndex! + 1}',
      if (delivery.toPhone != null) delivery.toPhone!,
    ];
    if (parts.isEmpty) return const SizedBox.shrink();
    return Text(
      parts.join(' · '),
      style: NoboType.caption.copyWith(color: c.inkTertiary),
      maxLines: 2,
      overflow: TextOverflow.ellipsis,
    );
  }

  Widget _payload(NoboColors c) {
    final String? template = delivery.templateName;
    final String body = (delivery.body ?? '').trim();

    final List<Widget> lines = <Widget>[];
    if (delivery.isCall) {
      lines.add(
        Text(
          'The AI will call about: ${body.isEmpty ? 'their enquiry' : body}',
          style: NoboType.caption.copyWith(color: c.inkSecondary, height: 1.45),
        ),
      );
    } else if (template != null && template.isNotEmpty) {
      lines.add(
        Text(
          'Template: $template',
          style: NoboType.caption.copyWith(
            color: c.inkSecondary,
            height: 1.45,
            fontWeight: FontWeight.w600,
          ),
        ),
      );
      lines.add(const SizedBox(height: 2));
      lines.add(
        Text(
          'An approved template may be sent at any hour.',
          style: NoboType.caption.copyWith(color: c.inkTertiary),
        ),
      );
    } else {
      lines.add(
        Text(
          body.isEmpty ? '(no text)' : body,
          style: NoboType.caption.copyWith(color: c.inkSecondary, height: 1.45),
          maxLines: 6,
          overflow: TextOverflow.ellipsis,
        ),
      );
    }

    return DecoratedBox(
      decoration: BoxDecoration(
        color: c.surfaceSunken,
        borderRadius: BorderRadius.circular(NoboRadius.sm),
      ),
      child: Padding(
        padding: const EdgeInsets.all(NoboSpace.md),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: lines,
        ),
      ),
    );
  }
}

class _DecidedCard extends StatelessWidget {
  const _DecidedCard({required this.summary, required this.outcome});

  final String summary;
  final _Outcome outcome;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final (Color bg, Color border, Color fg) = switch (outcome.tone) {
      _Tone.ok => (c.positiveWash, c.positive, c.positive),
      _Tone.warn => (c.cautionWash, c.caution, c.caution),
      _Tone.bad => (c.dangerWash, c.danger, c.danger),
    };
    return DecoratedBox(
      decoration: BoxDecoration(
        color: bg,
        borderRadius: BorderRadius.circular(NoboRadius.md),
        border: Border.all(color: border.withValues(alpha: 0.35)),
      ),
      child: Padding(
        padding: const EdgeInsets.all(NoboSpace.md),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Text(
              summary,
              style: NoboType.caption.copyWith(
                color: fg,
                fontWeight: FontWeight.w600,
              ),
            ),
            const SizedBox(height: 2),
            Text(
              outcome.message,
              style: NoboType.caption.copyWith(color: c.inkSecondary),
            ),
          ],
        ),
      ),
    );
  }
}

/// Three placeholder cards, so the shape of the queue is visible while it loads.
class _SkeletonCards extends StatelessWidget {
  const _SkeletonCards();

  static const int _count = 3;

  @override
  Widget build(BuildContext context) {
    return Column(
      children: <Widget>[
        for (int i = 0; i < _count; i++)
          const Padding(
            padding: EdgeInsets.only(bottom: NoboSpace.sm),
            child: NoboCard(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  NoboSkeleton(width: 210, height: 13),
                  SizedBox(height: NoboSpace.md),
                  NoboSkeleton(height: 10),
                  SizedBox(height: NoboSpace.sm),
                  NoboSkeleton(width: 140, height: 10),
                ],
              ),
            ),
          ),
      ],
    );
  }
}
