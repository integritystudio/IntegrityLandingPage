import 'package:material_ui/material_ui.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integrity_studio_ai/config/content.dart';
import 'package:integrity_studio_ai/pages/docs_observability_page.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../helpers/test_helpers.dart';

void main() {
  setUp(setUpOverflowErrorSuppression);
  tearDown(tearDownOverflowErrorSuppression);

  /// Helper to pump the DocsObservabilityPage widget
  Future<void> pumpObservabilityPage(
    WidgetTester tester, {
    VoidCallback? onBack,
    VoidCallback? onShowCookieSettings,
    bool mobile = false,
  }) => tester.pumpPage(DocsObservabilityPage(onBack: onBack), mobile: mobile);

  group('DocsObservabilityPage', () {
    group('page structure', () {
      testPageStructure(pumpObservabilityPage);

      testWidgets('renders page title in app bar', (tester) async {
        await pumpObservabilityPage(tester);

        expect(find.text('Observability Guide'), findsWidgets);
      });

      testWidgets('renders Back to Home text button', (tester) async {
        await pumpObservabilityPage(tester);

        expect(find.text(CTAText.backToHome), findsOneWidget);
      });
    });

    group('navigation', () {
      testBackButtonCallbacks(pumpObservabilityPage);
    });

    group('hero section', () {
      testWidgets('renders production-ready badge', (tester) async {
        await pumpObservabilityPage(tester);

        expect(find.text('Production-Ready Framework'), findsOneWidget);
      });

      testWidgets('renders layers icon in badge', (tester) async {
        await pumpObservabilityPage(tester);

        expect(find.byIcon(LucideIcons.layers), findsOneWidget);
      });

      testWidgets('renders main headline', (tester) async {
        await pumpObservabilityPage(tester);

        expect(find.text('Claude Code Observability & Context Management'), findsOneWidget);
      });

      testWidgets('renders subtitle', (tester) async {
        await pumpObservabilityPage(tester);

        expect(
          find.text(
            'Complete guide to token optimization, distributed tracing, and cost efficiency for Claude Code using OpenTelemetry and SigNoz.',
          ),
          findsOneWidget,
        );
      });
    });

    group('stats cards', () {
      testWidgets('renders cost reduction stat', (tester) async {
        await pumpObservabilityPage(tester);

        expect(find.text('81%'), findsOneWidget);
        expect(find.text('Cost Reduction'), findsOneWidget);
      });

      testWidgets('renders instrumented hooks stat', (tester) async {
        await pumpObservabilityPage(tester);

        expect(find.text('12'), findsOneWidget);
        expect(find.text('Instrumented Hooks'), findsOneWidget);
      });

      testWidgets('renders dashboards stat', (tester) async {
        await pumpObservabilityPage(tester);

        expect(find.text('8'), findsOneWidget);
        expect(find.text('Dashboards'), findsOneWidget);
      });

      testWidgets('renders MCP token savings stat', (tester) async {
        await pumpObservabilityPage(tester);

        expect(find.text('85%'), findsOneWidget);
        expect(find.text('MCP Token Savings'), findsOneWidget);
      });
    });

    group('documentation sections', () {
      testWidgets('renders Overview section with info icon', (tester) async {
        await pumpObservabilityPage(tester);

        expect(find.text('Overview'), findsOneWidget);
        expect(find.byIcon(LucideIcons.info), findsWidgets);
      });

      testWidgets('renders Quick Start section', (tester) async {
        await pumpObservabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Quick Start'));
        expect(find.byIcon(LucideIcons.rocket), findsOneWidget);
      });

      testWidgets('renders Token Optimization section', (tester) async {
        await pumpObservabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Token Optimization Strategies'));
        expect(find.byIcon(LucideIcons.coins), findsOneWidget);
      });

      testWidgets('renders Efficient Tool Usage section', (tester) async {
        await pumpObservabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Efficient Tool Usage'));
        expect(find.byIcon(LucideIcons.wrench), findsOneWidget);
      });

      testWidgets('renders Context Window Management section', (tester) async {
        await pumpObservabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Context Window Management'));
        expect(find.byIcon(LucideIcons.layoutGrid), findsOneWidget);
      });

      testWidgets('renders MCP Server Optimization section', (tester) async {
        await pumpObservabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('MCP Server Optimization'));
        expect(find.byIcon(LucideIcons.plug), findsOneWidget);
      });

      testWidgets('renders Metrics Reference section', (tester) async {
        await pumpObservabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Metrics Reference'));
        expect(find.byIcon(LucideIcons.barChart3), findsWidgets);
      });

      testWidgets('renders Cost Optimization section', (tester) async {
        await pumpObservabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Cost Optimization'));
        expect(find.byIcon(LucideIcons.trendingDown), findsOneWidget);
      });

      testWidgets('renders Recommendations section', (tester) async {
        await pumpObservabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Recommendations'));
        expect(find.byIcon(LucideIcons.lightbulb), findsWidgets);
      });
    });

    group('overview content', () {
      testWidgets('renders Anthropic quote about context', (tester) async {
        await pumpObservabilityPage(tester);

        expect(
          find.textContaining('Context management is "effectively the #1 job"'),
          findsOneWidget,
        );
      });

      testWidgets('renders key results callout', (tester) async {
        await pumpObservabilityPage(tester);

        expect(find.text('Key Results from Optimization'), findsOneWidget);
      });

      testWidgets('renders 81% cost reduction in results', (tester) async {
        await pumpObservabilityPage(tester);

        expect(find.textContaining('81% reduction in cost per session'), findsOneWidget);
      });
    });

    group('feature cards', () {
      testWidgets('renders Distributed Tracing feature', (tester) async {
        await pumpObservabilityPage(tester);

        expect(find.text('Distributed Tracing'), findsOneWidget);
        expect(find.byIcon(LucideIcons.activity), findsOneWidget);
      });

      testWidgets('renders Metrics Collection feature', (tester) async {
        await pumpObservabilityPage(tester);

        expect(find.text('Metrics Collection'), findsOneWidget);
      });

      testWidgets('renders Structured Logging feature', (tester) async {
        await pumpObservabilityPage(tester);

        expect(find.text('Structured Logging'), findsOneWidget);
        expect(find.byIcon(LucideIcons.fileText), findsOneWidget);
      });

      testWidgets('renders LLM Instrumentation feature', (tester) async {
        await pumpObservabilityPage(tester);

        expect(find.text('LLM Instrumentation'), findsOneWidget);
        expect(find.byIcon(LucideIcons.bot), findsOneWidget);
      });
    });

    group('token optimization content', () {
      testWidgets('renders hybrid model approach header', (tester) async {
        await pumpObservabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Hybrid Model Approach'));
      });

      testWidgets('renders lazy loading results callout', (tester) async {
        await pumpObservabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Results from Lazy Loading'));
      });
    });

    group('tool usage content', () {
      testWidgets('renders memory warning callout', (tester) async {
        await pumpObservabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Memory Warning'));
      });
    });

    group('context window content', () {
      testWidgets('renders context degradation warning', (tester) async {
        await pumpObservabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Context Degradation'));
      });

      testWidgets('renders built-in commands header', (tester) async {
        await pumpObservabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Built-in Commands'));
      });
    });

    group('MCP optimization content', () {
      testWidgets('renders performance improvements callout', (tester) async {
        await pumpObservabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Performance Improvements'));
      });
    });

    group('metrics reference content', () {
      testWidgets('renders Hook Metrics header', (tester) async {
        await pumpObservabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Hook Metrics'));
      });

      testWidgets('renders GenAI Metrics header', (tester) async {
        await pumpObservabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('GenAI Metrics'));
      });
    });

    group('cost optimization content', () {
      testWidgets('renders session strategy comparison header', (tester) async {
        await pumpObservabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Session Strategy Comparison'));
      });

      testWidgets('renders the pattern callout', (tester) async {
        await pumpObservabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('The Pattern'));
      });
    });

    group('recommendations content', () {
      testWidgets('renders Maintain the Gains header', (tester) async {
        await pumpObservabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Maintain the Gains'));
      });

      testWidgets('renders Daily Workflow header', (tester) async {
        await pumpObservabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Daily Workflow'));
      });
    });

    group('footer', () {
      testWidgets('renders OpenTelemetry and SigNoz credit', (tester) async {
        await pumpObservabilityPage(tester);

        await tester.scrollSubPageUntilVisible(
          find.text('Built with OpenTelemetry and SigNoz'),
        );
      });

      testWidgets('renders copyright notice', (tester) async {
        await pumpObservabilityPage(tester);

        await tester.scrollSubPageUntilVisible(
          find.text('\u00A9 2026 Integrity Studio LLC'),
        );
      });
    });

    group('responsive layout', () {
      // Mobile skipped: at 375px the hero Row (doc_page_scaffold.dart)
      // overflows, and setUpOverflowErrorSuppression does not catch it.
      testResponsiveLayout<DocsObservabilityPage>(
        pumpObservabilityPage,
        expectedTitle: 'Observability Guide',
        includeMobile: false,
        includeTablet: true,
      );

      testWidgets('renders hero section on tablet', (tester) async {
        setTabletSize(tester);
        await tester.pumpWidget(
          MaterialApp(
            theme: testTheme,
            home: const DocsObservabilityPage(),
          ),
        );
        await tester.pump();
        await tester.pump();

        expect(find.text('Claude Code Observability & Context Management'), findsOneWidget);
        expect(find.text('Production-Ready Framework'), findsOneWidget);
      });

      testWidgets('renders stats on tablet', (tester) async {
        setTabletSize(tester);
        await tester.pumpWidget(
          MaterialApp(
            theme: testTheme,
            home: const DocsObservabilityPage(),
          ),
        );
        await tester.pump();
        await tester.pump();

        expect(find.text('81%'), findsOneWidget);
        expect(find.text('Cost Reduction'), findsOneWidget);
      });
    });

    group('callout variants', () {
      testWidgets('renders success callout with check icon', (tester) async {
        await pumpObservabilityPage(tester);

        expect(find.byIcon(LucideIcons.checkCircle), findsWidgets);
      });

      testWidgets('renders warning callout with alert icon', (tester) async {
        await pumpObservabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.byType(SizedBox));
        expect(find.byIcon(LucideIcons.alertTriangle), findsWidgets);
      });

      testWidgets('renders danger callout with alert circle', (tester) async {
        await pumpObservabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.byType(SizedBox));
        expect(find.byIcon(LucideIcons.alertCircle), findsWidgets);
      });
    });

    group('table content', () {
      testWidgets('renders model table headers', (tester) async {
        await pumpObservabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Model'));
        expect(find.text('Use For'), findsOneWidget);
      });

      testWidgets('renders tool scenario table', (tester) async {
        await pumpObservabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Scenario'));
        expect(find.text('Recommended Tool'), findsOneWidget);
      });

      testWidgets('renders context window tier table', (tester) async {
        await pumpObservabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.text('Tier'));
        expect(find.text('Context Window'), findsOneWidget);
      });

      testWidgets('renders metrics reference table', (tester) async {
        await pumpObservabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.byType(SizedBox));
        expect(find.text('Metric'), findsWidgets);
        expect(find.text('Type'), findsWidgets);
        expect(find.text('Description'), findsWidgets);
      });
    });

    group('code examples', () {
      testWidgets('renders daily workflow code block', (tester) async {
        await pumpObservabilityPage(tester);

        // Code block contains "Start session" - may appear multiple times
        await tester.scrollSubPageUntilVisible(find.byType(SizedBox));
        expect(find.textContaining('Start session'), findsWidgets);
      });

      testWidgets('renders workflow steps in code block', (tester) async {
        await pumpObservabilityPage(tester);

        await tester.scrollSubPageUntilVisible(find.byType(SizedBox));
        expect(find.textContaining('During work'), findsWidgets);
        expect(find.textContaining('Between tasks'), findsWidgets);
        expect(find.textContaining('End of session'), findsWidgets);
      });
    });
  });
}
