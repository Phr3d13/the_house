import { requireManualTestOptIn } from './manual-opt-in.js';
requireManualTestOptIn('storage.manual.js');

/**
 * Storage Layer Tests
 * Tests for database persistence and CRUD operations
 */

import { ok, equal, deepEqual } from 'assert';
import { DatabaseStorage } from '../src/storage/index.js';
import { rm, mkdir } from 'fs/promises';
import { resolve, join } from 'path';
import { v4 as uuidv4 } from 'uuid';

const TEST_DATA_DIR = resolve('./test/data/storage', `run-${uuidv4()}`);

// Generate unique database path for each test run
const TEST_DB_PATH = resolve(join(TEST_DATA_DIR, `house-test-${uuidv4()}.db`));

// Clean up test database before running tests
async function cleanup() {
  try {
    await rm(TEST_DB_PATH, { force: true });
    // Only clean up storage-specific files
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
await mkdir(TEST_DATA_DIR, { recursive: true });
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

// Test 14: Foreign key enforcement - invalid reference
console.log('Test 14: Foreign key enforcement - invalid reference');
const storage2 = createStorage();
await storage2.initialize();

try {
  // Try to create a memory with a non-existent resident_id
  const invalidMemory = {
    id: 'invalid-memory-001',
    resident_id: 'non-existent-resident',
    type: 'fact',
    content: 'This should fail',
    metadata: {},
  };
  storage2.createMemory(invalidMemory);
  console.log('✗ Foreign key constraint should have been violated');
  process.exit(1);
} catch (error) {
  // Expected - SQLite should reject the insert
  console.log('✓ Invalid foreign key reference rejected as expected\n');
}

// Test 15: Foreign key cascade - delete resident removes memories
console.log('Test 15: Foreign key cascade - delete resident removes memories');
const residentForCascade = {
  id: 'cascade-test-resident',
  name: 'Cascade Test Resident',
  system_prompt: 'Test resident for cascade deletion',
  state: {},
};
storage2.createResident(residentForCascade);

const memoryForCascade = {
  id: 'cascade-memory-001',
  resident_id: 'cascade-test-resident',
  type: 'fact',
  content: 'Memory to be deleted',
  metadata: {},
};
storage2.createMemory(memoryForCascade);

// Verify memory exists
const memoriesBefore = storage2.listMemories('cascade-test-resident');
equal(memoriesBefore.length, 1);

// Delete resident
storage2.deleteResident('cascade-test-resident');

// Verify memory was cascade-deleted
const memoriesAfter = storage2.listMemories('cascade-test-resident');
equal(memoriesAfter.length, 0);
console.log('✓ Cascade deletion of memories works correctly\n');

// Test 16: Foreign key cascade - delete resident removes conversations
console.log('Test 16: Foreign key cascade - delete resident removes conversations');
const residentForConvCascade = {
  id: 'conv-cascade-test-resident',
  name: 'Conversation Cascade Test Resident',
  system_prompt: 'Test resident for conversation cascade',
  state: {},
};
storage2.createResident(residentForConvCascade);

const conversationForCascade = {
  id: 'conv-cascade-001',
  resident_id: 'conv-cascade-test-resident',
  room_id: null,
  summary: 'Conversation to be deleted',
};
storage2.createConversation(conversationForCascade);

// Verify conversation exists
const convsBefore = storage2.listConversations('conv-cascade-test-resident');
equal(convsBefore.length, 1);

// Delete resident
storage2.deleteResident('conv-cascade-test-resident');

// Verify conversation was cascade-deleted
const convsAfter = storage2.listConversations('conv-cascade-test-resident');
equal(convsAfter.length, 0);
console.log('✓ Cascade deletion of conversations works correctly\n');

// Test 17: Foreign key SET NULL - delete room sets room_id to NULL in conversations
console.log('Test 17: Foreign key SET NULL - delete room sets room_id to NULL');
const storage3 = createStorage();
await storage3.initialize();

const roomForSetNull = {
  id: 'setnull-room-001',
  name: 'Room for SET NULL test',
  type: 'shared',
  description: 'Will be deleted',
};
storage3.createRoom(roomForSetNull);

const residentForSetNull = {
  id: 'setnull-resident-001',
  name: 'SET NULL Test Resident',
  system_prompt: 'Test resident for SET NULL',
  state: {},
};
storage3.createResident(residentForSetNull);

const conversationForSetNull = {
  id: 'setnull-conv-001',
  resident_id: 'setnull-resident-001',
  room_id: 'setnull-room-001',
  summary: 'Conversation with room',
};
storage3.createConversation(conversationForSetNull);

// Verify conversation has room_id
const convBefore = storage3.getConversation('setnull-conv-001');
equal(convBefore.room_id, 'setnull-room-001');

// Delete room
storage3.deleteRoom('setnull-room-001');

// Verify conversation's room_id is now NULL
const convAfter = storage3.getConversation('setnull-conv-001');
equal(convAfter.room_id, null);
console.log('✓ SET NULL behavior works correctly\n');

// Test 18: Foreign key cascade - delete room removes room_members
console.log('Test 18: Foreign key cascade - delete room removes room_members');
const roomForMemberCascade = {
  id: 'member-cascade-room-001',
  name: 'Room for member cascade test',
  type: 'shared',
  description: 'Will be deleted',
};
storage3.createRoom(roomForMemberCascade);

const residentForMemberCascade = {
  id: 'member-cascade-resident-001',
  name: 'Member cascade resident',
  system_prompt: 'Test resident',
  state: {},
};
storage3.createResident(residentForMemberCascade);

// Add member to room
storage3.addRoomMember('member-cascade-room-001', 'member-cascade-resident-001');

// Verify member exists
const membersBefore = storage3.listRoomMembers('member-cascade-room-001');
equal(membersBefore.length, 1);

// Delete room
storage3.deleteRoom('member-cascade-room-001');

// Verify member was cascade-deleted
const membersAfter = storage3.listRoomMembers('member-cascade-room-001');
equal(membersAfter.length, 0);
console.log('✓ Cascade deletion of room members works correctly\n');

// Test 19: Foreign key cascade - delete conversation removes messages
console.log('Test 19: Foreign key cascade - delete conversation removes messages');
const storage4 = createStorage();
await storage4.initialize();

const residentForMsgCascade = {
  id: 'msg-cascade-resident-001',
  name: 'Message cascade test resident',
  system_prompt: 'Test resident',
  state: {},
};
storage4.createResident(residentForMsgCascade);

const conversationForMsgCascade = {
  id: 'msg-cascade-conv-001',
  resident_id: 'msg-cascade-resident-001',
  room_id: null,
  summary: 'Conversation for message cascade test',
};
storage4.createConversation(conversationForMsgCascade);

const messageForCascade = {
  id: 'msg-cascade-msg-001',
  conversation_id: 'msg-cascade-conv-001',
  role: 'user',
  content: 'Message to be deleted',
  metadata: {},
};
storage4.createConversationMessage(messageForCascade);

// Verify message exists
const messagesBefore = storage4.listConversationMessages('msg-cascade-conv-001');
equal(messagesBefore.length, 1);

// Delete conversation
storage4.deleteConversation('msg-cascade-conv-001');

// Verify message was cascade-deleted
const messagesAfter = storage4.listConversationMessages('msg-cascade-conv-001');
equal(messagesAfter.length, 0);
console.log('✓ Cascade deletion of conversation messages works correctly\n');

// Final cleanup
console.log('Test 20: Cleanup');
await storage2.close();
await storage3.close();
await storage4.close();
await rm(TEST_DATA_DIR, { recursive: true, force: true });
console.log('✓ Cleanup completed\n');

console.log('All storage tests passed!');
process.exit(0);
