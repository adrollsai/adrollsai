/// Four settings pages from the web dashboard, and where each one's data lives —
/// that determines how far a native port can go.
///
/// * `app/dashboard/plugins/page.tsx` reads `profiles` (the 99acres token is a
///   column of its own; Housing.com and Magicbricks keep theirs inside
///   `profiles.badges` behind `__WEBHOOK_TOKEN_*__:` prefixes) and calls
///   `POST /api/plugins/generate-webhook` to mint or rotate one. That route
///   authenticates from the dashboard's SSR **cookie** only — it has no Bearer
///   path — so a native client cannot reach it. The generate and regenerate
///   buttons therefore say exactly that and offer the dashboard, rather than
///   faking a rotation the account never received.
/// * `app/dashboard/reference-library/page.tsx` reads and writes
///   `reference_creatives` from the browser and uploads through
///   `POST /api/upload/sign` into the `reference-creatives` folder. The sign
///   route *does* accept a Bearer token, so the whole page works natively.
/// * `app/dashboard/skills/page.tsx` is `/api/agent/skills`: GET and POST are
///   Bearer aware, while the enable toggle (PATCH) and the delete (DELETE) have
///   no counterpart in `NoboHttp`. Those two writes go straight at
///   `agent_skills`, which scopes every write to `auth.uid() = user_id` — the
///   same filter the route applies server side, on the caller's own rows.
/// * `app/dashboard/feed/page.tsx` reads and writes `posts` from the browser and
///   pings `POST /api/feed/notify` so the workspace's PWA subscribers get a
///   push. That route takes no session at all, so the app calls it unchanged.
library;

import 'dart:async';
import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart' show Clipboard, ClipboardData;
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:image_picker/image_picker.dart';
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
import '../../core/ui/media.dart';
import '../../core/ui/surfaces.dart';
import '../../core/utils/format.dart';
import '../../data/repositories/nobo_failure.dart';
import '../pwa/skills_drawer.dart' show AgentSkill;

/// One `reference_creatives` row, as the repository returns it. A record rather
/// than a model: the library only ever needs these four fields.
typedef _Reference = ({
  String id,
  String category,
  String url,
  DateTime? createdAt,
});

/// One `posts` row — the landing-page feed's unit.
typedef _Post = ({
  String id,
  String title,
  String content,
  String? imageUrl,
  String? linkUrl,
  String? youtubeUrl,
  DateTime? createdAt,
});

const EdgeInsets _pagePadding = EdgeInsets.fromLTRB(
  NoboSpace.gutter,
  0,
  NoboSpace.gutter,
  NoboSpace.giant,
);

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

Future<void> _copy(BuildContext context, String value, String confirmation) async {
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

String _categoryLabel(String category) => switch (category) {
  'high_converting' => 'High converting',
  'edm' => 'EDM',
  _ => 'Premium',
};

/// A loader or an error inside a scrolling page, given a height of its own: both
/// widgets centre themselves, and a `Center` in an unbounded `ListView` cannot
/// lay out.
Widget _bounded(Widget child, {double height = 320}) =>
    SizedBox(height: height, child: child);

// ===========================================================================
// Plugins & integrations
// ===========================================================================

/// PLUGINS & INTEGRATIONS — `app/dashboard/plugins/page.tsx`.
///
/// Three lead sources can push leads into the CRM, each through its own inbound
/// webhook URL: 99acres, Housing.com and Magicbricks. The page's whole job is to
/// hand the owner that URL (and, for Magicbricks, an API key plus the exact
/// questionnaire their account manager asks for) so a portal can be pointed at
/// the workspace.
///
/// What the app can and cannot do is stated per card instead of hidden behind a
/// disabled button: the existing URL is read from `profiles` and can be copied
/// and opened, while minting or rotating one needs the dashboard session that
/// the route behind it authenticates from a cookie.
class PluginsScreen extends ConsumerStatefulWidget {
  const PluginsScreen({super.key});

  @override
  ConsumerState<PluginsScreen> createState() => _PluginsScreenState();
}

class _PluginsScreenState extends ConsumerState<PluginsScreen> {
  bool _loading = true;
  Object? _error;
  String _businessName = '';
  String _email = '';
  String? _token99;
  String? _housingToken;
  String? _magicbricksToken;

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  /// The web app builds these URLs from `window.location.origin`; the app builds
  /// them from the configured backend origin, which is the same host.
  String get _origin {
    const String base = NoboEnv.apiBaseUrl;
    return base.endsWith('/') ? base.substring(0, base.length - 1) : base;
  }

  String? get _url99 =>
      _token99 == null ? null : '$_origin/api/webhooks/99acres/$_token99';
  String? get _housingUrl => _housingToken == null
      ? null
      : '$_origin/api/webhooks/housing/$_housingToken';
  String? get _magicbricksUrl => _magicbricksToken == null
      ? null
      : '$_origin/api/webhooks/magicbricks/$_magicbricksToken';
  String get _magicbricksEndpoint => '$_origin/api/webhooks/magicbricks';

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
      final credentials = await ref
          .read(workspaceRepositoryProvider)
          .integrationCredentials();
      if (!mounted) return;
      setState(() {
        _businessName = credentials.businessName;
        _email = credentials.email;
        _token99 = credentials.token99acres;
        _housingToken = credentials.housingToken;
        _magicbricksToken = credentials.magicbricksToken;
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

  /// The honest answer to the generate/regenerate button.
  Future<void> _explainGenerate(
    String serviceName, {
    bool regenerate = false,
  }) async {
    final bool open = await showNoboConfirm(
      context: context,
      title: regenerate
          ? 'Regenerate the $serviceName webhook?'
          : 'Create the $serviceName webhook?',
      message: regenerate
          ? 'A webhook key is minted on the Nobogent dashboard, where the server can write the '
                'token to your profile — the app has no route that will do it for a phone. '
                'Regenerating there invalidates the current URL at once, so anything '
                '$serviceName is already posting to stops working until they have the new one.'
          : 'Webhook keys are minted on the Nobogent dashboard, where the server can write the '
                'token to your profile. The app can show and copy the URL already attached to '
                'your account, but it cannot create one.',
      confirmLabel: 'Open dashboard',
      cancelLabel: 'Close',
    );
    if (!open || !mounted) return;
    await _openUrl(context, '$_origin/dashboard/plugins');
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final bool demo = ref.watch(demoModeProvider);

    return Scaffold(
      backgroundColor: c.canvas,
      appBar: _appBar(context, 'Plugins & Integrations'),
      body: _body(c, demo: demo),
    );
  }

  Widget _body(NoboColors c, {required bool demo}) {
    if (_loading) return const NoboLoading(label: 'Loading plugins…');

    if (_error != null) {
      return NoboErrorState(
        error: _error!,
        onRetry: () => unawaited(_load()),
      );
    }

    if (demo) {
      return ListView(
        padding: _pagePadding,
        children: <Widget>[
          const NoboEmptyState(
            icon: Icons.extension_outlined,
            title: 'Integrations need a live workspace',
            message:
                'This build is running on the demo dataset, so there is no '
                'profile to read webhook credentials from. Sign in to your '
                'workspace and the URLs your portal account managers need '
                'appear here.',
          ),
        ],
      );
    }

    final bool anyConnected =
        _url99 != null ||
        _housingUrl != null ||
        _magicbricksUrl != null;

    return ListView(
      padding: _pagePadding,
      children: <Widget>[
        Padding(
          padding: const EdgeInsets.only(bottom: NoboSpace.base),
          child: Text(
            _businessName.isEmpty
                ? 'Connect third-party lead sources directly to your CRM.'
                : 'Connect third-party lead sources directly to your CRM · '
                      '$_businessName',
            style: NoboType.caption.copyWith(
              color: c.inkSecondary,
              height: 1.45,
            ),
          ),
        ),

        if (!anyConnected)
          Padding(
            padding: const EdgeInsets.only(bottom: NoboSpace.sm),
            child: _Strip(
              icon: Icons.link_off_rounded,
              title: 'No lead source connected yet',
              message:
                  'A portal sends leads to a URL that belongs to this workspace. '
                  'None has been created for this account, so there is nothing '
                  'for a portal to post to — open the dashboard to mint the '
                  'first one.',
              fg: c.inkSecondary,
              bg: c.surfaceSunken,
            ),
          ),

        _integration(
          c,
          badgeLabel: '99',
          badgeFg: c.danger,
          badgeBg: c.dangerWash,
          stepFg: c.primary,
          stepBg: c.primaryWash,
          title: '99acres Lead Integration',
          subtitle: 'Receive property leads directly from 99acres into your CRM',
          serviceName: '99acres',
          generateLabel: 'Generate 99acres webhook URL',
          steps: const <String>[
            'Generate a unique webhook URL below',
            'Share this URL with your 99acres account manager',
            'All new leads from 99acres appear automatically in your CRM pipeline',
          ],
          testUrl: _url99,
          connected: _url99 == null
              ? null
              : <Widget>[
                  _CopyField(
                    label: 'Your 99acres webhook URL',
                    value: _url99!,
                    copyMessage: '99acres webhook URL copied.',
                  ),
                  const SizedBox(height: NoboSpace.md),
                  _Strip(
                    icon: Icons.info_rounded,
                    title: 'Share with 99acres',
                    message:
                        'Send this URL to your 99acres account manager. Once it '
                        'is configured, their leads arrive in your CRM with a '
                        'push notification.',
                    fg: c.caution,
                    bg: c.cautionWash,
                  ),
                ],
        ),

        _integration(
          c,
          badgeLabel: 'H',
          badgeFg: c.positive,
          badgeBg: c.positiveWash,
          stepFg: c.positive,
          stepBg: c.positiveWash,
          title: 'Housing.com Lead Integration',
          subtitle:
              'Receive real-time buyer & renter leads from Housing.com into '
              'your CRM',
          serviceName: 'Housing.com',
          generateLabel: 'Generate Housing.com webhook URL',
          steps: const <String>[
            'Generate your unique Housing.com webhook URL below',
            'Provide this webhook URL to your Housing.com relationship manager',
            'New property enquiries sync instantly into your Fresh leads pipeline '
                'with auto-assignment',
          ],
          testUrl: _housingUrl,
          connected: _housingUrl == null
              ? null
              : <Widget>[
                  _CopyField(
                    label: 'Your Housing.com webhook URL',
                    value: _housingUrl!,
                    copyMessage: 'Housing.com webhook URL copied.',
                  ),
                  const SizedBox(height: NoboSpace.md),
                  _Strip(
                    icon: Icons.info_rounded,
                    title: 'Share with Housing.com',
                    message:
                        'Send this URL to Housing.com support or your key account '
                        'manager. When a buyer enquires on your listings, their '
                        'contact details land in your CRM.',
                    fg: c.positive,
                    bg: c.positiveWash,
                  ),
                ],
        ),

        _magicbricksCard(c),

        const NoboSectionHeader(title: 'More integrations'),
        NoboCard(
          padding: EdgeInsets.zero,
          child: Column(
            children: <Widget>[
              for (final ({
                String name,
                String initials,
                Color fg,
                Color bg,
              })
                  plugin
                  in _comingSoon)
                _ComingSoonRow(plugin: plugin, colors: c),
            ],
          ),
        ),
      ],
    );
  }

  /// The three portal cards share one shape; only the copy and the body differ.
  Widget _integration(
    NoboColors c, {
    required String badgeLabel,
    required Color badgeFg,
    required Color badgeBg,
    required Color stepFg,
    required Color stepBg,
    required String title,
    required String subtitle,
    required String serviceName,
    required String generateLabel,
    required List<String> steps,
    required String? testUrl,
    required List<Widget>? connected,
  }) {
    final bool active = connected != null;

    return Padding(
      padding: const EdgeInsets.only(bottom: NoboSpace.md),
      child: NoboCard(
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                _BrandTile(label: badgeLabel, fg: badgeFg, bg: badgeBg),
                const SizedBox(width: NoboSpace.md),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      Text(
                        title,
                        style: NoboType.subtitle.copyWith(color: c.ink),
                      ),
                      const SizedBox(height: 2),
                      Text(
                        subtitle,
                        style: NoboType.caption.copyWith(
                          color: c.inkSecondary,
                          fontSize: 11,
                          height: 1.4,
                        ),
                      ),
                    ],
                  ),
                ),
                if (active) ...<Widget>[
                  const SizedBox(width: NoboSpace.sm),
                  const NoboPill(
                    label: 'Active',
                    tone: NoboPillTone.positive,
                    icon: Icons.check_circle_rounded,
                    dense: true,
                  ),
                ],
              ],
            ),
            const SizedBox(height: NoboSpace.base),
            Container(
              padding: const EdgeInsets.all(NoboSpace.md),
              decoration: BoxDecoration(
                color: c.surfaceSunken,
                borderRadius: NoboRadius.rMd,
              ),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Text(
                    'HOW IT WORKS',
                    style: NoboType.micro.copyWith(
                      color: c.inkTertiary,
                      fontSize: 9.5,
                      letterSpacing: 0.7,
                    ),
                  ),
                  const SizedBox(height: NoboSpace.sm),
                  for (int i = 0; i < steps.length; i++)
                    _NumberedStep(
                      index: i + 1,
                      text: steps[i],
                      fg: stepFg,
                      bg: stepBg,
                    ),
                ],
              ),
            ),
            const SizedBox(height: NoboSpace.base),
            if (!active)
              NoboButton(
                label: generateLabel,
                icon: Icons.link_rounded,
                expand: true,
                onPressed: () => unawaited(_explainGenerate(serviceName)),
              )
            else ...<Widget>[
              ...connected,
              const SizedBox(height: NoboSpace.sm),
              Row(
                children: <Widget>[
                  Expanded(
                    child: NoboButton(
                      label: 'Regenerate',
                      icon: Icons.refresh_rounded,
                      variant: NoboButtonVariant.ghost,
                      size: NoboButtonSize.small,
                      onPressed: () =>
                          unawaited(_explainGenerate(serviceName, regenerate: true)),
                    ),
                  ),
                  const SizedBox(width: NoboSpace.sm),
                  Expanded(
                    child: NoboButton(
                      label: 'Test endpoint',
                      icon: Icons.open_in_new_rounded,
                      variant: NoboButtonVariant.outline,
                      size: NoboButtonSize.small,
                      onPressed: testUrl == null
                          ? null
                          : () => unawaited(_openUrl(context, testUrl)),
                    ),
                  ),
                ],
              ),
            ],
          ],
        ),
      ),
    );
  }

  /// Magicbricks is the one portal that wants an endpoint *and* an API key, plus
  /// the pre-filled questionnaire their onboarding asks a CRM to send back.
  Widget _magicbricksCard(NoboColors c) {
    final String? token = _magicbricksToken;
    return _integration(
      c,
      badgeLabel: 'MB',
      badgeFg: c.onPrimary,
      badgeBg: c.danger,
      stepFg: c.danger,
      stepBg: c.dangerWash,
      title: 'Magicbricks Lead Integration',
      subtitle:
          'Receive property buyer & tenant enquiries from Magicbricks into your '
          'CRM',
      serviceName: 'Magicbricks',
      generateLabel: 'Generate Magicbricks webhook URL & API key',
      steps: const <String>[
        'Generate your unique Magicbricks webhook URL and API key below',
        'Copy the pre-filled integration details below and send them to your '
            'Magicbricks account manager',
        'New enquiries flow into your CRM with auto-assignment, a WhatsApp '
            'welcome and push notifications',
      ],
      testUrl: _magicbricksUrl,
      connected: token == null
          ? null
          : <Widget>[
              _CopyField(
                label: 'Working endpoint (POST URL)',
                value: _magicbricksEndpoint,
                copyMessage: 'Endpoint URL copied.',
              ),
              const SizedBox(height: NoboSpace.md),
              _CopyField(
                label: 'Your API key / token',
                value: token,
                copyMessage: 'API key copied.',
              ),
              const SizedBox(height: NoboSpace.md),
              _CopyField(
                label: 'Direct tokenised webhook URL (alternative)',
                value: _magicbricksUrl!,
                copyMessage: 'Direct webhook URL copied.',
              ),
              const SizedBox(height: NoboSpace.md),
              _magicbricksTemplateBlock(c, token),
            ],
    );
  }

  Widget _magicbricksTemplateBlock(NoboColors c, String token) {
    final String template = _magicbricksTemplate(
      email: _email,
      token: token,
      endpoint: _magicbricksEndpoint,
    );

    return Container(
      padding: const EdgeInsets.all(NoboSpace.md),
      decoration: BoxDecoration(
        color: c.dangerWash,
        borderRadius: NoboRadius.rMd,
        border: Border.all(color: c.danger.withValues(alpha: 0.22)),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Icon(Icons.verified_rounded, size: 15, color: c.danger),
              const SizedBox(width: NoboSpace.sm),
              Expanded(
                child: Text(
                  'MAGICBRICKS INTEGRATION DETAILS (COPY & SEND)',
                  style: NoboType.micro.copyWith(
                    color: c.ink,
                    fontSize: 9.5,
                    letterSpacing: 0.7,
                  ),
                ),
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.sm),
          Text(
            'Your Magicbricks representative sends an integration questionnaire. '
            'Copy the details below into your reply rather than retyping them.',
            style: NoboType.caption.copyWith(
              color: c.inkSecondary,
              fontSize: 11,
              height: 1.45,
            ),
          ),
          const SizedBox(height: NoboSpace.md),
          Container(
            padding: const EdgeInsets.all(NoboSpace.md),
            decoration: BoxDecoration(
              color: c.navy,
              borderRadius: NoboRadius.rSm,
            ),
            child: SelectableText(
              template,
              style: NoboType.caption.copyWith(
                color: c.onNavy,
                fontSize: 10.5,
                height: 1.55,
              ),
            ),
          ),
          const SizedBox(height: NoboSpace.md),
          NoboButton(
            label: 'Copy details',
            icon: Icons.copy_rounded,
            size: NoboButtonSize.small,
            variant: NoboButtonVariant.danger,
            onPressed: () => unawaited(
              _copy(
                context,
                template,
                'Integration details copied. Paste them into your reply.',
              ),
            ),
          ),
        ],
      ),
    );
  }

  /// Never rendered from the app: the portals are not wired up yet, and the web
  /// page lists them the same way — as names, not as promises.
  static const List<({String name, String initials, Color fg, Color bg})>
  _comingSoon = <({String name, String initials, Color fg, Color bg})>[
    (
      name: 'Square Yards',
      initials: 'SY',
      fg: NoboBrand.emerald600,
      bg: NoboBrand.emerald50,
    ),
    (
      name: 'IndiaMART',
      initials: 'IM',
      fg: NoboBrand.blue600,
      bg: NoboBrand.blue50,
    ),
    (
      name: 'JustDial',
      initials: 'JD',
      fg: NoboBrand.amber600,
      bg: NoboBrand.amber50,
    ),
    (
      name: 'Sulekha',
      initials: 'SU',
      fg: NoboBrand.violet600,
      bg: NoboBrand.violet50,
    ),
  ];
}

/// The exact response Magicbricks' onboarding asks a CRM for. Kept as one string
/// so "Copy details" and the on-screen block can never disagree.
String _magicbricksTemplate({
  required String email,
  required String token,
  required String endpoint,
}) {
  final String login = email.trim().isEmpty
      ? 'infobluesquareinfra@gmail.com'
      : email.trim();
  final String curl = "curl --location '$endpoint' \\\n"
      "--form 'api_key=\"$token\"' \\\n"
      "--form 'name=\"Magic Bricks Test Lead\"' \\\n"
      "--form 'mobile=\"9876543210\"' \\\n"
      "--form 'isd=\"91\"' \\\n"
      "--form 'email=\"lead@test.com\"' \\\n"
      "--form 'project=\"The Builder\"' \\\n"
      "--form 'msg=\"Test 2 BHK Need\"'";

  return 'PUSH API Integration for Magicbricks -\n\n'
      '1. CET client or not : Non - CET\n'
      '2. CRM service provider name : Nobogent CRM\n'
      '3. Confirm Integration type : PUSH/POST\n'
      '4. Login Id of user\'s account : $login\n'
      '5. Working Endpoint : $endpoint\n'
      '6. API Key : $token\n'
      '7. URL Parameters :\n$curl';
}

// ===========================================================================
// Reference library
// ===========================================================================

/// REFERENCE LIBRARY — `app/dashboard/reference-library/page.tsx`.
///
/// The shelf of brand and design references the AI imitates when it writes copy
/// or art direction. Two strategies exist because a business usually wants both:
/// `premium` for polished, high-end renders and `high_converting` for the plain,
/// organic-looking snapshot that actually sells.
///
/// The library is the tenant's own and nothing else. The web page used to mix a
/// global shelf into every tenant's list; it no longer does, and this port keeps
/// that rule — a super admin sees the shared shelf (`user_id IS NULL`), everyone
/// else sees only their own uploads.
class ReferenceLibraryScreen extends ConsumerStatefulWidget {
  const ReferenceLibraryScreen({super.key});

  @override
  ConsumerState<ReferenceLibraryScreen> createState() =>
      _ReferenceLibraryScreenState();
}

class _ReferenceLibraryScreenState extends ConsumerState<ReferenceLibraryScreen> {
  bool _loading = true;
  Object? _error;
  String _role = 'client';
  List<_Reference> _items = const <_Reference>[];

  String _uploadCategory = 'premium';
  String _filter = 'all';
  final List<_PickedImage> _queue = <_PickedImage>[];
  bool _uploading = false;
  String _progress = '';

  bool get _sharedShelf => _role == 'super_admin';

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  Future<void> _load() async {
    if (ref.read(demoModeProvider)) {
      if (!mounted) return;
      setState(() {
        _items = const <_Reference>[];
        _loading = false;
      });
      return;
    }

    setState(() {
      _loading = true;
      _error = null;
    });

    try {
      final repository = ref.read(workspaceRepositoryProvider);
      final String role = await repository.accountRole();
      final List<_Reference> items = await repository.referenceCreatives(
        sharedShelf: role == 'super_admin',
      );
      if (!mounted) return;
      setState(() {
        _role = role;
        _items = items;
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

  Future<void> _pick() async {
    try {
      final List<XFile> picked = await ImagePicker().pickMultiImage(
        maxWidth: 1000,
        maxHeight: 1000,
        imageQuality: 80,
      );
      if (picked.isEmpty) return;

      final List<_PickedImage> added = <_PickedImage>[];
      for (final XFile file in picked) {
        final Uint8List bytes = await file.readAsBytes();
        final String? mime = file.mimeType;
        added.add(
          _PickedImage(
            name: file.name,
            bytes: bytes,
            mime: mime != null && mime.startsWith('image/')
                ? mime
                : 'image/jpeg',
          ),
        );
      }
      if (!mounted) return;
      setState(() => _queue.addAll(added));
    } catch (e) {
      if (!mounted) return;
      _snack(
        context,
        e is NoboFailure
            ? e.message
            : 'The photo picker could not be opened. Check that Nobogent is '
                  'allowed to read your photos.',
      );
    }
  }

  /// Uploads one reference after another — the same order the web page uses, so
  /// a failure halfway leaves the earlier ones stored rather than all lost.
  Future<void> _uploadAll() async {
    if (_queue.isEmpty || _uploading) return;
    final repository = ref.read(workspaceRepositoryProvider);
    final String category = _uploadCategory;

    setState(() {
      _uploading = true;
      _progress = 'Preparing…';
    });

    int uploaded = 0;
    try {
      final List<_PickedImage> pending = List<_PickedImage>.of(_queue);
      for (int i = 0; i < pending.length; i++) {
        final _PickedImage image = pending[i];
        if (!mounted) return;
        setState(() => _progress = 'Uploading ${i + 1} of ${pending.length}…');
        final String url = await repository.uploadAsset(
          bytes: image.bytes,
          fileName: 'reference-${DateTime.now().millisecondsSinceEpoch}-$i.jpg',
          contentType: image.mime,
          folder: 'reference-creatives',
        );
        final _Reference row = await repository.createReferenceCreative(
          category: category,
          url: url,
          sharedShelf: _sharedShelf,
        );
        uploaded++;
        if (!mounted) return;
        setState(() {
          _items = <_Reference>[row, ..._items];
          _queue.remove(image);
        });
      }
      if (!mounted) return;
      _snack(
        context,
        'Added $uploaded reference${uploaded == 1 ? '' : 's'} to the '
        '${_categoryLabel(category)} shelf.',
      );
    } catch (e) {
      if (!mounted) return;
      _snack(context, mapError(e).message);
    } finally {
      if (mounted) {
        setState(() {
          _uploading = false;
          _progress = '';
        });
      }
    }
  }

  Future<void> _tileActions(_Reference item) async {
    await showNoboActions(
      context: context,
      title: _categoryLabel(item.category),
      actions: <NoboActionSheetItem>[
        NoboActionSheetItem(
          label: 'View full resolution',
          icon: Icons.open_in_new_rounded,
          onTap: () => unawaited(_openUrl(context, item.url)),
        ),
        NoboActionSheetItem(
          label: 'Delete reference',
          icon: Icons.delete_outline_rounded,
          destructive: true,
          onTap: () => unawaited(_delete(item)),
        ),
      ],
    );
  }

  Future<void> _delete(_Reference item) async {
    final bool confirmed = await showNoboConfirm(
      context: context,
      title: 'Delete this reference?',
      message:
          'The AI stops imitating it on your next task. Only the library entry '
          'is removed — the image itself stays in storage, exactly as the web '
          'page behaves.',
      confirmLabel: 'Delete',
      destructive: true,
    );
    if (!confirmed || !mounted) return;

    try {
      await ref
          .read(workspaceRepositoryProvider)
          .deleteReferenceCreative(item.id, sharedShelf: _sharedShelf);
      if (!mounted) return;
      setState(() {
        _items = _items
            .where((_Reference r) => r.id != item.id)
            .toList(growable: false);
      });
      _snack(context, 'Reference deleted.');
    } catch (e) {
      if (!mounted) return;
      _snack(context, mapError(e).message);
    }
  }

  int get _premiumCount =>
      _items.where((_Reference r) => r.category == 'premium').length;

  int get _highConvertingCount =>
      _items.where((_Reference r) => r.category == 'high_converting').length;

  List<_Reference> get _visible => switch (_filter) {
    'premium' => _items
        .where((_Reference r) => r.category == 'premium')
        .toList(growable: false),
    'high_converting' => _items
        .where((_Reference r) => r.category == 'high_converting')
        .toList(growable: false),
    _ => _items,
  };

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final bool demo = ref.watch(demoModeProvider);

    return Scaffold(
      backgroundColor: c.canvas,
      appBar: _appBar(context, 'Reference Library'),
      body: _loading
          ? const NoboLoading(label: 'Loading your references…')
          : _error != null
          ? NoboErrorState(error: _error!, onRetry: () => unawaited(_load()))
          : ListView(
              padding: _pagePadding,
              children: <Widget>[
                _introCard(c, demo: demo),
                if (!demo) ...<Widget>[
                  const NoboSectionHeader(title: 'Upload references'),
                  _uploadCard(c),
                  const NoboSectionHeader(title: 'Your library'),
                  _filterRow(c),
                  const SizedBox(height: NoboSpace.md),
                  _grid(c),
                ],
              ],
            ),
    );
  }

  Widget _introCard(NoboColors c, {required bool demo}) {
    return NoboCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Expanded(
                child: Text(
                  'The look the AI works from',
                  style: NoboType.subtitle.copyWith(color: c.ink),
                ),
              ),
              NoboPill(
                label: _sharedShelf ? 'Super admin mode' : 'Personal library',
                tone: _sharedShelf ? NoboPillTone.accent : NoboPillTone.brand,
                dense: true,
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.sm),
          Text(
            _sharedShelf
                ? 'This is the shared design shelf. Every reference here is the '
                      'whole platform\'s, and tenants never see it — uploading '
                      'here publishes a style for everyone.'
                : 'Your own reference creatives. The agent studies them before '
                      'it writes a listing or picks art direction, so what you '
                      'upload here is what your marketing ends up looking like.',
            style: NoboType.caption.copyWith(
              color: c.inkSecondary,
              height: 1.5,
            ),
          ),
          if (demo) ...<Widget>[
            const SizedBox(height: NoboSpace.md),
            Text(
              'Demo dataset: the library is empty and uploads are disabled '
              'because there is no workspace to store them in.',
              style: NoboType.caption.copyWith(
                color: c.inkTertiary,
                fontSize: 11,
                height: 1.45,
              ),
            ),
            const SizedBox(height: NoboSpace.md),
            const NoboEmptyState(
              compact: true,
              icon: Icons.collections_bookmark_outlined,
              title: 'References need a live workspace',
              message:
                  'Sign in to your workspace and the shelf of brand references '
                  'the AI studies before every listing appears here — with the '
                  'uploader that feeds it.',
            ),
          ],
          if (!demo) ...<Widget>[
            const SizedBox(height: NoboSpace.md),
            Row(
              children: <Widget>[
                NoboPill(
                  label: '${_items.length} reference'
                      '${_items.length == 1 ? '' : 's'}',
                  tone: NoboPillTone.neutral,
                  dense: true,
                ),
                const SizedBox(width: 6),
                NoboPill(
                  label: '$_premiumCount premium',
                  tone: NoboPillTone.accent,
                  dense: true,
                ),
                const SizedBox(width: 6),
                NoboPill(
                  label: '$_highConvertingCount high converting',
                  tone: NoboPillTone.positive,
                  dense: true,
                ),
              ],
            ),
          ],
        ],
      ),
    );
  }

  Widget _uploadCard(NoboColors c) {
    return NoboCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Text(
            'Upload new style coordinates in bulk.',
            style: NoboType.caption.copyWith(
              color: c.inkSecondary,
              height: 1.45,
            ),
          ),
          const SizedBox(height: NoboSpace.base),
          NoboSegmented<String>(
            selected: _uploadCategory,
            onChanged: (String value) => setState(() => _uploadCategory = value),
            segments: const <({String value, String label})>[
              (value: 'premium', label: 'Premium'),
              (value: 'high_converting', label: 'High converting'),
            ],
          ),
          const SizedBox(height: NoboSpace.sm),
          Text(
            _uploadCategory == 'premium'
                ? 'Premium — high-end, lit, polished renders. Use it when the '
                      'listing should look expensive.'
                : 'High converting — the barebones organic snapshot a buyer '
                      'trusts. Use it when the listing should look real.',
            style: NoboType.caption.copyWith(
              color: c.inkTertiary,
              fontSize: 11,
              height: 1.45,
            ),
          ),
          const SizedBox(height: NoboSpace.base),
          Material(
            color: Colors.transparent,
            child: InkWell(
              onTap: _uploading ? null : () => unawaited(_pick()),
              borderRadius: NoboRadius.rMd,
              child: Container(
                width: double.infinity,
                padding: const EdgeInsets.symmetric(
                  horizontal: NoboSpace.base,
                  vertical: NoboSpace.xl,
                ),
                decoration: BoxDecoration(
                  color: c.surfaceSunken,
                  borderRadius: NoboRadius.rMd,
                  border: Border.all(color: c.borderStrong),
                ),
                child: Column(
                  children: <Widget>[
                    Icon(
                      Icons.cloud_upload_outlined,
                      size: 28,
                      color: c.accent,
                    ),
                    const SizedBox(height: NoboSpace.sm),
                    Text(
                      'Select multiple images',
                      style: NoboType.label.copyWith(color: c.accent),
                    ),
                    const SizedBox(height: 2),
                    Text(
                      'JPG, PNG or WebP',
                      style: NoboType.caption.copyWith(
                        color: c.inkTertiary,
                        fontSize: 11,
                      ),
                    ),
                  ],
                ),
              ),
            ),
          ),
          if (_queue.isNotEmpty) ...<Widget>[
            const SizedBox(height: NoboSpace.base),
            Row(
              children: <Widget>[
                Expanded(
                  child: Text(
                    'QUEUE (${_queue.length})',
                    style: NoboType.micro.copyWith(
                      color: c.inkSecondary,
                      fontSize: 10,
                      letterSpacing: 0.7,
                    ),
                  ),
                ),
                InkWell(
                  onTap: _uploading
                      ? null
                      : () => setState(_queue.clear),
                  borderRadius: NoboRadius.rXs,
                  child: Padding(
                    padding: const EdgeInsets.symmetric(
                      horizontal: NoboSpace.xs,
                      vertical: NoboSpace.xxs,
                    ),
                    child: Text(
                      'CLEAR ALL',
                      style: NoboType.micro.copyWith(
                        color: c.danger,
                        fontSize: 10,
                        letterSpacing: 0.7,
                      ),
                    ),
                  ),
                ),
              ],
            ),
            const SizedBox(height: NoboSpace.sm),
            SizedBox(
              height: 92,
              child: ListView.separated(
                scrollDirection: Axis.horizontal,
                itemCount: _queue.length,
                separatorBuilder: (BuildContext ctx, int i) =>
                    const SizedBox(width: NoboSpace.sm),
                itemBuilder: (BuildContext ctx, int i) => _QueueThumb(
                  image: _queue[i],
                  onRemove: _uploading
                      ? null
                      : () => setState(() => _queue.removeAt(i)),
                ),
              ),
            ),
            const SizedBox(height: NoboSpace.md),
            _Strip(
              icon: Icons.check_circle_outline_rounded,
              message:
                  'Each image is resized to at most 1000 px and re-encoded as an '
                  '80% JPEG before it leaves the phone, which is what keeps the '
                  'library cheap to host.',
              fg: c.accent,
              bg: c.accentWash,
            ),
            const SizedBox(height: NoboSpace.md),
            NoboButton(
              label: _uploading
                  ? (_progress.isEmpty ? 'Uploading…' : _progress)
                  : 'Upload ${_queue.length} '
                        'reference${_queue.length == 1 ? '' : 's'}',
              icon: _uploading ? null : Icons.add_rounded,
              loading: _uploading,
              expand: true,
              onPressed: _uploading ? null : () => unawaited(_uploadAll()),
            ),
          ],
        ],
      ),
    );
  }

  Widget _filterRow(NoboColors c) {
    return SizedBox(
      height: 36,
      child: ListView(
        scrollDirection: Axis.horizontal,
        children: <Widget>[
          _FilterPill(
            label: 'All strategy references',
            count: _items.length,
            selected: _filter == 'all',
            onTap: () => setState(() => _filter = 'all'),
          ),
          const SizedBox(width: NoboSpace.sm),
          _FilterPill(
            label: 'Premium strategy',
            count: _premiumCount,
            selected: _filter == 'premium',
            onTap: () => setState(() => _filter = 'premium'),
          ),
          const SizedBox(width: NoboSpace.sm),
          _FilterPill(
            label: 'High converting',
            count: _highConvertingCount,
            selected: _filter == 'high_converting',
            onTap: () => setState(() => _filter = 'high_converting'),
          ),
        ],
      ),
    );
  }

  Widget _grid(NoboColors c) {
    final List<_Reference> visible = _visible;

    if (visible.isEmpty) {
      return NoboEmptyState(
        compact: true,
        icon: Icons.image_outlined,
        title: 'No references found',
        message:
            'Nothing has been loaded for this strategy yet. Upload a handful of '
            'creatives you would be happy to see your own marketing look like.',
        actionLabel: 'Select images',
        onAction: () => unawaited(_pick()),
      );
    }

    return GridView.builder(
      shrinkWrap: true,
      physics: const NeverScrollableScrollPhysics(),
      padding: EdgeInsets.zero,
      gridDelegate: const SliverGridDelegateWithFixedCrossAxisCount(
        crossAxisCount: 2,
        crossAxisSpacing: NoboSpace.md,
        mainAxisSpacing: NoboSpace.md,
      ),
      itemCount: visible.length,
      itemBuilder: (BuildContext ctx, int i) => NoboMediaTile(
        source: visible[i].url,
        aspectRatio: 1,
        radius: NoboRadius.md,
        onTap: () => unawaited(_tileActions(visible[i])),
        badge: NoboPill(
          label: _categoryLabel(visible[i].category),
          dense: true,
          tone: visible[i].category == 'premium'
              ? NoboPillTone.accent
              : NoboPillTone.positive,
        ),
      ),
    );
  }
}

// ===========================================================================
// Skills
// ===========================================================================

/// SKILLS — `app/dashboard/skills/page.tsx`, the standalone version of the
/// agent tab's skills drawer.
///
/// A skill is a written procedure the business owns: listing format,
/// qualification script, brand voice. The one-line description rides in every
/// prompt and the body is fetched only when a task matches, which is why the
/// form asks for the two separately and why the list shows summaries, never the
/// text.
///
/// The catalogue itself comes from `/api/agent/skills` — the same route the
/// drawer uses, so the two views can never disagree. Two web controls are
/// deliberately narrowed, both explained on screen: attaching a `.md` file needs
/// a file picker this build does not ship (pasting the text stores exactly what
/// the route would have extracted), and the enable toggle and delete write the
/// row directly because `NoboHttp` has no PATCH or DELETE verb.
class SkillsScreen extends ConsumerStatefulWidget {
  const SkillsScreen({super.key});

  @override
  ConsumerState<SkillsScreen> createState() => _SkillsScreenState();
}

class _SkillsScreenState extends ConsumerState<SkillsScreen> {
  static const String _path = '/api/agent/skills';

  final TextEditingController _name = TextEditingController();
  final TextEditingController _description = TextEditingController();
  final TextEditingController _content = TextEditingController();

  List<AgentSkill> _skills = const <AgentSkill>[];
  bool _loading = true;
  bool _busy = false;
  bool _needsMigration = false;
  Object? _loadError;
  String? _actionError;
  String? _notice;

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

  Future<void> _load() async {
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
          .getJson(_path);
      if (!mounted) return;
      final Object? rawSkills = body['skills'];
      final List<AgentSkill> skills = rawSkills is List
          ? rawSkills
                .whereType<Map<String, dynamic>>()
                .map(AgentSkill.fromJson)
                .where((AgentSkill s) => s.id.isNotEmpty)
                .toList(growable: false)
          : const <AgentSkill>[];
      setState(() {
        _skills = skills;
        _needsMigration = body['needsMigration'] == true;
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
            'Pick a file or paste the skill text — the agent has nothing to '
            'follow otherwise.';
        _notice = null;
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
          .postJson(_path, <String, dynamic>{
            'content': content,
            if (name.isNotEmpty) 'name': name,
            if (description.isNotEmpty) 'description': description,
          });
      if (!mounted) return;
      // The route infers a name from the first heading when none was given, so
      // echo back whichever one the record actually got.
      final Object? saved = body['name'];
      final String savedName = saved is String && saved.isNotEmpty
          ? saved
          : (name.isEmpty ? 'skill' : name);
      setState(() {
        _notice = 'Saved “$savedName”. The agent will use it from the next '
            'message.';
        _busy = false;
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

  Future<void> _toggle(AgentSkill skill) async {
    if (_busy) return;
    setState(() {
      _busy = true;
      _actionError = null;
      _notice = null;
    });
    try {
      await ref
          .read(workspaceRepositoryProvider)
          .setAgentSkillEnabled(skill.id, enabled: !skill.enabled);
      if (!mounted) return;
      setState(
        () => _notice = skill.enabled
            ? '“${skill.name}” is paused. The agent stops using it from your next '
                  'message.'
            : '“${skill.name}” is on again.',
      );
      await _load();
    } catch (e) {
      if (!mounted) return;
      setState(() => _actionError = mapError(e).message);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _delete(AgentSkill skill) async {
    final bool confirmed = await showNoboConfirm(
      context: context,
      title: 'Delete “${skill.name}”?',
      message:
          'The procedure is removed for good — the agent stops following it on '
          'your next message. Your workspace keeps everything else it has '
          'learned.',
      confirmLabel: 'Delete',
      destructive: true,
    );
    if (!confirmed || !mounted) return;

    setState(() {
      _busy = true;
      _actionError = null;
      _notice = null;
    });
    try {
      await ref.read(workspaceRepositoryProvider).deleteAgentSkill(skill.id);
      if (!mounted) return;
      setState(() => _notice = '“${skill.name}” deleted.');
      await _load();
    } catch (e) {
      if (!mounted) return;
      setState(() => _actionError = mapError(e).message);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final bool demo = ref.watch(demoModeProvider);

    return Scaffold(
      backgroundColor: c.canvas,
      appBar: _appBar(context, 'Skills'),
      body: RefreshIndicator(
        onRefresh: () => _load(),
        color: c.primary,
        backgroundColor: c.surface,
        child: ListView(
          physics: const AlwaysScrollableScrollPhysics(),
          padding: _pagePadding,
          children: <Widget>[
            NoboCard(
              child: Text(
                'Teach the agent how your business does things. A skill is a '
                'written procedure — your listing format, your '
                'lead-qualification script, your brand voice. The agent reads '
                'the one-line description on every message and only opens the '
                'full text when the task matches.',
                style: NoboType.caption.copyWith(
                  color: c.inkSecondary,
                  height: 1.5,
                ),
              ),
            ),
            if (_needsMigration)
              Padding(
                padding: const EdgeInsets.only(top: NoboSpace.md),
                child: _Strip(
                  icon: Icons.warning_amber_rounded,
                  title: 'Skills storage is not set up yet',
                  message:
                      'The agent_skills table is missing on this database, so '
                      'nothing can be saved until the migration runs.',
                  fg: c.caution,
                  bg: c.cautionWash,
                ),
              ),
            if (_actionError != null)
              Padding(
                padding: const EdgeInsets.only(top: NoboSpace.md),
                child: _Strip(
                  icon: Icons.error_outline_rounded,
                  message: _actionError!,
                  fg: c.danger,
                  bg: c.dangerWash,
                ),
              ),
            if (_notice != null)
              Padding(
                padding: const EdgeInsets.only(top: NoboSpace.md),
                child: _Strip(
                  icon: Icons.check_circle_outline_rounded,
                  message: _notice!,
                  fg: c.positive,
                  bg: c.positiveWash,
                ),
              ),
            const NoboSectionHeader(title: 'Add a skill'),
            _formCard(c, demo: demo),
            NoboSectionHeader(
              title: _skills.isEmpty
                  ? 'Uploaded skills'
                  : 'Uploaded skills (${_skills.length})',
            ),
            if (_loading)
              _bounded(const NoboLoading(label: 'Loading your skills…'), height: 200)
            else if (_loadError != null)
              _bounded(
                NoboErrorState(
                  error: _loadError!,
                  onRetry: () => unawaited(_load()),
                ),
                height: 300,
              )
            else if (_skills.isEmpty)
              _emptySkills(demo: demo)
            else
              NoboCard(
                padding: EdgeInsets.zero,
                child: Column(
                  children: <Widget>[
                    for (int i = 0; i < _skills.length; i++) ...<Widget>[
                      if (i > 0) Divider(height: 1, color: c.hairline),
                      _SkillTile(
                        skill: _skills[i],
                        busy: _busy,
                        onToggle: () => unawaited(_toggle(_skills[i])),
                        onDelete: () => unawaited(_delete(_skills[i])),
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

  Widget _formCard(NoboColors c, {required bool demo}) {
    return NoboCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          NoboTextField(
            controller: _name,
            label: 'Name',
            hint: 'Listing writing style',
            enabled: !demo && !_busy,
            textCapitalization: TextCapitalization.sentences,
          ),
          const SizedBox(height: NoboSpace.md),
          NoboTextField(
            controller: _description,
            label: 'When should the agent use it?',
            hint: 'Use whenever writing a property listing',
            enabled: !demo && !_busy,
            textCapitalization: TextCapitalization.sentences,
            maxLines: 2,
          ),
          const SizedBox(height: NoboSpace.md),
          NoboTextField(
            controller: _content,
            label: 'The procedure',
            hint: '# Listing writing style\n\nAlways lead with the locality…',
            enabled: !demo && !_busy,
            textCapitalization: TextCapitalization.sentences,
            maxLines: 6,
          ),
          const SizedBox(height: NoboSpace.sm),
          Text(
            'Attaching a file is a web-only path on this build — pasting the '
            'text stores exactly what the dashboard would have extracted from '
            'it. Markdown, plain text, JSON, YAML and CSV all work; a Word or '
            'PDF document has to be exported to text first.',
            style: NoboType.caption.copyWith(
              color: c.inkTertiary,
              fontSize: 11,
              height: 1.45,
            ),
          ),
          const SizedBox(height: NoboSpace.md),
          NoboButton(
            label: 'Save skill',
            icon: Icons.check_rounded,
            expand: true,
            loading: _busy,
            onPressed: demo || _busy ? null : () => unawaited(_save()),
          ),
          if (demo) ...<Widget>[
            const SizedBox(height: NoboSpace.sm),
            Text(
              'Saving is disabled on the demo dataset: there is no workspace to '
              'store a procedure in.',
              style: NoboType.caption.copyWith(
                color: c.inkTertiary,
                fontSize: 11,
              ),
            ),
          ],
        ],
      ),
    );
  }

  Widget _emptySkills({required bool demo}) {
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
    return const NoboEmptyState(
      compact: true,
      icon: Icons.menu_book_outlined,
      title: 'None yet',
      message:
          'Until you add one, the agent uses its own judgement. A single '
          'well-written procedure — how you write a listing, how you qualify a '
          'lead — changes more than a page of instructions.',
    );
  }
}

// ===========================================================================
// Landing-page feed
// ===========================================================================

/// LANDING PAGE FEED — `app/dashboard/feed/page.tsx`.
///
/// Everything posted here appears on the workspace's shared catalogue page and
/// pushes a notification to the visitors who subscribed to it. That is why the
/// compose sheet says so before the publish button rather than after.
///
/// Reads and writes are `posts` rows for this tenant. Publishing also pings
/// `/api/feed/notify`, which the app can call unchanged; a post is published
/// whether or not that push lands, exactly as on the web.
class FeedScreen extends ConsumerStatefulWidget {
  const FeedScreen({super.key});

  @override
  ConsumerState<FeedScreen> createState() => _FeedScreenState();
}

class _FeedScreenState extends ConsumerState<FeedScreen> {
  bool _loading = true;
  Object? _error;
  String _role = 'client';
  List<_Post> _posts = const <_Post>[];
  String? _deletingId;

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  bool get _ownerOnly =>
      _role == 'agent' || _role == 'team_member';

  Future<void> _load() async {
    if (ref.read(demoModeProvider)) {
      if (!mounted) return;
      setState(() {
        _posts = const <_Post>[];
        _loading = false;
      });
      return;
    }

    setState(() {
      _loading = true;
      _error = null;
    });

    try {
      final repository = ref.read(workspaceRepositoryProvider);
      final String role = await repository.accountRole();
      if (role == 'agent' || role == 'team_member') {
        if (!mounted) return;
        setState(() {
          _role = role;
          _posts = const <_Post>[];
          _loading = false;
        });
        return;
      }
      final List<_Post> posts = await repository.feedPosts();
      if (!mounted) return;
      setState(() {
        _role = role;
        _posts = posts;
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

  Future<void> _compose() async {
    final _Post? created = await showNoboSheet<_Post>(
      context: context,
      builder: (BuildContext ctx) => const _ComposeSheet(),
    );
    if (created == null || !mounted) return;

    setState(() => _posts = <_Post>[created, ..._posts]);
    _snack(context, 'Post published. Notifying your PWA subscribers…');
    unawaited(_notify(created.id));
  }

  /// Best-effort, exactly like the web app: a push that fails is logged, never
  /// shown as a failure of the post that already went live.
  Future<void> _notify(String postId) async {
    try {
      await ref.read(workspaceRepositoryProvider).notifyFeedSubscribers(
        postId: postId,
      );
    } catch (e) {
      debugPrint('feed notify failed: $e');
    }
  }

  Future<void> _delete(_Post post) async {
    final bool confirmed = await showNoboConfirm(
      context: context,
      title: 'Delete this update?',
      message:
          'It disappears from your public catalogue page straight away. '
          'Visitors who already received the notification keep it.',
      confirmLabel: 'Delete',
      destructive: true,
    );
    if (!confirmed || !mounted) return;

    setState(() => _deletingId = post.id);
    try {
      await ref.read(workspaceRepositoryProvider).deleteFeedPost(post.id);
      if (!mounted) return;
      setState(() {
        _posts = _posts
            .where((_Post p) => p.id != post.id)
            .toList(growable: false);
        _deletingId = null;
      });
      _snack(context, 'Post deleted.');
    } catch (e) {
      if (!mounted) return;
      setState(() => _deletingId = null);
      _snack(context, mapError(e).message);
    }
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final bool demo = ref.watch(demoModeProvider);

    return Scaffold(
      backgroundColor: c.canvas,
      appBar: _appBar(context, 'Landing Page Feed'),
      body: _loading
          ? const NoboLoading(label: 'Loading your feed…')
          : _error != null
          ? NoboErrorState(error: _error!, onRetry: () => unawaited(_load()))
          : RefreshIndicator(
              onRefresh: () => _load(),
              color: c.primary,
              backgroundColor: c.surface,
              child: ListView(
                physics: const AlwaysScrollableScrollPhysics(),
                padding: _pagePadding,
                children: <Widget>[
                  _headerCard(c, demo: demo),
                  if (demo)
                    const NoboEmptyState(
                      compact: true,
                      icon: Icons.campaign_outlined,
                      title: 'The feed needs a live workspace',
                      message:
                          'This build is running on the demo dataset, so there '
                          'is no public catalogue page to post to. Sign in and '
                          'your updates appear on it.',
                    )
                  else if (_ownerOnly)
                    const NoboEmptyState(
                      compact: true,
                      icon: Icons.lock_outline_rounded,
                      title: 'Owners post the updates',
                      message:
                          'This feed is published under the business name on the '
                          'shared catalogue page, so it belongs to the account '
                          'owner. Your CRM, WhatsApp and CRM leads are all still '
                          'yours.',
                    )
                  else if (_posts.isEmpty)
                    NoboEmptyState(
                      compact: true,
                      icon: Icons.forum_outlined,
                      title: 'No posts yet',
                      message:
                          'Start by sharing an update — a new project, a price '
                          'change, an open house. It lands on your catalogue page '
                          'and notifies the visitors who subscribed to it.',
                      actionLabel: 'Post an update',
                      onAction: () => unawaited(_compose()),
                    )
                  else ...<Widget>[
                    const SizedBox(height: NoboSpace.sm),
                    for (final _Post post in _posts)
                      _PostCard(
                        post: post,
                        deleting: _deletingId == post.id,
                        onDelete: () => unawaited(_delete(post)),
                        onOpenLink: (String url) =>
                            unawaited(_openUrl(context, url)),
                      ),
                  ],
                ],
              ),
            ),
    );
  }

  Widget _headerCard(NoboColors c, {required bool demo}) {
    return NoboCard(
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
                      'Post updates to your public catalogue visitors',
                      style: NoboType.subtitle.copyWith(color: c.ink),
                    ),
                    const SizedBox(height: 3),
                    Text(
                      'Each update shows on your shared catalogue page and '
                      'pushes a notification to everyone subscribed to it.',
                      style: NoboType.caption.copyWith(
                        color: c.inkSecondary,
                        height: 1.45,
                      ),
                    ),
                  ],
                ),
              ),
              if (!demo && !_ownerOnly)
                Padding(
                  padding: const EdgeInsets.only(left: NoboSpace.sm),
                  child: NoboPill(
                    label: '${_posts.length} posted',
                    tone: NoboPillTone.neutral,
                    dense: true,
                  ),
                ),
            ],
          ),
          if (!demo && !_ownerOnly) ...<Widget>[
            const SizedBox(height: NoboSpace.md),
            NoboButton(
              label: 'Post update',
              icon: Icons.edit_note_rounded,
              expand: true,
              onPressed: () => unawaited(_compose()),
            ),
          ],
        ],
      ),
    );
  }
}

/// The compose form, presented as a sheet: a photo, a headline, a caption and
/// the two optional links the web form offers.
class _ComposeSheet extends ConsumerStatefulWidget {
  const _ComposeSheet();

  @override
  ConsumerState<_ComposeSheet> createState() => _ComposeSheetState();
}

class _ComposeSheetState extends ConsumerState<_ComposeSheet> {
  final TextEditingController _title = TextEditingController();
  final TextEditingController _content = TextEditingController();
  final TextEditingController _link = TextEditingController();
  final TextEditingController _youtube = TextEditingController();

  _PickedImage? _image;
  bool _busy = false;
  String? _error;

  @override
  void dispose() {
    _title.dispose();
    _content.dispose();
    _link.dispose();
    _youtube.dispose();
    super.dispose();
  }

  Future<void> _pickImage() async {
    try {
      final XFile? picked = await ImagePicker().pickImage(
        source: ImageSource.gallery,
        maxWidth: 1400,
        imageQuality: 82,
      );
      if (picked == null) return;
      final Uint8List bytes = await picked.readAsBytes();
      final String? mime = picked.mimeType;
      if (!mounted) return;
      setState(() {
        _image = _PickedImage(
          name: picked.name,
          bytes: bytes,
          mime: mime != null && mime.startsWith('image/') ? mime : 'image/jpeg',
        );
      });
    } catch (e) {
      if (!mounted) return;
      setState(() => _error = 'That photo could not be read from this phone.');
    }
  }

  Future<void> _publish() async {
    final String title = _title.text.trim();
    final String content = _content.text.trim();
    if (title.isEmpty && content.isEmpty) {
      setState(() {
        _error =
            'Add a headline or a caption — an empty update has nothing to show '
            'your visitors.';
      });
      return;
    }

    setState(() {
      _busy = true;
      _error = null;
    });

    try {
      final repository = ref.read(workspaceRepositoryProvider);
      final _PickedImage? image = _image;
      String? imageUrl;
      if (image != null) {
        imageUrl = await repository.uploadAsset(
          bytes: image.bytes,
          fileName: 'feed-${DateTime.now().millisecondsSinceEpoch}.jpg',
          contentType: image.mime,
          folder: 'assets',
        );
      }
      final _Post post = await repository.createFeedPost(
        title: title,
        content: content,
        imageUrl: imageUrl,
        linkUrl: _link.text,
        youtubeUrl: _youtube.text,
      );
      if (!mounted) return;
      Navigator.of(context).pop(post);
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = mapError(e).message;
        _busy = false;
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;

    return Padding(
      padding: EdgeInsets.only(bottom: MediaQuery.viewInsetsOf(context).bottom),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          NoboSheetHeader(
            title: 'Share update',
            subtitle:
                'This appears on your public catalogue page and notifies every '
                'PWA subscriber.',
            onClose: () => Navigator.of(context).pop(),
          ),
          Flexible(
            child: ListView(
              shrinkWrap: true,
              padding: const EdgeInsets.fromLTRB(
                NoboSpace.gutter,
                0,
                NoboSpace.gutter,
                NoboSpace.xl,
              ),
              children: <Widget>[
                if (_error != null) ...<Widget>[
                  NoboInlineError(message: _error!),
                  const SizedBox(height: NoboSpace.md),
                ],
                Material(
                  color: Colors.transparent,
                  child: InkWell(
                    onTap: _busy ? null : () => unawaited(_pickImage()),
                    borderRadius: NoboRadius.rMd,
                    child: Container(
                      height: 168,
                      width: double.infinity,
                      decoration: BoxDecoration(
                        color: c.surfaceSunken,
                        borderRadius: NoboRadius.rMd,
                        border: Border.all(color: c.borderStrong),
                      ),
                      clipBehavior: Clip.antiAlias,
                      child: _image == null
                          ? Column(
                              mainAxisAlignment: MainAxisAlignment.center,
                              children: <Widget>[
                                Icon(
                                  Icons.image_outlined,
                                  size: 26,
                                  color: c.inkTertiary,
                                ),
                                const SizedBox(height: NoboSpace.sm),
                                Text(
                                  'Add photo (optional)',
                                  style: NoboType.label.copyWith(
                                    color: c.inkSecondary,
                                  ),
                                ),
                              ],
                            )
                          : Stack(
                              fit: StackFit.expand,
                              children: <Widget>[
                                Image.memory(_image!.bytes, fit: BoxFit.cover),
                                Positioned(
                                  right: 8,
                                  top: 8,
                                  child: NoboIconButton(
                                    icon: Icons.close_rounded,
                                    size: 32,
                                    tooltip: 'Remove photo',
                                    onPressed: () =>
                                        setState(() => _image = null),
                                  ),
                                ),
                              ],
                            ),
                    ),
                  ),
                ),
                const SizedBox(height: NoboSpace.base),
                NoboTextField(
                  controller: _title,
                  label: 'Title',
                  hint: 'Catchy headline…',
                  enabled: !_busy,
                  textCapitalization: TextCapitalization.sentences,
                ),
                const SizedBox(height: NoboSpace.md),
                NoboTextField(
                  controller: _content,
                  label: 'Caption',
                  hint: 'What is happening?',
                  enabled: !_busy,
                  textCapitalization: TextCapitalization.sentences,
                  maxLines: 4,
                ),
                const SizedBox(height: NoboSpace.md),
                NoboTextField(
                  controller: _link,
                  label: 'Website link',
                  hint: 'https://…',
                  enabled: !_busy,
                  keyboardType: TextInputType.url,
                  prefixIcon: Icons.link_rounded,
                ),
                const SizedBox(height: NoboSpace.md),
                NoboTextField(
                  controller: _youtube,
                  label: 'YouTube link',
                  hint: 'https://youtube.com/…',
                  enabled: !_busy,
                  keyboardType: TextInputType.url,
                  prefixIcon: Icons.play_circle_outline_rounded,
                ),
                const SizedBox(height: NoboSpace.lg),
                NoboButton(
                  label: 'Publish update',
                  icon: Icons.send_rounded,
                  variant: NoboButtonVariant.primary,
                  expand: true,
                  loading: _busy,
                  onPressed: _busy ? null : () => unawaited(_publish()),
                ),
                const SizedBox(height: NoboSpace.sm),
                Text(
                  'This will notify all your PWA subscribers.',
                  textAlign: TextAlign.center,
                  style: NoboType.caption.copyWith(
                    color: c.inkTertiary,
                    fontSize: 11,
                  ),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}

// ===========================================================================
// Small pieces
// ===========================================================================

/// One image picked from the phone, held in memory until it is uploaded.
///
/// The web page keeps `URL.createObjectURL` handles for the same purpose; a
/// gallery-sized photo re-encoded to 1000 px is small enough that holding the
/// bytes is simpler than juggling temp files, and it means the preview and the
/// upload send exactly the same bytes.
class _PickedImage {
  const _PickedImage({
    required this.name,
    required this.bytes,
    required this.mime,
  });

  final String name;
  final Uint8List bytes;
  final String mime;
}

/// Inline notice: a warning, a failure or a confirmation, all the same shape.
class _Strip extends StatelessWidget {
  const _Strip({
    required this.message,
    required this.fg,
    required this.bg,
    this.icon,
    this.title,
  });

  final String message;
  final String? title;
  final Color fg;
  final Color bg;
  final IconData? icon;

  @override
  Widget build(BuildContext context) {
    return Container(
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
            Icon(icon, size: 15, color: fg),
            const SizedBox(width: NoboSpace.sm),
          ],
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                if (title != null) ...<Widget>[
                  Text(
                    title!,
                    style: NoboType.label.copyWith(color: fg, fontSize: 12),
                  ),
                  const SizedBox(height: 2),
                ],
                Text(
                  message,
                  style: NoboType.caption.copyWith(
                    color: title == null ? fg : fg.withValues(alpha: 0.92),
                    height: 1.45,
                  ),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}

/// A labelled, copyable value: the shape every webhook URL and API key takes.
class _CopyField extends StatelessWidget {
  const _CopyField({
    required this.label,
    required this.value,
    required this.copyMessage,
  });

  final String label;
  final String value;
  final String copyMessage;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Text(
          label.toUpperCase(),
          style: NoboType.micro.copyWith(
            color: c.inkTertiary,
            fontSize: 9.5,
            letterSpacing: 0.7,
          ),
        ),
        const SizedBox(height: NoboSpace.sm),
        Row(
          children: <Widget>[
            Expanded(
              child: Container(
                padding: const EdgeInsets.symmetric(
                  horizontal: NoboSpace.md,
                  vertical: NoboSpace.md,
                ),
                decoration: BoxDecoration(
                  color: c.surfaceSunken,
                  borderRadius: NoboRadius.rSm,
                  border: Border.all(color: c.border),
                ),
                child: Text(
                  value,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: NoboType.numeric(
                    NoboType.caption.copyWith(
                      color: c.inkSecondary,
                      fontSize: 11,
                      height: 1.4,
                    ),
                  ),
                ),
              ),
            ),
            const SizedBox(width: NoboSpace.sm),
            NoboIconButton(
              icon: Icons.copy_rounded,
              filled: true,
              tooltip: 'Copy',
              onPressed: () => unawaited(_copy(context, value, copyMessage)),
            ),
          ],
        ),
      ],
    );
  }
}

/// A portal's mark. Initials on a tinted tile, which is how the web page
/// represents a partner it has no logo asset for.
class _BrandTile extends StatelessWidget {
  const _BrandTile({required this.label, required this.fg, required this.bg});

  final String label;
  final Color fg;
  final Color bg;

  @override
  Widget build(BuildContext context) {
    return Container(
      width: 46,
      height: 46,
      decoration: BoxDecoration(
        color: bg,
        borderRadius: NoboRadius.rMd,
        border: Border.all(color: fg.withValues(alpha: 0.25)),
      ),
      child: Center(
        child: Text(
          label,
          style: NoboType.subtitle.copyWith(
            color: fg,
            fontSize: label.length > 1 ? 15 : 18,
            fontWeight: FontWeight.w700,
          ),
        ),
      ),
    );
  }
}

class _NumberedStep extends StatelessWidget {
  const _NumberedStep({
    required this.index,
    required this.text,
    required this.fg,
    required this.bg,
  });

  final int index;
  final String text;
  final Color fg;
  final Color bg;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Padding(
      padding: const EdgeInsets.only(bottom: NoboSpace.sm),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Container(
            width: 21,
            height: 21,
            margin: const EdgeInsets.only(top: 1),
            decoration: BoxDecoration(color: bg, shape: BoxShape.circle),
            child: Center(
              child: Text(
                '$index',
                style: NoboType.micro.copyWith(
                  color: fg,
                  fontSize: 10,
                  letterSpacing: 0,
                ),
              ),
            ),
          ),
          const SizedBox(width: NoboSpace.md),
          Expanded(
            child: Text(
              text,
              style: NoboType.caption.copyWith(
                color: c.inkSecondary,
                height: 1.45,
              ),
            ),
          ),
        ],
      ),
    );
  }
}

class _ComingSoonRow extends StatelessWidget {
  const _ComingSoonRow({required this.plugin, required this.colors});

  final ({String name, String initials, Color fg, Color bg}) plugin;
  final NoboColors colors;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = colors;
    return Padding(
      padding: const EdgeInsets.symmetric(
        horizontal: NoboSpace.base,
        vertical: NoboSpace.md,
      ),
      child: Row(
        children: <Widget>[
          Container(
            width: 36,
            height: 36,
            decoration: BoxDecoration(
              color: plugin.bg,
              borderRadius: NoboRadius.rSm,
              border: Border.all(color: plugin.fg.withValues(alpha: 0.22)),
            ),
            child: Center(
              child: Text(
                plugin.initials,
                style: NoboType.micro.copyWith(
                  color: plugin.fg,
                  fontSize: 11,
                  letterSpacing: 0,
                  fontWeight: FontWeight.w700,
                ),
              ),
            ),
          ),
          const SizedBox(width: NoboSpace.md),
          Expanded(
            child: Text(
              plugin.name,
              style: NoboType.bodyStrong.copyWith(color: c.ink),
            ),
          ),
          const NoboPill(label: 'Soon', dense: true),
        ],
      ),
    );
  }
}

/// Filter tab with a count, the phone equivalent of the web page's pill row.
class _FilterPill extends StatelessWidget {
  const _FilterPill({
    required this.label,
    required this.count,
    required this.selected,
    required this.onTap,
  });

  final String label;
  final int count;
  final bool selected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Semantics(
      button: true,
      selected: selected,
      label: '$label, $count',
      child: InkWell(
        onTap: onTap,
        borderRadius: NoboRadius.rPill,
        child: Container(
          padding: const EdgeInsets.symmetric(
            horizontal: NoboSpace.md,
            vertical: 7,
          ),
          decoration: BoxDecoration(
            color: selected ? c.navy : Colors.transparent,
            borderRadius: NoboRadius.rPill,
            border: Border.all(
              color: selected ? c.navy : c.border,
            ),
          ),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              Text(
                label,
                style: NoboType.label.copyWith(
                  fontSize: 12,
                  color: selected ? c.onNavy : c.inkSecondary,
                ),
              ),
              const SizedBox(width: 6),
              Container(
                padding: const EdgeInsets.symmetric(horizontal: 5, vertical: 1),
                decoration: BoxDecoration(
                  color: selected ? c.onNavy.withValues(alpha: 0.22) : c.surfaceSunken,
                  borderRadius: NoboRadius.rPill,
                ),
                child: Text(
                  '$count',
                  style: NoboType.micro.copyWith(
                    fontSize: 9.5,
                    color: selected ? c.onNavy : c.inkSecondary,
                    letterSpacing: 0,
                  ),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// One queued reference, with the remove affordance the web page shows as a
/// small cross on the thumbnail.
class _QueueThumb extends StatelessWidget {
  const _QueueThumb({required this.image, required this.onRemove});

  final _PickedImage image;
  final VoidCallback? onRemove;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return SizedBox(
      width: 92,
      height: 92,
      child: Stack(
        children: <Widget>[
          Positioned.fill(
            child: ClipRRect(
              borderRadius: NoboRadius.rSm,
              child: Image.memory(image.bytes, fit: BoxFit.cover),
            ),
          ),
          Positioned(
            top: 4,
            right: 4,
            child: Semantics(
              button: true,
              label: 'Remove ${image.name}',
              child: GestureDetector(
                onTap: onRemove,
                child: Container(
                  width: 22,
                  height: 22,
                  decoration: BoxDecoration(
                    color: c.navy.withValues(alpha: 0.7),
                    shape: BoxShape.circle,
                  ),
                  child: Icon(
                    Icons.close_rounded,
                    size: 13,
                    color: c.onNavy,
                  ),
                ),
              ),
            ),
          ),
        ],
      ),
    );
  }
}

/// One uploaded procedure: the summary the agent carries in every prompt, and
/// the two controls the list row owns.
class _SkillTile extends StatelessWidget {
  const _SkillTile({
    required this.skill,
    required this.busy,
    required this.onToggle,
    required this.onDelete,
  });

  final AgentSkill skill;
  final bool busy;
  final VoidCallback onToggle;
  final VoidCallback onDelete;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final DateTime? updated = skill.updatedAt;
    final String? source = skill.sourceFilename;

    return Opacity(
      // A paused skill is faded *and* labelled: colour alone is not a status.
      opacity: skill.enabled ? 1 : 0.62,
      child: Padding(
        padding: const EdgeInsets.all(NoboSpace.base),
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
                style: NoboType.caption.copyWith(
                  color: c.inkSecondary,
                  height: 1.4,
                ),
              ),
            ],
            if (source != null || updated != null) ...<Widget>[
              const SizedBox(height: 4),
              Text(
                <String>[
                  if (source != null) 'From $source',
                  if (updated != null) 'Updated ${timeAgo(updated)}',
                ].join(' · '),
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: NoboType.caption.copyWith(
                  color: c.inkTertiary,
                  fontSize: 11,
                ),
              ),
            ],
            const SizedBox(height: NoboSpace.md),
            Row(
              children: <Widget>[
                Expanded(
                  child: NoboButton(
                    label: skill.enabled ? 'Disable' : 'Enable',
                    size: NoboButtonSize.small,
                    variant: NoboButtonVariant.outline,
                    onPressed: busy ? null : onToggle,
                  ),
                ),
                const SizedBox(width: NoboSpace.sm),
                Expanded(
                  child: NoboButton(
                    label: 'Delete',
                    size: NoboButtonSize.small,
                    variant: NoboButtonVariant.ghost,
                    onPressed: busy ? null : onDelete,
                  ),
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }
}

/// One published update, as the public page renders it: image, headline,
/// caption, and a badge for each attachment.
class _PostCard extends StatelessWidget {
  const _PostCard({
    required this.post,
    required this.deleting,
    required this.onDelete,
    required this.onOpenLink,
  });

  final _Post post;
  final bool deleting;
  final VoidCallback onDelete;
  final ValueChanged<String> onOpenLink;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final String? linked = post.linkUrl;
    final String? video = post.youtubeUrl;
    final String? image = post.imageUrl;
    final DateTime? published = post.createdAt;

    return Padding(
      padding: const EdgeInsets.only(bottom: NoboSpace.md),
      child: NoboCard(
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            if (image != null) ...<Widget>[
              NoboMediaTile(
                source: image,
                aspectRatio: 16 / 10,
                radius: NoboRadius.md,
                onTap: () => onOpenLink(image),
              ),
              const SizedBox(height: NoboSpace.md),
            ],
            Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Expanded(
                  child: Text(
                    post.title,
                    style: NoboType.subtitle.copyWith(color: c.ink),
                  ),
                ),
                const SizedBox(width: NoboSpace.sm),
                if (deleting)
                  const Padding(
                    padding: EdgeInsets.all(NoboSpace.xs),
                    child: SizedBox(
                      width: 18,
                      height: 18,
                      child: CircularProgressIndicator(strokeWidth: 2),
                    ),
                  )
                else
                  NoboIconButton(
                    icon: Icons.delete_outline_rounded,
                    size: 34,
                    tooltip: 'Delete post',
                    onPressed: onDelete,
                  ),
              ],
            ),
            if (post.content.isNotEmpty) ...<Widget>[
              const SizedBox(height: 4),
              Text(
                post.content,
                maxLines: 3,
                overflow: TextOverflow.ellipsis,
                style: NoboType.caption.copyWith(
                  color: c.inkSecondary,
                  height: 1.5,
                ),
              ),
            ],
            if (linked != null || video != null) ...<Widget>[
              const SizedBox(height: NoboSpace.md),
              Wrap(
                spacing: 6,
                runSpacing: 6,
                children: <Widget>[
                  if (linked != null)
                    GestureDetector(
                      onTap: () => onOpenLink(linked),
                      child: const NoboPill(
                        label: 'Link attached',
                        tone: NoboPillTone.brand,
                        icon: Icons.link_rounded,
                        dense: true,
                      ),
                    ),
                  if (video != null)
                    GestureDetector(
                      onTap: () => onOpenLink(video),
                      child: const NoboPill(
                        label: 'Video attached',
                        tone: NoboPillTone.danger,
                        icon: Icons.play_circle_outline_rounded,
                        dense: true,
                      ),
                    ),
                ],
              ),
            ],
            if (published != null) ...<Widget>[
              const SizedBox(height: NoboSpace.md),
              Text(
                'PUBLISHED ${fullDate(published).toUpperCase()}',
                style: NoboType.micro.copyWith(
                  color: c.inkTertiary,
                  fontSize: 9.5,
                  letterSpacing: 0.7,
                ),
              ),
            ],
          ],
        ),
      ),
    );
  }
}
