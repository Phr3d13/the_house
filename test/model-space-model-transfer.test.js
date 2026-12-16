import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createModelTransferPlan, resolveModelTransferBlob } from '../src/model-space/model-transfer.js';

function digest(value) {
  return 'sha256:' + createHash('sha256').update(value).digest('hex');
}

async function createStore(t) {
  const root = await mkdtemp(join(tmpdir(), 'house-model-transfer-'));
  await mkdir(join(root, 'blobs'), { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('Model Space transfer plan includes only verified manifest-referenced blobs', async t => {
  const root = await createStore(t);
  const config = Buffer.from('{"model_format":"gguf"}');
  const weights = Buffer.from('model weights');
  const configDigest = digest(config);
  const weightsDigest = digest(weights);
  await writeFile(join(root, 'blobs', 'sha256-' + configDigest.slice(7)), config);
  await writeFile(join(root, 'blobs', 'sha256-' + weightsDigest.slice(7)), weights);
  await mkdir(join(root, 'manifests-v2', 'ollama.com', 'library', 'qwen3'), { recursive: true });
  const manifest = {
    schemaVersion: 2,
    mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
    config: { mediaType: 'application/vnd.docker.container.image.v1+json', digest: configDigest, size: config.length },
    layers: [{ mediaType: 'application/vnd.ollama.image.model', digest: weightsDigest, size: weights.length }],
  };
  const raw = Buffer.from(JSON.stringify(manifest));
  await writeFile(join(root, 'manifests-v2', 'ollama.com', 'library', 'qwen3', '4b'), raw);

  const plan = await createModelTransferPlan(root, 'qwen3:4b');
  assert.equal(plan.model, 'qwen3:4b');
  assert.equal(plan.manifest_path, 'manifests-v2/ollama.com/library/qwen3/4b');
  assert.equal(plan.manifest_sha256, createHash('sha256').update(raw).digest('hex'));
  assert.deepEqual(Buffer.from(plan.manifest_content_base64, 'base64'), raw);
  assert.deepEqual(plan.blobs, [
    { digest: configDigest, size_bytes: config.length },
    { digest: weightsDigest, size_bytes: weights.length },
  ].sort((a, b) => a.digest.localeCompare(b.digest)));
  assert.equal(plan.total_bytes, config.length + weights.length);
});

test('Model Space transfer plan follows nested manifest-list child references', async t => {
  const root = await createStore(t);
  const childConfig = Buffer.from('child config');
  const childWeights = Buffer.from('child weights');
  const childConfigDigest = digest(childConfig);
  const childWeightsDigest = digest(childWeights);
  const child = {
    schemaVersion: 2,
    mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
    config: { digest: childConfigDigest, size: childConfig.length },
    layers: [{ digest: childWeightsDigest, size: childWeights.length }],
  };
  const childBytes = Buffer.from(JSON.stringify(child));
  const childDigest = digest(childBytes);
  for (const [blobDigest, bytes] of [
    [childConfigDigest, childConfig],
    [childWeightsDigest, childWeights],
    [childDigest, childBytes],
  ]) {
    await writeFile(join(root, 'blobs', 'sha256-' + blobDigest.slice(7)), bytes);
  }
  const parent = {
    schemaVersion: 2,
    mediaType: 'application/vnd.ollama.manifest.list.v2+json',
    manifests: [{ mediaType: 'application/vnd.ollama.manifest.v2+json', digest: childDigest }],
  };
  await mkdir(join(root, 'manifests', 'registry.ollama.ai', 'library', 'test-model'), { recursive: true });
  await writeFile(
    join(root, 'manifests', 'registry.ollama.ai', 'library', 'test-model', 'latest'),
    JSON.stringify(parent),
  );

  const plan = await createModelTransferPlan(root, 'test-model');
  assert.deepEqual(plan.blobs.map(blob => blob.digest).sort(), [
    childConfigDigest, childDigest, childWeightsDigest,
  ].sort());
  assert.equal(plan.total_bytes, childConfig.length + childBytes.length + childWeights.length);
});

test('Model Space transfer rejects unsafe model names, invalid digests, and escaping symlinks', async t => {
  const root = await createStore(t);
  await assert.rejects(createModelTransferPlan(root, '../private'), { code: 'INVALID_MODEL_NAME' });
  await assert.rejects(resolveModelTransferBlob(root, 'sha256-not-a-digest'));

  const outside = join(root, '..', 'outside-model-blob');
  await writeFile(outside, 'outside');
  await symlink(outside, join(root, 'blobs', 'sha256-' + 'a'.repeat(64)));
  await assert.rejects(resolveModelTransferBlob(root, 'sha256:' + 'a'.repeat(64)), /outside its root/);
  await rm(outside, { force: true });
});
