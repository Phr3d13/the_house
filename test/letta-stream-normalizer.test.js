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

test('Letta stream normalizer classifies approval conflicts as recoverable control outcomes', () => {
  const result = normalizeLettaStreamEvent({
    type: 'result',
    success: false,
    errorCode: 'approval_conflict',
    privatePayload: 'must stay inside adapter',
  });
  assert.deepEqual(result.terminalOutcome, { kind: 'approval_recovery' });
  assert.equal(Object.isFrozen(result.terminalOutcome), true);
  assert.equal('privatePayload' in result, false);
});

test('Letta stream normalizer exposes only normalized terminal failure details', () => {
  const result = normalizeLettaStreamEvent({
    type: 'result',
    success: false,
    errorCode: 'llm_api_error',
    errorDetail: 'The model request failed',
    error: 'provider error',
    stopReason: 'error',
    result: { private: 'object payload' },
  });
  assert.deepEqual(result.terminalOutcome, {
    kind: 'failed',
    errorCode: 'llm_api_error',
    errorDetail: 'The model request failed',
    error: 'provider error',
    stopReason: 'error',
    result: null,
  });
  assert.equal('result' in result, false);
});

test('Letta stream normalizer classifies successful terminal text without provider envelope leakage', () => {
  const result = normalizeLettaStreamEvent({
    type: 'result',
    success: true,
    result: 'Completed response',
    runIds: ['finished-run'],
    internalMetadata: { private: true },
  });
  assert.deepEqual(result.terminalOutcome, {
    kind: 'completed',
    errorCode: null,
    errorDetail: null,
    error: null,
    stopReason: null,
    result: 'Completed response',
  });
  assert.deepEqual(result.runIds, ['finished-run']);
  assert.equal('internalMetadata' in result, false);
});


test('Letta stream normalizer maps provider events to adapter-neutral runtime kinds', () => {
  const assistant = normalizeLettaStreamEvent({
    type: 'assistant',
    uuid: 'message-1',
    content: 'Hello',
  });
  assert.equal(assistant.kind, 'assistant_content');
  assert.equal(assistant.assistantContent, 'Hello');
  assert.equal(assistant.messageId, 'message-1');

  const toolCall = normalizeLettaStreamEvent({ type: 'tool_call' });
  assert.equal(toolCall.kind, 'capability_call');

  const toolResult = normalizeLettaStreamEvent({ type: 'tool_result' });
  assert.equal(toolResult.kind, 'capability_result');

  const error = normalizeLettaStreamEvent({
    type: 'error',
    message: 'Provider stream failed',
    privatePayload: 'not exposed',
  });
  assert.equal(error.kind, 'error');
  assert.equal(error.errorMessage, 'Provider stream failed');
  assert.equal('privatePayload' in error, false);
});


test('Letta normalizer preserves typed-slice identity for the transcript accumulator', () => {
  const assistant = normalizeLettaStreamEvent({
    type: 'assistant',
    uuid: 'shared-message',
    otid: 'assistant-slice-2',
    seqId: 42,
    runId: 'assistant-run',
    content: 'l',
  });

  assert.equal(assistant.messageId, 'shared-message');
  assert.equal(assistant.messageOtid, 'assistant-slice-2');
  assert.equal(assistant.sequenceId, 42);
  assert.equal(assistant.runId, 'assistant-run');
  assert.deepEqual(assistant.transcriptMessage, {
    type: 'assistant',
    content: 'l',
    uuid: 'shared-message',
    otid: 'assistant-slice-2',
    seqId: 42,
    runId: 'assistant-run',
  });
  assert.equal(Object.isFrozen(assistant.transcriptMessage), true);

  const raw = normalizeLettaStreamEvent({
    type: 'stream_event',
    uuid: 'shared-message',
    event: {
      type: 'content_block_delta',
      delta: { type: 'text_delta', text: 'l' },
      id: 'shared-message',
      otid: 'assistant-slice-2',
      seq_id: 42,
      run_id: 'assistant-run',
    },
  });
  assert.deepEqual(raw.transcriptMessage, {
    type: 'stream_event',
    event: {
      message_type: 'assistant_message',
      content: 'l',
      id: 'shared-message',
      otid: 'assistant-slice-2',
      seq_id: 42,
      run_id: 'assistant-run',
    },
  });
  assert.equal(Object.isFrozen(raw.transcriptMessage.event), true);
});
