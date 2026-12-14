import 'dart:convert';
import 'dart:math';
import 'package:dio/dio.dart';
import 'package:flutter/foundation.dart' show visibleForTesting;
import '../models/provisioning_models.dart';
import '../theme/timings.dart';
import 'analytics.dart';
import 'http_status.dart';
import 'provisioning_error_messages.dart';

export '../models/provisioning_models.dart';

/// Sender Worker endpoint.
/// Defaults to production; override with --dart-define to target the dev Workers (there is no staging).
const _senderWorkerUrl = String.fromEnvironment(
  'SENDER_WORKER_URL',
  defaultValue: 'https://sender-worker.alyshia-b38.workers.dev',
);

/// API Gateway endpoint.
/// Defaults to production; override with --dart-define to target the dev Workers (there is no staging).
const _apiGatewayUrl = String.fromEnvironment(
  'API_GATEWAY_URL',
  defaultValue: 'https://api.integritystudio.dev',
);

/// Provisioning API response.
sealed class ProvisioningResponse {
  const ProvisioningResponse();
}

/// Successful provisioning response with API key.
class ProvisioningSuccess extends ProvisioningResponse {
  final String apiKey;
  final Map<String, dynamic> received;

  const ProvisioningSuccess({
    required this.apiKey,
    required this.received,
  });
}

/// Provisioning error response.
class ProvisioningError extends ProvisioningResponse {
  final String error;

  /// True when no answer arrived (timeout, dropped connection, a 5xx on the last
  /// attempt) or the answer says a key may be live (`key_cleanup_failed`), so the
  /// server may have minted a key this client never saw. The
  /// caller must reuse the same request id on its next try, which is what lets the
  /// receiver revoke that key (sign-up review S8).
  final bool outcomeUnknown;

  /// The server's error `code` (`RATE_LIMITED`, `PROVISION_ERROR`, …), when it
  /// answered with one. [error] is already the copy chosen for it.
  final String? code;

  /// What narrows [code] to one cause (`rate_limit_user`, `auth0_unavailable`, …).
  final String? reason;

  /// The facts that came with the reason: wait time, key limit, rejected fields.
  final ProvisioningErrorDetails details;

  const ProvisioningError({
    required this.error,
    this.outcomeUnknown = false,
    this.code,
    this.reason,
    this.details = ProvisioningErrorDetails.none,
  });

  /// An error the server answered with a JSON body. The message is chosen by
  /// reason, then code, then the body's own `error`, then [fallback].
  ///
  /// [showServerMessage] false skips the body's `error`: a 5xx may come from
  /// something in front of our Workers, whose text is not ours to show.
  factory ProvisioningError.fromBody(
    Map<String, dynamic> body, {
    required String fallback,
    bool outcomeUnknown = false,
    bool showServerMessage = true,
  }) {
    final code = body['code'] is String ? body['code'] as String : null;
    final reason = body['reason'] is String ? body['reason'] as String : null;
    final details = ProvisioningErrorDetails.fromJson(body['details']);
    return ProvisioningError(
      error: provisioningErrorMessage(
        fallback: fallback,
        code: code,
        reason: reason,
        serverMessage: showServerMessage && body['error'] is String
            ? body['error'] as String
            : null,
        details: details,
      ),
      outcomeUnknown: outcomeUnknown,
      code: code,
      reason: reason,
      details: details,
    );
  }
}

/// Bootstrap API response.
sealed class BootstrapResponse {
  const BootstrapResponse();
}


/// Successful bootstrap response.
class BootstrapSuccess extends BootstrapResponse {
  final BootstrapOrg activeOrg;
  final List<BootstrapOrg> organizations;
  final BootstrapEntitlements entitlements;
  final BootstrapUsageSnapshot usageSnapshot;

  const BootstrapSuccess({
    required this.activeOrg,
    required this.organizations,
    required this.entitlements,
    required this.usageSnapshot,
  });
}

/// Bootstrap error response.
class BootstrapError extends BootstrapResponse {
  final String error;

  const BootstrapError({required this.error});
}


/// API client for the Sender Worker.
///
/// Sends provisioning events via POST to the Sender Worker,
/// which signs and forwards them to the Receiver Worker.
/// Flutter never touches the inter-service HMAC secret.
class ProvisioningService {
  ProvisioningService._();

  // Error message constants (per project rule: no magic strings)
  static const String _errorTimeout =
      'Connection timed out. Please try again.';
  static const String _errorNetwork =
      'Network error. Please try again.';
  static const String _errorServer =
      'Server error. Please try again.';
  static const String _errorUnexpected =
      'An unexpected error occurred.';

  /// Reports an error answer from the server to Sentry. Replaceable in tests.
  @visibleForTesting
  static Future<void> Function(String message, Map<String, dynamic> extra)
      reportServerError = _reportServerError;

  static Future<void> _reportServerError(
          String message, Map<String, dynamic> extra) =>
      ErrorTrackingService.captureMessage(message,
          severity: ErrorSeverity.warning, extra: extra);

  /// One Sentry message per kind of error answer, named by its reason, else its
  /// code, else its status. Only those and the rejected field names go with it:
  /// never the request, the token or the server's text.
  static Future<ProvisioningError> _reported(
      ProvisioningError error, int? statusCode) async {
    final kind = error.reason ?? error.code ?? 'http_$statusCode';
    try {
      await reportServerError('provisioning.server_error.$kind', {
        'status': statusCode,
        'code': error.code,
        'reason': error.reason,
        'outcomeUnknown': error.outcomeUnknown,
        if (error.details.fields.isNotEmpty) 'fields': error.details.fields,
      });
    } catch (_) {
      // Telemetry must never change what the user sees.
    }
    return error;
  }

  /// Max retry attempts (2 retries = 3 total attempts: initial + 2 retries)
  static const int _maxRetries = 2;

  static Dio _dio = Dio(BaseOptions(
    connectTimeout: AppTimings.httpConnectTimeout,
    receiveTimeout: AppTimings.httpReceiveTimeout,
  ));

  /// Set a custom Dio instance for testing.
  @visibleForTesting
  static void setDioForTesting(Dio dio) {
    _dio = dio;
  }

  /// Reset Dio to default instance.
  @visibleForTesting
  static void resetDio() {
    _dio = Dio(BaseOptions(
      connectTimeout: AppTimings.httpConnectTimeout,
      receiveTimeout: AppTimings.httpReceiveTimeout,
    ));
  }

  /// Retry delay function, injectable for testing.
  @visibleForTesting
  static Future<void> Function(Duration) retryDelay = Future.delayed;

  /// Reset retry delay to default.
  @visibleForTesting
  static void resetRetryDelay() {
    retryDelay = Future.delayed;
  }

  static final Random _random = Random.secure();

  /// A random (version 4) UUID: the idempotency key for one click on "generate key".
  ///
  /// The receiver treats a repeated id as "the caller never saw the last answer" and
  /// revokes the key that attempt minted before minting another. So: a new id per
  /// click, the same id on every retry of that click, and never an id whose key was
  /// shown to the user.
  static String newRequestId() {
    final bytes = List<int>.generate(16, (_) => _random.nextInt(256));
    bytes[6] = (bytes[6] & 0x0f) | 0x40; // version 4
    bytes[8] = (bytes[8] & 0x3f) | 0x80; // RFC 4122 variant
    final hex = bytes.map((b) => b.toRadixString(16).padLeft(2, '0')).join();
    return '${hex.substring(0, 8)}-${hex.substring(8, 12)}-'
        '${hex.substring(12, 16)}-${hex.substring(16, 20)}-${hex.substring(20)}';
  }

  /// Whether a settled-looking answer may hide a key that was minted. Only a retry
  /// with the same request id revokes one.
  ///
  /// - The receiver says it could not remove a key it may have minted
  ///   (`key_cleanup_failed`).
  /// - A 503 that is not our JSON comes from something in front of the Workers, and
  ///   may stand in for an answer that never arrived.
  static bool _keyMayBeLive(Response<dynamic> response) {
    final body = response.data;
    if (body is! Map<String, dynamic>) {
      return response.statusCode == HttpStatus.serviceUnavailable.code;
    }
    return body['reason'] == ProvisioningErrorReason.keyCleanupFailed;
  }

  /// Send a provisioning event to the Sender Worker.
  ///
  /// Retries up to [_maxRetries] times with exponential backoff (1s, 2s) on a 500,
  /// a 504 and on failures to connect. Every attempt carries the same [requestId]
  /// (one is made when the caller passes none), so a retry cannot leave two keys.
  ///
  /// A receive timeout is not retried (sign-up review S8): the server is probably
  /// still working, and a second request would only race it. The result is an error
  /// with [ProvisioningError.outcomeUnknown]; the caller's next try reuses the id.
  static Future<ProvisioningResponse> sendEvent(
    ProvisioningEvent event, {
    required String jwt,
    String? requestId,
  }) async {
    final body = jsonEncode({
      ...event.toJson(),
      'request_id': requestId ?? newRequestId(),
    });
    for (var attempt = 0; attempt <= _maxRetries; attempt++) {
      try {
        final response = await _dio.post(
          '$_senderWorkerUrl/send',
          data: body,
          options: Options(
            receiveTimeout: AppTimings.provisionReceiveTimeout,
            headers: {
              'Content-Type': 'application/json',
              'x-session-data': base64Encode(utf8.encode(jwt)),
            },
            // Accept all non-null status codes — HTTP errors are handled in
            // the explicit dispatch below so Dio must not throw on 4xx/5xx.
            validateStatus: (status) => status != null,
          ),
        );

        final data = response.data is Map<String, dynamic>
            ? response.data as Map<String, dynamic>
            : const <String, dynamic>{};

        // Retryable server errors (500, 504)
        if (response.statusCode == HttpStatus.internalServerError.code ||
            response.statusCode == HttpStatus.gatewayTimeout.code) {
          if (attempt < _maxRetries) {
            await retryDelay(Duration(seconds: 1 << attempt));
            continue;
          }
          // The last answer still says which stage failed; show that, not a
          // bare "server error".
          return await _reported(
              ProvisioningError.fromBody(data,
                  fallback: _errorServer,
                  outcomeUnknown: true,
                  showServerMessage: false),
              response.statusCode);
        }

        if (response.statusCode == HttpStatus.ok.code &&
            data['ok'] == true) {
          // The production receiver (observability-toolkit api-provisioning-receiver,
          // `ProvisionApiKeyResponse`) sends the key as `token`, beside keyId, prefix
          // and tier. `apiKey` was only ever a deleted local stub's field.
          final apiKey = data['token'] as String?;
          // Treat missing or empty apiKey as a data integrity error
          if (apiKey == null || apiKey.isEmpty) {
            // A 200 means a key was minted; without its token it is one nobody saw.
            return const ProvisioningError(
                error: _errorUnexpected, outcomeUnknown: true);
          }
          return ProvisioningSuccess(
            apiKey: apiKey,
            received: data['received'] is Map
                ? Map<String, dynamic>.from(data['received'] as Map)
                : const <String, dynamic>{},
          );
        }

        // Non-retryable: client error or unexpected status
        return await _reported(
            ProvisioningError.fromBody(data,
                fallback: _errorUnexpected,
                outcomeUnknown: _keyMayBeLive(response)),
            response.statusCode);
      } on DioException catch (e) {
        // Not receiveTimeout: see the doc comment (S8).
        final isRetryable =
            e.type == DioExceptionType.connectionTimeout ||
            e.type == DioExceptionType.connectionError;

        if (isRetryable && attempt < _maxRetries) {
          // Exponential backoff: 1s, 2s
          await retryDelay(Duration(seconds: 1 << attempt));
          continue;
        }

        // Log to Sentry on final attempt
        await ErrorTrackingService.captureException(
          e,
          stackTrace: e.stackTrace,
          context: 'ProvisioningService.sendEvent',
          extra: {
            'endpoint': _senderWorkerUrl,
            'type': 'provisioning_event',
            'attempt': attempt + 1,
          },
        );

        if (e.type == DioExceptionType.connectionTimeout ||
            e.type == DioExceptionType.receiveTimeout) {
          return const ProvisioningError(
              error: _errorTimeout, outcomeUnknown: true);
        }
        return const ProvisioningError(
            error: _errorNetwork, outcomeUnknown: true);
      } catch (e, stackTrace) {
        // Non-retryable unexpected errors
        await ErrorTrackingService.captureException(e,
            stackTrace: stackTrace);
        return const ProvisioningError(
            error: _errorUnexpected, outcomeUnknown: true);
      }
    }

    // Unreachable, but satisfies the return type
    return const ProvisioningError(error: _errorUnexpected);
  }

  /// Health check against the Receiver Worker (public endpoint).
  ///
  /// Returns true if the service is healthy, false otherwise.
  /// Retries transient errors (timeout, connection errors) with exponential backoff.
  /// Validates the URL is https:// to prevent injection attacks.
  static Future<bool> checkHealth(String receiverUrl) async {
    // URL validation: ensure it's a valid HTTPS URL
    final uri = Uri.tryParse(receiverUrl);
    if (uri == null || uri.scheme != 'https') {
      await ErrorTrackingService.captureException(
        ArgumentError('Health check URL must use https'),
        context: 'ProvisioningService.checkHealth',
        extra: {'receiverUrl': receiverUrl},
      );
      return false;
    }

    for (var attempt = 0; attempt <= _maxRetries; attempt++) {
      try {
        final response = await _dio.get(
          '$receiverUrl/health',
          options: Options(
            // Accept all non-null status codes — HTTP errors are handled in
            // the explicit dispatch below so Dio must not throw on 4xx/5xx.
            validateStatus: (status) => status != null,
          ),
        );
        final data = response.data is Map<String, dynamic>
            ? response.data as Map<String, dynamic>
            : const <String, dynamic>{};

        return response.statusCode == HttpStatus.ok.code && data['ok'] == true;
      } on DioException catch (e) {
        final isRetryable =
            e.type == DioExceptionType.connectionTimeout ||
            e.type == DioExceptionType.receiveTimeout ||
            e.type == DioExceptionType.connectionError;

        if (isRetryable && attempt < _maxRetries) {
          await retryDelay(Duration(seconds: 1 << attempt));
          continue;
        }

        // Log on final attempt
        await ErrorTrackingService.captureException(
          e,
          stackTrace: e.stackTrace,
          context: 'ProvisioningService.checkHealth',
          extra: {
            'endpoint': receiverUrl,
            'attempt': attempt + 1,
          },
        );
        return false;
      } catch (e, stackTrace) {
        await ErrorTrackingService.captureException(e,
            stackTrace: stackTrace);
        return false;
      }
    }

    // Unreachable, but satisfies the return type
    return false;
  }

  /// Load org context, entitlements, and usage snapshot from the API Gateway.
  ///
  /// Should be called after sign-in with the Auth JWT.
  /// Retries up to [_maxRetries] times on transient network errors
  /// with exponential backoff (1s, 2s).
  static Future<BootstrapResponse> bootstrap({required String jwt}) async {
    for (var attempt = 0; attempt <= _maxRetries; attempt++) {
      try {
        final response = await _dio.post(
          '$_apiGatewayUrl/bootstrap',
          options: Options(
            headers: {
              'Content-Type': 'application/json',
              'Authorization': 'Bearer $jwt',
            },
            validateStatus: (status) => status != null,
          ),
        );

        final data = response.data is Map<String, dynamic>
            ? response.data as Map<String, dynamic>
            : const <String, dynamic>{};

        // Retryable server errors (500, 504)
        if (response.statusCode == HttpStatus.internalServerError.code ||
            response.statusCode == HttpStatus.gatewayTimeout.code) {
          if (attempt < _maxRetries) {
            await retryDelay(Duration(seconds: 1 << attempt));
            continue;
          }
          return const BootstrapError(error: _errorServer);
        }

        if (response.statusCode == HttpStatus.ok.code) {
          final orgsRaw = data['organizations'];
          if (orgsRaw is! List || orgsRaw.isEmpty) {
            return const BootstrapError(error: _errorUnexpected);
          }
          final orgs = orgsRaw
              .map((o) => BootstrapOrg.fromJson(o as Map<String, dynamic>))
              .toList();
          final activeOrgId = data['active_org_id'] as String?;
          final activeOrg = orgs.firstWhere(
            (o) => o.id == activeOrgId,
            orElse: () => orgs.first,
          );
          return BootstrapSuccess(
            activeOrg: activeOrg,
            organizations: orgs,
            entitlements: data['entitlements'] is Map<String, dynamic>
                ? BootstrapEntitlements.fromJson(
                    data['entitlements'] as Map<String, dynamic>)
                : const BootstrapEntitlements(
                    usageDashboard: false,
                    alerts: false,
                    complianceSummary: false,
                    monthlyUnits: 0,
                    requestsPerMinute: 0,
                  ),
            usageSnapshot: data['usage_snapshot'] is Map<String, dynamic>
                ? BootstrapUsageSnapshot.fromJson(
                    data['usage_snapshot'] as Map<String, dynamic>)
                // No usage_snapshot in the payload at all — treat it as unknown rather than
                // as zero usage, the same distinction the server draws with `unavailable`.
                : const BootstrapUsageSnapshot(
                    monthToDateUnits: 0,
                    unavailable: true,
                  ),
          );
        }

        // Non-retryable: 401, 403, or unexpected status
        return BootstrapError(
          error: data['error'] as String? ?? _errorUnexpected,
        );
      } on DioException catch (e) {
        final isRetryable =
            e.type == DioExceptionType.connectionTimeout ||
            e.type == DioExceptionType.receiveTimeout ||
            e.type == DioExceptionType.connectionError;

        if (isRetryable && attempt < _maxRetries) {
          await retryDelay(Duration(seconds: 1 << attempt));
          continue;
        }

        await ErrorTrackingService.captureException(
          e,
          stackTrace: e.stackTrace,
          context: 'ProvisioningService.bootstrap',
          extra: {
            'endpoint': _apiGatewayUrl,
            'attempt': attempt + 1,
          },
        );

        if (e.type == DioExceptionType.connectionTimeout ||
            e.type == DioExceptionType.receiveTimeout) {
          return const BootstrapError(error: _errorTimeout);
        }
        return const BootstrapError(error: _errorNetwork);
      } catch (e, stackTrace) {
        await ErrorTrackingService.captureException(e, stackTrace: stackTrace);
        return const BootstrapError(error: _errorUnexpected);
      }
    }

    // Unreachable, but satisfies the return type
    return const BootstrapError(error: _errorUnexpected);
  }
}
