/**
 * Tool Executor - Executes registered tools
 * Handles the runtime execution of tool calls from residents
 */

import { ToolResultSchema } from './schemas.js';

/**
 * Built-in tools that are always available
 */
export const builtinTools = {
  /**
   * Get the current date and time
   */
  datetime: {
    name: 'builtin-datetime',
    description: 'Returns the current date and time in ISO format',
    parameters: { type: 'object', properties: {} },
    execute: async () => {
      return {
        success: true,
        data: new Date().toISOString(),
        executedAt: new Date().toISOString()
      };
    }
  },

  /**
   * Get system information
   */
  systemInfo: {
    name: 'builtin-system-info',
    description: 'Returns system information (Node.js version, platform, memory usage)',
    parameters: { type: 'object', properties: {} },
    execute: async () => {
      const memUsage = process.memoryUsage();
      return {
        success: true,
        data: {
          nodeVersion: process.version,
          platform: process.platform,
          arch: process.arch,
          memoryUsage: {
            rss: memUsage.rss,
            heapTotal: memUsage.heapTotal,
            heapUsed: memUsage.heapUsed,
            external: memUsage.external
          }
        },
        executedAt: new Date().toISOString()
      };
    }
  },

  /**
   * Log a message to the console
   */
  log: {
    name: 'builtin-log',
    description: 'Logs a message to the console with optional level',
    parameters: {
      type: 'object',
      properties: {
        message: { type: 'string', description: 'Message to log' },
        level: { type: 'string', enum: ['debug', 'info', 'warn', 'error'], description: 'Log level' }
      },
      required: ['message']
    },
    execute: async ({ message, level = 'info' }) => {
      const logger = console[level] || console.info;
      logger(message);
      return {
        success: true,
        data: `Logged at ${level}: ${message}`,
        executedAt: new Date().toISOString()
      };
    }
  }
};

/**
 * Tool Executor
 * Executes tool calls for residents
 */
export class ToolExecutor {
  /**
   * @param {Object} options - Executor options
   * @param {Object} options.toolRegistry - Tool registry instance
   */
  constructor(options = {}) {
    this.toolRegistry = options.toolRegistry || null;
    this.executedTools = new Map(); // Track execution history
  }

  /**
   * Initialize the executor
   * @param {Object} toolRegistry - Tool registry instance
   */
  async initialize(toolRegistry) {
    this.toolRegistry = toolRegistry;
    console.log('Tool executor initialized');
  }

  /**
   * Get a tool by ID (builtin or registered)
   * @param {string} toolId - Tool ID
   * @returns {Object|null} Tool definition with execute function or null
   */
  getTool(toolId) {
    // Check builtin tools first
    if (builtinTools[toolId] || builtinTools[toolId.replace('builtin-', '')]) {
      const builtinName = toolId.replace('builtin-', '');
      return builtinTools[builtinName];
    }

    // Check registered tools
    if (this.toolRegistry) {
      const tool = this.toolRegistry.getTool(toolId);
      if (tool && tool.enabled) {
        return {
          ...tool,
          execute: async (args) => {
            // For now, registered tools return the args as data
            // In a full implementation, this would execute custom JS code
            return {
              success: true,
              data: args,
              executedAt: new Date().toISOString()
            };
          }
        };
      }
    }

    return null;
  }

  /**
   * Execute a tool
   * @param {string} toolId - Tool ID
   * @param {Object} args - Tool arguments
   * @param {string} residentId - Resident ID (for permission checking)
   * @returns {Object} Tool execution result
   */
  async executeTool(toolId, args = {}, residentId = null) {
    const startTime = Date.now();

    // Get tool definition
    const tool = this.getTool(toolId);

    if (!tool) {
      return {
        success: false,
        error: `Tool not found: ${toolId}`,
        executedAt: new Date().toISOString()
      };
    }

    // Check permissions if resident ID provided
    if (residentId && this.toolRegistry && !toolId.startsWith('builtin-')) {
      if (!this.toolRegistry.canResidentUseTool(toolId, residentId)) {
        return {
          success: false,
          error: `Resident ${residentId} is not allowed to use tool ${toolId}`,
          executedAt: new Date().toISOString()
        };
      }
    }

    // Execute the tool
    let result;
    try {
      result = await tool.execute(args);
    } catch (error) {
      result = {
        success: false,
        error: error.message,
        executedAt: new Date().toISOString()
      };
    }

    // Add metadata
    result = {
      ...result,
      toolId,
      durationMs: Date.now() - startTime,
      executedAt: result.executedAt || new Date().toISOString()
    };

    // Validate result
    try {
      ToolResultSchema.parse(result);
    } catch (error) {
      console.error(`Tool execution result validation failed: ${error.message}`);
    }

    // Track execution
    this.executedTools.set(toolId, {
      count: (this.executedTools.get(toolId)?.count || 0) + 1,
      lastExecuted: new Date().toISOString()
    });

    return result;
  }

  /**
   * Execute multiple tools in sequence
   * @param {Array} toolCalls - Array of { toolId, args, residentId }
   * @returns {Array} Array of execution results
   */
  async executeTools(toolCalls) {
    const results = [];

    for (const call of toolCalls) {
      const result = await this.executeTool(call.toolId, call.args, call.residentId);
      results.push(result);
    }

    return results;
  }


  /**
   * Build Letta SDK client tools for one House resident.
   * Only reviewed, built-in capabilities are exposed. User-created tool
   * definitions remain unavailable until House has a real approval and
   * execution lifecycle; registering metadata must never imply code execution.
   *
   * @param {string} residentId - House-owned resident ID bound to this tool set
   * @returns {Array<Object>} Letta Agent SDK client tools
   */
  getSDKTools(residentId) {
    if (!residentId) throw new Error('A House resident ID is required');

    const safeBuiltins = ['datetime', 'systemInfo'];
    return safeBuiltins.map((key) => {
      const definition = builtinTools[key];
      const name = key === 'systemInfo' ? 'house_system_info' : 'house_datetime';
      return {
        name,
        label: definition.name,
        description: definition.description,
        parameters: definition.parameters,
        execute: async (toolCallId, args = {}, signal, onUpdate, context = {}) => {
          if (signal?.aborted) throw new Error('Tool execution cancelled');
          if (context?.agentId && context.agentId !== this.#agentIdForResident?.(residentId)) {
            // The House conversation binding below is authoritative; SDK agent
            // IDs are not House resident IDs and are not used for authorization.
          }
          const result = await this.executeTool(`builtin-${key}`, args, residentId);
          return JSON.stringify({
            success: result.success,
            data: result.data,
            error: result.error,
            executedAt: result.executedAt,
          });
        },
      };
    });
  }

  /**
   * Get execution statistics
   * @returns {Object} Tool execution statistics
   */
  getStats() {
    return {
      executedTools: Array.from(this.executedTools.entries()).map(([id, stats]) => ({
        toolId: id,
        ...stats
      }))
    };
  }

  /**
   * Get all available tools (for prompt generation)
   * @param {string} residentId - Optional resident ID to filter by permissions
   * @returns {Array} Array of tool definitions (without execute function)
   */
  getAvailableTools(residentId = null) {
    const tools = [];

    // Add builtin tools
    for (const [name, tool] of Object.entries(builtinTools)) {
      tools.push({
        id: `builtin-${name}`,
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters
      });
    }

    // Add registered tools
    if (this.toolRegistry && residentId) {
      const registeredTools = this.toolRegistry.getAllTools().filter(tool => {
        if (!tool.enabled) return false;
        if (tool.allowedResidentIds === null) return true;
        return tool.allowedResidentIds.includes(residentId);
      });

      for (const tool of registeredTools) {
        tools.push({
          id: tool.id,
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters || { type: 'object', properties: {} }
        });
      }
    } else if (this.toolRegistry) {
      const registeredTools = this.toolRegistry.getAllTools().filter(t => t.enabled);
      for (const tool of registeredTools) {
        tools.push({
          id: tool.id,
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters || { type: 'object', properties: {} }
        });
      }
    }

    return tools;
  }
}

// Export singleton instances
export const toolExecutor = new ToolExecutor();
