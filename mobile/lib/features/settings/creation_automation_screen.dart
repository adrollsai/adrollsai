import 'dart:async';

import 'package:cached_network_image/cached_network_image.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../app/router.dart';
import '../../core/design/nobo_colors.dart';
import '../../core/design/nobo_metrics.dart';
import '../../core/design/nobo_type.dart';
import '../../core/platform/nobo_platform.dart';
import '../../core/providers.dart';
import '../../core/ui/adaptive.dart';
import '../../core/ui/controls.dart';
import '../../core/ui/feedback.dart';
import '../../core/ui/surfaces.dart';
import '../../data/repositories/auth_repository.dart';

/// CREATION AUTOMATION — the round-robin queue.
///
/// Ported from `app/dashboard/profile/creation-automation/page.tsx` (934 lines).
/// Everything on the page is one `properties` table read plus one write route:
///
/// * `GET  /api/profile/creation-automation` returns the ordered queue with each
///   product's per-generation stats, the cadence arithmetic (how many products
///   are in each rotation, whose turn it is next, whether a video is due today)
///   and the 14-day forecast the server itself computes.
/// * `POST /api/profile/creation-automation` takes one of three actions —
///   `reorder`, `update_product_settings`, `add_product`.
///
/// The web page is three "cadence" cards, a horizontal 14-day timeline and the
/// ordered product rows. The phone layout is the web app's own `md-` breakpoint:
/// the three cards stack instead of sitting in a row, the timeline keeps its
/// horizontal scroll (it is a timeline), and each product's two switches and its
/// settings button move under the product rather than beside it.
///
/// Two things are deliberately *not* invented here: the cadence arithmetic and
/// the forecast both belong to the server, so the screen renders what it is given
/// instead of recomputing a second, possibly divergent, answer on the device.
class CreationAutomationScreen extends ConsumerStatefulWidget {
  const CreationAutomationScreen({super.key});

  @override
  ConsumerState<CreationAutomationScreen> createState() =>
      _CreationAutomationScreenState();
}

class _CreationAutomationScreenState
    extends ConsumerState<CreationAutomationScreen> {
  bool _loading = true;
  Object? _error;
  _AutomationData? _data;

  /// The product whose switch is mid-flight, so only that row shows as busy.
  String? _busyId;
  bool _savingOrder = false;

  static const EdgeInsets _pagePadding = EdgeInsets.fromLTRB(
    NoboSpace.gutter,
    NoboSpace.md,
    NoboSpace.gutter,
    NoboSpace.giant,
  );

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  // ---- reading -------------------------------------------------------------

  /// [silent] refreshes behind the current content — used after every write, so a
  /// toggle does not blank the queue into a spinner and lose the owner's place.
  Future<void> _load({bool silent = false}) async {
    if (ref.read(demoModeProvider)) {
      if (!mounted) return;
      setState(() {
        _loading = false;
        _error = null;
        _data = null;
      });
      return;
    }

    if (!mounted) return;
    if (!silent) {
      setState(() {
        _loading = true;
        _error = null;
      });
    }

    try {
      final Map<String, dynamic> json = await ref
          .read(noboHttpProvider)
          .getJson('/api/profile/creation-automation');
      if (!mounted) return;
      setState(() {
        _data = _AutomationData.fromJson(json);
        _loading = false;
        _error = null;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = e;
        _loading = false;
      });
    }
  }

  Future<void> _retry() async {
    setState(() => _error = null);
    await _load();
  }

  // ---- writing -------------------------------------------------------------

  Future<bool> _post(Map<String, dynamic> body) async {
    try {
      await ref
          .read(noboHttpProvider)
          .postJson('/api/profile/creation-automation', body);
      return true;
    } on NoboFailure catch (e) {
      if (mounted) _snack(e.message);
    } catch (_) {
      if (mounted) _snack('That change could not be saved.');
    }
    return false;
  }

  /// Move a product one place up or down the rotation.
  ///
  /// The row moves immediately and the server is told afterwards, which is what
  /// the web page does: the order is the thing the owner is looking at, and
  /// waiting a round trip to see it move reads as a broken button. If the write
  /// fails the list is re-read, so the screen never keeps an order the backend
  /// does not have.
  Future<void> _move(int from, int to) async {
    final _AutomationData? data = _data;
    if (data == null || _savingOrder) return;
    if (to < 0 || to >= data.queue.length) return;

    final List<_QueueProduct> reordered = List<_QueueProduct>.of(data.queue);
    final _QueueProduct moved = reordered.removeAt(from);
    reordered.insert(to, moved);

    setState(() {
      _data = data.copyWith(
        queue: <_QueueProduct>[
          for (int i = 0; i < reordered.length; i++)
            reordered[i].copyWith(orderIndex: i + 1),
        ],
      );
      _savingOrder = true;
    });

    if (ref.read(demoModeProvider)) {
      if (mounted) {
        _snack('Demo build — that order was not sent to a backend.');
        setState(() => _savingOrder = false);
      }
      return;
    }

    final bool ok = await _post(<String, dynamic>{
      'action': 'reorder',
      'orderedProductIds': <String>[
        for (final _QueueProduct product in reordered) product.id,
      ],
    });
    if (!mounted) return;
    setState(() => _savingOrder = false);
    if (ok) {
      _snack(
        'Sequence saved — “${moved.title}” is now #${to + 1} in rotation.',
      );
    }
    await _load(silent: true);
  }

  Future<void> _toggleDaily(_QueueProduct product) async {
    await _toggle(product, daily: true);
  }

  Future<void> _toggleVideo(_QueueProduct product) async {
    await _toggle(product, daily: false);
  }

  Future<void> _toggle(_QueueProduct product, {required bool daily}) async {
    if (_busyId != null) return;
    final bool next = daily ? !product.daily : !product.video;

    setState(() => _busyId = product.id);

    if (ref.read(demoModeProvider)) {
      if (mounted) {
        _snack('Demo build — that switch was not sent to a backend.');
        setState(() => _busyId = null);
      }
      return;
    }

    final bool ok = await _post(<String, dynamic>{
      'action': 'update_product_settings',
      'propertyId': product.id,
      if (daily) 'autoGenerateDaily': next else 'autoGenerateVideo': next,
    });
    if (!mounted) return;
    setState(() => _busyId = null);

    if (ok) {
      if (daily) {
        _snack(
          next
              ? '“${product.title}” added to Daily Images.'
              : 'Daily Images paused for “${product.title}”.',
        );
      } else {
        _snack(
          next
              ? '“${product.title}” enrolled in the 3-day video rotation.'
              : 'Videos paused for “${product.title}”.',
        );
      }
    }
    await _load(silent: true);
  }

  Future<void> _openSettings(_QueueProduct product) async {
    final _SettingsResult? result = await showNoboSheet<_SettingsResult>(
      context: context,
      builder: (BuildContext ctx) => _ProductSettingsSheet(product: product),
    );
    if (result == null || !mounted) return;

    if (ref.read(demoModeProvider)) {
      _snack('Demo build — those specifications were not sent anywhere.');
      return;
    }

    setState(() => _busyId = product.id);
    final bool ok = await _post(<String, dynamic>{
      'action': 'update_product_settings',
      'propertyId': product.id,
      'videoDuration': result.duration,
      'customPrompt': result.prompt,
    });
    if (!mounted) return;
    setState(() => _busyId = null);
    if (ok) _snack('Updated settings for “${product.title}”.');
    await _load(silent: true);
  }

  Future<void> _addProduct() async {
    final _NewProduct? created = await showNoboSheet<_NewProduct>(
      context: context,
      builder: (BuildContext ctx) => const _AddProductSheet(),
    );
    if (created == null || !mounted) return;

    if (ref.read(demoModeProvider)) {
      _snack('Demo build — nothing was added to a backend.');
      return;
    }

    final bool ok = await _post(<String, dynamic>{
      'action': 'add_product',
      'title': created.title,
      'description': created.description,
      'price': created.price,
      'imageUrl': created.imageUrl,
      'autoGenerateDaily': true,
      'autoGenerateVideo': true,
      'videoDuration': created.duration,
    });
    if (ok && mounted) _snack('“${created.title}” added to the queue.');
    await _load(silent: true);
  }

  void _snack(String message) {
    if (!mounted) return;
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

  // ---- build ---------------------------------------------------------------

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;

    return Scaffold(
      backgroundColor: c.canvas,
      appBar: AppBar(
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
          'Creation Automation',
          style: NoboType.bodyStrong.copyWith(color: c.ink),
        ),
        actions: <Widget>[
          NoboIconButton(
            icon: Icons.add_rounded,
            tooltip: 'Add product',
            onPressed: () => unawaited(_addProduct()),
          ),
          const SizedBox(width: NoboSpace.xs),
        ],
      ),
      body: _loading
          ? const NoboLoading(label: 'Reading your automation queue…')
          : _error != null
          ? NoboErrorState(error: _error!, onRetry: () => unawaited(_retry()))
          : RefreshIndicator(
              onRefresh: () => _load(silent: true),
              color: c.primary,
              backgroundColor: c.surface,
              child: _content(c),
            ),
    );
  }

  Widget _content(NoboColors c) {
    final _AutomationData? data = _data;

    if (ref.watch(demoModeProvider) || data == null) {
      return ListView(
        physics: const AlwaysScrollableScrollPhysics(),
        padding: _pagePadding,
        children: <Widget>[
          Text(
            'Sequence your products for the automatic daily poster and the '
            '3-day video reel. Each generation takes the next product in the '
            'order below.',
            style: NoboType.caption.copyWith(
              color: c.inkSecondary,
              height: 1.5,
            ),
          ),
          const SizedBox(height: NoboSpace.base),
          NoboEmptyState(
            icon: Icons.auto_awesome_outlined,
            title: 'This queue is filled from your live catalogue',
            message:
                'Creation Automation rotates your real products through the '
                'daily poster and the video reel, so there is nothing to show in '
                'a demo build. Sign in to your own account to see whose turn is '
                'next.',
            actionLabel: 'Go to Catalogue',
            onAction: () => context.go(Routes.catalog),
          ),
        ],
      );
    }

    return ListView(
      physics: const AlwaysScrollableScrollPhysics(),
      padding: _pagePadding,
      children: <Widget>[
        // ---- What this page does -------------------------------------
        Text(
          'Sequence your products for automatic daily marketing posters and the '
          '3-day video reel round-robin.',
          style: NoboType.caption.copyWith(color: c.inkSecondary, height: 1.5),
        ),
        const SizedBox(height: NoboSpace.sm),
        // The web page links to the switchboard page that turns this whole
        // workflow on and off. It is built into the app, so it is a route.
        InkWell(
          onTap: () => context.push(Routes.profileAutomation),
          borderRadius: NoboRadius.rXs,
          child: Padding(
            padding: const EdgeInsets.symmetric(vertical: 2),
            child: Row(
              children: <Widget>[
                Icon(Icons.tune_rounded, size: 13, color: c.primary),
                const SizedBox(width: 5),
                Expanded(
                  child: Text(
                    'On/off switches & timing for the whole workflow',
                    style: NoboType.label.copyWith(color: c.primary),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                  ),
                ),
                Icon(Icons.chevron_right_rounded, size: 15, color: c.primary),
              ],
            ),
          ),
        ),
        const SizedBox(height: NoboSpace.md),
        Row(
          children: <Widget>[
            Expanded(
              child: NoboButton(
                label: 'Refresh queue',
                icon: Icons.refresh_rounded,
                variant: NoboButtonVariant.outline,
                size: NoboButtonSize.small,
                onPressed: () => unawaited(_load(silent: true)),
              ),
            ),
            const SizedBox(width: NoboSpace.sm),
            Expanded(
              child: NoboButton(
                label: 'Add product',
                icon: Icons.add_rounded,
                size: NoboButtonSize.small,
                onPressed: () => unawaited(_addProduct()),
              ),
            ),
          ],
        ),

        const SizedBox(height: NoboSpace.lg),

        // ---- The two cadences and the caption engine ------------------
        _CadenceTile(
          eyebrow: 'Cadence 1',
          title: 'Daily creatives (image)',
          description:
              'Generates a 3:4 branded poster every morning, cycling through '
              'the products in order.',
          icon: Icons.image_outlined,
          tone: c.accent,
          wash: c.accentWash,
        ),
        const SizedBox(height: 6),
        Row(
          children: <Widget>[
            Expanded(
              child: Text(
                'Active in rotation',
                style: NoboType.caption.copyWith(color: c.inkSecondary),
              ),
            ),
            Text(
              '${data.cadence.dailyActive} '
              'product${data.cadence.dailyActive == 1 ? '' : 's'}',
              style: NoboType.label.copyWith(color: c.accent),
            ),
          ],
        ),
        if (data.cadence.nextDailyLabel != null) ...<Widget>[
          const SizedBox(height: 2),
          Row(
            children: <Widget>[
              Expanded(
                child: Text(
                  'Next turn',
                  style: NoboType.caption.copyWith(color: c.inkSecondary),
                ),
              ),
              Flexible(
                child: Text(
                  data.cadence.nextDailyLabel!,
                  style: NoboType.label.copyWith(color: c.ink),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  textAlign: TextAlign.right,
                ),
              ),
            ],
          ),
        ],

        const SizedBox(height: NoboSpace.md),
        _CadenceTile(
          eyebrow: 'Cadence 2 · every 3rd day',
          title: 'Luxury video reels',
          description:
              'Produced every third day starting from product #1, with Seedance '
              '2 photorealistic visuals.',
          icon: Icons.movie_outlined,
          tone: c.credit,
          wash: c.creditWash,
        ),
        const SizedBox(height: 6),
        Row(
          children: <Widget>[
            Expanded(
              child: Text(
                'Cadence status',
                style: NoboType.caption.copyWith(color: c.inkSecondary),
              ),
            ),
            NoboPill(
              label: data.cadence.videoDueToday
                  ? 'Video due today'
                  : 'Due in ${data.cadence.daysUntilNextVideo} '
                        'day${data.cadence.daysUntilNextVideo == 1 ? '' : 's'}',
              tone: data.cadence.videoDueToday
                  ? NoboPillTone.positive
                  : NoboPillTone.credit,
              dense: true,
            ),
          ],
        ),
        if (data.cadence.nextVideoLabel != null) ...<Widget>[
          const SizedBox(height: 2),
          Row(
            children: <Widget>[
              Expanded(
                child: Text(
                  'Next video turn',
                  style: NoboType.caption.copyWith(color: c.inkSecondary),
                ),
              ),
              Flexible(
                child: Text(
                  data.cadence.nextVideoLabel!,
                  style: NoboType.label.copyWith(color: c.ink),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  textAlign: TextAlign.right,
                ),
              ),
            ],
          ),
        ],

        const SizedBox(height: NoboSpace.md),
        _captionEngine(c, data.cadence),

        const SizedBox(height: NoboSpace.lg),
        _forecast(c, data.forecast),

        const SizedBox(height: NoboSpace.lg),
        _queue(c, data.queue),
      ],
    );
  }

  /// The dark "Golden Luxury" card. The caption specification is part of the
  /// cadence payload, not a local constant, so it is read from the server.
  Widget _captionEngine(NoboColors c, _Cadence cadence) {
    return Container(
      padding: const EdgeInsets.all(NoboSpace.md),
      decoration: BoxDecoration(color: c.navy, borderRadius: NoboRadius.rLg),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Icon(Icons.auto_awesome_rounded, size: 14, color: c.creditWash),
              const SizedBox(width: 6),
              Expanded(
                child: Text(
                  'Golden Luxury captions',
                  style: NoboType.bodyStrong.copyWith(color: c.onNavy),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
              ),
              const NoboPill(
                label: 'Default theme',
                tone: NoboPillTone.credit,
                dense: true,
              ),
            ],
          ),
          const SizedBox(height: 5),
          Text(
            'Subtitles rendered with restrained ${cadence.captionFont} type, '
            '${cadence.captionPosition.toLowerCase()} position, and a smooth '
            '${cadence.captionAnimation.toLowerCase()} animation.',
            style: NoboType.caption.copyWith(
              color: c.onNavy.withValues(alpha: 0.72),
              height: 1.45,
            ),
          ),
          const SizedBox(height: NoboSpace.sm),
          Wrap(
            spacing: 5,
            runSpacing: 5,
            children: <Widget>[
              _darkChip(c, cadence.captionFont),
              _darkChip(c, 'Animation: ${cadence.captionAnimation}'),
              _darkChip(c, 'Position: ${cadence.captionPosition}'),
            ],
          ),
        ],
      ),
    );
  }

  Widget _darkChip(NoboColors c, String label) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
      decoration: BoxDecoration(
        color: c.onNavy.withValues(alpha: 0.08),
        borderRadius: NoboRadius.rXs,
        border: Border.all(color: c.onNavy.withValues(alpha: 0.14)),
      ),
      child: Text(
        label,
        style: NoboType.micro.copyWith(
          color: c.creditWash,
          fontSize: 9.5,
          letterSpacing: 0.2,
        ),
      ),
    );
  }

  // ---- 14-day forecast -----------------------------------------------------

  Widget _forecast(NoboColors c, List<_ScheduleDay> days) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Row(
          children: <Widget>[
            Icon(Icons.calendar_month_outlined, size: 15, color: c.primary),
            const SizedBox(width: 6),
            Expanded(
              child: Text(
                '14-day automation forecast',
                style: NoboType.bodyStrong.copyWith(color: c.ink),
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
              ),
            ),
            const SizedBox(width: NoboSpace.sm),
            _legendDot(c, c.accent, 'Image'),
            const SizedBox(width: 8),
            _legendDot(c, c.credit, 'Video'),
          ],
        ),
        const SizedBox(height: 4),
        Text(
          'Which product generates a poster each day, and which takes the video '
          'reel every third day.',
          style: NoboType.caption.copyWith(color: c.inkSecondary, height: 1.45),
        ),
        const SizedBox(height: NoboSpace.sm),
        if (days.isEmpty)
          NoboCard(
            color: c.surfaceSunken,
            border: false,
            child: Text(
              'The forecast appears once at least one product is in a rotation.',
              style: NoboType.caption.copyWith(
                color: c.inkSecondary,
                height: 1.45,
              ),
            ),
          )
        else
          SizedBox(
            height: 208,
            child: ListView.separated(
              scrollDirection: Axis.horizontal,
              padding: EdgeInsets.zero,
              itemCount: days.length,
              separatorBuilder: (BuildContext _, int _) =>
                  const SizedBox(width: NoboSpace.sm),
              itemBuilder: (BuildContext itemCtx, int index) =>
                  _DayCard(day: days[index], width: 132),
            ),
          ),
      ],
    );
  }

  Widget _legendDot(NoboColors c, Color color, String label) {
    return Row(
      mainAxisSize: MainAxisSize.min,
      children: <Widget>[
        Container(
          width: 7,
          height: 7,
          decoration: BoxDecoration(color: color, shape: BoxShape.circle),
        ),
        const SizedBox(width: 4),
        Text(
          label,
          style: NoboType.caption.copyWith(
            color: c.inkTertiary,
            fontSize: 10.5,
          ),
        ),
      ],
    );
  }

  // ---- the queue -----------------------------------------------------------

  Widget _queue(NoboColors c, List<_QueueProduct> queue) {
    return NoboCard(
      padding: EdgeInsets.zero,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Padding(
            padding: const EdgeInsets.all(NoboSpace.base),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Row(
                  children: <Widget>[
                    Icon(Icons.layers_outlined, size: 15, color: c.primary),
                    const SizedBox(width: 6),
                    Expanded(
                      child: Text(
                        'Ordered round-robin products',
                        style: NoboType.bodyStrong.copyWith(color: c.ink),
                        maxLines: 2,
                      ),
                    ),
                    NoboPill(
                      label: '${queue.length} total',
                      tone: NoboPillTone.neutral,
                      dense: true,
                    ),
                  ],
                ),
                const SizedBox(height: 3),
                Text(
                  'Generations cycle strictly in this order. Use the arrows to '
                  'move a product up or down.',
                  style: NoboType.caption.copyWith(
                    color: c.inkSecondary,
                    height: 1.45,
                  ),
                ),
                if (_savingOrder) ...<Widget>[
                  const SizedBox(height: NoboSpace.sm),
                  Row(
                    children: <Widget>[
                      SizedBox(
                        width: 11,
                        height: 11,
                        child: CircularProgressIndicator(
                          strokeWidth: 1.6,
                          color: c.primary,
                        ),
                      ),
                      const SizedBox(width: 6),
                      Text(
                        'Saving sequence…',
                        style: NoboType.caption.copyWith(color: c.primary),
                      ),
                    ],
                  ),
                ],
              ],
            ),
          ),
          Divider(height: 1, color: c.hairline),
          if (queue.isEmpty)
            Padding(
              padding: const EdgeInsets.symmetric(vertical: NoboSpace.md),
              child: NoboEmptyState(
                compact: true,
                icon: Icons.layers_outlined,
                title: 'No products in the automation queue',
                message:
                    'Add a product and it joins the rotation: a poster every '
                    'morning and a reel every third day, without anyone '
                    'remembering to do it.',
                actionLabel: 'Add first product',
                onAction: () => unawaited(_addProduct()),
              ),
            )
          else
            for (int i = 0; i < queue.length; i++) ...<Widget>[
              if (i > 0) Divider(height: 1, color: c.hairline),
              _ProductRow(
                product: queue[i],
                index: i,
                total: queue.length,
                busy: _busyId == queue[i].id,
                orderLocked: _savingOrder,
                onMove: (int to) => unawaited(_move(i, to)),
                onToggleDaily: () => unawaited(_toggleDaily(queue[i])),
                onToggleVideo: () => unawaited(_toggleVideo(queue[i])),
                onSettings: () => unawaited(_openSettings(queue[i])),
              ),
            ],
          const SizedBox(height: NoboSpace.sm),
        ],
      ),
    );
  }
}

// ---------------------------------------------------------------------------
// Cadence card
// ---------------------------------------------------------------------------

class _CadenceTile extends StatelessWidget {
  const _CadenceTile({
    required this.eyebrow,
    required this.title,
    required this.description,
    required this.icon,
    required this.tone,
    required this.wash,
  });

  final String eyebrow;
  final String title;
  final String description;
  final IconData icon;
  final Color tone;
  final Color wash;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Container(
      padding: const EdgeInsets.all(NoboSpace.md),
      decoration: BoxDecoration(
        color: c.surface,
        borderRadius: NoboRadius.rLg,
        border: Border.all(color: c.border),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Container(
                width: 34,
                height: 34,
                decoration: BoxDecoration(
                  color: wash,
                  borderRadius: NoboRadius.rSm,
                ),
                child: Icon(icon, size: 17, color: tone),
              ),
              const SizedBox(width: NoboSpace.sm),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Text(
                      eyebrow.toUpperCase(),
                      style: NoboType.micro.copyWith(
                        color: c.inkTertiary,
                        fontSize: 9.5,
                        letterSpacing: 0.6,
                      ),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                    Text(
                      title,
                      style: NoboType.bodyStrong.copyWith(color: c.ink),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                  ],
                ),
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.sm),
          Text(
            description,
            style: NoboType.caption.copyWith(
              color: c.inkSecondary,
              height: 1.45,
            ),
          ),
        ],
      ),
    );
  }
}

// ---------------------------------------------------------------------------
// One day of the forecast
// ---------------------------------------------------------------------------

class _DayCard extends StatelessWidget {
  const _DayCard({required this.day, required this.width});

  final _ScheduleDay day;
  final double width;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;

    return Container(
      width: width,
      padding: const EdgeInsets.all(NoboSpace.sm),
      decoration: BoxDecoration(
        color: day.isVideoDay ? c.creditWash : c.surfaceSunken,
        borderRadius: NoboRadius.rMd,
        border: Border.all(color: day.isVideoDay ? c.credit : c.border),
      ),
      // The card is one column in a horizontal timeline, so it has a fixed
      // height and its content is allowed to scroll rather than overflow when
      // the owner has raised their text size.
      child: SingleChildScrollView(
        physics: const ClampingScrollPhysics(),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            Row(
              children: <Widget>[
                Expanded(
                  child: Text(
                    day.label,
                    style: NoboType.label.copyWith(color: c.ink),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                  ),
                ),
                if (day.isVideoDay)
                  const NoboPill(
                    label: 'Video day',
                    tone: NoboPillTone.credit,
                    dense: true,
                  ),
              ],
            ),
            Text(
              day.dateLabel,
              style: NoboType.caption.copyWith(
                color: c.inkTertiary,
                fontSize: 10,
              ),
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
            ),
            const SizedBox(height: 6),
            Container(
              width: double.infinity,
              padding: const EdgeInsets.all(5),
              decoration: BoxDecoration(
                color: c.surface,
                borderRadius: NoboRadius.rXs,
                border: Border.all(color: c.border),
              ),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Row(
                    children: <Widget>[
                      Icon(Icons.image_outlined, size: 9, color: c.accent),
                      const SizedBox(width: 3),
                      Expanded(
                        child: Text(
                          'IMAGE POSTER',
                          style: NoboType.micro.copyWith(
                            color: c.accent,
                            fontSize: 8,
                            letterSpacing: 0.4,
                          ),
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                        ),
                      ),
                    ],
                  ),
                  Text(
                    day.imageTitle ?? '—',
                    style: NoboType.caption.copyWith(
                      color: c.ink,
                      fontWeight: FontWeight.w600,
                    ),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                  ),
                ],
              ),
            ),
            const SizedBox(height: 5),
            if (day.isVideoDay)
              Container(
                width: double.infinity,
                padding: const EdgeInsets.all(5),
                decoration: BoxDecoration(
                  color: c.credit,
                  borderRadius: NoboRadius.rXs,
                ),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Row(
                      children: <Widget>[
                        Icon(Icons.movie_outlined, size: 9, color: c.onPrimary),
                        const SizedBox(width: 3),
                        Expanded(
                          child: Text(
                            'LUXURY VIDEO',
                            style: NoboType.micro.copyWith(
                              color: c.onPrimary,
                              fontSize: 8,
                              letterSpacing: 0.4,
                            ),
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                          ),
                        ),
                      ],
                    ),
                    Text(
                      day.videoTitle ?? '—',
                      style: NoboType.caption.copyWith(
                        color: c.onPrimary,
                        fontWeight: FontWeight.w700,
                      ),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                    if (day.videoDuration != null)
                      Text(
                        '${day.videoDuration}s · Golden Luxury',
                        style: NoboType.micro.copyWith(
                          color: c.onPrimary.withValues(alpha: 0.85),
                          fontSize: 8,
                          letterSpacing: 0.1,
                        ),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                      ),
                  ],
                ),
              )
            else
              Text(
                'No video scheduled',
                style: NoboType.caption.copyWith(
                  color: c.inkTertiary,
                  fontSize: 10,
                ),
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
              ),
            if (day.dayIndex == 1) ...<Widget>[
              const SizedBox(height: 5),
              Text(
                'Sequence starts here',
                style: NoboType.micro.copyWith(
                  color: c.credit,
                  fontSize: 8,
                  letterSpacing: 0.2,
                ),
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
              ),
            ],
          ],
        ),
      ),
    );
  }
}

// ---------------------------------------------------------------------------
// One product in the queue
// ---------------------------------------------------------------------------

class _ProductRow extends StatelessWidget {
  const _ProductRow({
    required this.product,
    required this.index,
    required this.total,
    required this.busy,
    required this.orderLocked,
    required this.onMove,
    required this.onToggleDaily,
    required this.onToggleVideo,
    required this.onSettings,
  });

  final _QueueProduct product;
  final int index;
  final int total;
  final bool busy;
  final bool orderLocked;
  final ValueChanged<int> onMove;
  final VoidCallback onToggleDaily;
  final VoidCallback onToggleVideo;
  final VoidCallback onSettings;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final bool first = index == 0;
    final bool last = index == total - 1;

    return Padding(
      padding: const EdgeInsets.all(NoboSpace.md),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              // Up / down, with the position between them — the web page's own
              // arrangement, which keeps the number next to the arrows that
              // change it.
              Column(
                children: <Widget>[
                  _arrow(
                    c,
                    icon: Icons.keyboard_arrow_up_rounded,
                    tooltip: 'Move up in rotation',
                    enabled: !first && !orderLocked,
                    onTap: () => onMove(index - 1),
                  ),
                  Container(
                    width: 26,
                    height: 22,
                    alignment: Alignment.center,
                    decoration: BoxDecoration(
                      color: c.navy,
                      borderRadius: NoboRadius.rXs,
                    ),
                    child: Text(
                      '#${product.orderIndex}',
                      style: NoboType.numeric(NoboType.micro).copyWith(
                        color: c.onNavy,
                        fontSize: 9.5,
                        letterSpacing: 0,
                      ),
                      maxLines: 1,
                    ),
                  ),
                  _arrow(
                    c,
                    icon: Icons.keyboard_arrow_down_rounded,
                    tooltip: 'Move down in rotation',
                    enabled: !last && !orderLocked,
                    onTap: () => onMove(index + 1),
                  ),
                ],
              ),
              const SizedBox(width: NoboSpace.sm),
              _thumb(c, first: first),
              const SizedBox(width: NoboSpace.sm),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Text(
                      product.title,
                      style: NoboType.bodyStrong.copyWith(color: c.ink),
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                    ),
                    if (first) ...<Widget>[
                      const SizedBox(height: 3),
                      const NoboPill(
                        label: 'Starts video sequence',
                        tone: NoboPillTone.credit,
                        dense: true,
                      ),
                    ],
                    if (product.price.isNotEmpty)
                      Text(
                        product.price,
                        style: NoboType.caption.copyWith(
                          color: c.inkSecondary,
                          fontWeight: FontWeight.w600,
                        ),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                      ),
                    const SizedBox(height: 2),
                    Text(
                      product.description.isEmpty
                          ? 'No description provided'
                          : product.description,
                      style: NoboType.caption.copyWith(
                        color: c.inkTertiary,
                        height: 1.4,
                      ),
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                    ),
                  ],
                ),
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.sm),
          Wrap(
            spacing: 5,
            runSpacing: 5,
            children: <Widget>[
              NoboPill(
                label: '${product.imageCount} creatives made',
                icon: Icons.image_outlined,
                tone: NoboPillTone.accent,
                dense: true,
              ),
              NoboPill(
                label: '${product.videoCount} videos made',
                icon: Icons.movie_outlined,
                tone: NoboPillTone.credit,
                dense: true,
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.sm),
          Row(
            children: <Widget>[
              Expanded(
                child: _SwitchChip(
                  label: 'Daily image',
                  detail: product.daily ? 'Active' : 'Paused',
                  value: product.daily,
                  enabled: !busy,
                  tone: c.accent,
                  wash: c.accentWash,
                  onChanged: onToggleDaily,
                ),
              ),
              const SizedBox(width: 6),
              Expanded(
                child: _SwitchChip(
                  label: '3-day video',
                  detail: product.video
                      ? '${product.videoDuration}s reel'
                      : 'Paused',
                  value: product.video,
                  enabled: !busy,
                  tone: c.credit,
                  wash: c.creditWash,
                  onChanged: onToggleVideo,
                ),
              ),
              const SizedBox(width: 6),
              NoboIconButton(
                icon: Icons.tune_rounded,
                size: 34,
                tooltip: 'Video duration and creative direction',
                onPressed: busy ? null : onSettings,
              ),
            ],
          ),
        ],
      ),
    );
  }

  Widget _thumb(NoboColors c, {required bool first}) {
    return SizedBox(
      width: 46,
      height: 46,
      child: ClipRRect(
        borderRadius: NoboRadius.rSm,
        child: Stack(
          fit: StackFit.expand,
          children: <Widget>[
            ColoredBox(
              color: c.surfaceSunken,
              child: product.imageUrl.isEmpty
                  ? Icon(Icons.image_outlined, size: 17, color: c.inkTertiary)
                  : CachedNetworkImage(
                      imageUrl: product.imageUrl,
                      fit: BoxFit.cover,
                      placeholder: (BuildContext _, String _) =>
                          ColoredBox(color: c.surfaceSunken),
                      errorWidget: (BuildContext _, String _, Object _) => Icon(
                        Icons.image_not_supported_outlined,
                        size: 16,
                        color: c.inkTertiary,
                      ),
                    ),
            ),
            if (first)
              Positioned(
                left: 0,
                top: 0,
                child: Container(
                  padding: const EdgeInsets.symmetric(
                    horizontal: 3,
                    vertical: 1,
                  ),
                  color: c.credit,
                  child: Text(
                    '1st',
                    style: NoboType.micro.copyWith(
                      color: c.onPrimary,
                      fontSize: 7.5,
                      letterSpacing: 0.2,
                    ),
                  ),
                ),
              ),
          ],
        ),
      ),
    );
  }

  Widget _arrow(
    NoboColors c, {
    required IconData icon,
    required String tooltip,
    required bool enabled,
    required VoidCallback onTap,
  }) {
    return Tooltip(
      message: tooltip,
      child: InkWell(
        onTap: enabled ? onTap : null,
        borderRadius: NoboRadius.rXs,
        child: Container(
          width: 26,
          height: 22,
          alignment: Alignment.center,
          decoration: BoxDecoration(
            borderRadius: NoboRadius.rXs,
            border: Border.all(color: enabled ? c.border : c.hairline),
          ),
          child: Icon(
            icon,
            size: 15,
            color: enabled ? c.inkSecondary : c.borderStrong,
          ),
        ),
      ),
    );
  }
}

/// The web page's switch blocks: a label, the state in words, and a switch.
class _SwitchChip extends StatelessWidget {
  const _SwitchChip({
    required this.label,
    required this.detail,
    required this.value,
    required this.enabled,
    required this.tone,
    required this.wash,
    required this.onChanged,
  });

  final String label;
  final String detail;
  final bool value;
  final bool enabled;
  final Color tone;
  final Color wash;
  final VoidCallback onChanged;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Container(
      padding: const EdgeInsets.fromLTRB(7, 4, 4, 4),
      decoration: BoxDecoration(
        color: value ? wash : c.surfaceSunken,
        borderRadius: NoboRadius.rSm,
        border: Border.all(
          color: value ? tone.withValues(alpha: 0.35) : c.border,
        ),
      ),
      child: Row(
        children: <Widget>[
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              mainAxisSize: MainAxisSize.min,
              children: <Widget>[
                Text(
                  label.toUpperCase(),
                  style: NoboType.micro.copyWith(
                    color: value ? tone : c.inkTertiary,
                    fontSize: 8.5,
                    letterSpacing: 0.4,
                  ),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
                Text(
                  detail,
                  style: NoboType.caption.copyWith(
                    color: c.ink,
                    fontWeight: FontWeight.w600,
                    fontSize: 10.5,
                  ),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
              ],
            ),
          ),
          // A full-size switch inside a chip this narrow would squeeze the label
          // to nothing, so it is drawn at the phone's own density. FittedBox
          // (not Transform) because it also gives back the layout height.
          SizedBox(
            width: 42,
            height: 26,
            child: FittedBox(
              fit: BoxFit.contain,
              child: Switch.adaptive(
                value: value,
                onChanged: enabled ? (bool _) => onChanged() : null,
              ),
            ),
          ),
        ],
      ),
    );
  }
}

// ---------------------------------------------------------------------------
// Settings sheet — video duration, caption engine, creative direction
// ---------------------------------------------------------------------------

typedef _SettingsResult = ({int duration, String prompt});

class _ProductSettingsSheet extends StatefulWidget {
  const _ProductSettingsSheet({required this.product});

  final _QueueProduct product;

  @override
  State<_ProductSettingsSheet> createState() => _ProductSettingsSheetState();
}

class _ProductSettingsSheetState extends State<_ProductSettingsSheet> {
  static const List<int> _durations = <int>[15, 30, 45, 60];

  late int _duration = _durations.contains(widget.product.videoDuration)
      ? widget.product.videoDuration
      : 30;
  late final TextEditingController _prompt = TextEditingController(
    text: widget.product.videoPrompt.isNotEmpty
        ? widget.product.videoPrompt
        : widget.product.imagePrompt,
  );

  @override
  void dispose() {
    _prompt.dispose();
    super.dispose();
  }

  void _save() {
    Navigator.of(context)
        .pop((duration: _duration, prompt: _prompt.text.trim()));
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
            title: widget.product.title,
            subtitle: 'Round-robin settings',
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
                Text(
                  'VIDEO REEL DURATION (EVERY 3RD DAY)',
                  style: NoboType.micro.copyWith(
                    color: c.inkTertiary,
                    fontSize: 9.5,
                    letterSpacing: 0.6,
                  ),
                ),
                const SizedBox(height: NoboSpace.xs),
                Row(
                  children: <Widget>[
                    for (final int seconds in _durations) ...<Widget>[
                      if (seconds != _durations.first) const SizedBox(width: 6),
                      Expanded(child: _durationTile(c, seconds)),
                    ],
                  ],
                ),
                const SizedBox(height: NoboSpace.base),
                _captionSpec(c),
                const SizedBox(height: NoboSpace.base),
                Text(
                  'PRODUCT-SPECIFIC CREATIVE DIRECTION (OPTIONAL)',
                  style: NoboType.micro.copyWith(
                    color: c.inkTertiary,
                    fontSize: 9.5,
                    letterSpacing: 0.6,
                  ),
                ),
                const SizedBox(height: NoboSpace.xs),
                NoboTextField(
                  controller: _prompt,
                  maxLines: 4,
                  hint:
                      'e.g. Prime Rohini Sector 24 location, 110 gaj 3 BHK '
                      'builder floors, lift and parking, 1 km to Rithala Metro…',
                ),
                const SizedBox(height: NoboSpace.xs),
                Text(
                  'Leave empty to use automatic AI optimal copy and styling.',
                  style: NoboType.caption.copyWith(
                    color: c.inkTertiary,
                    fontSize: 10.5,
                  ),
                ),
                const SizedBox(height: NoboSpace.base),
                Row(
                  children: <Widget>[
                    Expanded(
                      child: NoboButton(
                        label: 'Cancel',
                        variant: NoboButtonVariant.ghost,
                        size: NoboButtonSize.small,
                        onPressed: () => Navigator.of(context).pop(),
                      ),
                    ),
                    const SizedBox(width: NoboSpace.sm),
                    Expanded(
                      child: NoboButton(
                        label: 'Save specifications',
                        icon: Icons.check_rounded,
                        size: NoboButtonSize.small,
                        onPressed: _save,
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

  Widget _durationTile(NoboColors c, int seconds) {
    final bool selected = _duration == seconds;
    return Semantics(
      selected: selected,
      button: true,
      child: InkWell(
        onTap: () => setState(() => _duration = seconds),
        borderRadius: NoboRadius.rSm,
        child: Container(
          padding: const EdgeInsets.symmetric(
            vertical: NoboSpace.sm,
            horizontal: 4,
          ),
          decoration: BoxDecoration(
            color: selected ? c.credit : c.surfaceSunken,
            borderRadius: NoboRadius.rSm,
            border: Border.all(
              color: selected ? c.credit : c.border,
              width: selected ? 2 : 1,
            ),
          ),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              Text(
                '${seconds}s',
                style: NoboType.numeric(NoboType.label).copyWith(
                  color: selected ? c.onPrimary : c.ink,
                  fontWeight: FontWeight.w700,
                ),
                maxLines: 1,
              ),
              Text(
                seconds == 30 ? 'Default' : '$seconds sec',
                style: NoboType.micro.copyWith(
                  color: selected
                      ? c.onPrimary.withValues(alpha: 0.85)
                      : c.inkTertiary,
                  fontSize: 8,
                  letterSpacing: 0.1,
                ),
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
              ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _captionSpec(NoboColors c) {
    return Container(
      padding: const EdgeInsets.all(NoboSpace.md),
      decoration: BoxDecoration(color: c.navy, borderRadius: NoboRadius.rMd),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Icon(Icons.auto_awesome_rounded, size: 13, color: c.creditWash),
              const SizedBox(width: 5),
              Expanded(
                child: Text(
                  'Caption engine (Remotion)',
                  style: NoboType.label.copyWith(color: c.creditWash),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
              ),
              const NoboPill(
                label: 'Golden Luxury',
                tone: NoboPillTone.credit,
                dense: true,
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.sm),
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Expanded(child: _specCell(c, 'Animation', 'Fade In')),
              Expanded(child: _specCell(c, 'Position', 'Center (reel)')),
              Expanded(child: _specCell(c, 'Font', 'Outfit 54px')),
            ],
          ),
        ],
      ),
    );
  }

  Widget _specCell(NoboColors c, String label, String value) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Text(
          label,
          style: NoboType.micro.copyWith(
            color: c.onNavy.withValues(alpha: 0.55),
            fontSize: 8.5,
            letterSpacing: 0.2,
          ),
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
        ),
        Text(
          value,
          style: NoboType.caption.copyWith(
            color: c.onNavy,
            fontWeight: FontWeight.w600,
          ),
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
        ),
      ],
    );
  }
}

// ---------------------------------------------------------------------------
// Add-product sheet
// ---------------------------------------------------------------------------

typedef _NewProduct = ({
  String title,
  String description,
  String price,
  String imageUrl,
  int duration,
});

class _AddProductSheet extends StatefulWidget {
  const _AddProductSheet();

  @override
  State<_AddProductSheet> createState() => _AddProductSheetState();
}

class _AddProductSheetState extends State<_AddProductSheet> {
  static const List<({int value, String label})> _durations =
      <({int value, String label})>[
        (value: 15, label: '15 seconds'),
        (value: 30, label: '30 seconds (default)'),
        (value: 45, label: '45 seconds'),
        (value: 60, label: '60 seconds'),
      ];

  final TextEditingController _title = TextEditingController();
  final TextEditingController _description = TextEditingController();
  final TextEditingController _price = TextEditingController();
  final TextEditingController _imageUrl = TextEditingController();

  int _duration = 30;
  String? _error;

  @override
  void dispose() {
    _title.dispose();
    _description.dispose();
    _price.dispose();
    _imageUrl.dispose();
    super.dispose();
  }

  void _submit() {
    final String title = _title.text.trim();
    final String description = _description.text.trim();
    if (title.isEmpty || description.isEmpty) {
      setState(
        () => _error =
            'A product needs a title and a description before it can '
            'be marketed automatically.',
      );
      return;
    }
    Navigator.of(context).pop((
      title: title,
      description: description,
      price: _price.text.trim(),
      imageUrl: _imageUrl.text.trim(),
      duration: _duration,
    ));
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
            title: 'Add product to automation',
            subtitle: 'Queue enrollment',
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
                  label: 'Product / property title',
                  hint: 'e.g. Umang Residency 3 BHK',
                  textCapitalization: TextCapitalization.words,
                ),
                const SizedBox(height: NoboSpace.md),
                NoboTextField(
                  controller: _description,
                  label: 'Details / features',
                  hint:
                      'e.g. Freehold builder floors, lift, reserved parking, '
                      'prime location…',
                  maxLines: 3,
                  textCapitalization: TextCapitalization.sentences,
                ),
                const SizedBox(height: NoboSpace.md),
                NoboTextField(
                  controller: _price,
                  label: 'Price (optional)',
                  hint: 'e.g. ₹65 Lakhs',
                  textCapitalization: TextCapitalization.sentences,
                ),
                const SizedBox(height: NoboSpace.md),
                Text(
                  'VIDEO REEL DURATION',
                  style: NoboType.micro.copyWith(
                    color: c.inkTertiary,
                    fontSize: 9.5,
                    letterSpacing: 0.6,
                  ),
                ),
                const SizedBox(height: NoboSpace.xs),
                NoboSegmented<int>(
                  segments: <({int value, String label})>[
                    for (final ({int value, String label}) option in _durations)
                      (value: option.value, label: '${option.value}s'),
                  ],
                  selected: _duration,
                  onChanged: (int value) => setState(() => _duration = value),
                ),
                const SizedBox(height: 4),
                Text(
                  _durations
                      .firstWhere(
                        (({int value, String label}) o) => o.value == _duration,
                      )
                      .label,
                  style: NoboType.caption.copyWith(
                    color: c.inkTertiary,
                    fontSize: 10.5,
                  ),
                ),
                const SizedBox(height: NoboSpace.md),
                NoboTextField(
                  controller: _imageUrl,
                  label: 'Reference image URL (optional)',
                  hint: 'https://…',
                  keyboardType: TextInputType.url,
                ),
                if (_error != null) ...<Widget>[
                  const SizedBox(height: NoboSpace.md),
                  NoboInlineError(
                    message: _error!,
                    onDismiss: () => setState(() => _error = null),
                  ),
                ],
                const SizedBox(height: NoboSpace.base),
                Row(
                  children: <Widget>[
                    Expanded(
                      child: NoboButton(
                        label: 'Cancel',
                        variant: NoboButtonVariant.ghost,
                        size: NoboButtonSize.small,
                        onPressed: () => Navigator.of(context).pop(),
                      ),
                    ),
                    const SizedBox(width: NoboSpace.sm),
                    Expanded(
                      child: NoboButton(
                        label: 'Add to round-robin',
                        icon: Icons.check_rounded,
                        size: NoboButtonSize.small,
                        onPressed: _submit,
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

// ---------------------------------------------------------------------------
// Models
// ---------------------------------------------------------------------------

@immutable
class _QueueProduct {
  const _QueueProduct({
    required this.id,
    required this.title,
    required this.description,
    required this.price,
    required this.imageUrl,
    required this.daily,
    required this.video,
    required this.orderIndex,
    required this.videoDuration,
    required this.videoPrompt,
    required this.imagePrompt,
    required this.imageCount,
    required this.videoCount,
  });

  final String id;
  final String title;
  final String description;
  final String price;
  final String imageUrl;
  final bool daily;
  final bool video;
  final int orderIndex;
  final int videoDuration;
  final String videoPrompt;
  final String imagePrompt;
  final int imageCount;
  final int videoCount;

  _QueueProduct copyWith({int? orderIndex}) {
    return _QueueProduct(
      id: id,
      title: title,
      description: description,
      price: price,
      imageUrl: imageUrl,
      daily: daily,
      video: video,
      orderIndex: orderIndex ?? this.orderIndex,
      videoDuration: videoDuration,
      videoPrompt: videoPrompt,
      imagePrompt: imagePrompt,
      imageCount: imageCount,
      videoCount: videoCount,
    );
  }

  static _QueueProduct fromJson(Map<String, dynamic> json) {
    final Map<String, dynamic> video = _map(json['videoSettings']);
    final Map<String, dynamic> image = _map(json['imageSettings']);
    final Map<String, dynamic> stats = _map(json['stats']);

    return _QueueProduct(
      id: _str(json['id']),
      title: _str(json['title'], 'Untitled product'),
      description: _str(json['description']),
      price: _str(json['price']),
      imageUrl: _str(json['imageUrl']),
      daily: json['autoGenerateDaily'] == true,
      video: json['autoGenerateVideo'] == true,
      orderIndex: _int(json['orderIndex'], 1),
      videoDuration: _int(video['duration'], 30),
      videoPrompt: _str(video['customPrompt']),
      imagePrompt: _str(image['customPrompt']),
      imageCount: _int(stats['imageCount'], 0),
      videoCount: _int(stats['videoCount'], 0),
    );
  }
}

@immutable
class _Cadence {
  const _Cadence({
    required this.dailyActive,
    required this.videoActive,
    required this.total,
    required this.nextDailyLabel,
    required this.nextVideoLabel,
    required this.videoDueToday,
    required this.daysUntilNextVideo,
    required this.captionFont,
    required this.captionAnimation,
    required this.captionPosition,
  });

  final int dailyActive;
  final int videoActive;
  final int total;
  final String? nextDailyLabel;
  final String? nextVideoLabel;
  final bool videoDueToday;
  final int daysUntilNextVideo;
  final String captionFont;
  final String captionAnimation;
  final String captionPosition;

  static const _Cadence empty = _Cadence(
    dailyActive: 0,
    videoActive: 0,
    total: 0,
    nextDailyLabel: null,
    nextVideoLabel: null,
    videoDueToday: false,
    daysUntilNextVideo: 3,
    captionFont: 'Outfit 54px',
    captionAnimation: 'Fade In',
    captionPosition: 'Center',
  );

  static _Cadence fromJson(Map<String, dynamic> json) {
    final Map<String, dynamic> caption = _map(json['captionSpecification']);
    final String family = _str(caption['fontFamily'], 'Outfit');
    final String size = _str(caption['fontSize'], '54px');

    return _Cadence(
      dailyActive: _int(json['dailyActiveCount'], 0),
      videoActive: _int(json['videoActiveCount'], 0),
      total: _int(json['totalProductsCount'], 0),
      nextDailyLabel: _productLabel(json['nextDailyProduct']),
      nextVideoLabel: _productLabel(json['nextVideoProduct']),
      videoDueToday: json['isVideoDueToday'] == true,
      daysUntilNextVideo: _int(json['daysUntilNextVideo'], 0),
      captionFont: '$family $size',
      captionAnimation: _pretty(_str(caption['animation'], 'fade')),
      captionPosition: _pretty(_str(caption['position'], 'center')),
    );
  }

  /// `#3 Umang Residency` — the position and the name, as the web card prints it.
  static String? _productLabel(Object? raw) {
    if (raw is! Map<String, dynamic>) return null;
    final String title = _str(raw['title']);
    if (title.isEmpty) return null;
    final int order = _int(raw['orderIndex'], 1);
    return '#$order $title';
  }
}

@immutable
class _ScheduleDay {
  const _ScheduleDay({
    required this.dayIndex,
    required this.label,
    required this.dateLabel,
    required this.imageTitle,
    required this.videoTitle,
    required this.videoDuration,
    required this.isVideoDay,
  });

  final int dayIndex;
  final String label;
  final String dateLabel;
  final String? imageTitle;
  final String? videoTitle;
  final int? videoDuration;
  final bool isVideoDay;

  static _ScheduleDay fromJson(Map<String, dynamic> json) {
    final Object? video = json['videoProduct'];
    final Object? image = json['imageProduct'];
    final int seconds = video is Map<String, dynamic>
        ? _int(video['duration'], 0)
        : 0;
    return _ScheduleDay(
      dayIndex: _int(json['dayIndex'], 0),
      label: _str(json['dayLabel'], 'Day'),
      dateLabel: _str(json['dateFormatted']),
      imageTitle: image is Map<String, dynamic> ? _str(image['title']) : null,
      videoTitle: video is Map<String, dynamic> ? _str(video['title']) : null,
      // A day with no video, or one whose duration is unset, has no length to
      // print — that is a gap, not a zero-second reel.
      videoDuration: seconds > 0 ? seconds : null,
      isVideoDay: json['isVideoDay'] == true,
    );
  }
}

@immutable
class _AutomationData {
  const _AutomationData({
    required this.queue,
    required this.cadence,
    required this.forecast,
  });

  final List<_QueueProduct> queue;
  final _Cadence cadence;
  final List<_ScheduleDay> forecast;

  _AutomationData copyWith({List<_QueueProduct>? queue}) {
    return _AutomationData(
      queue: queue ?? this.queue,
      cadence: cadence,
      forecast: forecast,
    );
  }

  static _AutomationData fromJson(Map<String, dynamic> json) {
    if (json['success'] == false) {
      throw const NoboFailure(
        NoboFailureKind.server,
        'Your automation queue could not be read.',
      );
    }

    final Object? rawQueue = json['queue'];
    final List<_QueueProduct> queue = rawQueue is List
        ? <_QueueProduct>[
            for (final Object? item in rawQueue)
              if (item is Map<String, dynamic>) _QueueProduct.fromJson(item),
          ]
        : const <_QueueProduct>[];

    final Object? rawCadence = json['cadence'];
    final _Cadence cadence = rawCadence is Map<String, dynamic>
        ? _Cadence.fromJson(rawCadence)
        : _Cadence.empty;

    final Object? rawForecast = json['scheduleForecast'];
    final List<_ScheduleDay> forecast = rawForecast is List
        ? <_ScheduleDay>[
            for (final Object? item in rawForecast)
              if (item is Map<String, dynamic>) _ScheduleDay.fromJson(item),
          ]
        : const <_ScheduleDay>[];

    return _AutomationData(queue: queue, cadence: cadence, forecast: forecast);
  }
}

// ---------------------------------------------------------------------------
// Parsing helpers
// ---------------------------------------------------------------------------

Map<String, dynamic> _map(Object? raw) {
  if (raw is Map<String, dynamic>) return raw;
  if (raw is Map) {
    return raw.map(
      (Object? key, Object? value) => MapEntry(key.toString(), value),
    );
  }
  return <String, dynamic>{};
}

String _str(Object? raw, [String fallback = '']) {
  if (raw is String) {
    final String value = raw.trim();
    return value.isEmpty ? fallback : value;
  }
  if (raw is num) return '$raw';
  return fallback;
}

int _int(Object? raw, int fallback) {
  if (raw is int) return raw;
  if (raw is num) return raw.round();
  if (raw is String) {
    final int? parsed = int.tryParse(raw.trim());
    if (parsed != null) return parsed;
  }
  return fallback;
}

/// `fade` → `Fade In`, `center` → `Center`. The server sends the engine's own
/// vocabulary; the card shows the words the owner reads.
String _pretty(String raw) {
  final String value = raw.trim();
  if (value.isEmpty) return '';
  switch (value.toLowerCase()) {
    case 'fade':
      return 'Fade In';
    case 'slide':
      return 'Slide';
    case 'pop':
      return 'Pop';
    default:
      return value
          .split(RegExp(r'[\s_-]+'))
          .where((String word) => word.isNotEmpty)
          .map(
            (String word) =>
                '${word[0].toUpperCase()}${word.substring(1).toLowerCase()}',
          )
          .join(' ');
  }
}
