import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createModelStoreTriager } from '../src/inference/model-store-triage.js';

async function createStore(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'house-model-store-triage-'));
  const blobs = path.join(root, 'blobs');
  const manifestPath = path.join(
    root, 'manifests', 'registry.ollama.ai', 'library', 'test-model', 'latest',
  );
  await mkdir(blobs, { recursive: true });
  await mkdir(path.dirname(manifestPath), { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, blobs, manifestPath };
}

const digest = 'a'.repeat(64);
const blobName = 'sha256-' + digest;

test('model store triage separates resumable partial downloads from orphan blobs', async (t) => {
  const store = await createStore(t);
  await writeFile(store.manifestPath, JSON.stringify({
    schemaVersion: 2,
    config: { digest: 'sha256:' + digest, size: 100, mediaType: 'application/vnd.ollama.image.model' },
    layers: [],
  }));
  await writeFile(path.join(store.blobs, blobName + '-partial'), Buffer.alloc(100));
  await writeFile(path.join(store.blobs, blobName + '-partial-0'), JSON.stringify({
    N: 0, Offset: 0, Size: 100, Completed: 40,
  }));
  const unrelatedDigest = 'b'.repeat(64);
  await writeFile(path.join(store.blobs, 'sha256-' + unrelatedDigest), Buffer.alloc(7));

  const historyPath = path.join(store.root, 'managed-model-pulls.json');
  await writeFile(historyPath, JSON.stringify({
    version: 1,
    jobs: [{
      id: 'pull-1',
      model: 'test-model:latest',
      status: 'failed',
      created_at: '2026-12-15T10:00:00.000Z',
      finished_at: '2026-12-15T10:05:00.000Z',
      progress: { status: 'downloading', digest: 'sha256:' + digest, total: 100, completed: 40 },
      error: 'Simulated interrupted pull',
    }],
  }));

  const before = (await readdir(store.blobs)).sort();
  const triage = await createModelStoreTriager({
    storeDirectory: store.root,
    pullHistoryPath: historyPath,
  })();
  const after = (await readdir(store.blobs)).sort();

  assert.deepEqual(after, before, 'triage must not modify the model store');
  assert.equal(triage.available, true);
  assert.equal(triage.read_only, true);
  assert.equal(triage.scan_method.blob_contents_read, false);
  assert.equal(triage.summary.partial_download_group_count, 1);
  assert.equal(triage.summary.unreferenced_blob_count, 1,
    'partial files are not counted as ordinary orphan blobs');
  assert.equal(triage.summary.missing_blob_reference_count, 1);

  const partial = triage.evidence.partial_downloads[0];
  assert.equal(partial.digest, 'sha256:' + digest);
  assert.equal(partial.local_state_status, 'structurally_consistent_candidate');
  assert.equal(partial.completed_bytes, 40);
  assert.equal(partial.declared_total_bytes, 100);
  assert.equal(partial.house_pull_jobs[0].model, 'test-model:latest');
  assert.equal(partial.house_pull_jobs[0].status, 'failed');

  const missing = triage.evidence.missing_blobs[0];
  assert.equal(missing.partial_download.local_state_status, 'structurally_consistent_candidate');
  const hypothesis = triage.hypotheses.find(item => item.id === 'resumable_partial_download_artifacts');
  assert.ok(hypothesis);
  assert.match(hypothesis.interpretation, /not, by themselves, evidence of corruption/i);
});

test('model store triage marks malformed partial sidecars without deleting them', async (t) => {
  const store = await createStore(t);
  await writeFile(path.join(store.blobs, blobName + '-partial'), Buffer.alloc(100));
  const sidecarPath = path.join(store.blobs, blobName + '-partial-0');
  await writeFile(sidecarPath, '{"N":0,"Offset":0,"Size":100,"Completed":not-json');

  const beforeNames = (await readdir(store.blobs)).sort();
  const beforeContents = await readFile(sidecarPath, 'utf8');
  const triage = await createModelStoreTriager({ storeDirectory: store.root })();
  const afterNames = (await readdir(store.blobs)).sort();
  const afterContents = await readFile(sidecarPath, 'utf8');

  assert.deepEqual(afterNames, beforeNames);
  assert.equal(afterContents, beforeContents);
  const partial = triage.evidence.partial_downloads[0];
  assert.equal(partial.local_state_status, 'malformed_sidecar_metadata');
  assert.equal(partial.malformed_sidecar_count, 1);
});


test('model store triage redacts credential assignments from retained logs', async (t) => {
  const store = await createStore(t);
  const logs = path.join(store.root, 'logs');
  await mkdir(logs, { recursive: true });
  await writeFile(path.join(logs, 'inference.log'),
    'downloading sha256:abcdef HOUSE_OLLAMADB_API_KEY=do-not-leak-this-value {"HOUSE_OLLAMADB_API_KEY":"json-secret-value"}\n');

  const triage = await createModelStoreTriager({
    storeDirectory: store.root,
    logDirectory: logs,
  })();

  const serialized = JSON.stringify(triage.evidence.startup_and_filesystem_log_lines);
  assert.ok(serialized.includes('[REDACTED]'));
  assert.doesNotMatch(serialized, /do-not-leak-this-value/);
  assert.doesNotMatch(serialized, /json-secret-value/);
});
