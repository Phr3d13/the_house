/**
 * House-owned, fixed allowlist of low-risk maintenance procedures.
 *
 * Runbooks are code-defined. Callers cannot supply paths, shell commands,
 * deletion patterns, or arbitrary cleanup policies.
 */
import { randomUUID } from 'node:crypto';
import { houseDebug } from '../diagnostics/debug-logger.js';

const HOUR_MS = 60 * 60 * 1000;
const RUNBOOK_ID = 'prune_expired_disposable_space_scratch';

export const HOUSE_MAINTENANCE_RUNBOOKS = Object.freeze([
  Object.freeze({
    id: RUNBOOK_ID,
    name: 'Prune expired disposable Personal Space scratch',
    description: 'Remove only valid, explicitly disposable private scratch notes after a 24-hour expiry grace period.',
    target: 'spaces/ephemeral/<resident-id>/<item-uuid>.json',
    destructive_scope: 'individual validated disposable scratch files only',
    owner_approval_required: false,
  }),
]);

const DEFAULT_POLICY = Object.freeze({
  graceMs: 24 * HOUR_MS,
  maxItems: 50,
  maxBytes: 5 * 1024 * 1024,
  maxScanBytes: 10 * 1024 * 1024,
  maxScanEntries: 2000,
});

export class MaintenanceRunbooks {
  constructor(options = {}) {
    if (!options.spaces ||
        typeof options.spaces.inspectDisposableScratch !== 'function' ||
        typeof options.spaces.cleanupDisposableScratch !== 'function') {
      throw new TypeError('MaintenanceRunbooks requires ResidentSpaces maintenance methods');
    }
    this.spaces = options.spaces;
    this.storage = options.storage || null;
    this.eventBus = options.eventBus || null;
    this.now = options.now || (() => new Date());
    this.intervalMs = options.intervalMs ?? 30 * 60 * 1000;
    if (!Number.isSafeInteger(this.intervalMs) || this.intervalMs < 1000 || this.intervalMs > 24 * 60 * 60 * 1000) {
      throw new TypeError('Maintenance interval must be between 1000ms and 24 hours');
    }
    this.policy = Object.freeze({ ...DEFAULT_POLICY, ...(options.policy || {}) });
    this.setIntervalFn = options.setIntervalFn || setInterval;
    this.clearIntervalFn = options.clearIntervalFn || clearInterval;
    this.timer = null;
    this.isStarted = false;
    this.runPromise = null;
    this.runCount = 0;
    this.latestRun = null;
  }

  #timestamp() {
    const value = this.now();
    const date = value instanceof Date ? value : new Date(value);
    if (!Number.isFinite(date.getTime())) throw new TypeError('Maintenance clock returned an invalid time');
    return date.toISOString();
  }

  #requireRunbook(runbookId) {
    if (typeof runbookId !== 'string' ||
        !HOUSE_MAINTENANCE_RUNBOOKS.some(runbook => runbook.id === runbookId)) {
      throw new Error('Maintenance runbook is not in the House allowlist');
    }
  }

  listRunbooks() {
    return HOUSE_MAINTENANCE_RUNBOOKS.map(runbook => ({ ...runbook }));
  }

  async inspect(runbookId) {
    this.#requireRunbook(runbookId);
    return this.spaces.inspectDisposableScratch(this.policy);
  }

  async run(runbookId = RUNBOOK_ID, { source = 'requested' } = {}) {
    this.#requireRunbook(runbookId);
    if (typeof source !== 'string' || !source.trim() || source.length > 40) {
      throw new TypeError('Maintenance source must be a non-empty label of at most 40 characters');
    }
    if (this.runPromise) {
      return {
        success: false,
        code: 'MAINTENANCE_RUN_IN_PROGRESS',
        runbook_id: runbookId,
        status: 'running',
        started_at: this.latestRun?.started_at || null,
      };
    }

    const runId = randomUUID();
    const startedAt = this.#timestamp();
    this.latestRun = {
      schema_version: 1,
      run_id: runId,
      runbook_id: runbookId,
      source,
      status: 'running',
      started_at: startedAt,
      completed_at: null,
    };

    const operation = (async () => {
      let startedEventPersisted = false;
      let cleanupCompleted = false;
      try {
        if (this.eventBus) {
          const startedEvent = {
            schema_version: 1,
            event_id: randomUUID(),
            type: 'maintenance.runbook.started',
            turn_id: runId,
            resident_id: 'house',
            timestamp: startedAt,
            data: { runbook_id: runbookId, source, policy: this.policy },
          };
          await this.eventBus.publish(startedEvent);
          startedEventPersisted = true;
          // Persist the Steward-specific start receipt before touching scratch.
          // If this fails, the cleanup path is never entered.
          const startReceipt = this.storage?.recordRoleStewardFollowThroughMaintenanceEvent?.(startedEvent.event_id);
          if (/^steward-[a-f0-9]{32}$/.test(source) &&
              (!Array.isArray(startReceipt) || startReceipt.length !== 1)) {
            throw new Error('House could not persist the Steward runbook start receipt; cleanup was not started');
          }
        }

        const outcome = await this.spaces.cleanupDisposableScratch(this.policy);
        cleanupCompleted = true;
        const completedAt = this.#timestamp();
        const status = outcome.failed_count > 0 || outcome.skipped_count > 0 ? 'partial'
          : outcome.status === 'unknown' ? 'unknown'
            : outcome.review_required_count > 0 ? 'review_required'
              : outcome.bounded === true ? 'bounded' : 'completed';
        const report = {
          ...outcome,
          schema_version: 1,
          run_id: runId,
          runbook_id: runbookId,
          source,
          status,
          started_at: startedAt,
          completed_at: completedAt,
        };

        if (this.eventBus) {
          const completedEvent = {
            schema_version: 1,
            event_id: randomUUID(),
            type: 'maintenance.runbook.completed',
            turn_id: runId,
            resident_id: 'house',
            timestamp: completedAt,
            data: {
              runbook_id: runbookId,
              source,
              status,
              deleted_count: outcome.deleted_count || 0,
              bytes_reclaimed: outcome.bytes_reclaimed || 0,
              review_required_count: outcome.review_required_count || 0,
              bounded: outcome.bounded === true,
              skipped_count: outcome.skipped_count || 0,
              failed_count: outcome.failed_count || 0,
              deleted_items: outcome.deleted_items || [],
              skipped_items: outcome.skipped_items || [],
              failed_items: outcome.failed_items || [],
            },
          };
          await this.eventBus.publish(completedEvent);
          this.storage?.recordRoleStewardFollowThroughMaintenanceEvent?.(completedEvent.event_id);
        }

        this.latestRun = report;
        this.runCount += 1;
        houseDebug.log('maintenance', 'runbook_completed', {
          runbook_id: runbookId,
          run_id: runId,
          source,
          status,
          deleted_count: outcome.deleted_count || 0,
          bytes_reclaimed: outcome.bytes_reclaimed || 0,
          review_required_count: outcome.review_required_count || 0,
          bounded: outcome.bounded === true,
          skipped_count: outcome.skipped_count || 0,
          failed_count: outcome.failed_count || 0,
        });
        return { success: status !== 'unknown' && status !== 'partial', ...report };
      } catch (error) {
        const report = {
          schema_version: 1,
          run_id: runId,
          runbook_id: runbookId,
          source,
          status: cleanupCompleted ? 'outcome_unrecorded' : 'failed',
          started_at: startedAt,
          completed_at: this.#timestamp(),
          error: String(error?.message || error).slice(0, 500),
          ...(startedEventPersisted ? { started_event_persisted: true } : {}),
          ...(cleanupCompleted ? { cleanup_completed_before_error: true } : {}),
        };
        this.latestRun = report;
        this.runCount += 1;
        if (startedEventPersisted && this.eventBus) {
          try {
            const failedEvent = {
              schema_version: 1,
              event_id: randomUUID(),
              type: 'maintenance.runbook.failed',
              turn_id: runId,
              resident_id: 'house',
              timestamp: report.completed_at,
              data: {
                runbook_id: runbookId,
                source,
                status: report.status,
                error: report.error,
                cleanup_completed_before_error: cleanupCompleted,
              },
            };
            await this.eventBus.publish(failedEvent);
            this.storage?.recordRoleStewardFollowThroughMaintenanceEvent?.(failedEvent.event_id);
          } catch {
            // The started event remains durable evidence if settlement cannot be journaled.
          }
        }
        houseDebug.log('maintenance', 'runbook_failed', {
          runbook_id: runbookId,
          run_id: runId,
          source,
          status: report.status,
          error: report.error,
          cleanup_completed_before_error: cleanupCompleted,
        }, 'warn');
        return { success: false, ...report };
      }
    })();

    this.runPromise = operation;
    try {
      return await operation;
    } finally {
      if (this.runPromise === operation) this.runPromise = null;
    }
  }

  async start() {
    if (this.isStarted) return this.getSnapshot();
    this.isStarted = true;
    await this.run(RUNBOOK_ID, { source: 'startup' });
    if (this.isStarted && !this.timer) {
      this.timer = this.setIntervalFn(() => {
        void this.run(RUNBOOK_ID, { source: 'scheduled' }).catch(error => {
          console.warn('[House maintenance] Scheduled runbook failed:', error?.message || error);
        });
      }, this.intervalMs);
      this.timer?.unref?.();
    }
    return this.getSnapshot();
  }

  async stop() {
    this.isStarted = false;
    if (this.timer) {
      this.clearIntervalFn(this.timer);
      this.timer = null;
    }
    if (this.runPromise) await this.runPromise;
    return true;
  }

  getSnapshot() {
    return {
      schema_version: 1,
      status: this.runPromise ? 'running' : this.latestRun?.status || 'idle',
      is_started: this.isStarted,
      interval_ms: this.intervalMs,
      run_count: this.runCount,
      runbooks: this.listRunbooks(),
      latest_run: this.latestRun ? structuredClone(this.latestRun) : null,
    };
  }
}
