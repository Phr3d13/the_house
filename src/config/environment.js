import { readFileSync, statSync, chmodSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

/**
 * Load House's optional private environment file before server instances are
 * constructed. Explicit process environment values take precedence.
 *
 * Default: ~/.config/the-house/server.env
 * Override: HOUSE_CONFIG_FILE=/absolute/path/to/server.env
 */
export function loadHouseEnvironment(options = {}) {
  const env = options.env ?? process.env;
  const configPath = resolve(
    options.configPath ?? env.HOUSE_CONFIG_FILE ?? join(homedir(), '.config', 'the-house', 'server.env'),
  );

  let fileStat;
  try {
    fileStat = statSync(configPath);
  } catch (error) {
    if (error.code === 'ENOENT') return { loaded: false, configPath, reason: 'not-found' };
    throw new Error(`Unable to inspect House environment file at ${configPath}: ${error.message}`, { cause: error });
  }
  if (!fileStat.isFile()) throw new Error(`House environment config must be a regular file: ${configPath}`);
  if (process.platform !== 'win32' && (fileStat.mode & 0o077) !== 0) {
    // This file may contain the owner API key and provider credentials.
    // Repair permissive POSIX mode bits before loading any secrets.
    try {
      chmodSync(configPath, 0o600);
    } catch (error) {
      throw new Error(`House environment file permissions could not be secured at ${configPath}: ${error.message}`, { cause: error });
    }
    const securedStat = statSync(configPath);
    if ((securedStat.mode & 0o077) !== 0) {
      throw new Error(`House environment file remains accessible by group or others: ${configPath}`);
    }
  }

  let contents;
  try {
    contents = readFileSync(configPath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return { loaded: false, configPath, reason: 'not-found' };
    throw new Error(`Unable to read House environment file at ${configPath}: ${error.message}`, { cause: error });
  }

  let loaded = 0;
  for (const [index, rawLine] of contents.split(/\r?\n/).entries()) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    const match = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match) {
      throw new Error(`Invalid House environment entry at ${configPath}:${index + 1}`);
    }

    const [, name] = match;
    let value = match[2].trim();
    const quote = value[0];
    if ((quote === '"' && value.endsWith('"')) || (quote === "'" && value.endsWith("'"))) {
      value = value.slice(1, -1);
      if (quote === '"') value = value.replace(/\\n/g, '\n').replace(/\\r/g, '\r');
    } else {
      value = value.replace(/\s+#.*$/, '').trim();
    }

    // A non-empty process environment value is an explicit deployment
    // override; never silently replace it with a file value.
    if (env[name] === undefined || env[name] === '') {
      env[name] = value;
      loaded++;
    }
  }

  return { loaded: true, configPath, loadedVariables: loaded };
}
