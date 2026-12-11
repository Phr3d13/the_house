/**
 * Action Scheduler - Triggers scheduled actions
 * Manages the timing and execution of scheduled tasks
 */

import { randomUUID } from 'node:crypto';
import { toolExecutor } from '../tool/executor.js';
import { scheduleRegistry } from './registry.js';
import { validateActionPayload } from './schemas.js';

/**
 * Action Scheduler
 * Manages and triggers scheduled actions for House residents
 */
export class ActionScheduler {
  /**
   * @param {Object} options - Scheduler options
   * @param {Object} options.toolExecutor - Tool executor instance
   * @param {Object} options.runtime - Runtime instance for sending messages
   */
  constructor(options = {}) {
    this.toolExecutor = options.toolExecutor || toolExecutor;
    this.scheduleRegistry = options.scheduleRegistry || scheduleRegistry;
    this.runtime = options.runtime || null;
    this.isRunning = false;
    this.checkInterval = null;
    this.checkIntervalMs = 60000; // Check every minute by default
    this.activeSchedules = new Map(); // Track running schedules
    this.activeOperations = new Set(); // Work that must drain before storage closes
    this.checkPromise = null;
    this.isStopping = false;
  }

  /**
   * Initialize the scheduler
   * @param {Object} options - Scheduler options
   */
  async initialize(options = {}) {
    if (this.isRunning) {
      console.log('Action scheduler is already running');
      return;
    }

    this.runtime = options.runtime || this.runtime;
    this.isStopping = false;
    this.checkIntervalMs = options.checkIntervalMs || this.checkIntervalMs;

    this.isRunning = true;
    console.log(`Action scheduler initialized (check interval: ${this.checkIntervalMs}ms)`);

    // Start checking for due schedules
    this.#startChecking();
  }

  /**
   * Stop the scheduler
   */
  async stop() {
    this.isStopping = true;
    this.isRunning = false;

    if (this.checkInterval) {
      clearInterval(this.checkInterval);
      this.checkInterval = null;
    }

    // A timer callback or manually triggered schedule may already be using
    // House storage/runtime. Do not close those resources until it has settled.
    if (this.activeOperations.size > 0) {
      let timeout;
      try {
        await Promise.race([
          Promise.allSettled(Array.from(this.activeOperations)),
          new Promise((_, reject) => {
            timeout = setTimeout(
              () => reject(new Error('Action scheduler shutdown blocked: active scheduled work did not drain within 10000ms')),
              10000,
            );
          }),
        ]);
      } finally {
        clearTimeout(timeout);
      }
    }

    if (this.activeOperations.size > 0) {
      throw new Error('Action scheduler shutdown blocked: scheduled work remains active');
    }
    console.log('Action scheduler stopped');
  }

  #trackOperation(operation) {
    const promise = Promise.resolve().then(operation);
    this.activeOperations.add(promise);
    promise.then(
      () => this.activeOperations.delete(promise),
      () => this.activeOperations.delete(promise),
    );
    return promise;
  }

  #runScheduledCheck() {
    if (!this.isRunning || this.isStopping) return Promise.resolve();
    if (this.checkPromise) return this.checkPromise;
    const promise = this.#trackOperation(() => this.#checkForDueSchedules());
    this.checkPromise = promise;
    promise.then(
      () => { if (this.checkPromise === promise) this.checkPromise = null; },
      () => { if (this.checkPromise === promise) this.checkPromise = null; },
    );
    return promise;
  }

  /**
   * Start the check loop
   */
  #startChecking() {
    this.checkInterval = setInterval(() => {
      void this.#runScheduledCheck().catch(error => console.error(`[Action scheduler] Scheduled check failed: ${error.message}`));
    }, this.checkIntervalMs);

    // Also check once immediately
    void this.#runScheduledCheck().catch(error => console.error(`[Action scheduler] Initial scheduled check failed: ${error.message}`));
  }

  /**
   * Check for schedules that are due to trigger
   */
  async #checkForDueSchedules() {
    if (!this.scheduleRegistry?.isInitialized) {
      return;
    }

    const now = new Date();
    const dueSchedules = this.scheduleRegistry.getDueSchedules(now);

    for (const schedule of dueSchedules) {
      if (!this.isRunning || this.isStopping) break;
      try {
        await this.#triggerSchedule(schedule, { manual: false });
      } catch (error) {
        console.error(`Error triggering schedule ${schedule.id}: ${error.message}`);
      }
    }
  }

  /**
   * Manually trigger a schedule
   * @param {Object} schedule - Schedule to trigger
   * @returns {Object} Trigger result
   */
  async triggerSchedule(schedule) {
    if (this.isStopping) throw new Error('Action scheduler is stopping and cannot accept new work');
    return this.#trackOperation(() => this.#triggerSchedule(schedule, { manual: true }));
  }

  /**
   * Internal: Trigger a schedule (used by the scheduler loop)
   * @param {Object} schedule - Schedule to trigger
   */
  async #triggerSchedule(schedule, { manual = false } = {}) {
    const scheduleId = String(schedule?.id || '');
    if (!scheduleId) throw new TypeError('A schedule ID is required');
    if (this.activeSchedules.has(scheduleId)) {
      return {
        success: false,
        code: 'SCHEDULE_ALREADY_RUNNING',
        error: 'This schedule already has an execution in progress',
        executedAt: new Date().toISOString(),
      };
    }

    const operation = (async () => {
      const triggerId = randomUUID();
      const begun = await this.scheduleRegistry.beginTrigger(scheduleId, triggerId, { requireEnabled: !manual });
      if (!begun?.accepted) {
        return {
          success: false,
          code: begun?.reason === 'schedule_outcome_uncertain'
            ? 'SCHEDULE_OUTCOME_UNCERTAIN' : 'SCHEDULE_NOT_TRIGGERABLE',
          error: begun?.reason === 'schedule_outcome_uncertain'
            ? 'The previous trigger outcome is uncertain; House will not replay this schedule automatically'
            : 'The schedule could not be started',
          executedAt: new Date().toISOString(),
        };
      }
      const executionSchedule = begun.schedule || schedule;
      console.log(`Triggering schedule: ${executionSchedule.name} (${executionSchedule.id})`);
      try {
        const result = await this.#executeAction(executionSchedule.action, executionSchedule.residentId);
        const persisted = await this.scheduleRegistry.completeTrigger(scheduleId, triggerId, result);
        if (!persisted) throw new Error('Schedule trigger outcome could not be durably associated with its execution');
        return result;
      } catch (error) {
        try {
          await this.scheduleRegistry.failTrigger(scheduleId, triggerId, error);
        } catch (persistenceError) {
          console.error(`Failed to persist schedule failure for ${scheduleId}: ${persistenceError.message}`);
        }
        throw error;
      }
    })();
    this.activeSchedules.set(scheduleId, operation);
    try {
      return await operation;
    } finally {
      if (this.activeSchedules.get(scheduleId) === operation) {
        this.activeSchedules.delete(scheduleId);
      }
    }
  }

  /**
   * Execute an action
   * @param {Object} action - Action to execute
   * @param {string} residentId - Resident ID (for permissions)
   * @returns {Object} Action result
   */
  async #executeAction(action, residentId = null) {
    const actionType = action.type;

    switch (actionType) {
      case 'send-message':
        return await this.#executeSendMessage(action.payload, residentId);

      case 'call-tool':
        return await this.#executeCallTool(action.payload, residentId);

      case 'http-request':
        return await this.#executeHttpRequest(action.payload);

      case 'custom':
        return await this.#executeCustom(action.payload);

      default:
        return {
          success: false,
          error: `Unknown action type: ${actionType}`
        };
    }
  }

  /**
   * Execute send-message action
   * @param {Object} payload - Message payload
   * @param {string} residentId - Resident ID
   * @returns {Object} Result
   */
  async #executeSendMessage() {
    // Direct runtime sends bypass House's durable conversation-turn ledger.
    // Re-enable only through a House-owned message dispatcher that records
    // idempotency, lifecycle, and canonical conversation history.
    return {
      success: false,
      error: 'Scheduled send-message actions are disabled until they use the canonical House conversation pipeline',
      executedAt: new Date().toISOString(),
    };
  }

  async #executeCallTool(payload, residentId = null) {
    try {
      // Validate payload
      validateActionPayload('call-tool', payload);

      // Execute the tool
      const result = await this.toolExecutor.executeTool(
        payload.toolId,
        payload.arguments || {},
        residentId
      );

      return {
        success: result.success,
        data: result.data,
        error: result.error,
        executedAt: new Date().toISOString()
      };
    } catch (error) {
      return {
        success: false,
        error: error.message,
        executedAt: new Date().toISOString()
      };
    }
  }

  /**
   * Execute HTTP request action
   * @param {Object} payload - HTTP request payload
   * @returns {Object} Result
   */
  async #executeHttpRequest() {
    // Arbitrary fetch() permits SSRF and access to local/private network
    // services. Re-enable only behind an explicit resident-scoped network
    // capability with destination validation and redirect/DNS protections.
    return {
      success: false,
      error: 'HTTP request actions are disabled until a capability-scoped network policy is implemented',
      executedAt: new Date().toISOString(),
    };
  }

  async #executeCustom() {
    // Resident- or owner-supplied JavaScript is not a security boundary.
    // Keep the legacy action type recognizable, but refuse execution until a
    // separately designed, capability-scoped sandbox exists.
    return {
      success: false,
      error: 'Custom JavaScript actions are disabled: no secure execution sandbox is available.',
      executedAt: new Date().toISOString()
    };
  }

  /**
   * Create a new schedule
   * @param {Object} scheduleData - Schedule data
   * @returns {Object} Created schedule
   */
  async createSchedule(scheduleData) {
    return this.scheduleRegistry.createSchedule(scheduleData);
  }

  /**
   * Update an existing schedule
   * @param {string} scheduleId - Schedule ID
   * @param {Object} updates - Schedule updates
   * @returns {Object|null} Updated schedule or null if not found
   */
  async updateSchedule(scheduleId, updates) {
    return this.scheduleRegistry.updateSchedule(scheduleId, updates);
  }

  /**
   * Delete a schedule
   * @param {string} scheduleId - Schedule ID
   * @returns {boolean} True if schedule was deleted
   */
  async deleteSchedule(scheduleId) {
    return this.scheduleRegistry.deleteSchedule(scheduleId);
  }

  /**
   * Get all schedules
   * @returns {Array} Array of schedules
   */
  getAllSchedules() {
    return this.scheduleRegistry.getAllSchedules();
  }

  /**
   * Get schedules for a resident
   * @param {string} residentId - Resident ID
   * @returns {Array} Array of resident's schedules
   */
  getSchedulesForResident(residentId) {
    return this.scheduleRegistry.getSchedulesForResident(residentId);
  }

  /**
   * Get scheduler statistics
   * @returns {Object} Scheduler statistics
   */
  getStats() {
    return {
      ...this.scheduleRegistry.getStats(),
      isRunning: this.isRunning,
      checkIntervalMs: this.checkIntervalMs
    };
  }
}

// Export singleton instance
export const actionScheduler = new ActionScheduler();
