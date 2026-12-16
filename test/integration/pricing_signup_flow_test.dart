import 'package:material_ui/material_ui.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integrity_studio_ai/config/content.dart';
import 'package:integrity_studio_ai/pages/pricing_page.dart';
import 'package:integrity_studio_ai/pages/signup_page.dart';
import 'package:integrity_studio_ai/services/auth0_service.dart';
import 'package:integrity_studio_ai/services/content_loader.dart';
import 'package:integrity_studio_ai/widgets/common/buttons.dart';
import 'package:integrity_studio_ai/widgets/common/cards.dart';
import '../helpers/fake_auth0_browser.dart';
import 'helpers/integration_test_helpers.dart';

/// Integration tests for pricing to signup flow.
///
/// Tests the complete user journey:
/// 1. View pricing page
/// 2. Toggle annual/monthly billing
/// 3. Click tier CTA
/// 4. Verify correct tier passed to signup
void main() {
  final pricingTiers = AppContent.pricing.tiers;
  late FakeAuth0Browser browser;

  Finder pricingCardFor(PricingTierContent tier) => find.byWidgetPredicate(
        (widget) => widget is PricingCard && widget.tier == tier.name,
      );

  Future<void> tapTierCta(WidgetTester tester, PricingTierContent tier) async {
    final cta = find.descendant(
      of: pricingCardFor(tier),
      matching: find.text(tier.ctaText),
    );
    await tester.ensureVisible(cta);
    await tester.pumpAndSettle();
    await tester.tap(cta);
    await tester.pumpAndSettle();
  }

  setUp(() {
    suppressOverflowErrors();
    browser = FakeAuth0Browser();
    Auth0Service.setForTesting(browser: browser);
  });

  tearDown(() {
    Auth0Service.resetForTesting();
    restoreErrorHandler();
  });

  group('Pricing Page Display', () {
    testWidgets('pricing page renders correctly', (tester) async {
      setDesktopSize(tester);

      await tester.pumpWidget(
        MaterialApp(
          home: PricingPage(
            onBack: () {},
            onShowCookieSettings: () {},
          ),
        ),
      );
      await pumpFrames(tester, frames: 20);

      expect(find.byType(PricingPage), findsOneWidget);
    });

    testWidgets('every pricing tier renders its name and annual price from content',
        (tester) async {
      setDesktopSize(tester);

      await tester.pumpWidget(
        MaterialApp(
          home: PricingPage(
            onBack: () {},
            onShowCookieSettings: () {},
          ),
        ),
      );
      await pumpFrames(tester, frames: 20);

      expect(find.byType(PricingCard), findsNWidgets(pricingTiers.length));
      for (final tier in pricingTiers) {
        final card = pricingCardFor(tier);
        expect(card, findsOneWidget, reason: tier.name);
        expect(
          find.descendant(of: card, matching: find.text(tier.name)),
          findsOneWidget,
          reason: tier.name,
        );
        expect(
          find.descendant(of: card, matching: find.text(tier.annualPrice)),
          findsOneWidget,
          reason: tier.name,
        );
      }
    });

    testWidgets('pricing page is scrollable', (tester) async {
      setDesktopSize(tester);

      await tester.pumpWidget(
        MaterialApp(
          home: PricingPage(
            onBack: () {},
            onShowCookieSettings: () {},
          ),
        ),
      );
      await pumpFrames(tester, frames: 20);

      final scrollables = find.byType(Scrollable);
      expect(scrollables, findsWidgets);

      await tester.fling(scrollables.first, const Offset(0, -500), 1000);
      await pumpFrames(tester, frames: 10);

      expect(find.byType(PricingPage), findsOneWidget);
    });

    testWidgets('FAQ section is accessible', (tester) async {
      setDesktopSize(tester);

      await tester.pumpWidget(
        MaterialApp(
          home: PricingPage(
            onBack: () {},
            onShowCookieSettings: () {},
          ),
        ),
      );
      await pumpFrames(tester, frames: 20);

      // Scroll to FAQ
      final scrollables = find.byType(Scrollable);
      for (var i = 0; i < 3; i++) {
        await tester.fling(scrollables.first, const Offset(0, -500), 1000);
        await pumpFrames(tester, frames: 8);
      }

      // Look for FAQ indicators
      final faqIndicators = [
        find.textContaining('FAQ'),
        find.textContaining('Frequently'),
        find.textContaining('Questions'),
      ];

      var foundFaq = false;
      for (final indicator in faqIndicators) {
        if (indicator.evaluate().isNotEmpty) {
          foundFaq = true;
          break;
        }
      }

      expect(foundFaq, isTrue, reason: 'FAQ section should be visible after scrolling');
    });
  });

  group('Pricing to Signup Navigation', () {
    for (final tier in pricingTiers) {
      testWidgets('${tier.name} CTA on the real PricingPage opens signup for that tier',
          (tester) async {
        final expectedTier = tier.name.toLowerCase();
        expect(SignupTiers.all, contains(expectedTier));

        final router = await pumpAppRouterAt(tester, Routes.pricing);
        await tapTierCta(tester, tier);

        expect(currentLocation(router).path, Routes.signup);
        expect(
          SignupTiers.normalize(currentLocation(router).queryParameters['tier']),
          expectedTier,
        );
        expect(tester.widget<SignupPage>(find.byType(SignupPage)).tier, expectedTier);
        expect(find.text(ContentLoader.signupDescription(expectedTier)), findsOneWidget);
      });
    }
  });

  group('Signup Form After Tier Selection', () {
    testWidgets('signup form shows tier-specific description', (tester) async {
      setDesktopSize(tester);

      await tester.pumpWidget(
        MaterialApp(
          home: SignupPage(tier: 'growth', onBack: () {}),
        ),
      );
      await pumpFrames(tester, frames: 20);

      // Growth tier description
      expect(find.textContaining('growing teams'), findsOneWidget);
    });

    testWidgets('Growth CTA through signup submit hands Auth0 the growth tier',
        (tester) async {
      final growth = pricingTiers.firstWhere(
        (tier) => tier.name.toLowerCase() == SignupTiers.growth,
      );

      await pumpAppRouterAt(tester, Routes.pricing);
      await tapTierCta(tester, growth);

      await tester.enterText(find.byType(TextFormField), 'test@company.com');
      await tester.tap(find.byType(Checkbox));
      await tester.pump();
      await tester.ensureVisible(find.byType(GradientButton));
      await tester.tap(find.byType(GradientButton));
      await tester.pump();

      final url = browser.lastNavigation!;
      expect(url.queryParameters['screen_hint'], 'signup');
      expect(url.queryParameters['login_hint'], 'test@company.com');
      final intent = browser.stores[BrowserStore.session]!.values
          .map(SignupIntent.tryDecode)
          .whereType<SignupIntent>()
          .single;
      expect(intent.tier, SignupTiers.growth);
    });
  });

  group('Pricing Mobile View', () {
    testWidgets('pricing page renders on mobile', (tester) async {
      setMobileSize(tester);

      await tester.pumpWidget(
        MaterialApp(
          home: PricingPage(
            onBack: () {},
            onShowCookieSettings: () {},
          ),
        ),
      );
      await pumpFrames(tester, frames: 20);

      expect(find.byType(PricingPage), findsOneWidget);
    });

    testWidgets('pricing cards stack in one column on mobile', (tester) async {
      setMobileSize(tester);

      await tester.pumpWidget(
        MaterialApp(
          home: PricingPage(
            onBack: () {},
            onShowCookieSettings: () {},
          ),
        ),
      );
      await pumpFrames(tester, frames: 20);

      final origins = [
        for (final tier in pricingTiers) tester.getTopLeft(pricingCardFor(tier)),
      ];
      expect(origins, hasLength(greaterThan(1)));
      for (var i = 1; i < origins.length; i++) {
        expect(origins[i].dx, origins.first.dx, reason: pricingTiers[i].name);
        expect(origins[i].dy, greaterThan(origins[i - 1].dy), reason: pricingTiers[i].name);
      }
    });
  });
}
