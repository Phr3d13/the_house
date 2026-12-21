import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const clientModulePath = fileURLToPath(new URL('../../src/ui/client.js', import.meta.url));

test('browser client module parses before the UI attempts startup', () => {
  const result = spawnSync(process.execPath, ['--check', clientModulePath], {
    encoding: 'utf8',
  });

  const diagnostic = [result.stdout, result.stderr].filter(Boolean).join('\n').trim();
  assert.equal(result.error, undefined, diagnostic || result.error?.message);
  assert.equal(result.status, 0, diagnostic || 'The browser client module failed its syntax check.');
});
