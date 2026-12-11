/**
 * Schedule Registry - Manages action schedules
 * Stores, retrieves, and validates schedules for residents
 */

import fs from 'fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'path';
import { fileURLToPath } from 'url';
import { validateSchedule, createSchedule, UpdateScheduleInputSchema } from './schemas.js';
import { cronMatchesDate } from './cron.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Schedule Registry
 * Manages action schedules for House residents
 */
export class ScheduleRegistry {
  /**
   * @param {Object} options - Registry options
   * @param {string} options.dataDir - Data directory for schedule storage
   */
  constructor(options = {}) {
    this.dataDir = options.dataDir || null;
    this.schedules = new Map(); // id -> schedule
    this.isInitialized = false;
  }

  /**
   * Initialize the registry
   * @param {string} dataDir - Data directory for schedule storage
   */
  async initialize(dataDir) {
    if (this.isInitialized) {
      console.log('Schedule registry is already initialized');
      return;
    }

    this.dataDir = dataDir;
    const schedulesDir = path.join(this.dataDir, 'schedules');

    // Create schedules directory
    await fs.mkdir(schedulesDir, { recursive: true, mode: 0o700 });

    // Load existing schedules
    await this.#loadSchedules();

    this.isInitialized = true;
    console.log(`Schedule registry initialized with ${this.schedules.size} schedules`);
  }

  /**
   * Load schedules from storage
   */
  async #loadSchedules() {
    if (!this.dataDir) {
      throw new Error('Data directory not set');
    }

    const schedulesDir = path.join(this.dataDir, 'schedules');

    try {
      const files = await fs.readdir(schedulesDir);

      for (const file of files) {
        if (!file.endsWith('.json')) continue;

        try {
          const filePath = path.join(schedulesDir, file);
          const content = await fs.readFile(filePath, 'utf8');
          const rawSchedule = JSON.parse(content);
          let schedule = validateSchedule(rawSchedule);
          if (schedule.lastTriggerStatus === 'running') {
            // A previous process exited after recording the trigger but before
            // persisting its outcome. Never replay a possibly mutating action.
            schedule = validateSchedule({
              ...schedule,
              lastTriggerStatus: 'uncertain',
              lastTriggerError: 'House restarted before the action outcome could be confirmed',
              updatedAt: new Date().toISOString(),
            });
            try {
              await this.#saveSchedule(schedule);
            } catch (error) {
              console.warn(`Failed to persist uncertain schedule state ${schedule.id}: ${error.message}`);
            }
          }
          this.schedules.set(schedule.id, schedule);
        } catch (error) {
          console.warn(`Failed to load schedule ${file}: ${error.message}`);
        }
      }
    } catch (error) {
      if (error.code !== 'ENOENT') {
        console.error('Error loading schedules:', error.message);
      }
    }
  }

  /**
   * Get all schedules
   * @returns {Array} Array of schedule definitions
   */
  getAllSchedules() {
    return Array.from(this.schedules.values());
  }

  /**
   * Get schedules for a resident
   * @param {string} residentId - Resident ID
   * @returns {Array} Array of resident's schedules
   */
  getSchedulesForResident(residentId) {
    return this.getAllSchedules().filter(s => s.residentId === residentId);
  }

  /**
   * Get a schedule by ID
   * @param {string} scheduleId - Schedule ID
   * @returns {Object|null} Schedule definition or null if not found
   */
  getSchedule(scheduleId) {
    return this.schedules.get(scheduleId) || null;
  }

  /**
   * Create a new schedule
   * @param {Object} scheduleData - Schedule data
   * @returns {Object} Created schedule definition
   */
  async createSchedule(scheduleData) {
    if (!this.isInitialized) {
      throw new Error('Schedule registry not initialized');
    }

    const schedule = createSchedule(scheduleData);

    await this.#saveSchedule(schedule);
    this.schedules.set(schedule.id, schedule);

    return schedule;
  }

  /**
   * Update an existing schedule
   * @param {string} scheduleId - Schedule ID
   * @param {Object} updates - Schedule updates
   * @returns {Object|null} Updated schedule or null if not found
   */
  async updateSchedule(scheduleId, updates) {
    if (!this.isInitialized) {
      throw new Error('Schedule registry not initialized');
    }

    const existing = this.schedules.get(scheduleId);
    if (!existing) {
      return null;
    }

    const safeUpdates = UpdateScheduleInputSchema.parse(updates);
    const updated = validateSchedule({
      ...existing,
      ...safeUpdates,
      id: existing.id,
      createdAt: existing.createdAt,
      updatedAt: new Date().toISOString(),
    });

    await this.#saveSchedule(updated);
    this.schedules.set(scheduleId, updated);

    return updated;
  }

  /**
   * Delete a schedule
   * @param {string} scheduleId - Schedule ID
   * @returns {boolean} True if schedule was deleted
   */
  async deleteSchedule(scheduleId) {
    if (!this.isInitialized) {
      throw new Error('Schedule registry not initialized');
    }

    if (!this.schedules.has(scheduleId)) {
      return false;
    }

    await this.#deleteScheduleFile(scheduleId);
    this.schedules.delete(scheduleId);

    return true;
  }

  /**
   * Enable or disable a schedule
   * @param {string} scheduleId - Schedule ID
   * @param {boolean} enabled - Whether to enable the schedule
   * @returns {Object|null} Updated schedule or null if not found
   */
  async setScheduleEnabled(scheduleId, enabled) {
    return this.updateSchedule(scheduleId, { enabled });
  }

  /**
   * Persist a trigger lease before executing the action. This makes a crash
   * distinguishable from a trigger that was never started.
   */
  async beginTrigger(scheduleId, triggerId, { requireEnabled = false } = {}) {
    if (!this.isInitialized) throw new Error('Schedule registry not initialized');
    const schedule = this.schedules.get(scheduleId);
    if (!schedule) return { accepted: false, reason: 'schedule_not_found' };
    if (requireEnabled && !schedule.enabled) {
      return { accepted: false, reason: 'schedule_disabled' };
    }
    if (['running', 'uncertain'].includes(schedule.lastTriggerStatus)) {
      return { accepted: false, reason: 'schedule_outcome_uncertain' };
    }
    const now = new Date().toISOString();
    const updated = validateSchedule({
      ...schedule,
      triggerCount: schedule.triggerCount + 1,
      lastTriggeredAt: now,
      lastTriggerId: triggerId,
      lastTriggerStatus: 'running',
      lastTriggerStartedAt: now,
      lastTriggerError: null,
      updatedAt: now,
    });
    await this.#saveSchedule(updated);
    this.schedules.set(scheduleId, updated);
    return { accepted: true, schedule: updated };
  }

  /**
   * Persist the known outcome of the matching trigger lease.
   */
  async completeTrigger(scheduleId, triggerId, result) {
    const schedule = this.schedules.get(scheduleId);
    if (!schedule || schedule.lastTriggerId !== triggerId ||
        schedule.lastTriggerStatus !== 'running') return null;
    const now = new Date().toISOString();
    const failed = result?.success === false;
    const updated = validateSchedule({
      ...schedule,
      lastTriggeredAt: now,
      lastTriggerStatus: failed ? 'failed' : 'completed',
      lastTriggerError: failed
        ? String(result?.error || 'Scheduled action reported failure').slice(0, 2000)
        : null,
      updatedAt: now,
    });
    await this.#saveSchedule(updated);
    this.schedules.set(scheduleId, updated);
    return updated;
  }

  /**
   * Persist an action exception. If this write also fails, the durable
   * 'running' state is converted to 'uncertain' on the next process start.
   */
  async failTrigger(scheduleId, triggerId, error) {
    const schedule = this.schedules.get(scheduleId);
    if (!schedule || schedule.lastTriggerId !== triggerId ||
        schedule.lastTriggerStatus !== 'running') return null;
    const now = new Date().toISOString();
    const updated = validateSchedule({
      ...schedule,
      lastTriggeredAt: now,
      lastTriggerStatus: 'failed',
      lastTriggerError: String(error?.message || error || 'Scheduled action failed').slice(0, 2000),
      updatedAt: now,
    });
    await this.#saveSchedule(updated);
    this.schedules.set(scheduleId, updated);
    return updated;
  }

  /**
   * Increment trigger count
   * @param {string} scheduleId - Schedule ID
   */
  async incrementTriggerCount(scheduleId) {
    const schedule = this.schedules.get(scheduleId);
    if (!schedule) {
      return;
    }

    const updated = validateSchedule({
      ...schedule,
      triggerCount: schedule.triggerCount + 1,
      lastTriggeredAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });

    await this.#saveSchedule(updated);
    this.schedules.set(scheduleId, updated);
  }

  /**
   * Check if a schedule is due to trigger
   * @param {Object} schedule - Schedule definition
   * @param {Date} now - Current time
   * @returns {boolean} True if schedule should trigger
   */
  isScheduleDue(schedule, now = new Date()) {
    if (!schedule.enabled ||
        ['running', 'failed', 'uncertain'].includes(schedule.lastTriggerStatus)) {
      return false;
    }

    if (schedule.expiresAt && new Date(schedule.expiresAt) < now) {
      return false;
    }

    if (schedule.triggerType === 'once') {
      const triggerTime = new Date(schedule.trigger);
      return triggerTime <= now && !schedule.lastTriggeredAt;
    }

    if (schedule.triggerType === 'recurring') {
      // Evaluate the documented five-field UTC cron expression. A schedule
      // may fire at most once in a matching UTC minute, including after a
      // restart or a delayed scheduler tick.
      const minuteStart = Math.floor(now.getTime() / 60000) * 60000;
      const lastTrigger = schedule.lastTriggeredAt ? Date.parse(schedule.lastTriggeredAt) : NaN;
      if (Number.isFinite(lastTrigger) && lastTrigger >= minuteStart) return false;
      return cronMatchesDate(schedule.trigger, now);
    }

    return false;
  }

  /**
   * Get schedules that are due to trigger
   * @param {Date} now - Current time
   * @returns {Array} Array of schedules that should trigger
   */
  getDueSchedules(now = new Date()) {
    return this.getAllSchedules().filter(schedule => this.isScheduleDue(schedule, now));
  }

  /**
   * Save a schedule to storage
   * @param {Object} schedule - Schedule definition
   */
  async #saveSchedule(schedule) {
    if (!this.dataDir) {
      throw new Error('Data directory not set');
    }

    const schedulesDir = path.join(this.dataDir, 'schedules');
    const filePath = path.join(schedulesDir, `${schedule.id}.json`);
    const temporary = `${filePath}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(temporary, JSON.stringify(schedule, null, 2), { mode: 0o600, flag: 'wx' });
      await fs.rename(temporary, filePath);
    } catch (error) {
      await fs.rm(temporary, { force: true }).catch(() => {});
      throw error;
    }
  }

  /**
   * Delete a schedule file from storage
   * @param {string} scheduleId - Schedule ID
   */
  async #deleteScheduleFile(scheduleId) {
    if (!this.dataDir) {
      throw new Error('Data directory not set');
    }

    const filePath = path.join(this.dataDir, 'schedules', `${scheduleId}.json`);

    try {
      await fs.unlink(filePath);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }

  /**
   * Get statistics
   * @returns {Object} Schedule statistics
   */
  getStats() {
    const stats = {
      total: this.schedules.size,
      byResident: {},
      enabled: 0,
      disabled: 0,
      byTriggerType: {
        once: 0,
        recurring: 0
      }
    };

    for (const schedule of this.schedules.values()) {
      // Count by resident
      stats.byResident[schedule.residentId] = (stats.byResident[schedule.residentId] || 0) + 1;

      // Count by enabled status
      if (schedule.enabled) {
        stats.enabled++;
      } else {
        stats.disabled++;
      }

      // Count by trigger type
      if (schedule.triggerType === 'once') {
        stats.byTriggerType.once++;
      } else if (schedule.triggerType === 'recurring') {
        stats.byTriggerType.recurring++;
      }
    }

    return stats;
  }
}

// Export singleton instance
export const scheduleRegistry = new ScheduleRegistry();
