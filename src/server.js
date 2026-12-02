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

export class HouseServer {
  /**
   * @param {Object} options - Server options
   * @param {number} options.port - Port to listen on
   * @param {string} options.dataDir - Data directory for database
   * @param {string} options.databasePath - Full path to database file (overrides dataDir)
   */
  constructor(options = {}) {
    this.port = options.port || 8000;
    this.dataDir = options.dataDir || './data';
    // Use explicit databasePath if provided, otherwise construct from dataDir
    const databasePath = options.databasePath || resolve(this.dataDir, 'house.db');
    this.storage = new DatabaseStorage(databasePath);
    this.api = new HouseAPI(this.storage);
    this.server = null;
    this.isRunning = false;
    this.activeRequests = 0;
    this.shuttingDown = false;
    this.shutdownDeadline = null;
    this.shutdownAbortController = null;
  }

  /**
   * Initialize the server
   */
  async initialize() {
    await this.storage.initialize();
    console.log(`House Core server initialized with data directory: ${this.dataDir}`);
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
        res.writeHead(response.statusCode || 200, {
          'Content-Type': 'application/json',
        });
        res.end(JSON.stringify(response.body));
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

    // Handle graceful shutdown
    process.on('SIGTERM', async () => {
      await this.stop();
      process.exit(0);
    });

    process.on('SIGINT', async () => {
      await this.stop();
      process.exit(0);
    });
  }

  /**
   * Stop the server with a deadline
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

    console.log('Stopping House Core server...');
    this.shuttingDown = true;

    // Establish absolute shutdown deadline (30 seconds from now)
    const SHUTDOWN_DEADLINE = 30000; // 30 seconds total
    this.shutdownDeadline = Date.now() + SHUTDOWN_DEADLINE;

    // Signal to abort any new requests that exceed deadline
    this.shutdownAbortController = new AbortController();

    // Immediately stop accepting new connections
    // Close the underlying handle to reject new connections
    this.server.closeAllConnections && this.server.closeAllConnections();

    // Wait for active requests to complete, respecting deadline
    const checkInterval = 100;
    let waited = 0;

    while (this.activeRequests > 0) {
      const remaining = this.shutdownDeadline - Date.now();
      if (remaining <= 0) {
        console.log(`Shutdown deadline reached with ${this.activeRequests} active request(s)`);
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(checkInterval, remaining)));
      waited += checkInterval;
    }

    // Close server connection - this will reject any new connections during drain
    if (this.server) {
      await new Promise((resolve, reject) => {
        const checkDeadline = () => {
          const remaining = this.shutdownDeadline - Date.now();
          if (remaining <= 0) {
            // Force close any remaining connections
            try {
              this.server.closeAllConnections && this.server.closeAllConnections();
            } catch (e) {
              // Ignore errors
            }
            reject(new Error('Shutdown deadline exceeded'));
            return;
          }

          try {
            this.server.close(() => {
              resolve();
            });
          } catch (error) {
            reject(error);
          }
        };

        // Start checking immediately
        checkDeadline();
      }).catch((error) => {
        console.log(`Server close: ${error.message}`);
        // Continue to storage close
      });
    }

    // Close storage only after server is fully closed
    try {
      await this.storage.close();
    } catch (error) {
      console.error('Error closing storage:', error);
      throw error;
    }

    this.isRunning = false;
    this.shuttingDown = false;
    this.shutdownDeadline = null;
    this.shutdownAbortController = null;
    console.log('Server stopped');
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
        body: this.api.health(),
      };
    }

    // API v1 routes
    if (pathname.startsWith('/api/v1/')) {
      const path = pathname.substring(8); // Remove '/api/v1/'

      // Residents
      if (path === 'residents') {
        if (method === 'POST') {
          return { statusCode: 201, body: this.api.createResident(body) };
        }
        if (method === 'GET') {
          return { statusCode: 200, body: this.api.listResidents(query) };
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

      // Rooms
      if (path === 'rooms') {
        if (method === 'POST') {
          return { statusCode: 201, body: this.api.createRoom(body) };
        }
        if (method === 'GET') {
          return { statusCode: 200, body: this.api.listRooms(query.type || null) };
        }
      }

      if (path.startsWith('rooms/')) {
        const id = path.substring(6); // Extract ID (length of 'rooms/')
        if (method === 'GET') {
          return { statusCode: 200, body: this.api.getRoom(id) };
        }
      }

      // Memories
      if (path === 'memories') {
        if (method === 'POST') {
          return { statusCode: 201, body: this.api.createMemory(body) };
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
