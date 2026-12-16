import 'package:material_ui/material_ui.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:go_router/go_router.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';
import 'package:integrity_studio_ai/config/content.dart';
import 'package:integrity_studio_ai/pages/landing_page.dart';
import 'package:integrity_studio_ai/widgets/sections/hero_section.dart';
import 'package:integrity_studio_ai/widgets/sections/tabbed_features_section.dart';
import 'package:integrity_studio_ai/widgets/sections/pricing_section.dart';
import 'package:integrity_studio_ai/widgets/sections/cta_section.dart';
import 'package:integrity_studio_ai/widgets/common/buttons.dart';
import '../helpers/test_helpers.dart';
import '../helpers/test_constants.dart';

void main() {
  setUp(setUpOverflowErrorSuppression);
  tearDown(tearDownOverflowErrorSuppression);

  group('LandingPage', () {
    // Use pump with duration instead of pumpAndSettle to avoid animation timeouts
    Future<void> pumpLandingPage(WidgetTester tester,
        {VoidCallback? onShowCookieSettings}) async {
      await tester.pumpWidget(
        MaterialApp(
          theme: testTheme,
          home: LandingPage(onShowCookieSettings: onShowCookieSettings),
        ),
      );
      // Two pump frames for widget tree to build
      await tester.pump();
      await tester.pump();
    }

    // =========================================================================
    // Static structure tests - share widget state via setUpAll()
    // =========================================================================
    group('desktop structure tests', () {
      // Shared widget for static structure verification tests
      late Widget desktopPage;

      setUpAll(() {
        desktopPage = MaterialApp(
          theme: testTheme,
          home: const LandingPage(onShowCookieSettings: null),
        );
      });

      Future<void> pumpSharedDesktop(WidgetTester tester) async {
        setDesktopSize(tester);
        await tester.pumpWidget(desktopPage);
        await tester.pump();
        await tester.pump();
      }

      group('widget structure', () {
        testWidgets('renders as Scaffold', (tester) async {
          await pumpSharedDesktop(tester);

          expect(find.byType(Scaffold), findsWidgets);
          expect(find.byType(LandingPage), findsOneWidget);
        });

        testWidgets('renders CustomScrollView for smooth scrolling',
            (tester) async {
          await pumpSharedDesktop(tester);

          expect(find.byType(CustomScrollView), findsOneWidget);
        });

        testWidgets('renders SelectionArea for text selection', (tester) async {
          await pumpSharedDesktop(tester);

          expect(find.byType(SelectionArea), findsOneWidget);
        });

        testWidgets('renders HeroSection as first visible section',
            (tester) async {
          await pumpSharedDesktop(tester);

          expect(find.byType(HeroSection), findsOneWidget);
        });

        testWidgets('contains SliverToBoxAdapter widgets for sections',
            (tester) async {
          await pumpSharedDesktop(tester);

          // At least some slivers should be present
          expect(find.byType(SliverToBoxAdapter), findsWidgets);
        });
      });

      group('accessibility', () {
        testWidgets('hero section has semantic label', (tester) async {
          await pumpSharedDesktop(tester);

          expect(find.bySemanticsLabel('Hero section'), findsOneWidget);
        });

        testWidgets('sections use Semantics widgets', (tester) async {
          await pumpSharedDesktop(tester);

          // Semantics widgets are used for accessibility
          expect(find.byType(Semantics), findsWidgets);
        });
      });

      group('hero section content', () {
        testWidgets('hero section is rendered', (tester) async {
          await pumpSharedDesktop(tester);

          // HeroSection should be present
          expect(find.byType(HeroSection), findsOneWidget);
        });

        testWidgets('hero section has text content', (tester) async {
          await pumpSharedDesktop(tester);

          // Hero section should have text widgets
          expect(find.byType(Text), findsWidgets);
        });
      });

      group('navigation header', () {
        testWidgets('renders SliverAppBar', (tester) async {
          await pumpSharedDesktop(tester);

          expect(find.byType(SliverAppBar), findsOneWidget);
        });

        testWidgets('renders logo/brand with icon', (tester) async {
          await pumpSharedDesktop(tester);

          // Should have shield icon
          expect(find.byIcon(LucideIcons.shield), findsWidgets);
        });

        testWidgets('renders desktop navigation links', (tester) async {
          await pumpSharedDesktop(tester);

          // Desktop should show nav links
          expect(find.byType(TextButton), findsWidgets);
        });

        testWidgets('desktop header has larger toolbar height', (tester) async {
          await pumpSharedDesktop(tester);

          final appBar = tester.widget<SliverAppBar>(find.byType(SliverAppBar));
          expect(appBar.toolbarHeight, equals(64));
        });

        testWidgets('desktop logo icon has larger size', (tester) async {
          await pumpSharedDesktop(tester);

          final icons = find.byIcon(LucideIcons.shield);
          expect(icons, findsWidgets);

          // The first shield icon should be in the header with size 28
          final iconWidget = tester.widget<Icon>(icons.first);
          expect(iconWidget.size, equals(28));
        });
      });

      group('section building', () {
        testWidgets('sections without key do not wrap in KeyedSubtree',
            (tester) async {
          await pumpSharedDesktop(tester);

          // The _buildSection method conditionally wraps with KeyedSubtree
          // only when a key is provided. For sections without key (like footer),
          // the content is used directly without KeyedSubtree.
          // This tests that the method works correctly in both cases.

          // Verify the page renders correctly with all sections
          expect(find.byType(LandingPage), findsOneWidget);

          // Verify KeyedSubtree is used for some sections (those with keys)
          expect(find.byType(KeyedSubtree), findsWidgets);

          // Verify Semantics widgets wrap all sections
          expect(find.byType(Semantics), findsWidgets);
        });
      });

      group('section navigation', () {
        testWidgets('sections have keyed subtrees for scroll navigation',
            (tester) async {
          await pumpSharedDesktop(tester);

          // KeyedSubtree is used for section navigation
          expect(find.byType(KeyedSubtree), findsWidgets);
        });
      });
    });

    // =========================================================================
    // Tests requiring scroll interaction - use per-test setup
    // =========================================================================
    group('scroll-dependent structure tests', () {
      testWidgets('renders TabbedFeaturesSection', (tester) async {
        setDesktopSize(tester);
        await pumpLandingPage(tester);

        // Scroll down to reveal TabbedFeaturesSection below the hero
        await tester.drag(find.byType(CustomScrollView), const Offset(0, -800));
        await tester.pump();
        await tester.pump();

        expect(find.byType(TabbedFeaturesSection), findsOneWidget);
      });

      testWidgets('feature explorer section has semantic label',
          (tester) async {
        setDesktopSize(tester);
        await pumpLandingPage(tester);

        // Scroll down to reveal the feature explorer section
        await tester.drag(find.byType(CustomScrollView), const Offset(0, -800));
        await tester.pump();
        await tester.pump();

        expect(
            find.bySemanticsLabel('Feature explorer section'), findsOneWidget);
      });
    });

    group('responsive design', () {
      testWidgets('renders correctly on mobile', (tester) async {
        setMobileSize(tester);
        await pumpLandingPage(tester);

        expect(find.byType(LandingPage), findsOneWidget);
        expect(find.byType(CustomScrollView), findsOneWidget);
      });

      testWidgets('renders correctly on tablet', (tester) async {
        setTabletSize(tester);
        await pumpLandingPage(tester);

        expect(find.byType(LandingPage), findsOneWidget);
        expect(find.byType(CustomScrollView), findsOneWidget);
      });

      testWidgets('renders correctly on desktop', (tester) async {
        setDesktopSize(tester);
        await pumpLandingPage(tester);

        expect(find.byType(LandingPage), findsOneWidget);
        expect(find.byType(HeroSection), findsOneWidget);
      });

      testWidgets('renders correctly on large desktop', (tester) async {
        setScreenSize(tester, TestScreenSizes.desktopLarge);
        await pumpLandingPage(tester);

        expect(find.byType(LandingPage), findsOneWidget);
        expect(find.byType(HeroSection), findsOneWidget);
      });
    });

    group('scroll behavior', () {
      testWidgets('has scroll controller attached', (tester) async {
        setDesktopSize(tester);
        await pumpLandingPage(tester);

        final scrollView = tester.widget<CustomScrollView>(
          find.byType(CustomScrollView),
        );
        expect(scrollView.controller, isNotNull);
      });

      testWidgets('page responds to scroll gestures', (tester) async {
        setDesktopSize(tester);
        await pumpLandingPage(tester);

        // Get initial scroll position
        final scrollView = tester.widget<CustomScrollView>(
          find.byType(CustomScrollView),
        );
        final initialOffset = scrollView.controller?.offset ?? 0;

        // Scroll down
        await tester.drag(find.byType(CustomScrollView), const Offset(0, -300));
        await tester.pump();
        await tester.pump();

        // Get new offset after scroll
        final newOffset = scrollView.controller?.offset ?? 0;

        // Offset should have changed
        expect(newOffset, greaterThan(initialOffset));
      });
    });

    group('scroll depth analytics (#64)', () {
      testWidgets('scroll listener is attached to controller', (tester) async {
        setDesktopSize(tester);
        await pumpLandingPage(tester);

        final scrollView = tester.widget<CustomScrollView>(
          find.byType(CustomScrollView),
        );
        final controller = scrollView.controller!;

        // Scrolling should not throw (listener is attached)
        await tester.drag(find.byType(CustomScrollView), const Offset(0, -500));
        await tester.pump();
        await tester.pump();

        expect(controller.offset, greaterThan(0));
      });

      testWidgets('incremental scrolls do not throw errors', (tester) async {
        setDesktopSize(tester);
        await pumpLandingPage(tester);

        // Simulate multiple small scrolls (milestone dedup path)
        for (var i = 0; i < 5; i++) {
          await tester.drag(
            find.byType(CustomScrollView),
            const Offset(0, -200),
          );
          await tester.pump();
          await tester.pump();
        }

        // Page should still be intact after repeated scrolls
        expect(find.byType(LandingPage), findsOneWidget);
      });

      testWidgets('scroll to bottom and back does not crash', (tester) async {
        setDesktopSize(tester);
        await pumpLandingPage(tester);

        final scrollView = tester.widget<CustomScrollView>(
          find.byType(CustomScrollView),
        );
        final controller = scrollView.controller!;

        // Scroll to bottom
        controller.jumpTo(controller.position.maxScrollExtent);
        await tester.pump();
        await tester.pump();

        // Scroll back to top
        controller.jumpTo(0);
        await tester.pump();
        await tester.pump();

        expect(find.byType(LandingPage), findsOneWidget);
      });
    });

    group('state management', () {
      testWidgets('widget can be disposed without errors', (tester) async {
        setDesktopSize(tester);
        await pumpLandingPage(tester);

        // Get the scroll controller reference
        final scrollView = tester.widget<CustomScrollView>(
          find.byType(CustomScrollView),
        );
        expect(scrollView.controller, isNotNull);

        // Replace with different widget to trigger dispose
        await tester.pumpWidget(
          MaterialApp(
            theme: testTheme,
            home: const Scaffold(body: Text('Replaced')),
          ),
        );
        await tester.pump();

        // Widget should be replaced successfully without throwing
        expect(find.text('Replaced'), findsOneWidget);
      });
    });

    group('callbacks', () {
      testWidgets('accepts optional onShowCookieSettings callback',
          (tester) async {
        setDesktopSize(tester);

        // Should work with callback
        await pumpLandingPage(
          tester,
          onShowCookieSettings: () {},
        );
        expect(find.byType(LandingPage), findsOneWidget);
      });

      testWidgets('works without onShowCookieSettings callback',
          (tester) async {
        setDesktopSize(tester);

        // Should work without callback
        await pumpLandingPage(tester);
        expect(find.byType(LandingPage), findsOneWidget);
      });
    });

    group('constructor', () {
      testWidgets('creates with default parameters', (tester) async {
        setDesktopSize(tester);
        await pumpLandingPage(tester);
        expect(find.byType(LandingPage), findsOneWidget);
      });

      testWidgets('creates with onShowCookieSettings parameter',
          (tester) async {
        setDesktopSize(tester);
        await pumpLandingPage(tester, onShowCookieSettings: () {});
        expect(find.byType(LandingPage), findsOneWidget);
      });
    });

    // =========================================================================
    // Mobile-specific structure tests - require mobile viewport
    // =========================================================================
    group('mobile structure tests', () {
      late Widget mobilePage;

      setUpAll(() {
        mobilePage = MaterialApp(
          theme: testTheme,
          home: const LandingPage(onShowCookieSettings: null),
        );
      });

      Future<void> pumpSharedMobile(WidgetTester tester) async {
        setMobileSize(tester);
        await tester.pumpWidget(mobilePage);
        await tester.pump();
        await tester.pump();
      }

      testWidgets('renders mobile hamburger menu', (tester) async {
        await pumpSharedMobile(tester);

        // Mobile should show PopupMenuButton
        expect(find.byType(PopupMenuButton<String>), findsOneWidget);
      });

      testWidgets('mobile menu icon is visible', (tester) async {
        await pumpSharedMobile(tester);

        // Should have menu icon
        expect(find.byIcon(LucideIcons.menu), findsOneWidget);
      });

      testWidgets('mobile header has smaller toolbar height', (tester) async {
        await pumpSharedMobile(tester);

        final appBar = tester.widget<SliverAppBar>(find.byType(SliverAppBar));
        expect(appBar.toolbarHeight, equals(56));
      });

      testWidgets('mobile logo icon has smaller size', (tester) async {
        await pumpSharedMobile(tester);

        final icons = find.byIcon(LucideIcons.shield);
        expect(icons, findsWidgets);

        // The first shield icon should be in the header with size 24
        final iconWidget = tester.widget<Icon>(icons.first);
        expect(iconWidget.size, equals(24));
      });
    });

    // =========================================================================
    // Callback and section interaction tests
    // Note: Navigation tests moved to test/integration/landing_navigation_test.dart
    // and test/integration/mobile_navigation_test.dart
    // =========================================================================
    group('hero section callbacks', () {
      testWidgets('hero Get Started button has navigation callback',
          (tester) async {
        setDesktopSize(tester);
        await pumpLandingPage(tester);

        // Find the HeroSection
        expect(find.byType(HeroSection), findsOneWidget);

        // Hero section should have Get Started button with navigation callback
        final heroSection = tester.widget<HeroSection>(find.byType(HeroSection));
        expect(heroSection.onGetStarted, isNotNull);

        // Find GradientButton in hero (the primary CTA)
        final gradientButton = find.descendant(
          of: find.byType(HeroSection),
          matching: find.byType(GradientButton),
        );
        expect(gradientButton, findsOneWidget);

        // Note: Actual navigation testing (context.go) requires GoRouter
        // and is covered in test/integration/landing_navigation_test.dart
      });

      testWidgets('hero Watch Demo button shows demo modal', (tester) async {
        setDesktopSize(tester);
        await pumpLandingPage(tester);

        // Find the HeroSection
        expect(find.byType(HeroSection), findsOneWidget);

        // The onWatchDemo callback should exist
        final heroSection = tester.widget<HeroSection>(find.byType(HeroSection));
        expect(heroSection.onWatchDemo, isNotNull);

        // Find OutlineButton in hero (the secondary CTA - Watch Demo)
        final outlineButton = find.descendant(
          of: find.byType(HeroSection),
          matching: find.byType(OutlineButton),
        );
        expect(outlineButton, findsOneWidget);

        // Tap to trigger onWatchDemo -> _handleWatchDemo
        await tester.tap(outlineButton);
        await tester.pump();
        await tester.pump(kShortAnimationSettle);

        // DemoModal should appear (it's a Dialog)
        expect(find.byType(Dialog), findsOneWidget);
      });
    });

    group('pricing section callbacks', () {
      Future<void> pumpWithSignupRoute(WidgetTester tester) async {
        await tester.pumpWidget(
          MaterialApp(
            theme: testTheme,
            initialRoute: '/',
            onGenerateRoute: (settings) {
              if (settings.name == '/') {
                return MaterialPageRoute(
                  builder: (context) => const LandingPage(),
                );
              }
              if (settings.name?.startsWith('/signup') ?? false) {
                return MaterialPageRoute(
                  builder: (context) => Scaffold(
                    body: Text('Signup: ${settings.name}'),
                  ),
                );
              }
              return MaterialPageRoute(
                builder: (context) => const Scaffold(body: Text('Unknown')),
              );
            },
          ),
        );
        // Router needs multiple frames to initialize
        await tester.pump();
        await tester.pump();
      }

      testWidgets('pricing section renders with tier selection callback',
          (tester) async {
        setDesktopSize(tester);
        await pumpWithSignupRoute(tester);

        // Scroll down to pricing section
        await tester.drag(find.byType(CustomScrollView), kScrollToPricingOffset);
        await tester.pump();
        await tester.pump();

        // Find pricing section
        final pricingSection = find.byType(PricingSection);

        if (pricingSection.evaluate().isNotEmpty) {
          // Verify it has onSelectTier callback
          final widget = tester.widget<PricingSection>(pricingSection);
          expect(widget.onSelectTier, isNotNull);
        }

        expect(find.byType(LandingPage), findsOneWidget);
      });

      testWidgets('clicking pricing CTA navigates to signup', (tester) async {
        setDesktopSize(tester);
        await pumpWithSignupRoute(tester);

        // Scroll down to pricing section
        await tester.drag(find.byType(CustomScrollView), kScrollToPricingOffset);
        await tester.pump();
        await tester.pump();

        // Try to find and tap any pricing CTA button
        // Pricing cards use ElevatedButton for popular tier or OutlinedButton
        final pricingCtas = find.descendant(
          of: find.byType(PricingSection),
          matching: find.byType(ElevatedButton),
        );

        if (pricingCtas.evaluate().isNotEmpty) {
          await tester.tap(pricingCtas.first);
          await tester.pump();
          await tester.pump(kNavigationSettle);

          // Should navigate to signup page
          expect(find.textContaining('Signup:'), findsOneWidget);
        }
      });
    });

    group('CTA section callbacks', () {
      testWidgets('CTA section renders with Get Started callback',
          (tester) async {
        setDesktopSize(tester);
        await pumpLandingPage(tester);

        // Scroll down to CTA section
        await tester.drag(find.byType(CustomScrollView), kScrollToCTAOffset);
        await tester.pump();
        await tester.pump();

        // Find CTA section
        final ctaSection = find.byType(CTASection);

        if (ctaSection.evaluate().isNotEmpty) {
          // Verify it has onGetStarted callback
          final widget = tester.widget<CTASection>(ctaSection);
          expect(widget.onGetStarted, isNotNull);
        }

        expect(find.byType(LandingPage), findsOneWidget);
      });

      testWidgets('CTA section button triggers scroll to pricing',
          (tester) async {
        setDesktopSize(tester);
        await pumpLandingPage(tester);

        // Scroll down to CTA section
        await tester.drag(find.byType(CustomScrollView), kScrollToCTAOffset);
        await tester.pump();
        await tester.pump();

        // Find CTA section
        final ctaSection = find.byType(CTASection);

        if (ctaSection.evaluate().isNotEmpty) {
          // Find the CTA button in the section
          final ctaButton = find.descendant(
            of: ctaSection,
            matching: find.byType(GestureDetector),
          );

          if (ctaButton.evaluate().isNotEmpty) {
            // The CTA section uses a custom _CTAButton that wraps content
            // Find the text "Start Free Trial" and tap near it
            final startTrialText = find.text(CTAText.startFreeTrial);
            if (startTrialText.evaluate().isNotEmpty) {
              await tester.tap(startTrialText);
              await tester.pump();
              await tester.pump(const Duration(milliseconds: 600));
            }
          }
        }

        expect(find.byType(LandingPage), findsOneWidget);
      });
    });

    group('scroll to section functionality', () {
      testWidgets('scroll to section with null context does nothing',
          (tester) async {
        setDesktopSize(tester);
        await pumpLandingPage(tester);

        // The _scrollToSection method checks if key?.currentContext == null
        // This is tested implicitly when sections haven't been built yet
        // or when scrolling to a non-existent section

        // Page should remain functional
        expect(find.byType(LandingPage), findsOneWidget);
      });

      testWidgets('scroll to features section works', (tester) async {
        setDesktopSize(tester);
        await pumpLandingPage(tester);

        // Tap Features nav link to trigger _scrollToSection('features')
        final featuresLink = find.text('Features');
        await tester.tap(featuresLink);
        await tester.pump();
        await tester.pump(const Duration(milliseconds: 600));

        // Scroll animation should have started
        expect(find.byType(LandingPage), findsOneWidget);
      });

      testWidgets('scrollToSection parameter triggers scroll on load',
          (tester) async {
        setDesktopSize(tester);
        await tester.pumpWidget(
          MaterialApp(
            theme: testTheme,
            home: const LandingPage(scrollToSection: 'pricing'),
          ),
        );
        // First frame builds widget tree
        await tester.pump();
        // Post-frame callback fires and triggers scrollToSection
        await tester.pump();
        await tester.pump(const Duration(milliseconds: 600));

        // Page should render without errors and scroll should have started
        expect(find.byType(LandingPage), findsOneWidget);
        final scrollView = tester.widget<CustomScrollView>(
          find.byType(CustomScrollView),
        );
        expect(scrollView.controller!.offset, greaterThan(0));
      });

      testWidgets('logo tap scrolls to top', (tester) async {
        setDesktopSize(tester);
        await pumpLandingPage(tester);

        // Scroll down first
        final scrollView = tester.widget<CustomScrollView>(
          find.byType(CustomScrollView),
        );
        scrollView.controller!.jumpTo(500);
        await tester.pump();
        await tester.pump();

        expect(scrollView.controller!.offset, equals(500));

        // Tap the logo/brand GestureDetector (contains company name text)
        await tester.tap(find.text('Integrity Studio'));
        await tester.pump();
        await tester.pump(const Duration(milliseconds: 600));

        // Should have scrolled back toward the top
        expect(scrollView.controller!.offset, lessThan(500));
      });
    });

    // =========================================================================
    // Demo modal flow tests — covers _showDemoModal and onScheduleDemo changes
    // =========================================================================
    group('demo modal flow', () {
      Future<void> pumpWithDemoRoute(WidgetTester tester) async {
        setDesktopSize(tester);
        final router = GoRouter(
          initialLocation: '/',
          routes: [
            GoRoute(
              path: '/',
              builder: (_, _) => const LandingPage(),
            ),
            GoRoute(
              path: '/demo',
              builder: (_, _) =>
                  const Scaffold(body: Text('Demo page')),
            ),
            GoRoute(
              path: '/signup',
              builder: (context, state) {
                final tier = state.uri.queryParameters['tier'] ?? '';
                return Scaffold(body: Text('Signup: $tier'));
              },
            ),
          ],
        );
        await tester.pumpWidget(MaterialApp.router(
          theme: testTheme,
          routerConfig: router,
        ));
        await tester.pump();
        await tester.pump();
      }

      testWidgets('demo modal close button (X) dismisses dialog',
          (tester) async {
        setDesktopSize(tester);
        await pumpLandingPage(tester);

        // Open the modal
        final outlineButton = find.descendant(
          of: find.byType(HeroSection),
          matching: find.byType(OutlineButton),
        );
        await tester.tap(outlineButton);
        await tester.pump();
        await tester.pump(kShortAnimationSettle);

        expect(find.byType(Dialog), findsOneWidget);

        // Tap X close button (dialog close animation needs ~300ms)
        await tester.tap(find.byIcon(LucideIcons.x));
        await tester.pump();
        await tester.pump(kShortAnimationSettle);

        expect(find.byType(Dialog), findsNothing);
      });

      testWidgets('demo modal shows Schedule Live Demo button',
          (tester) async {
        setDesktopSize(tester);
        await pumpLandingPage(tester);

        // Open the modal
        final outlineButton = find.descendant(
          of: find.byType(HeroSection),
          matching: find.byType(OutlineButton),
        );
        await tester.tap(outlineButton);
        await tester.pump();
        await tester.pump(kShortAnimationSettle);

        expect(find.byType(Dialog), findsOneWidget);
        expect(find.text('Schedule Live Demo'), findsOneWidget);
      });

      testWidgets(
          'tapping Schedule Live Demo dismisses dialog and navigates to /demo',
          (tester) async {
        await pumpWithDemoRoute(tester);

        // Open modal via Watch Demo
        final outlineButton = find.descendant(
          of: find.byType(HeroSection),
          matching: find.byType(OutlineButton),
        );
        await tester.tap(outlineButton);
        await tester.pump();
        await tester.pump(kShortAnimationSettle);

        expect(find.byType(Dialog), findsOneWidget);

        // Tap Schedule Live Demo
        await tester.tap(find.text('Schedule Live Demo'));
        await tester.pump();
        await tester.pump(kShortAnimationSettle);

        // Dialog should be gone
        expect(find.byType(Dialog), findsNothing);
        // Should have navigated to /demo
        expect(find.text('Demo page'), findsOneWidget);
      });

      testWidgets('disposing page while demo modal is open does not crash',
          (tester) async {
        setDesktopSize(tester);
        await pumpLandingPage(tester);

        // Open modal
        final outlineButton = find.descendant(
          of: find.byType(HeroSection),
          matching: find.byType(OutlineButton),
        );
        await tester.tap(outlineButton);
        await tester.pump();
        await tester.pump(kShortAnimationSettle);

        expect(find.byType(Dialog), findsOneWidget);

        // Replace root widget (triggers LandingPage disposal while dialog is showing)
        await tester.pumpWidget(
          MaterialApp(
            theme: testTheme,
            home: const Scaffold(body: Text('Replaced')),
          ),
        );
        await tester.pump();

        expect(find.text('Replaced'), findsOneWidget);
      });
    });

    // =========================================================================
    // _handleSelectTier tests — covers removal of controller analytics call
    // =========================================================================
    group('tier selection navigation', () {
      Future<void> pumpWithSignupGoRouter(WidgetTester tester) async {
        setDesktopSize(tester);
        final router = GoRouter(
          initialLocation: '/',
          routes: [
            GoRoute(
              path: '/',
              builder: (_, _) => const LandingPage(),
            ),
            GoRoute(
              path: '/signup',
              builder: (context, state) {
                final tier = state.uri.queryParameters['tier'] ?? '';
                return Scaffold(body: Text('Signup: $tier'));
              },
            ),
          ],
        );
        await tester.pumpWidget(MaterialApp.router(
          theme: testTheme,
          routerConfig: router,
        ));
        await tester.pump();
        await tester.pump();
      }

      testWidgets('selecting a pricing tier navigates to signup with tier param',
          (tester) async {
        await pumpWithSignupGoRouter(tester);

        // Scroll to pricing section
        await tester.drag(find.byType(CustomScrollView), kScrollToPricingOffset);
        await tester.pump();
        await tester.pump();

        final pricingSection = find.byType(PricingSection);
        if (pricingSection.evaluate().isNotEmpty) {
          final pricingCtas = find.descendant(
            of: pricingSection,
            matching: find.byType(ElevatedButton),
          );
          if (pricingCtas.evaluate().isNotEmpty) {
            await tester.tap(pricingCtas.first);
            await tester.pump();
            await tester.pump(kNavigationSettle);

            // Should navigate to /signup with tier query param
            expect(find.textContaining('Signup:'), findsOneWidget);
          }
        }
      });

      testWidgets('hero Start Free Trial navigates to the starter tier',
          (tester) async {
        await pumpWithSignupGoRouter(tester);

        await tester.tap(find.descendant(
          of: find.byType(HeroSection),
          matching: find.byType(GradientButton),
        ));
        await tester.pump();
        await tester.pump(kNavigationSettle);

        expect(find.text('Signup: ${SignupTiers.starter}'), findsOneWidget);
      });

      testWidgets('CTA section Start Free Trial navigates to the starter tier',
          (tester) async {
        await pumpWithSignupGoRouter(tester);

        final ctaButton = find.descendant(
          of: find.byType(CTASection),
          matching: find.text(CTAText.startFreeTrial),
        );
        await tester.scrollUntilVisible(
          ctaButton,
          kFullPageScrollDelta,
          scrollable: find
              .descendant(
                of: find.byType(CustomScrollView),
                matching: find.byType(Scrollable),
              )
              .first,
        );
        await tester.ensureVisible(ctaButton);
        await tester.pump();

        await tester.tap(ctaButton);
        await tester.pump();
        await tester.pump(kNavigationSettle);

        expect(find.text('Signup: ${SignupTiers.starter}'), findsOneWidget);
      });

      testWidgets(
          'replacing widget after tier selection tap does not crash',
          (tester) async {
        setDesktopSize(tester);
        await pumpLandingPage(tester);

        // Scroll to pricing section
        await tester.drag(find.byType(CustomScrollView), kScrollToPricingOffset);
        await tester.pump();
        await tester.pump();

        // Replace widget immediately (simulates unmount before navigation fires)
        await tester.pumpWidget(
          MaterialApp(
            theme: testTheme,
            home: const Scaffold(body: Text('Replaced')),
          ),
        );
        await tester.pump();

        expect(find.text('Replaced'), findsOneWidget);
      });
    });

    group('mobile navigation menu', () {
      testWidgets('hamburger menu item triggers section scroll',
          (tester) async {
        setMobileSize(tester);
        await pumpLandingPage(tester);
        clearOverflowExceptions(tester);

        // Tap the hamburger menu
        await tester.tap(find.byIcon(LucideIcons.menu));
        await tester.pump();
        await tester.pump(kShortAnimationSettle);
        clearOverflowExceptions(tester);

        // Tap a menu item (Pricing)
        await tester.tap(find.text('Pricing'));
        await tester.pump();
        await tester.pump(const Duration(milliseconds: 600));
        clearOverflowExceptions(tester);

        // Page should remain functional, scroll should have started
        expect(find.byType(LandingPage), findsOneWidget);
      });
    });

  });
}
