import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:nobogent_mobile/core/platform/nobo_platform.dart';
import 'package:nobogent_mobile/core/ui/navigation.dart';
import 'package:nobogent_mobile/features/pwa/agent_screen.dart';
import 'package:nobogent_mobile/features/crm/crm_screen.dart';
import 'package:nobogent_mobile/features/pwa/analytics_screen.dart';
import 'package:nobogent_mobile/features/pwa/ads_screen.dart';
import 'package:nobogent_mobile/features/pwa/assets_screen.dart';
import 'package:nobogent_mobile/features/pwa/gbp_screens.dart';
import 'package:nobogent_mobile/features/pwa/catalog_screen.dart';
import 'package:nobogent_mobile/features/pwa/creation_screen.dart';
import 'package:nobogent_mobile/features/pwa/notifications_screen.dart';
import 'package:nobogent_mobile/features/pwa/whatsapp_screen.dart';
import 'package:nobogent_mobile/features/settings/profile_hub_screen.dart';
import 'package:nobogent_mobile/features/settings/onboarding_qualifying_screens.dart';

import '../helpers/pump_app.dart';

/// Every primary screen must lay out cleanly on every supported device size, on
/// both platforms, in both themes, and at increased Dynamic Type — with no
/// RenderFlex overflow and no clipping exception.
void main() {
  final List<({String name, Widget Function() build})> screens =
      <({String name, Widget Function() build})>[
        (name: 'Analytics', build: AnalyticsScreen.new),
        (name: 'Catalog', build: CatalogScreen.new),
        (name: 'Assets', build: AssetsScreen.new),
        (name: 'Business/CRM', build: CrmScreen.new),
        (name: 'Creation', build: CreationScreen.new),
        (name: 'Nobogent', build: AgentScreen.new),
        (name: 'Notifications', build: NotificationsScreen.new),
        (name: 'Ads', build: AdsScreen.new),
        (name: 'WhatsApp', build: WhatsAppScreen.new),
        (name: 'GBP Suite', build: GbpScreen.new),
        (name: 'GBP Audit', build: GbpAuditScreen.new),
        // The profile hub is the densest screen in the app — collapsible
        // categories of rows above an account card and a long details form — and
        // it has already shipped one Row overflow at 1.3x Dynamic Type. Covering
        // it here means that regression cannot come back.
        //
        // `CallRecordingSyncScreen` is deliberately NOT in this list. It reaches
        // `WorkspaceRepository` (for the lead list it matches recordings against),
        // which in a test with no Supabase configured builds the detached fallback
        // client — and that client starts auth timers the harness reports as
        // "Pending timers". The screen is exercised on a real device instead; see
        // docs/CALL_RECORDING_SYNC.md.
        (name: 'Profile hub', build: ProfileHubScreen.new),
        // The three long setup surfaces. They are formula-heavy forms, which is
        // exactly the shape that overflows at 1.3x type — Onboarding already
        // shipped one 44px right-edge overflow that these tests caught.
        (name: 'Onboarding', build: OnboardingScreen.new),
        (name: 'Qualifying', build: QualifyingScreen.new),
        (name: 'Delivery plan', build: DeliveryPlanScreen.new),
      ];

  for (final ({String name, Widget Function() build}) screen in screens) {
    group('${screen.name} screen', () {
      noboTestWidgets('renders on every Android size', (
        WidgetTester tester,
      ) async {
        for (final Size size in Devices.android) {
          await pumpNobo(
            tester,
            screen.build(),
            size: size,
            platform: NoboPlatformKind.android,
          );
          expectNoLayoutError(tester);
        }
      });

      noboTestWidgets('renders on every iPhone size', (
        WidgetTester tester,
      ) async {
        for (final Size size in Devices.ios) {
          await pumpNobo(
            tester,
            screen.build(),
            size: size,
            platform: NoboPlatformKind.ios,
          );
          expectNoLayoutError(tester);
        }
      });

      noboTestWidgets('renders in dark mode', (WidgetTester tester) async {
        await pumpNobo(
          tester,
          screen.build(),
          brightness: Brightness.dark,
          platform: NoboPlatformKind.android,
        );
        expectNoLayoutError(tester);
      });

      noboTestWidgets('survives 1.3x Dynamic Type on the smallest device', (
        WidgetTester tester,
      ) async {
        await pumpNobo(
          tester,
          screen.build(),
          size: Devices.iphoneSmall,
          platform: NoboPlatformKind.ios,
          textScale: 1.3,
        );
        expectNoLayoutError(tester);
      });
    });
  }

  group('navigation', () {
    noboTestWidgets('the bar is five destinations and the rest live in Account', (
      WidgetTester tester,
    ) async {
      // The phone bar is five fixed destinations. The web app's eleven-tab
      // scrolling bar is deliberately NOT reproduced: on a 360dp screen most of
      // it is off the edge, so the section you are in is usually invisible.
      expect(noboDestinations.length, 5);
      expect(
        noboDestinations.map((NoboDestination d) => d.label).toList(),
        <String>['Home', 'Catalogue', 'NOBO AI', 'CRM', 'Account'],
      );

      // Account is an action, not a route.
      final NoboDestination account = noboDestinations.last;
      expect(account.opensAccountDrawer, isTrue);
      expect(account.branchIndex, -1);

      // NOBO AI is the emphasised centre action.
      final NoboDestination ai = noboDestinations[2];
      expect(ai.emphasised, isTrue);
      expect(ai.badge, 'Alpha');

      // Everything else must be reachable from the drawer, and every drawer entry
      // must point at a real branch (never -1, which is the Account action).
      expect(accountDrawerDestinations, isNotEmpty);
      for (final NoboDestination d in accountDrawerDestinations) {
        expect(d.branchIndex, isNot(-1), reason: '${d.label} has no branch');
        expect(d.opensAccountDrawer, isFalse);
      }

      // Every branch the router keeps must be exposed exactly once, in one place
      // or the other — otherwise a screen exists that nothing can reach.
      final Set<int> exposed = <int>{
        for (final NoboDestination d in noboDestinations)
          if (d.branchIndex >= 0) d.branchIndex,
        for (final NoboDestination d in accountDrawerDestinations) d.branchIndex,
      };
      expect(exposed, <int>{0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10});
    });

    noboTestWidgets('renders the five-destination bottom bar', (
      WidgetTester tester,
    ) async {
      await pumpNobo(
        tester,
        Scaffold(
          body: const SizedBox.shrink(),
          bottomNavigationBar: NoboBottomNav(
            destinations: noboDestinations,
            selectedBranchIndex: 3,
            accountOpen: false,
            onBranchSelected: (_) {},
            onAccountTap: () {},
          ),
        ),
        platform: NoboPlatformKind.android,
      );
      expectNoLayoutError(tester);
      // The whole point of the redesign: all five are always on screen, so none
      // of them can be off the edge of a 360dp bar.
      expect(find.text('Home'), findsOneWidget);
      expect(find.text('Catalogue'), findsOneWidget);
      expect(find.text('NOBO AI'), findsOneWidget);
      expect(find.text('CRM'), findsOneWidget);
      expect(find.text('Account'), findsOneWidget);
    });
  });
}
