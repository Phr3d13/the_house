import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseStorage } from '../src/storage/index.js';
import { ToolExecutor } from '../src/tool/executor.js';
import { createResidentPrincipal } from '../src/security/authorization.js';

test('resident session inspection lists and reads only that resident autonomy and dreaming history', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'house-agency-session-inspection-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => { await storage.close(); await rm(directory, { recursive: true, force: true }); });

  const residentId = randomUUID();
  const otherResidentId = randomUUID();
  storage.createResident({ id: residentId, name: 'Session Resident', system_prompt: 'Test', state: {} });
  storage.createResident({ id: otherResidentId, name: 'Other Resident', system_prompt: 'Test', state: {} });

  const conversation = storage.createConversation({
    resident_id: residentId, summary: 'Private autonomy history', kind: 'autonomy',
  });
  const turnId = randomUUID();
  storage.createConversationTurn({
    resident_id: residentId,
    conversation_id: conversation.id,
    idempotency_key: 'autonomy-session-test',
    user_message: {
      id: turnId,
      content: 'Scheduled autonomy planning cycle',
      metadata: { source: 'house-autonomy-cycle', wake_reason: 'scheduled' },
    },
  });
  storage.startConversationTurn(turnId);
  storage.completeConversationTurn(turnId, {
    id: randomUUID(), conversation_id: conversation.id, role: 'assistant',
    content: 'DECISION: wait. CHANGE: None.',
  });

  const runId = randomUUID();
  storage.addAgencyActivity({
    resident_id: residentId, activity_type: 'note', status: 'started',
    summary: 'Dreaming reflection started',
    details: { source: 'house-dreaming', trigger: 'scheduled', run_id: runId, experience_count: 8 },
  });
  storage.addAgencyActivity({
    resident_id: residentId, activity_type: 'note', status: 'completed',
    summary: 'Dreaming reflection completed',
    details: { source: 'house-dreaming', trigger: 'scheduled', run_id: runId, experience_count: 8, memory_count: 2 },
  });
  storage.addAgencyActivity({
    resident_id: otherResidentId, activity_type: 'note', status: 'completed',
    summary: 'Other resident dream',
    details: { source: 'house-dreaming', trigger: 'manual', run_id: randomUUID() },
  });

  const executor = new ToolExecutor({ storage });
  const principal = createResidentPrincipal(residentId);
  const listAutonomy = await executor.executeResidentCapability(
    residentId, 'house_list_autonomy_sessions', {}, principal,
  );
  assert.equal(listAutonomy.success, true);
  assert.equal(listAutonomy.data.sessions.length, 1);
  assert.equal(listAutonomy.data.sessions[0].session_id, turnId);
  assert.equal(listAutonomy.data.sessions[0].wake_reason, 'scheduled');

  const readAutonomy = await executor.executeResidentCapability(
    residentId, 'house_read_autonomy_session', { turn_id: turnId }, principal,
  );
  assert.equal(readAutonomy.success, true);
  assert.equal(readAutonomy.data.messages.length, 2);
  assert.match(readAutonomy.data.messages[1].content, /DECISION: wait/);
  const deniedAutonomy = await executor.executeResidentCapability(
    residentId, 'house_read_autonomy_session', { turn_id: randomUUID() }, principal,
  );
  assert.equal(deniedAutonomy.success, false);

  const listDreaming = await executor.executeResidentCapability(
    residentId, 'house_list_dreaming_sessions', {}, principal,
  );
  assert.equal(listDreaming.success, true);
  assert.equal(listDreaming.data.sessions.length, 1);
  assert.equal(listDreaming.data.sessions[0].session_id, runId);
  assert.equal(listDreaming.data.sessions[0].experience_count, 8);
  assert.equal(listDreaming.data.sessions[0].memory_count, 2);

  const readDreaming = await executor.executeResidentCapability(
    residentId, 'house_read_dreaming_session', { session_id: runId }, principal,
  );
  assert.equal(readDreaming.success, true);
  assert.equal(readDreaming.data.events.length, 2);
  const deniedDreaming = await executor.executeResidentCapability(
    residentId, 'house_read_dreaming_session', { session_id: randomUUID() }, principal,
  );
  assert.equal(deniedDreaming.success, false);
});
