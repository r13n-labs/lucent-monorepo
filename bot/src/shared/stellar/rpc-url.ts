import { createHash } from "node:crypto";

export function validateRpcUrl(value: string, field: string, requireHttps = false): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    // The URL constructor's TypeError carries the rejected string in `input`, and the string is
    // an RPC URL that can hold an API key: report the field only.
    throw new Error(`${field} must be a valid URL`);
  }
  if (url.username || url.password)
    throw new Error(`${field} must not contain embedded credentials`);
  if (requireHttps && url.protocol !== "https:")
    throw new Error(`${field} must use HTTPS outside local development`);
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw new Error(`${field} must use HTTP or HTTPS`);
  if (url.search || url.hash)
    throw new Error(`${field} must not contain query parameters or fragments`);
  return url;
}

export function validateRpcEndpoints(
  values: readonly string[],
  field: string,
  requireHttps = false,
): URL[] {
  const urls = values.map((value) => validateRpcUrl(value, field, requireHttps));
  if (new Set(urls.map((url) => url.toString())).size !== urls.length)
    throw new Error(`${field} must contain unique endpoints`);
  return urls;
}

/**
 * The only form in which a configured endpoint may appear on a metric label, in help text, in a
 * status response or in a log line.
 *
 * RPC URLs carry the provider API key in the path and sometimes in userinfo or the query, so the
 * label is the host (and port) plus the first 12 hex digits of the SHA-256 of the full URL: two
 * endpoints on one host stay distinguishable, and neither the key nor any other part of the URL can
 * be read back from it (48 bits of a hash of a high-entropy key). The value is deliberately not a
 * URL: it has no scheme, so it never parses as one and a scraper or log processor cannot mistake it
 * for something it may dereference. It is stable across restarts, so series keep their identity.
 */
export function endpointLabel(value: string): string {
  const fingerprint = createHash("sha256").update(value).digest("hex").slice(0, 12);
  let host = "unparsable";
  try {
    host = new URL(value).host || host;
  } catch {
    // Never echo an unparsable value: it may be a URL with a key in it.
  }
  return `fp=${fingerprint} host=${host}`;
}
