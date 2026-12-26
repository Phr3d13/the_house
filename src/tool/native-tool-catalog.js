/**
 * The single House capability advertised on ordinary native-runtime turns.
 * Residents acquire persistent tool inventory through this catalog.
 */
import { MAX_INFERENCE_TOOL_DEFINITIONS } from '../inference/contract.js';

// The catalog itself occupies one provider schema slot on catalog-mode turns.
export const MAX_RESIDENT_ACTIVE_TOOLS = MAX_INFERENCE_TOOL_DEFINITIONS - 1;
export const HOUSE_TOOL_CATALOG_NAME = 'house_tool_catalog';

export const HOUSE_TOOL_CATEGORIES = Object.freeze({
  autonomy: Object.freeze({
    label: 'Autonomy & planning',
    description: 'Intentions, desires, goals, tasks, checkpoints, work runs, and autonomy sessions.',
    tools: Object.freeze([
      'house_list_autonomy_sessions', 'house_manage_intention', 'house_manage_desire',
      'house_manage_interrupted_work', 'house_list_goals', 'house_create_goal',
      'house_list_tasks', 'house_create_task', 'house_update_task',
      'house_list_checkpoints', 'house_create_checkpoint', 'house_update_checkpoint',
      'house_start_work_run', 'house_list_work_runs', 'house_inspect_work_run', 'house_manage_work_run',
    ]),
  }),
  rest_sleep_dreaming: Object.freeze({
    label: 'Rest, sleep & dreaming',
    description: 'Rest decisions and dreaming sessions.',
    tools: Object.freeze([
      'house_rest', 'house_dream', 'house_list_dreaming_sessions', 'house_read_dreaming_session',
    ]),
  }),
  work: Object.freeze({
    label: 'Work & files',
    description: 'Workspace, scratch space, documents, and work artifacts.',
    tools: Object.freeze([
      'house_workspace_list', 'house_workspace_read', 'house_workspace_read_image',
      'house_workspace_search', 'house_list_recent_changes', 'house_workspace_write', 'house_workspace_write_markdown',
      'house_save_scratch', 'house_list_scratch', 'house_search_scratch',
      'house_update_scratch', 'house_delete_scratch', 'house_create_document',
      'house_list_documents', 'house_read_document', 'house_search_documents',
      'house_update_document', 'house_delete_document', 'house_publish_to_house_space',
      'house_item_history', 'house_restore_item_version',
    ]),
  }),
  development: Object.freeze({
    label: 'Software development',
    description: 'Inspect allowlisted source repositories, create isolated resident branches, propose file changes, submit pull requests, and verify CI. No host shell or merge access.',
    tools: Object.freeze(['house_developer']),
  }),
  research: Object.freeze({
    label: 'Research & web',
    description: 'Public web research and specialist meme-reference lookup.',
    tools: Object.freeze(['house_web_search', 'house_web_read', 'house_knowyourmeme']),
  }),
  memory_learning: Object.freeze({
    label: 'Memory & learning',
    description: 'Recall, experiences, memory curation, and lessons from tool use.',
    tools: Object.freeze([
      'house_list_memories', 'house_search_memories', 'house_search_experiences',
      'house_save_memory', 'house_update_memory', 'house_dispute_memory',
      'house_archive_memory', 'house_delete_memory', 'house_restore_memory',
      'house_read_memory_history', 'house_link_memories', 'house_retract_memory_link',
      'house_list_memory_links', 'house_manage_memory_tags', 'house_list_tool_history',
      'house_read_tool_call', 'house_record_tool_learning', 'house_read_autonomy_session',
    ]),
  }),
  communication_relationships: Object.freeze({
    label: 'Communication & relationships',
    description: 'House-local social identity, contacts, direct messages, and bounded resident-to-resident delegation.',
    tools: Object.freeze(['house_social_profile', 'house_social_contacts', 'house_social_messages', 'house_resident_collaboration']),
  }),
  rooms_community: Object.freeze({
    label: 'Rooms & community',
    description: 'Room membership, resident-originated discussions and invitations, following, participant-visible reading, and resident contributions.',
    tools: Object.freeze(['house_resident_room', 'house_room_conversations']),
  }),
  library_knowledge: Object.freeze({
    label: 'Library & knowledge',
    description: 'Read the shared House Library and manage private reading progress and bookmarks; curate shared catalog metadata.',
    tools: Object.freeze(['house_librarian', 'house_library_reader']),
  }),
  house_operations: Object.freeze({
    label: 'House operations',
    description: 'House status, models, recovery, diagnostics, Doctors, and capability administration.',
    tools: Object.freeze([
      'house_datetime', 'house_system_info', 'house_system_resources', 'house_model_inventory',
      'house_model_store_triage', 'house_process_snapshot', 'house_request_model_residency',
      'house_request_model_handoff', 'house_return_to_assigned_model', 'house_list_capabilities',
      'house_doctor', 'house_steward', 'house_list_recovery_operations', 'house_inspect_recovery_operation',
      'house_resolve_recovery_operation', 'house_resolve_provider_outcome', 'house_propose_tool',
    ]),
  }),
  recreation_creativity: Object.freeze({
    label: 'Recreation & creativity',
    description: 'Creative interface personalization. Purpose-built recreational tools can be added to this category later.',
    tools: Object.freeze(['house_propose_color_palette']),
  }),
});

export function getNativeToolCategory(category) {
  return typeof category === 'string' && Object.hasOwn(HOUSE_TOOL_CATEGORIES, category)
    ? HOUSE_TOOL_CATEGORIES[category] : null;
}

export function getNativeToolCategoryNames(category) {
  return getNativeToolCategory(category)?.tools || null;
}

export function listNativeToolCategories(definitions = []) {
  const available = new Set(Array.isArray(definitions)
    ? definitions.map(item => item?.function?.name).filter(name => typeof name === 'string')
    : []);
  return Object.entries(HOUSE_TOOL_CATEGORIES).map(([id, category]) => {
    const availableTools = category.tools.filter(name => available.has(name));
    return {
      id, label: category.label, description: category.description,
      available_tools: availableTools, available_count: availableTools.length,
      total_tools: category.tools.length,
    };
  });
}

export const HOUSE_TOOL_CATALOG_DEFINITION = Object.freeze({
  type: 'function',
  function: {
    name: HOUSE_TOOL_CATALOG_NAME,
    description: 'House tool catalog and persistent tool bench. Pick up individual tools with action=pick_up and a focused query, or pick up an entire named category with action=pick_up_category. Picked-up tools remain in your resident toolkit across prompts, tasks, pauses, continuations, sleep, and House restarts until you explicitly put them down. House supplies their current schemas automatically on every turn; never search the catalog just to recover a tool already in your toolkit. Use put_down for exact tool names, put_down_category for a category, or put_down_all to clear the toolkit. Categories organize tools but do not grant permissions. House stores names only, rebuilds schemas from current grants, and checks authorization and any required owner approval again when a tool runs. Use list_categories to inspect the category shelves and currently enabled tools. For a multi-step task within one domain, prefer acquiring its category once instead of repeatedly searching for individual tools; use individual pickup for focused or cross-category needs. Ordinary conversation usually needs no tool.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['pick_up', 'pick_up_category', 'put_down', 'put_down_category', 'put_down_all', 'list_categories'],
          description: 'Acquire tools, release tools, release a complete category, or inspect the category shelves.',
        },
        query: {
          type: 'string', minLength: 2, maxLength: 300,
          description: 'Describe the task or exact capability name for an individual-tool pickup.',
        },
        category: {
          type: 'string', enum: Object.keys(HOUSE_TOOL_CATEGORIES),
          description: 'A named category to pick up or put down as a complete group.',
        },
        tools: {
          type: 'array', minItems: 1, maxItems: 32, uniqueItems: true,
          items: { type: 'string', minLength: 1, maxLength: 128 },
          description: 'Exact tool names to put down. Only names in the resident toolkit are removed.',
        },
        limit: {
          type: 'integer', minimum: 1, maximum: 32, default: 1,
          description: 'Maximum number of individual matching tools to pick up. Defaults to the single best match; category pickup acquires the whole category.',
        },
      },
      required: ['action'],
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
  code: ['workspace', 'project', 'text'],
  directory: ['workspace', 'folder', 'list'],
  document: ['documents', 'house space', 'personal space', 'read', 'search'],
  file: ['workspace', 'read', 'search'],
  files: ['workspace', 'read', 'search'],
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
  return String(value || '').toLowerCase().replace(/house_/g, ' ')
    .split(/[^a-z0-9]+/).filter(token => token.length > 1 && !STOP_WORDS.has(token));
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
    else if ([...nameTokens].some(token => token.startsWith(term) || term.startsWith(token))) termScore = Math.max(termScore, 8);
    if (descriptionTokens.has(term)) termScore = Math.max(termScore, 4);
    else if ([...descriptionTokens].some(token => token.startsWith(term))) termScore = Math.max(termScore, 2);
    if (termScore > 0) { matchedTerms += 1; score += termScore; }
  }
  return matchedTerms ? score + matchedTerms * 2 : 0;
}

/** Return only enabled definitions relevant to a resident's individual-tool query. */
export function searchNativeToolDefinitions(definitions, query, limit = 1) {
  if (typeof query !== 'string' || query.trim().length < 2 || query.length > 300) {
    throw new TypeError('House tool catalog query must contain 2 to 300 characters');
  }
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 32)) {
    throw new TypeError('House tool catalog limit must be an integer from 1 to 100');
  }
  const requestedLimit = limit ?? 1;
  // Exact House capability identifiers are explicit acquisition requests.
  // Resolve them before fuzzy scoring so unrelated description matches can
  // never displace a tool the resident named deliberately.
  const exactNames = [...new Set(query.match(/house_[a-z0-9_]+/gi) || [])];
  if (exactNames.length) {
    const exactSet = new Set(exactNames.map(name => name.toLowerCase()));
    return definitions
      .filter(definition =>
        definition?.type === 'function' &&
        typeof definition.function?.name === 'string' &&
        exactSet.has(definition.function.name.toLowerCase()) &&
        definition.function.name !== HOUSE_TOOL_CATALOG_NAME
      )
      .slice(0, requestedLimit);
  }
  const queryTerms = tokenize(query);
  const expandedTerms = new Set(queryTerms);
  for (const term of queryTerms) {
    for (const alias of QUERY_ALIASES[term] || []) {
      for (const token of tokenize(alias)) expandedTerms.add(token);
    }
  }
  if (!expandedTerms.size || !Array.isArray(definitions)) return [];
  return definitions.filter(definition =>
    definition?.type === 'function' &&
    typeof definition.function?.name === 'string' &&
    typeof definition.function?.description === 'string' &&
    definition.function.name !== HOUSE_TOOL_CATALOG_NAME
  ).map((definition, index) => ({
    definition, index, score: scoreDefinition(definition, [...expandedTerms]),
  })).filter(item => item.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, requestedLimit).map(item => item.definition);
}