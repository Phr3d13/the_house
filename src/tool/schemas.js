/**
 * Tool Registration System Schemas
 * Defines the data model and validation for custom tools
 */

import { z } from 'zod';

/**
 * Tool Definition Schema
 * Represents a callable tool that residents can use
 */
export const ToolSchema = z.object({
  /**
   * Unique identifier for the tool
   * Format: tool-{uuid} or builtin-{name}
   */
  id: z.string().regex(/^tool-[a-f0-9-]+$/, 'Must be a valid UUID tool ID'),
  
  /**
   * Human-readable name of the tool
   * Used in prompts and UI
   */
  name: z.string().min(1, 'Tool name is required'),
  
  /**
   * Description of what the tool does
   * Used by the model to understand when to call the tool
   */
  description: z.string().min(10, 'Tool description must be at least 10 characters'),
  
  /**
   * Tool parameters in OpenAPI schema format
   * Defines the expected input structure
   */
  parameters: z.object({
    type: z.literal('object'),
    properties: z.record(z.any()),
    required: z.array(z.string()).optional()
  }).optional(),
  
  /**
   * Which residents are allowed to use this tool
   * null = all residents, array of resident IDs = specific residents only
   */
  allowedResidentIds: z.array(z.string()).nullable().optional(),
  
  /**
   * When the tool was created (ISO timestamp)
   */
  createdAt: z.string().optional(),
  
  /**
   * When the tool was last updated (ISO timestamp)
   */
  updatedAt: z.string().optional(),
  
  /**
   * Whether the tool is enabled
   */
  enabled: z.boolean().default(true)
});

/**
 * Tool Execution Result Schema
 * Standard format for tool execution results
 */
export const ToolResultSchema = z.object({
  /**
   * The tool that was executed
   */
  toolId: z.string(),
  
  /**
   * Success status
   */
  success: z.boolean(),
  
  /**
   * Result data (can be any serializable value)
   */
  data: z.any().optional(),
  
  /**
   * Error message if execution failed
   */
  error: z.string().optional(),
  
  /**
   * Execution timestamp (ISO)
   */
  executedAt: z.string(),
  
  /**
   * Execution duration in milliseconds
   */
  durationMs: z.number().optional()
});

/**
 * Tool Call Request Schema
 * Format for requesting tool execution
 */
export const ToolCallRequestSchema = z.object({
  /**
   * The tool ID to call
   */
  toolId: z.string(),
  
  /**
   * Tool arguments
   */
  arguments: z.record(z.any()).optional()
});

/**
 * Tool Call Result Schema
 * Format for tool call results in agent messages
 */
export const ToolCallResultSchema = z.object({
  /**
   * Tool call ID (matches the call)
   */
  toolCallId: z.string(),
  
  /**
   * Result data
   */
  content: z.string()
});

/**
 * Create tool input schema
 */
export const CreateToolInputSchema = z.object({
  name: z.string().min(1),
  description: z.string().min(10),
  parameters: z.object({
    type: z.literal('object'),
    properties: z.record(z.any()),
    required: z.array(z.string()).optional()
  }).optional(),
  allowedResidentIds: z.array(z.string()).nullable().optional(),
  enabled: z.boolean().optional()
});

/**
 * Update tool input schema
 */
export const UpdateToolInputSchema = z.object({
  name: z.string().min(1).optional(),
  description: z.string().min(10).optional(),
  parameters: z.object({
    type: z.literal('object'),
    properties: z.record(z.any()),
    required: z.array(z.string()).optional()
  }).optional(),
  allowedResidentIds: z.array(z.string()).nullable().optional(),
  enabled: z.boolean().optional()
});

/**
 * Parse and validate a tool definition
 * @param {Object} rawData - Raw tool data to validate
 * @returns {Object} - Validated tool object
 * @throws {Error} - If validation fails
 */
export function validateTool(rawData) {
  try {
    return ToolSchema.parse(rawData);
  } catch (error) {
    if (error instanceof z.ZodError) {
      throw new Error(`Tool validation failed: ${error.errors.map(e => e.message).join(', ')}`);
    }
    throw error;
  }
}

/**
 * Create a new tool definition
 * @param {Object} options - Tool options
 * @param {string} options.name - Tool name
 * @param {string} options.description - Tool description
 * @param {Object} options.parameters - Tool parameters (OpenAPI format)
 * @param {string[]} options.allowedResidentIds - Allowed resident IDs (null = all)
 * @param {boolean} options.enabled - Whether tool is enabled
 * @returns {Object} - Validated tool object
 */
export function createTool({
  name,
  description,
  parameters = { type: 'object', properties: {} },
  allowedResidentIds = null,
  enabled = true
}) {
  const now = new Date().toISOString();
  
  const tool = {
    id: `tool-${crypto.randomUUID()}`,
    name,
    description,
    parameters,
    allowedResidentIds,
    enabled,
    createdAt: now,
    updatedAt: now
  };
  
  return validateTool(tool);
}

/**
 * Create a builtin tool (for system-provided tools)
 * @param {string} name - Tool name
 * @param {string} description - Tool description
 * @param {Object} parameters - Tool parameters
 * @returns {Object} - Builtin tool definition
 */
export function createBuiltinTool(name, description, parameters = { type: 'object', properties: {} }) {
  return createTool({
    name: `builtin-${name}`,
    description,
    parameters,
    allowedResidentIds: null, // All residents can use builtin tools
    enabled: true
  });
}
