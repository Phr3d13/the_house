/**
 * Test helper: authenticated HouseServer instances and HTTP requests.
 *
 * The static credential is test-only. Production servers never receive a
 * default owner key, and every integration request still crosses the normal
 * authentication boundary.
 */

import { HouseServer as CoreHouseServer } from '../../src/server.js';

export const TEST_OWNER_API_KEY = 'house-test-owner-key-not-for-production-000000000000';

export class HouseServer extends CoreHouseServer {
  constructor(options = {}) {
    super({
      ...options,
      ownerApiKey: options.ownerApiKey ?? TEST_OWNER_API_KEY,
    });
  }
}

export async function houseFetch(input, init = {}) {
  const headers = new Headers(init.headers || {});
  headers.set('X-API-Key', TEST_OWNER_API_KEY);
  return globalThis.fetch(input, { ...init, headers });
}
