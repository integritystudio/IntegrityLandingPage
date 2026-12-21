/** `ctx.waitUntil`: keeps a promise's work alive after the response has been sent. */
export type WaitUntil = (promise: Promise<unknown>) => void;

/**
 * Finish `work` after the response when the caller has an execution context, else before it
 * (tests, and callers with no context). For work the response does not depend on, such as an
 * audit row or a counter write, whose own failures `work` already handles.
 */
export async function afterResponse(work: Promise<unknown>, waitUntil: WaitUntil | undefined): Promise<void> {
  if (waitUntil) waitUntil(work);
  else await work;
}
