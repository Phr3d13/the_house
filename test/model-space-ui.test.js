import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
const client = await readFile(new URL('../src/ui/client.js', import.meta.url), 'utf8');

test('owner navigation exposes the Model Space administration panel', () => {
  assert.match(html, /id="modelSpaceBtn" hidden/);
  assert.match(html, /id="modelSpaceModal"/);
  assert.match(html, /id="modelSpaceEnrollmentKeyForm"/);
  assert.match(html, /id="modelSpaceEnrollmentSecret"/);
  assert.match(html, /id="modelSpaceNodeList"/);
  assert.match(client, /"modelSpaceBtn"/);
});

test('Model Space UI creates one-time keys and never persists the raw secret in the inventory', () => {
  assert.match(client, /async function createModelSpaceEnrollmentKey/);
  assert.match(client, /modelSpaceEnrollmentSecretValue/);
  assert.match(html, /House stores only its hash/);
  assert.match(client, /model-space\/enrollment-keys/);
  assert.match(client, /copyModelSpaceEnrollmentKey/);
});

test('Model Space worker controls support pause, resume, and credential revocation', () => {
  assert.match(client, /async function setModelSpaceNodeAction/);
  assert.match(client, /"enable", "disable", "revoke"/);
  assert.match(client, /Enable worker/);
  assert.match(client, /house-worker run.*reconnect/);
  assert.match(client, /Revoke access/);
  assert.match(client, /Worker credential revoked/);
});
