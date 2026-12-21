import type { ZodType, ZodError } from 'zod';
import { isJsonRequest, safeParseJson } from '../http/request';
import { HTTP_STATUS } from '../http/status';
import type { Failure } from '../http/failure';

export type ValidResult<T> =
  | { ok: true; data: T }
  | { ok: false; failure: Failure<'content_type' | 'body_not_json' | 'validation_failed'> };

function formatZodPath(path: PropertyKey[]): string {
  if (path.length === 0) return 'root';
  const parts: string[] = [];
  for (const part of path) {
    if (typeof part === 'number') {
      parts.push(`[${part}]`);
    } else if (parts.length === 0) {
      parts.push(String(part));
    } else {
      parts.push(`.${String(part)}`);
    }
  }
  return parts.join('');
}

/** A schema's refusal as a 422 failure, each issue with a readable path. */
export function zodValidationFailure(error: ZodError): Failure<'validation_failed'> {
  return {
    status: HTTP_STATUS.UNPROCESSABLE_ENTITY,
    message: 'Validation failed',
    reason: 'validation_failed',
    details: {
      issues: error.issues.map((issue) => ({
        path: formatZodPath(issue.path),
        message: issue.message,
      })),
    },
  };
}

export async function requireValidJson<T>(
  request: Request,
  schema: ZodType<T>,
): Promise<ValidResult<T>> {
  if (!isJsonRequest(request)) {
    return { ok: false, failure: { status: HTTP_STATUS.BAD_REQUEST, message: 'Expected content-type: application/json', reason: 'content_type' } };
  }

  const raw = await safeParseJson(request);
  if (!raw.ok) return raw;

  const result = schema.safeParse(raw.data);
  if (!result.success) {
    return { ok: false, failure: zodValidationFailure(result.error) };
  }
  return { ok: true, data: result.data };
}
