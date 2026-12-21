import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const [html, client] = await Promise.all([
  readFile(new URL('../index.html', import.meta.url), 'utf8'),
  readFile(new URL('../src/ui/client.js', import.meta.url), 'utf8'),
]);

test('Model Manager renders retained pull attempts with same-tag retry actions', () => {
  assert.match(html, /id="managedModelPullHistory"/);
  assert.match(html, /id="managedModelPullHistoryList"/);
  assert.match(client, /managedModelPullJobs = Array\.isArray\(status\.jobs\)/);
  assert.match(client, /\["failed", "cancelled", "interrupted"\]\.includes\(job\.status\)/);
  assert.match(client, /void startManagedModelPull\(latest\.model\)/);
  assert.match(client, /slice\(0, 10\)/);
});
