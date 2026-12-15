import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

const ACTIVE_STATES = new Set(['starting', 'pulling', 'cancelling']);
const MAX_RETAINED_JOBS = 10;
const PERSIST_INTERVAL_MS = 1000;
const DEFAULT_PROGRESS_STALL_TIMEOUT_MS = 180_000;

function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export class ManagedModelPullManager {
  constructor(options = {}) {
    if (typeof options.persistencePath !== 'string' || !options.persistencePath.trim()) {
      throw new TypeError('Managed model pulls require a persistence path');
    }
    if (typeof options.fetchImpl !== 'function') {
      throw new TypeError('Managed model pulls require fetch');
    }
    if (typeof options.getEndpoint !== 'function') {
      throw new TypeError('Managed model pulls require an endpoint provider');
    }

    this.persistencePath = options.persistencePath;
    this.fetchImpl = options.fetchImpl;
    this.getEndpoint = options.getEndpoint;
    this.now = options.now || (() => new Date().toISOString());
    this.onError = options.onError || (error => console.warn('[House model manager] Could not persist pull state:', error));
    this.onEvent = typeof options.onEvent === 'function' ? options.onEvent : () => {};
    this.progressStallTimeoutMs = options.progressStallTimeoutMs ?? DEFAULT_PROGRESS_STALL_TIMEOUT_MS;
    if (!Number.isSafeInteger(this.progressStallTimeoutMs) || this.progressStallTimeoutMs < 1) {
      throw new TypeError('Managed model pull progress-stall timeout must be a positive safe integer');
    }
    this.jobs = [];
    this.controllers = new Map();
    this.tasks = new Map();
    this.readyPromise = null;
    this.persistPromise = Promise.resolve();
    this.persistTimer = null;
  }

  async ensureReady() {
    if (!this.readyPromise) this.readyPromise = this.#load();
    return this.readyPromise;
  }

  async #load() {
    await mkdir(dirname(this.persistencePath), { recursive: true });
    try {
      const raw = await readFile(this.persistencePath, 'utf8');
      const state = JSON.parse(raw);
      if (!isRecord(state) || state.version !== 1 || !Array.isArray(state.jobs)) {
        throw new Error('Managed model pull state has an unsupported format');
      }
      this.jobs = state.jobs
        .filter(job => isRecord(job) && typeof job.id === 'string' && typeof job.model === 'string')
        .slice(0, MAX_RETAINED_JOBS);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }

    let changed = false;
    for (const job of this.jobs) {
      if (!ACTIVE_STATES.has(job.status)) continue;
      job.status = 'interrupted';
      job.error =
        'House restarted while this Ollama pull was active. The partial model data is retained; start the same model again to let Ollama resume.';
      job.finished_at = this.now();
      job.updated_at = job.finished_at;
      changed = true;
    }
    if (changed) await this.#persistNow();
  }

  #snapshot(job) {
    return job ? clone(job) : null;
  }

  #activeJob() {
    return this.jobs.find(job => ACTIVE_STATES.has(job.status)) || null;
  }

  hasActivePull() {
    return Boolean(this.#activeJob());
  }

  async getStatus() {
    await this.ensureReady();
    const activeJob = this.#activeJob();
    return {
      active_job: this.#snapshot(activeJob),
      latest_job: this.#snapshot(this.jobs[0] || null),
      // Expose the full retained window so the owner can inspect earlier attempts.
      jobs: this.jobs.map(job => this.#snapshot(job)),
    };
  }

  async getJob(id) {
    await this.ensureReady();
    return this.#snapshot(this.jobs.find(job => job.id === id) || null);
  }

  async start(model) {
    await this.ensureReady();
    const activeJob = this.#activeJob();
    if (activeJob) {
      const error = new Error('A House model download is already in progress.');
      error.code = 'PULL_ALREADY_ACTIVE';
      error.activeJob = this.#snapshot(activeJob);
      throw error;
    }

    const job = {
      id: randomUUID(),
      model,
      status: 'starting',
      created_at: this.now(),
      updated_at: this.now(),
      finished_at: null,
      progress: { status: 'Preparing to contact House Ollama', digest: null, total: null, completed: null },
      last_progress_at: this.now(),
      error: null,
    };
    this.jobs.unshift(job);
    this.jobs = this.jobs.slice(0, MAX_RETAINED_JOBS);
    const controller = new AbortController();
    this.controllers.set(job.id, controller);
    try {
      await this.#persistNow();
    } catch (error) {
      this.controllers.delete(job.id);
      this.jobs = this.jobs.filter(item => item.id !== job.id);
      throw error;
    }

    this.#emitEvent('started', job);

    // The browser only receives this job record. The pull and its Ollama
    // response stream are owned and consumed by this server-side task.
    // The controller exists before persistence completes, so a concurrent
    // cancel or shutdown can abort even this startup window.
    const task = this.#run(job.id, controller);
    this.tasks.set(job.id, task);
    void task.finally(() => {
      if (this.tasks.get(job.id) === task) this.tasks.delete(job.id);
    }).catch(error => this.onError(error));
    return this.#snapshot(job);
  }

  async stopAll(options = {}) {
    await this.ensureReady();
    const timeoutMs = options.timeoutMs ?? 30_000;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
      throw new TypeError('Managed model pull shutdown timeout must be a positive safe integer');
    }

    const activeJobs = this.jobs.filter(job => ACTIVE_STATES.has(job.status));
    if (!activeJobs.length) return this.getStatus();

    for (const job of activeJobs) {
      job.status = 'cancelling';
      job.updated_at = this.now();
      this.controllers.get(job.id)?.abort();
    }
    await this.#persistNow();

    const tasks = activeJobs.map(job => this.tasks.get(job.id)).filter(Boolean);
    let timeout;
    try {
      await Promise.race([
        Promise.all(tasks),
        new Promise((_, reject) => {
          timeout = setTimeout(() => reject(new Error(
            `Timed out after ${timeoutMs}ms waiting for Ollama model pulls to cancel cleanly`,
          )), timeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timeout);
    }

    return this.getStatus();
  }

  async cancel(id) {
    await this.ensureReady();
    const job = this.jobs.find(item => item.id === id);
    if (!job) return null;
    if (!ACTIVE_STATES.has(job.status)) return this.#snapshot(job);

    job.status = 'cancelling';
    job.updated_at = this.now();
    await this.#persistNow();
    const controller = this.controllers.get(id);
    if (controller) controller.abort();
    return this.#snapshot(job);
  }

  #emitEvent(type, job) {
    try {
      this.onEvent({ type, job: this.#snapshot(job) });
    } catch (error) {
      try { this.onError(error); } catch {}
    }
  }

  async #readWithProgressTimeout(reader, job, controller) {
    if (controller.signal.aborted) {
      throw new DOMException('The operation was aborted', 'AbortError');
    }

    const lastProgressAt = Date.parse(job.last_progress_at);
    const baseline = Number.isFinite(lastProgressAt) ? lastProgressAt : Date.now();
    const remainingMs = Math.max(1, baseline + this.progressStallTimeoutMs - Date.now());
    let timeout = null;
    let abortHandler = null;
    const stalled = new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new Error(
        `No progress from House Ollama for ${Math.round(this.progressStallTimeoutMs / 1000)} seconds while downloading ${job.model}. The pull stream appears stalled. House stopped waiting; retry the same model tag to let Ollama resume retained data.`,
      )), remainingMs);
      abortHandler = () => reject(new DOMException('The operation was aborted', 'AbortError'));
      controller.signal.addEventListener('abort', abortHandler, { once: true });
    });

    try {
      return await Promise.race([reader.read(), stalled]);
    } finally {
      if (timeout) clearTimeout(timeout);
      if (abortHandler) controller.signal.removeEventListener('abort', abortHandler);
    }
  }

  #schedulePersist() {
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      void this.#persistNow().catch(error => this.onError(error));
    }, PERSIST_INTERVAL_MS);
    this.persistTimer.unref?.();
  }

  async #persistNow() {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    const operation = this.persistPromise.then(async () => {
      const temporaryPath = this.persistencePath + '.' + process.pid + '.' + randomUUID() + '.tmp';
      const serialized = JSON.stringify({ version: 1, jobs: this.jobs.slice(0, MAX_RETAINED_JOBS) }, null, 2);
      try {
        await writeFile(temporaryPath, serialized, { encoding: 'utf8', mode: 0o600 });
        await rename(temporaryPath, this.persistencePath);
      } catch (error) {
        throw error;
      }
    });
    this.persistPromise = operation.catch(() => {});
    return operation;
  }

  #applyProgress(job, item) {
    if (!isRecord(item)) throw new Error('House Ollama returned an invalid progress record.');
    if (typeof item.error === 'string' && item.error.trim()) throw new Error(item.error.trim());

    const progress = { ...job.progress };
    let madeProgress = false;
    if (typeof item.status === 'string' && item.status.trim() && progress.status !== item.status.trim()) {
      progress.status = item.status.trim();
      madeProgress = true;
    }
    if (typeof item.digest === 'string' && progress.digest !== item.digest) {
      progress.digest = item.digest;
      madeProgress = true;
    }
    if (Number.isFinite(Number(item.total)) && Number(item.total) >= 0 && progress.total !== Number(item.total)) {
      progress.total = Number(item.total);
      madeProgress = true;
    }
    if (Number.isFinite(Number(item.completed)) && Number(item.completed) >= 0 && progress.completed !== Number(item.completed)) {
      progress.completed = Number(item.completed);
      madeProgress = true;
    }
    job.progress = progress;
    if (madeProgress) job.last_progress_at = this.now();
    job.status = 'pulling';
    job.updated_at = this.now();
    this.#schedulePersist();
    return item.status === 'success';
  }

  async #run(jobId, controller) {
    const job = this.jobs.find(item => item.id === jobId);
    if (!job) {
      this.controllers.delete(jobId);
      return;
    }

    let reader = null;
    let streamCompleted = false;
    let sawSuccess = false;
    let lastLoggedStatus = null;
    let lastLoggedProgressBucket = -1;
    try {
      if (controller.signal.aborted) {
        throw new DOMException('The operation was aborted', 'AbortError');
      }
      const endpoint = this.getEndpoint();
      if (!endpoint?.baseUrl) throw new Error('The House-managed Ollama daemon is not running.');

      const response = await this.fetchImpl(endpoint.baseUrl + '/api/pull', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/x-ndjson, application/json',
        },
        body: JSON.stringify({ model: job.model, stream: true }),
        signal: controller.signal,
      });
      if (controller.signal.aborted) {
        try { await response.body?.cancel(); } catch {}
        throw new DOMException('The operation was aborted', 'AbortError');
      }
      if (!response.ok) {
        const detail = await response.json().catch(() => ({}));
        throw new Error(detail.error || 'House Ollama rejected the model pull (HTTP ' + response.status + ').');
      }
      if (!response.body?.getReader) throw new Error('House Ollama did not provide a model-download progress stream.');

      job.status = 'pulling';
      job.updated_at = this.now();
      this.#schedulePersist();
      reader = response.body.getReader();
      // Do not count endpoint and response setup time as a stalled progress stream.
      job.last_progress_at = this.now();
      const decoder = new TextDecoder();
      let pending = '';

      const consumeLine = line => {
        if (!line.trim()) return;
        let item;
        try {
          item = JSON.parse(line);
        } catch {
          throw new Error('House Ollama returned an invalid progress record.');
        }
        const succeeded = this.#applyProgress(job, item);
        if (succeeded) {
          sawSuccess = true;
          return;
        }

        const status = typeof job.progress.status === 'string' ? job.progress.status : null;
        const total = Number(job.progress.total);
        const completed = Number(job.progress.completed);
        const percent = Number.isFinite(total) && total > 0 && Number.isFinite(completed)
          ? Math.max(0, Math.min(100, completed / total * 100))
          : null;
        const bucket = percent === null ? -1 : Math.floor(percent / 10);
        if (status !== lastLoggedStatus || (bucket >= 0 && bucket > lastLoggedProgressBucket)) {
          this.#emitEvent('progress', job);
          lastLoggedStatus = status;
          lastLoggedProgressBucket = Math.max(lastLoggedProgressBucket, bucket);
        }
      };

      while (true) {
        const { done, value } = await this.#readWithProgressTimeout(reader, job, controller);
        pending += decoder.decode(value || new Uint8Array(), { stream: !done });
        const lines = pending.split(/\r?\n/);
        pending = lines.pop() || '';
        for (const line of lines) consumeLine(line);
        if (done) {
          streamCompleted = true;
          break;
        }
      }
      if (pending.trim()) consumeLine(pending);
      if (!sawSuccess) {
        throw new Error(
          'Ollama ended the pull without confirming success. Partial data remains in the model store; retry the same model to let Ollama resume.',
        );
      }
      job.status = 'succeeded';
      job.error = null;
      job.finished_at = this.now();
      job.updated_at = job.finished_at;
      job.progress = { ...job.progress, status: 'success', completed: job.progress.total ?? job.progress.completed };
      this.#emitEvent('succeeded', job);
    } catch (error) {
      const wasCancelled = controller.signal.aborted;
      if (!wasCancelled && !streamCompleted) controller.abort();
      if (wasCancelled) {
        job.status = 'cancelled';
        job.error = 'Download cancelled. Ollama may retain partial model data for the next pull.';
      } else {
        job.status = 'failed';
        job.error = String(error?.message || error);
      }
      job.finished_at = this.now();
      job.updated_at = job.finished_at;
      this.#emitEvent(wasCancelled ? 'cancelled' : 'failed', job);
    } finally {
      if (reader && !streamCompleted) {
        try { await reader.cancel(); } catch {}
      }
      try { reader?.releaseLock(); } catch {}
      this.controllers.delete(jobId);
      await this.#persistNow().catch(error => this.onError(error));
    }
  }
}
