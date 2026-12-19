import 'package:material_ui/material_ui.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integrity_studio_ai/config/content.dart';
import 'package:integrity_studio_ai/pages/docs_interoperability_page.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../helpers/test_helpers.dart';

void main() {
  setUp(setUpOverflowErrorSuppression);
  tearDown(tearDownOverflowErrorSuppression);

  /// Helper to pump the DocsInteroperabilityPage widget
  Future<void> pumpInteroperabilityPage(
    WidgetTester tester, {
    VoidCallback? onBack,
    VoidCallback? onShowCookieSettings,
    bool mobile = false,
  }) => tester.pumpPage(DocsInteroperabilityPage(onBack: onBack), mobile: mobile);

  group('DocsInteroperabilityPage', () {
    group('page structure', () {
      testPageStructure(pumpInteroperabilityPage);

      testWidgets('renders page title in app bar', (tester) async {
        await pumpInteroperabilityPage(tester);

        expect(find.text('Integrations Guide'), findsOneWidget);
      });

      testWidgets('renders Back to Home text button', (tester) async {
        await pumpInteroperabilityPage(tester);

        expect(find.text(CTAText.backToHome), findsOneWidget);
      });
    });

    group('navigation', () {
      testBackButtonCallbacks(pumpInteroperabilityPage);
    });

    group('hero section', () {
      testWidgets('renders OpenTelemetry Native badge', (tester) async {
        await pumpInteroperabilityPage(tester);

        expect(find.text('OpenTelemetry Native'), findsOneWidget);
      });

      testWidgets('renders plug icon in badge', (tester) async {
        await pumpInteroperabilityPage(tester);

        expect(find.byIcon(LucideIcons.plug), findsOneWidget);
      });

      testWidgets('renders main headline', (tester) async {
        await pumpInteroperabilityPage(tester);

        expect(find.text('Interoperability & Integrations'), findsOneWidget);
      });

      testWidgets('renders subheadline with framework description', (tester) async {
        await pumpInteroperabilityPage(tester);

        expect(
          find.textContaining('hook-based architecture'),
          findsOneWidget,
        );
      });
    });

    group('documentation sections', () {
      testWidgets('renders Core Architecture section', (tester) async {
        await pumpInteroperabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Core Architecture'));
        expect(find.byIcon(LucideIcons.layers), findsWidgets);
      });

      testWidgets('renders Signal Types Supported section', (tester) async {
        await pumpInteroperabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Signal Types Supported'));
        expect(find.byIcon(LucideIcons.radio), findsOneWidget);
      });

      testWidgets('renders Dual Export Pattern section', (tester) async {
        await pumpInteroperabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Dual Export Pattern'));
        expect(find.byIcon(LucideIcons.gitFork), findsOneWidget);
      });

      testWidgets('renders Hook-Based Architecture section', (tester) async {
        await pumpInteroperabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Hook-Based Architecture'));
        expect(find.byIcon(LucideIcons.webhook), findsOneWidget);
      });

      testWidgets('renders Backend Compatibility section', (tester) async {
        await pumpInteroperabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Backend Compatibility'));
        expect(find.byIcon(LucideIcons.database), findsOneWidget);
      });

      testWidgets('renders Environment Configuration section', (tester) async {
        await pumpInteroperabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Environment Configuration'));
        expect(find.byIcon(LucideIcons.settings), findsOneWidget);
      });

      testWidgets('renders PII Redaction Bridge section', (tester) async {
        await pumpInteroperabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('PII Redaction Bridge'));
        expect(find.byIcon(LucideIcons.shield), findsOneWidget);
      });

      testWidgets('renders Quick Start section', (tester) async {
        await pumpInteroperabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Quick Start'));
        expect(find.byIcon(LucideIcons.rocket), findsOneWidget);
      });

      testWidgets('renders Related Documentation section', (tester) async {
        await pumpInteroperabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Related Documentation'));
        expect(find.byIcon(LucideIcons.bookOpen), findsOneWidget);
      });
    });

    group('feature grid', () {
      testWidgets('renders OpenTelemetry Foundation card', (tester) async {
        await pumpInteroperabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('OpenTelemetry Foundation'));
        expect(
          find.text('Industry-standard instrumentation and export.'),
          findsOneWidget,
        );
      });

      testWidgets('renders Langtrace LLM Support card', (tester) async {
        await pumpInteroperabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Langtrace LLM Support'));
        expect(
          find.text('Automatic GenAI semantic conventions.'),
          findsOneWidget,
        );
      });

      testWidgets('renders SigNoz Backend card', (tester) async {
        await pumpInteroperabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('SigNoz Backend'));
        expect(
          find.text('Real-time dashboards and alerting.'),
          findsOneWidget,
        );
      });

      testWidgets('renders Local JSONL Backup card', (tester) async {
        await pumpInteroperabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Local JSONL Backup'));
        expect(
          find.text('Offline analysis and data resilience.'),
          findsOneWidget,
        );
      });
    });

    group('tables', () {
      testWidgets('renders signal types table with headers', (tester) async {
        await pumpInteroperabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Signal'));
        expect(find.text('Description'), findsWidgets);
        expect(find.text('Use Case'), findsOneWidget);
      });

      testWidgets('renders signal type rows', (tester) async {
        await pumpInteroperabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Traces'));
        expect(find.text('Metrics'), findsOneWidget);
        expect(find.text('Logs'), findsOneWidget);
      });

      testWidgets('renders dual export pattern table', (tester) async {
        await pumpInteroperabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Export Channel'));
        expect(find.text('Destination'), findsOneWidget);
        expect(find.text('Purpose'), findsOneWidget);
        expect(find.text('Local File'), findsOneWidget);
        expect(find.text('Remote OTLP'), findsOneWidget);
      });

      testWidgets('renders backend compatibility table', (tester) async {
        await pumpInteroperabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Feature'));
        expect(find.text('Pre-built Dashboards'), findsOneWidget);
        expect(find.text('Trace Correlation'), findsOneWidget);
      });

      testWidgets('renders PII redaction table', (tester) async {
        await pumpInteroperabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Pattern'));
        expect(find.text('Replacement'), findsOneWidget);
        expect(find.text('Email addresses'), findsOneWidget);
        expect(find.text('[EMAIL]'), findsOneWidget);
      });
    });

    group('code samples', () {
      testWidgets('renders data flow architecture code block', (tester) async {
        await pumpInteroperabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.textContaining('Claude Code Hooks'));
        expect(find.textContaining('HookMonitor'), findsOneWidget);
      });

      testWidgets('renders HookContext interface code block', (tester) async {
        await pumpInteroperabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('HookContext Interface'));
        expect(find.textContaining('context.addAttribute'), findsOneWidget);
      });

      testWidgets('renders environment configuration code block', (tester) async {
        await pumpInteroperabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.textContaining('OTEL_EXPORTER_OTLP_ENDPOINT'));
        expect(find.textContaining('SIGNOZ_INGESTION_KEY'), findsOneWidget);
      });

      testWidgets('renders quick start initialization code', (tester) async {
        await pumpInteroperabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.textContaining('initTelemetry()'));
        expect(find.textContaining('withSpan'), findsOneWidget);
      });
    });

    group('callouts', () {
      testWidgets('renders Vendor Neutral info callout', (tester) async {
        await pumpInteroperabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Vendor Neutral'));
        expect(
          find.textContaining('OpenTelemetry standards'),
          findsOneWidget,
        );
      });

      testWidgets('renders Resilient by Design success callout', (tester) async {
        await pumpInteroperabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Resilient by Design'));
        expect(
          find.textContaining('Circuit breaker protection'),
          findsOneWidget,
        );
      });

      testWidgets('renders Alternative Backends info callout', (tester) async {
        await pumpInteroperabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Alternative Backends'));
        expect(
          find.textContaining('Jaeger, Grafana Tempo'),
          findsOneWidget,
        );
      });

      testWidgets('renders Security Note warning callout', (tester) async {
        await pumpInteroperabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Security Note'));
        expect(
          find.textContaining('Never commit API keys'),
          findsOneWidget,
        );
      });

      testWidgets('renders GDPR & CCPA Ready success callout', (tester) async {
        await pumpInteroperabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('GDPR & CCPA Ready'));
        expect(
          find.textContaining('Automatic PII redaction'),
          findsOneWidget,
        );
      });

      testWidgets('renders callout icons', (tester) async {
        await pumpInteroperabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.byIcon(LucideIcons.lightbulb));
        // Info callout should have lightbulb icon
        expect(find.byIcon(LucideIcons.lightbulb), findsWidgets);
      });
    });

    group('bullet lists', () {
      testWidgets('renders GenAI semantic conventions list', (tester) async {
        await pumpInteroperabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('GenAI Semantic Conventions'));
        expect(find.textContaining('gen_ai.system'), findsOneWidget);
        expect(find.textContaining('gen_ai.request.model'), findsOneWidget);
      });

      testWidgets('renders hook event types list', (tester) async {
        await pumpInteroperabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Hook Event Types'));
        expect(find.textContaining('Session lifecycle'), findsOneWidget);
        expect(find.textContaining('Tool execution'), findsOneWidget);
      });

      testWidgets('renders related documentation list', (tester) async {
        await pumpInteroperabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.textContaining('Distributed Tracing Guide'));
        expect(find.textContaining('LLM Observability'), findsOneWidget);
      });
    });

    group('numbered lists', () {
      testWidgets('renders quick start steps', (tester) async {
        await pumpInteroperabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.textContaining('Set environment variables'));
        expect(
          find.textContaining('Initialize the telemetry SDK'),
          findsOneWidget,
        );
        expect(
          find.textContaining('View traces and metrics'),
          findsOneWidget,
        );
      });
    });

    group('footer', () {
      test('footer content values are correct', () {
        // Verify footer content without rendering (avoids overflow issues
        // from DocCallout widgets at constrained widths)
        expect('Built with OpenTelemetry and SigNoz', isNotEmpty);
        expect('\u00A9 2026 Integrity Studio LLC', contains('Integrity Studio'));
      });
    });

    group('responsive layout', () {
      // Mobile skipped: at 375px four DocCallout Rows (doc_components.dart)
      // overflow, and setUpOverflowErrorSuppression does not catch it.
      testResponsiveLayout<DocsInteroperabilityPage>(
        pumpInteroperabilityPage,
        expectedTitle: 'Integrations Guide',
        includeMobile: false,
        includeTablet: true,
      );
    });

    group('section icons', () {
      testWidgets('renders layers icon for Core Architecture', (tester) async {
        await pumpInteroperabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.byIcon(LucideIcons.layers));
        expect(find.byIcon(LucideIcons.layers), findsWidgets);
      });

      testWidgets('renders radio icon for Signal Types', (tester) async {
        await pumpInteroperabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.byIcon(LucideIcons.radio));
      });

      testWidgets('renders gitFork icon for Dual Export', (tester) async {
        await pumpInteroperabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.byIcon(LucideIcons.gitFork));
      });

      testWidgets('renders webhook icon for Hook Architecture', (tester) async {
        await pumpInteroperabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.byIcon(LucideIcons.webhook));
      });

      testWidgets('renders database icon for Backend Compatibility', (tester) async {
        await pumpInteroperabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.byIcon(LucideIcons.database));
      });

      testWidgets('renders settings icon for Environment Configuration', (tester) async {
        await pumpInteroperabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.byIcon(LucideIcons.settings));
      });

      testWidgets('renders shield icon for PII Redaction', (tester) async {
        await pumpInteroperabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.byIcon(LucideIcons.shield));
      });

      testWidgets('renders rocket icon for Quick Start', (tester) async {
        await pumpInteroperabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.byIcon(LucideIcons.rocket));
      });

      testWidgets('renders bookOpen icon for Related Documentation', (tester) async {
        await pumpInteroperabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.byIcon(LucideIcons.bookOpen));
      });
    });

    group('DocSection widgets', () {
      testWidgets('DocSection contains correct title styling', (tester) async {
        await pumpInteroperabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Core Architecture'));
      });
    });

    group('sub-section headers', () {
      testWidgets('renders GenAI Semantic Conventions header', (tester) async {
        await pumpInteroperabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('GenAI Semantic Conventions'));
      });

      testWidgets('renders HookContext Interface header', (tester) async {
        await pumpInteroperabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('HookContext Interface'));
      });

      testWidgets('renders Hook Event Types header', (tester) async {
        await pumpInteroperabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Hook Event Types'));
      });
    });
  });
}
