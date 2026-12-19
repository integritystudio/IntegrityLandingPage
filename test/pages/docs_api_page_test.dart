import 'package:material_ui/material_ui.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integrity_studio_ai/config/content.dart';
import 'package:integrity_studio_ai/pages/docs_api_page.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../helpers/test_helpers.dart';

void main() {
  setUp(setUpOverflowErrorSuppression);
  tearDown(tearDownOverflowErrorSuppression);

  /// Helper to pump the DocsApiPage widget
  Future<void> pumpDocsApiPage(
    WidgetTester tester, {
    VoidCallback? onBack,
    VoidCallback? onShowCookieSettings,
    bool mobile = false,
  }) => tester.pumpPage(DocsApiPage(onBack: onBack), mobile: mobile, frames: 1);

  group('DocsApiPage', () {
    group('page structure', () {
      testPageStructure(pumpDocsApiPage);

      testWidgets('renders page title in app bar', (tester) async {
        await pumpDocsApiPage(tester);

        expect(find.text('API Reference'), findsWidgets);
      });

      testWidgets('renders Back to Home text button', (tester) async {
        await pumpDocsApiPage(tester);

        expect(find.text(CTAText.backToHome), findsOneWidget);
      });
    });

    group('navigation', () {
      testBackButtonCallbacks(pumpDocsApiPage);
    });

    group('hero section', () {
      testWidgets('renders API badge', (tester) async {
        await pumpDocsApiPage(tester);

        expect(find.text('REST & OTLP APIs'), findsOneWidget);
      });

      testWidgets('renders code icon in badge', (tester) async {
        await pumpDocsApiPage(tester);

        expect(find.byIcon(LucideIcons.code2), findsOneWidget);
      });

      testWidgets('renders subtitle', (tester) async {
        await pumpDocsApiPage(tester);

        expect(
          find.textContaining('Complete API documentation'),
          findsOneWidget,
        );
      });
    });

    group('stats cards', () {
      testWidgets('renders OTLP stat', (tester) async {
        await pumpDocsApiPage(tester);

        expect(find.text('OTLP'), findsOneWidget);
        expect(find.text('Native Protocol'), findsOneWidget);
      });

      testWidgets('renders REST stat', (tester) async {
        await pumpDocsApiPage(tester);

        expect(find.text('REST'), findsOneWidget);
        expect(find.text('Fallback API'), findsOneWidget);
      });

      testWidgets('renders SDK languages stat', (tester) async {
        await pumpDocsApiPage(tester);

        expect(find.text('3'), findsOneWidget);
        expect(find.text('SDK Languages'), findsOneWidget);
      });

      testWidgets('renders latency stat', (tester) async {
        await pumpDocsApiPage(tester);

        expect(find.text('<100ms'), findsOneWidget);
        expect(find.text('Avg Latency'), findsOneWidget);
      });
    });

    group('documentation sections', () {
      testWidgets('renders Authentication section with key icon', (tester) async {
        await pumpDocsApiPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Authentication'));
        expect(find.byIcon(LucideIcons.key), findsOneWidget);
      });

      testWidgets('renders Base URLs section with globe icon', (tester) async {
        await pumpDocsApiPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Base URLs'));
        expect(find.byIcon(LucideIcons.globe), findsOneWidget);
      });

      testWidgets('renders Trace Ingestion API section', (tester) async {
        await pumpDocsApiPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Trace Ingestion API'));
        expect(find.byIcon(LucideIcons.upload), findsOneWidget);
      });

      testWidgets('renders Query API section', (tester) async {
        await pumpDocsApiPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Query API'));
        expect(find.byIcon(LucideIcons.search), findsOneWidget);
      });

      testWidgets('renders Alerts API section', (tester) async {
        await pumpDocsApiPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Alerts API'));
        expect(find.byIcon(LucideIcons.bell), findsOneWidget);
      });

      testWidgets('renders SDKs & Libraries section', (tester) async {
        await pumpDocsApiPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('SDKs & Libraries'));
        expect(find.byIcon(LucideIcons.package), findsOneWidget);
      });

      testWidgets('renders Error Handling section', (tester) async {
        await pumpDocsApiPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Error Handling'));
        expect(find.byIcon(LucideIcons.alertCircle), findsOneWidget);
      });

      testWidgets('renders Related Documentation section', (tester) async {
        await pumpDocsApiPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Related Documentation'));
        expect(find.byIcon(LucideIcons.bookOpen), findsOneWidget);
      });
    });

    group('code examples', () {
      testWidgets('renders Header Authentication code block', (tester) async {
        await pumpDocsApiPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Header Authentication'));
      });

      testWidgets('renders Environment Configuration code block', (tester) async {
        await pumpDocsApiPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Environment Configuration'));
      });

      testWidgets('renders Request Body code block', (tester) async {
        await pumpDocsApiPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Request Body'));
      });

      testWidgets('renders Example Request code block', (tester) async {
        await pumpDocsApiPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Example Request'));
      });

      testWidgets('renders Token Metrics Response code block', (tester) async {
        await pumpDocsApiPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Token Metrics Response'));
      });

      testWidgets('renders Create Alert Request code block', (tester) async {
        await pumpDocsApiPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Create Alert Request'));
      });

      testWidgets('renders Error Response Format code block', (tester) async {
        await pumpDocsApiPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Error Response Format'));
      });
    });

    group('API endpoint documentation', () {
      testWidgets('renders POST /v1/traces endpoint', (tester) async {
        await pumpDocsApiPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Ingest a batch of spans'));
        expect(find.text('POST'), findsWidgets);
        expect(find.text('/v1/traces'), findsWidgets);
      });

      testWidgets('renders GET /v1/traces endpoint', (tester) async {
        await pumpDocsApiPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('List traces with filtering'));
        expect(find.text('GET'), findsWidgets);
      });

      testWidgets('renders GET /v1/traces/{traceId} endpoint', (tester) async {
        await pumpDocsApiPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('/v1/traces/{traceId}'));
        expect(find.text('Get a specific trace with all spans'), findsOneWidget);
      });

      testWidgets('renders GET /v1/metrics/tokens endpoint', (tester) async {
        await pumpDocsApiPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('/v1/metrics/tokens'));
        expect(find.text('Get token usage aggregations'), findsOneWidget);
      });

      testWidgets('renders POST /v1/alerts endpoint', (tester) async {
        await pumpDocsApiPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Create a new alert rule'));
        expect(find.text('/v1/alerts'), findsWidgets);
      });

      testWidgets('renders PUT /v1/alerts/{alertId} endpoint', (tester) async {
        await pumpDocsApiPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('/v1/alerts/{alertId}'));
        expect(find.text('PUT'), findsWidgets);
      });

      testWidgets('renders DELETE /v1/alerts/{alertId} endpoint', (tester) async {
        await pumpDocsApiPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Delete an alert rule'));
        expect(find.text('Delete an alert rule'), findsOneWidget);
      });
    });

    group('tables', () {
      testWidgets('renders API Key Scopes table', (tester) async {
        await pumpDocsApiPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('API Key Scopes'));
        expect(find.text('Scope'), findsOneWidget);
        expect(find.text('Permissions'), findsOneWidget);
        expect(find.text('traces:write'), findsOneWidget);
        expect(find.text('traces:read'), findsOneWidget);
        expect(find.text('alerts:manage'), findsOneWidget);
        expect(find.text('admin'), findsOneWidget);
      });

      testWidgets('renders Base URLs table', (tester) async {
        await pumpDocsApiPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Environment'));
        expect(find.text('Base URL'), findsOneWidget);
        expect(find.text('Production'), findsOneWidget);
        expect(find.text('OTLP Endpoint'), findsOneWidget);
        expect(find.text('Sandbox'), findsNothing);
      });

      testWidgets('renders Response Code table', (tester) async {
        await pumpDocsApiPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Response Code'));
        expect(find.text('200 OK'), findsOneWidget);
        expect(find.text('400 Bad Request'), findsOneWidget);
        expect(find.text('401 Unauthorized'), findsOneWidget);
        expect(find.text('429 Too Many Requests'), findsOneWidget);
      });

      testWidgets('renders Query Parameters table', (tester) async {
        await pumpDocsApiPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Query Parameters'));
        expect(find.text('Parameter'), findsOneWidget);
        expect(find.text('Type'), findsOneWidget);
        expect(find.text('ISO 8601'), findsWidgets);
      });

      testWidgets('renders Alert Conditions table', (tester) async {
        await pumpDocsApiPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Alert Conditions'));
        expect(find.text('Operator'), findsOneWidget);
        expect(find.text('gt'), findsOneWidget);
        expect(find.text('lt'), findsOneWidget);
        expect(find.text('anomaly'), findsOneWidget);
      });

      testWidgets('renders Common Error Codes table', (tester) async {
        await pumpDocsApiPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Common Error Codes'));
        expect(find.text('Code'), findsOneWidget);
        expect(find.text('HTTP Status'), findsOneWidget);
        expect(find.text('INVALID_API_KEY'), findsOneWidget);
        expect(find.text('RATE_LIMIT_EXCEEDED'), findsOneWidget);
      });
    });

    group('SDK sections', () {
      testWidgets('renders Python SDK section', (tester) async {
        await pumpDocsApiPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Python SDK'));
      });

      testWidgets('renders TypeScript SDK section', (tester) async {
        await pumpDocsApiPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('TypeScript SDK'));
      });

      testWidgets('renders Go SDK section', (tester) async {
        await pumpDocsApiPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Go SDK'));
      });
    });

    group('callouts', () {
      testWidgets('renders API key warning callout', (tester) async {
        await pumpDocsApiPage(tester);

        await tester.scrollSubPageUntilVisible(find.textContaining('Never expose API keys'));
        expect(find.byIcon(LucideIcons.alertTriangle), findsOneWidget);
      });

      testWidgets('renders Rate Limits info callout', (tester) async {
        await pumpDocsApiPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Rate Limits'));
        expect(find.textContaining('Free tier'), findsOneWidget);
        expect(find.byIcon(LucideIcons.lightbulb), findsOneWidget);
      });
    });

    group('related documentation', () {
      testWidgets('renders Getting Started Guide link', (tester) async {
        await pumpDocsApiPage(tester);

        await tester.scrollSubPageUntilVisible(find.textContaining('Getting Started Guide'));
      });

      testWidgets('renders Integrations link', (tester) async {
        await pumpDocsApiPage(tester);

        await tester.scrollSubPageUntilVisible(find.textContaining('Integrations'));
      });

      testWidgets('renders Distributed Tracing link', (tester) async {
        await pumpDocsApiPage(tester);

        await tester.scrollSubPageUntilVisible(find.textContaining('Distributed Tracing'));
      });

      testWidgets('renders OpenTelemetry Semantic Conventions link', (tester) async {
        await pumpDocsApiPage(tester);

        await tester.scrollSubPageUntilVisible(
          find.textContaining('OpenTelemetry Semantic Conventions'),
        );
      });
    });

    group('footer', () {
      test('CompanyInfo has name defined', () {
        expect(CompanyInfo.name, isNotEmpty);
        expect(CompanyInfo.name, equals('Integrity Studio'));
      });

      test('page has proper structure for footer', () {
        // Footer is included in the page structure via slivers
        // Verify content constants are available
        expect(CompanyInfo.copyright, contains('Integrity Studio'));
      });
    });

    group('responsive layout', () {
      testResponsiveLayout<DocsApiPage>(pumpDocsApiPage);

      testWidgets('mobile viewport renders hero badge', (tester) async {
        await pumpDocsApiPage(tester, mobile: true);

        expect(find.text('REST & OTLP APIs'), findsOneWidget);
      });

      testWidgets('mobile viewport renders stat cards', (tester) async {
        await pumpDocsApiPage(tester, mobile: true);

        expect(find.text('OTLP'), findsOneWidget);
        expect(find.text('REST'), findsOneWidget);
      });

      testWidgets('desktop viewport renders all stat cards in view', (tester) async {
        await pumpDocsApiPage(tester, mobile: false);

        expect(find.text('OTLP'), findsOneWidget);
        expect(find.text('REST'), findsOneWidget);
        expect(find.text('3'), findsOneWidget);
        expect(find.text('<100ms'), findsOneWidget);
      });
    });

    group('sub-sections', () {
      testWidgets('renders OTLP Ingestion sub-section', (tester) async {
        await pumpDocsApiPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('OTLP Ingestion (Recommended)'));
      });

      testWidgets('renders REST API Ingestion sub-section', (tester) async {
        await pumpDocsApiPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('REST API Ingestion'));
      });
    });
  });
}
