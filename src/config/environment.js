import { randomBytes } from 'node:crypto';
import { closeSync, chmodSync, existsSync, fchmodSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

export const HOUSE_OPERATIONAL_DEFAULTS = Object.freeze({
  HOUSE_CONVERSATION_TURN_TIMEOUT_MS: 0,
  HOUSE_INFERENCE_IDLE_TIMEOUT_MS: 30 * 60 * 1000,
  HOUSE_MAX_CONCURRENT_INFERENCE: 1,
  // Managed Ollama daemon settings. These are read only when House starts.
  HOUSE_INFERENCE_CONTEXT_LENGTH: 65_536,
  HOUSE_INFERENCE_FLASH_ATTENTION: true,
  HOUSE_INFERENCE_KV_CACHE_TYPE: 'q8_0',
  HOUSE_INFERENCE_NUM_PARALLEL: 4,
  // Empty means use House's default data/inference/models directory.
  HOUSE_INFERENCE_MODELS: '',
});

const SETTINGS_KEYS = Object.keys(HOUSE_OPERATIONAL_DEFAULTS);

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
      if (name === 'HOUSE_INFERENCE_MODELS' && quote === '"') {
        try { value = JSON.parse(value); }
        catch { throw new Error(`Invalid quoted model store path at ${filePath}:${index + 1}`); }
      } else {
        value = value.slice(1, -1);
        if (quote === '"') value = value.replace(/\\n/g, '\n').replace(/\\r/g, '\r');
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
  createPrivateFile(paths.serverPath, `# House owner credentials. Keep this file private.\nHOUSE_OWNER_API_KEY=${initialKey}\n`);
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
    const raw = env[key] !== undefined && env[key] !== ''
      ? env[key]
      : fileValues[key] ?? String(HOUSE_OPERATIONAL_DEFAULTS[key]);
    if (key === 'HOUSE_INFERENCE_FLASH_ATTENTION') {
      values[key] = parseBooleanSetting(raw, key);
    } else if (key === 'HOUSE_INFERENCE_KV_CACHE_TYPE') {
      values[key] = String(raw).trim().toLowerCase();
    } else if (key === 'HOUSE_INFERENCE_MODELS') {
      values[key] = String(raw).trim();
    } else {
      const value = Number(raw);
      if (!Number.isSafeInteger(value)) throw new Error(`Invalid integer for ${key} in House settings`);
      values[key] = value;
    }
  }
  validateOperationalSettings(values);
  return values;
}

function validateOperationalSettings(values) {
  const turn = values.HOUSE_CONVERSATION_TURN_TIMEOUT_MS;
  const idle = values.HOUSE_INFERENCE_IDLE_TIMEOUT_MS;
  const concurrent = values.HOUSE_MAX_CONCURRENT_INFERENCE;
  const contextLength = values.HOUSE_INFERENCE_CONTEXT_LENGTH;
  const parallel = values.HOUSE_INFERENCE_NUM_PARALLEL;
  const modelsDirectory = values.HOUSE_INFERENCE_MODELS;
  if (!Number.isSafeInteger(turn) || (turn !== 0 && turn < 1000) || turn > 24 * 60 * 60 * 1000)
    throw new TypeError('HOUSE_CONVERSATION_TURN_TIMEOUT_MS must be 0 (disabled) or between 1000 and 86400000');
  if (!Number.isSafeInteger(idle) || idle < 1000 || idle > 24 * 60 * 60 * 1000)
    throw new TypeError('HOUSE_INFERENCE_IDLE_TIMEOUT_MS must be between 1000 and 86400000');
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
  return values;
}

function writeOperationalSettings(settingsPath, updates) {
  const existing = readFileSync(settingsPath, 'utf8');
  const updateLines = new Map(Object.entries(updates).map(([key, value]) => [
    key,
    `${key}=${key === 'HOUSE_INFERENCE_MODELS' ? JSON.stringify(value) : value}`,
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
      conversation_turn_timeout_ms: settings.HOUSE_CONVERSATION_TURN_TIMEOUT_MS,
      inference_idle_timeout_ms: settings.HOUSE_INFERENCE_IDLE_TIMEOUT_MS,
      max_concurrent_inference: settings.HOUSE_MAX_CONCURRENT_INFERENCE,
      inference_context_length: settings.HOUSE_INFERENCE_CONTEXT_LENGTH,
      inference_flash_attention: settings.HOUSE_INFERENCE_FLASH_ATTENTION,
      inference_kv_cache_type: settings.HOUSE_INFERENCE_KV_CACHE_TYPE,
      inference_num_parallel_requests: settings.HOUSE_INFERENCE_NUM_PARALLEL,
      inference_model_store_directory: settings.HOUSE_INFERENCE_MODELS,
    };
  };
  const update = updates => {
    const mapped = {};
    if (updates.conversation_turn_timeout_ms !== undefined) mapped.HOUSE_CONVERSATION_TURN_TIMEOUT_MS = updates.conversation_turn_timeout_ms;
    if (updates.inference_idle_timeout_ms !== undefined) mapped.HOUSE_INFERENCE_IDLE_TIMEOUT_MS = updates.inference_idle_timeout_ms;
    if (updates.max_concurrent_inference !== undefined) mapped.HOUSE_MAX_CONCURRENT_INFERENCE = updates.max_concurrent_inference;
    if (updates.inference_context_length !== undefined) mapped.HOUSE_INFERENCE_CONTEXT_LENGTH = updates.inference_context_length;
    if (updates.inference_flash_attention !== undefined) mapped.HOUSE_INFERENCE_FLASH_ATTENTION = updates.inference_flash_attention;
    if (updates.inference_kv_cache_type !== undefined) mapped.HOUSE_INFERENCE_KV_CACHE_TYPE = updates.inference_kv_cache_type;
    if (updates.inference_num_parallel_requests !== undefined) mapped.HOUSE_INFERENCE_NUM_PARALLEL = updates.inference_num_parallel_requests;
    if (updates.inference_model_store_directory !== undefined) mapped.HOUSE_INFERENCE_MODELS = String(updates.inference_model_store_directory).trim();
    const current = readOperationalSettings(env, paths.settingsPath);
    validateOperationalSettings({ ...current, ...mapped });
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
  const settings = settingsStore.get();
  // Populate process.env only when no explicit deployment override was supplied.
  for (const [key, value] of Object.entries({
    HOUSE_CONVERSATION_TURN_TIMEOUT_MS: settings.conversation_turn_timeout_ms,
    HOUSE_INFERENCE_IDLE_TIMEOUT_MS: settings.inference_idle_timeout_ms,
    HOUSE_MAX_CONCURRENT_INFERENCE: settings.max_concurrent_inference,
    HOUSE_INFERENCE_CONTEXT_LENGTH: settings.inference_context_length,
    HOUSE_INFERENCE_FLASH_ATTENTION: settings.inference_flash_attention,
    HOUSE_INFERENCE_KV_CACHE_TYPE: settings.inference_kv_cache_type,
    HOUSE_INFERENCE_NUM_PARALLEL: settings.inference_num_parallel_requests,
    HOUSE_INFERENCE_MODELS: settings.inference_model_store_directory,
  })) if (env[key] === undefined || env[key] === '') env[key] = String(value);
  return { ...paths, server, settings, settingsStore };
}
