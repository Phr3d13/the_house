import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const clientModulePaths = [
  fileURLToPath(new URL("../../src/ui/client.js", import.meta.url)),
  fileURLToPath(new URL("../../src/ui/owner-admin-pages.js", import.meta.url)),
];

test('browser client and owner-admin modules parse before the UI attempts startup', () => {
  for (const modulePath of clientModulePaths) {
    const result = spawnSync(process.execPath, ['--check', modulePath], {
      encoding: 'utf8',
    });

    const diagnostic = [result.stdout, result.stderr].filter(Boolean).join('\\n').trim();
    assert.equal(result.error, undefined, diagnostic || result.error?.message);
    assert.equal(result.status, 0, diagnostic || (modulePath + ' failed its syntax check.'));
  }
});
