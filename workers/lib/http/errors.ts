import { json, type JsonValue, type JsonObject } from './responses';

/**
 * The JSON error body every helper here sends: `{ error: { message, code?, details? } }`.
 *
 * `code` is optional and placed beside `message`. A Worker that passes none sends exactly
 * the body it sent before the parameter existed; one that passes a code gives its caller a
 * stable value to branch on instead of the message text.
 */
export function errorResponse(
  status: number,
  message: string,
  details?: JsonValue,
  init: ResponseInit = {},
  code?: string,
): Response {
  const body: JsonObject = {
    error: {
      message,
      ...(code !== undefined ? { code } : {}),
      ...(details !== undefined ? { details } : {}),
    },
  };
  return json(body, { ...init, status });
}

export function badRequest(message = 'Bad Request', details?: JsonValue, code?: string): Response {
  return errorResponse(400, message, details, {}, code);
}

export function unauthorized(message = 'Unauthorized', details?: JsonValue, code?: string): Response {
  return errorResponse(401, message, details, {}, code);
}

export function forbidden(message = 'Forbidden', details?: JsonValue, code?: string): Response {
  return errorResponse(403, message, details, {}, code);
}

export function notFound(message = 'Not Found', details?: JsonValue, code?: string): Response {
  return errorResponse(404, message, details, {}, code);
}

export function methodNotAllowed(allowedMethods: string[], message = 'Method Not Allowed'): Response {
  return errorResponse(405, message, { allowedMethods }, {
    headers: { allow: allowedMethods.join(', ') },
  });
}

export function conflict(message = 'Conflict', details?: JsonValue, code?: string): Response {
  return errorResponse(409, message, details, {}, code);
}

export function unprocessableEntity(message = 'Unprocessable Entity', details?: JsonValue, code?: string): Response {
  return errorResponse(422, message, details, {}, code);
}

export function tooManyRequests(message = 'Too Many Requests', details?: JsonValue, code?: string): Response {
  return errorResponse(429, message, details, {}, code);
}

export function serverError(message = 'Internal Server Error', details?: JsonValue, code?: string): Response {
  return errorResponse(500, message, details, {}, code);
}

export function serviceUnavailable(message = 'Service Unavailable', details?: JsonValue, code?: string): Response {
  return errorResponse(503, message, details, {}, code);
}

export function withErrorHandling(
  handler: (request: Request) => Promise<Response> | Response,
  onError?: (error: unknown) => Response,
) {
  return async (request: Request): Promise<Response> => {
    try {
      return await Promise.resolve(handler(request));
    } catch (error) {
      if (onError) return onError(error);
      console.error('Unhandled request error', error);
      return serverError();
    }
  };
}
