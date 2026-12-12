import test from 'node:test';
import assert from 'node:assert/strict';
import { houseDebug } from '../src/diagnostics/debug-logger.js';

test('House debug logger is opt-in and redacts sensitive fields', () => {
  const originalInfo = console.info;
  const lines = [];
  try {
    console.info = line => lines.push(String(line));
    houseDebug.setEnabled(false);
    houseDebug.log('test', 'disabled', { resident_id: 'resident-a' });
    assert.equal(lines.length, 0);

    houseDebug.setEnabled(true);
    houseDebug.log('test', 'redaction', {
      resident_id: 'resident-a',
      model: 'ollama/gemma3:4b',
      prompt: 'private prompt text',
      memory_content: 'private memory text',
      image_data_url: 'data:image/png;base64,private',
      safe_count: 3,
      memory_count: 4,
      image_count: 2,
      message_count: 5,
    });
    assert.equal(lines.length, 1);
    const record = JSON.parse(lines[0].replace(/^\[House debug\] /, ''));
    assert.equal(record.resident_id, 'resident-a');
    assert.equal(record.model, 'ollama/gemma3:4b');
    assert.equal(record.prompt, '[redacted]');
    assert.equal(record.memory_content, '[redacted]');
    assert.equal(record.image_data_url, '[redacted]');
    assert.equal(record.safe_count, 3);
    assert.equal(record.memory_count, 4);
    assert.equal(record.image_count, 2);
    assert.equal(record.message_count, 5);
    assert.match(record.timestamp, /^\d{4}-\d\d-\d\dT/);
  } finally {
    houseDebug.setEnabled(false);
    console.info = originalInfo;
  }
});

test('House debug logger filters categories without changing global opt-in behavior', () => {
  const originalInfo = console.info;
  const lines = [];
  try {
    console.info = line => lines.push(String(line));
    houseDebug.setCategories('context, memory');
    houseDebug.log('context', 'included', { count: 2 });
    houseDebug.log('memory', 'also_included', { count: 1 });
    houseDebug.log('tools', 'filtered', { count: 3 });
    assert.equal(lines.length, 2);
    assert.equal(JSON.parse(lines[0].replace(/^\[House debug\] /, '')).event, 'included');
    assert.equal(JSON.parse(lines[1].replace(/^\[House debug\] /, '')).event, 'also_included');

    houseDebug.setCategories(['tools']);
    houseDebug.log('context', 'filtered_again');
    houseDebug.log('tools', 'selected');
    assert.equal(lines.length, 3);
    assert.equal(JSON.parse(lines[2].replace(/^\[House debug\] /, '')).event, 'selected');

    houseDebug.setCategories('all');
    houseDebug.log('context', 'all_enabled');
    assert.equal(lines.length, 4);
  } finally {
    houseDebug.setEnabled(false);
    console.info = originalInfo;
  }
});


test('House debug logger attaches async turn correlation context to subsystem logs', async () => {
  const originalInfo = console.info;
  const lines = [];
  try {
    console.info = line => lines.push(String(line));
    houseDebug.setEnabled(true);
    await houseDebug.runWithContext({ trace_id: 'trace-123', turn_id: 'turn-123', resident_id: 'resident-a' }, async () => {
      await Promise.resolve();
      houseDebug.log('inference', 'request_started', { request_id: 'request-1' });
    });
    const record = JSON.parse(lines[0].replace(/^\[House debug\] /, ''));
    assert.equal(record.trace_id, 'trace-123');
    assert.equal(record.turn_id, 'turn-123');
    assert.equal(record.resident_id, 'resident-a');
    assert.equal(record.request_id, 'request-1');
    assert.equal(houseDebug.context.getStore(), undefined, 'trace context must not leak outside its async scope');
  } finally {
    houseDebug.setEnabled(false);
    console.info = originalInfo;
  }
});
