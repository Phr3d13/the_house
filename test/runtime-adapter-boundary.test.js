import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const source = new URL('../src/', import.meta.url);

test('House Core selects its default runtime through the House adapter factory', async () => {
  const server = await readFile(new URL('server.js', source), 'utf8');
  const factory = await readFile(new URL('runtime/default-adapter.js', source), 'utf8');
  const implementation = await readFile(new URL('runtime/index.js', source), 'utf8');

  assert.match(server, /createDefaultRuntimeAdapter/);
  assert.doesNotMatch(server, /LettaRuntime|@letta-ai/);
  assert.match(factory, /import\(['"]\.\/index\.js['"]\)/);
  assert.match(implementation, /from ['"]@letta-ai\/letta-agent-sdk['"]/);
});

test('the default runtime factory does not eagerly load the Letta implementation', async () => {
  const factory = await readFile(new URL('runtime/default-adapter.js', source), 'utf8');
  assert.match(factory, /await import\(['"]\.\/index\.js['"]\)/);
  assert.doesNotMatch(factory, /^\s*import .*runtime\/index\.js/m);
});
