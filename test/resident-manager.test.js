/**
 * Test the resident manager
 */

import { ResidentManager, Resident } from '../src/resident/index.js';

// Test 1: Create a resident
console.log('\n=== Test 1: Create Resident ===');
const manager = new ResidentManager();
const resident = manager.createResident({
  id: 'test-resident-001',
  name: 'Test Resident',
  systemPrompt: 'You are a test resident'
});

console.log('Resident created:', {
  id: resident.id,
  name: resident.name,
  status: resident.status
});

// Test 2: Queue a message
console.log('\n=== Test 2: Queue Message ===');
await resident.queueMessage({
  type: 'user',
  content: 'Hello, how are you?'
});

console.log('Message queued');
console.log('Response queue length:', resident.responseQueue.length);

// Test 3: Get responses
console.log('\n=== Test 3: Get Responses ===');
const responses = manager.getResponses('test-resident-001');
console.log('Responses:', responses);

// Test 4: Manager methods
console.log('\n=== Test 4: Manager Methods ===');
console.log('List residents:', manager.listResidents().map(r => ({ id: r.id, name: r.name })));
console.log('Get resident:', manager.getResident('test-resident-001')?.name);
console.log('Delete resident:', manager.deleteResident('test-resident-001'));
console.log('Get deleted resident:', manager.getResident('test-resident-001'));

console.log('\n=== Resident Manager Tests Complete ===');
process.exit(0);
