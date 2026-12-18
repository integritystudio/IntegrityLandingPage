import 'dart:convert';

import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integrity_studio_ai/services/provisioning_error_messages.dart';
import 'package:integrity_studio_ai/services/provisioning_service.dart';

import '../helpers/mock_http_adapter.dart';
import '../helpers/provisioning_contract.dart';

/// Contract tests for ProvisioningService.
///
/// Verify that Dart-side request/response shapes match TypeScript Zod schemas
/// (sender-worker, api-provisioning-receiver) without making live HTTP calls. The
/// success response is the production receiver's, observability-toolkit
/// `services/api-provisioning-receiver/src/types.ts` `ProvisionApiKeyResponse`;
/// its key field is `token`, not the `apiKey` an old local stub returned.
///
/// Uses the same MockHttpAdapter seam as unit tests: real Dio, faked wire.
/// The production receiver's key namespace and format (`obtk_` + 64 hex; its schemas.ts).
const _tokenNamespace = 'obtk_';
final _productionToken = '$_tokenNamespace${'0123456789abcdef' * 4}';

/// The header the sender-worker reads the session JWT from.
const _sessionHeader = 'x-session-data';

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

  /// A fixed request id, so the body assertions below are exact.
  const contractRequestId = '3f2b8c1e-6d4a-4f7b-9a2e-1c5d8e7f0a3b';

  group('SendRequestSchema contract', () {
    /// Links to: workers/sender-worker/src/types.ts:82–92
    test(
      'sends action, name, email and the request id, with no tier or extras, when orgName is null',
      () async {
        adapter.stubJson('POST', receiverSuccess.body);

        const event = ProvisioningEvent(
          action: 'provision_api_key',
          name: 'alice',
          email: 'alice@example.com',
        );
        const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9';

        // Act
        final result = await ProvisioningService.sendEvent(
          event,
          jwt: jwt,
          requestId: contractRequestId,
        );

        // Assert: the receiver's success body is read as a success
        expect(result, isA<ProvisioningSuccess>());
        // Assert: POST body matches SendRequestSchema (no org_name when null)
        expect(adapter.jsonBodies('POST').last, {
          'action': 'provision_api_key',
          'name': 'alice',
          'email': 'alice@example.com',
          // The idempotency key for this click (sign-up review S8).
          'request_id': contractRequestId,
          // org_name defaults to email domain in sender-worker schema, but we don't send it
        });
      },
    );

    test('sends org_name in snake_case when provided', () async {
      adapter.stubJson('POST', receiverSuccess.body);

      const event = ProvisioningEvent(
        action: 'provision_api_key',
        name: 'alice',
        email: 'alice@example.com',
        orgName: 'Acme Corp',
      );
      const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9';

      // Act
      final result = await ProvisioningService.sendEvent(
        event,
        jwt: jwt,
        requestId: contractRequestId,
      );

      // Assert: the receiver's success body is read as a success
      expect(result, isA<ProvisioningSuccess>());
      // Assert: POST body includes org_name in snake_case (SendRequestSchema)
      expect(adapter.jsonBodies('POST').last, {
        'action': 'provision_api_key',
        'name': 'alice',
        'email': 'alice@example.com',
        'org_name': 'Acme Corp',
        'request_id': contractRequestId,
      });
    });

    test('action is always provision_api_key', () async {
      adapter.stubJson('POST', receiverSuccess.body);

      const event = ProvisioningEvent(
        action: 'provision_api_key',
        name: 'test',
        email: 'test@example.com',
      );
      const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9';

      // Act
      final result = await ProvisioningService.sendEvent(event, jwt: jwt);

      // Assert
      expect(result, isA<ProvisioningSuccess>());
      expect(adapter.jsonBodies('POST').last['action'], 'provision_api_key');
    });

    test('JWT is sent in x-session-data header as base64', () async {
      adapter.stubJson('POST', receiverSuccess.body);

      const event = ProvisioningEvent(
        action: 'provision_api_key',
        name: 'test',
        email: 'test@example.com',
      );
      const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9';

      // Act
      final result = await ProvisioningService.sendEvent(event, jwt: jwt);

      // Assert: the receiver's success body is read as a success
      expect(result, isA<ProvisioningSuccess>());
      // Assert: JWT is sent via the x-session-data header, base64-encoded,
      // and not in the POST body
      final request = adapter.requestLog.last;
      expect(request.headers[_sessionHeader], base64Encode(utf8.encode(jwt)));
      expect(request.data as String, isNot(contains(jwt)));
    });

    test('Content-Type is application/json', () async {
      adapter.stubJson('POST', receiverSuccess.body);

      const event = ProvisioningEvent(
        action: 'provision_api_key',
        name: 'test',
        email: 'test@example.com',
      );
      const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9';

      // Act
      final result = await ProvisioningService.sendEvent(event, jwt: jwt);

      // Assert: the receiver's success body is read as a success
      expect(result, isA<ProvisioningSuccess>());
      // Assert: the request declares a JSON body, and the body decodes as one
      expect(adapter.requestLog.last.headers[Headers.contentTypeHeader], Headers.jsonContentType);
      expect(adapter.jsonBodies('POST').last, isA<Map<String, dynamic>>());
    });
  });

  group('Receiver response contract', () {
    /// Links to: observability-toolkit services/api-provisioning-receiver/src/types.ts
    /// (`ProvisionApiKeyResponse`: `{ ok: true, token, keyId, prefix, tier }`).
    test('{ ok: true, token, keyId, prefix, tier } returns ProvisioningSuccess', () async {
      adapter.stubJson('POST', {
        'ok': true,
        'token': _productionToken,
        'keyId': '00000000-0000-4000-8000-000000000001',
        'prefix': _productionToken.substring(_tokenNamespace.length, _tokenNamespace.length + 8),
      });
      const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9';

      const event = ProvisioningEvent(
        action: 'provision_api_key',
        name: 'test',
        email: 'test@example.com',
      );

      // Act
      final result = await ProvisioningService.sendEvent(event, jwt: jwt);

      // Assert
      expect(result, isA<ProvisioningSuccess>());
      expect((result as ProvisioningSuccess).apiKey, _productionToken);
    });

    // The stub's old shape: a key under `apiKey` and no `token` is not a success.
    test('a response with apiKey but no token returns ProvisioningError', () async {
      adapter.stubJson('POST', {
        'ok': true,
        'apiKey': _productionToken,
      });
      const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9';

      const event = ProvisioningEvent(
        action: 'provision_api_key',
        name: 'test',
        email: 'test@example.com',
      );

      // Act
      final result = await ProvisioningService.sendEvent(event, jwt: jwt);

      // Assert
      expect(result, isA<ProvisioningError>());
    });

    test('empty token returns ProvisioningError', () async {
      adapter.stubJson('POST', {
        'ok': true,
        'token': '',
      });
      const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9';

      const event = ProvisioningEvent(
        action: 'provision_api_key',
        name: 'test',
        email: 'test@example.com',
      );

      // Act
      final result = await ProvisioningService.sendEvent(event, jwt: jwt);

      // Assert
      expect(result, isA<ProvisioningError>());
    });

    test('passes the obtk_ token through unchanged', () async {
      adapter.stubJson('POST', {'ok': true, 'token': _productionToken, 'tier': 'starter'});
      const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9';

      const event = ProvisioningEvent(
        action: 'provision_api_key',
        name: 'test',
        email: 'test@example.com',
      );

      // Act
      final result = await ProvisioningService.sendEvent(event, jwt: jwt);

      // Assert
      expect(result, isA<ProvisioningSuccess>());
      expect((result as ProvisioningSuccess).apiKey, _productionToken);
    });
  });

  group('Health endpoint contract', () {
    /// Links to: observability-toolkit services/api-provisioning-receiver/src/index.ts (GET /health)
    test('{ ok: true } returns true', () async {
      adapter.stubJson('GET', {'ok': true, 'service': 'api-provisioning-receiver'});

      // Act
      final result = await ProvisioningService.checkHealth('https://receiver.example.com');

      // Assert
      expect(result, true);
    });

    test('{ ok: false } returns false', () async {
      adapter.stubJson('GET', {'ok': false, 'service': 'api-provisioning-receiver'});

      // Act
      final result = await ProvisioningService.checkHealth('https://receiver.example.com');

      // Assert
      expect(result, false);
    });

    test('missing ok key returns false', () async {
      adapter.stubJson('GET', {'service': 'api-provisioning-receiver'});

      // Act
      final result = await ProvisioningService.checkHealth('https://receiver.example.com');

      // Assert
      expect(result, false);
    });

    test('non-200 status returns false', () async {
      adapter.stubJson(
        'GET',
        {'ok': true, 'service': 'api-provisioning-receiver'},
        statusCode: 500,
      );

      // Act
      final result = await ProvisioningService.checkHealth('https://receiver.example.com');

      // Assert
      expect(result, false);
    });
  });

  // Every answer the receiver builds (see helpers/provisioning_contract.dart).
  group('Receiver answers from the golden file', () {
    const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9';
    const event = ProvisioningEvent(
      action: 'provision_api_key',
      name: 'test',
      email: 'test@example.com',
    );
    const retriedStatuses = {500, 504};

    test('the success answer yields its token', () async {
      adapter.stubJson('POST', receiverSuccess.body, statusCode: receiverSuccess.status);

      final result = await ProvisioningService.sendEvent(event, jwt: jwt);

      expect((result as ProvisioningSuccess).apiKey, receiverSuccess.body['token']);
    });

    for (final answer in receiverErrors) {
      test('${answer.name} (${answer.status}) yields its code and reason', () async {
        adapter.stubJson('POST', answer.body, statusCode: answer.status);

        final result = await ProvisioningService.sendEvent(event, jwt: jwt);

        final error = result as ProvisioningError;
        expect(error.code, answer.body['code']);
        expect(error.reason, answer.body['reason']);
        expect(
          error.details.retryAfterSeconds,
          (answer.body['details'] as Map<String, dynamic>?)?['retryAfterSeconds'],
        );
        // Outcome-unknown keeps the request id for the next click: after a retried 5xx,
        // or when the receiver says a key may be live.
        expect(
          error.outcomeUnknown,
          retriedStatuses.contains(answer.status) ||
              answer.body['reason'] == ProvisioningErrorReason.keyCleanupFailed,
        );
      });
    }
  });
}
