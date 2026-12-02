import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:url_launcher/url_launcher.dart';

import '../../app/router.dart';
import '../../core/design/nobo_colors.dart';
import '../../core/design/nobo_metrics.dart';
import '../../core/design/nobo_type.dart';
import '../../core/providers.dart';
import '../../core/ui/adaptive.dart';
import '../../core/ui/controls.dart';
import '../../core/ui/media.dart';
import '../../core/ui/navigation.dart';
import '../../core/ui/surfaces.dart';
import '../../data/models/profile.dart';
import '../../data/repositories/auth_repository.dart';
import '../../data/repositories/workspace_repository.dart';
import '../../data/workspace_source.dart';

/// One row in the settings index — a destination.
///
/// The web app's `components/profile/SettingsIndex.tsx` is the pattern: a set of
/// collapsible category cards, each a short list of one-purpose rows, each row
/// opening its own page. This is that, on a phone.
@immutable
class _SettingsLink {
  const _SettingsLink({
    required this.label,
    required this.hint,
    required this.icon,
    this.route,
    this.badge,
    this.ownerOnly = true,
  });

  final String label;
  final String hint;
  final IconData icon;

  /// The native screen this row opens.
  ///
  /// Every row in the index now has one: the last web-only entry was Creation
  /// Automation, which became `CreationAutomationScreen`. The handoff rows that
  /// remain — a photo upload, the pages manager — are the detail cards further
  /// down this page, not index links.
  final String? route;

  final String? badge;

  /// The web app gates every administrative row to the owner roles and leaves
  /// personal rows open to everyone. Only two links ever carried a roles list,
  /// which is how an under-privileged account ends up seeing admin options — so
  /// here the default is "owner only" and personal rows opt out.
  final bool ownerOnly;
}

@immutable
class _SettingsCategory {
  const _SettingsCategory({
    required this.title,
    required this.blurb,
    required this.links,
  });

  final String title;
  final String blurb;
  final List<_SettingsLink> links;
}

/// PROFILE — the settings hub and the account itself.
///
/// `app/dashboard/profile/page.tsx` is two things stacked. The first is the
/// collapsible, categorised settings index (`components/profile/SettingsIndex.tsx`)
/// which is the way into every settings page. The second is the body of detail
/// cards underneath it, which the index does not replace: both credit wallets, the
/// personal name and photo, the business details the AI writes from, the presenter
/// assets, the daily-report switch and the handful of rows that are still web-only.
/// This screen carries both, in that order, at phone density.
class ProfileHubScreen extends ConsumerStatefulWidget {
  const ProfileHubScreen({super.key});

  @override
  ConsumerState<ProfileHubScreen> createState() => _ProfileHubScreenState();
}

class _ProfileHubScreenState extends ConsumerState<ProfileHubScreen> {
  /// Same storage key as the web app, so the shape you left the page in is the
  /// shape it comes back in.
  static const String _storageKey = 'nobogent_settings_collapsed';

  /// The web dashboard's profile page — where the browser-side half of this
  /// screen (uploads, OAuth connections) actually lives.
  static const String _webProfilePath = '/dashboard/profile';

  final Map<String, bool> _collapsed = <String, bool>{};

  // --- Draft of the profile row -------------------------------------------
  //
  // One controller per editable field the web page renders. They are seeded once
  // from `profiles` and then only written back on Save, so a half-typed address
  // is never overwritten by a provider refresh.
  final TextEditingController _fullName = TextEditingController();
  final TextEditingController _businessName = TextEditingController();
  final TextEditingController _contact = TextEditingController();
  final TextEditingController _address = TextEditingController();
  final TextEditingController _notificationEmail = TextEditingController();
  final TextEditingController _whatsapp = TextEditingController();
  final TextEditingController _facebook = TextEditingController();
  final TextEditingController _instagram = TextEditingController();
  final TextEditingController _description = TextEditingController();
  final TextEditingController _aiContext = TextEditingController();
  final TextEditingController _stylePrompt = TextEditingController();
  final TextEditingController _forwarding = TextEditingController();

  String _currency = 'INR';
  String _timezone = 'Asia/Kolkata';

  /// `profiles.business_info` exactly as stored — a plain sentence on most
  /// accounts, a JSON blob on others. Saved back intact, see [_infoPayload].
  String _rawBusinessInfo = '';

  bool _eodReport = false;
  bool _loadingDetails = true;
  String? _detailsError;

  bool _savingDetails = false;
  bool _savingName = false;
  bool _savingForwarding = false;
  String? _forwardingNotice;

  String? _logoUrl;
  String? _avatarUrl;
  String? _avatarAudioUrl;
  String? _characterUrl;
  String? _characterAudioUrl;

  /// The web page's two selects, in the phone's own words.
  static const List<({String value, String label})> _currencies =
      <({String value, String label})>[
        (value: 'INR', label: 'INR (₹) — Indian Rupee'),
        (value: 'CAD', label: 'CAD (\$) — Canadian Dollar'),
        (value: 'USD', label: 'USD (\$) — US Dollar'),
        (value: 'GBP', label: 'GBP (£) — British Pound'),
        (value: 'EUR', label: 'EUR (€) — Euro'),
        (value: 'AED', label: 'AED (د.إ) — UAE Dirham'),
      ];

  static const List<({String value, String label})>
  _timezones = <({String value, String label})>[
    (value: 'Asia/Kolkata', label: 'India (IST, UTC+5:30) — Asia/Kolkata'),
    (value: 'Asia/Dubai', label: 'UAE (GST, UTC+4:00) — Asia/Dubai'),
    (value: 'Asia/Singapore', label: 'Singapore (SGT, UTC+8:00)'),
    (value: 'America/New_York', label: 'US Eastern — America/New_York'),
    (value: 'America/Chicago', label: 'US Central — America/Chicago'),
    (value: 'America/Los_Angeles', label: 'US Pacific — America/Los_Angeles'),
    (value: 'America/Toronto', label: 'Canada Eastern — America/Toronto'),
    (value: 'Europe/London', label: 'United Kingdom — Europe/London'),
    (value: 'Australia/Sydney', label: 'Australia Eastern — Australia/Sydney'),
    (value: 'UTC', label: 'UTC — Coordinated Universal Time'),
  ];

  @override
  void initState() {
    super.initState();
    unawaited(_restoreCollapsed());
    unawaited(_loadDetails());
  }

  @override
  void dispose() {
    for (final TextEditingController controller in <TextEditingController>[
      _fullName,
      _businessName,
      _contact,
      _address,
      _notificationEmail,
      _whatsapp,
      _facebook,
      _instagram,
      _description,
      _aiContext,
      _stylePrompt,
      _forwarding,
    ]) {
      controller.dispose();
    }
    super.dispose();
  }

  // --- Collapse state -----------------------------------------------------

  Future<void> _restoreCollapsed() async {
    try {
      final SharedPreferences prefs = await SharedPreferences.getInstance();
      final String? raw = prefs.getString(_storageKey);
      if (raw == null || raw.isEmpty) return;
      final Object? decoded = jsonDecode(raw);
      if (decoded is! Map<String, dynamic>) return;
      if (!mounted) return;
      setState(() {
        for (final MapEntry<String, dynamic> e in decoded.entries) {
          _collapsed[e.key] = e.value == true;
        }
      });
    } catch (_) {
      // A first visit has nothing stored; the defaults are all expanded.
    }
  }

  Future<void> _toggle(String id) async {
    setState(() => _collapsed[id] = !(_collapsed[id] ?? false));
    try {
      final SharedPreferences prefs = await SharedPreferences.getInstance();
      await prefs.setString(_storageKey, jsonEncode(_collapsed));
    } catch (_) {
      // Storage may be full; the toggle still works for this session.
    }
  }

  // --- Reading the profile ------------------------------------------------

  /// Seeds the draft from the account, then (live builds only) from the columns
  /// [NoboProfile] does not model. A failed second read leaves the card usable
  /// and says so, rather than blanking the fields.
  Future<void> _loadDetails() async {
    final NoboProfile? profile = await ref
        .read(accountProvider.future)
        .catchError((Object _) => null);
    if (!mounted) return;
    _seedDraft(profile, null);

    if (ref.read(demoModeProvider)) {
      setState(() {
        _loadingDetails = false;
        _detailsError = null;
      });
      return;
    }

    ProfileEditorFields? fields;
    String? error;
    try {
      fields = await ref
          .read(workspaceRepositoryProvider)
          .profileEditorFields();
    } on NoboFailure catch (e) {
      error = e.message;
    } catch (_) {
      error = 'Some of these details could not be loaded.';
    }
    if (!mounted) return;
    if (fields != null) _seedDraft(profile, fields);
    setState(() {
      _loadingDetails = false;
      _detailsError = error;
    });
  }

  void _seedDraft(NoboProfile? profile, ProfileEditorFields? fields) {
    final String name = profile?.fullName?.trim() ?? '';
    _fullName.text = name;
    _rawBusinessInfo = fields?.businessInfo ?? '';

    final Map<String, dynamic>? info = _parsedInfo();
    final Object? bio = info?['bio'];

    _businessName.text = fields?.businessName ?? profile?.businessName ?? '';
    _contact.text = fields?.contact ?? profile?.contactNumber ?? '';
    _address.text = fields?.address ?? '';
    _whatsapp.text = fields?.whatsappPersonalNumber ?? '';
    _facebook.text = fields?.facebookUrl ?? '';
    _instagram.text = fields?.instagramUrl ?? '';
    _description.text = fields?.mission ?? '';
    _aiContext.text = fields == null
        ? ''
        : (info != null ? (bio is String ? bio : '') : _rawBusinessInfo);
    _stylePrompt.text = fields?.customPrompt ?? '';
    _currency = fields?.currency ?? 'INR';
    _timezone = fields?.timezone ?? 'Asia/Kolkata';
    _eodReport = fields?.eodReport ?? false;
    _logoUrl = fields?.logoUrl ?? profile?.logoUrl;
    _avatarUrl = fields?.avatarUrl ?? profile?.avatarUrl;
    _avatarAudioUrl = fields?.avatarAudioUrl;
    _characterUrl = fields?.characterUrl;
    _characterAudioUrl = fields?.characterAudioUrl;

    String notification = fields?.notificationEmail ?? '';
    if (notification.isEmpty) {
      final Object? stored = info?['notification_email'];
      if (stored is String) notification = stored;
    }
    _notificationEmail.text = notification;

    final Object? receptionist = info?['inbound_receptionist'];
    final Object? forwarding = receptionist is Map<String, dynamic>
        ? receptionist['forwardingNumber']
        : null;
    _forwarding.text = forwarding is String ? forwarding : '';
  }

  /// `profiles.business_info` when it is the JSON blob some accounts carry.
  Map<String, dynamic>? _parsedInfo() {
    final String trimmed = _rawBusinessInfo.trim();
    if (!trimmed.startsWith('{')) return null;
    try {
      final Object? decoded = jsonDecode(trimmed);
      return decoded is Map<String, dynamic> ? decoded : null;
    } catch (_) {
      return null;
    }
  }

  /// What to send back as `business_info`.
  ///
  /// `/api/profile/update` re-serialises whatever it receives, so sending the
  /// edited sentence alone would drop the notification address and the inbound
  /// receptionist config that share this column. When the stored value is JSON,
  /// only its `bio` is replaced.
  String _infoPayload() {
    final String edited = _aiContext.text.trim();
    final Map<String, dynamic>? info = _parsedInfo();
    if (info == null) return edited;
    return jsonEncode(<String, dynamic>{...info, 'bio': edited});
  }

  // --- Writing ------------------------------------------------------------

  /// Every `profiles` write goes through `/api/profile/update` via [NoboHttp] —
  /// never PostgREST. That route strips the fields which confer money, identity
  /// or feature access, so it is the only safe writer for this row.
  Future<bool> _saveProfile(
    Map<String, dynamic> updates, {
    required String done,
  }) async {
    final NoboProfile? profile = ref.read(accountProvider).value;
    final String? id = profile?.id;
    if (id == null || id.isEmpty) {
      _snack('Sign in to change your profile.');
      return false;
    }
    if (ref.read(demoModeProvider)) {
      _snack('Demo build — that change was not sent to a backend.');
      return false;
    }
    try {
      await ref.read(noboHttpProvider).postJson(
        '/api/profile/update',
        <String, dynamic>{'targetUserId': id, 'updates': updates},
      );
      if (!mounted) return true;
      _snack(done);
      await ref.read(accountProvider.notifier).refresh();
      return true;
    } on NoboFailure catch (e) {
      _snack(e.message);
      return false;
    } catch (_) {
      _snack('Those details could not be saved. Please try again.');
      return false;
    }
  }

  Future<void> _saveName() async {
    final String name = _fullName.text.trim();
    if (name.isEmpty) {
      _snack('Enter your name first.');
      return;
    }
    setState(() => _savingName = true);
    await _saveProfile(<String, dynamic>{
      'full_name': name,
    }, done: 'Name saved.');
    if (mounted) setState(() => _savingName = false);
  }

  Future<void> _saveDetails() async {
    final NoboProfile? profile = ref.read(accountProvider).value;
    final bool isOwner = profile?.isOwnerRole ?? true;
    final bool isSuperAdmin = profile?.role == 'super_admin';

    setState(() => _savingDetails = true);
    await _saveProfile(<String, dynamic>{
      'business_name': _businessName.text.trim(),
      'contact_number': _contact.text.trim(),
      'address': _address.text.trim(),
      'notification_email': _notificationEmail.text.trim(),
      'whatsapp_personal_number': _whatsapp.text.trim(),
      'mission_statement': _description.text.trim(),
      'business_info': _infoPayload(),
      'custom_prompt': _stylePrompt.text.trim(),
      'currency': _currency,
      if (isOwner) 'facebook_url': _facebook.text.trim(),
      if (isOwner) 'instagram_url': _instagram.text.trim(),
      // The route only lets a super admin write the timezone, and says so by
      // dropping it; sending it for anyone else would silently do nothing.
      if (isSuperAdmin) 'timezone': _timezone,
    }, done: 'Profile details saved.');
    if (mounted) setState(() => _savingDetails = false);
  }

  /// The daily report switch, which lives on its own `profiles` column.
  Future<void> _setEodReport(bool value) async {
    final bool previous = _eodReport;
    setState(() => _eodReport = value);
    final bool saved = await _saveProfile(<String, dynamic>{
      'enable_eod_report': value,
    }, done: value ? 'Daily report on.' : 'Daily report off.');
    if (!saved && mounted) setState(() => _eodReport = previous);
  }

  /// The number a forwarded call is recognised by — `POST /api/inbound/line`,
  /// which keeps it inside `business_info.inbound_receptionist` rather than on
  /// the profile row.
  Future<void> _saveForwarding() async {
    setState(() {
      _savingForwarding = true;
      _forwardingNotice = null;
    });
    try {
      final Map<String, dynamic> res = await ref
          .read(noboHttpProvider)
          .postJson('/api/inbound/line', <String, dynamic>{
            'action': 'save',
            'forwardingNumber': _forwarding.text.trim(),
          });
      final Object? config = res['config'];
      final Object? saved = config is Map<String, dynamic>
          ? config['forwardingNumber']
          : null;
      _forwardingNotice = saved is String && saved.isNotEmpty
          ? 'Saved. A call forwarded from $saved is answered as your business.'
          : 'Cleared. Forwarded calls can no longer be matched to your business.';
    } on NoboFailure catch (e) {
      _forwardingNotice = e.message;
    } catch (_) {
      _forwardingNotice = 'Could not save this number.';
    } finally {
      if (mounted) setState(() => _savingForwarding = false);
    }
  }

  Future<void> _pickCurrency() async {
    final String? choice = await _pickOption<String>(
      title: 'Business currency',
      options: _currencies,
      selected: _currency,
    );
    if (choice != null && mounted) setState(() => _currency = choice);
  }

  Future<void> _pickTimezone() async {
    final String? choice = await _pickOption<String>(
      title: 'Timezone & region',
      options: _timezones,
      selected: _timezone,
    );
    if (choice != null && mounted) setState(() => _timezone = choice);
  }

  Future<T?> _pickOption<T>({
    required String title,
    required List<({T value, String label})> options,
    required T selected,
  }) {
    return showNoboSheet<T>(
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
                    final ({T value, String label}) option = options[index];
                    final bool isSelected = option.value == selected;
                    return InkWell(
                      onTap: () => Navigator.of(sheetContext).pop(option.value),
                      child: Padding(
                        padding: const EdgeInsets.symmetric(
                          horizontal: NoboSpace.gutter,
                          vertical: NoboSpace.md,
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

  // --- Navigation ---------------------------------------------------------

  List<_SettingsCategory> get _categories => const <_SettingsCategory>[
    _SettingsCategory(
      title: 'Growth & Lead Capture',
      blurb: 'Where leads come from and what happens to them next',
      links: <_SettingsLink>[
        _SettingsLink(
          label: 'CRM & Pipeline',
          hint: 'Every lead, its stage and what happens next',
          icon: Icons.people_outline_rounded,
          route: Routes.crm,
        ),
        _SettingsLink(
          label: 'Forms & Registrations',
          hint: 'Webinar and event sign-ups, each one a lead',
          icon: Icons.assignment_outlined,
          route: Routes.profileForms,
          badge: 'New',
        ),
        _SettingsLink(
          label: 'Automations',
          hint: 'Follow-ups, drip sequences and AI calling',
          icon: Icons.account_tree_outlined,
          route: Routes.automations,
        ),
        _SettingsLink(
          label: 'WhatsApp Automation',
          hint: 'Templates, broadcasts and inbound replies',
          icon: Icons.chat_bubble_outline_rounded,
          route: Routes.whatsappAutomation,
        ),
        _SettingsLink(
          label: 'AI Qualification',
          hint: 'The WhatsApp question flows that qualify a lead, per campaign',
          icon: Icons.quiz_outlined,
          route: Routes.qualifying,
        ),
      ],
    ),
    _SettingsCategory(
      title: 'AI & Conversation',
      blurb: 'How the agent calls and books people',
      links: <_SettingsLink>[
        _SettingsLink(
          label: 'Nobo AI',
          hint: 'Talk to the agent and review what it has done',
          icon: Icons.smart_toy_outlined,
          route: Routes.nobogent,
        ),
        _SettingsLink(
          label: 'Voice Agent',
          hint: 'Voice, language and the script it speaks',
          icon: Icons.phone_in_talk_outlined,
          route: Routes.voiceAgent,
        ),
        _SettingsLink(
          label: 'Calendar & Booking',
          hint: 'Available slots and how bookings are confirmed',
          icon: Icons.calendar_month_outlined,
          route: Routes.profileCalendar,
        ),
      ],
    ),
    _SettingsCategory(
      title: 'Device & Calling',
      blurb: 'Your phone, your call log, your recordings',
      links: <_SettingsLink>[
        _SettingsLink(
          label: 'Call Recording Sync',
          hint: 'Attach the recordings your phone makes to the right lead',
          icon: Icons.mic_none_rounded,
          route: Routes.callRecordingSync,
          badge: 'New',
        ),
      ],
    ),
    _SettingsCategory(
      title: 'Brand & Content',
      blurb: 'What the AI is allowed to look like',
      links: <_SettingsLink>[
        _SettingsLink(
          label: 'Brand Kit',
          hint: 'Colour, artwork the AI copies, and the rules it follows',
          icon: Icons.palette_outlined,
          route: Routes.brandKit,
        ),
        _SettingsLink(
          label: 'Creation Automation',
          hint: 'What gets produced automatically, and when',
          icon: Icons.auto_awesome_outlined,
          route: Routes.creationAutomation,
        ),
        _SettingsLink(
          label: '5-Min Delivery Plan',
          hint: 'Which projects take turns in the creative and reel rotations',
          icon: Icons.event_repeat_outlined,
          route: Routes.deliveryPlan,
        ),
        _SettingsLink(
          label: 'Pipeline Stages',
          hint: 'Rename and reorder the stages your leads move through',
          icon: Icons.view_kanban_outlined,
          route: Routes.pipelineStages,
        ),
        _SettingsLink(
          label: 'Reference Library',
          hint: 'The artwork and swipes the AI is allowed to draw on',
          icon: Icons.collections_bookmark_outlined,
          route: Routes.referenceLibrary,
        ),
        _SettingsLink(
          label: 'Agent Skills',
          hint: 'What Nobo AI can do, and switch each skill on or off',
          icon: Icons.school_outlined,
          route: Routes.skills,
        ),
        _SettingsLink(
          label: 'Feed',
          hint: 'Post updates to your workspace feed',
          icon: Icons.dynamic_feed_outlined,
          route: Routes.feed,
        ),
        _SettingsLink(
          label: 'Profile Automation',
          hint: 'Automatic follow-ups and routine behaviour',
          icon: Icons.settings_suggest_outlined,
          route: Routes.profileAutomation,
        ),
        _SettingsLink(
          label: 'Audiences',
          hint: 'Saved groups of leads for campaigns',
          icon: Icons.groups_outlined,
          route: Routes.audiences,
        ),
      ],
    ),
    _SettingsCategory(
      title: 'Team & Accounts',
      blurb: 'Who can work the leads, and which accounts you manage',
      links: <_SettingsLink>[
        _SettingsLink(
          label: 'Team Management',
          hint: 'Agents, permissions and assignment',
          icon: Icons.group_outlined,
          route: Routes.team,
        ),
        _SettingsLink(
          label: 'Accounts',
          hint: 'Every client account and what is in it',
          icon: Icons.apartment_outlined,
          route: Routes.accounts,
        ),
        // The landing-page manager is deliberately absent: the AI agent builds
        // and maintains pages conversationally, so a second manual builder in
        // settings is two sources of truth for one job.
      ],
    ),
    _SettingsCategory(
      title: 'Billing & Usage',
      blurb: 'What you pay and what you have used',
      links: <_SettingsLink>[
        _SettingsLink(
          label: 'Subscription & Billing',
          hint: 'Plan, invoices and card',
          icon: Icons.credit_card_outlined,
          route: Routes.billing,
        ),
        _SettingsLink(
          label: 'Track Usage & Quotas',
          hint: 'Credits spent on images, video, calls and messages',
          icon: Icons.bar_chart_outlined,
          route: Routes.usage,
        ),
      ],
    ),
    _SettingsCategory(
      title: 'Activity, Notifications & Compliance',
      blurb: 'What happened, what to be told about, and the legal bits',
      links: <_SettingsLink>[
        _SettingsLink(
          label: 'Account Activity & Audit History',
          hint: 'Lead transfers, AI generations, launches and credits',
          icon: Icons.history_rounded,
          route: Routes.activityHistory,
        ),
        _SettingsLink(
          label: 'Notifications',
          hint: 'Which alerts reach you and where',
          icon: Icons.notifications_none_rounded,
          route: Routes.notifications,
          ownerOnly: false,
        ),
        _SettingsLink(
          label: 'Plugins & Integrations',
          hint: 'Webhooks and connections to other systems',
          icon: Icons.extension_outlined,
          route: Routes.plugins,
        ),
        _SettingsLink(
          label: 'Flagged Questions',
          hint: 'Answers the AI was unsure about',
          icon: Icons.help_outline_rounded,
          route: Routes.profileFlagged,
        ),
        _SettingsLink(
          label: 'Terms & Privacy Compliance',
          hint: 'The policy attached to every form and message',
          icon: Icons.shield_outlined,
          route: Routes.profileLegal,
        ),
      ],
    ),
  ];

  /// The native app talks to the same backend as the web dashboard, so a
  /// handoff URL is simply the live product.
  String _webUrl(String path) => 'https://nobogent.com$path';

  Future<void> _openWeb(String label, String path, {String? why}) async {
    final bool go = await showNoboConfirm(
      context: context,
      title: label,
      message:
          why ??
          'This page is part of the web dashboard and is not built into the app '
              'yet. It opens in your browser, signed in as you.',
      confirmLabel: 'Open in browser',
    );
    if (!go || !mounted) return;

    final Uri? uri = Uri.tryParse(_webUrl(path));
    if (uri == null) return;
    final bool ok = await launchUrl(uri, mode: LaunchMode.externalApplication);
    if (!ok && mounted) _snack('No browser app is available on this device.');
  }

  /// The settings pages are pushed pages with their own back buttons; the tab
  /// destinations are branches of the shell and have to be `go`ne to.
  void _go(String route) {
    if (route == Routes.crm ||
        route == Routes.nobogent ||
        route == Routes.whatsapp ||
        route == Routes.analytics) {
      context.go(route);
      return;
    }
    context.push(route);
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
        ),
      );
  }

  Future<void> _refresh() async {
    ref.invalidate(accountProvider);
    await ref.read(accountProvider.future).catchError((Object _) => null);
    if (!mounted) return;
    setState(() => _loadingDetails = true);
    await _loadDetails();
  }

  // --- Build --------------------------------------------------------------

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final NoboProfile? profile = ref.watch(accountProvider).value;
    final bool isOwner = profile?.isOwnerRole ?? true;
    final bool isSuperAdmin = profile?.role == 'super_admin';
    final bool isAgent = profile?.isFieldAgent ?? false;
    final int unread =
        (ref.watch(noticesProvider).value ?? const <NoticeSeed>[])
            .where((NoticeSeed n) => !n.read)
            .length;

    final List<_SettingsCategory> visible = _categories
        .map(
          (_SettingsCategory cat) => _SettingsCategory(
            title: cat.title,
            blurb: cat.blurb,
            links: cat.links
                .where((_SettingsLink l) => !l.ownerOnly || isOwner)
                .toList(growable: false),
          ),
        )
        .where((_SettingsCategory cat) => cat.links.isNotEmpty)
        .toList(growable: false);

    return RefreshIndicator(
      onRefresh: _refresh,
      color: c.primary,
      backgroundColor: c.surface,
      child: ListView(
        physics: const AlwaysScrollableScrollPhysics(),
        padding: EdgeInsets.zero,
        children: <Widget>[
          NoboPageHeader(
            eyebrow: 'Account',
            title: profile?.displayName ?? 'Profile',
            subtitle: 'Your account, your team and every setting in one place.',
            actions: <Widget>[
              NoboCircleAction(
                icon: Icons.refresh_rounded,
                onTap: () => unawaited(_refresh()),
                tooltip: 'Refresh profile',
              ),
              NoboCircleAction(
                icon: Icons.settings_outlined,
                onTap: () => _go(Routes.settings),
                tooltip: 'App settings',
              ),
            ],
          ),
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: NoboSpace.gutter),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                _accountCard(c, profile),
                const SizedBox(height: NoboSpace.sm),
                _creditsCard(c, profile, isOwner),
                const SizedBox(height: NoboSpace.base),

                // The way into every settings page.
                for (final _SettingsCategory category in visible) ...<Widget>[
                  _categoryCard(c, category),
                  const SizedBox(height: NoboSpace.md),
                ],

                _groupLabel(
                  c,
                  'Your profile',
                  'The name and photo your team sees',
                ),
                _personalCard(c, profile),

                _groupLabel(
                  c,
                  'Business details',
                  'What your pages, your catalogue and the AI use',
                ),
                _businessCard(
                  c,
                  profile: profile,
                  isOwner: isOwner,
                  isSuperAdmin: isSuperAdmin,
                  isAgent: isAgent,
                ),

                _groupLabel(
                  c,
                  'Workspace & presenter assets',
                  'Uploaded from the web dashboard',
                ),
                _assetsCard(c),

                _groupLabel(c, 'Notifications & email'),
                _notificationsCard(c, unread),

                _groupLabel(c, 'Integrations & more'),
                _moreCard(c, isSuperAdmin: isSuperAdmin),

                const SizedBox(height: NoboSpace.base),
                Center(
                  child: Text(
                    'Rows marked “Web” open that dashboard page in your browser '
                    '— they are not built into the app yet.',
                    textAlign: TextAlign.center,
                    style: NoboType.caption.copyWith(
                      color: c.inkTertiary,
                      fontSize: 11,
                      height: 1.5,
                    ),
                  ),
                ),
                const SizedBox(height: NoboSpace.md),
                _legalFooter(c),
                const SizedBox(height: NoboSpace.giant),
              ],
            ),
          ),
        ],
      ),
    );
  }

  // --- Header cards -------------------------------------------------------

  Widget _accountCard(NoboColors c, NoboProfile? profile) {
    return NoboCard(
      child: Row(
        children: <Widget>[
          NoboAvatar(
            name: profile?.displayName ?? 'Nobogent',
            // The business logo is what the web app shows here, and most owners
            // set a logo without ever setting a separate avatar — so the avatar
            // falls back to it rather than rendering initials beside a logo that
            // demonstrably exists.
            imageUrl: profile?.avatarUrl ?? profile?.logoUrl,
            size: 46,
          ),
          const SizedBox(width: NoboSpace.md),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Text(
                  profile?.displayName ?? 'Not signed in',
                  style: NoboType.subtitle.copyWith(color: c.ink),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
                if (profile?.email != null)
                  Text(
                    profile!.email!,
                    style: NoboType.caption.copyWith(color: c.inkSecondary),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                  ),
                const SizedBox(height: NoboSpace.sm),
                Wrap(
                  spacing: 5,
                  runSpacing: 5,
                  children: <Widget>[
                    if (profile != null)
                      NoboPill(
                        label: profile.workspaceName,
                        tone: NoboPillTone.neutral,
                        dense: true,
                      ),
                    if (profile != null)
                      NoboPill(
                        label: profile.role.toUpperCase(),
                        tone: NoboPillTone.brand,
                        dense: true,
                      ),
                    if (profile?.industry?.trim().isNotEmpty ?? false)
                      NoboPill(
                        label: profile!.industry!.replaceAll('_', ' '),
                        tone: NoboPillTone.accent,
                        dense: true,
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

  /// Two wallets, shown as two — the web app's comment is the reason: an
  /// account with AI credits left and no calling minutes looked funded right up
  /// to the moment the calls stopped.
  Widget _creditsCard(NoboColors c, NoboProfile? profile, bool isOwner) {
    final String plan = profile?.subscriptionPlan?.trim() ?? '';
    final String status = profile?.subscriptionStatus?.trim() ?? '';
    return NoboCard(
      color: c.primaryWash,
      border: false,
      padding: const EdgeInsets.fromLTRB(
        NoboSpace.base,
        NoboSpace.md,
        NoboSpace.base,
        NoboSpace.md,
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Expanded(
                child: _wallet(
                  c,
                  label: 'AI credits',
                  value: _amount(profile?.credits),
                  icon: Icons.bolt_rounded,
                  tone: c.credit,
                ),
              ),
              Container(width: 1, height: 30, color: c.border),
              const SizedBox(width: NoboSpace.md),
              Expanded(
                child: _wallet(
                  c,
                  label: 'Calling credits',
                  value: _amount(profile?.callingCredits),
                  icon: Icons.phone_in_talk_outlined,
                  tone: c.positive,
                ),
              ),
            ],
          ),
          const SizedBox(height: NoboSpace.sm),
          Wrap(
            spacing: 6,
            runSpacing: 6,
            crossAxisAlignment: WrapCrossAlignment.center,
            children: <Widget>[
              if (plan.isNotEmpty)
                NoboPill(
                  label: plan.toUpperCase(),
                  tone: NoboPillTone.brand,
                  dense: true,
                ),
              if (status.isNotEmpty)
                NoboPill(
                  label: status,
                  tone: status.toLowerCase() == 'active'
                      ? NoboPillTone.positive
                      : NoboPillTone.caution,
                  dense: true,
                ),
              if (isOwner) ...<Widget>[
                NoboButton(
                  label: 'Ledger',
                  size: NoboButtonSize.small,
                  variant: NoboButtonVariant.outline,
                  icon: Icons.receipt_long_outlined,
                  onPressed: () => _go(Routes.usage),
                ),
                NoboButton(
                  label: 'Buy credits',
                  size: NoboButtonSize.small,
                  icon: Icons.add_rounded,
                  onPressed: () => _go(Routes.billing),
                ),
              ],
            ],
          ),
        ],
      ),
    );
  }

  Widget _wallet(
    NoboColors c, {
    required String label,
    required String value,
    required IconData icon,
    required Color tone,
  }) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Row(
          children: <Widget>[
            Icon(icon, size: 11, color: tone),
            const SizedBox(width: 4),
            Flexible(
              child: Text(
                label.toUpperCase(),
                style: NoboType.micro.copyWith(
                  color: c.inkSecondary,
                  fontSize: 9.5,
                  letterSpacing: 0.5,
                ),
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
              ),
            ),
          ],
        ),
        Text(
          value,
          style: NoboType.numeric(NoboType.headline)
              .copyWith(color: c.ink, fontWeight: FontWeight.w700),
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
        ),
      ],
    );
  }

  /// Credits, without a trailing `.0` and without inventing paise.
  String _amount(double? value) {
    final double amount = value ?? 0;
    final String text = amount == amount.roundToDouble()
        ? amount.toStringAsFixed(0)
        : amount.toStringAsFixed(2);
    return _grouped(text);
  }

  /// `1840` → `1,840`, leaving any decimal part alone.
  String _grouped(String text) {
    final int dot = text.indexOf('.');
    final String wholePart = dot < 0 ? text : text.substring(0, dot);
    final String rest = dot < 0 ? '' : text.substring(dot);
    final StringBuffer out = StringBuffer();
    for (int i = 0; i < wholePart.length; i++) {
      if (i > 0 && (wholePart.length - i) % 3 == 0) out.write(',');
      out.write(wholePart[i]);
    }
    return '$out$rest';
  }

  // --- The settings index -------------------------------------------------

  Widget _categoryCard(NoboColors c, _SettingsCategory category) {
    final String id = category.title;
    final bool collapsed = _collapsed[id] ?? false;

    return NoboCard(
      padding: EdgeInsets.zero,
      child: Column(
        children: <Widget>[
          InkWell(
            onTap: () => unawaited(_toggle(id)),
            child: Padding(
              padding: const EdgeInsets.fromLTRB(
                NoboSpace.base,
                NoboSpace.md,
                NoboSpace.md,
                NoboSpace.md,
              ),
              child: Row(
                children: <Widget>[
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: <Widget>[
                        Row(
                          children: <Widget>[
                            Flexible(
                              child: Text(
                                category.title,
                                style: NoboType.bodyStrong.copyWith(
                                  color: c.ink,
                                  fontWeight: FontWeight.w700,
                                ),
                              ),
                            ),
                            const SizedBox(width: 6),
                            Container(
                              padding: const EdgeInsets.symmetric(
                                horizontal: 6,
                                vertical: 1,
                              ),
                              decoration: BoxDecoration(
                                color: c.surfaceSunken,
                                borderRadius: NoboRadius.rPill,
                              ),
                              child: Text(
                                '${category.links.length}',
                                style: NoboType.caption.copyWith(
                                  color: c.inkSecondary,
                                  fontSize: 10,
                                  fontWeight: FontWeight.w700,
                                ),
                              ),
                            ),
                          ],
                        ),
                        Text(
                          category.blurb,
                          style: NoboType.caption.copyWith(
                            color: c.inkTertiary,
                            fontSize: 11,
                          ),
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                        ),
                      ],
                    ),
                  ),
                  AnimatedRotation(
                    turns: collapsed ? -0.25 : 0,
                    duration: NoboMotion.fast,
                    child: Icon(
                      Icons.expand_more_rounded,
                      size: 18,
                      color: c.inkTertiary,
                    ),
                  ),
                ],
              ),
            ),
          ),
          if (!collapsed) ...<Widget>[
            Divider(height: 1, color: c.hairline),
            for (int i = 0; i < category.links.length; i++) ...<Widget>[
              if (i > 0)
                Divider(height: 1, color: c.hairline, indent: NoboSpace.base),
              _linkRow(c, category.links[i]),
            ],
          ],
        ],
      ),
    );
  }

  Widget _linkRow(NoboColors c, _SettingsLink link) {
    final bool isNative = link.route != null;
    final String? route = link.route;
    return InkWell(
      onTap: route == null ? null : () => _go(route),
      child: Padding(
        padding: const EdgeInsets.symmetric(
          horizontal: NoboSpace.base,
          vertical: NoboSpace.md,
        ),
        child: Row(
          children: <Widget>[
            Container(
              padding: const EdgeInsets.all(8),
              decoration: BoxDecoration(
                color: c.surfaceSunken,
                borderRadius: BorderRadius.circular(NoboRadius.md),
              ),
              child: Icon(link.icon, size: 17, color: c.inkSecondary),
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
                          link.label,
                          style: NoboType.body.copyWith(
                            color: c.ink,
                            fontWeight: FontWeight.w600,
                          ),
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                        ),
                      ),
                      if (link.badge != null) ...<Widget>[
                        const SizedBox(width: 6),
                        Container(
                          padding: const EdgeInsets.symmetric(
                            horizontal: 5,
                            vertical: 1,
                          ),
                          decoration: BoxDecoration(
                            color: c.primaryWash,
                            borderRadius: NoboRadius.rPill,
                          ),
                          child: Text(
                            link.badge!.toUpperCase(),
                            style: NoboType.micro.copyWith(
                              color: c.primary,
                              fontSize: 8,
                              letterSpacing: 0.5,
                            ),
                          ),
                        ),
                      ],
                    ],
                  ),
                  Text(
                    link.hint,
                    style: NoboType.caption.copyWith(
                      color: c.inkTertiary,
                      fontSize: 11,
                      height: 1.35,
                    ),
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                  ),
                ],
              ),
            ),
            const SizedBox(width: NoboSpace.sm),
            if (!isNative)
              Padding(
                padding: const EdgeInsets.only(right: 2),
                child: Icon(
                  Icons.open_in_new_rounded,
                  size: 12,
                  color: c.inkTertiary,
                ),
              ),
            Text(
              isNative ? 'Open' : 'Web',
              style: NoboType.caption.copyWith(
                color: c.inkTertiary,
                fontSize: 10,
                fontWeight: FontWeight.w700,
              ),
            ),
          ],
        ),
      ),
    );
  }

  // --- Detail cards -------------------------------------------------------

  /// A micro eyebrow with an optional one-line explanation. Deliberately not a
  /// heading: this page is a list of settings, and a 17px title above every card
  /// is what made the first port read as cluttered.
  Widget _groupLabel(NoboColors c, String title, [String? hint]) {
    return Padding(
      padding: const EdgeInsets.only(
        top: NoboSpace.lg,
        bottom: NoboSpace.sm,
        left: 2,
      ),
      child: Row(
        children: <Widget>[
          // Flexible + ellipsis: the label is tracked uppercase and a raised text
          // size must shorten it rather than overflow the row.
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
                hint,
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

  Widget _personalCard(NoboColors c, NoboProfile? profile) {
    return NoboCard(
      padding: EdgeInsets.zero,
      child: Column(
        children: <Widget>[
          InkWell(
            onTap: () => unawaited(
              _openWeb(
                'Profile photo',
                _webProfilePath,
                why:
                    'Your photo is uploaded from the web dashboard, which is not '
                    'built into the app yet. It opens in your browser, signed in '
                    'as you.',
              ),
            ),
            child: Padding(
              padding: const EdgeInsets.all(NoboSpace.md),
              child: Row(
                children: <Widget>[
                  NoboAvatar(
                    name: profile?.displayName ?? 'Nobogent',
                    imageUrl: _avatarUrl ?? profile?.avatarUrl,
                    size: 40,
                  ),
                  const SizedBox(width: NoboSpace.md),
                  Expanded(
                    child: Text(
                      _avatarUrl == null
                          ? 'Add a profile photo'
                          : 'Change your profile photo',
                      style: NoboType.body.copyWith(
                        color: c.ink,
                        fontWeight: FontWeight.w600,
                      ),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                  ),
                  Icon(
                    Icons.open_in_new_rounded,
                    size: 13,
                    color: c.inkTertiary,
                  ),
                ],
              ),
            ),
          ),
          Divider(height: 1, color: c.hairline),
          Padding(
            padding: const EdgeInsets.all(NoboSpace.md),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                NoboTextField(
                  controller: _fullName,
                  label: 'Your full name',
                  hint: 'e.g. John Doe',
                  textCapitalization: TextCapitalization.words,
                  onSubmitted: (_) => unawaited(_saveName()),
                ),
                const SizedBox(height: NoboSpace.sm),
                Align(
                  alignment: Alignment.centerRight,
                  child: NoboButton(
                    label: 'Save name',
                    size: NoboButtonSize.small,
                    icon: Icons.check_rounded,
                    loading: _savingName,
                    onPressed: _savingName
                        ? null
                        : () => unawaited(_saveName()),
                  ),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }

  Widget _businessCard(
    NoboColors c, {
    required NoboProfile? profile,
    required bool isOwner,
    required bool isSuperAdmin,
    required bool isAgent,
  }) {
    final bool editable = !isAgent && profile != null;

    return NoboCard(
      padding: EdgeInsets.zero,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          if (isAgent)
            Padding(
              padding: const EdgeInsets.only(
                top: NoboSpace.md,
                left: NoboSpace.md,
                right: NoboSpace.md,
              ),
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Icon(Icons.info_outline_rounded, size: 14, color: c.caution),
                  const SizedBox(width: NoboSpace.sm),
                  Expanded(
                    child: Text(
                      'You are viewing your agency’s branding. Editing is '
                      'disabled for agent accounts.',
                      style: NoboType.caption.copyWith(
                        color: c.inkSecondary,
                        fontSize: 10.5,
                        height: 1.35,
                      ),
                    ),
                  ),
                ],
              ),
            ),
          Padding(
            padding: const EdgeInsets.fromLTRB(
              NoboSpace.md,
              NoboSpace.md,
              NoboSpace.md,
              NoboSpace.md,
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                if (_loadingDetails)
                  Padding(
                    padding: const EdgeInsets.only(bottom: NoboSpace.md),
                    child: Text(
                      'Loading your saved details…',
                      style: NoboType.caption.copyWith(color: c.inkTertiary),
                    ),
                  ),
                if (_detailsError != null)
                  Padding(
                    padding: const EdgeInsets.only(bottom: NoboSpace.md),
                    child: Row(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: <Widget>[
                        Icon(
                          Icons.cloud_off_rounded,
                          size: 14,
                          color: c.caution,
                        ),
                        const SizedBox(width: NoboSpace.sm),
                        Expanded(
                          child: Text(
                            _detailsError!,
                            style: NoboType.caption.copyWith(
                              color: c.inkSecondary,
                              fontSize: 10.5,
                              height: 1.35,
                            ),
                          ),
                        ),
                      ],
                    ),
                  ),
                _field(
                  c,
                  'Business name',
                  _businessName,
                  enabled: editable,
                  capitalization: TextCapitalization.words,
                ),
                _field(
                  c,
                  'Contact number',
                  _contact,
                  enabled: editable,
                  keyboardType: TextInputType.phone,
                ),
                _field(c, 'Address', _address, enabled: editable),
                _field(
                  c,
                  'Notification email',
                  _notificationEmail,
                  enabled: editable,
                  keyboardType: TextInputType.emailAddress,
                  hint: 'Lead alerts and daily reports',
                ),
                _field(
                  c,
                  'Personal WhatsApp number',
                  _whatsapp,
                  enabled: editable,
                  keyboardType: TextInputType.phone,
                  hint: 'For the Nobogent WhatsApp assistant',
                ),
                if (isOwner) ...<Widget>[
                  Padding(
                    padding: const EdgeInsets.only(bottom: NoboSpace.sm),
                    child: Text(
                      'PUBLIC SOCIAL LINKS',
                      style: NoboType.micro.copyWith(
                        color: c.inkTertiary,
                        fontSize: 9.5,
                      ),
                    ),
                  ),
                  _field(
                    c,
                    'Facebook',
                    _facebook,
                    enabled: editable,
                    keyboardType: TextInputType.url,
                    hint: 'https://facebook.com/…',
                  ),
                  _field(
                    c,
                    'Instagram',
                    _instagram,
                    enabled: editable,
                    keyboardType: TextInputType.url,
                    hint: 'https://instagram.com/…',
                  ),
                ],
                _field(
                  c,
                  'Business description',
                  _description,
                  enabled: editable,
                  maxLines: 2,
                  hint: 'Shown on your public catalogue',
                ),
                _field(
                  c,
                  'Business info (AI context)',
                  _aiContext,
                  enabled: editable,
                  maxLines: 3,
                  hint:
                      'Audience, pricing and what makes you different — this '
                      'is what the AI writes from',
                ),
                _field(
                  c,
                  'Image & video style prompt',
                  _stylePrompt,
                  enabled: editable,
                  maxLines: 2,
                  hint: 'e.g. cinematic lighting, hyper-realistic',
                ),
                _pickerRow(
                  c,
                  label: 'Business currency',
                  value: _labelFor(_currencies, _currency),
                  onTap: editable ? () => unawaited(_pickCurrency()) : null,
                ),
                if (isSuperAdmin)
                  _pickerRow(
                    c,
                    label: 'Timezone & region',
                    value: _labelFor(_timezones, _timezone),
                    onTap: editable ? () => unawaited(_pickTimezone()) : null,
                  ),
                _field(
                  c,
                  'Inbound call forwarding number',
                  _forwarding,
                  enabled: editable,
                  keyboardType: TextInputType.phone,
                  hint: 'The number your customers already dial',
                ),
                Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Icon(
                      Icons.phone_in_talk_outlined,
                      size: 13,
                      color: c.inkTertiary,
                    ),
                    const SizedBox(width: 6),
                    Expanded(
                      child: Text(
                        'Forward this number to the Nobogent line so an '
                        'incoming call is recognised as yours — the AI then '
                        'answers as your business.',
                        style: NoboType.caption.copyWith(
                          color: c.inkTertiary,
                          fontSize: 10,
                          height: 1.35,
                        ),
                      ),
                    ),
                  ],
                ),
                if (_forwardingNotice != null)
                  Padding(
                    padding: const EdgeInsets.only(top: 6),
                    child: Text(
                      _forwardingNotice!,
                      style: NoboType.caption.copyWith(
                        color: c.inkSecondary,
                        fontSize: 10.5,
                        height: 1.35,
                      ),
                    ),
                  ),
                const SizedBox(height: NoboSpace.sm),
                Align(
                  alignment: Alignment.centerRight,
                  child: NoboButton(
                    label: 'Save number',
                    size: NoboButtonSize.small,
                    variant: NoboButtonVariant.outline,
                    icon: Icons.phone_forwarded_outlined,
                    loading: _savingForwarding,
                    onPressed: editable && !_savingForwarding
                        ? () => unawaited(_saveForwarding())
                        : null,
                  ),
                ),
              ],
            ),
          ),
          if (!isAgent) ...<Widget>[
            Divider(height: 1, color: c.hairline),
            Padding(
              padding: const EdgeInsets.all(NoboSpace.md),
              child: NoboButton(
                label: 'Save profile details',
                icon: Icons.save_outlined,
                expand: true,
                loading: _savingDetails,
                onPressed: editable && !_savingDetails
                    ? () => unawaited(_saveDetails())
                    : null,
              ),
            ),
          ],
        ],
      ),
    );
  }

  Widget _field(
    NoboColors c,
    String label,
    TextEditingController controller, {
    bool enabled = true,
    int maxLines = 1,
    String? hint,
    TextInputType? keyboardType,
    TextCapitalization capitalization = TextCapitalization.sentences,
  }) {
    return Padding(
      padding: const EdgeInsets.only(bottom: NoboSpace.md),
      child: NoboTextField(
        controller: controller,
        label: label,
        hint: hint,
        enabled: enabled,
        maxLines: maxLines,
        keyboardType: keyboardType,
        textCapitalization: capitalization,
      ),
    );
  }

  Widget _pickerRow(
    NoboColors c, {
    required String label,
    required String value,
    required VoidCallback? onTap,
  }) {
    return Padding(
      padding: const EdgeInsets.only(bottom: NoboSpace.md),
      child: InkWell(
        onTap: onTap,
        borderRadius: NoboRadius.rMd,
        child: Container(
          padding: const EdgeInsets.symmetric(
            horizontal: NoboSpace.md,
            vertical: NoboSpace.sm,
          ),
          decoration: BoxDecoration(
            color: c.surfaceSunken,
            borderRadius: NoboRadius.rMd,
          ),
          child: Row(
            children: <Widget>[
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Text(
                      label.toUpperCase(),
                      style: NoboType.micro.copyWith(
                        color: c.inkTertiary,
                        fontSize: 9.5,
                      ),
                    ),
                    Text(
                      value,
                      style: NoboType.body.copyWith(color: c.ink),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                  ],
                ),
              ),
              if (onTap != null)
                Icon(Icons.expand_more_rounded, size: 16, color: c.inkTertiary),
            ],
          ),
        ),
      ),
    );
  }

  String _labelFor(List<({String value, String label})> options, String value) {
    for (final ({String value, String label}) option in options) {
      if (option.value == value) return option.label;
    }
    return value;
  }

  /// The web page's five upload tiles: logo, avatar photo, avatar voice, the
  /// reference video and the video voice. They are a browser flow (the upload
  /// goes to R2 through a signed route and then through AI analysis), so each row
  /// says what is set and offers the honest hand-off.
  Widget _assetsCard(NoboColors c) {
    final List<({IconData icon, String label, String hint, String? url})>
    assets = <({IconData icon, String label, String hint, String? url})>[
      (
        icon: Icons.image_outlined,
        label: 'Brand logo',
        hint: 'Landing pages and creatives',
        url: _logoUrl,
      ),
      (
        icon: Icons.person_outline_rounded,
        label: 'Avatar photo',
        hint: 'The presenter the AI animates',
        url: _avatarUrl,
      ),
      (
        icon: Icons.mic_none_rounded,
        label: 'Avatar voice',
        hint: 'Up to 15s MP3 or WAV',
        url: _avatarAudioUrl,
      ),
      (
        icon: Icons.movie_outlined,
        label: 'Reference video',
        hint: 'What the AI copies for video',
        url: _characterUrl,
      ),
      (
        icon: Icons.graphic_eq_rounded,
        label: 'Video voice',
        hint: 'Up to 15s MP3 or WAV',
        url: _characterAudioUrl,
      ),
    ];

    return NoboCard(
      padding: EdgeInsets.zero,
      child: Column(
        children: <Widget>[
          for (int i = 0; i < assets.length; i++) ...<Widget>[
            if (i > 0)
              Divider(height: 1, color: c.hairline, indent: NoboSpace.base),
            _row(
              c,
              icon: assets[i].icon,
              label: assets[i].label,
              hint: assets[i].hint,
              trailing: NoboPill(
                label: assets[i].url == null ? 'Empty' : 'Set',
                tone: assets[i].url == null
                    ? NoboPillTone.neutral
                    : NoboPillTone.positive,
                dense: true,
              ),
              web: true,
              onTap: () => unawaited(
                _openWeb(
                  assets[i].label,
                  _webProfilePath,
                  why:
                      'Presenters and logos are uploaded from the web dashboard, '
                      'which is not built into the app yet. It opens in your '
                      'browser, signed in as you.',
                ),
              ),
            ),
          ],
        ],
      ),
    );
  }

  Widget _notificationsCard(NoboColors c, int unread) {
    return NoboCard(
      padding: EdgeInsets.zero,
      child: Column(
        children: <Widget>[
          Padding(
            padding: const EdgeInsets.fromLTRB(
              NoboSpace.base,
              NoboSpace.sm,
              NoboSpace.sm,
              NoboSpace.sm,
            ),
            child: Row(
              children: <Widget>[
                Icon(
                  Icons.mark_email_read_outlined,
                  size: 16,
                  color: c.inkTertiary,
                ),
                const SizedBox(width: NoboSpace.md),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      Text(
                        'Daily EOD report email',
                        style: NoboType.body.copyWith(
                          color: c.ink,
                          fontWeight: FontWeight.w600,
                        ),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                      ),
                      Text(
                        'Daily metrics and leads analysis',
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
                Switch.adaptive(
                  value: _eodReport,
                  onChanged: (bool value) => unawaited(_setEodReport(value)),
                ),
              ],
            ),
          ),
          Divider(height: 1, color: c.hairline, indent: NoboSpace.base),
          _row(
            c,
            icon: Icons.notifications_none_rounded,
            label: 'Notifications & alerts',
            hint: 'Follow-up reminders, assignments and system alerts',
            trailing: unread > 0
                ? NoboPill(
                    label: '$unread unread',
                    tone: NoboPillTone.brand,
                    dense: true,
                  )
                : null,
            onTap: () => _go(Routes.notifications),
          ),
        ],
      ),
    );
  }

  /// The handful of destinations the web page carries that have no native screen.
  /// Everything else on that page is already a row in the index above, and
  /// listing it twice was exactly the clutter this pass is meant to remove.
  Widget _moreCard(NoboColors c, {required bool isSuperAdmin}) {
    return NoboCard(
      padding: EdgeInsets.zero,
      child: Column(
        children: <Widget>[
          _row(
            c,
            icon: Icons.facebook_outlined,
            label: 'Meta integrations',
            hint: 'Pages, ad account and pixel',
            web: true,
            onTap: () => unawaited(
              _openWeb(
                'Meta integrations',
                _webProfilePath,
                why:
                    'Connecting Facebook and Instagram needs the Meta sign-in '
                    'flow, which is web only. It opens in your browser, signed in '
                    'as you.',
              ),
            ),
          ),
          Divider(height: 1, color: c.hairline, indent: NoboSpace.base),
          _row(
            c,
            icon: Icons.work_outline_rounded,
            label: 'LinkedIn integration',
            hint: 'Post updates as yourself or a company page',
            web: true,
            onTap: () => unawaited(
              _openWeb(
                'LinkedIn integration',
                _webProfilePath,
                why:
                    'Connecting LinkedIn needs its own sign-in flow, which is web '
                    'only. It opens in your browser, signed in as you.',
              ),
            ),
          ),
          Divider(height: 1, color: c.hairline, indent: NoboSpace.base),
          _row(
            c,
            icon: Icons.quiz_outlined,
            label: 'AI qualification questions',
            hint: 'The criteria the agent qualifies a lead on',
            web: false,
            onTap: () => _go(Routes.qualifying),
          ),
          if (isSuperAdmin) ...<Widget>[
            Divider(height: 1, color: c.hairline, indent: NoboSpace.base),
            _row(
              c,
              icon: Icons.support_agent_rounded,
              label: 'Inbound receptionist test',
              hint: 'Forward a phone and hear the AI answer',
              web: true,
              onTap: () => unawaited(
                _openWeb(
                  'Inbound receptionist test',
                  '/dashboard/inbound-demo',
                ),
              ),
            ),
            Divider(height: 1, color: c.hairline, indent: NoboSpace.base),
            _row(
              c,
              icon: Icons.phone_callback_outlined,
              label: 'AI call demo studio',
              hint: 'Live calling studio for prospects',
              web: true,
              onTap: () => unawaited(
                _openWeb('AI call demo studio', '/dashboard/ai-call-demo'),
              ),
            ),
            Divider(height: 1, color: c.hairline, indent: NoboSpace.base),
            _row(
              c,
              icon: Icons.audio_file_outlined,
              label: 'Gemini TTS pipeline',
              hint: 'Speech pipeline preview',
              web: true,
              onTap: () => unawaited(
                _openWeb(
                  'Gemini TTS pipeline',
                  '/dashboard/gemini-tts-flash-demo',
                ),
              ),
            ),
          ],
        ],
      ),
    );
  }

  /// The dense row every detail card is built from.
  Widget _row(
    NoboColors c, {
    required IconData icon,
    required String label,
    String? hint,
    Widget? trailing,
    bool web = false,
    VoidCallback? onTap,
  }) {
    return InkWell(
      onTap: onTap,
      child: Padding(
        padding: const EdgeInsets.symmetric(
          horizontal: NoboSpace.base,
          vertical: NoboSpace.md,
        ),
        child: Row(
          children: <Widget>[
            Icon(icon, size: 16, color: c.inkTertiary),
            const SizedBox(width: NoboSpace.md),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Text(
                    label,
                    style: NoboType.body.copyWith(
                      color: c.ink,
                      fontWeight: FontWeight.w600,
                    ),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                  ),
                  if (hint != null)
                    Text(
                      hint,
                      style: NoboType.caption.copyWith(
                        color: c.inkTertiary,
                        fontSize: 10.5,
                        height: 1.3,
                      ),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                ],
              ),
            ),
            const SizedBox(width: NoboSpace.sm),
            if (trailing != null) trailing,
            if (onTap != null)
              Padding(
                padding: const EdgeInsets.only(left: 4),
                child: Icon(
                  web ? Icons.open_in_new_rounded : Icons.chevron_right_rounded,
                  size: web ? 13 : 17,
                  color: c.inkTertiary,
                ),
              ),
          ],
        ),
      ),
    );
  }

  Widget _legalFooter(NoboColors c) {
    Widget link(String label, String path) {
      return InkWell(
        onTap: () => unawaited(_launchExternal('https://nobogent.com$path')),
        borderRadius: NoboRadius.rXs,
        child: Padding(
          padding: const EdgeInsets.symmetric(
            horizontal: 4,
            vertical: NoboSpace.xs,
          ),
          child: Text(
            label,
            style: NoboType.caption.copyWith(
              color: c.inkTertiary,
              fontSize: 10.5,
              fontWeight: FontWeight.w600,
            ),
          ),
        ),
      );
    }

    return Wrap(
      alignment: WrapAlignment.center,
      crossAxisAlignment: WrapCrossAlignment.center,
      spacing: 2,
      children: <Widget>[
        link('Privacy policy', '/privacy-policy'),
        Text('·', style: NoboType.caption.copyWith(color: c.inkTertiary)),
        link('Refund policy', '/refund-policy'),
        Text('·', style: NoboType.caption.copyWith(color: c.inkTertiary)),
        link('Terms of service', '/terms-and-conditions'),
      ],
    );
  }

  Future<void> _launchExternal(String url) async {
    final Uri? uri = Uri.tryParse(url);
    if (uri == null) return;
    final bool ok = await launchUrl(uri, mode: LaunchMode.externalApplication);
    if (!ok && mounted) _snack('No browser app is available on this device.');
  }
}
