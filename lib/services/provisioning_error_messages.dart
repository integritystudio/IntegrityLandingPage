/// What the user reads when provisioning fails.
///
/// The sender and receiver answer an error with a `code`, and since 2026-12-10 a
/// `reason` that narrows it to one cause plus `details` (observability-toolkit
/// `services/api-provisioning-receiver/src/types.ts`: `ERROR_CODE`, `ERROR_REASON`,
/// `ErrorDetails`; sender `SENDER_REASON`). Their `error` strings are written for
/// developers, so the copy shown to a person is chosen here, by reason first and code
/// second. An answer this file does not know falls back to the server's own message.
library;

/// `details` of an error body: only the fields this client reads.
class ProvisioningErrorDetails {
  final int? retryAfterSeconds;
  final int? limit;
  final int? currentCount;

  /// Request fields the server rejected (paths, never values).
  final List<String> fields;

  const ProvisioningErrorDetails({
    this.retryAfterSeconds,
    this.limit,
    this.currentCount,
    this.fields = const [],
  });

  static const ProvisioningErrorDetails none = ProvisioningErrorDetails();

  /// Reads `details` leniently: a missing or mistyped entry is simply absent.
  factory ProvisioningErrorDetails.fromJson(Object? json) {
    if (json is! Map) return none;
    final fields = json['fields'];
    return ProvisioningErrorDetails(
      retryAfterSeconds: _asInt(json['retryAfterSeconds']),
      limit: _asInt(json['limit']),
      currentCount: _asInt(json['currentCount']),
      fields: fields is List ? fields.whereType<String>().toList() : const [],
    );
  }

  static int? _asInt(Object? value) => value is num ? value.toInt() : null;
}

/// Error codes this client has copy for.
abstract final class ProvisioningErrorCode {
  static const String rateLimited = 'RATE_LIMITED';
  static const String quotaExceeded = 'QUOTA_EXCEEDED';
  static const String emailNotVerified = 'EMAIL_NOT_VERIFIED';
  static const String invalidToken = 'INVALID_TOKEN';
  static const String invalidAuth = 'INVALID_AUTH';
  static const String emailMismatch = 'EMAIL_MISMATCH';
  static const String emailUnavailable = 'EMAIL_UNAVAILABLE';
  static const String userNotFound = 'USER_NOT_FOUND';
  static const String orgMembershipInactive = 'ORG_MEMBERSHIP_INACTIVE';
  static const String invalidEmailDomain = 'INVALID_EMAIL_DOMAIN';
  static const String invalidEmail = 'INVALID_EMAIL';
  static const String provisionRetryable = 'PROVISION_RETRYABLE';
  static const String provisionError = 'PROVISION_ERROR';
  static const String signingKeyUnresolved = 'SIGNING_KEY_UNRESOLVED';
  static const String dependencyRefused = 'DEPENDENCY_REFUSED';
  static const String dependencyUnavailable = 'DEPENDENCY_UNAVAILABLE';
  static const String missingFields = 'MISSING_FIELDS';
  static const String replayDetected = 'REPLAY_DETECTED';
}

/// Reasons this client has copy for.
abstract final class ProvisioningErrorReason {
  static const String rateLimitUser = 'rate_limit_user';
  static const String emailDomainNoMx = 'email_domain_no_mx';
  static const String auth0Unavailable = 'auth0_unavailable';
  static const String retryCleanupFailed = 'retry_cleanup_failed';
  static const String rateLimitStoreFailed = 'rate_limit_store_failed';
  static const String accountLookupFailed = 'account_lookup_failed';
  static const String organizationSetupFailed = 'organization_setup_failed';
  static const String keyServiceFailed = 'key_service_failed';
  static const String keyCleanupFailed = 'key_cleanup_failed';
  static const String keyCleanupFailedNoRequestId =
      'key_cleanup_failed_no_request_id';
  static const String receiverUnreachable = 'receiver_unreachable';
  static const String sendFailed = 'send_failed';
  static const String receiverMisconfigured = 'receiver_misconfigured';
  static const String receiverBindingMissing = 'receiver_binding_missing';
  static const String signingKeyUnresolved = 'signing_key_unresolved';
}

const int _secondsPerMinute = 60;

/// "in about N minutes", rounded up; "shortly" when the server gave no time.
String _waitPhrase(int? retryAfterSeconds) {
  if (retryAfterSeconds == null || retryAfterSeconds <= 0) return 'shortly';
  final minutes = (retryAfterSeconds / _secondsPerMinute).ceil();
  return minutes <= 1 ? 'in about a minute' : 'in about $minutes minutes';
}

const String _messageUnavailable =
    'Key provisioning is temporarily unavailable. Please contact support.';
const String _messageUnreachable =
    'We could not reach the provisioning service. Try again in a moment.';
const String _messageBadRequest =
    'Something went wrong with the request. Reload the page and try again.';

/// Copy for `DEPENDENCY_REFUSED`, which outranks the reason: the receiver's own
/// credential was refused, so no retry helps until an operator acts, whatever stage
/// it happened in. Null for any other code.
String? _messageForRefusal(String? code, String? reason) {
  if (code != ProvisioningErrorCode.dependencyRefused) return null;
  return reason == ProvisioningErrorReason.keyCleanupFailed
      ? 'Something went wrong while creating your key, and one may have been left behind that we could not remove. Contact support before trying again.'
      : _messageUnavailable;
}

/// Copy for a failure the server narrowed to one [reason]; null when unknown.
String? _messageForReason(String? reason, ProvisioningErrorDetails details) {
  switch (reason) {
    case ProvisioningErrorReason.rateLimitUser:
      return 'You have requested too many API keys. Try again ${_waitPhrase(details.retryAfterSeconds)}.';
    case ProvisioningErrorReason.emailDomainNoMx:
      return 'Your email address\'s domain cannot receive mail. Check the address for a typo.';
    case ProvisioningErrorReason.auth0Unavailable:
      return 'We could not reach the sign-in service. Try again in a moment.';
    case ProvisioningErrorReason.retryCleanupFailed:
      return 'We could not finish cleaning up an earlier attempt, so no key was created. Try again.';
    case ProvisioningErrorReason.rateLimitStoreFailed:
    case ProvisioningErrorReason.accountLookupFailed:
      return 'We could not look up your account. Try again in a moment.';
    case ProvisioningErrorReason.organizationSetupFailed:
      return 'We could not set up your organization, so no key was created. Try again.';
    case ProvisioningErrorReason.keyServiceFailed:
      return 'The key could not be created. If this keeps happening, contact support.';
    case ProvisioningErrorReason.keyCleanupFailed:
      return 'Something went wrong while creating your key. Try again to finish.';
    case ProvisioningErrorReason.keyCleanupFailedNoRequestId:
      return 'Something went wrong while creating your key, and one may have been left behind. Support has been told.';
    case ProvisioningErrorReason.receiverUnreachable:
    case ProvisioningErrorReason.sendFailed:
      return _messageUnreachable;
    case ProvisioningErrorReason.receiverMisconfigured:
    case ProvisioningErrorReason.receiverBindingMissing:
    case ProvisioningErrorReason.signingKeyUnresolved:
      return _messageUnavailable;
  }
  return null;
}

/// Copy for a failure known only by its [code]; null when unknown.
String? _messageForCode(String? code, ProvisioningErrorDetails details) {
  switch (code) {
    case ProvisioningErrorCode.rateLimited:
      return 'Too many requests from your network. Try again ${_waitPhrase(details.retryAfterSeconds)}.';
    case ProvisioningErrorCode.quotaExceeded:
      final limit = details.limit;
      return limit == null
          ? 'Your plan\'s API key limit is reached. Revoke a key or upgrade your plan.'
          : 'Your plan allows $limit API keys and all are in use. Revoke a key or upgrade your plan.';
    case ProvisioningErrorCode.emailNotVerified:
      return 'Verify your email address with the link we sent you, then try again.';
    case ProvisioningErrorCode.invalidToken:
    case ProvisioningErrorCode.invalidAuth:
      return 'Your session has expired. Sign in again.';
    case ProvisioningErrorCode.emailMismatch:
      return 'The email does not match your signed-in account. Sign out and sign in again.';
    case ProvisioningErrorCode.emailUnavailable:
      return 'Your account has no email address we can use. Sign in with an account that has one.';
    case ProvisioningErrorCode.userNotFound:
      return 'Your account setup is not finished. Sign out and sign in again.';
    case ProvisioningErrorCode.orgMembershipInactive:
      return 'Your membership of this organization is not active, so no key was created. Ask the organization\'s owner to restore it.';
    case ProvisioningErrorCode.invalidEmailDomain:
    case ProvisioningErrorCode.invalidEmail:
      return 'Your email address does not look valid. Check it and try again.';
    case ProvisioningErrorCode.provisionRetryable:
      return 'The key was not created and nothing was left behind. Try again.';
    case ProvisioningErrorCode.provisionError:
      return 'Something went wrong on our side and no key was created. Try again.';
    case ProvisioningErrorCode.signingKeyUnresolved:
    case ProvisioningErrorCode.dependencyRefused:
      return _messageUnavailable;
    case ProvisioningErrorCode.dependencyUnavailable:
      return 'A service we depend on did not answer, so no key was created. Try again in a moment.';
    case ProvisioningErrorCode.missingFields:
    case ProvisioningErrorCode.replayDetected:
      return _messageBadRequest;
  }
  return null;
}

/// The message to show for one error answer: a refused credential first, then by
/// [reason], else by [code], else the server's own [serverMessage], else [fallback].
String provisioningErrorMessage({
  required String fallback,
  String? code,
  String? reason,
  String? serverMessage,
  ProvisioningErrorDetails details = ProvisioningErrorDetails.none,
}) {
  return _messageForRefusal(code, reason) ??
      _messageForReason(reason, details) ??
      _messageForCode(code, details) ??
      serverMessage ??
      fallback;
}
