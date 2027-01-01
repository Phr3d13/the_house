/**
 * House-owned turn admission and serialization.
 *
 * This coordinator is the sole owner of per-resident FIFO admission and
 * global inference permits for House API turns. Runtime adapters receive an
 * already-admitted execution context and must not enqueue or acquire again.
 */
import { HouseTurnExecutionLease } from './execution-lease.js';
import { HouseInferenceAdmissionLease } from '../inference/admission-lease.js';
import { normalizeInferenceLane } from '../inference/inference-scheduler.js';
import { houseDebug } from '../diagnostics/debug-logger.js';

function createCooperativeYieldError(reason) {
  const error = new Error('House safely yielded queued inference for ' + reason);
  error.code = 'house_cooperative_yield';
  error.houseCooperativeYield = true;
  error.houseCooperativeYieldReason = reason;
  return error;
}

function markCooperativeYield(request, reason) {
  request.cooperativeYieldRequested = true;
  request.cooperativeYieldReason = reason;
  if (!request.cooperativeYieldController.signal.aborted) {
    request.cooperativeYieldController.abort(createCooperativeYieldError(reason));
  }
}

export class HouseTurnCoordinator {
  constructor({ inferenceScheduler } = {}) {
    if (!inferenceScheduler || typeof inferenceScheduler.acquire !== 'function') {
      throw new TypeError('HouseTurnCoordinator requires the House inference scheduler');
    }
    this.inferenceScheduler = inferenceScheduler;
    this.residentTails = new Map();
    this.requests = new Map();
    this.pendingCooperativeYields = new Map();
    this.activeByResident = new Map();
    this.idleWaiters = new Map();
    this.turnSettlementWaiters = new Map();
    this.settledTurnIds = new Set();
    this.closed = false;
    this.closeReason = null;
  }

  async runTurn({
    turnId, residentId, onPhase, deadline_at = null,
    timeout_ms = null, timeout_source = null,
    inferenceLane = 'interactive', cooperativeYieldable = false,
    cooperativeYieldOnHumanInteraction = false,
  }, operation) {
    if (this.closed) {
      const reason = this.closeReason?.message || 'House turn coordinator is shutting down';
      const error = new Error('House turn coordinator is closed');
      error.houseRuntimeCancelled = true;
      error.houseRuntimeCancellationReason = reason;
      throw error;
    }
    if (typeof turnId !== 'string' || !turnId ||
        typeof residentId !== 'string' || !residentId ||
        typeof operation !== 'function' ||
        (onPhase !== undefined && typeof onPhase !== 'function')) {
      throw new TypeError('runTurn requires turnId, residentId, and an operation');
    }
    if (this.requests.has(turnId)) throw new Error(`Duplicate House turn request ID: ${turnId}`);

    const lane = normalizeInferenceLane(inferenceLane);
    if (deadline_at !== null &&
        (typeof deadline_at !== 'string' || !Number.isFinite(Date.parse(deadline_at)))) {
      throw new TypeError('House turn coordinator deadline_at must be a valid date/time string');
    }
    // The durable turn ID is unique and stable across House subsystems.
    const traceId = turnId;
    const traceContext = { trace_id: traceId, turn_id: turnId, resident_id: residentId };
    const withTrace = operation => houseDebug.runWithContext(traceContext, operation);
    const lease = new HouseTurnExecutionLease({ turnId, residentId, traceId, inferenceLane: lane });
    let deadlineTimer = null;
    if (deadline_at !== null) {
      const expireBeforeDispatch = () => {
        const error = new Error('House turn deadline exceeded before runtime dispatch');
        error.code = 'house_turn_timeout';
        error.houseRuntimeDeadlineExceeded = true;
        // The deadline fired before the runtime/provider handoff. No model
        // request or capability could have executed, so this is a confirmed,
        // side-effect-free timeout that may be retried by bounded autonomy.
        error.cancellationConfirmed = true;
        error.retryable = true;
        error.houseRuntimeSideEffects = false;
        error.houseRuntimeTimeout = Object.freeze({
          timeout_ms: Number.isSafeInteger(timeout_ms) ? timeout_ms : null,
          timeout_source: typeof timeout_source === 'string' ? timeout_source : 'unspecified',
          deadline_at,
          phase: 'before_runtime_dispatch',
        });
        houseDebug.error('turn', 'deadline_exceeded_before_dispatch', error, {
          turn_id: turnId,
          resident_id: residentId,
          ...error.houseRuntimeTimeout,
        });
        lease.cancelBeforeDispatch(error);
      };
      const remaining = Date.parse(deadline_at) - Date.now();
      if (remaining <= 0) expireBeforeDispatch();
      else deadlineTimer = setTimeout(expireBeforeDispatch, remaining);
    }
    const pendingYield = this.pendingCooperativeYields.get(turnId);
    if (pendingYield) this.pendingCooperativeYields.delete(turnId);
    const pendingYieldMatches = pendingYield?.residentId === residentId &&
      pendingYield.expiresAt > Date.now() && cooperativeYieldable === true;
    const cooperativeYieldController = new AbortController();
    const request = {
      turnId,
      residentId,
      lease,
      signal: lease.signal,
      phase: 'resident_queue',
      admitted: false,
      inferenceLane: lane,
      cooperativeYieldable: cooperativeYieldable === true,
      cooperativeYieldOnHumanInteraction: cooperativeYieldOnHumanInteraction === true,
      cooperativeYieldController,
      cooperativeYieldRequested: Boolean(pendingYieldMatches),
      cooperativeYieldReason: pendingYieldMatches ? pendingYield.reason : null,
    };
    if (pendingYieldMatches) {
      cooperativeYieldController.abort(createCooperativeYieldError(pendingYield.reason));
    }
    this.requests.set(turnId, request);

    const previous = this.residentTails.get(residentId) || Promise.resolve();
    let releaseResident;
    const residentGate = new Promise(resolve => { releaseResident = resolve; });
    const tail = previous.then(() => residentGate);
    this.residentTails.set(residentId, tail);

    const admissionSignal = AbortSignal.any([lease.signal, cooperativeYieldController.signal]);
    let inferenceAdmission = null;
    let operationStarted = false;
    const reportPhase = async phase => {
      request.phase = phase;
      if (onPhase) await withTrace(() => onPhase(phase, lease.getSnapshot()));
    };
    try {
      await reportPhase('resident_queue');
      await this.#waitForPrevious(previous, admissionSignal);
      if (this.closed) throw new Error('House turn coordinator is shutting down');
      await reportPhase('inference_queue');
      const releaseInference = await this.inferenceScheduler.acquire({ signal: admissionSignal, lane });
      inferenceAdmission = new HouseInferenceAdmissionLease(releaseInference);
      if (cooperativeYieldController.signal.aborted) {
        throw cooperativeYieldController.signal.reason || createCooperativeYieldError('human_interaction');
      }
      if (this.closed) throw new Error('House turn coordinator is shutting down');

      request.admitted = true;
      lease.markAdmitted();
      this.activeByResident.set(residentId, turnId);
      await reportPhase('active');
      const executionContext = Object.freeze({
        ...lease.context,
        inferenceAdmission,
        // Broker callers may combine this with the turn signal for a provider
        // request. Any active-request abort must go through the broker's normal
        // cancellation and exact backend-idle confirmation path.
        cooperativeYieldSignal: cooperativeYieldController.signal,
        shouldYield: () => request.cooperativeYieldRequested === true,
        getYieldRequest: () => request.cooperativeYieldRequested
          ? Object.freeze({ reason: request.cooperativeYieldReason || 'human_interaction' })
          : null,
      });
      withTrace(() => houseDebug.log('turn', 'execution_started', { phase: request.phase, inference_lane: lane }));
      try {
        operationStarted = true;
        const result = await withTrace(() => operation(executionContext));
        withTrace(() => houseDebug.log('turn', 'execution_completed', { phase: request.phase }));
        return result;
      } catch (error) {
        if (error?.houseRuntimeCancelled === true) {
          withTrace(() => houseDebug.log('turn', 'execution_cancelled', { phase: request.phase }, 'info'));
        } else {
          withTrace(() => houseDebug.error('turn', 'execution_failed', error, { phase: request.phase }));
        }
        throw error;
      }
    } catch (error) {
      if (!operationStarted && !lease.signal.aborted && cooperativeYieldController.signal.aborted) {
        throw cooperativeYieldController.signal.reason || createCooperativeYieldError('human_interaction');
      }
      if (lease.signal.aborted) {
        const abortReason = lease.signal.reason;
        if (abortReason?.houseRuntimeDeadlineExceeded === true) throw abortReason;
        const reason = abortReason?.message || 'Cancelled by House owner';
        const cancelled = new Error('Turn cancelled before runtime dispatch');
        cancelled.houseRuntimeCancelled = true;
        cancelled.houseRuntimeCancellationReason = reason;
        cancelled.cause = error;
        throw cancelled;
      }
      throw error;
    } finally {
      if (deadlineTimer) clearTimeout(deadlineTimer);
      withTrace(() => houseDebug.log('turn', 'settled', { phase: lease.getSnapshot().phase }));
      lease.markSettled();
      inferenceAdmission?.release();
      releaseResident();
      if (tail) {
        // A cancelled queued entry must remain in the resident's FIFO chain
        // until its predecessor settles; deleting it immediately would let a
        // later request overtake the still-running predecessor.
        void tail.then(() => {
          if (this.residentTails.get(residentId) === tail) this.residentTails.delete(residentId);
        });
      }
      if (this.requests.get(turnId) === request) this.requests.delete(turnId);
      this.#notifyTurnSettled(turnId);
      if (this.activeByResident.get(residentId) === turnId) {
        this.activeByResident.delete(residentId);
      }
      this.#notifyIdle(residentId);
    }
  }

  #waitForPrevious(previous, signal) {
    if (signal.aborted) return Promise.reject(signal.reason || new Error('Turn cancelled'));
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        signal.removeEventListener('abort', onAbort);
        reject(signal.reason || new Error('Turn cancelled'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      previous.then(
        value => {
          signal.removeEventListener('abort', onAbort);
          resolve(value);
        },
        error => {
          signal.removeEventListener('abort', onAbort);
          reject(error);
        },
      );
    });
  }

  requestCooperativeYield(residentId, reason = 'human_interaction') {
    if (typeof residentId !== 'string' || !residentId) return false;
    // Mark the active and already-queued autonomous requests. A cycle may be
    // waiting for its resident FIFO slot while the owner message is submitted;
    // it must still yield before starting a fresh provider request.
    const targets = [...this.requests.values()].filter(request =>
      request.residentId === residentId && request.cooperativeYieldOnHumanInteraction === true,
    );
    if (!targets.length) return false;
    const normalizedReason = String(reason || 'human_interaction').slice(0, 120);
    for (const request of targets) markCooperativeYield(request, normalizedReason);
    return true;
  }

  requestCooperativeYieldForTurn(turnId, residentId, reason = 'human_interjection') {
    if (typeof turnId !== 'string' || !turnId ||
        typeof residentId !== 'string' || !residentId) return false;
    const normalizedReason = String(reason || 'human_interjection').slice(0, 120);
    const request = this.requests.get(turnId);
    if (request) {
      if (request.residentId !== residentId || request.cooperativeYieldable !== true) return false;
      markCooperativeYield(request, normalizedReason);
      return true;
    }
    // A turn.started event can reach the UI just before the API registers its
    // coordinator request (runtime preparation happens in between). Remember
    // the exact-turn request briefly so that this race cannot silently turn
    // an interjection back into an ordinary queued message.
    for (const [pendingId, pending] of this.pendingCooperativeYields) {
      if (pending.expiresAt <= Date.now()) this.pendingCooperativeYields.delete(pendingId);
    }
    if (this.pendingCooperativeYields.size >= 256) {
      const oldest = this.pendingCooperativeYields.keys().next().value;
      if (oldest) this.pendingCooperativeYields.delete(oldest);
    }
    this.pendingCooperativeYields.set(turnId, {
      residentId,
      reason: normalizedReason,
      expiresAt: Date.now() + 60_000,
    });
    return true;
  }

  isCooperativeYieldRequested(turnId) {
    return this.requests.get(turnId)?.cooperativeYieldRequested === true;
  }

  cancelQueuedTurn(turnId, reason = 'Turn cancelled by House owner before runtime dispatch') {
    return this.cancelBeforeDispatch(turnId, reason);
  }

  cancelBeforeDispatch(turnId, reason = 'Turn cancelled by House owner before runtime dispatch') {
    const request = this.requests.get(turnId);
    if (!request) return false;
    return request.lease.cancelBeforeDispatch(reason);
  }

  cancelQueuedForResident(residentId, reason = 'Resident deactivated before runtime dispatch') {
    let cancelled = 0;
    for (const request of this.requests.values()) {
      if (request.residentId !== residentId) continue;
      if (request.lease.cancelBeforeDispatch(reason)) cancelled += 1;
    }
    return cancelled;
  }

  waitForTurn(turnId, { timeoutMs = 120_000 } = {}) {
    if (typeof turnId !== 'string' || !turnId) return Promise.reject(new TypeError('waitForTurn requires a turn ID'));
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 10 * 60_000) {
      return Promise.reject(new TypeError('waitForTurn timeout must be between 1ms and 10 minutes'));
    }
    if (this.settledTurnIds.has(turnId)) return Promise.resolve(true);
    return new Promise(resolve => {
      const waiters = this.turnSettlementWaiters.get(turnId) || new Set();
      let timer = null;
      const finish = settled => {
        if (timer) clearTimeout(timer);
        waiters.delete(finish);
        if (!waiters.size) this.turnSettlementWaiters.delete(turnId);
        resolve(settled);
      };
      waiters.add(finish);
      this.turnSettlementWaiters.set(turnId, waiters);
      timer = setTimeout(() => finish(false), timeoutMs);
      timer.unref?.();
      if (this.settledTurnIds.has(turnId)) finish(true);
    });
  }

  #notifyTurnSettled(turnId) {
    this.settledTurnIds.add(turnId);
    if (this.settledTurnIds.size > 2048) {
      const oldest = this.settledTurnIds.values().next().value;
      if (oldest) this.settledTurnIds.delete(oldest);
    }
    const waiters = this.turnSettlementWaiters.get(turnId);
    if (!waiters) return;
    this.turnSettlementWaiters.delete(turnId);
    for (const resolve of waiters) resolve(true);
  }

  isTurnActive(turnId) {
    const request = this.requests.get(turnId);
    return Boolean(request && request.admitted && request.phase === 'active');
  }

  getTurnExecutionPhase(turnId) {
    const request = this.requests.get(turnId);
    return request?.lease.getSnapshot().phase || null;
  }

  getResidentStats(residentId) {
    const requests = [...this.requests.values()].filter(request => request.residentId === residentId);
    return {
      active: requests.filter(request => request.admitted).length,
      queued: requests.filter(request => !request.admitted).length,
      turn_ids: requests.map(request => request.turnId),
    };
  }

  waitForResidentIdle(residentId) {
    if (!this.getResidentStats(residentId).active && !this.getResidentStats(residentId).queued) {
      return Promise.resolve();
    }
    return new Promise(resolve => {
      const waiters = this.idleWaiters.get(residentId) || new Set();
      waiters.add(resolve);
      this.idleWaiters.set(residentId, waiters);
    });
  }

  #notifyIdle(residentId) {
    const stats = this.getResidentStats(residentId);
    if (stats.active || stats.queued) return;
    const waiters = this.idleWaiters.get(residentId);
    if (!waiters) return;
    this.idleWaiters.delete(residentId);
    for (const resolve of waiters) resolve();
  }

  close(reason = new Error('House turn coordinator is shutting down')) {
    if (this.closed) return;
    this.closed = true;
    this.closeReason = reason instanceof Error ? reason : new Error(String(reason));
    for (const request of this.requests.values()) {
      request.lease.cancelBeforeDispatch(reason);
    }
  }

  getStats() {
    return {
      closed: this.closed,
      active: this.activeByResident.size,
      queued: [...this.requests.values()].filter(request => !request.admitted).length,
      residents: new Set([...this.requests.values()].map(request => request.residentId)).size,
    };
  }
}
