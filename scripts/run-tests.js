import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

async function collectTestFiles(directory) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...await collectTestFiles(absolute));
    } else if (entry.isFile() && entry.name.endsWith('.test.js')) {
      files.push(absolute);
    }
  }
  return files;
}

const testDirectory = path.resolve('test');
const testFiles = (await collectTestFiles(testDirectory)).sort();
if (testFiles.length === 0) {
  throw new Error('No *.test.js files were found under ./test');
}

const watch = process.argv.includes('--watch');
const timings = process.argv.includes('--timings');
// Test files run in isolated Node workers. Two workers reduce CI wall time
// without saturating the runner with the resource-heavy integration fixtures.
const testConcurrency = Number(process.env.HOUSE_TEST_CONCURRENCY || 2);
if (!Number.isSafeInteger(testConcurrency) || testConcurrency < 1 || testConcurrency > 8) {
  throw new TypeError('HOUSE_TEST_CONCURRENCY must be an integer between 1 and 8');
}
const testTimeoutMs = Number(process.env.HOUSE_TEST_CASE_TIMEOUT_MS || 60_000);
if (!Number.isSafeInteger(testTimeoutMs) || testTimeoutMs < 1000 || testTimeoutMs > 15 * 60 * 1000) {
  throw new TypeError('HOUSE_TEST_CASE_TIMEOUT_MS must be an integer between 1000ms and 900000ms');
}
const args = [
  '--test',
  `--test-concurrency=${testConcurrency}`,
  `--test-timeout=${testTimeoutMs}`,
  ...(timings ? ['--test-reporter=spec'] : []),
  ...(watch ? ['--watch'] : []),
  ...testFiles,
];
// A broken synchronization gate must not leave `npm test` waiting forever.
const timeoutMs = Number(process.env.HOUSE_TEST_SUITE_TIMEOUT_MS || 15 * 60 * 1000);
if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000) {
  throw new TypeError('HOUSE_TEST_SUITE_TIMEOUT_MS must be an integer of at least 1000ms');
}
const result = spawnSync(process.execPath, args, {
  stdio: 'inherit',
  timeout: timeoutMs,
  killSignal: 'SIGTERM',
  // The test suite must never start or stop a developer's live inference daemon.
  // Supervisor behavior is covered with isolated child-process fakes.
  env: { ...process.env, HOUSE_INFERENCE_MODE: 'external', HOUSE_TEST_RUN: '1' },
});
if (result.error?.code === 'ETIMEDOUT') {
  console.error(`Test suite exceeded its ${timeoutMs}ms safety timeout.`);
  process.exitCode = 124;
} else if (result.error) {
  throw result.error;
} else {
  process.exitCode = Number.isInteger(result.status) ? result.status : 1;
}
