import { randomUUID } from 'node:crypto';
import { HouseServer as CoreHouseServer } from '../../src/server.js';

export const TEST_OWNER_API_KEY = 'house-test-owner-key-not-for-production-000000000000';

/**
 * A deterministic in-process adapter for ordinary HTTP/server tests.
 * It never spawns Letta, opens network connections, or touches a real runtime.
 */
export function createMockRuntimeAdapter(options = {}) {
  const runtime = {
    contractVersion: 1,
    runtimeId: `test-runtime-${randomUUID()}`,
    isInitialized: false,
    activeSessions: new Map(),

    async initialize() {
      this.isInitialized = true;
    },

    async createResident(resident) {
      const mapping = {
        agentId: `test-agent-${resident.id}`,
        conversationId: `test-conversation-${resident.id}`,
        runtimeId: this.runtimeId,
      };
      this.activeSessions.set(resident.id, mapping);
      return mapping;
    },

    async resumeResident(residentId, agentId) {
      const mapping = {
        agentId,
        conversationId: `test-conversation-${residentId}`,
        runtimeId: this.runtimeId,
      };
      this.activeSessions.set(residentId, mapping);
      return mapping;
    },

    async generateResponse(residentId, message, role, requestOptions = {}) {
      if (options.generateResponse) {
        return options.generateResponse({ residentId, message, role, requestOptions, runtime: this });
      }
      return {
        type: 'assistant',
        content: `Test runtime response: ${message}`,
        residentId,
        conversationId: this.activeSessions.get(residentId)?.conversationId,
        runtimeMessageIds: [],
      };
    },

    async deleteResident(residentId) {
      this.activeSessions.delete(residentId);
    },

    async cancelResidentTurn() {
      return { cancelled: false, reason: 'No cancellable SDK session in the mock runtime' };
    },

    async stop() {
      this.activeSessions.clear();
      this.isInitialized = false;
    },
  };
  return runtime;
}

export class HouseServer extends CoreHouseServer {
  constructor(options = {}) {
    const runtimeFactory = options.runtimeFactory || (() => createMockRuntimeAdapter());
    // Server tests must not inherit the developer's production bind/TLS
    // settings. In particular, a .env configured for 0.0.0.0 + HTTPS must
    // not silently turn tests that call http://127.0.0.1 into HTTPS tests.
    // Callers can still opt into an explicit host, TLS, or secure cookies.
    super({
      ...options,
      host: options.host ?? '127.0.0.1',
      tlsEnabled: options.tlsEnabled ?? false,
      allowInsecureRemote: options.allowInsecureRemote ?? false,
      secureCookies: options.secureCookies ?? false,
      // Unit/integration tests must not make outbound OllamaDB requests merely
      // because the developer has configured a real API key in server.env.
      ollamaDbCatalogAutoRefresh: options.ollamaDbCatalogAutoRefresh ?? false,
      runtimeFactory,
      ownerApiKey: options.ownerApiKey ?? TEST_OWNER_API_KEY,
    });
  }
}

export async function houseFetch(input, init = {}) {
  const headers = new Headers(init.headers || {});
  headers.set('X-API-Key', TEST_OWNER_API_KEY);
  return globalThis.fetch(input, { ...init, headers });
}
