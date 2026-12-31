import { randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import { closeSync, chmodSync, existsSync, fchmodSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

/**
 * Resolve House's persistent data root independently of the source checkout.
 * An explicit constructor/CLI path wins, followed by the documented DATA_DIR
 * environment override. New installations keep durable data beside House's
 * private configuration and logs.
 */
export function resolveHouseDataDirectory(options = {}) {
  const env = options.env ?? process.env;
  const configured = options.dataDir ?? env.DATA_DIR;
  if (typeof configured === 'string' && configured.trim()) {
    return resolve(configured.trim());
  }
  const homeDirectory = options.homeDirectory ?? homedir();
  return resolve(join(homeDirectory, '.config', 'the-house', 'data'));
}

const DEFAULT_HOUSE_TIME_ZONE = (() => {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; }
  catch { return 'UTC'; }
})();

export const HOUSE_OPERATIONAL_DEFAULTS = Object.freeze({
  // Network listener configuration is read at startup; UI changes require restart.
  HOUSE_HOST: '127.0.0.1',
  HOUSE_PORT: 8000,
  HOUSE_TLS_ENABLED: false,
  HOUSE_COOKIE_SECURE: false,
  HOUSE_TLS_KEY_FILE: '',
  HOUSE_TLS_CERT_FILE: '',
  HOUSE_CONVERSATION_TURN_TIMEOUT_MS: 0,
  // Resident-facing calendar defaults to the host's IANA zone and is configurable.
  HOUSE_TIME_ZONE: DEFAULT_HOUSE_TIME_ZONE,
  HOUSE_INFERENCE_IDLE_TIMEOUT_MS: 30 * 60 * 1000,
  // Absolute timeout for each scheduled Dreaming provider stage.
  HOUSE_DREAMING_STAGE_TIMEOUT_MS: 10 * 60 * 1000,
  HOUSE_MAX_CONCURRENT_INFERENCE: 1,
  // Managed Ollama daemon settings. These are read only when House starts.
  HOUSE_INFERENCE_CONTEXT_LENGTH: 65_536,
  HOUSE_INFERENCE_FLASH_ATTENTION: true,
  HOUSE_INFERENCE_KV_CACHE_TYPE: 'q8_0',
  HOUSE_INFERENCE_NUM_PARALLEL: 4,
  // Empty means use House's default data/inference/models directory.
  HOUSE_INFERENCE_MODELS: '',
  // Server-only terminal HUD. Disabled by default to preserve ordinary logs.
  HOUSE_TERMINAL_HUD_ENABLED: false,
  HOUSE_TERMINAL_HUD_LAYOUT: 'stacked',
  HOUSE_TERMINAL_HUD_SERVER_PANE_PERCENT: 60,
  HOUSE_TERMINAL_HUD_REFRESH_MS: 1000,
  HOUSE_TERMINAL_HUD_SCROLLBACK_LINES: 300,
  HOUSE_TERMINAL_HUD_THEME: 'color',
  HOUSE_TERMINAL_HUD_LOG_LEVEL: 'info',
  HOUSE_TERMINAL_HUD_TIMESTAMP_FORMAT: 'local',
  HOUSE_TERMINAL_HUD_SHOW_CPU: true,
  HOUSE_TERMINAL_HUD_SHOW_MEMORY: true,
  HOUSE_TERMINAL_HUD_SHOW_DISK: true,
  HOUSE_TERMINAL_HUD_SHOW_GPU: true,
  HOUSE_TERMINAL_HUD_SHOW_VRAM: true,
  HOUSE_TERMINAL_HUD_SHOW_GPU_TEMPERATURE: true,
  HOUSE_TERMINAL_HUD_SHOW_HEALTH: true,
  HOUSE_TERMINAL_HUD_SHOW_INFERENCE: true,
  HOUSE_TERMINAL_HUD_SHOW_RESIDENT: true,
  HOUSE_TERMINAL_HUD_SHOW_MODEL: true,
  HOUSE_TERMINAL_HUD_SHOW_RUNTIME: true,
  HOUSE_TERMINAL_HUD_SHOW_UPTIME: true,
});

const SETTINGS_KEYS = Object.keys(HOUSE_OPERATIONAL_DEFAULTS);
const BOOLEAN_SETTING_KEYS = new Set([
  'HOUSE_TLS_ENABLED',
  'HOUSE_COOKIE_SECURE',
  'HOUSE_INFERENCE_FLASH_ATTENTION',
  'HOUSE_TERMINAL_HUD_ENABLED',
  'HOUSE_TERMINAL_HUD_SHOW_CPU',
  'HOUSE_TERMINAL_HUD_SHOW_MEMORY',
  'HOUSE_TERMINAL_HUD_SHOW_DISK',
  'HOUSE_TERMINAL_HUD_SHOW_GPU',
  'HOUSE_TERMINAL_HUD_SHOW_VRAM',
  'HOUSE_TERMINAL_HUD_SHOW_GPU_TEMPERATURE',
  'HOUSE_TERMINAL_HUD_SHOW_HEALTH',
  'HOUSE_TERMINAL_HUD_SHOW_INFERENCE',
  'HOUSE_TERMINAL_HUD_SHOW_RESIDENT',
  'HOUSE_TERMINAL_HUD_SHOW_MODEL',
  'HOUSE_TERMINAL_HUD_SHOW_RUNTIME',
  'HOUSE_TERMINAL_HUD_SHOW_UPTIME',
]);
const STRING_SETTING_KEYS = new Set([
  'HOUSE_HOST',
  'HOUSE_TLS_KEY_FILE',
  'HOUSE_TLS_CERT_FILE',
  'HOUSE_TIME_ZONE',
  'HOUSE_INFERENCE_KV_CACHE_TYPE',
  'HOUSE_INFERENCE_MODELS',
  'HOUSE_TERMINAL_HUD_LAYOUT',
  'HOUSE_TERMINAL_HUD_THEME',
  'HOUSE_TERMINAL_HUD_LOG_LEVEL',
  'HOUSE_TERMINAL_HUD_TIMESTAMP_FORMAT',
]);

function parseEnvironmentFile(contents, filePath) {
  const values = {};
  for (const [index, rawLine] of contents.split(/\r?\n/).entries()) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match) throw new Error(`Invalid House environment entry at ${filePath}:${index + 1}`);
    const [, name] = match;
    let value = match[2].trim();
    const quote = value[0];
    if ((quote === '"' && value.endsWith('"')) || (quote === "'" && value.endsWith("'"))) {
      if (quote === '"') {
        try { value = JSON.parse(value); }
        catch { throw new Error(`Invalid quoted setting at ${filePath}:${index + 1}`); }
      } else {
        value = value.slice(1, -1);
      }
    } else value = value.replace(/\s+#.*$/, '').trim();
    values[name] = value;
  }
  return values;
}

function secureFile(filePath) {
  if (process.platform === 'win32') return;
  const fileStat = statSync(filePath);
  if ((fileStat.mode & 0o077) !== 0) chmodSync(filePath, 0o600);
  if ((statSync(filePath).mode & 0o077) !== 0) {
    throw new Error(`House config file remains accessible by group or others: ${filePath}`);
  }
}

function createPrivateFile(filePath, contents) {
  let descriptor;
  try {
    descriptor = openSync(filePath, 'wx', 0o600);
  } catch (error) {
    if (error.code === 'EEXIST') return false;
    throw error;
  }
  try {
    writeFileSync(descriptor, contents, 'utf8');
    if (process.platform !== 'win32') fchmodSync(descriptor, 0o600);
  } finally {
    closeSync(descriptor);
  }
  return true;
}

function resolveHouseConfigPaths(options = {}) {
  const env = options.env ?? process.env;
  const serverPath = resolve(options.configPath ?? env.HOUSE_CONFIG_FILE ??
    join(homedir(), '.config', 'the-house', 'server.env'));
  const settingsPath = resolve(options.settingsPath ?? env.HOUSE_SETTINGS_FILE ??
    join(dirname(serverPath), 'settings.env'));
  return { serverPath, settingsPath, directoryPath: dirname(serverPath) };
}

/**
 * Idempotently create House's private configuration directory and files.
 * Existing files are never replaced. server.env contains secrets; settings.env
 * contains only non-secret operational configuration.
 */
export function ensureHouseConfiguration(options = {}) {
  const env = options.env ?? process.env;
  const paths = resolveHouseConfigPaths(options);
  mkdirSync(paths.directoryPath, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') chmodSync(paths.directoryPath, 0o700);

  const initialKey = typeof env.HOUSE_OWNER_API_KEY === 'string' && env.HOUSE_OWNER_API_KEY
    ? env.HOUSE_OWNER_API_KEY : randomBytes(32).toString('base64url');
  createPrivateFile(paths.serverPath, `# House credentials. Keep this file private.\nHOUSE_OWNER_API_KEY=${initialKey}\n`);
  const defaults = [
    '# House operational and managed inference settings. Context length is tokens.',
    ...Object.entries(HOUSE_OPERATIONAL_DEFAULTS).map(([key, value]) => `${key}=${value}`),
    '',
  ].join('\n');
  createPrivateFile(paths.settingsPath, defaults);

  secureFile(paths.serverPath);
  secureFile(paths.settingsPath);
  if (env.HOUSE_OWNER_API_KEY === undefined || env.HOUSE_OWNER_API_KEY === '') {
    const serverValues = parseEnvironmentFile(readFileSync(paths.serverPath, 'utf8'), paths.serverPath);
    if (serverValues.HOUSE_OWNER_API_KEY) env.HOUSE_OWNER_API_KEY = serverValues.HOUSE_OWNER_API_KEY;
  }
  return { ...paths, created: true };
}

/**
 * Load House's private server.env. Explicit process environment values win.
 */
export function loadHouseEnvironment(options = {}) {
  const env = options.env ?? process.env;
  const configPath = resolve(options.configPath ?? env.HOUSE_CONFIG_FILE ??
    join(homedir(), '.config', 'the-house', 'server.env'));
  let fileStat;
  try { fileStat = statSync(configPath); }
  catch (error) {
    if (error.code === 'ENOENT') return { loaded: false, configPath, reason: 'not-found' };
    throw new Error(`Unable to inspect House environment file at ${configPath}: ${error.message}`, { cause: error });
  }
  if (!fileStat.isFile()) throw new Error(`House environment config must be a regular file: ${configPath}`);
  secureFile(configPath);
  const values = parseEnvironmentFile(readFileSync(configPath, 'utf8'), configPath);
  let loaded = 0;
  for (const [name, value] of Object.entries(values)) {
    if (env[name] === undefined || env[name] === '') { env[name] = value; loaded++; }
  }
  return { loaded: true, configPath, loadedVariables: loaded };
}

function parseBooleanSetting(raw, key) {
  if (raw === true || raw === false) return raw;
  const value = String(raw).trim().toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(value)) return true;
  if (['false', '0', 'no', 'off'].includes(value)) return false;
  throw new Error(`Invalid boolean for ${key} in House settings; use true or false`);
}

function readOperationalSettings(env, settingsPath) {
  const fileValues = parseEnvironmentFile(readFileSync(settingsPath, 'utf8'), settingsPath);
  const values = {};
  for (const key of SETTINGS_KEYS) {
    const legacyTlsPaths = Boolean(env.HOUSE_TLS_KEY_FILE && env.HOUSE_TLS_CERT_FILE) &&
      !fileValues.HOUSE_TLS_KEY_FILE && !fileValues.HOUSE_TLS_CERT_FILE;
    const raw = key === 'HOUSE_TLS_ENABLED' && env[key] === undefined && legacyTlsPaths
      ? true
      : env[key] !== undefined && env[key] !== ''
        ? env[key]
        : fileValues[key] ?? String(HOUSE_OPERATIONAL_DEFAULTS[key]);
    if (BOOLEAN_SETTING_KEYS.has(key)) {
      values[key] = parseBooleanSetting(raw, key);
    } else if (STRING_SETTING_KEYS.has(key)) {
      const value = String(raw).trim();
      values[key] = ['HOUSE_INFERENCE_MODELS', 'HOUSE_HOST', 'HOUSE_TLS_KEY_FILE', 'HOUSE_TLS_CERT_FILE', 'HOUSE_TIME_ZONE'].includes(key)
        ? value : value.toLowerCase();
    } else {
      const value = Number(raw);
      if (!Number.isSafeInteger(value)) throw new Error(`Invalid integer for ${key} in House settings`);
      values[key] = value;
    }
  }
  validateOperationalSettings(values, env);
  return values;
}

function isLoopbackBindHost(host) {
  const raw = typeof host === 'string' ? host.toLowerCase() : '';
  const value = raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw;
  if (value === 'localhost') return true;
  if (isIP(value) === 4) return Number(value.split('.')[0]) === 127;
  return isIP(value) === 6 && value === '::1';
}

function validateOperationalSettings(values, env = process.env) {
  const turn = values.HOUSE_CONVERSATION_TURN_TIMEOUT_MS;
  const idle = values.HOUSE_INFERENCE_IDLE_TIMEOUT_MS;
  const dreamingStageTimeout = values.HOUSE_DREAMING_STAGE_TIMEOUT_MS;
  const concurrent = values.HOUSE_MAX_CONCURRENT_INFERENCE;
  const contextLength = values.HOUSE_INFERENCE_CONTEXT_LENGTH;
  const parallel = values.HOUSE_INFERENCE_NUM_PARALLEL;
  const modelsDirectory = values.HOUSE_INFERENCE_MODELS;
  if (typeof values.HOUSE_TIME_ZONE !== 'string' || !values.HOUSE_TIME_ZONE.trim() ||
      values.HOUSE_TIME_ZONE.length > 100 || /[\0\r\n]/.test(values.HOUSE_TIME_ZONE))
    throw new TypeError('HOUSE_TIME_ZONE must be a valid IANA time-zone identifier');
  try { new Intl.DateTimeFormat('en-US', { timeZone: values.HOUSE_TIME_ZONE }).format(new Date(0)); }
  catch { throw new TypeError('HOUSE_TIME_ZONE must be a valid IANA time-zone identifier'); }
  if (typeof values.HOUSE_HOST !== 'string' || !values.HOUSE_HOST.trim() ||
      values.HOUSE_HOST.length > 255 || values.HOUSE_HOST.includes('/') || values.HOUSE_HOST.includes('\\') || /\s/.test(values.HOUSE_HOST) || /[\0\r\n]/.test(values.HOUSE_HOST))
    throw new TypeError('HOUSE_HOST must be a hostname or IP address without spaces or path separators');
  if (!Number.isSafeInteger(values.HOUSE_PORT) || values.HOUSE_PORT < 1 || values.HOUSE_PORT > 65535)
    throw new TypeError('HOUSE_PORT must be an integer between 1 and 65535');
  if (typeof values.HOUSE_TLS_ENABLED !== 'boolean')
    throw new TypeError('HOUSE_TLS_ENABLED must be true or false');
  if (typeof values.HOUSE_COOKIE_SECURE !== 'boolean')
    throw new TypeError('HOUSE_COOKIE_SECURE must be true or false');
  for (const key of ['HOUSE_TLS_KEY_FILE', 'HOUSE_TLS_CERT_FILE']) {
    if (typeof values[key] !== 'string' || values[key].length > 4096 || /[\0\r\n]/.test(values[key]))
      throw new TypeError('TLS file paths must be text no longer than 4096 characters');
  }
  if (values.HOUSE_TLS_ENABLED && (!values.HOUSE_TLS_KEY_FILE.trim() || !values.HOUSE_TLS_CERT_FILE.trim()))
    throw new TypeError('HTTPS requires both a TLS private key file and certificate file path');
  if (!isLoopbackBindHost(values.HOUSE_HOST) && !values.HOUSE_TLS_ENABLED && env.HOUSE_ALLOW_INSECURE_REMOTE !== 'true')
    throw new TypeError('A non-loopback House listener requires HTTPS unless HOUSE_ALLOW_INSECURE_REMOTE=true is explicitly set');
  if (!Number.isSafeInteger(turn) || (turn !== 0 && turn < 1000) || turn > 24 * 60 * 60 * 1000)
    throw new TypeError('HOUSE_CONVERSATION_TURN_TIMEOUT_MS must be 0 (disabled) or between 1000 and 86400000');
  if (!Number.isSafeInteger(idle) || idle < 1000 || idle > 24 * 60 * 60 * 1000)
    throw new TypeError('HOUSE_INFERENCE_IDLE_TIMEOUT_MS must be between 1000 and 86400000');
  if (!Number.isSafeInteger(dreamingStageTimeout) || dreamingStageTimeout < 30_000 || dreamingStageTimeout > 30 * 60 * 1000)
    throw new TypeError('HOUSE_DREAMING_STAGE_TIMEOUT_MS must be between 30000 and 1800000');
  if (!Number.isSafeInteger(concurrent) || concurrent < 1 || concurrent > 16)
    throw new TypeError('HOUSE_MAX_CONCURRENT_INFERENCE must be an integer between 1 and 16');
  if (!Number.isSafeInteger(contextLength) || contextLength < 2048 || contextLength > 1_048_576)
    throw new TypeError('HOUSE_INFERENCE_CONTEXT_LENGTH must be an integer between 2048 and 1048576 tokens');
  if (typeof values.HOUSE_INFERENCE_FLASH_ATTENTION !== 'boolean')
    throw new TypeError('HOUSE_INFERENCE_FLASH_ATTENTION must be true or false');
  if (!['f16', 'q8_0', 'q4_0'].includes(values.HOUSE_INFERENCE_KV_CACHE_TYPE))
    throw new TypeError('HOUSE_INFERENCE_KV_CACHE_TYPE must be f16, q8_0, or q4_0');
  if (!Number.isSafeInteger(parallel) || parallel < 1 || parallel > 16)
    throw new TypeError('HOUSE_INFERENCE_NUM_PARALLEL must be an integer between 1 and 16');
  if (typeof modelsDirectory !== 'string' || modelsDirectory.length > 4096 || /[\0\r\n]/.test(modelsDirectory))
    throw new TypeError('HOUSE_INFERENCE_MODELS must be a directory path no longer than 4096 characters');
  if (typeof values.HOUSE_TERMINAL_HUD_ENABLED !== 'boolean')
    throw new TypeError('HOUSE_TERMINAL_HUD_ENABLED must be true or false');
  if (!['stacked', 'side_by_side'].includes(values.HOUSE_TERMINAL_HUD_LAYOUT))
    throw new TypeError('HOUSE_TERMINAL_HUD_LAYOUT must be stacked or side_by_side');
  if (!Number.isSafeInteger(values.HOUSE_TERMINAL_HUD_SERVER_PANE_PERCENT) ||
      values.HOUSE_TERMINAL_HUD_SERVER_PANE_PERCENT < 30 ||
      values.HOUSE_TERMINAL_HUD_SERVER_PANE_PERCENT > 70)
    throw new TypeError('HOUSE_TERMINAL_HUD_SERVER_PANE_PERCENT must be between 30 and 70');
  if (!Number.isSafeInteger(values.HOUSE_TERMINAL_HUD_REFRESH_MS) ||
      values.HOUSE_TERMINAL_HUD_REFRESH_MS < 250 ||
      values.HOUSE_TERMINAL_HUD_REFRESH_MS > 5000)
    throw new TypeError('HOUSE_TERMINAL_HUD_REFRESH_MS must be between 250 and 5000');
  if (!Number.isSafeInteger(values.HOUSE_TERMINAL_HUD_SCROLLBACK_LINES) ||
      values.HOUSE_TERMINAL_HUD_SCROLLBACK_LINES < 50 ||
      values.HOUSE_TERMINAL_HUD_SCROLLBACK_LINES > 5000)
    throw new TypeError('HOUSE_TERMINAL_HUD_SCROLLBACK_LINES must be between 50 and 5000');
  if (!['color', 'mono'].includes(values.HOUSE_TERMINAL_HUD_THEME))
    throw new TypeError('HOUSE_TERMINAL_HUD_THEME must be color or mono');
  if (!['debug', 'info', 'warn', 'error'].includes(values.HOUSE_TERMINAL_HUD_LOG_LEVEL))
    throw new TypeError('HOUSE_TERMINAL_HUD_LOG_LEVEL must be debug, info, warn, or error');
  if (!['local', 'iso', 'none'].includes(values.HOUSE_TERMINAL_HUD_TIMESTAMP_FORMAT))
    throw new TypeError('HOUSE_TERMINAL_HUD_TIMESTAMP_FORMAT must be local, iso, or none');
  for (const key of BOOLEAN_SETTING_KEYS) {
    if (key.startsWith('HOUSE_TERMINAL_HUD_') && typeof values[key] !== 'boolean')
      throw new TypeError(`${key} must be true or false`);
  }
  return values;
}

function writeServerSecrets(serverPath, updates) {
  const existing = readFileSync(serverPath, 'utf8');
  const updateLines = new Map(Object.entries(updates).map(([key, value]) => [
    key,
    value ? `${key}=${JSON.stringify(value)}` : null,
  ]));
  const seen = new Set();
  const lines = [];
  for (const line of existing.split(/\r?\n/)) {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/);
    if (!match || !updateLines.has(match[1])) {
      lines.push(line);
      continue;
    }
    seen.add(match[1]);
    const replacement = updateLines.get(match[1]);
    if (replacement !== null) lines.push(replacement);
  }
  for (const [key, replacement] of updateLines) {
    if (!seen.has(key) && replacement !== null) lines.push(replacement);
  }
  const temporaryPath = join(dirname(serverPath), `.${basename(serverPath)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  let descriptor;
  try {
    descriptor = openSync(temporaryPath, 'wx', 0o600);
    writeFileSync(descriptor, lines.join('\n').replace(/\n*$/, '\n'), 'utf8');
    if (process.platform !== 'win32') fchmodSync(descriptor, 0o600);
    closeSync(descriptor);
    descriptor = undefined;
    renameSync(temporaryPath, serverPath);
    secureFile(serverPath);
  } catch (error) {
    if (descriptor !== undefined) closeSync(descriptor);
    try { unlinkSync(temporaryPath); } catch {}
    throw new Error(`Unable to persist House secrets: ${error.message}`, { cause: error });
  }
}

/**
 * Store external service credentials separately from non-secret operational
 * settings. The server.env file is private (0600) and is never exposed to the
 * browser. Only credential-presence metadata belongs in House Settings.
 */
export function createHouseSecretStore(options = {}) {
  const env = options.env ?? process.env;
  const paths = resolveHouseConfigPaths(options);
  const readFileSecrets = () => {
    try {
      secureFile(paths.serverPath);
      return parseEnvironmentFile(readFileSync(paths.serverPath, 'utf8'), paths.serverPath);
    } catch (error) {
      if (error.code === 'ENOENT') return {};
      throw error;
    }
  };
  const getOllamaDbApiKey = () => {
    const environmentValue = typeof env.HOUSE_OLLAMADB_API_KEY === 'string'
      ? env.HOUSE_OLLAMADB_API_KEY.trim() : '';
    return environmentValue || String(readFileSecrets().HOUSE_OLLAMADB_API_KEY || '').trim();
  };
  const getStatus = () => ({
    ollamadb_api_key_configured: Boolean(getOllamaDbApiKey()),
  });
  const update = updates => {
    if (!updates || typeof updates !== 'object' || Array.isArray(updates) ||
        Object.keys(updates).some(key => key !== 'ollamadb_api_key')) {
      throw new TypeError('Unsupported House secret setting');
    }
    if (updates.ollamadb_api_key === undefined) return getStatus();
    if (typeof updates.ollamadb_api_key !== 'string') {
      throw new TypeError('OllamaDB API key must be text');
    }
    const value = updates.ollamadb_api_key.trim();
    if (value.length > 512 || /[\x00-\x1f\x7f]/.test(value)) {
      throw new TypeError('OllamaDB API key must be no longer than 512 characters and contain no control characters');
    }
    writeServerSecrets(paths.serverPath, { HOUSE_OLLAMADB_API_KEY: value });
    if (value) env.HOUSE_OLLAMADB_API_KEY = value;
    else delete env.HOUSE_OLLAMADB_API_KEY;
    return getStatus();
  };
  return { getStatus, getOllamaDbApiKey, update, serverPath: paths.serverPath };
}

function writeOperationalSettings(settingsPath, updates) {
  const existing = readFileSync(settingsPath, 'utf8');
  const updateLines = new Map(Object.entries(updates).map(([key, value]) => [
    key,
    `${key}=${STRING_SETTING_KEYS.has(key) ? JSON.stringify(value) : value}`,
  ]));
  const seen = new Set();
  const lines = existing.split(/\r?\n/).map(line => {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/);
    if (!match || !updateLines.has(match[1])) return line;
    seen.add(match[1]);
    return updateLines.get(match[1]);
  });
  for (const [key, line] of updateLines) if (!seen.has(key)) lines.push(line);
  const temporaryPath = join(dirname(settingsPath), `.${basename(settingsPath)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  let descriptor;
  try {
    descriptor = openSync(temporaryPath, 'wx', 0o600);
    writeFileSync(descriptor, lines.join('\n').replace(/\n*$/, '\n'), 'utf8');
    if (process.platform !== 'win32') fchmodSync(descriptor, 0o600);
    closeSync(descriptor);
    descriptor = undefined;
    renameSync(temporaryPath, settingsPath);
    secureFile(settingsPath);
  } catch (error) {
    if (descriptor !== undefined) closeSync(descriptor);
    try { unlinkSync(temporaryPath); } catch {}
    throw new Error(`Unable to persist House settings: ${error.message}`, { cause: error });
  }
}

/** Load and persist the allowlisted non-secret operational settings. */
export function createHouseSettingsStore(options = {}) {
  const env = options.env ?? process.env;
  const paths = resolveHouseConfigPaths(options);
  const get = () => {
    const settings = readOperationalSettings(env, paths.settingsPath);
    return {
      server_bind_address: settings.HOUSE_HOST,
      server_port: settings.HOUSE_PORT,
      server_https_enabled: settings.HOUSE_TLS_ENABLED,
      server_secure_cookies: settings.HOUSE_COOKIE_SECURE,
      server_tls_key_file: settings.HOUSE_TLS_KEY_FILE,
      server_tls_cert_file: settings.HOUSE_TLS_CERT_FILE,
      conversation_turn_timeout_ms: settings.HOUSE_CONVERSATION_TURN_TIMEOUT_MS,
      time_zone: settings.HOUSE_TIME_ZONE,
      inference_idle_timeout_ms: settings.HOUSE_INFERENCE_IDLE_TIMEOUT_MS,
      dreaming_stage_timeout_ms: settings.HOUSE_DREAMING_STAGE_TIMEOUT_MS,
      max_concurrent_inference: settings.HOUSE_MAX_CONCURRENT_INFERENCE,
      inference_context_length: settings.HOUSE_INFERENCE_CONTEXT_LENGTH,
      inference_flash_attention: settings.HOUSE_INFERENCE_FLASH_ATTENTION,
      inference_kv_cache_type: settings.HOUSE_INFERENCE_KV_CACHE_TYPE,
      inference_num_parallel_requests: settings.HOUSE_INFERENCE_NUM_PARALLEL,
      inference_model_store_directory: settings.HOUSE_INFERENCE_MODELS,
      terminal_hud_enabled: settings.HOUSE_TERMINAL_HUD_ENABLED,
      terminal_hud_layout: settings.HOUSE_TERMINAL_HUD_LAYOUT,
      terminal_hud_server_pane_percent: settings.HOUSE_TERMINAL_HUD_SERVER_PANE_PERCENT,
      terminal_hud_refresh_ms: settings.HOUSE_TERMINAL_HUD_REFRESH_MS,
      terminal_hud_scrollback_lines: settings.HOUSE_TERMINAL_HUD_SCROLLBACK_LINES,
      terminal_hud_theme: settings.HOUSE_TERMINAL_HUD_THEME,
      terminal_hud_log_level: settings.HOUSE_TERMINAL_HUD_LOG_LEVEL,
      terminal_hud_timestamp_format: settings.HOUSE_TERMINAL_HUD_TIMESTAMP_FORMAT,
      terminal_hud_show_cpu: settings.HOUSE_TERMINAL_HUD_SHOW_CPU,
      terminal_hud_show_memory: settings.HOUSE_TERMINAL_HUD_SHOW_MEMORY,
      terminal_hud_show_disk: settings.HOUSE_TERMINAL_HUD_SHOW_DISK,
      terminal_hud_show_gpu: settings.HOUSE_TERMINAL_HUD_SHOW_GPU,
      terminal_hud_show_vram: settings.HOUSE_TERMINAL_HUD_SHOW_VRAM,
      terminal_hud_show_gpu_temperature: settings.HOUSE_TERMINAL_HUD_SHOW_GPU_TEMPERATURE,
      terminal_hud_show_health: settings.HOUSE_TERMINAL_HUD_SHOW_HEALTH,
      terminal_hud_show_inference: settings.HOUSE_TERMINAL_HUD_SHOW_INFERENCE,
      terminal_hud_show_resident: settings.HOUSE_TERMINAL_HUD_SHOW_RESIDENT,
      terminal_hud_show_model: settings.HOUSE_TERMINAL_HUD_SHOW_MODEL,
      terminal_hud_show_runtime: settings.HOUSE_TERMINAL_HUD_SHOW_RUNTIME,
      terminal_hud_show_uptime: settings.HOUSE_TERMINAL_HUD_SHOW_UPTIME,
    };
  };
  const update = updates => {
    const mapped = {};
    if (updates.server_bind_address !== undefined) mapped.HOUSE_HOST = String(updates.server_bind_address).trim();
    if (updates.server_port !== undefined) mapped.HOUSE_PORT = updates.server_port;
    if (updates.server_https_enabled !== undefined) mapped.HOUSE_TLS_ENABLED = updates.server_https_enabled;
    if (updates.server_secure_cookies !== undefined) mapped.HOUSE_COOKIE_SECURE = updates.server_secure_cookies;
    if (updates.server_tls_key_file !== undefined) mapped.HOUSE_TLS_KEY_FILE = String(updates.server_tls_key_file).trim();
    if (updates.server_tls_cert_file !== undefined) mapped.HOUSE_TLS_CERT_FILE = String(updates.server_tls_cert_file).trim();
    if (updates.conversation_turn_timeout_ms !== undefined) mapped.HOUSE_CONVERSATION_TURN_TIMEOUT_MS = updates.conversation_turn_timeout_ms;
    if (updates.time_zone !== undefined) mapped.HOUSE_TIME_ZONE = String(updates.time_zone).trim();
    if (updates.inference_idle_timeout_ms !== undefined) mapped.HOUSE_INFERENCE_IDLE_TIMEOUT_MS = updates.inference_idle_timeout_ms;
    if (updates.dreaming_stage_timeout_ms !== undefined) mapped.HOUSE_DREAMING_STAGE_TIMEOUT_MS = updates.dreaming_stage_timeout_ms;
    if (updates.max_concurrent_inference !== undefined) mapped.HOUSE_MAX_CONCURRENT_INFERENCE = updates.max_concurrent_inference;
    if (updates.inference_context_length !== undefined) mapped.HOUSE_INFERENCE_CONTEXT_LENGTH = updates.inference_context_length;
    if (updates.inference_flash_attention !== undefined) mapped.HOUSE_INFERENCE_FLASH_ATTENTION = updates.inference_flash_attention;
    if (updates.inference_kv_cache_type !== undefined) mapped.HOUSE_INFERENCE_KV_CACHE_TYPE = updates.inference_kv_cache_type;
    if (updates.inference_num_parallel_requests !== undefined) mapped.HOUSE_INFERENCE_NUM_PARALLEL = updates.inference_num_parallel_requests;
    if (updates.inference_model_store_directory !== undefined) mapped.HOUSE_INFERENCE_MODELS = String(updates.inference_model_store_directory).trim();
    const terminalHudMappings = {
      terminal_hud_enabled: 'HOUSE_TERMINAL_HUD_ENABLED',
      terminal_hud_layout: 'HOUSE_TERMINAL_HUD_LAYOUT',
      terminal_hud_server_pane_percent: 'HOUSE_TERMINAL_HUD_SERVER_PANE_PERCENT',
      terminal_hud_refresh_ms: 'HOUSE_TERMINAL_HUD_REFRESH_MS',
      terminal_hud_scrollback_lines: 'HOUSE_TERMINAL_HUD_SCROLLBACK_LINES',
      terminal_hud_theme: 'HOUSE_TERMINAL_HUD_THEME',
      terminal_hud_log_level: 'HOUSE_TERMINAL_HUD_LOG_LEVEL',
      terminal_hud_timestamp_format: 'HOUSE_TERMINAL_HUD_TIMESTAMP_FORMAT',
      terminal_hud_show_cpu: 'HOUSE_TERMINAL_HUD_SHOW_CPU',
      terminal_hud_show_memory: 'HOUSE_TERMINAL_HUD_SHOW_MEMORY',
      terminal_hud_show_disk: 'HOUSE_TERMINAL_HUD_SHOW_DISK',
      terminal_hud_show_gpu: 'HOUSE_TERMINAL_HUD_SHOW_GPU',
      terminal_hud_show_vram: 'HOUSE_TERMINAL_HUD_SHOW_VRAM',
      terminal_hud_show_gpu_temperature: 'HOUSE_TERMINAL_HUD_SHOW_GPU_TEMPERATURE',
      terminal_hud_show_health: 'HOUSE_TERMINAL_HUD_SHOW_HEALTH',
      terminal_hud_show_inference: 'HOUSE_TERMINAL_HUD_SHOW_INFERENCE',
      terminal_hud_show_resident: 'HOUSE_TERMINAL_HUD_SHOW_RESIDENT',
      terminal_hud_show_model: 'HOUSE_TERMINAL_HUD_SHOW_MODEL',
      terminal_hud_show_runtime: 'HOUSE_TERMINAL_HUD_SHOW_RUNTIME',
      terminal_hud_show_uptime: 'HOUSE_TERMINAL_HUD_SHOW_UPTIME',
    };
    for (const [setting, environmentKey] of Object.entries(terminalHudMappings)) {
      if (updates[setting] !== undefined) mapped[environmentKey] = updates[setting];
    }
    const current = readOperationalSettings(env, paths.settingsPath);
    validateOperationalSettings({ ...current, ...mapped }, env);
    if (Object.keys(mapped).length) writeOperationalSettings(paths.settingsPath, mapped);
    for (const [key, value] of Object.entries(mapped)) env[key] = String(value);
    return get();
  };
  return { get, update, settingsPath: paths.settingsPath };
}

/** Startup helper: create missing files first, then load both configuration files. */
export function loadHouseConfiguration(options = {}) {
  const paths = ensureHouseConfiguration(options);
  const server = loadHouseEnvironment({ ...options, configPath: paths.serverPath });
  const env = options.env ?? process.env;
  const settingsStore = createHouseSettingsStore({ ...options, settingsPath: paths.settingsPath });
  // Migrate legacy environment-provided TLS paths into settings.env once. This
  // means a user can replace old long startup commands with plain npm start
  // without silently losing HTTPS on the next restart.
  const storedSettings = parseEnvironmentFile(readFileSync(paths.settingsPath, 'utf8'), paths.settingsPath);
  const legacyUpdates = {};
  const migrationCandidates = [
    ['HOUSE_HOST', 'server_bind_address', value => String(value)],
    ['HOUSE_PORT', 'server_port', value => Number(value)],
    ['HOUSE_TLS_KEY_FILE', 'server_tls_key_file', value => String(value)],
    ['HOUSE_TLS_CERT_FILE', 'server_tls_cert_file', value => String(value)],
  ];
  for (const [environmentKey, settingKey, normalize] of migrationCandidates) {
    const environmentValue = env[environmentKey];
    if (environmentValue === undefined || environmentValue === '') continue;
    const storedValue = storedSettings[environmentKey] ?? String(HOUSE_OPERATIONAL_DEFAULTS[environmentKey]);
    if (String(storedValue) === String(HOUSE_OPERATIONAL_DEFAULTS[environmentKey])) {
      legacyUpdates[settingKey] = normalize(environmentValue);
    }
  }
  const legacyTlsEnabled = env.HOUSE_TLS_ENABLED === 'true' ||
    (env.HOUSE_TLS_ENABLED === undefined && env.HOUSE_TLS_KEY_FILE && env.HOUSE_TLS_CERT_FILE);
  if (env.HOUSE_TLS_ENABLED !== undefined && env.HOUSE_TLS_ENABLED !== '') {
    const storedTlsEnabled = storedSettings.HOUSE_TLS_ENABLED ?? String(HOUSE_OPERATIONAL_DEFAULTS.HOUSE_TLS_ENABLED);
    if (String(storedTlsEnabled).toLowerCase() === String(HOUSE_OPERATIONAL_DEFAULTS.HOUSE_TLS_ENABLED)) {
      legacyUpdates.server_https_enabled = parseBooleanSetting(env.HOUSE_TLS_ENABLED, 'HOUSE_TLS_ENABLED');
    }
  } else if (legacyTlsEnabled) {
    const storedTlsEnabled = storedSettings.HOUSE_TLS_ENABLED ?? String(HOUSE_OPERATIONAL_DEFAULTS.HOUSE_TLS_ENABLED);
    if (String(storedTlsEnabled).toLowerCase() === String(HOUSE_OPERATIONAL_DEFAULTS.HOUSE_TLS_ENABLED)) {
      legacyUpdates.server_https_enabled = true;
    }
  }
  if (env.HOUSE_COOKIE_SECURE !== undefined && env.HOUSE_COOKIE_SECURE !== '') {
    const storedSecureCookies = storedSettings.HOUSE_COOKIE_SECURE ?? String(HOUSE_OPERATIONAL_DEFAULTS.HOUSE_COOKIE_SECURE);
    if (String(storedSecureCookies).toLowerCase() === String(HOUSE_OPERATIONAL_DEFAULTS.HOUSE_COOKIE_SECURE)) {
      legacyUpdates.server_secure_cookies = parseBooleanSetting(env.HOUSE_COOKIE_SECURE, 'HOUSE_COOKIE_SECURE');
    }
  }
  if (Object.keys(legacyUpdates).length) settingsStore.update(legacyUpdates);
  const settings = settingsStore.get();
  // Populate process.env only when no explicit deployment override was supplied.
  for (const [key, value] of Object.entries({
    HOUSE_HOST: settings.server_bind_address,
    HOUSE_PORT: settings.server_port,
    HOUSE_TLS_ENABLED: settings.server_https_enabled,
    HOUSE_COOKIE_SECURE: settings.server_secure_cookies,
    HOUSE_TLS_KEY_FILE: settings.server_tls_key_file,
    HOUSE_TLS_CERT_FILE: settings.server_tls_cert_file,
    HOUSE_CONVERSATION_TURN_TIMEOUT_MS: settings.conversation_turn_timeout_ms,
    HOUSE_TIME_ZONE: settings.time_zone,
    HOUSE_INFERENCE_IDLE_TIMEOUT_MS: settings.inference_idle_timeout_ms,
    HOUSE_DREAMING_STAGE_TIMEOUT_MS: settings.dreaming_stage_timeout_ms,
    HOUSE_MAX_CONCURRENT_INFERENCE: settings.max_concurrent_inference,
    HOUSE_INFERENCE_CONTEXT_LENGTH: settings.inference_context_length,
    HOUSE_INFERENCE_FLASH_ATTENTION: settings.inference_flash_attention,
    HOUSE_INFERENCE_KV_CACHE_TYPE: settings.inference_kv_cache_type,
    HOUSE_INFERENCE_NUM_PARALLEL: settings.inference_num_parallel_requests,
    HOUSE_INFERENCE_MODELS: settings.inference_model_store_directory,
    HOUSE_TERMINAL_HUD_ENABLED: settings.terminal_hud_enabled,
    HOUSE_TERMINAL_HUD_LAYOUT: settings.terminal_hud_layout,
    HOUSE_TERMINAL_HUD_SERVER_PANE_PERCENT: settings.terminal_hud_server_pane_percent,
    HOUSE_TERMINAL_HUD_REFRESH_MS: settings.terminal_hud_refresh_ms,
    HOUSE_TERMINAL_HUD_SCROLLBACK_LINES: settings.terminal_hud_scrollback_lines,
    HOUSE_TERMINAL_HUD_THEME: settings.terminal_hud_theme,
    HOUSE_TERMINAL_HUD_LOG_LEVEL: settings.terminal_hud_log_level,
    HOUSE_TERMINAL_HUD_TIMESTAMP_FORMAT: settings.terminal_hud_timestamp_format,
    HOUSE_TERMINAL_HUD_SHOW_CPU: settings.terminal_hud_show_cpu,
    HOUSE_TERMINAL_HUD_SHOW_MEMORY: settings.terminal_hud_show_memory,
    HOUSE_TERMINAL_HUD_SHOW_DISK: settings.terminal_hud_show_disk,
    HOUSE_TERMINAL_HUD_SHOW_GPU: settings.terminal_hud_show_gpu,
    HOUSE_TERMINAL_HUD_SHOW_VRAM: settings.terminal_hud_show_vram,
    HOUSE_TERMINAL_HUD_SHOW_GPU_TEMPERATURE: settings.terminal_hud_show_gpu_temperature,
    HOUSE_TERMINAL_HUD_SHOW_HEALTH: settings.terminal_hud_show_health,
    HOUSE_TERMINAL_HUD_SHOW_INFERENCE: settings.terminal_hud_show_inference,
    HOUSE_TERMINAL_HUD_SHOW_RESIDENT: settings.terminal_hud_show_resident,
    HOUSE_TERMINAL_HUD_SHOW_MODEL: settings.terminal_hud_show_model,
    HOUSE_TERMINAL_HUD_SHOW_RUNTIME: settings.terminal_hud_show_runtime,
    HOUSE_TERMINAL_HUD_SHOW_UPTIME: settings.terminal_hud_show_uptime,
  })) if (env[key] === undefined || env[key] === '') env[key] = String(value);
  // Listener code consumes canonical true/false strings; normalize equivalent
  // legacy environment values such as 1, yes, or on after validation.
  env.HOUSE_TLS_ENABLED = String(settings.server_https_enabled);
  env.HOUSE_COOKIE_SECURE = String(settings.server_secure_cookies);
  const secretStore = createHouseSecretStore({ ...options, configPath: paths.serverPath });
  return { ...paths, server, settings, settingsStore, secretStore };
}
