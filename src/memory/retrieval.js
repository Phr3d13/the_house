const STOP_WORDS = new Set([
  'a','an','and','are','as','at','be','been','but','by','for','from','had','has','have',
  'he','her','hers','him','his','i','in','is','it','its','me','my','of','on','or','our',
  'ours','other','private','resident','conversation','conversations','she','that','the','their','them','they','this','to','was','we','were','with',
  'you','your','yours',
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
