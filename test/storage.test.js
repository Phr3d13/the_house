/**
 * Storage Layer Tests
 * Tests for database persistence and CRUD operations
 */

import { ok, equal, deepEqual } from 'assert';
import { DatabaseStorage } from '../src/storage/index.js';
import { rm, mkdir } from 'fs/promises';
import { resolve } from 'path';

const TEST_DB_PATH = resolve('./test/data/house-test.db');

// Clean up test database before running tests
async function cleanup() {
  try {
    await rm(TEST_DB_PATH, { force: true });
    await rm(resolve('./test/data'), { recursive: true, force: true });
  } catch {
    // Ignore errors
  }
}

// Create fresh storage instance for each test
function createStorage() {
  return new DatabaseStorage(TEST_DB_PATH);
}

// Test suite
console.log('Running storage tests...\n');

// Test 1: Initialize database
console.log('Test 1: Initialize database');
await cleanup();
const storage1 = createStorage();
await storage1.initialize();
console.log('✓ Database initialized successfully\n');

// Test 2: Create and retrieve resident
console.log('Test 2: Create and retrieve resident');
const resident = {
  id: 'test-resident-001',
  name: 'Test Resident',
  system_prompt: 'You are a test resident.',
  state: { goals: ['test'], preferences: { verbose: true } },
};

const created = storage1.createResident(resident);
equal(created.id, 'test-resident-001');
equal(created.name, 'Test Resident');
equal(created.system_prompt, 'You are a test resident.');
deepEqual(created.state, { goals: ['test'], preferences: { verbose: true } });
console.log('✓ Resident created and retrieved successfully\n');

// Test 3: Get non-existent resident
console.log('Test 3: Get non-existent resident');
const notFound = storage1.getResident('non-existent-id');
equal(notFound, null);
console.log('✓ Non-existent resident returns null\n');

// Test 4: Update resident
console.log('Test 4: Update resident');
const updated = storage1.updateResident('test-resident-001', {
  name: 'Updated Resident',
  state: { goals: ['test', 'updated'], preferences: { verbose: false } },
});
equal(updated.name, 'Updated Resident');
deepEqual(updated.state, { goals: ['test', 'updated'], preferences: { verbose: false } });
console.log('✓ Resident updated successfully\n');

// Test 5: Deactivate resident
console.log('Test 5: Deactivate resident');
const deactivated = storage1.deactivateResident('test-resident-001', 'Testing deactivation');
equal(deactivated.status, 'deactivated');
equal(deactivated.status_reason, 'Testing deactivation');
console.log('✓ Resident deactivated successfully\n');

// Test 6: List residents
console.log('Test 6: List residents');
const resident2 = {
  id: 'test-resident-002',
  name: 'Second Resident',
  system_prompt: 'Another test resident.',
  state: { goals: ['test2'] },
};
storage1.createResident(resident2);

const listed = storage1.listResidents();
equal(listed.data.length, 2);
equal(listed.pagination.total, 2);
console.log('✓ Residents listed successfully\n');

// Test 7: Delete resident
console.log('Test 7: Delete resident');
const deleted = storage1.deleteResident('test-resident-002');
equal(deleted, true);

const notFoundAfterDelete = storage1.getResident('test-resident-002');
equal(notFoundAfterDelete, null);
console.log('✓ Resident deleted successfully\n');

// Test 8: Create and retrieve room
console.log('Test 8: Create and retrieve room');
const room = {
  id: 'test-room-001',
  name: 'Test Room',
  type: 'shared',
  description: 'A test room',
};

const createdRoom = storage1.createRoom(room);
equal(createdRoom.id, 'test-room-001');
equal(createdRoom.name, 'Test Room');
equal(createdRoom.type, 'shared');
equal(createdRoom.description, 'A test room');
console.log('✓ Room created and retrieved successfully\n');

// Test 9: Create and retrieve memory
console.log('Test 9: Create and retrieve memory');
const memory = {
  id: 'test-memory-001',
  resident_id: 'test-resident-001',
  type: 'fact',
  content: 'Test fact',
  metadata: { source: 'test', confidence: 0.95 },
};

const createdMemory = storage1.createMemory(memory);
equal(createdMemory.id, 'test-memory-001');
equal(createdMemory.resident_id, 'test-resident-001');
equal(createdMemory.type, 'fact');
equal(createdMemory.content, 'Test fact');
deepEqual(createdMemory.metadata, { source: 'test', confidence: 0.95 });
console.log('✓ Memory created and retrieved successfully\n');

// Test 10: List memories
console.log('Test 10: List memories');
const memory2 = {
  id: 'test-memory-002',
  resident_id: 'test-resident-001',
  type: 'preference',
  content: 'Test preference',
  metadata: { source: 'test' },
};
storage1.createMemory(memory2);

const memories = storage1.listMemories('test-resident-001');
equal(memories.length, 2);

const facts = storage1.listMemories('test-resident-001', { type: 'fact' });
equal(facts.length, 1);
console.log('✓ Memories listed successfully\n');

// Test 11: Create and retrieve conversation
console.log('Test 11: Create and retrieve conversation');
const conversation = {
  id: 'test-conversation-001',
  resident_id: 'test-resident-001',
  room_id: 'test-room-001',
  summary: 'Test conversation',
};

const createdConversation = storage1.createConversation(conversation);
equal(createdConversation.id, 'test-conversation-001');
equal(createdConversation.resident_id, 'test-resident-001');
equal(createdConversation.room_id, 'test-room-001');
equal(createdConversation.summary, 'Test conversation');
console.log('✓ Conversation created and retrieved successfully\n');

// Test 12: List conversations
console.log('Test 12: List conversations');
const conversation2 = {
  id: 'test-conversation-002',
  resident_id: 'test-resident-001',
};
storage1.createConversation(conversation2);

const conversations = storage1.listConversations('test-resident-001');
equal(conversations.length, 2);
console.log('✓ Conversations listed successfully\n');

// Test 13: Cleanup
console.log('Test 13: Cleanup');
await storage1.close();
await cleanup();
console.log('✓ Cleanup completed\n');

console.log('All storage tests passed!');
