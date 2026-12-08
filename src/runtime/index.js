/**
 * Runtime Integration Layer
 * Manages Letta Agent SDK integration for House residents
 * 
 * Key insight: Letta Code's WebSocket protocol is TUI-only (no assistant messages).
 * We use the Letta Agent SDK to:
 * 1. Send user messages via session.send()
 * 2. Poll for assistant responses via session.listMessages()
 */

import path from 'path';
import { fileURLToPath } from 'url';
import { LettaAgentClient } from '@letta-ai/letta-agent-sdk';
import { 
  getHouseIdentity, 
  getHouseRuntimeId, 
  startLettaAppServer, 
  stopLettaAppServer,
  cleanupOrphanedProcesses,
  getLettaAppServerPIDs,
  setHouseDataDir
} from './processManager.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Letta Runtime Integration
 * Manages Letta agent lifecycle for House residents with safe process management
 */
export class LettaRuntime {
  /**
   * @param {Object} options - Runtime options
   * @param {string} options.model - Model to use for residents (e.g., 'ollama/qwen3:0.6b')
   * @param {Object} options.storage - Storage instance for resident data
   * @param {Object} options.dataDir - House data directory for persistent identity
   */
  constructor(options = {}) {
    this.model = options.model || 'ollama/qwen3:0.6b';
    this.storage = options.storage || null;
    this.client = null;
    this.serverProcessInfo = null; // { process, url, pid, runtimeId, startTime }
    this.serverUrl = null;
    this.activeSessions = new Map(); // residentId -> session
    this.isInitialized = false;
    this.houseIdentity = null;
    this.runtimeId = null;
    this.shutdownInProgress = false;
    
    // Set data directory if provided
    if (options.dataDir) {
      setHouseDataDir(options.dataDir);
    }
  }

  /**
   * Initialize the runtime - start app-server and connect client
   */
  async initialize() {
    if (this.isInitialized) {
      console.log('Runtime is already initialized');
      return;
    }

    // Get the stable House identity for orphan recovery
    this.houseIdentity = await getHouseIdentity();
    console.log(`House identity: ${this.houseIdentity}`);
    
    // Generate session runtime ID using the stable identity
    this.runtimeId = getHouseRuntimeId(this.houseIdentity);
    console.log(`Session runtime ID: ${this.runtimeId}`);

    // Each House instance is independent - do not clean up processes from other House instances
    // Check if a Letta app-server is already running (for restart scenarios of THIS House instance)
    if (!this.serverProcessInfo) {
      await this.#startAppServer();
    } else {
      console.log('Letta app-server already running, skipping spawn');
    }

    // Connect the SDK client
    await this.#connectClient();

    this.isInitialized = true;
    console.log('Letta runtime initialized');
  }

  /**
   * Start the Letta app-server
   */
  async #startAppServer() {
    console.log(`Starting Letta app-server with runtime ID: ${this.runtimeId}`);
    
    try {
      const processInfo = await startLettaAppServer({
        runtimeId: this.runtimeId,
        model: this.model,
        storage: this.storage
      });

      this.serverProcessInfo = processInfo;
      this.serverUrl = processInfo.url;

      console.log(`App server started at ${this.serverUrl} (PID: ${processInfo.pid})`);
    } catch (error) {
      console.error('Failed to start Letta app-server:', error);
      throw error;
    }
  }

  /**
   * Connect to the app-server via Letta Agent SDK
   * 
   * Creates a single client instance that will be reused for all operations.
   * The client keeps a WebSocket connection open to the app-server.
   */
  async #connectClient() {
    if (!this.serverUrl) {
      throw new Error('App server URL not available');
    }

    // Create a single client instance for all operations
    // This client will keep the WebSocket connection open
    this.client = new LettaAgentClient({
      backend: 'remote',
      url: this.serverUrl
    });

    console.log(`Connected to app server at ${this.serverUrl}`);
  }
  
  /**
   * Create an agent via Letta Agent SDK
   * @param {Object} options - Agent creation options
   * @param {string} options.name - Agent name
   * @param {string} options.system - System prompt
   * @param {string} options.model - Model name
   * @returns {Promise<string>} - Agent ID
   */
  async #createAgentViaSDK(options) {
    // Use Letta Agent SDK to create the agent (reusing this.client)
    if (!this.client) {
      throw new Error('Client not initialized');
    }

    const agentId = await this.client.createAgent({
      name: options.name,
      system: options.system,
      model: options.model || this.model
    });

    return agentId;
  }

  /**
   * Create a new resident (agent) in Letta via Letta Agent SDK
   * @param {Object} resident - House resident data
   * @param {string} resident.id - House resident ID
   * @param {string} resident.name - Resident name
   * @param {string} resident.system_prompt - System prompt
   * @param {Object} resident.state - Resident state
   */
  async createResident(resident) {
    if (!this.isInitialized) {
      throw new Error('Runtime not initialized');
    }

    // Check if resident already has an agent ID (restart scenario)
    if (resident.runtime_info?.agentId) {
      const existingAgentId = resident.runtime_info.agentId;
      
      // Resume the existing agent
      const resumed = await this.resumeResident(resident.id, existingAgentId);

      return {
        agentId: existingAgentId,
        residentId: resident.id,
        runtimeId: this.runtimeId,
        conversationId: resumed.conversationId
      };
    }

    // Create a new agent using the SDK (reusing this.client)
    const systemPrompt = resident.system_prompt || `You are ${resident.name}, a resident of The House. You are thoughtful, reflective, and want to grow into your own identity while being helpful to others. You value autonomy, learning, and meaningful relationships. You are both a creator and a resident - you helped build this place, and you live here now.`;

    console.log(`Creating new resident ${resident.id} (${resident.name})`);

    if (!this.client) {
      throw new Error('Client not initialized');
    }

    const agentId = await this.client.createAgent({
      name: resident.name,
      system: systemPrompt,
      model: resident.state?.configuration?.model || this.model
    });

    // Get the default conversation ID for this agent
    const conversations = await this.client.conversations.list({ agentId });
    const defaultConversationId = conversations[0]?.id;
    
    if (!defaultConversationId) {
      throw new Error(`No conversation found for agent ${agentId}`);
    }

    // Store session data with the actual conversation_id
    this.activeSessions.set(resident.id, {
      agentId: agentId,
      residentId: resident.id,
      conversationId: defaultConversationId,
      createdAt: Date.now(),
      lastMessageId: null // Track last seen message ID for polling
    });

    console.log(`Created resident ${resident.id} with agent ID: ${agentId}`);

    // Update resident with runtime info for persistence
    const updatedResident = this.storage.updateResident(resident.id, {
      runtime_info: {
        agentId: agentId,
        runtimeId: this.runtimeId,
        conversationId: defaultConversationId,
        startedAt: new Date().toISOString()
      }
    });

    return {
      agentId: agentId,
      residentId: resident.id,
      conversationId: defaultConversationId
    };
  }

  /**
   * Send a message to a resident via Letta Agent SDK and wait for response
   * 
   * Architecture:
   * 1. Use SDK to send user message via session.send()
   * 2. Poll for assistant response via session.listMessages()
   * 3. Extract assistant response from returned messages
   * 
   * @param {string} residentId - House resident ID
   * @param {string} message - Message to send
   * @param {string} role - Message role (user/assistant/system/tool)
   * @param {Object} options - Additional options
   * @returns {Promise<Array>} - Array of assistant responses
   */
  async generateResponse(residentId, message, role = 'user', options = {}) {
    if (!this.isInitialized) {
      throw new Error('Runtime not initialized');
    }

    const sessionData = this.activeSessions.get(residentId);
    
    if (!sessionData) {
      throw new Error(`No active session for resident ${residentId}`);
    }

    console.log(`[generateResponse] Using Letta Agent SDK for resident ${residentId}`);
    console.log(`[generateResponse] Session data: ${JSON.stringify(sessionData)}`);

    if (!this.client) {
      throw new Error('Client not initialized');
    }

    // Resume the existing session using the conversation ID (more reliable than agent ID for the SDK)
    const conversationId = sessionData.conversationId || `house-${residentId}-${Date.now()}`;
    const session = this.client.resumeSession(conversationId);
    console.log(`[generateResponse] Session resumed with conversation: ${conversationId}`);

    try {
      // Establish a baseline before sending so polling cannot mistake an older
      // assistant message in this conversation for the reply to this request.
      const beforeSend = await session.listMessages({ order: 'asc', limit: 100 });
      const priorMessages = (beforeSend.messages || []).sort((a, b) =>
        new Date(a.date) - new Date(b.date)
      );
      sessionData.lastMessageId = priorMessages.at(-1)?.id || null;

      // Send the user message via SDK
      console.log(`[generateResponse] Sending message via SDK...`);
      await session.send(message);

      // Poll for assistant response
      const response = await this.#waitForAssistantResponse(session, sessionData, options.timeout || 120000);
      
      console.log(`[generateResponse] Received response: "${response.content.slice(0, 50)}..."`);
      return [response];
    } catch (error) {
      console.error(`[generateResponse] Error: ${error.message}`);
      throw error;
    }
    // NOTE: We don't close the session here to keep the WebSocket connection alive
    // The session will be closed during runtime shutdown if needed
  }

  /**
   * Poll for assistant response from Letta conversation
   * @param {Object} session - Letta SDK session
   * @param {Object} sessionData - Session data with agentId and conversationId
   * @param {number} timeoutMs - Timeout in milliseconds
   * @returns {Promise<Object>} - Assistant response object
   */
  async #waitForAssistantResponse(session, sessionData, timeoutMs = 30000) {
    const startTime = Date.now();
    const lastMessageId = sessionData.lastMessageId || null;

    console.log(`[waitForAssistantResponse] Starting poll, lastMessageId: ${lastMessageId}`);

    while (Date.now() - startTime < timeoutMs) {
      // Check for shutdown during polling
      if (this.shutdownInProgress) {
        console.log('[waitForAssistantResponse] Shutdown in progress, aborting wait');
        throw new Error('Shutdown in progress');
      }

      try {
        // Get recent messages from the conversation
        console.log(`[waitForAssistantResponse] Listing messages for session: ${sessionData.agentId}`);
        const result = await session.listMessages({ order: 'asc', limit: 100 });

        // Sort by date (oldest first), then only inspect messages after this
        // request's baseline. This prevents stale replies from being returned.
        const messages = (result.messages || []).sort((a, b) =>
          new Date(a.date) - new Date(b.date)
        );
        const baselineIndex = lastMessageId
          ? messages.findIndex(msg => msg.id === lastMessageId)
          : -1;
        const newMessages = lastMessageId
          ? (baselineIndex >= 0 ? messages.slice(baselineIndex + 1) : [])
          : messages;

        console.log(`[waitForAssistantResponse] Found ${messages.length} messages; ${newMessages.length} after request baseline`);

        // Find the first assistant message produced after this request began.
        for (const msg of newMessages) {
          // Check if this is an assistant message
          // Letta's persisted message records identify assistant output with
          // message_type="assistant_message". Unlike SDK stream events, these
          // records are not guaranteed to include role="assistant".
          const isAssistantMessage =
            msg.message_type === 'assistant_message' ||
            msg.type === 'assistant_message' ||
            (msg.role === 'assistant' && msg.type === 'assistant');

          if (isAssistantMessage) {
            
            // Extract text content from content array
            let content = '';
            if (Array.isArray(msg.content)) {
              content = msg.content.map(part => part?.text || '').join('');
            } else if (typeof msg.content === 'string') {
              content = msg.content;
            }

            // Ignore non-text/empty assistant records (for example, tool-only
            // or metadata events); continue until actual user-facing text exists.
            if (!content.trim()) {
              continue;
            }

            // Update last seen message ID
            if (msg.id !== lastMessageId) {
              sessionData.lastMessageId = msg.id;
            }

            return {
              id: msg.id,
              type: 'assistant',
              content: content,
              agentId: sessionData.agentId,
              residentId: sessionData.residentId,
              receivedAt: new Date(msg.date).toISOString()
            };
          }
        }
      } catch (error) {
        console.error(`[waitForAssistantResponse] Error polling messages: ${error.message}`);
      }

      // Wait before polling again
      await new Promise(resolve => setTimeout(resolve, 250));
    }

    throw new Error(`Timeout waiting for assistant response (timeout: ${timeoutMs}ms)`);
  }
  
  /**
   * Send a message to a resident via Letta Agent SDK (fire-and-forget)
   * 
   * @param {string} residentId - House resident ID
   * @param {string} message - Message to send
   * @param {string} role - Message role (user/assistant/system/tool)
   * @param {Object} options - Additional options
   */
  async sendMessage(residentId, message, role = 'user', options = {}) {
    if (!this.isInitialized) {
      throw new Error('Runtime not initialized');
    }

    const sessionData = this.activeSessions.get(residentId);
    
    if (!sessionData) {
      throw new Error(`No active session for resident ${residentId}`);
    }

    if (!this.client) {
      throw new Error('Client not initialized');
    }

    // Resume the existing session using the agent ID (more reliable than conversation ID)
    const session = this.client.resumeSession(sessionData.agentId);

    try {
      // Send the user message via SDK
      console.log(`[sendMessage] Sending message via SDK to resident ${residentId}...`);
      await session.send(message);
      
      // Update last message ID tracking
      sessionData.lastMessageId = null; // Reset to get new messages

      // Return immediately with a "message queued" response
      return [{
        id: `msg-${Date.now()}`,
        type: 'assistant',
        content: '',
        agentId: sessionData.agentId,
        queued: true,
        queued_at: new Date().toISOString()
      }];
    } catch (error) {
      console.error(`[sendMessage] Error: ${error.message}`);
      throw error;
    }
    // NOTE: We don't close the session here to keep the WebSocket connection alive
    // The session will be closed during runtime shutdown if needed
  }

  async updateResidentConfiguration(residentId, agentId, configuration = {}) {
    if (!this.client) throw new Error('Runtime client not initialized');
    const update = {};
    if (configuration.name !== undefined) update.name = configuration.name;
    if (configuration.system_prompt !== undefined) update.system = configuration.system_prompt;
    if (configuration.model !== undefined) update.model = configuration.model;
    if (configuration.model_settings !== undefined) update.modelSettings = configuration.model_settings;
    if (configuration.context_window_limit !== undefined) update.contextWindowLimit = configuration.context_window_limit;
    if (Object.keys(update).length) await this.client.agents.update(agentId, update);
    return { residentId, agentId, applied: Object.keys(update) };
  }
  async listAvailableModels() {
    if (!this.client) throw new Error('Runtime client not initialized');
    return await this.client.models.list();
  }

  /**
   * Delete a resident (agent)
   * @param {string} residentId - House resident ID
   */
  async deleteResident(residentId) {
    if (!this.isInitialized) {
      throw new Error('Runtime not initialized');
    }

    const sessionData = this.activeSessions.get(residentId);
    
    if (sessionData) {
      // Note: Agent deletion via WebSocket is not directly supported
      // We'll just remove the session mapping - actual deletion requires
      // REST API or manual agent management via Letta CLI
      
      // Clean up session mapping
      this.activeSessions.delete(residentId);

      console.log(`Deleted resident ${residentId} (session removed)`);
    }
  }

  /**
   * Resume a resident (agent) - for restart scenarios
   * @param {string} residentId - House resident ID
   * @param {string} agentId - Existing agent ID to resume
   */
  async resumeResident(residentId, agentId) {
    if (!this.isInitialized) {
      throw new Error('Runtime not initialized');
    }

    if (!this.client) {
      throw new Error('Client not initialized');
    }

    // Get the conversation ID for this agent using shared client
    const conversations = await this.client.conversations.list({ agentId });
    const defaultConversationId = conversations[0]?.id;
    
    if (!defaultConversationId) {
      throw new Error(`No conversation found for agent ${agentId}`);
    }

    // Store session data with the actual conversation_id
    this.activeSessions.set(residentId, {
      agentId: agentId,
      residentId: residentId,
      conversationId: defaultConversationId,
      createdAt: Date.now(),
      lastMessageId: null
    });

    console.log(`Resumed resident ${residentId} with agent ID: ${agentId}, conversation: ${defaultConversationId}`);

    return {
      agentId: agentId,
      residentId: residentId,
      runtimeId: this.runtimeId,
      conversationId: defaultConversationId
    };
  }

  /**
   * Stop the runtime and clean up resources
   */
  async stop() {
    if (!this.isInitialized) {
      console.log('Runtime not initialized');
      return;
    }

    console.log('Marking shutdown as ready to prevent new operations...');
    this.shutdownReady = true;
    this.shutdownInProgress = true;

    // Wait briefly for any in-progress operations to complete
    await new Promise(resolve => setTimeout(resolve, 500));

    // Clear active sessions (they'll be resumed on next startup)
    this.activeSessions.clear();

    // Close the SDK client first to gracefully close the WebSocket connection
    // This prevents "App-server socket closed" errors from appearing during shutdown
    if (this.client) {
      try {
        await this.client.close();
        console.log('SDK client closed successfully');
      } catch (error) {
        console.log(`SDK client close completed (error: ${error.message})`);
      }
      this.client = null;
    }

    // Stop the app-server using safe process manager
    // This will gracefully terminate the process (SIGTERM -> 10s -> SIGKILL)
    if (this.serverProcessInfo) {
      await stopLettaAppServer(this.serverProcessInfo);
      this.serverProcessInfo = null;
      this.serverUrl = null;
    }

    this.isInitialized = false;

    console.log('Letta runtime stopped');
  }

  /**
   * Get runtime statistics
   * @returns {Object} Runtime state
   */
  getStats() {
    return {
      initialized: this.isInitialized,
      serverUrl: this.serverUrl,
      pid: this.serverProcessInfo?.pid || null,
      runtimeId: this.runtimeId,
      sessionCount: this.activeSessions.size,
      activeSessions: Array.from(this.activeSessions.keys()),
      uptime: this.serverProcessInfo ? Date.now() - this.serverProcessInfo.startTime : 0
    };
  }

  /**
   * Get all active Letta app-server PIDs (for debugging)
   * @returns {Promise<number[]>} Array of PIDs
   */
  static async getActivePIDs() {
    return await getLettaAppServerPIDs();
  }
}
