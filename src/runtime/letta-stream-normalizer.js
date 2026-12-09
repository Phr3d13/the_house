/**
 * Letta SDK stream normalization boundary.
 *
 * Provider-specific event envelopes are reduced to safe adapter metadata and
 * normalized content deltas here. Raw SDK event objects must not cross into
 * House events, persistence, or public runtime contracts.
 */
import { extractStreamTextDelta } from '@letta-ai/letta-agent-sdk';

export function normalizeLettaStreamEvent(event) {
  if (!event || typeof event !== 'object') {
    return Object.freeze({
      type: 'unknown',
      kind: 'unknown',
      assistantContent: null,
      errorMessage: null,
      subtype: 'unknown',
      runIds: [],
      messageId: null,
      messageOtid: null,
      sequenceId: null,
      runId: null,
      status: null,
      textDelta: null,
      sequenceKey: null,
      transcriptMessage: null,
      terminalOutcome: null,
    });
  }

  const type = typeof event.type === 'string' ? event.type : 'unknown';
  const raw = event.event && typeof event.event === 'object' ? event.event : null;
  const subtype = type === 'stream_event'
    ? (typeof raw?.message_type === 'string'
      ? raw.message_type
      : typeof raw?.type === 'string' ? raw.type : 'unknown')
    : 'unknown';

  const runIds = [];
  if (typeof event.runId === 'string') runIds.push(event.runId);
  if (typeof raw?.run_id === 'string' && !runIds.includes(raw.run_id)) {
    runIds.push(raw.run_id);
  }
  for (const id of [
    ...(type === 'loop_status' && Array.isArray(event.activeRunIds) ? event.activeRunIds : []),
    ...(type === 'result' && Array.isArray(event.runIds) ? event.runIds : []),
  ]) {
    if (typeof id === 'string' && !runIds.includes(id)) runIds.push(id);
  }

  let textDelta = null;
  let sequenceKey = null;
  if (type === 'stream_event' && raw) {
    const delta = extractLettaStreamTextDelta(raw);
    if (delta) {
      textDelta = delta;
      const sequenceId = typeof raw.seq_id === 'number' ? raw.seq_id : null;
      const runId = typeof raw.run_id === 'string' ? raw.run_id : null;
      if (runId !== null && sequenceId !== null) sequenceKey = `${runId}:${sequenceId}`;
    }
  }

  const kind = ({
    assistant: 'assistant_content',
    reasoning: 'reasoning',
    tool_call: 'capability_call',
    tool_result: 'capability_result',
    stream_event: 'provider_stream',
    loop_status: 'loop_status',
    result: 'terminal',
    error: 'error',
  })[type] || 'unknown';
  const assistantContent = type === 'assistant' && typeof event.content === 'string'
    ? event.content
    : null;
  const errorMessage = type === 'error'
    ? [event.message, event.errorDetail, event.error].find(value => typeof value === 'string') || null
    : null;

  // Preserve Letta's typed-slice and replay identity at the adapter boundary.
  // The SDK transcript accumulator needs these fields to distinguish a
  // legitimate second slice from a replay of an earlier sequence position.
  const messageOtid = typeof event.otid === 'string'
    ? event.otid
    : typeof raw?.otid === 'string' ? raw.otid : null;
  const sequenceId = type === 'stream_event'
    ? (typeof raw?.seq_id === 'number' ? raw.seq_id : null)
    : (typeof event.seqId === 'number' ? event.seqId
      : typeof event.seq_id === 'number' ? event.seq_id : null);
  const runId = typeof event.runId === 'string'
    ? event.runId
    : typeof raw?.run_id === 'string' ? raw.run_id : null;

  let transcriptMessage = null;
  if ((type === 'assistant' || type === 'reasoning') &&
      typeof event.content === 'string') {
    transcriptMessage = Object.freeze({
      type,
      content: event.content,
      ...(typeof event.uuid === 'string' ? { uuid: event.uuid } : {}),
      ...(messageOtid ? { otid: messageOtid } : {}),
      ...(sequenceId !== null ? { seqId: sequenceId } : {}),
      ...(runId ? { runId } : {}),
    });
  } else if (type === 'stream_event' && textDelta) {
    const payload = {
      message_type: textDelta.kind === 'assistant' ? 'assistant_message' : 'reasoning_message',
      ...(textDelta.kind === 'assistant'
        ? { content: textDelta.text }
        : { reasoning: textDelta.text }),
      ...(typeof raw?.id === 'string'
        ? { id: raw.id }
        : typeof event.uuid === 'string' ? { id: event.uuid } : {}),
      ...(messageOtid ? { otid: messageOtid } : {}),
      ...(sequenceId !== null ? { seq_id: sequenceId } : {}),
      ...(runId ? { run_id: runId } : {}),
    };
    transcriptMessage = Object.freeze({
      type: 'stream_event',
      event: Object.freeze(payload),
    });
  }

  let terminalOutcome = null;
  if (type === 'result') {
    if (event.success === false && event.errorCode === 'approval_conflict') {
      terminalOutcome = Object.freeze({ kind: 'approval_recovery' });
    } else {
      terminalOutcome = Object.freeze({
        kind: event.success === false ? 'failed' : 'completed',
        errorCode: typeof event.errorCode === 'string' ? event.errorCode : null,
        errorDetail: typeof event.errorDetail === 'string' ? event.errorDetail : null,
        error: typeof event.error === 'string' ? event.error : null,
        stopReason: typeof event.stopReason === 'string' ? event.stopReason : null,
        result: typeof event.result === 'string' ? event.result : null,
      });
    }
  }

  return Object.freeze({
    type,
    kind,
    assistantContent,
    errorMessage,
    subtype,
    runIds: Object.freeze(runIds),
    messageId: typeof event.uuid === 'string' ? event.uuid : null,
    messageOtid,
    sequenceId,
    runId,
    status: typeof event.status === 'string' ? event.status : null,
    textDelta,
    sequenceKey,
    transcriptMessage,
    terminalOutcome,
  });
}

export function extractLettaStreamTextDelta(rawEvent) {
  if (!rawEvent || typeof rawEvent !== 'object') return null;
  const delta = extractStreamTextDelta(rawEvent);
  if (!delta || typeof delta !== 'object') return null;
  if ((delta.kind !== 'assistant' && delta.kind !== 'reasoning') ||
      typeof delta.text !== 'string' || delta.text.length === 0) {
    return null;
  }
  return Object.freeze({ kind: delta.kind, text: delta.text });
}
