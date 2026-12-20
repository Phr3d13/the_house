import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HouseFileLogger, shouldEnableHouseFileLogging } from '../src/diagnostics/file-logger.js';

function createConsoleTarget() {
  const calls = [];
  const target = Object.fromEntries(['log', 'info', 'warn', 'error', 'debug'].map(method => [
    method,
    (...args) => calls.push({ method, args }),
  ]));
  return { target, calls };
}

test('persistent House logging is disabled for tests but can be explicitly enabled', () => {
  assert.equal(shouldEnableHouseFileLogging({}), true);
  assert.equal(shouldEnableHouseFileLogging({ HOUSE_TEST_RUN: '1' }), false);
  assert.equal(shouldEnableHouseFileLogging({ NODE_TEST_CONTEXT: 'child-v8' }), false);
  assert.equal(shouldEnableHouseFileLogging({ HOUSE_TEST_RUN: '1', HOUSE_FILE_LOGGING: '1' }), true);
  assert.equal(shouldEnableHouseFileLogging({}, ['node', '--test', 'sample.test.js']), false);
});

test('House file logger preserves console output and writes server/inference logs separately', async t => {
  const root = await mkdtemp(join(tmpdir(), 'house-file-logs-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { target, calls } = createConsoleTarget();
  const logger = new HouseFileLogger({ directoryPath: root, consoleTarget: target });
  logger.install();
  t.after(() => logger.uninstall());

  target.log('House server started');
  target.error('Request failed:', new Error('example failure'));
  target.warn('[House inference daemon] model loaded');

  assert.equal(calls.length, 3);
  await logger.flush();
  const paths = logger.getPaths();
  const serverLog = await readFile(paths.server, 'utf8');
  const inferenceLog = await readFile(paths.inference, 'utf8');
  assert.match(serverLog, /House server started/);
  assert.match(serverLog, /example failure/);
  assert.match(inferenceLog, /model loaded/);
  assert.doesNotMatch(serverLog, /model loaded/);
});

test('House file logger redacts credentials and keeps logs private', async t => {
  const root = await mkdtemp(join(tmpdir(), 'house-file-log-secrets-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const logger = new HouseFileLogger({ directoryPath: root });
  assert.equal(logger.write('server', 'key=house_owner_01234567890123456789012345678901 api_key: "super-secret-value" HOUSE_OWNER_API_KEY=environment-secret house_user_session=browser-token'), true);
  await logger.flush();

  const paths = logger.getPaths();
  const content = await readFile(paths.server, 'utf8');
  assert.doesNotMatch(content, /house_owner_01234567890123456789012345678901/);
  assert.doesNotMatch(content, /super-secret-value/);
  assert.doesNotMatch(content, /environment-secret/);
  assert.doesNotMatch(content, /browser-token/);
  assert.match(content, /REDACTED/);

  if (process.platform !== 'win32') {
    assert.equal((await stat(logger.directoryPath)).mode & 0o777, 0o700);
    assert.equal((await stat(paths.server)).mode & 0o777, 0o600);
  }
});

test('House file logger rotates bounded logs and keeps recent entries', async t => {
  const root = await mkdtemp(join(tmpdir(), 'house-file-log-rotate-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const logger = new HouseFileLogger({
    directoryPath: root,
    // Timestamped records are about 43–44 bytes each. Keep the limit
    // below two records so every write rotates and the newest record is
    // asserted in the first rotated file.
    maxFileBytes: 80,
    rotatedFiles: 2,
  });

  logger.write('server', 'first line');
  logger.write('server', 'second line');
  logger.write('server', 'third line');
  logger.write('server', 'fourth line');
  await logger.flush();

  const paths = logger.getPaths();
  const current = await readFile(paths.server, 'utf8');
  const previous = await readFile(paths.server + '.1', 'utf8');
  assert.match(current, /fourth line/);
  assert.match(previous, /third line/);
  assert.doesNotMatch(current, /first line/);
});


test('House file logger exposes recent sanitized log history for the HUD', async t => {
  const root = await mkdtemp(join(tmpdir(), 'house-file-log-recent-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { target } = createConsoleTarget();
  const logger = new HouseFileLogger({ directoryPath: root, consoleTarget: target });
  logger.write('server', 'startup server message');
  logger.write('inference', 'model downloading', 'warn');
  logger.write('server', 'api_key="secret-value"');
  await logger.flush();

  const recent = logger.getRecentLogs({ limit: 10 });
  assert.equal(recent.length, 3);
  assert.deepEqual(recent.map(record => record.channel), ['server', 'inference', 'server']);
  assert.equal(recent[0].message, 'startup server message');
  assert.match(recent[2].message, /REDACTED/);
  assert.equal(recent[1].level, 'warn');
  assert.ok(recent.every(record => typeof record.timestamp === 'string'));
});
