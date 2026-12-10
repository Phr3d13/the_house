import test from 'node:test';
import assert from 'node:assert/strict';
import { runDreaming } from '../src/agency/dreaming.js';

function memoryStore() {
  const memories = [];
  return {
    memories,
    createMemory(memory) { memories.push(memory); return memory; },
    getMemoryForResident(id, residentId) {
      return memories.find(memory => memory.id === id && memory.resident_id === residentId) || null;
    },
  };
}

test('dreaming reflects bounded immutable experience batches and persists sourced memories', async () => {
  const storage = memoryStore();
  const experiences = Array.from({ length: 5 }, (_, index) => ({
    id: `event-${index}`, summary: `Experience ${index}`,
  }));
  const reflected = [];
  const result = await runDreaming({
    residentId: 'resident-a',
    experiences,
    batchSize: 2,
    concurrency: 2,
    storage,
    reflectBatch: async batch => {
      reflected.push(batch.map(item => item.id));
      assert.ok(Object.isFrozen(batch));
      return [{ type: 'lesson', content: `Learned from ${batch[0].id}`, source_ids: [batch[0].id] }];
    },
    aggregate: async proposals => proposals,
    now: () => '2026-12-10T00:00:00.000Z',
  });

  assert.equal(result.source_count, 5);
  assert.equal(result.batch_count, 3);
  assert.equal(result.memory_count, 3);
  assert.equal(storage.memories.length, 3);
  assert.deepEqual(storage.memories[0].metadata.source_ids, ['event-0']);
  assert.equal(storage.memories[0].type, 'working_note');
  assert.equal(storage.memories[0].metadata.dreaming_type, 'lesson');
  assert.equal(storage.memories[0].metadata.source, 'house-dreaming');
  assert.equal(storage.memories[0].metadata.reflected_at, '2026-12-10T00:00:00.000Z');
  assert.deepEqual(experiences.map(item => item.summary), [
    'Experience 0', 'Experience 1', 'Experience 2', 'Experience 3', 'Experience 4',
  ]);
  assert.equal(reflected.length, 3);
});

test('dreaming does not persist partial reflections when a batch fails', async () => {
  const storage = memoryStore();
  await assert.rejects(runDreaming({
    residentId: 'resident-a',
    experiences: [{ id: 'event-1' }, { id: 'event-2' }],
    batchSize: 1,
    storage,
    reflectBatch: async batch => {
      if (batch[0].id === 'event-2') throw new Error('reflection failed');
      return [{ type: 'lesson', content: 'A lesson', source_ids: ['event-1'] }];
    },
    aggregate: async proposals => proposals,
  }), /reflection failed/);
  assert.equal(storage.memories.length, 0);
});

test('dreaming rejects fabricated provenance and invalid source snapshots', async () => {
  const storage = memoryStore();
  const result = await runDreaming({
    residentId: 'resident-a',
    experiences: [{ id: 'real-event' }],
    storage,
    reflectBatch: async () => [
      { type: 'lesson', content: 'Unsupported lesson', source_ids: ['invented-event'] },
      { type: 'lesson', content: 'Supported lesson', source_ids: ['real-event'] },
    ],
    aggregate: async proposals => proposals,
  });
  assert.equal(result.memory_count, 1);
  assert.equal(storage.memories[0].content, 'Supported lesson');

  await assert.rejects(runDreaming({
    residentId: 'resident-a',
    experiences: [{ summary: 'Missing stable ID' }],
    storage,
    reflectBatch: async () => [],
    aggregate: async () => [],
  }), /unique string IDs/);
});


test('dreaming persistence is idempotent when a completed batch is retried', async () => {
  const storage = memoryStore();
  const options = {
    residentId: 'resident-a',
    experiences: [{ id: 'stable-event', summary: 'A durable experience' }],
    storage,
    reflectBatch: async () => [{
      type: 'lesson',
      content: 'A stable lesson worth retaining.',
      source_ids: ['stable-event'],
    }],
    aggregate: async proposals => proposals,
  };

  const first = await runDreaming(options);
  const second = await runDreaming(options);

  assert.equal(first.memory_count, 1);
  assert.equal(second.memory_count, 1);
  assert.equal(storage.memories.length, 1);
  assert.equal(first.memories[0].id, second.memories[0].id);
});
