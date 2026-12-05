/**
 * Runtime Integration Layer
 * Manages Letta Agent SDK integration for House residents
 */

import path from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs/promises';
import WebSocket from 'ws';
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

    // Clean up any orphaned House-owned processes first
    const cleanupResults = await cleanupOrphanedProcesses(this.runtimeId, 'runtime-init');
    if (cleanupResults.terminated > 0 || cleanupResults.detected > 0) {
      console.log(`Cleanup results: ${cleanupResults.terminated} terminated, ${cleanupResults.detected} detected, ${cleanupResults.skipped} skipped`);
    }

    // Check if a Letta app-server is already running (for restart scenarios)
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
   * Connect to the app-server via WebSocket
   */
  async #connectClient() {
    if (!this.serverUrl) {
      throw new Error('App server URL not available');
    }

    this.wsUrl = this.serverUrl;
    this.ws = new WebSocket(this.wsUrl);
    
    // Wait for connection
    await new Promise((resolve, reject) => {
      this.ws.on('open', resolve);
      this.ws.on('error', reject);
    });

    console.log(`Connected to app server at ${this.wsUrl}`);
  }

  /**
   * Create an agent via Letta Code WebSocket protocol
   * @param {Object} options - Agent creation options
   * @param {string} options.name - Agent name
   * @param {string} options.system - System prompt
   * @param {string} options.model - Model name
   * @returns {Promise<string>} - Agent ID
   */
  async #createAgentViaWebSocket(options) {
    return new Promise((resolve, reject) => {
      const requestId = `agent-${Date.now()}-${Math.random().toString(36).substring(2, 15)}`;
      const timeout = setTimeout(() => {
        this.ws.off('message', handleMessage);
        reject(new Error('Create agent timeout'));
      }, 30000);

      const handleMessage = (data) => {
        try {
          const response = JSON.parse(data.toString());
          if (response.type === 'create_agent_response' && response.request_id === requestId) {
            clearTimeout(timeout);
            this.ws.off('message', handleMessage);
            
            if (response.success) {
              resolve(response.agent_id);
            } else {
              reject(new Error(response.error || 'Failed to create agent'));
            }
          }
        } catch (error) {
          console.error('Error parsing agent creation response:', error);
        }
      };

      this.ws.on('message', handleMessage);

      const request = {
        type: 'create_agent',
        request_id: requestId,
        personality: 'blank', // Default personality (allowed by Letta Code)
        model: options.model || this.model,
        pin_global: false
      };

      this.ws.send(JSON.stringify(request));
    });
  }

  /**
   * Create a new resident (agent) in Letta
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
      
      // Resume the existing agent via WebSocket
      await this.resumeResident(resident.id, existingAgentId);

      return {
        agentId: existingAgentId,
        residentId: resident.id
      };
    }

    // Create a new agent
    const residentState = {
      goals: resident.state.goals || [],
      preferences: resident.state.preferences || {},
      messages: [],
      ...resident.state
    };

    console.log(`Creating new resident ${resident.id} (${resident.name})`);

    // Create agent via WebSocket
    const agentId = await this.#createAgentViaWebSocket({ model: this.model });

    // Store session data with conversation_id for Letta Code protocol
    const conversationId = `house-${resident.id}-${Date.now()}`;
    this.activeSessions.set(resident.id, {
      agentId: agentId,
      residentId: resident.id,
      conversationId: conversationId,
      createdAt: Date.now()
    });

    console.log(`Created resident ${resident.id} with agent ID: ${agentId}`);

    // Update resident with runtime info for persistence
    const updatedResident = this.storage.updateResident(resident.id, {
      runtime_info: {
        agentId: agentId,
        runtimeId: this.runtimeId,
        startedAt: new Date().toISOString()
      }
    });

    return {
      agentId: agentId,
      residentId: resident.id
    };
  }

  /**
   * Send a message to a resident via WebSocket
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

    // Send message via WebSocket using Letta Code input protocol
    return new Promise((resolve, reject) => {
      const requestId = `msg-${Date.now()}-${Math.random().toString(36).substring(2, 15)}`;
      const timeout = setTimeout(() => {
        this.ws.off('message', handleMessage);
        reject(new Error('Send message timeout'));
      }, 30000);

      const handleMessage = (data) => {
        try {
          const response = JSON.parse(data.toString());
          if (response.type === 'input_accepted' && response.request_id === requestId) {
            clearTimeout(timeout);
            this.ws.off('message', handleMessage);
            
            // The input_accepted response means the message was accepted
            // The agent will process it and generate a response
            // Return an array with a single message (for compatibility with API)
            resolve([{
              id: `msg-${Date.now()}`,
              text: 'Message accepted',
              agentId: sessionData.agentId
            }]);
          } else if (response.type === 'error' && response.request_id === requestId) {
            clearTimeout(timeout);
            this.ws.off('message', handleMessage);
            reject(new Error(response.message || 'Failed to send message'));
          }
        } catch (error) {
          console.error('Error parsing message response:', error);
        }
      };

      this.ws.on('message', handleMessage);

      // Use Letta Code input protocol with create_message kind
      const request = {
        type: 'input',
        request_id: requestId,
        runtime: {
          agent_id: sessionData.agentId,
          conversation_id: sessionData.conversationId,
          acting_user_id: 'user'
        },
        payload: {
          kind: 'create_message',
          messages: [{ role, content: message }]
        }
      };

      this.ws.send(JSON.stringify(request));
    });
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

    // Store session data (no WebSocket needed, we'll use agentId directly)
    this.activeSessions.set(residentId, {
      agentId: agentId,
      residentId: residentId,
      createdAt: Date.now()
    });

    console.log(`Resumed resident ${residentId} with agent ID: ${agentId}`);

    return {
      agentId: agentId,
      residentId: residentId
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

    // Close WebSocket connection
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.close();
    }

    // Clear active sessions
    this.activeSessions.clear();

    // Stop the app-server using safe process manager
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
