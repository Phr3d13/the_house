import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
const client = await readFile(new URL('../src/ui/client.js', import.meta.url), 'utf8');

test('House Settings exposes managed daemon tuning and explains restart behavior', () => {
  for (const id of [
    'inferenceContextLength',
    'inferenceFlashAttention',
    'inferenceKvCacheType',
    'inferenceParallelRequests',
    'inferenceModelStoreDirectory',
    'houseTimeZone',
  ]) assert.ok(html.includes(`id="${id}"`), `missing settings control ${id}`);
  assert.match(html, /Managed inference daemon/);
  assert.match(html, /restart House to apply them/);
  assert.match(html, /external Ollama service/);
  assert.match(html, /Resident calendar time zone/);
  assert.match(client, /result\.data\.time_zone/);
  assert.match(client, /time_zone: houseTimeZoneInput\.value\.trim\(\)/);
});

test('House Settings loads, validates, and submits managed inference settings', () => {
  assert.match(client, /result\.data\.inference_context_length/);
  assert.match(client, /result\.data\.inference_flash_attention/);
  assert.match(client, /result\.data\.inference_kv_cache_type/);
  assert.match(client, /result\.data\.inference_num_parallel_requests/);
  assert.match(client, /inference_context_length: contextLength/);
  assert.match(client, /inference_flash_attention: inferenceFlashAttentionCheckbox\.checked/);
  assert.match(client, /inference_kv_cache_type: inferenceKvCacheTypeSelect\.value/);
  assert.match(client, /inference_num_parallel_requests: parallelRequests/);
  assert.match(client, /inference_model_store_directory/);
  assert.match(html, /Network &amp; HTTPS listener/);
  for (const id of ['houseBindAddress', 'housePort', 'houseHttpsEnabled', 'houseSecureCookies', 'houseTlsKeyFile', 'houseTlsCertFile']) {
    assert.ok(html.includes(`id="${id}"`), `missing listener settings control ${id}`);
  }
  assert.match(client, /result\.data\.server_bind_address/);
  assert.match(client, /server_https_enabled: houseHttpsEnabledCheckbox\.checked/);
  assert.match(client, /server_secure_cookies: houseSecureCookiesCheckbox\.checked/);
  assert.match(client, /server_tls_key_file: houseTlsKeyFileInput\.value\.trim\(\)/);
  assert.match(client, /network listener, HTTPS, or managed-daemon startup changes require a House restart/i);

});


test('server WebUI provides a live-preview terminal HUD configurator', () => {
  for (const id of [
    'terminalConfiguratorBtn',
    'terminalHudModal',
    'terminalHudEnabled',
    'terminalHudLayout',
    'terminalHudServerPanePercent',
    'terminalHudRefreshMs',
    'terminalHudScrollbackLines',
    'terminalHudTheme',
    'terminalHudLogLevel',
    'terminalHudTimestampFormat',
    'terminalHudShowCpu',
    'terminalHudShowMemory',
    'terminalHudShowDisk',
    'terminalHudShowGpu',
    'terminalHudShowVram',
    'terminalHudShowGpuTemperature',
    'terminalHudShowHealth',
    'terminalHudShowInference',
    'terminalHudShowResident',
    'terminalHudShowModel',
    'terminalHudShowRuntime',
    'terminalHudShowUptime',
    'terminalHudPreview',
    'saveTerminalHudBtn',
    'resetTerminalHudBtn',
  ]) assert.ok(html.includes(`id="${id}"`), `missing Terminal Configurator control ${id}`);

  assert.match(html, /interactive terminal/);
  assert.match(html, /Headless launches keep normal logs/);
  assert.match(html, /Page Up \/ Page Down/);
  assert.match(html, /Q<\/strong> closes the HUD/);
  assert.match(client, /async function openTerminalConfigurator/);
  assert.match(client, /async function saveTerminalHudSettings/);
  assert.match(client, /function updateTerminalHudPreview/);
  assert.match(client, /terminal_hud_enabled: false/);
  assert.match(client, /key === "terminal_hud_refresh_ms"/);
  assert.match(client, /method: "PATCH"/);
});


test('House Settings handles the OllamaDB API key as a write-only credential', () => {
  assert.match(html, /id="ollamaDbApiKey" type="password"/);
  assert.match(html, /autocomplete="new-password"/);
  assert.match(html, /id="clearOllamaDbApiKey"/);
  assert.match(html, /id="ollamaDbApiKeyStatus"/);
  assert.match(html, /private server\.env file/);
  assert.match(client, /ollamaDbApiKeyInput\.value = ""/);
  assert.match(client, /result\.data\.ollamadb_api_key_configured/);
  assert.match(client, /settingsUpdate\.ollamadb_api_key = ""/);
  assert.match(client, /settingsUpdate\.ollamadb_api_key = newOllamaDbApiKey/);
  assert.doesNotMatch(client, /ollamaDbApiKeyInput\.value\s*=\s*result\.data\.ollamadb_api_key/);
});
