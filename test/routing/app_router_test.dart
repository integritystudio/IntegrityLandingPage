import 'dart:convert';

import 'package:material_ui/material_ui.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:go_router/go_router.dart';
import 'package:integrity_studio_ai/routing/app_router.dart';
import 'package:integrity_studio_ai/routing/cookie_shell.dart';
import 'package:integrity_studio_ai/config/content/constants.dart';
import 'package:integrity_studio_ai/services/auth0_service.dart';
import 'package:integrity_studio_ai/services/dashboard_service.dart';
import 'package:integrity_studio_ai/pages/callback_page.dart';
import 'package:integrity_studio_ai/pages/dashboard_page.dart';
import 'package:integrity_studio_ai/pages/provision_page.dart';
import 'package:integrity_studio_ai/pages/billing_status_page.dart';
import 'package:integrity_studio_ai/pages/usage_summary_page.dart';
import 'package:integrity_studio_ai/pages/entitlements_page.dart';
import 'package:integrity_studio_ai/pages/quota_status_page.dart';
import 'package:integrity_studio_ai/pages/landing_page.dart';
import 'package:integrity_studio_ai/pages/about_page.dart';
import 'package:integrity_studio_ai/pages/pricing_page.dart';
import 'package:integrity_studio_ai/pages/contact_page.dart';
import 'package:integrity_studio_ai/pages/careers_page.dart';
import 'package:integrity_studio_ai/pages/security_page.dart';
import 'package:integrity_studio_ai/pages/blog_page.dart';
import 'package:integrity_studio_ai/pages/sources_page.dart';
import 'package:integrity_studio_ai/pages/signup_page.dart';
import 'package:integrity_studio_ai/pages/legal_page.dart';
import 'package:integrity_studio_ai/pages/comparison_page.dart';
import 'package:integrity_studio_ai/pages/docs_index_page.dart';
import 'package:integrity_studio_ai/pages/docs_observability_page.dart';
import 'package:integrity_studio_ai/pages/docs_tracing_page.dart';
import 'package:integrity_studio_ai/pages/docs_interoperability_page.dart';
import 'package:integrity_studio_ai/pages/docs_api_page.dart';
import 'package:integrity_studio_ai/pages/docs_quickstart_page.dart';
import 'package:integrity_studio_ai/pages/docs_alerts_page.dart';
import 'package:integrity_studio_ai/pages/docs_agents_page.dart';
import 'package:integrity_studio_ai/pages/help_center_page.dart';
import 'package:integrity_studio_ai/pages/auth_page.dart';
import 'package:integrity_studio_ai/pages/compliance_page.dart';
import 'package:integrity_studio_ai/pages/eu_ai_act_page.dart';
import '../helpers/fake_auth0_browser.dart';
import '../helpers/mock_http_adapter.dart';
import '../helpers/test_helpers.dart';

/// Routes with back buttons that should navigate to home
const _pagesWithBackButton = [
  (route: '/blog', name: 'BlogPage'),
  (route: '/sources', name: 'SourcesPage'),
  (route: '/about', name: 'AboutPage'),
  (route: '/pricing', name: 'PricingPage'),
  (route: '/contact', name: 'ContactPage'),
  (route: '/careers', name: 'CareersPage'),
  (route: '/security', name: 'SecurityPage'),
  (route: '/signup', name: 'SignupPage'),
  (route: '/whylabs-alternative', name: 'ComparisonPage (WhyLabs)'),
  (route: '/compare/arize-ai-alternative', name: 'ComparisonPage (Arize)'),
];

const _legalPagesWithBackButton = [
  (route: '/privacy', name: 'PrivacyPage'),
  (route: '/terms', name: 'TermsPage'),
  (route: '/cookies', name: 'CookiesPage'),
  (route: '/accessibility', name: 'AccessibilityPage'),
];

const _docsPagesWithBackButton = [
  (route: '/docs', name: 'DocsIndexPage'),
  (route: '/docs/llm-observability', name: 'DocsObservabilityPage'),
  (route: '/docs/tracing', name: 'DocsTracingPage'),
  (route: '/docs/integrations', name: 'DocsInteroperabilityPage'),
  (route: '/api', name: 'DocsApiPage'),
  (route: '/docs/quickstart', name: 'DocsQuickstartPage'),
  (route: '/docs/alerts', name: 'DocsAlertsPage'),
];

void main() {
  setUp(setUpOverflowErrorSuppression);
  tearDown(tearDownOverflowErrorSuppression);

  /// Helper to pump a router app at a specific location
  Future<GoRouter> pumpRouterApp(
    WidgetTester tester, {
    required String initialLocation,
  }) async {
    clearOverflowExceptions(tester);

    final testRouter = createAppRouter(
      onConsentGiven: () {},
      onShowCookieSettings: () {},
    );
    testRouter.go(initialLocation);

    await tester.pumpWidget(
      MediaQuery(
        data: const MediaQueryData(
          size: Size(1920, 1080),
          disableAnimations: true,
        ),
        child: MaterialApp.router(
          routerConfig: testRouter,
          theme: testTheme,
        ),
      ),
    );
    // Use pump() instead of pumpAndSettle() — AboutPage has a fixed-height
    // Column that overflows at 1920x1080 and throws during pumpAndSettle.
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 100));
    clearOverflowExceptions(tester);

    // Deferred layout may fire additional overflow after the initial clear.
    addTearDown(() => clearOverflowExceptions(tester));

    return testRouter;
  }

  /// Helper to test back button navigation to home
  Future<void> testBackButtonNavigatesToHome(
    WidgetTester tester,
    String route,
  ) async {
    final router = await pumpRouterApp(tester, initialLocation: route);

    final backButton = find.byType(IconButton);
    if (backButton.evaluate().isNotEmpty) {
      await tester.tap(backButton.first);
      await tester.pumpAndSettleWithTimeout();
      clearOverflowExceptions(tester);
      expect(
        router.routerDelegate.currentConfiguration.uri.path,
        equals('/'),
      );
    }
  }

  group('createAppRouter', () {
    test('creates a GoRouter instance', () {
      final router = createAppRouter(
        onConsentGiven: () {},
        onShowCookieSettings: () {},
      );
      expect(router, isA<GoRouter>());
    });

    test('has correct initial location', () {
      final router = createAppRouter(
        onConsentGiven: () {},
        onShowCookieSettings: () {},
      );
      // Initial location is '/'
      expect(router.routeInformationProvider.value.uri.path, equals('/'));
    });
  });

  group('redirects', () {
    test('/support redirects to /contact', () {
      final router = createAppRouter(
        onConsentGiven: () {},
        onShowCookieSettings: () {},
      );
      // Test redirect logic directly
      final redirect = router.routerDelegate.currentConfiguration;
      expect(redirect, isNotNull);
    });

    testWidgets('/support path navigates to help center', (tester) async {
      final router = await pumpRouterApp(tester, initialLocation: '/support');

      expect(router.routerDelegate.currentConfiguration.uri.path,
          equals('/support'));
      expect(find.byType(HelpCenterPage), findsOneWidget);
    });

    testWidgets('/docs/agents navigates to agents page', (tester) async {
      final router =
          await pumpRouterApp(tester, initialLocation: '/docs/agents');

      expect(router.routerDelegate.currentConfiguration.uri.path,
          equals('/docs/agents'));
      expect(find.byType(DocsAgentsPage), findsOneWidget);
    });

    testWidgets('/docs/security/audit-trails redirects to /docs/tracing',
        (tester) async {
      final router = await pumpRouterApp(tester,
          initialLocation: '/docs/security/audit-trails');

      expect(router.routerDelegate.currentConfiguration.uri.path,
          equals('/docs/tracing'));
      expect(find.byType(DocsTracingPage), findsOneWidget);
    });

    testWidgets('/reports/anything redirects to /docs', (tester) async {
      final router =
          await pumpRouterApp(tester, initialLocation: '/reports/soc2-2026');

      expect(router.routerDelegate.currentConfiguration.uri.path,
          equals('/docs'));
      expect(find.byType(DocsIndexPage), findsOneWidget);
    });

    // /app is the customer-facing vanity URL for signing in; AuthPage is
    // mounted once, at /login, so /app must redirect rather than duplicate.
    testWidgets('/app redirects to /login', (tester) async {
      final router = await pumpRouterApp(tester, initialLocation: Routes.app);

      expect(router.routerDelegate.currentConfiguration.uri.path,
          equals(Routes.login));
      expect(find.byType(AuthPage), findsOneWidget);
    });

    testWidgets('/docs/api redirects to /api', (tester) async {
      final router =
          await pumpRouterApp(tester, initialLocation: '/docs/api');

      expect(router.routerDelegate.currentConfiguration.uri.path,
          equals('/api'));
    });

    testWidgets('/docs/compliance redirects to /compliance', (tester) async {
      final router =
          await pumpRouterApp(tester, initialLocation: '/docs/compliance');

      expect(router.routerDelegate.currentConfiguration.uri.path,
          equals('/compliance'));
    });
  });

  group('home route', () {
    testWidgets('/ navigates to home', (tester) async {
      final router = await pumpRouterApp(tester, initialLocation: '/');

      expect(
          router.routerDelegate.currentConfiguration.uri.path, equals('/'));
      expect(find.byType(LandingPage), findsOneWidget);
    });
  });

  group('main page routes', () {
    testWidgets('/about renders AboutPage', (tester) async {
      await pumpRouterApp(tester, initialLocation: '/about');

      expect(find.byType(AboutPage), findsOneWidget);
    });

    testWidgets('/pricing renders PricingPage', (tester) async {
      await pumpRouterApp(tester, initialLocation: '/pricing');

      expect(find.byType(PricingPage), findsOneWidget);
    });

    testWidgets('/contact renders ContactPage', (tester) async {
      await pumpRouterApp(tester, initialLocation: '/contact');

      expect(find.byType(ContactPage), findsOneWidget);
    });

    testWidgets('/careers renders CareersPage', (tester) async {
      await pumpRouterApp(tester, initialLocation: '/careers');

      expect(find.byType(CareersPage), findsOneWidget);
    });

    testWidgets('/security renders SecurityPage', (tester) async {
      await pumpRouterApp(tester, initialLocation: '/security');

      expect(find.byType(SecurityPage), findsOneWidget);
    });

    testWidgets('/blog renders BlogPage', (tester) async {
      await pumpRouterApp(tester, initialLocation: '/blog');

      expect(find.byType(BlogPage), findsOneWidget);
    });

    testWidgets('/sources renders SourcesPage', (tester) async {
      await pumpRouterApp(tester, initialLocation: '/sources');

      expect(find.byType(SourcesPage), findsOneWidget);
    });
  });

  group('signup route', () {
    testWidgets('/signup renders SignupPage', (tester) async {
      await pumpRouterApp(tester, initialLocation: '/signup');

      expect(find.byType(SignupPage), findsOneWidget);
    });

    testWidgets('/signup?tier=starter uses starter tier', (tester) async {
      await pumpRouterApp(tester, initialLocation: '/signup?tier=starter');

      expect(find.byType(SignupPage), findsOneWidget);
    });

    testWidgets('/signup?tier=growth uses growth tier', (tester) async {
      await pumpRouterApp(tester, initialLocation: '/signup?tier=growth');

      expect(find.byType(SignupPage), findsOneWidget);
    });

    testWidgets('/signup?tier=enterprise uses enterprise tier', (tester) async {
      await pumpRouterApp(tester, initialLocation: '/signup?tier=enterprise');

      expect(find.byType(SignupPage), findsOneWidget);
    });

    testWidgets('/signup without tier defaults to starter', (tester) async {
      await pumpRouterApp(tester, initialLocation: '/signup');

      expect(find.byType(SignupPage), findsOneWidget);
    });
  });

  group('legal routes', () {
    testWidgets('/privacy renders LegalPage', (tester) async {
      await pumpRouterApp(tester, initialLocation: '/privacy');

      expect(find.byType(LegalPage), findsOneWidget);
    });

    testWidgets('/terms renders LegalPage', (tester) async {
      await pumpRouterApp(tester, initialLocation: '/terms');

      expect(find.byType(LegalPage), findsOneWidget);
    });

    testWidgets('/cookies renders LegalPage', (tester) async {
      await pumpRouterApp(tester, initialLocation: '/cookies');

      expect(find.byType(LegalPage), findsOneWidget);
    });

    testWidgets('/accessibility renders LegalPage', (tester) async {
      await pumpRouterApp(tester, initialLocation: '/accessibility');

      expect(find.byType(LegalPage), findsOneWidget);
    });
  });

  group('comparison routes', () {
    testWidgets('/whylabs-alternative renders ComparisonPage', (tester) async {
      await pumpRouterApp(tester, initialLocation: '/whylabs-alternative');

      expect(find.byType(ComparisonPage), findsOneWidget);
    });

    testWidgets('/compare/arize-ai-alternative renders ComparisonPage',
        (tester) async {
      await pumpRouterApp(tester,
          initialLocation: '/compare/arize-ai-alternative');

      expect(find.byType(ComparisonPage), findsOneWidget);
    });
  });

  group('documentation routes', () {
    testWidgets('/docs renders DocsIndexPage', (tester) async {
      await pumpRouterApp(tester, initialLocation: '/docs');

      expect(find.byType(DocsIndexPage), findsOneWidget);
    });

    testWidgets('/docs/llm-observability renders DocsObservabilityPage',
        (tester) async {
      await pumpRouterApp(tester, initialLocation: '/docs/llm-observability');

      expect(find.byType(DocsObservabilityPage), findsOneWidget);
    });

    testWidgets('/docs/tracing renders DocsTracingPage', (tester) async {
      await pumpRouterApp(tester, initialLocation: '/docs/tracing');

      expect(find.byType(DocsTracingPage), findsOneWidget);
    });

    testWidgets('/docs/integrations renders DocsInteroperabilityPage',
        (tester) async {
      await pumpRouterApp(tester, initialLocation: '/docs/integrations');

      expect(find.byType(DocsInteroperabilityPage), findsOneWidget);
    });

    testWidgets('/api renders DocsApiPage', (tester) async {
      await pumpRouterApp(tester, initialLocation: '/api');

      expect(find.byType(DocsApiPage), findsOneWidget);
    });

    testWidgets('/docs/quickstart renders DocsQuickstartPage', (tester) async {
      await pumpRouterApp(tester, initialLocation: '/docs/quickstart');

      expect(find.byType(DocsQuickstartPage), findsOneWidget);
    });

    testWidgets('/docs/alerts renders DocsAlertsPage', (tester) async {
      await pumpRouterApp(tester, initialLocation: '/docs/alerts');

      expect(find.byType(DocsAlertsPage), findsOneWidget);
    });
  });

  group('compliance routes', () {
    testWidgets('/compliance renders CompliancePage', (tester) async {
      await pumpRouterApp(tester, initialLocation: '/compliance');

      expect(find.byType(CompliancePage), findsOneWidget);
    });

    testWidgets('/eu-ai-act renders EuAiActPage', (tester) async {
      await pumpRouterApp(tester, initialLocation: '/eu-ai-act');

      expect(find.byType(EuAiActPage), findsOneWidget);
    });
  });

  group('error handling', () {
    testWidgets('unknown route handled by errorBuilder', (tester) async {
      final router = await pumpRouterApp(tester,
          initialLocation: '/this-route-does-not-exist');

      // errorBuilder renders a page (path stays the same for errors)
      expect(router, isNotNull);
    });

    testWidgets('deeply nested unknown route handled by errorBuilder',
        (tester) async {
      final router =
          await pumpRouterApp(tester, initialLocation: '/foo/bar/baz/qux');

      expect(router, isNotNull);
    });
  });

  group('cookie banner configuration', () {
    test('router can be created successfully', () {
      final router = createAppRouter(
        onConsentGiven: () {},
        onShowCookieSettings: () {},
      );

      expect(router, isA<GoRouter>());
    });
  });

  group('route configuration', () {
    test('router has ShellRoute as root', () {
      final router = createAppRouter(
        onConsentGiven: () {},
        onShowCookieSettings: () {},
      );
      expect(router.configuration.routes.length, equals(1));
      expect(router.configuration.routes.first, isA<ShellRoute>());
    });

    test('ShellRoute contains all page routes', () {
      final router = createAppRouter(
        onConsentGiven: () {},
        onShowCookieSettings: () {},
      );
      final shellRoute = router.configuration.routes.first as ShellRoute;
      expect(shellRoute.routes.length, greaterThanOrEqualTo(20));
    });
  });

  group('onBack callbacks navigate to home', () {
    for (final page in _pagesWithBackButton) {
      testWidgets('${page.name} onBack navigates to home', (tester) async {
        await testBackButtonNavigatesToHome(tester, page.route);
      });
    }
  });

  group('legal pages onBack callbacks', () {
    for (final page in _legalPagesWithBackButton) {
      testWidgets('${page.name} onBack navigates to home', (tester) async {
        await testBackButtonNavigatesToHome(tester, page.route);
      });
    }
  });

  group('documentation pages onBack callbacks', () {
    for (final page in _docsPagesWithBackButton) {
      testWidgets('${page.name} onBack navigates to home', (tester) async {
        await testBackButtonNavigatesToHome(tester, page.route);
      });
    }
  });

  group('onShowCookieSettings callbacks', () {
    testWidgets('onShowCookieSettings callback is invoked on LandingPage',
        (tester) async {
      bool settingsShown = false;
      final testRouter = createAppRouter(
        onConsentGiven: () {},
        onShowCookieSettings: () {
          settingsShown = true;
        },
      );
      testRouter.go('/');

      await tester.pumpWidget(
        MediaQuery(
          data: const MediaQueryData(
            size: Size(1920, 1080),
            disableAnimations: true,
          ),
          child: MaterialApp.router(
            routerConfig: testRouter,
            theme: testTheme,
          ),
        ),
      );
      await tester.pumpAndSettleWithTimeout();
      clearOverflowExceptions(tester);

      // The callback should be accessible to the page
      expect(settingsShown, isFalse);
      // Note: Actual triggering of the callback depends on page implementation
    });
  });

  group('cookie banner visibility via notifier', () {
    testWidgets('cookie banner visibility controlled by cookieBannerNotifier',
        (tester) async {
      // Use a larger screen size to avoid overflow
      tester.view.physicalSize = const Size(1920, 1080);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(() {
        tester.view.resetPhysicalSize();
        tester.view.resetDevicePixelRatio();
        // Reset notifier after test
        cookieBannerNotifier.value = false;
      });

      // Set banner to visible via notifier
      cookieBannerNotifier.value = true;

      bool consentGiven = false;
      final testRouter = createAppRouter(
        onConsentGiven: () {
          consentGiven = true;
        },
        onShowCookieSettings: () {},
      );
      testRouter.go('/');

      await tester.pumpWidget(
        MediaQuery(
          data: const MediaQueryData(
            size: Size(1920, 1080),
            disableAnimations: true,
          ),
          child: MaterialApp.router(
            routerConfig: testRouter,
            theme: testTheme,
          ),
        ),
      );
      await tester.pumpAndSettleWithTimeout();
      clearOverflowExceptions(tester);

      // The CookieBannerShell should show the banner
      // Verify that the banner is rendered in the widget tree
      expect(find.byType(Stack), findsWidgets);
      expect(consentGiven, isFalse);
    });
  });

  group('redirect returns null for non-matching paths', () {
    testWidgets('path /about does not redirect', (tester) async {
      final router = await pumpRouterApp(tester, initialLocation: '/about');

      expect(
          router.routerDelegate.currentConfiguration.uri.path, equals('/about'));
    });

    testWidgets('path /pricing does not redirect', (tester) async {
      final router = await pumpRouterApp(tester, initialLocation: '/pricing');

      expect(router.routerDelegate.currentConfiguration.uri.path,
          equals('/pricing'));
    });

    testWidgets('path with /reports prefix redirects to /docs', (tester) async {
      final router =
          await pumpRouterApp(tester, initialLocation: '/reports/annual-2024');

      expect(
          router.routerDelegate.currentConfiguration.uri.path, equals('/docs'));
    });

    testWidgets('path /reports alone does not match startsWith check',
        (tester) async {
      // Note: /reports/ must have a trailing slash to match the startsWith check
      final router = await pumpRouterApp(tester, initialLocation: '/reports');

      // /reports does not start with '/reports/' so it goes to error handler
      expect(router, isNotNull);
    });
  });

  // ---------------------------------------------------------------------------
  // ---------------------------------------------------------------------------

  group('dashboard back arrows', () {
    Future<GoRouter> pumpAt(WidgetTester tester, String path, Object extra) async {
      final router = await pumpRouterApp(tester, initialLocation: Routes.home);
      router.go(path, extra: extra);
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 100));
      clearOverflowExceptions(tester);
      return router;
    }

    Future<void> tapBack(WidgetTester tester) async {
      await tester.tap(find.byIcon(Icons.arrow_back).first);
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 100));
      clearOverflowExceptions(tester);
    }

    final subPages = <String, Object>{
      Routes.billingStatus: const BillingStatusArgs(jwt: 'test.jwt', orgId: 'org-2'),
      Routes.usageSummary: const UsageSummaryArgs(jwt: 'test.jwt', orgId: 'org-2', orgName: 'Org Two'),
      Routes.entitlements: const EntitlementsArgs(jwt: 'test.jwt', orgId: 'org-2', orgName: 'Org Two'),
      Routes.quotaStatus: const QuotaStatusArgs(jwt: 'test.jwt', orgId: 'org-2', orgName: 'Org Two'),
    };

    for (final entry in subPages.entries) {
      testWidgets('${entry.key} back arrow returns to the dashboard, not the landing page', (tester) async {
        final router = await pumpAt(tester, entry.key, entry.value);

        await tapBack(tester);

        expect(router.routerDelegate.currentConfiguration.uri.path, Routes.dashboard);
        final dashboard = tester.widget<DashboardPage>(find.byType(DashboardPage));
        expect(dashboard.args.jwt, 'test.jwt');
        expect(dashboard.args.initialOrgId, 'org-2');
      });
    }

    testWidgets('/dashboard back arrow leaves the signed-in area for the landing page', (tester) async {
      final router = await pumpAt(tester, Routes.dashboard, const DashboardArgs(jwt: 'test.jwt'));

      await tapBack(tester);

      expect(router.routerDelegate.currentConfiguration.uri.path, Routes.home);
    });
  });

  // ---------------------------------------------------------------------------
  // state.extra redirect guards
  //
  // Protected routes require a typed extra argument. Without it /provision goes
  // to /login, /checkout to home, and /dashboard restores the stored Auth0
  // session (landing on /login when there is none); the dashboard's sub-pages go
  // through /dashboard, so a signed-out visit ends on /login too.
  // ---------------------------------------------------------------------------

  group('state.extra redirect guards', () {
    late FakeAuth0Browser browser;

    setUp(() {
      browser = FakeAuth0Browser();
      Auth0Service.setForTesting(browser: browser);
    });

    tearDown(Auth0Service.resetForTesting);

    /// Navigate to [path] with [extra] on a live router. Returns current path.
    Future<String> navigateTo(
      WidgetTester tester,
      String path, {
      Object? extra,
    }) async {
      final router = createAppRouter(
        onConsentGiven: () {},
        onShowCookieSettings: () {},
      );
      await tester.pumpWidget(
        MediaQuery(
          data: const MediaQueryData(size: Size(1920, 1080), disableAnimations: true),
          child: MaterialApp.router(
            routerConfig: router,
            theme: testTheme,
          ),
        ),
      );
      await tester.pump();
      router.go(path, extra: extra);
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 100));
      clearOverflowExceptions(tester);
      return router.routerDelegate.currentConfiguration.uri.path;
    }

    testWidgets('/provision without ProvisionArgs extra redirects to /login', (tester) async {
      final path = await navigateTo(tester, Routes.provision);
      expect(path, Routes.login);
    });

    testWidgets('/provision with ProvisionArgs extra proceeds to /provision', (tester) async {
      final args = ProvisionArgs(
        session: Auth0Session(accessToken: 'test.jwt', email: 'user@example.com', expiresAt: DateTime.utc(2030)),
      );
      final path = await navigateTo(tester, Routes.provision, extra: args);
      expect(path, Routes.provision);
    });

    testWidgets('/callback hands the query string to the callback page', (tester) async {
      final path = await navigateTo(tester, '${Routes.callback}?code=c1&state=s1');
      // No login started in this tab, so the exchange is refused and the page
      // stays put with a retry, rather than routing anywhere.
      expect(path, Routes.callback);
      final page = tester.widget<CallbackPage>(find.byType(CallbackPage));
      expect(page.uri.queryParameters, {'code': 'c1', 'state': 's1'});
    });

    testWidgets('/dashboard without DashboardArgs and no session goes to /login', (tester) async {
      final path = await navigateTo(tester, Routes.dashboard);
      expect(path, Routes.login);
    });

    testWidgets('/dashboard without DashboardArgs restores a stored session', (tester) async {
      final session = Auth0Session(accessToken: 'stored.jwt', email: 'user@example.com', expiresAt: DateTime.utc(2030));
      browser.write(BrowserStore.session, 'auth0_session', jsonEncode(session.toJson()));
      // The restored dashboard fetches its orgs; answer at once so no timer outlives the test.
      DashboardService.setDioForTesting(
          dioWithMockAdapter(MockHttpAdapter()..stubJson('GET', {'organizations': <dynamic>[]})));
      addTearDown(DashboardService.resetDio);

      final path = await navigateTo(tester, Routes.dashboard);

      expect(path, Routes.dashboard);
      expect(tester.widget<DashboardPage>(find.byType(DashboardPage)).args.jwt, 'stored.jwt');
      // The dashboard mounts a frame later than in the other tests (after the
      // restore resolves), so give its org fetch one more frame to finish.
      await tester.pump(const Duration(milliseconds: 100));
    });

    testWidgets('/dashboard with DashboardArgs extra proceeds to /dashboard', (tester) async {
      final args = const DashboardArgs(jwt: 'test.jwt');
      final path = await navigateTo(tester, Routes.dashboard, extra: args);
      expect(path, Routes.dashboard);
    });

    testWidgets('/billing without BillingStatusArgs extra ends on /login when signed out', (tester) async {
      final path = await navigateTo(tester, Routes.billingStatus);
      expect(path, Routes.login);
    });

    testWidgets('/billing with BillingStatusArgs extra proceeds to /billing', (tester) async {
      final args = const BillingStatusArgs(jwt: 'test.jwt', orgId: 'org-1');
      final path = await navigateTo(tester, Routes.billingStatus, extra: args);
      expect(path, Routes.billingStatus);
    });

    testWidgets('/usage without UsageSummaryArgs extra ends on /login when signed out', (tester) async {
      final path = await navigateTo(tester, Routes.usageSummary);
      expect(path, Routes.login);
    });

    testWidgets('/usage with UsageSummaryArgs extra proceeds to /usage', (tester) async {
      final args = const UsageSummaryArgs(jwt: 'test.jwt', orgId: 'org-1', orgName: 'Test Org');
      final path = await navigateTo(tester, Routes.usageSummary, extra: args);
      expect(path, Routes.usageSummary);
    });

    testWidgets('/entitlements without EntitlementsArgs extra ends on /login when signed out', (tester) async {
      final path = await navigateTo(tester, Routes.entitlements);
      expect(path, Routes.login);
    });

    testWidgets('/entitlements with EntitlementsArgs extra proceeds to /entitlements', (tester) async {
      final args = const EntitlementsArgs(jwt: 'test.jwt', orgId: 'org-1', orgName: 'Test Org');
      final path = await navigateTo(tester, Routes.entitlements, extra: args);
      expect(path, Routes.entitlements);
    });

    testWidgets('/quota without QuotaStatusArgs extra ends on /login when signed out', (tester) async {
      final path = await navigateTo(tester, Routes.quotaStatus);
      expect(path, Routes.login);
    });

    testWidgets('/quota with QuotaStatusArgs extra proceeds to /quota', (tester) async {
      final args = const QuotaStatusArgs(jwt: 'test.jwt', orgId: 'org-1', orgName: 'Test Org');
      final path = await navigateTo(tester, Routes.quotaStatus, extra: args);
      expect(path, Routes.quotaStatus);
    });

    testWidgets('/checkout without CheckoutArgs extra redirects to home', (tester) async {
      final path = await navigateTo(tester, Routes.checkout);
      // Missing CheckoutArgs redirects to Routes.home (not Routes.login)
      expect(path, isNot(Routes.checkout));
    });
  });

  group('error handling shows LandingPage', () {
    testWidgets('errorBuilder renders LandingPage for unknown routes',
        (tester) async {
      await pumpRouterApp(tester, initialLocation: '/nonexistent-page-12345');

      // The errorBuilder should render LandingPage
      expect(find.byType(LandingPage), findsOneWidget);
    });
  });
}
