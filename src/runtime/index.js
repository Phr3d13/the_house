/**
 * Runtime Integration Layer
 * Manages Letta Agent SDK integration for House residents
 */

import { LettaAgentClient } from '@letta-ai/letta-agent-sdk';
import path from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs/promises';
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
    const cleanupResults = await cleanupOrphanedProcesses(this.runtimeId);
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
   * Connect the SDK client to the app-server
   */
  async #connectClient() {
    if (!this.serverUrl) {
      throw new Error('App server URL not available');
    }

    // Use remote backend since we manage the server process
    this.client = new LettaAgentClient({
      backend: 'remote',
      url: this.serverUrl,
      // Note: No token needed for local WebSocket
    });

    console.log(`Connected to app server at ${this.serverUrl}`);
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
      
      // Resume the existing session
      const session = await this.client.resumeSession(existingAgentId);
      
      this.activeSessions.set(resident.id, {
        agentId: existingAgentId,
        session,
        residentId: resident.id
      });

      console.log(`Resumed existing resident ${resident.id} with agent ID: ${existingAgentId}`);

      return {
        agentId: existingAgentId,
        residentId: resident.id,
        sessionId: session.sessionId
      };
    }

    // Create a new agent
    const residentState = {
      goals: resident.state.goals || [],
      preferences: resident.state.preferences || {},
      messages: [],
      ...resident.state
    };

    const agentConfig = {
      name: resident.name,
      system: resident.system_prompt,
      model: this.model,
      state: residentState,
      message_limit: 10000,
      context_window: 8000,
      archiver: 'persistent'
    };

    console.log(`Creating new resident ${resident.id} (${resident.name})`);

    // Create agent via SDK
    const agent = await this.client.agents.create(agentConfig);

    // Create a session
    const session = await this.client.sessions.create({
      agentId: agent.id,
      residentId: resident.id,
      model: this.model
    });

    // Store session data
    this.activeSessions.set(resident.id, {
      agentId: agent.id,
      session,
      residentId: resident.id,
      createdAt: Date.now()
    });

    console.log(`Created resident ${resident.id} with agent ID: ${agent.id}`);

    // Update resident with runtime info for persistence
    const updatedResident = this.storage.updateResident(resident.id, {
      runtime_info: {
        agentId: agent.id,
        sessionId: session.sessionId,
        runtimeId: this.runtimeId,
        startedAt: new Date().toISOString()
      }
    });

    return {
      agentId: agent.id,
      residentId: resident.id,
      sessionId: session.sessionId
    };
  }

  /**
   * Send a message to a resident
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

    return await sessionData.session.sendMessage(message, {
      role,
      ...options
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
      // Delete the agent via SDK
      await this.client.agents.delete(sessionData.agentId);
      
      // Clean up session mapping
      this.activeSessions.delete(residentId);

      console.log(`Deleted resident ${residentId}`);
    }
  }

  /**
   * Stop the runtime and clean up resources
   */
  async stop() {
    if (!this.isInitialized) {
      console.log('Runtime not initialized');
      return;
    }

    // Close all active sessions
    for (const [residentId, sessionData] of this.activeSessions) {
      try {
        await sessionData.session.close?.();
      } catch (error) {
        console.error(`Error closing session for resident ${residentId}:`, error);
      }
    }
    this.activeSessions.clear();

    // Stop the app-server using safe process manager
    if (this.serverProcessInfo) {
      await stopLettaAppServer(this.serverProcessInfo);
      this.serverProcessInfo = null;
      this.serverUrl = null;
    }

    this.client = null;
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
