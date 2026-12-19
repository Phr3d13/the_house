/**
 * House-native Dreaming pipeline.
 *
 * The caller supplies an immutable snapshot of House-owned experience records.
 * Reflection workers may propose memories, but cannot mutate source history.
 * Persistence is append-only and every memory carries source provenance.
 */
import { createHash } from 'node:crypto';

const DEFAULTS = Object.freeze({ batchSize: 20, concurrency: 2, maxRecords: 200, maxMemoryLength: 12000 });

function boundedInteger(value, fallback, min, max, name) {
  const result = value ?? fallback;
  if (!Number.isInteger(result) || result < min || result > max) {
    throw new TypeError(`${name} must be an integer between ${min} and ${max}`);
  }
  return result;
}

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

function chunks(items, size) {
  const result = [];
  for (let i = 0; i < items.length; i += size) result.push(items.slice(i, i + size));
  return result;
}

function normalizeProposal(proposal, sourceIds, maxLength) {
  if (!proposal || typeof proposal !== 'object' || Array.isArray(proposal)) return null;
  const content = typeof proposal.content === 'string' ? proposal.content.trim() : '';
  if (!content || content.length > maxLength) return null;
  const type = typeof proposal.type === 'string' && /^[a-z][a-z0-9_-]{0,39}$/.test(proposal.type)
    ? proposal.type : 'lesson';
  const cited = Array.isArray(proposal.source_ids)
    ? [...new Set(proposal.source_ids.filter(id => sourceIds.has(id)))] : [];
  if (!cited.length) return null;
  return { type, content, source_ids: cited };
}

function assertDreamingContinuationAllowed(shouldYield, createYieldError) {
  if (typeof shouldYield !== 'function' || !shouldYield()) return;
  if (typeof createYieldError === 'function') throw createYieldError();
  const error = new Error('Dreaming yielded at a safe pipeline boundary');
  error.code = 'house_cooperative_yield';
  error.houseCooperativeYield = true;
  throw error;
}

/**
 * Run a bounded reflection pass. reflectBatch and aggregate are injected by
 * the runtime so this module remains model/provider independent and testable.
 * No memory is persisted until all reflection batches and aggregation succeed.
 */
export async function runDreaming({
  residentId,
  experiences,
  reflectBatch,
  aggregate,
  storage,
  batchSize,
  concurrency,
  maxRecords,
  maxMemoryLength,
  now = () => new Date().toISOString(),
  shouldYield = null,
  createYieldError = null,
}) {
  if (typeof residentId !== 'string' || !residentId.trim()) throw new TypeError('residentId is required');
  if (!Array.isArray(experiences)) throw new TypeError('experiences must be an array');
  if (typeof reflectBatch !== 'function' || typeof aggregate !== 'function') {
    throw new TypeError('reflectBatch and aggregate callbacks are required');
  }
  if (!storage || typeof storage.createMemory !== 'function') throw new TypeError('House memory storage is required');
  if (shouldYield !== null && typeof shouldYield !== 'function') {
    throw new TypeError('shouldYield must be a function when provided');
  }
  if (createYieldError !== null && typeof createYieldError !== 'function') {
    throw new TypeError('createYieldError must be a function when provided');
  }
  const assertCanContinue = () => assertDreamingContinuationAllowed(shouldYield, createYieldError);

  const limits = {
    batchSize: boundedInteger(batchSize, DEFAULTS.batchSize, 1, 50, 'batchSize'),
    concurrency: boundedInteger(concurrency, DEFAULTS.concurrency, 1, 4, 'concurrency'),
    maxRecords: boundedInteger(maxRecords, DEFAULTS.maxRecords, 1, 1000, 'maxRecords'),
    maxMemoryLength: boundedInteger(maxMemoryLength, DEFAULTS.maxMemoryLength, 100, 30000, 'maxMemoryLength'),
  };
  const snapshot = experiences.slice(0, limits.maxRecords).map(item => deepFreeze(structuredClone(item)));
  const sourceIds = new Set(snapshot.map(item => item?.id).filter(id => typeof id === 'string'));
  if (sourceIds.size !== snapshot.length) throw new Error('Experience snapshot requires unique string IDs');

  const batches = chunks(snapshot, limits.batchSize);
  const outputs = new Array(batches.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limits.concurrency, batches.length) }, async () => {
    while (next < batches.length) {
      assertCanContinue();
      const index = next++;
      const result = await reflectBatch(Object.freeze(batches[index]), { residentId, batchIndex: index });
      assertCanContinue();
      outputs[index] = Array.isArray(result) ? result : [];
    }
  });
  await Promise.all(workers);
  assertCanContinue();

  const proposals = outputs.flat()
    .map(item => normalizeProposal(item, sourceIds, limits.maxMemoryLength))
    .filter(Boolean);
  assertCanContinue();
  const consolidated = await aggregate(Object.freeze(proposals), { residentId });
  assertCanContinue();
  if (!Array.isArray(consolidated)) throw new TypeError('aggregate must return an array');

  const approved = consolidated
    .map(item => normalizeProposal(item, sourceIds, limits.maxMemoryLength))
    .filter(Boolean);
  const created = [];
  const persistedIds = new Set();
  assertCanContinue();
  for (const memory of approved) {
    assertCanContinue();
    const sourceIds = [...memory.source_ids].sort();
    const id = createHash('sha256')
      .update(JSON.stringify({ resident_id: residentId, content: memory.content, source_ids: sourceIds }))
      .digest('hex');
    if (persistedIds.has(id)) continue;
    persistedIds.add(id);
    const existing = typeof storage.getMemoryForResident === 'function'
      ? storage.getMemoryForResident(id, residentId) : null;
    if (existing?.metadata?.source === 'house-dreaming') {
      created.push(existing);
      continue;
    }
    created.push(storage.createMemory({
      id,
      resident_id: residentId,
      // Keep the database-enforced top-level memory vocabulary canonical.
      // Dreaming's semantic subtype belongs in metadata.
      type: 'working_note',
      content: memory.content,
      metadata: {
        source: 'house-dreaming',
        dreaming_type: memory.type,
        source_ids: sourceIds,
        dreaming_memory_id: id,
        reflected_at: now(),
        version: 1,
      },
    }));
  }
  return {
    resident_id: residentId,
    source_count: snapshot.length,
    batch_count: batches.length,
    proposal_count: proposals.length,
    memory_count: created.length,
    memories: created,
  };
}

export const DREAMING_LIMITS = DEFAULTS;
