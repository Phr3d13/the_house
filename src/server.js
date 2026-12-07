/**
 * House Core Server
 * REST API server for resident identity and persistence
 */

import { createServer } from 'http';
import { parse } from 'url';
import { resolve } from 'path';
import { readFile } from 'fs/promises';
import { DatabaseStorage } from './storage/index.js';
import { HouseAPI } from './api/v1.js';
import { LettaRuntime } from './runtime/index.js';
import { ResidentManager } from './resident/index.js';

export class HouseServer {
  /**
   * @param {Object} options - Server options
   * @param {number} options.port - Port to listen on
   * @param {string} options.dataDir - Data directory for database
   * @param {string} options.databasePath - Full path to database file (overrides dataDir)
   * @param {Object} options.runtime - Runtime integration options
   * @param {string} options.runtime.model - Model to use for Letta agents
   */
  constructor(options = {}) {
    this.port = options.port || 8000;
    this.dataDir = options.dataDir || './data';
    // Use explicit databasePath if provided, otherwise construct from dataDir
    const databasePath = options.databasePath || resolve(this.dataDir, 'house.db');
    this.storage = new DatabaseStorage(databasePath);
    this.api = new HouseAPI(this.storage, { runtime: null }); // Runtime will be set in initialize()
    this.server = null;
    this.isRunning = false;
    this.activeRequests = 0;
    this.shuttingDown = false;
    
    // Runtime integration (Letta)
    this.runtime = null;
    this.runtimeModel = options.runtime?.model || 'ollama/qwen3:0.6b';
    
    // Resident manager for managing resident identity, state, and message processing
    this.residentManager = new ResidentManager();
  }

  /**
   * Initialize the server
   */
  async initialize() {
    if (this.isInitialized) {
      console.log('Server is already initialized');
      return;
    }
    
    await this.storage.initialize();
    console.log(`House Core server initialized with data directory: ${this.dataDir}`);
    
    // Set server instance reference for runtime access
    this.storage.setServerInstance(this);
    
    // Initialize runtime integration (only once)
    if (!this.runtime) {
      this.runtime = new LettaRuntime({ 
        model: this.runtimeModel, 
        storage: this.storage,
        dataDir: this.dataDir
      });
    }
    await this.runtime.initialize();
    
    // Initialize resident manager with runtime
    this.residentManager.setRuntime(this.runtime);
    
    // Pass runtime to API for attach/detach operations
    this.api.runtime = this.runtime;
    
    // Pass resident manager to API
    this.api.residentManager = this.residentManager;
    
    // Resume residents with existing runtime_info (restart scenario)
    await this.#resumeResidents();
    
    this.isInitialized = true;
  }
  
  /**
   * Resume residents that have existing runtime_info (restart scenario)
   */
  async #resumeResidents() {
    console.log('Checking for residents to resume...');
    
    // Get all residents
    const residents = this.storage.listResidents({ perPage: 1000 });
    
    for (const resident of residents.data || residents) {
      // Check if resident has runtime_info with agentId
      if (resident.runtime_info?.agentId) {
        try {
          console.log(`Resuming resident ${resident.id} with agent ${resident.runtime_info.agentId}`);
          
          // Create active session for the resumed resident
          const conversationId = resident.runtime_info.conversationId || `house-${resident.id}-${Date.now()}`;
          this.runtime.activeSessions.set(resident.id, {
            agentId: resident.runtime_info.agentId,
            residentId: resident.id,
            conversationId: conversationId,
            createdAt: Date.now()
          });
          console.log(`  Created active session for resident ${resident.id}`);
        } catch (error) {
          console.error(`Failed to resume resident ${resident.id}:`, error.message);
        }
      }
    }
    
    console.log('Resident resume check complete');
  }

  /**
   * Start the server
   */
  async start() {
    if (this.isRunning) {
      console.log('Server is already running');
      return;
    }

    await this.initialize();

    this.server = createServer(async (req, res) => {
      // Increment active request counter
      this.activeRequests++;

      // Handle request
      try {
        // Set CORS headers
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-API-Key');
        res.setHeader('Content-Type', 'application/json');

        // Handle preflight requests
        if (req.method === 'OPTIONS') {
          res.writeHead(204);
          res.end();
          return;
        }

        // Parse request
        const url = parse(req.url, true);
        const pathname = url.pathname;
        const method = req.method;
        const query = url.query;

        // Read request body for POST/PATCH
        let body = null;
        if (method === 'POST' || method === 'PATCH') {
          body = await this.#readRequestBody(req);
        }

        // Route request
        const response = await this.#routeRequest(method, pathname, query, body);

        // Send response
        const headers = {
          'Content-Type': response.headers?.['Content-Type'] || 'application/json',
          ...response.headers
        };
        res.writeHead(response.statusCode || 200, headers);
        if (response.headers?.['Content-Type']?.includes('text/html')) {
          res.end(response.body);
        } else {
          res.end(JSON.stringify(response.body));
        }
      } catch (error) {
        console.error('Request error:', error);
        res.writeHead(500, {
          'Content-Type': 'application/json',
        });
        res.end(JSON.stringify({ error: 'Internal server error' }));
      } finally {
        // Decrement active request counter
        this.activeRequests--;
      }
    });

    this.server.listen(this.port, () => {
      console.log(`House Core server listening on port ${this.port}`);
      this.isRunning = true;
    });

    // Wait for the server to start listening
    await new Promise((resolve) => {
      this.server.on('listening', resolve);
    });

    // Handle graceful shutdown - DEBUG: Log when signals received
    process.on('SIGTERM', async (signal) => {
      console.log(`[House server] Received SIGTERM at ${new Date().toISOString()}`);
      console.log(`[House server] Signal: ${signal}, PID: ${process.pid}, PPID: ${process.ppid}`);
      try {
        await this.stop();
      } catch (e) {
        console.error('[House server] Error during stop:', e);
      }
      console.log('[House server] Calling process.exit(0)');
      process.exit(0);
    });

    process.on('SIGINT', async (signal) => {
      console.log(`[House server] Received SIGINT at ${new Date().toISOString()}`);
      console.log(`[House server] Signal: ${signal}, PID: ${process.pid}, PPID: ${process.ppid}`);
      try {
        await this.stop();
      } catch (e) {
        console.error('[House server] Error during stop:', e);
      }
      console.log('[House server] Calling process.exit(0)');
      process.exit(0);
    });
  }

  /**
   * Stop the server - super-resilient shutdown protocol
   * 
   * Shutdown phases:
   * 1. Notify residents shutdown is incoming
   * 2. Mark all residents as shutdown-ready (force if needed)
   * 3. Wait for active requests to complete
   * 4. Close storage with sync
   * 5. Mark shutdown complete
   */
  async stop() {
    // Prevent concurrent shutdown attempts - use atomic compare-and-swap
    if (this.shuttingDown) {
      console.log('Shutdown already in progress');
      return;
    }

    if (!this.isRunning) {
      console.log('Server is not running');
      return;
    }

    this.shuttingDown = true;

    try {
      console.log('=== House Core Shutdown Protocol ===');
      console.log('Phase 0: Stopping runtime integration...');
      
      // Phase 0: Stop runtime integration first
      if (this.runtime) {
        await this.runtime.stop();
        console.log('Phase 0 complete: Runtime integration stopped');
      }
      
      console.log('Phase 1: Notifying residents...');
      
      // Phase 1: Mark all active residents as shutdown-ready
      // This ensures we can detect which residents were actively working
      const shutdownMark = this.storage.markAllShutdownReady();
      console.log(`Phase 1 complete: Marked ${shutdownMark.marked} active resident(s) as shutdown-ready`);

      // Phase 2: Stop accepting new connections
      console.log('Phase 2: Stopping accepting new connections...');
      if (this.server) {
        await new Promise((resolve, reject) => {
          this.server.close(() => {
            resolve();
          });
        }).catch((error) => {
          console.log(`Server close: ${error.message}`);
        });
      }

      // Phase 3: Wait for active requests to complete (no deadline - safety first)
      console.log('Phase 3: Waiting for active requests to complete...');
      while (this.activeRequests > 0) {
        console.log(`  Active requests: ${this.activeRequests}`);
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      console.log('Phase 3 complete: No active requests remaining');

      // Phase 4: Record shutdown state BEFORE closing storage
      console.log('Phase 4: Recording shutdown state...');
      this.storage.recordShutdownStep('storage_closed');
      this.storage.recordShutdownStep('fully_shutdown');
      console.log('Phase 4 complete: Shutdown state recorded');

      // Phase 5: Sync and close storage (with full fsync)
      console.log('Phase 5: Syncing and closing storage...');
      await this.storage.close();
      console.log('Phase 5 complete: Storage closed with full sync');

    } catch (error) {
      console.error('Shutdown error:', error);
      // Even on error, try to close storage
      try {
        await this.storage.close();
      } catch (e) {
        console.error('Storage close error:', e);
      }
      throw error;
    }

    this.isRunning = false;
    this.shuttingDown = false;
    console.log('=== Shutdown Complete ===');
  }

  /**
   * Read request body
   */
  async #readRequestBody(req) {
    return new Promise((resolve, reject) => {
      let body = '';

      req.on('data', (chunk) => {
        body += chunk;
      });

      req.on('end', () => {
        try {
          resolve(body ? JSON.parse(body) : null);
        } catch (error) {
          reject(error);
        }
      });

      req.on('error', reject);
    });
  }

  /**
   * Route request to appropriate handler
   */
  async #routeRequest(method, pathname, query, body) {
    // Health check
    if (pathname === '/health' && method === 'GET') {
      return {
        statusCode: 200,
        body: await this.api.health(),
      };
    }

    // Static file serving for UI
    if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      try {
        const html = await readFile(resolve(this.dataDir, '..', 'index.html'), 'utf-8');
        return {
          statusCode: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
          body: html
        };
      } catch (error) {
        console.error('Failed to serve index.html:', error);
        return {
          statusCode: 500,
          body: { error: 'Failed to load UI' }
        };
      }
    }

    // API v1 routes
    if (pathname.startsWith('/api/v1/')) {
      const path = pathname.substring(8); // Remove '/api/v1/'

      // Residents
      if (path === 'residents') {
        if (method === 'POST') {
          return { statusCode: 201, body: await this.api.createResident(body) };
        }
        if (method === 'GET') {
          return { statusCode: 200, body: await this.api.listResidents(query) };
        }
      }

      // Room Member operations (must come before generic rooms/ route)
      if (path.startsWith('residents/') && path.endsWith('/join-room') && method === 'POST') {
        const id = path.substring(10, path.length - 10); // Extract ID, excluding '/join-room'
        return { statusCode: 201, body: await this.api.joinRoom(id, body) };
      }

      if (path.startsWith('residents/') && path.endsWith('/leave-room') && method === 'POST') {
        const id = path.substring(10, path.length - 11); // Extract ID, excluding '/leave-room'
        return { statusCode: 200, body: await this.api.leaveRoom(id, body) };
      }

      if (path.startsWith('rooms/') && path.endsWith('/members') && method === 'GET') {
        const id = path.substring(6, path.length - 8); // Extract ID, excluding '/members'
        return { statusCode: 200, body: await this.api.listRoomMembers(id) };
      }

      if (path.startsWith('rooms/')) {
        const id = path.substring(6); // Extract ID (length of 'rooms/')
        if (method === 'GET') {
          return { statusCode: 200, body: this.api.getRoom(id) };
        }
      }

      // Memories (must come before general residents/ route)
      if (path.startsWith('residents/') && path.includes('/memories')) {
        // Extract resident ID from path: residents/{id}/memories
        const match = path.match(/^residents\/([^/]+)\/memories$/);
        if (match) {
          const residentId = match[1];
          if (method === 'GET') {
            return {
              statusCode: 200,
              body: this.api.listMemories(residentId, {
                type: query.type,
                limit: parseInt(query.limit) || 50,
                offset: parseInt(query.offset) || 0,
              }),
            };
          }
        }
      }

      // Conversations (must come before general residents/ route)
      if (path.startsWith('residents/') && path.includes('/conversations')) {
        // Extract resident ID from path: residents/{id}/conversations
        const match = path.match(/^residents\/([^/]+)\/conversations$/);
        if (match) {
          const residentId = match[1];
          if (method === 'GET') {
            return { statusCode: 200, body: this.api.listConversations(residentId) };
          }
        }
      }

      if (path.startsWith('residents/')) {
        // Check for shutdown negotiation endpoints first
        if (path.endsWith('/shutdown/ready') && method === 'POST') {
          const id = path.substring(10, path.length - 15); // Extract ID, excluding '/shutdown/ready'
          return { statusCode: 200, body: this.api.residentShutdownReady(id) };
        }

        // Check for deactivate endpoint first (must be before ID extraction)
        if (path.endsWith('/deactivate') && method === 'POST') {
          const id = path.substring(10, path.length - 11); // Extract ID, excluding '/deactivate'
          return { statusCode: 200, body: this.api.deactivateResident(id, body) };
        }

        const id = path.substring(10); // Extract ID (length of 'residents/')
        if (method === 'GET') {
          return { statusCode: 200, body: this.api.getResident(id) };
        }
        if (method === 'PATCH') {
          return { statusCode: 200, body: this.api.updateResident(id, body) };
        }
        if (method === 'DELETE') {
          return { statusCode: 200, body: this.api.deleteResident(id) };
        }
      }

      // Shutdown negotiation endpoints
      if (path === '/shutdown/ready' && method === 'GET') {
        return { statusCode: 200, body: this.api.allResidentsShutdownReady() };
      }

      // Heartbeat endpoints
      if (path.startsWith('residents/') && path.endsWith('/heartbeat') && method === 'POST') {
        const id = path.substring(10, path.length - 10); // Extract ID, excluding '/heartbeat'
        return { statusCode: 200, body: this.api.residentHeartbeat(id) };
      }

      // Crash recovery endpoints
      if (path === '/residents/crash-recovery' && method === 'GET') {
        return { statusCode: 200, body: this.api.getCrashRecoveryList() };
      }

      if (path.startsWith('residents/') && path.endsWith('/crash-recovery/cleared') && method === 'POST') {
        const id = path.substring(10, path.length - 24); // Extract ID, excluding '/crash-recovery/cleared'
        return { statusCode: 200, body: this.api.clearCrashRecovery(id) };
      }

      if (path.startsWith('residents/') && path.endsWith('/message') && method === 'POST') {
        const match = path.match(/^residents\/([^/]+)\/message$/);
        if (match) {
          const residentId = match[1];
          // Extract stream flag from body, default to false
          const stream = body.stream || false;
          return { 
            statusCode: 201, 
            body: await this.api.sendMessage(residentId, body, { stream })
          };
        }
      }

      if (path.startsWith('residents/') && path.endsWith('/generate') && method === 'POST') {
        const match = path.match(/^residents\/([^/]+)\/generate$/);
        if (match) {
          const residentId = match[1];
          return { 
            statusCode: 200, 
            body: await this.api.generateMessage(residentId, body)
          };
        }
      }

      // Conversation messages endpoints
      if (path.startsWith('conversations/') && path.endsWith('/messages') && method === 'POST') {
        const match = path.match(/^conversations\/([^/]+)\/messages$/);
        if (match) {
          const conversationId = match[1];
          return { statusCode: 201, body: this.api.addConversationMessage(conversationId, body) };
        }
      }

      if (path.startsWith('conversations/') && path.endsWith('/messages') && method === 'GET') {
        const match = path.match(/^conversations\/([^/]+)\/messages$/);
        if (match) {
          const conversationId = match[1];
          return { statusCode: 200, body: this.api.listConversationMessages(conversationId, {
            limit: parseInt(query.limit) || 50,
            offset: parseInt(query.offset) || 0,
          }) };
        }
      }

      // Rooms
      if (path === 'rooms') {
        if (method === 'POST') {
          return { statusCode: 201, body: await this.api.createRoom(body) };
        }
        if (method === 'GET') {
          return { statusCode: 200, body: await this.api.listRooms(query.type || null) };
        }
      }

      // Memories
      if (path === 'memories') {
        if (method === 'POST') {
          return { statusCode: 201, body: await this.api.createMemory(body) };
        }
      }

      if (path.startsWith('memories/')) {
        const id = path.substring(9); // Extract ID (length of 'memories/')
        if (method === 'GET') {
          return { statusCode: 200, body: this.api.getMemory(id) };
        }
        if (method === 'DELETE') {
          return { statusCode: 200, body: this.api.deleteMemory(id) };
        }
      }

      // Conversations
      if (path === 'conversations') {
        if (method === 'POST') {
          return { statusCode: 201, body: this.api.createConversation(body) };
        }
      }

      if (path.startsWith('conversations/')) {
        const id = path.substring(14); // Extract ID (length of 'conversations/')
        if (method === 'GET') {
          return { statusCode: 200, body: this.api.getConversation(id) };
        }
      }

      // Room Member operations
      if (path.startsWith('residents/') && path.endsWith('/join-room') && method === 'POST') {
        const id = path.substring(10, path.length - 10); // Extract ID, excluding '/join-room'
        return { statusCode: 201, body: this.api.joinRoom(id, body) };
      }

      if (path.startsWith('residents/') && path.endsWith('/leave-room') && method === 'POST') {
        const id = path.substring(10, path.length - 11); // Extract ID, excluding '/leave-room'
        return { statusCode: 200, body: this.api.leaveRoom(id, body) };
      }

      // Runtime Integration operations
      if (path.startsWith('residents/') && path.endsWith('/runtime-attach') && method === 'POST') {
        const id = path.substring(10, path.length - 15); // Extract ID, excluding '/runtime-attach'
        return { statusCode: 200, body: await this.api.attachRuntime(id, { ...body, serverInstance: { runtime: this.runtime } }) };
      }

      if (path.startsWith('residents/') && path.endsWith('/runtime-detach') && method === 'POST') {
        const id = path.substring(10, path.length - 15); // Extract ID, excluding '/runtime-detach'
        return { statusCode: 200, body: this.api.detachRuntime(id) };
      }

      // Debug routes (removed)
      // The room member routes are now before the generic rooms/ route
    }

    // Default: 404 Not Found
    return {
      statusCode: 404,
      body: {
        success: false,
        error: 'Not found',
        timestamp: new Date().toISOString(),
      },
    };
  }
}

// Create and export a singleton server instance
export const houseServer = new HouseServer();

// Main entry point (ES module)
if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('src/server.js')) {
  // Parse command line arguments
  const args = process.argv.slice(2);
  const options = { port: 8000 }; // Default port
  
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--port' && args[i + 1]) {
      options.port = parseInt(args[i + 1], 10);
      i++;
    } else if (args[i] === '--data-dir' && args[i + 1]) {
      options.dataDir = args[i + 1];
      i++;
    } else if (args[i] === '--runtime-model' && args[i + 1]) {
      options.runtime = options.runtime || {};
      options.runtime.model = args[i + 1];
      i++;
    }
  }
  
  // Create server with options and start it
  const server = new HouseServer(options);
  await server.start();
}
