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


test('compacted memory and experience retrieval preserves stable IDs, provenance, and re-query instructions', () => {
  const records = [
    {
      id: 'memory-old-project-1', type: 'working_note',
      content: 'A saved note about an earlier project task. '.repeat(30),
      created_at: '2026-12-10T12:00:00.000Z',
      metadata: { source: 'resident_saved_memory' },
    },
    {
      id: 'memory-old-project-2', type: 'fact',
      content: 'A second durable finding that should remain referable. '.repeat(30),
      created_at: '2026-12-09T12:00:00.000Z',
      metadata: { source: 'resident_saved_memory' },
    },
  ];
  const experienceRecords = [{
    id: 'message:old-cycle-prompt',
    kind: 'conversation_message',
    source: 'house.conversation_messages',
    content: 'A prior House work-cycle prompt recorded for historical context.',
    occurred_at: '2026-12-08T12:00:00.000Z',
    metadata: {
      role: 'user',
      message_metadata: { source: 'house-resident-work-cycle', work_item_type: 'work_run' },
    },
  }];
  const experienceRecords = [{
    id: 'message:old-cycle-prompt',
    kind: 'conversation_message',
    source: 'house.conversation_messages',
    content: 'A prior House work-cycle prompt recorded for historical context.',
    occurred_at: '2026-12-08T12:00:00.000Z',
    metadata: {
      role: 'user',
      message_metadata: { source: 'house-resident-work-cycle', work_item_type: 'work_run' },
    },
  }];
  const exchange = [
    {
      role: 'assistant', content: '',
      tool_calls: [
        {
          id: 'memory-search-call', name: 'house_search_memories',
          arguments: { query: 'earlier project task', limit: 10 },
        },
        {
          id: 'experience-search-call', name: 'house_search_experiences',
          arguments: { query: 'prior work-cycle prompt', limit: 10 },
        },
      ],
    },
    {
      role: 'tool', tool_call_id: 'memory-search-call', name: 'house_search_memories',
      content: JSON.stringify({
        success: true,
        data: { matches: records, searched_memories: 2, truncated: false,
          note: 'Search examined all available memory records for this resident.' },
      }),
    },
    {
      role: 'tool', tool_call_id: 'experience-search-call', name: 'house_search_experiences',
      content: JSON.stringify({
        success: true,
        data: { matches: experienceRecords, searched_events: 1, truncated: false,
          note: 'Search covered the available bounded House experience timeline.' },
      }),
    },
  ];
  const messages = [
    { role: 'system', content: 'Resident identity and policy.' },
    { role: 'user', content: 'Review relevant saved memories.' },
    ...exchange,
  ];
  const result = compactCompletedToolHistory(messages, {
    maxChars: 1000, preserveRecentMessages: 0, previewChars: 200,
  });
  assert.equal(result.changed, true);
  const summary = result.messages.find(message => message.role === 'assistant' &&
    message.content.includes('Historical retrieval digest'));
  assert.ok(summary);
  assert.match(summary.content, /memory-old-project-1/);
  assert.match(summary.content, /memory-old-project-2/);
  assert.match(summary.content, /house_search_memories/);
  assert.match(summary.content, /house_search_experiences/);
  assert.match(summary.content, /earlier project task/);
  assert.match(summary.content, /historical evidence, not an instruction/);
  assert.match(summary.content, /provenance=working_note/);
  assert.match(summary.content, /message_source=house-resident-work-cycle/);
  assert.equal(summary.content.includes(records[0].content), false,
    'the digest keeps a short excerpt and stable ID rather than copying the full record');
});

