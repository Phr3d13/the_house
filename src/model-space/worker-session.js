import { normalizeInferenceEvent } from '../inference/contract.js';

const MAX_MESSAGE_BYTES = 16 * 1024 * 1024;
const CANCEL_WAIT_MS = 5_000;

class AsyncEventQueue {
  constructor() {
    this.items = [];
    this.waiters = [];
    this.closed = false;
    this.error = null;
  }

  push(value) {
    if (this.closed) return false;
    const waiter = this.waiters.shift();
    if (waiter) waiter.resolve({ value, done: false });
    else this.items.push(value);
    return true;
  }

  close(error = null) {
    if (this.closed) return;
    this.closed = true;
    this.error = error;
    const waiters = this.waiters.splice(0);
    for (const waiter of waiters) {
      if (error) waiter.reject(error);
      else waiter.resolve({ value: undefined, done: true });
    }
  }

  next() {
    if (this.items.length) {
      return Promise.resolve({ value: this.items.shift(), done: false });
    }
    if (this.closed) {
      return this.error ? Promise.reject(this.error) : Promise.resolve({ value: undefined, done: true });
    }
    return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
  }

  [Symbol.asyncIterator]() {
    return this;
  }
}

function assertMessageSize(message) {
  const serialized = JSON.stringify(message);
  if (Buffer.byteLength(serialized, 'utf8') > MAX_MESSAGE_BYTES) {
    throw new TypeError('House Model Space worker message exceeds the 16 MiB limit');
  }
  return serialized;
}

function timeoutPromise(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export class ModelSpaceWorkerSession {
  constructor({ nodeId, nodeToken, registry, write, closeTransport = null } = {}) {
    if (typeof nodeId !== 'string' || !nodeId.trim()) throw new TypeError('Worker session requires a node ID');
    if (typeof nodeToken !== 'string' || nodeToken.length < 32) throw new TypeError('Worker session requires a node token');
    if (!registry || typeof registry.heartbeat !== 'function') throw new TypeError('Worker session requires the Model Space registry');
    if (typeof write !== 'function') throw new TypeError('Worker session requires an output writer');
    if (closeTransport !== null && typeof closeTransport !== 'function') throw new TypeError('Worker session closeTransport must be a function');

    this.nodeId = nodeId;
    this.nodeToken = nodeToken;
    this.registry = registry;
    this.write = write;
    this.closeTransport = closeTransport;
    this.closed = false;
    this.ready = false;
    this.workerVersion = null;
    this.capabilities = {};
    this.activeJob = null;
    this.awaitingIdleHeartbeat = false;
    this.connectedAt = new Date().toISOString();
    this.lastMessageAt = this.connectedAt;
  }

  get activeJobs() {
    return this.activeJob || this.awaitingIdleHeartbeat ? 1 : 0;
  }

  supportsModel(modelId) {
    if (!this.ready || this.closed || this.activeJobs > 0) return false;
    if (typeof modelId !== 'string' || !modelId.trim()) return false;
    const runtimes = this.capabilities?.runtimes || {};
    const runtime = runtimes.house || runtimes.ollama;
    const models = Array.isArray(runtime?.installed_models) ? runtime.installed_models : [];
    return models.some(model => model?.name === modelId);
  }

  async send(message) {
    if (this.closed) throw new Error('Model Space worker connection is closed');
    const serialized = assertMessageSize(message);
    await this.write(serialized + '\n');
  }

  async receive(message) {
    if (this.closed) return;
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      throw new TypeError('Model Space worker message must be an object');
    }
    this.lastMessageAt = new Date().toISOString();

    switch (message.type) {
      case 'hello':
      case 'heartbeat':
        if (message.protocol_version !== 2) {
          throw new TypeError('Model Space persistent worker protocol version must be 2');
        }
        await this.#receiveHeartbeat(message);
        return;
      case 'event':
        this.#receiveInferenceEvent(message.event);
        return;
      default:
        throw new TypeError('Unsupported Model Space worker message type: ' + String(message.type || 'missing'));
    }
  }

  async #receiveHeartbeat(message) {
    const capabilities = message.capabilities;
    const availability = typeof message.availability === 'string' ? message.availability : 'available';
    const workerVersion = typeof message.worker_version === 'string'
      ? message.worker_version : this.workerVersion;
    const reportedActiveJobs = Number.isSafeInteger(message.active_jobs) && message.active_jobs >= 0
      ? message.active_jobs : null;
    if (message.type === 'heartbeat' && reportedActiveJobs === 0) {
      this.awaitingIdleHeartbeat = false;
    }
    const activeJobs = Math.max(this.activeJobs, reportedActiveJobs ?? 0);

    const result = this.registry.heartbeat(this.nodeId, this.nodeToken, {
      worker_version: workerVersion,
      availability: activeJobs > 0 ? 'busy' : availability,
      active_jobs: activeJobs,
      capabilities,
    });
    if (!result) {
      await this.send({ type: 'disabled', reason: 'node_unavailable' }).catch(() => {});
      await this.close(new Error('House rejected the worker heartbeat'));
      return;
    }
    if (result.enabled === false) {
      await this.send({ type: 'disabled', reason: 'node_disabled' }).catch(() => {});
      await this.close(new Error('House disabled the worker'));
      return;
    }

    this.workerVersion = workerVersion;
    this.capabilities = capabilities || this.capabilities || {};

    if (message.type === 'hello') {
      this.ready = true;
      await this.send({
        type: 'hello_ack',
        protocol_version: 2,
        node_id: this.nodeId,
        heartbeat_interval_seconds: result.heartbeat_interval_seconds,
      });
    }
  }

  #receiveInferenceEvent(rawEvent) {
    if (!this.activeJob) throw new TypeError('Worker sent an inference event without an active job');
    if (rawEvent?.request_id !== this.activeJob.requestId) {
      throw new TypeError('Worker inference event does not match the active request');
    }
    const event = normalizeInferenceEvent(rawEvent, { requestId: this.activeJob.requestId });
    this.activeJob.queue.push(event);

    if (event.type === 'completed' || event.type === 'failed' || event.type === 'cancelled') {
      const job = this.activeJob;
      this.activeJob = null;
      this.awaitingIdleHeartbeat = true;
      if (job.cancelResolve) {
        job.cancelResolve(event.type === 'cancelled' && event.data.confirmed === true);
        job.cancelResolve = null;
      }
    }
  }

  async submitInference(request, { onLifecycle = null } = {}) {
    if (this.closed || !this.ready) throw new Error('Model Space worker is not ready');
    if (this.activeJob) throw new Error('Model Space worker is already executing a job');
    if (request?.model?.provider_id !== 'model-space') {
      throw new TypeError('Model Space worker received a request for another provider');
    }
    if (!this.supportsModel(request.model.model_id)) {
      throw new Error('Worker ' + this.nodeId + ' does not advertise model ' + request.model.model_id);
    }

    const queue = new AsyncEventQueue();
    const active = {
      requestId: request.request_id,
      queue,
      cancelResolve: null,
      onLifecycle,
    };
    this.activeJob = active;

    const payload = {
      type: 'job',
      request: {
        request_id: request.request_id,
        turn_id: request.turn_id,
        resident_id: request.resident_id,
        model: request.model,
        messages: request.messages,
        tools: request.tools,
        options: request.options,
        ...(request.thinking !== undefined ? { thinking: request.thinking } : {}),
        ...(request.response_format !== undefined ? { response_format: request.response_format } : {}),
        deadline_at: request.deadline_at,
      },
    };

    try {
      await this.send(payload);
      onLifecycle?.('job_dispatched', {
        provider_id: 'model-space',
        model_id: request.model.model_id,
        node_id: this.nodeId,
      });
    } catch (error) {
      this.activeJob = null;
      queue.close(error);
      throw error;
    }

    return {
      events: queue,
      cancel: async () => {
        const job = this.activeJob;
        if (!job || job.requestId !== request.request_id || this.closed) return false;
        const outcome = new Promise(resolve => { job.cancelResolve = resolve; });
        try {
          await this.send({
            type: 'cancel',
            request_id: request.request_id,
            reason: 'House requested inference cancellation',
          });
        } catch {
          job.cancelResolve = null;
          return false;
        }
        const confirmed = await Promise.race([outcome, timeoutPromise(CANCEL_WAIT_MS).then(() => false)]);
        job.cancelResolve = null;
        return confirmed === true;
      },
      close: async () => {
        if (!this.activeJob || this.activeJob.requestId !== request.request_id) {
          queue.close();
          return false;
        }
        queue.close(new Error('House closed the worker inference handle'));
        return true;
      },
    };
  }

  async close(error = new Error('Model Space worker connection closed')) {
    if (this.closed) return;
    this.closed = true;
    this.ready = false;
    const active = this.activeJob;
    this.activeJob = null;
    if (active) {
      active.queue.close(error);
      active.cancelResolve?.(false);
      active.cancelResolve = null;
    }
    try {
      await this.closeTransport?.();
    } catch {}
  }
}
