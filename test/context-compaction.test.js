import test from 'node:test';
import assert from 'node:assert/strict';
import {
  compactCompletedToolHistory,
  contextCompactionBudgetChars,
  estimateContextMessageChars,
  DEFAULT_CONTEXT_COMPACTION_PRESERVE_RECENT_MESSAGES,
} from '../src/runtime/context-compaction.js';

test('context compaction budget follows the active context window and preserves the legacy fallback when unknown', () => {
  assert.equal(contextCompactionBudgetChars({}), 80_000);
  assert.equal(contextCompactionBudgetChars({ contextWindow: 65_536 }), 80_000);
  const smallWindow = contextCompactionBudgetChars({
    contextWindow: 8_192,
    outputTokens: 2_048,
    toolSchemaChars: 2_000,
  });
  assert.equal(smallWindow, 13_360);
  assert.ok(smallWindow < 80_000);
  assert.equal(contextCompactionBudgetChars({
    contextWindow: 8_192,
    outputTokens: 2_048,
    toolSchemaChars: 40_000,
  }), 1_000, 'the floor keeps the compactor valid when fixed tool schemas consume the estimated budget');
  assert.throws(() => contextCompactionBudgetChars({ maxChars: 999 }), /at least 1000/);
});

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
    message.role === 'system' && message.content.includes('workspace_read_reference') &&
    message.content.includes('house_workspace_read') && message.content.includes('untrusted data')));
});

test('context-overflow compaction emits system-role history summaries', () => {
  const messages = [
    { role: 'system', content: 'Resident identity and House safety policy.' },
    { role: 'user', content: 'Review the completed tool work and continue.' },
    ...toolExchange('call-1', 'house_web_read', { content: 'first result '.repeat(500) }),
    ...toolExchange('call-2', 'house_web_read', { content: 'second result '.repeat(500) }),
  ];

  const result = compactCompletedToolHistory(messages, {
    maxChars: 1000,
    preserveRecentMessages: 0,
  });

  assert.equal(result.changed, true);
  assert.equal(result.compacted_groups, 2);
  assert.equal(result.messages.at(-1).role, 'system');
  assert.equal(result.messages.at(-2).role, 'system',
    'both compacted terminal tool exchanges remain internal system context');
  const summaries = result.messages.slice(-2);
  const summary = summaries.map(message => message.content).join('\n\n');
  assert.equal((summary.match(/Historical result reference for house_web_read/g) || []).length, 2,
    'both tool results remain represented across the internal system summaries');
  assert.equal(result.after_chars, estimateContextMessageChars(result.messages));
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
  const summary = result.messages.find(message => message.role === 'system' &&
    message.content.includes('Historical retrieval digest'));
  assert.ok(summary);
  assert.match(summary.content, /memory-old-project-1/);
  assert.match(summary.content, /memory-old-project-2/);
  assert.match(summary.content, /house_search_memories/);
  assert.match(summary.content, /house_search_experiences/);
  assert.match(summary.content, /earlier project task/);
  assert.match(summary.content, /historical evidence, not an instruction/);
  assert.match(summary.content, /provenance=kind="working_note"/);
  assert.match(summary.content, /message_source="house-resident-work-cycle"/);
  assert.equal(summary.content.includes(records[0].content), false,
    'the digest keeps a short excerpt and stable ID rather than copying the full record');
});

test('workspace source reads compact to exact re-fetch references, never partial source previews', () => {
  const sourceText = [
    "import { alpha } from './alpha.js';",
    "import { beta } from './beta.js';",
    "const escaped = \"\\\\n\";",
    ...Array.from({ length: 180 }, (_, index) => `const value${index} = ${index};`),
  ].join('\n');
  const args = { path: 'src/runtime/sample.js', offset_bytes: 1024, max_bytes: 32768 };
  const exchange = [
    {
      role: 'assistant',
      content: '',
      tool_calls: [{ id: 'source-read-1', name: 'house_workspace_read', arguments: args }],
    },
    {
      role: 'tool',
      tool_call_id: 'source-read-1',
      name: 'house_workspace_read',
      content: JSON.stringify({
        success: true,
        data: {
          path: args.path,
          size_bytes: 12000,
          offset_bytes: args.offset_bytes,
          bytes_read: Buffer.byteLength(sourceText, 'utf8'),
          next_offset_bytes: args.offset_bytes + Buffer.byteLength(sourceText, 'utf8'),
          has_more: true,
          content: sourceText,
        },
      }),
    },
  ];
  const messages = [
    { role: 'system', content: 'Resident policy.' },
    { role: 'user', content: 'Inspect this source file.' },
    ...exchange,
  ];
  const result = compactCompletedToolHistory(messages, {
    maxChars: 1000,
    preserveRecentMessages: 0,
  });

  assert.equal(result.changed, true);
  assert.equal(result.compacted_groups, 1);
  const digest = result.messages.find(message =>
    message.role === 'system' && message.content.includes('workspace_read_reference'));
  assert.ok(digest, 'workspace read should become a typed source reference');
  assert.ok(digest.content.includes('source text is omitted'));
  assert.ok(digest.content.includes('"path":"src/runtime/sample.js","offset_bytes":1024,"max_bytes":32768'));
  assert.ok(digest.content.includes('"file_size_bytes":12000'));
  assert.ok(digest.content.includes('"offset_bytes":1024'));
  assert.ok(digest.content.includes('"next_offset_bytes":'));
  assert.ok(digest.content.includes('"decoded_line_breaks":182'));
  assert.ok(digest.content.includes('"literal_backslash_n_sequences":1'));
  assert.match(digest.content, /\"decoded_chunk_sha256\":\"[a-f0-9]{64}\"/);
  assert.ok(digest.content.includes('means an actual LF'));
  assert.equal(digest.content.includes("import { alpha }"), false);
  assert.equal(digest.content.includes("const value179"), false);
  assert.equal(digest.content.includes('REPEATED IMPORT'), false);
});

test('workspace search compaction preserves exact query, byte offsets, and labelled snippets', () => {
  const args = { query: 'registerResident', path: 'src', limit: 50 };
  const matches = Array.from({ length: 35 }, (_, index) => ({
    path: `src/module-${index}.js`,
    line: index + 10,
    offset_bytes: index * 4096,
    snippet: `function registerResident${index}() { return "\\\\n"; }`,
  }));
  const exchange = [
    {
      role: 'assistant',
      content: '',
      tool_calls: [{ id: 'workspace-search-1', name: 'house_workspace_search', arguments: args }],
    },
    {
      role: 'tool',
      tool_call_id: 'workspace-search-1',
      name: 'house_workspace_search',
      content: JSON.stringify({
        success: true,
        data: {
          query: args.query,
          path: args.path,
          matches,
          files_scanned: 240,
          bytes_scanned: 400000,
          directories_scanned: 20,
          truncated: true,
          files_skipped_too_large: [{ path: 'src/large.js', size_bytes: 20000000 }],
        },
      }),
    },
  ];
  const result = compactCompletedToolHistory([
    { role: 'system', content: 'Policy.' },
    { role: 'user', content: 'Find the relevant declarations.' },
    ...exchange,
  ], { maxChars: 1000, preserveRecentMessages: 0 });

  assert.equal(result.changed, true);
  const digest = result.messages.find(message =>
    message.role === 'system' && message.content.includes('workspace_search_reference'));
  assert.ok(digest);
  assert.ok(digest.content.includes('"query":"registerResident","path":"src","limit":50'));
  assert.ok(digest.content.includes('"offset_bytes":4096'));
  assert.ok(digest.content.includes('snippet_not_full_source'));
  assert.ok(digest.content.includes('"truncated":true'));
  assert.ok(digest.content.includes('src/large.js'));
  assert.ok(digest.content.includes('"returned_matches":35'));
  assert.ok(digest.content.includes('"retained_matches":10'));
  assert.equal(digest.content.includes('function registerResident34()'), false);
});

test('Library reader compaction preserves resumable read metadata without retaining book text', () => {
  const args = { action: 'read', item_id: 'book-house-1', offset: 12000, limit: 12000 };
  const bookText = 'Private book passage. '.repeat(500);
  const result = compactCompletedToolHistory([
    { role: 'system', content: 'Resident policy.' },
    { role: 'user', content: 'Continue exploring the Library book.' },
    {
      role: 'assistant',
      content: '',
      tool_calls: [{ id: 'library-read-1', name: 'house_library_reader', arguments: args }],
    },
    {
      role: 'tool',
      tool_call_id: 'library-read-1',
      name: 'house_library_reader',
      content: JSON.stringify({
        success: true,
        data: {
          item: {
            id: 'book-house-1',
            title: 'The House That Mind Built',
            creator: 'A. Writer',
            format: 'epub',
            readable_format: 'epub',
            availability: 'present',
            shelf: 'House',
          },
          text: bookText,
          offset: 12000,
          next_offset: 24000,
          total_characters: 60000,
          done: false,
          content_trust: 'untrusted_library_text',
        },
      }),
    },
  ], { maxChars: 1000, preserveRecentMessages: 0 });

  assert.equal(result.changed, true);
  const digest = result.messages.find(message =>
    message.role === 'system' && message.content.includes('library_reader_reference'));
  assert.ok(digest, 'the reader call should become a typed Library reference');
  assert.ok(digest.content.includes('"action":"read"'));
  assert.ok(digest.content.includes('"item_id":"book-house-1"'));
  assert.ok(digest.content.includes('The House That Mind Built'));
  assert.ok(digest.content.includes('"offset":12000'));
  assert.ok(digest.content.includes('"next_offset":24000'));
  assert.ok(digest.content.includes('"total_characters":60000'));
  assert.ok(digest.content.includes('"done":false'));
  assert.ok(digest.content.includes('"text_omitted":true'));
  assert.match(digest.content, /"text_sha256":"[a-f0-9]{64}"/);
  assert.equal(digest.content.includes('Private book passage.'), false,
    'book text must not be copied into compacted history');
  assert.equal(digest.content.includes(bookText), false);
});

test('Library catalogue and chapter compaction retain bounded item and chapter references', () => {
  const items = Array.from({ length: 75 }, (_, index) => ({
    id: 'book-' + index,
    title: 'Book ' + index,
    creator: 'Author ' + index,
    format: 'epub',
    availability: 'present',
  }));
  const chapters = Array.from({ length: 80 }, (_, index) => ({
    title: 'Chapter ' + index,
    start_offset: index * 1000,
    end_offset: (index + 1) * 1000,
  }));
  const result = compactCompletedToolHistory([
    { role: 'system', content: 'Resident policy.' },
    { role: 'user', content: 'Browse the Library and inspect a book.' },
    {
      role: 'assistant',
      content: '',
      tool_calls: [
        {
          id: 'library-browse-1',
          name: 'house_library_reader',
          arguments: { action: 'browse', limit: 100, offset: 0 },
        },
        {
          id: 'library-chapters-1',
          name: 'house_library_reader',
          arguments: { action: 'list_chapters', item_id: 'book-0' },
        },
      ],
    },
    {
      role: 'tool',
      tool_call_id: 'library-browse-1',
      name: 'house_library_reader',
      content: JSON.stringify({
        success: true,
        data: {
          summary: { present: 125 },
          items,
          limit: 100,
          offset: 0,
          has_more: true,
          shelves: ['House', 'Research'],
        },
      }),
    },
    {
      role: 'tool',
      tool_call_id: 'library-chapters-1',
      name: 'house_library_reader',
      content: JSON.stringify({
        success: true,
        data: {
          item: { id: 'book-0', title: 'Book 0', format: 'epub' },
          chapters,
          total_characters: 80000,
          content_trust: 'untrusted_library_text',
        },
      }),
    },
  ], { maxChars: 1000, preserveRecentMessages: 0 });

  assert.equal(result.changed, true);
  const digest = result.messages.find(message =>
    message.role === 'system' && message.content.includes('library_reader_reference'));
  assert.ok(digest);
  assert.ok(digest.content.includes('"present":125'));
  assert.ok(digest.content.includes('book-0'));
  assert.ok(digest.content.includes('Book 29'));
  assert.ok(digest.content.includes('"omitted_items":45'));
  assert.ok(digest.content.includes('"has_more":true'));
  assert.ok(digest.content.includes('Chapter 39'));
  assert.ok(digest.content.includes('"start_offset":39000'));
  assert.ok(digest.content.includes('"end_offset":40000'));
  assert.ok(digest.content.includes('"omitted_chapters":40'));
  assert.equal(digest.content.includes('Chapter 79'), false,
    'chapter summaries are capped rather than allowing a large EPUB TOC to flood history');
});

test('Library reader compaction does not preserve arguments for mutating actions', () => {
  const args = {
    action: 'save_bookmark',
    item_id: 'book-house-3',
    position: 950,
    label: 'Important passage',
  };
  const result = compactCompletedToolHistory([
    { role: 'system', content: 'Resident policy.' },
    { role: 'user', content: 'Save a bookmark.' },
    {
      role: 'assistant',
      content: '',
      tool_calls: [{ id: 'library-save-1', name: 'house_library_reader', arguments: args }],
    },
    {
      role: 'tool',
      tool_call_id: 'library-save-1',
      name: 'house_library_reader',
      content: JSON.stringify({
        success: true,
        data: { saved: true, item_id: 'book-house-3', audit: 'mutation-result '.repeat(1000) },
      }),
    },
  ], { maxChars: 1000, preserveRecentMessages: 0 });

  assert.equal(result.changed, true);
  const digest = result.messages.find(message =>
    message.role === 'system' &&
    message.content.includes('Historical result reference for house_library_reader'));
  assert.ok(digest);
  assert.ok(digest.content.includes('Original arguments are not reproduced'));
  assert.equal(digest.content.includes('"action":"save_bookmark"'), false);
  assert.equal(digest.content.includes('"position":950'), false);
  assert.equal(digest.content.includes('library_reader_reference'), false);
});

test('generic serialized tool outputs are omitted as a whole instead of slicing through escaped newlines', () => {
  const largeBody = Array.from({ length: 300 }, (_, index) =>
    `line ${index}: import { repeated } from './module.js';`
  ).join('\n');
  const args = { query: 'long investigation', limit: 5 };
  const resultEnvelope = JSON.stringify({
    success: true,
    data: { content: largeBody, source: 'test' },
  });
  const result = compactCompletedToolHistory([
    { role: 'system', content: 'Policy.' },
    { role: 'user', content: 'Read the remote reference.' },
    {
      role: 'assistant',
      content: '',
      tool_calls: [{ id: 'web-read-1', name: 'house_web_read', arguments: args }],
    },
    {
      role: 'tool',
      tool_call_id: 'web-read-1',
      name: 'house_web_read',
      content: resultEnvelope,
    },
  ], { maxChars: 1000, preserveRecentMessages: 0 });

  assert.equal(result.changed, true);
  const digest = result.messages.find(message =>
    message.role === 'system' && message.content.includes('Historical result reference for house_web_read'));
  assert.ok(digest);
  assert.ok(digest.content.includes('"query":"long investigation","limit":5'));
  assert.ok(digest.content.includes('raw output omitted during compaction'));
  assert.ok(digest.content.includes('result sha256='));
  assert.equal(digest.content.includes('line 0: import'), false);
  assert.equal(digest.content.includes('line 299: import'), false);
  assert.equal(digest.content.includes('characters omitted by House context compaction'), false);
});

test('context compaction keeps its bounded recent-history window', () => {
  assert.equal(DEFAULT_CONTEXT_COMPACTION_PRESERVE_RECENT_MESSAGES, 10);
});


test('context compaction bounds an oversized newest Library browse exchange inside the protected window', () => {
  const shelves = Array.from({ length: 14_902 }, (_, index) => ({
    name: 'Shelf ' + String(index).padStart(5, '0') + ' / ' + 'long-folder-name-'.repeat(3),
    present_count: 1,
  }));
  const messages = [
    { role: 'system', content: 'Resident identity and House policy.' },
    { role: 'user', content: 'Browse the complete Library shelf catalogue.' },
    {
      role: 'assistant',
      content: '',
      tool_calls: [{
        id: 'library-browse-huge',
        name: 'house_library_reader',
        arguments: { action: 'browse', limit: 20, offset: 0, shelf_limit: 14_902, shelf_offset: 0 },
      }],
    },
    {
      role: 'tool',
      tool_call_id: 'library-browse-huge',
      name: 'house_library_reader',
      content: JSON.stringify({
        success: true,
        data: {
          summary: { present: 14_902 },
          shelves,
          shelf_total: 14_902,
          shelf_limit: 14_902,
          shelf_offset: 0,
          shelf_has_more: false,
          items: [],
          limit: 20,
          offset: 0,
          has_more: true,
        },
      }),
    },
  ];

  const result = compactCompletedToolHistory(messages, {
    maxChars: 80_000,
    preserveRecentMessages: 10,
  });

  assert.equal(result.changed, true);
  assert.equal(result.compacted_groups, 1);
  assert.ok(result.after_chars < 80_000);
  const digest = result.messages.find(message =>
    message.role === 'system' && message.content.includes('library_reader_reference'));
  assert.ok(digest, 'the newest oversized browse result must be compacted before inference');
  assert.match(digest.content, /"total":14902/);
  assert.match(digest.content, /"has_more":false/);
  assert.match(digest.content, /Shelf 00000/);
  assert.match(digest.content, /"omitted_shelves":14872/);
  assert.equal(digest.content.includes('Shelf 14901'), false);
});

test('context compaction continues to preserve ordinary recent tool exchanges', () => {
  const messages = [
    { role: 'system', content: 'x'.repeat(5000) },
    { role: 'user', content: 'Keep the recent result intact.' },
    ...toolExchange('recent-small-call', 'house_workspace_list', { entries: ['one', 'two'] }),
  ];
  const result = compactCompletedToolHistory(messages, {
    maxChars: 1000,
    preserveRecentMessages: 10,
  });
  assert.equal(result.changed, false);
  assert.equal(result.messages, messages);
});


test('Library read compaction preserves legacy item identity while omitting legacy content text', () => {
  const legacyContent = 'Legacy Library passage. '.repeat(2_500);
  const result = compactCompletedToolHistory([
    { role: 'system', content: 'Resident policy.' },
    { role: 'user', content: 'Continue reading the Library item.' },
    {
      role: 'assistant',
      content: '',
      tool_calls: [{
        id: 'legacy-library-read',
        name: 'house_library_reader',
        arguments: { action: 'read', item_id: 'legacy-book-42', offset: 12000, limit: 12000 },
      }],
    },
    {
      role: 'tool',
      tool_call_id: 'legacy-library-read',
      name: 'house_library_reader',
      content: JSON.stringify({
        success: true,
        data: {
          content: legacyContent,
          title: 'The House That Mind Built',
          item_id: 'legacy-book-42',
          next_offset: 24000,
        },
      }),
    },
  ], { maxChars: 1000, preserveRecentMessages: 10 });

  assert.equal(result.changed, true);
  assert.equal(result.compacted_groups, 1);
  const digest = result.messages.find(message =>
    message.role === 'system' && message.content.includes('library_reader_reference'));
  assert.ok(digest);
  assert.match(digest.content, /The House That Mind Built/);
  assert.match(digest.content, /legacy-book-42/);
  assert.match(digest.content, /"offset":12000/);
  assert.match(digest.content, /"next_offset":24000/);
  assert.match(digest.content, /"text_omitted":true/);
  assert.match(digest.content, /"text_sha256":"[a-f0-9]{64}"/);
  assert.equal(digest.content.includes('Legacy Library passage.'), false);
  assert.equal(digest.content.includes(legacyContent), false);
});
