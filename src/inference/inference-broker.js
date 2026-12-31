import {
  assertInferenceAdapter,
  assertInferenceExecutionHandle,
  cancelInferenceConfirmed,
  createInferenceEventValidator,
  normalizeInferenceRequest,
} from './contract.js';
import { assertHouseInferenceAdmissionLease } from './admission-lease.js';
import { normalizeInferenceLane } from './inference-scheduler.js';
import { ModelResidencyManager } from './model-residency-manager.js';
import { houseDebug } from '../diagnostics/debug-logger.js';

function providerKeepAlive(value) {
  if (value === '0' || value === 0) return 0;
  if (value === '-1' || value === -1) return -1;
  return value;
}

function resolveProviderKeepAlive(manager, modelKey, requested) {
  const keepAlive = requested ?? manager.getKeepAlive(modelKey);
  const effective = requested === undefined && keepAlive === '0'
    ? (manager.getResourceMode?.() === 'critical'
      ? 0 : manager.defaultKeepAlive ?? '30s')
    : keepAlive;
  return providerKeepAlive(effective ?? manager.defaultKeepAlive ?? '30s');
}

function nextOrAbort(iterator, signal, idleTimeoutMs, onIdleTimeout) {
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('Inference cancelled'));
  return new Promise((resolve, reject) => {
    let timer = null;
    const cleanup = () => {
      signal.removeEventListener('abort', onAbort);
      if (timer) clearTimeout(timer);
    };
    const onAbort = () => {
      cleanup();
      reject(signal.reason ?? new Error('Inference cancelled'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    timer = idleTimeoutMs > 0 ? setTimeout(onIdleTimeout, idleTimeoutMs) : null;
    Promise.resolve().then(() => iterator.next()).then(
      value => { cleanup(); resolve(value); },
      error => { cleanup(); reject(error); },
    );
  });
}

function abortableDelay(delayMs, signal) {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise(resolve => {
    let timer = null;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = () => { cleanup(); resolve(false); };
    timer = setTimeout(() => { cleanup(); resolve(true); }, delayMs);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * House-owned admission and execution boundary for provider inference.
 *
 * This first broker is intentionally small: it selects an already-registered
 * adapter, obtains a permit from the existing House InferenceScheduler,
 * enforces an absolute deadline, validates/forwards normalized events, and
 * closes the backend handle on every exit. It does not assemble context,
 * manage resident sessions, or authorize tools.
 */
export class HouseInferenceBroker {
  constructor({ scheduler, adapters = [], idleTimeoutMs = 30 * 60 * 1000, residencyManager = new ModelResidencyManager(), resourceGovernor = null, storage = null } = {}) {
    if (!scheduler || typeof scheduler.acquire !== 'function') {
      throw new TypeError('HouseInferenceBroker requires the House inference scheduler');
    }
    if (!Number.isSafeInteger(idleTimeoutMs) || idleTimeoutMs < 0) {
      throw new TypeError('Inference idleTimeoutMs must be a non-negative safe integer');
    }
    if (!residencyManager || typeof residencyManager.beginInference !== 'function' ||
        typeof residencyManager.endInference !== 'function' ||
        typeof residencyManager.requestLease !== 'function' ||
        typeof residencyManager.getKeepAlive !== 'function') {
      throw new TypeError('HouseInferenceBroker requires a valid model residency manager');
    }
    if (storage !== null && typeof storage.recordInferenceInvocation !== 'function') {
      throw new TypeError('HouseInferenceBroker storage must implement recordInferenceInvocation()');
    }
    this.storage = storage;
    this.scheduler = scheduler;
    this.residencyManager = residencyManager;
    this.resourceGovernor = null;
    this.idleTimeoutMs = idleTimeoutMs;
    this.adapters = new Map();
    this.residencyUpdateQueues = new Map();
    this.pendingResidencyReleases = new Set();
    // A GPU OOM invalidates the provider allocation even when resident holds
    // remain. Defer the discard until every same-model inference is idle.
    this.pendingOomResidencyReleases = new Set();
    // Briefly cache cold-model results so startup rest reconciliation can be
    // shared by residents assigned to the same model without suppressing later
    // checks if a provider loads that model outside House.
    this.knownUnloadedModels = new Map();
    // Only used to fail closed if durable uncertainty could not be persisted.
    this.uncertainProviderModelLanes = new Map();
    this.pendingBackendConfirmations = new Map();
    this.queuedBackendConfirmations = new Map();
    this.backendConfirmationQueue = [];
    this.backendConfirmationMaxConcurrent = 16;
    this.backendConfirmationWatchTimeoutMs = 24 * 60 * 60 * 1000;
    this.backendConfirmationRetryDelayMs = 1_000;
    this.backendConfirmationMaxRetryDelayMs = 60_000;
    this.backendConfirmationCloseGraceMs = 5_000;
    this.onProviderIdleConfirmed = null;
    this.closed = false;
    for (const adapter of adapters) this.registerAdapter(adapter);
    if (resourceGovernor) this.setResourceGovernor(resourceGovernor);
  }

  #assertProviderModelLaneAvailable(providerId, modelId) {
    const laneKey = `${providerId}/${modelId}`;
    const localHold = this.uncertainProviderModelLanes.get(laneKey);
    const quarantine = () => {
      const error = new Error(
        'This provider/model lane is isolated because a previous inference outcome is uncertain. ' +
        'Resolve that exact provider request before dispatching another request on this lane.',
      );
      error.code = 'inference_provider_model_quarantined';
      error.retryable = false;
      throw error;
    };

    // If writing the uncertainty record itself failed, the current process
    // must not forget the safety hold merely because the durable query is empty.
    if (localHold?.persistenceFailed) quarantine();

    const countUnresolved = this.storage?.countUnresolvedProviderModelAttempts;
    if (typeof countUnresolved !== 'function') {
      if (localHold) quarantine();
      return;
    }

    let unresolvedCount;
    try {
      unresolvedCount = countUnresolved.call(this.storage, {
        provider_id: providerId,
        model_id: modelId,
      });
    } catch (cause) {
      const error = new Error(
        'House could not verify provider/model lane safety. No inference was dispatched.',
        { cause },
      );
      error.code = 'inference_provider_lane_state_unavailable';
      error.retryable = false;
      throw error;
    }
    if (!Number.isSafeInteger(unresolvedCount) || unresolvedCount < 0) {
      const error = new Error(
        'House received an invalid provider/model lane safety result. No inference was dispatched.',
      );
      error.code = 'inference_provider_lane_state_unavailable';
      error.retryable = false;
      throw error;
    }
    if (unresolvedCount > 0) quarantine();

    // The latest owner review has now confirmed every exact request on this
    // lane is idle. Release residency markers retained solely because their
    // backend outcomes were previously uncertain.
    for (const requestId of localHold?.requestIds || []) {
      this.residencyManager.endInference?.(requestId);
    }
    this.uncertainProviderModelLanes.delete(laneKey);
  }

  setProviderIdleConfirmedHandler(handler) {
    this.onProviderIdleConfirmed = typeof handler === 'function' ? handler : null;
  }

  #watchLateBackendConfirmation(handle, attempt) {
    if (!handle || typeof handle.waitForBackendIdle !== 'function' ||
        typeof this.storage?.confirmProviderAttemptBackendIdle !== 'function' ||
        typeof attempt?.request_id !== 'string') return false;
    const requestId = attempt.request_id;
    if (this.pendingBackendConfirmations.has(requestId) ||
        this.queuedBackendConfirmations.has(requestId)) return false;

    const entry = { handle, attempt };
    if (this.pendingBackendConfirmations.size < this.backendConfirmationMaxConcurrent) {
      this.#startLateBackendConfirmationWatcher(entry);
    } else {
      this.queuedBackendConfirmations.set(requestId, entry);
      this.backendConfirmationQueue.push(requestId);
      houseDebug.log('inference', 'late_backend_idle_watcher_queued', {
        request_id: requestId,
        active_watchers: this.pendingBackendConfirmations.size,
        queued_watchers: this.queuedBackendConfirmations.size,
      });
    }
    return true;
  }

  #drainBackendConfirmationQueue() {
    if (this.closed) return;
    while (this.pendingBackendConfirmations.size < this.backendConfirmationMaxConcurrent &&
        this.backendConfirmationQueue.length > 0) {
      const requestId = this.backendConfirmationQueue.shift();
      const entry = this.queuedBackendConfirmations.get(requestId);
      if (!entry) continue;
      this.queuedBackendConfirmations.delete(requestId);
      this.#startLateBackendConfirmationWatcher(entry);
    }
  }

  #startLateBackendConfirmationWatcher({ handle, attempt }) {
    const controller = new AbortController();
    const watcher = { controller, started_at: new Date().toISOString() };
    this.pendingBackendConfirmations.set(attempt.request_id, watcher);
    void (async () => {
      let retryDelayMs = this.backendConfirmationRetryDelayMs;
      while (!controller.signal.aborted) {
        let confirmed = false;
        try {
          confirmed = await handle.waitForBackendIdle({
            signal: controller.signal,
            timeoutMs: this.backendConfirmationWatchTimeoutMs,
            initialDelayMs: 500,
            maxDelayMs: 5_000,
          });
        } catch (error) {
          if (controller.signal.aborted) return;
          houseDebug.log('inference', 'late_backend_idle_observation_failed', {
            request_id: attempt.request_id,
            provider_id: attempt.provider_id,
            model_id: attempt.model_id,
            error: error?.message || String(error),
          });
        }
        if (controller.signal.aborted) return;

        if (confirmed) {
          // Persist exact backend evidence before releasing any House-side hold.
          let updated = null;
          let persistenceError = null;
          for (let retry = 0; retry < 5; retry += 1) {
            try {
              updated = this.storage.confirmProviderAttemptBackendIdle(attempt.request_id);
              if (updated) break;
            } catch (error) {
              persistenceError = error;
            }
            if (controller.signal.aborted) return;
            if (retry < 4) await new Promise(resolve => setTimeout(resolve, 200 * (2 ** retry)));
          }
          if (updated?.status === 'cancelled' && updated?.error_code === 'backend_idle_confirmed') {
            this.residencyManager.endInference(attempt.request_id);
            const laneKey = `${attempt.provider_id}/${attempt.model_id}`;
            if (this.pendingOomResidencyReleases.has(laneKey)) {
              const adapter = this.adapters.get(attempt.provider_id);
              if (adapter) await this.#discardModelAfterGpuOutOfMemory(
                adapter, attempt.model_id, laneKey, attempt.resident_id,
              );
            }
            const localHold = this.uncertainProviderModelLanes.get(laneKey);
            if (localHold) {
              localHold.requestIds.delete(attempt.request_id);
              if (localHold.requestIds.size === 0) this.uncertainProviderModelLanes.delete(laneKey);
            }
            houseDebug.log('inference', 'late_backend_idle_confirmation_recorded', {
              request_id: attempt.request_id, turn_id: attempt.turn_id, resident_id: attempt.resident_id,
              provider_id: attempt.provider_id, model_id: attempt.model_id,
            });
            try {
              await this.onProviderIdleConfirmed?.({
                request_id: attempt.request_id, turn_id: attempt.turn_id, resident_id: attempt.resident_id,
                provider_id: attempt.provider_id, model_id: attempt.model_id,
              });
            } catch (error) {
              houseDebug.error('inference', 'late_backend_idle_house_reconciliation_failed', error, {
                request_id: attempt.request_id, turn_id: attempt.turn_id, resident_id: attempt.resident_id,
              });
            }
            return;
          }
          houseDebug.error('inference', 'late_backend_idle_confirmation_persistence_failed',
            persistenceError || new Error('Provider confirmed the exact request idle, but House could not persist the confirmation'), {
              request_id: attempt.request_id, turn_id: attempt.turn_id, resident_id: attempt.resident_id,
              provider_id: attempt.provider_id, model_id: attempt.model_id,
            });
          // Keep observing so transient persistence failure cannot discard proof.
        }

        if (!await abortableDelay(retryDelayMs, controller.signal)) return;
        retryDelayMs = Math.min(this.backendConfirmationMaxRetryDelayMs, retryDelayMs * 2);
      }
    })().catch(error => {
      if (!controller.signal.aborted) houseDebug.error(
        'inference', 'late_backend_idle_watcher_failed', error,
        { request_id: attempt.request_id, turn_id: attempt.turn_id, resident_id: attempt.resident_id },
      );
    }).finally(() => {
      if (this.pendingBackendConfirmations.get(attempt.request_id) === watcher) {
        this.pendingBackendConfirmations.delete(attempt.request_id);
      }
      this.#drainBackendConfirmationQueue();
    });
  }

  /**
   * Reattach observers to durable uncertain requests after a House restart.
   * A missing status record is not proof of idleness; it simply leaves the
   * original recovery hold intact.
   */
  reconcileUncertainProviderAttempts() {
    const listUnresolved = this.storage?.listUnresolvedProviderAttempts;
    const listAttempts = this.storage?.listProviderAttempts;
    if (typeof listUnresolved !== 'function' && typeof listAttempts !== 'function') return 0;

    let started = 0;
    const observe = attempt => {
      if (!['uncertain', 'dispatching', 'running'].includes(attempt.status)) return;
      if (attempt.status !== 'uncertain') {
        const turn = this.storage.getConversationTurn?.(attempt.turn_id);
        if (!turn || turn.status === 'running') return;
      }
      const adapter = this.adapters.get(attempt.provider_id);
      if (typeof adapter?.waitForBackendIdle !== 'function') return;
      const handle = {
        waitForBackendIdle: options => adapter.waitForBackendIdle(attempt.request_id, options),
      };
      if (this.#watchLateBackendConfirmation(handle, attempt)) started += 1;
    };

    try {
      if (typeof listUnresolved === 'function') {
        // Completed history must not consume the bounded page and hide newer
        // unresolved attempts. Page using the stable provider-attempt rowid.
        const pageSize = 500;
        let afterRowId = 0;
        while (true) {
          const page = listUnresolved.call(this.storage, { after_rowid: afterRowId, limit: pageSize }) || [];
          if (!Array.isArray(page)) throw new TypeError('Unresolved provider-attempt query returned an invalid page');
          for (const attempt of page) observe(attempt);
          if (page.length < pageSize) break;
          const nextRowId = page[page.length - 1]?.journal_rowid;
          if (!Number.isSafeInteger(nextRowId) || nextRowId <= afterRowId) {
            throw new Error('Unresolved provider-attempt pagination did not advance');
          }
          afterRowId = nextRowId;
        }
      } else {
        // Compatibility for external/older storage adapters.
        for (const attempt of listAttempts.call(this.storage, { limit: 2000 }) || []) observe(attempt);
      }
    } catch (error) {
      houseDebug.error('inference', 'provider_confirmation_reconciliation_failed', error);
      return started;
    }
    return started;
  }

  setResourceGovernor(governor) {
    if (governor !== null && typeof governor?.getDecision !== 'function') {
      throw new TypeError('Inference broker resource governor must expose getDecision()');
    }
    this.resourceGovernor = governor || null;
    if (this.resourceGovernor) this.#syncResourceMode();
    return Boolean(this.resourceGovernor);
  }

  #syncResourceMode() {
    if (!this.resourceGovernor) return null;
    let decision = null;
    try { decision = this.resourceGovernor.getDecision(); } catch { /* unknown below */ }
    const mode = ['normal', 'constrained', 'critical', 'unknown'].includes(decision?.mode)
      ? decision.mode : 'unknown';
    this.residencyManager.setResourceMode(mode);
    return decision && typeof decision === 'object' ? decision : {
      mode: 'unknown',
      reasons: ['resource_decision_unavailable'],
    };
  }

  async #awaitResidencyUpdate(modelKey) {
    while (true) {
      const pending = this.residencyUpdateQueues.get(modelKey);
      if (!pending) return;
      try { await pending; } catch { /* the failed retention attempt is recorded by its caller */ }
      if (this.residencyUpdateQueues.get(modelKey) === pending) return;
    }
  }

  async #discardModelAfterGpuOutOfMemory(adapter, modelId, modelKey, residentId) {
    if (this.residencyManager.isModelActive?.(modelKey)) {
      this.pendingOomResidencyReleases.add(modelKey);
      houseDebug.log('residency', 'gpu_oom_model_discard_deferred', {
        resident_id: residentId,
        model: modelKey,
        reason: 'same_model_inference_still_active',
      });
      return { discarded: false, deferred: true };
    }

    try {
      const result = await this.#retainModel(adapter, modelId, 0);
      if (result?.retained === false && result?.reason !== 'model_not_loaded') {
        this.pendingOomResidencyReleases.add(modelKey);
        houseDebug.log('residency', 'gpu_oom_model_discard_deferred', {
          resident_id: residentId,
          model: modelKey,
          reason: result?.reason || 'provider_release_not_confirmed',
        });
        return { discarded: false, deferred: true, reason: result?.reason || null };
      }
      this.pendingOomResidencyReleases.delete(modelKey);
      houseDebug.log('residency', 'gpu_oom_model_discarded', {
        resident_id: residentId,
        model: modelKey,
        retained: result?.retained === true,
        reason: result?.reason || null,
      });
      return { discarded: true, reason: result?.reason || null };
    } catch (error) {
      this.pendingOomResidencyReleases.add(modelKey);
      houseDebug.error('residency', 'gpu_oom_model_discard_failed', error, {
        resident_id: residentId,
        model: modelKey,
      });
      return { discarded: false, deferred: true, reason: 'provider_release_failed' };
    }
  }

  async #retainModel(adapter, modelId, keepAlive) {
    if (!adapter || typeof adapter.retainModel !== 'function') {
      return { retained: false, reason: 'provider_retention_unsupported' };
    }
    // Retention/load/unload requests are provider operations too. Never issue
    // one while a previous generation on this provider/model is uncertain.
    try {
      this.#assertProviderModelLaneAvailable(adapter.providerId, modelId);
    } catch (error) {
      return {
        retained: false,
        reason: error?.code === 'inference_provider_model_quarantined'
          ? 'provider_outcome_uncertain' : 'provider_lane_state_unavailable',
      };
    }
    const modelKey = `${adapter.providerId}/${modelId}`;
    const previous = this.residencyUpdateQueues.get(modelKey) || Promise.resolve();
    // Every provider keep-alive operation for one model is serialized. The
    // latest requested state therefore lands last even when a prior local HTTP
    // request is slow to settle.
    const operation = previous.catch(() => {}).then(() => {
      // A queued retention operation may have passed the first check before
      // another request became uncertain. Re-check when its turn actually runs.
      this.#assertProviderModelLaneAvailable(adapter.providerId, modelId);
      return adapter.retainModel(modelId, keepAlive);
    });
    this.residencyUpdateQueues.set(modelKey, operation);
    try {
      return await operation;
    } finally {
      if (this.residencyUpdateQueues.get(modelKey) === operation) {
        this.residencyUpdateQueues.delete(modelKey);
      }
    }
  }

  /**
   * Apply a fresh House resource decision to warm model residency. A resident's
   * identity/assignment hold remains durable in memory; only its idle provider
   * keep-alive is adjusted. Active inferences and unexpired temporary leases
   * are never reclaimed by this reconciliation.
   */
  async applyResourceDecision(decision = null) {
    if (this.closed) return { applied: false, reason: 'broker_closed' };
    const resolved = decision && typeof decision === 'object'
      ? decision : this.#syncResourceMode();
    const mode = ['normal', 'constrained', 'critical', 'unknown'].includes(resolved?.mode)
      ? resolved.mode : 'unknown';
    const transition = this.residencyManager.setResourceMode(mode);
    const result = {
      applied: true,
      mode,
      previous_mode: transition.previous,
      changed: transition.changed,
      reconciled_models: 0,
      retained_models: 0,
      released_models: 0,
      deferred_active_models: 0,
      protected_lease_models: 0,
      failed_models: 0,
    };

    // Unknown measurements do not prove that an awake resident's model must
    // be evicted. New leases are blocked, but existing resident preferences
    // remain warm until House has actionable capacity evidence.
    if (mode === 'unknown' || !transition.changed) return Object.freeze(result);

    const holds = this.residencyManager.getResidentHolds?.() || [];
    const leases = this.residencyManager.getLeases?.() || [];
    const models = [...new Set(holds.map(hold => hold.model))].slice(0, 50);
    for (const modelKey of models) {
      if (this.residencyManager.isModelActive?.(modelKey)) {
        result.deferred_active_models += 1;
        continue;
      }
      if (leases.some(lease => lease.model === modelKey)) {
        result.protected_lease_models += 1;
        continue;
      }
      const separator = modelKey.indexOf('/');
      if (separator <= 0 || separator === modelKey.length - 1) {
        result.failed_models += 1;
        continue;
      }
      const adapter = this.adapters.get(modelKey.slice(0, separator));
      if (!adapter || typeof adapter.retainModel !== 'function') {
        result.failed_models += 1;
        continue;
      }
      result.reconciled_models += 1;
      const keepAlive = providerKeepAlive(this.residencyManager.getKeepAlive(modelKey));
      try {
        const retained = await this.#retainModel(adapter, modelKey.slice(separator + 1), keepAlive);
        if (retained?.reason === 'model_not_loaded') {
          result.released_models += 1;
        } else if (retained?.retained === true) {
          if (keepAlive === 0) result.released_models += 1;
          else result.retained_models += 1;
        } else {
          result.failed_models += 1;
        }
      } catch (error) {
        result.failed_models += 1;
        houseDebug.log('residency', 'resource_reconciliation_failed', {
          model: modelKey,
          resource_mode: mode,
          error: String(error?.message || error).slice(0, 200),
        }, 'warn');
      }
    }

    houseDebug.log('residency', 'resource_reconciliation_completed', result);
    return Object.freeze(result);
  }

  registerAdapter(adapter) {
    assertInferenceAdapter(adapter);
    const providerId = adapter.providerId;
    if (typeof providerId !== 'string' || !providerId.trim()) {
      throw new TypeError('Inference adapter providerId must be a non-empty string');
    }
    if (this.adapters.has(providerId)) {
      throw new Error(`Inference adapter already registered for provider: ${providerId}`);
    }
    if (this.closed) throw new Error('House inference broker is closed');
    this.adapters.set(providerId, adapter);
    return adapter;
  }

  async requestResidencyLease(request) {
    this.#syncResourceMode();
    const result = this.residencyManager.requestLease(request);
    if (!result.granted) return result;
    // A successful lease may load and pin a previously cold model.
    this.knownUnloadedModels.delete(request.modelKey);
    const [providerId, ...modelParts] = request.modelKey.split('/');
    const adapter = this.adapters.get(providerId);
    if (!adapter || typeof adapter.retainModel !== 'function') {
      this.residencyManager.releaseLease(result.lease.id, request.residentId);
      return Object.freeze({ granted: false, renewed: false, reason: 'provider_retention_unsupported' });
    }
    // Resolve durable quarantine before treating a retained active marker as
    // an ordinary in-flight inference. Owner confirmation can clear the marker
    // and allow this lease to establish warm residency without another prompt.
    try {
      this.#assertProviderModelLaneAvailable(adapter.providerId, modelParts.join('/'));
    } catch (error) {
      this.residencyManager.releaseLease(result.lease.id, request.residentId);
      return Object.freeze({
        granted: false,
        renewed: false,
        reason: error?.code === 'inference_provider_model_quarantined'
          ? 'provider_outcome_uncertain' : 'provider_lane_state_unavailable',
      });
    }
    // A resident requests its lease from inside its own inference. Defer the
    // provider keep-alive refresh until that inference has ended; do not issue
    // a competing provider request or disturb active generation.
    if (this.residencyManager.isModelActive?.(request.modelKey)) {
      return Object.freeze({ ...result, retention: 'deferred_until_inference_completes' });
    }
    try {
      const retained = await this.#retainModel(adapter, modelParts.join('/'), `${Math.ceil(result.lease.remaining_ms / 1000)}s`);
      if (!retained?.retained) {
        this.residencyManager.releaseLease(result.lease.id, request.residentId);
        return Object.freeze({ granted: false, renewed: false, reason: retained?.reason || 'provider_retention_failed' });
      }
      return Object.freeze({ ...result, retention: 'provider_confirmed' });
    } catch (error) {
      this.residencyManager.releaseLease(result.lease.id, request.residentId);
      return Object.freeze({ granted: false, renewed: false, reason: 'provider_retention_failed', detail: error.message });
    }
  }

  /**
   * Prepare a temporary vision handoff. The original model receives a bounded
   * residency lease when it is already loaded; a cold original needs no warm
   * lease because there is nothing resident to preserve.
   */
  async prepareVisionHandoff({ residentId, model, requiresTools = false } = {}) {
    if (typeof residentId !== 'string' || !residentId.trim()) throw new TypeError('Vision handoff requires a resident ID');
    const original = typeof model === 'string' ? model : `${model?.provider_id}/${model?.model_id}`;
    const separator = original.indexOf('/');
    if (separator <= 0 || separator === original.length - 1) throw new TypeError('Vision handoff requires provider/model format');
    const providerId = original.slice(0, separator);
    const originalModelId = original.slice(separator + 1);
    const adapter = this.adapters.get(providerId);
    if (!adapter || typeof adapter.listModelsWithCapabilities !== 'function') {
      throw new Error(`Provider ${providerId} cannot discover vision-capable models`);
    }
    // Prefer provider-specific bounded lookup when available. Ollama can
    // inspect the assigned/loaded candidates first and stop at the first match,
    // avoiding a full metadata scan of a large local model store on image turns.
    let selected;
    if (typeof adapter.findModelWithCapability === 'function') {
      selected = await adapter.findModelWithCapability('vision', {
        preferredModelId: originalModelId,
      });
    } else {
      const candidates = await adapter.listModelsWithCapabilities();
      selected = candidates.find(candidate => candidate.model_id === originalModelId) || candidates[0];
    }
    // Vision is a specialist stage with no House tools. Tool execution stays
    // with the resident's assigned model after observations return as text.
    if (!selected) {
      throw new Error('No installed model declares vision capability.');
    }
    if (selected.model_id === originalModelId) {
      return Object.freeze({
        switched: false,
        original_model: original,
        selected_model: Object.freeze({ provider_id: providerId, model_id: originalModelId }),
        lease: null,
        reason: 'assigned_model_already_supports_vision',
      });
    }
    const leaseResult = await this.requestResidencyLease({
      modelKey: original,
      residentId,
      reason: 'Temporary vision-capability handoff; return to the resident model after image processing.',
      expectedReturnMs: 90_000,
      requestedMs: 90_000,
    });
    if (!leaseResult.granted && leaseResult.reason !== 'model_not_loaded') {
      throw new Error(`Vision handoff was denied by House residency policy: ${leaseResult.reason}`);
    }
    return Object.freeze({
      switched: true,
      original_model: original,
      selected_model: Object.freeze({ provider_id: providerId, model_id: selected.model_id }),
      lease: leaseResult.granted ? leaseResult.lease : null,
      reason: leaseResult.granted ? 'original_model_leased' : 'original_model_was_not_loaded',
    });
  }

  async getModelContextWindow(model) {
    if (!model || typeof model !== 'object' ||
        typeof model.provider_id !== 'string' || typeof model.model_id !== 'string') return null;
    const adapter = this.adapters.get(model.provider_id);
    if (typeof adapter?.getContextWindow !== 'function') return null;
    try {
      const contextWindow = await adapter.getContextWindow(model.model_id);
      return Number.isSafeInteger(contextWindow) && contextWindow > 0
        ? contextWindow : null;
    } catch {
      // Provider context discovery must never turn a valid inference into a
      // failure. Runtime callers retain their conservative fallback budget.
      return null;
    }
  }

  async listAvailableModels(providerId = null) {
    const adapters = providerId ? [this.adapters.get(providerId)].filter(Boolean) : [...this.adapters.values()];
    const results = [];
    for (const adapter of adapters) if (typeof adapter.listModels === 'function') results.push(...await adapter.listModels());
    return results;
  }

  async prepareResidentModelHandoff({ residentId, fromModel, model = null, requiredCapabilities = [],
    excludedCapabilities = [], reason, expectedReturnMs = 90_000 } = {}) {
    if (typeof residentId !== 'string' || !residentId.trim()) throw new TypeError('Model handoff requires a resident ID');
    if (typeof fromModel !== 'string' || !fromModel.includes('/')) throw new TypeError('Model handoff requires the assigned provider/model');
    const validateCapabilities = (values, label) => {
      if (!Array.isArray(values) || values.length > 12 ||
          values.some(value => typeof value !== 'string' || !value.trim())) {
        throw new TypeError(label + ' must be an array of capability names');
      }
    };
    validateCapabilities(requiredCapabilities, 'requiredCapabilities');
    validateCapabilities(excludedCapabilities, 'excludedCapabilities');
    const overlap = requiredCapabilities.filter(capability => excludedCapabilities.includes(capability));
    if (overlap.length) throw new TypeError('A capability cannot be both required and excluded: ' + overlap.join(', '));
    if (model && requiredCapabilities.length) throw new TypeError('Specify a target model or required_capabilities, not both');
    const candidates = await this.listAvailableModels();
    let selected;
    if (typeof model === 'string' && model.trim()) {
      const separator = model.indexOf('/');
      if (separator <= 0 || separator === model.length - 1) throw new TypeError('Target model must use provider/model format');
      selected = candidates.find(item => item.provider_id === model.slice(0, separator) && item.model_id === model.slice(separator + 1));
      if (!selected) throw new Error('Requested model is not installed or could not be inspected: ' + model);
    } else if (requiredCapabilities.length) {
      // A handoff is specifically a change away from the assigned model.
      // Do not let a broadly matching, already-loaded resident model win merely
      // because it ranks ahead of other candidates on residency.
      selected = candidates.filter(item =>
        item.provider_id + '/' + item.model_id !== fromModel &&
        requiredCapabilities.every(capability => item.capabilities.includes(capability)) &&
        !excludedCapabilities.some(capability => item.capabilities.includes(capability))
      ).sort((left, right) => Number(right.loaded) - Number(left.loaded) ||
        (left.size_bytes ?? Number.MAX_SAFE_INTEGER) - (right.size_bytes ?? Number.MAX_SAFE_INTEGER) ||
        left.model_id.localeCompare(right.model_id))[0];
      if (!selected) {
        const required = requiredCapabilities.join(', ');
        const excluded = excludedCapabilities.length ? '; excluding ' + excludedCapabilities.join(', ') : '';
        throw new Error('No different installed model declares the required capabilities (' + required + ')' + excluded);
      }
    } else throw new TypeError('Specify either a target model or at least one required capability');
    if (selected.inspection_error) throw new Error('Could not verify target model capabilities: ' + selected.inspection_error);
    if (requiredCapabilities.length && !requiredCapabilities.every(capability => selected.capabilities.includes(capability))) {
      throw new Error('Selected model does not declare every requested capability');
    }
    const excludedMatches = excludedCapabilities.filter(capability => selected.capabilities.includes(capability));
    if (excludedMatches.length) {
      throw new Error('Selected model declares excluded capabilities: ' + excludedMatches.join(', '));
    }
    if (selected.provider_id + '/' + selected.model_id === fromModel) return Object.freeze({
      switched: false, selected_model: Object.freeze({ provider_id: selected.provider_id, model_id: selected.model_id }),
      selected_capabilities: Object.freeze([...selected.capabilities]),
      excluded_capabilities: Object.freeze([...excludedCapabilities]),
      reason: 'already_assigned_model', lease: null,
    });
    const fromProvider = fromModel.slice(0, fromModel.indexOf('/'));
    const fromId = fromModel.slice(fromModel.indexOf('/') + 1);
    const fromAdapter = this.adapters.get(fromProvider);
    const fromInventory = typeof fromAdapter?.listModels === 'function' ? await fromAdapter.listModels() : [];
    const fromLoaded = fromInventory.some(item => item.model_id === fromId && item.loaded);
    let lease = null;
    if (fromLoaded) {
      const leaseResult = await this.requestResidencyLease({
        modelKey: fromModel, residentId,
        reason: typeof reason === 'string' && reason.trim() ? reason.trim() : 'Resident-requested temporary model handoff',
        expectedReturnMs, requestedMs: expectedReturnMs,
      });
      if (!leaseResult.granted) throw new Error('House could not preserve the assigned model for return: ' + leaseResult.reason);
      lease = leaseResult.lease;
    }
    return Object.freeze({
      switched: true, original_model: fromModel,
      selected_model: Object.freeze({ provider_id: selected.provider_id, model_id: selected.model_id }),
      selected_capabilities: Object.freeze([...selected.capabilities]),
      excluded_capabilities: Object.freeze([...excludedCapabilities]),
      selected_was_loaded: selected.loaded === true,
      lease, reason: fromLoaded ? 'assigned_model_leased' : 'assigned_model_was_not_loaded',
    });
  }

  async setResidentAwake({ residentId, modelKey, reason = 'resident_awake' } = {}) {
    this.#syncResourceMode();
    this.knownUnloadedModels.delete(modelKey);
    const previous = this.residencyManager.getResidentHolds?.().find(item => item.resident_id === residentId);
    const hold = this.residencyManager.setResidentAwake(residentId, modelKey, reason);
    if (previous?.model === modelKey) {
      return Object.freeze({ retained: true, deferred: false, existing: true, hold });
    }
    if (previous && previous.model !== modelKey &&
        !this.residencyManager.getResidentHolds?.().some(item => item.model === previous.model)) {
      const previousLeases = this.residencyManager.getLeases?.().filter(item => item.model === previous.model) || [];
      const previousSeparator = previous.model.indexOf('/');
      const previousAdapter = this.adapters.get(previous.model.slice(0, previousSeparator));
      if (previousLeases.length) {
        // A different model assignment does not revoke a still-live handoff lease.
      } else if (previousAdapter?.retainModel && !this.residencyManager.isModelActive(previous.model)) {
        try { await this.#retainModel(previousAdapter, previous.model.slice(previousSeparator + 1), 0); }
        catch { /* the previous model may already have unloaded */ }
      } else if (this.residencyManager.isModelActive(previous.model)) {
        this.pendingResidencyReleases.add(previous.model);
      }
    }
    const separator = modelKey.indexOf('/');
    const providerId = modelKey.slice(0, separator);
    const modelId = modelKey.slice(separator + 1);
    const adapter = this.adapters.get(providerId);
    if (!adapter || typeof adapter.retainModel !== 'function') {
      this.residencyManager.setResidentAsleep(residentId);
      return Object.freeze({ retained: false, reason: 'provider_retention_unsupported' });
    }
    // If this is the model currently generating, its request already carries
    // the persistent keep-alive hint. Avoid a competing provider request.
    if (this.residencyManager.isModelActive(modelKey)) {
      return Object.freeze({ retained: true, deferred: true, hold });
    }
    try {
      const keepAlive = providerKeepAlive(this.residencyManager.getKeepAlive(modelKey));
      const result = await this.#retainModel(adapter, modelId, keepAlive);
      // A cold model is not a failed hold: the next inference will load it
      // with keep_alive=-1, then the post-inference refresh will pin it.
      if (!result?.retained && result?.reason !== 'model_not_loaded') {
        this.residencyManager.setResidentAsleep(residentId);
        return Object.freeze({ retained: false, reason: result?.reason || 'provider_retention_failed' });
      }
      return Object.freeze({
        retained: true,
        deferred: result?.reason === 'model_not_loaded' || keepAlive === 0,
        resource_limited: this.residencyManager.getResourceMode() !== 'normal',
        keep_alive: keepAlive,
        hold,
      });
    } catch (error) {
      this.residencyManager.setResidentAsleep(residentId);
      return Object.freeze({ retained: false, reason: 'provider_retention_failed', detail: error.message });
    }
  }

  async setResidentAsleep(residentId, modelKey = null) {
    this.#syncResourceMode();
    const hold = this.residencyManager.getResidentHolds?.().find(item => item.resident_id === residentId);
    const released = this.residencyManager.setResidentAsleep(residentId);
    // The model key lets startup recovery clear an Ollama -1 keep-alive left
    // behind by a previous House process whose in-memory hold map was lost.
    const model = hold?.model || modelKey;
    if (!model) {
      console.info('[Inference broker] Resident rest had no model to release', { residentId, released });
      return released;
    }
    const remainingHolds = this.residencyManager.getResidentHolds?.() || [];
    if (remainingHolds.some(item => item.model === model)) {
      console.info(`[Inference broker] Resident model ${model} remains held by another resident`);
      return released;
    }
    const activeLeases = this.residencyManager.getLeases?.().filter(item => item.model === model) || [];
    if (activeLeases.length) {
      console.info(`[Inference broker] Resident model ${model} remains protected by ${activeLeases.length} active residency lease(s)`);
      return released;
    }
    if (this.residencyManager.isModelActive(model)) {
      this.pendingResidencyReleases.add(model);
      console.info(`[Inference broker] Resident model ${model} release deferred; inference remains active`);
      return released;
    }
    const knownUnloadedUntil = this.knownUnloadedModels.get(model) || 0;
    if (knownUnloadedUntil > Date.now()) return released;
    if (knownUnloadedUntil) this.knownUnloadedModels.delete(model);
    const separator = model.indexOf('/');
    const providerId = model.slice(0, separator);
    const adapter = this.adapters.get(providerId);
    if (!adapter || typeof adapter.retainModel !== 'function') {
      console.warn('[Inference broker] No provider adapter available for resident model release', { model, providerId, adapters: [...this.adapters.keys()] });
      return released;
    }
    // Explicit rest should cancel an indefinite Ollama keep-alive immediately.
    try {
      const result = await this.#retainModel(adapter, model.slice(separator + 1), 0);
      if (result?.reason === 'model_not_loaded') {
        this.knownUnloadedModels.set(model, Date.now() + 30_000);
        return released;
      }
      if (result?.retained === false) {
        console.warn(`[Inference broker] Resident model ${model} release was not confirmed:`, result);
      } else {
        console.info(`[Inference broker] Resident model ${model} released:`, result);
      }
    } catch (error) {
      // Keep rest non-fatal, but never hide why the provider rejected the release.
      console.warn(`[Inference broker] Failed to release resident model ${model}:`, error);
    }
    return released;
  }

  releaseResidencyLease(leaseId, residentId) {
    return this.residencyManager.releaseLease(leaseId, residentId);
  }

  getResidencyStatus() {
    this.#syncResourceMode();
    const status = this.residencyManager.getStatus();
    houseDebug.log('residency', 'status_snapshot', {
      active_inferences: status.active?.length ?? null,
      resident_holds: status.resident_holds?.length ?? null,
      leases: status.leases?.length ?? null,
    });
    return status;
  }

  async execute(request, { onEvent, onDispatch, onAdmissionState, onLifecycle, admissionLease = null, queueSignal = null, lane = 'standard' } = {}) {
    if (this.closed) throw new Error('House inference broker is closed');
    if (onEvent !== undefined && typeof onEvent !== 'function') {
      throw new TypeError('Inference onEvent must be a function');
    }
    if (onDispatch !== undefined && typeof onDispatch !== 'function') {
      throw new TypeError('Inference onDispatch must be a function');
    }
    if (onAdmissionState !== undefined && typeof onAdmissionState !== 'function') {
      throw new TypeError('Inference onAdmissionState must be a function');
    }
    if (onLifecycle !== undefined && typeof onLifecycle !== 'function') {
      throw new TypeError('Inference onLifecycle must be a function');
    }
    if (queueSignal !== null && (typeof queueSignal?.addEventListener !== 'function' ||
        typeof queueSignal?.removeEventListener !== 'function' ||
        typeof queueSignal.aborted !== 'boolean')) {
      throw new TypeError('Inference queueSignal must be an AbortSignal');
    }

    const inferenceLane = normalizeInferenceLane(lane);
    const debugStartedAt = Date.now();
    const invocationStartedAt = new Date(debugStartedAt).toISOString();
    const initial = normalizeInferenceRequest(request);
    const thinkingMode = initial.thinking === undefined ? 'model_default' : initial.thinking ? 'enabled' : 'disabled';
    const modelLabel = `${initial.model.provider_id}/${initial.model.model_id}`;
    const reportLifecycle = (phase, details = {}) => {
      const record = Object.freeze({
        phase,
        occurred_at: new Date().toISOString(),
        elapsed_ms: Date.now() - debugStartedAt,
        request_id: initial.request_id,
        turn_id: initial.turn_id,
        resident_id: initial.resident_id,
        provider_id: initial.model.provider_id,
        model_id: initial.model.model_id,
        inference_lane: inferenceLane,
        ...details,
      });
      houseDebug.log('inference_lifecycle', phase, record);
      try {
        const observed = onLifecycle?.(record);
        if (observed && typeof observed.catch === 'function') observed.catch(() => {});
      } catch { /* diagnostics must never change inference outcomes */ }
    };
    reportLifecycle('request.accepted', { message_count: initial.messages.length, tool_count: initial.tools.length, thinking_mode: thinkingMode });
    houseDebug.log('inference', 'request_accepted', { request_id: initial.request_id, turn_id: initial.turn_id, resident_id: initial.resident_id, model: modelLabel, inference_lane: inferenceLane, message_count: initial.messages.length, tool_count: initial.tools.length, thinking_mode: thinkingMode });
    const modelKey = `${initial.model.provider_id}/${initial.model.model_id}`;
    this.#syncResourceMode();
    const normalized = normalizeInferenceRequest({
      ...initial,
      options: {
        ...initial.options,
        keep_alive: resolveProviderKeepAlive(
          this.residencyManager, modelKey, initial.options.keep_alive,
        ),
      },
    });
    const adapter = this.adapters.get(normalized.model.provider_id);
    if (!adapter) throw new Error(`No inference adapter registered for provider: ${normalized.model.provider_id}`);

    const controller = new AbortController();
    // A cooperative yield can withdraw work that is still waiting for an
    // inference slot, but it must never abort a provider request after dispatch.
    const admissionSignal = queueSignal
      ? AbortSignal.any([controller.signal, queueSignal])
      : controller.signal;
    const externalSignal = normalized.signal;
    const abortFromExternal = () => controller.abort(
      externalSignal.reason ?? new Error('Inference cancelled by caller'),
    );
    if (externalSignal?.aborted) abortFromExternal();
    else externalSignal?.addEventListener('abort', abortFromExternal, { once: true });

    let deadlineTimer = null;
    if (normalized.deadline_at) {
      const remaining = Date.parse(normalized.deadline_at) - Date.now();
      if (remaining <= 0) controller.abort(new Error('Inference deadline exceeded before admission'));
      else deadlineTimer = setTimeout(
        () => controller.abort(new Error('Inference deadline exceeded')),
        remaining,
      );
    }

    let release = null;
    let handle = null;
    let iterator = null;
    let terminal = null;
    let dispatched = false;
    let dispatchedAt = null;
    let firstContentAt = null;
    let invocationStatus = 'failed';
    let providerAttemptStarted = false;
    let finishReason = null;
    let errorCode = null;
    const usageMetrics = {};
    let admissionStartedAt = null;
    const emitted = [];
    const validate = createInferenceEventValidator(normalized.request_id);

    try {
      if (controller.signal.aborted) {
        throw this.#abortError(controller.signal, false);
      }
      if (queueSignal?.aborted) {
        throw queueSignal.reason ?? new Error('Inference request yielded before provider dispatch');
      }
      this.#assertProviderModelLaneAvailable(
        normalized.model.provider_id,
        normalized.model.model_id,
      );
      let acquiredFromScheduler = false;
      if (admissionLease) {
        release = assertHouseInferenceAdmissionLease(admissionLease).claim();
      } else {
        admissionStartedAt = Date.now();
        reportLifecycle('admission.waiting');
        await onAdmissionState?.('waiting');
        release = await this.scheduler.acquire({ signal: admissionSignal, lane: inferenceLane });
        acquiredFromScheduler = true;
      }
      if (controller.signal.aborted) {
        throw this.#abortError(controller.signal, false);
      }
      if (queueSignal?.aborted) {
        throw queueSignal.reason ?? new Error('Inference request yielded before provider dispatch');
      }
      if (acquiredFromScheduler) {
        reportLifecycle('admission.acquired', {
          wait_ms: admissionStartedAt === null ? null : Date.now() - admissionStartedAt,
        });
        await onAdmissionState?.('admitted');
      } else {
        reportLifecycle('admission.lease_claimed');
      }

      // Wait for any in-flight keep-alive operation for this model. Then
      // refresh the policy and mark the model active synchronously before
      // yielding to dispatch observers, so pressure reconciliation cannot
      // unload the model between admission and provider start.
      await this.#awaitResidencyUpdate(modelKey);
      if (controller.signal.aborted) throw this.#abortError(controller.signal, false);
      if (queueSignal?.aborted) {
        throw queueSignal.reason ?? new Error('Inference request yielded before provider dispatch');
      }
      // Another request may have become uncertain while this one waited for
      // admission or model-residency work. Re-check immediately pre-dispatch.
      this.#assertProviderModelLaneAvailable(
        normalized.model.provider_id,
        normalized.model.model_id,
      );
      this.#syncResourceMode();
      const dispatchKeepAlive = resolveProviderKeepAlive(
        this.residencyManager, modelKey, initial.options.keep_alive,
      );
      const adapterRequest = normalizeInferenceRequest({
        ...normalized,
        options: { ...normalized.options, keep_alive: dispatchKeepAlive },
        signal: controller.signal,
      });
      // Adapter preparation is read-only and must complete before the durable
      // provider-dispatch boundary. Cancellation here is safely not_dispatched.
      if (typeof adapter.prepareInference === 'function') {
        reportLifecycle('provider.preparing');
        await adapter.prepareInference(adapterRequest, {
          signal: controller.signal,
          onLifecycle: (phase, details = {}) => reportLifecycle(`preflight.${phase}`, details),
        });
        if (controller.signal.aborted) throw this.#abortError(controller.signal, false);
        if (queueSignal?.aborted) {
          throw queueSignal.reason ?? new Error('Inference request yielded before provider dispatch');
        }
        this.#assertProviderModelLaneAvailable(normalized.model.provider_id, normalized.model.model_id);
      }
      this.residencyManager.beginInference(modelKey, normalized.request_id);
      // House marks the turn dispatched only after broker validation/admission,
      // immediately before the provider adapter begins its request.
      dispatchedAt = new Date().toISOString();
      if(typeof this.storage?.beginProviderAttempt==='function'){
        this.storage.beginProviderAttempt({
          request_id:normalized.request_id,turn_id:normalized.turn_id,resident_id:normalized.resident_id,
          provider_id:normalized.model.provider_id,model_id:normalized.model.model_id,
          started_at:invocationStartedAt,dispatched_at:dispatchedAt,
        });
        providerAttemptStarted=true;
      }
      const dispatchObservation = onDispatch?.();
      if (dispatchObservation && typeof dispatchObservation.then === 'function') {
        await dispatchObservation;
      }
      // Crossing the dispatch observer is the final turn-ownership boundary.
      // In particular, a human interaction arriving after the House turn is
      // marked dispatched must not retract a request that is now committed to
      // the provider. Only queueing work is cooperatively withdrawable.
      // Re-check provider lane state after the dispatch observer. House's native observer is
      // synchronous, so its state transition and this check cannot be split by
      // a slow progress consumer; custom async observers are revalidated too.
      this.#assertProviderModelLaneAvailable(
        normalized.model.provider_id,
        normalized.model.model_id,
      );
      dispatched = true;
      reportLifecycle('provider.dispatch_started', { thinking_mode: thinkingMode });
      houseDebug.log('inference', 'provider_dispatch', { request_id: normalized.request_id, turn_id: normalized.turn_id, resident_id: normalized.resident_id, model: modelKey, thinking_mode: thinkingMode });
      this.knownUnloadedModels.delete(modelKey);
      handle = assertInferenceExecutionHandle(await adapter.startInference(adapterRequest, {
        onLifecycle: (phase, details = {}) => reportLifecycle(`transport.${phase}`, details),
      }));
      this.storage?.markProviderAttemptRunning?.(normalized.request_id);
      reportLifecycle('provider.execution_handle_ready');
      iterator = handle.events[Symbol.asyncIterator]();
      // Provider activity includes private thinking tokens. They are not
      // user-visible output, but they prove the model is actively generating;
      // an idle timeout must not kill a live generation merely because the
      // model has not emitted its first visible content or tool call yet.
      let lastProviderActivityAt = Date.now();

      while (true) {
        const idleRemainingMs = this.idleTimeoutMs > 0
          ? Math.max(1, this.idleTimeoutMs - (Date.now() - lastProviderActivityAt))
          : 0;
        const next = await nextOrAbort(iterator, controller.signal, idleRemainingMs, () => {
          if (!controller.signal.aborted) {
            const timeout = new Error(`Inference stream produced no provider activity for ${this.idleTimeoutMs}ms`);
            timeout.code = 'inference_idle_timeout';
            controller.abort(timeout);
          }
        });
        if (next.done) break;
        const event = validate(next.value);
        lastProviderActivityAt = Date.now();
        if (event.type === 'content.delta' && firstContentAt === null) firstContentAt = new Date().toISOString();
        if (event.type === 'usage') Object.assign(usageMetrics, event.data);
        emitted.push(event);
        if (onEvent) await onEvent(event);
        if (['completed', 'failed', 'cancelled'].includes(event.type)) {
          terminal = event;
          break;
        }
      }

      if (!terminal) {
        throw new Error('Inference adapter stream ended without a terminal event');
      }
      invocationStatus = terminal.type === 'completed' ? 'completed'
        : terminal.type === 'cancelled' ? 'cancelled' : 'failed';
      finishReason = terminal.type === 'completed' ? terminal.data.finish_reason : null;
      reportLifecycle('provider.terminal', {
        terminal_type: terminal.type,
        sequence: terminal.sequence,
        finish_reason: terminal.type === 'completed' ? terminal.data.finish_reason : null,
      });
      houseDebug.log('inference', 'provider_terminal', { request_id: normalized.request_id, model: modelKey, terminal_type: terminal.type, sequence: terminal.sequence, elapsed_ms: Date.now() - debugStartedAt });
      if (terminal.type === 'failed') {
        const error = new Error(terminal.data.message);
        error.code = terminal.data.code;
        error.retryable = terminal.data.retryable;
        if (terminal.data.diagnostics) error.diagnostics = terminal.data.diagnostics;
        error.inferenceResult = Object.freeze({ status: 'failed', terminal, events: Object.freeze(emitted) });
        throw error;
      }
      if (terminal.type === 'cancelled' && !terminal.data.confirmed) {
        const error = new Error('Inference adapter reported cancellation without backend confirmation');
        error.cancellationConfirmed = false;
        error.inferenceResult = Object.freeze({ status: 'cancellation_unconfirmed', terminal, events: Object.freeze(emitted) });
        throw error;
      }

      return Object.freeze({
        status: terminal.type === 'cancelled' ? 'cancelled' : 'completed',
        request_id: normalized.request_id,
        terminal,
        events: Object.freeze(emitted),
      });
    } catch (error) {
      const providerLaneAdmissionFailure = [
        'inference_provider_model_quarantined',
        'inference_provider_lane_state_unavailable',
      ].includes(error?.code);
      invocationStatus = providerLaneAdmissionFailure
        ? 'not_dispatched'
        : error?.code === 'inference_cancellation_unconfirmed' || error?.cancellationConfirmed === false
          ? 'uncertain' : !dispatched ? 'not_dispatched' : 'failed';
      if (invocationStatus === 'uncertain') {
        const previousLaneHold = this.uncertainProviderModelLanes.get(modelKey);
        this.uncertainProviderModelLanes.set(modelKey, {
          persistenceFailed: true,
          requestIds: new Set([...(previousLaneHold?.requestIds || []), normalized.request_id]),
        });
      }
      errorCode = typeof error?.code === 'string' && /^[A-Za-z0-9_.:-]{1,120}$/.test(error.code)
        ? error.code : null;
      reportLifecycle('request.failed', {
        error_name: error?.name || 'Error',
        error_code: error?.code || null,
        aborted: controller.signal.aborted,
        dispatched,
        provider_lane_admission_blocked: providerLaneAdmissionFailure,
      });
      houseDebug.error('inference', 'request_failed', error, { request_id: normalized.request_id, turn_id: normalized.turn_id, resident_id: normalized.resident_id, model: modelKey, dispatched, elapsed_ms: Date.now() - debugStartedAt, emitted_event_count: emitted.length, provider_diagnostics: error?.diagnostics ? { done_reason: error.diagnostics.done_reason, prompt_eval_count: error.diagnostics.prompt_eval_count, eval_count: error.diagnostics.eval_count, total_duration: error.diagnostics.total_duration, load_duration: error.diagnostics.load_duration, prompt_eval_duration: error.diagnostics.prompt_eval_duration, eval_duration: error.diagnostics.eval_duration, saw_thinking: error.diagnostics.saw_thinking, saw_content: error.diagnostics.saw_content, saw_tool_call: error.diagnostics.saw_tool_call } : null });
      if (controller.signal.aborted && !dispatched) {
        throw this.#abortError(controller.signal, false);
      }
      if (controller.signal.aborted && dispatched && !handle) {
        // The adapter dispatch boundary was crossed, but House never received
        // a handle whose cancellation could be confirmed. Preserve uncertainty
        // in the durable provider-attempt ledger, even when nextOrAbort rejected
        // with the caller's plain abort reason rather than a coded error.
        invocationStatus = 'uncertain';
        errorCode = 'inference_cancellation_unconfirmed';
        const uncertain = new Error('Inference dispatch began, but no execution handle was returned to confirm cancellation');
        uncertain.code = 'inference_cancellation_unconfirmed';
        uncertain.cancellationConfirmed = false;
        uncertain.cause = error;
        throw uncertain;
      }
      if (controller.signal.aborted && dispatched && handle) {
        const confirmed = await cancelInferenceConfirmed(handle, {
          reason: controller.signal.reason?.message ?? 'Inference cancelled',
        });
        if (!confirmed) {
          // The original iterator rejection is often just the external abort
          // reason. It does not itself encode provider uncertainty. Persist the
          // safety classification before throwing the normalized error.
          invocationStatus = 'uncertain';
          errorCode = 'inference_cancellation_unconfirmed';
          const reason = controller.signal.reason?.message || 'inference was interrupted';
          const uncertain = new Error(`Inference was interrupted (${reason}), but backend cancellation could not be confirmed`);
          uncertain.code = 'inference_cancellation_unconfirmed';
          uncertain.cancellationConfirmed = false;
          uncertain.cause = error;
          throw uncertain;
        }
        const cancelled = Object.freeze({
          schema_version: 1,
          request_id: normalized.request_id,
          sequence: emitted.length + 1,
          type: 'cancelled',
          occurred_at: new Date().toISOString(),
          data: Object.freeze({
            confirmed: true,
            reason: controller.signal.reason?.message ?? 'Inference cancelled',
          }),
        });
        emitted.push(cancelled);
        if (onEvent) await onEvent(cancelled);
        invocationStatus = 'cancelled';
        return Object.freeze({
          status: 'cancelled',
          request_id: normalized.request_id,
          terminal: cancelled,
          events: Object.freeze(emitted),
        });
      }
      throw error;
    } finally {
      if (this.storage) {
        const finishedAt = new Date().toISOString();
        const inputTokens = usageMetrics.input_tokens ?? null;
        const outputTokens = usageMetrics.output_tokens ?? null;
        const totalTokens = usageMetrics.total_tokens ??
          (inputTokens !== null && outputTokens !== null ? inputTokens + outputTokens : null);
        const firstContentElapsed = firstContentAt && dispatchedAt
          ? Math.max(0, Date.parse(firstContentAt) - Date.parse(dispatchedAt)) : null;
        if(providerAttemptStarted&&typeof this.storage.finishProviderAttempt==='function'){
          try{
            this.storage.finishProviderAttempt({
              request_id:normalized.request_id,status:invocationStatus,error_code:errorCode,
              wall_duration_ms:Math.max(0,Date.now()-debugStartedAt),finished_at:finishedAt,
            });
            if (invocationStatus === 'uncertain') {
              const previousLaneHold = this.uncertainProviderModelLanes.get(modelKey);
              this.uncertainProviderModelLanes.set(modelKey, {
                persistenceFailed: false,
                requestIds: new Set([...(previousLaneHold?.requestIds || []), normalized.request_id]),
              });
            }
          }catch(storageError){
            if (invocationStatus === 'uncertain') {
              const previousLaneHold = this.uncertainProviderModelLanes.get(modelKey);
              this.uncertainProviderModelLanes.set(modelKey, {
                persistenceFailed: true,
                requestIds: new Set([...(previousLaneHold?.requestIds || []), normalized.request_id]),
              });
            }
            houseDebug.error('inference','provider_attempt_persistence_failed',storageError,{
              request_id:normalized.request_id,turn_id:normalized.turn_id,resident_id:normalized.resident_id,
            });
          }
        }
        try {
          this.storage.recordInferenceInvocation({
            request_id: normalized.request_id,
            turn_id: normalized.turn_id,
            resident_id: normalized.resident_id,
            provider_id: normalized.model.provider_id,
            model_id: normalized.model.model_id,
            status: invocationStatus,
            finish_reason: finishReason,
            error_code: errorCode,
            input_tokens: inputTokens,
            output_tokens: outputTokens,
            total_tokens: totalTokens,
            cached_input_tokens: usageMetrics.cached_input_tokens ?? null,
            cache_write_tokens: usageMetrics.cache_write_tokens ?? null,
            reasoning_tokens: usageMetrics.reasoning_tokens ?? null,
            provider_duration_ms: usageMetrics.duration_ms ?? null,
            wall_duration_ms: Math.max(0, Date.now() - debugStartedAt),
            time_to_first_content_ms: firstContentElapsed,
            started_at: invocationStartedAt,
            dispatched_at: dispatchedAt,
            first_content_at: firstContentAt,
            finished_at: finishedAt,
          });
        } catch (storageError) {
          houseDebug.error('inference', 'usage_persistence_failed', storageError, {
            request_id: normalized.request_id, turn_id: normalized.turn_id,
            resident_id: normalized.resident_id,
          });
        }
      }
      if (invocationStatus === 'uncertain' && providerAttemptStarted) {
        const attempt = this.storage?.getProviderAttempt?.(normalized.request_id) || {
          request_id: normalized.request_id,
          turn_id: normalized.turn_id,
          resident_id: normalized.resident_id,
          provider_id: normalized.model.provider_id,
          model_id: normalized.model.model_id,
        };
        if (['uncertain', 'dispatching', 'running'].includes(attempt.status)) {
          this.#watchLateBackendConfirmation(handle, attempt);
        }
      }
      houseDebug.log('inference', 'request_cleanup', { request_id: normalized.request_id, model: modelKey, dispatched, elapsed_ms: Date.now() - debugStartedAt });
      if (deadlineTimer) clearTimeout(deadlineTimer);
      externalSignal?.removeEventListener('abort', abortFromExternal);
      if (iterator && typeof iterator.return === 'function' && !controller.signal.aborted) {
        // On a normal terminal event, close the suspended generator and await
        // its finally/cleanup path before releasing admission. When the request
        // is aborted, iterator.return() may queue behind a pending iterator.next()
        // that cannot settle until the transport is closed. In that case, close
        // the handle below to abort the transport, but do not await generator
        // return: backend cancellation is separately confirmed (or marked
        // uncertain) by the cancellation path.
        try { await iterator.return(); } catch { /* preserve the primary outcome */ }
      }
      if (handle) {
        try { await handle.close(); } catch { /* cleanup failure must not mask inference outcome */ }
        reportLifecycle('execution_handle.closed');
      }
      // Local stream closure is not provider-idle confirmation. Keep the model
      // active in House residency accounting and skip provider keep-alive calls
      // until the exact uncertain request is owner-reconciled.
      if (invocationStatus !== 'uncertain') {
        this.residencyManager.endInference(normalized.request_id);
      }
      const awakeHolds = this.residencyManager.getResidentHolds?.().filter(hold => hold.model === modelKey) || [];
      const deferredLeases = this.residencyManager.getLeases?.().filter(lease => lease.model === modelKey) || [];
      if (invocationStatus === 'uncertain') {
        // Deliberately leave provider/model state untouched.
      } else if (invocationStatus === 'failed' && errorCode === 'inference_gpu_out_of_memory') {
        // A CUDA OOM means this runner is not a useful warm resident. Drop its
        // provider allocation even when an awake resident or temporary lease
        // would normally pin it. The House model assignment stays intact; a
        // later deliberate inference can load it afresh.
        await this.#discardModelAfterGpuOutOfMemory(
          adapter, normalized.model.model_id, modelKey, normalized.resident_id,
        );
        this.pendingResidencyReleases.delete(modelKey);
      } else if (this.pendingOomResidencyReleases.has(modelKey)) {
        await this.#discardModelAfterGpuOutOfMemory(
          adapter, normalized.model.model_id, modelKey, normalized.resident_id,
        );
      } else if (awakeHolds.length) {
        // Re-evaluate the resource policy after generation ends. Under pressure
        // a resident keeps its assigned model preference, but not an indefinite
        // warm allocation.
        try {
          const keepAlive = providerKeepAlive(this.residencyManager.getKeepAlive(modelKey));
          const retained = await this.#retainModel(adapter, normalized.model.model_id, keepAlive);
          if (!retained?.retained && retained?.reason !== 'model_not_loaded') {
            for (const hold of awakeHolds) this.residencyManager.setResidentAsleep(hold.resident_id);
          }
        } catch {
          for (const hold of awakeHolds) this.residencyManager.setResidentAsleep(hold.resident_id);
        }
        this.pendingResidencyReleases.delete(modelKey);
      } else if (deferredLeases.length) {
        // A lease remains authoritative even if the resident who requested it
        // went to sleep during this inference.
        const lease = deferredLeases[0];
        try {
          const remaining = Math.max(1, Math.ceil(lease.remaining_ms / 1000));
          const retained = await this.#retainModel(adapter, normalized.model.model_id, `${remaining}s`);
          if (!retained?.retained) this.residencyManager.releaseLease(lease.id, lease.resident_id);
        } catch {
          this.residencyManager.releaseLease(lease.id, lease.resident_id);
        }
        this.pendingResidencyReleases.delete(modelKey);
      } else if (this.pendingResidencyReleases.delete(modelKey)) {
        try { await this.#retainModel(adapter, normalized.model.model_id, 0); }
        catch { /* the model may already have unloaded */ }
      }
      if (release) {
        release();
        reportLifecycle('admission.released');
      }
    }
  }

  #abortError(signal, dispatched) {
    const error = new Error(signal.reason?.message ?? 'Inference cancelled');
    error.code = 'inference_cancelled_before_dispatch';
    error.cancellationConfirmed = !dispatched;
    error.cause = signal.reason;
    return error;
  }

  async close() {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    const operation = (async () => {
      // Allow late exact-slot confirmation a short shutdown window while the
      // database is still open. Anything not proven idle remains durably
      // uncertain and is re-observed on the next runtime startup.
      const confirmationDeadline = Date.now() + this.backendConfirmationCloseGraceMs;
      while (this.pendingBackendConfirmations.size > 0 && Date.now() < confirmationDeadline) {
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      for (const watcher of this.pendingBackendConfirmations.values()) {
        watcher.controller.abort(new Error('Inference broker is closing'));
      }
      this.pendingBackendConfirmations.clear();
      this.queuedBackendConfirmations.clear();
      this.backendConfirmationQueue.length = 0;

      const entries = [...this.adapters.entries()];
      const outcomes = await Promise.all(entries.map(async ([providerId, adapter]) => {
        try {
          await adapter.close?.();
          this.adapters.delete(providerId);
          return null;
        } catch (error) {
          return new Error(`Inference adapter ${providerId} failed to close: ${error?.message || error}`, {
            cause: error,
          });
        }
      }));
      const failures = outcomes.filter(Boolean);
      if (failures.length > 0) {
        throw new AggregateError(failures, 'One or more inference adapters failed to close');
      }
      return true;
    })();
    this.closePromise = operation;
    try {
      return await operation;
    } finally {
      if (this.closePromise === operation) this.closePromise = null;
    }
  }

  getStats() {
    return Object.freeze({
      closed: this.closed,
      registered_providers: this.adapters.size,
      pending_backend_confirmations: this.pendingBackendConfirmations.size,
      queued_backend_confirmations: this.queuedBackendConfirmations.size,
      scheduler: this.scheduler.getStats?.() ?? null,
      residency: this.residencyManager.getStatus(),
    });
  }
}
