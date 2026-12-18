import 'package:flutter_test/flutter_test.dart';
import 'package:integrity_studio_ai/services/provisioning_error_messages.dart';

import '../helpers/provisioning_contract.dart';

void main() {
  const fallback = 'fallback message';

  String message({
    String? code,
    String? reason,
    String? serverMessage,
    Object? details,
  }) => provisioningErrorMessage(
    fallback: fallback,
    code: code,
    reason: reason,
    serverMessage: serverMessage,
    details: ProvisioningErrorDetails.fromJson(details),
  );

  group('provisioningErrorMessage', () {
    test('the reason wins over the code', () {
      expect(
        message(
          code: 'RATE_LIMITED',
          reason: 'rate_limit_user',
          details: {'retryAfterSeconds': 700},
        ),
        'You have requested too many API keys. Try again in about 12 minutes.',
      );
    });

    test('a rate limit with no known reason is the network one', () {
      expect(
        message(code: 'RATE_LIMITED', details: {'retryAfterSeconds': 30}),
        'Too many requests from your network. Try again in about a minute.',
      );
    });

    test('a rate limit with no wait time says shortly', () {
      expect(message(code: 'RATE_LIMITED'), contains('Try again shortly.'));
    });

    test('quota names the plan limit when the server sent it', () {
      expect(
        message(code: 'QUOTA_EXCEEDED', details: {'limit': 3, 'currentCount': 3}),
        'Your plan allows 3 API keys and all are in use. Revoke a key or upgrade your plan.',
      );
      expect(message(code: 'QUOTA_EXCEEDED'), contains('API key limit is reached'));
    });

    test('each stage of a failed provision has its own copy', () {
      const reasons = [
        'auth0_unavailable',
        'retry_cleanup_failed',
        'account_lookup_failed',
        'organization_setup_failed',
        'key_service_failed',
      ];
      final messages = {
        for (final reason in reasons) message(code: 'PROVISION_ERROR', reason: reason),
      };
      expect(messages, hasLength(reasons.length));
      expect(messages, isNot(contains(fallback)));
    });

    test('an expired session says to sign in again, from sender or receiver', () {
      expect(message(code: 'INVALID_TOKEN'), 'Your session has expired. Sign in again.');
      expect(message(code: 'INVALID_AUTH'), 'Your session has expired. Sign in again.');
    });

    test('an inactive membership names the organization owner and does not say try again', () {
      final copy = message(code: 'ORG_MEMBERSHIP_INACTIVE');
      expect(copy, contains('membership of this organization is not active'));
      expect(copy, contains("organization's owner"));
      expect(copy.toLowerCase(), isNot(contains('try again')));
    });

    test('an operator fault does not ask the user to retry', () {
      for (final reason in [
        'signing_key_unresolved',
        'receiver_binding_missing',
        'receiver_misconfigured',
      ]) {
        expect(message(code: 'INTERNAL_ERROR', reason: reason), contains('contact support'));
      }
    });

    test('an unknown code and reason fall back to the server message', () {
      expect(
        message(
          code: 'SOME_NEW_CODE',
          reason: 'some_new_reason',
          serverMessage: 'server said this',
        ),
        'server said this',
      );
    });

    test('with nothing known, the fallback is used', () {
      expect(message(), fallback);
    });
  });

  group('ProvisioningErrorDetails.fromJson', () {
    test('ignores a body that is not a map, and mistyped entries', () {
      expect(ProvisioningErrorDetails.fromJson('nope').limit, isNull);
      final details = ProvisioningErrorDetails.fromJson({
        'limit': 'three',
        'retryAfterSeconds': 12.0,
        'fields': ['email', 7],
      });
      expect(details.limit, isNull);
      expect(details.retryAfterSeconds, 12);
      expect(details.fields, ['email']);
    });
  });

  // Every error answer the receiver builds (helpers/provisioning_contract.dart).
  group('the receiver\'s answers', () {
    String copyFor(ReceiverAnswer answer) => message(
      code: answer.body['code'] as String?,
      reason: answer.body['reason'] as String?,
      serverMessage: answer.body['error'] as String?,
      details: answer.body['details'],
    );

    for (final answer in receiverErrors) {
      test('${answer.name} has its own copy, not the server text', () {
        final copy = copyFor(answer);
        expect(copy, isNot(answer.body['error']));
        expect(copy, isNot(fallback));
      });
    }

    test('a refused credential never says to try again, whatever the stage', () {
      for (final answer in receiverErrors.where(
        (a) => a.body['code'] == ProvisioningErrorCode.dependencyRefused,
      )) {
        expect(copyFor(answer), isNot(contains('Try again')), reason: answer.name);
      }
    });

    test('a key left behind is never "nothing was left behind"', () {
      for (final answer in receiverErrors.where(
        (a) =>
            (a.body['reason'] as String?)?.startsWith(ProvisioningErrorReason.keyCleanupFailed) ??
            false,
      )) {
        expect(copyFor(answer), contains('creating your key'), reason: answer.name);
        expect(copyFor(answer), isNot(contains('nothing was left behind')), reason: answer.name);
      }
    });
  });
}
