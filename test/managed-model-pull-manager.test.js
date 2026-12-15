import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ManagedModelPullManager } from '../src/inference/managed-model-pull-manager.js';

const endpoint = { baseUrl: 'http://127.0.0.1:11434' };

async function createDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(), 'house-managed-pull-jobs-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function waitForJob(manager, id, predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const job = await manager.getJob(id);
    if (predicate(job)) return job;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('Timed out waiting for managed model pull job state');
}

test('managed pull consumes Ollama progress as a persisted House-owned job', async t => {
  const directory = await createDirectory(t);
  const persistencePath = join(directory, 'pulls.json');
  const manager = new ManagedModelPullManager({
    persistencePath,
    getEndpoint: () => endpoint,
    fetchImpl: async () => new Response(
      '{"status":"pulling manifest"}\n' +
      '{"status":"downloading","digest":"sha256:abc","total":100,"completed":75}\n' +
      '{"status":"success"}\n',
      { headers: { 'Content-Type': 'application/x-ndjson' } },
    ),
  });

  const started = await manager.start('qwen3:4b');
  assert.match(started.id, /^[0-9a-f-]{36}$/);
  const completed = await waitForJob(manager, started.id, job => job?.status === 'succeeded');
  assert.equal(completed.model, 'qwen3:4b');
  assert.equal(completed.progress.status, 'success');
  assert.equal(completed.progress.digest, 'sha256:abc');

  let persisted;
  const persistDeadline = Date.now() + 3000;
  while (Date.now() < persistDeadline) {
    try {
      persisted = JSON.parse(await readFile(persistencePath, 'utf8'));
      if (persisted.jobs?.[0]?.id === started.id && persisted.jobs[0].status === 'succeeded') break;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(persisted?.version, 1);
  assert.equal(persisted?.jobs?.[0]?.id, started.id);
  assert.equal(persisted?.jobs?.[0]?.status, 'succeeded');

  const status = await manager.getStatus();
  assert.equal(status.active_job, null);
  assert.equal(status.latest_job.status, 'succeeded');
});

test('Ollama digest errors are retained verbatim on the failed job', async t => {
  const directory = await createDirectory(t);
  const digestError = 'digest mismatch, file must be downloaded again: want sha256:expected, got sha256:actual';
  const manager = new ManagedModelPullManager({
    persistencePath: join(directory, 'pulls.json'),
    getEndpoint: () => endpoint,
    fetchImpl: async () => new Response(
      '{"error":' + JSON.stringify(digestError) + '}\n',
      { headers: { 'Content-Type': 'application/x-ndjson' } },
    ),
  });

  const started = await manager.start('qwen3:32b');
  const failed = await waitForJob(manager, started.id, job => job?.status === 'failed');
  assert.equal(failed.error, digestError);
});

test('a failed managed pull can be retried for the same model without replacing its history', async t => {
  const directory = await createDirectory(t);
  let attempts = 0;
  const manager = new ManagedModelPullManager({
    persistencePath: join(directory, 'pulls.json'),
    getEndpoint: () => endpoint,
    fetchImpl: async () => {
      attempts += 1;
      if (attempts === 1) {
        return new Response('{"error":"temporary registry connection failure"}\n', {
          headers: { 'Content-Type': 'application/x-ndjson' },
        });
      }
      return new Response(
        '{"status":"downloading","digest":"sha256:retry","total":100,"completed":100}\n' +
        '{"status":"success"}\n',
        { headers: { 'Content-Type': 'application/x-ndjson' } },
      );
    },
  });

  const first = await manager.start('qwen3.8:27b-q4_K_M');
  const failed = await waitForJob(manager, first.id, job => job?.status === 'failed');
  assert.match(failed.error, /temporary registry connection failure/);

  const retry = await manager.start(failed.model);
  assert.notEqual(retry.id, first.id);
  assert.equal(retry.model, first.model);
  const succeeded = await waitForJob(manager, retry.id, job => job?.status === 'succeeded');
  assert.equal(succeeded.progress.status, 'success');

  const status = await manager.getStatus();
  assert.equal(status.jobs.length, 2);
  assert.equal(status.jobs[0].id, retry.id);
  assert.equal(status.jobs[0].status, 'succeeded');
  assert.equal(status.jobs[1].id, first.id);
  assert.equal(status.jobs[1].status, 'failed');
  assert.match(status.jobs[1].error, /temporary registry connection failure/);
});

test('a House restart marks interrupted pulls and preserves retry guidance', async t => {
  const directory = await createDirectory(t);
  const persistencePath = join(directory, 'nested', 'pulls.json');
  await mkdir(join(directory, 'nested'), { recursive: true });
  await writeFile(persistencePath, JSON.stringify({
    version: 1,
    jobs: [{
      id: 'previous-job',
      model: 'qwen3:32b',
      status: 'pulling',
      created_at: '2026-12-15T10:00:00.000Z',
      updated_at: '2026-12-15T10:05:00.000Z',
      finished_at: null,
      progress: { status: 'downloading', digest: 'sha256:abc', total: 1000, completed: 400 },
      error: null,
    }],
  }));

  const manager = new ManagedModelPullManager({
    persistencePath,
    getEndpoint: () => endpoint,
    fetchImpl: async () => new Response(
      '{"status":"downloading","total":100,"completed":100}\n' +
      '{"status":"success"}\n',
      { headers: { 'Content-Type': 'application/x-ndjson' } },
    ),
  });
  const status = await manager.getStatus();
  assert.equal(status.active_job, null);
  assert.equal(status.latest_job.status, 'interrupted');
  assert.match(status.latest_job.error, /partial model data is retained/);

  const retried = await manager.start('qwen3:32b');
  assert.notEqual(retried.id, 'previous-job');
  const completed = await waitForJob(manager, retried.id, job => job?.status === 'succeeded');
  assert.equal(completed.model, 'qwen3:32b');

  const afterRetry = await manager.getStatus();
  assert.equal(afterRetry.jobs[0].id, retried.id);
  assert.equal(afterRetry.jobs[0].status, 'succeeded');
  assert.equal(afterRetry.jobs[1].id, 'previous-job');
  assert.equal(afterRetry.jobs[1].status, 'interrupted');

  const persisted = JSON.parse(await readFile(persistencePath, 'utf8'));
  assert.equal(persisted.jobs[0].id, retried.id);
  assert.equal(persisted.jobs[0].status, 'succeeded');
  assert.equal(persisted.jobs[1].status, 'interrupted');
});

test('a cancelled pull can be retried for the same tag while both attempts remain in history', async t => {
  const directory = await createDirectory(t);
  let requestCount = 0;
  let firstRequestStarted;
  let shutdownRequestStarted;
  const firstStarted = new Promise(resolve => { firstRequestStarted = resolve; });
  const shutdownStarted = new Promise(resolve => { shutdownRequestStarted = resolve; });
  const manager = new ManagedModelPullManager({
    persistencePath: join(directory, 'pulls.json'),
    getEndpoint: () => endpoint,
    fetchImpl: async (_url, options) => {
      requestCount += 1;
      if (requestCount === 2) {
        return new Response(
          '{"status":"downloading","digest":"sha256:resumed","total":100,"completed":100}\n' +
          '{"status":"success"}\n',
          { headers: { 'Content-Type': 'application/x-ndjson' } },
        );
      }
      if (requestCount === 1) firstRequestStarted();
      if (requestCount === 3) shutdownRequestStarted();
      const stream = new ReadableStream({
        start(controller) {
          options.signal.addEventListener('abort', () => {
            controller.error(new DOMException('The operation was aborted', 'AbortError'));
          }, { once: true });
        },
      });
      return new Response(stream, { headers: { 'Content-Type': 'application/x-ndjson' } });
    },
  });

  const started = await manager.start('qwen3:32b');
  await firstStarted;
  const cancelling = await manager.cancel(started.id);
  assert.equal(cancelling.status, 'cancelling');
  const cancelled = await waitForJob(manager, started.id, job => job?.status === 'cancelled');
  assert.match(cancelled.error, /partial model data/);

  const retried = await manager.start(cancelled.model);
  assert.notEqual(retried.id, started.id);
  const succeeded = await waitForJob(manager, retried.id, job => job?.status === 'succeeded');
  assert.equal(succeeded.model, started.model);

  let status = await manager.getStatus();
  assert.equal(status.jobs[0].id, retried.id);
  assert.equal(status.jobs[0].status, 'succeeded');
  assert.equal(status.jobs[1].id, started.id);
  assert.equal(status.jobs[1].status, 'cancelled');

  const next = await manager.start('qwen3:32b');
  await shutdownStarted;
  const shutdownStatus = await manager.stopAll({ timeoutMs: 2000 });
  assert.equal(shutdownStatus.latest_job.id, next.id);
  assert.equal(shutdownStatus.latest_job.status, 'cancelled');
  assert.equal(shutdownStatus.active_job, null);
  status = await manager.getStatus();
  assert.equal(status.jobs.length, 3);
  assert.deepEqual(status.jobs.map(job => job.id), [next.id, retried.id, started.id]);
});


test('a stalled Ollama progress stream fails visibly with a retryable diagnostic', async t => {
  const directory = await createDirectory(t);
  const events = [];
  const manager = new ManagedModelPullManager({
    persistencePath: join(directory, 'pulls.json'),
    getEndpoint: () => endpoint,
    progressStallTimeoutMs: 30,
    onEvent: event => events.push(event),
    fetchImpl: async () => {
      // Deliberately delay endpoint setup longer than the stall timeout. The
      // inactivity clock must not run until the response reader is available.
      await new Promise(resolve => setTimeout(resolve, 60));
      let firstProgressTimer = null;
      let heartbeat = null;
      return new Response(new ReadableStream({
        start(controller) {
          const chunk = new TextEncoder().encode(
            '{"status":"downloading","total":1000,"completed":25}\n',
          );
          firstProgressTimer = setTimeout(() => {
            try {
              controller.enqueue(chunk);
              heartbeat = setInterval(() => {
                try { controller.enqueue(chunk); } catch { clearInterval(heartbeat); }
              }, 5);
            } catch {}
          }, 10);
        },
        cancel() {
          clearTimeout(firstProgressTimer);
          clearInterval(heartbeat);
        },
      }), { headers: { 'Content-Type': 'application/x-ndjson' } });
    },
  });

  const started = await manager.start('qwen3:8b');
  const failed = await waitForJob(manager, started.id, job => job?.status === 'failed');
  assert.match(failed.error, /No progress from House Ollama/);
  assert.match(failed.error, /retry the same model tag/);
  assert.equal(failed.progress.completed, 25);
  assert.ok(failed.last_progress_at);
  assert.ok(events.some(event => event.type === 'failed' && event.job.error === failed.error));
});
