const ISSUE_EVENT_OPENED = 'house.issue.opened';
const ISSUE_EVENT_UPDATED = 'house.issue.updated';
const ISSUE_EVENT_RESOLVED = 'house.issue.resolved';
const ISSUE_EVENT_TYPES = new Set([ISSUE_EVENT_OPENED, ISSUE_EVENT_UPDATED, ISSUE_EVENT_RESOLVED]);
const HEALTH_SUBSYSTEMS = Object.freeze(['memory', 'storage', 'gpu', 'inference', 'house']);
const ACTIVE_HEALTH_STATES = new Set(['degraded', 'isolated', 'recovering', 'owner_action_required']);
const MAX_RECENT_RUNTIME_FAILURES = 50;
const RUNTIME_FAILURE_RETENTION_MS = 24 * 60 * 60 * 1000;
const STORAGE_CLEANUP_RUNBOOK = 'prune_expired_disposable_space_scratch';

function finite(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(number) ? number : null;
}

function safeText(value, max = 160) {
  if (typeof value !== 'string') return null;
  const normalized = value.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  return normalized ? normalized.slice(0, max) : null;
}

function compactEvidence(subsystem, check) {
  switch (subsystem) {
    case 'memory':
      return {
        status: check.status,
        capacity: {
          status: check.capacity?.status || 'unknown',
          available_bytes: finite(check.capacity?.available_bytes),
          total_bytes: finite(check.capacity?.total_bytes),
          available_ratio: finite(check.capacity?.available_ratio),
        },
        pressure_status: check.pressure?.status || 'unknown',
        hardware_errors: {
          status: check.hardware_errors?.status || 'unknown',
          correctable: finite(check.hardware_errors?.correctable),
          uncorrectable: finite(check.hardware_errors?.uncorrectable),
          reason: safeText(check.hardware_errors?.reason, 100),
        },
      };
    case 'storage':
      return {
        status: check.status,
        filesystem: {
          status: check.filesystem?.status || 'unknown',
          available_bytes: finite(check.filesystem?.available_bytes),
          total_bytes: finite(check.filesystem?.total_bytes),
          available_ratio: finite(check.filesystem?.available_ratio),
        },
        database_integrity: {
          status: check.database_integrity?.status || 'unknown',
          reason: safeText(check.database_integrity?.reason, 100),
          foreign_key_violation_count: finite(check.database_integrity?.foreign_key_violation_count),
          quick_check: Array.isArray(check.database_integrity?.quick_check)
            ? check.database_integrity.quick_check.slice(0, 5).map(value => safeText(String(value), 120))
            : [],
        },
        database_files: {
          status: check.database_files?.status || 'unknown',
          database_available: check.database_files?.database?.available === true,
          total_observed_bytes: finite(check.database_files?.total_observed_bytes),
        },
      };
    case 'gpu':
      return {
        status: check.status,
        available: check.available === true,
        reason: safeText(check.reason, 100),
        devices: (Array.isArray(check.devices) ? check.devices : []).slice(0, 8).map(device => ({
          name: safeText(device.name, 80),
          temperature_celsius: finite(device.temperature_celsius),
          memory_free_mib: finite(device.memory_free_mib),
          memory_total_mib: finite(device.memory_total_mib),
          utilization_percent: finite(device.utilization_percent),
        })),
      };
    case 'inference':
      return {
        status: check.status,
        provider: safeText(check.provider?.provider, 40),
        reason: safeText(check.provider?.reason, 100),
        installed_model_count: finite(check.provider?.installed_model_count),
        loaded_model_count: finite(check.provider?.loaded_model_count),
      };
    case 'house':
      return {
        status: check.status,
        problems: Array.isArray(check.problems)
          ? check.problems.slice(0, 20).map(value => safeText(String(value), 100))
          : [],
        database_lease_status: check.database_lease?.status || 'unknown',
        runtime_status: check.runtime?.status || 'unknown',
        inference_scheduler_status: check.inference_scheduler?.status || 'unknown',
        turn_coordinator_status: check.turn_coordinator?.status || 'unknown',
        autonomy_scheduler_status: check.autonomy_scheduler?.status || 'unknown',
        action_scheduler_status: check.action_scheduler?.status || 'unknown',
      };
    default:
      return { status: 'unknown' };
  }
}

function titleFor(subsystem) {
  return ({
    memory: 'Memory and compute pressure',
    storage: 'House storage health',
    gpu: 'GPU health and capacity',
    inference: 'Inference provider availability',
    house: 'House runtime integrity',
  })[subsystem] || 'House operational issue';
}

function ownerActionFor(subsystem, check, previous) {
  if (check.status === 'owner_action_required' || check.owner_action_required === true) {
    return safeText(check.owner_action, 240) ||
      'House has reached a boundary that requires an owner-authorized action.';
  }
  if (subsystem === 'memory' && finite(check.hardware_errors?.uncorrectable) > 0) {
    return 'The operating system reports uncorrectable memory errors. House cannot repair physical memory hardware.';
  }
  if (subsystem === 'storage' && check.database_integrity?.status === 'degraded') {
    return 'SQLite integrity checks reported a database problem. Preserve the database and WAL; House will not attempt destructive repair.';
  }
  if (subsystem === 'gpu' &&
      (Array.isArray(check.devices) ? check.devices : [])
        .some(device => finite(device.temperature_celsius) >= 90)) {
    return 'A GPU temperature reached the configured 90°C warning threshold. House can restrict optional work but cannot repair cooling or hardware.';
  }
  if (subsystem === 'storage' && check.filesystem?.status === 'degraded' &&
      previous?.remediation &&
      ['completed', 'failed'].includes(previous.remediation.status)) {
    return 'House completed its allowlisted disposable-scratch cleanup, but filesystem capacity remains below threshold. Additional storage or a separately approved retention decision is required.';
  }
  return null;
}

function severityFor(subsystem, check, ownerActionRequired) {
  if (subsystem === 'memory' && finite(check.hardware_errors?.uncorrectable) > 0) return 'critical';
  if (subsystem === 'storage' && check.database_integrity?.status === 'degraded') return 'critical';
  if (ownerActionRequired || check.status === 'isolated') return 'high';
  return 'warning';
}

function summaryFor(subsystem, ownerActionRequired) {
  if (ownerActionRequired) {
    return 'House detected a condition that cannot be safely completed within its current authority. Evidence and prior House actions are attached for owner review.';
  }
  return ({
    memory: 'House detected memory capacity or pressure degradation. Resource policy continues to protect essential work and defer optional work as needed.',
    storage: 'House detected low or degraded storage capacity. Only explicitly disposable, expired scratch is eligible for automatic cleanup; durable records and SQLite files are protected.',
    gpu: 'House detected GPU capacity or thermal degradation. Resource policy can defer optional work; House does not change fan, clock, or power controls.',
    inference: 'House detected an inference provider availability problem. Provider supervision and exact backend-idle safeguards remain in force; stream closure is not treated as proof that generation stopped.',
    house: 'House detected a runtime or coordination integrity problem. Durable lifecycle records are preserved and unsafe request replay or arbitrary process termination is not attempted.',
  })[subsystem] || 'House detected an operational health issue.';
}

function nowIso(now) {
  const value = now();
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) throw new TypeError('HouseIssueManager clock returned an invalid time');
  return date.toISOString();
}

function clone(value) {
  return structuredClone(value);
}

/**
 * House-owned incident coordination over existing health and runtime records.
 *
 * The manager stores only compact issue transitions in the existing durable
 * House event journal. Original health checks, turns, provider attempts,
 * capability journals, work items, and runbook results remain authoritative.
 */
export class HouseIssueManager {
  constructor(options = {}) {
    this.eventBus = options.eventBus || null;
    this.storage = options.storage || null;
    this.maintenanceRunbooks = options.maintenanceRunbooks || null;
    this.getResourceDecision = options.getResourceDecision || (() => null);
    this.now = options.now || (() => new Date());
    this.maxReplayPages = options.maxReplayPages ?? 100;
    if (!Number.isSafeInteger(this.maxReplayPages) || this.maxReplayPages < 1 || this.maxReplayPages > 1000) {
      throw new TypeError('maxReplayPages must be an integer between 1 and 1000');
    }
    this.activeIssues = new Map();
    this.recentResolved = [];
    this.recentRuntimeFailures = new Map();
    this.latestAssessmentAt = null;
    this.historyComplete = true;
    this.journalAvailable = Boolean(this.eventBus?.publish && this.eventBus?.replayAfter);
    this.lastJournalError = null;
    this.unsubscribe = null;
    this.isStarted = false;
    this.isReplaying = false;
    this.bufferedEvents = [];
    this.replayedThroughCursor = 0;
  }

  async start() {
    if (this.isStarted) return this.getSnapshot();
    this.isReplaying = true;
    this.bufferedEvents = [];
    this.unsubscribe = this.eventBus?.subscribe?.(event => {
      if (this.isReplaying) {
        this.bufferedEvents.push(event);
        return;
      }
      this.#applyEvent(event);
    }) || null;
    await this.#replay();

    // Subscribe before replay so no journal event can fall between the replay
    // snapshot and live observation. Ignore buffered events already contained
    // in the replay cursor, then apply only the newer tail in stream order.
    const replayedThroughCursor = this.replayedThroughCursor;
    const buffered = this.bufferedEvents;
    this.bufferedEvents = [];
    this.isReplaying = false;
    buffered.sort((left, right) =>
      (finite(left?.stream_cursor) ?? Number.MAX_SAFE_INTEGER) -
      (finite(right?.stream_cursor) ?? Number.MAX_SAFE_INTEGER)
    );
    for (const event of buffered) {
      const cursor = finite(event?.stream_cursor);
      if (cursor !== null && cursor <= replayedThroughCursor) continue;
      this.#applyEvent(event);
    }

    this.isStarted = true;
    return this.getSnapshot();
  }

  async stop() {
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.isStarted = false;
    return true;
  }

  async #replay() {
    this.activeIssues.clear();
    this.recentResolved = [];
    this.recentRuntimeFailures.clear();
    this.latestAssessmentAt = null;
    this.historyComplete = true;
    this.lastJournalError = null;
    this.replayedThroughCursor = 0;
    if (!this.eventBus?.replayAfter) {
      this.historyComplete = false;
      this.journalAvailable = false;
      return;
    }
    let cursor = 0;
    for (let pageNumber = 0; pageNumber < this.maxReplayPages; pageNumber += 1) {
      let page;
      try {
        page = this.eventBus.replayAfter(cursor, 5000);
      } catch (error) {
        this.historyComplete = false;
        this.lastJournalError = safeText(error?.message || String(error), 240);
        return;
      }
      if (page?.reset_required) {
        this.historyComplete = false;
        this.lastJournalError = 'The canonical event journal requires a reset; startup replay is incomplete.';
        return;
      }
      const events = Array.isArray(page?.events) ? page.events : [];
      for (const event of events) this.#applyEvent(event);
      if (!events.length) {
        const latestCursor = finite(page?.bounds?.latest_cursor);
        if (latestCursor !== null && latestCursor > cursor) {
          this.historyComplete = false;
          this.lastJournalError = 'The canonical event journal returned an empty replay page before its latest cursor.';
        }
        return;
      }
      const nextCursor = finite(events.at(-1)?.stream_cursor);
      if (nextCursor === null || nextCursor <= cursor) {
        this.historyComplete = false;
        this.lastJournalError = 'The canonical event journal returned a non-advancing replay page.';
        return;
      }
      cursor = nextCursor;
      this.replayedThroughCursor = cursor;
      const latestCursor = finite(page?.bounds?.latest_cursor);
      if (latestCursor !== null && cursor >= latestCursor) return;
      if (events.length < 5000) {
        if (latestCursor !== null && cursor < latestCursor) {
          this.historyComplete = false;
          this.lastJournalError = 'The canonical event journal returned a short replay page before its latest cursor.';
        }
        return;
      }
      if (pageNumber === this.maxReplayPages - 1) {
        this.historyComplete = false;
        this.lastJournalError = `The canonical event journal replay exceeded ${this.maxReplayPages} pages; the issue history is incomplete.`;
        return;
      }
    }
  }

  #applyEvent(event) {
    if (ISSUE_EVENT_TYPES.has(event?.type)) this.#applyIssueEvent(event);
    else this.#observeRuntimeEvent(event);
  }

  #applyIssueEvent(event) {
    const issue = event?.data?.issue;
    if (!issue || typeof issue.issue_id !== 'string' || !issue.issue_id) return;
    try {
      this.storage?.recordRoleStewardDecisionVerificationFromIssueEvent?.(event.event_id);
    } catch (error) {
      // Verification reconciliation is an audit projection, not a prerequisite
      // for health observation. Keep the issue lifecycle running and surface the
      // failure in logs; startup replay will retry on the next restart.
      console.warn('[House Steward verification] Reconciliation failed:', error?.message || error);
    }
    try {
      this.storage?.syncHouseOwnerSummonFromIssueEvent?.(event.event_id);
    } catch (error) {
      // Owner inbox reconciliation is a projection of the canonical issue
      // journal. Do not interrupt health observation; replay retries on restart.
      console.warn('[House owner summons] Reconciliation failed:', error?.message || error);
    }
    if (event.type === ISSUE_EVENT_RESOLVED || issue.status === 'resolved') {
      this.activeIssues.delete(issue.issue_id);
      this.recentResolved = [clone(issue), ...this.recentResolved.filter(item => item.issue_id !== issue.issue_id)]
        .slice(0, 20);
      return;
    }
    this.activeIssues.set(issue.issue_id, clone(issue));
  }

  #observeRuntimeEvent(event) {
    if (!event || typeof event !== 'object') return;
    if (event.type === 'turn.failed' || event.type === 'turn.uncertain') {
      const uncertain = event.type === 'turn.uncertain' || event.data?.outcome_uncertain === true;
      const failure = {
        event_id: safeText(event.event_id, 200),
        turn_id: safeText(event.turn_id, 200),
        resident_id: safeText(event.resident_id, 200),
        occurred_at: safeText(event.occurred_at, 60) || safeText(event.timestamp, 60),
        kind: uncertain ? 'outcome_uncertain' : 'turn_failure',
        error_code: safeText(event.data?.error_code || event.data?.code, 100) ||
          (uncertain ? 'uncertain_runtime_outcome' : 'unknown_runtime_failure'),
        retryable: event.data?.retryable === true,
        side_effects_possible: event.data?.side_effects_possible === true,
        requires_owner_review: uncertain,
        status: uncertain ? 'isolated' : 'recorded',
        recovered_at: null,
      };
      if (failure.event_id) {
        this.recentRuntimeFailures.delete(failure.event_id);
        this.recentRuntimeFailures.set(failure.event_id, failure);
        while (this.recentRuntimeFailures.size > MAX_RECENT_RUNTIME_FAILURES) {
          this.recentRuntimeFailures.delete(this.recentRuntimeFailures.keys().next().value);
        }
      }
      return;
    }
    if (event.type === 'turn.completed' && typeof event.resident_id === 'string') {
      const completedAt = safeText(event.occurred_at, 60) || safeText(event.timestamp, 60);
      for (const [id, failure] of this.recentRuntimeFailures) {
        if (failure.resident_id === event.resident_id &&
            failure.kind === 'turn_failure' && !failure.recovered_at) {
          this.recentRuntimeFailures.set(id, {
            ...failure,
            recovered_at: completedAt,
            status: 'recovered_on_subsequent_success',
          });
        }
      }
    }
    this.#pruneRecentFailures();
  }

  #pruneRecentFailures() {
    const current = this.now();
    const nowMs = current instanceof Date ? current.getTime() : Date.parse(current);
    const cutoff = (Number.isFinite(nowMs) ? nowMs : Date.now()) - RUNTIME_FAILURE_RETENTION_MS;
    for (const [id, failure] of this.recentRuntimeFailures) {
      const occurred = Date.parse(failure.occurred_at || '');
      if (Number.isFinite(occurred) && occurred < cutoff) this.recentRuntimeFailures.delete(id);
    }
    while (this.recentRuntimeFailures.size > MAX_RECENT_RUNTIME_FAILURES) {
      this.recentRuntimeFailures.delete(this.recentRuntimeFailures.keys().next().value);
    }
  }

  async #publishIssue(type, issue) {
    if (!this.eventBus?.publish) {
      this.journalAvailable = false;
      this.lastJournalError = 'House event journal is unavailable';
      return false;
    }
    try {
      await this.eventBus.publish({
        schema_version: 1,
        event_id: `house-issue:${issue.issue_id}:${issue.revision}`,
        type,
        turn_id: issue.issue_id,
        resident_id: 'house',
        timestamp: nowIso(this.now),
        scope: 'owner',
        source: { kind: 'house', component: 'issue_manager' },
        data: { issue: clone({ ...issue, journal_state: 'durable' }) },
      });
      this.journalAvailable = true;
      this.lastJournalError = null;
      return true;
    } catch (error) {
      this.journalAvailable = false;
      this.lastJournalError = safeText(error?.message || String(error), 240);
      return false;
    }
  }

  async #persistIssue(issue, isNew = false) {
    const next = { ...issue, revision: (issue.revision || 0) + 1 };
    const persisted = await this.#publishIssue(isNew ? ISSUE_EVENT_OPENED : ISSUE_EVENT_UPDATED, next);
    next.journal_state = persisted ? 'durable' : 'unpersisted';
    this.activeIssues.set(next.issue_id, next);
    return next;
  }

  async #resolveIssue(issue, capturedAt) {
    const resolved = {
      ...issue,
      status: 'resolved',
      observed_status: 'healthy',
      owner_action_required: false,
      owner_action: null,
      resolved_at: capturedAt,
      last_seen_at: capturedAt,
      revision: (issue.revision || 0) + 1,
    };
    const persisted = await this.#publishIssue(ISSUE_EVENT_RESOLVED, resolved);
    if (!persisted) {
      this.activeIssues.set(issue.issue_id, {
        ...resolved,
        status: issue.status,
        last_observed_status: 'healthy',
        resolution_pending: true,
        journal_state: 'unpersisted',
      });
      return;
    }
    this.activeIssues.delete(issue.issue_id);
    this.recentResolved = [resolved, ...this.recentResolved.filter(item => item.issue_id !== resolved.issue_id)]
      .slice(0, 20);
  }

  async #observeSubsystem(subsystem, check, capturedAt) {
    const issueId = `health:${subsystem}`;
    const previous = this.activeIssues.get(issueId) || null;
    if (!check || typeof check.status !== 'string') return;
    if (check.status === 'healthy') {
      if (previous) await this.#resolveIssue(previous, capturedAt);
      return;
    }
    if (check.status === 'unknown') {
      // A missing probe is not evidence of recovery. Retain an existing issue,
      // but do not create owner alerts solely for unsupported telemetry.
      if (previous && previous.last_observed_status !== 'unknown') {
        await this.#persistIssue({
          ...previous,
          last_observed_status: 'unknown',
          last_seen_at: capturedAt,
          summary: 'The previous issue is still open, but this assessment could not verify its current state. Unknown is not treated as healthy.',
        });
      }
      return;
    }
    if (!ACTIVE_HEALTH_STATES.has(check.status)) return;

    const evidence = compactEvidence(subsystem, check);
    const ownerAction = ownerActionFor(subsystem, check, previous);
    const status = ownerAction ? 'owner_action_required'
      : check.status === 'isolated' ? 'isolated'
        : check.status === 'recovering' || previous?.remediation?.status === 'running'
          ? 'recovering' : 'open';
    const resourceDecision = this.getResourceDecision?.() || null;
    const next = {
      issue_id: issueId,
      source: 'host_health',
      subsystem,
      title: titleFor(subsystem),
      summary: summaryFor(subsystem, Boolean(ownerAction)),
      status,
      observed_status: check.status,
      severity: severityFor(subsystem, check, Boolean(ownerAction)),
      owner_action_required: Boolean(ownerAction),
      owner_action: ownerAction,
      first_seen_at: previous?.first_seen_at || capturedAt,
      last_seen_at: capturedAt,
      last_updated_at: previous?.last_updated_at || capturedAt,
      evidence,
      resource_policy: resourceDecision ? {
        mode: safeText(resourceDecision.mode, 40),
        reasons: Array.isArray(resourceDecision.reasons)
          ? resourceDecision.reasons.slice(0, 12).map(value => safeText(String(value), 120))
          : [],
      } : null,
      remediation: previous?.remediation || null,
      revision: previous?.revision || 0,
      journal_state: previous?.journal_state || 'unpersisted',
    };
    const changed = !previous ||
      previous.status !== next.status ||
      previous.observed_status !== next.observed_status ||
      previous.owner_action_required !== next.owner_action_required ||
      previous.owner_action !== next.owner_action ||
      (previous.journal_state !== 'durable' && this.eventBus?.publish) ||
      JSON.stringify(previous.evidence) !== JSON.stringify(next.evidence) ||
      JSON.stringify(previous.resource_policy) !== JSON.stringify(next.resource_policy);
    const issue = changed
      ? await this.#persistIssue({ ...next, last_updated_at: capturedAt }, !previous)
      : { ...previous, last_seen_at: capturedAt };
    this.activeIssues.set(issueId, issue);

    if (subsystem === 'storage' && evidence.filesystem.status === 'degraded' &&
        !issue.remediation && this.maintenanceRunbooks?.run &&
        issue.journal_state === 'durable') {
      await this.#runStorageCleanup(issue);
    }
  }

  async #runStorageCleanup(issue) {
    const startedAt = nowIso(this.now);
    const running = await this.#persistIssue({
      ...issue,
      status: 'recovering',
      summary: 'House is running its bounded allowlisted cleanup for expired disposable scratch. Durable files, memories, identity, work journals, and SQLite/WAL files are excluded.',
      remediation: {
        runbook_id: STORAGE_CLEANUP_RUNBOOK,
        status: 'running',
        started_at: startedAt,
      },
      last_updated_at: startedAt,
    });
    if (running.journal_state !== 'durable') return;

    let result;
    try {
      result = await this.maintenanceRunbooks.run(STORAGE_CLEANUP_RUNBOOK, { source: 'issue_manager' });
    } catch (error) {
      result = { success: false, status: 'failed', error: safeText(error?.message || String(error), 200) };
    }
    const completedAt = nowIso(this.now);
    const remediation = {
      runbook_id: STORAGE_CLEANUP_RUNBOOK,
      status: result?.success === true ? 'completed' : 'failed',
      started_at: startedAt,
      completed_at: completedAt,
      deleted_count: finite(result?.deleted_count) ?? 0,
      bytes_reclaimed: finite(result?.bytes_reclaimed) ?? 0,
      review_required_count: finite(result?.review_required_count) ?? 0,
      skipped_count: finite(result?.skipped_count) ?? 0,
      failed_count: finite(result?.failed_count) ?? 0,
      result_status: safeText(result?.status, 40),
      error: safeText(result?.error, 200),
    };
    const current = this.activeIssues.get(issue.issue_id) || running;
    await this.#persistIssue({
      ...current,
      remediation,
      status: 'recovering',
      summary: 'House completed its one-pass allowlisted cleanup and is waiting for the next health assessment to verify the filesystem. It will not repeat the cleanup or delete durable data.',
      last_updated_at: completedAt,
    });
  }

  async observeAssessment(report) {
    if (!report || typeof report !== 'object' || !report.checks || typeof report.checks !== 'object') {
      return this.getSnapshot();
    }
    const capturedAt = safeText(report.captured_at, 60) || nowIso(this.now);
    this.latestAssessmentAt = capturedAt;
    for (const subsystem of HEALTH_SUBSYSTEMS) {
      await this.#observeSubsystem(subsystem, report.checks[subsystem], capturedAt);
    }
    this.#pruneRecentFailures();
    return this.getSnapshot();
  }

  getSnapshot() {
    this.#pruneRecentFailures();
    const issues = [...this.activeIssues.values()]
      .sort((left, right) => {
        const order = { critical: 0, high: 1, warning: 2 };
        return (order[left.severity] ?? 3) - (order[right.severity] ?? 3) ||
          String(left.first_seen_at).localeCompare(String(right.first_seen_at));
      })
      .map(clone);
    const ownerActionCount = issues.filter(issue => issue.owner_action_required).length;
    return {
      schema_version: 1,
      manager: 'house',
      status: ownerActionCount ? 'owner_action_required'
        : issues.length ? 'managing' : this.historyComplete ? 'clear' : 'history_incomplete',
      is_started: this.isStarted,
      journal_available: this.journalAvailable,
      history_complete: this.historyComplete,
      latest_assessment_at: this.latestAssessmentAt,
      active_issue_count: issues.length,
      owner_action_required_count: ownerActionCount,
      issues,
      recently_resolved: this.recentResolved.map(clone),
      recent_runtime_failures: [...this.recentRuntimeFailures.values()].map(clone),
      coverage: {
        host_health_assessments: true,
        canonical_turn_failures: true,
        canonical_uncertain_turns: true,
        arbitrary_console_exceptions: false,
        note: 'House currently coordinates health-monitor transitions and canonical turn failure/uncertainty events. Unstructured console output is not parsed into repair decisions.',
      },
      last_journal_error: this.lastJournalError,
    };
  }
}
