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
const args = [
  '--test',
  '--test-concurrency=1',
  ...(watch ? ['--watch'] : []),
  ...testFiles,
];
const result = spawnSync(process.execPath, args, { stdio: 'inherit' });
if (result.error) throw result.error;
process.exitCode = Number.isInteger(result.status) ? result.status : 1;
