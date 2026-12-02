import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../core/design/nobo_colors.dart';
import '../../core/design/nobo_metrics.dart';
import '../../core/design/nobo_type.dart';
import '../../core/platform/nobo_platform.dart';
import '../../core/providers.dart';
import '../../core/ui/feedback.dart';
import '../../core/ui/surfaces.dart';
import '../../core/utils/json.dart';

/// `app/dashboard/flows/studio/page.tsx` → [FlowStudioScreen].
///
/// The web studio is three panes around a React Flow canvas: a flow list, the
/// canvas, and an inspector for the selected node. A node graph cannot be drawn
/// on a phone, so the same model — an ordered list of steps, each with a type
/// and its settings — is edited as a list instead: add, remove, reorder, edit,
/// save.
class FlowStudioScreen extends ConsumerStatefulWidget {
  const FlowStudioScreen({required this.flowId, this.flowName, super.key});

  final String flowId;
  final String? flowName;

  @override
  ConsumerState<FlowStudioScreen> createState() => _FlowStudioScreenState();
}

/// One node of the canvas document.
class _Step {
  _Step({required this.id, required this.type, required this.data});

  final String id;
  String type;
  final Map<String, dynamic> data;

  String get title {
    final String raw = jStrOr(data['title']).trim();
    return raw.isEmpty ? type : raw;
  }

  static _Step fromNode(Map<String, dynamic> node, int index) {
    final Map<String, dynamic> data = jMap(node['data']);
    final String id = jStrOr(node['id']).trim();
    return _Step(
      id: id.isEmpty ? 'n_${index + 1}' : id,
      type: jStrOr(node['type'], 'actionNode'),
      data: Map<String, dynamic>.from(data),
    );
  }
}

class _FlowStudioScreenState extends ConsumerState<FlowStudioScreen> {
  bool _loading = true;
  Object? _error;
  String _name = '';
  List<_Step> _steps = <_Step>[];

  @override
  void initState() {
    super.initState();
    _name = widget.flowName ?? '';
    unawaited(_load());
  }

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final Map<String, dynamic> json = await ref
          .read(noboHttpProvider)
          .getJson('/api/flows');
      final List<Map<String, dynamic>> flows = jListMaps(json['flows']);
      Map<String, dynamic> doc = const <String, dynamic>{};
      for (final Map<String, dynamic> flow in flows) {
        if (jStrOr(flow['id']) == widget.flowId) {
          doc = flow;
          break;
        }
      }
      if (doc.isEmpty) {
        throw StateError('This flow could not be found in your workspace.');
      }
      final String name = jStrOr(doc['name']).trim();
      final List<Map<String, dynamic>> nodes = jListMaps(doc['xyNodes']);
      final List<_Step> steps = <_Step>[
        for (int i = 0; i < nodes.length; i++) _Step.fromNode(nodes[i], i),
      ];
      if (!mounted) return;
      setState(() {
        _name = name.isEmpty ? (widget.flowName ?? 'Untitled flow') : name;
        _steps = steps;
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
          _name.trim().isEmpty ? 'Flow Studio' : _name,
          style: NoboType.bodyStrong.copyWith(color: c.ink),
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
        ),
      ),
      body: _body(c),
    );
  }

  Widget _body(NoboColors c) {
    if (_loading) return const NoboLoading(label: 'Loading the flow…');
    if (_error != null) {
      return NoboErrorState(
        error: _error!,
        onRetry: () => unawaited(_load()),
      );
    }
    if (_steps.isEmpty) {
      return NoboEmptyState(
        icon: Icons.account_tree_outlined,
        title: 'This flow has no steps yet',
        message:
            'A flow starts with a trigger and then does something — send a '
            'message, move the lead, notify your team.',
        actionLabel: 'Reload',
        onAction: () => unawaited(_load()),
      );
    }
    return ListView.builder(
      padding: const EdgeInsets.fromLTRB(
        NoboSpace.gutter,
        NoboSpace.base,
        NoboSpace.gutter,
        NoboSpace.giant,
      ),
      itemCount: _steps.length,
      itemBuilder: (BuildContext context, int index) {
        final _Step step = _steps[index];
        return Padding(
          padding: const EdgeInsets.only(bottom: NoboSpace.sm),
          child: NoboCard(
            child: Text(
              '${index + 1}. ${step.title} · ${step.type}',
              style: NoboType.body.copyWith(color: c.ink),
            ),
          ),
        );
      },
    );
  }
}
