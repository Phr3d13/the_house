/**
 * API Layer
 * REST API endpoints for House Core
 */

import {
  ResidentSchema,
  RoomSchema,
  MemorySchema,
  ApiResponseSchema,
  getCurrentTimestamp,
  createId,
} from '../types/index.js';
import { DatabaseStorage } from '../storage/index.js';

export class HouseAPI {
  /**
   * @param {DatabaseStorage} storage - Database storage instance
   * @param {Object} [options] - Additional options
   * @param {Object} [options.runtime] - Runtime instance for attach/detach operations
   */
  constructor(storage, options = {}) {
    this.storage = storage;
    this.runtime = options.runtime || null;
    this.runtimeProvisioning = new Map();
  }

  async #ensureResidentRuntime(resident, runtime) {
    if (!runtime) throw new Error('Runtime not attached');
    const residentId = resident.id;
    const currentResident = this.storage.getResident(residentId);
    if (!currentResident || (currentResident.status && currentResident.status !== 'active')) {
      throw new Error('Resident is not active');
    }
    if (runtime.activeSessions?.has(residentId)) {
      return runtime.activeSessions.get(residentId);
    }

    const pending = this.runtimeProvisioning.get(residentId);
    if (pending) return pending;

    const provisioning = (async () => {
      // Re-check after joining the per-resident provisioning queue.
      const latestResident = this.storage.getResident(residentId);
      if (!latestResident || (latestResident.status && latestResident.status !== 'active')) {
        throw new Error('Resident is not active');
      }
      if (runtime.activeSessions?.has(residentId)) {
        return runtime.activeSessions.get(residentId);
      }

      let runtimeResult;
      if (latestResident.runtime_info?.agentId && typeof runtime.resumeResident === 'function') {
        runtimeResult = await runtime.resumeResident(residentId, latestResident.runtime_info.agentId);
      } else {
        runtimeResult = await runtime.createResident(latestResident);
      }

      if (!runtimeResult?.agentId || !runtimeResult?.conversationId) {
        throw new Error('Runtime did not return a valid resident session mapping');
      }

      // Deactivation or deletion may race with an asynchronous runtime start.
      const afterStart = this.storage.getResident(residentId);
      if (!afterStart || (afterStart.status && afterStart.status !== 'active')) {
        await runtime.deleteResident(residentId);
        throw new Error('Resident is not active');
      }

      this.storage.updateResident(residentId, {
        runtime_info: {
          ...(afterStart.runtime_info || {}),
          agentId: runtimeResult.agentId,
          runtimeId: runtimeResult.runtimeId || runtime.runtimeId,
          conversationId: runtimeResult.conversationId,
          startedAt: new Date().toISOString(),
        },
      });
      return runtimeResult;
    })();

    this.runtimeProvisioning.set(residentId, provisioning);
    try {
      return await provisioning;
    } finally {
      if (this.runtimeProvisioning.get(residentId) === provisioning) {
        this.runtimeProvisioning.delete(residentId);
      }
    }
  }

  async #stopResidentRuntime(residentId) {
    // A start/resume may already be in flight when the owner deactivates or
    // deletes the resident. Wait for that operation to observe the inactive
    // House record and clean up its late-created runtime mapping.
    const pending = this.runtimeProvisioning.get(residentId);
    if (pending) {
      try {
        await pending;
      } catch {
        // Failed provisioning leaves no usable session to stop.
      }
    }
    if (this.runtime?.activeSessions?.has(residentId)) {
      await this.runtime.deleteResident(residentId);
    }
  }

  getHouseSettings() { return { success: true, data: this.storage.getHouseSettings(), timestamp: new Date().toISOString() }; }
  updateHouseSettings(body = {}) {
    if (body.default_model !== undefined && (typeof body.default_model !== 'string' || !body.default_model.trim()))
      return { success: false, error: 'default_model must be a non-empty model handle', timestamp: new Date().toISOString() };
    const data = this.storage.updateHouseSettings(body);
    if (body.default_model !== undefined && this.runtime) this.runtime.model = data.default_model;
    return { success: true, data, timestamp: new Date().toISOString() };
  }
  async listAvailableModels() {
    try { return { success: true, data: await this.runtime.listAvailableModels(), timestamp: new Date().toISOString() }; }
    catch (error) { return { success: false, error: error.message, timestamp: new Date().toISOString() }; }
  }

  // ==================== Health Check ====================

  /**
   * Health check endpoint
   * @returns {Object} Health status
   */
  health() {
    return ApiResponseSchema.parse({
      success: true,
      timestamp: new Date().toISOString(),
    });
  }

  // ==================== Resident API ====================

  /**
   * Create a new resident
   * POST /api/v1/residents
   * @param {Object} body - Resident data
   * @returns {Object} Created resident
   */
  async createResident(body) {
    try {
      // Apply schema transformation to ensure state defaults to '{}'
      const validated = ResidentSchema.parse(body);
      const residentData = {
        name: validated.name,
        system_prompt: validated.system_prompt,
        state: { ...(validated.state || {}), configuration: {
          model: body.configuration?.model || validated.state?.configuration?.model || this.runtime?.model || 'ollama/qwen3:0.6b',
          ...(validated.state?.configuration || {}),
          ...(body.configuration || {})
        } },
        created_at: validated.created_at,
      };

      // Preserve provided ID if present, otherwise generate one
      if (validated.id) {
        residentData.id = validated.id;
      } else {
        residentData.id = createId();
      }

      const created = this.storage.createResident(residentData);

      // If runtime is available, attach it to the new resident
      if (this.runtime) {
        try {
          const result = await this.runtime.createResident(created);
          
          // Update resident with runtime info
          this.storage.updateResident(created.id, {
            runtime_info: {
              agentId: result.agentId,
              runtimeId: result.runtimeId || this.runtime.runtimeId,
              conversationId: result.conversationId,
              startedAt: new Date().toISOString(),
            },
          });
        } catch (runtimeError) {
          console.error('[createResident] Failed to attach runtime:', runtimeError.message);
          // Don't fail the resident creation if runtime attach fails
        }
      }

      return ApiResponseSchema.parse({
        success: true,
        data: this.storage.getResident(created.id),
        timestamp: new Date().toISOString(),
      });
    } catch (error) {
      console.error('[createResident] Error:', error.message);
      return {
        success: false,
        error: error.message || 'Failed to create resident',
        timestamp: new Date().toISOString(),
      };
    }
  }

  /**
   * Get a resident by ID
   * GET /api/v1/residents/{id}
   * @param {string} id - Resident ID
   * @returns {Object} Resident or error
   */
  getResident(id) {
    const resident = this.storage.getResident(id);

    if (!resident) {
      return ApiResponseSchema.parse({
        success: false,
        error: 'Resident not found',
        timestamp: new Date().toISOString(),
      });
    }

    return ApiResponseSchema.parse({
      success: true,
      data: resident,
      timestamp: new Date().toISOString(),
    });
  }

  /**
   * List all residents
   * GET /api/v1/residents
   * @param {Object} query - Query parameters
   * @returns {Object} Paginated residents
   */
  listResidents(query = {}) {
    const result = this.storage.listResidents(query);

    return ApiResponseSchema.parse({
      success: true,
      data: result,
      timestamp: new Date().toISOString(),
    });
  }

  /**
   * Update a resident
   * PATCH /api/v1/residents/{id}
   * @param {string} id - Resident ID
   * @param {Object} body - Updates to apply
   * @returns {Object} Updated resident or error
   */
  async updateResident(id, body) {
    if (body.status !== undefined || body.status_reason !== undefined) {
      return ApiResponseSchema.parse({
        success: false,
        error: 'Resident lifecycle state must be changed through the activate or deactivate operation',
        timestamp: new Date().toISOString(),
      });
    }
    const existing = this.storage.getResident(id);
    if (!existing) {
      return ApiResponseSchema.parse({
        success: false,
        error: 'Resident not found',
        timestamp: new Date().toISOString(),
      });
    }

    const updates = {};
    
    if (body.name !== undefined) updates.name = body.name;
    if (body.system_prompt !== undefined) updates.system_prompt = body.system_prompt;
    if (body.state !== undefined) updates.state = body.state;

    const config = body.configuration || {};
    const priorConfig = existing.state?.configuration || {};
    const nextConfig = { ...priorConfig };
    for (const key of ['model', 'model_settings', 'context_window_limit']) if (config[key] !== undefined) nextConfig[key] = config[key];
    if (Object.keys(config).length) {
      if (config.model !== undefined && (typeof config.model !== 'string' || !config.model.trim())) throw new Error('configuration.model must be a non-empty model handle');
      updates.state = { ...(existing.state || {}), configuration: nextConfig };
    }
    if (existing.runtime_info?.agentId && (Object.keys(config).length || body.name !== undefined || body.system_prompt !== undefined)) {
      await this.runtime.updateResidentConfiguration(id, existing.runtime_info.agentId, {
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.system_prompt !== undefined ? { system_prompt: body.system_prompt } : {}),
        ...nextConfig
      });
    }
    const updated = this.storage.updateResident(id, updates);

    return ApiResponseSchema.parse({
      success: true,
      data: updated,
      timestamp: new Date().toISOString(),
    });
  }

  /**
   * Reactivate a deactivated resident without creating a new identity.
   * Its existing runtime association is resumed lazily on the next turn.
   */
  activateResident(id) {
    const existing = this.storage.getResident(id);
    if (!existing) {
      return ApiResponseSchema.parse({
        success: false,
        error: 'Resident not found',
        timestamp: new Date().toISOString(),
      });
    }
    if (existing.status === 'active') {
      return ApiResponseSchema.parse({
        success: true,
        data: existing,
        timestamp: new Date().toISOString(),
      });
    }
    const updated = this.storage.activateResident(id);
    this.storage.addAgencyActivity({
      resident_id: id,
      activity_type: 'decision',
      summary: 'Resident reactivated by House owner',
      details: { previous_status: existing.status || 'active' },
    });
    return ApiResponseSchema.parse({
      success: true,
      data: updated,
      timestamp: new Date().toISOString(),
    });
  }

  /**
   * Deactivate a resident
   * POST /api/v1/residents/{id}/deactivate
   * @param {string} id - Resident ID
   * @param {Object} body - Deactivation data
   * @returns {Object} Deactivated resident or error
   */
  async deactivateResident(id, body = {}) {
    const existing = this.storage.getResident(id);
    if (!existing) {
      return ApiResponseSchema.parse({
        success: false,
        error: 'Resident not found',
        timestamp: new Date().toISOString(),
      });
    }

    const reason = body.reason || null;
    // Stop accepting new turns immediately at the API boundary, then remove
    // the in-memory runtime mapping. House identity and history remain intact.
    const updated = this.storage.deactivateResident(id, reason);
    await this.#stopResidentRuntime(id);

    return ApiResponseSchema.parse({
      success: true,
      data: updated,
      timestamp: new Date().toISOString(),
    });
  }

  /**
   * Delete a resident
   * DELETE /api/v1/residents/{id}
   * @param {string} id - Resident ID
   * @returns {Object} Success or error
   */
  async deleteResident(id) {
    const existing = this.storage.getResident(id);
    if (!existing) {
      return ApiResponseSchema.parse({
        success: false,
        error: 'Resident not found',
        timestamp: new Date().toISOString(),
      });
    }

    // Mark inactive before awaiting runtime cleanup so no new turn can begin.
    this.storage.deactivateResident(id, 'Resident deleted by House owner');
    await this.#stopResidentRuntime(id);
    const deleted = this.storage.deleteResident(id);
    if (!deleted) {
      return ApiResponseSchema.parse({
        success: false,
        error: 'Resident could not be deleted',
        timestamp: new Date().toISOString(),
      });
    }

    return ApiResponseSchema.parse({
      success: true,
      timestamp: new Date().toISOString(),
    });
  }

  // ==================== House Agency API ====================

  createGoal(residentId, body = {}) {
    if (!this.storage.getResident(residentId)) return { success: false, error: 'Resident not found', timestamp: new Date().toISOString() };
    if (typeof body.title !== 'string' || !body.title.trim()) return { success: false, error: 'Goal title is required', timestamp: new Date().toISOString() };
    const goal = this.storage.createGoal({ ...body, resident_id: residentId, title: body.title.trim() });
    this.storage.addAgencyActivity({
      resident_id: residentId, goal_id: goal.id, activity_type: 'decision',
      summary: `Goal created: ${goal.title}`, details: { source: 'house-api' },
    });
    return { success: true, data: goal, timestamp: new Date().toISOString() };
  }

  listGoals(residentId, query = {}) {
    if (!this.storage.getResident(residentId)) return { success: false, error: 'Resident not found', timestamp: new Date().toISOString() };
    return { success: true, data: this.storage.listGoals(residentId, query), timestamp: new Date().toISOString() };
  }

  updateGoal(residentId, goalId, body = {}) {
    const existing = this.storage.getGoal(goalId);
    if (!existing || existing.resident_id !== residentId) return { success: false, error: 'Goal not found for this resident', timestamp: new Date().toISOString() };
    const allowed = ['title', 'description', 'status', 'priority', 'rationale', 'review_at'];
    const updates = Object.fromEntries(allowed.filter(key => body[key] !== undefined).map(key => [key, body[key]]));
    if (updates.title !== undefined && (typeof updates.title !== 'string' || !updates.title.trim())) return { success: false, error: 'Goal title must be a non-empty string', timestamp: new Date().toISOString() };
    const goal = this.storage.updateGoal(goalId, updates);
    this.storage.addAgencyActivity({ resident_id: residentId, goal_id: goalId, activity_type: 'decision', summary: `Goal updated: ${goal.title}`, details: { changed_fields: Object.keys(updates) } });
    return { success: true, data: goal, timestamp: new Date().toISOString() };
  }

  createTask(residentId, body = {}) {
    if (!this.storage.getResident(residentId)) return { success: false, error: 'Resident not found', timestamp: new Date().toISOString() };
    if (typeof body.title !== 'string' || !body.title.trim()) return { success: false, error: 'Task title is required', timestamp: new Date().toISOString() };
    if (body.goal_id) {
      const goal = this.storage.getGoal(body.goal_id);
      if (!goal || goal.resident_id !== residentId) return { success: false, error: 'Goal not found for this resident', timestamp: new Date().toISOString() };
    }
    const task = this.storage.createTask({ ...body, resident_id: residentId, title: body.title.trim() });
    this.storage.addAgencyActivity({ resident_id: residentId, goal_id: task.goal_id, task_id: task.id, activity_type: 'decision', summary: `Task created: ${task.title}`, details: { source: 'house-api' } });
    return { success: true, data: task, timestamp: new Date().toISOString() };
  }

  listTasks(residentId, query = {}) {
    if (!this.storage.getResident(residentId)) return { success: false, error: 'Resident not found', timestamp: new Date().toISOString() };
    return { success: true, data: this.storage.listTasks(residentId, query), timestamp: new Date().toISOString() };
  }

  updateTask(residentId, taskId, body = {}) {
    const existing = this.storage.getTask(taskId);
    if (!existing || existing.resident_id !== residentId) return { success: false, error: 'Task not found for this resident', timestamp: new Date().toISOString() };
    if (body.goal_id) {
      const goal = this.storage.getGoal(body.goal_id);
      if (!goal || goal.resident_id !== residentId) return { success: false, error: 'Goal not found for this resident', timestamp: new Date().toISOString() };
    }
    const allowed = ['goal_id', 'title', 'description', 'status', 'priority', 'due_at', 'next_action', 'provenance'];
    const updates = Object.fromEntries(allowed.filter(key => body[key] !== undefined).map(key => [key, body[key]]));
    if (updates.title !== undefined && (typeof updates.title !== 'string' || !updates.title.trim())) return { success: false, error: 'Task title must be a non-empty string', timestamp: new Date().toISOString() };
    const task = this.storage.updateTask(taskId, updates);
    this.storage.addAgencyActivity({ resident_id: residentId, goal_id: task.goal_id, task_id: taskId, activity_type: 'decision', summary: `Task updated: ${task.title}`, details: { changed_fields: Object.keys(updates) } });
    return { success: true, data: task, timestamp: new Date().toISOString() };
  }

  createProject(residentId, body = {}) {
    if (!this.storage.getResident(residentId)) return { success: false, error: 'Resident not found', timestamp: new Date().toISOString() };
    if (typeof body.title !== 'string' || !body.title.trim()) return { success: false, error: 'Project title is required', timestamp: new Date().toISOString() };
    const project = this.storage.createProject({ ...body, owner_resident_id: residentId, title: body.title.trim() });
    return { success: true, data: project, timestamp: new Date().toISOString() };
  }

  listProjects(residentId) {
    if (!this.storage.getResident(residentId)) return { success: false, error: 'Resident not found', timestamp: new Date().toISOString() };
    return { success: true, data: this.storage.listProjects(residentId), timestamp: new Date().toISOString() };
  }

  createWorkCheckpoint(residentId, body = {}) {
    if (!this.storage.getResident(residentId)) return { success: false, error: 'Resident not found', timestamp: new Date().toISOString() };
    if (typeof body.intent !== 'string' || !body.intent.trim()) return { success: false, error: 'Checkpoint intent is required', timestamp: new Date().toISOString() };
    if (body.goal_id) {
      const goal = this.storage.getGoal(body.goal_id);
      if (!goal || goal.resident_id !== residentId) return { success: false, error: 'Goal not found for this resident', timestamp: new Date().toISOString() };
    }
    if (body.task_id) {
      const task = this.storage.getTask(body.task_id);
      if (!task || task.resident_id !== residentId) return { success: false, error: 'Task not found for this resident', timestamp: new Date().toISOString() };
    }
    if (body.conversation_id) {
      const conversation = this.storage.getConversation(body.conversation_id);
      if (!conversation || conversation.resident_id !== residentId) return { success: false, error: 'Conversation not found for this resident', timestamp: new Date().toISOString() };
    }
    const checkpoint = this.storage.createWorkCheckpoint({
      ...body, resident_id: residentId, intent: body.intent.trim(),
    });
    this.storage.addAgencyActivity({
      resident_id: residentId, goal_id: checkpoint.goal_id, task_id: checkpoint.task_id,
      activity_type: 'checkpoint', summary: 'Work checkpoint saved',
      details: { checkpoint_id: checkpoint.id, status: checkpoint.status },
    });
    return { success: true, data: checkpoint, timestamp: new Date().toISOString() };
  }

  listWorkCheckpoints(residentId, query = {}) {
    if (!this.storage.getResident(residentId)) return { success: false, error: 'Resident not found', timestamp: new Date().toISOString() };
    return { success: true, data: this.storage.listWorkCheckpoints(residentId, query), timestamp: new Date().toISOString() };
  }

  updateWorkCheckpoint(residentId, checkpointId, body = {}) {
    const existing = this.storage.getWorkCheckpoint(checkpointId);
    if (!existing || existing.resident_id !== residentId) return { success: false, error: 'Checkpoint not found for this resident', timestamp: new Date().toISOString() };
    for (const [field, getter, label] of [
      ['goal_id', id => this.storage.getGoal(id), 'Goal'],
      ['task_id', id => this.storage.getTask(id), 'Task'],
      ['conversation_id', id => this.storage.getConversation(id), 'Conversation'],
    ]) {
      if (body[field]) {
        const record = getter(body[field]);
        if (!record || record.resident_id !== residentId) return { success: false, error: `${label} not found for this resident`, timestamp: new Date().toISOString() };
      }
    }
    const allowed = ['goal_id', 'task_id', 'conversation_id', 'intent', 'completed_steps',
      'findings', 'unresolved_questions', 'next_action', 'status'];
    const updates = Object.fromEntries(allowed.filter(key => body[key] !== undefined).map(key => [key, body[key]]));
    const checkpoint = this.storage.updateWorkCheckpoint(checkpointId, updates);
    this.storage.addAgencyActivity({
      resident_id: residentId, goal_id: checkpoint.goal_id, task_id: checkpoint.task_id,
      activity_type: 'checkpoint', summary: 'Work checkpoint updated',
      details: { checkpoint_id: checkpointId, status: checkpoint.status },
    });
    return { success: true, data: checkpoint, timestamp: new Date().toISOString() };
  }

  async runAgencyCycle(residentId, body = {}) {
    const resident = this.storage.getResident(residentId);
    if (!resident) return { success: false, error: 'Resident not found', timestamp: new Date().toISOString() };
    if (resident.status && resident.status !== 'active') {
      return { success: false, error: 'Resident is not active', timestamp: new Date().toISOString() };
    }
    if (!this.runtime?.isInitialized) return { success: false, error: 'Resident runtime is not initialized', timestamp: new Date().toISOString() };

    try {
      await this.#ensureResidentRuntime(resident, this.runtime);

      const conversations = this.storage.listConversations(residentId);
      const conversation = conversations[0] || this.storage.createConversation({
        resident_id: residentId,
        summary: 'Resident agency planning session',
      });
      const prompt = [
        'The House owner has explicitly started one bounded planning cycle.',
        'Review your own House goals and tasks using the House tools available to you.',
        'Decide whether one useful, concrete next planning step is warranted.',
        'You may create one goal or task, or update one task. You may also choose to wait.',
        'Do not use shell, filesystem, network, or external services.',
        'Do not claim work is completed unless it has actually been completed outside this planning cycle.',
        'Do not mark tasks completed or cancelled. Do not change another resident\'s records.',
        'You have a maximum of one successful planning mutation in this cycle.',
        'Explain briefly what you considered, what you changed (if anything), and the next sensible step.',
      ].join(' ');

      const userMessage = this.storage.createConversationMessage({
        conversation_id: conversation.id,
        role: 'user',
        content: prompt,
        metadata: { source: 'house-agency-cycle', owner_triggered: true },
      });
      const response = await this.runtime.generateResponse(residentId, prompt, 'user', {
        maxToolMutations: 1,
        agencyCycle: true,
        timeout: body.timeout || 60000,
        requestId: userMessage.id,
      });
      const assistantMessage = this.storage.createConversationMessage({
        conversation_id: conversation.id,
        role: 'assistant',
        content: response.content,
        metadata: { source: 'house-agency-cycle', runtime_message_ids: response.runtimeMessageIds || [] },
      });
      this.storage.addAgencyActivity({
        resident_id: residentId,
        activity_type: 'decision',
        status: 'completed',
        summary: 'Owner-triggered agency planning cycle completed',
        details: { conversation_id: conversation.id, action_budget: 1 },
      });
      return {
        success: true,
        data: {
          resident_id: residentId,
          conversation_id: conversation.id,
          user_message: userMessage,
          assistant_message: assistantMessage,
          action_budget: 1,
          owner_triggered: true,
        },
        timestamp: new Date().toISOString(),
      };
    } catch (error) {
      this.storage.addAgencyActivity({
        resident_id: residentId,
        activity_type: 'decision',
        status: 'failed',
        summary: 'Owner-triggered agency planning cycle failed',
        details: { error: error.message },
      });
      return { success: false, error: error.message, timestamp: new Date().toISOString() };
    }
  }

  listAgencyActivity(residentId, query = {}) {
    if (!this.storage.getResident(residentId)) return { success: false, error: 'Resident not found', timestamp: new Date().toISOString() };
    return { success: true, data: this.storage.listAgencyActivity(residentId, query), timestamp: new Date().toISOString() };
  }

  // ==================== Resident Relationships and Shared Conversations ====================

  createRelationship(residentId, body = {}) {
    const otherId = body.other_resident_id;
    if (!this.storage.getResident(residentId)) return { success: false, error: 'Resident not found', timestamp: new Date().toISOString() };
    if (typeof otherId !== 'string' || !otherId || otherId === residentId) {
      return { success: false, error: 'A relationship requires a different other_resident_id', timestamp: new Date().toISOString() };
    }
    if (!this.storage.getResident(otherId)) return { success: false, error: 'Other resident not found', timestamp: new Date().toISOString() };
    try {
      const relationship = this.storage.createRelationship({
        resident_id: residentId,
        other_resident_id: otherId,
        relationship_type: typeof body.relationship_type === 'string' && body.relationship_type.trim()
          ? body.relationship_type.trim() : 'acquaintance',
        context: {},
      });
      this.storage.addAgencyActivity({
        resident_id: residentId, activity_type: 'decision',
        summary: 'Resident relationship created',
        details: { relationship_id: relationship.id, other_resident_id: otherId },
      });
      return { success: true, data: relationship, timestamp: new Date().toISOString() };
    } catch (error) {
      return { success: false, error: error.message, timestamp: new Date().toISOString() };
    }
  }

  listRelationships(residentId) {
    if (!this.storage.getResident(residentId)) return { success: false, error: 'Resident not found', timestamp: new Date().toISOString() };
    return { success: true, data: this.storage.listRelationships(residentId), timestamp: new Date().toISOString() };
  }

  createSharedConversation(residentId, body = {}) {
    if (!this.storage.getResident(residentId)) return { success: false, error: 'Resident not found', timestamp: new Date().toISOString() };
    if (typeof body.title !== 'string' || !body.title.trim()) return { success: false, error: 'Shared conversation title is required', timestamp: new Date().toISOString() };
    if (body.member_resident_ids !== undefined && (!Array.isArray(body.member_resident_ids) || body.member_resident_ids.some(id => typeof id !== 'string'))) {
      return { success: false, error: 'member_resident_ids must be an array of resident IDs', timestamp: new Date().toISOString() };
    }
    const memberIds = [...new Set(body.member_resident_ids || [])];
    for (const memberId of memberIds) {
      if (!this.storage.getResident(memberId)) return { success: false, error: 'Every shared conversation member must be an existing resident', timestamp: new Date().toISOString() };
    }
    try {
      const conversation = this.storage.createSharedConversation({
        title: body.title.trim(),
        created_by_resident_id: residentId,
        member_resident_ids: memberIds,
      });
      this.storage.addAgencyActivity({
        resident_id: residentId, activity_type: 'decision',
        summary: 'Shared resident conversation created',
        details: { shared_conversation_id: conversation.id, member_resident_ids: conversation.members.map(member => member.resident_id) },
      });
      return { success: true, data: conversation, timestamp: new Date().toISOString() };
    } catch (error) {
      return { success: false, error: error.message, timestamp: new Date().toISOString() };
    }
  }

  listSharedConversations(residentId) {
    if (!this.storage.getResident(residentId)) return { success: false, error: 'Resident not found', timestamp: new Date().toISOString() };
    return { success: true, data: this.storage.listSharedConversations(residentId), timestamp: new Date().toISOString() };
  }

  getSharedConversation(residentId, conversationId) {
    if (!this.storage.getResident(residentId)) return { success: false, error: 'Resident not found', timestamp: new Date().toISOString() };
    const conversation = this.storage.getSharedConversation(conversationId);
    if (!conversation || !this.storage.isSharedConversationMember(conversationId, residentId)) {
      return { success: false, error: 'Shared conversation not found for this resident', timestamp: new Date().toISOString() };
    }
    return { success: true, data: conversation, timestamp: new Date().toISOString() };
  }

  removeSharedConversationMember(residentId, conversationId, memberResidentId) {
    if (!this.storage.getResident(residentId)) return { success: false, error: 'Resident not found', timestamp: new Date().toISOString() };
    if (typeof memberResidentId !== 'string' || !memberResidentId) {
      return { success: false, error: 'member_resident_id is required', timestamp: new Date().toISOString() };
    }
    const conversation = this.storage.getSharedConversation(conversationId);
    if (!conversation || conversation.created_by_resident_id !== residentId) {
      return { success: false, error: 'Shared conversation not found for this resident as owner', timestamp: new Date().toISOString() };
    }
    if (memberResidentId === residentId) {
      return { success: false, error: 'The conversation owner cannot remove themselves; archive the conversation instead', timestamp: new Date().toISOString() };
    }
    const removed = this.storage.removeSharedConversationMember(
      conversationId, residentId, memberResidentId
    );
    if (!removed) {
      return { success: false, error: 'Member not found or membership cannot be removed', timestamp: new Date().toISOString() };
    }
    this.storage.addAgencyActivity({
      resident_id: residentId,
      activity_type: 'decision',
      summary: 'Shared conversation member access revoked',
      details: { shared_conversation_id: conversationId, removed_resident_id: memberResidentId },
    });
    return {
      success: true,
      data: this.storage.getSharedConversation(conversationId),
      timestamp: new Date().toISOString(),
    };
  }

  archiveSharedConversation(residentId, conversationId) {
    if (!this.storage.getResident(residentId)) return { success: false, error: 'Resident not found', timestamp: new Date().toISOString() };
    const conversation = this.storage.getSharedConversation(conversationId);
    if (!conversation || conversation.created_by_resident_id !== residentId) {
      return { success: false, error: 'Shared conversation not found for this resident as owner', timestamp: new Date().toISOString() };
    }
    const archived = this.storage.archiveSharedConversation(conversationId, residentId);
    if (!archived) return { success: false, error: 'Shared conversation is not active', timestamp: new Date().toISOString() };
    this.storage.addAgencyActivity({
      resident_id: residentId, activity_type: 'decision',
      summary: 'Shared resident conversation archived',
      details: { shared_conversation_id: conversationId },
    });
    return { success: true, data: archived, timestamp: new Date().toISOString() };
  }

  addSharedMessage(residentId, conversationId, body = {}) {
    if (!this.storage.getResident(residentId)) return { success: false, error: 'Resident not found', timestamp: new Date().toISOString() };
    if (typeof body.content !== 'string' || !body.content.trim()) return { success: false, error: 'Message content is required', timestamp: new Date().toISOString() };
    if (!this.storage.isSharedConversationMember(conversationId, residentId)) {
      return { success: false, error: 'Shared conversation not found for this resident', timestamp: new Date().toISOString() };
    }
    try {
      const message = this.storage.addSharedMessage({
        conversation_id: conversationId,
        sender_resident_id: residentId,
        content: body.content,
        metadata: { source: 'house-shared-conversation' },
      });
      this.storage.addAgencyActivity({
        resident_id: residentId, activity_type: 'note',
        summary: 'Message added to shared resident conversation',
        details: { shared_conversation_id: conversationId, message_id: message.id },
      });
      return { success: true, data: message, timestamp: new Date().toISOString() };
    } catch (error) {
      return { success: false, error: error.message, timestamp: new Date().toISOString() };
    }
  }

  listSharedMessages(residentId, conversationId, query = {}) {
    if (!this.storage.getResident(residentId)) return { success: false, error: 'Resident not found', timestamp: new Date().toISOString() };
    const messages = this.storage.listSharedMessages(conversationId, residentId, {
      limit: Math.min(Math.max(Number.parseInt(query.limit, 10) || 50, 1), 500),
      offset: Math.max(Number.parseInt(query.offset, 10) || 0, 0),
    });
    if (messages === null) return { success: false, error: 'Shared conversation not found for this resident', timestamp: new Date().toISOString() };
    return { success: true, data: messages, timestamp: new Date().toISOString() };
  }

  // ==================== Room API ====================

  /**
   * Create a new room
   * POST /api/v1/rooms
   * @param {Object} body - Room data
   * @returns {Object} Created room
   */
  async createRoom(body) {
    // If ID is provided in body, use it; otherwise generate a new one
    const roomData = {
      name: body.name,
      type: body.type,
      description: body.description,
    };

    // Preserve provided ID if present, otherwise generate one
    if (body.id) {
      roomData.id = body.id;
    } else {
      roomData.id = createId();
    }

    const created = this.storage.createRoom(roomData);

    return ApiResponseSchema.parse({
      success: true,
      data: created,
      timestamp: new Date().toISOString(),
    });
  }

  /**
   * Get a room by ID
   * GET /api/v1/rooms/{id}
   * @param {string} id - Room ID
   * @returns {Object} Room or error
   */
  getRoom(id) {
    const room = this.storage.getRoom(id);

    if (!room) {
      return ApiResponseSchema.parse({
        success: false,
        error: 'Room not found',
        timestamp: new Date().toISOString(),
      });
    }

    return ApiResponseSchema.parse({
      success: true,
      data: room,
      timestamp: new Date().toISOString(),
    });
  }

  /**
   * List all rooms
   * GET /api/v1/rooms
   * @param {string} type - Filter by room type (optional)
   * @returns {Object} Rooms
   */
  listRooms(type = null) {
    const rooms = this.storage.listRooms(type);

    return ApiResponseSchema.parse({
      success: true,
      data: rooms,
      timestamp: new Date().toISOString(),
    });
  }

  // ==================== Memory API ====================

  /**
   * Create a new memory
   * POST /api/v1/memories
   * @param {Object} body - Memory data
   * @returns {Object} Created memory
   */
  async createMemory(body) {
    // If ID is provided in body, use it; otherwise generate a new one
    const memoryData = {
      resident_id: body.resident_id,
      type: body.type,
      content: body.content,
      metadata: typeof body.metadata === 'string' ? body.metadata : JSON.stringify(body.metadata),
    };

    // Preserve provided ID if present, otherwise generate one
    if (body.id) {
      memoryData.id = body.id;
    } else {
      memoryData.id = createId();
    }

    const created = this.storage.createMemory(memoryData);

    return ApiResponseSchema.parse({
      success: true,
      data: created,
      timestamp: new Date().toISOString(),
    });
  }

  /**
   * Get a memory by ID
   * GET /api/v1/memories/{id}
   * @param {string} id - Memory ID
   * @returns {Object} Memory or error
   */
  getMemory(id) {
    const memory = this.storage.getMemory(id);

    if (!memory) {
      return ApiResponseSchema.parse({
        success: false,
        error: 'Memory not found',
        timestamp: new Date().toISOString(),
      });
    }

    return ApiResponseSchema.parse({
      success: true,
      data: memory,
      timestamp: new Date().toISOString(),
    });
  }

  /**
   * List memories for a resident
   * GET /api/v1/residents/{resident_id}/memories
   * @param {string} resident_id - Resident ID
   * @param {Object} query - Query parameters
   * @returns {Object} Memories
   */
  listMemories(resident_id, query = {}) {
    const { type, limit = 50, offset = 0 } = query;

    // Check if resident exists
    const resident = this.storage.getResident(resident_id);
    if (!resident) {
      return ApiResponseSchema.parse({
        success: false,
        error: 'Resident not found',
        timestamp: new Date().toISOString(),
      });
    }

    const memories = this.storage.listMemories(resident_id, {
      type,
      limit,
      offset,
    });

    return ApiResponseSchema.parse({
      success: true,
      data: memories,
      timestamp: new Date().toISOString(),
    });
  }

  /**
   * Delete a memory
   * DELETE /api/v1/memories/{id}
   * @param {string} id - Memory ID
   * @returns {Object} Success or error
   */
  deleteMemory(id) {
    const deleted = this.storage.deleteMemory(id);

    if (!deleted) {
      return ApiResponseSchema.parse({
        success: false,
        error: 'Memory not found',
        timestamp: new Date().toISOString(),
      });
    }

    return ApiResponseSchema.parse({
      success: true,
      timestamp: new Date().toISOString(),
    });
  }

  // ==================== Conversation API ====================

  /**
   * Create a new conversation
   * POST /api/v1/conversations
   * @param {Object} body - Conversation data
   * @returns {Object} Created conversation
   */
  createConversation(body) {
    const { resident_id, room_id, summary, id, message } = body;

    // Check if resident exists
    const resident = this.storage.getResident(resident_id);
    if (!resident) {
      return ApiResponseSchema.parse({
        success: false,
        error: 'Resident not found',
        timestamp: new Date().toISOString(),
      });
    }

    // Generate ID if not provided
    const conversationId = id || createId();

    const conversation = this.storage.createConversation({
      id: conversationId,
      resident_id,
      room_id,
      summary,
    });

    // If a message is provided, create it in the conversation
    if (message) {
      this.storage.createConversationMessage({
        conversation_id: conversationId,
        role: 'user',
        content: message,
        metadata: {
          source: 'api',
          timestamp: new Date().toISOString(),
        },
      });
    }

    return ApiResponseSchema.parse({
      success: true,
      data: conversation,
      timestamp: new Date().toISOString(),
    });
  }

  /**
   * Get a conversation by ID
   * GET /api/v1/conversations/{id}
   * @param {string} id - Conversation ID
   * @returns {Object} Conversation or error
   */
  getConversation(id) {
    const conversation = this.storage.getConversation(id);

    if (!conversation) {
      return ApiResponseSchema.parse({
        success: false,
        error: 'Conversation not found',
        timestamp: new Date().toISOString(),
      });
    }

    return ApiResponseSchema.parse({
      success: true,
      data: conversation,
      timestamp: new Date().toISOString(),
    });
  }

  /**
   * List conversations for a resident
   * GET /api/v1/residents/{resident_id}/conversations
   * @param {string} resident_id - Resident ID
   * @returns {Object} Conversations
   */
  listConversations(resident_id) {
    // Check if resident exists
    const resident = this.storage.getResident(resident_id);
    if (!resident) {
      return ApiResponseSchema.parse({
        success: false,
        error: 'Resident not found',
        timestamp: new Date().toISOString(),
      });
    }

    const conversations = this.storage.listConversations(resident_id);

    return ApiResponseSchema.parse({
      success: true,
      data: conversations,
      timestamp: new Date().toISOString(),
    });
  }

  // ==================== Shutdown Negotiation API ====================

  /**
   * Mark a resident as ready for shutdown
   * POST /api/v1/residents/{id}/shutdown/ready
   * @param {string} id - Resident ID
   * @returns {Object} Success or error
   */
  residentShutdownReady(id) {
    const resident = this.storage.getResident(id);
    if (!resident) {
      return ApiResponseSchema.parse({
        success: false,
        error: 'Resident not found',
        timestamp: new Date().toISOString(),
      });
    }

    // Update resident state to mark shutdown ready
    this.storage.updateResident(id, {
      state: {
        ...(typeof resident.state === 'object' ? resident.state : {}),
        shutdown_ready: true,
        shutdown_at: new Date().toISOString(),
      },
    });

    return ApiResponseSchema.parse({
      success: true,
      data: this.storage.getResident(id),
      timestamp: new Date().toISOString(),
    });
  }

  /**
   * Check if all residents are ready for shutdown
   * GET /api/v1/shutdown/ready
   * @returns {Object} Shutdown readiness status
   */
  allResidentsShutdownReady() {
    const allResidents = this.storage.listResidents({ perPage: 1000 });
    const residents = allResidents.data || allResidents;

    const readyCount = residents.filter(r => {
      const state = typeof r.state === 'object' ? r.state : {};
      return state.shutdown_ready === true;
    }).length;

    const totalCount = residents.length;
    const allReady = totalCount > 0 && readyCount === totalCount;

    return ApiResponseSchema.parse({
      success: true,
      data: {
        all_ready: allReady,
        ready_count: readyCount,
        total_count: totalCount,
        timestamp: new Date().toISOString(),
      },
      timestamp: new Date().toISOString(),
    });
  }

  /**
   * Send heartbeat to indicate resident is active
   * POST /api/v1/residents/{id}/heartbeat
   * @param {string} id - Resident ID
   * @returns {Object} Success or error
   */
  residentHeartbeat(id) {
    const resident = this.storage.getResident(id);
    if (!resident) {
      return ApiResponseSchema.parse({
        success: false,
        error: 'Resident not found',
        timestamp: new Date().toISOString(),
      });
    }

    // Update heartbeat timestamp
    const updated = this.storage.updateHeartbeat(id);

    return ApiResponseSchema.parse({
      success: true,
      data: updated,
      timestamp: new Date().toISOString(),
    });
  }

  // ==================== Conversation Messages API ====================

  /**
   * Add a message to a conversation
   * POST /api/v1/conversations/{conversation_id}/messages
   * @param {string} conversation_id - Conversation ID
   * @param {Object} body - Message data
   * @returns {Object} Created message
   */
  async addConversationMessage(conversation_id, body = {}) {
    const { role, content, metadata } = body;
    const timestamp = new Date().toISOString();

    if (!['user', 'assistant', 'system', 'tool'].includes(role)) {
      return ApiResponseSchema.parse({
        success: false,
        error: 'Invalid role. Must be one of: user, assistant, system, tool',
        timestamp,
      });
    }
    if (typeof content !== 'string' || !content.trim()) {
      return ApiResponseSchema.parse({
        success: false,
        error: 'Message content must be a non-empty string',
        timestamp,
      });
    }

    const conversation = this.storage.getConversation(conversation_id);
    if (!conversation) {
      return ApiResponseSchema.parse({
        success: false,
        error: 'Conversation not found',
        timestamp,
      });
    }

    const conversationResident = this.storage.getResident(conversation.resident_id);
    if (!conversationResident) {
      return ApiResponseSchema.parse({
        success: false,
        error: 'The conversation resident no longer exists',
        timestamp,
      });
    }
    if (conversationResident.status && conversationResident.status !== 'active') {
      return ApiResponseSchema.parse({
        success: false,
        error: 'Resident is not active',
        timestamp,
      });
    }

    // House persistence is canonical and happens before runtime execution.
    // A runtime outage must never erase a message the user already sent.
    const userMessage = this.storage.createConversationMessage({
      id: body.id || createId(),
      conversation_id,
      role,
      content,
      metadata: JSON.stringify({
        ...(metadata && typeof metadata === 'object' ? metadata : {}),
        source: metadata?.source || 'house_api',
        created_at: timestamp,
      }),
    });

    if (role !== 'user') {
      return ApiResponseSchema.parse({
        success: true,
        data: { message: userMessage, status: 'stored' },
        timestamp: new Date().toISOString(),
      });
    }

    const residentId = conversation.resident_id;
    const resident = this.storage.getResident(residentId);
    if (!resident) {
      return ApiResponseSchema.parse({
        success: true,
        data: {
          user_message: userMessage,
          assistant_message: null,
          status: 'failed',
          error: 'The conversation resident no longer exists',
        },
        timestamp: new Date().toISOString(),
      });
    }

    if (!this.runtime) {
      return ApiResponseSchema.parse({
        success: true,
        data: {
          user_message: userMessage,
          assistant_message: null,
          status: 'stored',
          error: 'Message saved by The House; no runtime is currently attached to generate a reply',
        },
        timestamp: new Date().toISOString(),
      });
    }

    try {
      // Re-establish the runtime mapping when needed. Resident identity and
      // conversation history remain House-owned across runtime reconnects.
      await this.#ensureResidentRuntime(resident, this.runtime);

      const runtimeReply = await this.runtime.generateResponse(
        residentId,
        content,
        'user',
        { requestId: userMessage.id }
      );

      const assistantMessage = this.storage.createConversationMessage({
        id: createId(),
        conversation_id,
        role: 'assistant',
        content: runtimeReply.content,
        metadata: JSON.stringify({
          source: 'house_runtime',
          reply_to_message_id: userMessage.id,
          runtime: {
            adapter: 'letta',
            agent_id: runtimeReply.agentId,
            conversation_id: runtimeReply.conversationId,
            message_ids: runtimeReply.runtimeMessageIds || [],
          },
          created_at: new Date().toISOString(),
        }),
      });

      return ApiResponseSchema.parse({
        success: true,
        data: {
          user_message: userMessage,
          assistant_message: assistantMessage,
          status: 'completed',
        },
        timestamp: new Date().toISOString(),
      });
    } catch (runtimeError) {
      // Preserve the user message and expose the failed turn honestly. The
      // House transcript is authoritative; Letta's transcript is diagnostic.
      console.error('[House conversation] Resident turn failed:', runtimeError);
      return ApiResponseSchema.parse({
        success: true,
        data: {
          user_message: userMessage,
          assistant_message: null,
          status: 'failed',
          error: runtimeError.message || 'Resident runtime failed',
        },
        timestamp: new Date().toISOString(),
      });
    }
  }

  /**
   * Resident-oriented convenience endpoint. It resolves or creates a House
   * conversation, then uses the exact same canonical message pipeline as the
   * conversation endpoint. No separate in-memory queue or transcript exists.
   */
  async sendResidentMessage(residentId, body = {}) {
    const resident = this.storage.getResident(residentId);
    if (!resident) {
      return ApiResponseSchema.parse({
        success: false,
        error: 'Resident not found',
        timestamp: new Date().toISOString(),
      });
    }

    let conversation = body.conversation_id
      ? this.storage.getConversation(body.conversation_id)
      : null;
    if (body.conversation_id && !conversation) {
      return ApiResponseSchema.parse({
        success: false,
        error: 'Conversation not found',
        timestamp: new Date().toISOString(),
      });
    }
    if (conversation && conversation.resident_id !== residentId) {
      return ApiResponseSchema.parse({
        success: false,
        error: 'Conversation does not belong to this resident',
        timestamp: new Date().toISOString(),
      });
    }

    // A caller that omits a conversation ID starts a new House conversation;
    // never silently append to an arbitrary existing thread.
    if (!conversation) {
      conversation = this.storage.createConversation({
        id: createId(),
        resident_id: residentId,
        summary: typeof body.message === 'string' ? body.message.slice(0, 80) : 'Conversation',
      });
    }

    return this.addConversationMessage(conversation.id, {
      role: 'user',
      content: body.message,
      metadata: { source: 'resident_message_api' },
    });
  }

  /**
   * List messages in a conversation
   * GET /api/v1/conversations/{conversation_id}/messages
   * @param {string} conversation_id - Conversation ID
   * @param {Object} query - Query parameters
   * @returns {Object} Messages
   */
  listConversationMessages(conversation_id, query = {}) {
    const { limit = 50, offset = 0 } = query;

    const messages = this.storage.listConversationMessages(conversation_id, {
      limit,
      offset,
    });

    return ApiResponseSchema.parse({
      success: true,
      data: messages,
      timestamp: new Date().toISOString(),
    });
  }

  /**
   * Check for crash recovery needs
   * GET /api/v1/residents/crash-recovery
   * @returns {Object} Residents needing recovery
   */
  getCrashRecoveryList() {
    const residents = this.storage.getCrashRecoveryList();

    return ApiResponseSchema.parse({
      success: true,
      data: {
        residents,
        count: residents.length,
        timestamp: new Date().toISOString(),
      },
      timestamp: new Date().toISOString(),
    });
  }

  /**
   * Clear crash recovery flag for a resident
   * POST /api/v1/residents/{id}/crash-recovery/cleared
   * @param {string} id - Resident ID
   * @returns {Object} Success or error
   */
  clearCrashRecovery(id) {
    const resident = this.storage.getResident(id);
    if (!resident) {
      return ApiResponseSchema.parse({
        success: false,
        error: 'Resident not found',
        timestamp: new Date().toISOString(),
      });
    }

    const updated = this.storage.setCrashRecovery(id, false);

    return ApiResponseSchema.parse({
      success: true,
      data: updated,
      timestamp: new Date().toISOString(),
    });
  }

  /**
   * Get responses for a resident
   * GET /api/v1/residents/{resident_id}/responses
   * @param {string} resident_id - Resident ID
   * @returns {Object} List of responses
   */
  getResponses(resident_id, query = {}) {
    const resident = this.storage.getResident(resident_id);
    if (!resident) {
      return ApiResponseSchema.parse({
        success: false,
        error: 'Resident not found',
        timestamp: new Date().toISOString(),
      });
    }

    const server = this.storage.getServerInstance();
    const residentManager = server?.residentManager;
    
    // If resident manager is available, use it to get responses
    if (residentManager) {
      const responses = residentManager.getResponses(resident_id);
      
      // Also get responses from conversation_messages table
      const conversations = this.storage.listConversations(resident_id);
      const conversation = query.conversation_id
        ? conversations.find(item => item.id === query.conversation_id)
        : conversations[0];
      const conversationResponses = conversation
        ? this.storage.listConversationMessages(conversation.id).filter(message => message.role === 'assistant')
        : [];
      
      return ApiResponseSchema.parse({
        success: true,
        data: {
          responses,
          conversation_responses: conversationResponses,
          timestamp: new Date().toISOString()
        },
        timestamp: new Date().toISOString()
      });
    }
    
    // Fallback: Get responses from conversation_messages table
    const conversations = this.storage.listConversations(resident_id);
    const conversation = query.conversation_id
      ? conversations.find(item => item.id === query.conversation_id)
      : conversations[0];
    const responses = conversation
      ? this.storage.listConversationMessages(conversation.id).filter(message => message.role === 'assistant')
      : [];
    
    return ApiResponseSchema.parse({
      success: true,
      data: {
        responses,
        timestamp: new Date().toISOString()
      },
      timestamp: new Date().toISOString()
    });
  }

  /**
   * Clear responses for a resident
   * POST /api/v1/residents/{resident_id}/responses/clear
   * @param {string} resident_id - Resident ID
   * @returns {Object} Success or error
   */
  clearResponses(resident_id) {
    const resident = this.storage.getResident(resident_id);
    if (!resident) {
      return ApiResponseSchema.parse({
        success: false,
        error: 'Resident not found',
        timestamp: new Date().toISOString(),
      });
    }

    const server = this.storage.getServerInstance();
    const residentManager = server?.residentManager;
    
    // If resident manager is available, clear responses there
    if (residentManager) {
      residentManager.clearResponses(resident_id);
    }
    
    // Also clear conversation messages
    const conversation = this.storage.listConversations(resident_id)[0];
    if (conversation) {
      // Get all messages in the conversation
      const messages = this.storage.listConversationMessages(conversation.id);
      
      // Delete assistant messages
      for (const msg of messages) {
        if (msg.role === 'assistant') {
          this.storage.deleteConversationMessage(msg.id);
        }
      }
    }
    
    return ApiResponseSchema.parse({
      success: true,
      data: {
        message: 'Responses cleared',
        timestamp: new Date().toISOString()
      },
      timestamp: new Date().toISOString()
    });
  }

  // ==================== Runtime Attachment API ====================

  /**
   * Attach a runtime to a resident (mark as running)
   * POST /api/v1/residents/{id}/runtime-attach
   * @param {string} id - Resident ID
   * @param {Object} body - Runtime info
   * @returns {Object} Updated resident
   */
  attachRuntime(id, body) {
    const resident = this.storage.getResident(id);
    if (!resident) {
      return ApiResponseSchema.parse({
        success: false,
        error: 'Resident not found',
        timestamp: new Date().toISOString(),
      });
    }

    // Update runtime info and heartbeat
    const runtimeInfo = body.runtime_info || {};
    const updatedState = {
      ...(typeof resident.state === 'object' ? resident.state : {}),
      runtime_attached: true,
      runtime_id: runtimeInfo.id || body.runtime_id,
      runtime_started_at: new Date().toISOString(),
    };

    this.storage.updateResident(id, {
      state: updatedState,
    });

    // Update heartbeat
    this.storage.updateHeartbeat(id);

    return ApiResponseSchema.parse({
      success: true,
      data: this.storage.getResident(id),
      timestamp: new Date().toISOString(),
    });
  }

  /**
   * Detach runtime from a resident (mark as stopped)
   * POST /api/v1/residents/{id}/runtime-detach
   * @param {string} id - Resident ID
   * @returns {Object} Success or error
   */
  detachRuntime(id) {
    const resident = this.storage.getResident(id);
    if (!resident) {
      return ApiResponseSchema.parse({
        success: false,
        error: 'Resident not found',
        timestamp: new Date().toISOString(),
      });
    }

    const updatedState = {
      ...(typeof resident.state === 'object' ? resident.state : {}),
      runtime_attached: false,
      runtime_stopped_at: new Date().toISOString(),
    };

    this.storage.updateResident(id, {
      state: updatedState,
    });

    return ApiResponseSchema.parse({
      success: true,
      data: this.storage.getResident(id),
      timestamp: new Date().toISOString(),
    });
  }

  // ==================== Room Member API ====================

  /**
   * Join a room
   * POST /api/v1/residents/{resident_id}/join-room
   * @param {string} resident_id - Resident ID
   * @param {Object} body - Room join data
   * @returns {Object} Room member or error
   */
  joinRoom(resident_id, body) {
    const resident = this.storage.getResident(resident_id);
    if (!resident) {
      return ApiResponseSchema.parse({
        success: false,
        error: 'Resident not found',
        timestamp: new Date().toISOString(),
      });
    }

    const { room_id, role = 'member' } = body;

    // Check if room exists
    const room = this.storage.getRoom(room_id);
    if (!room) {
      return ApiResponseSchema.parse({
        success: false,
        error: 'Room not found',
        timestamp: new Date().toISOString(),
      });
    }

    // Check if already a member
    const existing = this.storage.getRoomMember(room_id, resident_id);
    if (existing) {
      return ApiResponseSchema.parse({
        success: false,
        error: 'Already a member of this room',
        timestamp: new Date().toISOString(),
      });
    }

    const member = this.storage.addRoomMember(room_id, resident_id, role);

    return ApiResponseSchema.parse({
      success: true,
      data: {
        ...member,
        room,
        resident,
      },
      timestamp: new Date().toISOString(),
    });
  }

  /**
   * Leave a room
   * POST /api/v1/residents/{resident_id}/leave-room
   * @param {string} resident_id - Resident ID
   * @param {Object} body - Room leave data
   * @returns {Object} Success or error
   */
  leaveRoom(resident_id, body) {
    const resident = this.storage.getResident(resident_id);
    if (!resident) {
      return ApiResponseSchema.parse({
        success: false,
        error: 'Resident not found',
        timestamp: new Date().toISOString(),
      });
    }

    const { room_id } = body;

    const removed = this.storage.removeRoomMember(room_id, resident_id);

    if (!removed) {
      return ApiResponseSchema.parse({
        success: false,
        error: 'Not a member of this room',
        timestamp: new Date().toISOString(),
      });
    }

    return ApiResponseSchema.parse({
      success: true,
      data: { room_id, resident_id, left_at: new Date().toISOString() },
      timestamp: new Date().toISOString(),
    });
  }

  /**
   * List room members
   * GET /api/v1/rooms/{room_id}/members
   * @param {string} room_id - Room ID
   * @returns {Object[]} Room members
   */
  listRoomMembers(room_id) {
    const room = this.storage.getRoom(room_id);
    if (!room) {
      return ApiResponseSchema.parse({
        success: false,
        error: 'Room not found',
        timestamp: new Date().toISOString(),
      });
    }

    const members = this.storage.listRoomMembers(room_id);

    // Enrich with resident details
    const enrichedMembers = members.map(member => ({
      ...member,
      resident: this.storage.getResident(member.resident_id),
    }));

    return ApiResponseSchema.parse({
      success: true,
      data: enrichedMembers,
      timestamp: new Date().toISOString(),
    });
  }

  // ==================== Runtime Integration API ====================

  /**
   * Attach runtime to a resident
   * POST /api/v1/residents/{resident_id}/runtime-attach
   * @param {string} resident_id - Resident ID
   * @param {Object} body - Runtime options (optional)
   * @returns {Object} Runtime session info
   */
  async attachRuntime(resident_id, body = {}) {
    const resident = this.storage.getResident(resident_id);
    if (!resident) {
      return ApiResponseSchema.parse({
        success: false,
        error: 'Resident not found',
        timestamp: new Date().toISOString(),
      });
    }

    // Get runtime from body.serverInstance or from this.runtime (server instance)
    const server = body?.serverInstance || (this.runtime ? { runtime: this.runtime } : null);
    if (!server || !server.runtime) {
      return ApiResponseSchema.parse({
        success: false,
        error: 'Runtime not available',
        timestamp: new Date().toISOString(),
      });
    }

    // Check if runtime is already attached to this resident
    if (resident.runtime_info && resident.runtime_info.agentId) {
      return ApiResponseSchema.parse({
        success: false,
        error: 'Runtime is already attached to this resident',
        timestamp: new Date().toISOString(),
      });
    }

    // Create resident in runtime (must await since it's async)
    const result = await server.runtime.createResident(resident);

    // Update resident with runtime info
    this.storage.updateResident(resident_id, {
      runtime_info: {
        agentId: result.agentId,
        sessionId: result.sessionId,
        attachedAt: new Date().toISOString(),
      },
    });

    return ApiResponseSchema.parse({
      success: true,
      data: result,
      timestamp: new Date().toISOString(),
    });
  }

  /**
   * Detach runtime from a resident
   * POST /api/v1/residents/{resident_id}/runtime-detach
   * @param {string} resident_id - Resident ID
   * @returns {Object} Success or error
   */
  detachRuntime(resident_id) {
    const resident = this.storage.getResident(resident_id);
    if (!resident) {
      return ApiResponseSchema.parse({
        success: false,
        error: 'Resident not found',
        timestamp: new Date().toISOString(),
      });
    }

    // Get runtime from server instance
    const server = this.storage.getServerInstance();
    if (!server || !server.runtime) {
      return ApiResponseSchema.parse({
        success: false,
        error: 'Runtime not available',
        timestamp: new Date().toISOString(),
      });
    }

    // Check if resident has runtime info
    if (!resident.runtime_info) {
      return ApiResponseSchema.parse({
        success: false,
        error: 'Runtime not attached to this resident',
        timestamp: new Date().toISOString(),
      });
    }

    // Delete resident from runtime
    server.runtime.deleteResident(resident_id);

    // Remove runtime info from resident
    this.storage.updateResident(resident_id, {
      runtime_info: null,
    });

    return ApiResponseSchema.parse({
      success: true,
      data: { resident_id, detachedAt: new Date().toISOString() },
      timestamp: new Date().toISOString(),
    });
  }

  /**
   * Generate a response to a message (waits for assistant response)
   * POST /api/v1/residents/{resident_id}/generate
   * @param {string} resident_id - Resident ID
   * @param {Object} body - Message data
   * @param {string} body.message - Message content
   * @param {number} [body.timeout=30000] - Timeout in milliseconds
   * @returns {Object} Response data with assistant message
   */
  async generateMessage(resident_id, body = {}, options = {}) {
    const resident = this.storage.getResident(resident_id);
    if (!resident) {
      return ApiResponseSchema.parse({
        success: false,
        error: 'Resident not found',
        timestamp: new Date().toISOString(),
      });
    }

    if (resident.status && resident.status !== 'active') {
      return ApiResponseSchema.parse({
        success: false,
        error: 'Resident is not active',
        timestamp: new Date().toISOString(),
      });
    }

    const message = body.message;
    if (!message) {
      return ApiResponseSchema.parse({
        success: false,
        error: 'Message content is required',
        timestamp: new Date().toISOString(),
      });
    }

    // Get or create conversation for this resident
    let conversation = null;
    if (options.conversation_id) {
      conversation = this.storage.getConversation(options.conversation_id);
      if (!conversation || conversation.resident_id !== resident_id) {
        return ApiResponseSchema.parse({
          success: false,
          error: 'Conversation not found for this resident',
          timestamp: new Date().toISOString(),
        });
      }
    } else {
      const conversations = this.storage.listConversations(resident_id);
      if (conversations.length > 0) {
        conversation = conversations[0];
      }
    }

    // Create conversation if none exists
    if (!conversation) {
      conversation = this.storage.createConversation({
        resident_id,
        summary: `Conversation started on ${new Date().toISOString()}`,
      });
    }

    // Ensure this House resident has a live runtime session before queuing
    // work. Residents created before runtime provisioning was connected may
    // have no Letta agent/session yet; without this, the queue only times out.
    const server = this.storage.getServerInstance();
    if (server?.runtime) {
      await this.#ensureResidentRuntime(resident, server.runtime);
    }

    // Store the user's message in conversation_messages
    const userMessage = this.storage.createConversationMessage({
      conversation_id: conversation.id,
      role: 'user',
      content: message,
      metadata: {
        source: 'api',
        timestamp: new Date().toISOString(),
      },
    });

    // Use runtime.generateResponse to wait for assistant response
    // Reuse the server instance obtained before provisioning.
    
    if (!server || !server.runtime) {
      return ApiResponseSchema.parse({
        success: false,
        error: 'Runtime not attached',
        timestamp: new Date().toISOString(),
      });
    }

    try {
      // Get timeout from options (set by server) or fall back to body or default
      const timeout = options.timeout || (body && body.timeout) || 30000;
      
      // Wait for the assistant response
      const responses = await server.runtime.generateResponse(
        resident_id, 
        message, 
        'user', 
        { timeout }
      );

      // Runtime.generateResponse returns one normalized assistant message,
      // not an array. Accept an array as a compatibility shape for older
      // adapters, but persist the current object contract directly.
      const assistantResponse = Array.isArray(responses) ? responses[0] : responses;
      let assistantMessage = null;
      if (assistantResponse && typeof assistantResponse.content === 'string' && assistantResponse.content.trim()) {
        assistantMessage = this.storage.createConversationMessage({
          conversation_id: conversation.id,
          role: 'assistant',
          content: assistantResponse.content,
          metadata: {
            source: 'runtime',
            agent_id: assistantResponse.agentId,
            timestamp: new Date().toISOString(),
          },
        });
      }

      return ApiResponseSchema.parse({
        success: true,
        data: {
          user_message: userMessage,
          assistant_message: assistantMessage,
          responses: responses,
          conversation_id: conversation.id,
          resident_id: resident_id,
          timestamp: new Date().toISOString()
        },
        timestamp: new Date().toISOString()
      });
    } catch (error) {
      console.error(`Error generating response for resident ${resident_id}:`, error);
      return ApiResponseSchema.parse({
        success: false,
        error: error.message || 'Failed to generate response',
        timestamp: new Date().toISOString(),
      });
    }
  }

  /**
   * Send a message to a resident (fire-and-forget)
   * POST /api/v1/residents/{resident_id}/message
   * @param {string} resident_id - Resident ID
   * @param {Object} body - Message data
   * @param {string} body.message - Message content
   * @param {boolean} [body.stream=false] - Whether to stream response
   * @returns {Object} Response data
   */
  async sendMessage(resident_id, body = {}, options = {}) {
    const resident = this.storage.getResident(resident_id);
    if (!resident) {
      return ApiResponseSchema.parse({
        success: false,
        error: 'Resident not found',
        timestamp: new Date().toISOString(),
      });
    }

    if (resident.status && resident.status !== 'active') {
      return ApiResponseSchema.parse({
        success: false,
        error: 'Resident is not active',
        timestamp: new Date().toISOString(),
      });
    }

    const message = body.message;
    if (!message) {
      return ApiResponseSchema.parse({
        success: false,
        error: 'Message content is required',
        timestamp: new Date().toISOString(),
      });
    }

    // Get or create conversation for this resident
    // If conversation_id is provided in options, use it; otherwise create new
    let conversation = null;
    if (options.conversation_id) {
      conversation = this.storage.getConversation(options.conversation_id);
      if (!conversation || conversation.resident_id !== resident_id) {
        return ApiResponseSchema.parse({
          success: false,
          error: 'Conversation not found for this resident',
          timestamp: new Date().toISOString(),
        });
      }
    } else {
      // Find most recent conversation for this resident
      const conversations = this.storage.listConversations(resident_id);
      if (conversations.length > 0) {
        conversation = conversations[0];
      }
    }

    // Create conversation if none exists
    if (!conversation) {
      conversation = this.storage.createConversation({
        resident_id,
        summary: `Conversation started on ${new Date().toISOString()}`,
      });
    }

    // Provision the runtime before accepting work. This is the fire-and-forget
    // endpoint used by the client; provisioning only in generateMessage() leaves
    // this normal conversation path with no active runtime session.
    const server = this.storage.getServerInstance();
    if (!server?.runtime) {
      return ApiResponseSchema.parse({
        success: false,
        error: 'Runtime not attached to this resident',
        timestamp: new Date().toISOString(),
      });
    }

    try {
      await this.#ensureResidentRuntime(resident, server.runtime);
    } catch (runtimeError) {
      console.error('[sendMessage] Runtime provisioning failed:', runtimeError);
      return ApiResponseSchema.parse({
        success: false,
        error: `Resident runtime could not be started: ${runtimeError.message}`,
        timestamp: new Date().toISOString(),
      });
    }

    // Store the user's message in conversation_messages only after the runtime
    // is ready, so a provisioning failure does not leave an unprocessable message.
    const userMessage = this.storage.createConversationMessage({
      conversation_id: conversation.id,
      role: 'user',
      content: message,
      metadata: {
        source: 'api',
        timestamp: new Date().toISOString(),
      },
    });

    // Determine if streaming is enabled (not yet supported with fire-and-forget)
    const isStreaming = body.stream === true;

    // Use resident manager to queue the message for processing
    const residentManager = server?.residentManager;
    
    // If resident manager is available, use it to queue the message
    if (residentManager) {
      // Get or create resident in the manager
      let managerResident = residentManager.getResident(resident_id);
      if (!managerResident) {
        // Create a new resident in the manager with the same data
        managerResident = residentManager.createResident({
          id: resident_id,
          name: resident.name,
          systemPrompt: resident.system_prompt,
          state: resident.state // Already parsed by storage
        });
        // Set runtime if available
        if (server.runtime) {
          managerResident.runtime = server.runtime;
        }
      }
      
      // Queue the message for processing
      await managerResident.queueMessage({
        type: 'user',
        content: message,
        conversation_id: conversation.id,
        user_message_id: userMessage.id
      });
      
      // Return immediate response - message has been queued
      return ApiResponseSchema.parse({
        success: true,
        data: {
          queued: true,
          message_id: userMessage.id,
          conversation_id: conversation.id,
          resident_id: resident_id,
          note: 'Message queued for processing. Check /api/v1/residents/' + resident_id + '/responses for the assistant reply.',
          timestamp: new Date().toISOString()
        },
        timestamp: new Date().toISOString()
      });
    }
    
    // Fallback: Use runtime if resident manager is not available
    if (!server || !server.runtime) {
      return ApiResponseSchema.parse({
        success: false,
        error: 'Runtime not attached to this resident',
        timestamp: new Date().toISOString(),
      });
    }
    
    // Note: The fire-and-forget runtime.sendMessage doesn't return responses
    // So we just queue it and return immediately
    server.runtime.sendMessage(resident_id, message, 'user', {
      stream: isStreaming
    });
    
    // Return immediate response
    return ApiResponseSchema.parse({
      success: true,
      data: {
        queued: true,
        message_id: userMessage.id,
        conversation_id: conversation.id,
        resident_id: resident_id,
        note: 'Message queued for processing',
        timestamp: new Date().toISOString()
      },
      timestamp: new Date().toISOString()
    });
  }
}
