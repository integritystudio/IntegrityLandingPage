import 'package:material_ui/material_ui.dart';
import 'package:go_router/go_router.dart';
import 'package:integrity_studio_ai/config/content/constants.dart';
import 'package:integrity_studio_ai/routing/cookie_shell.dart';
import 'package:integrity_studio_ai/pages/landing_page.dart';
import 'package:integrity_studio_ai/pages/blog_page.dart';
import 'package:integrity_studio_ai/pages/comparison_page.dart';
import 'package:integrity_studio_ai/pages/sources_page.dart';
import 'package:integrity_studio_ai/pages/legal_page.dart';
import 'package:integrity_studio_ai/pages/about_page.dart';
import 'package:integrity_studio_ai/pages/signup_page.dart';
import 'package:integrity_studio_ai/pages/auth_page.dart';
import 'package:integrity_studio_ai/pages/callback_page.dart';
import 'package:integrity_studio_ai/pages/provision_page.dart';
import 'package:integrity_studio_ai/pages/sender_health_page.dart';
import 'package:integrity_studio_ai/pages/billing_status_page.dart';
import 'package:integrity_studio_ai/pages/entitlements_page.dart';
import 'package:integrity_studio_ai/pages/usage_summary_page.dart';
import 'package:integrity_studio_ai/pages/quota_status_page.dart';
import 'package:integrity_studio_ai/pages/pricing_page.dart';
import 'package:integrity_studio_ai/services/provisioning_service.dart';
import 'package:integrity_studio_ai/pages/contact_page.dart';
import 'package:integrity_studio_ai/pages/careers_page.dart';
import 'package:integrity_studio_ai/pages/security_page.dart';
import 'package:integrity_studio_ai/pages/docs_observability_page.dart';
import 'package:integrity_studio_ai/pages/docs_tracing_page.dart';
import 'package:integrity_studio_ai/pages/docs_interoperability_page.dart';
import 'package:integrity_studio_ai/pages/docs_api_page.dart';
import 'package:integrity_studio_ai/pages/docs_quickstart_page.dart';
import 'package:integrity_studio_ai/pages/docs_alerts_page.dart';
import 'package:integrity_studio_ai/pages/docs_index_page.dart';
import 'package:integrity_studio_ai/pages/docs_agents_page.dart';
import 'package:integrity_studio_ai/pages/compliance_page.dart';
import 'package:integrity_studio_ai/pages/eu_ai_act_page.dart';
import 'package:integrity_studio_ai/pages/api_toolkit_page.dart';
import 'package:integrity_studio_ai/pages/help_center_page.dart';
import 'package:integrity_studio_ai/pages/features_page.dart';
import 'package:integrity_studio_ai/pages/status_page.dart';
import 'package:integrity_studio_ai/pages/demo_page.dart';
import 'package:integrity_studio_ai/pages/request_success_page.dart';
import 'package:integrity_studio_ai/pages/request_failure_page.dart';
import 'package:integrity_studio_ai/pages/dashboard_page.dart';
import 'package:integrity_studio_ai/pages/checkout_page.dart';
import 'package:integrity_studio_ai/pages/checkout_success_page.dart';

/// Returns a callback that navigates to the home route.
/// Used to avoid repeating `() => context.go(Routes.home)` across every route.
VoidCallback _goHome(BuildContext context) => () => context.go(Routes.home);

/// Returns a callback that takes a dashboard sub-page back to the dashboard.
/// The dashboard opens its sub-pages with `go`, so there is nothing to pop, and
/// `/dashboard` needs its [DashboardArgs] again; they are rebuilt from the
/// sub-page's own token and org, which also keeps that org selected.
VoidCallback _backToDashboard(BuildContext context, {required String jwt, required String orgId}) =>
    () => context.go(Routes.dashboard, extra: DashboardArgs(jwt: jwt, initialOrgId: orgId));

GoRoute _homeRoute(VoidCallback onShowCookieSettings) => GoRoute(
      path: '/',
      builder: (context, state) => LandingPage(
        onShowCookieSettings: onShowCookieSettings,
        scrollToSection: state.uri.queryParameters['section'],
      ),
    );

List<GoRoute> _blogRoutes() => [
      GoRoute(
        path: '/blog',
        builder: (context, state) => BlogPage(onBack: _goHome(context)),
      ),
      GoRoute(
        path: '/whylabs-alternative',
        builder: (context, state) => ComparisonPage.whylabs(onBack: _goHome(context)),
      ),
      GoRoute(
        path: '/compare/arize-ai-alternative',
        builder: (context, state) => ComparisonPage.arize(onBack: _goHome(context)),
      ),
      GoRoute(
        path: '/sources',
        builder: (context, state) => SourcesPage(onBack: _goHome(context)),
      ),
    ];

List<GoRoute> _mainPageRoutes(VoidCallback onShowCookieSettings) => [
      GoRoute(
        path: '/about',
        builder: (context, state) => AboutPage(
          onBack: _goHome(context),
          onShowCookieSettings: onShowCookieSettings,
        ),
      ),
      GoRoute(
        path: '/features',
        builder: (context, state) => FeaturesPage(
          onBack: _goHome(context),
          onShowCookieSettings: onShowCookieSettings,
        ),
      ),
      GoRoute(
        path: '/status',
        builder: (context, state) => StatusPage(
          onBack: _goHome(context),
          onShowCookieSettings: onShowCookieSettings,
        ),
      ),
      GoRoute(
        path: '/pricing',
        builder: (context, state) => PricingPage(
          onBack: _goHome(context),
          onShowCookieSettings: onShowCookieSettings,
        ),
      ),
      GoRoute(
        path: '/contact',
        builder: (context, state) => ContactPage(
          onBack: _goHome(context),
          onShowCookieSettings: onShowCookieSettings,
          ref: state.uri.queryParameters['ref'],
        ),
      ),
      GoRoute(
        path: '/demo',
        builder: (context, state) => DemoPage(onBack: _goHome(context)),
      ),
      GoRoute(
        path: '/careers',
        builder: (context, state) => CareersPage(
          onBack: _goHome(context),
          onShowCookieSettings: onShowCookieSettings,
        ),
      ),
    ];

List<GoRoute> _authRoutes(VoidCallback onShowCookieSettings) => [
      GoRoute(
        path: '/request_success',
        builder: (context, state) => RequestSuccessPage(
          onBack: _goHome(context),
          onShowCookieSettings: onShowCookieSettings,
        ),
      ),
      GoRoute(
        path: '/request_failure',
        builder: (context, state) => RequestFailurePage(
          onBack: _goHome(context),
          onShowCookieSettings: onShowCookieSettings,
          error: state.extra as String?,
        ),
      ),
      GoRoute(
        path: '/support',
        builder: (context, state) => HelpCenterPage(onBack: _goHome(context)),
      ),
      GoRoute(
        path: '/signup',
        builder: (context, state) => SignupPage(
          tier: SignupTiers.normalize(state.uri.queryParameters['tier']),
          onBack: _goHome(context),
        ),
      ),
      GoRoute(
        path: '/login',
        builder: (context, state) => AuthPage(onBack: _goHome(context)),
      ),
      // Auth0 Universal Login returns here with ?code=&state= (both SPA clients
      // list <origin>/callback as an allowed callback URL).
      GoRoute(
        path: Routes.callback,
        builder: (context, state) => CallbackPage(uri: state.uri),
      ),
      // /app is the customer-facing vanity URL; AuthPage is mounted once, at
      // Routes.login. Kept as a redirect so existing links keep working.
      GoRoute(
        path: Routes.app,
        redirect: (context, state) => Routes.login,
      ),
      // Password reset lives on the Auth0 login page; kept so old links still land.
      GoRoute(
        path: Routes.forgotPassword,
        redirect: (context, state) => Routes.login,
      ),
      GoRoute(
        path: '/provision',
        redirect: (context, state) {
          // The session must arrive via state.extra from the Auth0 callback.
          // Never accept a token from the URL: that allows login-CSRF (an
          // attacker deep-links the victim into an attacker-controlled session).
          if (state.extra is ProvisionArgs) return null;
          return Routes.login;
        },
        builder: (context, state) => ProvisionPage(
          args: state.extra as ProvisionArgs,
          onBack: _goHome(context),
        ),
      ),
      GoRoute(
        path: Routes.checkout,
        redirect: (context, state) {
          if (state.extra is! CheckoutArgs) return Routes.home;
          return null;
        },
        builder: (context, state) => CheckoutPage(
          args: state.extra as CheckoutArgs,
        ),
      ),
      GoRoute(
        path: Routes.checkoutSuccess,
        builder: (context, state) {
          final params = state.uri.queryParameters;
          return CheckoutSuccessPage(
            email: params['email'] ?? '',
            tier: params['tier'] ?? 'growth',
            onBack: _goHome(context),
          );
        },
      ),
      // Without in-app args (a reload, a bookmark, a new tab) the stored Auth0
      // session is restored, which re-enters this route with args or goes to login.
      GoRoute(
        path: Routes.dashboard,
        builder: (context, state) => switch (state.extra) {
          final DashboardArgs args => DashboardPage(args: args, onBack: _goHome(context)),
          _ => const SessionRestorePage(),
        },
      ),
      GoRoute(
        path: '/health',
        builder: (context, state) => SenderHealthPage(
          onBack: _goHome(context),
        ),
      ),
      GoRoute(
        path: '/billing',
        redirect: (context, state) {
          if (state.extra is! BillingStatusArgs) return Routes.dashboard;
          return null;
        },
        builder: (context, state) {
          final args = state.extra as BillingStatusArgs;
          return BillingStatusPage(
            args: args,
            onBack: _backToDashboard(context, jwt: args.jwt, orgId: args.orgId),
          );
        },
      ),
      GoRoute(
        path: '/usage',
        redirect: (context, state) {
          if (state.extra is! UsageSummaryArgs) return Routes.dashboard;
          return null;
        },
        builder: (context, state) {
          final args = state.extra as UsageSummaryArgs;
          return UsageSummaryPage(
            args: args,
            onBack: _backToDashboard(context, jwt: args.jwt, orgId: args.orgId),
          );
        },
      ),
      GoRoute(
        path: Routes.entitlements,
        redirect: (context, state) {
          if (state.extra is! EntitlementsArgs) return Routes.dashboard;
          return null;
        },
        builder: (context, state) {
          final args = state.extra as EntitlementsArgs;
          return EntitlementsPage(
            args: args,
            onBack: _backToDashboard(context, jwt: args.jwt, orgId: args.orgId),
          );
        },
      ),
      GoRoute(
        path: Routes.quotaStatus,
        redirect: (context, state) {
          if (state.extra is! QuotaStatusArgs) return Routes.dashboard;
          return null;
        },
        builder: (context, state) {
          final args = state.extra as QuotaStatusArgs;
          return QuotaStatusPage(
            args: args,
            onBack: _backToDashboard(context, jwt: args.jwt, orgId: args.orgId),
          );
        },
      ),
    ];

List<GoRoute> _legalRoutes() => [
      GoRoute(
        path: '/privacy',
        builder: (context, state) => LegalPage.privacy(onBack: _goHome(context)),
      ),
      GoRoute(
        path: '/terms',
        builder: (context, state) => LegalPage.terms(onBack: _goHome(context)),
      ),
      GoRoute(
        path: '/cookies',
        builder: (context, state) => LegalPage.cookies(onBack: _goHome(context)),
      ),
      GoRoute(
        path: '/accessibility',
        builder: (context, state) => LegalPage.accessibility(onBack: _goHome(context)),
      ),
      GoRoute(
        path: '/security',
        builder: (context, state) => SecurityPage(onBack: _goHome(context)),
      ),
    ];

List<GoRoute> _docsRoutes() => [
      GoRoute(
        path: '/docs',
        builder: (context, state) => DocsIndexPage(onBack: _goHome(context)),
      ),
      GoRoute(
        path: '/docs/llm-observability',
        builder: (context, state) => DocsObservabilityPage(onBack: _goHome(context)),
      ),
      GoRoute(
        path: '/docs/tracing',
        builder: (context, state) => DocsTracingPage(onBack: _goHome(context)),
      ),
      GoRoute(
        path: '/docs/integrations',
        builder: (context, state) => DocsInteroperabilityPage(onBack: _goHome(context)),
      ),
      GoRoute(
        path: '/api',
        builder: (context, state) => DocsApiPage(onBack: _goHome(context)),
      ),
      GoRoute(
        path: '/api/toolkit',
        builder: (context, state) => ApiToolkitPage(
          onBack: () => context.go(Routes.docs),
        ),
      ),
      GoRoute(
        path: '/docs/quickstart',
        builder: (context, state) => DocsQuickstartPage(onBack: _goHome(context)),
      ),
      GoRoute(
        path: '/docs/alerts',
        builder: (context, state) => DocsAlertsPage(onBack: _goHome(context)),
      ),
      GoRoute(
        path: '/docs/agents',
        builder: (context, state) => DocsAgentsPage(onBack: _goHome(context)),
      ),
      GoRoute(
        path: '/compliance',
        builder: (context, state) => CompliancePage(onBack: _goHome(context)),
      ),
      GoRoute(
        path: '/eu-ai-act',
        builder: (context, state) => EuAiActPage(onBack: _goHome(context)),
      ),
    ];

/// Creates the application router with all routes and redirects.
///
/// Parameters:
/// - [onConsentGiven]: Callback when user gives consent
/// - [onShowCookieSettings]: Callback to show cookie settings (passed to pages with footer)
///
/// Note: Cookie banner visibility is controlled via [cookieBannerNotifier] to avoid
/// recreating the router (which would reset navigation to '/').
GoRouter createAppRouter({
  required VoidCallback onConsentGiven,
  required VoidCallback onShowCookieSettings,
}) {
  return GoRouter(
    // Note: Don't set initialLocation - let GoRouter use browser URL for deep linking
    redirect: (context, state) {
      final path = state.uri.path;
      if (path == '/docs/security/audit-trails') return '/docs/tracing';
      if (path == '/docs/api') return '/api';
      if (path == '/docs/compliance') return '/compliance';
      if (path.startsWith('/reports/')) return '/docs';
      return null;
    },
    routes: [
      ShellRoute(
        builder: (context, state, child) => CookieBannerShell(
          onConsentGiven: onConsentGiven,
          child: child,
        ),
        routes: [
          _homeRoute(onShowCookieSettings),
          ..._blogRoutes(),
          ..._mainPageRoutes(onShowCookieSettings),
          ..._authRoutes(onShowCookieSettings),
          ..._legalRoutes(),
          ..._docsRoutes(),
        ],
      ),
    ],

    // Handle unknown routes by going to home
    errorBuilder: (context, state) => LandingPage(
      onShowCookieSettings: onShowCookieSettings,
    ),
  );
}
