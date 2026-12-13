import { randomBytes } from 'node:crypto';
import { closeSync, chmodSync, existsSync, fchmodSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

export const HOUSE_OPERATIONAL_DEFAULTS = Object.freeze({
  HOUSE_CONVERSATION_TURN_TIMEOUT_MS: 0,
  HOUSE_INFERENCE_IDLE_TIMEOUT_MS: 30 * 60 * 1000,
  HOUSE_MAX_CONCURRENT_INFERENCE: 1,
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
      value = value.slice(1, -1);
      if (quote === '"') value = value.replace(/\\n/g, '\n').replace(/\\r/g, '\r');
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
    '# House operational settings. Values are milliseconds unless noted.',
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

function readOperationalSettings(env, settingsPath) {
  const fileValues = parseEnvironmentFile(readFileSync(settingsPath, 'utf8'), settingsPath);
  const values = {};
  for (const key of SETTINGS_KEYS) {
    const raw = env[key] ?? fileValues[key] ?? String(HOUSE_OPERATIONAL_DEFAULTS[key]);
    const value = Number(raw);
    if (!Number.isSafeInteger(value)) throw new Error(`Invalid integer for ${key} in House settings`);
    values[key] = value;
  }
  validateOperationalSettings(values);
  return values;
}

function validateOperationalSettings(values) {
  const turn = values.HOUSE_CONVERSATION_TURN_TIMEOUT_MS;
  const idle = values.HOUSE_INFERENCE_IDLE_TIMEOUT_MS;
  const concurrent = values.HOUSE_MAX_CONCURRENT_INFERENCE;
  if (!Number.isSafeInteger(turn) || (turn !== 0 && turn < 1000) || turn > 24 * 60 * 60 * 1000)
    throw new TypeError('HOUSE_CONVERSATION_TURN_TIMEOUT_MS must be 0 (disabled) or between 1000 and 86400000');
  if (!Number.isSafeInteger(idle) || idle < 1000 || idle > 24 * 60 * 60 * 1000)
    throw new TypeError('HOUSE_INFERENCE_IDLE_TIMEOUT_MS must be between 1000 and 86400000');
  if (!Number.isSafeInteger(concurrent) || concurrent < 1 || concurrent > 16)
    throw new TypeError('HOUSE_MAX_CONCURRENT_INFERENCE must be between 1 and 16');
  return values;
}

function writeOperationalSettings(settingsPath, updates) {
  const existing = readFileSync(settingsPath, 'utf8');
  const updateLines = new Map(Object.entries(updates).map(([key, value]) => [key, `${key}=${value}`]));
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
    };
  };
  const update = updates => {
    const mapped = {};
    if (updates.conversation_turn_timeout_ms !== undefined) mapped.HOUSE_CONVERSATION_TURN_TIMEOUT_MS = updates.conversation_turn_timeout_ms;
    if (updates.inference_idle_timeout_ms !== undefined) mapped.HOUSE_INFERENCE_IDLE_TIMEOUT_MS = updates.inference_idle_timeout_ms;
    if (updates.max_concurrent_inference !== undefined) mapped.HOUSE_MAX_CONCURRENT_INFERENCE = updates.max_concurrent_inference;
    validateOperationalSettings({
      HOUSE_CONVERSATION_TURN_TIMEOUT_MS: mapped.HOUSE_CONVERSATION_TURN_TIMEOUT_MS ?? Number(env.HOUSE_CONVERSATION_TURN_TIMEOUT_MS ?? HOUSE_OPERATIONAL_DEFAULTS.HOUSE_CONVERSATION_TURN_TIMEOUT_MS),
      HOUSE_INFERENCE_IDLE_TIMEOUT_MS: mapped.HOUSE_INFERENCE_IDLE_TIMEOUT_MS ?? Number(env.HOUSE_INFERENCE_IDLE_TIMEOUT_MS ?? HOUSE_OPERATIONAL_DEFAULTS.HOUSE_INFERENCE_IDLE_TIMEOUT_MS),
      HOUSE_MAX_CONCURRENT_INFERENCE: mapped.HOUSE_MAX_CONCURRENT_INFERENCE ?? Number(env.HOUSE_MAX_CONCURRENT_INFERENCE ?? HOUSE_OPERATIONAL_DEFAULTS.HOUSE_MAX_CONCURRENT_INFERENCE),
    });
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
  })) if (env[key] === undefined || env[key] === '') env[key] = String(value);
  return { ...paths, server, settings, settingsStore };
}
