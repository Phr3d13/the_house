/**
 * Action Scheduler - Triggers scheduled actions
 * Manages the timing and execution of scheduled tasks
 */

import { scheduleRegistry } from './registry.js';
import { toolExecutor } from '../tool/executor.js';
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
    this.runtime = options.runtime || null;
    this.isRunning = false;
    this.checkInterval = null;
    this.checkIntervalMs = 60000; // Check every minute by default
    this.activeSchedules = new Map(); // Track running schedules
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
    this.checkIntervalMs = options.checkIntervalMs || this.checkIntervalMs;

    // Initialize dependencies
    if (this.toolExecutor && typeof this.toolExecutor.initialize === 'function') {
      await this.toolExecutor.initialize();
    }

    this.isRunning = true;
    console.log(`Action scheduler initialized (check interval: ${this.checkIntervalMs}ms)`);

    // Start checking for due schedules
    this.#startChecking();
  }

  /**
   * Stop the scheduler
   */
  async stop() {
    if (!this.isRunning) {
      return;
    }

    this.isRunning = false;

    if (this.checkInterval) {
      clearInterval(this.checkInterval);
      this.checkInterval = null;
    }

    console.log('Action scheduler stopped');
  }

  /**
   * Start the check loop
   */
  #startChecking() {
    this.checkInterval = setInterval(() => {
      this.#checkForDueSchedules();
    }, this.checkIntervalMs);

    // Also check once immediately
    this.#checkForDueSchedules();
  }

  /**
   * Check for schedules that are due to trigger
   */
  async #checkForDueSchedules() {
    if (!scheduleRegistry.isInitialized) {
      return;
    }

    const now = new Date();
    const dueSchedules = scheduleRegistry.getDueSchedules(now);

    for (const schedule of dueSchedules) {
      try {
        await this.#triggerSchedule(schedule);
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
    console.log(`Manually triggering schedule: ${schedule.name} (${schedule.id})`);

    // Execute the action
    const result = await this.#executeAction(schedule.action, schedule.residentId);

    // Update schedule stats
    await scheduleRegistry.incrementTriggerCount(schedule.id);

    return result;
  }

  /**
   * Internal: Trigger a schedule (used by the scheduler loop)
   * @param {Object} schedule - Schedule to trigger
   */
  async #triggerSchedule(schedule) {
    console.log(`Triggering schedule: ${schedule.name} (${schedule.id})`);

    // Execute the action
    const result = await this.#executeAction(schedule.action, schedule.residentId);

    // Update schedule stats
    await scheduleRegistry.incrementTriggerCount(schedule.id);

    return result;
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
  async #executeSendMessage(payload, residentId = null) {
    if (!this.runtime) {
      return {
        success: false,
        error: 'Runtime not available for sending messages'
      };
    }

    try {
      // Validate payload
      validateActionPayload('send-message', payload);

      // Send message to the resident
      const result = await this.runtime.sendMessage(
        residentId,
        payload.message,
        payload.role,
        { conversationId: payload.conversationId }
      );

      return {
        success: true,
        data: result,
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
   * Execute call-tool action
   * @param {Object} payload - Tool call payload
   * @param {string} residentId - Resident ID
   * @returns {Object} Result
   */
  async #executeCallTool(payload, residentId = null) {
    try {
      // Validate payload
      validateActionPayload('call-tool', payload);

      // Execute the tool
      const result = await this.toolExecutor.executeTool(
        payload.toolId,
        payload.arguments || {},
        payload.residentId || residentId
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
  async #executeHttpRequest(payload) {
    try {
      // Validate payload
      validateActionPayload('http-request', payload);

      const { url, method = 'GET', headers = {}, body } = payload;

      const response = await fetch(url, {
        method,
        headers,
        body: body ? JSON.stringify(body) : undefined
      });

      const data = await response.json();

      return {
        success: response.ok,
        data: {
          status: response.status,
          statusText: response.statusText,
          headers: Object.fromEntries(response.headers.entries()),
          body: data
        },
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
   * Execute custom JavaScript code
   * @param {Object} payload - Custom action payload
   * @returns {Object} Result
   */
  async #executeCustom(payload) {
    try {
      // Validate payload
      validateActionPayload('custom', payload);

      const { code } = payload;

      // Create a sandboxed execution context
      // Note: This is a simplified implementation - in production,
      // you'd want to use a proper sandbox (like Node.js vm module)
      const result = await this.#executeInSandbox(code);

      return {
        success: true,
        data: result,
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
   * Execute code in a sandboxed context
   * @param {string} code - JavaScript code to execute
   * @returns {any} Result of code execution
   */
  async #executeInSandbox(code) {
    // Create a function from the code
    // This is still not fully sandboxed - use with caution
    const asyncFunction = new Function('context', `
      "use strict";
      ${code}
    `);

    const context = {
      console,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      Date,
      Promise,
      // Add other safe globals as needed
    };

    return await asyncFunction(context);
  }

  /**
   * Create a new schedule
   * @param {Object} scheduleData - Schedule data
   * @returns {Object} Created schedule
   */
  async createSchedule(scheduleData) {
    return scheduleRegistry.createSchedule(scheduleData);
  }

  /**
   * Update an existing schedule
   * @param {string} scheduleId - Schedule ID
   * @param {Object} updates - Schedule updates
   * @returns {Object|null} Updated schedule or null if not found
   */
  async updateSchedule(scheduleId, updates) {
    return scheduleRegistry.updateSchedule(scheduleId, updates);
  }

  /**
   * Delete a schedule
   * @param {string} scheduleId - Schedule ID
   * @returns {boolean} True if schedule was deleted
   */
  async deleteSchedule(scheduleId) {
    return scheduleRegistry.deleteSchedule(scheduleId);
  }

  /**
   * Get all schedules
   * @returns {Array} Array of schedules
   */
  getAllSchedules() {
    return scheduleRegistry.getAllSchedules();
  }

  /**
   * Get schedules for a resident
   * @param {string} residentId - Resident ID
   * @returns {Array} Array of resident's schedules
   */
  getSchedulesForResident(residentId) {
    return scheduleRegistry.getSchedulesForResident(residentId);
  }

  /**
   * Get scheduler statistics
   * @returns {Object} Scheduler statistics
   */
  getStats() {
    return {
      ...scheduleRegistry.getStats(),
      isRunning: this.isRunning,
      checkIntervalMs: this.checkIntervalMs
    };
  }
}

// Export singleton instance
export const actionScheduler = new ActionScheduler();
