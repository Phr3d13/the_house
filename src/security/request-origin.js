/**
 * Validate a browser Origin against the Host header and expected transport.
 * Missing Origin is handled by the caller for non-browser/API clients.
 */
export function isSameHouseOrigin(origin, host, secureTransport = false) {
  if (typeof origin !== 'string' || typeof host !== 'string' || !host) return false;
  try {
    const parsed = new URL(origin);
    return parsed.host.toLowerCase() === host.toLowerCase() && parsed.protocol === (secureTransport ? 'https:' : 'http:');
  } catch {
    return false;
  }
}

/**
 * Non-browser clients may omit Origin. When a browser supplies it, require an
 * exact same-origin match before accepting credential exchange or mutations.
 */
export function isAllowedRequestOrigin(origin, host, secureTransport = false) {
  if (origin === undefined || origin === null || origin === '') return true;
  return isSameHouseOrigin(origin, host, secureTransport);
}
