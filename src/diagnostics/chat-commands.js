export const OWNER_CHAT_DEBUG_HELP = [
  'House chat diagnostics',
  '- /trace <message> — send the message to the resident while capturing a one-turn diagnostic trace.',
  '- /trace last — display the most recently retained trace.',
  '- /trace export — download the most recently retained trace as a complete JSON file.',
  '- /debug context — show a metadata-only breakdown of the current conversation context.',
  '- /debug status — show diagnostic configuration and recent trace summaries.',
  '- /debug help — show this help.',
  '',
  'Commands are intercepted by House, are owner-only through the authenticated chat API, and are not added to resident conversation history or memory.',
].join('\n');

export function parseOwnerChatDebugCommand(input) {
  if (typeof input !== 'string') return null;
  const value = input.trim();
  if (/^\/trace\s+last$/i.test(value)) return { type: 'trace_last' };
  if (/^\/trace\s+export$/i.test(value)) return { type: 'trace_export' };
  const trace = value.match(/^\/trace\s+([\s\S]+)$/i);
  if (trace && trace[1].trim()) return { type: 'trace', message: trace[1].trim() };
  if (/^\/trace$/i.test(value)) return { type: 'help' };
  const debug = value.match(/^\/debug(?:\s+([a-z]+))?$/i);
  if (!debug) return null;
  const command = (debug[1] || 'help').toLowerCase();
  if (command === 'context') return { type: 'context' };
  if (command === 'status') return { type: 'status' };
  return { type: 'help' };
}
