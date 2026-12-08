/**
 * Resident Engine
 * Manages resident identity, state, memory, and message processing
 * 
 * This is the core of The House's proto-people architecture:
 * residents have persistent identity, state, and memory that exists
 * independently of any LLM integration.
 */

import { createId, getCurrentTimestamp } from '../types/index.js';

/**
 * Represents a resident in The House
 * A resident has persistent identity, state, memory, and goals
 */
export class Resident {
  /**
   * @param {Object} options - Resident options
   * @param {string} options.id - Unique resident ID
   * @param {string} options.name - Resident name
   * @param {string} options.systemPrompt - System prompt (personality/core identity)
   * @param {Object} options.state - Resident state (memory, goals, preferences)
   * @param {Object} options.runtime - Runtime configuration (optional)
   */
  constructor(options = {}) {
    this.id = options.id || createId();
    this.name = options.name || 'Unknown Resident';
    this.systemPrompt = options.systemPrompt || '';
    this.state = options.state || {};
    this.runtime = options.runtime || null;
    
    // Message queue for this resident
    this.messageQueue = [];
    
    // Status
    this.status = {
      active: true,
      processing: false,
      lastMessageAt: null,
      lastResponseAt: null
    };
    
    // Conversation history (in-memory for now, could be persisted)
    this.conversationHistory = [];
    
    // Response queue for async responses
    this.responseQueue = [];
  }
  
  /**
   * Add a message to the resident's queue
   * @param {Object} message - Message object
   */
  async queueMessage(message) {
    this.messageQueue.push({
      id: createId(),
      ...message,
      queuedAt: getCurrentTimestamp()
    });
    
    this.status.lastMessageAt = getCurrentTimestamp();
    
    // If not processing, start processing
    if (!this.status.processing) {
      this.processQueue();
    }
  }
  
  /**
   * Process the message queue
   */
  async processQueue() {
    if (this.status.processing || this.messageQueue.length === 0) {
      return;
    }
    
    this.status.processing = true;
    
    while (this.messageQueue.length > 0) {
      const message = this.messageQueue.shift();
      
      try {
        const response = await this.processMessage(message);
        
        // Add to conversation history
        this.conversationHistory.push(message, response);
        
        // Add response to response queue for async retrieval
        this.responseQueue.push(response);
        
        // Only save assistant response to database (user message was already saved by API)
        // Response is array from runtime.generateResponse, get first element
        const responseToSave = Array.isArray(response) ? response[0] : response;
        console.log(`[DEBUG] Response to save:`, responseToSave);
        if (responseToSave && responseToSave.content) {
          // Use the message's conversation_id if response doesn't have it
          const conv_id = responseToSave.conversation_id || message.conversation_id;
          const msg_id = responseToSave.message_id || (message.user_message_id ? `${message.user_message_id}_assistant` : createId());
          
          console.log(`[DEBUG] Saving assistant response: conv_id=${conv_id}, msg_id=${msg_id}`);
          if (conv_id) {
            await this.saveMessageToDB(conv_id, 'assistant', responseToSave.content, msg_id, message.user_message_id);
          }
        } else {
          console.log(`[DEBUG] Skipping save: responseToSave=${JSON.stringify(responseToSave)}`);
        }
        
        this.status.lastResponseAt = getCurrentTimestamp();
      } catch (error) {
        console.error(`Error processing message for resident ${this.id}:`, error);
      }
    }
    
    this.status.processing = false;
  }
  
  /**
   * Save a message to the database
   * @param {string} conversation_id - Conversation ID
   * @param {string} role - Message role (user/assistant)
   * @param {string} content - Message content
   * @param {string} message_id - Message ID (optional, will be generated if not provided)
   */
  async saveMessageToDB(conversation_id, role, content, message_id, replyToMessageId = null) {
    try {
      if (!conversation_id) {
        console.warn('[Resident] No conversation_id provided for saveMessageToDB');
        return;
      }
      
      const server = this.runtime?.storage?.getServerInstance();
      if (!server?.api) {
        console.warn('[Resident] No server/api available to save message');
        return;
      }
      
      // Use the API's internal storage directly
      const storage = server.api.storage;
      
      const saved = storage.createConversationMessage({
        id: message_id,
        conversation_id,
        role,
        content,
        metadata: JSON.stringify({
          source: 'resident_manager',
          processedAt: getCurrentTimestamp(),
          ...(replyToMessageId ? { reply_to_message_id: replyToMessageId } : {})
        })
      });
      
      console.log(`[Resident] Saved ${role} message to conversation ${conversation_id}: ${message_id}`);
    } catch (error) {
      console.error(`[Resident] Failed to save ${role} message to DB:`, error);
    }
  }
  
  /**
   * Process a single message
   * @param {Object} message - Message to process
   * @returns {Promise<Object|Array>} Response or array of responses
   */
  async processMessage(message) {
    // If runtime is available, use it to generate response
    if (this.runtime && typeof this.runtime.generateResponse === 'function') {
      const responses = await this.runtime.generateResponse(this.id, message.content);
      
      // Handle both single response and array of responses
      const responseArray = Array.isArray(responses) ? responses : [responses];
      
      // Ensure first response has conversation_id and message_id for DB storage
      if (responseArray.length > 0) {
        const firstResponse = responseArray[0];
        return {
          ...firstResponse,
          conversation_id: message.conversation_id,
          message_id: message.user_message_id ? `${message.user_message_id}_assistant` : createId()
        };
      }
      
      return {
        id: createId(),
        type: 'assistant',
        content: `[${this.name} would respond here with actual LLM-generated content]`,
        residentId: this.id,
        processedAt: getCurrentTimestamp(),
        conversation_id: message.conversation_id,
        message_id: message.user_message_id ? `${message.user_message_id}_assistant` : createId()
      };
    }
    
    // Otherwise, return a placeholder response
    return {
      id: createId(),
      type: 'assistant',
      content: `[${this.name} would respond here with actual LLM-generated content]`,
      residentId: this.id,
      processedAt: getCurrentTimestamp(),
      conversation_id: message.conversation_id,
      message_id: message.user_message_id ? `${message.user_message_id}_assistant` : createId()
    };
  }
  
  /**
   * Get the next response from the response queue
   * @returns {Promise<Object|null>} Response message or null if queue is empty
   */
  async getNextResponse() {
    if (this.responseQueue.length > 0) {
      return this.responseQueue.shift();
    }
    return null;
  }
  
  /**
   * Get all responses from the response queue (non-destructive)
   * @returns {Array} Copy of response queue
   */
  getResponses() {
    return [...this.responseQueue];
  }
  
  /**
   * Clear all responses from the response queue
   */
  clearResponses() {
    this.responseQueue = [];
  }
  
  /**
   * Check if the resident has responses available
   */
  hasResponses() {
    return this.responseQueue.length > 0;
  }
  
  /**
   * Get conversation history
   */
  getHistory() {
    return this.conversationHistory;
  }
  
  /**
   * Update resident state
   * @param {Object} updates - State updates
   */
  updateState(updates) {
    this.state = { ...this.state, ...updates };
    return this;
  }
  
  /**
   * Deactivate the resident
   */
  deactivate() {
    this.status.active = false;
    return this;
  }
  
  /**
   * Activate the resident
   */
  activate() {
    this.status.active = true;
    return this;
  }
}

/**
 * Manages multiple residents
 */
export class ResidentManager {
  constructor() {
    this.residents = new Map(); // id -> Resident
    this.runtime = null;
  }
  
  /**
   * Set the runtime for residents
   * @param {Object} runtime - Runtime with generateResponse method
   */
  setRuntime(runtime) {
    this.runtime = runtime;
    
    // Update all existing residents
    for (const resident of this.residents.values()) {
      resident.runtime = runtime;
    }
  }
  
  /**
   * Create a new resident
   * @param {Object} options - Resident options
   */
  createResident(options = {}) {
    const resident = new Resident(options);
    this.residents.set(resident.id, resident);
    return resident;
  }
  
  /**
   * Get a resident by ID
   * @param {string} id - Resident ID
   */
  getResident(id) {
    return this.residents.get(id) || null;
  }
  
  /**
   * Delete a resident
   * @param {string} id - Resident ID
   */
  deleteResident(id) {
    return this.residents.delete(id);
  }
  
  /**
   * List all residents
   */
  listResidents() {
    return Array.from(this.residents.values());
  }
  
  /**
   * Get responses for a resident
   * @param {string} id - Resident ID
   * @returns {Array} Response messages
   */
  getResponses(id) {
    const resident = this.residents.get(id);
    if (!resident) {
      return [];
    }
    return resident.getResponses();
  }
  
  /**
   * Clear responses for a resident
   * @param {string} id - Resident ID
   */
  clearResponses(id) {
    const resident = this.residents.get(id);
    if (resident) {
      resident.clearResponses();
    }
  }
}
