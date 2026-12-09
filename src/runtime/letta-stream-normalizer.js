/**
 * Letta SDK stream normalization boundary.
 *
 * This module is the only House runtime adapter location that imports the
 * SDK's raw stream-text extractor. The returned shape is provider-neutral:
 * { kind: 'assistant' | 'reasoning', text } or null.
 */
import { extractStreamTextDelta } from '@letta-ai/letta-agent-sdk';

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
