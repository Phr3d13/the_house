import test from 'node:test';
import assert from 'node:assert/strict';
import { LettaExecutionHandle } from '../src/runtime/letta-execution-handle.js';

test('Letta execution handle exposes normalized provider status and stream operations', async () => {
  const session = {
    agentId: 'letta-agent-1',
    conversationId: 'letta-conversation-1',
    async getDeviceStatus() {
      return { isProcessing: true, raw: { active_run_ids: ['run-1', 42, 'run-2'] } };
    },
    async send(message, options) {
      assert.equal(message, 'hello');
      assert.deepEqual(options, { otid: 'house-turn-1' });
    },
    async *stream() {
      yield { type: 'assistant', content: 'hello' };
    },
    async close() {},
  };
  const handle = new LettaExecutionHandle(session);
  assert.equal(handle.agentId, undefined);
  assert.equal(handle.conversationId, undefined);
  assert.deepEqual(await handle.getStatus(), {
    busy: true,
    operationIds: ['run-1', 'run-2'],
  });
  await handle.send('hello', { otid: 'house-turn-1' });
  const events = [];
  for await (const event of handle.stream()) events.push(event);
  assert.deepEqual(events, [{ type: 'assistant', content: 'hello' }]);
});

test('Letta execution handle requires explicit backend abort acknowledgement', async () => {
  let command;
  const handle = new LettaExecutionHandle({
    agentId: 'agent-abort',
    conversationId: 'conversation-abort',
    async send() {},
    async *stream() {},
    async close() {},
    async sendCommand(payload, options) {
      command = { payload, options };
      return { success: true, aborted: true };
    },
  });
  assert.equal(await handle.cancel({ timeoutMs: 1234 }), true);
  assert.deepEqual(command, {
    payload: {
      type: 'abort_message',
      runtime: { agent_id: 'agent-abort', conversation_id: 'conversation-abort' },
    },
    options: { responseType: 'abort_message_response', timeoutMs: 1234 },
  });

  const unconfirmed = new LettaExecutionHandle({
    conversationId: 'conversation-unconfirmed',
    async send() {},
    async *stream() {},
    async close() {},
    async sendCommand() { return { success: true, aborted: false }; },
  });
  assert.equal(await unconfirmed.cancel(), false);
});

test('Letta execution handle closes idempotently and refuses use after close', async () => {
  let closes = 0;
  const handle = new LettaExecutionHandle({
    conversationId: 'conversation-close',
    async send() {},
    async *stream() {},
    async close() { closes += 1; },
  });
  assert.equal(await handle.close(), true);
  assert.equal(await handle.close(), true);
  assert.equal(closes, 1);
  assert.equal(handle.isClosed, true);
  assert.throws(() => handle.send('after close'), /closed/);
  assert.equal(await handle.cancel(), false);
});

test('Letta execution handle supports recovery-only partial SDK sessions', async () => {
  let abortCalls = 0;
  let closeCalls = 0;
  let processing = true;
  const handle = new LettaExecutionHandle({
    conversationId: 'recovery-only-conversation',
    async getDeviceStatus() {
      return { isProcessing: processing, raw: { active_run_ids: ['existing-run'] } };
    },
    async sendCommand() {
      abortCalls += 1;
      processing = false;
      return { success: true, aborted: true };
    },
    async close() { closeCalls += 1; },
  });

  assert.deepEqual(await handle.getStatus(), {
    busy: true,
    operationIds: ['existing-run'],
  });
  assert.equal(await handle.cancel(), true);
  assert.equal(abortCalls, 1);
  // Validate the recovery-only capability boundary while the handle is open.
  assert.throws(() => handle.send('not a recovery operation'), /does not support turn sending/);
  assert.throws(() => handle.stream(), /does not support turn streaming/);
  assert.equal(await handle.close(), true);
  assert.equal(closeCalls, 1);
  assert.throws(() => handle.send('after close'), /execution handle is closed/);
  assert.throws(() => handle.stream(), /execution handle is closed/);
});


test('Letta execution handle preserves ownership when provider cleanup explicitly fails', async () => {
  let closes = 0;
  const handle = new LettaExecutionHandle({
    async close() {
      closes += 1;
      return closes > 1;
    },
  });
  assert.equal(await handle.close(), false);
  assert.equal(handle.isClosed, false);
  assert.equal(await handle.close(), true);
  assert.equal(handle.isClosed, true);
  assert.equal(await handle.close(), true);
  assert.equal(closes, 2);
});
