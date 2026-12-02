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
} from '../types/index.js';
import { DatabaseStorage } from '../storage/index.js';

export class HouseAPI {
  /**
   * @param {DatabaseStorage} storage - Database storage instance
   */
  constructor(storage) {
    this.storage = storage;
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
  createResident(body) {
    console.log('API createResident - body.state type:', typeof body.state, 'value:', body.state);
    
    const resident = ResidentSchema.parse({
      id: body.id,
      name: body.name,
      system_prompt: body.system_prompt,
      state: body.state,
      created_at: body.created_at || new Date().toISOString(),
    });

    console.log('API createResident - resident.state type:', typeof resident.state, 'value:', resident.state);
    const created = this.storage.createResident(resident);
    console.log('API createResident - created.state type:', typeof created.state, 'value:', created.state);

    try {
      const response = ApiResponseSchema.parse({
        success: true,
        data: created,
        timestamp: new Date().toISOString(),
      });
      console.log('API createResident - response.data.state type:', typeof response.data.state, 'value:', response.data.state);
      return response;
    } catch (error) {
      console.error('API createResident - response validation error:', error);
      throw error;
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
  updateResident(id, body) {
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
    if (body.status !== undefined) updates.status = body.status;
    if (body.status_reason !== undefined) updates.status_reason = body.status_reason;

    const updated = this.storage.updateResident(id, updates);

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
  deactivateResident(id, body = {}) {
    const existing = this.storage.getResident(id);
    if (!existing) {
      return ApiResponseSchema.parse({
        success: false,
        error: 'Resident not found',
        timestamp: new Date().toISOString(),
      });
    }

    const reason = body.reason || null;
    const updated = this.storage.deactivateResident(id, reason);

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
  deleteResident(id) {
    const deleted = this.storage.deleteResident(id);

    if (!deleted) {
      return ApiResponseSchema.parse({
        success: false,
        error: 'Resident not found',
        timestamp: new Date().toISOString(),
      });
    }

    return ApiResponseSchema.parse({
      success: true,
      timestamp: new Date().toISOString(),
    });
  }

  // ==================== Room API ====================

  /**
   * Create a new room
   * POST /api/v1/rooms
   * @param {Object} body - Room data
   * @returns {Object} Created room
   */
  createRoom(body) {
    const room = RoomSchema.parse({
      id: body.id,
      name: body.name,
      type: body.type,
      description: body.description,
      created_at: getCurrentTimestamp(),
      updated_at: getCurrentTimestamp(),
    });

    const created = this.storage.createRoom(room);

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
  createMemory(body) {
    const memory = MemorySchema.parse({
      id: body.id,
      resident_id: body.resident_id,
      type: body.type,
      content: body.content,
      metadata: typeof body.metadata === 'string' ? body.metadata : JSON.stringify(body.metadata),
      created_at: getCurrentTimestamp(),
    });

    const created = this.storage.createMemory(memory);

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
    const { resident_id, room_id, summary } = body;

    // Check if resident exists
    const resident = this.storage.getResident(resident_id);
    if (!resident) {
      return ApiResponseSchema.parse({
        success: false,
        error: 'Resident not found',
        timestamp: new Date().toISOString(),
      });
    }

    const conversation = this.storage.createConversation({
      resident_id,
      room_id,
      summary,
    });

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
}
