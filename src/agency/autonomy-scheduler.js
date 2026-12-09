/**
 * House-owned resident autonomy scheduler.
 *
 * This is deliberately separate from inference admission and action scheduling:
 * it decides when an enabled resident receives a bounded opportunity to assess
 * their own House work. It does not keep an LLM running between opportunities.
 */
export class AutonomyScheduler {
  constructor(options = {}) {
    if (!options.storage || !options.api) {
      throw new TypeError('AutonomyScheduler requires House storage and API instances');
    }
    this.storage = options.storage;
    this.api = options.api;
    this.intervalMs = options.intervalMs ?? 30_000;
    this.now = options.now || (() => new Date());
    this.setIntervalFn = options.setIntervalFn || setInterval;
    this.clearIntervalFn = options.clearIntervalFn || clearInterval;
    this.timer = null;
    this.isRunning = false;
    this.isStopping = false;
    this.tickPromise = null;
    this.activeResidents = new Set();
    this.stopPromise = null;
    this.stopTimeoutMs = options.stopTimeoutMs ?? 15_000;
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
    // Startup only checks already-enabled residents whose durable wake time
    // has arrived. Enabling autonomy always schedules the first wake in future.
    void this.tick().catch(error => {
      console.error(`[Autonomy scheduler] Initial tick failed: ${error.message}`);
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
    // Stop future wakeups first. A tick already in progress remains owned by
    // this scheduler until its accepted cycle is cancelled or settles.
    this.isStopping = true;
    this.isRunning = false;
    if (this.timer) {
      this.clearIntervalFn(this.timer);
      this.timer = null;
    }

    const activeResidents = [...this.activeResidents];
    if (activeResidents.length > 0 && typeof this.api.cancelAgencyCycle === 'function') {
      const outcomes = await Promise.all(activeResidents.map(residentId =>
        this.#cancelActiveCycle(residentId),
      ));
      const failures = outcomes.filter(outcome => outcome?.success === false);
      if (failures.length > 0) {
        throw new AggregateError(
          failures.map(outcome => new Error(outcome.error || 'Autonomy cycle cancellation failed')),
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
    if (!this.isRunning || this.isStopping) return;
    if (this.tickPromise) return this.tickPromise;
    const operation = this.#runDueResidents();
    this.tickPromise = operation;
    try {
      return await operation;
    } finally {
      if (this.tickPromise === operation) this.tickPromise = null;
    }
  }

  async #runDueResidents() {
    const listed = this.storage.listResidents({ perPage: 1000 });
    const residents = Array.isArray(listed) ? listed : (listed?.data || []);
    const now = this.now();
    const nowMs = now.getTime();

    for (const resident of residents) {
      if (!this.isRunning || this.isStopping) break;
      if (!resident || resident.status !== 'active' || this.activeResidents.has(resident.id)) continue;

      const settings = this.storage.getResidentAutonomySettings(resident.id);
      if (!settings?.enabled || !settings.next_wake_at) continue;
      const dueAt = Date.parse(settings.next_wake_at);
      if (!Number.isFinite(dueAt) || dueAt > nowMs) continue;

      // Claim the wake durably before dispatch. A crash between claim and
      // dispatch may skip one opportunity, but cannot duplicate a model turn.
      const intervalMs = settings.interval_minutes * 60_000;
      const nextWakeAt = new Date(nowMs + intervalMs).toISOString();
      const claimed = {
        ...settings,
        last_wake_at: now.toISOString(),
        next_wake_at: nextWakeAt,
        last_status: 'starting',
        last_error: null,
      };
      this.storage.updateResidentAutonomySettings(resident.id, claimed);
      this.activeResidents.add(resident.id);

      try {
        const idempotencyKey = `autonomy:${resident.id}:${settings.next_wake_at}`;
        const result = await this.api.runAgencyCycle(
          resident.id,
          { timeout: settings.timeout_ms },
          {
            idempotency_key: idempotencyKey,
            source: 'autonomy',
            wake_reason: 'scheduled',
          },
        );
        const latest = this.storage.getResidentAutonomySettings(resident.id);
        const cycleStatus = result?.success ? (result.data?.status || 'completed') : 'failed';
        const cycleError = result?.data?.error || result?.error ||
          (cycleStatus === 'failed' ? 'Autonomy cycle did not complete' : null);
        this.storage.updateResidentAutonomySettings(resident.id, {
          ...latest,
          last_status: cycleStatus,
          last_error: cycleError,
        });
      } catch (error) {
        const latest = this.storage.getResidentAutonomySettings(resident.id);
        this.storage.updateResidentAutonomySettings(resident.id, {
          ...latest,
          last_status: 'failed',
          last_error: error.message,
        });
        console.error(`[Autonomy scheduler] Resident ${resident.id} cycle failed: ${error.message}`);
      } finally {
        this.activeResidents.delete(resident.id);
      }
    }
  }

  getStats() {
    return {
      running: this.isRunning,
      stopping: this.isStopping,
      tick_active: Boolean(this.tickPromise),
      active_residents: [...this.activeResidents],
      interval_ms: this.intervalMs,
    };
  }
}
