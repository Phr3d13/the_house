import { listResidentMemoryLinks, listResidentMemoryTags } from './lifecycle.js';

const STOP_WORDS = new Set([
  'a','an','and','are','as','at','be','been','but','by','for','from','had','has','have',
  'he','her','hers','him','his','i','in','is','it','its','me','my','of','on','or','our',
  'ours','other','private','resident','conversation','conversations','she','that','the','their','them','they','this','to','was','we','were','with',
  'you','your','yours','user','assistant','message','messages',
]);

export function tokenizeRetrievalQuery(value) {
  if (typeof value !== 'string') return [];
  return [...new Set(value.toLocaleLowerCase().normalize('NFKC')
    .match(/[\p{L}\p{N}][\p{L}\p{N}_'-]*/gu) || [])]
    .filter(token => token.length > 1 && !STOP_WORDS.has(token));
}

function searchableText(record) {
  return [
    record?.content,
    record?.type,
    record?.kind,
    record?.source,
    Array.isArray(record?.tags) ? record.tags.join(' ') : null,
    JSON.stringify(record?.metadata || {}),
  ].filter(Boolean).join(' ').toLocaleLowerCase().normalize('NFKC');
}

/**
 * Bounded lexical retrieval: token overlap plus phrase and full-coverage bonuses.
 * This is deliberately not described as semantic/vector search.
 */
export function rankHouseRecords(records, query, { limit = 10 } = {}) {
  const terms = tokenizeRetrievalQuery(query);
  if (!terms.length) return [];
  const phrase = String(query).toLocaleLowerCase().normalize('NFKC').trim();
  return (Array.isArray(records) ? records : [])
    .map((record, index) => {
      const text = searchableText(record);
      const recordTerms = new Set(text.match(/[\p{L}\p{N}][\p{L}\p{N}_'-]*/gu) || []);
      const matched = terms.filter(term => recordTerms.has(term));
      if (!matched.length) return null;
      const coverage = matched.length / terms.length;
      const phraseMatch = phrase.length >= 3 && text.includes(phrase);
      const score = matched.reduce((sum, term) => sum + (text.includes(term) ? 1 : 0), 0)
        + coverage * 2 + (phraseMatch ? 3 : 0);
      return { record, index, score, matched_terms: matched, query_coverage: coverage, phrase_match: phraseMatch };
    })
    .filter(Boolean)
    .sort((a, b) => b.score - a.score || String(b.record.created_at || b.record.occurred_at || '').localeCompare(String(a.record.created_at || a.record.occurred_at || '')) || a.index - b.index)
    .slice(0, Math.max(1, Math.min(Number.isInteger(limit) ? limit : 10, 100)))
    .map(({ record, score, matched_terms, query_coverage, phrase_match }) => ({
      ...record, relevance: { score, matched_terms, query_coverage, phrase_match },
    }));
}


function boundedCount(value, fallback, maximum) {
  return Number.isSafeInteger(value) && value > 0 ? Math.min(value, maximum) : fallback;
}
function memoryTags(storage, residentId, memory) {
  if (Array.isArray(memory?.tags)) return memory.tags;
  if (typeof storage?.listResidentMemoryTags === 'function') return storage.listResidentMemoryTags(residentId, memory.id);
  return listResidentMemoryTags(storage, residentId, memory.id);
}
function memoryLinks(storage, residentId, memoryId) {
  if (typeof storage?.listResidentMemoryLinks === 'function') return storage.listResidentMemoryLinks(residentId, memoryId);
  return listResidentMemoryLinks(storage, residentId, memoryId);
}

/** Shared resident-scoped active-memory search and bounded one-hop expansion. */
export function searchResidentMemories(storage, residentId, query, {
  limit = 10, candidateLimit = 1000, seedLimit = 8, linksPerSeed = 8,
  relatedLimit = 20, ambientTag = null, ambientLimit = 0,
} = {}) {
  if (!storage || typeof storage.listMemories !== 'function') throw new TypeError('Resident memory search requires House memory storage');
  if (typeof residentId !== 'string' || !residentId.trim()) throw new TypeError('Resident memory search requires a resident ID');
  const safeCandidateLimit = boundedCount(candidateLimit, 1000, 1000);
  const safeLimit = boundedCount(limit, 10, 20);
  const safeSeedLimit = boundedCount(seedLimit, 8, 8);
  const safeLinksPerSeed = boundedCount(linksPerSeed, 8, 8);
  const safeRelatedLimit = Math.max(0, Math.min(Number.isSafeInteger(relatedLimit) ? relatedLimit : 20, 20));
  const safeAmbientLimit = Math.max(0, Math.min(Number.isSafeInteger(ambientLimit) ? ambientLimit : 0, 4));
  const candidates = storage.listMemories(residentId, {
    limit: safeCandidateLimit, offset: 0, status: 'active',
  })
    .filter(memory => memory && memory.resident_id === residentId && (!memory.status || memory.status === 'active'))
    // House storage already supplies tags with each row; use the lifecycle
    // accessor only for adapters that do not provide them.
    .map(memory => ({ ...memory, tags: memoryTags(storage, residentId, memory) }));
  const matches = rankHouseRecords(candidates, query, { limit: safeLimit });
  const related = new Map(), relationshipEdges = [];
  const lexicalMatchIds = new Set(matches.map(item => item.id));
  const getMemory = typeof storage.getMemoryForResident === 'function'
    ? id => storage.getMemoryForResident(id, residentId)
    : id => candidates.find(memory => memory.id === id) || null;
  for (const match of (safeRelatedLimit > 0 ? matches.slice(0, Math.min(matches.length, safeSeedLimit)) : [])) {
    const links = memoryLinks(storage, residentId, match.id)
      .filter(link => link?.status === 'active').slice(0, safeLinksPerSeed);
    for (const link of links) {
      relationshipEdges.push(link);
      const neighborId = link.source_memory_id === match.id ? link.target_memory_id : link.source_memory_id;
      if (related.has(neighborId) || lexicalMatchIds.has(neighborId)) continue;
      const neighbor = getMemory(neighborId);
      if (!neighbor || neighbor.resident_id !== residentId || neighbor.status !== 'active') continue;
      related.set(neighborId, {
        id: neighbor.id, type: neighbor.type, content: String(neighbor.content || '').slice(0, 3000),
        status: neighbor.status || 'active', revision: neighbor.revision || 1,
        created_at: neighbor.created_at || null, updated_at: neighbor.updated_at || neighbor.created_at || null,
        tags: memoryTags(storage, residentId, neighbor), metadata: neighbor.metadata || {},
        related_to_memory_id: match.id,
        relation: link.source_memory_id === match.id ? link.relation : 'inverse:' + link.relation,
        notes: link.notes || '',
      });
      if (related.size >= safeRelatedLimit) break;
    }
    if (related.size >= safeRelatedLimit) break;
  }
  const ambientMemories = ambientTag
    ? candidates.filter(memory => memory.tags.includes(ambientTag)).slice(0, safeAmbientLimit)
    : [];
  return {
    matches, related_memories: [...related.values()], relationship_edges: relationshipEdges.slice(0, 100),
    graph_expansion: { hops: 1, max_seed_memories: Math.min(matches.length, safeSeedLimit), max_related_memories: safeRelatedLimit },
    ambient_memories: ambientMemories, searched_memories: candidates.length,
    truncated: candidates.length >= safeCandidateLimit,
    note: candidates.length >= safeCandidateLimit
      ? `Search examined the ${safeCandidateLimit} most recent active memory records; older records may not be included. One-hop related memories are separately bounded.`
      : 'Search examined all available active memory records for this resident, then added bounded one-hop related memories.',
  };
}

function compactMemoryProvenance(memory) {
  const metadata = memory?.metadata && typeof memory.metadata === 'object' ? memory.metadata : {};
  const sourceIds = Array.isArray(metadata.source_experience_ids) ? metadata.source_experience_ids
    : Array.isArray(metadata.source_ids) ? metadata.source_ids : [];
  return {
    ...(sourceIds.length ? { source_experience_ids: sourceIds.slice(0, 8)
      .filter(id => typeof id === 'string').map(id => id.slice(0, 200)) } : {}),
    ...(typeof metadata.source === 'string' ? { source: metadata.source.slice(0, 100) } : {}),
    ...(typeof metadata.dreaming_type === 'string' ? { dreaming_type: metadata.dreaming_type.slice(0, 80) } : {}),
    ...(typeof metadata.last_change_reason === 'string' ? { last_change_reason: metadata.last_change_reason.slice(0, 180) } : {}),
  };
}
function projectContextMemory(memory, { related = false, edges = [] } = {}) {
  const projected = {
    id: memory.id, type: memory.type, content: String(memory.content || '').slice(0, 1400),
    status: memory.status || 'active', revision: memory.revision || 1,
    created_at: memory.created_at || null, updated_at: memory.updated_at || memory.created_at || null,
    tags: (Array.isArray(memory.tags) ? memory.tags : []).slice(0, 8),
    provenance: compactMemoryProvenance(memory),
  };
  if (memory.relevance) projected.relevance = {
    score: memory.relevance.score, matched_terms: (memory.relevance.matched_terms || []).slice(0, 8),
    query_coverage: memory.relevance.query_coverage, phrase_match: memory.relevance.phrase_match,
  };
  if (related) {
    projected.related_to_memory_id = memory.related_to_memory_id;
    projected.relation = memory.relation;
    if (memory.notes) projected.relationship_notes = String(memory.notes).slice(0, 240);
  } else if (edges.length) {
    projected.relationships = edges.slice(0, 2).map(edge => ({
      id: edge.id, source_memory_id: edge.source_memory_id, target_memory_id: edge.target_memory_id,
      relation: edge.relation, evidence_ids: (edge.evidence_ids || []).slice(0, 5),
      ...(edge.notes ? { notes: String(edge.notes).slice(0, 200) } : {}),
    }));
  }
  return Object.freeze(projected);
}

/** Compact automatic memory context; never writes memories or runs extraction. */
export function buildResidentMemoryContext(storage, residentId, query, {
  ambientLimit = 2, matchLimit = 4, relatedLimit = 3, candidateLimit = 1000,
} = {}) {
  const result = searchResidentMemories(storage, residentId, query, {
    limit: matchLimit, candidateLimit, seedLimit: 4, linksPerSeed: 4, relatedLimit,
    ambientTag: 'resident-identity', ambientLimit,
  });
  // A single shared word is usually incidental in a conversational query.
  // Keep automatic context to multi-term matches or an exact phrase hit; the
  // explicit search tool retains its broader recall behavior.
  const matches = result.matches.filter(memory =>
    (memory.relevance?.matched_terms?.length || 0) >= 2 || memory.relevance?.phrase_match === true);
  const matchIds = new Set(matches.map(memory => memory.id));
  // Keep the relationship attached to each direct match; the opposite
  // endpoint may be a graph neighbor rather than another lexical hit.
  const edgesFor = memory => result.relationship_edges.filter(edge =>
    edge.source_memory_id === memory.id || edge.target_memory_id === memory.id);
  return Object.freeze({
    ambient: Object.freeze(result.ambient_memories.map(memory => projectContextMemory(memory))),
    relevant: Object.freeze(matches.map(memory => projectContextMemory(memory, { edges: edgesFor(memory) }))),
    related: Object.freeze(result.related_memories
      .filter(memory => matchIds.has(memory.related_to_memory_id))
      .map(memory => projectContextMemory(memory, { related: true }))),
    searched_memories: result.searched_memories, truncated: result.truncated,
  });
}
