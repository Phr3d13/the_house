import test from 'node:test';
import assert from 'node:assert/strict';
import { extractLettaStreamTextDelta } from '../src/runtime/letta-stream-normalizer.js';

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
