import test from 'node:test';
import assert from 'node:assert/strict';
import { houseDebug } from '../src/diagnostics/debug-logger.js';

test('House debug logger is opt-in and redacts sensitive fields', () => {
  const originalInfo = console.info;
  const lines = [];
  try {
    console.info = line => lines.push(String(line));
    houseDebug.clearTraces();
    houseDebug.setEnabled(false);
    houseDebug.runWithContext({ trace_id: 'disabled-trace' }, () => {
      houseDebug.log('test', 'disabled', { resident_id: 'resident-a' });
    });
    assert.equal(lines.length, 0);
    assert.equal(houseDebug.getTrace('disabled-trace'), null);

    houseDebug.setEnabled(true);
    houseDebug.runWithContext({ trace_id: 'redaction-trace' }, () => {
      houseDebug.log('test', 'redaction', {
        resident_id: 'resident-a',
        model: 'ollama/gemma3:4b',
        prompt: 'private prompt text',
        memory_content: 'private memory text',
        image_data_url: 'data:image/png;base64,private',
        raw_observations: 'private visual description',
        delivered_observations: 'private visual description',
        prompt_eval_count: 120,
        prompt_eval_duration_ns: 3_000_000_000,
        eval_count: 30,
        eval_duration_ns: 4_000_000_000,
        total_duration_ns: 9_000_000_000,
        load_duration_ns: 2_000_000_000,
        generation_tps: 7.5,
        prompt_eval_count_text: 'must remain redacted',
        safe_count: 3,
        memory_count: 4,
        image_count: 2,
        message_count: 5,
      });
    });
    assert.equal(lines.length, 1);
    const record = JSON.parse(lines[0].replace(/^\[House debug\] /, ''));
    assert.equal(record.resident_id, 'resident-a');
    assert.equal(record.model, 'ollama/gemma3:4b');
    assert.equal(record.prompt, '[redacted]');
    assert.equal(record.memory_content, '[redacted]');
    assert.equal(record.image_data_url, '[redacted]');
    assert.equal(record.raw_observations, '[redacted]');
    assert.equal(record.delivered_observations, '[redacted]');
    assert.equal(record.prompt_eval_count, 120);
    assert.equal(record.prompt_eval_duration_ns, 3_000_000_000);
    assert.equal(record.eval_count, 30);
    assert.equal(record.eval_duration_ns, 4_000_000_000);
    assert.equal(record.total_duration_ns, 9_000_000_000);
    assert.equal(record.load_duration_ns, 2_000_000_000);
    assert.equal(record.generation_tps, 7.5);
    assert.equal(record.prompt_eval_count_text, '[redacted]');
    assert.equal(record.safe_count, 3);
    assert.equal(record.memory_count, 4);
    assert.equal(record.image_count, 2);
    assert.equal(record.message_count, 5);
    assert.match(record.timestamp, /^\d{4}-\d\d-\d\dT/);
  } finally {
    houseDebug.clearTraces();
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
    houseDebug.clearTraces();
    houseDebug.setEnabled(false);
    console.info = originalInfo;
  }
});

test('House debug logger attaches async turn correlation context to subsystem logs', async () => {
  const originalInfo = console.info;
  const lines = [];
  try {
    console.info = line => lines.push(String(line));
    houseDebug.clearTraces();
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
    assert.equal(houseDebug.getTrace('trace-123').record_count, 1);
    assert.equal(houseDebug.context.getStore(), undefined, 'trace context must not leak outside its async scope');
  } finally {
    houseDebug.clearTraces();
    houseDebug.setEnabled(false);
    console.info = originalInfo;
  }
});

test('House debug trace collection groups and exports sanitized records', () => {
  const originalInfo = console.info;
  try {
    console.info = () => {};
    houseDebug.clearTraces();
    houseDebug.setEnabled(true);
    houseDebug.runWithContext({ trace_id: 'trace-export', resident_id: 'resident-a' }, () => {
      houseDebug.log('context', 'assembled', { memory_count: 2, memory_content: 'must not persist' });
      houseDebug.log('inference', 'completed', { duration_ms: 125 });
    });
    houseDebug.runWithContext({ trace_id: 'trace-other' }, () => houseDebug.log('tools', 'called'));
    const trace = houseDebug.getTrace('trace-export');
    assert.equal(trace.record_count, 2);
    assert.equal(trace.records[0].memory_content, '[redacted]');
    assert.equal(trace.records[1].duration_ms, 125);
    assert.deepEqual(houseDebug.getRecentTraces(2).map(item => item.trace_id), ['trace-other', 'trace-export']);
    const exported = JSON.parse(houseDebug.exportTrace('trace-export'));
    assert.equal(exported.trace_id, 'trace-export');
    assert.equal(exported.records.length, 2);
    assert.equal(houseDebug.exportTrace('missing-trace'), null);
    assert.equal(houseDebug.clearTraces('trace-export'), 2);
    assert.equal(houseDebug.getTrace('trace-export'), null);
  } finally {
    houseDebug.clearTraces();
    houseDebug.setEnabled(false);
    console.info = originalInfo;
  }
});

test('House debug trace retention enforces record and byte bounds', () => {
  const originalInfo = console.info;
  try {
    console.info = () => {};
    houseDebug.clearTraces();
    houseDebug.setRetention({ maxRecords: 2, maxBytes: 4096, ttlMs: 60000 });
    houseDebug.setEnabled(true);
    for (let index = 1; index <= 3; index += 1) {
      houseDebug.runWithContext({ trace_id: `bounded-${index}` }, () => houseDebug.log('test', 'event', { index }));
    }
    const status = houseDebug.getStatus();
    assert.equal(status.retained_record_count, 2);
    assert.equal(status.retained_trace_count, 2);
    assert.equal(houseDebug.getTrace('bounded-1'), null);
    assert.equal(houseDebug.getTrace('bounded-3').record_count, 1);
  } finally {
    houseDebug.clearTraces();
    houseDebug.setRetention({ maxRecords: 2000, maxBytes: 2 * 1024 * 1024, ttlMs: 30 * 60 * 1000 });
    houseDebug.setEnabled(false);
    console.info = originalInfo;
  }
});


test('one-turn diagnostic capture works while global diagnostics remain disabled', async () => {
  const originalInfo = console.info;
  const lines = [];
  try {
    console.info = line => lines.push(String(line));
    houseDebug.clearTraces();
    houseDebug.setEnabled(false);
    await houseDebug.runWithContext({
      trace_id: 'scoped-trace', turn_id: 'scoped-turn', diagnostics_force: true,
    }, async () => {
      await Promise.resolve();
      houseDebug.log('context', 'scoped_capture', { safe_count: 2 });
    });
    const trace = houseDebug.getTrace('scoped-trace');
    assert.equal(trace.record_count, 1);
    assert.equal(trace.records[0].turn_id, 'scoped-turn');
    assert.equal(trace.records[0].safe_count, 2);
    assert.equal(Object.hasOwn(trace.records[0], 'diagnostics_force'), false);
    assert.equal(lines.length, 0, 'scoped trace capture must not turn on global console logging');
    assert.equal(houseDebug.getStatus().enabled, false);
  } finally {
    houseDebug.clearTraces();
    houseDebug.setEnabled(false);
    console.info = originalInfo;
  }
});
