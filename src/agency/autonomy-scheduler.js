/**
 * House-owned resident autonomy scheduler.
 *
 * This is deliberately separate from inference admission and action scheduling:
 * it advances durable resident-owned work while preserving one inference at a
 * time. Inference slices are bounded; a resident's waking period is not.
 */
import { randomUUID } from 'node:crypto';
import { ResidentWorkStack } from './resident-work-stack.js';
import { houseDebug } from '../diagnostics/debug-logger.js';

function workRunIdFor(item) {
  return typeof item?.payload?.work_run_id === 'string' && item.payload.work_run_id
    ? item.payload.work_run_id
    : item?.type === 'work_run' && typeof item.source_id === 'string'
      ? item.source_id : null;
}

function isWorkRunWorkItem(item) {
  return Boolean(workRunIdFor(item));
}

function isUnsafeInterruptedToolCall(call) {
  return call?.awaiting_approval === true ||
    ['awaiting_approval', 'executing', 'uncertain', 'failed'].includes(call?.status);
}

function inspectInterruptedTurnOutcomes(storage, turn) {
  const toolCalls = storage.listConversationTurnToolCalls?.(turn.id) || [];
  const unresolvedToolCalls = toolCalls.filter(call => {
    const latestReview = storage.listConversationTurnToolCallReviews?.(
      turn.id, call.call_id,
    )?.at(-1) || null;
    const requiresReview = call.awaiting_approval === true ||
      !['requested', 'not_executed', 'succeeded'].includes(call.status);
    return requiresReview && (
      call.awaiting_approval === true ||
      !['confirmed_applied', 'confirmed_not_applied'].includes(latestReview?.decision)
    );
  });

  const providerAttempts = storage.listProviderAttempts?.({
    turn_id: turn.id, limit: 500,
  }) || [];
  const unresolvedProviderAttempts = providerAttempts.filter(attempt => {
    if (!['dispatching', 'running', 'uncertain'].includes(attempt.status)) return false;
    const latestReview = storage.listProviderRecoveryReviews?.({
      turn_id: turn.id, request_id: attempt.request_id,
    })?.at(-1) || null;
    return latestReview?.decision !== 'confirmed_provider_idle';
  });
  const legacyProviderUncertain = providerAttempts.length === 0 && (
    ['unknown', 'dispatching', 'in_flight'].includes(turn.dispatch_state) ||
    /backend cancellation could not be confirmed|provider outcome remains uncertain|inference_cancellation_unconfirmed|runtime outcome is uncertain|provider outcome could not be confirmed|cancellation could not be confirmed/i.test(String(turn.error || ''))
  ) && storage.listProviderRecoveryReviews?.({
    turn_id: turn.id, request_id: null,
  })?.at(-1)?.decision !== 'confirmed_provider_idle';

  return {
    unresolvedToolCalls,
    unresolvedProviderAttempts,
    providerUncertain: unresolvedProviderAttempts.length > 0 || legacyProviderUncertain,
  };
}

export class AutonomyScheduler {
  constructor(options = {}) {
    if (!options.storage || !options.api) {
      throw new TypeError('AutonomyScheduler requires House storage and API instances');
    }
    this.storage = options.storage;
    this.eventBus = options.eventBus || null;
    this.workStack = options.workStack || new ResidentWorkStack({
      storage: options.storage,
      now: options.now || (() => new Date()),
      onChange: (residentId, lifecycle) => this.#publishLifecycleChanged(residentId, lifecycle),
    });
    this.api = options.api;
    this.turnCoordinator = options.turnCoordinator || null;
    this.intervalMs = options.intervalMs ?? 30_000;
    this.now = options.now || (() => new Date());
    this.setIntervalFn = options.setIntervalFn || setInterval;
    this.clearIntervalFn = options.clearIntervalFn || clearInterval;
    this.timer = null;
    this.isRunning = false;
    this.isStopping = false;
    this.tickPromise = null;
    this.activeResidents = new Set();
    this.deferredResidents = new Set();
    this.idleWaitResidents = new Set();
    this.pendingWakeResidents = new Set();
    this.reconciledRestingResidents = new Set();
    this.lastServedResidentId = null;
    this.stopPromise = null;
    this.stopTimeoutMs = options.stopTimeoutMs ?? 15_000;
    this.dreamingCoordinator = options.dreamingCoordinator || null;
    this.residencyBroker = options.residencyBroker || null;
    this.resolveModelKey = options.resolveModelKey || null;
    this.maxSessionSlices = options.maxSessionSlices ?? 3;
    this.maxSessionDurationMs = options.maxSessionDurationMs ?? 30 * 60_000;
    this.sessionRestMs = options.sessionRestMs ?? 5 * 60_000;
    if (!Number.isSafeInteger(this.maxSessionSlices) || this.maxSessionSlices < 1 || this.maxSessionSlices > 100) {
      throw new TypeError('maxSessionSlices must be an integer between 1 and 100');
    }
    if (!Number.isSafeInteger(this.maxSessionDurationMs) || this.maxSessionDurationMs < 1000 || this.maxSessionDurationMs > 24 * 60 * 60_000) {
      throw new TypeError('maxSessionDurationMs must be between 1000ms and 24 hours');
    }
    if (!Number.isSafeInteger(this.sessionRestMs) || this.sessionRestMs < 1000 || this.sessionRestMs > 24 * 60 * 60_000) {
      throw new TypeError('sessionRestMs must be between 1000ms and 24 hours');
    }
  }


  async #blockResidentRecovery(residentId, reason, message) {
    await this.workStack.setMode(residentId, 'asleep', reason, { allowPending: true });
    const current = this.storage.getResidentAutonomySettings(residentId) || {};
    this.storage.updateResidentAutonomySettings(residentId, {
      ...current,
      next_wake_at: null,
      last_status: 'blocked_uncertain',
      last_error: message,
    });
    houseDebug.log('autonomy', 'stale_work_recovery_blocked', {
      resident_id: residentId, reason, message,
    });
  }

  async #reconcileStaleResidentWork(residentId) {
    const nowMs = this.now().getTime();
    const staleClaims = this.workStack.list(residentId).items.filter(item => {
      if (item.status !== 'claimed' || isWorkRunWorkItem(item)) return false;
      const expiresAt = Date.parse(item.lease_expires_at || '');
      return !Number.isFinite(expiresAt) || expiresAt <= nowMs;
    });
    if (!staleClaims.length) return;

    const blockRecovery = async (reason, message) => {
      await this.workStack.setMode(residentId, 'asleep', reason, { allowPending: true });
      const current = this.storage.getResidentAutonomySettings(residentId) || {};
      this.storage.updateResidentAutonomySettings(residentId, {
        ...current,
        next_wake_at: null,
        last_status: 'blocked_uncertain',
        last_error: message,
      });
      houseDebug.log('autonomy', 'stale_work_recovery_blocked', {
        resident_id: residentId, reason, message,
      });
    };

    for (const item of staleClaims) {
      const attemptKey = item.active_attempt_key || item.last_attempt_key;
      if (typeof attemptKey !== 'string' || !attemptKey.trim() ||
          typeof this.storage.getConversationTurnByIdempotencyKey !== 'function') {
        await blockRecovery(
          'provider_outcome_uncertain',
          'A stale resident-work claim has no verifiable attempt identity; owner review is required before further inference.',
        );
        return;
      }

      const turn = this.storage.getConversationTurnByIdempotencyKey(residentId, attemptKey) || null;
      if (!turn) {
        // House persists the turn before provider dispatch. No exact turn for
        // this attempt key therefore proves the worker stopped before dispatch.
        const requeued = await this.workStack.settle(
          residentId, item.id, item.lease_id, 'pending', {
            reason: 'worker_lease_expired_before_turn_creation',
            recovered_after_restart: true,
          },
        );
        if (!requeued?.success) {
          await blockRecovery(
            'provider_outcome_uncertain',
            'An expired resident-work claim could not be safely returned to the queue.',
          );
          return;
        }
        continue;
      }

      if (turn.resident_id !== residentId ||
          turn.idempotency_key !== attemptKey ||
          (item.payload?.conversation_id &&
            turn.conversation_id !== item.payload.conversation_id)) {
        await blockRecovery(
          'provider_outcome_uncertain',
          'A stale resident-work claim resolved to a turn outside its exact resident, conversation, or attempt identity.',
        );
        return;
      }

      if (turn.status === 'running' || turn.status === 'queued') {
        const stats = this.turnCoordinator?.getResidentStats?.(residentId);
        if ((stats?.active || 0) > 0 || (stats?.queued || 0) > 0) continue;
        await blockRecovery(
          'provider_outcome_uncertain',
          'The last resident-work turn is still recorded as active, but House cannot find its worker after restart.',
        );
        return;
      }

      if (!['completed', 'failed', 'cancelled', 'interrupted'].includes(turn.status)) {
        await blockRecovery(
          'provider_outcome_uncertain',
          'The last resident-work turn has an unknown lifecycle state; owner review is required before further inference.',
        );
        return;
      }

      const outcomes = inspectInterruptedTurnOutcomes(this.storage, turn);
      if (outcomes.unresolvedToolCalls.length || outcomes.providerUncertain) {
        const reason = outcomes.providerUncertain
          ? 'provider_outcome_uncertain' : 'capability_outcome_uncertain';
        const message = outcomes.providerUncertain
          ? 'The interrupted resident-work turn has an unresolved provider outcome; owner confirmation is required before further inference.'
          : `The interrupted resident-work turn has ${outcomes.unresolvedToolCalls.length} capability side effect(s) requiring owner evidence before further inference.`;
        await this.workStack.settlePending(residentId, item.id, 'failed', {
          turn_id: turn.id,
          status: turn.status,
          error: message,
          recovered_after_restart: true,
        });
        await blockRecovery(reason, message);
        return;
      }

      const outcome = turn.status === 'completed' ? 'completed'
        : turn.status === 'cancelled' ? 'cancelled' : 'failed';
      const settled = await this.workStack.settlePending(residentId, item.id, outcome, {
        turn_id: turn.id,
        status: turn.status,
        error: turn.error || null,
        recovered_after_restart: true,
      });
      if (!settled?.success) {
        await blockRecovery(
          'provider_outcome_uncertain',
          'A terminal resident-work turn could not be reconciled with its stale lifecycle claim.',
        );
        return;
      }
    }
  }

  async #reconcileWorkRuns(residentId) {
    if (typeof this.storage.listWorkRuns !== 'function' ||
        typeof this.storage.getWorkRun !== 'function') return;
    const now = this.now();
    let lifecycle = this.workStack.list(residentId);
    const runs = this.storage.listWorkRuns(residentId, { limit: 200 });
    for (const run of runs) {
      if (!['queued', 'running'].includes(run.status)) continue;
      const deadlineMs = Date.parse(run.deadline_at || '');
      const related = lifecycle.items.filter(item => workRunIdFor(item) === run.id);
      const blockRunForOwnerAttestation = async message => {
        this.storage.updateWorkRun(run.id, {
          status: 'blocked_uncertain',
          error: message,
          recovery_requires_owner_attestation: true,
        });
        await this.#blockResidentRecovery(residentId, 'provider_outcome_uncertain', message);
        lifecycle = this.workStack.list(residentId);
      };

      // The total run deadline is authoritative even when its lifecycle item
      // is still pending or holds an unexpired lease. Check it before deciding
      // that outstanding work should keep the run queued.
      if (Number.isFinite(deadlineMs) && deadlineMs <= now.getTime()) {
        for (const item of this.workStack.list(residentId).items.filter(entry =>
          workRunIdFor(entry) === run.id && ['pending', 'claimed'].includes(entry.status))) {
          await this.workStack.settlePending(residentId, item.id, 'failed', {
            reason: 'work_run_deadline_expired', work_run_id: run.id,
          });
        }
        this.storage.updateWorkRun(run.id, {
          status: 'expired',
          error: 'The approved work run reached its total time budget.',
        });
        lifecycle = this.workStack.list(residentId);
        continue;
      }

      // A live claim still belongs to an active worker. Expired claims,
      // however, must be reconciled even when another slice is already pending;
      // otherwise pending work can hide an ambiguous lease and run beside it.
      const hasLiveClaim = related.some(item =>
        item.status === 'claimed' &&
        Number.isFinite(Date.parse(item.lease_expires_at || '')) &&
        Date.parse(item.lease_expires_at) > now.getTime(),
      );
      if (hasLiveClaim) continue;

      let previousTurn = run.last_turn_id
        ? this.storage.getConversationTurn?.(run.last_turn_id) : null;

      // A claimed slice can outlive the process that owned its lease. Resolve
      // its own idempotency key before using run.last_turn_id: that field may
      // still point at the *previous* completed slice if the crash happened
      // after claim but before this attempt created its House turn.
      const staleClaims = related.filter(item => {
        if (item.status !== 'claimed') return false;
        const expiresAt = Date.parse(item.lease_expires_at || '');
        return !Number.isFinite(expiresAt) || expiresAt <= now.getTime();
      });
      if (staleClaims.length > 1) {
        const message = 'Multiple expired slice leases exist for one work run; owner review is required before any slice can resume.';
        await blockRunForOwnerAttestation(message);
        continue;
      }
      let requeuedBeforeTurnCreation = false;
      for (const stale of staleClaims) {
        const attemptKey = stale.active_attempt_key;
        if (typeof attemptKey !== 'string' || !attemptKey.trim()) {
          const message = 'An expired work lease has no durable attempt identity; House cannot prove which slice it belongs to.';
          await blockRunForOwnerAttestation(message);
          requeuedBeforeTurnCreation = false;
          break;
        }
        if (typeof this.storage.getConversationTurnByIdempotencyKey !== 'function') {
          const message = 'The storage adapter cannot verify the expired work attempt identity.';
          await blockRunForOwnerAttestation(message);
          break;
        }
        const attemptTurn = this.storage.getConversationTurnByIdempotencyKey(residentId, attemptKey) || null;
        if (!attemptTurn) {
          // No House turn exists for this attempt key, so the crash was before
          // turn creation and provider dispatch. Return the same item to pending
          // with its active key intact; a retry will either create that turn or
          // find it if the process exited just after the durable insert.
          const returned = await this.workStack.settle(
            residentId, stale.id, stale.lease_id, 'pending', {
              reason: 'worker_lease_expired_before_turn_creation',
              work_run_id: run.id,
            },
          );
          if (!returned?.success) {
            const message = 'An expired work lease could not be safely returned to the queue.';
            await blockRunForOwnerAttestation(message);
            break;
          }
          requeuedBeforeTurnCreation = true;
          continue;
        }
        if (attemptTurn.resident_id !== residentId ||
            (run.conversation_id && attemptTurn.conversation_id !== run.conversation_id) ||
            attemptTurn.idempotency_key !== attemptKey) {
          const message = 'The expired work lease resolved to a turn outside its resident, conversation, or attempt identity.';
          await blockRunForOwnerAttestation(message);
          break;
        }
        // The exact attempt turn outranks a possibly stale run.last_turn_id.
        previousTurn = attemptTurn;
        if (run.last_turn_id !== attemptTurn.id) {
          this.storage.updateWorkRun(run.id, { last_turn_id: attemptTurn.id });
        }
      }
      if (requeuedBeforeTurnCreation) {
        lifecycle = this.workStack.list(residentId);
        continue;
      }
      if (this.storage.getWorkRun(run.id)?.status === 'blocked_uncertain') {
        lifecycle = this.workStack.list(residentId);
        continue;
      }
      // A terminal turn can still contain an unresolved provider or capability
      // outcome. Inspect it before marking its slice/checkpoint complete.
      if (previousTurn && ['completed', 'interrupted', 'failed', 'cancelled'].includes(previousTurn.status)) {
        const outcomes = inspectInterruptedTurnOutcomes(this.storage, previousTurn);
        if (outcomes.unresolvedToolCalls.length || outcomes.providerUncertain) {
          const reason = outcomes.providerUncertain
            ? 'provider_outcome_uncertain' : 'capability_outcome_uncertain';
          const message = outcomes.providerUncertain
            ? 'The previous work-run slice has an unresolved provider outcome; owner confirmation is required before any resident inference.'
            : `The previous work-run slice has ${outcomes.unresolvedToolCalls.length} capability side effect(s) requiring owner evidence before any resident inference.`;
          for (const stale of this.workStack.list(residentId).items.filter(item =>
            workRunIdFor(item) === run.id && item.status === 'claimed')) {
            await this.workStack.settlePending(residentId, stale.id, 'failed', {
              turn_id: previousTurn.id,
              status: previousTurn.status,
              error: message,
              recovered_after_restart: true,
              work_run_id: run.id,
            });
          }
          this.storage.updateWorkRun(run.id, { status: 'blocked_uncertain', error: message });
          await this.#blockResidentRecovery(residentId, reason, message);
          lifecycle = this.workStack.list(residentId);
          continue;
        }
      }

      // A crash may happen after the exact House turn is completed but before
      // the scheduler settles its claimed work item. Only its matching durable
      // attempt key can prove that this is the same slice.
      if (previousTurn?.status === 'completed') {
        const staleForCompletedTurn = related.filter(item =>
          item.status === 'claimed' &&
          item.active_attempt_key === previousTurn.idempotency_key);
        for (const stale of staleForCompletedTurn) {
          await this.workStack.settlePending(residentId, stale.id, 'completed', {
            turn_id: previousTurn.id,
            status: 'completed',
            recovered_after_restart: true,
            work_run_id: run.id,
          });
        }
      }

      if (previousTurn?.status === 'completed') {
        lifecycle = this.workStack.list(residentId);
        const completedRunSlices = lifecycle.items.filter(item =>
          workRunIdFor(item) === run.id &&
          item.status === 'completed' &&
          typeof item.result?.turn_id === 'string').length;
        const checkpoint = lifecycle.items
          .filter(item => workRunIdFor(item) === run.id && item.status === 'completed')
          .map(item => item.checkpoint_id
            ? this.storage.getWorkCheckpoint?.(item.checkpoint_id) : null)
          .filter(Boolean)
          .sort((a, b) => Date.parse(b.updated_at || b.created_at || 0) -
            Date.parse(a.updated_at || a.created_at || 0))[0];
        this.storage.updateWorkRun(run.id, {
          completed_slices: Math.max(Number(run.completed_slices) || 0, completedRunSlices),
          last_turn_id: previousTurn.id,
          ...(checkpoint?.id ? { last_checkpoint_id: checkpoint.id } : {}),
        });
      }

      // Any remaining expired claim belongs to a prior worker whose outcome
      // cannot be proven completed from the run's last durable turn.
      for (const stale of this.workStack.list(residentId).items.filter(item =>
        workRunIdFor(item) === run.id && item.status === 'claimed')) {
        await this.workStack.settlePending(residentId, stale.id, 'failed', {
          reason: 'worker_lease_expired_during_work_run_recovery',
          work_run_id: run.id,
        });
      }
      if (previousTurn && ['running', 'queued'].includes(previousTurn.status)) {
        // A running record without an admitted House turn is not enough proof
        // that the old provider operation stopped. Never overlap it.
        const stats = this.turnCoordinator?.getResidentStats?.(residentId);
        if (stats?.active || stats?.queued) continue;
        const message = 'The last work slice is still recorded as active, so House cannot prove it is safe to continue.';
        await blockRunForOwnerAttestation(message);
        continue;
      }
      if (previousTurn && ['interrupted', 'failed', 'cancelled'].includes(previousTurn.status)) {
        const calls=this.storage.listConversationTurnToolCalls?.(previousTurn.id)||[];
        const unsafeCalls=calls.filter(call=>{
          if(!isUnsafeInterruptedToolCall(call))return false;
          const latest=this.storage.listConversationTurnToolCallReviews?.(previousTurn.id,call.call_id)?.at(-1)||null;
          return !['confirmed_applied','confirmed_not_applied'].includes(latest?.decision);
        });
        const attempts=this.storage.listProviderAttempts?.({turn_id:previousTurn.id,limit:500})||[];
        const unresolvedProviderAttempt=attempts.some(attempt=>{
          if(!['dispatching','running','uncertain'].includes(attempt.status))return false;
          const latest=this.storage.listProviderRecoveryReviews?.({turn_id:previousTurn.id,request_id:attempt.request_id})?.at(-1)||null;
          return latest?.decision!=='confirmed_provider_idle';
        });
        const legacyProviderUncertain=attempts.length===0&&
          /cancellation could not be confirmed|outcome is uncertain|inference_cancellation_unconfirmed/i.test(String(previousTurn.error||''))&&
          this.storage.listProviderRecoveryReviews?.({turn_id:previousTurn.id,request_id:null})?.at(-1)?.decision!=='confirmed_provider_idle';
        const backendOutcomeUncertain=unresolvedProviderAttempt||legacyProviderUncertain;
        if (unsafeCalls.length || backendOutcomeUncertain) {
          const reason = backendOutcomeUncertain
            ? 'provider_outcome_uncertain' : 'capability_outcome_uncertain';
          const message = unsafeCalls.length
            ? `The previous slice has ${unsafeCalls.length} tool operation(s) requiring owner reconciliation.`
            : 'The previous provider operation may still be running; House cannot safely dispatch another slice.';
          this.storage.updateWorkRun(run.id, { status: 'blocked_uncertain', error: message });
          await this.#blockResidentRecovery(residentId, reason, message);
          lifecycle = this.workStack.list(residentId);
          continue;
        }
      }

      if (previousTurn && !['completed', 'interrupted', 'failed', 'cancelled', 'running', 'queued'].includes(previousTurn.status)) {
        const message = `The last work slice has an unknown lifecycle state (${previousTurn.status}); owner review is required before further inference.`;
        for (const stale of this.workStack.list(residentId).items.filter(item =>
          workRunIdFor(item) === run.id && item.status === 'claimed')) {
          await this.workStack.settlePending(residentId, stale.id, 'failed', {
            turn_id: previousTurn.id,
            status: previousTurn.status,
            error: message,
            recovered_after_restart: true,
            work_run_id: run.id,
          });
        }
        await blockRunForOwnerAttestation(message);
        continue;
      }

      // Resolve stale claims and all provider/capability safety checks before
      // allowing any sibling pending slice to run. Pending work must not hide
      // an interrupted attempt whose side effects are still unresolved.
      const reconciledItems = this.workStack.list(residentId).items.filter(item =>
        workRunIdFor(item) === run.id);
      const outstanding = reconciledItems.some(item =>
        item.status === 'pending' ||
        (item.status === 'claimed' &&
          Number.isFinite(Date.parse(item.lease_expires_at || '')) &&
          Date.parse(item.lease_expires_at) > now.getTime()),
      );
      if (outstanding) {
        lifecycle = this.workStack.list(residentId);
        continue;
      }

      lifecycle = this.workStack.list(residentId);
      const activeIntention = lifecycle.intentions.find(item =>
        item.status === 'active' && item.source_context?.work_run_id === run.id);
      // A pending owner interjection is durable work in its own right. Do not
      // close the run merely because the preceding slice completed; recreate
      // a bounded continuation so the normal claim path can attach the
      // interjection to the next slice.
      const pendingInterjections = this.storage.listPendingWorkRunInterjections?.(run.id) || [];
      const completionLifecycle = this.workStack.list(residentId);
      const turnWorkItems = completionLifecycle.items.filter(item =>
        workRunIdFor(item) === run.id && item.result?.turn_id === previousTurn?.id);
      const latestRunState = this.storage.getWorkRun?.(run.id) || run;
      // A House turn may be completed even though its slice was failed and
      // blocked for an unresolved provider/tool outcome. Only close the run
      // when the lifecycle ledger confirms that the slice itself settled
      // completed. The durable slice counter is a fallback for older pruned
      // lifecycle records that no longer retain the matching work item.
      const previousSliceCompleted = turnWorkItems.length
        ? turnWorkItems.some(item => item.status === 'completed')
        : Number(latestRunState.completed_slices || 0) > 0;
      if (previousTurn?.status === 'completed' && previousSliceCompleted &&
          !activeIntention && pendingInterjections.length === 0) {
        this.storage.updateWorkRun(run.id, { status: 'completed', error: null });
        continue;
      }

      // Recreate only the next bounded slice, never the previous provider
      // request or its tool calls. The stable run objective plus the resident's
      // durable intention/checkpoint supplies the continuation context.
      const sequence = Math.max(1, Number(run.completed_slices || 0) + 1);
      const priorResumeItems = related.filter(item =>
        typeof item.id === 'string' && item.id.startsWith(`${run.id}:resume:`));
      const resumeAttempt = priorResumeItems.length + 1;
      const itemId = `${run.id}:resume:${sequence}:${resumeAttempt}`;
      const payload = activeIntention
        ? {
            work_run_id: run.id,
            intention_id: activeIntention.id,
            title: activeIntention.title,
            description: activeIntention.description,
            next_action: activeIntention.next_action || run.next_action,
            objective: run.objective,
            deadline_at: run.deadline_at,
            max_duration_ms: run.max_duration_ms,
            slice_timeout_ms: run.slice_timeout_ms,
            resume_from_turn_id: previousTurn?.id || null,
          }
        : {
            work_run_id: run.id,
            title: run.title,
            objective: run.objective,
            next_action: run.next_action || 'Resume by inspecting the objective and current House state.',
            deadline_at: run.deadline_at,
            max_duration_ms: run.max_duration_ms,
            slice_timeout_ms: run.slice_timeout_ms,
            resume_from_turn_id: previousTurn?.id || null,
          };
      await this.workStack.enqueue(residentId, {
        id: itemId,
        type: activeIntention ? 'intention' : 'work_run',
        source_id: run.id,
        priority: 85,
        payload,
      });
      this.storage.updateWorkRun(run.id, { status: 'running', error: null });
      lifecycle = this.workStack.list(residentId);
    }
  }

  setResidencyBroker(broker, resolveModelKey) {
    if (broker !== null && broker !== undefined &&
        (typeof broker.setResidentAwake !== 'function' ||
         typeof broker.setResidentAsleep !== 'function')) {
      throw new TypeError('Residency broker must expose setResidentAwake() and setResidentAsleep()');
    }
    if (resolveModelKey !== null && resolveModelKey !== undefined &&
        typeof resolveModelKey !== 'function') {
      throw new TypeError('resolveModelKey must be a function');
    }
    this.residencyBroker = broker || null;
    this.resolveModelKey = resolveModelKey || null;
  }

  async #retainResidentModel(residentId, reason = 'resident_awake') {
    this.reconciledRestingResidents.delete(residentId);
    if (!this.residencyBroker || !this.resolveModelKey) return null;
    const modelKey = await this.resolveModelKey(residentId);
    if (typeof modelKey !== 'string' || !modelKey.includes('/')) return null;
    const result = await this.residencyBroker.setResidentAwake({ residentId, modelKey, reason });
    if (!result?.retained) {
      console.warn(`[Autonomy scheduler] Could not retain resident model for ${residentId}: ${result?.reason || 'unknown'}`);
    }
    return result;
  }

  async #releaseResidentModel(residentId) {
    if (!this.residencyBroker?.setResidentAsleep ||
        this.reconciledRestingResidents.has(residentId)) return false;
    this.reconciledRestingResidents.add(residentId);
    const modelKey = await this.resolveModelKey?.(residentId);
    return await this.residencyBroker.setResidentAsleep(residentId, modelKey || null);
  }

  setDreamingCoordinator(coordinator) {
    if (coordinator !== null && typeof coordinator?.runIfDue !== 'function') {
      throw new TypeError('Dreaming coordinator must expose runIfDue()');
    }
    this.dreamingCoordinator = coordinator;
  }

  wakeResident(residentId, options = {}) {
    houseDebug.log('autonomy', 'resident_wake_requested', { resident_id: residentId });
    if (typeof residentId !== 'string' || !residentId || !this.isRunning || this.isStopping) return false;
    const lifecycle = this.workStack.list(residentId);
    if (lifecycle.owner_paused === true) return false;
    if (['provider_outcome_uncertain','capability_outcome_uncertain'].includes(lifecycle.reason)) {
      houseDebug.log('autonomy', 'resident_wake_blocked_uncertain', {
        resident_id: residentId,
        source: options.ownerActivation === true ? 'owner_activation' :
          options.externalEvent === true ? 'external_event' : 'scheduler',
      });
      return false;
    }
    const sameTurnRestEcho = lifecycle.mode === 'asleep' &&
      lifecycle.rest_kind === 'resident_choice' &&
      typeof options.sourceTurnId === 'string' &&
      options.sourceTurnId === lifecycle.rest_source_turn_id;
    if (sameTurnRestEcho) {
      if (options.turnCompleted === true) {
        void this.#releaseResidentModel(residentId).catch(error => {
          console.warn(`[Autonomy scheduler] Could not release resting resident model ${residentId}: ${error.message}`);
        });
      }
      return false;
    }
    // A scheduler nudge is not itself an event. Classified external events may
    // interrupt rest; an explicit owner activation may wake an otherwise idle
    // resident, but it cannot override either resident-chosen or timed rest.
    const ownerActivation = options.ownerActivation === true &&
      !lifecycle.rest_until && lifecycle.rest_kind !== 'resident_choice';
    if (lifecycle.mode === 'asleep' &&
        options.externalEvent !== true && !ownerActivation) return false;
    this.pendingWakeResidents.add(residentId);
    const transition = lifecycle.mode === 'asleep'
      ? this.workStack.setMode(residentId, 'awake', 'event_wake')
      : Promise.resolve();
    void transition.then(async () => {
      if (this.workStack.list(residentId).mode === 'awake') {
        await this.#retainResidentModel(residentId, 'event_wake');
      }
      if (!this.tickPromise) {
        queueMicrotask(() => {
          if (this.isRunning && !this.isStopping) {
            void this.tick().catch(error => {
              console.error(`[Autonomy scheduler] Event-driven wake failed: ${error.message}`);
            });
          }
        });
      }
    }).catch(error => {
      console.error(`[Autonomy scheduler] Could not wake resident ${residentId}: ${error.message}`);
    });
    return true;
  }

  #watchResidentIdle(residentId) {
    if (typeof this.turnCoordinator?.waitForResidentIdle !== 'function' ||
        this.idleWaitResidents.has(residentId)) return;
    this.idleWaitResidents.add(residentId);
    // Owner-facing turns share the resident's admission lane with lifecycle
    // work. A periodic poll is only a fallback: resume as soon as the final
    // active/queued turn releases its lane.
    void Promise.resolve()
      .then(() => this.turnCoordinator.waitForResidentIdle(residentId))
      .then(() => {
        this.idleWaitResidents.delete(residentId);
        if (!this.isRunning || this.isStopping) return;
        this.pendingWakeResidents.add(residentId);
        if (!this.tickPromise) {
          queueMicrotask(() => {
            if (this.isRunning && !this.isStopping) {
              void this.tick().catch(error => {
                console.error(`[Autonomy scheduler] Deferred resident wake failed: ${error.message}`);
              });
            }
          });
        }
      })
      .catch(error => {
        this.idleWaitResidents.delete(residentId);
        console.warn(`[Autonomy scheduler] Could not observe resident ${residentId} becoming idle: ${error.message}`);
      });
  }

  start() {
    if (this.isRunning) return;
    this.isStopping = false;
    this.isRunning = true;
    this.timer = this.setIntervalFn(() => {
      void this.tick().catch(error => {
        console.error(`[Autonomy scheduler] Tick failed: ${error.message}`);
      });
    }, this.intervalMs);
    // Defer the startup sweep one microtask so callers that explicitly request
    // an immediate tick during startup join the same in-flight sweep instead
    // of racing it and dispatching the same durable wake twice.
    queueMicrotask(() => {
      if (!this.isRunning || this.isStopping) return;
      void this.tick().catch(error => {
        console.error(`[Autonomy scheduler] Initial tick failed: ${error.message}`);
      });
    });
  }

  async stop() {
    if (this.stopPromise) return this.stopPromise;
    const operation = this.#stop();
    this.stopPromise = operation;
    try {
      return await operation;
    } finally {
      if (this.stopPromise === operation) this.stopPromise = null;
    }
  }

  async #stop() {
    houseDebug.log('shutdown', 'autonomy_stop_started', { active_residents: this.activeResidents.size, pending_wakes: this.pendingWakeResidents.size });
    // Stop future wakeups first. A tick already in progress remains owned by
    // this scheduler until its accepted cycle is cancelled or settles.
    this.isStopping = true;
    this.isRunning = false;
    if (this.timer) {
      this.clearIntervalFn(this.timer);
      this.timer = null;
    }

    // Dreaming uses the same House inference broker but is a distinct bounded
    // operation. Abort it before waiting for the scheduler tick to drain.
    if (this.dreamingCoordinator && typeof this.dreamingCoordinator.cancelAll === 'function') {
      await this.dreamingCoordinator.cancelAll('House server shutdown');
    }

    const activeResidents = [...this.activeResidents];
    if (activeResidents.length > 0 && typeof this.api.cancelAgencyCycle === 'function') {
      const outcomes = await Promise.allSettled(activeResidents.map(residentId =>
        this.#cancelActiveCycle(residentId),
      ));
      const failures = outcomes
        .filter(outcome => outcome.status === 'rejected')
        .map(outcome => outcome.reason);
      if (failures.length > 0) {
        throw new AggregateError(
          failures,
          'Autonomy scheduler could not confirm cancellation of every active cycle',
        );
      }
    }

    // Do not release runtime or storage ownership while a scheduled cycle is
    // still unwinding and persisting its terminal House turn outcome.
    const pending = this.tickPromise;
    if (pending) {
      let timeout;
      try {
        await Promise.race([
          pending,
          new Promise((_, reject) => {
            timeout = setTimeout(
              () => reject(new Error(
                `Autonomy scheduler did not drain within ${this.stopTimeoutMs}ms after shutdown cancellation`,
              )),
              this.stopTimeoutMs,
            );
          }),
        ]);
      } finally {
        clearTimeout(timeout);
      }
    }
    houseDebug.log('shutdown', 'autonomy_stop_completed');
  }

  async #cancelActiveCycle(residentId) {
    const deadline = Date.now() + this.stopTimeoutMs;
    let lastError = null;
    while (this.activeResidents.has(residentId)) {
      if (Date.now() >= deadline) {
        throw new Error(
          `Could not reach a cancellable state for autonomy cycle ${residentId} before shutdown deadline${lastError ? `: ${lastError}` : ''}`,
        );
      }

      let result;
      try {
        result = await this.api.cancelAgencyCycle(residentId, {
          reason: 'House server shutdown',
        });
      } catch (error) {
        throw new Error(
          `Could not cancel autonomy cycle for resident ${residentId}: ${error.message}`,
          { cause: error },
        );
      }

      if (result?.success) return result;
      lastError = result?.error || result?.code || 'cancellation was not confirmed';
      if (result?.code !== 'NO_AGENCY_CYCLE' &&
          result?.code !== 'AGENCY_CYCLE_NOT_CANCELLABLE') {
        throw new Error(
          `Could not cancel autonomy cycle for resident ${residentId}: ${lastError}`,
        );
      }

      // The scheduler claims the wake before the API has necessarily persisted
      // its durable turn. Retry this short startup window rather than mistaking
      // it for an un-cancellable active runtime operation.
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    return { success: true, data: { already_settled: true } };
  }

  async tick() {
    const debugTickStartedAt = Date.now();
    houseDebug.log('autonomy', 'tick_started', { running: this.isRunning, stopping: this.isStopping, pending_wakes: this.pendingWakeResidents.size });
    if (!this.isRunning || this.isStopping) return;
    if (this.tickPromise) return this.tickPromise;
    const operation = this.#runDueResidents();
    this.tickPromise = operation;
    try {
      return await operation;
    } finally {
      if (this.tickPromise === operation) this.tickPromise = null;
      houseDebug.log('autonomy', 'tick_finished', { elapsed_ms: Date.now() - debugTickStartedAt, pending_wakes: this.pendingWakeResidents.size });
      if (this.pendingWakeResidents.size && this.isRunning && !this.isStopping) {
        queueMicrotask(() => {
          if (this.isRunning && !this.isStopping) {
            void this.tick().catch(error => {
              console.error(`[Autonomy scheduler] Follow-up lifecycle tick failed: ${error.message}`);
            });
          }
        });
      }
    }
  }

  async #runDueResidents() {
    const listed = this.storage.listResidents({ perPage: 1000 });
    const residents = Array.isArray(listed) ? listed : (listed?.data || []);
    this.pendingWakeResidents.clear();
    const now = this.now();
    const nowMs = now.getTime();
    const lastIndex = residents.findIndex(resident => resident?.id === this.lastServedResidentId);
    const roundRobinResidents = lastIndex >= 0
      ? [...residents.slice(lastIndex + 1), ...residents.slice(0, lastIndex + 1)]
      : residents;
    // Work priority applies across residents as well as within each resident's
    // queue. Preserve round-robin order for equal priorities so urgent work is
    // admitted first without sacrificing fairness among peers.
    const admissionOrder = roundRobinResidents
      .map((resident, index) => ({
        resident,
        index,
        priority: resident?.id && typeof this.workStack.getAdmissionPriority === 'function'
          ? this.workStack.getAdmissionPriority(resident.id, now)
          : 0,
      }))
      .sort((a, b) => b.priority - a.priority || a.index - b.index)
      .map(entry => entry.resident);

    for (const resident of admissionOrder) {
      if (!this.isRunning || this.isStopping) break;
      if (!resident) continue;
      if (houseDebug.enabled) houseDebug.log('autonomy', 'resident_evaluated', { resident_id: resident.id, status: resident.status, enabled: this.storage.getResidentAutonomySettings(resident.id)?.enabled === true });
      if (resident.status !== 'active') {
        this.deferredResidents.delete(resident.id);
        await this.#releaseResidentModel(resident.id);
        continue;
      }
      if (this.activeResidents.has(resident.id)) continue;

      const initialLifecycle = this.workStack.list(resident.id);
      // Existing turn-linked uncertainty short-circuits *before* work-run
      // inspection. In this state even reconciliation reads can mutate queue
      // state, so do not look up or advance runs until the owner reviews it.
      if (['provider_outcome_uncertain','capability_outcome_uncertain'].includes(initialLifecycle.reason)) {
        this.deferredResidents.delete(resident.id);
        await this.#releaseResidentModel(resident.id);
        continue;
      }
      // Structural work-run holds may lack a turn ID for the ordinary
      // provider/tool recovery UI. Keep them resident-wide until the owner
      // records a run-level attestation.
      const structurallyBlockedRun = (this.storage.listWorkRuns?.(resident.id, { limit: 200 }) || [])
        .find(run => run.status === 'blocked_uncertain' &&
          run.recovery_requires_owner_attestation === true);
      if (structurallyBlockedRun) {
        if (initialLifecycle.mode !== 'asleep' ||
            initialLifecycle.reason !== 'provider_outcome_uncertain') {
          await this.#blockResidentRecovery(
            resident.id,
            'provider_outcome_uncertain',
            'A structurally uncertain work run still requires explicit owner recovery review.',
          );
        }
        this.deferredResidents.delete(resident.id);
        await this.#releaseResidentModel(resident.id);
        continue;
      }

      await this.#reconcileStaleResidentWork(resident.id);
      const reconciledLifecycle = this.workStack.list(resident.id);
      if (['provider_outcome_uncertain','capability_outcome_uncertain'].includes(reconciledLifecycle.reason)) {
        this.deferredResidents.delete(resident.id);
        await this.#releaseResidentModel(resident.id);
        continue;
      }
      await this.#reconcileWorkRuns(resident.id);
      const postWorkRunLifecycle = this.workStack.list(resident.id);
      if (['provider_outcome_uncertain', 'capability_outcome_uncertain'].includes(postWorkRunLifecycle.reason)) {
        this.deferredResidents.delete(resident.id);
        await this.#releaseResidentModel(resident.id);
        continue;
      }
      let settings = this.storage.getResidentAutonomySettings(resident.id);
      const admissionLifecycle = this.workStack.list(resident.id);
      const hasRunnableWorkRun = admissionLifecycle.items.some(item => {
        if (!isWorkRunWorkItem(item) || !['pending', 'claimed'].includes(item.status)) return false;
        const run = this.storage.getWorkRun?.(workRunIdFor(item));
        return run && ['queued', 'running'].includes(run.status);
      });
      const autonomyEnabled = settings?.enabled === true;
      if (!autonomyEnabled && !hasRunnableWorkRun) {
        this.deferredResidents.delete(resident.id);
        await this.#releaseResidentModel(resident.id);
        continue;
      }
      // Reconcile the small gap between lifecycle JSON writes and checkpoint
      // writes. This is idempotent and never re-executes the underlying work.
      if (typeof this.workStack.reconcileCheckpoints === 'function') {
        await this.workStack.reconcileCheckpoints(resident.id);
      }
      // Upgrade residents who already had autonomy enabled before the
      // lifecycle stack existed: give their first bounded self-directed turn
      // immediately rather than waiting out an old long interval.
      const configuredWake = Date.parse(settings.next_wake_at || '');
      if (autonomyEnabled && !settings.lifecycle && !settings.last_wake_at &&
          (!Number.isFinite(configuredWake) || configuredWake > nowMs)) {
        const updatedSettings = this.storage.updateResidentAutonomySettings(resident.id, {
          ...settings,
          next_wake_at: now.toISOString(),
        });
        // Storage adapters may persist the update without returning the
        // resulting row. Keep the in-memory snapshot usable in either case.
        settings = updatedSettings || {
          ...settings,
          next_wake_at: now.toISOString(),
        };
      }
      let lifecycle = this.workStack.list(resident.id);
      // Owner pause is a durable administrative admission gate. It is
      // independent of resident-chosen rest and preserves all queued work.
      if (lifecycle.owner_paused === true) {
        await this.#releaseResidentModel(resident.id);
        continue;
      }
      // A bounded session rest is durable. Ordinary pending work stays
      // queued until the rest timer expires; an explicitly approved work run
      // may interrupt rest according to its work-stack admission policy.
      if (lifecycle.mode === 'asleep' && lifecycle.rest_until) {
        const restUntil = Date.parse(lifecycle.rest_until);
        if (Number.isFinite(restUntil) && restUntil > nowMs && !hasRunnableWorkRun) {
          await this.#releaseResidentModel(resident.id);
          continue;
        }
        if (!Number.isFinite(restUntil) || restUntil <= nowMs) {
          await this.workStack.setMode(resident.id, 'awake', 'session_rest_complete');
          lifecycle = this.workStack.list(resident.id);
        }
      }
      // A resident's explicit rest is open-ended. Pending work and routine
      // dreaming cannot override it; only a new external House event wakes them.
      if (lifecycle.mode === 'asleep' &&
          (lifecycle.rest_kind === 'resident_choice' || lifecycle.reason === 'resident_rest') &&
          !hasRunnableWorkRun) {
        // Explicit owner-authorized work runs carry the work-stack policy
        // wake=interrupt_rest. Preserve resident rest for ordinary background
        // work, but do not silently strand an already-approved work run.
        await this.#releaseResidentModel(resident.id);
        continue;
      }
      // An uncertain provider outcome is a safety hold, not an ordinary
      // session rest. Periodic scheduler ticks must not consume preserved work
      // or launch another inference while the prior provider generation may
      // still be running. An explicit external/owner wake changes the lifecycle
      // reason through wakeResident(), allowing the normal admission path.
      if (lifecycle.mode === 'asleep' &&
          ['provider_outcome_uncertain','capability_outcome_uncertain'].includes(lifecycle.reason)) {
        await this.#releaseResidentModel(resident.id);
        continue;
      }
      if (lifecycle.mode === 'awake') {
        try { await this.#retainResidentModel(resident.id, lifecycle.reason || 'resident_awake'); }
        catch (error) { console.warn(`[Autonomy scheduler] Model retention failed for ${resident.id}: ${error.message}`); }
      } else {
        await this.#releaseResidentModel(resident.id);
      }
      const hasUnexpiredClaim = lifecycle.items.some(item => {
        const expiresAt = Date.parse(item.lease_expires_at || '');
        return item.status === 'claimed' && Number.isFinite(expiresAt) && expiresAt > nowMs;
      });
      // A still-live lease belongs to the previous bounded worker. Wait for
      // expiry before recovering it; never start a second slice alongside it.
      if (hasUnexpiredClaim) continue;
      const isRecoverable = item => {
        if (item.status === 'claimed') {
          const expiresAt = Date.parse(item.lease_expires_at || '');
          // Missing or malformed expiry data cannot prove that a worker still
          // owns the lease. Recover it rather than strand the item forever.
          return !Number.isFinite(expiresAt) || expiresAt <= nowMs;
        }
        if (item.status !== 'pending') return false;
        if (!item.available_at) return true;
        const availableAt = Date.parse(item.available_at);
        return !Number.isFinite(availableAt) || availableAt <= nowMs;
      };
      const isRunnableWorkItem = item => {
        if (!isWorkRunWorkItem(item)) return autonomyEnabled;
        const run = this.storage.getWorkRun?.(workRunIdFor(item));
        return run && ['queued', 'running'].includes(run.status);
      };
      let pendingWork = lifecycle.items
        .filter(isRecoverable)
        .filter(isRunnableWorkItem)
        .sort((a, b) => b.priority - a.priority || Date.parse(a.created_at) - Date.parse(b.created_at));
      // Session-resting residents do not receive routine autonomy turns;
      // they may receive a due dreaming pass that creates a new desire. The
      // explicit resident-choice rest guard above blocks all background
      // inference, including dreaming. DreamingCoordinator enforces its own
      // interval/threshold for ordinary session rest.
      if (autonomyEnabled && lifecycle.mode === 'asleep' && pendingWork.length === 0 && this.dreamingCoordinator) {
        try {
          await this.workStack.setPhase(resident.id, 'dreaming', { reason: 'scheduled_dreaming' });
          await this.dreamingCoordinator.runIfDue(resident.id);
        } catch (dreamError) {
          console.error(`[Autonomy scheduler] Sleeping resident ${resident.id} dreaming failed: ${dreamError.message}`);
        }
        lifecycle = this.workStack.list(resident.id);
        pendingWork = lifecycle.items
          .filter(isRecoverable)
          .filter(isRunnableWorkItem)
          .sort((a, b) => b.priority - a.priority || Date.parse(a.created_at) - Date.parse(b.created_at));
        if (lifecycle.mode === 'asleep' && pendingWork.length === 0) {
          await this.workStack.setPhase(resident.id, 'asleep', { reason: 'dreaming_complete_no_desire' });
          lifecycle = this.workStack.list(resident.id);
        }
      }
      // Reconcile a crash after the direct owner turn completed but before its
      // lifecycle event was settled. Re-enqueue is idempotent by stable ID.
      const pendingOwner = pendingWork.find(item => item.type === 'owner_message');
      if (pendingOwner?.payload?.turn_id) {
        const ownerTurn = this.storage.getConversationTurn?.(pendingOwner.payload.turn_id);
        if (ownerTurn?.status === 'running') {
          this.deferredResidents.add(resident.id);
          continue;
        }
        if (ownerTurn?.status === 'completed') {
          await this.workStack.enqueue(resident.id, {
            id: `continuation:owner-turn:${ownerTurn.id}`,
            type: 'continuation',
            source_id: `owner-turn:${ownerTurn.id}`,
            payload: {
              reason: 'owner_turn_completed',
              conversation_id: pendingOwner.payload.conversation_id || ownerTurn.conversation_id,
              turn_id: ownerTurn.id,
              message_id: pendingOwner.payload.message_id || null,
              assistant_message_id: ownerTurn.assistant_message_id || null,
              owner_message: pendingOwner.payload.content || null,
              assistant_response: ownerTurn.assistant_message_id
                ? (this.storage.getConversationMessage?.(ownerTurn.assistant_message_id)?.content || null)
                : null,
              has_images: pendingOwner.payload.has_images === true,
            },
          });
          await this.workStack.settlePending(resident.id, pendingOwner.id, 'completed', {
            turn_id: ownerTurn.id,
            recovered_after_restart: true,
          });
        } else if (ownerTurn && ['cancelled', 'superseded'].includes(ownerTurn.status)) {
          await this.workStack.settlePending(resident.id, pendingOwner.id, 'cancelled', {
            turn_id: ownerTurn.id,
          });
        }
        lifecycle = this.workStack.list(resident.id);
        pendingWork = lifecycle.items
          .filter(isRecoverable)
          .filter(isRunnableWorkItem)
          .sort((a, b) => b.priority - a.priority || Date.parse(a.created_at) - Date.parse(b.created_at));
      }
      // A crash can occur after the work item receives its retry timestamp but
      // before autonomy settings are updated. Reconstruct the wake from the
      // durable work stack instead of waiting for the ordinary long interval.
      // Enforce both hard session limits before admitting another slice.
      // A bounded rest preserves queued/claimed work and never treats it as
      // declined or completed.
      const sessionStartedAt = Date.parse(lifecycle.session_started_at || '');
      const sessionDuration = Number.isFinite(sessionStartedAt) ? Math.max(0, nowMs - sessionStartedAt) : 0;
      const remainingSessionMs = Number.isFinite(sessionStartedAt)
        ? Math.max(0, this.maxSessionDurationMs - sessionDuration) : this.maxSessionDurationMs;
      const hasActiveWorkRun = lifecycle.items.some(item => {
        if (!isWorkRunWorkItem(item) || !['pending', 'claimed'].includes(item.status)) return false;
        const run = this.storage.getWorkRun?.(workRunIdFor(item));
        return run && ['queued', 'running'].includes(run.status);
      });
      const sessionLimitReason = hasActiveWorkRun ? null : lifecycle.session_slices >= this.maxSessionSlices
        ? 'session_slice_limit'
        : Number.isFinite(sessionStartedAt) && sessionDuration >= this.maxSessionDurationMs - 1000
          ? 'session_duration_limit'
          : Number.isFinite(sessionStartedAt) && remainingSessionMs < settings.timeout_ms
            ? 'session_inference_budget_reserve' : null;
      if (lifecycle.mode === 'awake' && sessionLimitReason) {
        const restUntil = new Date(nowMs + this.sessionRestMs).toISOString();
        await this.workStack.setMode(resident.id, 'asleep', sessionLimitReason, {
          allowPending: true,
          restUntil,
        });
        const current = this.storage.getResidentAutonomySettings(resident.id);
        this.storage.updateResidentAutonomySettings(resident.id, {
          ...current,
          next_wake_at: restUntil,
          last_status: 'resting_session_limit',
          last_error: null,
        });
        await this.#releaseResidentModel(resident.id);
        houseDebug.log('autonomy', 'session_limit_rest_started', {
          resident_id: resident.id,
          reason: sessionLimitReason,
          session_slices: lifecycle.session_slices,
          session_duration_ms: sessionDuration,
          rest_until: restUntil,
        });
        continue;
      }
      const futureWorkAt = lifecycle.items
        .filter(item => item.status === 'pending' && typeof item.available_at === 'string' &&
          (autonomyEnabled || isWorkRunWorkItem(item)))
        .map(item => Date.parse(item.available_at))
        .filter(timestamp => Number.isFinite(timestamp) && timestamp > nowMs)
        .sort((a, b) => a - b)[0] ?? null;
      if (futureWorkAt !== null) {
        const configuredWake = Date.parse(settings.next_wake_at || '');
        if (!Number.isFinite(configuredWake) || futureWorkAt < configuredWake) {
          const nextWakeAt = new Date(futureWorkAt).toISOString();
          settings = this.storage.updateResidentAutonomySettings(resident.id, {
            ...settings,
            next_wake_at: nextWakeAt,
            last_status: 'work_waiting',
          }) || { ...settings, next_wake_at: nextWakeAt, last_status: 'work_waiting' };
        }
      }
      if (lifecycle.mode === 'awake') {
        try { await this.#retainResidentModel(resident.id, lifecycle.reason || 'resident_awake'); }
        catch (error) { console.warn(`[Autonomy scheduler] Model retention failed for ${resident.id}: ${error.message}`); }
      }
      let hasPendingWork = pendingWork.length > 0;
      // An awake resident remains entitled to resume after a House restart.
      // Do not rely on an old timer or a generated continuation token to
      // reconstruct their next thought.
      if (autonomyEnabled && !hasPendingWork && futureWorkAt === null &&
          settings.lifecycle?.mode === 'awake' &&
          lifecycle.mode === 'awake' &&
          !['failed', 'deferred_busy'].includes(settings.last_status)) {
        await this.workStack.enqueue(resident.id, {
          id: `resume-awake:${resident.id}:${now.toISOString()}`,
          type: 'self_directed',
          source_id: `resume-awake:${resident.id}:${now.toISOString()}`,
          payload: { reason: 'resume_awake_lifecycle' },
        });
        lifecycle = this.workStack.list(resident.id);
        pendingWork = lifecycle.items
          .filter(isRecoverable)
          .filter(isRunnableWorkItem)
          .sort((a, b) => b.priority - a.priority || Date.parse(a.created_at) - Date.parse(b.created_at));
        hasPendingWork = pendingWork.length > 0;
      }
      const dueAt = Date.parse(settings.next_wake_at || '');
      const scheduledDue = autonomyEnabled && lifecycle.mode !== 'asleep' && Number.isFinite(dueAt) && dueAt <= nowMs;
      if (!hasPendingWork && !scheduledDue) continue;

      // Owner-facing turns and resident work share the same per-resident
      // admission lane. Never start an autonomous slice while one is active
      // or waiting; the durable item remains pending for the next tick.
      const turnStats = this.turnCoordinator?.getResidentStats?.(resident.id);
      if (turnStats && (turnStats.active > 0 || turnStats.queued > 0)) {
        this.deferredResidents.add(resident.id);
        this.#watchResidentIdle(resident.id);
        if (settings.last_status !== 'deferred_busy') {
          this.storage.updateResidentAutonomySettings(resident.id, {
            ...settings, last_status: 'deferred_busy', last_error: null,
          });
        }
        continue;
      }
      this.deferredResidents.delete(resident.id);

      if (!hasPendingWork) {
        await this.workStack.enqueue(resident.id, {
          id: `scheduled-self-directed:${resident.id}:${settings.next_wake_at}`,
          type: 'self_directed',
          source_id: `scheduled-wake:${settings.next_wake_at}`,
          payload: { reason: 'scheduled_wake' },
        });
      }
      // Explicit long-running work is processed one bounded slice at a time.
      // When ordinary autonomy is disabled, claim only the selected work-run
      // item; never consume unrelated resident work from that queue.
      const selectedItem = pendingWork[0] || null;
      const selectedRunId = workRunIdFor(selectedItem);
      let selectedRun = selectedRunId ? this.storage.getWorkRun?.(selectedRunId) : null;
      if (selectedRunId && (!selectedRun || !['queued', 'running'].includes(selectedRun.status))) continue;
      const selectedRunRemainingMs = selectedRun
        ? Date.parse(selectedRun.deadline_at) - Date.now() : null;
      if (selectedRun && (!Number.isFinite(selectedRunRemainingMs) || selectedRunRemainingMs < 1000)) {
        await this.workStack.settlePending(resident.id, selectedItem.id, 'failed', {
          reason: 'work_run_deadline_expired', work_run_id: selectedRun.id,
        });
        this.storage.updateWorkRun(selectedRun.id, {
          status: 'expired',
          error: 'The approved work run reached its total time budget.',
        });
        continue;
      }
      const defaultSliceTimeoutMs = Number.isSafeInteger(settings.timeout_ms) ? settings.timeout_ms : 180000;
      // A claim must outlive this bounded slice plus transport-drain and
      // scheduler-settlement margin.
      const workLeaseMs = Math.max(120_000,
        (selectedRun ? Math.min(selectedRun.slice_timeout_ms, selectedRunRemainingMs) : defaultSliceTimeoutMs) + 60_000);
      const workItem = await this.workStack.claimNext(resident.id, {
        leaseMs: workLeaseMs,
        ...(!autonomyEnabled && selectedItem ? { workItemId: selectedItem.id } : {}),
      });
      if (!workItem) continue;
      const claimedRunId = workRunIdFor(workItem);
      const workRun = claimedRunId ? this.storage.getWorkRun?.(claimedRunId) : null;
      if (claimedRunId && (!workRun || !['queued', 'running'].includes(workRun.status))) {
        if (workRun?.status === 'paused' || workRun?.status === 'blocked_uncertain') {
          // The owner may pause/cancel while this item is crossing the claim
          // boundary. Return the lease to pending without dispatching a turn.
          await this.workStack.settle(resident.id, workItem.id, workItem.lease_id, 'pending', {
            retry_after_at: this.now().toISOString(),
            reason: workRun.status === 'paused'
              ? 'work_run_paused_before_dispatch'
              : 'work_run_blocked_uncertain_before_dispatch',
            work_run_id: claimedRunId,
          });
        } else {
          await this.workStack.settle(resident.id, workItem.id, workItem.lease_id, 'cancelled', {
            reason: workRun ? `work_run_${workRun.status}_before_dispatch` : 'work_run_record_missing_before_dispatch',
            work_run_id: claimedRunId,
          });
        }
        continue;
      }
      const isWorkRunSlice = Boolean(claimedRunId && workRun);
      // Refresh at claim time as well as recovery time: an owner may interject
      // after the next slice was already queued but before this worker claims it.
      if (isWorkRunSlice && typeof this.storage.listPendingWorkRunInterjections === 'function') {
        const pendingInterjections = this.storage.listPendingWorkRunInterjections(workRun.id).slice(0, 5);
        if (pendingInterjections.length) {
          workItem.payload = { ...(workItem.payload || {}), owner_interjections: pendingInterjections };
        }
      }
      const claimedRunRemainingMs = isWorkRunSlice
        ? Date.parse(workRun.deadline_at) - Date.now() : null;
      if (isWorkRunSlice && (!Number.isFinite(claimedRunRemainingMs) || claimedRunRemainingMs < 1000)) {
        await this.workStack.settle(resident.id, workItem.id, workItem.lease_id, 'failed', {
          reason: 'work_run_deadline_expired', work_run_id: workRun.id,
        });
        this.storage.updateWorkRun(workRun.id, {
          status: 'expired',
          error: 'The approved work run reached its total time budget.',
        });
        continue;
      }
      const effectiveSliceTimeoutMs = isWorkRunSlice
        ? Math.max(1000, Math.min(workRun.slice_timeout_ms, claimedRunRemainingMs))
        : defaultSliceTimeoutMs;

      if (this.workStack.list(resident.id).owner_paused === true) {
        await this.workStack.settle(resident.id, workItem.id, workItem.lease_id, 'pending', {
          reason: 'owner_paused_before_dispatch',
        });
        const current = this.storage.getResidentAutonomySettings(resident.id);
        this.storage.updateResidentAutonomySettings(resident.id, {
          ...current, next_wake_at: null, last_status: 'owner_paused', last_error: null,
        });
        await this.#releaseResidentModel(resident.id);
        continue;
      }

      const intervalMs = Math.max(1, Number(settings.interval_minutes) || 30) * 60_000;
      const nextWakeAt = new Date(nowMs + intervalMs).toISOString();
      if (autonomyEnabled) {
        this.storage.updateResidentAutonomySettings(resident.id, {
          ...this.storage.getResidentAutonomySettings(resident.id),
          last_wake_at: now.toISOString(),
          next_wake_at: nextWakeAt,
          last_status: 'starting',
          last_error: null,
        });
      } else {
        this.storage.updateResidentAutonomySettings(resident.id, {
          ...this.storage.getResidentAutonomySettings(resident.id),
          last_status: 'work_run_starting',
          last_error: null,
        });
      }
      this.activeResidents.add(resident.id);

      try {
        const idempotencyKey = workItem.active_attempt_key || `lifecycle:${resident.id}:${workItem.id}:attempt:${workItem.attempts}`;
        const result = await this.api.runAgencyCycle(
          resident.id,
          { timeout: effectiveSliceTimeoutMs },
          {
            idempotency_key: idempotencyKey,
            source: isWorkRunSlice ? 'work_run' : 'autonomy',
            wake_reason: isWorkRunSlice ? `work_run:${workRun.id}` :
              workItem.type === 'self_directed' ? 'scheduled' : `work:${workItem.type}`,
            work_item: workItem,
          },
        );
        const latest = this.storage.getResidentAutonomySettings(resident.id);
        const outcomeUncertain = result?.outcome_uncertain === true ||
          result?.backend_confirmed === false ||
          result?.data?.outcome_uncertain === true ||
          result?.data?.dispatch_state === 'uncertain' ||
          result?.data?.backend_confirmed === false ||
          result?.data?.error_code === 'inference_cancellation_unconfirmed' ||
          result?.code === 'AGENCY_CYCLE_CANCELLATION_UNCONFIRMED';
        const cycleStatus = result?.code === 'RESIDENT_OWNER_PAUSED' ? 'paused' :
          outcomeUncertain ? 'failed' :
            result?.success ? (result.data?.status || 'completed') : 'failed';
        const cycleError = result?.data?.error || result?.error ||
          (cycleStatus === 'failed' ? 'Resident work cycle did not complete' : null);
        const retryScheduled = cycleStatus === 'failed' &&
          result?.data?.safe_to_retry === true &&
          workItem.attempts < 3;
        const retryAt = retryScheduled
          ? new Date(this.now().getTime() + Math.min(60_000, 5_000 * (2 ** Math.max(0, workItem.attempts - 1)))).toISOString()
          : null;
        const settlement = await this.workStack.settle(resident.id, workItem.id, workItem.lease_id,
          cycleStatus === 'completed' ? 'completed' :
            cycleStatus === 'cancelled' ? 'cancelled' :
              cycleStatus === 'paused' || retryScheduled ? 'pending' : 'failed',
          {
            turn_id: result?.data?.turn?.id || null,
            status: cycleStatus,
            error: cycleError,
            error_code: result?.data?.error_code || null,
            ...(retryAt ? { retry_after_at: retryAt } : {}),
          },
        );
        if (isWorkRunSlice && workRun) {
          const checkpoint = settlement?.item?.checkpoint_id
            ? this.storage.getWorkCheckpoint?.(settlement.item.checkpoint_id)
            : this.storage.getLatestWorkCheckpointForWorkItem?.(resident.id, workItem.id);
          const latestTurnId = result?.data?.turn?.id || workRun.last_turn_id || null;
          const latestRunState = this.storage.getWorkRun?.(workRun.id);
          // A stale "completed" marker must not suppress a sibling slice that
          // is still durably queued for this run. Other terminal/control states
          // (pause, cancellation, failure, expiry, uncertainty) remain authoritative.
          const pendingSiblingSlice = this.workStack.list(resident.id).items.some(item =>
            workRunIdFor(item) === workRun.id && item.type === 'work_run' &&
            item.status === 'pending'
          );
          const controlStateMustWin = ['paused', 'cancelled', 'failed', 'expired', 'blocked_uncertain']
            .includes(latestRunState?.status) ||
            (latestRunState?.status === 'completed' && !pendingSiblingSlice);
          this.storage.updateWorkRun(workRun.id, {
            ...(cycleStatus === 'completed' ? { completed_slices: workRun.completed_slices + 1 } : {}),
            ...(latestTurnId ? { last_turn_id: latestTurnId } : {}),
            ...(checkpoint?.id ? { last_checkpoint_id: checkpoint.id } : {}),
            ...(checkpoint?.next_action ? { next_action: checkpoint.next_action } : {}),
            ...(!controlStateMustWin ? {
              status: cycleStatus === 'completed' || retryScheduled ? 'running' :
                cycleStatus === 'paused' || cycleStatus === 'cancelled' ? 'paused' : 'failed',
              error: cycleStatus === 'completed' || retryScheduled ? null : cycleError,
            } : {}),
          });
        }
        let sliceCount = null;
        if (cycleStatus === 'completed' && !isWorkRunSlice) {
          sliceCount = await this.workStack.recordSlice(resident.id);
        }
        this.storage.updateResidentAutonomySettings(resident.id, {
          ...this.storage.getResidentAutonomySettings(resident.id),
          last_status: cycleStatus,
          last_error: cycleError,
        });

        // Dreaming runs after the bounded slice, not inside its prompt. A
        // dream may enqueue a new desire; otherwise the resident can sleep.
        const afterSliceLifecycle = this.workStack.list(resident.id);
        const ownerPausedAfterSlice = afterSliceLifecycle.owner_paused === true;
        const residentChoseRestAfterSlice = afterSliceLifecycle.mode === 'asleep' &&
          (afterSliceLifecycle.rest_kind === 'resident_choice' || afterSliceLifecycle.reason === 'resident_rest');
        if (autonomyEnabled && result?.success && cycleStatus === 'completed' &&
            this.dreamingCoordinator && !ownerPausedAfterSlice && !residentChoseRestAfterSlice) {
          try {
            const dream = await this.dreamingCoordinator.runIfDue(resident.id);
            if (dream?.status === 'completed') {
              console.log(`[Autonomy scheduler] Resident ${resident.id} completed a dreaming pass (${dream.memory_count} memories, ${dream.desire_count || 0} desires)`);
            }
          } catch (dreamError) {
            console.error(`[Autonomy scheduler] Resident ${resident.id} dreaming failed: ${dreamError.message}`);
          }
        }

        const afterDream = this.workStack.list(resident.id);
        const ownerPaused = afterDream.owner_paused === true;
        const residentChoseRest = afterDream.mode === 'asleep' &&
          (afterDream.rest_kind === 'resident_choice' || afterDream.reason === 'resident_rest');
        const afterCycleNow = this.now().getTime();
        const belongsToCurrentRun = item => !isWorkRunSlice || workRunIdFor(item) === workRun.id;
        const admittedWorkItem = item => isWorkRunSlice
          ? belongsToCurrentRun(item)
          : autonomyEnabled;
        let moreWork = !residentChoseRest && afterDream.items.some(item =>
          admittedWorkItem(item) && item.status === 'pending' &&
          (!item.available_at || Date.parse(item.available_at) <= afterCycleNow));
        const nextDelayedWorkAt = residentChoseRest ? null : afterDream.items
          .filter(item => admittedWorkItem(item) && item.status === 'pending' && typeof item.available_at === 'string')
          .map(item => Date.parse(item.available_at))
          .filter(timestamp => Number.isFinite(timestamp) && timestamp > afterCycleNow)
          .sort((a, b) => a - b)[0] ?? null;
        const pendingInterjections = isWorkRunSlice
          ? (this.storage.listPendingWorkRunInterjections?.(workRun.id) || [])
          : [];
        if (pendingInterjections.length) moreWork = true;
        const pendingIntentionWork = afterDream.items.some(item =>
          admittedWorkItem(item) && item.type === 'intention' && item.status === 'pending'
        );
        // A work run may already have another bounded slice queued when the
        // current slice completes (for example, a sibling slice that was
        // pending while a crashed claim was recovered). That durable work
        // keeps the run open even when the resident has no active intention.
        const pendingWorkRunSlice = isWorkRunSlice && afterDream.items.some(item =>
          workRunIdFor(item) === workRun.id && item.type === 'work_run' &&
          item.status === 'pending'
        );
        if (!residentChoseRest && !moreWork && !pendingIntentionWork &&
            !pendingWorkRunSlice && cycleStatus === 'completed') {
          // An active durable intention is the resident's own declaration that
          // there is still something worth pursuing. Resume it without asking
          // the model to emit a private scheduler marker.
          const intention = afterDream.intentions.find(item =>
            item.status === 'active' && (!isWorkRunSlice || item.source_context?.work_run_id === workRun.id));
          if (intention) {
            // Work-run slices do not consume ordinary autonomy session counts.
            // Use the durable run slice counter so each continuation item has
            // a distinct deterministic ID across restarts and retries.
            const sequence = isWorkRunSlice
              ? (this.storage.getWorkRun?.(workRun.id)?.completed_slices ?? workRun.completed_slices)
              : (sliceCount ?? afterDream.session_slices ?? 0);
            await this.workStack.enqueue(resident.id, {
              id: `intention-resume:${intention.id}:slice:${sequence}`,
              type: 'intention',
              source_id: `intention-resume:${intention.id}:slice:${sequence}`,
              payload: {
                intention_id: intention.id,
                title: intention.title,
                description: intention.description,
                next_action: intention.next_action,
                ...(intention.source_context || {}),
              },
            });
            moreWork = true;
          }
        }
        const latestWorkRunControl = isWorkRunSlice
          ? this.storage.getWorkRun?.(workRun.id) : null;
        const completedRunHasPendingSlice = latestWorkRunControl?.status === 'completed' &&
          pendingWorkRunSlice;
        const workRunControlStopsContinuation = isWorkRunSlice &&
          ['paused', 'cancelled', 'failed', 'expired', 'blocked_uncertain', 'completed']
            .includes(latestWorkRunControl?.status) &&
          !completedRunHasPendingSlice;
        if (isWorkRunSlice && latestWorkRunControl &&
            (outcomeUncertain ||
             !['cancelled', 'failed', 'expired', 'completed', 'blocked_uncertain'].includes(latestWorkRunControl.status) ||
             completedRunHasPendingSlice)) {
          if (outcomeUncertain) {
            this.storage.updateWorkRun(workRun.id, {
              status: 'blocked_uncertain',
              error: cycleError || 'The provider outcome could not be confirmed.',
            });
          } else if (ownerPaused || residentChoseRest || latestWorkRunControl.status === 'paused') {
            this.storage.updateWorkRun(workRun.id, {
              status: 'paused',
              error: ownerPaused ? 'Paused by the House owner.' :
                residentChoseRest ? 'The resident chose to rest.' : latestWorkRunControl.error,
            });
          } else if (cycleStatus === 'failed' && !retryScheduled) {
            this.storage.updateWorkRun(workRun.id, { status: 'failed', error: cycleError });
          } else if (cycleStatus === 'cancelled' || cycleStatus === 'paused') {
            this.storage.updateWorkRun(workRun.id, { status: 'paused', error: cycleError });
          } else if (cycleStatus === 'completed' && !moreWork &&
                     nextDelayedWorkAt === null && !pendingIntentionWork &&
                     !pendingWorkRunSlice) {
            this.storage.updateWorkRun(workRun.id, { status: 'completed', error: null });
            // Close the narrow race where an owner interjects between the
            // pending-note check above and terminal run settlement.
            const lateInterjections = this.storage.listPendingWorkRunInterjections?.(workRun.id) || [];
            if (lateInterjections.length) {
              this.storage.updateWorkRun(workRun.id, { status: 'running', error: null });
              moreWork = true;
            }
          } else {
            this.storage.updateWorkRun(workRun.id, { status: 'running', error: null });
          }
        }

        if (outcomeUncertain) {
          // This safety hold outranks ordinary pending-work scheduling. The
          // provider may still be generating, so no queued item can trigger a
          // follow-on inference until an explicit House wake changes lifecycle.
          await this.workStack.setMode(resident.id, 'asleep', 'provider_outcome_uncertain', {
            allowPending: true,
          });
          await this.#releaseResidentModel(resident.id);
          const current = this.storage.getResidentAutonomySettings(resident.id);
          this.storage.updateResidentAutonomySettings(resident.id, {
            ...current,
            next_wake_at: null,
            last_status: 'blocked_uncertain',
            last_error: cycleError,
          });
        } else if (ownerPaused) {
          await this.#releaseResidentModel(resident.id);
          const current = this.storage.getResidentAutonomySettings(resident.id);
          this.storage.updateResidentAutonomySettings(resident.id, {
            ...current,
            next_wake_at: null,
            last_status: 'owner_paused',
            last_error: null,
          });
        } else if (residentChoseRest) {
          await this.#releaseResidentModel(resident.id);
          const current = this.storage.getResidentAutonomySettings(resident.id);
          this.storage.updateResidentAutonomySettings(resident.id, {
            ...current,
            next_wake_at: null,
            last_status: 'resident_resting',
            last_error: null,
          });
        } else if (moreWork && !workRunControlStopsContinuation) {
          const current = this.storage.getResidentAutonomySettings(resident.id);
          this.storage.updateResidentAutonomySettings(resident.id, {
            ...current,
            ...(autonomyEnabled ? { next_wake_at: this.now().toISOString() } : {}),
            last_status: isWorkRunSlice ? 'work_run_pending' : 'work_pending',
            last_error: null,
          });
          // A work run advances one bounded slice per scheduler tick. An
          // immediate self-wake here would recursively drain sibling slices
          // in follow-up ticks, defeating the bounded admission boundary and
          // making shutdown/restart unable to interleave between slices.
          if (!isWorkRunSlice) this.wakeResident(resident.id);
        } else if (nextDelayedWorkAt !== null && !workRunControlStopsContinuation) {
          // Preserve the earliest future retry even when another work item
          // was processed in the meantime. Otherwise a successful intervening
          // slice could put the resident to sleep and strand delayed work.
          const nextWakeAt = new Date(nextDelayedWorkAt).toISOString();
          await this.workStack.setMode(resident.id, 'awake', 'waiting_for_delayed_work');
          const current = this.storage.getResidentAutonomySettings(resident.id);
          this.storage.updateResidentAutonomySettings(resident.id, {
            ...current,
            next_wake_at: nextWakeAt,
            last_status: retryScheduled ? 'retry_scheduled' : 'work_waiting',
            last_error: retryScheduled ? cycleError : null,
          });
        } else if (retryScheduled && !workRunControlStopsContinuation) {
          // Defensive fallback for malformed/missing retry timestamps.
          await this.workStack.setMode(resident.id, 'awake', 'retry_after_transient_inference_failure');
          const current = this.storage.getResidentAutonomySettings(resident.id);
          this.storage.updateResidentAutonomySettings(resident.id, {
            ...current,
            next_wake_at: retryAt,
            last_status: 'retry_scheduled',
            last_error: cycleError,
          });
        } else if (cycleStatus === 'failed') {
          // Non-retryable failures wait for the normal resident interval and
          // remain visibly failed rather than replaying the same work item.
          const current = this.storage.getResidentAutonomySettings(resident.id);
          await this.workStack.setMode(resident.id, 'awake', 'retry_after_failure');
          this.storage.updateResidentAutonomySettings(resident.id, {
            ...current,
            next_wake_at: new Date(this.now().getTime() + intervalMs).toISOString(),
            last_status: cycleStatus,
            last_error: cycleError,
          });
        } else {
          await this.workStack.setMode(resident.id, 'asleep', 'no_pending_work');
          await this.#releaseResidentModel(resident.id);
          const current = this.storage.getResidentAutonomySettings(resident.id);
          this.storage.updateResidentAutonomySettings(resident.id, {
            ...current,
            next_wake_at: null,
            last_status: cycleStatus,
            last_error: cycleError,
          });
        }
      } catch (error) {
        // Snapshot the resident's durable choice before settling the work item.
        // Attribute the admitted slice to the session that the rest transition
        // just closed; settlement must not be allowed to blur that boundary.
        const beforeFailure = this.workStack.list(resident.id);
        const residentChoseRest = beforeFailure.mode === 'asleep' &&
          (beforeFailure.rest_kind === 'resident_choice' || beforeFailure.reason === 'resident_rest');
        if (residentChoseRest && !isWorkRunSlice) await this.workStack.recordSlice(resident.id);
        await this.workStack.settle(resident.id, workItem.id, workItem.lease_id, 'failed', { error: error.message }).catch(() => {});
        if (isWorkRunSlice && workRun) {
          const uncertain = error?.houseRuntimeOutcomeUncertain === true ||
            error?.code === 'inference_cancellation_unconfirmed' ||
            error?.cancellationConfirmed === false;
          const currentRun = this.storage.getWorkRun?.(workRun.id);
          if (currentRun && !['cancelled', 'failed', 'expired', 'completed'].includes(currentRun.status)) {
            this.storage.updateWorkRun(workRun.id, {
              status: uncertain ? 'blocked_uncertain' : residentChoseRest ? 'paused' : 'failed',
              error: uncertain
                ? 'The previous work slice may still have an unresolved provider outcome.'
                : residentChoseRest ? 'The resident chose to rest.' : error.message,
            });
          }
        }
        const latest = this.storage.getResidentAutonomySettings(resident.id);
        if (residentChoseRest) {
          // A later runtime/provider failure cannot revoke an explicit resident
          // rest choice that was already durably recorded by a tool call.
          await this.#releaseResidentModel(resident.id);
          this.storage.updateResidentAutonomySettings(resident.id, {
            ...latest,
            last_status: 'resident_resting',
            last_error: error.message,
            next_wake_at: null,
          });
        } else if (error?.houseRuntimeOutcomeUncertain === true ||
                   error?.code === 'inference_cancellation_unconfirmed') {
          await this.workStack.setMode(resident.id, 'asleep', 'provider_outcome_uncertain', {
            allowPending: true,
          }).catch(() => {});
          await this.#releaseResidentModel(resident.id);
          this.storage.updateResidentAutonomySettings(resident.id, {
            ...latest,
            last_status: 'blocked_uncertain',
            last_error: error.message,
            next_wake_at: null,
          });
        } else {
          await this.workStack.setMode(resident.id, 'awake', 'retry_after_failure').catch(() => {});
          try { await this.#retainResidentModel(resident.id, 'retry_after_failure'); } catch { /* retry policy remains durable */ }
          this.storage.updateResidentAutonomySettings(resident.id, {
            ...latest,
            last_status: 'failed',
            last_error: error.message,
            next_wake_at: new Date(this.now().getTime() + intervalMs).toISOString(),
          });
        }
        console.error(`[Autonomy scheduler] Resident ${resident.id} work cycle failed: ${error.message}`);
      } finally {
        this.activeResidents.delete(resident.id);
        this.lastServedResidentId = resident.id;
      }
    }
  }

  #publishLifecycleChanged(residentId, lifecycle) {
    if (!this.eventBus || typeof this.eventBus.publish !== 'function') return;
    const pending = Array.isArray(lifecycle.items)
      ? lifecycle.items.filter(item => item.status === 'pending').length : 0;
    const claimed = Array.isArray(lifecycle.items)
      ? lifecycle.items.find(item => item.status === 'claimed') || null : null;
    const event = {
      schema_version: 1,
      event_id: `resident-lifecycle:${residentId}:${randomUUID()}`,
      turn_id: null,
      resident_id: residentId,
      type: 'resident.lifecycle.changed',
      occurred_at: lifecycle.changed_at || this.now().toISOString(),
      source: { kind: 'house', adapter_id: 'resident-work-stack' },
      data: {
        lifecycle: {
          mode: lifecycle.mode,
          phase: lifecycle.phase,
          reason: lifecycle.reason || null,
          rest_kind: lifecycle.rest_kind || null,
          rest_until: lifecycle.rest_until || null,
          owner_paused: lifecycle.owner_paused === true,
          owner_pause_reason: lifecycle.owner_pause_reason || null,
          current_action: lifecycle.current_action || (claimed ? {
            work_item_id: claimed.id,
            type: claimed.type,
            summary: claimed.payload?.next_action || claimed.payload?.title || claimed.payload?.content || claimed.type,
            started_at: claimed.updated_at || null,
          } : null),
          current_intention_id: lifecycle.current_intention_id || null,
          pending_work_count: pending,
          session_slices: lifecycle.session_slices || 0,
          session_id: lifecycle.session_id || null,
          changed_at: lifecycle.changed_at || null,
        },
      },
    };
    void this.eventBus.publish(event).catch(error => {
      houseDebug.log('autonomy_scheduler', 'lifecycle_event_publish_failed', {
        resident_id: residentId, error: error.message,
      });
    });
  }

  getStats() {
    return {
      running: this.isRunning,
      stopping: this.isStopping,
      tick_active: Boolean(this.tickPromise),
      active_residents: [...this.activeResidents],
      deferred_busy_residents: [...this.deferredResidents],
      pending_wake_residents: [...this.pendingWakeResidents],
      last_served_resident_id: this.lastServedResidentId,
      interval_ms: this.intervalMs,
      session_limits: {
        max_slices: this.maxSessionSlices,
        max_awake_duration_ms: this.maxSessionDurationMs,
        rest_duration_ms: this.sessionRestMs,
      },
    };
  }
}
