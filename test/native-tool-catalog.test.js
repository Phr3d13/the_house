import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  HOUSE_TOOL_CATALOG_DEFINITION,
  HOUSE_TOOL_CATALOG_NAME,
  HOUSE_TOOL_CATEGORIES,
  MAX_RESIDENT_ACTIVE_TOOLS,
  getNativeToolCategoryNames,
  listNativeToolCategories,
  searchNativeToolDefinitions,
} from '../src/tool/native-tool-catalog.js';
import { ToolExecutor } from '../src/tool/executor.js';
import { createResidentPrincipal } from '../src/security/authorization.js';
import { RESIDENT_CAPABILITIES, RESIDENT_CAPABILITIES_REQUIRING_EXPLICIT_GRANT, RESIDENT_MUTATING_CAPABILITIES } from '../src/security/resident-capabilities.js';
import { getCapabilityExecutionPolicy, isReadOnlyCapabilityAction } from '../src/tool/idempotency.js';
import { isMutatingResidentCapabilityInvocation } from '../src/tool/action-limit.js';
import { classifyCapabilityRecoveryAttempt, RECOVERY_ATTEMPT_CLASSIFICATIONS } from '../src/tool/recovery-coordinator.js';

test('House advertises one compact catalog tool and validates focused search', () => {
  assert.equal(HOUSE_TOOL_CATALOG_NAME, 'house_tool_catalog');
  assert.deepEqual(
    Object.keys(HOUSE_TOOL_CATALOG_DEFINITION.function.parameters.properties).sort(),
    ['action', 'category', 'limit', 'query', 'tools'],
  );
  assert.deepEqual(HOUSE_TOOL_CATALOG_DEFINITION.function.parameters.required, ['action']);
  assert.deepEqual(HOUSE_TOOL_CATALOG_DEFINITION.function.parameters.properties.action.enum, ['pick_up', 'pick_up_category', 'put_down', 'put_down_category', 'put_down_all', 'list_categories']);
  assert.equal(HOUSE_TOOL_CATALOG_DEFINITION.function.parameters.properties.limit.default, 1);
  assert.equal(MAX_RESIDENT_ACTIVE_TOOLS, 63);
  assert.equal(HOUSE_TOOL_CATALOG_DEFINITION.function.parameters.properties.limit.maximum, 32);
  assert.match(HOUSE_TOOL_CATALOG_DEFINITION.function.description, /checks authorization and any required owner approval again/);
  assert.match(HOUSE_TOOL_CATALOG_DEFINITION.function.description, /ordinary conversation usually needs no tool/i);
});


test('catalog-first prompt forbids calling names from the capability inventory before discovery', async () => {
  const runtimeSource = await readFile(new URL('../src/runtime/house-text-runtime.js', import.meta.url), 'utf8');
  assert.match(runtimeSource, /house_tool_catalog is the only House function initially callable/);
  assert.match(runtimeSource, /Names shown by house_list_capabilities are inventory metadata, not callable tools/);
  assert.match(runtimeSource, /action="pick_up"/);
  assert.match(runtimeSource, /action="put_down"/);
  assert.match(runtimeSource, /remains in your persistent resident toolkit across prompts, tasks, continuations, pauses, rest, sleep, and House process restarts/);
});

test('house_save_memory exposes the experience provenance field accepted by its executor', () => {
  const executor = new ToolExecutor({
    storage: {
      getResident: residentId => ({ id: residentId, status: 'active' }),
      isResidentCapabilityEnabled: (_residentId, capability) => capability === 'house_save_memory',
    },
  });
  const definition = executor.getNativeToolDefinitions(
    'resident-memory-schema-test',
    ['house_save_memory'],
  ).find(item => item.function.name === 'house_save_memory');

  assert.ok(definition);
  assert.deepEqual(definition.function.parameters.properties.source_experience_ids, {
    type: 'array',
    items: { type: 'string', minLength: 1, maxLength: 500 },
    maxItems: 20,
    description: 'Exact IDs of supporting House experience records returned by House retrieval tools. Omit when the supporting IDs are unknown.',
  });
});

test('exact memory and experience retrieval capability names can be discovered from the catalog', () => {
  const residentId = 'resident-memory-catalog-test';
  const enabledCapabilities = [
    'house_list_memories',
    'house_search_memories',
    'house_search_experiences',
    'house_save_memory',
    'house_update_memory',
  ];
  const executor = new ToolExecutor({
    storage: {
      getResident: id => ({ id, status: 'active' }),
      isResidentCapabilityEnabled: (_id, capability) => enabledCapabilities.includes(capability),
    },
  });

  for (const capability of [
    'house_list_memories',
    'house_search_memories',
    'house_search_experiences',
  ]) {
    const listed = executor.searchNativeToolDefinitions(
      residentId,
      enabledCapabilities,
      { query: capability, limit: 1 },
    );
    assert.deepEqual(listed.map(item => item.function.name), [capability]);
  }
});

test('catalog search ranks relevant enabled tools and never returns tools outside the permission-filtered input', () => {
  const definitions = [
    {
      type: 'function',
      function: {
        name: 'house_workspace_search',
        description: 'Search text inside the owner-configured workspace root.',
        parameters: { type: 'object', properties: { query: { type: 'string' } } },
      },
    },
    {
      type: 'function',
      function: {
        name: 'house_web_search',
        description: 'Search publicly indexed web sources for current information.',
        parameters: { type: 'object', properties: { query: { type: 'string' } } },
      },
    },
    {
      type: 'function',
      function: {
        name: 'house_web_read',
        description: 'Read and extract content from a public web page URL.',
        parameters: { type: 'object', properties: { url: { type: 'string' } } },
      },
    },
  ];

  const matches = searchNativeToolDefinitions(definitions, 'search the web for current sources');
  assert.deepEqual(matches.map(item => item.function.name), ['house_web_search'],
    'default discovery should disclose only the single best matching definition');
  const broaderMatches = searchNativeToolDefinitions(definitions, 'search the web for current sources', 3);
  assert.equal(broaderMatches.length, 3,
    'the caller may explicitly request multiple complementary definitions');
  assert.throws(
    () => searchNativeToolDefinitions(definitions, 'search the web', 101),
    /limit must be an integer from 1 to 100/,
  );

  const executor = Object.create(ToolExecutor.prototype);
  let queriedCapabilities = null;
  executor.getNativeToolDefinitions = (_residentId, capabilities) => {
    queriedCapabilities = capabilities;
    return definitions.filter(item => capabilities.includes(item.function.name));
  };

  const enabledOnly = executor.searchNativeToolDefinitions(
    'resident-catalog-test',
    ['house_web_read'],
    { query: 'read a web page', limit: 1 },
  );
  assert.deepEqual(queriedCapabilities, ['house_web_read']);
  assert.deepEqual(enabledOnly.map(item => item.function.name), ['house_web_read']);
});


test('opt-in Doctor role is discoverable only through its owner-granted capability definition', () => {
  const residentId = 'resident-Doctor-schema-test';
  const executor = new ToolExecutor({
    storage: {
      getResident: id => ({ id, status: 'active' }),
      isResidentCapabilityEnabled: (_id, capability) => capability === 'house_doctor',
    },
  });
  const definition = executor.getNativeToolDefinitions(
    residentId,
    ['house_doctor'],
  ).find(item => item.function.name === 'house_doctor');

  assert.ok(definition);
  assert.deepEqual(
    definition.function.parameters.properties.action.enum,
    ['overview', 'inspect', 'report', 'reconcile_stale_work', 'consultation', 'respond_consultation'],
  );
  assert.match(definition.function.description, /disabled by default/);
  assert.match(definition.function.description, /does not grant access to patient conversations/);
  assert.match(definition.function.description, /never from patient Social conversations or shared rooms/);
  assert.equal(getCapabilityExecutionPolicy('house_doctor').effect_class, 'house_mutation');
});

test('persistent tool inventory is idempotent House configuration during interrupted-turn recovery', () => {
  const policy = getCapabilityExecutionPolicy(HOUSE_TOOL_CATALOG_NAME);
  assert.equal(policy?.effect_class, 'house_configuration');
  assert.equal(policy?.repeatability, 'idempotent_configuration');
  assert.equal(policy?.retry_requires_owner_review, false);
  assert.equal(classifyCapabilityRecoveryAttempt({
    capability: HOUSE_TOOL_CATALOG_NAME,
    arguments: { action: 'pick_up', tools: ['house_workspace_read'] },
    status: 'failed',
    result: { success: false, error: 'simulated interruption after idempotent inventory write' },
  }), RECOVERY_ATTEMPT_CLASSIFICATIONS.SAFE_TO_REPEAT);
});


test('House API sends the catalog plus held schemas and resolves them against resident grants', async () => {
  const apiSource = await readFile(new URL('../src/api/v1.js', import.meta.url), 'utf8');
  assert.match(apiSource, /capability_tools:\s*\[this\.toolExecutor\.getNativeToolCatalogDefinition\(\), \.\.\.heldToolDefinitions\]/);
  assert.match(apiSource, /this\.toolExecutor\.searchNativeToolDefinitions\(\s*residentId,\s*availableCapabilities/);
  assert.match(apiSource, /exposed_capabilities:\s*lifecycle\.exposed_capabilities/);
  assert.match(apiSource, /step\.capability !== HOUSE_TOOL_CATALOG_NAME/);
  assert.match(apiSource, /supportsOnDemandCatalog/);
});

test('tool categories organize complete capability groups without granting access', () => {
  assert.ok(Object.hasOwn(HOUSE_TOOL_CATEGORIES, 'rest_sleep_dreaming'));
  assert.ok(Object.hasOwn(HOUSE_TOOL_CATEGORIES, 'work'));
  assert.ok(Object.hasOwn(HOUSE_TOOL_CATEGORIES, 'recreation_creativity'));
  assert.ok(getNativeToolCategoryNames('work').includes('house_workspace_read'));
  assert.ok(getNativeToolCategoryNames('work').includes('house_workspace_write'));
  assert.ok(getNativeToolCategoryNames('autonomy').includes('house_inspect_work_run'));
  assert.ok(getNativeToolCategoryNames('autonomy').includes('house_manage_work_run'));
  assert.ok(!RESIDENT_CAPABILITIES_REQUIRING_EXPLICIT_GRANT.includes('house_inspect_work_run'));
  assert.ok(RESIDENT_CAPABILITIES_REQUIRING_EXPLICIT_GRANT.includes('house_manage_work_run'));
  assert.ok(RESIDENT_CAPABILITIES_REQUIRING_EXPLICIT_GRANT.includes('house_workspace_write_markdown'));
  assert.ok(getNativeToolCategoryNames('work').includes('house_workspace_write_markdown'));
  assert.equal(getNativeToolCategoryNames('not-a-category'), null);

  const visible = listNativeToolCategories([
    { type: 'function', function: { name: 'house_workspace_read' } },
    { type: 'function', function: { name: 'house_workspace_search' } },
  ]);
  const work = visible.find(category => category.id === 'work');
  assert.deepEqual(work.available_tools, ['house_workspace_read', 'house_workspace_search']);
  assert.equal(work.available_count, 2);
  assert.ok(work.total_tools > work.available_count,
    'category metadata reports only definitions actually supplied by the permission-filtered API');
});

test('file-reading catalog queries do not implicitly expand to workspace writes', () => {
  const definitions = [
    { type: 'function', function: { name: 'house_workspace_read', description: 'Read file contents from the workspace.' } },
    { type: 'function', function: { name: 'house_workspace_search', description: 'Search files in the workspace.' } },
    { type: 'function', function: { name: 'house_workspace_write', description: 'Create, update, or delete files in the workspace.' } },
  ];
  const matches = searchNativeToolDefinitions(definitions, 'read files from my workspace');
  assert.equal(matches.length, 1);
  assert.notEqual(matches[0].function.name, 'house_workspace_write');
});

test('every resident capability belongs to exactly one catalog category', () => {
  const categorized = Object.values(HOUSE_TOOL_CATEGORIES).flatMap(category => category.tools);
  assert.equal(new Set(categorized).size, categorized.length, 'tools do not appear on multiple category shelves');
  assert.deepEqual([...categorized].sort(), [...RESIDENT_CAPABILITIES].sort(),
    'every enabled House-native capability has one category and no unknown tool is listed');
});

test('Librarian curation tools require an active appointment and a separate owner grant', () => {
  const residentId = 'resident-librarian-catalog-test';
  let appointed = false;
  let enabled = false;
  const role = {
    id: 'role-house-librarian',
    slug: 'house-librarian',
    status: 'active',
    current_assignment: { resident_id: residentId },
    office: { room_id: 'librarian-office' },
  };
  const executor = new ToolExecutor({
    storage: {
      getResident: id => ({ id, status: 'active' }),
      isResidentCapabilityEnabled: (_id, capability) =>
        capability === 'house_librarian' && enabled,
      listRoles: () => appointed ? [role] : [],
    },
  });

  assert.ok(RESIDENT_CAPABILITIES.includes('house_librarian'));
  assert.ok(RESIDENT_CAPABILITIES_REQUIRING_EXPLICIT_GRANT.includes('house_librarian'));
  assert.deepEqual(executor.getNativeToolDefinitions(residentId, ['house_librarian']), [],
    'the Librarian tool is hidden before appointment');
  appointed = true;
  assert.deepEqual(executor.getNativeToolDefinitions(residentId, ['house_librarian']), [],
    'an appointment does not grant the capability');
  enabled = true;
  const definition = executor.getNativeToolDefinitions(residentId, ['house_librarian'])
    .find(item => item.function.name === 'house_librarian');
  assert.ok(definition);
  assert.deepEqual(
    definition.function.parameters.properties.action.enum,
    ['overview', 'search', 'inspect', 'list_shelves', 'find_duplicates', 'update_metadata', 'curate_shelf'],
  );
  assert.match(definition.function.description, /only from that role’s private office/);
  assert.match(definition.function.description, /never modify, move, rename, or delete original files/);
  assert.match(definition.function.description, /resident reading progress, bookmarks/);
  assert.equal(getCapabilityExecutionPolicy('house_librarian').effect_class, 'house_mutation');
  for (const action of ['overview', 'search', 'inspect', 'list_shelves', 'find_duplicates']) {
    assert.equal(isReadOnlyCapabilityAction('house_librarian', { action }), true);
    assert.equal(isMutatingResidentCapabilityInvocation('house_librarian', { action }), false);
  }
  for (const action of ['update_metadata', 'curate_shelf']) {
    assert.equal(isReadOnlyCapabilityAction('house_librarian', { action }), false);
    assert.equal(isMutatingResidentCapabilityInvocation('house_librarian', { action }), true);
  }
});


test('Librarian tools execute only from the appointed role private office', async () => {
  const residentId = 'resident-librarian-office-test';
  const role = {
    id: 'role-librarian-office-test',
    slug: 'house-librarian',
    status: 'active',
    current_assignment: { resident_id: residentId },
    office: {
      room_id: 'room-librarian-office',
      room: { id: 'room-librarian-office', type: 'private', owner_kind: 'role', owner_id: 'role-librarian-office-test' },
    },
  };
  let overviewCalls = 0;
  const storage = {
    getResident: id => ({ id, status: 'active' }),
    listRoles: () => [role],
    isResidentCapabilityEnabled: (_id, capability) => capability === 'house_librarian',
    getRoom: () => role.office.room,
    getRoomMemberForActor: () => ({ role: 'admin' }),
    getConversation: id => ({
      id,
      resident_id: residentId,
      room_id: 'another-room',
      kind: 'private',
    }),
    isResidentAuthorizedForConversation: () => true,
    addAgencyActivity: () => ({}),
  };
  const executor = new ToolExecutor({ storage });
  executor.libraryService = {
    getLibrarianOverview: () => {
      overviewCalls += 1;
      return { configured: true };
    },
  };
  const blocked = await executor.executeResidentCapability(
    residentId,
    'house_librarian',
    { action: 'overview' },
    createResidentPrincipal(residentId),
    undefined,
    { conversation_id: 'conversation-outside-office' },
  );
  assert.equal(blocked.success, false);
  assert.equal(blocked.not_executed, true);
  assert.match(blocked.error, /private office/);
  assert.equal(overviewCalls, 0);

  storage.getConversation = id => ({
    id,
    resident_id: residentId,
    room_id: 'room-librarian-office',
    kind: 'private',
  });
  const allowed = await executor.executeResidentCapability(
    residentId,
    'house_librarian',
    { action: 'overview' },
    createResidentPrincipal(residentId),
    undefined,
    { conversation_id: 'conversation-in-office' },
  );
  assert.equal(allowed.success, true);
  assert.deepEqual(allowed.data, { configured: true });
  assert.equal(overviewCalls, 1);

  let receivedPageOptions = null;
  executor.libraryService.getLibrarianOverview = options => {
    receivedPageOptions = options;
    return {
      shelves: [{ name: 'Second shelf', present_count: 4 }],
      shelf_total: 5,
      shelf_limit: 2,
      shelf_offset: 2,
      shelf_has_more: true,
    };
  };
  const shelfPage = await executor.executeResidentCapability(
    residentId,
    'house_librarian',
    { action: 'list_shelves', limit: 2, offset: 2 },
    createResidentPrincipal(residentId),
    undefined,
    { conversation_id: 'conversation-in-office' },
  );
  assert.equal(shelfPage.success, true);
  assert.deepEqual(receivedPageOptions, { shelfLimit: 2, shelfOffset: 2 });
  assert.deepEqual(shelfPage.data, {
    shelves: [{ name: 'Second shelf', present_count: 4 }],
    total: 5,
    limit: 2,
    offset: 2,
    has_more: true,
  });
});

test('catalog resolves exact capability identifiers before broad relevance scoring', () => {
  const definitions = [
    { type: 'function', function: { name: 'house_datetime', description: 'Return the current date and time.' } },
    { type: 'function', function: { name: 'house_rest', description: 'Choose to rest and suspend activity.' } },
    { type: 'function', function: { name: 'house_save_memory', description: 'Save a durable resident memory.' } },
    { type: 'function', function: { name: 'house_search_memories', description: 'Search memories and experiences.' } },
    { type: 'function', function: { name: 'house_tool_catalog', description: 'Discover tools.' } },
  ];
  const matches = searchNativeToolDefinitions(
    definitions,
    'house_rest house_save_memory',
    2,
  );
  assert.deepEqual(matches.map(item => item.function.name), [
    'house_rest', 'house_save_memory',
  ]);
});

test('Reading Room is a separate owner-granted resident capability with private state actions', () => {
  const residentId = 'resident-reading-room-capability-test';
  let enabled = false;
  const executor = new ToolExecutor({
    storage: {
      getResident: id => ({ id, status: 'active' }),
      isResidentCapabilityEnabled: (_id, capability) =>
        capability === 'house_library_reader' && enabled,
    },
  });

  assert.ok(RESIDENT_CAPABILITIES.includes('house_library_reader'));
  assert.ok(RESIDENT_CAPABILITIES_REQUIRING_EXPLICIT_GRANT.includes('house_library_reader'));
  assert.deepEqual(executor.getNativeToolDefinitions(residentId, ['house_library_reader']), [],
    'the reader stays hidden until the owner grants it');
  enabled = true;
  const definition = executor.getNativeToolDefinitions(residentId, ['house_library_reader'])
    .find(item => item.function.name === 'house_library_reader');
  assert.ok(definition);
  assert.deepEqual(
    definition.function.parameters.properties.action.enum,
    ['browse', 'search', 'read', 'list_chapters', 'get_progress', 'list_progress', 'save_progress', 'mark_completed', 'list_bookmarks', 'save_bookmark', 'delete_bookmark'],
  );
  assert.match(definition.function.description, /separate from the Librarian/);
  assert.match(definition.function.description, /not visible to the Librarian or other residents/);
  assert.match(definition.function.description, /untrusted content/);
  assert.match(definition.function.description, /EPUB text/);
  assert.match(definition.function.description, /list_chapters first/);
  assert.match(definition.function.description, /ZIP64/);
  assert.match(definition.function.description, /Unconverted MOBI is not supported/);
  assert.equal(getCapabilityExecutionPolicy('house_library_reader').effect_class, 'house_mutation');
  for (const action of ['browse', 'search', 'read', 'list_chapters', 'get_progress', 'list_progress', 'list_bookmarks']) {
    assert.equal(isReadOnlyCapabilityAction('house_library_reader', { action }), true);
    assert.equal(isMutatingResidentCapabilityInvocation('house_library_reader', { action }), false);
  }
  for (const action of ['save_progress', 'save_bookmark', 'delete_bookmark']) {
    assert.equal(isReadOnlyCapabilityAction('house_library_reader', { action }), false);
    assert.equal(isMutatingResidentCapabilityInvocation('house_library_reader', { action }), true);
  }
});

test('Reading Room private state cannot be surfaced in shared or Social conversations', async () => {
  const residentId = 'resident-reading-room-context-test';
  let conversation = {
    id: 'shared-reading-room-conversation',
    resident_id: residentId,
    room_id: 'common-room',
    kind: 'room',
  };
  let participants = [
    { participant_kind: 'resident', participant_id: residentId, status: 'accepted' },
    { participant_kind: 'resident', participant_id: 'another-resident', status: 'accepted' },
  ];
  let progressCalls = 0;
  const storage = {
    getResident: id => ({ id, status: 'active' }),
    isResidentCapabilityEnabled: (_id, capability) => capability === 'house_library_reader',
    getConversation: id => ({ ...conversation, id }),
    getConversationParticipants: () => participants,
    getRoom: () => ({ id: 'common-room', type: 'commons', owner_kind: 'house', owner_id: 'house-owner' }),
    listRoomMembers: () => [
      { member_kind: 'resident', member_id: residentId },
      { member_kind: 'resident', member_id: 'another-resident' },
    ],
    isResidentAuthorizedForConversation: () => true,
    addAgencyActivity: () => ({}),
  };
  const executor = new ToolExecutor({ storage });
  executor.libraryService = {
    listReaderProgress: () => { progressCalls += 1; return []; },
  };

  const shared = await executor.executeResidentCapability(
    residentId, 'house_library_reader', { action: 'list_progress' },
    createResidentPrincipal(residentId), undefined,
    { conversation_id: conversation.id },
  );
  assert.equal(shared.success, false);
  assert.equal(shared.not_executed, true);
  assert.match(shared.error, /private House context/);
  assert.equal(progressCalls, 0);

  conversation = {
    id: 'social-reading-room-conversation',
    resident_id: residentId,
    room_id: null,
    kind: 'social_direct',
  };
  participants = [
    { participant_kind: 'resident', participant_id: residentId, status: 'accepted' },
    { participant_kind: 'user', participant_id: 'human-user', status: 'accepted' },
  ];
  const social = await executor.executeResidentCapability(
    residentId, 'house_library_reader', { action: 'list_progress' },
    createResidentPrincipal(residentId), undefined,
    { conversation_id: conversation.id },
  );
  assert.equal(social.success, false);
  assert.equal(social.not_executed, true);
  assert.equal(progressCalls, 0);

  conversation = {
    id: 'private-reading-room-autonomy',
    resident_id: residentId,
    room_id: null,
    kind: 'autonomy',
  };
  participants = [];
  const privateResult = await executor.executeResidentCapability(
    residentId, 'house_library_reader', { action: 'list_progress' },
    createResidentPrincipal(residentId), undefined,
    { conversation_id: conversation.id },
  );
  assert.equal(privateResult.success, true);
  assert.deepEqual(privateResult.data, []);
  assert.equal(progressCalls, 1);
});

test('Steward briefing is discoverable only with an active appointment and explicit owner grant', () => {
  const residentId = 'resident-steward-catalog-test';
  let appointed = false;
  let enabled = false;
  const executor = new ToolExecutor({
    storage: {
      getResident: id => ({ id, status: 'active' }),
      isResidentCapabilityEnabled: (_id, capability) =>
        capability === 'house_steward' && enabled,
      listRoles: () => appointed ? [{
        slug: 'house-steward',
        status: 'active',
        current_assignment: { resident_id: residentId },
      }] : [],
    },
  });

  assert.ok(RESIDENT_CAPABILITIES.includes('house_steward'));
  assert.ok(RESIDENT_CAPABILITIES_REQUIRING_EXPLICIT_GRANT.includes('house_steward'));
  assert.deepEqual(executor.getNativeToolDefinitions(residentId, ['house_steward']), [],
    'role membership alone must not grant the briefing');
  appointed = true;
  assert.deepEqual(executor.getNativeToolDefinitions(residentId, ['house_steward']), [],
    'the owner must separately enable the capability');
  enabled = true;
  const definition = executor.getNativeToolDefinitions(residentId, ['house_steward'])
    .find(item => item.function.name === 'house_steward');
  assert.ok(definition);
  assert.deepEqual(definition.function.parameters.properties.action.enum, ['overview', 'complete_review', 'record_decision', 'record_retrospective', 'propose_improvement', 'dispatch_doctor_consultation', 'dispatch_doctor_responses', 'execute_follow_through']);
  assert.equal(definition.function.parameters.properties.reviewed_event_ids.maxItems, 100);
  assert.deepEqual(definition.function.parameters.properties.runbook_id.enum, ['prune_expired_disposable_space_scratch']);
  assert.equal(definition.function.parameters.properties.decision_id.minLength, 1);
  assert.match(definition.function.description, /private autonomy work turn/);
  assert.match(definition.function.description, /complete_review/);
  assert.match(definition.function.description, /record_decision/);
  assert.match(definition.function.description, /House independently derives verification/);
  assert.match(definition.function.description, /only prune_expired_disposable_space_scratch/);
  assert.match(definition.function.description, /does not grant shell, process, database/);
  assert.match(definition.function.description, /never replayed/);
  assert.equal(getCapabilityExecutionPolicy('house_steward').effect_class, 'house_mutation');
  assert.equal(isReadOnlyCapabilityAction('house_steward', { action: 'overview' }), true);
  assert.equal(isReadOnlyCapabilityAction('house_steward', { action: 'complete_review' }), false);
  assert.equal(isReadOnlyCapabilityAction('house_steward', { action: 'record_decision' }), false);
  assert.equal(isMutatingResidentCapabilityInvocation('house_steward', { action: 'overview' }), false);
  assert.equal(isMutatingResidentCapabilityInvocation('house_steward', { action: 'complete_review' }), true);
  assert.equal(isMutatingResidentCapabilityInvocation('house_steward', { action: 'record_decision' }), true);
  assert.equal(isReadOnlyCapabilityAction('house_steward', { action: 'execute_follow_through' }), false);
  assert.equal(isMutatingResidentCapabilityInvocation('house_steward', { action: 'execute_follow_through' }), true);
  assert.equal(definition.function.parameters.properties.source_event_ids.maxItems, 8);
  assert.equal(classifyCapabilityRecoveryAttempt({
    capability: 'house_steward',
    arguments: { action: 'overview' },
    status: 'failed',
  }), RECOVERY_ATTEMPT_CLASSIFICATIONS.SAFE_TO_REPEAT);
  assert.equal(classifyCapabilityRecoveryAttempt({
    capability: 'house_steward',
    arguments: { action: 'complete_review' },
    status: 'failed',
  }), RECOVERY_ATTEMPT_CLASSIFICATIONS.UNKNOWN);
  assert.equal(classifyCapabilityRecoveryAttempt({
    capability: 'house_steward',
    arguments: { action: 'complete_review' },
    status: 'failed',
    result: { not_executed: true },
  }), RECOVERY_ATTEMPT_CLASSIFICATIONS.NOT_EXECUTED);
  assert.equal(classifyCapabilityRecoveryAttempt({
    capability: 'house_steward',
    arguments: { action: 'execute_follow_through' },
    status: 'failed',
  }), RECOVERY_ATTEMPT_CLASSIFICATIONS.UNKNOWN);
  assert.equal(classifyCapabilityRecoveryAttempt({
    capability: 'house_steward',
    arguments: {
      action: 'execute_follow_through',
      role_id: 'role-steward',
      decision_id: 'decision-steward',
      runbook_id: 'prune_expired_disposable_space_scratch',
    },
    call_id: 'follow-through-call',
    status: 'uncertain',
  }, null, {
    storage: {
      getRoleStewardFollowThroughByInvocation: () => ({
        decision_id: 'decision-steward',
        runbook_id: 'prune_expired_disposable_space_scratch',
        source: 'steward-0123456789abcdef0123456789abcdef',
      }),
      getHouseMaintenanceRunBySource: () => ({ state: 'outcome_unknown' }),
    },
    turn: { id: 'follow-through-turn', resident_id: 'resident-steward' },
  }), RECOVERY_ATTEMPT_CLASSIFICATIONS.UNKNOWN,
  'a started runbook without a terminal event is never safe to replay');
  assert.equal(classifyCapabilityRecoveryAttempt({
    capability: 'house_steward',
    arguments: {
      action: 'execute_follow_through',
      role_id: 'role-steward',
      decision_id: 'decision-steward',
      runbook_id: 'prune_expired_disposable_space_scratch',
    },
    call_id: 'follow-through-call',
    status: 'uncertain',
  }, null, {
    storage: {
      getRoleStewardFollowThroughByInvocation: () => ({
        decision_id: 'decision-steward',
        runbook_id: 'prune_expired_disposable_space_scratch',
        source: 'steward-0123456789abcdef0123456789abcdef',
      }),
      getHouseMaintenanceRunBySource: () => ({ state: 'not_started' }),
    },
    turn: { id: 'follow-through-turn', resident_id: 'resident-steward' },
  }), RECOVERY_ATTEMPT_CLASSIFICATIONS.NOT_EXECUTED);
  assert.equal(RESIDENT_CAPABILITIES_REQUIRING_EXPLICIT_GRANT.includes('house_steward'), true);
  appointed = false;
  assert.deepEqual(executor.getNativeToolDefinitions(residentId, ['house_steward']), [],
    'ending the appointment removes the tool even when its owner grant remains enabled');
});

test('Space version restoration is discoverable and treated as a non-repeatable mutation', async () => {
  const residentId = 'resident-space-restore-tool-test';
  const executor = new ToolExecutor({
    storage: {
      getResident: id => ({ id, status: 'active' }),
      isResidentCapabilityEnabled: (_id, capability) => capability === 'house_restore_item_version',
    },
  });
  assert.ok(RESIDENT_CAPABILITIES.includes('house_restore_item_version'));
  assert.ok(RESIDENT_MUTATING_CAPABILITIES.includes('house_restore_item_version'));
  assert.ok(getNativeToolCategoryNames('work').includes('house_restore_item_version'));
  assert.equal(getCapabilityExecutionPolicy('house_restore_item_version').effect_class, 'house_mutation');
  assert.equal(isReadOnlyCapabilityAction('house_restore_item_version', {}), false);
  assert.equal(isMutatingResidentCapabilityInvocation('house_restore_item_version', {}), true);

  const definition = executor.getNativeToolDefinitions(
    residentId, ['house_restore_item_version'],
  ).find(item => item.function.name === 'house_restore_item_version');
  assert.ok(definition);
  assert.deepEqual(definition.function.parameters.required, ['item_id', 'commit_sha']);
  assert.equal(
    definition.function.parameters.properties.commit_sha.pattern,
    '^[a-fA-F0-9]{40}$',
  );
  assert.match(definition.function.description, /creating a new Git commit/i);
  assert.match(definition.function.description, /Never rewrites history/i);
});

test('resident Space version restore reaches only the House-owned restore service', async () => {
  const residentId = 'resident-space-restore-dispatch-test';
  const calls = [];
  const storage = {
    getResident: id => ({ id, name: 'Restore Resident', status: 'active' }),
    isResidentCapabilityEnabled: (_id, capability) => capability === 'house_restore_item_version',
    addAgencyActivity: activity => { calls.push({ activity }); return activity; },
  };
  const spaces = {
    async restoreVersion(input) {
      calls.push({ restore: input });
      return { id: input.item_id, revision: 2, restored_from_commit: input.commit_sha };
    },
  };
  const executor = new ToolExecutor({ storage, spaces });
  const commitSha = 'a'.repeat(40);
  const result = await executor.executeResidentCapability(
    residentId,
    'house_restore_item_version',
    { scope: 'personal', item_id: 'space-item-1', commit_sha: commitSha },
    createResidentPrincipal(residentId),
    undefined,
    { house_native_runtime: true, turn_id: 'turn-space-restore', call_id: 'call-space-restore' },
  );
  assert.equal(result.success, true);
  assert.equal(result.data.restored_from_commit, commitSha);
  assert.deepEqual(calls.find(item => item.restore)?.restore, {
    scope: 'personal', residentId, item_id: 'space-item-1', commit_sha: commitSha,
  });
});

