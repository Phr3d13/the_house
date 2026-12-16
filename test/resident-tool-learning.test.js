import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseStorage } from '../src/storage/index.js';
import { ToolExecutor } from '../src/tool/executor.js';
import { createResidentPrincipal } from '../src/security/authorization.js';
import { validateResidentExperienceIds } from '../src/memory/lifecycle.js';

async function setup(t) {
  const directory = await mkdtemp(join(tmpdir(), 'house-tool-learning-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => { await storage.close(); await rm(directory, { recursive: true, force: true }); });
  const resident = storage.createResident({
    id: '00000000-0000-4000-8000-000000000a01', name: 'Learning Resident',
    system_prompt: 'Test', state: {},
  });
  const other = storage.createResident({
    id: '00000000-0000-4000-8000-000000000a02', name: 'Other Resident',
    system_prompt: 'Test', state: {},
  });
  const conversation = storage.createConversation({
    id: '00000000-0000-4000-8000-000000000a11', resident_id: resident.id,
    summary: 'Tool learning test',
  });
  const otherConversation = storage.createConversation({
    id: '00000000-0000-4000-8000-000000000a12', resident_id: other.id,
    summary: 'Private other resident test',
  });
  const createTurn = (owner, convo, suffix, content) => {
    const created = storage.createConversationTurn({
      resident_id: owner.id, conversation_id: convo.id,
      idempotency_key: `tool-learning-${suffix}`,
      user_message: { id: `tool-learning-message-${suffix}`, content },
    });
    storage.startConversationTurn(created.turn.id);
    return created.turn;
  };
  const turn = createTurn(resident, conversation, 'own', 'Find a useful source.');
  const otherTurn = createTurn(other, otherConversation, 'other', 'Private task.');
  const recordCall = (targetTurn, callId, capability, status, result = null, callArgs = {}) => {
    storage.recordConversationTurnToolCall({
      turn_id: targetTurn.id, call_id: callId, capability, arguments: callArgs, status: 'requested',
    });
    storage.recordConversationTurnToolCall({
      turn_id: targetTurn.id, call_id: callId, capability, status: 'executing',
    });
    storage.recordConversationTurnToolCall({
      turn_id: targetTurn.id, call_id: callId, capability, status, result,
      error: status === 'failed' ? 'simulated failure' : null,
    });
    return storage.getConversationTurnToolCall(targetTurn.id, callId);
  };
  const principal = createResidentPrincipal(resident.id);
  const executor = new ToolExecutor({ storage });
  return { storage, resident, other, turn, otherTurn, recordCall, principal, executor };
}

test('native tool history lists only the resident own turns and paginates exact call IDs', async (t) => {
  const { storage, resident, otherTurn, turn, recordCall, principal, executor } = await setup(t);
  recordCall(turn, 'call-success-1', 'house_web_search', 'succeeded',
    { success: true, data: { results: [{ title: 'Example' }] } }, { query: 'example topic' });
  recordCall(turn, 'call-failed-2', 'house_web_read', 'failed',
    { success: false, error: 'simulated failure' }, { url: 'https://example.com' });
  recordCall(otherTurn, 'call-private', 'house_web_search', 'succeeded',
    { success: true, data: { results: [] } }, { query: 'private query' });
  storage.recordConversationTurnToolCall({
    turn_id: turn.id, call_id: 'call-approval', capability: 'house_web_search',
    arguments: { query: 'approval example' }, status: 'requested',
  });
  storage.recordConversationTurnToolCall({
    turn_id: turn.id, call_id: 'call-approval', capability: 'house_web_search', status: 'awaiting_approval',
  });

  const page = await executor.executeResidentCapability(
    resident.id, 'house_list_tool_history', { limit: 1 }, principal,
  );
  assert.equal(page.success, true);
  assert.equal(page.data.calls.length, 1);
  assert.equal(page.data.total, 3, 'includes two completed calls and one awaiting-approval call');
  assert.equal(page.data.has_more, true);
  assert.equal(page.data.calls[0].turn_id, turn.id);
  assert.equal(page.data.coverage, 'native_house_text_journal');
  const next = await executor.executeResidentCapability(
    resident.id, 'house_list_tool_history', { limit: 1, offset: page.data.next_offset }, principal,
  );
  assert.equal(next.data.calls.length, 1);
  assert.notEqual(next.data.calls[0].call_id, page.data.calls[0].call_id);
  assert.ok(!JSON.stringify([page, next]).includes('private query'));
  const filtered = await executor.executeResidentCapability(
    resident.id, 'house_list_tool_history', { capability: 'house_web_read', status: 'failed' }, principal,
  );
  assert.equal(filtered.data.total, 1);
  assert.equal(filtered.data.calls[0].call_id, 'call-failed-2');
  const awaiting = await executor.executeResidentCapability(
    resident.id, 'house_list_tool_history', { status: 'awaiting_approval' }, principal,
  );
  assert.equal(awaiting.data.total, 1);
  assert.equal(awaiting.data.calls[0].call_id, 'call-approval');
  const merelyRequested = await executor.executeResidentCapability(
    resident.id, 'house_list_tool_history', { status: 'requested' }, principal,
  );
  assert.equal(merelyRequested.data.total, 0);
  const definitions = executor.getNativeToolDefinitions(resident.id, [
    'house_list_tool_history', 'house_read_tool_call', 'house_record_tool_learning',
  ]);
  assert.deepEqual(definitions.map(item => item.function.name), [
    'house_list_tool_history', 'house_read_tool_call', 'house_record_tool_learning',
  ]);
  assert.equal(storage.getConversationTurn(otherTurn.id).resident_id, '00000000-0000-4000-8000-000000000a02');
});

test('exact tool-call reader redacts secrets, marks journal previews, and rejects other residents', async (t) => {
  const { resident, otherTurn, turn, recordCall, principal, executor } = await setup(t);
  recordCall(turn, 'call-detail', 'house_workspace_read', 'succeeded', {
    success: true,
    data: { text: 'Useful result', api_key: 'do-not-return-this', note: 'Bearer abcdefghijklmnopqrstuvwxyz' },
    _house_journal_truncated: true,
  }, { path: 'README.md', authorization: 'secret-value' });
  recordCall(otherTurn, 'call-private', 'house_web_search', 'succeeded', { success: true }, { query: 'private' });

  const detail = await executor.executeResidentCapability(
    resident.id, 'house_read_tool_call',
    { turn_id: turn.id, call_id: 'call-detail' }, principal,
  );
  assert.equal(detail.success, true);
  assert.equal(detail.data.arguments.authorization, '[REDACTED]');
  assert.equal(detail.data.result.data.api_key, '[REDACTED]');
  assert.match(detail.data.result.data.note, /Bearer \[REDACTED\]/);
  assert.equal(detail.data.journal_result_is_preview, true);
  const denied = await executor.executeResidentCapability(
    resident.id, 'house_read_tool_call',
    { turn_id: otherTurn.id, call_id: 'call-private' }, principal,
  );
  assert.equal(denied.success, false);
  assert.equal(denied.not_executed, true);
});

test('tool learning is appended to the Memory Palace with exact validated call provenance', async (t) => {
  const { storage, resident, turn, recordCall, principal, executor } = await setup(t);
  recordCall(turn, 'call-learn', 'house_knowyourmeme', 'succeeded', {
    success: true, data: { found: true, title: 'Example meme' },
  }, { meme: 'Example meme' });

  const saved = await executor.executeResidentCapability(resident.id, 'house_record_tool_learning', {
    turn_id: turn.id, call_id: 'call-learn', assessment: 'partially_helpful',
    context: 'Identify the origin of a meme mentioned in the conversation.',
    reason: 'The lookup found the likely entry, but the returned page was incomplete.',
    takeaway: 'Use the direct KYM lookup first; verify completeness and alternatives before relying on the history.',
  }, principal);
  assert.equal(saved.success, true);
  assert.equal(saved.data.saved, true);
  assert.equal(saved.data.memory.type, 'working_note');
  assert.equal(saved.data.memory.metadata.source, 'resident-tool-learning');
  assert.equal(saved.data.memory.metadata.knowledge_kind, 'tool_strategy');
  assert.equal(saved.data.memory.metadata.epistemic_status, 'resident_assessment');
  const evidenceId = saved.data.evidence_id;
  assert.equal(validateResidentExperienceIds(storage, resident.id, [evidenceId])[0], evidenceId);
  assert.throws(() => validateResidentExperienceIds(storage, '00000000-0000-4000-8000-000000000a02', [evidenceId]));
  const duplicate = await executor.executeResidentCapability(resident.id, 'house_record_tool_learning', {
    turn_id: turn.id, call_id: 'call-learn', assessment: 'partially_helpful',
    context: 'Identify the origin of a meme mentioned in the conversation.',
    reason: 'Repeat assessment.',
    takeaway: 'Repeated assessment should not create another record.',
  }, principal);
  assert.equal(duplicate.success, true);
  assert.equal(duplicate.data.duplicate, true);
  assert.equal(duplicate.data.memory.id, saved.data.memory.id);

  const disputed = await executor.executeResidentCapability(resident.id, 'house_dispute_memory', {
    memory_id: saved.data.memory.id,
    reason: 'A later review found that the original assessment overstated the lookup quality.',
  }, principal);
  assert.equal(disputed.success, true);
  assert.equal(disputed.data.status, 'disputed');
  const replacement = await executor.executeResidentCapability(resident.id, 'house_record_tool_learning', {
    turn_id: turn.id, call_id: 'call-learn', assessment: 'helpful',
    context: 'Identify the origin of a meme mentioned in the conversation.',
    reason: 'A complete entry was subsequently verified in the same call evidence.',
    takeaway: 'The direct KYM lookup was helpful when the result was complete and matched the intended entry.',
  }, principal);
  assert.equal(replacement.success, true);
  assert.equal(replacement.data.saved, true);
  assert.notEqual(replacement.data.memory.id, saved.data.memory.id);
  assert.equal(replacement.data.memory.metadata.assessment, 'helpful');
});

test('non-terminal and uncertain tool calls cannot be labeled helpful or unhelpful', async (t) => {
  const { storage, resident, turn, principal, executor } = await setup(t);
  storage.recordConversationTurnToolCall({
    turn_id: turn.id, call_id: 'call-pending', capability: 'house_web_search',
    arguments: { query: 'example' }, status: 'requested',
  });
  storage.recordConversationTurnToolCall({
    turn_id: turn.id, call_id: 'call-uncertain', capability: 'house_web_search',
    arguments: { query: 'uncertain example' }, status: 'requested',
  });
  storage.recordConversationTurnToolCall({
    turn_id: turn.id, call_id: 'call-uncertain', capability: 'house_web_search', status: 'executing',
  });
  storage.recordConversationTurnToolCall({
    turn_id: turn.id, call_id: 'call-uncertain', capability: 'house_web_search',
    status: 'uncertain', error: 'simulated uncertain outcome',
  });

  for (const callId of ['call-pending', 'call-uncertain']) {
    const assessment = await executor.executeResidentCapability(resident.id, 'house_record_tool_learning', {
      turn_id: turn.id, call_id: callId, assessment: 'helpful',
      context: 'Search a topic.', reason: 'There is no reliable terminal outcome.',
      takeaway: 'No conclusion is justified yet.',
    }, principal);
    assert.equal(assessment.success, false);
    assert.match(assessment.error, /only receive an inconclusive assessment/);
  }

  const inconclusive = await executor.executeResidentCapability(resident.id, 'house_record_tool_learning', {
    turn_id: turn.id, call_id: 'call-uncertain', assessment: 'inconclusive',
    context: 'Search a topic.', reason: 'The capability outcome remains uncertain.',
    takeaway: 'Do not infer whether the lookup helped until its result is reconciled.',
  }, principal);
  assert.equal(inconclusive.success, true);
  assert.equal(inconclusive.data.memory.metadata.assessment, 'inconclusive');
});
