import 'package:material_ui/material_ui.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integrity_studio_ai/config/content.dart';
import 'package:integrity_studio_ai/config/content/constants.dart';
import 'package:integrity_studio_ai/pages/signup_page.dart';
import 'package:integrity_studio_ai/services/content_loader.dart';
import 'package:integrity_studio_ai/pages/pricing_page.dart';
import 'helpers/integration_test_helpers.dart';

/// Integration tests for the signup page and the app's /signup route.
///
/// Covers:
/// 1. SignupPage rendering per tier (badge, description, features)
/// 2. Local validation of email and terms before any redirect
/// 3. /signup?tier=X through the app router, including unknown tiers
///
/// The pricing CTA -> signup -> Auth0 hand-off journey is in
/// pricing_signup_flow_test.dart.
void main() {

  setUp(() {
    suppressOverflowErrors();
  });

  tearDown(() {
    restoreErrorHandler();
  });

  group('Signup Page Direct', () {
    testWidgets('signup page renders with tier badge', (tester) async {
      setDesktopSize(tester);

      await tester.pumpWidget(
        MaterialApp(
          home: SignupPage(
            tier: 'growth',
            onBack: () {},
          ),
        ),
      );
      await pumpFrames(tester, frames: 20);

      // Verify tier badge is shown
      expect(find.text('Growth Plan'), findsOneWidget);

      // Verify page title reflects paid tier
      expect(find.text('Create Your Account'), findsOneWidget);
    });

    testWidgets('signup form has all required fields', (tester) async {
      setDesktopSize(tester);

      await tester.pumpWidget(
        MaterialApp(
          home: SignupPage(
            tier: 'starter',
            onBack: () {},
          ),
        ),
      );
      await pumpFrames(tester, frames: 20);

      // Verify form fields by label. No password: it is set on Auth0's page.
      expect(find.textContaining('Work Email'), findsOneWidget);
      expect(find.textContaining('Password'), findsNothing);

      // Verify terms checkbox exists
      expect(find.textContaining('Terms of Service'), findsOneWidget);
      expect(find.textContaining('Privacy Policy'), findsOneWidget);

      // Verify submit button
      expect(find.text(CTAText.startFreeTrial), findsOneWidget);
    });

    testWidgets('signup form validates empty email', (tester) async {
      setDesktopSize(tester);

      await tester.pumpWidget(
        MaterialApp(
          home: SignupPage(
            tier: 'starter',
            onBack: () {},
          ),
        ),
      );
      await pumpFrames(tester, frames: 20);

      // Scroll submit button into view, then tap without filling the email
      await tester.ensureVisible(find.text(CTAText.startFreeTrial));
      await tester.tap(find.text(CTAText.startFreeTrial));
      await pumpFrames(tester, frames: 10);

      // Should show validation error
      expect(find.textContaining('enter your email'), findsOneWidget);
    });

    testWidgets('signup form validates email format', (tester) async {
      setDesktopSize(tester);

      await tester.pumpWidget(
        MaterialApp(
          home: SignupPage(
            tier: 'starter',
            onBack: () {},
          ),
        ),
      );
      await pumpFrames(tester, frames: 20);

      // Enter invalid email
      await tester.enterText(find.byType(TextField), 'invalid-email');
      await pumpFrames(tester, frames: 2);

      // Check terms checkbox
      await tester.tap(find.byType(Checkbox));
      await pumpFrames(tester, frames: 2);

      // Scroll submit button into view, then tap
      await tester.ensureVisible(find.text(CTAText.startFreeTrial));
      await tester.tap(find.text(CTAText.startFreeTrial));
      await pumpFrames(tester, frames: 10);

      // Should show email validation error
      expect(find.textContaining('valid email'), findsOneWidget);
    });

    testWidgets('signup form requires terms agreement', (tester) async {
      setDesktopSize(tester);

      await tester.pumpWidget(
        MaterialApp(
          home: SignupPage(
            tier: 'starter',
            onBack: () {},
          ),
        ),
      );
      await pumpFrames(tester, frames: 20);

      // Fill the email but don't check terms
      await tester.enterText(find.byType(TextField), 'john@example.com');
      await pumpFrames(tester, frames: 2);

      // Scroll submit button into view, then tap without checking terms
      await tester.ensureVisible(find.text(CTAText.startFreeTrial));
      await tester.tap(find.text(CTAText.startFreeTrial));
      await pumpFrames(tester, frames: 10);

      // Should show terms error
      expect(find.textContaining('agree to'), findsWidgets);
    });

    testWidgets('different tiers show correct descriptions', (tester) async {
      setDesktopSize(tester);

      // Test starter tier
      await tester.pumpWidget(
        MaterialApp(
          home: SignupPage(tier: 'starter', onBack: () {}),
        ),
      );
      await pumpFrames(tester, frames: 20);
      expect(find.text('Starter Plan'), findsOneWidget);
      expect(
        find.textContaining(ContentLoader.signupDescription('starter')),
        findsOneWidget,
      );

      // Test enterprise tier
      await tester.pumpWidget(
        MaterialApp(
          home: SignupPage(tier: 'enterprise', onBack: () {}),
        ),
      );
      await pumpFrames(tester, frames: 20);
      expect(find.text('Enterprise Plan'), findsOneWidget);
      expect(
        find.textContaining(ContentLoader.signupDescription('enterprise')),
        findsOneWidget,
      );
    });

    testWidgets('features list is visible', (tester) async {
      setDesktopSize(tester);

      await tester.pumpWidget(
        MaterialApp(
          home: SignupPage(tier: 'starter', onBack: () {}),
        ),
      );
      await pumpFrames(tester, frames: 20);

      // Verify feature list items
      expect(find.text('14-day free trial'), findsOneWidget);
      expect(find.text('No credit card required'), findsOneWidget);
      expect(find.text('Cancel anytime'), findsOneWidget);
    });
  });

  group('Signup Route (app router)', () {
    SignupPage pageAt(WidgetTester tester) =>
        tester.widget<SignupPage>(find.byType(SignupPage));

    testWidgets('?tier=growth opens signup for growth', (tester) async {
      await pumpAppRouterAt(tester, '${Routes.signup}?tier=${SignupTiers.growth}');

      expect(pageAt(tester).tier, SignupTiers.growth);
      expect(
        find.text(ContentLoader.signupDescription(SignupTiers.growth)),
        findsOneWidget,
      );
    });

    testWidgets('an unknown tier falls back to the default tier', (tester) async {
      await pumpAppRouterAt(tester, '${Routes.signup}?tier=bogus');

      expect(pageAt(tester).tier, SignupTiers.defaultTier);
      expect(
        find.text(ContentLoader.signupDescription(SignupTiers.defaultTier)),
        findsOneWidget,
      );
    });

    testWidgets('a mixed-case tier is normalized', (tester) async {
      await pumpAppRouterAt(
        tester,
        '${Routes.signup}?tier=${SignupTiers.enterprise.toUpperCase()}',
      );

      expect(pageAt(tester).tier, SignupTiers.enterprise);
    });

    testWidgets('no tier defaults to the default tier', (tester) async {
      await pumpAppRouterAt(tester, Routes.signup);

      expect(pageAt(tester).tier, SignupTiers.defaultTier);
    });
  });

  group('Pricing to Signup Navigation', () {
    testWidgets('pricing page loads correctly', (tester) async {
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

      // Verify pricing page content
      expect(find.byType(PricingPage), findsOneWidget);
    });
  });
}
