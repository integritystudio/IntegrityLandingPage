import { errorResponse } from './errors';
import type { JsonValue } from './responses';

/**
 * A refusal described rather than answered. The shared helpers (`requireBearerToken`,
 * `safeParseJson`, `verifyJwt`, `verifyApiKey`, `zodValidationFailure`) return one, so each
 * Worker builds the response at its own edge: it can add its own error code and headers
 * from `reason` without parsing a body back out of a finished `Response`.
 */
export interface Failure<R extends string = string> {
  status: number;
  message: string;
  /** Why the helper refused, stable for a caller to branch on. Never sent to a client by itself. */
  reason: R;
  details?: JsonValue;
}

/** The JSON error response for a failure: `{ error: { message, code?, details? } }`. */
export function failureResponse(failure: Failure, init: ResponseInit = {}, code?: string): Response {
  return errorResponse(failure.status, failure.message, failure.details, init, code);
}
