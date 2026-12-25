import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseStorage } from '../src/storage/index.js';
import { HouseAPI } from '../src/api/v1.js';
import { ToolExecutor } from '../src/tool/executor.js';
import { RESIDENT_CAPABILITIES } from '../src/security/resident-capabilities.js';

function parseSDKToolResult(result) {
  assert.ok(result && Array.isArray(result.content), 'SDK tools must return AgentToolResult.content');
  const text = result.content.filter(part => part.type === 'text').map(part => part.text || '').join('\\n');
  return JSON.parse(text);
}

test('owner capability revocation persists and disables already-issued resident tools', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'house-capability-revocation-'));
  const databasePath = join(directory, 'house.db');
  let storage = new DatabaseStorage(databasePath);
  await storage.initialize();
  t.after(async () => {
    if (storage?.db) await storage.close();
    await rm(directory, { recursive: true, force: true });
  });

  const residentId = '00000000-0000-4000-8000-00000000000e';
  storage.createResident({ id: residentId, name: 'Capability Resident', system_prompt: 'Test', state: {} });
  const api = new HouseAPI(storage);
  let manualDreamCalls = 0;
  const executor = new ToolExecutor({
    storage,
    dreamingCoordinator: {
      async runManual(id, { signal } = {}) {
        assert.equal(id, residentId);
        manualDreamCalls += 1;
        return { status: 'completed', trigger: 'manual', source_count: 2, memory_count: 0 };
      },
    },
  });
  const tools = executor.getSDKTools(residentId);
  const createGoal = tools.find(tool => tool.name === 'house_create_goal');
  const dreamTool = tools.find(tool => tool.name === 'house_dream');
  const paletteTool = tools.find(tool => tool.name === 'house_propose_color_palette');
  const dateTool = tools.find(tool => tool.name === 'house_datetime');

  const defaults = api.listResidentCapabilities(residentId);
  assert.equal(defaults.success, true);
  assert.equal(defaults.data.length, RESIDENT_CAPABILITIES.length);
  assert.equal(defaults.data.find(item => item.capability === 'house_create_goal').enabled, true);
  assert.equal(defaults.data.find(item => item.capability === 'house_dream').enabled, true);
  assert.ok(dreamTool, 'resident session should receive manual dreaming');
  assert.ok(paletteTool, 'resident session should receive resident-authored palette proposals');
  const dreamResult = parseSDKToolResult(await dreamTool.execute('manual-dream', {}));
  assert.equal(dreamResult.success, true);
  assert.equal(dreamResult.data.trigger, 'manual');
  assert.equal(manualDreamCalls, 1);
  const dreamRevoked = api.setResidentCapability(residentId, 'house_dream', { enabled: false });
  assert.equal(dreamRevoked.success, true);
  const deniedDream = parseSDKToolResult(await dreamTool.execute('manual-dream-revoked', {}));
  assert.equal(deniedDream.success, false);
  assert.match(deniedDream.error, /revoked/);
  assert.equal(manualDreamCalls, 1, 'revoked dreaming must not reach the coordinator');
  for (const capability of [
    'house_system_resources', 'house_model_inventory', 'house_process_snapshot',
    'house_workspace_list', 'house_workspace_read', 'house_workspace_read_image', 'house_workspace_search',
  ]) {
    assert.equal(defaults.data.find(item => item.capability === capability).enabled, false);
    assert.equal(storage.isResidentCapabilityEnabled(residentId, capability), false);
  }

  const inventoryTool = tools.find(tool => tool.name === 'house_list_capabilities');
  assert.ok(inventoryTool, 'resident session should receive the inventory tool');
  const initialInventory = parseSDKToolResult(await inventoryTool.execute('inventory-initial', {}));
  assert.equal(initialInventory.success, true);
  const residentTools = initialInventory.data.filter(item => item.access_layer === 'resident_tool');
  assert.equal(residentTools.length, RESIDENT_CAPABILITIES.length,
    'every registered resident capability should appear in the resident tool inventory');
  assert.equal(initialInventory.data.length, RESIDENT_CAPABILITIES.length + 3,
    'inventory includes House-managed image inspection, model selection, and tool catalog descriptors');
  const toolCatalog = initialInventory.data.find(item => item.capability === 'house_tool_catalog');
  assert.equal(toolCatalog.access_layer, 'house_managed');
  assert.equal(toolCatalog.registered, true);
  assert.equal(toolCatalog.requires_owner_approval, false);
  assert.ok(residentTools.every(item => item.registered));
  assert.equal(initialInventory.data.find(item => item.capability === 'house_create_goal').exposed_to_session, true);
  assert.equal(initialInventory.data.find(item => item.capability === 'house_model_inventory').exposed_to_session, false);
  const imageInspection = initialInventory.data.find(item => item.capability === 'image_inspection');
  assert.equal(imageInspection.access_layer, 'house_managed');
  assert.equal(imageInspection.exposed_to_session, false);
  assert.equal(imageInspection.availability, 'requires_house_text_runtime');
  assert.match(imageInspection.request_via, /house_workspace_read_image/);
  const modelSelection = initialInventory.data.find(item => item.capability === 'resident_model_selection');
  assert.equal(modelSelection.availability, 'not_implemented');
  assert.equal(initialInventory.data.find(item => item.capability === 'house_request_model_handoff').exposed_to_session, false,
    'model handoff controls are native-runtime-only');

  const revoked = api.setResidentCapability(residentId, 'house_create_goal', { enabled: false });
  assert.equal(revoked.success, true);
  assert.equal(revoked.data.enabled, false);
  const updatedInventory = parseSDKToolResult(await inventoryTool.execute('inventory-after-revoke', {}));
  assert.equal(updatedInventory.data.find(item => item.capability === 'house_create_goal').enabled, false);
  assert.equal(updatedInventory.data.find(item => item.capability === 'house_create_goal').callable_now, false,
    'the inventory must distinguish a tool originally issued to this turn from one currently callable');
  const staleNativeInventory = await new ToolExecutor({ storage }).executeResidentCapability(
    residentId,
    'house_list_capabilities',
    {},
    (await import('../src/security/authorization.js')).createResidentPrincipal(residentId),
    null,
    { available_capabilities: RESIDENT_CAPABILITIES, house_native_runtime: true },
  );
  assert.equal(staleNativeInventory.success, true);
  const staleGoal = staleNativeInventory.data.find(item => item.capability === 'house_create_goal');
  assert.equal(staleGoal.exposed_to_session, true,
    'the inventory preserves what the already-admitted native turn was originally given');
  assert.equal(staleGoal.enabled, false);
  assert.equal(staleGoal.callable_now, false,
    'historical exposure must not be confused with current authorization');
  const denied = parseSDKToolResult(await createGoal.execute('revoked-call', { title: 'Must not be created' }));
  assert.equal(denied.success, false);
  assert.match(denied.error, /revoked/);

  const freshToolsAfterRevoke = new ToolExecutor({ storage }).getSDKTools(residentId);
  assert.equal(freshToolsAfterRevoke.some(tool => tool.name === 'house_create_goal'), false,
    'new SDK sessions must not receive a capability that the owner revoked');
  assert.equal(freshToolsAfterRevoke.some(tool => tool.name === 'house_dream'), false,
    'new SDK sessions must not receive any other revoked capability');

  api.setResidentCapability(residentId, 'house_datetime', { enabled: false });
  const deniedDate = parseSDKToolResult(await dateTool.execute('revoked-date', {}));
  assert.equal(deniedDate.success, false);
  assert.match(deniedDate.error, /disabled or unavailable.*house_datetime/);

  await storage.close();
  storage = new DatabaseStorage(databasePath);
  await storage.initialize();
  assert.equal(storage.isResidentCapabilityEnabled(residentId, 'house_create_goal'), false);
  assert.equal(storage.isResidentCapabilityEnabled(residentId, 'house_datetime'), false);

  const reenabled = new HouseAPI(storage).setResidentCapability(residentId, 'house_create_goal', { enabled: true });
  assert.equal(reenabled.success, true);
  assert.equal(reenabled.data.enabled, true);
  const allowedAgain = parseSDKToolResult(await new ToolExecutor({ storage }).getSDKTools(residentId)
    .find(tool => tool.name === 'house_create_goal')
    .execute('reenabled-call', { title: 'Allowed after owner re-enables' }));
  assert.equal(allowedAgain.success, true);
});

test('capability controls reject unknown capabilities and non-boolean state', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'house-capability-validation-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => { await storage.close(); await rm(directory, { recursive: true, force: true }); });
  const residentId = '00000000-0000-4000-8000-00000000000f';
  storage.createResident({ id: residentId, name: 'Validation Resident', system_prompt: 'Test', state: {} });
  const api = new HouseAPI(storage);

  assert.equal(api.setResidentCapability(residentId, 'house_shell', { enabled: true }).success, false);
  assert.equal(api.setResidentCapability(residentId, 'house_create_goal', { enabled: 'false' }).success, false);
  assert.equal(api.setResidentCapability(residentId, 'house_create_goal', null).success, false);
  assert.equal(storage.isResidentCapabilityEnabled(residentId, 'house_create_goal'), true);
});

test('capability revocation during the journal transition blocks the operation', async () => {
  const residentId = '00000000-0000-4000-8000-0000000000a1';
  let enabled = true;
  let mutations = 0;
  const resident = { id: residentId, name: 'Revocation Race', status: 'active' };
  const storage = {
    getResident: id => id === residentId ? resident : null,
    isResidentCapabilityEnabled: (id, capability) =>
      id === residentId && capability === 'house_create_goal' && enabled,
    addAgencyActivity: () => {},
    createGoal: () => { mutations += 1; return { id: 'should-not-exist' }; },
  };
  const executor = new ToolExecutor({ storage });
  const result = await executor.executeResidentCapability(
    residentId,
    'house_create_goal',
    { title: 'Must be blocked after revocation' },
    (await import('../src/security/authorization.js')).createResidentPrincipal(residentId),
    null,
    {
      onExecutionStarting: async () => { enabled = false; },
    },
  );
  assert.equal(result.success, false);
  assert.match(result.error, /revoked/);
  assert.equal(result.not_executed, true,
    'a revocation caught before the operation boundary must be recorded as not executed');
  assert.equal(mutations, 0);
});


test('revocation while a one-shot approval is pending prevents the approved operation from starting', async () => {
  const residentId = '00000000-0000-4000-8000-0000000000a2';
  let enabled = true;
  let approvalRequested;
  const requested = new Promise(resolve => { approvalRequested = resolve; });
  let resolveApproval;
  const approval = new Promise(resolve => { resolveApproval = resolve; });
  let writes = 0;
  const resident = { id: residentId, name: 'Approval Revocation', status: 'active' };
  const storage = {
    getResident: id => id === residentId ? resident : null,
    isResidentCapabilityEnabled: (id, capability) =>
      id === residentId && capability === 'house_workspace_write' && enabled,
    addAgencyActivity: () => {},
  };
  const executor = new ToolExecutor({
    storage,
    approvalManager: {
      request: () => { approvalRequested(); return approval; },
    },
    workspace: {
      write: async () => { writes += 1; return { success: true }; },
    },
  });
  const invocation = executor.executeResidentCapability(
    residentId,
    'house_workspace_write',
    { operation: 'create', path: 'revocation-test.txt', content: 'must not be written' },
    (await import('../src/security/authorization.js')).createResidentPrincipal(residentId),
  );
  await requested;
  enabled = false;
  resolveApproval({ approved: true });
  const result = await invocation;
  assert.equal(result.success, false);
  assert.match(result.error, /revoked/);
  assert.equal(result.not_executed, true);
  assert.equal(writes, 0, 'owner approval cannot override a capability revocation');
});

test('revocation does not interrupt an operation that already crossed the execution boundary', async () => {
  const residentId = '00000000-0000-4000-8000-0000000000a3';
  let enabled = true;
  let markEntered;
  const entered = new Promise(resolve => { markEntered = resolve; });
  let finishOperation;
  const operation = new Promise(resolve => { finishOperation = resolve; });
  const resident = { id: residentId, name: 'In-flight Revocation', status: 'active' };
  const storage = {
    getResident: id => id === residentId ? resident : null,
    isResidentCapabilityEnabled: (id, capability) =>
      id === residentId && capability === 'house_propose_tool' && enabled,
    addAgencyActivity: () => {},
  };
  const executor = new ToolExecutor({
    storage,
    toolRegistry: {
      createToolProposal: async () => {
        markEntered();
        return operation;
      },
    },
  });
  const invocation = executor.executeResidentCapability(
    residentId,
    'house_propose_tool',
    { name: 'test', description: 'A test capability proposal', rationale: 'Test the safe boundary' },
    (await import('../src/security/authorization.js')).createResidentPrincipal(residentId),
  );
  await entered;
  enabled = false;
  finishOperation({ id: 'proposal-finished' });
  const result = await invocation;
  assert.equal(result.success, true,
    'revocation takes effect for subsequent calls without cancelling an operation already in progress');
  assert.equal(result.data.id, 'proposal-finished');
});

test('owner can grant and revoke the Reading Room without a role appointment', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'house-reading-room-grant-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => { await storage.close(); await rm(directory, { recursive: true, force: true }); });

  const residentId = '00000000-0000-4000-8000-0000000000a1';
  storage.createResident({
    id: residentId, name: 'Independent Reader', system_prompt: 'Test', state: {},
  });
  const api = new HouseAPI(storage);
  const executor = new ToolExecutor({ storage });
  const initial = api.listResidentCapabilities(residentId);
  assert.equal(initial.success, true);
  assert.equal(
    initial.data.find(item => item.capability === 'house_library_reader').enabled,
    false,
  );
  assert.equal(
    executor.getSDKTools(residentId).some(tool => tool.name === 'house_library_reader'),
    false,
  );

  const granted = api.setResidentCapability(residentId, 'house_library_reader', { enabled: true });
  assert.equal(granted.success, true);
  assert.equal(granted.data.enabled, true);
  const readerTool = executor.getSDKTools(residentId)
    .find(tool => tool.name === 'house_library_reader');
  assert.ok(readerTool, 'the owner grant exposes the reader without a Librarian appointment');

  const revoked = api.setResidentCapability(residentId, 'house_library_reader', { enabled: false });
  assert.equal(revoked.success, true);
  assert.equal(revoked.data.enabled, false);
  const denied = parseSDKToolResult(await readerTool.execute('reader-revoked', { action: 'browse' }));
  assert.equal(denied.success, false);
  assert.match(denied.error, /disabled or unavailable|revoked/i);
  assert.equal(
    executor.getSDKTools(residentId).some(tool => tool.name === 'house_library_reader'),
    false,
    'new sessions no longer receive the reader after revocation',
  );
});

