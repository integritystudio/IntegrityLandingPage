import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:go_router/go_router.dart';
import 'package:integrity_studio_ai/config/content/constants.dart';
import 'package:integrity_studio_ai/pages/dashboard_page.dart';
import 'package:integrity_studio_ai/pages/provision_page.dart';
import 'package:integrity_studio_ai/services/auth0_service.dart';
import 'package:integrity_studio_ai/services/provisioning_service.dart';
import 'package:integrity_studio_ai/widgets/common/alert.dart';
import 'package:integrity_studio_ai/widgets/common/buttons.dart';
import 'package:integrity_studio_ai/widgets/common/copyable_code_field.dart';
import '../helpers/mock_http_adapter.dart';
import '../helpers/test_helpers.dart';

/// ProvisionPage contract:
/// - Shows the authenticated email and a Generate API Key button.
/// - Generate sends a provision_api_key event with the email exactly as Auth0
///   returned it (name = local part), the signup's company as org_name, and the
///   access token attached.
/// - Success shows the key in a copyable field, swaps Generate for Go to
///   Dashboard (or Continue to Checkout for a paid signup), and loads org
///   context via bootstrap.
/// - Failure shows a sanitized error and keeps Generate available.
/// - Go to Dashboard goes to the in-app /dashboard with the session's token
///   (CR56), not to the external dashboard SPA.
void main() {
  late MockHttpAdapter adapter;

  setUp(() {
    setUpOverflowErrorSuppression();
    initializeTestContent();
    adapter = MockHttpAdapter();
    ProvisioningService.setDioForTesting(dioWithMockAdapter(adapter));
    ProvisioningService.retryDelay = (_) async {};
  });

  tearDown(() {
    ProvisioningService.resetDio();
    ProvisioningService.resetRetryDelay();
    tearDownOverflowErrorSuppression();
  });

  Auth0Session sessionFor(String email) => Auth0Session(
        accessToken: 'test-jwt',
        email: email,
        expiresAt: DateTime.utc(2030),
      );

  /// The CheckoutArgs the page navigated with, if it went to checkout.
  CheckoutArgs? checkoutArgs;

  /// The DashboardArgs the page navigated with, if it went to the dashboard.
  DashboardArgs? dashboardArgs;

  Future<void> pumpProvisionPage(
    WidgetTester tester, {
    String email = 'user@example.com',
    SignupIntent? signup,
    VoidCallback? onBack,
    Size screenSize = TestScreenSizes.desktop,
  }) async {
    setScreenSize(tester, screenSize);
    checkoutArgs = null;
    dashboardArgs = null;
    final args = ProvisionArgs(session: sessionFor(email), signup: signup);
    await tester.pumpWidget(MaterialApp.router(
      theme: testTheme,
      routerConfig: GoRouter(routes: [
        GoRoute(
          path: '/',
          builder: (_, _) => ProvisionPage(args: args, onBack: onBack),
        ),
        GoRoute(
          path: Routes.checkout,
          builder: (_, state) {
            checkoutArgs = state.extra as CheckoutArgs;
            return const Text('checkout');
          },
        ),
        GoRoute(
          path: Routes.dashboard,
          builder: (_, state) {
            dashboardArgs = state.extra as DashboardArgs;
            return const Text('dashboard');
          },
        ),
      ]),
    ));
    await tester.pump();
    clearOverflowExceptions(tester);
  }

  void stubProvisionSuccess({String apiKey = 'isk_test_key_123'}) {
    adapter.stubJson(
      'POST',
      {'ok': true, 'token': apiKey, 'received': 'ack'},
      path: '/send',
    );
  }

  void stubBootstrapSuccess({int monthlyUnits = 10000}) {
    adapter.stubJson(
      'POST',
      {
        'organizations': [
          {
            'id': 'org-1',
            'name': 'Acme Corp',
            'role': 'owner',
            'plan_key': 'growth',
            'billing_status': 'active',
          },
        ],
        'active_org_id': 'org-1',
        'entitlements': {'monthly_units': monthlyUnits},
        'usage_snapshot': {'month_to_date_units': 4200},
      },
      path: '/bootstrap',
    );
  }

  /// Taps Generate and settles the request + bootstrap round trips.
  Future<void> generateKey(WidgetTester tester) async {
    await tester.tap(find.widgetWithText(GradientButton, 'Generate API Key'));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 100));
    await tester.pump(const Duration(milliseconds: 100));
    clearOverflowExceptions(tester);
  }

  group('initial state', () {
    testWidgets('shows the authenticated email and Generate button',
        (tester) async {
      await pumpProvisionPage(tester);

      expect(find.text('Provision API Key'), findsOneWidget);
      expect(find.text('user@example.com'), findsOneWidget);
      expect(find.widgetWithText(GradientButton, 'Generate API Key'),
          findsOneWidget);
      expect(find.byType(CopyableCodeField), findsNothing);
    });

    testWidgets('shows back button only when onBack is provided',
        (tester) async {
      var backCalled = false;
      await pumpProvisionPage(tester, onBack: () => backCalled = true);

      await tester.tap(find.byIcon(Icons.arrow_back));
      expect(backCalled, isTrue);
    });

    testWidgets('hides back button when onBack is null', (tester) async {
      await pumpProvisionPage(tester);

      expect(find.byIcon(Icons.arrow_back), findsNothing);
    });
  });

  group('provisioning request', () {
    testWidgets(
        'sends the email exactly as Auth0 returned it, with the access token',
        (tester) async {
      stubProvisionSuccess();
      stubBootstrapSuccess();
      // The receiver compares this byte for byte with /userinfo, so lowercasing
      // it here would turn into an email-mismatch failure.
      await pumpProvisionPage(tester, email: 'User@Example.com');

      await generateKey(tester);

      final sendRequest =
          adapter.requestLog.singleWhere((r) => r.path.endsWith('/send'));
      final body = jsonDecode(sendRequest.data as String);
      expect(body['action'], equals('provision_api_key'));
      expect(body['email'], equals('User@Example.com'));
      expect(body['name'], equals('User'));
      expect(body, isNot(contains('org_name')));
      expect(
        sendRequest.headers['x-session-data'],
        equals(base64Encode(utf8.encode('test-jwt'))),
      );
    });

    testWidgets('names the org after the company an enterprise signup entered',
        (tester) async {
      stubProvisionSuccess();
      stubBootstrapSuccess();
      await pumpProvisionPage(
        tester,
        signup: const SignupIntent(tier: SignupTiers.enterprise, orgName: 'Acme Corp'),
      );

      await generateKey(tester);

      final sendRequest =
          adapter.requestLog.singleWhere((r) => r.path.endsWith('/send'));
      expect(jsonDecode(sendRequest.data as String)['org_name'], 'Acme Corp');
    });

    testWidgets('disables the button while the request is in flight',
        (tester) async {
      // Gate the response so the request is observably in flight, then release
      // it — stubNever would leave dio's timeout Timer pending at teardown.
      final gate = adapter.stubDelayedJson(
          'POST', {'ok': true, 'token': 'isk_gated', 'received': 'ack'});
      await pumpProvisionPage(tester);

      await tester.tap(find.byType(GradientButton));
      await tester.pump();

      final button = tester.widget<GradientButton>(find.byType(GradientButton));
      expect(button.isLoading, isTrue);
      expect(button.onPressed, isNull);

      gate.complete();
      await tester.pump(const Duration(milliseconds: 100));
      clearOverflowExceptions(tester);
    });
  });

  group('provisioning success', () {
    // Overflow errors are suppressed in this file, so a clipped page would pass every
    // other test; this one needs the button reachable in a window shorter than the page.
    testWidgets('scrolls to Go to Dashboard when the page is taller than the window',
        (tester) async {
      stubProvisionSuccess();
      stubBootstrapSuccess();
      await pumpProvisionPage(tester, screenSize: const Size(375, 400));
      final page = find.byType(Scrollable).first;

      // Generate is already below the fold in a window this short.
      await tester.scrollUntilVisible(find.widgetWithText(GradientButton, 'Generate API Key'), 100, scrollable: page);
      await generateKey(tester);
      final dashboard = find.widgetWithText(GradientButton, 'Go to Dashboard');
      await tester.scrollUntilVisible(dashboard, 100, scrollable: page);

      expect(dashboard.hitTestable(), findsOneWidget);
    });

    testWidgets('shows the API key and swaps Generate for Go to Dashboard',
        (tester) async {
      stubProvisionSuccess(apiKey: 'isk_live_abc');
      stubBootstrapSuccess();
      await pumpProvisionPage(tester);

      await generateKey(tester);

      expect(find.byType(CopyableCodeField), findsOneWidget);
      expect(find.text('isk_live_abc'), findsOneWidget);
      expect(find.widgetWithText(GradientButton, 'Go to Dashboard'),
          findsOneWidget);
      expect(find.widgetWithText(GradientButton, 'Generate API Key'),
          findsNothing);
    });

    testWidgets('shows org context with usage against the monthly quota',
        (tester) async {
      stubProvisionSuccess();
      stubBootstrapSuccess(monthlyUnits: 10000);
      await pumpProvisionPage(tester);

      await generateKey(tester);

      expect(find.text('Acme Corp'), findsOneWidget);
      expect(find.text('growth'), findsOneWidget);
      expect(find.text('4200 / 10000 units this month'), findsOneWidget);
    });

    testWidgets('omits the usage line when the plan has no monthly quota',
        (tester) async {
      stubProvisionSuccess();
      stubBootstrapSuccess(monthlyUnits: 0);
      await pumpProvisionPage(tester);

      await generateKey(tester);

      expect(find.text('Acme Corp'), findsOneWidget);
      expect(find.textContaining('units this month'), findsNothing);
    });

    testWidgets('still shows the API key when bootstrap fails',
        (tester) async {
      stubProvisionSuccess(apiKey: 'isk_live_abc');
      adapter.stubJson('POST', {'error': 'unauthorized'},
          statusCode: 401, path: '/bootstrap');
      await pumpProvisionPage(tester);

      await generateKey(tester);

      expect(find.text('isk_live_abc'), findsOneWidget);
      expect(find.widgetWithText(GradientButton, 'Go to Dashboard'),
          findsOneWidget);
      expect(find.text('Acme Corp'), findsNothing);
    });
  });

  group('provisioning failure', () {
    testWidgets('shows the server error and keeps Generate available',
        (tester) async {
      adapter.stubJson('POST', {'error': 'No organization found'},
          statusCode: 400, path: '/send');
      await pumpProvisionPage(tester);

      await generateKey(tester);

      expect(find.byType(Alert), findsOneWidget);
      expect(find.text('No organization found'), findsOneWidget);
      expect(find.byType(CopyableCodeField), findsNothing);
      expect(find.widgetWithText(GradientButton, 'Generate API Key'),
          findsOneWidget);
    });

    testWidgets('treats a 200 without an apiKey as an error', (tester) async {
      adapter.stubJson('POST', {'ok': true}, path: '/send');
      await pumpProvisionPage(tester);

      await generateKey(tester);

      expect(find.byType(Alert), findsOneWidget);
      expect(find.byType(CopyableCodeField), findsNothing);
      // Bootstrap runs only after a usable key exists.
      expect(
        adapter.requestLog.where((r) => r.path.endsWith('/bootstrap')),
        isEmpty,
      );
    });

    testWidgets('clears a previous error when retrying succeeds',
        (tester) async {
      adapter.stubJson('POST', {'error': 'No organization found'},
          statusCode: 400, path: '/send');
      await pumpProvisionPage(tester);
      await generateKey(tester);
      expect(find.byType(Alert), findsOneWidget);

      stubProvisionSuccess(apiKey: 'isk_retry_ok');
      stubBootstrapSuccess();
      await generateKey(tester);

      expect(find.byType(Alert), findsNothing);
      expect(find.text('isk_retry_ok'), findsOneWidget);
    });
  });

  // Sign-up review S8: the receiver revokes the key an earlier attempt with the same
  // request_id minted, so the id is repeated only while no answer has been seen.
  group('request id', () {
    List<dynamic> sentRequestIds() => adapter.requestLog
        .where((r) => r.path.endsWith('/send'))
        .map((r) => jsonDecode(r.data as String)['request_id'])
        .toList();

    testWidgets('a click after an unseen result repeats the request id',
        (tester) async {
      // A 200 with no token: a key was minted and its token never arrived.
      adapter.stubJson('POST', {'ok': true}, path: '/send');
      await pumpProvisionPage(tester);
      await generateKey(tester);

      stubProvisionSuccess(apiKey: 'isk_retry_ok');
      stubBootstrapSuccess();
      await generateKey(tester);

      final ids = sentRequestIds();
      expect(ids, hasLength(2));
      expect(ids[1], equals(ids[0]));
    });

    testWidgets('a click after a 503 saying a key may be live repeats the request id',
        (tester) async {
      adapter.stubJson(
          'POST',
          {
            'error': 'a key may have been created that could not be removed; '
                'try again to remove it and get a new one',
            'code': 'PROVISION_RETRYABLE',
            'reason': 'key_cleanup_failed',
          },
          statusCode: 503,
          path: '/send');
      await pumpProvisionPage(tester);
      await generateKey(tester);

      stubProvisionSuccess(apiKey: 'isk_retry_ok');
      stubBootstrapSuccess();
      await generateKey(tester);

      final ids = sentRequestIds();
      expect(ids, hasLength(2));
      expect(ids[1], equals(ids[0]));
    });

    testWidgets('a click after a settled refusal sends a new request id',
        (tester) async {
      adapter.stubJson('POST', {'error': 'No organization found'},
          statusCode: 400, path: '/send');
      await pumpProvisionPage(tester);
      await generateKey(tester);
      await generateKey(tester);

      final ids = sentRequestIds();
      expect(ids, hasLength(2));
      expect(ids[1], isNot(equals(ids[0])));
    });
  });

  group('paid signup', () {
    testWidgets('continues to checkout once the key, and so the org, exists',
        (tester) async {
      stubProvisionSuccess();
      stubBootstrapSuccess();
      await pumpProvisionPage(
        tester,
        signup: const SignupIntent(tier: SignupTiers.growth),
      );

      await generateKey(tester);
      expect(find.widgetWithText(GradientButton, 'Go to Dashboard'), findsNothing);

      await tester.tap(find.widgetWithText(GradientButton, 'Continue to Checkout'));
      await tester.pumpAndSettle();

      expect(checkoutArgs, const CheckoutArgs(jwt: 'test-jwt', tier: SignupTiers.growth));
    });

    testWidgets('a starter signup goes to the dashboard, not checkout',
        (tester) async {
      stubProvisionSuccess();
      stubBootstrapSuccess();
      await pumpProvisionPage(
        tester,
        signup: const SignupIntent(tier: SignupTiers.starter),
      );

      await generateKey(tester);

      expect(find.widgetWithText(GradientButton, 'Go to Dashboard'), findsOneWidget);
      expect(find.widgetWithText(GradientButton, 'Continue to Checkout'), findsNothing);
    });
  });

  group('go to dashboard', () {
    testWidgets('opens the in-app dashboard with the session token', (tester) async {
      stubProvisionSuccess();
      stubBootstrapSuccess();
      await pumpProvisionPage(tester);
      await generateKey(tester);

      await tester
          .tap(find.widgetWithText(GradientButton, 'Go to Dashboard'));
      await tester.pumpAndSettle();

      expect(find.text('dashboard'), findsOneWidget);
      expect(dashboardArgs?.jwt, 'test-jwt');
    });
  });
}
