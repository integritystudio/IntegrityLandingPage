import 'package:material_ui/material_ui.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integrity_studio_ai/pages/security_page.dart';
import 'package:integrity_studio_ai/config/content.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../helpers/test_helpers.dart';

void main() {
  setUp(setUpOverflowErrorSuppression);
  tearDown(tearDownOverflowErrorSuppression);

  /// Helper to pump the SecurityPage widget
  Future<void> pumpSecurityPage(
    WidgetTester tester, {
    VoidCallback? onBack,
    VoidCallback? onShowCookieSettings,
    bool mobile = false,
  }) => tester.pumpPage(SecurityPage(onBack: onBack), mobile: mobile);

  group('SecurityPage', () {
    group('page structure', () {
      testPageStructure(pumpSecurityPage);

      testWidgets('renders page title in app bar', (tester) async {
        await pumpSecurityPage(tester);

        expect(find.text(SecurityContent.pageTitle), findsWidgets);
      });

      testWidgets('renders Back to Home text button', (tester) async {
        await pumpSecurityPage(tester);

        expect(find.text(CTAText.backToHome), findsOneWidget);
      });
    });

    group('navigation', () {
      testBackButtonCallbacks(pumpSecurityPage);
    });

    group('hero section', () {
      testWidgets('renders security badge', (tester) async {
        await pumpSecurityPage(tester);

        expect(find.text(SecurityContent.badge), findsOneWidget);
      });

      testWidgets('renders shield check icon in badge', (tester) async {
        await pumpSecurityPage(tester);

        expect(find.byIcon(LucideIcons.shieldCheck), findsOneWidget);
      });

      testWidgets('renders subtitle', (tester) async {
        await pumpSecurityPage(tester);

        expect(find.text(SecurityContent.subtitle), findsOneWidget);
      });
    });

    group('security content cards', () {
      testWidgets('renders commitment section with lock icon', (tester) async {
        await pumpSecurityPage(tester);

        expect(find.text(SecurityContent.commitmentTitle), findsOneWidget);
        expect(find.byIcon(LucideIcons.lock), findsOneWidget);
      });

      testWidgets('renders authentication section', (tester) async {
        await pumpSecurityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text(SecurityContent.authTitle));
      });

      testWidgets('renders data protection section', (tester) async {
        await pumpSecurityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text(SecurityContent.dataProtectionTitle));
      });

      testWidgets('renders access control section', (tester) async {
        await pumpSecurityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text(SecurityContent.accessControlTitle));
      });

      testWidgets('renders enterprise identity section', (tester) async {
        await pumpSecurityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text(SecurityContent.enterpriseIdentityTitle));
      });

      testWidgets('renders compliance section', (tester) async {
        await pumpSecurityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text(SecurityContent.complianceTitle));
      });

      testWidgets('renders API security section', (tester) async {
        await pumpSecurityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text(SecurityContent.apiSecurityTitle));
      });

      testWidgets('renders best practices section', (tester) async {
        await pumpSecurityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text(SecurityContent.bestPracticesTitle));
      });

      testWidgets('renders reporting section', (tester) async {
        await pumpSecurityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text(SecurityContent.reportingTitle));
      });
    });

    group('stats cards', () {
      testWidgets('renders security stats', (tester) async {
        await pumpSecurityPage(tester);

        // First stat
        expect(find.text(SecurityContent.stats[0].value), findsOneWidget);
        expect(find.text(SecurityContent.stats[0].label), findsOneWidget);
      });

      testWidgets('renders all stat values', (tester) async {
        await pumpSecurityPage(tester);

        for (final stat in SecurityContent.stats) {
          expect(find.text(stat.value), findsOneWidget);
        }
      });
    });

    group('checklist items', () {
      testWidgets('renders auth feature items', (tester) async {
        await pumpSecurityPage(tester);

        // Check for first auth feature
        await tester.scrollSubPageUntilVisible(find.text(SecurityContent.authFeatures[0].title));
      });

      testWidgets('renders check icons for checklist items', (tester) async {
        await pumpSecurityPage(tester);

        // Multiple check icons for checklist items
        await tester.scrollSubPageUntilVisible(find.byIcon(LucideIcons.check));
        expect(find.byIcon(LucideIcons.check), findsWidgets);
      });
    });

    group('alerts', () {
      testWidgets('renders warning alert with secrets warning', (tester) async {
        await pumpSecurityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text(SecurityContent.secretsWarning));
      });

      testWidgets('renders danger alert with vulnerability warning', (tester) async {
        await pumpSecurityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text(SecurityContent.vulnerabilityWarning));
      });
    });

    group('contact box', () {
      testWidgets('renders security contact section', (tester) async {
        await pumpSecurityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Security Contact'));
      });

      testWidgets('renders security email', (tester) async {
        await pumpSecurityPage(tester);

        await tester.scrollSubPageUntilVisible(find.textContaining(SecurityContent.securityEmail));
      });

      testWidgets('renders response time text', (tester) async {
        await pumpSecurityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text(SecurityContent.responseTime));
      });
    });

    group('footer', () {
      test('SecurityContent has lastUpdated defined', () {
        expect(SecurityContent.lastUpdated, isNotEmpty);
        expect(SecurityContent.lastUpdated, contains('Last Updated'));
      });

      test('CompanyInfo has name defined', () {
        expect(CompanyInfo.name, isNotEmpty);
        expect(CompanyInfo.name, equals('Integrity Studio'));
      });
    });

    group('responsive layout', () {
      testResponsiveLayout<SecurityPage>(
        pumpSecurityPage,
        expectedTitle: SecurityContent.pageTitle,
      );
    });

    group('section icons', () {
      testWidgets('renders correct icons for each section', (tester) async {
        await pumpSecurityPage(tester);

        // Icons visible in initial view
        expect(find.byIcon(LucideIcons.lock), findsOneWidget);
        expect(find.byIcon(LucideIcons.shieldCheck), findsOneWidget);

        // Scroll to see more icons
        await tester.scrollSubPageUntilVisible(find.byIcon(LucideIcons.user));
      });

      testWidgets('renders database icon for data protection', (tester) async {
        await pumpSecurityPage(tester);

        await tester.scrollSubPageUntilVisible(find.byIcon(LucideIcons.database));
      });

      testWidgets('renders key icon for access control', (tester) async {
        await pumpSecurityPage(tester);

        await tester.scrollSubPageUntilVisible(find.byIcon(LucideIcons.key));
      });
    });

    group('sub-sections', () {
      testWidgets('renders encryption sub-section', (tester) async {
        await pumpSecurityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Encryption'));
      });

      testWidgets('renders database security sub-section', (tester) async {
        await pumpSecurityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Database Security'));
      });

      testWidgets('renders development practices sub-section', (tester) async {
        await pumpSecurityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Development Practices'));
      });

      testWidgets('renders operational security sub-section', (tester) async {
        await pumpSecurityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Operational Security'));
      });

      testWidgets('renders for users sub-section', (tester) async {
        await pumpSecurityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('For Users'));
      });
    });
  });
}
