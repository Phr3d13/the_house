/**
 * Validate a browser Origin against the Host header and expected transport.
 * Missing Origin is handled by the caller for non-browser/API clients.
 */
export function isSameHouseOrigin(origin, host, secureTransport = false) {
  if (typeof origin !== 'string' || typeof host !== 'string' || !host) return false;
  try {
    const parsed = new URL(origin);
    return parsed.host === host && parsed.protocol === (secureTransport ? 'https:' : 'http:');
  } catch {
    return false;
  }
}
