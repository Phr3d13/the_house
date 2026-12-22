/**
 * Tool Registry - Manages custom tool definitions
 * Stores, retrieves, and validates tools for resident use
 */

import fs from 'fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'path';
import { fileURLToPath } from 'url';
import { validateTool, validateToolProposal, CreateToolProposalInputSchema } from './schemas.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

import { builtinTools, RESIDENT_BUILTIN_CAPABILITIES } from './executor.js';

function markNotExecuted(error) {
  if (error && typeof error === 'object') error.not_executed = true;
  return error;
}

/**
 * Tool Registry
 * Manages tool definitions for House residents
 */
export class ToolRegistry {
  /**
   * @param {Object} options - Registry options
   * @param {string} options.dataDir - Data directory for tool storage
   */
  constructor(options = {}) {
    this.dataDir = options.dataDir || null;
    this.tools = new Map(); // id -> tool
    this.proposals = new Map(); // id -> House-owned, non-executable proposal
    this.proposalReviewLocks = new Map(); // serialize competing decisions per proposal
    this.isInitialized = false;
  }

  /**
   * Initialize the registry
   * @param {string} dataDir - Data directory for tool storage
   */
  async initialize(dataDir) {
    if (this.isInitialized) {
      console.log('Tool registry is already initialized');
      return;
    }

    this.dataDir = dataDir;
    const toolsDir = path.join(this.dataDir, 'tools');
    const proposalsDir = path.join(this.dataDir, 'tool-proposals');

    // Definitions and proposals have separate House-owned storage namespaces.
    await fs.mkdir(toolsDir, { recursive: true, mode: 0o700 });
    await fs.mkdir(proposalsDir, { recursive: true, mode: 0o700 });

    await this.#loadTools();
    await this.#loadProposals();

    this.isInitialized = true;
    console.log(`Tool registry initialized with ${this.tools.size} tools`);
  }

  /**
   * Load tools from storage
   */
  async #loadTools() {
    if (!this.dataDir) {
      throw new Error('Data directory not set');
    }

    const toolsDir = path.join(this.dataDir, 'tools');

    try {
      const files = await fs.readdir(toolsDir);

      for (const file of files) {
        if (!file.endsWith('.json')) continue;

        try {
          const filePath = path.join(toolsDir, file);
          const content = await fs.readFile(filePath, 'utf8');
          const tool = validateTool(JSON.parse(content));
          // Apply schema defaults to older persisted definitions as well.
          this.tools.set(tool.id, tool);
        } catch (error) {
          console.warn(`Failed to load tool ${file}: ${error.message}`);
        }
      }
    } catch (error) {
      if (error.code !== 'ENOENT') {
        console.error('Error loading tools:', error.message);
      }
    }
  }

  /**
   * Load resident-authored proposals independently from executable tool definitions.
   */
  async #loadProposals() {
    const proposalsDir = path.join(this.dataDir, 'tool-proposals');
    try {
      for (const file of await fs.readdir(proposalsDir)) {
        if (!file.endsWith('.json')) continue;
        try {
          const proposal = validateToolProposal(JSON.parse(
            await fs.readFile(path.join(proposalsDir, file), 'utf8')
          ));
          this.proposals.set(proposal.id, proposal);
        } catch (error) {
          console.warn(`Failed to load tool proposal ${file}: ${error.message}`);
        }
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }

  /**
   * Submit a resident-authored proposal. Proposals contain no executable code.
   */
  async createToolProposal(residentId, proposalData) {
    if (!this.isInitialized) throw markNotExecuted(new Error('Tool registry not initialized'));
    if (typeof residentId !== 'string' || !residentId.trim()) throw markNotExecuted(new Error('A House resident ID is required'));
    let input;
    try {
      input = CreateToolProposalInputSchema.parse(proposalData);
      if (JSON.stringify(input.parameters || { type: 'object', properties: {} }).length > 32000) {
        throw new Error('Tool proposal parameter schema exceeds 32 KB');
      }
    } catch (error) {
      throw markNotExecuted(error);
    }
    const now = new Date().toISOString();
    let proposal;
    try { proposal = validateToolProposal({
      ...input,
      parameters: input.parameters || { type: 'object', properties: {} },
      id: `proposal-${crypto.randomUUID()}`,
      proposedByResidentId: residentId,
      status: 'pending',
      createdAt: now,
      updatedAt: now,
      reviewedAt: null,
      reviewedByOwnerId: null,
      reviewNote: null,
    }); } catch (error) { throw markNotExecuted(error); }
    await this.#saveProposal(proposal);
    this.proposals.set(proposal.id, proposal);
    return proposal;
  }

  getToolProposal(proposalId) {
    return this.proposals.get(proposalId) || null;
  }

  getToolProposals({ status, residentId } = {}) {
    return Array.from(this.proposals.values())
      .filter(proposal => !status || proposal.status === status)
      .filter(proposal => !residentId || proposal.proposedByResidentId === residentId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  /**
   * Owner review changes proposal status only. Approval does not create an
   * executable tool or install code.
   */
  async reviewToolProposal(proposalId, {
    decision,
    reviewNote = null,
    reviewerOwnerId,
  } = {}) {
    if (!this.isInitialized) throw new Error('Tool registry not initialized');
    if (!['approved', 'rejected'].includes(decision)) {
      throw new Error('Proposal decision must be approved or rejected');
    }
    if (typeof reviewerOwnerId !== 'string' || !reviewerOwnerId.trim()) {
      throw new Error('An authenticated House owner identity is required to review proposals');
    }
    if (reviewNote !== null && (typeof reviewNote !== 'string' || reviewNote.length > 4000)) {
      throw new Error('Review note must be null or a string no longer than 4000 characters');
    }

    // Multiple owner requests can arrive before the first atomic file write
    // completes. Serialize decisions per proposal so a pending proposal cannot
    // be approved and rejected concurrently by racing requests.
    const previous = this.proposalReviewLocks.get(proposalId) || Promise.resolve();
    let release;
    const lock = new Promise(resolve => { release = resolve; });
    this.proposalReviewLocks.set(proposalId, lock);
    await previous;
    try {
      const existing = this.proposals.get(proposalId);
      if (!existing) return null;
      if (existing.status !== 'pending') throw new Error('Only pending tool proposals can be reviewed');
      const now = new Date().toISOString();
      const reviewed = validateToolProposal({
        ...existing,
        status: decision,
        reviewNote,
        reviewedAt: now,
        reviewedByOwnerId: reviewerOwnerId,
        updatedAt: now,
      });
      await this.#saveProposal(reviewed);
      this.proposals.set(proposalId, reviewed);
      return reviewed;
    } finally {
      release();
      if (this.proposalReviewLocks.get(proposalId) === lock) {
        this.proposalReviewLocks.delete(proposalId);
      }
    }
  }

  async #saveProposal(proposal) {
    const proposalsDir = path.join(this.dataDir, 'tool-proposals');
    await fs.mkdir(proposalsDir, { recursive: true, mode: 0o700 });
    const target = path.join(proposalsDir, `${proposal.id}.json`);
    const temporary = `${target}.${crypto.randomUUID()}.tmp`;
    try {
      await fs.writeFile(temporary, JSON.stringify(proposal, null, 2), { mode: 0o600, flag: 'wx' });
      await fs.rename(temporary, target);
    } catch (error) {
      await fs.rm(temporary, { force: true }).catch(() => {});
      throw error;
    }
  }

  /**
   * Get all tools
   * @returns {Array} Array of tool definitions
   */
  getAllTools() {
    return Array.from(this.tools.values());
  }

  /**
   * Get a tool by ID
   * @param {string} toolId - Tool ID
   * @returns {Object|null} Tool definition or null if not found
   */
  getTool(toolId) {
    return this.tools.get(toolId) || null;
  }

  /**
   * Create a new tool
   * @param {Object} toolData - Tool data (name, description, parameters, etc.)
   * @returns {Object} Created tool definition
   */
  async createTool(toolData) {
    if (!this.isInitialized) {
      throw new Error('Tool registry not initialized');
    }

    const now = new Date().toISOString();
    const tool = validateTool({
      ...toolData,
      // A newly authored definition is not implicitly shared with every
      // resident. Explicit null remains the deliberate all-residents value.
      allowedResidentIds: toolData.allowedResidentIds === undefined ? [] : toolData.allowedResidentIds,
      id: `tool-${randomUUID()}`,
      createdAt: now,
      updatedAt: now
    });

    await this.#saveTool(tool);
    this.tools.set(tool.id, tool);

    return tool;
  }

  /**
   * Update an existing tool
   * @param {string} toolId - Tool ID
   * @param {Object} updates - Tool updates
   * @returns {Object|null} Updated tool or null if not found
   */
  async updateTool(toolId, updates) {
    if (!this.isInitialized) {
      throw new Error('Tool registry not initialized');
    }

    const existing = this.tools.get(toolId);
    if (!existing) {
      return null;
    }

    const updated = validateTool({
      ...existing,
      ...updates,
      // Registry identity and creation provenance are immutable. Allowing an
      // update payload to replace id would desynchronize the Map key and the
      // on-disk filename, and could orphan the original definition.
      id: existing.id,
      createdAt: existing.createdAt,
      updatedAt: new Date().toISOString()
    });

    await this.#saveTool(updated);
    this.tools.set(toolId, updated);

    return updated;
  }

  /**
   * Delete a tool
   * @param {string} toolId - Tool ID
   * @returns {boolean} True if tool was deleted
   */
  async deleteTool(toolId) {
    if (!this.isInitialized) {
      throw new Error('Tool registry not initialized');
    }

    if (!this.tools.has(toolId)) {
      return false;
    }

    await this.#deleteToolFile(toolId);
    this.tools.delete(toolId);

    return true;
  }

  /**
   * Enable or disable a tool
   * @param {string} toolId - Tool ID
   * @param {boolean} enabled - Whether to enable the tool
   * @returns {Object|null} Updated tool or null if not found
   */
  async setToolEnabled(toolId, enabled) {
    return this.updateTool(toolId, { enabled });
  }

  /**
   * Check if a resident is allowed to use a tool
   * @param {string} toolId - Tool ID
   * @param {string} residentId - Resident ID
   * @returns {boolean} True if resident can use the tool
   */
  canResidentUseTool(toolId, residentId) {
    const tool = this.tools.get(toolId);
    if (!tool) {
      return false;
    }

    if (!tool.enabled) {
      return false;
    }

    // If allowedResidentIds is null, all residents can use the tool
    if (tool.allowedResidentIds === null) {
      return true;
    }

    return tool.allowedResidentIds.includes(residentId);
  }

  /**
   * Save a tool to storage
   * @param {Object} tool - Tool definition
   */
  async #saveTool(tool) {
    if (!this.dataDir) {
      throw new Error('Data directory not set');
    }

    const toolsDir = path.join(this.dataDir, 'tools');
    const filePath = path.join(toolsDir, `${tool.id}.json`);
    const temporary = `${filePath}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(temporary, JSON.stringify(tool, null, 2), { mode: 0o600, flag: 'wx' });
      await fs.rename(temporary, filePath);
    } catch (error) {
      await fs.rm(temporary, { force: true }).catch(() => {});
      throw error;
    }
  }

  /**
   * Delete a tool file from storage
   * @param {string} toolId - Tool ID
   */
  async #deleteToolFile(toolId) {
    if (!this.dataDir) {
      throw new Error('Data directory not set');
    }

    const filePath = path.join(this.dataDir, 'tools', `${toolId}.json`);

    try {
      await fs.unlink(filePath);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }

  /**
   * Get builtin tools (system-provided tools)
   * @returns {Array} Array of builtin tool definitions
   */
  getBuiltinTools() {
    // Builtin tools are defined in builtinTools
    return Object.entries(builtinTools).map(([name, tool]) => ({
      id: `builtin-${name}`,
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
      enabled: true,
      // Null means all residents are eligible, but the House capability
      // control is still checked at execution time. An unmapped builtin is
      // owner-only and must not be advertised as resident-accessible.
      allowedResidentIds: Object.hasOwn(RESIDENT_BUILTIN_CAPABILITIES, `builtin-${name}`) ? null : []
    }));
  }

  /**
   * Get user-created tools
   * @returns {Array} Array of user tool definitions
   */
  getUserTools() {
    return this.getAllTools().filter(tool => !tool.id.startsWith('builtin-'));
  }
}

// Export singleton instance
export const toolRegistry = new ToolRegistry();
