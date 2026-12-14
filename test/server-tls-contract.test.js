import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const server = await readFile(new URL('../src/server.js', import.meta.url), 'utf8');
const environment = await readFile(new URL('../src/config/environment.js', import.meta.url), 'utf8');

test('House supports native HTTPS when explicitly enabled with both TLS file paths', () => {
  assert.ok(server.includes("import { createServer as createHttpsServer } from 'node:https';"));
  assert.ok(server.includes('HOUSE_TLS_KEY_FILE'));
  assert.ok(server.includes('HOUSE_TLS_CERT_FILE'));
  assert.ok(server.includes("this.tlsEnabled = options.tlsEnabled ?? (process.env.HOUSE_TLS_ENABLED === 'true');"));
  assert.ok(server.includes('if (this.tlsEnabled && (!this.tlsKeyFile || !this.tlsCertFile))'));
  assert.ok(server.includes('!isLoopbackBindHost(this.host) && !this.tlsEnabled && !this.allowInsecureRemote'));
  assert.ok(server.includes('createHttpsServer({ key, cert }, requestHandler)'));
});

test('House reads listener host and port from persisted startup configuration', () => {
  assert.ok(server.includes("process.env.HOUSE_HOST || '127.0.0.1'"));
  assert.ok(server.includes('this.port = options.port ?? Number(process.env.HOUSE_PORT || 8000)'));
  assert.ok(server.includes("this.tlsEnabled = options.tlsEnabled ?? (process.env.HOUSE_TLS_ENABLED === 'true')"));
  // Persisted operational settings populate process.env before HouseServer's
  // singleton or any constructed server reads its startup configuration.
  assert.ok(server.includes('const houseConfiguration = loadHouseConfiguration();'));
  assert.ok(environment.includes('HOUSE_TLS_ENABLED: settings.server_https_enabled'));
  assert.ok(server.includes('createServer(requestHandler)'));
});
