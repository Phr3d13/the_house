import test from 'node:test';
import assert from 'node:assert/strict';
import { HouseAPI } from '../src/api/v1.js';

test('House Settings saves the resident calendar time zone used by the House clock', () => {
  const values = { time_zone: 'UTC' };
  const operationalSettings = {
    get: () => ({ ...values }),
    update: updates => Object.assign(values, updates),
  };
  const storage = {
    getHouseSettings: () => ({ default_model: 'ollama/qwen3:0.6b', owner_display_name: 'Owner' }),
    updateHouseSettings: updates => updates,
  };
  const api = new HouseAPI(storage, { operationalSettings });

  const updated = api.updateHouseSettings({ time_zone: 'America/New_York' });
  assert.equal(updated.success, true);
  assert.equal(updated.restart_required, false);
  assert.equal(updated.data.time_zone, 'America/New_York');
  assert.equal(api.getHouseSettings().data.time_zone, 'America/New_York');
  assert.equal(api.getHouseTemporalContext(new Date('2026-12-20T21:00:00.000Z')).local_date, '2026-12-20');
  assert.equal(api.getHouseTemporalContext(new Date('2026-12-20T21:00:00.000Z')).time_zone, 'America/New_York');

  assert.equal(api.updateHouseSettings({ time_zone: 'Not/A_Real_Zone' }).success, false);
  assert.equal(api.updateHouseSettings({ time_zone: '' }).success, false);
});

test('House Settings exposes and persists managed inference tuning with restart-only semantics', () => {
  const values = {
    conversation_turn_timeout_ms: 0,
    inference_idle_timeout_ms: 1_800_000,
    max_concurrent_inference: 1,
    inference_context_length: 65_536,
    inference_flash_attention: true,
    inference_kv_cache_type: 'q8_0',
    inference_num_parallel_requests: 4,
    inference_model_store_directory: '/mnt/ext4_1/ollama',
  };
  const operationalSettings = {
    get: () => ({ ...values }),
    update: updates => Object.assign(values, updates),
  };
  const preferences = { default_model: 'ollama/qwen3:0.6b', owner_display_name: 'Owner' };
  const storage = {
    getHouseSettings: () => ({ ...preferences }),
    updateHouseSettings: updates => Object.assign(preferences, updates),
  };
  const api = new HouseAPI(storage, { operationalSettings });
  const notifications = [];
  api.onOperationalSettingsUpdated = (current, updates) => notifications.push({ current, updates });

  const initial = api.getHouseSettings();
  assert.equal(initial.success, true);
  assert.equal(initial.data.inference_context_length, 65_536);
  assert.equal(initial.data.inference_flash_attention, true);
  assert.equal(initial.data.inference_kv_cache_type, 'q8_0');
  assert.equal(initial.data.inference_num_parallel_requests, 4);
  assert.equal(initial.data.inference_model_store_directory, '/mnt/ext4_1/ollama');

  const updated = api.updateHouseSettings({
    inference_context_length: 32_768,
    inference_flash_attention: false,
    inference_kv_cache_type: 'f16',
    inference_num_parallel_requests: 2,
    inference_model_store_directory: '/models/house',
  });
  assert.equal(updated.success, true);
  assert.equal(updated.data.inference_context_length, 32_768);
  assert.equal(updated.data.inference_flash_attention, false);
  assert.equal(updated.data.inference_kv_cache_type, 'f16');
  assert.equal(updated.data.inference_num_parallel_requests, 2);
  assert.equal(updated.data.inference_model_store_directory, '/models/house');
  assert.equal(api.getHouseSettings().data.inference_context_length, 32_768);

  assert.equal(api.updateHouseSettings({ inference_context_length: 1024 }).success, false);
  assert.equal(api.updateHouseSettings({ inference_flash_attention: 'true' }).success, false);
  assert.equal(api.updateHouseSettings({ inference_kv_cache_type: 'q2_k' }).success, false);
  assert.equal(api.updateHouseSettings({ inference_num_parallel_requests: 17 }).success, false);
  assert.equal(api.updateHouseSettings({ inference_model_store_directory: 'x'.repeat(4097) }).success, false);
  assert.equal(api.updateHouseSettings({ inference_model_store_directory: '/models' + String.fromCharCode(10) + 'invalid' }).success, false);
  assert.equal(api.updateHouseSettings({ inference_model_store_directory: '/models' + String.fromCharCode(0) + 'invalid' }).success, false);
});


test('House Settings validates and persists the complete terminal HUD configuration', () => {
  const values = {
    terminal_hud_enabled: false,
    terminal_hud_layout: 'stacked',
    terminal_hud_server_pane_percent: 60,
    terminal_hud_refresh_ms: 1000,
    terminal_hud_scrollback_lines: 300,
    terminal_hud_theme: 'color',
    terminal_hud_log_level: 'info',
    terminal_hud_timestamp_format: 'local',
    terminal_hud_show_cpu: true,
    terminal_hud_show_memory: true,
    terminal_hud_show_disk: true,
    terminal_hud_show_gpu: true,
    terminal_hud_show_vram: true,
    terminal_hud_show_gpu_temperature: true,
    terminal_hud_show_health: true,
    terminal_hud_show_inference: true,
    terminal_hud_show_resident: true,
    terminal_hud_show_model: true,
    terminal_hud_show_runtime: true,
    terminal_hud_show_uptime: true,
  };
  const operationalSettings = {
    get: () => ({ ...values }),
    update: updates => Object.assign(values, updates),
  };
  const storage = {
    getHouseSettings: () => ({ default_model: 'ollama/qwen3:0.6b', owner_display_name: 'Owner' }),
    updateHouseSettings: updates => updates,
  };
  const api = new HouseAPI(storage, { operationalSettings });
  const notifications = [];
  api.onOperationalSettingsUpdated = (current, updates) => notifications.push({ current, updates });

  const initial = api.getHouseSettings();
  assert.equal(initial.data.terminal_hud_enabled, false);
  assert.equal(initial.data.terminal_hud_layout, 'stacked');
  assert.equal(initial.data.terminal_hud_server_pane_percent, 60);

  const settings = {
    terminal_hud_enabled: true,
    terminal_hud_layout: 'side_by_side',
    terminal_hud_server_pane_percent: 45,
    terminal_hud_refresh_ms: 500,
    terminal_hud_scrollback_lines: 1500,
    terminal_hud_theme: 'mono',
    terminal_hud_log_level: 'debug',
    terminal_hud_timestamp_format: 'iso',
    terminal_hud_show_cpu: false,
    terminal_hud_show_gpu_temperature: false,
  };
  const updated = api.updateHouseSettings(settings);
  assert.equal(updated.success, true);
  for (const [key, value] of Object.entries(settings)) assert.equal(updated.data[key], value);
  assert.equal(api.getHouseSettings().data.terminal_hud_layout, 'side_by_side');
  assert.equal(notifications.at(-1).current.terminal_hud_enabled, true);
  assert.deepEqual(notifications.at(-1).updates, settings);

  for (const invalid of [
    { terminal_hud_enabled: 'true' },
    { terminal_hud_layout: 'diagonal' },
    { terminal_hud_server_pane_percent: 90 },
    { terminal_hud_refresh_ms: 100 },
    { terminal_hud_scrollback_lines: 10 },
    { terminal_hud_theme: 'neon' },
    { terminal_hud_log_level: 'trace' },
    { terminal_hud_timestamp_format: 'relative' },
    { terminal_hud_show_cpu: 'false' },
  ]) {
    assert.equal(api.updateHouseSettings(invalid).success, false, JSON.stringify(invalid));
  }
});


test('House Settings exposes and persists network listener changes as restart-required settings', () => {
  const values = {
    server_bind_address: '127.0.0.1',
    server_port: 8000,
    server_https_enabled: false,
    server_secure_cookies: false,
    server_tls_key_file: '',
    server_tls_cert_file: '',
  };
  const operationalSettings = {
    get: () => ({ ...values }),
    update: updates => Object.assign(values, updates),
  };
  const storage = {
    getHouseSettings: () => ({ default_model: 'ollama/qwen3:0.6b', owner_display_name: 'Owner' }),
    updateHouseSettings: updates => updates,
  };
  const api = new HouseAPI(storage, { operationalSettings });

  const initial = api.getHouseSettings();
  assert.equal(initial.data.server_bind_address, '127.0.0.1');
  assert.equal(initial.data.server_port, 8000);
  assert.equal(initial.data.server_https_enabled, false);
  assert.equal(initial.data.server_secure_cookies, false);

  const updated = api.updateHouseSettings({
    server_bind_address: '0.0.0.0',
    server_port: 8443,
    server_https_enabled: true,
    server_secure_cookies: true,
    server_tls_key_file: '/home/test/tls/server-key.pem',
    server_tls_cert_file: '/home/test/tls/server-cert.pem',
  });
  assert.equal(updated.success, true);
  assert.equal(updated.restart_required, true);
  assert.equal(updated.data.server_bind_address, '0.0.0.0');
  assert.equal(updated.data.server_port, 8443);
  assert.equal(updated.data.server_https_enabled, true);
  assert.equal(updated.data.server_secure_cookies, true);
  assert.equal(updated.data.server_tls_key_file, '/home/test/tls/server-key.pem');
  assert.equal(updated.data.server_tls_cert_file, '/home/test/tls/server-cert.pem');

  assert.equal(api.updateHouseSettings({ server_port: 0 }).success, false);
  assert.equal(api.updateHouseSettings({ server_bind_address: 'bad host' }).success, false);
  assert.equal(api.updateHouseSettings({ server_https_enabled: 'true' }).success, false);
  assert.equal(api.updateHouseSettings({ server_secure_cookies: 'true' }).success, false);
  assert.equal(api.updateHouseSettings({ server_tls_key_file: '/key.pem' + String.fromCharCode(10) }).success, false);
  const nonListenerUpdate = api.updateHouseSettings({ owner_display_name: 'Caretaker' });
  assert.equal(nonListenerUpdate.success, true);
  assert.equal(nonListenerUpdate.restart_required, false);
});


test('House Settings stores the OllamaDB credential without ever returning its value', () => {
  let apiKey = '';
  const secretSettings = {
    getStatus: () => ({ ollamadb_api_key_configured: Boolean(apiKey) }),
    update: updates => {
      apiKey = updates.ollamadb_api_key;
      return { ollamadb_api_key_configured: Boolean(apiKey) };
    },
  };
  const storage = {
    getHouseSettings: () => ({ default_model: 'ollama/qwen3:0.6b', owner_display_name: 'Owner' }),
    updateHouseSettings: updates => updates,
  };
  const api = new HouseAPI(storage, { secretSettings });

  const initial = api.getHouseSettings();
  assert.equal(initial.data.ollamadb_api_key_configured, false);
  assert.doesNotMatch(JSON.stringify(initial), /secret-value/);

  const saved = api.updateHouseSettings({ ollamadb_api_key: 'secret-value-for-ollamadb' });
  assert.equal(saved.success, true);
  assert.equal(saved.restart_required, false);
  assert.equal(saved.data.ollamadb_api_key_configured, true);
  assert.equal(apiKey, 'secret-value-for-ollamadb');
  assert.doesNotMatch(JSON.stringify(saved), /secret-value-for-ollamadb/);
  assert.equal(api.getHouseSettings().data.ollamadb_api_key_configured, true);
  assert.doesNotMatch(JSON.stringify(api.getHouseSettings()), /secret-value-for-ollamadb/);

  assert.equal(api.updateHouseSettings({ ollamadb_api_key: 'x'.repeat(513) }).success, false);
  assert.equal(api.updateHouseSettings({ ollamadb_api_key: 'invalid' + String.fromCharCode(10) + 'key' }).success, false);

  const cleared = api.updateHouseSettings({ ollamadb_api_key: '' });
  assert.equal(cleared.success, true);
  assert.equal(cleared.data.ollamadb_api_key_configured, false);
  assert.equal(apiKey, '');
});
