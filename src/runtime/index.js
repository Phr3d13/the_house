/**
 * Runtime Integration Layer
 * Manages Letta Agent SDK integration for House residents
 */

import { LettaAgentClient } from '@letta-ai/letta-agent-sdk';
import { spawn } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Letta Runtime Integration
 * Manages Letta agent lifecycle for House residents
 */
export class LettaRuntime {
  /**
   * @param {Object} options - Runtime options
   * @param {string} options.model - Model to use for residents (e.g., 'ollama/qwen3:0.6b')
   * @param {Object} options.storage - Storage instance for resident data
   */
  constructor(options = {}) {
    this.model = options.model || 'ollama/qwen3:0.6b';
    this.storage = options.storage || null;
    this.client = null;
    this.serverProcess = null;
    this.serverUrl = null;
    this.activeSessions = new Map(); // residentId -> session
    this.isInitialized = false;
  }

  /**
   * Initialize the runtime - start app-server and connect client
   */
  async initialize() {
    if (this.isInitialized) {
      console.log('Runtime is already initialized');
      return;
    }

    // Start the app-server in the background
    await this.#startAppServer();

    // Connect the SDK client
    await this.#connectClient();

    this.isInitialized = true;
    console.log('Letta runtime initialized');
  }

  /**
   * Start the Letta app-server
   */
  async #startAppServer() {
    return new Promise((resolve, reject) => {
      // Find the letta.js script path
      const lettaPath = path.resolve(__dirname, '../../../letta-code/letta.js');
      
      // If that doesn't exist, try to find it via npm
      let command = 'node';
      let args = [lettaPath, 'server', '--listen', 'ws://127.0.0.1:0'];

      // Check if letta.js exists
      import('fs').then(fs => {
        if (!fs.existsSync(lettaPath)) {
          // Try using letta command from PATH
          command = 'letta';
          args = ['server', '--listen', 'ws://127.0.0.1:0'];
        }
        
        // Start the server
        this.serverProcess = spawn(command, args, {
          stdio: ['pipe', 'pipe', 'pipe'],
          env: { ...process.env, NODE_ENV: 'production' }
        });

        let serverOutput = '';
        this.serverProcess.stdout.on('data', (data) => {
          const output = data.toString();
          serverOutput += output;
          console.log('[App Server]', output);

          // Look for the WebSocket URL in the output
          // Letta outputs "Listening on ws://..." or "WebSocket: ws://..."
          // Use a more flexible regex that can match partial lines
          const urlMatch = serverOutput.match(/Listening on (ws:\/\/[^\s]+)/);
          if (urlMatch) {
            this.serverUrl = urlMatch[1];
            console.log(`App server started at ${this.serverUrl}`);
            resolve();
          }
        });

        this.serverProcess.stderr.on('data', (data) => {
          console.error('[App Server Error]', data.toString());
        });

        this.serverProcess.on('error', (error) => {
          reject(new Error(`Failed to start app server: ${error.message}`));
        });

        // Timeout if server doesn't start in 30 seconds
        this.serverStartTimeout = setTimeout(() => {
          if (!this.serverUrl) {
            this.stop();
            reject(new Error('App server failed to start within 30 seconds'));
          }
        }, 30000);
      });
    });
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

    // Build system prompt with resident metadata
    const systemPrompt = this.#buildSystemPrompt(resident);

    // Create agent via SDK
    const agentId = await this.client.createAgent({
      model: this.model,
      systemPrompt: systemPrompt,
      // Note: environment is not supported in createAgent, must use runtimeEnvironment
      // But for LettaAgentClient, we use 'remote' backend so no environment options
    });

    // Create session from agent ID (for fresh agents, use createSession)
    // For remote backend, createSession creates a new conversation for the agent
    const session = await this.client.createSession(agentId);
    
    this.activeSessions.set(resident.id, {
      agentId,
      session,
      residentId: resident.id
    });

    console.log(`Created resident ${resident.id} with agent ID: ${agentId}`);

    return {
      agentId,
      residentId: resident.id,
      sessionId: session.sessionId
    };
  }

  /**
   * Resume an existing resident session
   * @param {string} residentId - House resident ID
   */
  async resumeResident(residentId) {
    if (!this.isInitialized) {
      throw new Error('Runtime not initialized');
    }

    const sessionData = this.activeSessions.get(residentId);
    
    if (!sessionData) {
      throw new Error(`No active session for resident ${residentId}`);
    }

    // Resume the session
    const resumedSession = await sessionData.session.resume();

    this.activeSessions.set(residentId, {
      ...sessionData,
      session: resumedSession
    });

    console.log(`Resumed session for resident ${residentId}`);

    return resumedSession;
  }

  /**
   * Send a message to a resident
   * @param {string} residentId - House resident ID
   * @param {string} message - Message content
   * @param {function} onMessage - Callback for streaming messages
   */
  async sendMessage(residentId, message, onMessage = null) {
    if (!this.isInitialized) {
      throw new Error('Runtime not initialized');
    }

    let sessionData = this.activeSessions.get(residentId);
    
    // If no active session, try to restore from database (restart scenario)
    if (!sessionData) {
      const resident = this.storage.getResident(residentId);
      if (resident?.runtime_info?.agentId) {
        // Restore the session from database
        const session = await this.client.resumeSession(resident.runtime_info.agentId);
        
        sessionData = {
          agentId: resident.runtime_info.agentId,
          session,
          residentId: resident.id
        };
        
        this.activeSessions.set(residentId, sessionData);
        console.log(`Restored session for resident ${residentId} from database`);
      } else {
        throw new Error(`No active session for resident ${residentId}`);
      }
    }

    // Send message and get response (blocking)
    const result = await sessionData.session.sendAndWaitForResult(message);
    
    // Return the result as a single-element array for consistency
    return [result];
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

    // Stop the app-server
    if (this.serverProcess) {
      if (this.serverStartTimeout) {
        clearTimeout(this.serverStartTimeout);
      }
      
      // Send SIGTERM to gracefully shutdown
      this.serverProcess.kill('SIGTERM');
      this.serverProcess = null;
      this.serverUrl = null;
    }

    this.client = null;
    this.isInitialized = false;

    console.log('Letta runtime stopped');
  }

  /**
   * Build system prompt with resident metadata
   */
  #buildSystemPrompt(resident) {
    const metadata = {
      residentId: resident.id,
      name: resident.name,
      createdAt: new Date().toISOString()
    };

    return `You are ${resident.name}, a resident of The House.
${resident.system_prompt}

Your resident metadata:
- ID: ${resident.id}
- Created: ${metadata.createdAt}

Maintain your identity and persist your memories across sessions.`;
  }
}

export default LettaRuntime;
