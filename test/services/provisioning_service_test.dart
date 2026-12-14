import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integrity_studio_ai/services/provisioning_service.dart';

import '../helpers/mock_http_adapter.dart';

/// Unit tests for ProvisioningService.
///
/// Tests provisioning event submission and retry behavior.
/// Uses a real Dio over MockHttpAdapter to simulate API responses.
void main() {
  late MockHttpAdapter adapter;

  setUp(() {
    adapter = MockHttpAdapter();
    ProvisioningService.setDioForTesting(dioWithMockAdapter(adapter));
    ProvisioningService.retryDelay = (_) async {};
  });

  tearDown(() {
    ProvisioningService.resetDio();
    ProvisioningService.resetRetryDelay();
  });

  group('ProvisioningEvent', () {
    test('toJson includes all required fields', () {
      final event = ProvisioningEvent(
        action: 'provision_api_key',
        name: 'user-123',
        email: 'user@example.com',
      );

      final json = event.toJson();

      expect(json['action'], 'provision_api_key');
      expect(json['name'], 'user-123');
      expect(json['email'], 'user@example.com');
      expect(json.containsKey('tier'), isFalse);
    });

    test('toJson matches SendRequestSchema keys exactly', () {
      final event = ProvisioningEvent(
        action: 'provision_api_key',
        name: 'alice',
        email: 'alice@example.com',
        orgName: 'Acme Corp',
      );

      final json = event.toJson();

      // Must contain exactly the keys the worker expects
      expect(json.keys, unorderedEquals(['action', 'name', 'email', 'org_name']));
      expect(json['org_name'], 'Acme Corp');
    });

    test('toJson omits org_name when null', () {
      final event = ProvisioningEvent(
        action: 'provision_api_key',
        name: 'bob',
        email: 'bob@example.com',
      );

      final json = event.toJson();

      expect(json.containsKey('org_name'), isFalse);
      expect(json.keys, unorderedEquals(['action', 'name', 'email']));
    });
  });

  group('sendEvent', () {
    test('returns ProvisioningSuccess with apiKey and received on 200',
        () async {
      adapter.stubJson('POST', {
        'ok': true,
        'token': 'sk-test-key-123',
        'received': <String, dynamic>{},
      });

      final event = ProvisioningEvent(
        action: 'provision_api_key',
        name: 'user-123',
        email: 'user@example.com',
      );

      final result = await ProvisioningService.sendEvent(event, jwt: 'test-jwt');

      expect(result, isA<ProvisioningSuccess>());
      expect((result as ProvisioningSuccess).apiKey, 'sk-test-key-123');
      expect(result.received, isA<Map<String, dynamic>>());
    });

    test('retries on 500 and succeeds on third attempt', () async {
      adapter.enqueueJson('POST', {'error': 'Server error'}, statusCode: 500);
      adapter.enqueueJson('POST', {'error': 'Server error'}, statusCode: 500);
      adapter.enqueueJson('POST', {
          'ok': true,
          'token': 'sk-recovered',
          'received': <String, dynamic>{},
        }, statusCode: 200);

      final event = ProvisioningEvent(
        action: 'provision_api_key',
        name: 'user-123',
        email: 'user@example.com',
      );

      final result = await ProvisioningService.sendEvent(event, jwt: 'test-jwt');

      expect(result, isA<ProvisioningSuccess>());
      expect((result as ProvisioningSuccess).apiKey, 'sk-recovered');
      expect(adapter.requestCount('POST'), 3);
    });

    test('returns ProvisioningError on 500 after max retries', () async {
      adapter.stubJson('POST',
        {'error': 'Server error'},
        statusCode: 500,
      );

      final event = ProvisioningEvent(
        action: 'provision_api_key',
        name: 'user-123',
        email: 'user@example.com',
      );

      final result = await ProvisioningService.sendEvent(event, jwt: 'test-jwt');

      expect(result, isA<ProvisioningError>());
      expect((result as ProvisioningError).error,
          'Server error. Please try again.');
      expect(adapter.requestCount('POST'), 3); // Initial + 2 retries
    });

    test('a 500 that names its stage shows that stage, and carries code and reason', () async {
      adapter.stubJson('POST',
        {
          'error': 'the sign-in service did not answer; try again',
          'code': 'PROVISION_ERROR',
          'reason': 'auth0_unavailable',
        },
        statusCode: 500,
      );

      final event = ProvisioningEvent(
        action: 'provision_api_key',
        name: 'user-123',
        email: 'user@example.com',
      );

      final result = await ProvisioningService.sendEvent(event, jwt: 'test-jwt');

      expect(result, isA<ProvisioningError>());
      final error = result as ProvisioningError;
      expect(error.error, 'We could not reach the sign-in service. Try again in a moment.');
      expect(error.code, 'PROVISION_ERROR');
      expect(error.reason, 'auth0_unavailable');
      expect(error.outcomeUnknown, isTrue);
    });

    // The receiver's orphanKeyResponse: a key may be live and only a retry with the same
    // request_id revokes it, so the caller must keep the id (observability-toolkit
    // api-provisioning-receiver error-messages.ts).
    test('a 503 saying a key may be live is marked outcome-unknown', () async {
      adapter.stubJson('POST',
        {
          'error': 'a key may have been created that could not be removed; '
              'try again to remove it and get a new one',
          'code': 'PROVISION_RETRYABLE',
          'reason': 'key_cleanup_failed',
        },
        statusCode: 503,
      );
      final event = ProvisioningEvent(
        action: 'provision_api_key',
        name: 'user-123',
        email: 'user@example.com',
      );

      final result = await ProvisioningService.sendEvent(event, jwt: 'test-jwt');

      final error = result as ProvisioningError;
      expect(error.outcomeUnknown, isTrue);
      expect(error.reason, 'key_cleanup_failed');
      expect(error.error, 'Something went wrong while creating your key. Try again to finish.');
    });

    test('a 503 saying nothing was left behind is settled', () async {
      adapter.stubJson('POST',
        {
          'error': 'the key service did not confirm the key, and none was left behind; try again',
          'code': 'PROVISION_RETRYABLE',
          'reason': 'key_outcome_unknown',
        },
        statusCode: 503,
      );
      final event = ProvisioningEvent(
        action: 'provision_api_key',
        name: 'user-123',
        email: 'user@example.com',
      );

      final result = await ProvisioningService.sendEvent(event, jwt: 'test-jwt');

      expect((result as ProvisioningError).outcomeUnknown, isFalse);
    });

    test('a refusal carries its details and the copy built from them', () async {
      adapter.stubJson('POST',
        {
          'error': 'API key limit reached: 3 of 3 in use; revoke a key or upgrade the plan',
          'code': 'QUOTA_EXCEEDED',
          'reason': 'key_limit_reached',
          'details': {'limit': 3, 'currentCount': 3},
        },
        statusCode: 429,
      );

      final event = ProvisioningEvent(
        action: 'provision_api_key',
        name: 'user-123',
        email: 'user@example.com',
      );

      final result = await ProvisioningService.sendEvent(event, jwt: 'test-jwt');

      final error = result as ProvisioningError;
      expect(error.error,
          'Your plan allows 3 API keys and all are in use. Revoke a key or upgrade your plan.');
      expect(error.details.limit, 3);
      expect(error.outcomeUnknown, isFalse);
      expect(adapter.requestCount('POST'), 1);
    });

    test('reports an error answer to Sentry once, by reason, without the server text', () async {
      final reports = <(String, Map<String, dynamic>)>[];
      final original = ProvisioningService.reportServerError;
      ProvisioningService.reportServerError =
          (message, extra) async => reports.add((message, extra));
      addTearDown(() => ProvisioningService.reportServerError = original);
      adapter.stubJson('POST',
        {
          'error': 'server text that must not be reported',
          'code': 'PROVISION_ERROR',
          'reason': 'auth0_unavailable',
        },
        statusCode: 500,
      );

      final event = ProvisioningEvent(
        action: 'provision_api_key',
        name: 'user-123',
        email: 'user@example.com',
      );
      await ProvisioningService.sendEvent(event, jwt: 'test-jwt');

      expect(reports, hasLength(1)); // once, after the last retry
      expect(reports.single.$1, 'provisioning.server_error.auth0_unavailable');
      expect(reports.single.$2, containsPair('status', 500));
      expect(reports.single.$2, containsPair('code', 'PROVISION_ERROR'));
      expect(reports.single.$2.toString(), isNot(contains('server text')));
      expect(reports.single.$2.toString(), isNot(contains('user@example.com')));
    });

    test('retries on 504 gateway timeout', () async {
      adapter.enqueueJson('POST', {'error': 'Gateway timeout'}, statusCode: 504);
      adapter.enqueueJson('POST', {
          'ok': true,
          'token': 'sk-recovered',
          'received': <String, dynamic>{},
        }, statusCode: 200);

      final event = ProvisioningEvent(
        action: 'provision_api_key',
        name: 'user-123',
        email: 'user@example.com',
      );

      final result = await ProvisioningService.sendEvent(event, jwt: 'test-jwt');

      expect(result, isA<ProvisioningSuccess>());
      expect(adapter.requestCount('POST'), 2);
    });

    test('retries on connectionTimeout', () async {
      adapter.enqueueError('POST', DioExceptionType.connectionTimeout);
      adapter.stubJson('POST', {
        'ok': true,
        'token': 'sk-key',
        'received': <String, dynamic>{},
      });

      final event = ProvisioningEvent(
        action: 'provision_api_key',
        name: 'user-123',
        email: 'user@example.com',
      );

      final result = await ProvisioningService.sendEvent(event, jwt: 'test-jwt');

      expect(result, isA<ProvisioningSuccess>());
      expect(adapter.requestCount('POST'), 2);
    });

    // Sign-up review S8: the server is probably still working after a receive
    // timeout, so a second request would only race it and mint a second key.
    test('does not retry on receiveTimeout and reports the outcome as unknown',
        () async {
      adapter.enqueueError('POST', DioExceptionType.receiveTimeout);
      adapter.stubJson('POST', {
        'ok': true,
        'token': 'sk-key',
        'received': <String, dynamic>{},
      });

      final event = ProvisioningEvent(
        action: 'provision_api_key',
        name: 'user-123',
        email: 'user@example.com',
      );

      final result = await ProvisioningService.sendEvent(event, jwt: 'test-jwt');

      expect(result, isA<ProvisioningError>());
      expect((result as ProvisioningError).outcomeUnknown, isTrue);
      expect(adapter.requestCount('POST'), 1);
    });

    test('sends the same request_id on every retry of one call', () async {
      adapter.enqueueJson('POST', {'error': 'Server error'}, statusCode: 500);
      adapter.enqueueJson('POST', {'error': 'Server error'}, statusCode: 500);
      adapter.enqueueJson('POST', {
          'ok': true,
          'token': 'sk-key',
          'received': <String, dynamic>{},
        }, statusCode: 200);

      final event = ProvisioningEvent(
        action: 'provision_api_key',
        name: 'user-123',
        email: 'user@example.com',
      );

      await ProvisioningService.sendEvent(event, jwt: 'test-jwt');

      final ids = adapter.jsonBodies('POST').map((b) => b['request_id']).toList();
      expect(ids, hasLength(3));
      expect(ids.toSet(), hasLength(1));
      expect(
        ids.first,
        matches(RegExp(
            r'^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$')),
      );
    });

    test('sends the caller\'s request_id, and a new one per call otherwise',
        () async {
      adapter.stubJson('POST', {
        'ok': true,
        'token': 'sk-key',
        'received': <String, dynamic>{},
      });
      final event = ProvisioningEvent(
        action: 'provision_api_key',
        name: 'user-123',
        email: 'user@example.com',
      );
      const given = '3f2b8c1e-6d4a-4f7b-9a2e-1c5d8e7f0a3b';

      await ProvisioningService.sendEvent(event, jwt: 'test-jwt', requestId: given);
      await ProvisioningService.sendEvent(event, jwt: 'test-jwt');
      await ProvisioningService.sendEvent(event, jwt: 'test-jwt');

      final ids = adapter.jsonBodies('POST').map((b) => b['request_id']).toList();
      expect(ids[0], given);
      expect(ids[1], isNot(ids[2]));
    });

    test('waits longer for a provision than the general receive timeout',
        () async {
      adapter.stubJson('POST', {
        'ok': true,
        'token': 'sk-key',
        'received': <String, dynamic>{},
      });
      final event = ProvisioningEvent(
        action: 'provision_api_key',
        name: 'user-123',
        email: 'user@example.com',
      );

      await ProvisioningService.sendEvent(event, jwt: 'test-jwt');

      expect(adapter.requestLog.last.receiveTimeout,
          const Duration(seconds: 60));
    });

    test('a settled answer is not marked outcome-unknown', () async {
      adapter.stubJson('POST', {'error': 'verify your email address, then try again'},
          statusCode: 403);
      final event = ProvisioningEvent(
        action: 'provision_api_key',
        name: 'user-123',
        email: 'user@example.com',
      );

      final result = await ProvisioningService.sendEvent(event, jwt: 'test-jwt');

      expect((result as ProvisioningError).outcomeUnknown, isFalse);
      expect(result.error, 'verify your email address, then try again');
    });

    test('retries on connectionError', () async {
      adapter.enqueueError('POST', DioExceptionType.connectionError);
      adapter.stubJson('POST', {
        'ok': true,
        'token': 'sk-key',
        'received': <String, dynamic>{},
      });

      final event = ProvisioningEvent(
        action: 'provision_api_key',
        name: 'user-123',
        email: 'user@example.com',
      );

      final result = await ProvisioningService.sendEvent(event, jwt: 'test-jwt');

      expect(result, isA<ProvisioningSuccess>());
      expect(adapter.requestCount('POST'), 2);
    });

    test('returns error on connectionTimeout after max retries', () async {
      adapter.stubError('POST', DioExceptionType.connectionTimeout);

      final event = ProvisioningEvent(
        action: 'provision_api_key',
        name: 'user-123',
        email: 'user@example.com',
      );

      final result = await ProvisioningService.sendEvent(event, jwt: 'test-jwt');

      expect(result, isA<ProvisioningError>());
      expect((result as ProvisioningError).error,
          'Connection timed out. Please try again.');
      expect(adapter.requestCount('POST'), 3);
    });

    test('returns error on connectionError after max retries', () async {
      adapter.stubError('POST', DioExceptionType.connectionError);

      final event = ProvisioningEvent(
        action: 'provision_api_key',
        name: 'user-123',
        email: 'user@example.com',
      );

      final result = await ProvisioningService.sendEvent(event, jwt: 'test-jwt');

      expect(result, isA<ProvisioningError>());
      expect((result as ProvisioningError).error,
          'Network error. Please try again.');
      expect(adapter.requestCount('POST'), 3);
    });

    test('does not retry on non-retryable 400 status', () async {
      adapter.stubJson('POST',
        {'error': 'Bad request'},
        statusCode: 400,
      );

      final event = ProvisioningEvent(
        action: 'provision_api_key',
        name: 'user-123',
        email: 'user@example.com',
      );

      final result = await ProvisioningService.sendEvent(event, jwt: 'test-jwt');

      expect(result, isA<ProvisioningError>());
      expect(adapter.requestCount('POST'), 1);
    });

    test('uses error from response data if available', () async {
      adapter.stubJson('POST',
        {'error': 'Invalid userId format'},
        statusCode: 400,
      );

      final event = ProvisioningEvent(
        action: 'provision_api_key',
        name: 'invalid',
        email: 'invalid@example.com',
      );

      final result = await ProvisioningService.sendEvent(event, jwt: 'test-jwt');

      expect(result, isA<ProvisioningError>());
      expect((result as ProvisioningError).error, 'Invalid userId format');
    });

    group('a 5xx HTML page from in front of the Worker', () {
      const htmlBody = '<html>Bad Gateway</html>';
      const unexpectedError = 'An unexpected error occurred.';

      for (final status in [502, 503]) {
        test('on $status yields a ProvisioningError without the raw HTML',
            () async {
          adapter.stubText('POST', htmlBody, statusCode: status);
          final event = ProvisioningEvent(
            action: 'provision_api_key',
            name: 'user-123',
            email: 'user@example.com',
          );

          final result =
              await ProvisioningService.sendEvent(event, jwt: 'test-jwt');

          expect(result, isA<ProvisioningError>());
          final error = (result as ProvisioningError).error;
          expect(error, unexpectedError);
          expect(error, isNot(contains(htmlBody)));
          expect(adapter.requestCount('POST'), 1);
        });
      }

      // A 503 page not from our Workers may stand in for an answer that never arrived,
      // after a key was minted, so the caller keeps the request id (S8).
      test('marks an HTML 503 outcome-unknown', () async {
        adapter.stubText('POST', htmlBody, statusCode: 503);
        final event = ProvisioningEvent(
          action: 'provision_api_key',
          name: 'user-123',
          email: 'user@example.com',
        );

        final result =
            await ProvisioningService.sendEvent(event, jwt: 'test-jwt');

        expect((result as ProvisioningError).outcomeUnknown, isTrue);
      });

      test('leaves an HTML 502 settled', () async {
        adapter.stubText('POST', htmlBody, statusCode: 502);
        final event = ProvisioningEvent(
          action: 'provision_api_key',
          name: 'user-123',
          email: 'user@example.com',
        );

        final result =
            await ProvisioningService.sendEvent(event, jwt: 'test-jwt');

        expect((result as ProvisioningError).outcomeUnknown, isFalse);
      });
    });
  });

  group('checkHealth', () {
    test('returns false on non-200 without retrying', () async {
      adapter.stubJson('GET',
        {'error': 'Service unavailable'},
        statusCode: 500,
      );

      final result =
          await ProvisioningService.checkHealth('https://receiver.example.com');

      expect(result, false);
      expect(adapter.requestCount('GET'), 1);
    });

    test('returns false on DioException', () async {
      adapter.stubError('GET', DioExceptionType.connectionError);

      final result =
          await ProvisioningService.checkHealth('https://receiver.example.com');

      expect(result, false);
    });

    test('rejects non-https URLs', () async {
      final result =
          await ProvisioningService.checkHealth('http://receiver.example.com');

      expect(result, false);
      expect(adapter.requestCount('GET'), 0); // No HTTP call made
    });

    test('rejects invalid URLs', () async {
      final result = await ProvisioningService.checkHealth('not-a-url');

      expect(result, false);
      expect(adapter.requestCount('GET'), 0); // No HTTP call made
    });

    test('retries on receiveTimeout and succeeds on retry', () async {
      adapter.enqueueError('GET', DioExceptionType.receiveTimeout);
      adapter.enqueueJson('GET', {'ok': true});

      final result =
          await ProvisioningService.checkHealth('https://receiver.example.com');

      expect(result, true);
      expect(adapter.requestCount('GET'), 2);
    });

    test('returns false after max retries on transient errors', () async {
      adapter.stubError('GET', DioExceptionType.connectionTimeout);

      final result =
          await ProvisioningService.checkHealth('https://receiver.example.com');

      expect(result, false);
      expect(adapter.requestCount('GET'), 3); // Initial + 2 retries
    });

  });

  group('bootstrap', () {
    final bootstrapPayload = {
      'organizations': [
        {
          'id': 'org-1',
          'name': 'Integrity Studio',
          'role': 'owner',
          'plan_key': 'growth',
          'billing_status': 'active',
        }
      ],
      'active_org_id': 'org-1',
      'entitlements': {
        'usage_dashboard': true,
        'alerts': true,
        'compliance_summary': false,
        'monthly_units': 500000,
        'requests_per_minute': 600,
      },
      'usage_snapshot': {
        'month_to_date_units': 182044,
      },
    };

    test('returns BootstrapSuccess with org, entitlements, usage on 200',
        () async {
      adapter.stubJson('POST', bootstrapPayload);

      final result = await ProvisioningService.bootstrap(jwt: 'test-jwt');

      expect(result, isA<BootstrapSuccess>());
      final success = result as BootstrapSuccess;
      expect(success.activeOrg.id, 'org-1');
      expect(success.activeOrg.name, 'Integrity Studio');
      expect(success.activeOrg.planKey, 'growth');
      expect(success.organizations, hasLength(1));
      expect(success.entitlements.monthlyUnits, 500000);
      expect(success.entitlements.usageDashboard, true);
      expect(success.usageSnapshot.monthToDateUnits, 182044);
      expect(success.usageSnapshot.unavailable, false);
    });

    // The server sets this when the usage aggregate could not be read, so a database problem is
    // distinguishable from a genuinely new account instead of both rendering as 0.
    test('surfaces unavailable when the server flags the aggregate as unread',
        () async {
      adapter.stubJson('POST', {
        ...bootstrapPayload,
        'usage_snapshot': {'month_to_date_units': 0, 'unavailable': true},
      });

      final result = await ProvisioningService.bootstrap(jwt: 'test-jwt');

      final success = result as BootstrapSuccess;
      expect(success.usageSnapshot.unavailable, true);
      expect(success.usageSnapshot.monthToDateUnits, 0);
    });

    // A missing usage_snapshot is unknown, not zero usage — the same distinction the server
    // draws, applied to the fallback the client builds when the key is absent entirely.
    test('treats a missing usage_snapshot as unavailable rather than zero',
        () async {
      final payload = Map<String, dynamic>.from(bootstrapPayload);
      payload.remove('usage_snapshot');
      adapter.stubJson('POST', payload);

      final result = await ProvisioningService.bootstrap(jwt: 'test-jwt');

      final success = result as BootstrapSuccess;
      expect(success.usageSnapshot.unavailable, true);
    });

    // Regression guard. `current_minute_remaining` was declared as a non-nullable int with a
    // default of 0 while the server always sent null, so the generated decoder turned "unknown"
    // into "none remaining". The field is gone; a server still sending it must be ignored, not
    // silently decoded back into a zero that reads as real data.
    test('ignores a legacy current_minute_remaining key in the payload',
        () async {
      adapter.stubJson('POST', {
        ...bootstrapPayload,
        'usage_snapshot': {
          'month_to_date_units': 500,
          'current_minute_remaining': null,
        },
      });

      final result = await ProvisioningService.bootstrap(jwt: 'test-jwt');

      final success = result as BootstrapSuccess;
      expect(success.usageSnapshot.monthToDateUnits, 500);
      expect(success.usageSnapshot.unavailable, false);
      expect(success.usageSnapshot.toString(), isNot(contains('MinuteRemaining')));
    });

    test('falls back to first org when active_org_id has no match', () async {
      adapter.stubJson('POST', {
        ...bootstrapPayload,
        'active_org_id': 'org-unknown',
      });

      final result = await ProvisioningService.bootstrap(jwt: 'test-jwt');

      expect(result, isA<BootstrapSuccess>());
      expect((result as BootstrapSuccess).activeOrg.id, 'org-1');
    });

    test('returns BootstrapError on 401', () async {
      adapter.stubJson('POST',
        {'error': 'Unauthorized'},
        statusCode: 401,
      );

      final result = await ProvisioningService.bootstrap(jwt: 'bad-jwt');

      expect(result, isA<BootstrapError>());
      expect((result as BootstrapError).error, 'Unauthorized');
    });

    test('returns BootstrapError when organizations list is empty', () async {
      adapter.stubJson('POST', {
        'organizations': <dynamic>[],
        'active_org_id': null,
      });

      final result = await ProvisioningService.bootstrap(jwt: 'test-jwt');

      expect(result, isA<BootstrapError>());
    });

    test('returns BootstrapError when organizations key is absent', () async {
      adapter.stubJson('POST', {'active_org_id': 'org-1'});

      final result = await ProvisioningService.bootstrap(jwt: 'test-jwt');

      expect(result, isA<BootstrapError>());
    });

    test('uses zero defaults when entitlements key is absent', () async {
      adapter.stubJson('POST', {
        'organizations': [
          {
            'id': 'org-1',
            'name': 'Acme',
            'role': 'member',
            'plan_key': 'free',
            'billing_status': 'active',
          }
        ],
        'active_org_id': 'org-1',
        // no entitlements or usage_snapshot
      });

      final result = await ProvisioningService.bootstrap(jwt: 'test-jwt');

      expect(result, isA<BootstrapSuccess>());
      final success = result as BootstrapSuccess;
      expect(success.entitlements.monthlyUnits, 0);
      expect(success.usageSnapshot.monthToDateUnits, 0);
    });

    test('returns BootstrapError on 500 after max retries', () async {
      adapter.stubJson('POST', {'error': 'Server error'}, statusCode: 500);

      final result = await ProvisioningService.bootstrap(jwt: 'test-jwt');

      expect(result, isA<BootstrapError>());
      expect(adapter.requestCount('POST'), 3);
    });

    test('retries on connectionTimeout and succeeds', () async {
      adapter.enqueueError('POST', DioExceptionType.connectionTimeout);
      adapter.enqueueJson('POST', bootstrapPayload);

      final result = await ProvisioningService.bootstrap(jwt: 'test-jwt');

      expect(result, isA<BootstrapSuccess>());
      expect(adapter.requestCount('POST'), 2);
    });

    test('returns BootstrapError on connectionError after max retries',
        () async {
      adapter.stubError('POST', DioExceptionType.connectionError);

      final result = await ProvisioningService.bootstrap(jwt: 'test-jwt');

      expect(result, isA<BootstrapError>());
      expect((result as BootstrapError).error,
          'Network error. Please try again.');
      expect(adapter.requestCount('POST'), 3);
    });
  });
}
