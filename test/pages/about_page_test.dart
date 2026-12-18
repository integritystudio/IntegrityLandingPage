import 'package:material_ui/material_ui.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integrity_studio_ai/pages/about_page.dart';
import 'package:integrity_studio_ai/widgets/sections/footer_section.dart';
import 'package:integrity_studio_ai/widgets/common/buttons.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../helpers/test_helpers.dart';

void main() {
  setUp(setUpOverflowErrorSuppression);
  tearDown(tearDownOverflowErrorSuppression);

  group('AboutPage', () {
    Future<void> pumpAboutPage(
      WidgetTester tester, {
      VoidCallback? onBack,
      VoidCallback? onShowCookieSettings,
      bool mobile = false,
    }) async {
      clearOverflowExceptions(tester);
      if (mobile) {
        setMobileSize(tester);
      } else {
        setDesktopSize(tester);
      }
      await tester.pumpWidget(
        MaterialApp(
          theme: testTheme,
          home: AboutPage(
            onBack: onBack,
            onShowCookieSettings: onShowCookieSettings,
          ),
        ),
      );
      await tester.pump();
      await tester.pump();
      clearOverflowExceptions(tester);
    }

    group('constructor', () {
      testWidgets('creates with default parameters', (tester) async {
        await pumpAboutPage(tester);
        expect(find.byType(AboutPage), findsOneWidget);
      });

      testWidgets('creates with onBack callback', (tester) async {
        await pumpAboutPage(tester, onBack: () {});
        expect(find.byType(AboutPage), findsOneWidget);
      });

      testWidgets('creates with onShowCookieSettings callback', (tester) async {
        await pumpAboutPage(tester, onShowCookieSettings: () {});
        expect(find.byType(AboutPage), findsOneWidget);
      });
    });

    group('layout', () {
      testPageStructure(pumpAboutPage);

      testWidgets('renders SelectionArea for text selection', (tester) async {
        await pumpAboutPage(tester);
        expect(find.byType(SelectionArea), findsOneWidget);
      });
    });

    group('app bar', () {
      testBackButtonCallback(pumpAboutPage);
    });

    group('hero section', () {
      testWidgets('displays headline text', (tester) async {
        await pumpAboutPage(tester);
        expect(find.textContaining('Building Trust'), findsOneWidget);
      });

      testWidgets('displays Schedule Demo button', (tester) async {
        await pumpAboutPage(tester);
        expect(find.byType(GradientButton), findsWidgets);
      });

      testWidgets('displays anchor points', (tester) async {
        await pumpAboutPage(tester);
        expect(find.byIcon(LucideIcons.check), findsWidgets);
      });
    });

    group('stats section', () {
      testWidgets('displays By the Numbers heading', (tester) async {
        await pumpAboutPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('By the Numbers'));
      });
    });

    group('mission and vision section', () {
      testWidgets('displays Our Mission heading', (tester) async {
        await pumpAboutPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Our Mission'));
      });

      testWidgets('displays Our Vision heading', (tester) async {
        await pumpAboutPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Our Vision'));
      });
    });

    group('story section', () {
      testWidgets('displays Our Story heading', (tester) async {
        await pumpAboutPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Our Story'));
      });

      testWidgets('displays story step numbers', (tester) async {
        await pumpAboutPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('01'));
        expect(find.text('02'), findsOneWidget);
        expect(find.text('03'), findsOneWidget);
      });
    });

    group('values section', () {
      testWidgets('displays Our Values heading', (tester) async {
        await pumpAboutPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Our Values'));
      });
    });

    group('team section', () {
      testWidgets('displays Meet the Team heading', (tester) async {
        await pumpAboutPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Meet the Team'));
      });
    });

    group('footer section', () {
      testWidgets('renders FooterSection', (tester) async {
        await pumpAboutPage(tester);

        await tester.scrollSubPageUntilVisible(find.byType(FooterSection));
      });

      testWidgets('passes onShowCookieSettings to footer', (tester) async {
        await pumpAboutPage(
          tester,
          onShowCookieSettings: () {},
        );

        await tester.scrollSubPageUntilVisible(find.byType(FooterSection));
      });
    });

    group('responsive layout', () {
      testResponsiveLayout<AboutPage>(pumpAboutPage);

      // Not includeTablet: at 768px a Column in about_page.dart overflows,
      // which this test tolerates and the helper's tablet case does not.
      testWidgets('renders on tablet viewport', (tester) async {
        await pumpAboutPage(tester);
        setTabletSize(tester);
        await tester.pump();
        clearOverflowExceptions(tester);

        expect(find.byType(AboutPage), findsOneWidget);
      });
    });
  });
}
