import test from 'node:test';
import assert from 'node:assert/strict';
import {
  compactCompletedToolHistory,
  estimateContextMessageChars,
} from '../src/runtime/context-compaction.js';

function toolExchange(id, name, result) {
  return [
    {
      role: 'assistant',
      content: `Calling ${name}.`,
      tool_calls: [{ id, name, arguments: {} }],
    },
    {
      role: 'tool',
      tool_call_id: id,
      name,
      content: JSON.stringify({ success: true, data: result }),
    },
  ];
}

test('context compaction replaces old completed tool exchanges and preserves recent exchanges', () => {
  const messages = [
    { role: 'system', content: 'Resident identity and House safety policy.' },
    { role: 'user', content: 'Investigate this project and report what you find.' },
    ...toolExchange('call-1', 'house_workspace_read', { path: 'a.js', content: 'a'.repeat(6000) }),
    ...toolExchange('call-2', 'house_workspace_search', { matches: 'b'.repeat(6000) }),
    ...toolExchange('call-3', 'house_workspace_read', { path: 'c.js', content: 'c'.repeat(6000) }),
  ];
  const before = estimateContextMessageChars(messages);
  const result = compactCompletedToolHistory(messages, {
    maxChars: 1000,
    preserveRecentMessages: 2,
    previewChars: 200,
  });

  assert.equal(result.changed, true);
  assert.equal(result.compacted_groups, 2);
  assert.ok(result.after_chars < before);
  assert.ok(result.after_chars < result.before_chars);
  assert.equal(result.messages[0], messages[0]);
  assert.equal(result.messages[1], messages[1]);
  assert.equal(result.messages.at(-2), messages.at(-2), 'the most recent assistant tool call remains intact');
  assert.equal(result.messages.at(-1), messages.at(-1), 'the most recent tool result remains intact');
  assert.equal(result.messages.filter(message => message.role === 'tool').length, 1,
    'the final assistant-call/tool-result pair is the only preserved recent exchange');
  assert.ok(result.messages.some(message =>
    message.role === 'assistant' && message.content.includes('house_workspace_read') &&
    message.content.includes('untrusted data') && message.content.includes('compacted')));
});

test('context compaction does nothing below the configured threshold', () => {
  const messages = [
    { role: 'system', content: 'Policy.' },
    ...toolExchange('call-1', 'house_datetime', { value: 'now' }),
  ];
  const result = compactCompletedToolHistory(messages, { maxChars: 10000 });
  assert.equal(result.changed, false);
  assert.equal(result.messages, messages);
  assert.equal(result.compacted_groups, 0);
});

test('context compaction never rewrites an incomplete tool-call exchange', () => {
  const messages = [
    { role: 'system', content: 'Policy.' },
    { role: 'user', content: 'Continue the task.' },
    {
      role: 'assistant',
      content: 'Calling two capabilities.',
      tool_calls: [
        { id: 'call-1', name: 'house_workspace_read', arguments: {} },
        { id: 'call-2', name: 'house_workspace_write', arguments: {} },
      ],
    },
    {
      role: 'tool',
      tool_call_id: 'call-1',
      name: 'house_workspace_read',
      content: 'x'.repeat(5000),
    },
  ];
  const result = compactCompletedToolHistory(messages, {
    maxChars: 1000,
    preserveRecentMessages: 0,
  });
  assert.equal(result.changed, false);
  assert.equal(result.messages, messages);
});

test('context compaction validates its limits', () => {
  assert.throws(
    () => compactCompletedToolHistory([], { maxChars: 999 }),
    /at least 1000/,
  );
  assert.throws(
    () => compactCompletedToolHistory([], { preserveRecentMessages: -1 }),
    /non-negative integer/,
  );
});
