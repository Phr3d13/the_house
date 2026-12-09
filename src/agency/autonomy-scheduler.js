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
    this.isStopping = true;
    this.isRunning = false;
    if (this.timer) {
      this.clearIntervalFn(this.timer);
      this.timer = null;
    }
    if (this.tickPromise) await this.tickPromise;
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
