import { createTranscriptAccumulator } from '@letta-ai/letta-agent-sdk';

/**
 * Reconcile assistant text using the Letta SDK's message-slice identity and
 * run-scoped replay cursor. UUID alone is not a sufficient replay identity:
 * one message can contain multiple typed text slices with distinct OTIDs.
 */
export function createLettaAssistantTextCollector() {
  const transcript = createTranscriptAccumulator();
  const previousTextByKey = new Map();

  return Object.freeze({
    apply(normalizedEvent) {
      const message = normalizedEvent?.transcriptMessage;
      if (!message) return null;

      const rows = transcript.apply(message);
      let appended = '';

      for (const row of rows) {
        if (row.kind !== 'assistant') continue;
        const previous = previousTextByKey.get(row.key) || '';
        if (row.text.startsWith(previous)) {
          appended += row.text.slice(previous.length);
        } else if (row.text !== previous) {
          // The SDK accumulator currently appends stream text. Keep a safe
          // fallback if a future SDK version changes an existing row.
          appended += row.text;
        }
        previousTextByKey.set(row.key, row.text);
      }

      return appended.length > 0 ? appended : null;
    },
  });
}
