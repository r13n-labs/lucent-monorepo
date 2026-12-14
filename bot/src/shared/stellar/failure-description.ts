/**
 * Describes a failure for stderr or a log line without leaking the endpoint it came from.
 *
 * RPC URLs carry API keys in their path or userinfo, and Node, undici and the HTTP client attach the
 * URL to errors (`input`, `cause`, `config`, `request`) and to some messages. This reads only the
 * error name, a short upper-case error code and an HTTP status, so nothing request-shaped can pass.
 */
function code(error: unknown): unknown {
  return typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
}

function cause(error: unknown): unknown {
  return typeof error === "object" && error !== null && "cause" in error ? error.cause : undefined;
}

function httpStatus(error: unknown): unknown {
  if (typeof error !== "object" || error === null || !("response" in error)) return undefined;
  const response = error.response;
  return typeof response === "object" && response !== null && "status" in response
    ? response.status
    : undefined;
}

function errorCode(error: unknown, depth = 0): string | null {
  const value = code(error);
  if (typeof value === "string" && /^[A-Za-z0-9_]{1,64}$/.test(value)) return value;
  return depth < 4 && cause(error) !== undefined ? errorCode(cause(error), depth + 1) : null;
}

/** Only the error name, an error code and an HTTP status: never a message, stack or property bag. */
export function describeFailure(error: unknown): string {
  const name =
    error instanceof Error && /^[A-Za-z0-9_]{1,64}$/.test(error.name) ? error.name : "Error";
  const parts = [`name=${name}`];
  const found = errorCode(error);
  if (found) parts.push(`code=${found}`);
  const status = httpStatus(error);
  if (typeof status === "number" && Number.isInteger(status)) parts.push(`httpStatus=${status}`);
  return parts.join(" ");
}
