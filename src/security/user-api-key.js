import { createHash, randomBytes } from 'node:crypto';

/**
 * Human user API keys are independent of the owner key. Keys contain 256 bits
 * of randomness, are shown only at creation, and are stored only as SHA-256
 * verifiers in the private House database.
 */
export function createUserApiKey() {
  const secret = randomBytes(32).toString('base64url');
  const key = `house_user_${secret}`;
  return {
    key,
    key_hash: hashUserApiKey(key),
    key_prefix: key.slice(0, 18),
  };
}

export function hashUserApiKey(key) {
  if (typeof key !== 'string' || !key.startsWith('house_user_')) return null;
  return createHash('sha256').update(key, 'utf8').digest('hex');
}
