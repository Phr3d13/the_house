/**
 * Action Scheduling System Schemas
 * Defines the data model and validation for scheduled actions
 */

import { z } from 'zod';
import { isValidCronExpression } from './cron.js';

/**
 * Action Schedule Schema
 * Represents a scheduled action that can be triggered at a future time
 */
export const ActionScheduleSchema = z.object({
  /**
   * Unique identifier for the schedule
   */
  id: z.string().regex(/^schedule-[a-f0-9-]+$/, 'Must be a valid UUID schedule ID'),
  
  /**
   * The resident ID that owns this schedule
   */
  residentId: z.string(),
  
  /**
   * Human-readable name for the schedule
   */
  name: z.string().min(1, 'Schedule name is required'),
  
  /**
   * Description of what the schedule does
   */
  description: z.string().optional(),
  
  /**
   * Trigger type: 'once' or 'recurring'
   */
  triggerType: z.enum(['once', 'recurring']),
  
  /**
   * Trigger specification
   * - 'once': ISO timestamp for when to trigger
   * - 'recurring': Cron expression (5-field UTC format)
   */
  trigger: z.string(),
  
  /**
   * Action to execute when triggered
   */
  action: z.object({
    /**
     * Action type: 'send-message', 'call-tool', 'http-request', 'custom'
     */
    type: z.string(),
    
    /**
     * Action payload (varies by type)
     */
    payload: z.record(z.string(), z.any())
  }),
  
  /**
   * Whether the schedule is active
   */
  enabled: z.boolean().default(true),
  
  /**
   * When the schedule was created (ISO timestamp)
   */
  createdAt: z.string().optional(),
  
  /**
   * When the schedule was last updated (ISO timestamp)
   */
  updatedAt: z.string().optional(),
  
  /**
   * When the schedule was last triggered (ISO timestamp)
   */
  lastTriggeredAt: z.string().optional(),

  /**
   * Durable execution state. A process restart while running is converted
   * to uncertain and is never replayed automatically.
   */
  lastTriggerId: z.string().optional(),
  lastTriggerStatus: z.enum(['running', 'completed', 'failed', 'uncertain']).optional(),
  lastTriggerStartedAt: z.string().optional(),
  lastTriggerError: z.string().max(2000).nullable().optional(),

  /**
   * Number of times the schedule has been triggered
   */
  triggerCount: z.number().default(0),
  
  /**
   * Optional expiration time (ISO timestamp)
   */
  expiresAt: z.string().optional(),
  
  /**
   * Reserved for future timezone-aware scheduling. Recurring expressions are
   * currently evaluated in UTC; this field does not change their timezone.
   */
  timezone: z.string().optional()
}).superRefine((schedule, context) => {
  if (schedule.triggerType === 'recurring' && !isValidCronExpression(schedule.trigger)) {
    context.addIssue({ code: 'custom', path: ['trigger'], message: 'Recurring schedules require a valid five-field UTC cron expression' });
  }
  if (schedule.triggerType === 'once' && Number.isNaN(Date.parse(schedule.trigger))) {
    context.addIssue({ code: 'custom', path: ['trigger'], message: 'One-time schedules require a valid date/time' });
  }
});

/**
 * Action Payload Schemas
 */
export const ActionPayloadSchemas = {
  /**
   * Send message to resident
   */
  'send-message': z.object({
    message: z.string(),
    role: z.enum(['user', 'assistant', 'system']).default('user'),
    conversationId: z.string().optional()
  }),
  
  /**
   * Call a tool
   */
  'call-tool': z.object({
    toolId: z.string(),
    arguments: z.record(z.string(), z.any()).optional()
  }),
  
  /**
   * HTTP request
   */
  'http-request': z.object({
    url: z.string().url(),
    method: z.enum(['GET', 'POST', 'PUT', 'DELETE', 'PATCH']).default('GET'),
    headers: z.record(z.string(), z.string()).optional(),
    body: z.record(z.string(), z.any()).or(z.string()).optional()
  }),
  
  /**
   * Custom action (Node.js code)
   */
  'custom': z.object({
    code: z.string(), // JavaScript code to execute
    description: z.string().optional()
  })
};

/**
 * Create schedule input schema
 */
export const CreateScheduleInputSchema = z.object({
  residentId: z.string(),
  name: z.string().min(1),
  description: z.string().optional(),
  triggerType: z.enum(['once', 'recurring']),
  trigger: z.string(),
  action: z.object({
    type: z.string(),
    payload: z.record(z.string(), z.any())
  }),
  enabled: z.boolean().optional(),
  expiresAt: z.string().optional(),
  timezone: z.string().optional()
});

/**
 * Update schedule input schema
 */
export const UpdateScheduleInputSchema = z.object({
  name: z.string().min(1).optional(),
  description: z.string().optional(),
  trigger: z.string().optional(),
  action: z.object({
    type: z.string(),
    payload: z.record(z.string(), z.any())
  }).optional(),
  enabled: z.boolean().optional(),
  expiresAt: z.string().optional(),
  timezone: z.string().optional()
});

/**
 * Parse and validate a schedule
 * @param {Object} rawData - Raw schedule data to validate
 * @returns {Object} Validated schedule object
 * @throws {Error} If validation fails
 */
export function validateSchedule(rawData) {
  try {
    return ActionScheduleSchema.parse(rawData);
  } catch (error) {
    if (error instanceof z.ZodError) {
      throw new Error(`Schedule validation failed: ${error.issues.map(e => e.message).join(', ')}`);
    }
    throw error;
  }
}

/**
 * Create a new schedule
 * @param {Object} options - Schedule options
 * @returns {Object} Validated schedule object
 */
export function createSchedule(options) {
  const input = CreateScheduleInputSchema.parse(options);
  const now = new Date().toISOString();

  // Schedule identity and execution history are House-owned. Only fields in
  // the create schema may come from the API caller.
  const schedule = {
    id: `schedule-${crypto.randomUUID()}`,
    createdAt: now,
    updatedAt: now,
    triggerCount: 0,
    enabled: true,
    ...input,
  };

  return validateSchedule(schedule);
}

/**
 * Validate an action payload based on action type
 * @param {string} actionType - Action type
 * @param {Object} payload - Action payload
 * @returns {Object} Validated payload
 */
export function validateActionPayload(actionType, payload) {
  const schema = ActionPayloadSchemas[actionType];
  if (!schema) {
    throw new Error(`Unknown action type: ${actionType}`);
  }
  
  return schema.parse(payload);
}
