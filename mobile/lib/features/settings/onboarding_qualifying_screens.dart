/// THREE SET-UP PAGES OF THE WEB DASHBOARD, PORTED TOGETHER.
///
/// They belong together because they are the same part of the product — the
/// work an owner does *before* the machine is productive — and because each one
/// is mostly a form over two or three backend columns:
///
/// * **Workspace Setup** (`app/dashboard/onboarding/page.tsx`) — the four-step
///   wizard: brand profile (with AI auto-fill from the customer's own website),
///   channel connections, how creatives get their look, and the plan. Reads one
///   `profiles` row; writes through `POST /api/onboarding/complete`, the only
///   route that may set `onboarding_completed`. `POST /api/onboarding/extract-website`
///   does the AI prefill. Once the workspace is onboarded the wizard re-opens
///   read-only for review, which is what a one-time setup should do.
/// * **AI Qualification** (`app/dashboard/qualifying/page.tsx`) — the WhatsApp
///   question flows that qualify inbound leads. Reads
///   `profiles.qualifying_enabled`, `profiles.qualifying_questions` and the
///   `whatsapp_question_flows` table; writes the profile half through
///   `POST /api/profile/update` (the only sanctioned writer of that row) and the
///   flow rows through PostgREST, always scoped by `user_id`.
/// * **5-Min Delivery Plan** (`app/dashboard/delivery-plan/page.tsx`) — the
///   round-robin planner over `properties`, where each project is switched into
///   or out of the daily creative and video reel rotations. Toggling posts to
///   `POST /api/inventory`, which merges the JSON in `properties.configurations`
///   rather than overwriting it.
///
/// Three things the browser can do and this app deliberately does not pretend to:
/// **Razorpay Checkout** and the **Meta / WhatsApp OAuth popups** are browser
/// scripts with no native equivalent, and both are stated on screen with a
/// hand-off to the dashboard instead of a button that does nothing.
library;

import 'dart:async';
import 'dart:convert';

import 'package:cached_network_image/cached_network_image.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:image_picker/image_picker.dart';
import 'package:url_launcher/url_launcher.dart';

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
import '../../core/utils/json.dart';
import '../../data/models/comms.dart';
import '../../data/models/profile.dart';
import '../../data/repositories/nobo_failure.dart';
import '../../data/repositories/workspace_repository.dart';

/// Where the browser version of these pages lives.
const String _webDashboard = 'https://nobogent.com';

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

/// Pops this pushed page. `context.pop()` throws when nothing is beneath the
/// route — the case when a screen is opened directly rather than from a row.
void _pop(BuildContext context) {
  if (context.canPop()) {
    context.pop();
    return;
  }
  unawaited(Navigator.of(context).maybePop());
}

/// The app's toast, the same shape every settings screen uses.
void _snack(BuildContext context, String message) {
  if (!context.mounted) return;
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

/// Opens a dashboard path in the browser, because the action behind it only
/// exists as a browser script (Razorpay Checkout, Meta OAuth, Embedded Signup).
Future<void> _openDashboard(BuildContext context, String path) async {
  final Uri? uri = Uri.tryParse('$_webDashboard$path');
  if (uri == null) return;
  final bool opened = await launchUrl(uri, mode: LaunchMode.externalApplication);
  if (!opened && context.mounted) {
    _snack(context, 'No browser app is available on this device.');
  }
}

/// The standard pushed page: canvas, back arrow, one title, optional actions.
class _NoboSubPage extends StatelessWidget {
  const _NoboSubPage({
    required this.title,
    required this.child,
    this.actions = const <Widget>[],
  });

  final String title;
  final Widget child;
  final List<Widget> actions;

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
          onPressed: () => _pop(context),
          tooltip: 'Back',
        ),
        title: Text(title, style: NoboType.bodyStrong.copyWith(color: c.ink)),
        actions: actions,
      ),
      body: child,
    );
  }
}

/// A small uppercase field label, optionally with the red asterisk the web app
/// puts on the fields it insists on.
class _FieldLabel extends StatelessWidget {
  const _FieldLabel({required this.text, this.required = false, this.hint});

  final String text;
  final bool required;
  final String? hint;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return Padding(
      padding: const EdgeInsets.only(bottom: 5),
      child: Row(
        children: <Widget>[
          Flexible(
            child: Text(
              text,
              style: NoboType.label.copyWith(color: c.inkSecondary),
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
            ),
          ),
          if (required)
            Text(' *', style: NoboType.label.copyWith(color: c.danger)),
          if (hint != null) ...<Widget>[
            const SizedBox(width: 6),
            Flexible(
              child: Text(
                hint!,
                style: NoboType.micro.copyWith(
                  color: c.caution,
                  letterSpacing: 0,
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

/// A read-only "picker" row that looks like the text fields around it.
class _PickerRow extends StatelessWidget {
  const _PickerRow({
    required this.value,
    required this.onTap,
    this.leading,
    this.enabled = true,
  });

  final String value;
  final VoidCallback onTap;
  final Widget? leading;
  final bool enabled;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return NoboCard(
      padding: const EdgeInsets.symmetric(
        horizontal: NoboSpace.md,
        vertical: NoboSpace.md,
      ),
      onTap: enabled ? onTap : null,
      child: Row(
        children: <Widget>[
          if (leading != null) ...<Widget>[
            leading!,
            const SizedBox(width: NoboSpace.sm),
          ],
          Expanded(
            child: Text(
              value,
              style: NoboType.body.copyWith(color: enabled ? c.ink : c.inkTertiary),
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
            ),
          ),
          Icon(
            Icons.expand_more_rounded,
            size: 18,
            color: enabled ? c.inkTertiary : c.border,
          ),
        ],
      ),
    );
  }
}

/// A short explanatory paragraph inside a tinted strip. Used for the notes the
/// web app puts beside a form field ("your logo is stamped on every ad").
class _NoteStrip extends StatelessWidget {
  const _NoteStrip({
    required this.text,
    this.icon = Icons.info_outline_rounded,
    this.tone = _NoteTone.info,
    this.title,
  });

  final String text;
  final IconData icon;
  final _NoteTone tone;
  final String? title;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final (Color bg, Color fg, Color ink) = switch (tone) {
      _NoteTone.info => (c.primaryWash, c.primary, c.ink),
      _NoteTone.good => (c.positiveWash, c.positive, c.ink),
      _NoteTone.warn => (c.cautionWash, c.caution, c.ink),
      _NoteTone.accent => (c.accentWash, c.accent, c.ink),
    };

    return Container(
      padding: const EdgeInsets.all(NoboSpace.md),
      decoration: BoxDecoration(
        color: bg,
        borderRadius: NoboRadius.rMd,
        border: Border.all(color: fg.withValues(alpha: 0.22)),
      ),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Icon(icon, size: 15, color: fg),
          const SizedBox(width: NoboSpace.sm),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                if (title != null) ...<Widget>[
                  Text(
                    title!,
                    style: NoboType.label.copyWith(color: ink),
                  ),
                  const SizedBox(height: 3),
                ],
                Text(
                  text,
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
    );
  }
}

enum _NoteTone { info, good, warn, accent }

// ---------------------------------------------------------------------------
// WORKSPACE SETUP
// ---------------------------------------------------------------------------

/// The four milestones, in the order the web app numbers them
/// ("Step 1 of 4" … "Step 4 of 4"). The browser form opens on the plan because
/// the paywall cannot be skipped, but its own stepper calls the brand profile
/// step 1 — that numbering is what is reproduced here, and the plan card says
/// plainly that payment happens first in the browser.
enum _SetupStep { profile, channels, look, plan }

const List<({_SetupStep step, String label, IconData icon})> _setupSteps =
    <({_SetupStep step, String label, IconData icon})>[
      (
        step: _SetupStep.profile,
        label: 'Brand',
        icon: Icons.storefront_outlined,
      ),
      (
        step: _SetupStep.channels,
        label: 'Channels',
        icon: Icons.campaign_outlined,
      ),
      (step: _SetupStep.look, label: 'Look', icon: Icons.layers_outlined),
      (
        step: _SetupStep.plan,
        label: 'Plan',
        icon: Icons.workspace_premium_outlined,
      ),
    ];

/// The working states the wizard quotes at the customer, verbatim from the web
/// page so the two products do not drift apart in tone.
const List<({String quote, String badge})> _setupQuotes =
    <({String quote, String badge})>[
      (
        quote:
            'The average customer waits less than 5 minutes for a response. '
            'Nobogent AI replies in under 10 seconds.',
        badge: 'Instant AI response',
      ),
      (
        quote:
            'Turn one product listing into hyper-converting Meta ads and video '
            'commercials without hiring an agency.',
        badge: 'Autonomous creative',
      ),
      (
        quote:
            'Businesses that connect Meta and WhatsApp see 3.4x faster lead '
            'response times and 42% higher conversion rates.',
        badge: 'Omnichannel closing',
      ),
      (
        quote:
            'While you sleep, Nobogent AI is qualifying leads, sending catalogs '
            'and booking appointments.',
        badge: '24/7 automation',
      ),
    ];

/// The web app's country list, which decides the festival calendar the AI writes
/// against — hence `(Festivals)` beside the label.
const List<({String value, String label, String dial})> _setupCountries =
    <({String value, String label, String dial})>[
      (value: 'India', label: '🇮🇳 India', dial: '+91'),
      (value: 'United States', label: '🇺🇸 United States', dial: '+1'),
      (value: 'United Arab Emirates', label: '🇦🇪 UAE (Dubai)', dial: '+971'),
      (value: 'United Kingdom', label: '🇬🇧 United Kingdom', dial: '+44'),
      (value: 'Canada', label: '🇨🇦 Canada', dial: '+91'),
      (value: 'Australia', label: '🇦🇺 Australia', dial: '+91'),
      (value: 'Singapore', label: '🇸🇬 Singapore', dial: '+91'),
      (value: 'Global', label: '🌐 Other / Global', dial: '+91'),
    ];

String _dialFor(String country) {
  for (final ({String value, String label, String dial}) entry
      in _setupCountries) {
    if (entry.value == country) return entry.dial;
  }
  return '+91';
}

/// `profiles.business_info` is a JSON blob on most accounts and a plain sentence
/// on the rest. The wizard writes back only the sentence.
String _bioFrom(Object? raw) {
  final String text = raw is String ? raw.trim() : '';
  if (!text.startsWith('{')) return text;
  try {
    final Object? decoded = jsonDecode(text);
    if (decoded is Map) {
      final Object? bio = decoded['bio'];
      if (bio is String) return bio;
    }
  } catch (_) {
    // A malformed blob is not worth failing the screen over.
  }
  return '';
}

/// WORKSPACE SETUP — the one-time wizard, re-openable read-only afterwards.
class OnboardingScreen extends ConsumerStatefulWidget {
  const OnboardingScreen({super.key});

  @override
  ConsumerState<OnboardingScreen> createState() => _OnboardingScreenState();
}

class _OnboardingScreenState extends ConsumerState<OnboardingScreen> {
  bool _loading = true;
  Object? _error;
  bool _saving = false;
  bool _uploadingLogo = false;
  bool _fetchingWebsite = false;

  _SetupStep _step = _SetupStep.profile;
  int _reached = 0;

  /// The wizard is one-time: once `onboarding_completed` is set on the profile,
  /// this screen opens as a review and only becomes editable on request.
  bool _completed = false;
  bool _editing = false;

  bool _metaConnected = false;
  bool _whatsappConnected = false;
  bool _trialClaimed = false;
  String _plan = '';
  String _country = 'India';
  String? _logoUrl;

  int _quoteIndex = 0;
  Timer? _quoteTimer;

  final TextEditingController _website = TextEditingController();
  final TextEditingController _name = TextEditingController();
  final TextEditingController _description = TextEditingController();
  final TextEditingController _contact = TextEditingController();
  final TextEditingController _address = TextEditingController();
  final TextEditingController _whatsapp = TextEditingController();

  bool get _locked => _completed && !_editing;

  WorkspaceRepository get _repo => ref.read(workspaceRepositoryProvider);

  @override
  void initState() {
    super.initState();
    _quoteTimer = Timer.periodic(const Duration(seconds: 6), (Timer _) {
      if (!mounted) return;
      setState(() => _quoteIndex = (_quoteIndex + 1) % _setupQuotes.length);
    });
    unawaited(_load());
  }

  @override
  void dispose() {
    _quoteTimer?.cancel();
    _website.dispose();
    _name.dispose();
    _description.dispose();
    _contact.dispose();
    _address.dispose();
    _whatsapp.dispose();
    super.dispose();
  }

  Future<void> _load() async {
    if (ref.read(demoModeProvider)) {
      // Nothing is stored behind a demo build, so the wizard starts empty and
      // saving explains that instead of failing against a backend that is not
      // there.
      if (mounted) setState(() => _loading = false);
      return;
    }
    try {
      final OnboardingProfile profile = await _repo.onboardingProfile();
      if (!mounted) return;
      setState(() {
        _name.text = profile.businessName;
        _description.text = _bioFrom(profile.businessInfo);
        _contact.text = profile.contactNumber;
        _address.text = profile.address;
        _website.text = profile.websiteDomain;
        _whatsapp.text = profile.whatsappNumber;
        _logoUrl = profile.logoUrl;
        _country = profile.country;
        _metaConnected = profile.metaConnected;
        _whatsappConnected = profile.whatsappConnected;
        _completed = profile.completed;
        _plan = profile.plan;
        _trialClaimed = profile.trialClaimed;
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
    setState(() {
      _loading = true;
      _error = null;
    });
    await _load();
  }

  // --- Actions -------------------------------------------------------------

  Future<void> _fetchFromWebsite() async {
    final String url = _website.text.trim();
    if (url.isEmpty) {
      _snack(context, 'Enter your website address first.');
      return;
    }
    setState(() => _fetchingWebsite = true);
    try {
      final WebsiteExtraction extracted = await _repo.extractWebsiteProfile(url);
      if (!mounted) return;
      setState(() {
        if (extracted.businessName.isNotEmpty) _name.text = extracted.businessName;
        if (extracted.businessInfo.isNotEmpty) {
          _description.text = extracted.businessInfo;
        }
        if (extracted.contactNumber.isNotEmpty) {
          _contact.text = extracted.contactNumber;
          if (_whatsapp.text.trim().isEmpty) {
            _whatsapp.text = extracted.contactNumber;
          }
        }
        if (extracted.address.isNotEmpty) _address.text = extracted.address;
        if (extracted.logoUrl.isNotEmpty && (_logoUrl ?? '').isEmpty) {
          _logoUrl = extracted.logoUrl;
        }
      });
      _snack(context, 'Brand profile read from your website. Check every field.');
    } on NoboFailure catch (e) {
      _snack(context, e.message);
    } catch (_) {
      _snack(context, 'That website could not be read. Fill the details in by hand.');
    } finally {
      if (mounted) setState(() => _fetchingWebsite = false);
    }
  }

  Future<void> _pickLogo() async {
    if (_locked) return;
    try {
      final XFile? picked = await ImagePicker().pickImage(
        source: ImageSource.gallery,
        maxWidth: 1200,
        imageQuality: 85,
      );
      if (picked == null) return;
      final List<int> bytes = await picked.readAsBytes();
      final String? mime = picked.mimeType;
      if (!mounted) return;
      setState(() => _uploadingLogo = true);
      final String url = await _repo.uploadAsset(
        bytes: bytes,
        fileName: 'logo-${DateTime.now().millisecondsSinceEpoch}.jpg',
        contentType: mime != null && mime.startsWith('image/')
            ? mime
            : 'image/jpeg',
        folder: 'logos',
      );
      if (!mounted) return;
      setState(() {
        _logoUrl = url;
        _uploadingLogo = false;
      });
      _snack(context, 'Logo uploaded.');
    } catch (e) {
      if (!mounted) return;
      setState(() => _uploadingLogo = false);
      _snack(context, 'That image could not be uploaded: ${mapError(e).message}');
    }
  }

  Future<void> _saveWhatsAppNumber() async {
    final String number = _whatsapp.text.trim();
    if (number.isEmpty) {
      _snack(context, 'Enter the WhatsApp number that should receive lead alerts.');
      return;
    }
    if (ref.read(demoModeProvider)) {
      _snack(context, 'Demo build — that number was not sent to a backend.');
      return;
    }
    try {
      // `whatsapp_phone_number` is a plain profile column, so it goes through the
      // profile route like every other profile write in this app.
      await ref.read(noboHttpProvider).postJson(
        '/api/profile/update',
        <String, dynamic>{
          'targetUserId': ref.read(accountProvider).value?.id ?? '',
          'updates': <String, dynamic>{'whatsapp_phone_number': number},
        },
      );
      if (!mounted) return;
      setState(() => _whatsappConnected = true);
      await ref.read(accountProvider.notifier).refresh();
      if (mounted) _snack(context, 'WhatsApp number saved for lead alerts.');
    } catch (e) {
      if (mounted) _snack(context, mapError(e).message);
    }
  }

  /// Saves the brand profile. This is the wizard's completion write, so it is
  /// also what flips the screen into its read-only state.
  Future<bool> _saveProfile({required bool thenPlan}) async {
    if (_locked) return true;
    final String name = _name.text.trim();
    if (name.isEmpty) {
      // The web page saves `companyName || 'My Business'`, which leaves the
      // account advertising under a placeholder. Sending the customer back to
      // the field is the smaller harm, and the message says exactly why.
      _snack(
        context,
        'Add your business name on the Brand step first — every ad and reply '
        'is written in its name.',
      );
      setState(() => _step = _SetupStep.profile);
      return false;
    }
    if (ref.read(demoModeProvider)) {
      _snack(context, 'Demo build — nothing was sent to a backend.');
      if (thenPlan) setState(() => _step = _SetupStep.plan);
      return false;
    }

    setState(() => _saving = true);
    try {
      await _repo.completeOnboarding(
        companyName: name,
        country: _country,
        companyDescription: _description.text.trim(),
        logoUrl: _logoUrl ?? '',
        contactNumber: _contact.text.trim(),
        address: _address.text.trim(),
        websiteUrl: _website.text.trim(),
        whatsappNumber: _whatsapp.text.trim(),
      );
      if (!mounted) return true;
      setState(() {
        _completed = true;
        _editing = false;
        if (thenPlan) _step = _SetupStep.plan;
      });
      await ref.read(accountProvider.notifier).refresh();
      if (mounted) {
        _snack(context, 'Brand profile saved. Your workspace setup is complete.');
      }
      return true;
    } on NoboFailure catch (e) {
      if (mounted) _snack(context, e.message);
      return false;
    } catch (_) {
      if (mounted) {
        _snack(context, 'Your details could not be saved. Please try again.');
      }
      return false;
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  void _goTo(_SetupStep step) {
    final int index = _setupSteps.indexWhere(
      (({_SetupStep step, String label, IconData icon}) s) => s.step == step,
    );
    if (index < 0) return;
    setState(() {
      _step = step;
      if (index > _reached) _reached = index;
    });
  }

  Future<void> _unlock() async {
    final bool ok = await showNoboConfirm(
      context: context,
      title: 'Edit the setup again?',
      message:
          'Your workspace is already set up. These details are what the AI '
          'writes your ads and replies from, so changes apply straight away.',
      confirmLabel: 'Edit setup',
    );
    if (ok && mounted) setState(() => _editing = true);
  }

  // --- Build ---------------------------------------------------------------

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;

    return _NoboSubPage(
      title: 'Workspace Setup',
      actions: <Widget>[
        if (!_loading && _completed)
          const Padding(
            padding: EdgeInsets.only(right: NoboSpace.md),
            child: Center(
              child: NoboPill(
                label: 'Completed',
                tone: NoboPillTone.positive,
                dense: true,
                icon: Icons.check_rounded,
              ),
            ),
          ),
      ],
      child: _loading
          ? const NoboLoading(label: 'Reading your workspace…')
          : _error != null
          ? NoboErrorState(error: _error!, onRetry: _retry)
          : ListView(
              padding: const EdgeInsets.fromLTRB(
                NoboSpace.gutter,
                NoboSpace.md,
                NoboSpace.gutter,
                NoboSpace.giant,
              ),
              children: <Widget>[
                _stepper(c),
                const SizedBox(height: NoboSpace.lg),
                if (_completed) ...<Widget>[
                  _completedBanner(c),
                  const SizedBox(height: NoboSpace.base),
                ],
                ..._stepBody(c),
                const SizedBox(height: NoboSpace.lg),
                _footer(c),
                const SizedBox(height: NoboSpace.lg),
                _quoteStrip(c),
              ],
            ),
    );
  }

  Widget _stepper(NoboColors c) {
    final int current = _setupSteps.indexWhere(
      (({_SetupStep step, String label, IconData icon}) s) => s.step == _step,
    );
    return NoboCard(
      padding: const EdgeInsets.symmetric(
        horizontal: NoboSpace.sm,
        vertical: NoboSpace.md,
      ),
      child: Row(
        children: <Widget>[
          for (int i = 0; i < _setupSteps.length; i++)
            Expanded(
              child: GestureDetector(
                onTap: i <= _reached
                    ? () => _goTo(_setupSteps[i].step)
                    : null,
                behavior: HitTestBehavior.opaque,
                child: Column(
                  children: <Widget>[
                    Container(
                      width: 28,
                      height: 28,
                      decoration: BoxDecoration(
                        color: i < current
                            ? c.positive
                            : i == current
                            ? c.primary
                            : c.surfaceSunken,
                        borderRadius: BorderRadius.circular(NoboRadius.sm),
                        border: Border.all(
                          color: i <= current ? Colors.transparent : c.border,
                        ),
                      ),
                      child: Icon(
                        i < current ? Icons.check_rounded : _setupSteps[i].icon,
                        size: 15,
                        color: i <= current ? Colors.white : c.inkTertiary,
                      ),
                    ),
                    const SizedBox(height: 5),
                    Text(
                      _setupSteps[i].label,
                      style: NoboType.micro.copyWith(
                        color: i == current
                            ? c.primary
                            : i < current
                            ? c.positive
                            : c.inkTertiary,
                        fontSize: 9.5,
                        letterSpacing: 0.2,
                      ),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                  ],
                ),
              ),
            ),
        ],
      ),
    );
  }

  Widget _completedBanner(NoboColors c) {
    return NoboCard(
      color: c.positiveWash,
      border: false,
      padding: const EdgeInsets.all(NoboSpace.md),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Icon(Icons.verified_rounded, size: 17, color: c.positive),
          const SizedBox(width: NoboSpace.sm),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Text(
                  _editing
                      ? 'Editing a completed setup'
                      : 'This workspace is set up',
                  style: NoboType.label.copyWith(color: c.ink),
                ),
                const SizedBox(height: 2),
                Text(
                  _editing
                      ? 'Saving again updates the profile the AI writes from — '
                            'nothing else about the account changes.'
                      : 'The wizard is kept for reference: every step you '
                            'finished is readable below. Unlock it only if '
                            'something needs correcting.',
                  style: NoboType.caption.copyWith(
                    color: c.inkSecondary,
                    height: 1.4,
                  ),
                ),
                if (!_editing) ...<Widget>[
                  const SizedBox(height: NoboSpace.sm),
                  Align(
                    alignment: Alignment.centerLeft,
                    child: NoboButton(
                      label: 'Unlock to edit',
                      onPressed: _unlock,
                      variant: NoboButtonVariant.tonal,
                      size: NoboButtonSize.small,
                      icon: Icons.lock_open_rounded,
                    ),
                  ),
                ],
              ],
            ),
          ),
        ],
      ),
    );
  }

  Widget _quoteStrip(NoboColors c) {
    final ({String quote, String badge}) quote = _setupQuotes[_quoteIndex];
    return Row(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Icon(Icons.auto_awesome_rounded, size: 13, color: c.credit),
        const SizedBox(width: NoboSpace.sm),
        Expanded(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Text(
                quote.badge.toUpperCase(),
                style: NoboType.micro.copyWith(
                  color: c.inkTertiary,
                  fontSize: 9,
                ),
              ),
              const SizedBox(height: 2),
              Text(
                '“${quote.quote}”',
                style: NoboType.caption.copyWith(
                  color: c.inkTertiary,
                  fontStyle: FontStyle.italic,
                  height: 1.45,
                ),
              ),
            ],
          ),
        ),
      ],
    );
  }

  List<Widget> _stepBody(NoboColors c) {
    return switch (_step) {
      _SetupStep.profile => _profileStep(c),
      _SetupStep.channels => _channelsStep(c),
      _SetupStep.look => _lookStep(c),
      _SetupStep.plan => _planStep(c),
    };
  }

  Widget _stepHeading(
    NoboColors c, {
    required String eyebrow,
    required String title,
    required String body,
  }) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        NoboPill(label: eyebrow, tone: NoboPillTone.brand, dense: true),
        const SizedBox(height: NoboSpace.sm),
        Text(title, style: NoboType.title.copyWith(color: c.ink)),
        const SizedBox(height: 4),
        Text(
          body,
          style: NoboType.caption.copyWith(color: c.inkSecondary, height: 1.45),
        ),
      ],
    );
  }

  // --- Step 1: brand profile ----------------------------------------------

  List<Widget> _profileStep(NoboColors c) {
    return <Widget>[
      _stepHeading(
        c,
        eyebrow: 'Step 1 · Identity',
        title: 'Tell us about your business',
        body:
            'The AI writes your ad graphics, voiceovers and lead replies from '
            'these details, so they are worth getting right.',
      ),
      const SizedBox(height: NoboSpace.base),
      NoboCard(
        padding: const EdgeInsets.all(NoboSpace.md),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Row(
              children: <Widget>[
                Icon(Icons.auto_awesome_rounded, size: 14, color: c.primary),
                const SizedBox(width: 6),
                Expanded(
                  child: Text(
                    'Auto-fill from your website',
                    style: NoboType.label.copyWith(color: c.ink),
                  ),
                ),
              ],
            ),
            const SizedBox(height: NoboSpace.sm),
            NoboTextField(
              controller: _website,
              hint: 'yourbrand.com',
              keyboardType: TextInputType.url,
              enabled: !_locked,
            ),
            const SizedBox(height: NoboSpace.sm),
            NoboButton(
              label: 'Auto-fill with AI',
              onPressed: _locked || _fetchingWebsite ? null : _fetchFromWebsite,
              loading: _fetchingWebsite,
              size: NoboButtonSize.small,
              variant: NoboButtonVariant.tonal,
              icon: Icons.bolt_rounded,
              expand: true,
            ),
          ],
        ),
      ),
      const SizedBox(height: NoboSpace.md),
      NoboCard(
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            const _FieldLabel(text: 'Business / brand name', required: true),
            NoboTextField(
              controller: _name,
              hint: 'e.g. Apex Luxury Real Estate',
              textCapitalization: TextCapitalization.words,
              enabled: !_locked,
            ),
            const SizedBox(height: NoboSpace.md),
            const _FieldLabel(text: 'Country', hint: '(festival calendar)'),
            _PickerRow(
              value: _setupCountries[_countryIndex].label,
              enabled: !_locked,
              leading: Icon(Icons.public_rounded, size: 15, color: c.primary),
              onTap: _pickCountry,
            ),
            const SizedBox(height: NoboSpace.md),
            const _FieldLabel(text: 'Contact number'),
            Row(
              children: <Widget>[
                Container(
                  height: 44,
                  padding: const EdgeInsets.symmetric(
                    horizontal: NoboSpace.sm + 2,
                  ),
                  decoration: BoxDecoration(
                    color: c.surfaceSunken,
                    borderRadius: BorderRadius.circular(NoboRadius.md),
                    border: Border.all(color: c.border),
                  ),
                  child: Center(
                    child: Text(
                      _dialFor(_country),
                      style: NoboType.label.copyWith(color: c.inkSecondary),
                    ),
                  ),
                ),
                const SizedBox(width: NoboSpace.sm),
                Expanded(
                  child: NoboTextField(
                    controller: _contact,
                    hint: '9876543210',
                    keyboardType: TextInputType.phone,
                    enabled: !_locked,
                    onChanged: (String value) {
                      // The web app keeps digits only and caps the length.
                      final String digits = value.replaceAll(
                        RegExp(r'[^0-9]'),
                        '',
                      );
                      final String clean = digits.length > 12
                          ? digits.substring(0, 12)
                          : digits;
                      if (clean == value) return;
                      _contact.value = TextEditingValue(
                        text: clean,
                        selection: TextSelection.collapsed(
                          offset: clean.length,
                        ),
                      );
                    },
                  ),
                ),
              ],
            ),
            const SizedBox(height: NoboSpace.md),
            const _FieldLabel(text: 'Address / city'),
            NoboTextField(
              controller: _address,
              hint: 'e.g. Gurugram, Delhi NCR',
              enabled: !_locked,
            ),
            const SizedBox(height: NoboSpace.md),
            const _FieldLabel(text: 'Business bio & value proposition'),
            NoboTextField(
              controller: _description,
              hint:
                  'What you sell, who you sell it to, and what makes it worth '
                  'the price…',
              maxLines: 4,
              enabled: !_locked,
            ),
          ],
        ),
      ),
      const SizedBox(height: NoboSpace.md),
      _logoCard(c),
      const SizedBox(height: NoboSpace.md),
      const _NoteStrip(
        title: 'Autonomous branding sync',
        text:
            'Your logo and business name are stamped onto every generated Meta '
            'ad banner and landing page header.',
        icon: Icons.auto_awesome_rounded,
      ),
    ];
  }

  int get _countryIndex {
    final int index = _setupCountries.indexWhere(
      (({String value, String label, String dial}) e) => e.value == _country,
    );
    return index < 0 ? 0 : index;
  }

  Widget _logoCard(NoboColors c) {
    final String? logo = _logoUrl;
    return NoboCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Icon(Icons.storefront_outlined, size: 14, color: c.primary),
              const SizedBox(width: 6),
              Expanded(
                child: Text(
                  'Brand logo',
                  style: NoboType.label.copyWith(color: c.ink),
                ),
              ),
              NoboPill(
                label: logo == null ? 'PNG / JPG' : 'Active',
                tone: logo == null ? NoboPillTone.neutral : NoboPillTone.positive,
                dense: true,
                icon: logo == null ? null : Icons.check_rounded,
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.sm),
          if (_uploadingLogo)
            const Padding(
              padding: EdgeInsets.symmetric(vertical: NoboSpace.lg),
              child: Column(
                children: <Widget>[
                  NoboLoading(label: 'Uploading to the CDN…'),
                ],
              ),
            )
          else if (logo != null)
            Column(
              children: <Widget>[
                Container(
                  height: 96,
                  width: double.infinity,
                  padding: const EdgeInsets.all(NoboSpace.sm),
                  decoration: BoxDecoration(
                    color: c.surfaceSunken,
                    borderRadius: NoboRadius.rMd,
                    border: Border.all(color: c.border),
                  ),
                  child: CachedNetworkImage(
                    imageUrl: logo,
                    fit: BoxFit.contain,
                    placeholder: (BuildContext _, String _) =>
                        const NoboSkeleton(height: 80, width: 200),
                    errorWidget: (BuildContext _, String _, Object _) => Center(
                      child: Text(
                        'Logo preview unavailable',
                        style: NoboType.caption.copyWith(color: c.inkTertiary),
                      ),
                    ),
                  ),
                ),
                const SizedBox(height: NoboSpace.sm),
                Row(
                  children: <Widget>[
                    Expanded(
                      child: NoboButton(
                        label: 'Change',
                        onPressed: _locked ? null : _pickLogo,
                        variant: NoboButtonVariant.tonal,
                        size: NoboButtonSize.small,
                        icon: Icons.upload_rounded,
                        expand: true,
                      ),
                    ),
                    const SizedBox(width: NoboSpace.sm),
                    Expanded(
                      child: NoboButton(
                        label: 'Remove',
                        onPressed: _locked
                            ? null
                            : () => setState(() => _logoUrl = null),
                        variant: NoboButtonVariant.outline,
                        size: NoboButtonSize.small,
                        icon: Icons.delete_outline_rounded,
                        expand: true,
                      ),
                    ),
                  ],
                ),
              ],
            )
          else
            NoboCard(
              color: c.surfaceSunken,
              border: false,
              padding: const EdgeInsets.all(NoboSpace.md),
              onTap: _locked ? null : _pickLogo,
              child: Column(
                children: <Widget>[
                  Container(
                    width: 34,
                    height: 34,
                    decoration: BoxDecoration(
                      color: c.primaryWash,
                      borderRadius: BorderRadius.circular(NoboRadius.md),
                    ),
                    child: Icon(
                      Icons.storefront_outlined,
                      size: 17,
                      color: c.primary,
                    ),
                  ),
                  const SizedBox(height: NoboSpace.sm),
                  Text(
                    _locked ? 'No logo on file' : 'Upload brand logo',
                    style: NoboType.label.copyWith(color: c.ink),
                  ),
                  const SizedBox(height: 2),
                  Text(
                    'Transparent PNG or JPG',
                    style: NoboType.caption.copyWith(color: c.inkTertiary),
                  ),
                ],
              ),
            ),
        ],
      ),
    );
  }

  Future<void> _pickCountry() async {
    final String? chosen = await showNoboSheet<String>(
      context: context,
      builder: (BuildContext ctx) {
        final NoboColors c = ctx.nobo;
        return SafeArea(
          top: false,
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              NoboSheetHeader(
                title: 'Country',
                subtitle: 'Decides which festivals the AI writes for',
                onClose: () => Navigator.of(ctx).pop(),
              ),
              for (final ({String value, String label, String dial}) entry
                  in _setupCountries)
                InkWell(
                  onTap: () => Navigator.of(ctx).pop(entry.value),
                  child: Padding(
                    padding: const EdgeInsets.symmetric(
                      horizontal: NoboSpace.gutter,
                      vertical: NoboSpace.md,
                    ),
                    child: Row(
                      children: <Widget>[
                        Expanded(
                          child: Text(
                            entry.label,
                            style: NoboType.body.copyWith(
                              color: entry.value == _country
                                  ? c.primary
                                  : c.ink,
                              fontWeight: entry.value == _country
                                  ? FontWeight.w600
                                  : FontWeight.w400,
                            ),
                          ),
                        ),
                        if (entry.value == _country)
                          Icon(Icons.check_rounded, size: 17, color: c.primary),
                      ],
                    ),
                  ),
                ),
              const SizedBox(height: NoboSpace.base),
            ],
          ),
        );
      },
    );
    if (chosen != null && mounted) setState(() => _country = chosen);
  }

  // --- Step 2: channels ----------------------------------------------------

  List<Widget> _channelsStep(NoboColors c) {
    return <Widget>[
      _stepHeading(
        c,
        eyebrow: 'Step 2 · Distribution',
        title: 'Connect your marketing channels',
        body:
            'Link Meta for one-click ad deployment and WhatsApp for round-the-'
            'clock lead replies.',
      ),
      const SizedBox(height: NoboSpace.base),
      _channelCard(
        c,
        icon: Icons.facebook_rounded,
        iconColor: const Color(0xFF1877F2),
        title: 'Meta ads & pages',
        body:
            'Instant ad launch, AI creatives synced to your Instagram feed, and '
            'Facebook lead form data landing straight in the CRM.',
        bullets: const <String>[
          'One-click ad launch from AI templates',
          'Real-time Meta lead form sync to the CRM',
          'Instagram feed and reels scheduling',
        ],
        connected: _metaConnected,
        connectedLabel: 'Meta account active',
        actionLabel: _metaConnected ? 'Reconnect' : 'Connect Meta account',
        actionIcon: Icons.facebook_rounded,
        onAction: () => _openDashboard(
          context,
          '/api/facebook/connect',
        ),
        note:
            'Meta only allows a login from a browser window, so this opens the '
            'authorisation page. Come back here and the status updates.',
      ),
      const SizedBox(height: NoboSpace.md),
      _channelCard(
        c,
        icon: Icons.chat_bubble_outline_rounded,
        iconColor: NoboBrand.whatsapp,
        title: 'WhatsApp business automation',
        body:
            'Reply to ad leads instantly, run drip sequences and answer '
            'questions all day with the AI.',
        bullets: const <String>[
          'Two-minute greeting on every new lead',
          'Automated brochure and catalogue delivery',
          'AI conversation synced to the CRM',
        ],
        connected: _whatsappConnected,
        connectedLabel: 'WhatsApp active',
        actionLabel: 'Connect official WhatsApp Cloud API',
        actionIcon: Icons.chat_bubble_outline_rounded,
        onAction: () => _openDashboard(context, '/dashboard/onboarding'),
        note:
            'Embedded Signup is a Meta JavaScript flow that only runs on the '
            'dashboard page, so it opens in the browser.',
        extra: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            const _FieldLabel(text: 'Direct lead alert number'),
            Row(
              children: <Widget>[
                Expanded(
                  child: NoboTextField(
                    controller: _whatsapp,
                    hint: '+91 98765 43210',
                    keyboardType: TextInputType.phone,
                    enabled: !_locked,
                  ),
                ),
                const SizedBox(width: NoboSpace.sm),
                NoboButton(
                  label: 'Save',
                  onPressed: _locked ? null : _saveWhatsAppNumber,
                  size: NoboButtonSize.small,
                  variant: NoboButtonVariant.outline,
                ),
              ],
            ),
          ],
        ),
      ),
      const SizedBox(height: NoboSpace.md),
      const _NoteStrip(
        text:
            'Neither connection is required to finish setup. Leads from Meta '
            'forms and WhatsApp simply will not arrive until they are made.',
        icon: Icons.shield_outlined,
      ),
    ];
  }

  Widget _channelCard(
    NoboColors c, {
    required IconData icon,
    required Color iconColor,
    required String title,
    required String body,
    required List<String> bullets,
    required bool connected,
    required String connectedLabel,
    required String actionLabel,
    required IconData actionIcon,
    required VoidCallback onAction,
    required String note,
    Widget? extra,
  }) {
    return NoboCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Container(
                width: 34,
                height: 34,
                decoration: BoxDecoration(
                  color: iconColor.withValues(alpha: 0.12),
                  borderRadius: BorderRadius.circular(NoboRadius.md),
                ),
                child: Icon(icon, size: 18, color: iconColor),
              ),
              const SizedBox(width: NoboSpace.sm),
              Expanded(
                child: Text(
                  title,
                  style: NoboType.subtitle.copyWith(color: c.ink),
                  maxLines: 2,
                ),
              ),
              NoboPill(
                label: connected ? connectedLabel : 'Not connected',
                tone: connected ? NoboPillTone.positive : NoboPillTone.neutral,
                dense: true,
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.sm),
          Text(
            body,
            style: NoboType.caption.copyWith(color: c.inkSecondary, height: 1.45),
          ),
          const SizedBox(height: NoboSpace.sm),
          for (final String bullet in bullets)
            Padding(
              padding: const EdgeInsets.only(bottom: 3),
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Icon(Icons.check_rounded, size: 13, color: c.positive),
                  const SizedBox(width: 6),
                  Expanded(
                    child: Text(
                      bullet,
                      style: NoboType.caption.copyWith(color: c.inkSecondary),
                    ),
                  ),
                ],
              ),
            ),
          if (extra != null) ...<Widget>[
            const SizedBox(height: NoboSpace.md),
            extra,
          ],
          const SizedBox(height: NoboSpace.md),
          NoboButton(
            label: actionLabel,
            onPressed: _locked ? null : onAction,
            icon: actionIcon,
            variant: connected
                ? NoboButtonVariant.outline
                : NoboButtonVariant.primary,
            expand: true,
          ),
          const SizedBox(height: NoboSpace.sm),
          Text(
            note,
            style: NoboType.caption.copyWith(
              color: c.inkTertiary,
              fontSize: 10.5,
              height: 1.4,
            ),
          ),
        ],
      ),
    );
  }

  // --- Step 3: how creatives get their look --------------------------------

  List<Widget> _lookStep(NoboColors c) {
    return <Widget>[
      _stepHeading(
        c,
        eyebrow: 'Step 3 · Your brand',
        title: 'How your creatives get their look',
        body:
            'Two things decide it: the reference designs you upload, and the '
            'brand kit you set. Nothing else.',
      ),
      const SizedBox(height: NoboSpace.base),
      NoboCard(
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Row(
              children: <Widget>[
                Icon(Icons.layers_outlined, size: 15, color: c.primary),
                const SizedBox(width: 6),
                Expanded(
                  child: Text(
                    'Creatives are built from your own designs',
                    style: NoboType.subtitle.copyWith(color: c.ink),
                  ),
                ),
              ],
            ),
            const SizedBox(height: NoboSpace.sm),
            Text(
              'There is no style bank to pick from. Every creative is made from '
              'the reference designs you upload, your brand kit and the product '
              'data already in your account — never borrowed from another '
              'business.',
              style: NoboType.caption.copyWith(
                color: c.inkSecondary,
                height: 1.45,
              ),
            ),
            const SizedBox(height: NoboSpace.md),
            for (final String line in const <String>[
              'Upload the designs you like in the Reference Library — they rotate automatically.',
              'Set colours and standing rules in the Brand Kit, and every creative follows them.',
              'With neither on file, the AI writes its own layout from your business data.',
            ])
              Padding(
                padding: const EdgeInsets.only(bottom: 4),
                child: Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Icon(Icons.check_rounded, size: 13, color: c.positive),
                    const SizedBox(width: 6),
                    Expanded(
                      child: Text(
                        line,
                        style: NoboType.caption.copyWith(
                          color: c.inkSecondary,
                          height: 1.4,
                        ),
                      ),
                    ),
                  ],
                ),
              ),
            const SizedBox(height: NoboSpace.sm),
            Row(
              children: <Widget>[
                Expanded(
                  child: NoboButton(
                    label: 'Reference library',
                    onPressed: () => context.push(Routes.referenceLibrary),
                    variant: NoboButtonVariant.tonal,
                    size: NoboButtonSize.small,
                    icon: Icons.collections_bookmark_outlined,
                    expand: true,
                  ),
                ),
                const SizedBox(width: NoboSpace.sm),
                Expanded(
                  child: NoboButton(
                    label: 'Brand kit',
                    onPressed: () => context.push(Routes.brandKit),
                    variant: NoboButtonVariant.outline,
                    size: NoboButtonSize.small,
                    icon: Icons.palette_outlined,
                    expand: true,
                  ),
                ),
              ],
            ),
          ],
        ),
      ),
      const SizedBox(height: NoboSpace.md),
      const _NoteStrip(
        title: 'Why this step has nothing to tick',
        text:
            'The built-in design gallery was removed from the web dashboard: '
            'those designs belong to one account and are never reused. What is '
            'left is the truth — your own references and your own brand.',
        icon: Icons.info_outline_rounded,
        tone: _NoteTone.warn,
      ),
    ];
  }

  // --- Step 4: the plan ----------------------------------------------------

  List<Widget> _planStep(NoboColors c) {
    final bool hasPlan =
        _plan.isNotEmpty && _plan != 'trial' && _plan != 'none';
    return <Widget>[
      _stepHeading(
        c,
        eyebrow: 'Step 4 · Activate plan',
        title: 'Activate your growth workspace',
        body:
            'The plan unlocks AI creative generation, WhatsApp chatbot flows and '
            'Meta ads management. In the browser this step comes first and '
            'cannot be skipped — it is shown last here because the app cannot '
            'take the payment itself.',
      ),
      const SizedBox(height: NoboSpace.base),
      if (hasPlan)
        Padding(
          padding: const EdgeInsets.only(bottom: NoboSpace.md),
          child: _NoteStrip(
            title: 'Your plan is active',
            text: 'Current subscription: $_plan.',
            icon: Icons.verified_rounded,
            tone: _NoteTone.good,
          ),
        ),
      // The trial card, styled like the web app's dark offer panel.
      Container(
        padding: const EdgeInsets.all(NoboSpace.base),
        decoration: const BoxDecoration(
          gradient: NoboGradients.navy,
          borderRadius: NoboRadius.rXl,
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Wrap(
              spacing: 6,
              runSpacing: 6,
              children: <Widget>[
                const NoboPill(
                  label: 'Special 7-day trial',
                  tone: NoboPillTone.credit,
                  dense: true,
                  icon: Icons.workspace_premium_outlined,
                ),
                NoboPill(
                  label: _trialClaimed ? 'Already claimed' : 'Once per user',
                  tone: _trialClaimed
                      ? NoboPillTone.danger
                      : NoboPillTone.neutral,
                  dense: true,
                ),
              ],
            ),
            const SizedBox(height: NoboSpace.sm),
            Text(
              '7 days all-access growth trial',
              style: NoboType.headline.copyWith(color: c.onNavy),
            ),
            const SizedBox(height: 4),
            Text(
              '7 full days with 1,000 platform credits, AI videos, creatives and '
              'the WhatsApp chatbot.',
              style: NoboType.caption.copyWith(
                color: c.onNavy.withValues(alpha: 0.72),
                height: 1.45,
              ),
            ),
            const SizedBox(height: NoboSpace.md),
            // A Wrap rather than a Row: at large Dynamic Type the price and the
            // GST line together are wider than a narrow phone.
            Wrap(
              spacing: 6,
              crossAxisAlignment: WrapCrossAlignment.end,
              children: <Widget>[
                Text(
                  '₹999',
                  style: NoboType.numeric(
                    NoboType.title,
                  ).copyWith(color: c.onNavy),
                ),
                Padding(
                  padding: const EdgeInsets.only(bottom: 3),
                  child: Text(
                    '+18% GST · ₹1,179 total',
                    style: NoboType.caption.copyWith(
                      color: c.onNavy.withValues(alpha: 0.6),
                    ),
                  ),
                ),
              ],
            ),
            const SizedBox(height: NoboSpace.md),
            NoboButton(
              label: _trialClaimed ? 'Trial already used' : 'Claim in browser',
              onPressed: _trialClaimed
                  ? null
                  : () => _openDashboard(context, '/dashboard/onboarding'),
              variant: NoboButtonVariant.tonal,
              icon: Icons.open_in_new_rounded,
              expand: true,
            ),
          ],
        ),
      ),
      const SizedBox(height: NoboSpace.md),
      NoboCard(
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Text(
              'MONTHLY STARTER',
              style: NoboType.micro.copyWith(color: c.inkTertiary),
            ),
            const SizedBox(height: 2),
            Text('1 Month', style: NoboType.headline.copyWith(color: c.ink)),
            const SizedBox(height: 6),
            const SizedBox(height: 6),
            Wrap(
              spacing: 6,
              crossAxisAlignment: WrapCrossAlignment.end,
              children: <Widget>[
                Text(
                  '₹9,999',
                  style: NoboType.numeric(
                    NoboType.title,
                  ).copyWith(color: c.ink),
                ),
                Padding(
                  padding: const EdgeInsets.only(bottom: 3),
                  child: Text(
                    '+18% GST',
                    style: NoboType.caption.copyWith(color: c.inkTertiary),
                  ),
                ),
              ],
            ),
            const SizedBox(height: 2),
            Text(
              'Renews monthly until cancelled · cancel any time from Billing',
              style: NoboType.caption.copyWith(
                color: c.inkTertiary,
                fontSize: 10.5,
                height: 1.4,
              ),
            ),
            const SizedBox(height: NoboSpace.md),
            for (final String line in const <String>[
              '50 AI ad creatives',
              '10 cinematic AI videos',
              'WhatsApp AI chatbot and API',
              'Meta ads automation',
              'CRM and lead manager',
            ])
              Padding(
                padding: const EdgeInsets.only(bottom: 3),
                child: Row(
                  children: <Widget>[
                    Icon(Icons.check_rounded, size: 13, color: c.positive),
                    const SizedBox(width: 6),
                    Expanded(
                      child: Text(
                        line,
                        style: NoboType.caption.copyWith(
                          color: c.inkSecondary,
                        ),
                      ),
                    ),
                  ],
                ),
              ),
            const SizedBox(height: NoboSpace.md),
            NoboButton(
              label: 'Choose 1 month in browser',
              onPressed: () =>
                  _openDashboard(context, '/dashboard/onboarding'),
              variant: NoboButtonVariant.primary,
              icon: Icons.open_in_new_rounded,
              expand: true,
            ),
          ],
        ),
      ),
      const SizedBox(height: NoboSpace.md),
      const _NoteStrip(
        title: 'Why the buttons open a browser',
        text:
            'Razorpay Checkout is a browser script, and a native app may not '
            'collect card or UPI details this way. Payment stays on the '
            'dashboard; everything else on this screen works here.',
        icon: Icons.shield_outlined,
        tone: _NoteTone.warn,
      ),
    ];
  }

  // --- Footer --------------------------------------------------------------

  Widget _footer(NoboColors c) {
    final int index = _setupSteps.indexWhere(
      (({_SetupStep step, String label, IconData icon}) s) => s.step == _step,
    );
    final bool hasBack = index > 0;
    final bool last = index == _setupSteps.length - 1;

    return Column(
      children: <Widget>[
        Row(
          children: <Widget>[
            if (hasBack) ...<Widget>[
              Expanded(
                child: NoboButton(
                  label: 'Back',
                  onPressed: () => _goTo(_setupSteps[index - 1].step),
                  variant: NoboButtonVariant.outline,
                  icon: Icons.arrow_back_rounded,
                  expand: true,
                ),
              ),
              const SizedBox(width: NoboSpace.sm),
            ],
            Expanded(
              flex: hasBack ? 1 : 2,
              child: NoboButton(
                label: last
                    ? 'Save brand profile'
                    : 'Next: ${_setupSteps[index + 1].label}',
                onPressed: _saving
                    ? null
                    : () {
                        if (last) {
                          unawaited(_saveProfile(thenPlan: false));
                          return;
                        }
                        if (_step == _SetupStep.look) {
                          unawaited(_saveProfile(thenPlan: true));
                          return;
                        }
                        _goTo(_setupSteps[index + 1].step);
                      },
                loading: _saving,
                trailingIcon: last ? null : Icons.arrow_forward_rounded,
                expand: true,
              ),
            ),
          ],
        ),
        if (!last)
          Padding(
            padding: const EdgeInsets.only(top: NoboSpace.xs),
            child: NoboButton(
              label: 'Skip this step',
              onPressed: _locked
                  ? null
                  : () => _goTo(_setupSteps[index + 1].step),
              variant: NoboButtonVariant.ghost,
              size: NoboButtonSize.small,
            ),
          ),
      ],
    );
  }
}

// ---------------------------------------------------------------------------
// AI QUALIFICATION (question flows)
// ---------------------------------------------------------------------------

/// One question in a flow. `id` only exists so a text field keeps its focus and
/// cursor when a neighbouring question is added or removed.
class _FlowQuestion {
  _FlowQuestion({
    required this.id,
    required this.text,
    required this.options,
    required this.isText,
  });

  final int id;
  String text;
  List<String> options;
  bool isText;

  Map<String, dynamic> toJson() => <String, dynamic>{
    'question': text,
    'options': isText ? <String>[] : options,
    'type': isText ? 'text' : 'choice',
  };
}

/// What happens on WhatsApp after the last answer. Stored inside the flow's
/// `questions` array as a marker object, exactly as the web app does it.
class _FlowCompletion {
  _FlowCompletion({
    this.action = 'catalog',
    this.title = '',
    this.message = '',
    this.buttonText = '',
    this.url = '',
  });

  String action;
  String title;
  String message;
  String buttonText;
  String url;

  Map<String, dynamic> toJson() => <String, dynamic>{
    '_type': 'flow_completion',
    'action': action,
    'title': title,
    'message': message,
    'button_text': buttonText,
    'url': url,
  };
}

class _Flow {
  _Flow({
    this.dbId,
    required this.name,
    this.campaignId,
    this.active = true,
    required this.questions,
    required this.completion,
  });

  String? dbId;
  String name;
  String? campaignId;
  bool active;
  List<_FlowQuestion> questions;
  _FlowCompletion completion;

  bool get isDefault =>
      (campaignId ?? '').trim().isEmpty || campaignId == 'null';
}

/// The neutral questionnaire the web app falls back to. It used to be a
/// property questionnaire, which asked a film academy about plots of land — so
/// these three questions are the ones any business can legitimately ask.
const List<({String question, List<String> options})> _defaultQuestions =
    <({String question, List<String> options})>[
      (
        question: 'What specific service or requirement are you looking for?',
        options: <String>[
          'Standard Consultation',
          'Enterprise Solution',
          'Custom Inquiries',
        ],
      ),
      (
        question: 'What is your expected timeline for getting started?',
        options: <String>[
          'Immediately (< 1 Month)',
          'Within 1 - 3 Months',
          'Currently Exploring',
        ],
      ),
      (
        question: 'What is your estimated budget or investment scale?',
        options: <String>[
          'Flexible / Discuss on Call',
          'Standard Scale',
          'High Growth Scale',
        ],
      ),
    ];

/// One starter questionnaire — the four presets the web page offers.
class _QualifyingPreset {
  const _QualifyingPreset({
    required this.key,
    required this.label,
    required this.emoji,
    required this.name,
    required this.questions,
  });

  final String key;
  final String label;
  final String emoji;
  final String name;
  final List<({String question, List<String> options})> questions;
}

/// The four industry presets, verbatim.
const List<_QualifyingPreset> _qualifyingPresets = <_QualifyingPreset>[
      _QualifyingPreset(
        key: 'universal',
        label: 'Universal',
        emoji: '💼',
        name: 'General Business Qualification',
        questions: _defaultQuestions,
      ),
      _QualifyingPreset(
        key: 'real_estate',
        label: 'Real estate',
        emoji: '🏢',
        name: 'Property Buyer Qualification',
        questions: <({String question, List<String> options})>[
          (
            question: 'What type of property are you interested in?',
            options: <String>['Residential', 'Commercial', 'Plots / Land'],
          ),
          (
            question: 'What is your budget range?',
            options: <String>['Under ₹50 Lacs', '₹50L - ₹1.5 Cr', 'Above ₹1.5 Cr'],
          ),
          (
            question: 'What is your purchase timeline?',
            options: <String>['Immediate (<1 Mo)', '1 - 3 Months', 'Exploring'],
          ),
        ],
      ),
      _QualifyingPreset(
        key: 'healthcare',
        label: 'Healthcare',
        emoji: '🩺',
        name: 'Patient Consultation Qualification',
        questions: <({String question, List<String> options})>[
          (
            question: 'What type of consultation or care do you require?',
            options: <String>[
              'General Consultation',
              'Specialist Review',
              'Procedure / Therapy',
            ],
          ),
          (
            question: 'Have you visited our clinic before?',
            options: <String>['First Time Patient', 'Returning Patient'],
          ),
          (
            question: 'What is your preferred appointment schedule?',
            options: <String>[
              'Morning Slot',
              'Afternoon Slot',
              'Weekend Slot',
            ],
          ),
        ],
      ),
      _QualifyingPreset(
        key: 'automotive',
        label: 'Automotive',
        emoji: '🚗',
        name: 'Vehicle Buyer Qualification',
        questions: <({String question, List<String> options})>[
          (
            question: 'Which vehicle model or segment are you interested in?',
            options: <String>['Sedan', 'SUV / Luxury', 'Electric / Hybrid'],
          ),
          (
            question: 'Outright purchase or financing?',
            options: <String>[
              'Bank Finance / EMI',
              'Outright Purchase',
              'Corporate Lease',
            ],
          ),
          (
            question: 'Would you like to schedule a test drive?',
            options: <String>[
              'Showroom Test Drive',
              'Home Visit Test Drive',
              'Discuss Pricing First',
            ],
          ),
        ],
      ),
    ];

int _nextQuestionId = 0;

List<_FlowQuestion> _questionsFrom(
  List<({String question, List<String> options})> source,
) {
  return source
      .map(
        (({String question, List<String> options}) q) => _FlowQuestion(
          id: _nextQuestionId++,
          text: q.question,
          options: List<String>.of(q.options),
          isText: false,
        ),
      )
      .toList();
}

/// AI QUALIFICATION — the WhatsApp question flows that qualify inbound leads.
class QualifyingScreen extends ConsumerStatefulWidget {
  const QualifyingScreen({super.key});

  @override
  ConsumerState<QualifyingScreen> createState() => _QualifyingScreenState();
}

class _QualifyingScreenState extends ConsumerState<QualifyingScreen> {
  bool _loading = true;
  bool _saving = false;
  Object? _error;
  bool _canEdit = true;

  List<_Flow> _flows = <_Flow>[];
  int _activeIndex = 0;
  bool _enabled = true;

  bool _creatingFlow = false;
  final TextEditingController _newFlowName = TextEditingController();
  final TextEditingController _newQuestion = TextEditingController();

  WorkspaceRepository get _repo => ref.read(workspaceRepositoryProvider);

  _Flow get _active {
    if (_flows.isEmpty) {
      return _Flow(
        name: 'Default Qualification Flow',
        questions: _questionsFrom(_defaultQuestions),
        completion: _FlowCompletion(),
      );
    }
    final int index = _activeIndex.clamp(0, _flows.length - 1);
    return _flows[index];
  }

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  @override
  void dispose() {
    _newFlowName.dispose();
    _newQuestion.dispose();
    super.dispose();
  }

  Future<void> _load() async {
    final NoboProfile? me = ref.read(accountProvider).value;
    _canEdit = (me?.role ?? 'admin').toLowerCase() != 'agent';

    if (ref.read(demoModeProvider)) {
      if (!mounted) return;
      setState(() {
        _flows = <_Flow>[
          _Flow(
            name: 'Default Qualification Flow',
            questions: _questionsFrom(_defaultQuestions),
            completion: _FlowCompletion(),
          ),
        ];
        _loading = false;
      });
      return;
    }

    try {
      final QualifyingSettings settings = await _repo.qualifyingSettings();
      final List<Map<String, dynamic>> rows = await _repo.questionFlows();
      if (!mounted) return;

      final List<_Flow> flows = rows
          .map(_flowFromRow)
          .where((_Flow f) => f.name.trim().isNotEmpty)
          .toList(growable: true);

      if (flows.isEmpty) {
        flows.add(
          _Flow(
            name: 'Default Qualification Flow',
            questions: _questionsFrom(_defaultQuestions),
            completion: _FlowCompletion(),
          ),
        );
      }

      setState(() {
        _enabled = settings.enabled;
        _flows = flows;
        _activeIndex = 0;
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

  _Flow _flowFromRow(Map<String, dynamic> row) {
    final Object? raw = row['questions'];
    final List<_FlowQuestion> questions = <_FlowQuestion>[];
    _FlowCompletion completion = _FlowCompletion();

    if (raw is List) {
      for (final Object? entry in raw) {
        if (entry is Map) {
          final Map<String, dynamic> map = entry.map(
            (Object? k, Object? v) => MapEntry(k.toString(), v),
          );
          if (map['_type'] == 'flow_completion') {
            completion = _FlowCompletion(
              action: jStrOr(map['action'], 'catalog'),
              title: jStrOr(map['title']),
              message: jStrOr(map['message']),
              buttonText: jStrOr(map['button_text']),
              url: jStrOr(map['url']),
            );
            continue;
          }
          final String text = jStrOr(map['question']);
          if (text.trim().isEmpty) continue;
          final List<String> options = jListStrs(map['options']);
          questions.add(
            _FlowQuestion(
              id: _nextQuestionId++,
              text: text,
              options: options,
              isText: map['type'] == 'text' || options.isEmpty,
            ),
          );
          continue;
        }
        final String? plain = jStr(entry);
        if (plain != null && plain.trim().isNotEmpty) {
          questions.add(
            _FlowQuestion(
              id: _nextQuestionId++,
              text: plain,
              options: const <String>[],
              isText: true,
            ),
          );
        }
      }
    }

    final Object? rawCampaign = row['linked_campaign_id'];
    return _Flow(
      dbId: jStr(row['id']),
      name: jStrOr(row['name'], 'Qualification Flow'),
      campaignId: rawCampaign is String && rawCampaign.isNotEmpty
          ? rawCampaign
          : null,
      active: row['is_active'] == true,
      questions: questions.isEmpty
          ? _questionsFrom(_defaultQuestions)
          : questions,
      completion: completion,
    );
  }

  Future<void> _retry() async {
    setState(() {
      _loading = true;
      _error = null;
    });
    await _load();
  }

  // --- Mutations -----------------------------------------------------------

  void _addFlow() {
    final String name = _newFlowName.text.trim();
    if (name.isEmpty) return;
    setState(() {
      _flows.add(
        _Flow(
          name: name,
          active: false,
          questions: _questionsFrom(_defaultQuestions),
          completion: _FlowCompletion(),
        ),
      );
      _activeIndex = _flows.length - 1;
      _creatingFlow = false;
    });
    _newFlowName.clear();
    _snack(context, 'Created "$name". Save to store it.');
  }

  Future<void> _deleteFlow(int index) async {
    if (_flows.length <= 1) {
      _snack(context, 'You need at least one qualification flow.');
      return;
    }
    final _Flow flow = _flows[index];
    final bool ok = await showNoboConfirm(
      context: context,
      title: 'Delete this flow?',
      message:
          '"${flow.name}" and its ${flow.questions.length} questions are '
          'removed for good. Leads from its campaign fall back to the default '
          'flow.',
      confirmLabel: 'Delete flow',
      destructive: true,
    );
    if (!ok || !mounted) return;

    setState(() {
      _flows.removeAt(index);
      _activeIndex = (index - 1).clamp(0, _flows.length - 1);
    });

    final String? id = flow.dbId;
    if (id == null || ref.read(demoModeProvider)) return;
    try {
      await _repo.deleteQuestionFlow(id);
    } catch (e) {
      if (mounted) _snack(context, mapError(e).message);
    }
  }

  void _applyPreset(String key) {
    _QualifyingPreset? found;
    for (final _QualifyingPreset preset in _qualifyingPresets) {
      if (preset.key == key) found = preset;
    }
    if (found == null) return;
    final _QualifyingPreset preset = found;
    setState(() {
      _active.questions = _questionsFrom(preset.questions);
    });
    _snack(
      context,
      '${preset.label} questions loaded. Save to apply them.',
    );
  }

  void _addQuestion({required bool shortAnswer}) {
    final String text = _newQuestion.text.trim();
    if (text.isEmpty) return;
    setState(() {
      _active.questions.add(
        _FlowQuestion(
          id: _nextQuestionId++,
          text: text,
          options: shortAnswer
              ? <String>[]
              : <String>['Option 1', 'Option 2'],
          isText: shortAnswer,
        ),
      );
    });
    _newQuestion.clear();
  }

  Future<String?> _pickCampaign() {
    final _Flow flow = _active;
    return showNoboSheet<String>(
      context: context,
      builder: (BuildContext ctx) => _CampaignPickerSheet(
        linkedCampaignId: flow.isDefault ? null : flow.campaignId,
      ),
    );
  }

  Future<void> _setCampaign() async {
    final String? chosen = await _pickCampaign();
    if (chosen == null || !mounted) return;
    setState(() {
      _active.campaignId = chosen.isEmpty ? null : chosen;
    });
  }

  Future<void> _saveAll() async {
    if (!mounted) return;
    setState(() => _saving = true);

    if (ref.read(demoModeProvider)) {
      setState(() => _saving = false);
      _snack(context, 'Demo build — nothing was sent to a backend.');
      return;
    }

    try {
      // 1. The global switch and the default flow, on the profile row.
      await _repo.saveQualifyingSettings(
        enabled: _enabled,
        questions: _active.questions
            .map((_FlowQuestion q) => q.toJson())
            .toList(growable: false),
      );

      // 2. Every flow, each with its completion marker appended.
      for (final _Flow flow in _flows) {
        final List<Map<String, dynamic>> payload = <Map<String, dynamic>>[
          ...flow.questions.map((_FlowQuestion q) => q.toJson()),
          flow.completion.toJson(),
        ];
        if (flow.dbId != null) {
          await _repo.updateQuestionFlow(
            id: flow.dbId!,
            name: flow.name,
            linkedCampaignId: flow.isDefault ? null : flow.campaignId,
            isActive: flow.active,
            questions: payload,
          );
        } else {
          final String? id = await _repo.insertQuestionFlow(
            name: flow.name,
            linkedCampaignId: flow.isDefault ? null : flow.campaignId,
            isActive: flow.active,
            questions: payload,
          );
          flow.dbId = id;
        }
      }

      if (!mounted) return;
      _snack(context, 'Qualification flows and questions saved.');
    } on NoboFailure catch (e) {
      _snack(context, e.message);
    } catch (_) {
      _snack(context, 'The flows could not be saved. Please try again.');
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  // --- Build ---------------------------------------------------------------

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;

    return _NoboSubPage(
      title: 'AI Qualification',
      actions: <Widget>[
        if (!_loading && _error == null)
          Padding(
            padding: const EdgeInsets.only(right: NoboSpace.md),
            child: Center(
              child: NoboPill(
                label: _enabled ? 'On' : 'Off',
                tone: _enabled ? NoboPillTone.positive : NoboPillTone.neutral,
                dense: true,
              ),
            ),
          ),
      ],
      child: _loading
          ? const NoboLoading(label: 'Reading your question flows…')
          : _error != null
          ? NoboErrorState(error: _error!, onRetry: _retry)
          : ListView(
              padding: const EdgeInsets.fromLTRB(
                NoboSpace.gutter,
                NoboSpace.md,
                NoboSpace.gutter,
                NoboSpace.giant,
              ),
              children: <Widget>[
                Text(
                  'Campaign qualification flows & questions',
                  style: NoboType.title.copyWith(color: c.ink),
                ),
                const SizedBox(height: 3),
                Text(
                  'Link a question flow to an ad campaign, or keep one as the '
                  'fallback for every other lead.',
                  style: NoboType.caption.copyWith(
                    color: c.inkSecondary,
                    height: 1.45,
                  ),
                ),
                const SizedBox(height: NoboSpace.base),
                _howItWorksCard(c),
                const SizedBox(height: NoboSpace.md),
                _flowsCard(c),
                const SizedBox(height: NoboSpace.md),
                _flowSettingsCard(c),
                const SizedBox(height: NoboSpace.md),
                _questionsCard(c),
                const SizedBox(height: NoboSpace.md),
                _completionCard(c),
                const SizedBox(height: NoboSpace.lg),
                NoboButton(
                  label: 'Save all flows & questions',
                  onPressed: _saving || !_canEdit ? null : _saveAll,
                  loading: _saving,
                  icon: Icons.save_outlined,
                  expand: true,
                  size: NoboButtonSize.large,
                ),
                if (!_canEdit) ...<Widget>[
                  const SizedBox(height: NoboSpace.sm),
                  Text(
                    'A field agent can read these flows but not change them.',
                    textAlign: TextAlign.center,
                    style: NoboType.caption.copyWith(color: c.inkTertiary),
                  ),
                ],
              ],
            ),
    );
  }

  Widget _howItWorksCard(NoboColors c) {
    return Container(
      padding: const EdgeInsets.all(NoboSpace.md),
      decoration: BoxDecoration(
        color: c.primaryWash,
        borderRadius: NoboRadius.rMd,
        border: Border.all(color: c.primary.withValues(alpha: 0.2)),
      ),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Icon(Icons.help_outline_rounded, size: 16, color: c.primary),
          const SizedBox(width: NoboSpace.sm),
          Expanded(
            child: RichText(
              text: TextSpan(
                style: NoboType.caption.copyWith(
                  color: c.inkSecondary,
                  height: 1.45,
                ),
                children: <TextSpan>[
                  TextSpan(
                    text: 'How default & campaign flows work: ',
                    style: NoboType.caption.copyWith(
                      color: c.ink,
                      fontWeight: FontWeight.w600,
                      height: 1.45,
                    ),
                  ),
                  const TextSpan(
                    text:
                        'a flow left on “None” runs for every general, direct '
                        'and unlinked lead. When a lead arrives from a campaign '
                        'linked below, that campaign’s own questions run instead.',
                  ),
                ],
              ),
            ),
          ),
        ],
      ),
    );
  }

  Widget _flowsCard(NoboColors c) {
    return NoboCard(
      padding: EdgeInsets.zero,
      child: Column(
        children: <Widget>[
          Padding(
            padding: const EdgeInsets.fromLTRB(
              NoboSpace.md,
              NoboSpace.md,
              NoboSpace.sm,
              NoboSpace.sm,
            ),
            child: Row(
              children: <Widget>[
                Icon(Icons.layers_outlined, size: 15, color: c.accent),
                const SizedBox(width: 6),
                Expanded(
                  child: Text(
                    'QUALIFICATION FLOWS',
                    style: NoboType.micro.copyWith(color: c.inkSecondary),
                  ),
                ),
                if (_canEdit)
                  NoboButton(
                    label: 'New flow',
                    onPressed: () =>
                        setState(() => _creatingFlow = !_creatingFlow),
                    variant: NoboButtonVariant.ghost,
                    size: NoboButtonSize.small,
                    icon: Icons.add_rounded,
                  ),
              ],
            ),
          ),
          if (_creatingFlow)
            Padding(
              padding: const EdgeInsets.fromLTRB(
                NoboSpace.md,
                0,
                NoboSpace.md,
                NoboSpace.md,
              ),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  const _FieldLabel(text: 'Flow name'),
                  NoboTextField(
                    controller: _newFlowName,
                    hint: 'e.g. ₹1 Cr Luxury Villa Ad',
                    autofocus: true,
                    onSubmitted: (String _) => _addFlow(),
                  ),
                  const SizedBox(height: NoboSpace.sm),
                  Row(
                    children: <Widget>[
                      Expanded(
                        child: NoboButton(
                          label: 'Save flow',
                          onPressed: _addFlow,
                          size: NoboButtonSize.small,
                          expand: true,
                        ),
                      ),
                      const SizedBox(width: NoboSpace.sm),
                      Expanded(
                        child: NoboButton(
                          label: 'Cancel',
                          onPressed: () =>
                              setState(() => _creatingFlow = false),
                          variant: NoboButtonVariant.outline,
                          size: NoboButtonSize.small,
                          expand: true,
                        ),
                      ),
                    ],
                  ),
                ],
              ),
            ),
          for (int i = 0; i < _flows.length; i++)
            _flowRow(c, i),
          const SizedBox(height: NoboSpace.sm),
        ],
      ),
    );
  }

  /// The flow's headline link label. A campaign id is only shown when the
  /// campaign itself is not on file, exactly as the web page degrades.
  String _campaignLabel(_Flow flow) {
    if (flow.isDefault) return '🌟 None (default fallback flow)';
    final String id = flow.campaignId ?? '';
    final List<NoboCampaign> camps =
        ref.watch(campaignsProvider).value ?? const <NoboCampaign>[];
    for (final NoboCampaign camp in camps) {
      if (camp.id == id || camp.metaCampaignId == id) return '🔗 ${camp.name}';
    }
    return '🔗 Campaign $id';
  }

  Widget _flowRow(NoboColors c, int index) {
    final _Flow flow = _flows[index];
    final bool selected = index == _activeIndex.clamp(0, _flows.length - 1);
    final String label = _campaignLabel(flow);

    return Container(
      margin: const EdgeInsets.fromLTRB(
        NoboSpace.md,
        0,
        NoboSpace.md,
        NoboSpace.sm,
      ),
      decoration: BoxDecoration(
        color: selected ? c.primaryWash : c.surfaceSunken,
        borderRadius: NoboRadius.rMd,
        border: Border.all(
          color: selected ? c.primary.withValues(alpha: 0.35) : c.border,
        ),
      ),
      child: InkWell(
        onTap: () => setState(() => _activeIndex = index),
        borderRadius: NoboRadius.rMd,
        child: Padding(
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
                      flow.name,
                      style: NoboType.body.copyWith(
                        color: selected ? c.primary : c.ink,
                        fontWeight: FontWeight.w600,
                      ),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                    Text(
                      label,
                      style: NoboType.caption.copyWith(
                        color: c.inkTertiary,
                        fontSize: 10.5,
                      ),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                  ],
                ),
              ),
              if (selected)
                Icon(Icons.check_circle_rounded, size: 16, color: c.primary),
              if (_flows.length > 1 && _canEdit)
                IconButton(
                  onPressed: () => unawaited(_deleteFlow(index)),
                  icon: Icon(
                    Icons.delete_outline_rounded,
                    size: 17,
                    color: c.inkTertiary,
                  ),
                  tooltip: 'Delete flow',
                  visualDensity: VisualDensity.compact,
                ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _flowSettingsCard(NoboColors c) {
    final _Flow flow = _active;
    return NoboCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Icon(Icons.link_rounded, size: 15, color: c.accent),
              const SizedBox(width: 6),
              Text(
                'FLOW CAMPAIGN LINK',
                style: NoboType.micro.copyWith(color: c.inkSecondary),
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.md),
          const _FieldLabel(text: 'Flow name'),
          _NameField(
            // Keyed on the flow's position, not its name: the field's own edits
            // change the name, and a name-derived key would rebuild the field
            // and send the cursor back to the start on every keystroke.
            key: ValueKey<String>('flow-name-$_activeIndex'),
            initial: flow.name,
            enabled: _canEdit,
            onChanged: (String value) => setState(() => flow.name = value),
          ),
          const SizedBox(height: NoboSpace.md),
          const _FieldLabel(text: 'Link to Meta campaign'),
          _PickerRow(
            value: _campaignLabel(flow),
            enabled: _canEdit,
            onTap: () => unawaited(_setCampaign()),
          ),
          const SizedBox(height: 4),
          Text(
            flow.isDefault
                ? '🌟 This flow runs for every unlinked campaign and organic lead.'
                : 'Leads from this campaign are asked these questions instead.',
            style: NoboType.caption.copyWith(
              color: c.inkTertiary,
              fontSize: 10.5,
              height: 1.4,
            ),
          ),
          const SizedBox(height: NoboSpace.md),
          Container(
            padding: const EdgeInsets.symmetric(
              horizontal: NoboSpace.md,
              vertical: NoboSpace.xs,
            ),
            decoration: BoxDecoration(
              color: c.surfaceSunken,
              borderRadius: NoboRadius.rMd,
              border: Border.all(color: c.border),
            ),
            child: Row(
              children: <Widget>[
                Expanded(
                  child: Text(
                    'Enable AI qualification',
                    style: NoboType.bodyStrong.copyWith(color: c.ink),
                  ),
                ),
                Switch.adaptive(
                  value: _enabled,
                  onChanged: _canEdit
                      ? (bool value) => setState(() => _enabled = value)
                      : null,
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }

  Widget _questionsCard(NoboColors c) {
    final _Flow flow = _active;
    return NoboCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Icon(Icons.checklist_rounded, size: 16, color: c.accent),
              const SizedBox(width: 6),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Text(
                      flow.name,
                      style: NoboType.subtitle.copyWith(color: c.ink),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                    Text(
                      flow.isDefault
                          ? 'Runs for all general & unlinked leads'
                          : 'Linked to campaign ${flow.campaignId}',
                      style: NoboType.micro.copyWith(
                        color: c.inkTertiary,
                        letterSpacing: 0.2,
                      ),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                  ],
                ),
              ),
              if (flow.isDefault)
                const NoboPill(
                  label: 'Default',
                  tone: NoboPillTone.caution,
                  dense: true,
                ),
            ],
          ),
          const SizedBox(height: NoboSpace.sm),
          if (_canEdit)
            Wrap(
              spacing: 6,
              runSpacing: 6,
              children: <Widget>[
                for (final _QualifyingPreset preset in _qualifyingPresets)
                  GestureDetector(
                    onTap: () => _applyPreset(preset.key),
                    child: Container(
                      padding: const EdgeInsets.symmetric(
                        horizontal: NoboSpace.sm,
                        vertical: 5,
                      ),
                      decoration: BoxDecoration(
                        color: c.surfaceSunken,
                        borderRadius: NoboRadius.rSm,
                        border: Border.all(color: c.border),
                      ),
                      child: Text(
                        '${preset.emoji} ${preset.label}',
                        style: NoboType.caption.copyWith(
                          color: c.inkSecondary,
                          fontWeight: FontWeight.w600,
                          fontSize: 11,
                        ),
                      ),
                    ),
                  ),
              ],
            ),
          const SizedBox(height: NoboSpace.md),
          if (flow.questions.isEmpty)
            Padding(
              padding: const EdgeInsets.symmetric(vertical: NoboSpace.lg),
              child: Center(
                child: Text(
                  'No questions yet. Add the first one below.',
                  style: NoboType.caption.copyWith(
                    color: c.inkTertiary,
                    fontStyle: FontStyle.italic,
                  ),
                ),
              ),
            )
          else
            for (int i = 0; i < flow.questions.length; i++)
              _QuestionCard(
                key: ValueKey<int>(flow.questions[i].id),
                index: i,
                question: flow.questions[i],
                enabled: _canEdit,
                onChanged: () => setState(() {}),
                onDelete: () => setState(() => flow.questions.removeAt(i)),
              ),
          const SizedBox(height: NoboSpace.md),
          if (_canEdit) ...<Widget>[
            const _FieldLabel(text: 'Add a question'),
            NoboTextField(
              controller: _newQuestion,
              hint: 'Type the question the lead is asked…',
              maxLines: 2,
            ),
            const SizedBox(height: NoboSpace.sm),
            Row(
              children: <Widget>[
                Expanded(
                  child: NoboButton(
                    label: 'Add choice',
                    onPressed: () => _addQuestion(shortAnswer: false),
                    size: NoboButtonSize.small,
                    icon: Icons.check_box_outlined,
                    expand: true,
                  ),
                ),
                const SizedBox(width: NoboSpace.sm),
                Expanded(
                  child: NoboButton(
                    label: 'Add text answer',
                    onPressed: () => _addQuestion(shortAnswer: true),
                    size: NoboButtonSize.small,
                    variant: NoboButtonVariant.tonal,
                    icon: Icons.short_text_rounded,
                    expand: true,
                  ),
                ),
              ],
            ),
          ],
        ],
      ),
    );
  }

  Widget _completionCard(NoboColors c) {
    final _FlowCompletion completion = _active.completion;
    return NoboCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Icon(Icons.auto_awesome_rounded, size: 15, color: c.positive),
              const SizedBox(width: 6),
              Expanded(
                child: Text(
                  'Post-qualification action',
                  style: NoboType.subtitle.copyWith(color: c.ink),
                ),
              ),
            ],
          ),
          const SizedBox(height: 2),
          Text(
            'What happens on WhatsApp once the last question is answered.',
            style: NoboType.caption.copyWith(color: c.inkSecondary, height: 1.4),
          ),
          const SizedBox(height: NoboSpace.md),
          for (final ({
            String action,
            String emoji,
            String label,
            String detail,
          })
          option in const <({String action, String emoji, String label, String detail})>[
            (
              action: 'custom_link',
              emoji: '🔗',
              label: 'External link / CTA',
              detail:
                  'Sends a button — webinar, booking link, payment page or a PDF.',
            ),
            (
              action: 'custom_message',
              emoji: '💬',
              label: 'Message only',
              detail: 'A closing message or callback notice, with no link.',
            ),
            (
              action: 'catalog',
              emoji: '🏢',
              label: 'Digital catalog',
              detail: 'Delivers the product catalogue with its action buttons.',
            ),
          ])
            Padding(
              padding: const EdgeInsets.only(bottom: NoboSpace.sm),
              child: GestureDetector(
                onTap: _canEdit
                    ? () => setState(() {
                        if (option.action == 'catalog') {
                          _active.completion = _FlowCompletion();
                          return;
                        }
                        completion.action = option.action;
                        if (option.action == 'custom_link') {
                          if (completion.title.isEmpty) {
                            completion.title = 'Exclusive Access';
                          }
                          if (completion.buttonText.isEmpty) {
                            completion.buttonText = 'Register Now 🚀';
                          }
                          if (completion.message.isEmpty) {
                            completion.message =
                                'Thank you {name}! 🎉 Based on your answers, '
                                'here is your link to proceed:';
                          }
                        } else if (completion.message.isEmpty) {
                          completion.message =
                              'Thank you {name}! 🎉 We have received your '
                              'answers. Our senior advisor will call you within '
                              '15 minutes.';
                        }
                      })
                    : null,
                behavior: HitTestBehavior.opaque,
                child: Container(
                  padding: const EdgeInsets.all(NoboSpace.sm + 2),
                  decoration: BoxDecoration(
                    color: completion.action == option.action
                        ? c.primaryWash
                        : c.surfaceSunken,
                    borderRadius: NoboRadius.rMd,
                    border: Border.all(
                      color: completion.action == option.action
                          ? c.primary.withValues(alpha: 0.4)
                          : c.border,
                    ),
                  ),
                  child: Row(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      Text(option.emoji, style: NoboType.body),
                      const SizedBox(width: NoboSpace.sm),
                      Expanded(
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: <Widget>[
                            Text(
                              option.label,
                              style: NoboType.label.copyWith(color: c.ink),
                            ),
                            Text(
                              option.detail,
                              style: NoboType.caption.copyWith(
                                color: c.inkSecondary,
                                fontSize: 10.5,
                                height: 1.4,
                              ),
                            ),
                          ],
                        ),
                      ),
                      if (completion.action == option.action)
                        Icon(
                          Icons.check_circle_rounded,
                          size: 15,
                          color: c.primary,
                        ),
                    ],
                  ),
                ),
              ),
            ),
          if (completion.action == 'custom_link') ...<Widget>[
            const SizedBox(height: NoboSpace.sm),
            const _FieldLabel(text: 'Card title'),
            _NameField(
              key: const ValueKey<String>('completion-title'),
              initial: completion.title,
              enabled: _canEdit,
              hint: 'e.g. 🎯 Live webinar access',
              onChanged: (String value) => setState(() => completion.title = value),
            ),
            const SizedBox(height: NoboSpace.md),
            const _FieldLabel(text: 'Button label', hint: '(20 characters)'),
            _NameField(
              key: const ValueKey<String>('completion-button'),
              initial: completion.buttonText,
              enabled: _canEdit,
              hint: 'e.g. Register now 🚀',
              onChanged: (String value) {
                final String capped = value.length > 20
                    ? value.substring(0, 20)
                    : value;
                setState(() => completion.buttonText = capped);
              },
            ),
            const SizedBox(height: NoboSpace.md),
            const _FieldLabel(text: 'Destination URL', required: true),
            _NameField(
              key: const ValueKey<String>('completion-url'),
              initial: completion.url,
              enabled: _canEdit,
              hint: 'https://calendly.com/…',
              keyboardType: TextInputType.url,
              onChanged: (String value) => setState(() => completion.url = value),
            ),
            const SizedBox(height: NoboSpace.md),
            const _FieldLabel(text: 'Message body', hint: '({name} inserts the lead)'),
            _NameField(
              key: const ValueKey<String>('completion-message'),
              initial: completion.message,
              enabled: _canEdit,
              maxLines: 3,
              onChanged: (String value) =>
                  setState(() => completion.message = value),
            ),
          ],
          if (completion.action == 'custom_message') ...<Widget>[
            const SizedBox(height: NoboSpace.sm),
            const _FieldLabel(
              text: 'Closing message',
              required: true,
              hint: '({name} inserts the lead)',
            ),
            _NameField(
              key: const ValueKey<String>('completion-closing'),
              initial: completion.message,
              enabled: _canEdit,
              maxLines: 4,
              onChanged: (String value) =>
                  setState(() => completion.message = value),
            ),
          ],
        ],
      ),
    );
  }
}

/// A text field that owns a controller seeded from a value it does not own.
class _NameField extends StatefulWidget {
  const _NameField({
    required this.initial,
    required this.onChanged,
    this.enabled = true,
    this.hint,
    this.maxLines = 1,
    this.keyboardType,
    super.key,
  });

  final String initial;
  final ValueChanged<String> onChanged;
  final bool enabled;
  final String? hint;
  final int maxLines;
  final TextInputType? keyboardType;

  @override
  State<_NameField> createState() => _NameFieldState();
}

class _NameFieldState extends State<_NameField> {
  late final TextEditingController _controller = TextEditingController(
    text: widget.initial,
  );

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return NoboTextField(
      controller: _controller,
      hint: widget.hint,
      enabled: widget.enabled,
      maxLines: widget.maxLines,
      keyboardType: widget.keyboardType,
      onChanged: widget.onChanged,
    );
  }
}

/// One editable question: its text, its answer format, and its choices.
class _QuestionCard extends StatefulWidget {
  const _QuestionCard({
    required this.index,
    required this.question,
    required this.onChanged,
    required this.onDelete,
    this.enabled = true,
    super.key,
  });

  final int index;
  final _FlowQuestion question;
  final VoidCallback onChanged;
  final VoidCallback onDelete;
  final bool enabled;

  @override
  State<_QuestionCard> createState() => _QuestionCardState();
}

class _QuestionCardState extends State<_QuestionCard> {
  late final TextEditingController _text = TextEditingController(
    text: widget.question.text,
  );
  final TextEditingController _option = TextEditingController();

  @override
  void dispose() {
    _text.dispose();
    _option.dispose();
    super.dispose();
  }

  void _setType(bool isText) {
    setState(() {
      widget.question.isText = isText;
      if (isText) {
        widget.question.options = <String>[];
      } else if (widget.question.options.isEmpty) {
        widget.question.options = <String>['Option 1', 'Option 2'];
      }
    });
    widget.onChanged();
  }

  void _addOption() {
    final String value = _option.text.trim();
    if (value.isEmpty) return;
    setState(() {
      if (!widget.question.options.contains(value)) {
        widget.question.options.add(value);
      }
      _option.clear();
    });
    widget.onChanged();
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final _FlowQuestion q = widget.question;

    return Container(
      margin: const EdgeInsets.only(bottom: NoboSpace.sm),
      padding: const EdgeInsets.all(NoboSpace.md),
      decoration: BoxDecoration(
        color: c.surfaceSunken,
        borderRadius: NoboRadius.rMd,
        border: Border.all(color: c.border),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Container(
                width: 20,
                height: 20,
                decoration: BoxDecoration(
                  color: c.primary,
                  borderRadius: NoboRadius.rPill,
                ),
                child: Center(
                  child: Text(
                    '${widget.index + 1}',
                    style: NoboType.micro.copyWith(
                      color: Colors.white,
                      fontSize: 10,
                      letterSpacing: 0,
                    ),
                  ),
                ),
              ),
              const SizedBox(width: NoboSpace.sm),
              Expanded(
                child: NoboTextField(
                  controller: _text,
                  hint: 'Question ${widget.index + 1}',
                  enabled: widget.enabled,
                  maxLines: 2,
                  onChanged: (String value) {
                    widget.question.text = value;
                    widget.onChanged();
                  },
                ),
              ),
              if (widget.enabled)
                IconButton(
                  onPressed: widget.onDelete,
                  icon: Icon(
                    Icons.delete_outline_rounded,
                    size: 17,
                    color: c.inkTertiary,
                  ),
                  tooltip: 'Delete question',
                  visualDensity: VisualDensity.compact,
                ),
            ],
          ),
          const SizedBox(height: NoboSpace.sm),
          Row(
            children: <Widget>[
              Expanded(
                child: NoboSegmented<bool>(
                  segments: const <({bool value, String label})>[
                    (value: false, label: 'Choices'),
                    (value: true, label: 'Text answer'),
                  ],
                  selected: q.isText,
                  onChanged: widget.enabled ? _setType : (bool _) {},
                ),
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.sm),
          if (q.isText)
            Text(
              'The lead receives this as a message and types a free answer, '
              'which is saved to their profile.',
              style: NoboType.caption.copyWith(
                color: c.inkTertiary,
                fontSize: 10.5,
                height: 1.4,
              ),
            )
          else ...<Widget>[
            Wrap(
              spacing: 6,
              runSpacing: 6,
              children: <Widget>[
                for (int i = 0; i < q.options.length; i++)
                  Container(
                    padding: const EdgeInsets.only(left: NoboSpace.sm, right: 2),
                    decoration: BoxDecoration(
                      color: c.surface,
                      borderRadius: NoboRadius.rSm,
                      border: Border.all(color: c.border),
                    ),
                    child: Row(
                      mainAxisSize: MainAxisSize.min,
                      children: <Widget>[
                        // An option can be a long sentence, and a Wrap only
                        // bounds its children to its own width — so without the
                        // Flexible the chip's Row overflows on the right instead
                        // of truncating.
                        Flexible(
                          child: Text(
                            q.options[i],
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: NoboType.caption.copyWith(
                              color: c.primary,
                              fontWeight: FontWeight.w600,
                              fontSize: 11,
                            ),
                          ),
                        ),
                        if (widget.enabled)
                          GestureDetector(
                            onTap: () {
                              setState(() => q.options.removeAt(i));
                              widget.onChanged();
                            },
                            child: Padding(
                              padding: const EdgeInsets.all(5),
                              child: Icon(
                                Icons.close_rounded,
                                size: 12,
                                color: c.inkTertiary,
                              ),
                            ),
                          )
                        else
                          const SizedBox(width: NoboSpace.sm),
                      ],
                    ),
                  ),
              ],
            ),
            if (widget.enabled) ...<Widget>[
              const SizedBox(height: NoboSpace.sm),
              Row(
                children: <Widget>[
                  Expanded(
                    child: NoboTextField(
                      controller: _option,
                      hint: 'Add a choice…',
                      onSubmitted: (String _) => _addOption(),
                    ),
                  ),
                  const SizedBox(width: NoboSpace.sm),
                  NoboButton(
                    label: 'Add',
                    onPressed: _addOption,
                    size: NoboButtonSize.small,
                    variant: NoboButtonVariant.tonal,
                    icon: Icons.add_rounded,
                  ),
                ],
              ),
            ],
          ],
        ],
      ),
    );
  }
}

/// Searchable campaign picker. Returns `''` for the default fallback flow, a
/// campaign id for a specific one, or `null` when dismissed.
class _CampaignPickerSheet extends ConsumerStatefulWidget {
  const _CampaignPickerSheet({this.linkedCampaignId});

  final String? linkedCampaignId;

  @override
  ConsumerState<_CampaignPickerSheet> createState() =>
      _CampaignPickerSheetState();
}

class _CampaignPickerSheetState extends ConsumerState<_CampaignPickerSheet> {
  final TextEditingController _search = TextEditingController();
  String _query = '';

  @override
  void dispose() {
    _search.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final AsyncValue<List<NoboCampaign>> campaigns = ref.watch(
      campaignsProvider,
    );
    final List<NoboCampaign> all =
        campaigns.value ?? const <NoboCampaign>[];
    final String query = _query.toLowerCase();
    final List<NoboCampaign> filtered = all
        .where(
          (NoboCampaign camp) =>
              query.isEmpty ||
              camp.name.toLowerCase().contains(query) ||
              camp.id.toLowerCase().contains(query) ||
              (camp.metaCampaignId ?? '').toLowerCase().contains(query),
        )
        .toList(growable: false);

    return SafeArea(
      top: false,
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          NoboSheetHeader(
            title: 'Link a campaign',
            subtitle: 'Leads from it are asked this flow’s questions',
            onClose: () => Navigator.of(context).pop(),
          ),
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: NoboSpace.gutter),
            child: NoboTextField(
              controller: _search,
              hint: 'Search campaigns by name or id…',
              prefixIcon: Icons.search_rounded,
              onChanged: (String value) => setState(() => _query = value),
            ),
          ),
          const SizedBox(height: NoboSpace.sm),
          Flexible(
            child: ListView(
              shrinkWrap: true,
              padding: const EdgeInsets.symmetric(
                horizontal: NoboSpace.sm,
                vertical: NoboSpace.xs,
              ),
              children: <Widget>[
                _Choice(
                  title: '🌟 None (default fallback flow)',
                  subtitle: 'Runs when no specific campaign matches',
                  selected: widget.linkedCampaignId == null,
                  onTap: () => Navigator.of(context).pop(''),
                ),
                if (campaigns.isLoading && all.isEmpty)
                  const Padding(
                    padding: EdgeInsets.all(NoboSpace.base),
                    child: NoboLoading(label: 'Loading campaigns…'),
                  )
                else if (filtered.isEmpty)
                  Padding(
                    padding: const EdgeInsets.all(NoboSpace.base),
                    child: Text(
                      all.isEmpty
                          ? 'No Meta campaigns are connected to this account yet — '
                                'paste a campaign id below instead.'
                          : 'No campaign matches that search.',
                      textAlign: TextAlign.center,
                      style: NoboType.caption.copyWith(
                        color: c.inkTertiary,
                        height: 1.4,
                      ),
                    ),
                  )
                else
                  for (final NoboCampaign camp in filtered)
                    _Choice(
                      title: camp.name,
                      subtitle:
                          'ID: ${camp.metaCampaignId ?? camp.id}'
                          '${camp.status.isEmpty ? '' : ' · ${camp.status}'}',
                      selected:
                          widget.linkedCampaignId == camp.metaCampaignId ||
                          widget.linkedCampaignId == camp.id,
                      onTap: () => Navigator.of(
                        context,
                      ).pop(camp.metaCampaignId ?? camp.id),
                    ),
              ],
            ),
          ),
          Padding(
            padding: const EdgeInsets.fromLTRB(
              NoboSpace.gutter,
              NoboSpace.sm,
              NoboSpace.gutter,
              NoboSpace.base,
            ),
            child: Row(
              children: <Widget>[
                Expanded(
                  child: NoboTextField(
                    controller: _manual,
                    hint: 'Or paste a campaign id',
                  ),
                ),
                const SizedBox(width: NoboSpace.sm),
                NoboButton(
                  label: 'Link',
                  onPressed: () {
                    final String value = _manual.text.trim();
                    if (value.isEmpty) return;
                    Navigator.of(context).pop(value);
                  },
                  size: NoboButtonSize.small,
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }

  final TextEditingController _manual = TextEditingController();
}

class _Choice extends StatelessWidget {
  const _Choice({
    required this.title,
    required this.selected,
    required this.onTap,
    this.subtitle,
  });

  final String title;
  final String? subtitle;
  final bool selected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return InkWell(
      onTap: onTap,
      borderRadius: NoboRadius.rMd,
      child: Container(
        margin: const EdgeInsets.only(bottom: NoboSpace.xs),
        padding: const EdgeInsets.symmetric(
          horizontal: NoboSpace.md,
          vertical: NoboSpace.sm + 2,
        ),
        decoration: BoxDecoration(
          color: selected ? c.primaryWash : Colors.transparent,
          borderRadius: NoboRadius.rMd,
          border: Border.all(
            color: selected ? c.primary.withValues(alpha: 0.35) : c.hairline,
          ),
        ),
        child: Row(
          children: <Widget>[
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Text(
                    title,
                    style: NoboType.body.copyWith(
                      color: selected ? c.primary : c.ink,
                      fontWeight: FontWeight.w600,
                    ),
                    maxLines: 2,
                  ),
                  if (subtitle != null)
                    Text(
                      subtitle!,
                      style: NoboType.caption.copyWith(
                        color: c.inkTertiary,
                        fontSize: 10.5,
                      ),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                ],
              ),
            ),
            if (selected)
              Icon(Icons.check_rounded, size: 16, color: c.primary),
          ],
        ),
      ),
    );
  }
}

// ---------------------------------------------------------------------------
// 5-MIN DELIVERY PLAN (round-robin planner)
// ---------------------------------------------------------------------------

/// One project in the planner, with the two rotation switches read out of
/// `properties.auto_generate` and `properties.configurations`.
class _PlanItem {
  _PlanItem({
    required this.id,
    required this.title,
    required this.price,
    required this.address,
    required this.description,
    required this.imageUrl,
    required this.creativeOn,
    required this.videoOn,
    required this.videoDuration,
    required this.creativeTime,
    required this.creativePrompt,
    required this.videoPrompt,
    required this.lastImageAt,
    required this.lastVideoAt,
  });

  final String id;
  final String title;
  final String price;
  final String address;
  final String description;
  final String? imageUrl;

  bool creativeOn;
  bool videoOn;
  int videoDuration;
  String creativeTime;
  String creativePrompt;
  String videoPrompt;

  final DateTime? lastImageAt;
  final DateTime? lastVideoAt;
}

Map<String, dynamic> _configFrom(Object? raw) {
  if (raw is Map) {
    return raw.map((Object? k, Object? v) => MapEntry(k.toString(), v));
  }
  if (raw is String && raw.trim().isNotEmpty) {
    try {
      final Object? decoded = jsonDecode(raw);
      if (decoded is Map) {
        return decoded.map((Object? k, Object? v) => MapEntry(k.toString(), v));
      }
    } catch (_) {
      // A malformed blob simply means "no rotation settings yet".
    }
  }
  return <String, dynamic>{};
}

/// `20 min ago` / `3 h ago` / `2 d ago`, for the rotation queue.
String _ago(DateTime? when) {
  if (when == null) return 'never';
  final Duration gap = DateTime.now().difference(when);
  if (gap.inMinutes < 1) return 'just now';
  if (gap.inMinutes < 60) return '${gap.inMinutes} min ago';
  if (gap.inHours < 24) return '${gap.inHours} h ago';
  return '${gap.inDays} d ago';
}

/// 5-MIN DELIVERY PLAN — which projects take turns in each rotation.
class DeliveryPlanScreen extends ConsumerStatefulWidget {
  const DeliveryPlanScreen({super.key});

  @override
  ConsumerState<DeliveryPlanScreen> createState() =>
      _DeliveryPlanScreenState();
}

class _DeliveryPlanScreenState extends ConsumerState<DeliveryPlanScreen> {
  bool _loading = true;
  Object? _error;
  String? _busyId;
  List<_PlanItem> _items = <_PlanItem>[];

  WorkspaceRepository get _repo => ref.read(workspaceRepositoryProvider);

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  Future<void> _load() async {
    if (ref.read(demoModeProvider)) {
      if (mounted) setState(() => _loading = false);
      return;
    }
    try {
      final List<Map<String, dynamic>> rows = await _repo.deliveryPlanRows();
      final Map<String, ({DateTime? image, DateTime? video})> last =
          await _repo.propertyLastAssets();
      if (!mounted) return;

      final List<_PlanItem> items = <_PlanItem>[];
      for (final Map<String, dynamic> row in rows) {
        final String id = jStrOr(row['id']);
        if (id.isEmpty) continue;
        final Map<String, dynamic> config = _configFrom(row['configurations']);
        final Map<String, dynamic> videoSettings = _configFrom(
          config['auto_gen_video_settings'],
        );
        final Map<String, dynamic> creativeSettings = _configFrom(
          config['auto_gen_settings'],
        );
        final List<String> images = jListStrs(row['images']);
        final String? cover = jStr(row['image_url']) ??
            (images.isEmpty ? null : images.first);

        items.add(
          _PlanItem(
            id: id,
            title: jStrOr(row['title'], 'Untitled project'),
            price: jStrOr(row['price'], 'Contact for Price'),
            address: jStrOr(row['address']),
            description: jStrOr(row['description']),
            imageUrl: cover,
            creativeOn: row['auto_generate'] == true,
            videoOn: config['auto_gen_video'] == true,
            videoDuration: jInt(videoSettings['duration'], fallback: 30),
            creativeTime: jStrOr(
              creativeSettings['time_of_day'],
              '09:00',
            ),
            creativePrompt: jStrOr(creativeSettings['custom_prompt']),
            videoPrompt: jStrOr(videoSettings['custom_prompt']),
            lastImageAt: last[id]?.image,
            lastVideoAt: last[id]?.video,
          ),
        );
      }

      setState(() {
        _items = items;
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
    setState(() {
      _loading = true;
      _error = null;
    });
    await _load();
  }

  List<_PlanItem> get _creativePool =>
      _items.where((_PlanItem p) => p.creativeOn).toList(growable: false);

  List<_PlanItem> get _videoPool =>
      _items.where((_PlanItem p) => p.videoOn).toList(growable: false);

  /// Oldest generation first — the project that has waited longest is next.
  List<_PlanItem> get _creativeTurn {
    final List<_PlanItem> pool = List<_PlanItem>.of(_creativePool);
    pool.sort(
      (_PlanItem a, _PlanItem b) => (a.lastImageAt ?? DateTime(1970)).compareTo(
        b.lastImageAt ?? DateTime(1970),
      ),
    );
    return pool;
  }

  List<_PlanItem> get _videoTurn {
    final List<_PlanItem> pool = List<_PlanItem>.of(_videoPool);
    pool.sort(
      (_PlanItem a, _PlanItem b) => (a.lastVideoAt ?? DateTime(1970)).compareTo(
        b.lastVideoAt ?? DateTime(1970),
      ),
    );
    return pool;
  }

  // --- Writes --------------------------------------------------------------

  /// `POST /api/inventory` — the route that merges `configurations` server-side.
  Future<void> _toggle(_PlanItem item, {required bool creative}) async {
    if (ref.read(demoModeProvider)) {
      _snack(context, 'Demo build — rotation changes are not sent anywhere.');
      return;
    }
    final bool next = creative ? !item.creativeOn : !item.videoOn;
    setState(() => _busyId = item.id);

    try {
      if (creative) {
        await ref.read(noboHttpProvider).postJson(
          '/api/inventory',
          <String, dynamic>{
            'action': 'toggle-auto-generate',
            'propertyId': item.id,
            'autoGenerate': next,
            if (next)
              'settings': <String, dynamic>{
                'dimensions': '3:4',
                'time_of_day': '09:00',
                'custom_prompt': item.creativePrompt,
              },
          },
        );
      } else {
        await ref.read(noboHttpProvider).postJson(
          '/api/inventory',
          <String, dynamic>{
            'action': 'toggle-auto-generate-video',
            'propertyId': item.id,
            'autoGenerateVideo': next,
            if (next)
              'settings': <String, dynamic>{
                'duration': item.videoDuration,
                'caption_style': 'goldenLuxury',
                'custom_prompt': item.videoPrompt,
              },
          },
        );
      }
      if (!mounted) return;
      setState(() {
        if (creative) {
          item.creativeOn = next;
        } else {
          item.videoOn = next;
        }
      });
      _snack(
        context,
        next
            ? '${item.title} added to the ${creative ? 'creative' : 'video'} rotation.'
            : '${item.title} removed from the ${creative ? 'creative' : 'video'} rotation.',
      );
    } on NoboFailure catch (e) {
      _snack(context, e.message);
    } catch (_) {
      _snack(context, 'That rotation could not be changed.');
    } finally {
      if (mounted) setState(() => _busyId = null);
    }
  }

  Future<void> _openSettings(_PlanItem item, {required bool creative}) async {
    final _RotationSettings? result = await showNoboSheet<_RotationSettings>(
      context: context,
      builder: (BuildContext ctx) =>
          _RotationSheet(item: item, creative: creative),
    );
    if (result == null || !mounted) return;
    if (ref.read(demoModeProvider)) {
      _snack(context, 'Demo build — settings were not sent anywhere.');
      return;
    }

    setState(() => _busyId = item.id);
    try {
      if (creative) {
        await ref.read(noboHttpProvider).postJson(
          '/api/inventory',
          <String, dynamic>{
            'action': 'toggle-auto-generate',
            'propertyId': item.id,
            'autoGenerate': true,
            'settings': <String, dynamic>{
              'dimensions': '3:4',
              'time_of_day': result.timeOfDay,
              'custom_prompt': result.prompt,
            },
          },
        );
        setState(() {
          item.creativeOn = true;
          item.creativeTime = result.timeOfDay;
          item.creativePrompt = result.prompt;
        });
      } else {
        await ref.read(noboHttpProvider).postJson(
          '/api/inventory',
          <String, dynamic>{
            'action': 'toggle-auto-generate-video',
            'propertyId': item.id,
            'autoGenerateVideo': true,
            'settings': <String, dynamic>{
              'duration': result.duration,
              'caption_style': 'goldenLuxury',
              'custom_prompt': result.prompt,
            },
          },
        );
        setState(() {
          item.videoOn = true;
          item.videoDuration = result.duration;
          item.videoPrompt = result.prompt;
        });
      }
      if (mounted) {
        _snack(context, 'Settings saved. The project stays in rotation.');
      }
    } on NoboFailure catch (e) {
      if (mounted) _snack(context, e.message);
    } catch (_) {
      if (mounted) _snack(context, 'Those settings could not be saved.');
    } finally {
      if (mounted) setState(() => _busyId = null);
    }
  }

  Future<void> _addProject() async {
    final bool? created = await showNoboSheet<bool>(
      context: context,
      builder: (BuildContext ctx) => _AddProjectSheet(onCreate: _repo.createDeliveryProject),
    );
    if (created == true && mounted) {
      await _load();
    }
  }

  Future<void> _preview(String url) async {
    await showNoboSheet<void>(
      context: context,
      expand: true,
      builder: (BuildContext ctx) {
        final NoboColors c = ctx.nobo;
        return SafeArea(
          top: false,
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              NoboSheetHeader(
                title: 'Creative preview',
                onClose: () => Navigator.of(ctx).pop(),
              ),
              Flexible(
                child: Padding(
                  padding: const EdgeInsets.all(NoboSpace.gutter),
                  child: ClipRRect(
                    borderRadius: NoboRadius.rLg,
                    child: ColoredBox(
                      color: c.surfaceSunken,
                      child: CachedNetworkImage(
                        imageUrl: url,
                        fit: BoxFit.contain,
                        placeholder: (BuildContext _, String _) =>
                            const Center(child: NoboLoading()),
                        errorWidget: (BuildContext _, String _, Object _) =>
                            Center(
                              child: Text(
                                'That image could not be loaded.',
                                style: NoboType.caption.copyWith(
                                  color: c.inkTertiary,
                                ),
                              ),
                            ),
                      ),
                    ),
                  ),
                ),
              ),
            ],
          ),
        );
      },
    );
  }

  // --- Build ---------------------------------------------------------------

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;

    return _NoboSubPage(
      title: '5-Min Delivery Plan',
      actions: <Widget>[
        if (!_loading && _error == null)
          Padding(
            padding: const EdgeInsets.only(right: NoboSpace.sm),
            child: NoboButton(
              label: 'Add',
              onPressed: _addProject,
              size: NoboButtonSize.small,
              variant: NoboButtonVariant.tonal,
              icon: Icons.add_rounded,
            ),
          ),
      ],
      child: _loading
          ? const NoboLoading(label: 'Loading the round-robin pipeline…')
          : _error != null
          ? NoboErrorState(error: _error!, onRetry: _retry)
          : RefreshIndicator(
              onRefresh: _load,
              color: c.primary,
              child: ListView(
                padding: const EdgeInsets.fromLTRB(
                  NoboSpace.gutter,
                  NoboSpace.md,
                  NoboSpace.gutter,
                  NoboSpace.giant,
                ),
                children: <Widget>[
                  Text(
                    'Scheduled creations & round-robin',
                    style: NoboType.title.copyWith(color: c.ink),
                  ),
                  const SizedBox(height: 3),
                  Text(
                    'Switch a project on to include it in automated generation. '
                    'The AI takes the enabled projects in turn and sends fresh '
                    'creatives and 30-second reels to WhatsApp.',
                    style: NoboType.caption.copyWith(
                      color: c.inkSecondary,
                      height: 1.45,
                    ),
                  ),
                  const SizedBox(height: NoboSpace.base),
                  _creativeQueueCard(c),
                  const SizedBox(height: NoboSpace.md),
                  _videoQueueCard(c),
                  const SizedBox(height: NoboSpace.md),
                  _captionEngineCard(c),
                  const SizedBox(height: NoboSpace.md),
                  _catalog(c),
                ],
              ),
            ),
    );
  }

  Widget _queueCard(
    NoboColors c, {
    required IconData icon,
    required Color accent,
    required String title,
    required String subtitle,
    required String badge,
    required List<_PlanItem> pool,
    required List<_PlanItem> turn,
    required String nextLabel,
    required String emptyText,
    required String Function(_PlanItem) note,
  }) {
    return NoboCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Container(
                width: 28,
                height: 28,
                decoration: BoxDecoration(
                  color: accent.withValues(alpha: 0.12),
                  borderRadius: BorderRadius.circular(NoboRadius.sm),
                ),
                child: Icon(icon, size: 15, color: accent),
              ),
              const SizedBox(width: NoboSpace.sm),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Text(
                      title,
                      style: NoboType.label.copyWith(
                        color: c.ink,
                        letterSpacing: 0.3,
                      ),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                    Text(
                      subtitle,
                      style: NoboType.caption.copyWith(
                        color: c.inkTertiary,
                        fontSize: 10.5,
                      ),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                  ],
                ),
              ),
              Container(
                padding: const EdgeInsets.symmetric(
                  horizontal: 6,
                  vertical: 2,
                ),
                decoration: BoxDecoration(
                  color: accent.withValues(alpha: 0.12),
                  borderRadius: NoboRadius.rPill,
                ),
                child: Text(
                  badge,
                  style: NoboType.micro.copyWith(
                    color: accent,
                    fontSize: 9,
                    letterSpacing: 0.3,
                  ),
                ),
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.sm),
          if (turn.isEmpty)
            Padding(
              padding: const EdgeInsets.symmetric(vertical: NoboSpace.sm),
              child: Text(
                emptyText,
                style: NoboType.caption.copyWith(
                  color: c.inkTertiary,
                  height: 1.4,
                ),
              ),
            )
          else
            for (int i = 0; i < turn.length && i < 3; i++)
              Container(
                margin: const EdgeInsets.only(bottom: NoboSpace.xs),
                padding: const EdgeInsets.symmetric(
                  horizontal: NoboSpace.sm,
                  vertical: 6,
                ),
                decoration: BoxDecoration(
                  color: i == 0
                      ? accent.withValues(alpha: 0.1)
                      : c.surfaceSunken,
                  borderRadius: NoboRadius.rSm,
                  border: Border.all(
                    color: i == 0
                        ? accent.withValues(alpha: 0.3)
                        : Colors.transparent,
                  ),
                ),
                child: Row(
                  children: <Widget>[
                    Container(
                      width: 16,
                      height: 16,
                      decoration: BoxDecoration(
                        color: i == 0 ? accent : c.border,
                        borderRadius: NoboRadius.rPill,
                      ),
                      child: Center(
                        child: Text(
                          '${i + 1}',
                          style: NoboType.micro.copyWith(
                            color: i == 0 ? Colors.white : c.inkSecondary,
                            fontSize: 9,
                            letterSpacing: 0,
                          ),
                        ),
                      ),
                    ),
                    const SizedBox(width: NoboSpace.sm),
                    Expanded(
                      child: Text(
                        turn[i].title,
                        style: NoboType.caption.copyWith(
                          color: c.ink,
                          fontWeight: i == 0 ? FontWeight.w600 : FontWeight.w400,
                        ),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                      ),
                    ),
                    const SizedBox(width: NoboSpace.xs),
                    Text(
                      i == 0 ? nextLabel : 'In line',
                      style: NoboType.micro.copyWith(
                        color: i == 0 ? accent : c.inkTertiary,
                        fontSize: 9,
                        letterSpacing: 0.2,
                      ),
                    ),
                  ],
                ),
              ),
          if (turn.isNotEmpty && pool.length > 3)
            Text(
              '+${pool.length - 3} more in this rotation',
              style: NoboType.caption.copyWith(
                color: c.inkTertiary,
                fontSize: 10.5,
              ),
            ),
          if (turn.isNotEmpty)
            Padding(
              padding: const EdgeInsets.only(top: 2),
              child: Text(
                note(turn.first),
                style: NoboType.caption.copyWith(
                  color: c.inkTertiary,
                  fontSize: 10.5,
                ),
              ),
            ),
        ],
      ),
    );
  }

  Widget _creativeQueueCard(NoboColors c) {
    final List<_PlanItem> pool = _creativePool;
    return _queueCard(
      c,
      icon: Icons.auto_awesome_rounded,
      accent: c.credit,
      title: 'DAILY CREATIVE ROUND-ROBIN',
      subtitle:
          '${pool.length} project${pool.length == 1 ? '' : 's'} in rotation · '
          '09:00 daily',
      badge: '3:4 portrait',
      pool: pool,
      turn: _creativeTurn,
      nextLabel: '★ Next up today',
      emptyText:
          'No project is in the daily creative rotation. Switch one on below '
          'and the AI starts with it tomorrow morning.',
      note: (_PlanItem p) => 'Last creative ${_ago(p.lastImageAt)}',
    );
  }

  Widget _videoQueueCard(NoboColors c) {
    final List<_PlanItem> pool = _videoPool;
    return _queueCard(
      c,
      icon: Icons.movie_creation_outlined,
      accent: c.accent,
      title: 'VIDEO REEL ROUND-ROBIN',
      subtitle:
          '${pool.length} project${pool.length == 1 ? '' : 's'} in rotation · '
          '9:16 voiceover',
      badge: 'Golden luxury',
      pool: pool,
      turn: _videoTurn,
      nextLabel: '🎬 Next reel',
      emptyText:
          'No project is in the video rotation yet. Switch one on below to get '
          'a 9:16 voiceover reel in turn.',
      note: (_PlanItem p) => 'Last reel ${_ago(p.lastVideoAt)}',
    );
  }

  Widget _captionEngineCard(NoboColors c) {
    return Container(
      padding: const EdgeInsets.all(NoboSpace.base),
      decoration: const BoxDecoration(
        gradient: NoboGradients.navy,
        borderRadius: NoboRadius.rXl,
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Wrap(
            spacing: 6,
            runSpacing: 6,
            crossAxisAlignment: WrapCrossAlignment.center,
            children: <Widget>[
              Container(
                padding: const EdgeInsets.symmetric(
                  horizontal: 6,
                  vertical: 2,
                ),
                decoration: BoxDecoration(
                  color: NoboBrand.amber500.withValues(alpha: 0.18),
                  borderRadius: NoboRadius.rXs,
                ),
                child: Text(
                  'DEFAULT CAPTION ENGINE',
                  style: NoboType.micro.copyWith(
                    color: NoboBrand.amber500,
                    fontSize: 9,
                    letterSpacing: 0.4,
                  ),
                ),
              ),
              Text(
                'Golden Luxury active',
                style: NoboType.caption.copyWith(
                  color: NoboBrand.amber500,
                  fontWeight: FontWeight.w600,
                ),
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.sm),
          Text(
            'Every reel gets high-retention captions in Golden Luxury: a smooth '
            'fade-in, centred, in Outfit at 54px — large enough to read, small '
            'enough not to cover the scene.',
            style: NoboType.caption.copyWith(
              color: c.onNavy.withValues(alpha: 0.74),
              height: 1.45,
            ),
          ),
          const SizedBox(height: NoboSpace.sm),
          Row(
            children: <Widget>[
              const Icon(
                Icons.closed_caption_rounded,
                size: 14,
                color: NoboBrand.amber500,
              ),
              const SizedBox(width: 6),
              Expanded(
                child: Text(
                  'Golden Luxury · Fade in · Outfit 54px',
                  style: NoboType.caption.copyWith(
                    color: NoboBrand.amber500,
                    fontSize: 10.5,
                    fontWeight: FontWeight.w600,
                  ),
                ),
              ),
            ],
          ),
        ],
      ),
    );
  }

  Widget _catalog(NoboColors c) {
    if (_items.isEmpty) {
      return NoboCard(
        child: NoboEmptyState(
          title: 'No projects in the catalog yet',
          message:
              'Add your first project or product listing and it goes straight '
              'into both rotations: a daily creative and a 30-second reel.',
          icon: Icons.grid_view_rounded,
          actionLabel: 'Add first project',
          onAction: _addProject,
          compact: true,
        ),
      );
    }

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Row(
          children: <Widget>[
            Icon(Icons.grid_view_rounded, size: 16, color: c.primary),
            const SizedBox(width: 6),
            Expanded(
              child: Text(
                'Your projects (${_items.length})',
                style: NoboType.subtitle.copyWith(color: c.ink),
              ),
            ),
          ],
        ),
        const SizedBox(height: 2),
        Text(
          'Switch each project on or off. Enabled projects take turns.',
          style: NoboType.caption.copyWith(color: c.inkSecondary, height: 1.4),
        ),
        const SizedBox(height: NoboSpace.sm),
        for (final _PlanItem item in _items) _itemCard(c, item),
      ],
    );
  }

  Widget _itemCard(NoboColors c, _PlanItem item) {
    final bool active = item.creativeOn || item.videoOn;
    final bool busy = _busyId == item.id;

    return Container(
      margin: const EdgeInsets.only(bottom: NoboSpace.sm),
      decoration: BoxDecoration(
        color: c.surface,
        borderRadius: NoboRadius.rLg,
        border: Border.all(color: active ? c.borderStrong : c.border),
      ),
      child: Column(
        children: <Widget>[
          Padding(
            padding: const EdgeInsets.all(NoboSpace.sm + 2),
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                ClipRRect(
                  borderRadius: NoboRadius.rSm,
                  child: SizedBox(
                    width: 46,
                    height: 46,
                    child: item.imageUrl == null
                        ? ColoredBox(
                            color: c.surfaceSunken,
                            child: Icon(
                              Icons.image_outlined,
                              size: 18,
                              color: c.inkTertiary,
                            ),
                          )
                        : CachedNetworkImage(
                            imageUrl: item.imageUrl!,
                            fit: BoxFit.cover,
                            placeholder: (BuildContext _, String _) =>
                                const NoboSkeleton(width: 46, height: 46),
                            errorWidget: (BuildContext _, String _, Object _) =>
                                ColoredBox(
                                  color: c.surfaceSunken,
                                  child: Icon(
                                    Icons.broken_image_outlined,
                                    size: 16,
                                    color: c.inkTertiary,
                                  ),
                                ),
                          ),
                  ),
                ),
                const SizedBox(width: NoboSpace.sm),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      Row(
                        children: <Widget>[
                          Expanded(
                            child: Text(
                              item.title,
                              style: NoboType.bodyStrong.copyWith(color: c.ink),
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                            ),
                          ),
                          if (item.imageUrl != null)
                            GestureDetector(
                              onTap: () => unawaited(_preview(item.imageUrl!)),
                              child: Padding(
                                padding: const EdgeInsets.only(left: 4),
                                child: Icon(
                                  Icons.zoom_out_map_rounded,
                                  size: 14,
                                  color: c.inkTertiary,
                                ),
                              ),
                            ),
                        ],
                      ),
                      Text(
                        item.address.isEmpty
                            ? item.price
                            : '${item.price} · ${item.address}',
                        style: NoboType.caption.copyWith(
                          color: c.inkTertiary,
                          fontSize: 10.5,
                        ),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                      ),
                      if (item.description.isNotEmpty)
                        Text(
                          item.description,
                          style: NoboType.caption.copyWith(
                            color: c.inkTertiary,
                            fontSize: 10.5,
                            height: 1.35,
                          ),
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                        ),
                    ],
                  ),
                ),
                const SizedBox(width: NoboSpace.xs),
                NoboPill(
                  label: active ? 'Active' : 'Paused',
                  tone: active ? NoboPillTone.positive : NoboPillTone.neutral,
                  dense: true,
                ),
              ],
            ),
          ),
          Divider(height: 1, color: c.hairline),
          _rotationRow(
            c,
            item: item,
            creative: true,
            value: item.creativeOn,
            busy: busy,
            chipLabel: item.creativeTime,
            color: c.credit,
          ),
          Divider(height: 1, color: c.hairline),
          _rotationRow(
            c,
            item: item,
            creative: false,
            value: item.videoOn,
            busy: busy,
            chipLabel: '${item.videoDuration}s · Gold',
            color: c.accent,
          ),
        ],
      ),
    );
  }

  Widget _rotationRow(
    NoboColors c, {
    required _PlanItem item,
    required bool creative,
    required bool value,
    required bool busy,
    required String chipLabel,
    required Color color,
  }) {
    return Padding(
      padding: const EdgeInsets.fromLTRB(
        NoboSpace.sm + 2,
        NoboSpace.xs,
        NoboSpace.sm,
        NoboSpace.xs,
      ),
      child: Row(
        children: <Widget>[
          Icon(
            creative ? Icons.auto_awesome_rounded : Icons.movie_creation_outlined,
            size: 14,
            color: value ? color : c.inkTertiary,
          ),
          const SizedBox(width: 6),
          Expanded(
            child: Text(
              creative ? 'Daily creative' : 'Video reel',
              style: NoboType.label.copyWith(color: c.inkSecondary),
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
            ),
          ),
          if (value)
            GestureDetector(
              onTap: busy ? null : () => unawaited(_openSettings(item, creative: creative)),
              child: Container(
                padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 3),
                decoration: BoxDecoration(
                  color: color.withValues(alpha: 0.12),
                  borderRadius: NoboRadius.rXs,
                ),
                child: Row(
                  mainAxisSize: MainAxisSize.min,
                  children: <Widget>[
                    Text(
                      chipLabel,
                      style: NoboType.micro.copyWith(
                        color: color,
                        fontSize: 9.5,
                        letterSpacing: 0.2,
                      ),
                    ),
                    const SizedBox(width: 3),
                    Icon(Icons.tune_rounded, size: 10, color: color),
                  ],
                ),
              ),
            ),
          if (busy)
            const Padding(
              padding: EdgeInsets.symmetric(horizontal: NoboSpace.sm),
              child: SizedBox(
                width: 16,
                height: 16,
                child: CircularProgressIndicator(strokeWidth: 2),
              ),
            )
          else
            Switch.adaptive(
              value: value,
              onChanged: (_) => unawaited(_toggle(item, creative: creative)),
              materialTapTargetSize: MaterialTapTargetSize.shrinkWrap,
            ),
        ],
      ),
    );
  }
}

/// What the rotation settings sheet returns.
class _RotationSettings {
  const _RotationSettings({
    required this.timeOfDay,
    required this.duration,
    required this.prompt,
  });

  final String timeOfDay;
  final int duration;
  final String prompt;
}

/// The creative / video settings sheet the web app shows per project.
class _RotationSheet extends StatefulWidget {
  const _RotationSheet({required this.item, required this.creative});

  final _PlanItem item;
  final bool creative;

  @override
  State<_RotationSheet> createState() => _RotationSheetState();
}

class _RotationSheetState extends State<_RotationSheet> {
  static const List<({String time, String label})> _times =
      <({String time, String label})>[
        (time: '09:00', label: '9:00 AM'),
        (time: '13:00', label: '1:00 PM'),
        (time: '18:00', label: '6:00 PM'),
        (time: '21:00', label: '9:00 PM'),
      ];

  static const List<({int value, String label, String note})> _durations =
      <({int value, String label, String note})>[
        (value: 15, label: '15s', note: 'Fast hook'),
        (value: 30, label: '30s', note: 'Standard'),
        (value: 45, label: '45s', note: 'Detailed'),
        (value: 60, label: '60s', note: 'Story'),
      ];

  late String _time = widget.item.creativeTime;
  late int _duration = widget.item.videoDuration;
  late final TextEditingController _prompt = TextEditingController(
    text: widget.creative ? widget.item.creativePrompt : widget.item.videoPrompt,
  );

  @override
  void dispose() {
    _prompt.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final bool creative = widget.creative;
    final Color accent = creative ? c.credit : c.accent;

    return SafeArea(
      top: false,
      child: SingleChildScrollView(
        padding: const EdgeInsets.fromLTRB(
          NoboSpace.gutter,
          0,
          NoboSpace.gutter,
          NoboSpace.lg,
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            NoboSheetHeader(
              title: creative ? 'Daily creative settings' : 'Video reel settings',
              subtitle: widget.item.title,
              onClose: () => Navigator.of(context).pop(),
            ),
            Text(
              creative
                  ? 'When this project’s turn comes, the AI makes a 3:4 ad '
                        'creative from your reference designs.'
                  : 'When this project’s turn comes, the AI makes a 9:16 '
                        'voiceover reel with Golden Luxury captions.',
              style: NoboType.caption.copyWith(
                color: c.inkSecondary,
                height: 1.45,
              ),
            ),
            const SizedBox(height: NoboSpace.md),
            _FieldLabel(
              text: creative ? 'Generation time (IST)' : 'Reel duration',
              hint: null,
            ),
            if (creative)
              Wrap(
                spacing: 6,
                runSpacing: 6,
                children: <Widget>[
                  for (final ({String time, String label}) slot in _times)
                    _Chip(
                      label: slot.label,
                      selected: _time == slot.time,
                      color: accent,
                      onTap: () => setState(() => _time = slot.time),
                    ),
                ],
              )
            else
              Wrap(
                spacing: 6,
                runSpacing: 6,
                children: <Widget>[
                  for (final ({int value, String label, String note}) option
                      in _durations)
                    _Chip(
                      label: '${option.label} · ${option.note}',
                      selected: _duration == option.value,
                      color: accent,
                      onTap: () => setState(() => _duration = option.value),
                    ),
                ],
              ),
            const SizedBox(height: NoboSpace.md),
            if (!creative)
              const Padding(
                padding: EdgeInsets.only(bottom: NoboSpace.md),
                child: _NoteStrip(
                  title: 'Default caption engine',
                  text:
                      'Applied automatically: fade-in animation, centred, '
                      'Outfit at 54px.',
                  icon: Icons.closed_caption_rounded,
                  tone: _NoteTone.warn,
                ),
              ),
            _FieldLabel(
              text: creative
                  ? 'Custom direction (optional)'
                  : 'Script & visual notes (optional)',
            ),
            NoboTextField(
              controller: _prompt,
              hint: creative
                  ? 'e.g. emphasise the sunset balcony view, mention the '
                        '10:90 payment plan…'
                  : 'e.g. focus on the private pool, natural conversational '
                        'dialogue, mention the 10:90 plan…',
              maxLines: 3,
            ),
            const SizedBox(height: NoboSpace.lg),
            Row(
              children: <Widget>[
                Expanded(
                  child: NoboButton(
                    label: 'Cancel',
                    onPressed: () => Navigator.of(context).pop(),
                    variant: NoboButtonVariant.outline,
                    expand: true,
                  ),
                ),
                const SizedBox(width: NoboSpace.sm),
                Expanded(
                  child: NoboButton(
                    label: 'Save & keep in rotation',
                    onPressed: () => Navigator.of(context).pop(
                      _RotationSettings(
                        timeOfDay: _time,
                        duration: _duration,
                        prompt: _prompt.text.trim(),
                      ),
                    ),
                    icon: Icons.check_rounded,
                    expand: true,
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

class _Chip extends StatelessWidget {
  const _Chip({
    required this.label,
    required this.selected,
    required this.color,
    required this.onTap,
  });

  final String label;
  final bool selected;
  final Color color;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return GestureDetector(
      onTap: onTap,
      child: Container(
        padding: const EdgeInsets.symmetric(
          horizontal: NoboSpace.md,
          vertical: NoboSpace.sm,
        ),
        decoration: BoxDecoration(
          color: selected ? color.withValues(alpha: 0.12) : c.surfaceSunken,
          borderRadius: NoboRadius.rSm,
          border: Border.all(
            color: selected ? color : c.border,
          ),
        ),
        child: Text(
          label,
          style: NoboType.label.copyWith(
            color: selected ? color : c.inkSecondary,
            fontSize: 11.5,
          ),
        ),
      ),
    );
  }
}

/// The quick-add project sheet. Returns `true` once the row is created.
class _AddProjectSheet extends StatefulWidget {
  const _AddProjectSheet({required this.onCreate});

  final Future<void> Function({
    required String title,
    required String price,
    required String description,
  })
  onCreate;

  @override
  State<_AddProjectSheet> createState() => _AddProjectSheetState();
}

class _AddProjectSheetState extends State<_AddProjectSheet> {
  final TextEditingController _title = TextEditingController();
  final TextEditingController _price = TextEditingController();
  final TextEditingController _description = TextEditingController();
  bool _busy = false;
  String? _error;

  @override
  void dispose() {
    _title.dispose();
    _price.dispose();
    _description.dispose();
    super.dispose();
  }

  Future<void> _submit() async {
    final String title = _title.text.trim();
    final String description = _description.text.trim();
    if (title.isEmpty || description.isEmpty) {
      setState(() {
        _error = 'A project needs a title and a description — both are what '
            'the AI writes the creative from.';
      });
      return;
    }
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      await widget.onCreate(
        title: title,
        price: _price.text.trim(),
        description: description,
      );
      if (!mounted) return;
      Navigator.of(context).pop(true);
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
    return SafeArea(
      top: false,
      child: SingleChildScrollView(
        padding: const EdgeInsets.fromLTRB(
          NoboSpace.gutter,
          0,
          NoboSpace.gutter,
          NoboSpace.lg,
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            NoboSheetHeader(
              title: 'Add a project',
              subtitle: 'Joins both rotations straight away',
              onClose: () => Navigator.of(context).pop(),
            ),
            if (_error != null) ...<Widget>[
              NoboInlineError(
                message: _error!,
                onDismiss: () => setState(() => _error = null),
              ),
              const SizedBox(height: NoboSpace.md),
            ],
            const _FieldLabel(text: 'Project / offering title', required: true),
            NoboTextField(
              controller: _title,
              hint: 'e.g. 4BHK sky penthouse',
              maxLines: 2,
            ),
            const SizedBox(height: NoboSpace.md),
            const _FieldLabel(text: 'Price / tagline (optional)'),
            NoboTextField(controller: _price, hint: 'e.g. ₹3.5 Cr'),
            const SizedBox(height: NoboSpace.md),
            const _FieldLabel(text: 'Description & highlights', required: true),
            NoboTextField(
              controller: _description,
              hint: 'Key highlights, amenities, location advantages…',
              maxLines: 3,
            ),
            const SizedBox(height: NoboSpace.md),
            const _NoteStrip(
              text:
                  'This project is enrolled in both the daily creative and the '
                  'video reel rotations. Switch either off afterwards.',
              icon: Icons.bolt_rounded,
            ),
            const SizedBox(height: NoboSpace.lg),
            Row(
              children: <Widget>[
                Expanded(
                  child: NoboButton(
                    label: 'Cancel',
                    onPressed: _busy
                        ? null
                        : () => Navigator.of(context).pop(),
                    variant: NoboButtonVariant.outline,
                    expand: true,
                  ),
                ),
                const SizedBox(width: NoboSpace.sm),
                Expanded(
                  child: NoboButton(
                    label: 'Add to rotation',
                    onPressed: _busy ? null : _submit,
                    loading: _busy,
                    icon: Icons.add_rounded,
                    expand: true,
                  ),
                ),
              ],
            ),
            if (_busy)
              Padding(
                padding: const EdgeInsets.only(top: NoboSpace.sm),
                child: Text(
                  'Saving…',
                  style: NoboType.caption.copyWith(color: c.inkTertiary),
                ),
              ),
          ],
        ),
      ),
    );
  }
}

