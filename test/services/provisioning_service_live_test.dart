import 'package:flutter_test/flutter_test.dart';
import 'package:integrity_studio_ai/services/provisioning_service.dart';

/// Integration tests for ProvisioningService against the dev workers.
///
/// Guarded by dart-define: LIVE_TESTS=true. CI runs the health check on every push to main;
/// the tests that need a signed-in user run only when LIVE_ACCESS_TOKEN and LIVE_EMAIL are
/// given, and are skipped (reported, not silently passed) otherwise.
///
/// Run: flutter test test/services/provisioning_service_live_test.dart \
///        --dart-define=LIVE_TESTS=true \
///        --dart-define=SENDER_WORKER_URL=https://sender-worker-dev.alyshia-b38.workers.dev \
///        [--dart-define=LIVE_ACCESS_TOKEN=<token> --dart-define=LIVE_EMAIL=<its email>]
///
/// `sendEvent` goes to SENDER_WORKER_URL. Workers without the -dev suffix are production;
/// there is no staging Worker.
const _liveTestsEnabled = bool.fromEnvironment('LIVE_TESTS');

/// The receiver whose /health is checked. Dev by default, never production.
const _receiverUrl = String.fromEnvironment(
  'RECEIVER_URL',
  defaultValue: 'https://api-provisioning-receiver-dev.alyshia-b38.workers.dev',
);

/// An Auth0 access token for the tests that need a signed-in user. Sign in through
/// /login, then copy `accessToken` from the `auth0_session` sessionStorage entry.
/// Against the dev worker the token must come from the dev tenant, so sign in on the
/// app run with the dev `--dart-define`s (CLAUDE.md, "Pointing the Flutter app at the dev workers").
const _liveAccessToken = String.fromEnvironment('LIVE_ACCESS_TOKEN');

/// The token's email: the receiver refuses an event whose email differs from /userinfo's.
const _liveEmail = String.fromEnvironment('LIVE_EMAIL');

/// Null (run) when the signed-in user's token and email were given, else why it skips.
final Object? _skipWithoutUser = _liveAccessToken.isEmpty || _liveEmail.isEmpty
    ? 'needs a dev-tenant signed-in user: pass --dart-define=LIVE_ACCESS_TOKEN=<token> '
        'and --dart-define=LIVE_EMAIL=<its email>'
    : null;

void main() {
  if (!_liveTestsEnabled) {
    return;
  }

  group('ProvisioningService live integration', () {
    setUpAll(() {
      // Real HTTP, not the test adapter.
      ProvisioningService.resetDio();
    });

    test('the dev receiver health endpoint returns true', () async {
      expect(await ProvisioningService.checkHealth(_receiverUrl), isTrue);
    });

    // Mints a real key on the token's account each run; revoke it from the dashboard.
    // sender-worker-dev binds its own SIGNING_KEYS/ACTIVE_KEY_ID: never copy prd keys to dev.
    test('sendEvent returns an obtk_ key for a signed-in user', skip: _skipWithoutUser,
        () async {
      const event = ProvisioningEvent(
        action: 'provision_api_key',
        name: 'Live Test',
        email: _liveEmail,
      );

      final result =
          await ProvisioningService.sendEvent(event, jwt: _liveAccessToken);

      expect((result as ProvisioningSuccess).apiKey, startsWith('obtk_'));
    });

    test('bootstrap returns the signed-in user\'s org', skip: _skipWithoutUser,
        () async {
      final result = await ProvisioningService.bootstrap(jwt: _liveAccessToken);

      expect((result as BootstrapSuccess).activeOrg, isNotNull);
    });
  });
}
