/**
 * The single House capability advertised on ordinary native-runtime turns.
 * Full tool schemas are disclosed only after a resident searches this catalog.
 */
export const HOUSE_TOOL_CATALOG_NAME = 'house_tool_catalog';

export const HOUSE_TOOL_CATALOG_DEFINITION = Object.freeze({
  type: 'function',
  function: {
    name: HOUSE_TOOL_CATALOG_NAME,
    description: 'Search the House tool catalog for capabilities relevant to a task. This is the only House function initially callable in catalog mode: do not call or guess another House capability until its complete function definition is supplied on a later inference step. Names in house_list_capabilities are inventory metadata, not callable tools; when an entry says availability=discoverable, search this catalog using its exact capability name or describe the task. Only currently enabled tools are returned. Matching function definitions are supplied on your next inference step; invoke only an exact function supplied there. Discovery does not grant permission; House checks authorization and any required owner approval again when a tool runs. Use the catalog when a task genuinely needs a House capability; ordinary conversation usually needs no tool.',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          minLength: 2,
          maxLength: 300,
          description: 'Describe the task you need a House capability for, or provide an exact capability name.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 12,
          default: 6,
          description: 'Maximum number of matching tools to discover. Defaults to 6.',
        },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
});

const STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'can', 'could', 'do', 'for',
  'from', 'get', 'how', 'i', 'in', 'into', 'is', 'it', 'me', 'my', 'of', 'on',
  'or', 'please', 'should', 'some', 'that', 'the', 'this', 'to', 'use', 'want',
  'what', 'when', 'where', 'which', 'with', 'would', 'you', 'your',
]);

const QUERY_ALIASES = Object.freeze({
  browse: ['list', 'catalog', 'inventory', 'available'],
  catalog: ['tool', 'tools', 'capability', 'capabilities', 'available'],
  capability: ['tool', 'tools', 'capabilities', 'available'],
  capabilities: ['tool', 'tools', 'available'],
  tool: ['capability', 'capabilities', 'available'],
  tools: ['capability', 'capabilities', 'available'],
  available: ['enabled', 'discoverable', 'capability'],
  code: ['workspace', 'file', 'project', 'text'],
  directory: ['workspace', 'folder', 'list'],
  document: ['documents', 'house space', 'personal space', 'read', 'search'],
  file: ['workspace', 'read', 'write', 'search'],
  files: ['workspace', 'read', 'write', 'search'],
  folder: ['workspace', 'directory', 'list'],
  internet: ['web', 'search', 'read', 'research'],
  online: ['web', 'search', 'read', 'research'],
  recall: ['memory', 'memories', 'experience', 'history'],
  remember: ['memory', 'memories', 'save'],
  research: ['web', 'search', 'read'],
  search: ['find', 'lookup', 'web', 'workspace', 'memory', 'document'],
  system: ['resources', 'process', 'model', 'inventory', 'diagnostics'],
  website: ['web', 'search', 'read'],
});

function tokenize(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/house_/g, ' ')
    .split(/[^a-z0-9]+/)
    .filter(token => token.length > 1 && !STOP_WORDS.has(token));
}

function scoreDefinition(definition, terms) {
  const name = definition.function.name.toLowerCase();
  const description = definition.function.description.toLowerCase();
  const nameTokens = new Set(tokenize(name));
  const descriptionTokens = new Set(tokenize(description));
  let score = 0;
  let matchedTerms = 0;

  for (const term of terms) {
    let termScore = 0;
    if (nameTokens.has(term)) termScore = Math.max(termScore, 12);
    else if ([...nameTokens].some(token => token.startsWith(term) || term.startsWith(token))) {
      termScore = Math.max(termScore, 8);
    }
    if (descriptionTokens.has(term)) termScore = Math.max(termScore, 4);
    else if ([...descriptionTokens].some(token => token.startsWith(term))) {
      termScore = Math.max(termScore, 2);
    }
    if (termScore > 0) {
      matchedTerms += 1;
      score += termScore;
    }
  }

  // A focused match across several terms should outrank a single incidental
  // word in a long description, without requiring every query word to match.
  return matchedTerms ? score + matchedTerms * 2 : 0;
}

/**
 * Return only enabled native tool definitions relevant to a resident's query.
 * The caller is responsible for creating the permission-filtered definition set.
 */
export function searchNativeToolDefinitions(definitions, query, limit = 6) {
  if (typeof query !== 'string' || query.trim().length < 2 || query.length > 300) {
    throw new TypeError('House tool catalog query must contain 2 to 300 characters');
  }
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 12)) {
    throw new TypeError('House tool catalog limit must be an integer from 1 to 12');
  }
  const requestedLimit = limit ?? 6;
  const queryTerms = tokenize(query);
  const expandedTerms = new Set(queryTerms);
  for (const term of queryTerms) {
    for (const alias of QUERY_ALIASES[term] || []) {
      for (const token of tokenize(alias)) expandedTerms.add(token);
    }
  }

  if (!expandedTerms.size || !Array.isArray(definitions)) return [];

  return definitions
    .filter(definition =>
      definition?.type === 'function' &&
      typeof definition.function?.name === 'string' &&
      typeof definition.function?.description === 'string' &&
      definition.function.name !== HOUSE_TOOL_CATALOG_NAME
    )
    .map((definition, index) => ({
      definition,
      index,
      score: scoreDefinition(definition, [...expandedTerms]),
    }))
    .filter(item => item.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, requestedLimit)
    .map(item => item.definition);
}
