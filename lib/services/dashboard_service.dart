import 'dart:async';

import 'package:dio/dio.dart';
import 'package:flutter/foundation.dart' show visibleForTesting;
import 'package:integrity_studio_ai/models/dashboard_models.dart';
import 'package:integrity_studio_ai/theme/timings.dart';
import 'package:integrity_studio_ai/services/analytics.dart';
import 'package:integrity_studio_ai/services/http_status.dart';

export '../models/dashboard_models.dart';

/// API Gateway endpoint.
/// Defaults to production; override with --dart-define to target the dev Workers (there is no staging).
const _apiGatewayUrl = String.fromEnvironment(
  'API_GATEWAY_URL',
  defaultValue: 'https://api.integritystudio.dev',
);

/// Billing status API response.
sealed class BillingStatusResponse {
  const BillingStatusResponse();
}

/// Successful billing status response.
class BillingStatusSuccess extends BillingStatusResponse {
  final BillingStatusData data;

  const BillingStatusSuccess({required this.data});
}

/// Billing status error response.
class BillingStatusError extends BillingStatusResponse {
  final String error;

  const BillingStatusError({required this.error});
}


/// Usage summary API response.
sealed class UsageSummaryResponse {
  const UsageSummaryResponse();
}

/// Successful usage summary response.
class UsageSummarySuccess extends UsageSummaryResponse {
  final UsageSummaryData data;

  const UsageSummarySuccess({required this.data});
}

/// Usage summary error response.
class UsageSummaryError extends UsageSummaryResponse {
  final String error;

  const UsageSummaryError({required this.error});
}


/// Entitlements API response.
sealed class EntitlementsResponse {
  const EntitlementsResponse();
}

/// Successful entitlements response.
class EntitlementsSuccess extends EntitlementsResponse {
  final EntitlementsData data;

  const EntitlementsSuccess({required this.data});
}

/// Entitlements error response.
class EntitlementsError extends EntitlementsResponse {
  final String error;

  const EntitlementsError({required this.error});
}


/// Quota status API response.
sealed class QuotaStatusResponse {
  const QuotaStatusResponse();
}

/// Successful quota status response.
class QuotaStatusSuccess extends QuotaStatusResponse {
  final QuotaStatusData data;

  const QuotaStatusSuccess({required this.data});
}

/// Quota status error response.
class QuotaStatusError extends QuotaStatusResponse {
  final String error;

  const QuotaStatusError({required this.error});
}


/// Org list API response.
sealed class OrgListResponse {
  const OrgListResponse();
}

/// Successful org list response.
class OrgListSuccess extends OrgListResponse {
  final List<OrgSummary> orgs;

  const OrgListSuccess({required this.orgs});
}

/// Org list error response.
class OrgListError extends OrgListResponse {
  final String error;

  const OrgListError({required this.error});
}

/// Billing portal URL response.
sealed class BillingPortalResponse {
  const BillingPortalResponse();
}

/// Successful billing portal URL response.
class BillingPortalSuccess extends BillingPortalResponse {
  final String url;

  const BillingPortalSuccess({required this.url});
}

/// Billing portal error response.
class BillingPortalError extends BillingPortalResponse {
  final String error;

  const BillingPortalError({required this.error});
}

/// The caller's email-domain team org (GET /v1/me/team, CR54).
sealed class TeamStatusResponse {
  const TeamStatusResponse();
}

/// A team org exists for the caller's domain; [member] is true for an active membership.
class TeamAvailable extends TeamStatusResponse {
  final String teamId;
  final String teamName;
  final bool member;

  const TeamAvailable({
    required this.teamId,
    required this.teamName,
    required this.member,
  });
}

/// No team org for the caller's domain, or the lookup failed. Either way there is nothing to offer.
class TeamUnavailable extends TeamStatusResponse {
  const TeamUnavailable();
}

/// Result of POST /v1/me/team (CR54).
sealed class JoinTeamResponse {
  const JoinTeamResponse();
}

/// The caller is now (or already was) a member of the team org [teamId].
class JoinTeamSuccess extends JoinTeamResponse {
  final String teamId;

  const JoinTeamSuccess({required this.teamId});
}

/// Joining failed; [error] is safe to show.
class JoinTeamError extends JoinTeamResponse {
  final String error;

  const JoinTeamError({required this.error});
}

/// API client for dashboard data endpoints.
class DashboardService {
  DashboardService._();

  static const String _errorTimeout = 'Connection timed out. Please try again.';
  static const String _errorNetwork = 'Network error. Please try again.';
  static const String _errorServer = 'Server error. Please try again.';
  static const String _errorUnexpected = 'An unexpected error occurred.';
  static const String _errorBillingAuth = 'Authentication required. Please log in again.';
  static const String _errorBillingForbidden =
      "You don't have permission to manage billing for this organization.";
  // The billing-portal route returns 404 for three distinct conditions, and by far the
  // most common is "this org has no Stripe customer" — 20 of 22 orgs on 2026-07-31. The
  // previous copy, 'Organization not found.', told an owner looking at their own
  // organization that it did not exist. The CTA is now gated on `hasBillingAccount`, so
  // reaching this at all means the state changed underneath an open page.
  static const String _errorBillingNotFound =
      'No billing account found for this organization.';
  static const String _errorCheckoutAlreadyBilled =
      'This organization already has a billing account. Refresh to manage it.';
  static const String _errorJoinTeamUnverified =
      'Verify your email address, then try again.';
  static const String _errorJoinTeamNoTeam = 'No team exists for your email domain.';
  static const String _errorJoinTeamInactive =
      'Your membership of this team is not active. Ask a team owner.';
  // Max retry attempts (2 retries = 3 total attempts: initial + 2 retries)
  static const int _maxRetries = 2;

  static Dio _dio = Dio(BaseOptions(
    connectTimeout: AppTimings.httpConnectTimeout,
    receiveTimeout: AppTimings.httpReceiveTimeout,
  ));

  @visibleForTesting
  static void setDioForTesting(Dio dio) {
    _dio = dio;
  }

  @visibleForTesting
  static void resetDio() {
    _dio = Dio(BaseOptions(
      connectTimeout: AppTimings.httpConnectTimeout,
      receiveTimeout: AppTimings.httpReceiveTimeout,
    ));
  }

  @visibleForTesting
  static Future<void> Function(Duration) retryDelay = Future.delayed;

  @visibleForTesting
  static void resetRetryDelay() {
    retryDelay = Future.delayed;
  }

  /// Fetch billing status for an organization.
  ///
  /// Calls GET /v1/orgs/:orgId/billing-status with the provided JWT.
  /// Retries up to [_maxRetries] times on transient network errors
  /// with exponential backoff (1s, 2s).
  static Future<BillingStatusResponse> fetchBillingStatus({
    required String orgId,
    required String jwt,
  }) async {
    // Reject orgId values that could alter the URL path or query string.
    if (orgId.isEmpty || orgId.contains(RegExp(r'[/?#%]'))) {
      return const BillingStatusError(error: _errorUnexpected);
    }
    for (var attempt = 0; attempt <= _maxRetries; attempt++) {
      try {
        final response = await _dio.get<dynamic>(
          '$_apiGatewayUrl/v1/orgs/$orgId/billing-status',
          options: Options(
            headers: {'Authorization': 'Bearer $jwt'},
            validateStatus: (status) => status != null,
          ),
        );

        final data = response.data is Map<String, dynamic>
            ? response.data as Map<String, dynamic>
            : const <String, dynamic>{};

        if (response.statusCode == HttpStatus.internalServerError.code ||
            response.statusCode == HttpStatus.gatewayTimeout.code) {
          if (attempt < _maxRetries) {
            await retryDelay(Duration(seconds: 1 << attempt));
            continue;
          }
          return const BillingStatusError(error: _errorServer);
        }

        if (response.statusCode == HttpStatus.ok.code) {
          return BillingStatusSuccess(
            data: BillingStatusData.fromJson(data),
          );
        }

        return BillingStatusError(error: _sanitizeReadError(response.statusCode));
      } on DioException catch (e) {
        final isRetryable =
            e.type == DioExceptionType.connectionTimeout ||
            e.type == DioExceptionType.receiveTimeout ||
            e.type == DioExceptionType.connectionError;

        if (isRetryable && attempt < _maxRetries) {
          await retryDelay(Duration(seconds: 1 << attempt));
          continue;
        }

        // SECURITY: never add jwt or other credentials to extra — Sentry stores this unredacted.
        await ErrorTrackingService.captureException(
          e,
          stackTrace: e.stackTrace,
          context: 'DashboardService.fetchBillingStatus',
          extra: {
            'orgId': orgId,
            'attempt': attempt + 1,
          },
        );

        if (e.type == DioExceptionType.connectionTimeout ||
            e.type == DioExceptionType.receiveTimeout) {
          return const BillingStatusError(error: _errorTimeout);
        }
        return const BillingStatusError(error: _errorNetwork);
      } catch (e, stackTrace) {
        await ErrorTrackingService.captureException(e, stackTrace: stackTrace);
        return const BillingStatusError(error: _errorUnexpected);
      }
    }

    return const BillingStatusError(error: _errorUnexpected);
  }

  /// Fetch monthly usage summary for an organization.
  ///
  /// Calls GET /v1/orgs/:orgId/usage/summary with the provided JWT.
  /// Retries up to [_maxRetries] times on transient network errors
  /// with exponential backoff (1s, 2s).
  static Future<UsageSummaryResponse> fetchUsageSummary({
    required String orgId,
    required String jwt,
  }) async {
    if (orgId.isEmpty || orgId.contains(RegExp(r'[/?#%]'))) {
      return const UsageSummaryError(error: _errorUnexpected);
    }
    for (var attempt = 0; attempt <= _maxRetries; attempt++) {
      try {
        final response = await _dio.get<dynamic>(
          '$_apiGatewayUrl/v1/orgs/$orgId/usage/summary',
          options: Options(
            headers: {'Authorization': 'Bearer $jwt'},
            validateStatus: (status) => status != null,
          ),
        );

        final data = response.data is Map<String, dynamic>
            ? response.data as Map<String, dynamic>
            : const <String, dynamic>{};

        if (response.statusCode == HttpStatus.internalServerError.code ||
            response.statusCode == HttpStatus.gatewayTimeout.code) {
          if (attempt < _maxRetries) {
            await retryDelay(Duration(seconds: 1 << attempt));
            continue;
          }
          return const UsageSummaryError(error: _errorServer);
        }

        if (response.statusCode == HttpStatus.ok.code) {
          return UsageSummarySuccess(
            data: UsageSummaryData.fromJson(data),
          );
        }

        return UsageSummaryError(error: _sanitizeReadError(response.statusCode));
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
          context: 'DashboardService.fetchUsageSummary',
          extra: {
            'orgId': orgId,
            'attempt': attempt + 1,
          },
        );

        if (e.type == DioExceptionType.connectionTimeout ||
            e.type == DioExceptionType.receiveTimeout) {
          return const UsageSummaryError(error: _errorTimeout);
        }
        return const UsageSummaryError(error: _errorNetwork);
      } catch (e, stackTrace) {
        await ErrorTrackingService.captureException(e, stackTrace: stackTrace);
        return const UsageSummaryError(error: _errorUnexpected);
      }
    }

    return const UsageSummaryError(error: _errorUnexpected);
  }

  /// Fetch feature entitlements for an organization.
  ///
  /// Calls GET /v1/orgs/:orgId/entitlements with the provided JWT.
  /// Retries up to [_maxRetries] times on transient network errors
  /// with exponential backoff (1s, 2s).
  static Future<EntitlementsResponse> fetchEntitlements({
    required String orgId,
    required String jwt,
  }) async {
    if (orgId.isEmpty || orgId.contains(RegExp(r'[/?#%]'))) {
      return const EntitlementsError(error: _errorUnexpected);
    }
    for (var attempt = 0; attempt <= _maxRetries; attempt++) {
      try {
        final response = await _dio.get<dynamic>(
          '$_apiGatewayUrl/v1/orgs/$orgId/entitlements',
          options: Options(
            headers: {'Authorization': 'Bearer $jwt'},
            validateStatus: (status) => status != null,
          ),
        );

        final data = response.data is Map<String, dynamic>
            ? response.data as Map<String, dynamic>
            : const <String, dynamic>{};

        if (response.statusCode == HttpStatus.internalServerError.code ||
            response.statusCode == HttpStatus.gatewayTimeout.code) {
          if (attempt < _maxRetries) {
            await retryDelay(Duration(seconds: 1 << attempt));
            continue;
          }
          return const EntitlementsError(error: _errorServer);
        }

        if (response.statusCode == HttpStatus.ok.code) {
          return EntitlementsSuccess(data: EntitlementsData.fromJson(data));
        }

        return EntitlementsError(error: _sanitizeReadError(response.statusCode));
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
          context: 'DashboardService.fetchEntitlements',
          extra: {
            'orgId': orgId,
            'attempt': attempt + 1,
          },
        );

        if (e.type == DioExceptionType.connectionTimeout ||
            e.type == DioExceptionType.receiveTimeout) {
          return const EntitlementsError(error: _errorTimeout);
        }
        return const EntitlementsError(error: _errorNetwork);
      } catch (e, stackTrace) {
        await ErrorTrackingService.captureException(e, stackTrace: stackTrace);
        return const EntitlementsError(error: _errorUnexpected);
      }
    }

    return const EntitlementsError(error: _errorUnexpected);
  }

  /// Fetch quota status (minute + monthly) for an organization.
  ///
  /// Calls GET /v1/orgs/:orgId/quota/status with the provided JWT.
  /// Retries up to [_maxRetries] times on transient network errors
  /// with exponential backoff (1s, 2s).
  static Future<QuotaStatusResponse> fetchQuotaStatus({
    required String orgId,
    required String jwt,
  }) async {
    if (orgId.isEmpty || orgId.contains(RegExp(r'[/?#%]'))) {
      return const QuotaStatusError(error: _errorUnexpected);
    }
    for (var attempt = 0; attempt <= _maxRetries; attempt++) {
      try {
        final response = await _dio.get<dynamic>(
          '$_apiGatewayUrl/v1/orgs/$orgId/quota/status',
          options: Options(
            headers: {'Authorization': 'Bearer $jwt'},
            validateStatus: (status) => status != null,
          ),
        );

        final data = response.data is Map<String, dynamic>
            ? response.data as Map<String, dynamic>
            : const <String, dynamic>{};

        if (response.statusCode == HttpStatus.internalServerError.code ||
            response.statusCode == HttpStatus.gatewayTimeout.code) {
          if (attempt < _maxRetries) {
            await retryDelay(Duration(seconds: 1 << attempt));
            continue;
          }
          return const QuotaStatusError(error: _errorServer);
        }

        if (response.statusCode == HttpStatus.ok.code) {
          return QuotaStatusSuccess(data: QuotaStatusData.fromJson(data));
        }

        return QuotaStatusError(error: _sanitizeReadError(response.statusCode));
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
          context: 'DashboardService.fetchQuotaStatus',
          extra: {
            'orgId': orgId,
            'attempt': attempt + 1,
          },
        );

        if (e.type == DioExceptionType.connectionTimeout ||
            e.type == DioExceptionType.receiveTimeout) {
          return const QuotaStatusError(error: _errorTimeout);
        }
        return const QuotaStatusError(error: _errorNetwork);
      } catch (e, stackTrace) {
        await ErrorTrackingService.captureException(e, stackTrace: stackTrace);
        return const QuotaStatusError(error: _errorUnexpected);
      }
    }

    return const QuotaStatusError(error: _errorUnexpected);
  }

  /// Fetch a Stripe Customer Portal URL for an organization.
  ///
  /// Calls POST /v1/orgs/:orgId/billing-portal with the provided JWT.
  /// Requires owner or billing_admin role.
  /// Retries up to [_maxRetries] times on transient network errors
  /// with exponential backoff (1s, 2s).
  static Future<BillingPortalResponse> fetchBillingPortalUrl({
    required String orgId,
    required String jwt,
  }) async {
    if (orgId.isEmpty || orgId.contains(RegExp(r'[/?#%]'))) {
      return const BillingPortalError(error: _errorUnexpected);
    }
    for (var attempt = 0; attempt <= _maxRetries; attempt++) {
      try {
        final response = await _dio.post<dynamic>(
          '$_apiGatewayUrl/v1/orgs/$orgId/billing-portal',
          options: Options(
            headers: {'Authorization': 'Bearer $jwt'},
            validateStatus: (status) => status != null,
          ),
        );

        final data = response.data is Map<String, dynamic>
            ? response.data as Map<String, dynamic>
            : const <String, dynamic>{};

        if (response.statusCode == HttpStatus.internalServerError.code ||
            response.statusCode == HttpStatus.serviceUnavailable.code ||
            response.statusCode == HttpStatus.gatewayTimeout.code) {
          if (attempt < _maxRetries) {
            await retryDelay(Duration(seconds: 1 << attempt));
            continue;
          }
          return const BillingPortalError(error: _errorServer);
        }

        if (response.statusCode == HttpStatus.ok.code) {
          final url = data['url'] as String?;
          if (url == null || url.isEmpty) {
            return const BillingPortalError(error: _errorUnexpected);
          }
          return BillingPortalSuccess(url: url);
        }

        return BillingPortalError(
          error: _billingPortalErrorMessage(response.statusCode),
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
          context: 'DashboardService.fetchBillingPortalUrl',
          extra: {'orgId': orgId, 'attempt': attempt + 1},
        );

        if (e.type == DioExceptionType.connectionTimeout ||
            e.type == DioExceptionType.receiveTimeout) {
          return const BillingPortalError(error: _errorTimeout);
        }
        return const BillingPortalError(error: _errorNetwork);
      } catch (e, stackTrace) {
        await ErrorTrackingService.captureException(e, stackTrace: stackTrace);
        return const BillingPortalError(error: _errorUnexpected);
      }
    }

    return const BillingPortalError(error: _errorUnexpected);
  }

  /// Calls POST /v1/orgs/:orgId/checkout-session to start a Stripe Checkout
  /// session for [plan]. Requires owner or billing_admin role.
  ///
  /// The org comes from [orgId], a membership-checked path parameter, never from
  /// the caller's email: for a user in more than one org, an email resolves to the
  /// default org rather than the one being upgraded.
  static Future<BillingPortalResponse> createCheckoutSession({
    required String orgId,
    required String jwt,
    required String plan,
  }) async {
    if (orgId.isEmpty || orgId.contains(RegExp(r'[/?#%]'))) {
      return const BillingPortalError(error: _errorUnexpected);
    }
    for (var attempt = 0; attempt <= _maxRetries; attempt++) {
      try {
        final response = await _dio.post<dynamic>(
          '$_apiGatewayUrl/v1/orgs/$orgId/checkout-session',
          data: {'plan': plan},
          options: Options(
            headers: {'Authorization': 'Bearer $jwt'},
            validateStatus: (status) => status != null,
          ),
        );

        final data = response.data is Map<String, dynamic>
            ? response.data as Map<String, dynamic>
            : const <String, dynamic>{};

        if (response.statusCode == HttpStatus.internalServerError.code ||
            response.statusCode == HttpStatus.serviceUnavailable.code ||
            response.statusCode == HttpStatus.gatewayTimeout.code) {
          if (attempt < _maxRetries) {
            await retryDelay(Duration(seconds: 1 << attempt));
            continue;
          }
          return const BillingPortalError(error: _errorServer);
        }

        if (response.statusCode == HttpStatus.ok.code) {
          final url = data['url'] as String?;
          if (url == null || url.isEmpty) {
            return const BillingPortalError(error: _errorUnexpected);
          }
          return BillingPortalSuccess(url: url);
        }

        return BillingPortalError(
          error: _checkoutSessionErrorMessage(response.statusCode),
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
          context: 'DashboardService.createCheckoutSession',
          extra: {'orgId': orgId, 'plan': plan, 'attempt': attempt + 1},
        );

        if (e.type == DioExceptionType.connectionTimeout ||
            e.type == DioExceptionType.receiveTimeout) {
          return const BillingPortalError(error: _errorTimeout);
        }
        return const BillingPortalError(error: _errorNetwork);
      } catch (e, stackTrace) {
        await ErrorTrackingService.captureException(e, stackTrace: stackTrace);
        return const BillingPortalError(error: _errorUnexpected);
      }
    }

    return const BillingPortalError(error: _errorUnexpected);
  }

  static String _billingPortalErrorMessage(int? statusCode) {
    if (statusCode == HttpStatus.unauthorized.code) return _errorBillingAuth;
    if (statusCode == HttpStatus.forbidden.code) return _errorBillingForbidden;
    if (statusCode == HttpStatus.notFound.code) return _errorBillingNotFound;
    return _errorUnexpected;
  }

  static String _checkoutSessionErrorMessage(int? statusCode) {
    if (statusCode == HttpStatus.unauthorized.code) return _errorBillingAuth;
    if (statusCode == HttpStatus.forbidden.code) return _errorBillingForbidden;
    // 409 means a Stripe customer appeared since the page loaded — the org now has a
    // billing account, so the portal is the right destination rather than checkout.
    if (statusCode == HttpStatus.conflict.code) return _errorCheckoutAlreadyBilled;
    return _errorUnexpected;
  }

  /// Maps non-200 status codes to safe user-facing messages for read endpoints.
  /// Prevents raw API error strings from leaking to callers.
  static String _sanitizeReadError(int? statusCode) {
    if (statusCode == HttpStatus.unauthorized.code) return _errorBillingAuth;
    if (statusCode == HttpStatus.forbidden.code) return _errorBillingForbidden;
    return _errorUnexpected;
  }

  /// Fetch the list of organizations the authenticated user belongs to.
  ///
  /// Calls GET /v1/orgs with the provided JWT.
  /// Retries up to [_maxRetries] times on transient network errors
  /// with exponential backoff (1s, 2s).
  static Future<OrgListResponse> fetchOrgList({required String jwt}) async {
    for (var attempt = 0; attempt <= _maxRetries; attempt++) {
      try {
        final response = await _dio.get<dynamic>(
          '$_apiGatewayUrl/v1/orgs',
          options: Options(
            headers: {'Authorization': 'Bearer $jwt'},
            validateStatus: (status) => status != null,
          ),
        );

        final data = response.data is Map<String, dynamic>
            ? response.data as Map<String, dynamic>
            : const <String, dynamic>{};

        if (response.statusCode == HttpStatus.internalServerError.code ||
            response.statusCode == HttpStatus.gatewayTimeout.code) {
          if (attempt < _maxRetries) {
            await retryDelay(Duration(seconds: 1 << attempt));
            continue;
          }
          return const OrgListError(error: _errorServer);
        }

        if (response.statusCode == HttpStatus.ok.code) {
          final raw = data['organizations'];
          final orgs = raw is List
              ? raw
                  .map((o) => OrgSummary.fromJson(o as Map<String, dynamic>))
                  .toList()
              : <OrgSummary>[];
          return OrgListSuccess(orgs: orgs);
        }

        return OrgListError(
          error: _sanitizeReadError(response.statusCode),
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

        // SECURITY: never add jwt or other credentials to extra — Sentry stores this unredacted.
        await ErrorTrackingService.captureException(
          e,
          stackTrace: e.stackTrace,
          context: 'DashboardService.fetchOrgList',
          extra: {'attempt': attempt + 1},
        );

        if (e.type == DioExceptionType.connectionTimeout ||
            e.type == DioExceptionType.receiveTimeout) {
          return const OrgListError(error: _errorTimeout);
        }
        return const OrgListError(error: _errorNetwork);
      } catch (e, stackTrace) {
        await ErrorTrackingService.captureException(e, stackTrace: stackTrace);
        return const OrgListError(error: _errorUnexpected);
      }
    }

    return const OrgListError(error: _errorUnexpected);
  }

  /// Fetch the team org for the caller's email domain (GET /v1/me/team, CR54).
  ///
  /// Single attempt: this only decides whether to offer "Join your team", so any
  /// failure is reported as [TeamUnavailable] and the offer is simply not shown.
  static Future<TeamStatusResponse> fetchTeamStatus({required String jwt}) async {
    try {
      final response = await _dio.get<dynamic>(
        '$_apiGatewayUrl/v1/me/team',
        options: Options(
          headers: {'Authorization': 'Bearer $jwt'},
          validateStatus: (status) => status != null,
        ),
      );
      final data = response.data;
      if (response.statusCode != HttpStatus.ok.code || data is! Map<String, dynamic>) {
        return const TeamUnavailable();
      }
      final team = data['team'];
      if (team is! Map<String, dynamic>) return const TeamUnavailable();
      final id = team['id'];
      final name = team['name'];
      if (id is! String || id.isEmpty || name is! String) {
        return const TeamUnavailable();
      }
      return TeamAvailable(teamId: id, teamName: name, member: data['member'] == true);
    } on DioException catch (e) {
      await ErrorTrackingService.captureException(
        e,
        stackTrace: e.stackTrace,
        context: 'DashboardService.fetchTeamStatus',
      );
      return const TeamUnavailable();
    } catch (e, stackTrace) {
      await ErrorTrackingService.captureException(e, stackTrace: stackTrace);
      return const TeamUnavailable();
    }
  }

  /// Join the team org for the caller's verified email domain (POST /v1/me/team, CR54).
  static Future<JoinTeamResponse> joinTeam({required String jwt}) async {
    try {
      final response = await _dio.post<dynamic>(
        '$_apiGatewayUrl/v1/me/team',
        options: Options(
          headers: {'Authorization': 'Bearer $jwt'},
          validateStatus: (status) => status != null,
        ),
      );
      final data = response.data;
      if (response.statusCode == HttpStatus.ok.code && data is Map<String, dynamic>) {
        final id = data['organizationId'];
        if (id is String && id.isNotEmpty) return JoinTeamSuccess(teamId: id);
        return const JoinTeamError(error: _errorUnexpected);
      }
      return JoinTeamError(error: _joinTeamErrorMessage(response.statusCode));
    } on DioException catch (e) {
      await ErrorTrackingService.captureException(
        e,
        stackTrace: e.stackTrace,
        context: 'DashboardService.joinTeam',
      );
      if (e.type == DioExceptionType.connectionTimeout ||
          e.type == DioExceptionType.receiveTimeout) {
        return const JoinTeamError(error: _errorTimeout);
      }
      return const JoinTeamError(error: _errorNetwork);
    } catch (e, stackTrace) {
      await ErrorTrackingService.captureException(e, stackTrace: stackTrace);
      return const JoinTeamError(error: _errorUnexpected);
    }
  }

  static String _joinTeamErrorMessage(int? statusCode) {
    if (statusCode == HttpStatus.unauthorized.code) return _errorBillingAuth;
    if (statusCode == HttpStatus.forbidden.code) return _errorJoinTeamUnverified;
    if (statusCode == HttpStatus.notFound.code) return _errorJoinTeamNoTeam;
    if (statusCode == HttpStatus.conflict.code) return _errorJoinTeamInactive;
    if (statusCode != null && statusCode >= HttpStatus.internalServerError.code) {
      return _errorServer;
    }
    return _errorUnexpected;
  }
}
