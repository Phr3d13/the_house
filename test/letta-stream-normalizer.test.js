import test from 'node:test';
import assert from 'node:assert/strict';
import { extractLettaStreamTextDelta, normalizeLettaStreamEvent } from '../src/runtime/letta-stream-normalizer.js';

test('Letta stream normalizer exposes assistant text as a frozen neutral delta', () => {
  const result = extractLettaStreamTextDelta({
    type: 'content_block_delta',
    delta: { type: 'text_delta', text: 'Hello House' },
    seq_id: 7,
    run_id: 'provider-run',
  });
  assert.deepEqual(result, { kind: 'assistant', text: 'Hello House' });
  assert.equal(Object.isFrozen(result), true);
});

test('Letta stream normalizer rejects malformed and non-content events', () => {
  assert.equal(extractLettaStreamTextDelta(null), null);
  assert.equal(extractLettaStreamTextDelta({ type: 'message_start' }), null);
  assert.equal(extractLettaStreamTextDelta({ type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: '{}' } }), null);
});

test('Letta stream envelope normalizes correlation metadata without exposing raw payloads', () => {
  const result = normalizeLettaStreamEvent({
    type: 'stream_event',
    uuid: 'provider-message',
    event: {
      type: 'content_block_delta',
      delta: { type: 'text_delta', text: 'Visible text' },
      run_id: 'provider-run',
      seq_id: 9,
    },
  });
  assert.equal(result.type, 'stream_event');
  assert.equal(result.subtype, 'content_block_delta');
  assert.deepEqual(result.runIds, ['provider-run']);
  assert.equal(result.messageId, 'provider-message');
  assert.equal(result.sequenceKey, 'provider-run:9');
  assert.deepEqual(result.textDelta, { kind: 'assistant', text: 'Visible text' });
  assert.equal('event' in result, false);
  assert.equal(Object.isFrozen(result.runIds), true);
});

test('Letta stream envelope collects loop and terminal run identifiers', () => {
  const loop = normalizeLettaStreamEvent({
    type: 'loop_status',
    runId: 'active-run',
    activeRunIds: ['active-run', 'other-run'],
    status: 'WAITING_ON_INPUT',
  });
  assert.deepEqual(loop.runIds, ['active-run', 'other-run']);
  assert.equal(loop.status, 'WAITING_ON_INPUT');

  const terminal = normalizeLettaStreamEvent({
    type: 'result',
    runIds: ['finished-run'],
  });
  assert.deepEqual(terminal.runIds, ['finished-run']);
});
