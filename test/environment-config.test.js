import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { loadHouseEnvironment, ensureHouseConfiguration, loadHouseConfiguration, resolveHouseDataDirectory } from '../src/config/environment.js';

test('loads House environment values without overriding explicit process values', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'house-config-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'server.env');
  await writeFile(file, 'HOUSE_OWNER_API_KEY=file-secret\nHOUSE_HOST=127.0.0.1\n');
  await chmod(file, 0o600);

  const env = { HOUSE_OWNER_API_KEY: 'explicit-secret' };
  const result = loadHouseEnvironment({ env, configPath: file });

  assert.equal(result.loaded, true);
  assert.equal(result.loadedVariables, 1);
  assert.equal(env.HOUSE_OWNER_API_KEY, 'explicit-secret');
  assert.equal(env.HOUSE_HOST, '127.0.0.1');
});

test('supports export syntax, quoted values, and comments', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'house-config-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'server.env');
  await writeFile(file, 'export HOUSE_HOST="127.0.0.1"\nHOUSE_LABEL=My House # comment\n');
  await chmod(file, 0o600);

  const env = {};
  loadHouseEnvironment({ env, configPath: file });
  assert.equal(env.HOUSE_HOST, '127.0.0.1');
  assert.equal(env.HOUSE_LABEL, 'My House');
});

test('missing optional config file is not fatal', () => {
  const result = loadHouseEnvironment({ env: {}, configPath: '/tmp/house-config-does-not-exist/server.env' });
  assert.equal(result.loaded, false);
  assert.equal(result.reason, 'not-found');
});

test('repairs permissive House environment file permissions before loading secrets', async t => {
  if (process.platform === 'win32') {
    t.skip('Windows uses inherited filesystem ACLs rather than POSIX mode bits');
    return;
  }
  const directory = await mkdtemp(join(tmpdir(), 'house-config-permissions-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'server.env');
  await writeFile(file, 'HOUSE_OWNER_API_KEY=private-secret\n');
  await chmod(file, 0o644);

  const env = {};
  const result = loadHouseEnvironment({ env, configPath: file });
  const fileStat = await (await import('node:fs/promises')).stat(file);
  assert.equal(result.loaded, true);
  assert.equal(env.HOUSE_OWNER_API_KEY, 'private-secret');
  assert.equal(fileStat.mode & 0o777, 0o600);
});

test('creates separate private server and settings files once and preserves them on later startup', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'house-first-run-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const configPath = join(directory, 'config', 'server.env');
  const firstEnv = {};
  const first = loadHouseConfiguration({ env: firstEnv, configPath });
  assert.equal(firstEnv.HOUSE_OWNER_API_KEY.length > 30, true);
  assert.equal(first.settings.conversation_turn_timeout_ms, 0);
  assert.equal(first.settings.time_zone, firstEnv.HOUSE_TIME_ZONE);
  assert.equal(first.settings.dreaming_stage_timeout_ms, 600000);
  const key = firstEnv.HOUSE_OWNER_API_KEY;
  const settingsBefore = await (await import('node:fs/promises')).readFile(first.settingsPath, 'utf8');
  assert.match(settingsBefore, /HOUSE_CONVERSATION_TURN_TIMEOUT_MS=0/);
  assert.match(settingsBefore, /HOUSE_INFERENCE_IDLE_TIMEOUT_MS=1800000/);
  assert.match(settingsBefore, /HOUSE_DREAMING_STAGE_TIMEOUT_MS=600000/);
  assert.match(settingsBefore, /HOUSE_INFERENCE_CONTEXT_LENGTH=65536/);
  assert.match(settingsBefore, /HOUSE_INFERENCE_FLASH_ATTENTION=true/);
  assert.match(settingsBefore, /HOUSE_INFERENCE_KV_CACHE_TYPE=q8_0/);
  assert.match(settingsBefore, /HOUSE_INFERENCE_NUM_PARALLEL=4/);
  assert.match(settingsBefore, /HOUSE_INFERENCE_MODELS=\n/);
  assert.doesNotMatch(settingsBefore, /HOUSE_OWNER_API_KEY/);
  assert.equal(first.settings.inference_context_length, 65536);
  assert.equal(first.settings.inference_flash_attention, true);
  assert.equal(first.settings.inference_kv_cache_type, 'q8_0');
  assert.equal(first.settings.inference_num_parallel_requests, 4);
  const secondEnv = {};
  const second = loadHouseConfiguration({ env: secondEnv, configPath });
  assert.equal(secondEnv.HOUSE_OWNER_API_KEY, key);
  assert.equal(await (await import('node:fs/promises')).readFile(second.settingsPath, 'utf8'), settingsBefore);
  if (process.platform !== 'win32') {
    const fs = await import('node:fs/promises');
    assert.equal((await fs.stat(dirname(configPath))).mode & 0o777, 0o700);
    assert.equal((await fs.stat(configPath)).mode & 0o777, 0o600);
    assert.equal((await fs.stat(second.settingsPath)).mode & 0o777, 0o600);
  }
});

test('persists and validates the resident calendar time zone', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'house-time-zone-settings-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const configPath = join(directory, 'server.env');
  const configuration = loadHouseConfiguration({ env: {}, configPath });
  const updated = configuration.settingsStore.update({ time_zone: 'America/New_York' });
  assert.equal(updated.time_zone, 'America/New_York');
  assert.equal(loadHouseConfiguration({ env: {}, configPath }).settings.time_zone, 'America/New_York');
  assert.throws(() => configuration.settingsStore.update({ time_zone: 'Not/A_Real_Zone' }), /HOUSE_TIME_ZONE/);
  assert.throws(() => configuration.settingsStore.update({ time_zone: 'x'.repeat(101) }), /HOUSE_TIME_ZONE/);
});

test('persists allowlisted operational settings without touching the owner key', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'house-settings-persist-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const configPath = join(directory, 'server.env');
  const env = {};
  const configuration = loadHouseConfiguration({ env, configPath });
  const key = env.HOUSE_OWNER_API_KEY;
  const updated = configuration.settingsStore.update({
    conversation_turn_timeout_ms: 7200000,
    inference_idle_timeout_ms: 3600000,
    dreaming_stage_timeout_ms: 900000,
    max_concurrent_inference: 2,
    inference_context_length: 65536,
    inference_flash_attention: true,
    inference_kv_cache_type: 'q8_0',
    inference_num_parallel_requests: 4,
    inference_model_store_directory: '/mnt/ext4_1/ollama',
  });
  assert.equal(updated.conversation_turn_timeout_ms, 7200000);
  assert.equal(updated.inference_idle_timeout_ms, 3600000);
  assert.equal(updated.dreaming_stage_timeout_ms, 900000);
  assert.equal(updated.max_concurrent_inference, 2);
  assert.equal(updated.inference_context_length, 65536);
  assert.equal(updated.inference_flash_attention, true);
  assert.equal(updated.inference_kv_cache_type, 'q8_0');
  assert.equal(updated.inference_num_parallel_requests, 4);
  assert.equal(updated.inference_model_store_directory, '/mnt/ext4_1/ollama');
  assert.equal(env.HOUSE_INFERENCE_MODELS, '/mnt/ext4_1/ollama');
  assert.equal(env.HOUSE_INFERENCE_CONTEXT_LENGTH, '65536');
  assert.equal(env.HOUSE_INFERENCE_FLASH_ATTENTION, 'true');
  assert.equal(env.HOUSE_INFERENCE_KV_CACHE_TYPE, 'q8_0');
  assert.equal(env.HOUSE_INFERENCE_NUM_PARALLEL, '4');
  assert.equal(env.HOUSE_DREAMING_STAGE_TIMEOUT_MS, '900000');
  assert.equal(env.HOUSE_OWNER_API_KEY, key);
  const reloaded = loadHouseConfiguration({ env: {}, configPath }).settings;
  assert.equal(reloaded.conversation_turn_timeout_ms, 7200000);
  assert.equal(reloaded.dreaming_stage_timeout_ms, 900000);
  assert.equal(reloaded.inference_context_length, 65536);
  assert.equal(reloaded.inference_flash_attention, true);
  assert.equal(reloaded.inference_kv_cache_type, 'q8_0');
  assert.equal(reloaded.inference_num_parallel_requests, 4);
  assert.equal(reloaded.inference_model_store_directory, '/mnt/ext4_1/ollama');
  assert.throws(() => configuration.settingsStore.update({ inference_model_store_directory: 'x'.repeat(4097) }), /HOUSE_INFERENCE_MODELS/);
  assert.throws(() => configuration.settingsStore.update({ inference_model_store_directory: '/models' + String.fromCharCode(10) + 'corrupt' }), /HOUSE_INFERENCE_MODELS/);
  assert.throws(() => configuration.settingsStore.update({ inference_model_store_directory: '/models' + String.fromCharCode(0) + 'bad' }), /HOUSE_INFERENCE_MODELS/);
  configuration.settingsStore.update({ inference_model_store_directory: '/mnt/My Models/#archive' });
  assert.equal(loadHouseConfiguration({ env: {}, configPath }).settings.inference_model_store_directory, '/mnt/My Models/#archive');
  assert.throws(() => configuration.settingsStore.update({ dreaming_stage_timeout_ms: 1800001 }), /HOUSE_DREAMING_STAGE_TIMEOUT_MS/);
  assert.throws(() => configuration.settingsStore.update({ inference_context_length: 1024 }), /HOUSE_INFERENCE_CONTEXT_LENGTH/);
  assert.throws(() => configuration.settingsStore.update({ inference_kv_cache_type: 'q2_k' }), /HOUSE_INFERENCE_KV_CACHE_TYPE/);
  const unlimited = configuration.settingsStore.update({ conversation_turn_timeout_ms: 0 });
  assert.equal(unlimited.conversation_turn_timeout_ms, 0);
  assert.equal(loadHouseConfiguration({ env: {}, configPath }).settings.conversation_turn_timeout_ms, 0);
});


test('persists terminal HUD configuration as non-secret server settings', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'house-terminal-hud-settings-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const configPath = join(directory, 'server.env');
  const env = {};
  const configuration = loadHouseConfiguration({ env, configPath });

  assert.equal(configuration.settings.terminal_hud_enabled, false);
  assert.equal(configuration.settings.terminal_hud_layout, 'stacked');
  assert.equal(configuration.settings.terminal_hud_server_pane_percent, 60);
  assert.equal(configuration.settings.terminal_hud_refresh_ms, 1000);
  assert.equal(configuration.settings.terminal_hud_scrollback_lines, 300);

  const updated = configuration.settingsStore.update({
    terminal_hud_enabled: true,
    terminal_hud_layout: 'side_by_side',
    terminal_hud_server_pane_percent: 45,
    terminal_hud_refresh_ms: 500,
    terminal_hud_scrollback_lines: 1200,
    terminal_hud_theme: 'mono',
    terminal_hud_log_level: 'warn',
    terminal_hud_timestamp_format: 'iso',
    terminal_hud_show_cpu: false,
    terminal_hud_show_gpu_temperature: false,
  });
  assert.equal(updated.terminal_hud_enabled, true);
  assert.equal(updated.terminal_hud_layout, 'side_by_side');
  assert.equal(updated.terminal_hud_server_pane_percent, 45);
  assert.equal(updated.terminal_hud_refresh_ms, 500);
  assert.equal(updated.terminal_hud_scrollback_lines, 1200);
  assert.equal(updated.terminal_hud_theme, 'mono');
  assert.equal(updated.terminal_hud_log_level, 'warn');
  assert.equal(updated.terminal_hud_timestamp_format, 'iso');
  assert.equal(updated.terminal_hud_show_cpu, false);
  assert.equal(updated.terminal_hud_show_gpu_temperature, false);
  assert.equal(env.HOUSE_TERMINAL_HUD_ENABLED, 'true');
  assert.equal(env.HOUSE_TERMINAL_HUD_LAYOUT, 'side_by_side');

  const reloaded = loadHouseConfiguration({ env: {}, configPath }).settings;
  assert.equal(reloaded.terminal_hud_enabled, true);
  assert.equal(reloaded.terminal_hud_layout, 'side_by_side');
  assert.equal(reloaded.terminal_hud_server_pane_percent, 45);
  assert.equal(reloaded.terminal_hud_refresh_ms, 500);
  assert.equal(reloaded.terminal_hud_scrollback_lines, 1200);
  assert.equal(reloaded.terminal_hud_theme, 'mono');
  assert.equal(reloaded.terminal_hud_log_level, 'warn');
  assert.equal(reloaded.terminal_hud_timestamp_format, 'iso');
  assert.equal(reloaded.terminal_hud_show_cpu, false);
  assert.equal(reloaded.terminal_hud_show_gpu_temperature, false);

  assert.throws(() => configuration.settingsStore.update({ terminal_hud_layout: 'diagonal' }), /HOUSE_TERMINAL_HUD_LAYOUT/);
  assert.throws(() => configuration.settingsStore.update({ terminal_hud_server_pane_percent: 90 }), /HOUSE_TERMINAL_HUD_SERVER_PANE_PERCENT/);
  assert.throws(() => configuration.settingsStore.update({ terminal_hud_refresh_ms: 50 }), /HOUSE_TERMINAL_HUD_REFRESH_MS/);
  assert.throws(() => configuration.settingsStore.update({ terminal_hud_scrollback_lines: 10 }), /HOUSE_TERMINAL_HUD_SCROLLBACK_LINES/);
  assert.throws(() => configuration.settingsStore.update({ terminal_hud_show_cpu: 'yes' }), /HOUSE_TERMINAL_HUD_SHOW_CPU/);
});


test('persists House listener address, port, and TLS settings as startup configuration', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'house-listener-settings-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const configPath = join(directory, 'server.env');
  const configuration = loadHouseConfiguration({ env: {}, configPath });

  assert.equal(configuration.settings.server_bind_address, '127.0.0.1');
  assert.equal(configuration.settings.server_port, 8000);
  assert.equal(configuration.settings.server_https_enabled, false);
  assert.equal(configuration.settings.server_secure_cookies, false);
  assert.equal(configuration.settings.server_tls_key_file, '');
  assert.equal(configuration.settings.server_tls_cert_file, '');

  const updated = configuration.settingsStore.update({
    server_bind_address: '0.0.0.0',
    server_port: 8443,
    server_https_enabled: true,
    server_secure_cookies: true,
    server_tls_key_file: '/home/test/My TLS/server key.pem',
    server_tls_cert_file: '/home/test/My TLS/server cert.pem',
  });
  assert.equal(updated.server_bind_address, '0.0.0.0');
  assert.equal(updated.server_port, 8443);
  assert.equal(updated.server_https_enabled, true);
  assert.equal(updated.server_secure_cookies, true);
  assert.equal(configuration.settingsStore.settingsPath.endsWith('settings.env'), true);

  const reloaded = loadHouseConfiguration({ env: {}, configPath }).settings;
  assert.equal(reloaded.server_bind_address, '0.0.0.0');
  assert.equal(reloaded.server_port, 8443);
  assert.equal(reloaded.server_https_enabled, true);
  assert.equal(reloaded.server_secure_cookies, true);
  assert.equal(reloaded.server_tls_key_file, '/home/test/My TLS/server key.pem');
  assert.equal(reloaded.server_tls_cert_file, '/home/test/My TLS/server cert.pem');

  assert.throws(() => configuration.settingsStore.update({ server_port: 70000 }), /HOUSE_PORT/);
  assert.throws(() => configuration.settingsStore.update({ server_bind_address: 'bad host' }), /HOUSE_HOST/);
  assert.throws(() => configuration.settingsStore.update({ server_https_enabled: false }), /non-loopback House listener requires HTTPS/);
  assert.throws(() => configuration.settingsStore.update({
    server_https_enabled: true,
    server_tls_key_file: '',
  }), /HTTPS requires both/);
});


test('migrates legacy environment-provided House TLS paths into persistent settings', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'house-legacy-tls-migration-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const configPath = join(directory, 'server.env');
  const env = {
    HOUSE_HOST: '0.0.0.0',
    HOUSE_PORT: '8443',
    HOUSE_TLS_KEY_FILE: '/home/test/My TLS/server key.pem',
    HOUSE_TLS_CERT_FILE: '/home/test/My TLS/server cert.pem',
    HOUSE_TLS_ENABLED: '1',
    HOUSE_COOKIE_SECURE: 'yes',
  };

  const migrated = loadHouseConfiguration({ env, configPath });
  assert.equal(migrated.settings.server_https_enabled, true);
  assert.equal(migrated.settings.server_bind_address, '0.0.0.0');
  assert.equal(migrated.settings.server_port, 8443);
  assert.equal(migrated.settings.server_secure_cookies, true);
  assert.equal(migrated.settings.server_tls_key_file, env.HOUSE_TLS_KEY_FILE);
  assert.equal(migrated.settings.server_tls_cert_file, env.HOUSE_TLS_CERT_FILE);
  assert.equal(env.HOUSE_TLS_ENABLED, 'true');
  assert.equal(env.HOUSE_COOKIE_SECURE, 'true');

  const fs = await import('node:fs/promises');
  const persisted = await fs.readFile(migrated.settingsPath, 'utf8');
  assert.match(persisted, /HOUSE_TLS_ENABLED=true/);
  assert.match(persisted, /HOUSE_COOKIE_SECURE=true/);
  assert.ok(persisted.includes('HOUSE_TLS_KEY_FILE="/home/test/My TLS/server key.pem"'));

  const restarted = loadHouseConfiguration({ env: {}, configPath });
  assert.equal(restarted.settings.server_https_enabled, true);
  assert.equal(restarted.settings.server_bind_address, '0.0.0.0');
  assert.equal(restarted.settings.server_port, 8443);
  assert.equal(restarted.settings.server_secure_cookies, true);
  assert.equal(restarted.settings.server_tls_key_file, '/home/test/My TLS/server key.pem');
  assert.equal(restarted.settings.server_tls_cert_file, '/home/test/My TLS/server cert.pem');
});


test('persists OllamaDB API credentials in private server.env, separate from operational settings', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'house-ollamadb-secret-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const configPath = join(directory, 'server.env');
  const env = {};
  const configuration = loadHouseConfiguration({ env, configPath });
  const ownerKey = env.HOUSE_OWNER_API_KEY;
  const apiKey = 'ollamadb-test-credential-123';

  const saved = configuration.secretStore.update({ ollamadb_api_key: apiKey });
  assert.equal(saved.ollamadb_api_key_configured, true);
  assert.equal(configuration.secretStore.getOllamaDbApiKey(), apiKey);
  assert.equal(env.HOUSE_OLLAMADB_API_KEY, apiKey);

  const serverSecrets = await (await import('node:fs/promises')).readFile(configPath, 'utf8');
  const operationalSettings = await (await import('node:fs/promises')).readFile(configuration.settingsPath, 'utf8');
  assert.match(serverSecrets, /HOUSE_OWNER_API_KEY=/);
  assert.match(serverSecrets, /HOUSE_OLLAMADB_API_KEY="ollamadb-test-credential-123"/);
  assert.doesNotMatch(operationalSettings, /HOUSE_OLLAMADB_API_KEY|ollamadb-test-credential-123/);
  assert.equal(serverSecrets.includes(ownerKey), true);

  const reloaded = loadHouseConfiguration({ env: {}, configPath });
  assert.equal(reloaded.secretStore.getStatus().ollamadb_api_key_configured, true);
  assert.equal(reloaded.secretStore.getOllamaDbApiKey(), apiKey);
  assert.equal(reloaded.settings.ollamadb_api_key, undefined);
  assert.throws(() => reloaded.secretStore.update({ ollamadb_api_key: 'x'.repeat(513) }), /512 characters/);
  assert.throws(() => reloaded.secretStore.update({ ollamadb_api_key: 'bad' + String.fromCharCode(10) + 'key' }), /control characters/);
  if (process.platform !== 'win32') {
    const fs = await import('node:fs/promises');
    assert.equal((await fs.stat(configPath)).mode & 0o777, 0o600);
  }

  const cleared = reloaded.secretStore.update({ ollamadb_api_key: '' });
  assert.equal(cleared.ollamadb_api_key_configured, false);
  assert.equal(reloaded.secretStore.getOllamaDbApiKey(), '');
  const clearedServerSecrets = await (await import('node:fs/promises')).readFile(configPath, 'utf8');
  assert.doesNotMatch(clearedServerSecrets, /HOUSE_OLLAMADB_API_KEY=/);
  assert.match(clearedServerSecrets, /HOUSE_OWNER_API_KEY=/);
  assert.equal(reloaded.settingsStore.get().inference_context_length, 65_536);
});


test('defaults persistent House data to the private config directory outside the source checkout', () => {
  assert.equal(
    resolveHouseDataDirectory({ env: {}, homeDirectory: '/home/house-user' }),
    join('/home/house-user', '.config', 'the-house', 'data'),
  );
});

test('honors DATA_DIR as an explicit environment override', () => {
  assert.equal(
    resolveHouseDataDirectory({
      env: { DATA_DIR: '/srv/house-data' },
      homeDirectory: '/home/house-user',
    }),
    '/srv/house-data',
  );
});

test('an explicit server data directory takes precedence over DATA_DIR', () => {
  assert.equal(
    resolveHouseDataDirectory({
      dataDir: '/mnt/house-data',
      env: { DATA_DIR: '/srv/house-data' },
      homeDirectory: '/home/house-user',
    }),
    '/mnt/house-data',
  );
});
