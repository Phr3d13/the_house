import { createHash, timingSafeEqual } from 'node:crypto';

/**
 * Validate the House owner API credential.
 *
 * The configured secret is never returned or logged. Hashing both values
 * before comparison gives timingSafeEqual fixed-length inputs.
 */
export function verifyOwnerApiKey(configuredKey, suppliedKey) {
  if (typeof configuredKey !== 'string' || configuredKey.length < 32) return false;
  if (typeof suppliedKey !== 'string' || suppliedKey.length === 0) return false;

  const expected = createHash('sha256').update(configuredKey, 'utf8').digest();
  const actual = createHash('sha256').update(suppliedKey, 'utf8').digest();
  return timingSafeEqual(expected, actual);
}

export function ownerApiAuthentication(configuredKey, suppliedKey) {
  if (typeof configuredKey !== 'string' || configuredKey.length < 32) {
    return { authenticated: false, statusCode: 503, error: 'House owner authentication is not configured' };
  }
  if (!verifyOwnerApiKey(configuredKey, suppliedKey)) {
    return { authenticated: false, statusCode: 401, error: 'Authentication required' };
  }
  return { authenticated: true, principal: 'owner' };
}
