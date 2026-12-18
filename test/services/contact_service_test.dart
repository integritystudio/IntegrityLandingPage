import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integrity_studio_ai/services/contact_service.dart';

import '../helpers/mock_http_adapter.dart';

/// Unit tests for ContactService.
///
/// Tests validation, form submission, and email routing behavior.
/// Uses a real Dio with a stubbed HttpClientAdapter transport.
void main() {
  late MockHttpAdapter adapter;

  setUp(() {
    adapter = MockHttpAdapter();
    ContactService.setDioForTesting(dioWithMockAdapter(adapter));
    ContactService.retryDelay = (_) async {};
  });

  tearDown(() {
    ContactService.resetDio();
    ContactService.resetRetryDelay();
  });

  group('ContactFormData', () {
    test('toJson includes all required fields', () {
      const data = ContactFormData(
        name: 'John Doe',
        email: 'john@example.com',
        message: 'Test message content.',
      );

      final json = data.toJson();

      expect(json['name'], 'John Doe');
      expect(json['email'], 'john@example.com');
      expect(json['message'], 'Test message content.');
      expect(json.containsKey('organization'), false);
    });

    test('toJson includes optional organization', () {
      const data = ContactFormData(
        name: 'Jane Doe',
        email: 'jane@example.com',
        organization: 'ACME Corp',
        message: 'Enterprise inquiry.',
      );

      final json = data.toJson();

      expect(json['organization'], 'ACME Corp');
    });

    test('toJson includes companySize when present', () {
      const data = ContactFormData(
        name: 'John',
        email: 'john@example.com',
        companySize: '50-200',
        message: 'Message',
      );
      expect(data.toJson()['companySize'], equals('50-200'));
    });

    test('toJson excludes companySize when null', () {
      const data = ContactFormData(name: 'John', email: 'john@example.com', message: 'Message');
      expect(data.toJson().containsKey('companySize'), isFalse);
    });

    test('toJson includes useCase when present', () {
      const data = ContactFormData(
        name: 'John',
        email: 'john@example.com',
        useCase: 'AI Observability',
        message: 'Message',
      );
      expect(data.toJson()['useCase'], equals('AI Observability'));
    });

    test('toJson excludes useCase when null', () {
      const data = ContactFormData(name: 'John', email: 'john@example.com', message: 'Message');
      expect(data.toJson().containsKey('useCase'), isFalse);
    });

    test('toJson excludes message when null', () {
      const data = ContactFormData(name: 'John', email: 'john@example.com');
      expect(data.toJson().containsKey('message'), isFalse);
    });
  });

  group('Form Validation', () {
    test('validates empty name', () {
      const data = ContactFormData(
        name: '',
        email: 'test@example.com',
        message: 'Valid message here.',
      );

      final errors = ContactService.validateForm(data);

      expect(errors.name, isNotNull);
      expect(errors.name, contains('name'));
    });

    test('validates whitespace-only name', () {
      const data = ContactFormData(
        name: '   ',
        email: 'test@example.com',
        message: 'Valid message here.',
      );

      final errors = ContactService.validateForm(data);

      expect(errors.name, isNotNull);
    });

    test('validates name length limit', () {
      final data = ContactFormData(
        name: 'A' * 101, // Over 100 char limit
        email: 'test@example.com',
        message: 'Valid message here.',
      );

      final errors = ContactService.validateForm(data);

      expect(errors.name, isNotNull);
      expect(errors.name, contains('100'));
    });

    test('validates empty email', () {
      const data = ContactFormData(
        name: 'John Doe',
        email: '',
        message: 'Valid message here.',
      );

      final errors = ContactService.validateForm(data);

      expect(errors.email, isNotNull);
    });

    test('validates invalid email format', () {
      const invalidEmails = [
        'invalid',
        'invalid@',
        '@invalid.com',
        'invalid@.com',
        'invalid@domain',
      ];

      for (final email in invalidEmails) {
        final data = ContactFormData(
          name: 'John Doe',
          email: email,
          message: 'Valid message here.',
        );

        final errors = ContactService.validateForm(data);

        expect(errors.email, isNotNull, reason: 'Should reject invalid email: $email');
      }
    });

    test('accepts valid email formats', () {
      const validEmails = [
        'test@example.com',
        'user.name@domain.co.uk',
        'user+tag@example.org',
        'a@b.io',
      ];

      for (final email in validEmails) {
        final data = ContactFormData(
          name: 'John Doe',
          email: email,
          message: 'Valid message here.',
        );

        final errors = ContactService.validateForm(data);

        expect(errors.email, isNull, reason: 'Should accept valid email: $email');
      }
    });

    test('accepts empty message (optional field)', () {
      const data = ContactFormData(
        name: 'John Doe',
        email: 'test@example.com',
        message: '',
      );

      final errors = ContactService.validateForm(data);

      expect(errors.message, isNull);
    });

    test('accepts short message (no minimum length)', () {
      const data = ContactFormData(
        name: 'John Doe',
        email: 'test@example.com',
        message: 'Short',
      );

      final errors = ContactService.validateForm(data);

      expect(errors.message, isNull);
    });

    test('validates message maximum length', () {
      final data = ContactFormData(
        name: 'John Doe',
        email: 'test@example.com',
        message: 'A' * 5001, // Over 5000 char limit
      );

      final errors = ContactService.validateForm(data);

      expect(errors.message, isNotNull);
      expect(errors.message, contains('5000'));
    });

    test('validates organization length limit', () {
      final data = ContactFormData(
        name: 'John Doe',
        email: 'test@example.com',
        organization: 'A' * 201, // Over 200 char limit
        message: 'Valid message here.',
      );

      final errors = ContactService.validateForm(data);

      expect(errors.organization, isNotNull);
      expect(errors.organization, contains('200'));
    });

    test('accepts valid form data', () {
      const data = ContactFormData(
        name: 'John Doe',
        email: 'john@example.com',
        organization: 'ACME Corp',
        message: 'This is a valid test message with enough content.',
      );

      final errors = ContactService.validateForm(data);

      expect(errors.hasErrors, false);
    });

    test('isFormValid returns correct boolean', () {
      const validFormData = ContactFormData(
        name: 'John Doe',
        email: 'john@example.com',
        message: 'Valid message content here.',
      );

      const invalidData = ContactFormData(
        name: '',
        email: 'invalid',
        message: '',
      );

      expect(ContactService.isFormValid(validFormData), true);
      expect(ContactService.isFormValid(invalidData), false);
    });
  });

  group('Email Validation', () {
    test('isValidEmail returns true for valid emails', () {
      expect(ContactService.isValidEmail('test@example.com'), true);
      expect(ContactService.isValidEmail('user.name@domain.co.uk'), true);
      expect(ContactService.isValidEmail('hello@integritystudio.ai'), true);
      expect(ContactService.isValidEmail('sales@integritystudio.ai'), true);
      expect(ContactService.isValidEmail('security@integritystudio.ai'), true);
      expect(ContactService.isValidEmail('help@integritystudio.ai'), true);
    });

    test('isValidEmail returns false for invalid emails', () {
      expect(ContactService.isValidEmail('invalid'), false);
      expect(ContactService.isValidEmail('invalid@'), false);
      expect(ContactService.isValidEmail('@domain.com'), false);
      expect(ContactService.isValidEmail('spaces in@email.com'), false);
    });
  });

  group('Form Submission', () {
    const validData = ContactFormData(
      name: 'John Doe',
      email: 'john@example.com',
      message: 'This is a valid test message.',
    );

    test('returns validation error for invalid form', () async {
      const invalidData = ContactFormData(
        name: '',
        email: 'invalid',
        message: 'short',
      );

      final payload = ContactFormPayload(formData: invalidData);
      final response = await ContactService.submitForm(payload);

      expect(response, isA<ContactFormError>());
      final error = response as ContactFormError;
      expect(error.error, contains('errors'));
      expect(error.fieldErrors, isNotNull);
    });

    test('submits valid form and returns success', () async {
      // Mock CSRF token response
      adapter.stubJson('GET', {'csrfToken': 'test_token_123'});

      // Mock POST response
      adapter.stubJson('POST', {
        'success': true,
        'message': "Thank you! We'll respond within 24 hours.",
        'submissionId': 'sub_abc123',
      });

      final payload = ContactFormPayload(formData: validData);
      final response = await ContactService.submitForm(payload);

      expect(response, isA<ContactFormSuccess>());
      final success = response as ContactFormSuccess;
      expect(success.message, contains('Thank you'));
      expect(success.submissionId, 'sub_abc123');
    });

    test('handles server error response', () async {
      adapter.stubJson('GET', {'csrfToken': 'test_token'});
      adapter.stubJson(
        'POST',
        {'success': false, 'error': 'Server error occurred'},
        statusCode: 200,
      );

      final payload = ContactFormPayload(formData: validData);
      final response = await ContactService.submitForm(payload);

      expect(response, isA<ContactFormError>());
    });

    test('handles network timeout', () async {
      adapter.stubJson('GET', {'csrfToken': 'test_token'});
      adapter.stubError('POST', DioExceptionType.connectionTimeout);

      final payload = ContactFormPayload(formData: validData);
      final response = await ContactService.submitForm(payload);

      expect(response, isA<ContactFormError>());
      final error = response as ContactFormError;
      expect(error.error.toLowerCase(), contains('timed out'));
      // 1 initial attempt + 2 retries = 3 total POST calls
      expect(adapter.requestCount('POST'), equals(3));
    });

    test('handles receive timeout', () async {
      adapter.stubJson('GET', {'csrfToken': 'test_token'});
      adapter.stubError('POST', DioExceptionType.receiveTimeout);

      final payload = ContactFormPayload(formData: validData);
      final response = await ContactService.submitForm(payload);

      expect(response, isA<ContactFormError>());
      final error = response as ContactFormError;
      expect(error.error.toLowerCase(), contains('timed out'));
      // 1 initial attempt + 2 retries = 3 total POST calls
      expect(adapter.requestCount('POST'), equals(3));
    });

    test('handles 429 with Retry-After header', () async {
      adapter.stubJson('GET', {'csrfToken': 'test_token'});
      adapter.stubJson(
        'POST',
        {'error': 'Too many requests', 'retryAfter': 45},
        statusCode: 429,
        headers: {
          'retry-after': ['45'],
        },
      );

      final payload = ContactFormPayload(formData: validData);
      final response = await ContactService.submitForm(payload);

      expect(response, isA<ContactFormError>());
      final error = response as ContactFormError;
      expect(error.error, contains('45 seconds'));
      expect(error.retryAfterSeconds, 45);
    });

    test('handles 429 without Retry-After header', () async {
      adapter.stubJson('GET', {'csrfToken': 'test_token'});
      adapter.stubJson(
        'POST',
        {'error': 'Too many requests'},
        statusCode: 429,
      );

      final payload = ContactFormPayload(formData: validData);
      final response = await ContactService.submitForm(payload);

      expect(response, isA<ContactFormError>());
      final error = response as ContactFormError;
      expect(error.error, contains('try again later'));
      expect(error.retryAfterSeconds, isNull);
    });

    test('handles 429 with zero Retry-After header', () async {
      adapter.stubJson('GET', {'csrfToken': 'test_token'});
      adapter.stubJson(
        'POST',
        {'error': 'Too many requests'},
        statusCode: 429,
        headers: {
          'retry-after': ['0'],
        },
      );

      final payload = ContactFormPayload(formData: validData);
      final response = await ContactService.submitForm(payload);

      expect(response, isA<ContactFormError>());
      final error = response as ContactFormError;
      expect(error.error, contains('try again later'));
      expect(error.retryAfterSeconds, isNull);
    });

    test('handles 429 with negative Retry-After header', () async {
      adapter.stubJson('GET', {'csrfToken': 'test_token'});
      adapter.stubJson(
        'POST',
        {'error': 'Too many requests'},
        statusCode: 429,
        headers: {
          'retry-after': ['-5'],
        },
      );

      final payload = ContactFormPayload(formData: validData);
      final response = await ContactService.submitForm(payload);

      expect(response, isA<ContactFormError>());
      final error = response as ContactFormError;
      expect(error.error, contains('try again later'));
      expect(error.retryAfterSeconds, isNull);
    });

    test('generates local_ prefix for synthetic submissionId', () async {
      adapter.stubJson('GET', {'csrfToken': 'test_token'});
      adapter.stubJson('POST', {
        'success': true,
        'message': 'Thank you!',
        // No submissionId in response — triggers fallback
      });

      final payload = ContactFormPayload(formData: validData);
      final response = await ContactService.submitForm(payload);

      expect(response, isA<ContactFormSuccess>());
      final success = response as ContactFormSuccess;
      expect(success.submissionId, startsWith('local_'));
    });

    test('handles 504 gateway timeout from worker', () async {
      adapter.stubJson('GET', {'csrfToken': 'test_token'});
      adapter.stubJson(
        'POST',
        {'error': 'Email service timeout. Please try again.'},
        statusCode: 504,
      );

      final payload = ContactFormPayload(formData: validData);
      final response = await ContactService.submitForm(payload);

      expect(response, isA<ContactFormError>());
      final error = response as ContactFormError;
      expect(error.error.toLowerCase(), contains('timeout'));
      // 1 initial attempt + 2 retries = 3 total POST calls
      expect(adapter.requestCount('POST'), equals(3));
    });

    test('handles 500 internal server error with retries', () async {
      adapter.stubJson('GET', {'csrfToken': 'test_token'});
      adapter.stubJson(
        'POST',
        {'error': 'Internal server error'},
        statusCode: 500,
      );

      final payload = ContactFormPayload(formData: validData);
      final response = await ContactService.submitForm(payload);

      expect(response, isA<ContactFormError>());
      final error = response as ContactFormError;
      expect(error.error, 'Internal server error');
      // 1 initial attempt + 2 retries = 3 total POST calls
      expect(adapter.requestCount('POST'), equals(3));
    });

    test('handles unexpected status codes gracefully', () async {
      adapter.stubJson('GET', {'csrfToken': 'test_token'});
      adapter.stubJson(
        'POST',
        {'error': 'Validation failed'},
        statusCode: 422,
      );

      final payload = ContactFormPayload(formData: validData);
      final response = await ContactService.submitForm(payload);

      expect(response, isA<ContactFormError>());
      final error = response as ContactFormError;
      expect(error.error, 'Validation failed');
    });

    test('handles generic network error', () async {
      adapter.stubJson('GET', {'csrfToken': 'test_token'});
      adapter.stubError('POST', DioExceptionType.unknown);

      final payload = ContactFormPayload(formData: validData);
      final response = await ContactService.submitForm(payload);

      expect(response, isA<ContactFormError>());
      final error = response as ContactFormError;
      expect(error.error.toLowerCase(), contains('network'));
    });

    test('fetches fresh CSRF token per submission', () async {
      adapter.stubJson('GET', {'csrfToken': 'original_token'});
      adapter.stubJson('POST', {
        'success': true,
        'message': 'Success',
        'submissionId': 'sub_123',
      });

      // First submission
      final payload1 = ContactFormPayload(formData: validData);
      await ContactService.submitForm(payload1);

      // Reset mock to return a new token
      adapter.stubJson('GET', {'csrfToken': 'new_token'});
      adapter.stubJson('POST', {
        'success': true,
        'message': 'Success',
        'submissionId': 'sub_456',
      });

      // Second submission should fetch new token
      final payload2 = ContactFormPayload(formData: validData);
      await ContactService.submitForm(payload2);

      // Verify GET was called twice (once for each submission)
      expect(adapter.requestCount('GET'), 2);
    });
  });

  group('ContactFormErrors', () {
    test('hasErrors returns true when any error exists', () {
      final errors1 = ContactFormErrors(name: 'Name error');
      final errors2 = ContactFormErrors(email: 'Email error');
      final errors3 = ContactFormErrors(message: 'Message error');
      final errors4 = ContactFormErrors(organization: 'Org error');

      expect(errors1.hasErrors, true);
      expect(errors2.hasErrors, true);
      expect(errors3.hasErrors, true);
      expect(errors4.hasErrors, true);
    });

    test('hasErrors returns true when companySize error exists', () {
      expect(ContactFormErrors(companySize: 'Too long').hasErrors, isTrue);
    });

    test('hasErrors returns true when useCase error exists', () {
      expect(ContactFormErrors(useCase: 'Too long').hasErrors, isTrue);
    });

    test('hasErrors returns false when no errors', () {
      final errors = ContactFormErrors();

      expect(errors.hasErrors, false);
    });

    test('toMap only includes non-null errors', () {
      final errors = ContactFormErrors(
        name: 'Name is required',
        email: 'Invalid email',
      );

      final map = errors.toMap();

      expect(map.length, 2);
      expect(map['name'], 'Name is required');
      expect(map['email'], 'Invalid email');
      expect(map.containsKey('message'), false);
      expect(map.containsKey('organization'), false);
    });

    test('toMap includes all fields when all set', () {
      final map = ContactFormErrors(
        name: 'Name error',
        email: 'Email error',
        organization: 'Org error',
        message: 'Message error',
        companySize: 'Size error',
        useCase: 'Use case error',
      ).toMap();
      expect(map['name'], equals('Name error'));
      expect(map['email'], equals('Email error'));
      expect(map['organization'], equals('Org error'));
      expect(map['message'], equals('Message error'));
      expect(map['companySize'], equals('Size error'));
      expect(map['useCase'], equals('Use case error'));
    });
  });

  group('ContactFormPayload', () {
    test('uses provided timestamp', () {
      const data = ContactFormData(
        name: 'Test',
        email: 'test@example.com',
        message: 'Test message.',
      );

      final payload = ContactFormPayload(
        formData: data,
        timestamp: 1234567890,
      );

      expect(payload.timestamp, 1234567890);
    });

    test('generates timestamp when not provided', () {
      const data = ContactFormData(
        name: 'Test',
        email: 'test@example.com',
        message: 'Test message.',
      );

      final before = DateTime.now().millisecondsSinceEpoch;
      final payload = ContactFormPayload(formData: data);
      final after = DateTime.now().millisecondsSinceEpoch;

      expect(payload.timestamp, greaterThanOrEqualTo(before));
      expect(payload.timestamp, lessThanOrEqualTo(after));
    });

    test('includes CSRF token', () {
      final payload = ContactFormPayload(
        formData: const ContactFormData(
          name: 'Test',
          email: 'test@test.com',
          message: 'Message',
        ),
        csrfToken: 'abc123token',
      );
      expect(payload.csrfToken, equals('abc123token'));
    });

    test('includes user agent', () {
      final payload = ContactFormPayload(
        formData: const ContactFormData(
          name: 'Test',
          email: 'test@test.com',
          message: 'Message',
        ),
        userAgent: 'Mozilla/5.0 Test Browser',
      );
      expect(payload.userAgent, equals('Mozilla/5.0 Test Browser'));
    });
  });

  // ContactFormResponse — sealed class type-check and pattern-match

  group('ContactFormResponse sealed class', () {
    test('ContactFormSuccess is a ContactFormResponse', () {
      const response = ContactFormSuccess(message: 'Success', submissionId: 'sub_123');
      expect(response, isA<ContactFormResponse>());
    });

    test('ContactFormError is a ContactFormResponse', () {
      const response = ContactFormError(error: 'Error');
      expect(response, isA<ContactFormResponse>());
    });

    test('can pattern match on response types', () {
      const ContactFormResponse success = ContactFormSuccess(
        message: 'Success',
        submissionId: 'sub_123',
      );
      const ContactFormResponse error = ContactFormError(error: 'Error');

      final successResult = switch (success) {
        ContactFormSuccess(:final message) => 'Got success: $message',
        ContactFormError(:final error) => 'Got error: $error',
      };
      final errorResult = switch (error) {
        ContactFormSuccess(:final message) => 'Got success: $message',
        ContactFormError(:final error) => 'Got error: $error',
      };

      expect(successResult, equals('Got success: Success'));
      expect(errorResult, equals('Got error: Error'));
    });
  });
}
