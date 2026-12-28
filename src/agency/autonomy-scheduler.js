/**
 * House-owned resident autonomy scheduler.
 *
 * This is deliberately separate from inference admission and action scheduling:
 * it advances durable resident-owned work while preserving one inference at a
 * time. Inference slices are bounded; a resident's waking period is not.
 */
import { createHash, randomUUID } from 'node:crypto';
import { ResidentWorkStack, isResidentPaused } from './resident-work-stack.js';
import { ResidentDelegationService } from '../collaboration/resident-delegation-service.js';
import { houseDebug } from '../diagnostics/debug-logger.js';
import {
  inspectTurnRecoveryAttempts,
  recoverClaimedWorkItemAttempt,
} from '../tool/recovery-coordinator.js';
import { reconcileOrphanedAutoResumeCheckpoints } from '../tool/interrupted-work-recovery.js';

const ROOM_CONVERSATION_ATTENTION_COALESCE_MS = 30_000;

function workRunIdFor(item) {
  return typeof item?.payload?.work_run_id === 'string' && item.payload.work_run_id
    ? item.payload.work_run_id
    : item?.type === 'work_run' && typeof item.source_id === 'string'
      ? item.source_id : null;
}

function isWorkRunWorkItem(item) {
  return Boolean(workRunIdFor(item));
}

const STEWARD_ROLE_SLUGS = new Set(['steward', 'house-steward']);
const STEWARD_ISSUE_EVENT_TYPES = new Set([
  'house.issue.opened', 'house.issue.updated', 'house.issue.resolved',
]);

function stewardIssueTrigger(event) {
  const issue = event?.data?.issue;
  if (!issue || typeof issue.issue_id !== 'string' || !issue.issue_id) return null;
  if (event.type === 'house.issue.opened') return 'opened';
  if (event.type === 'house.issue.resolved') return 'resolved';
  if (event.type === 'house.issue.updated' && issue.owner_action_required === true) {
    return 'owner_action_required';
  }
  if (event.type === 'house.issue.updated' && issue.severity === 'critical') return 'critical';
  return null;
}

function hasStewardIssueReviewCheckpoint(storage, item) {
  const roleId = item?.payload?.role_id;
  const cursor = item?.payload?.through_cursor;
  const eventId = item?.payload?.through_event_id;
  if (typeof roleId !== 'string' || !Number.isSafeInteger(cursor) || cursor < 1 ||
      typeof eventId !== 'string' || !eventId) return false;
  const checkpoint = storage?.getRoleReviewCheckpoint?.(roleId);
  if (!checkpoint || checkpoint.reviewed_through_cursor < cursor) return false;
  return checkpoint.reviewed_through_cursor > cursor ||
    checkpoint.reviewed_through_event_id === eventId;
}

function stewardIssueDecisionVerified(storage, item) {
  const roleId = item?.payload?.role_id;
  const issueId = item?.payload?.issue_id;
  const revision = item?.payload?.issue_revision;
  if (typeof roleId !== 'string' || typeof issueId !== 'string' ||
      !Number.isSafeInteger(revision) || revision < 1 ||
      typeof storage?.listRoleStewardDecisions !== 'function') return false;
  try {
    const decisions = storage.listRoleStewardDecisions(roleId, {
      limit: 100, offset: 0, issueId,
    });
    return Array.isArray(decisions) && decisions.some(decision =>
      decision.issue_id === issueId && Number(decision.issue_revision) === revision
    );
  } catch {
    return false;
  }
}

function isCheckpointOwnedByIntention(checkpoint, intentionId) {
  const workItemId = checkpoint?.work_item_id;
  if (typeof workItemId !== 'string') return false;
  return workItemId === `intention-work:${intentionId}` ||
    workItemId.startsWith(`intention-resume:${intentionId}:`) ||
    workItemId.startsWith(`intention-update:${intentionId}:`) ||
    workItemId.startsWith(`intention-evidence:${intentionId}:`);
}

function isExternalIntentionEvidenceSource(storage, sourceId, intentionId) {
  if (typeof sourceId !== 'string' || !sourceId) return false;
  if (!sourceId.startsWith('checkpoint:')) return true;
  const checkpoint = storage.getWorkCheckpoint?.(sourceId.slice('checkpoint:'.length));
  return Boolean(checkpoint && !isCheckpointOwnedByIntention(checkpoint, intentionId));
}

// A successful model turn is not proof that a Doctor completed its review.
// Only a durable report tied to this exact Doctor, page, and patient closes it.
function listAllAgencyActivity(storage, residentId) {
  if (typeof storage?.listAgencyActivity !== 'function') return null;
  const activities = [];
  let previousFirstId = null;
  try {
    for (let offset = 0; ; offset += 500) {
      const page = storage.listAgencyActivity(residentId, { limit: 500, offset });
      if (!Array.isArray(page)) return null;
      if (page.length === 0) break;
      const firstKey = page[0]?.id || JSON.stringify(page[0]);
      if (firstKey && firstKey === previousFirstId) break;
      previousFirstId = firstKey || null;
      activities.push(...page);
      if (page.length < 500) break;
    }
  } catch {
    return null;
  }
  return activities;
}

function hasVerifiedDoctorPageReport(storage, doctorId, workItem) {
  if (typeof storage?.listAgencyActivity !== 'function') return false;
  const patientId = workItem?.payload?.patient_resident_id;
  if (typeof patientId !== 'string' || !patientId) return false;
  const activities = listAllAgencyActivity(storage, doctorId);
  if (!activities) return false;
  return activities.some(activity => {
    const details = activity?.details || {};
    return activity?.resident_id === doctorId &&
      details.doctor_record_type === 'report' &&
      details.doctor_resident_id === doctorId &&
      details.page_id === workItem.id &&
      details.patient_resident_id === patientId &&
      typeof details.report_id === 'string' && details.report_id.length > 0 &&
      typeof details.inspection_id === 'string' && details.inspection_id.length > 0 &&
      typeof details.inspection_turn_id === 'string' && details.inspection_turn_id.length > 0 &&
      typeof details.inspection_snapshot_hash === 'string' && details.inspection_snapshot_hash.length > 0 &&
      ['issue', 'emergency'].includes(details.severity) &&
      ['low', 'medium', 'high'].includes(details.confidence) &&
      typeof details.diagnosis === 'string' && details.diagnosis.trim().length > 0 &&
      typeof details.recommendation === 'string' && details.recommendation.trim().length > 0 &&
      Array.isArray(details.evidence);
  });
}

function getVerifiedDoctorActionOutcome(storage, doctorId, workItem) {
  if (typeof storage?.listAgencyActivity !== 'function' ||
      workItem?.type !== 'doctor_action') return null;
  const reportId = workItem.payload?.report_id;
  const patientId = workItem.payload?.patient_resident_id;
  const targetWorkItemId = workItem.payload?.work_item_id;
  if (![reportId, patientId, targetWorkItemId].every(value =>
      typeof value === 'string' && value.length > 0)) return null;
  const activities = listAllAgencyActivity(storage, doctorId);
  if (!activities) return null;
  for (const activity of activities) {
    const details = activity?.details || {};
    if (activity?.resident_id !== doctorId ||
        details.doctor_resident_id !== doctorId ||
        details.report_id !== reportId ||
        details.action_work_item_id !== workItem.id ||
        details.patient_resident_id !== patientId ||
        details.target_work_item_id !== targetWorkItemId) continue;
    if (details.doctor_record_type === 'action_result' &&
        typeof details.recovery_action === 'string' && details.recovery_action.length > 0) {
      return { kind: 'action_result', recovery_action: details.recovery_action };
    }
    if (details.doctor_record_type === 'action_approval' &&
        ['denied', 'expired'].includes(activity.status)) {
      return { kind: 'approval_resolved', approval_status: activity.status };
    }
  }
  return null;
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
    this.humanInteractionRegistry = options.humanInteractionRegistry || null;
    this.intervalMs = options.intervalMs ?? 30_000;
    this.now = options.now || (() => new Date());
    this.delegationService = options.delegationService || (this.storage?.db?.prepare && typeof this.storage.getResident === 'function' && typeof this.storage.isResidentCapabilityEnabled === 'function' ? new ResidentDelegationService(this.storage, { now: this.now }) : null);
    this.setIntervalFn = options.setIntervalFn || setInterval;
    this.clearIntervalFn = options.clearIntervalFn || clearInterval;
    this.setTimeoutFn = options.setTimeoutFn || setTimeout;
    this.clearTimeoutFn = options.clearTimeoutFn || clearTimeout;
    this.roomAttentionTimers = new Map();
    this.timer = null;
    this.isRunning = false;
    this.isStopping = false;
    this.tickPromise = null;
    this.activeResidents = new Set();
    this.dreamingRuns = new Map();
    this.deferredResidents = new Set();
    this.idleWaitResidents = new Set();
    this.pendingWakeResidents = new Set();
    this.socialEventUnsubscribe = null;
    this.reconciledRestingResidents = new Set();
    this.lastServedResidentId = null;
    // Anchor the next equal-priority sweep after the previous sweep's starting resident.
    this.lastAdmissionStartResidentId = null;
    this.stopPromise = null;
    this.stopTimeoutMs = options.stopTimeoutMs ?? 15_000;
    this.workItemLeaseMs = options.workItemLeaseMs ?? 120_000;
    this.workItemLeaseHeartbeatMs = options.workItemLeaseHeartbeatMs ?? 30_000;
    if (!Number.isSafeInteger(this.workItemLeaseMs) || this.workItemLeaseMs < 10_000 ||
        !Number.isSafeInteger(this.workItemLeaseHeartbeatMs) || this.workItemLeaseHeartbeatMs < 1_000 ||
        this.workItemLeaseHeartbeatMs >= this.workItemLeaseMs / 2) {
      throw new TypeError('Work-item lease heartbeat must be at least 1000ms and less than half the lease duration');
    }
    this.dreamingCoordinator = options.dreamingCoordinator || null;
    this.resourceGovernor = options.resourceGovernor || null;
    this.residencyBroker = options.residencyBroker || null;
    this.resolveModelKey = options.resolveModelKey || null;
    this.maxSessionSlices = options.maxSessionSlices ?? 3;
    // A single resident inference slice may run for hours. Session admission
    // remains bounded, but it must not impose a ten-minute ceiling on a turn.
    this.maxSessionDurationMs = options.maxSessionDurationMs ?? 24 * 60 * 60_000;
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

    for (const item of staleClaims) {
      const recovery = await recoverClaimedWorkItemAttempt({
        storage: this.storage,
        workStack: this.workStack,
        residentId,
        item,
        turnCoordinator: this.turnCoordinator,
        expectedConversationId: item.payload?.conversation_id || null,
      });
      if (recovery.action === 'requeued' ||
          recovery.action === 'settled' ||
          recovery.action === 'active') continue;

      await this.#blockResidentRecovery(
        residentId,
        recovery.reason || 'provider_outcome_uncertain',
        recovery.message || 'The expired resident-work attempt could not be safely reconciled.',
      );
      return;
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

      // A deadline stops admission of new slices, but it must not bypass
      // reconciliation of the preceding slice's exact provider/tool outcome.
      // Keep this decision below the shared uncertainty checks.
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
      let recoveryBlocked = false;
      for (const stale of staleClaims) {
        const recovery = await recoverClaimedWorkItemAttempt({
          storage: this.storage,
          workStack: this.workStack,
          residentId,
          item: stale,
          turnCoordinator: this.turnCoordinator,
          expectedConversationId: run.conversation_id || null,
          workRunId: run.id,
        });
        if (recovery.turn) {
          // The exact active attempt outranks a potentially stale last_turn_id.
          previousTurn = recovery.turn;
          if (run.last_turn_id !== recovery.turn.id) {
            this.storage.updateWorkRun(run.id, { last_turn_id: recovery.turn.id });
          }
        }
        if (recovery.action === 'requeued') {
          requeuedBeforeTurnCreation = true;
          continue;
        }
        if (recovery.action === 'settled' || recovery.action === 'active') continue;

        if (recovery.recovery_kind === 'outcome_uncertain') {
          // Keep provider/tool outcome review in the existing recovery workflow.
          // Structural owner attestation is reserved for missing or mismatched
          // attempt evidence and other cases House cannot reconcile itself.
          this.storage.updateWorkRun(run.id, {
            status: 'blocked_uncertain',
            error: recovery.message,
          });
          await this.#blockResidentRecovery(
            residentId,
            recovery.reason || 'provider_outcome_uncertain',
            recovery.message || 'The work slice has an unresolved provider or capability outcome.',
          );
          lifecycle = this.workStack.list(residentId);
        } else {
          await blockRunForOwnerAttestation(
            recovery.message || 'The expired work slice could not be safely reconciled.',
          );
        }
        recoveryBlocked = true;
        break;
      }
      if (recoveryBlocked || this.storage.getWorkRun(run.id)?.status === 'blocked_uncertain') {
        lifecycle = this.workStack.list(residentId);
        continue;
      }
      // A terminal turn can still contain an unresolved provider or capability
      // outcome. Inspect it before marking its slice/checkpoint complete.
      if (previousTurn && ['completed', 'interrupted', 'failed', 'cancelled'].includes(previousTurn.status)) {
        const outcomes = inspectTurnRecoveryAttempts(this.storage, previousTurn);
        if (outcomes.unresolvedToolCalls.length || outcomes.providerUncertain) {
          const reason = outcomes.providerUncertain
            ? 'provider_outcome_uncertain' : 'capability_outcome_uncertain';
          const message = outcomes.providerUncertain
            ? 'The previous work-run slice has an unresolved provider outcome; owner confirmation is required before any resident inference.'
            : `The previous work-run slice has ${outcomes.unresolvedToolCalls.length} capability side effect(s) requiring owner evidence before any resident inference.`;
          this.storage.updateWorkRun(run.id, { status: 'blocked_uncertain', error: message });
          await this.#blockResidentRecovery(residentId, reason, message);
          lifecycle = this.workStack.list(residentId);
          continue;
        }
      }

      // Any stale claimed attempt was already settled by the shared attempt
      // coordinator above. The remaining run bookkeeping is run-level only.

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

      // Expired claims are settled only by the shared attempt coordinator.
      // An active result deliberately retains its claim while the worker drains.
      if (previousTurn && ['running', 'queued'].includes(previousTurn.status)) {
        // A running record without an admitted House turn is not enough proof
        // that the old provider operation stopped. Never overlap it.
        const stats = this.turnCoordinator?.getResidentStats?.(residentId);
        if (stats?.active || stats?.queued) continue;
        const message = 'The last work slice is still recorded as active, so House cannot prove it is safe to continue.';
        await blockRunForOwnerAttestation(message);
        continue;
      }
      // Provider and capability uncertainty was classified once above by the
      // shared attempt inspector. Do not run a second, divergent interpretation
      // of the same durable journals here.

      if (previousTurn && !['completed', 'interrupted', 'failed', 'cancelled', 'running', 'queued'].includes(previousTurn.status)) {
        const message = `The last work slice has an unknown lifecycle state (${previousTurn.status}); owner review is required before further inference.`;
        await blockRunForOwnerAttestation(message);
        continue;
      }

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

      // A newly claimed slice may have crashed before creating its own turn.
      // Still inspect the run's previous turn before returning that item to the
      // scheduler; it may carry an unresolved outcome from an earlier slice.
      if (requeuedBeforeTurnCreation) {
        lifecycle = this.workStack.list(residentId);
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

  #isRecoverableWorkItem(item, nowMs = this.now().getTime()) {
    if (item?.status === 'claimed') {
      const expiresAt = Date.parse(item.lease_expires_at || '');
      // Missing or malformed expiry data cannot prove that a worker still
      // owns the lease. Recover it rather than strand the item forever.
      return !Number.isFinite(expiresAt) || expiresAt <= nowMs;
    }
    if (item?.status !== 'pending') return false;
    if (!item.available_at) return true;
    const availableAt = Date.parse(item.available_at);
    return !Number.isFinite(availableAt) || availableAt <= nowMs;
  }

  #isRunnableWorkItem(residentId, item, {
    autonomyEnabled,
    ownerApprovedRecoveryId = null,
  } = {}) {
    if (ownerApprovedRecoveryId && item?.id === ownerApprovedRecoveryId) {
      return item.type === 'continuation' &&
        typeof item.payload?.recovery_checkpoint_id === 'string';
    }
    if (item?.type === 'resident_delegation') {
      return autonomyEnabled &&
        this.storage.isResidentCapabilityEnabled?.(residentId, 'house_resident_collaboration') === true &&
        this.delegationService?.isParticipant?.(
          residentId, item.payload?.delegation_id,
        ) === true;
    }
    if (item?.type === 'social_request') {
      const socialRequest = this.#inspectSocialRequestWorkItem(residentId, item);
      if (!autonomyEnabled || !socialRequest ||
          this.storage.isResidentCapabilityEnabled?.(residentId, socialRequest.capability) !== true) return false;
      return socialRequest.requestKind !== 'message' ||
        this.api.socialService?.isNotificationMuted?.(socialRequest.recipient, socialRequest.event) !== true;
    }
    if (item?.type === 'room_conversation_invitation') {
      return autonomyEnabled &&
        this.#inspectRoomConversationInvitationWorkItem(residentId, item) !== null &&
        this.storage.isResidentCapabilityEnabled?.(residentId, 'house_room_conversations') === true;
    }
    if (item?.type === 'room_membership_invitation') {
      return autonomyEnabled &&
        this.#inspectRoomMembershipInvitationWorkItem(residentId, item) !== null &&
        this.storage.isResidentCapabilityEnabled?.(residentId, 'house_room_conversations') === true;
    }
    if (item?.type === 'room_conversation_attention') {
      return autonomyEnabled &&
        this.#inspectRoomConversationAttentionWorkItem(residentId, item) !== null &&
        this.storage.isResidentCapabilityEnabled?.(residentId, 'house_room_conversations') === true;
    }
    if (item?.type === 'steward_issue_review' || item?.type === 'steward_issue_decision' || item?.type === 'steward_retrospective') {
      return autonomyEnabled &&
        typeof item.payload?.role_id === 'string' &&
        this.#currentStewardRole(item.payload.role_id, residentId) !== null;
    }
    if (item?.type === 'doctor_page' || item?.type === 'doctor_action') {
      // Doctor work is sensitive operational authority. Re-check the explicit
      // grant at dispatch time so revocation leaves pages pending.
      return autonomyEnabled &&
        this.storage.isResidentCapabilityEnabled?.(residentId, 'house_doctor') === true;
    }
    if (!isWorkRunWorkItem(item)) return autonomyEnabled;
    const run = this.storage.getWorkRun?.(workRunIdFor(item));
    return Boolean(run && ['queued', 'running'].includes(run.status));
  }

  #startScheduledDreaming(residentId) {
    if (this.dreamingRuns.has(residentId) || !this.isRunning || this.isStopping) return false;
    let shouldWakeAfterDream = false;
    let operation;
    operation = Promise.resolve().then(async () => {
      if (!this.isRunning || this.isStopping) return null;
      let result = null;
      try {
        await this.workStack.setPhase(residentId, 'dreaming', { reason: 'scheduled_dreaming' });
        if (!this.isRunning || this.isStopping) return null;
        result = await this.dreamingCoordinator.runIfDue(residentId);
        if (result?.status === 'completed') {
          console.log(`[Autonomy scheduler] Sleeping resident ${residentId} completed a dreaming pass (${result.memory_count || 0} memories, ${result.desire_count || 0} desires)`);
        }
      } catch (error) {
        console.error(`[Autonomy scheduler] Sleeping resident ${residentId} dreaming failed: ${error.message}`);
        result = { status: 'failed', error: error.message };
      }

      if (this.isRunning && !this.isStopping) {
        try {
          const lifecycle = this.workStack.list(residentId);
          const settings = this.storage.getResidentAutonomySettings(residentId) || {};
          const autonomyEnabled = settings.enabled === true;
          const ownerApprovedRecoveryId = lifecycle.owner_paused === true &&
            lifecycle.system_paused !== true &&
            typeof lifecycle.owner_approved_work_item_id === 'string'
            ? lifecycle.owner_approved_work_item_id : null;
          const nowMs = this.now().getTime();
          const pendingWork = lifecycle.items
            .filter(item => this.#isRecoverableWorkItem(item, nowMs))
            .filter(item => this.#isRunnableWorkItem(residentId, item, {
              autonomyEnabled, ownerApprovedRecoveryId,
            }))
            .filter(item => !ownerApprovedRecoveryId || item.id === ownerApprovedRecoveryId);
          if (lifecycle.mode === 'asleep' && pendingWork.length === 0) {
            const phaseReason = result?.yielded
              ? 'dreaming_yielded_for_human_interaction'
              : result?.status === 'failed' ? 'dreaming_failed'
                : result?.status === 'partial' ? 'dreaming_partial'
                  : result?.status === 'cancelled' ? 'dreaming_cancelled'
                    : 'dreaming_complete_no_desire';
            await this.workStack.setPhase(residentId, 'asleep', { reason: phaseReason });
          } else if (lifecycle.mode === 'asleep' && lifecycle.rest_until && pendingWork.length > 0) {
            // A Dreaming-created desire remains queued during timed session rest.
            // Settle the visible phase without changing the durable rest boundary.
            await this.workStack.setPhase(residentId, 'asleep');
          }
        } catch (error) {
          console.error(`[Autonomy scheduler] Could not settle post-Dreaming lifecycle for ${residentId}: ${error.message}`);
        }
      }
      shouldWakeAfterDream = ['completed', 'partial'].includes(result?.status);
      return result;
    }).finally(() => {
      if (this.dreamingRuns.get(residentId) === operation) this.dreamingRuns.delete(residentId);
      if (shouldWakeAfterDream && this.isRunning && !this.isStopping) {
        this.pendingWakeResidents.add(residentId);
        queueMicrotask(() => {
          if (this.isRunning && !this.isStopping) {
            void this.tick().catch(error => {
              console.error(`[Autonomy scheduler] Follow-up Dreaming lifecycle tick failed: ${error.message}`);
            });
          }
        });
      }
    });
    this.dreamingRuns.set(residentId, operation);
    return true;
  }

  setResourceGovernor(governor) {
    if (governor !== null && governor !== undefined &&
        (typeof governor.shouldDeferWorkItem !== 'function' ||
         typeof governor.shouldDeferDreaming !== 'function' ||
         typeof governor.getDecision !== 'function')) {
      throw new TypeError('Resource governor must expose getDecision(), shouldDeferWorkItem(), and shouldDeferDreaming()');
    }
    this.resourceGovernor = governor || null;
  }

  #shouldDeferWorkItem(item) {
    return this.resourceGovernor?.shouldDeferWorkItem?.(item, {
      isOwnerAuthorizedWork: isWorkRunWorkItem(item),
    }) === true;
  }

  #shouldDeferScheduledDreaming() {
    return this.resourceGovernor?.shouldDeferDreaming?.() === true;
  }

  #recordResourceDeferral(residentId, workType) {
    const current = this.storage.getResidentAutonomySettings(residentId) || {};
    const decision = this.resourceGovernor?.getDecision?.() || null;
    if (current.last_status !== 'deferred_resource_pressure') {
      this.storage.updateResidentAutonomySettings(residentId, {
        ...current,
        last_status: 'deferred_resource_pressure',
        last_error: null,
      });
      houseDebug.log('autonomy', 'work_deferred_resource_pressure', {
        resident_id: residentId,
        work_type: workType || null,
        mode: decision?.mode || 'unknown',
        reasons: Array.isArray(decision?.reasons) ? decision.reasons : [],
      });
    }
  }

  wakeResident(residentId, options = {}) {
    houseDebug.log('autonomy', 'resident_wake_requested', { resident_id: residentId });
    if (typeof residentId !== 'string' || !residentId || !this.isRunning || this.isStopping) return false;
    const lifecycle = this.workStack.list(residentId);
    if (isResidentPaused(lifecycle)) return false;
    if (this.humanInteractionRegistry?.hasActiveForResident?.(residentId)) {
      this.deferredResidents.add(residentId);
      return false;
    }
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


  #scheduleAdmissionTick(residentId) {
    if (typeof residentId !== 'string' || !residentId || !this.isRunning || this.isStopping) return;
    this.pendingWakeResidents.add(residentId);
    if (this.tickPromise) return;
    queueMicrotask(() => {
      if (this.isRunning && !this.isStopping && !this.tickPromise) {
        void this.tick().catch(error => {
          console.error(`[Autonomy scheduler] Social admission tick failed: ${error.message}`);
        });
      }
    });
  }

  #socialRequestDescriptor(event) {
    if (event?.scope !== 'social' || typeof event.event_id !== 'string' ||
        typeof event.data?.request_id !== 'string' || !event.data.request_id.trim()) return null;
    const target = event.data.target;
    const requester = event.data.actor;
    if (target?.kind !== 'resident' || typeof target.id !== 'string' || !target.id.trim() ||
        !requester || !['user', 'resident'].includes(requester.kind) ||
        typeof requester.id !== 'string' || !requester.id.trim()) return null;
    const requestKind = event.type === 'social.contact_request.created' ? 'contact'
      : event.type === 'social.message_request.created' ? 'message' : null;
    if (!requestKind || (requester.kind === target.kind && requester.id === target.id)) return null;
    return {
      residentId: target.id,
      requester,
      requestId: event.data.request_id,
      requestKind,
      capability: requestKind === 'contact' ? 'house_social_contacts' : 'house_social_messages',
    };
  }

  async #queueSocialRequest(event, requestRecord = null, { schedule = true } = {}) {
    const details = this.#socialRequestDescriptor(event);
    if (!details) return false;
    const resident = this.storage.getResident?.(details.residentId);
    if (!resident || (resident.status && resident.status !== 'active') ||
        this.storage.isResidentCapabilityEnabled?.(details.residentId, details.capability) !== true) {
      return false;
    }
    const socialService = this.api.socialService;
    if (!socialService) return false;
    const recipient = { kind: 'resident', id: details.residentId };
    let request = requestRecord;
    if (!request) {
      const rows = details.requestKind === 'contact'
        ? socialService.listContactRequests(recipient, {
            direction: 'incoming', status: 'pending', limit: 100, offset: 0,
          })
        : socialService.listMessageRequests(recipient, {
            direction: 'incoming', status: 'pending', limit: 100, offset: 0,
          });
      request = rows.find(row => row.id === details.requestId) || null;
    }
    if (!request || request.id !== details.requestId || request.status !== 'pending' ||
        request.requester_kind !== details.requester.kind ||
        request.requester_id !== details.requester.id) return false;

    // Keep muted message requests in durable work as pending. Eligibility
    // checks suppress their inference notification while muted, and unmuting
    // makes the same request eligible on a later scheduler tick.

    const queued = await this.workStack.enqueue(details.residentId, {
      id: `social-request:${details.requestKind}:${details.requestId}`,
      type: 'social_request',
      source_id: event.event_id,
      payload: {
        request_kind: details.requestKind,
        request_id: details.requestId,
        event_id: event.event_id,
        requester_kind: details.requester.kind,
        requester_id: details.requester.id,
      },
    });
    if (schedule && queued.item?.status === 'pending') {
      this.#scheduleAdmissionTick(details.residentId);
    }
    return !queued.duplicate;
  }

  #listAllResidents() {
    // listResidents() is paginated. A single 1,000-row request silently hid
    // every older resident from admission and startup event reconciliation.
    // Keep the common case to one query while walking every reported page.
    const perPage = 1000;
    const firstPage = this.storage.listResidents({ page: 1, perPage });
    if (Array.isArray(firstPage)) return firstPage;

    const residents = Array.isArray(firstPage?.data) ? [...firstPage.data] : [];
    const reportedPages = Number(firstPage?.pagination?.total_pages);
    const reportedTotal = Number(firstPage?.pagination?.total);
    const totalPages = Number.isSafeInteger(reportedPages) && reportedPages >= 1
      ? reportedPages
      : Number.isSafeInteger(reportedTotal) && reportedTotal >= 0
        ? Math.ceil(reportedTotal / perPage)
        : 1;

    for (let page = 2; page <= totalPages; page += 1) {
      const result = this.storage.listResidents({ page, perPage });
      const rows = Array.isArray(result)
        ? result
        : Array.isArray(result?.data) ? result.data : [];
      if (!rows.length) break;
      residents.push(...rows);
    }
    return residents;
  }

  async #reconcilePendingSocialRequests() {
    const socialService = this.api.socialService;
    if (!socialService || typeof this.storage.listResidents !== 'function') return 0;
    const residents = this.#listAllResidents();
    let queuedCount = 0;
    const sources = [
      {
        requestKind: 'contact',
        capability: 'house_social_contacts',
        eventType: 'social.contact_request.created',
        list: (actor, offset) => socialService.listContactRequests(actor, {
          direction: 'incoming', status: 'pending', limit: 100, offset,
        }),
      },
      {
        requestKind: 'message',
        capability: 'house_social_messages',
        eventType: 'social.message_request.created',
        list: (actor, offset) => socialService.listMessageRequests(actor, {
          direction: 'incoming', status: 'pending', limit: 100, offset,
        }),
      },
    ];
    for (const resident of residents) {
      if (!resident?.id || (resident.status && resident.status !== 'active')) continue;
      const actor = { kind: 'resident', id: resident.id };
      for (const source of sources) {
        if (this.storage.isResidentCapabilityEnabled?.(resident.id, source.capability) !== true) continue;
        // Keep startup replay bounded and within the durable work-stack capacity.
        // Live events continue to admit new requests after this recovery window.
        for (let offset = 0; offset < 200; offset += 100) {
          const rows = source.list(actor, offset);
          for (const request of rows) {
            const event = {
              schema_version: 1,
              scope: 'social',
              event_id: `social:${source.eventType}:${request.id}`,
              turn_id: null,
              resident_id: null,
              type: source.eventType,
              occurred_at: request.created_at || this.now().toISOString(),
              source: { kind: 'house', adapter_id: 'social-request-reconciliation' },
              data: {
                actor: { kind: request.requester_kind, id: request.requester_id },
                target: actor,
                request_id: request.id,
              },
            };
            try {
              if (await this.#queueSocialRequest(event, request, { schedule: false })) queuedCount += 1;
            } catch (error) {
              houseDebug.log('social', 'resident_request_reconciliation_failed', {
                resident_id: resident.id, request_kind: source.requestKind, error: error.message,
              });
            }
          }
          if (rows.length < 100) break;
        }
      }
    }
    return queuedCount;
  }

  #inspectSocialRequestWorkItem(residentId, item) {
    const payload = item?.payload;
    const requestKind = payload?.request_kind;
    if (item?.type !== 'social_request' ||
        !['contact', 'message'].includes(requestKind) ||
        typeof payload.request_id !== 'string' ||
        typeof payload.requester_kind !== 'string' ||
        !['user', 'resident'].includes(payload.requester_kind) ||
        typeof payload.requester_id !== 'string' || !payload.requester_id.trim() ||
        typeof payload.event_id !== 'string' || !payload.event_id.trim()) return null;
    const capability = requestKind === 'contact' ? 'house_social_contacts' : 'house_social_messages';
    const event = {
      scope: 'social',
      type: requestKind === 'contact' ? 'social.contact_request.created' : 'social.message_request.created',
      event_id: payload.event_id,
      data: {
        actor: { kind: payload.requester_kind, id: payload.requester_id },
        target: { kind: 'resident', id: residentId },
        request_id: payload.request_id,
      },
    };
    return { requestKind, capability, event, recipient: { kind: 'resident', id: residentId } };
  }

  #roomConversationInvitationDescriptor(event) {
    const target = event?.data?.target;
    const actor = event?.data?.actor;
    const invitationId = event?.data?.invitation_id;
    const conversationId = event?.data?.conversation_id;
    const roomId = event?.data?.room_id;
    if (event?.scope !== 'runtime' ||
        event.type !== 'room.conversation_invitation.created' ||
        event.turn_id !== null ||
        typeof event.event_id !== 'string' || !event.event_id.trim() ||
        typeof event.resident_id !== 'string' || !event.resident_id.trim() ||
        target?.kind !== 'resident' || target.id !== event.resident_id ||
        !['user', 'resident'].includes(actor?.kind) ||
        typeof actor.id !== 'string' || !actor.id.trim() ||
        typeof invitationId !== 'string' || !invitationId.trim() ||
        typeof conversationId !== 'string' || !conversationId.trim() ||
        typeof roomId !== 'string' || !roomId.trim()) return null;
    return {
      residentId: event.resident_id,
      inviterKind: actor.kind,
      inviterId: actor.id,
      invitationId,
      conversationId,
      roomId,
      eventId: event.event_id,
    };
  }

  async #queueRoomConversationInvitation(event, invitationRecord = null, { schedule = true } = {}) {
    const details = this.#roomConversationInvitationDescriptor(event);
    if (!details) return false;
    const resident = this.storage.getResident?.(details.residentId);
    if (!resident || (resident.status && resident.status !== 'active')) return false;

    const invitation = invitationRecord ||
      this.storage.getPendingRoomConversationInvitation?.(details.invitationId, details.residentId);
    if (!invitation ||
        invitation.invitation_id !== details.invitationId ||
        invitation.conversation_id !== details.conversationId ||
        invitation.room_id !== details.roomId ||
        (invitation.invited_by_kind || (invitation.invited_by_user_id ? 'user' : 'resident')) !== details.inviterKind ||
        (details.inviterKind === 'user'
          ? invitation.invited_by_user_id : invitation.invited_by_resident_id) !== details.inviterId) return false;

    // Preserve the resident's choice/rest semantics. The capability is checked
    // at admission and again before dispatch, not by deleting the invitation.
    const queued = await this.workStack.enqueue(details.residentId, {
      id: `room-conversation-invitation:${details.invitationId}`,
      type: 'room_conversation_invitation',
      source_id: details.eventId,
      payload: {
        invitation_id: details.invitationId,
        conversation_id: details.conversationId,
        room_id: details.roomId,
        inviter_kind: details.inviterKind,
        inviter_id: details.inviterId,
        ...(details.inviterKind === 'user' ? { inviter_user_id: details.inviterId } : {}),
        event_id: details.eventId,
      },
    });
    if (schedule && queued.item?.status === 'pending') {
      this.#scheduleAdmissionTick(details.residentId);
    }
    return !queued.duplicate;
  }

  #inspectRoomConversationInvitationWorkItem(residentId, item) {
    const payload = item?.payload;
    if (item?.type !== 'room_conversation_invitation' ||
        typeof payload?.invitation_id !== 'string' || !payload.invitation_id.trim() ||
        typeof payload?.conversation_id !== 'string' || !payload.conversation_id.trim() ||
        typeof payload?.room_id !== 'string' || !payload.room_id.trim() ||
        !['user', 'resident'].includes(payload?.inviter_kind || (payload?.inviter_user_id ? 'user' : null)) ||
        typeof (payload?.inviter_id || payload?.inviter_user_id) !== 'string' ||
        !(payload?.inviter_id || payload?.inviter_user_id).trim() ||
        typeof payload?.event_id !== 'string' || !payload.event_id.trim()) return null;
    const inviterKind = payload.inviter_kind || 'user';
    const inviterId = payload.inviter_id || payload.inviter_user_id;
    return {
      invitation: {
        invitation_id: payload.invitation_id,
        conversation_id: payload.conversation_id,
        room_id: payload.room_id,
        invited_by_kind: inviterKind,
        invited_by_id: inviterId,
        ...(inviterKind === 'user' ? { invited_by_user_id: inviterId } : { invited_by_resident_id: inviterId }),
      },
      capability: 'house_room_conversations',
    };
  }

  async #reconcilePendingRoomConversationInvitations() {
    if (typeof this.storage.listPendingRoomConversationInvitations !== 'function') return 0;
    const residents = this.#listAllResidents();
    let queuedCount = 0;
    for (const resident of residents) {
      if (!resident?.id || (resident.status && resident.status !== 'active')) continue;
      // Startup reconciliation is intentionally bounded per resident. Live
      // invitation events continue to admit new requests after this recovery
      // window, and the resident's work stack remains the durable queue.
      for (let offset = 0; offset < 200; offset += 100) {
        const invitations = this.storage.listPendingRoomConversationInvitations(resident.id, {
          limit: 100, offset,
        });
        for (const invitation of invitations) {
          const inviterKind = invitation.invited_by_kind ||
            (invitation.invited_by_user_id ? 'user' : invitation.invited_by_resident_id ? 'resident' : null);
          const inviterId = invitation.invited_by_id ||
            (inviterKind === 'user' ? invitation.invited_by_user_id : invitation.invited_by_resident_id);
          if (!invitation.invitation_id || !['user', 'resident'].includes(inviterKind) ||
              typeof inviterId !== 'string' || !inviterId.trim()) continue;
          const event = {
            schema_version: 1,
            scope: 'runtime',
            event_id: `room-conversation-invitation:${invitation.invitation_id}`,
            turn_id: null,
            resident_id: resident.id,
            conversation_id: invitation.conversation_id,
            type: 'room.conversation_invitation.created',
            occurred_at: invitation.invited_at || this.now().toISOString(),
            source: { kind: 'house', adapter_id: 'room-conversation-invitation-reconciliation' },
            data: {
              invitation_id: invitation.invitation_id,
              room_id: invitation.room_id,
              actor: { kind: inviterKind, id: inviterId },
              target: { kind: 'resident', id: resident.id },
            },
          };
          try {
            if (await this.#queueRoomConversationInvitation(event, invitation, { schedule: false })) {
              queuedCount += 1;
            }
          } catch (error) {
            houseDebug.log('room_conversations', 'resident_invitation_reconciliation_failed', {
              resident_id: resident.id,
              invitation_id: invitation.invitation_id,
              error: error.message,
            });
          }
        }
        if (invitations.length < 100) break;
      }
    }
    return queuedCount;
  }


  #roomMembershipInvitationDescriptor(event) {
    const target = event?.data?.target;
    const actor = event?.data?.actor;
    const invitationId = event?.data?.invitation_id;
    const roomId = event?.data?.room_id;
    if (event?.scope !== 'runtime' ||
        event.type !== 'room.membership_invitation.created' ||
        event.turn_id !== null ||
        typeof event.event_id !== 'string' || !event.event_id.trim() ||
        typeof event.resident_id !== 'string' || !event.resident_id.trim() ||
        target?.kind !== 'resident' || target.id !== event.resident_id ||
        actor?.kind !== 'user' || typeof actor.id !== 'string' || !actor.id.trim() ||
        typeof invitationId !== 'string' || !invitationId.trim() ||
        typeof roomId !== 'string' || !roomId.trim()) return null;
    return {
      residentId: event.resident_id,
      inviterId: actor.id,
      invitationId,
      roomId,
      eventId: event.event_id,
    };
  }

  async #queueRoomMembershipInvitation(event, invitationRecord = null, { schedule = true } = {}) {
    const details = this.#roomMembershipInvitationDescriptor(event);
    if (!details) return false;
    const resident = this.storage.getResident?.(details.residentId);
    if (!resident || (resident.status && resident.status !== 'active')) return false;
    const room = this.storage.getRoom?.(details.roomId);
    if (!room || room.owner_kind !== 'user' ||
        !['private', 'shared'].includes(room.type) || room.canonical_purpose ||
        this.storage.isRoleOfficeRoom?.(details.roomId)) return false;

    const invitation = invitationRecord ||
      this.storage.listRoomInvitationsForActor?.('resident', details.residentId)
        ?.find(item => item.id === details.invitationId);
    if (!invitation ||
        invitation.id !== details.invitationId ||
        invitation.room_id !== details.roomId ||
        invitation.invitee_kind !== 'resident' ||
        invitation.invitee_id !== details.residentId ||
        invitation.inviter_kind !== 'user' ||
        invitation.inviter_id !== details.inviterId) return false;

    const queued = await this.workStack.enqueue(details.residentId, {
      id: `room-membership-invitation:${details.invitationId}`,
      type: 'room_membership_invitation',
      source_id: details.eventId,
      payload: {
        invitation_id: details.invitationId,
        room_id: details.roomId,
        inviter_id: details.inviterId,
        event_id: details.eventId,
      },
    });
    if (schedule && queued.item?.status === 'pending') {
      this.#scheduleAdmissionTick(details.residentId);
    }
    return !queued.duplicate;
  }

  #inspectRoomMembershipInvitationWorkItem(residentId, item) {
    const payload = item?.payload;
    if (item?.type !== 'room_membership_invitation' ||
        typeof payload?.invitation_id !== 'string' || !payload.invitation_id.trim() ||
        typeof payload?.room_id !== 'string' || !payload.room_id.trim() ||
        typeof payload?.inviter_id !== 'string' || !payload.inviter_id.trim() ||
        typeof payload?.event_id !== 'string' || !payload.event_id.trim()) return null;
    return {
      invitation: {
        invitation_id: payload.invitation_id,
        room_id: payload.room_id,
        inviter_kind: 'user',
        inviter_id: payload.inviter_id,
      },
      capability: 'house_room_conversations',
    };
  }

  async #reconcilePendingRoomMembershipInvitations() {
    if (typeof this.storage.listRoomInvitationsForActor !== 'function') return 0;
    const residents = this.#listAllResidents();
    let queuedCount = 0;
    for (const resident of residents) {
      if (!resident?.id || (resident.status && resident.status !== 'active')) continue;
      const invitations = this.storage.listRoomInvitationsForActor('resident', resident.id);
      for (const invitation of invitations) {
        if (!invitation?.id || invitation.invitee_kind !== 'resident' ||
            invitation.invitee_id !== resident.id || invitation.inviter_kind !== 'user' ||
            typeof invitation.inviter_id !== 'string' || !invitation.inviter_id.trim() ||
            typeof invitation.room_id !== 'string' || !invitation.room_id.trim()) continue;
        const event = {
          schema_version: 1,
          scope: 'runtime',
          event_id: `room-membership-invitation:${invitation.id}`,
          turn_id: null,
          resident_id: resident.id,
          type: 'room.membership_invitation.created',
          occurred_at: invitation.created_at || this.now().toISOString(),
          source: { kind: 'house', adapter_id: 'room-membership-invitation-reconciliation' },
          data: {
            invitation_id: invitation.id,
            room_id: invitation.room_id,
            actor: { kind: 'user', id: invitation.inviter_id },
            target: { kind: 'resident', id: resident.id },
          },
        };
        try {
          if (await this.#queueRoomMembershipInvitation(event, invitation, { schedule: false })) {
            queuedCount += 1;
          }
        } catch (error) {
          houseDebug.log('room_conversations', 'resident_room_membership_invitation_reconciliation_failed', {
            resident_id: resident.id,
            invitation_id: invitation.id,
            error: error.message,
          });
        }
      }
    }
    return queuedCount;
  }


  #inspectRoomConversationAttentionWorkItem(residentId, item) {
    const payload = item?.payload;
    if (item?.type !== 'room_conversation_attention' ||
        typeof payload?.candidate_id !== 'string' || !payload.candidate_id.trim() ||
        !Number.isSafeInteger(payload?.generation) || payload.generation < 1 ||
        typeof payload?.conversation_id !== 'string' || !payload.conversation_id.trim() ||
        typeof payload?.room_id !== 'string' || !payload.room_id.trim()) return null;
    const candidate = this.storage.getRoomConversationAttentionCandidate?.(
      residentId, payload.candidate_id, payload.generation,
    );
    if (!candidate || candidate.conversation_id !== payload.conversation_id ||
        candidate.room_id !== payload.room_id) return null;
    return { ...candidate, capability: 'house_room_conversations' };
  }

  #getRoomConversationAttentionReviewOutcome(workItem, result, cycleStatus) {
    const conversationId = workItem?.payload?.conversation_id || null;
    const turnId = result?.data?.turn?.id || null;
    let toolCalls = null;
    if (typeof turnId === 'string' && turnId &&
        typeof this.storage.listConversationTurnToolCalls === 'function') {
      try {
        toolCalls = this.storage.listConversationTurnToolCalls(turnId);
      } catch {
        // The work outcome must never be upgraded based on an unavailable journal.
        toolCalls = null;
      }
    }
    const successfulRoomActions = Array.isArray(toolCalls)
      ? toolCalls.filter(call =>
          call?.capability === 'house_room_conversations' &&
          call?.status === 'succeeded' &&
          call?.arguments?.conversation_id === conversationId)
      : [];
    const transcriptRead = successfulRoomActions.some(call =>
      call.arguments?.action === 'read_conversation' &&
      call.arguments?.latest_message_id === workItem?.payload?.latest_message_id &&
      Array.isArray(call.result?.data?.messages) &&
      call.result.data.messages.some(message =>
        message?.id === workItem?.payload?.latest_message_id));
    const reviewRecord = successfulRoomActions.find(call =>
      call.arguments?.action === 'record_attention_review' &&
      call.arguments?.latest_message_id === workItem?.payload?.latest_message_id) || null;
    const contribution = successfulRoomActions.find(call =>
      call.arguments?.action === 'send_message') || null;
    const responseDecision = reviewRecord?.arguments?.response_decision || null;
    const outcome = contribution
      ? 'contributed'
      : reviewRecord && cycleStatus === 'completed' && responseDecision === 'no_response'
        ? 'reviewed_no_contribution'
        : reviewRecord && cycleStatus === 'completed' && responseDecision === 'leave_to_other_participant'
          ? 'reviewed_left_for_other_participant'
          : reviewRecord && responseDecision === 'contribute'
            ? 'contribution_not_recorded'
            : reviewRecord
              ? 'reviewed_but_interrupted'
              : transcriptRead
                ? 'transcript_read_without_review_decision'
                : ['failed', 'cancelled'].includes(cycleStatus)
                  ? 'processing_failed_before_review'
                  : 'review_not_confirmed';
    return {
      outcome,
      transcript_read: transcriptRead,
      transcript_reviewed: Boolean(reviewRecord),
      contribution_recorded: Boolean(contribution),
      audience: reviewRecord?.arguments?.audience || null,
      response_decision: responseDecision,
      cycle_status: cycleStatus,
      turn_id: typeof turnId === 'string' ? turnId : null,
      tool_journal_available: Array.isArray(toolCalls),
      conversation_id: conversationId,
      ...(contribution?.result?.data?.message?.id
        ? { contribution_message_id: contribution.result.data.message.id } : {}),
    };
  }

  #scheduleRoomConversationAttentionReview(residentId, availableAt) {
    if (!this.isRunning || this.isStopping || typeof residentId !== 'string' || !residentId) return;
    const dueAt = Date.parse(availableAt || '');
    const delayMs = Number.isFinite(dueAt)
      ? Math.max(0, dueAt - this.now().getTime())
      : ROOM_CONVERSATION_ATTENTION_COALESCE_MS;
    const previous = this.roomAttentionTimers.get(residentId);
    if (previous) this.clearTimeoutFn(previous);
    const timer = this.setTimeoutFn(async () => {
      if (this.roomAttentionTimers.get(residentId) !== timer) return;
      this.roomAttentionTimers.delete(residentId);
      const lifecycle = this.workStack.list(residentId);
      const nowMs = this.now().getTime();
      const hasDueAttention = lifecycle.items.some(item =>
        item.type === 'room_conversation_attention' && item.status === 'pending' &&
        (!item.available_at || Date.parse(item.available_at) <= nowMs));
      const restUntil = Date.parse(lifecycle.rest_until || '');
      const timedRestActive = Number.isFinite(restUntil) && restUntil > nowMs;
      const protectedRest = timedRestActive || lifecycle.rest_kind === 'resident_choice' ||
        lifecycle.reason === 'resident_rest';
      // Once the coalescing window expires, a due soft-attention item may
      // create one ordinary review opportunity. This is the delayed review,
      // not an arrival-time wake; explicit rest, pauses, and uncertainty win.
      if (hasDueAttention && lifecycle.mode === 'asleep' &&
          !isResidentPaused(lifecycle) && !protectedRest &&
          !['provider_outcome_uncertain', 'capability_outcome_uncertain'].includes(lifecycle.reason)) {
        await this.workStack.setMode(residentId, 'awake', 'room_conversation_attention_review');
      }
      this.#scheduleAdmissionTick(residentId);
    }, delayMs);
    this.roomAttentionTimers.set(residentId, timer);
    timer?.unref?.();
  }

  async #queueRoomConversationAttentionCandidate(residentId, candidate) {
    if (!candidate?.follow_id || !candidate.conversation_id || !candidate.room_id ||
        !Number.isSafeInteger(candidate.generation) || candidate.generation < 1 ||
        !candidate.latest_message_id) return false;
    const workId = `room-conversation-attention:${candidate.follow_id}:${candidate.generation}`;
    const availableAt = new Date(
      this.now().getTime() + ROOM_CONVERSATION_ATTENTION_COALESCE_MS,
    ).toISOString();
    const queued = await this.workStack.enqueue(residentId, {
      id: workId,
      type: 'room_conversation_attention',
      source_id: workId,
      available_at: availableAt,
      payload: {
        candidate_id: candidate.follow_id,
        generation: candidate.generation,
        conversation_id: candidate.conversation_id,
        room_id: candidate.room_id,
        latest_message_id: candidate.latest_message_id,
        latest_message_sequence: candidate.latest_message_sequence,
        message_count: candidate.message_count,
      },
    });
    if (queued.item?.status !== 'pending' && queued.item?.status !== 'claimed') return false;
    this.storage.markRoomConversationAttentionQueued?.(
      candidate.follow_id, candidate.generation,
    );
    this.#scheduleRoomConversationAttentionReview(
      residentId, queued.item.available_at || availableAt,
    );
    return true;
  }

  /**
   * A post is committed before this is called. Persist its attention in the
   * resident work stack immediately, even when another autonomous slice is
   * running. The bounded review timer never wakes or interrupts the resident.
   */
  async notifyRoomConversationMessage(conversationId) {
    if (typeof conversationId !== 'string' || !conversationId.trim() ||
        !this.isRunning || this.isStopping ||
        typeof this.storage.listPendingRoomConversationAttention !== 'function') return 0;
    let queuedCount = 0;
    for (const resident of this.#listAllResidents()) {
      if (!resident?.id || (resident.status && resident.status !== 'active') ||
          this.storage.getResidentAutonomySettings?.(resident.id)?.enabled !== true) continue;
      const lifecycle = this.workStack.list(resident.id);
      const timedRestActive = Boolean(lifecycle.rest_until) &&
        Number.isFinite(Date.parse(lifecycle.rest_until)) &&
        Date.parse(lifecycle.rest_until) > this.now().getTime();
      if (isResidentPaused(lifecycle) || timedRestActive ||
          lifecycle.rest_kind === 'resident_choice' || lifecycle.reason === 'resident_rest' ||
          ['provider_outcome_uncertain', 'capability_outcome_uncertain'].includes(lifecycle.reason)) continue;
      const candidates = this.storage.listPendingRoomConversationAttention(resident.id, { limit: 100 });
      for (const candidate of candidates) {
        if (candidate?.conversation_id !== conversationId) continue;
        if (await this.#queueRoomConversationAttentionCandidate(resident.id, candidate)) queuedCount += 1;
      }
    }
    return queuedCount;
  }

  async #reconcilePendingRoomConversationAttention() {
    if (typeof this.storage.listPendingRoomConversationAttention !== 'function') return 0;
    const residents = this.#listAllResidents();
    let queuedCount = 0;
    for (const resident of residents) {
      if (!resident?.id || (resident.status && resident.status !== 'active')) continue;
      let lifecycle = this.workStack.list(resident.id);
      const capabilityGranted = this.storage.isResidentCapabilityEnabled?.(
        resident.id, 'house_room_conversations',
      ) === true;
      // Keep queued attention pending when the owner revokes the capability;
      // a later re-grant can resume it without requiring another message.
      // Re-arm future review timers from durable work items after a House
      // restart, and recover an overdue review on the next scheduler sweep.
      if (capabilityGranted) {
        for (const item of lifecycle.items.filter(candidate =>
          candidate.type === 'room_conversation_attention' && candidate.status === 'pending')) {
          const candidate = this.storage.getRoomConversationAttentionCandidate?.(
            resident.id, item.payload?.candidate_id, item.payload?.generation,
          );
          if (!candidate) {
            await this.workStack.settlePending(resident.id, item.id, 'superseded', {
              reason: 'room_conversation_attention_no_longer_valid',
            });
            continue;
          }
          const availableAtMs = Date.parse(item.available_at || '');
          if (Number.isFinite(availableAtMs) && availableAtMs > this.now().getTime()) {
            this.#scheduleRoomConversationAttentionReview(resident.id, item.available_at);
            continue;
          }
          const nowMs = this.now().getTime();
          const restUntil = Date.parse(lifecycle.rest_until || '');
          const timedRestActive = Number.isFinite(restUntil) && restUntil > nowMs;
          const protectedRest = timedRestActive ||
            lifecycle.rest_kind === 'resident_choice' || lifecycle.reason === 'resident_rest';
          if (lifecycle.mode === 'asleep' && !isResidentPaused(lifecycle) &&
              !protectedRest &&
              !['provider_outcome_uncertain', 'capability_outcome_uncertain'].includes(lifecycle.reason)) {
            await this.workStack.setMode(resident.id, 'awake', 'room_conversation_attention_review');
            lifecycle = this.workStack.list(resident.id);
          }
        }
      }

      // Soft attention is durable work, not a wake signal. Queue it while
      // the resident is already doing other autonomy work, but preserve explicit
      // owner/system pauses and resident/session rest. A short review window
      // batches follow-up messages before the next ordinary admission.
      const settings = this.storage.getResidentAutonomySettings?.(resident.id);
      const timedRestActive = Boolean(lifecycle.rest_until) &&
        Number.isFinite(Date.parse(lifecycle.rest_until)) &&
        Date.parse(lifecycle.rest_until) > this.now().getTime();
      if (isResidentPaused(lifecycle) || timedRestActive ||
          lifecycle.rest_kind === 'resident_choice' || lifecycle.reason === 'resident_rest' ||
          ['provider_outcome_uncertain', 'capability_outcome_uncertain'].includes(lifecycle.reason) ||
          settings?.enabled !== true || !capabilityGranted) continue;

      const candidates = this.storage.listPendingRoomConversationAttention(resident.id, { limit: 100 });
      for (const candidate of candidates) {
        if (await this.#queueRoomConversationAttentionCandidate(resident.id, candidate)) queuedCount += 1;
      }
    }
    return queuedCount;
  }

  #currentStewardRole(roleId, residentId) {
    const role = typeof roleId === 'string' && typeof this.storage.getRole === 'function'
      ? this.storage.getRole(roleId)
      : null;
    const resident = typeof this.storage.getResident === 'function'
      ? this.storage.getResident(residentId) : null;
    if (!role || role.status !== 'active' || !STEWARD_ROLE_SLUGS.has(role.slug) ||
        role.current_assignment?.resident_id !== residentId ||
        resident?.status !== 'active' ||
        this.storage.isResidentCapabilityEnabled?.(residentId, 'house_steward') !== true) {
      return null;
    }
    return role;
  }

  #listCurrentStewardRoles() {
    if (typeof this.storage.listRoles !== 'function') return [];
    let roles;
    try { roles = this.storage.listRoles({ includeRetired: false }); }
    catch { return []; }
    if (!Array.isArray(roles)) return [];
    return roles.filter(role => {
      const residentId = role?.current_assignment?.resident_id;
      return role?.status === 'active' && STEWARD_ROLE_SLUGS.has(role.slug) &&
        typeof residentId === 'string' && this.#currentStewardRole(role.id, residentId);
    }).map(role => ({
      role,
      residentId: role.current_assignment.resident_id,
    }));
  }

  async #queueStewardIssueReviewForRole(role, residentId, event, trigger = null) {
    if (!this.#currentStewardRole(role?.id, residentId)) return null;
    const issue = event?.data?.issue;
    const cursor = event?.stream_cursor;
    const eventId = event?.event_id;
    const category = trigger || stewardIssueTrigger(event);
    if (!issue || typeof issue.issue_id !== 'string' || !issue.issue_id ||
        !Number.isSafeInteger(cursor) || cursor < 1 ||
        typeof eventId !== 'string' || !eventId || !category) return null;
    const firstSeen = typeof issue.first_seen_at === 'string' && issue.first_seen_at
      ? issue.first_seen_at : String(cursor);
    const identity = [role.id, issue.issue_id, firstSeen, category, eventId].join('\0');
    const digest = createHash('sha256').update(identity).digest('hex').slice(0, 32);
    const roleQueueKey = createHash('sha256').update(role.id).digest('hex').slice(0, 32);
    // The canonical event identity makes duplicate delivery idempotent, while
    // a bounded role key lets distinct current incidents coalesce together.
    const workItemId = 'steward-issue-review:' + digest;
    const enqueued = await this.workStack.enqueue(residentId, {
      id: workItemId,
      type: 'steward_issue_review',
      source_id: 'steward-issue-review:' + roleQueueKey,
      payload: {
        role_id: role.id,
        trigger: category,
        episode_key: digest,
        through_cursor: cursor,
        through_event_id: eventId,
        issue_refs: [{
          issue_id: issue.issue_id,
          issue_revision: Number(issue.revision) || 0,
          first_seen_at: firstSeen,
          event_id: eventId,
          event_cursor: cursor,
          trigger: category,
        }],
      },
    });
    if (!enqueued.duplicate && enqueued.item?.status === 'pending') {
      this.#scheduleAdmissionTick(residentId);
    }
    return enqueued;
  }

  async #queueStewardIssueReviewEvent(event) {
    if (!STEWARD_ISSUE_EVENT_TYPES.has(event?.type) ||
        event?.scope !== 'owner' ||
        event?.source?.kind !== 'house' ||
        event?.source?.component !== 'issue_manager') return 0;
    const trigger = stewardIssueTrigger(event);
    if (!trigger) return 0;
    const targets = this.#listCurrentStewardRoles();
    let queued = 0;
    for (const { role, residentId } of targets) {
      const result = await this.#queueStewardIssueReviewForRole(role, residentId, event, trigger);
      if (result?.item) queued += 1;
    }
    return queued;
  }

  async #queueStewardIssueDecisionFollowUps(residentId, roleId, issueRefs) {
    const role = this.#currentStewardRole(roleId, residentId);
    if (!role || !Array.isArray(issueRefs) || !issueRefs.length) return 0;
    const snapshot = this.api.issueManager?.getSnapshot?.();
    if (!snapshot || snapshot.journal_available !== true || snapshot.history_complete !== true) return 0;
    const checkpoint = this.storage.getRoleReviewCheckpoint?.(roleId);
    if (!checkpoint) return 0;
    let queued = 0;
    for (const ref of issueRefs.slice(0, 50)) {
      const issue = (Array.isArray(snapshot.issues) ? snapshot.issues : [])
        .find(candidate => candidate?.issue_id === ref?.issue_id);
      if (!issue || !Number.isSafeInteger(Number(issue.revision)) || Number(issue.revision) < 1) continue;
      const latest = this.storage.getLatestHouseIssueTransition?.(issue.issue_id);
      if (!latest || latest.cursor > checkpoint.reviewed_through_cursor ||
          Number(latest.issue_revision) !== Number(issue.revision)) continue;
      const decisions = this.storage.listRoleStewardDecisions?.(roleId, {
        limit: 100, offset: 0, issueId: issue.issue_id,
      });
      if (!Array.isArray(decisions) || decisions.some(decision =>
        Number(decision.issue_revision) === Number(issue.revision)
      )) continue;
      const decisionKey = createHash('sha256')
        .update([roleId, issue.issue_id, Number(issue.revision)].join('\0'))
        .digest('hex').slice(0, 40);
      const id = 'steward-issue-decision:' + decisionKey;
      const result = await this.workStack.enqueue(residentId, {
        id,
        type: 'steward_issue_decision',
        source_id: id,
        payload: {
          role_id: roleId,
          issue_id: issue.issue_id,
          issue_revision: Number(issue.revision),
        },
      });
      if (!result.duplicate && result.item?.status === 'pending') {
        queued += 1;
        this.#scheduleAdmissionTick(residentId);
      }
    }
    return queued;
  }

  async #reconcilePendingResidentDelegations() {
    if (typeof this.delegationService?.listDispatchCandidates !== 'function' ||
        typeof this.workStack?.enqueue !== 'function') return 0;
    const candidates = this.delegationService.listDispatchCandidates({ limit: 500 });
    let reconciled = 0;
    for (const candidate of candidates) {
      const residentId = candidate.target_resident_id;
      const target = this.storage.getResident?.(residentId);
      if (!target || target.status !== 'active' ||
          this.storage.isResidentCapabilityEnabled?.(residentId, 'house_resident_collaboration') !== true) {
        continue;
      }
      const phase = candidate.phase;
      const id = `resident-delegation:${candidate.id}:${phase}:v${candidate.version}`;
      try {
        // Re-enqueueing the same durable ID is idempotent. This closes the
        // process-crash window between committing a delegation transition and
        // creating its work-stack item; ordinary event-driven enqueue remains
        // the fast path.
        await this.workStack.enqueue(residentId, {
          id,
          type: 'resident_delegation',
          source_id: id,
          payload: {
            delegation_id: candidate.id,
            phase,
            version: candidate.version,
          },
        });
        reconciled += 1;
      } catch (error) {
        houseDebug.log('collaboration', 'delegation_work_reconciliation_failed', {
          resident_id: residentId,
          delegation_id: candidate.id,
          phase,
          error: error?.message || String(error),
        });
      }
    }
    return reconciled;
  }

  async #reconcilePendingStewardRetrospectives() {
    if (typeof this.storage.listRoleStewardRetrospectiveCandidates !== 'function' ||
        typeof this.workStack?.enqueue !== 'function') return 0;
    let queued = 0;
    for (const { role, residentId } of this.#listCurrentStewardRoles()) {
      let candidates = [];
      try {
        candidates = this.storage.listRoleStewardRetrospectiveCandidates(role.id, { limit: 100 }) || [];
      } catch (error) {
        houseDebug.log('steward', 'retrospective_candidates_unavailable', {
          role_id: role.id,
          error: error?.message || String(error),
        });
        continue;
      }
      for (const candidate of candidates) {
        if (candidate.role_id !== role.id ||
            typeof candidate.decision_id !== 'string' ||
            typeof candidate.verification_id !== 'string' ||
            !['verified', 'failed', 'inconclusive'].includes(candidate.outcome)) continue;
        const id = `steward-retrospective:${role.id}:${candidate.verification_id}`;
        try {
          const enqueued = await this.workStack.enqueue(residentId, {
            id,
            type: 'steward_retrospective',
            source_id: id,
            payload: {
              role_id: role.id,
              decision_id: candidate.decision_id,
              verification_id: candidate.verification_id,
            },
          });
          if (!enqueued.duplicate && enqueued.item?.status === 'pending') {
            queued += 1;
            this.#scheduleAdmissionTick(residentId);
          }
        } catch (error) {
          houseDebug.log('steward', 'retrospective_work_enqueue_failed', {
            role_id: role.id,
            decision_id: candidate.decision_id,
            verification_id: candidate.verification_id,
            error: error?.message || String(error),
          });
        }
      }
    }
    return queued;
  }

  async #reconcilePendingStewardIssueReviews() {
    const snapshot = this.api.issueManager?.getSnapshot?.();
    if (!snapshot || snapshot.journal_available !== true || snapshot.history_complete !== true ||
        typeof this.storage.getRoleReviewCheckpoint !== 'function' ||
        typeof this.storage.getHouseRuntimeEventBounds !== 'function' ||
        (typeof this.storage.listHouseIssueRuntimeEventsAfter !== 'function' &&
          typeof this.storage.listHouseRuntimeEventsAfter !== 'function')) return 0;
    const hasIndexedIssueLookup =
      typeof this.storage.listHouseIssueRuntimeEventsAfter === 'function';

    let queued = 0;
    for (const { role, residentId } of this.#listCurrentStewardRoles()) {
      const checkpoint = this.storage.getRoleReviewCheckpoint(role.id);
      if (!checkpoint) continue;
      const bounds = this.storage.getHouseRuntimeEventBounds();
      const scanThroughCursor = Math.max(
        checkpoint.reviewed_through_cursor,
        Number.isSafeInteger(checkpoint.scan_through_cursor)
          ? checkpoint.scan_through_cursor
          : checkpoint.reviewed_through_cursor,
      );
      const historyGap = scanThroughCursor > bounds.latest_cursor ||
        (bounds.oldest_cursor !== null &&
          scanThroughCursor < bounds.oldest_cursor - 1);
      if (historyGap) {
        houseDebug.log('steward', 'issue_review_catchup_history_gap', {
          role_id: role.id,
          reviewed_through_cursor: checkpoint.reviewed_through_cursor,
          scan_through_cursor: scanThroughCursor,
          oldest_cursor: bounds.oldest_cursor,
          latest_cursor: bounds.latest_cursor,
        });
        continue;
      }

      // The in-memory issue projection intentionally retains only a bounded
      // number of resolved incidents. Catch-up uses the canonical event
      // journal, but queries only its indexed issue-event subset.
      // A separate system scan cursor remembers journal ranges that contain
      // no issue transitions. It never advances over an issue event; that
      // range remains anchored until the Steward's reviewed checkpoint moves.
      let latestIssueEvent = null;
      if (hasIndexedIssueLookup) {
        const events = this.storage.listHouseIssueRuntimeEventsAfter(scanThroughCursor, 5000);
        if (Array.isArray(events)) {
          latestIssueEvent = events.filter(event =>
            STEWARD_ISSUE_EVENT_TYPES.has(event?.type) &&
            event?.scope === 'owner' &&
            event?.source?.kind === 'house' &&
            event?.source?.component === 'issue_manager' &&
            typeof event.event_id === 'string' &&
            Number.isSafeInteger(event.stream_cursor) &&
            event.stream_cursor > scanThroughCursor
          ).at(-1) || null;
          if (events.length === 0 && bounds.latest_cursor > scanThroughCursor &&
              typeof this.storage.advanceRoleReviewScanCursor === 'function') {
            try {
              this.storage.advanceRoleReviewScanCursor(role.id, bounds.latest_cursor);
            } catch (error) {
              houseDebug.log('steward', 'issue_review_scan_cursor_advance_failed', {
                role_id: role.id,
                scan_through_cursor: bounds.latest_cursor,
                error: error?.message || String(error),
              });
            }
          }
        }
      } else {
        // Compatibility path for storage adapters that predate the indexed
        // issue lookup. Production DatabaseStorage uses the indexed path above.
        let cursor = scanThroughCursor;
        for (let pageNumber = 0; pageNumber < 100; pageNumber += 1) {
          const events = this.storage.listHouseRuntimeEventsAfter(cursor, 5000);
          if (!Array.isArray(events) || events.length === 0) break;
          latestIssueEvent = events.filter(event =>
            STEWARD_ISSUE_EVENT_TYPES.has(event?.type) &&
            event?.scope === 'owner' &&
            event?.source?.kind === 'house' &&
            event?.source?.component === 'issue_manager' &&
            typeof event.event_id === 'string' &&
            Number.isSafeInteger(event.stream_cursor) &&
            event.stream_cursor > cursor
          ).at(-1) || null;
          if (latestIssueEvent) break;
          const nextCursor = Number(events.at(-1)?.stream_cursor);
          if (!Number.isSafeInteger(nextCursor) || nextCursor <= cursor) break;
          cursor = nextCursor;
          if (cursor >= bounds.latest_cursor || events.length < 5000) break;
        }
        if (!latestIssueEvent && cursor > scanThroughCursor &&
            typeof this.storage.advanceRoleReviewScanCursor === 'function') {
          try {
            this.storage.advanceRoleReviewScanCursor(role.id, cursor);
          } catch (error) {
            houseDebug.log('steward', 'issue_review_scan_cursor_advance_failed', {
              role_id: role.id,
              scan_through_cursor: cursor,
              error: error?.message || String(error),
            });
          }
        }
      }
      // Catch up on every canonical issue transition, including ordinary
      // evidence refreshes that do not cross an escalation threshold. A role
      // checkpoint is an event-journal cursor, so skipping those events could
      // leave the Steward permanently behind after a long absence.
      if (latestIssueEvent) {
        const result = await this.#queueStewardIssueReviewForRole(
          role, residentId, latestIssueEvent, 'catchup',
        );
        if (result?.item) queued += 1;
      }

      // Reconcile decision delivery independently from review delivery. This
      // closes the crash window after a durable checkpoint advance but before
      // the corresponding decision work item was enqueued.
      const decisionCount = await this.#queueStewardIssueDecisionFollowUps(
        residentId, role.id, Array.isArray(snapshot.issues) ? snapshot.issues : [],
      );
      queued += decisionCount;
    }
    return queued;
  }

  start() {
    if (this.isRunning) return;
    this.isStopping = false;
    this.isRunning = true;
    if (this.socialEventUnsubscribe) this.socialEventUnsubscribe();
    if (typeof this.eventBus?.subscribe === 'function') {
      this.socialEventUnsubscribe = this.eventBus.subscribe(event => {
        if (event?.type === 'room.conversation_invitation.created') {
          return this.#queueRoomConversationInvitation(event).catch(error => {
            houseDebug.log('room_conversations', 'resident_invitation_event_admission_failed', {
              resident_id: event.resident_id,
              invitation_id: event.data?.invitation_id,
              error: error.message,
            });
          });
        }
        if (event?.type === 'room.membership_invitation.created') {
          return this.#queueRoomMembershipInvitation(event).catch(error => {
            houseDebug.log('room_conversations', 'resident_room_membership_invitation_event_admission_failed', {
              resident_id: event.resident_id,
              invitation_id: event.data?.invitation_id,
              error: error.message,
            });
          });
        }
        if (STEWARD_ISSUE_EVENT_TYPES.has(event?.type)) {
          return this.#queueStewardIssueReviewEvent(event).catch(error => {
            houseDebug.log('steward', 'issue_review_admission_failed', {
              event_id: event.event_id,
              error: error.message,
            });
          });
        }
        if (!['social.contact_request.created', 'social.message_request.created'].includes(event?.type)) return;
        return this.#queueSocialRequest(event).catch(error => {
          houseDebug.log('social', 'resident_request_event_admission_failed', {
            request_kind: event.type === 'social.contact_request.created' ? 'contact' : 'message',
            error: error.message,
          });
        });
      });
    }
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
      const reconciliations = [
        this.#reconcilePendingSocialRequests().catch(error => {
          houseDebug.log('social', 'resident_request_startup_reconciliation_failed', { error: error.message });
        }),
        this.#reconcilePendingRoomConversationInvitations().catch(error => {
          houseDebug.log('room_conversations', 'resident_invitation_startup_reconciliation_failed', { error: error.message });
        }),
        this.#reconcilePendingRoomMembershipInvitations().catch(error => {
          houseDebug.log('room_conversations', 'resident_room_membership_invitation_startup_reconciliation_failed', { error: error.message });
        }),
        this.#reconcilePendingRoomConversationAttention().catch(error => {
          houseDebug.log('room_conversations', 'resident_attention_startup_reconciliation_failed', { error: error.message });
        }),
        this.#reconcilePendingStewardIssueReviews().catch(error => {
          houseDebug.log('steward', 'issue_review_startup_reconciliation_failed', { error: error.message });
        }),
        this.#reconcilePendingStewardRetrospectives().catch(error => {
          houseDebug.log('steward', 'retrospective_startup_reconciliation_failed', { error: error.message });
        }),
      ];
      void Promise.all(reconciliations).finally(() => {
        if (!this.isRunning || this.isStopping) return;
        void this.tick().catch(error => {
          console.error(`[Autonomy scheduler] Initial tick failed: ${error.message}`);
        });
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
    if (this.socialEventUnsubscribe) {
      this.socialEventUnsubscribe();
      this.socialEventUnsubscribe = null;
    }
    if (this.timer) {
      this.clearIntervalFn(this.timer);
      this.timer = null;
    }
    for (const timer of this.roomAttentionTimers.values()) this.clearTimeoutFn(timer);
    this.roomAttentionTimers.clear();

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

    // Scheduled Dreaming runs independently of the fleet scan. Drain those
    // tracked operations too; their provider cancellation still follows the
    // broker's backend-idle confirmation contract.
    const pendingDreaming = [...this.dreamingRuns.values()];
    if (pendingDreaming.length > 0) {
      let dreamingTimeout;
      try {
        await Promise.race([
          Promise.allSettled(pendingDreaming),
          new Promise((_, reject) => {
            dreamingTimeout = setTimeout(
              () => reject(new Error(
                `Scheduled Dreaming did not drain within ${this.stopTimeoutMs}ms after shutdown cancellation`,
              )),
              this.stopTimeoutMs,
            );
          }),
        ]);
      } finally {
        clearTimeout(dreamingTimeout);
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
    const residents = this.#listAllResidents();
    this.pendingWakeResidents.clear();
    await this.#reconcilePendingRoomConversationAttention().catch(error => {
      houseDebug.log('room_conversations', 'resident_attention_tick_reconciliation_failed', { error: error.message });
    });
    await this.#reconcilePendingRoomMembershipInvitations().catch(error => {
      houseDebug.log('room_conversations', 'resident_room_membership_invitation_tick_reconciliation_failed', {
        error: error?.message || String(error),
      });
    });
    await this.#reconcilePendingStewardIssueReviews().catch(error => {
      houseDebug.log('steward', 'issue_review_tick_reconciliation_failed', { error: error.message });
    });
    await this.#reconcilePendingStewardRetrospectives().catch(error => {
      houseDebug.log('steward', 'retrospective_tick_reconciliation_failed', { error: error.message });
    });
    if (typeof this.delegationService?.listDispatchCandidates === 'function') {
      await this.#reconcilePendingResidentDelegations().catch(error => {
        houseDebug.log('collaboration', 'delegation_tick_reconciliation_failed', {
          error: error?.message || String(error),
        });
      });
    }
    const now = this.now();
    const nowMs = now.getTime();
    const lastAdmissionStartIndex = residents.findIndex(
      resident => resident?.id === this.lastAdmissionStartResidentId,
    );
    const roundRobinResidents = lastAdmissionStartIndex >= 0
      ? [...residents.slice(lastAdmissionStartIndex + 1), ...residents.slice(0, lastAdmissionStartIndex + 1)]
      : residents;
    // Advance from this sweep's starting resident, not its last processed
    // resident. Because a sweep can visit the entire fleet, advancing from the
    // last processed row would reset the next sweep to the same first row.
    this.lastAdmissionStartResidentId = roundRobinResidents[0]?.id ||
      this.lastAdmissionStartResidentId;
    // Work priority applies across residents as well as within each resident's
    // queue. Preserve rotating round-robin order for equal priorities so urgent
    // work is admitted first without sacrificing fairness among peers.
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
      if (this.activeResidents.has(resident.id) || this.dreamingRuns.has(resident.id)) continue;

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
      const queuedOwnerRecoveryId = typeof settings?.lifecycle?.owner_approved_work_item_id === 'string'
        ? settings.lifecycle.owner_approved_work_item_id : null;
      if (!autonomyEnabled && !hasRunnableWorkRun && !queuedOwnerRecoveryId) {
        this.deferredResidents.delete(resident.id);
        await this.#releaseResidentModel(resident.id);
        continue;
      }
      // Reconcile the small gap between lifecycle JSON writes and checkpoint
      // writes. This is idempotent and never re-executes the underlying work.
      if (typeof this.workStack.reconcileCheckpoints === 'function') {
        await this.workStack.reconcileCheckpoints(resident.id);
      }
      reconcileOrphanedAutoResumeCheckpoints(
        this.storage, resident.id, this.workStack.list(resident.id),
      );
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
      // Owner pauses and House safety holds are separate durable admission gates.
      // Only a one-shot owner-approved continuation may pass a manual owner pause;
      // it never bypasses a House safety hold.
      const ownerApprovedRecoveryId = lifecycle.owner_paused === true && lifecycle.system_paused !== true &&
        typeof lifecycle.owner_approved_work_item_id === 'string'
        ? lifecycle.owner_approved_work_item_id : null;
      if (isResidentPaused(lifecycle) && !ownerApprovedRecoveryId) {
        await this.#releaseResidentModel(resident.id);
        continue;
      }
      // A bounded session rest is durable. Ordinary work stays queued until
      // the rest timer expires, but the resident may receive a due Dreaming
      // pass while asleep. An explicitly approved work run may interrupt rest
      // according to its work-stack admission policy.
      let sessionRestActive = false;
      if (lifecycle.mode === 'asleep' && lifecycle.rest_until) {
        const restUntil = Date.parse(lifecycle.rest_until);
        if (Number.isFinite(restUntil) && restUntil > nowMs &&
            !hasRunnableWorkRun && !ownerApprovedRecoveryId) {
          sessionRestActive = true;
        } else if (!Number.isFinite(restUntil) || restUntil <= nowMs) {
          await this.workStack.setMode(resident.id, 'awake', 'session_rest_complete');
          lifecycle = this.workStack.list(resident.id);
        }
        // An explicitly owner-approved recovery continuation may interrupt a
        // timed session rest at its safe boundary. The resident-choice rest
        // guard below remains authoritative and is never bypassed.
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
      const isRecoverable = item => this.#isRecoverableWorkItem(item, nowMs);
      const isRunnableWorkItem = item => this.#isRunnableWorkItem(resident.id, item, {
        autonomyEnabled, ownerApprovedRecoveryId,
      });
      let pendingWork = lifecycle.items
        .filter(isRecoverable)
        .filter(isRunnableWorkItem)
        .filter(item => !ownerApprovedRecoveryId || item.id === ownerApprovedRecoveryId)
        .sort((a, b) => b.priority - a.priority || Date.parse(a.created_at) - Date.parse(b.created_at));
      // Session-resting residents do not receive routine autonomy turns;
      // they may receive a due dreaming pass that creates a new desire. The
      // explicit resident-choice rest guard above blocks all background
      // inference, including dreaming. DreamingCoordinator enforces its own
      // interval/threshold for ordinary session rest.
      const hasBlockedDoctorWorkBeforeDreaming = lifecycle.items.some(item =>
        ['doctor_page', 'doctor_action'].includes(item.type) &&
        isRecoverable(item) && !isRunnableWorkItem(item));
      if (pendingWork.length === 0 && hasBlockedDoctorWorkBeforeDreaming) {
        // Do not run dreaming or synthesize other work while an appointed
        // Doctor's page is waiting for its capability/admission gate.
        await this.#releaseResidentModel(resident.id);
        continue;
      }
      const dreamingEligible = autonomyEnabled && lifecycle.mode === 'asleep' &&
        pendingWork.length === 0 && Boolean(this.dreamingCoordinator);
      // Scheduled Dreaming is a House turn now, so it must respect the same
      // attention and resident-FIFO gates as ordinary autonomous work. This
      // block runs before the normal work admission checks below.
      const dreamingDeferredByHuman = dreamingEligible &&
        this.humanInteractionRegistry?.hasActiveForResident?.(resident.id) === true;
      const dreamingTurnStats = dreamingEligible
        ? this.turnCoordinator?.getResidentStats?.(resident.id) : null;
      const dreamingDeferredByTurn = dreamingEligible && dreamingTurnStats &&
        (dreamingTurnStats.active > 0 || dreamingTurnStats.queued > 0);
      const dreamingDeferredByGovernor = dreamingEligible && this.#shouldDeferScheduledDreaming();
      const dreamingDeferred = dreamingDeferredByHuman ||
        dreamingDeferredByTurn || dreamingDeferredByGovernor;
      if (dreamingDeferredByHuman || dreamingDeferredByTurn) {
        this.deferredResidents.add(resident.id);
        const latestSettings = this.storage.getResidentAutonomySettings(resident.id) || settings;
        const lastStatus = dreamingDeferredByHuman
          ? 'deferred_human_interaction' : 'deferred_busy';
        if (latestSettings.last_status !== lastStatus) {
          this.storage.updateResidentAutonomySettings(resident.id, {
            ...latestSettings,
            last_status: lastStatus,
            last_error: null,
          });
        }
        if (dreamingDeferredByTurn) this.#watchResidentIdle(resident.id);
      }
      if (dreamingEligible && !dreamingDeferred) {
        // Scheduled Dreaming is an independent resident operation. Track it so
        // later residents can be evaluated during a long reflection stage.
        this.#startScheduledDreaming(resident.id);
        continue;
      }
      if (dreamingDeferredByGovernor && !dreamingDeferredByHuman && !dreamingDeferredByTurn) {
        this.#recordResourceDeferral(resident.id, 'scheduled_dreaming');
      }
      // Timed rest blocks all ordinary queued work. A due Dreaming pass above
      // is the only permitted background inference during this cooldown.
      if (sessionRestActive) {
        await this.#releaseResidentModel(resident.id);
        continue;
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
          if (pendingOwner.payload?.interrupted_work_item_id) {
            await this.workStack.enqueue(resident.id, {
              id: `continuation:owner-turn:${ownerTurn.id}`,
              type: 'continuation',
              source_id: `owner-turn:${ownerTurn.id}`,
              payload: {
                reason: 'owner_turn_completed',
                title: 'Continue interrupted work after owner interaction',
                next_action: 'Reassess the exact work item interrupted by the owner interaction. Continue only if it remains relevant; do not repeat completed steps.',
                conversation_id: pendingOwner.payload.conversation_id || ownerTurn.conversation_id,
                turn_id: ownerTurn.id,
                message_id: pendingOwner.payload.message_id || null,
                assistant_message_id: ownerTurn.assistant_message_id || null,
                owner_message: pendingOwner.payload.content || null,
                assistant_response: ownerTurn.assistant_message_id
                  ? (this.storage.getConversationMessage?.(ownerTurn.assistant_message_id)?.content || null)
                  : null,
                has_images: pendingOwner.payload.has_images === true,
                interrupted_work_item_id: pendingOwner.payload.interrupted_work_item_id || null,
                interrupted_work_attempt_key: pendingOwner.payload.interrupted_work_attempt_key || null,
              },
            });
          }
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
          .filter(item => !ownerApprovedRecoveryId || item.id === ownerApprovedRecoveryId)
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
      const hardTurnTimeoutMs = Number.isSafeInteger(settings.hard_timeout_ms)
        ? settings.hard_timeout_ms
        : Number.isSafeInteger(settings.timeout_ms) ? settings.timeout_ms : 1800000;
      const hasActiveWorkRun = lifecycle.items.some(item => {
        if (!isWorkRunWorkItem(item) || !['pending', 'claimed'].includes(item.status)) return false;
        const run = this.storage.getWorkRun?.(workRunIdFor(item));
        return run && ['queued', 'running'].includes(run.status);
      });
      const sessionLimitReason = hasActiveWorkRun ? null : lifecycle.session_slices >= this.maxSessionSlices
        ? 'session_slice_limit'
        : Number.isFinite(sessionStartedAt) && sessionDuration >= this.maxSessionDurationMs - 1000
          ? 'session_duration_limit'
          : Number.isFinite(sessionStartedAt) && remainingSessionMs < hardTurnTimeoutMs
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
          (autonomyEnabled || isWorkRunWorkItem(item) || item.id === ownerApprovedRecoveryId))
        .map(item => Date.parse(item.available_at))
        .filter(timestamp => Number.isFinite(timestamp) && timestamp > nowMs)
        .sort((a, b) => a - b)[0] ?? null;
      if (futureWorkAt !== null) {
        const configuredWake = Date.parse(settings.next_wake_at || '');
        if (!Number.isFinite(configuredWake) || configuredWake <= nowMs || futureWorkAt < configuredWake) {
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
      const hasBlockedDoctorWork = lifecycle.items.some(item =>
        ['doctor_page', 'doctor_action'].includes(item.type) &&
        isRecoverable(item) && !isRunnableWorkItem(item));
      if (pendingWork.length === 0 && hasBlockedDoctorWork) {
        // A revoked Doctor appointment is a durable admission hold. Do not
        // replace its gated page with a generic awake/scheduled work item.
        this.deferredResidents.delete(resident.id);
        await this.#releaseResidentModel(resident.id);
        continue;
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
          .filter(item => !ownerApprovedRecoveryId || item.id === ownerApprovedRecoveryId)
          .sort((a, b) => b.priority - a.priority || Date.parse(a.created_at) - Date.parse(b.created_at));
        hasPendingWork = pendingWork.length > 0;
      }
      const dueAt = Date.parse(settings.next_wake_at || '');
      const scheduledDue = autonomyEnabled && lifecycle.mode !== 'asleep' && Number.isFinite(dueAt) && dueAt <= nowMs;
      if (!hasPendingWork && !scheduledDue) {
        // A resident may have been marked deferred while an owner turn was
        // occupying its FIFO lane. The idle watcher schedules a fresh tick,
        // but there may be no work due by the time that tick runs. Clear the
        // transient marker once neither the turn lane nor a human lease is busy.
        const currentTurnStats = this.turnCoordinator?.getResidentStats?.(resident.id);
        const turnLaneBusy = (currentTurnStats?.active || 0) > 0 ||
          (currentTurnStats?.queued || 0) > 0;
        const humanInteractionActive =
          this.humanInteractionRegistry?.hasActiveForResident?.(resident.id) === true;
        if (!turnLaneBusy && !humanInteractionActive) {
          this.deferredResidents.delete(resident.id);
        }
        continue;
      }

      // A visible human conversation holds the resident's attention even
      // between individual messages. The expiring lease aggregates tabs and
      // devices; scheduled work remains durably queued until the last lease ends.
      if (this.humanInteractionRegistry?.hasActiveForResident?.(resident.id)) {
        this.deferredResidents.add(resident.id);
        if (settings.last_status !== 'deferred_human_interaction') {
          this.storage.updateResidentAutonomySettings(resident.id, {
            ...settings, last_status: 'deferred_human_interaction', last_error: null,
          });
        }
        continue;
      }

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

      // Make the resource decision before claiming or creating a work item.
      // Deferral leaves durable queue entries untouched for a later healthy tick.
      let selectedItem = pendingWork.find(item => !this.#shouldDeferWorkItem(item)) || null;
      if (hasPendingWork && !selectedItem) {
        this.#recordResourceDeferral(resident.id, pendingWork[0]?.type || 'background_work');
        continue;
      }
      if (!hasPendingWork && this.#shouldDeferWorkItem({ type: 'self_directed' })) {
        this.#recordResourceDeferral(resident.id, 'self_directed');
        continue;
      }

      if (!hasPendingWork) {
        const scheduledWorkItemId = `scheduled-self-directed:${resident.id}:${settings.next_wake_at}`;
        await this.workStack.enqueue(resident.id, {
          id: scheduledWorkItemId,
          type: 'self_directed',
          source_id: `scheduled-wake:${settings.next_wake_at}`,
          payload: { reason: 'scheduled_wake' },
        });
        const refreshedLifecycle = this.workStack.list(resident.id);
        selectedItem = refreshedLifecycle.items.find(item =>
          item.id === scheduledWorkItemId && isRecoverable(item) && isRunnableWorkItem(item)) || null;
        if (!selectedItem) continue;
      }
      // Explicit long-running work is processed one bounded slice at a time.
      // When ordinary autonomy is disabled, claim only the selected work-run
      // item; never consume unrelated resident work from that queue.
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
      const defaultSliceTimeoutMs = Number.isSafeInteger(settings.hard_timeout_ms)
        ? settings.hard_timeout_ms
        : Number.isSafeInteger(settings.timeout_ms) ? settings.timeout_ms : 1800000;
      const defaultSoftTimeoutMs = Number.isSafeInteger(settings.timeout_ms) ? settings.timeout_ms : 1800000;
      const defaultExtendedTimeoutMs = Number.isSafeInteger(settings.extended_timeout_ms)
        ? settings.extended_timeout_ms : null;
      const defaultSliceTimeoutSource = Number.isSafeInteger(settings.hard_timeout_ms) ||
        Number.isSafeInteger(settings.timeout_ms)
        ? 'resident_autonomy_setting' : 'house_default_timeout';
      // Long slices renew a short lease in the background. A crash therefore
      // becomes recoverable promptly instead of leaving a many-hour stale claim.
      const workLeaseMs = this.workItemLeaseMs;
      const workItem = await this.workStack.claimNext(resident.id, {
        leaseMs: workLeaseMs,
        workItemId: selectedItem.id,
        ...(ownerApprovedRecoveryId && selectedItem?.id === ownerApprovedRecoveryId
          ? { ownerApprovedWorkItemId: ownerApprovedRecoveryId } : {}),
      });
      if (!workItem) continue;
      const claimedLifecycle = this.workStack.list(resident.id);
      const intentionBefore = workItem.type === 'intention'
        ? claimedLifecycle.intentions.find(item => item.id === workItem.payload?.intention_id) || null
        : null;
      if (workItem.type === 'resident_delegation') {
        const capabilityGranted = autonomyEnabled &&
          this.storage.isResidentCapabilityEnabled?.(resident.id, 'house_resident_collaboration') === true;
        if (!capabilityGranted) {
          await this.workStack.settle(resident.id, workItem.id, workItem.lease_id, 'pending', {
            reason: 'resident_collaboration_capability_revoked_before_dispatch',
          });
          continue;
        }
        if (!this.delegationService.canWorkOn(
          resident.id, workItem.payload?.delegation_id, workItem.payload?.phase,
        )) {
          await this.workStack.settle(resident.id, workItem.id, workItem.lease_id, 'cancelled', {
            reason: 'resident_delegation_no_longer_actionable',
          });
          continue;
        }
      }
      if (['doctor_page', 'doctor_action'].includes(workItem.type) &&
          (!autonomyEnabled ||
           this.storage.isResidentCapabilityEnabled?.(resident.id, 'house_doctor') !== true)) {
        await this.workStack.settle(resident.id, workItem.id, workItem.lease_id, 'pending', {
          reason: 'doctor_capability_revoked_before_dispatch',
        });
        continue;
      }
      if (['steward_issue_review', 'steward_issue_decision', 'steward_retrospective'].includes(workItem.type) &&
          (!autonomyEnabled || !this.#currentStewardRole(workItem.payload?.role_id, resident.id))) {
        await this.workStack.settle(resident.id, workItem.id, workItem.lease_id, 'pending', {
          reason: 'steward_role_or_capability_revoked_before_dispatch',
        });
        continue;
      }
      if (workItem.type === 'steward_retrospective') {
        const candidates = this.storage.listRoleStewardRetrospectiveCandidates?.(
          workItem.payload?.role_id, { limit: 100 },
        ) || [];
        const stillCurrent = candidates.some(candidate =>
          candidate.decision_id === workItem.payload?.decision_id &&
          candidate.verification_id === workItem.payload?.verification_id
        );
        if (!stillCurrent) {
          await this.workStack.settle(resident.id, workItem.id, workItem.lease_id, 'cancelled', {
            reason: 'steward_retrospective_already_recorded_or_verification_advanced',
          });
          continue;
        }
      }
      if (workItem.type === 'steward_issue_decision') {
        const currentIssue = this.api.issueManager?.getSnapshot?.()?.issues?.find(
          issue => issue.issue_id === workItem.payload?.issue_id,
        ) || null;
        if (!currentIssue || Number(currentIssue.revision) !== Number(workItem.payload?.issue_revision)) {
          await this.workStack.settle(resident.id, workItem.id, workItem.lease_id, 'cancelled', {
            reason: 'steward_issue_revision_advanced_before_decision',
          });
          continue;
        }
      }
      if (workItem.type === 'room_conversation_invitation') {
        const roomInvitation = this.#inspectRoomConversationInvitationWorkItem(resident.id, workItem);
        const stillGranted = roomInvitation &&
          this.storage.isResidentCapabilityEnabled?.(resident.id, roomInvitation.capability) === true;
        if (!stillGranted) {
          await this.workStack.settle(resident.id, workItem.id, workItem.lease_id, 'pending', {
            reason: 'room_conversation_capability_revoked_before_dispatch',
          });
          continue;
        }
        const pendingInvitation = this.storage.getPendingRoomConversationInvitation?.(
          workItem.payload.invitation_id, resident.id,
        );
        if (!pendingInvitation ||
            pendingInvitation.conversation_id !== workItem.payload.conversation_id ||
            pendingInvitation.room_id !== workItem.payload.room_id ||
            (pendingInvitation.invited_by_kind ||
              (pendingInvitation.invited_by_user_id ? 'user' : 'resident')) !== roomInvitation.invitation.invited_by_kind ||
            (roomInvitation.invitation.invited_by_kind === 'user'
              ? pendingInvitation.invited_by_user_id
              : pendingInvitation.invited_by_resident_id) !== roomInvitation.invitation.invited_by_id) {
          await this.workStack.settlePending(resident.id, workItem.id, 'superseded', {
            reason: 'room_conversation_invitation_no_longer_pending',
          });
          continue;
        }
      }
      if (workItem.type === 'room_membership_invitation') {
        const roomInvitation = this.#inspectRoomMembershipInvitationWorkItem(resident.id, workItem);
        const stillGranted = roomInvitation &&
          this.storage.isResidentCapabilityEnabled?.(resident.id, roomInvitation.capability) === true;
        if (!stillGranted) {
          await this.workStack.settle(resident.id, workItem.id, workItem.lease_id, 'pending', {
            reason: 'room_membership_capability_revoked_before_dispatch',
          });
          continue;
        }
        const pendingInvitation = this.storage.listRoomInvitationsForActor?.('resident', resident.id)
          ?.find(invitation => invitation.id === workItem.payload.invitation_id);
        if (!pendingInvitation ||
            pendingInvitation.room_id !== workItem.payload.room_id ||
            pendingInvitation.invitee_kind !== 'resident' ||
            pendingInvitation.invitee_id !== resident.id ||
            pendingInvitation.inviter_kind !== 'user' ||
            pendingInvitation.inviter_id !== roomInvitation.invitation.inviter_id) {
          await this.workStack.settlePending(resident.id, workItem.id, 'superseded', {
            reason: 'room_membership_invitation_no_longer_pending',
          });
          continue;
        }
      }
      if (workItem.type === 'room_conversation_attention') {
        const latestLifecycle = this.workStack.list(resident.id);
        const latestSettings = this.storage.getResidentAutonomySettings?.(resident.id) || {};
        const capabilityGranted = this.storage.isResidentCapabilityEnabled?.(
          resident.id, 'house_room_conversations',
        ) === true;
        if (!capabilityGranted || latestSettings.enabled !== true ||
            latestLifecycle.mode !== 'awake' || isResidentPaused(latestLifecycle) ||
            latestLifecycle.rest_until || latestLifecycle.rest_kind === 'resident_choice') {
          await this.workStack.settle(resident.id, workItem.id, workItem.lease_id, 'pending', {
            reason: !capabilityGranted
              ? 'room_conversation_capability_revoked_before_dispatch'
              : latestSettings.enabled !== true
                ? 'resident_autonomy_disabled_before_room_conversation_attention'
                : 'resident_pause_or_rest_before_room_conversation_attention',
          });
          continue;
        }
        const attention = this.#inspectRoomConversationAttentionWorkItem(resident.id, workItem);
        if (!attention) {
          await this.workStack.settlePending(resident.id, workItem.id, 'superseded', {
            reason: 'room_conversation_attention_no_longer_valid_before_dispatch',
          });
          continue;
        }
      }
      if (workItem.type === 'social_request') {
        const socialRequest = this.#inspectSocialRequestWorkItem(resident.id, workItem);
        const stillGranted = socialRequest &&
          this.storage.isResidentCapabilityEnabled?.(resident.id, socialRequest.capability) === true;
        if (!stillGranted) {
          await this.workStack.settle(resident.id, workItem.id, workItem.lease_id, 'pending', {
            reason: 'social_capability_revoked_before_dispatch',
          });
          continue;
        }
        const rows = socialRequest.requestKind === 'contact'
          ? this.api.socialService.listContactRequests(socialRequest.recipient, {
              direction: 'incoming', status: 'pending', limit: 100, offset: 0,
            })
          : this.api.socialService.listMessageRequests(socialRequest.recipient, {
              direction: 'incoming', status: 'pending', limit: 100, offset: 0,
            });
        const requestIsPending = rows.some(request =>
          request.id === workItem.payload.request_id &&
          request.requester_kind === workItem.payload.requester_kind &&
          request.requester_id === workItem.payload.requester_id);
        if (!requestIsPending) {
          await this.workStack.settlePending(resident.id, workItem.id, 'superseded', {
            reason: 'social_request_no_longer_pending',
          });
          continue;
        }
        if (socialRequest.requestKind === 'message' &&
            this.api.socialService.isNotificationMuted?.(socialRequest.recipient, socialRequest.event) === true) {
          await this.workStack.settle(resident.id, workItem.id, workItem.lease_id, 'pending', {
            reason: 'social_request_notification_muted',
          });
          continue;
        }
      }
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

      const dispatchLifecycle = this.workStack.list(resident.id);
      const ownerPauseBlocksDispatch = dispatchLifecycle.owner_paused === true &&
        (dispatchLifecycle.system_paused === true || dispatchLifecycle.owner_approved_work_item_id !== workItem.id);
      if (ownerPauseBlocksDispatch || dispatchLifecycle.system_paused === true) {
        await this.workStack.settle(resident.id, workItem.id, workItem.lease_id, 'pending', {
          reason: dispatchLifecycle.system_paused ? 'system_paused_before_dispatch' : 'owner_paused_before_dispatch',
        });
        const current = this.storage.getResidentAutonomySettings(resident.id);
        this.storage.updateResidentAutonomySettings(resident.id, {
          ...current,
          next_wake_at: null,
          last_status: dispatchLifecycle.system_paused ? 'blocked_uncertain' : 'owner_paused',
          last_error: dispatchLifecycle.system_paused ? 'House safety hold is still active.' : null,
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
      let leaseHeartbeatActive = true;
      let leaseHeartbeatTimer = null;
      const scheduleLeaseHeartbeat = () => {
        if (!leaseHeartbeatActive) return;
        leaseHeartbeatTimer = setTimeout(async () => {
          if (!leaseHeartbeatActive) return;
          try {
            const renewed = await this.workStack.renewClaim?.(
              resident.id, workItem.id, workItem.lease_id, { leaseMs: this.workItemLeaseMs },
            );
            if (!renewed) {
              leaseHeartbeatActive = false;
              houseDebug.log('autonomy', 'work_item_lease_renewal_rejected', {
                resident_id: resident.id, work_item_id: workItem.id,
              });
              return;
            }
          } catch (error) {
            houseDebug.log('autonomy', 'work_item_lease_renewal_failed', {
              resident_id: resident.id, work_item_id: workItem.id, error: error?.message || String(error),
            });
          }
          scheduleLeaseHeartbeat();
        }, this.workItemLeaseHeartbeatMs);
        leaseHeartbeatTimer.unref?.();
      };
      scheduleLeaseHeartbeat();

      try {
        const idempotencyKey = workItem.active_attempt_key || `lifecycle:${resident.id}:${workItem.id}:attempt:${workItem.attempts}`;
        const result = await this.api.runAgencyCycle(
          resident.id,
          { timeout: effectiveSliceTimeoutMs },
          {
            idempotency_key: idempotencyKey,
            source: isWorkRunSlice ? 'work_run' : 'autonomy',
            timeout_source: isWorkRunSlice ? 'work_run_slice' : defaultSliceTimeoutSource,
            wake_reason: isWorkRunSlice ? `work_run:${workRun.id}` :
              workItem.type === 'self_directed' ? 'scheduled' : `work:${workItem.type}`,
            work_item: workItem,
            ...(!isWorkRunSlice && Number.isSafeInteger(defaultExtendedTimeoutMs)
              ? {
                  soft_timeout_ms: defaultSoftTimeoutMs,
                  extended_timeout_ms: defaultExtendedTimeoutMs,
                }
              : {}),
          },
        );
        const latest = this.storage.getResidentAutonomySettings(resident.id);
        const yieldedForHuman = result?.data?.yielded === true ||
          result?.data?.status === 'yielded';
        const outcomeUncertain = result?.outcome_uncertain === true ||
          result?.backend_confirmed === false ||
          result?.data?.outcome_uncertain === true ||
          result?.data?.dispatch_state === 'uncertain' ||
          result?.data?.backend_confirmed === false ||
          result?.data?.error_code === 'inference_cancellation_unconfirmed' ||
          result?.code === 'AGENCY_CYCLE_CANCELLATION_UNCONFIRMED';
        // These exact broker errors are admission refusals: the request was
        // rejected before provider dispatch, so this attempt has no external
        // inference outcome to reconcile. Keep the work pending until the
        // quarantined provider/model lane can accept it.
        const providerLaneAdmissionDeferred =
          result?.data?.dispatch_state === 'not_dispatched' &&
          [
            'inference_provider_model_quarantined',
            'inference_provider_lane_state_unavailable',
          ].includes(result?.data?.error_code);
        // These API responses mean this slice was refused before it could
        // start. Preserve the claimed work for the owner/system to resume; do
        // not turn a pause race or newly-created safety hold into failed work.
        const admissionPaused = [
          'RESIDENT_OWNER_PAUSED',
          'RESIDENT_PAUSED',
          'SYSTEM_PAUSED',
          'PROVIDER_OUTCOME_UNCERTAIN',
          'CAPABILITY_OUTCOME_UNCERTAIN',
        ].includes(result?.code);
        const admissionDeferred = [
          'AGENCY_CYCLE_IN_PROGRESS',
          'RESIDENT_RUNTIME_NOT_READY',
          'RESIDENT_NOT_ACTIVE',
        ].includes(result?.code);
        let cycleStatus = yieldedForHuman ? 'yielded' :
          admissionPaused ? 'paused' :
            providerLaneAdmissionDeferred ? 'deferred_provider_lane' :
              admissionDeferred ? 'deferred_busy' :
                outcomeUncertain ? 'failed' :
                  result?.success ? (result.data?.status || 'completed') : 'failed';
        const doctorPageReportVerified = workItem.type === 'doctor_page' &&
          hasVerifiedDoctorPageReport(this.storage, resident.id, workItem);
        const doctorPageNeedsReview = workItem.type === 'doctor_page' && !doctorPageReportVerified;
        const doctorActionOutcome = workItem.type === 'doctor_action'
          ? getVerifiedDoctorActionOutcome(this.storage, resident.id, workItem)
          : null;
        const doctorActionNeedsReview = workItem.type === 'doctor_action' && !doctorActionOutcome;
        const doctorWorkItemNeedsReview = doctorPageNeedsReview || doctorActionNeedsReview;
        const latestLifecycleItem = this.workStack.list(resident.id).items.find(
          item => item.id === workItem.id,
        ) || workItem;
        const stewardIssueReviewComplete = workItem.type === 'steward_issue_review' &&
          hasStewardIssueReviewCheckpoint(this.storage, latestLifecycleItem);
        const stewardIssueDecisionIsRecorded = workItem.type === 'steward_issue_decision' &&
          stewardIssueDecisionVerified(this.storage, latestLifecycleItem);
        const stewardIssueReviewNeedsReview =
          workItem.type === 'steward_issue_review' && !stewardIssueReviewComplete;
        const stewardIssueDecisionNeedsReview =
          workItem.type === 'steward_issue_decision' && !stewardIssueDecisionIsRecorded;
        const stewardRetrospectiveIsRecorded = workItem.type === 'steward_retrospective' &&
          Boolean(this.storage.getRoleStewardRetrospectiveByVerification?.(
            workItem.payload?.role_id, workItem.payload?.verification_id,
          ));
        const stewardRetrospectiveNeedsReview =
          workItem.type === 'steward_retrospective' && !stewardRetrospectiveIsRecorded;
        const stewardWorkItemNeedsReview =
          stewardIssueReviewNeedsReview || stewardIssueDecisionNeedsReview ||
          stewardRetrospectiveNeedsReview;
        let delegationRecord = null;
        if (workItem.type === 'resident_delegation') {
          try {
            delegationRecord = this.delegationService?.inspect?.(
              resident.id, workItem.payload?.delegation_id,
            ) || null;
          } catch {
            // Revocation or deactivation during the slice must not crash the
            // scheduler; the work remains pending for a future authorized turn.
          }
        }
        const delegationPhase = workItem.payload?.phase;
        const queuedDelegationContinuation = workItem.type === 'resident_delegation' &&
          this.workStack.list(resident.id).items.some(item =>
            item.id !== workItem.id &&
            item.type === 'resident_delegation' &&
            item.payload?.delegation_id === workItem.payload?.delegation_id &&
            item.payload?.phase === 'continue' &&
            ['pending', 'claimed'].includes(item.status)
          );
        const delegationRequestNeedsReview = workItem.type === 'resident_delegation' &&
          delegationPhase === 'request' && delegationRecord?.status === 'requested';
        const delegationRecipientNeedsReview = workItem.type === 'resident_delegation' &&
          ['continue', 'clarification'].includes(delegationPhase) &&
          !['returned', 'needs_clarification', 'cancelled', 'declined'].includes(delegationRecord?.status) &&
          !(delegationRecord?.status === 'in_progress' && queuedDelegationContinuation);
        const delegationWorkNeedsReview = delegationRequestNeedsReview || delegationRecipientNeedsReview;
        const delegationWorkVerified = workItem.type === 'resident_delegation' &&
          delegationPhase !== 'update' && !delegationWorkNeedsReview;
        const verifiedWorkItem = doctorPageReportVerified || doctorActionOutcome ||
          stewardIssueReviewComplete || stewardIssueDecisionIsRecorded ||
          stewardRetrospectiveIsRecorded || delegationWorkVerified;
        const workItemNeedsReview = doctorWorkItemNeedsReview ||
          stewardWorkItemNeedsReview || delegationWorkNeedsReview;
        if (verifiedWorkItem) {
          // Durable, provenance-checked House records are the completion proof
          // even if the conversational turn was interrupted after the commit.
          cycleStatus = 'completed';
        } else if (workItemNeedsReview &&
                   !['yielded', 'paused', 'deferred_busy', 'deferred_provider_lane'].includes(cycleStatus)) {
          // Narrative-only, cancelled, or failed turns must not consume a
          // mandatory review or an owner-authorized follow-up page.
          cycleStatus = 'failed';
        }
        const cycleError = cycleStatus === 'deferred_busy' ? null
          : providerLaneAdmissionDeferred
            ? result?.data?.error || result?.error ||
              'The provider/model lane is quarantined. This attempt was not dispatched and will remain queued.'
            : doctorPageNeedsReview && !['yielded', 'paused'].includes(cycleStatus)
              ? 'Doctor review remains open because no durable, evidence-verified report exists for this exact page and patient.'
              : doctorActionNeedsReview && !['yielded', 'paused'].includes(cycleStatus)
                ? 'Doctor follow-up remains open because no durable, evidence-verified action outcome exists for this exact report, patient, and work item.'
                : stewardIssueReviewNeedsReview
                  ? 'Steward incident review remains open because its exact canonical review checkpoint has not advanced through the queued issue event.'
                  : workItem.type === 'steward_issue_decision' && stewardWorkItemNeedsReview
                    ? 'Steward incident follow-through remains open because no durable decision exists for the exact current issue revision.'
                    : workItem.type === 'steward_retrospective' && stewardRetrospectiveNeedsReview
                      ? 'Steward retrospective remains open until House records the immutable lesson for the exact latest canonical verification.'
                      : delegationRequestNeedsReview
                        ? 'Resident delegation remains awaiting an explicit accept, decline, or clarification decision.'
                      : delegationRecipientNeedsReview
                        ? 'Accepted resident delegation remains open because no progress continuation, clarification request, or returned result was recorded.'
                        : result?.data?.error || result?.error ||
                  (cycleStatus === 'failed' ? 'Resident work cycle did not complete' : null);
        // Doctor pages stay pending until a matching House receipt exists.
        // Follow-up pages stay pending until an exact action result or an
        // explicit owner denial/approval expiry is durably recorded.
        // Unknown provider outcomes never receive an automatic retry deadline.
        const retryScheduled = workItemNeedsReview
          ? !outcomeUncertain && !['yielded', 'paused'].includes(cycleStatus)
          : cycleStatus === 'deferred_busy' || cycleStatus === 'deferred_provider_lane' ||
            (cycleStatus === 'failed' &&
              result?.data?.safe_to_retry === true &&
              workItem.attempts < 3);
        // A quarantined model lane can remain unavailable while its original
        // provider request awaits exact owner/system reconciliation. Retry at
        // a low cadence without failing the resident's wake item or generating
        // a new interrupted checkpoint for every pre-dispatch refusal.
        const retryDelayMs = providerLaneAdmissionDeferred ? 5 * 60_000
          : workItemNeedsReview
            ? Math.min(15 * 60_000, 30_000 * (2 ** Math.min(Math.max(0, workItem.attempts - 1), 5)))
            : Math.min(60_000, 5_000 * (2 ** Math.min(Math.max(0, workItem.attempts - 1), 4)));
        const retryAt = retryScheduled
          ? new Date(this.now().getTime() + retryDelayMs).toISOString()
          : null;
        const roomAttentionReview = workItem.type === 'room_conversation_attention'
          ? this.#getRoomConversationAttentionReviewOutcome(workItem, result, cycleStatus)
          : null;
        const settlement = await this.workStack.settle(resident.id, workItem.id, workItem.lease_id,
          workItemNeedsReview ? 'pending' :
            cycleStatus === 'completed' ? 'completed' :
              cycleStatus === 'cancelled' ? 'cancelled' :
                ['yielded', 'paused'].includes(cycleStatus) || retryScheduled ? 'pending' : 'failed',
          {
            turn_id: result?.data?.turn?.id || null,
            status: cycleStatus,
            error: cycleError,
            ...(yieldedForHuman ? { checkpoint_status: 'yielded' } : {}),
            error_code: result?.data?.error_code || null,
            dispatch_state: result?.data?.dispatch_state || null,
            ...(roomAttentionReview ? { room_attention_review: roomAttentionReview } : {}),
            ...(yieldedForHuman && result?.data?.yield_checkpoint?.next_action
              ? { next_action: result.data.yield_checkpoint.next_action } : {}),
            ...(yieldedForHuman && Array.isArray(result?.data?.yield_checkpoint?.completed_steps)
              ? { completed_steps: result.data.yield_checkpoint.completed_steps } : {}),
            ...(yieldedForHuman ? { retry_after_at: this.now().toISOString() } : {}),
            ...(retryAt ? { retry_after_at: retryAt } : {}),
          },
        );
        if (workItem.type === 'resident_delegation' &&
            typeof settlement?.item?.checkpoint_id === 'string') {
          try {
            this.delegationService?.recordCheckpoint?.(
              resident.id,
              workItem.payload?.delegation_id,
              workItem.id,
              settlement.item.checkpoint_id,
              result?.data?.turn?.id || null,
            );
          } catch (error) {
            houseDebug.log('collaboration', 'delegation_checkpoint_link_failed', {
              resident_id: resident.id,
              delegation_id: workItem.payload?.delegation_id || null,
              work_item_id: workItem.id,
              checkpoint_id: settlement.item.checkpoint_id,
              error: error?.message || String(error),
            });
          }
        }
        if (workItem.type === 'steward_issue_review' && stewardIssueReviewComplete &&
            settlement?.success === true) {
          // A coalesced review payload is deliberately bounded. Use the
          // authoritative active-issue projection for decisions so a busy
          // incident burst cannot omit an active issue from follow-through.
          const currentIssueProjection = this.api.issueManager?.getSnapshot?.();
          const currentIssueRefs = Array.isArray(currentIssueProjection?.issues)
            ? currentIssueProjection.issues : (latestLifecycleItem.payload?.issue_refs || []);
          await this.#queueStewardIssueDecisionFollowUps(
            resident.id, latestLifecycleItem.payload?.role_id, currentIssueRefs,
          ).catch(error => {
            houseDebug.log('steward', 'issue_decision_followup_queue_failed', {
              resident_id: resident.id, work_item_id: workItem.id, error: error.message,
            });
          });
        }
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
              status: cycleStatus === 'completed' || cycleStatus === 'yielded' || retryScheduled ? 'running' :
                cycleStatus === 'paused' || cycleStatus === 'cancelled' ? 'paused' : 'failed',
              error: cycleStatus === 'completed' || cycleStatus === 'yielded' || retryScheduled ? null : cycleError,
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
        if (cycleStatus === 'yielded') {
          this.storage.updateResidentAutonomySettings(resident.id, {
            ...this.storage.getResidentAutonomySettings(resident.id),
            last_status: 'yielded_for_human_interaction',
            last_error: null,
          });
        }
        const residentPausedAfterSlice = isResidentPaused(afterSliceLifecycle);
        const residentChoseRestAfterSlice = afterSliceLifecycle.mode === 'asleep' &&
          (afterSliceLifecycle.rest_kind === 'resident_choice' || afterSliceLifecycle.reason === 'resident_rest');
        if (autonomyEnabled && result?.success && cycleStatus === 'completed' &&
            this.dreamingCoordinator && !residentPausedAfterSlice && !residentChoseRestAfterSlice &&
            !this.#shouldDeferScheduledDreaming()) {
          try {
            const dream = await this.dreamingCoordinator.runIfDue(resident.id);
            if (dream?.status === 'completed') {
              console.log(`[Autonomy scheduler] Resident ${resident.id} completed a dreaming pass (${dream.memory_count} memories, ${dream.desire_count || 0} desires)`);
            }
          } catch (dreamError) {
            console.error(`[Autonomy scheduler] Resident ${resident.id} dreaming failed: ${dreamError.message}`);
          }
        }

        if (workItem.type === 'intention' && intentionBefore?.status === 'active' &&
            cycleStatus === 'completed' && settlement?.success === true) {
          const progressLifecycle = this.workStack.list(resident.id);
          const progressResidentChoseRest = progressLifecycle.mode === 'asleep' &&
            (progressLifecycle.rest_kind === 'resident_choice' ||
             progressLifecycle.reason === 'resident_rest');
          if (!isResidentPaused(progressLifecycle) && !progressResidentChoseRest) {
            const intentionAfter = progressLifecycle.intentions.find(item =>
              item.id === intentionBefore.id && item.status === 'active',
            ) || null;
            const intentionCheckpointAfter = workItem.checkpoint_id
              ? this.storage.getWorkCheckpoint?.(workItem.checkpoint_id) || null
              : null;
            const isMeaningfulCheckpointValue = value =>
              typeof value === 'string' && value.trim() &&
              !/^House recorded work item .+ as completed\.$/i.test(value.trim());
            const progressEvidence = ['completed_steps', 'findings', 'unresolved_questions']
              .flatMap(field => Array.isArray(intentionCheckpointAfter?.[field])
                ? intentionCheckpointAfter[field] : [])
              .filter(isMeaningfulCheckpointValue);
            const previouslyRelated = new Set(Array.isArray(intentionBefore.related_experience_ids)
              ? intentionBefore.related_experience_ids : []);
            const newlyRelatedExternalEvidence = (intentionAfter?.related_experience_ids || [])
              .filter(sourceId => !previouslyRelated.has(sourceId))
              .some(sourceId => isExternalIntentionEvidenceSource(
                this.storage, sourceId, intentionBefore.id,
              ));
            await this.workStack.recordIntentionSliceOutcome?.(resident.id, intentionBefore.id, {
              progressEvidence,
              newExperienceEvidence: newlyRelatedExternalEvidence,
              workItemId: workItem.id,
            });
          }
        }

        const afterDream = this.workStack.list(resident.id);
        const residentPaused = isResidentPaused(afterDream);
        const residentChoseRest = afterDream.mode === 'asleep' &&
          (afterDream.rest_kind === 'resident_choice' || afterDream.reason === 'resident_rest');
        const afterCycleNow = this.now().getTime();
        const belongsToCurrentRun = item => !isWorkRunSlice || workRunIdFor(item) === workRun.id;
        const admittedWorkItem = item => {
          if (isWorkRunSlice) return belongsToCurrentRun(item);
          if (!autonomyEnabled) return false;
          if (item.type === 'social_request') {
            const socialRequest = this.#inspectSocialRequestWorkItem(resident.id, item);
            if (!socialRequest ||
                this.storage.isResidentCapabilityEnabled?.(resident.id, socialRequest.capability) !== true) return false;
            return socialRequest.requestKind !== 'message' ||
              this.api.socialService.isNotificationMuted?.(socialRequest.recipient, socialRequest.event) !== true;
          }
          if (item.type === 'room_conversation_invitation') {
            return this.#inspectRoomConversationInvitationWorkItem(resident.id, item) !== null &&
              this.storage.isResidentCapabilityEnabled?.(resident.id, 'house_room_conversations') === true;
          }
          if (item.type === 'room_membership_invitation') {
            return this.#inspectRoomMembershipInvitationWorkItem(resident.id, item) !== null &&
              this.storage.isResidentCapabilityEnabled?.(resident.id, 'house_room_conversations') === true;
          }
          if (item.type === 'room_conversation_attention') {
            return this.#inspectRoomConversationAttentionWorkItem(resident.id, item) !== null &&
              this.storage.isResidentCapabilityEnabled?.(resident.id, 'house_room_conversations') === true;
          }
          return true;
        };
        let moreWork = !residentPaused && !residentChoseRest && afterDream.items.some(item =>
          admittedWorkItem(item) && item.status === 'pending' &&
          (!item.available_at || Date.parse(item.available_at) <= afterCycleNow));
        const nextDelayedWorkAt = residentPaused || residentChoseRest ? null : afterDream.items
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
        // After a successful slice, distinguish genuinely runnable follow-up
        // work from items the resource governor still blocks. Otherwise the
        // generic work_pending status masks the active resource deferral.
        const duePendingAfterCycle = !isWorkRunSlice ? afterDream.items.filter(item =>
          admittedWorkItem(item) && item.status === 'pending' &&
          (!item.available_at || Date.parse(item.available_at) <= afterCycleNow)
        ) : [];
        const resourceDeferredPendingWork = duePendingAfterCycle.filter(item =>
          this.#shouldDeferWorkItem(item));
        const hasRunnablePendingAfterCycle = duePendingAfterCycle.some(item =>
          !this.#shouldDeferWorkItem(item));
        const onlyResourceDeferredWorkRemains = moreWork &&
          !isWorkRunSlice &&
          resourceDeferredPendingWork.length > 0 &&
          !hasRunnablePendingAfterCycle &&
          pendingInterjections.length === 0;
        if (!residentPaused && !residentChoseRest && !moreWork && !pendingIntentionWork &&
            !pendingWorkRunSlice && cycleStatus === 'completed') {
          // An active durable intention is the resident's own declaration that
          // there is still something worth pursuing. Resume it without asking
          // the model to emit a private scheduler marker.
          const intention = afterDream.intentions.find(item =>
            item.status === 'active' && !item.continuation_paused_at &&
            (!isWorkRunSlice || item.source_context?.work_run_id === workRun.id));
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
                source_ids: Array.isArray(intention.related_experience_ids)
                  ? intention.related_experience_ids.slice(-20) : [],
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
          } else if (residentPaused || residentChoseRest || latestWorkRunControl.status === 'paused') {
            this.storage.updateWorkRun(workRun.id, {
              status: afterDream.system_paused ? 'blocked_uncertain' : 'paused',
              error: afterDream.system_paused ? 'Paused by a House safety hold.' :
                residentPaused ? 'Paused by the House owner.' :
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
        } else if (residentPaused) {
          await this.#releaseResidentModel(resident.id);
          const current = this.storage.getResidentAutonomySettings(resident.id);
          this.storage.updateResidentAutonomySettings(resident.id, {
            ...current,
            next_wake_at: null,
            last_status: afterDream.system_paused ? 'blocked_uncertain' : 'owner_paused',
            last_error: afterDream.system_paused ? 'House safety hold is still active.' : null,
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
        } else if (onlyResourceDeferredWorkRemains && !workRunControlStopsContinuation) {
          this.#recordResourceDeferral(
            resident.id, resourceDeferredPendingWork[0]?.type || 'background_work',
          );
        } else if (moreWork && !workRunControlStopsContinuation) {
          const current = this.storage.getResidentAutonomySettings(resident.id);
          this.storage.updateResidentAutonomySettings(resident.id, {
            ...current,
            ...(autonomyEnabled ? { next_wake_at: this.now().toISOString() } : {}),
            last_status: yieldedForHuman ? 'yielded_for_human_interaction' :
              isWorkRunSlice ? 'work_run_pending' : 'work_pending',
            last_error: null,
          });
          // A yielded slice remains pending but must not recursively wake
          // autonomy while a human lease is active. The final lease release,
          // or TTL expiry after a disconnected tab, reopens this admission gate.
          if (!isWorkRunSlice && !yieldedForHuman) this.wakeResident(resident.id);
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
            last_status: providerLaneAdmissionDeferred ? 'deferred_provider_lane'
              : retryScheduled ? 'retry_scheduled' : 'work_waiting',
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
        leaseHeartbeatActive = false;
        if (leaseHeartbeatTimer) clearTimeout(leaseHeartbeatTimer);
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
          system_paused: lifecycle.system_paused === true,
          system_pause_reason: lifecycle.system_pause_reason || null,
          system_paused_at: lifecycle.system_paused_at || null,
          resident_paused: isResidentPaused(lifecycle),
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
