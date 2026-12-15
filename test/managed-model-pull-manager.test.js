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
    fetchImpl: async () => { throw new Error('Should not start a pull while loading persisted state'); },
  });
  const status = await manager.getStatus();
  assert.equal(status.active_job, null);
  assert.equal(status.latest_job.status, 'interrupted');
  assert.match(status.latest_job.error, /partial model data is retained/);

  const persisted = JSON.parse(await readFile(persistencePath, 'utf8'));
  assert.equal(persisted.jobs[0].status, 'interrupted');
});

test('explicit cancellation drains the Ollama request and records a resumable terminal state', async t => {
  const directory = await createDirectory(t);
  let requestStarted;
  const startedPromise = new Promise(resolve => { requestStarted = resolve; });
  const manager = new ManagedModelPullManager({
    persistencePath: join(directory, 'pulls.json'),
    getEndpoint: () => endpoint,
    fetchImpl: async (_url, options) => {
      requestStarted();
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
  await startedPromise;
  const cancelling = await manager.cancel(started.id);
  assert.equal(cancelling.status, 'cancelling');
  const cancelled = await waitForJob(manager, started.id, job => job?.status === 'cancelled');
  assert.match(cancelled.error, /partial model data/);

  const next = await manager.start('qwen3:32b');
  assert.ok(next.id);
  const shutdownStatus = await manager.stopAll({ timeoutMs: 2000 });
  assert.equal(shutdownStatus.latest_job.status, 'cancelled');
  assert.equal(shutdownStatus.active_job, null);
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
