import test from 'node:test';
import assert from 'node:assert/strict';
import { LettaRuntime } from '../src/runtime/index.js';
import { ToolExecutor } from '../src/tool/executor.js';
import { createResidentPrincipal } from '../src/security/authorization.js';

test('runtime denies Letta Code and arbitrary tools not supplied by the House adapter', async () => {
  const residentId = 'resident-tool-boundary';
  let datetimeEnabled = true;
  let systemInfoEnabled = true;
  const storage = {
    getResident: id => id === residentId ? { id, status: 'active' } : null,
    isResidentCapabilityEnabled: (id, capability) =>
      id === residentId && (
        (capability === 'house_datetime' && datetimeEnabled) ||
        (capability === 'house_system_info' && systemInfoEnabled)
      ),
    addAgencyActivity: () => {},
  };
  const toolExecutor = new ToolExecutor({
    storage,
    dreamingCoordinator: { async runManual() { return { status: 'completed' }; } },
  });
  let sessionOptions;
  const session = {
    async getDeviceStatus() {
      return { isProcessing: false, raw: { active_run_ids: [] } };
    },
    async send() {},
    async close() {},
    async *stream() {
      yield { type: 'assistant', content: 'Tool boundary test complete.' };
      yield { type: 'result', success: true };
    },
  };

  const unsupportedExecutor = new ToolExecutor({ storage });
  assert.ok(
    !unsupportedExecutor.getSDKTools(residentId).some(tool => tool.name === 'house_dream'),
    'runtimes without a dreaming coordinator must not advertise manual dreaming',
  );

  const agencyCycleTools = toolExecutor.getSDKTools(residentId, { agencyCycle: true });
  assert.ok(
    !agencyCycleTools.some(tool => tool.name === 'house_dream'),
    'automated planning cycles must not recursively initiate a separate dreaming pass',
  );

  const runtime = new LettaRuntime({ storage, toolExecutor });
  runtime.isInitialized = true;
  runtime.client = {
    resumeSession(conversationId, options) {
      assert.equal(conversationId, 'conversation-tool-boundary');
      sessionOptions = options;
      return session;
    },
  };
  runtime.activeSessions.set(residentId, {
    agentId: 'agent-tool-boundary',
    conversationId: 'conversation-tool-boundary',
  });

  const result = await runtime.generateResponse(
    residentId,
    'Check the runtime tool boundary.',
    'user',
    { requestId: 'house-turn-tool-boundary' },
  );
  assert.equal(result.content, 'Tool boundary test complete.');
  assert.ok(sessionOptions);
  assert.equal(typeof sessionOptions.canUseTool, 'function');
  assert.deepEqual(
    sessionOptions.tools.map(tool => tool.name),
    [
      'house_datetime', 'house_system_info', 'house_request_model_residency', 'house_request_model_handoff', 'house_return_to_assigned_model', 'house_system_resources',
      'house_model_inventory', 'house_process_snapshot',
      'house_workspace_list', 'house_workspace_read', 'house_workspace_read_image', 'house_workspace_search',
      'house_list_capabilities', 'house_list_goals',
      'house_create_goal', 'house_list_tasks', 'house_create_task',
      'house_update_task', 'house_list_checkpoints',
      'house_create_checkpoint', 'house_update_checkpoint', 'house_manage_intention',
      'house_web_search', 'house_web_read',
      'house_list_memories', 'house_search_memories', 'house_search_experiences',
      'house_list_autonomy_sessions', 'house_read_autonomy_session', 'house_list_dreaming_sessions', 'house_read_dreaming_session',
      'house_dream', 'house_save_memory',
      'house_save_scratch', 'house_list_scratch', 'house_search_scratch', 'house_update_scratch', 'house_delete_scratch',
      'house_create_document', 'house_list_documents', 'house_read_document', 'house_search_documents',
      'house_update_document', 'house_delete_document', 'house_item_history', 'house_publish_to_house_space', 'house_propose_color_palette', 'house_propose_tool',
    ],
  );
  assert.ok(sessionOptions.tools.every(tool => typeof tool.execute === 'function'));

  const houseAllowed = await sessionOptions.canUseTool('house_datetime');
  assert.deepEqual(houseAllowed, { behavior: 'allow' });

  // A prior approval must not survive owner revocation: the SDK tool closure
  // performs its own execution-time permission check.
  datetimeEnabled = false;
  const dateTool = sessionOptions.tools.find(tool => tool.name === 'house_datetime');
  const revokedResult = await dateTool.execute('revoked-after-approval', {});
  const revokedPayload = JSON.parse(revokedResult.content[0].text);
  assert.equal(revokedPayload.success, false);
  assert.match(revokedPayload.error, /disabled or unavailable.*house_datetime/);

  const workspaceDenied = await sessionOptions.canUseTool('house_workspace_read');
  assert.equal(workspaceDenied.behavior, 'deny');
  assert.match(workspaceDenied.message, /owner has not enabled resident capability/);

  const systemInfoAllowed = await sessionOptions.canUseTool('house_system_info');
  assert.deepEqual(systemInfoAllowed, { behavior: 'allow' });
  systemInfoEnabled = false;
  const systemInfoTool = sessionOptions.tools.find(tool => tool.name === 'house_system_info');
  const revokedSystemInfo = await systemInfoTool.execute('system-info-revoked', {});
  const revokedSystemInfoPayload = JSON.parse(revokedSystemInfo.content[0].text);
  assert.equal(revokedSystemInfoPayload.success, false);
  assert.match(revokedSystemInfoPayload.error, /disabled or unavailable.*house_system_info/);

  for (const name of [
    'Bash', 'Read', 'Write', 'Edit', 'Agent', 'TaskCreate',
    'TaskGet', 'TaskList', 'TaskUpdate', 'Memory', 'Skill',
    'Monitor', 'Wake', 'Workflow', 'CodeMode', 'Handoff',
    'WatchPR', 'SetWorkingDirectory', 'EnterWorktree',
    'ExitWorktree', 'arbitrary_unregistered_tool',
  ]) {
    const decision = await sessionOptions.canUseTool(name);
    assert.equal(decision.behavior, 'deny', name);
    assert.match(decision.message, /not registered.*House resident capability/i, name);
  }
});

test('runtime denies a House tool when its owner-controlled capability is disabled', async () => {
  const residentId = 'resident-tool-revoked';
  const storage = {
    getResident: id => id === residentId ? { id, status: 'active' } : null,
    isResidentCapabilityEnabled: () => false,
    addAgencyActivity: () => {},
  };
  const toolExecutor = new ToolExecutor({ storage });
  let sessionOptions;
  const session = {
    async getDeviceStatus() {
      return { isProcessing: false, raw: { active_run_ids: [] } };
    },
    async send() {},
    async close() {},
    async *stream() {
      yield { type: 'assistant', content: 'Permission test complete.' };
      yield { type: 'result', success: true };
    },
  };
  const runtime = new LettaRuntime({ storage, toolExecutor });
  runtime.isInitialized = true;
  runtime.client = {
    resumeSession(_conversationId, options) {
      sessionOptions = options;
      return session;
    },
  };
  runtime.activeSessions.set(residentId, {
    agentId: 'agent-tool-revoked',
    conversationId: 'conversation-tool-revoked',
  });

  await runtime.generateResponse(residentId, 'Check revoked capability.', 'user', {
    requestId: 'house-turn-tool-revoked',
  });
  const decision = await sessionOptions.canUseTool('house_datetime');
  assert.equal(decision.behavior, 'deny');
  assert.match(decision.message, /owner has not enabled resident capability/);
});


test('resident model residency requests clearly report a warm lease without switching models', async () => {
  const residentId = 'resident-residency-semantics';
  const storage = {
    getResident: id => id === residentId
      ? { id, name: 'Jarvis', status: 'active', state: { configuration: { model: 'ollama/qwen3-coder-next:latest' } } }
      : null,
    isResidentCapabilityEnabled: (id, capability) => id === residentId && capability === 'house_request_model_residency',
    addAgencyActivity: () => {},
  };
  const residencyBroker = {
    async requestResidencyLease(request) {
      assert.equal(request.modelKey, 'ollama/qwen3-coder-next:latest');
      return {
        granted: true,
        renewed: false,
        retention: 'provider_confirmed',
        lease: { id: 'lease-1', model: request.modelKey, remaining_ms: 30000 },
      };
    },
  };
  const executor = new ToolExecutor({ storage, residencyBroker });
  const residencyTool = executor.getSDKTools(residentId).find(tool => tool.name === 'house_request_model_residency');
  assert.match(residencyTool.description, /does not select, load, or switch/);
  assert.match(residencyTool.description, /Do not use this for image inspection or vision/);
  const result = await executor.executeResidentCapability(
    residentId,
    'house_request_model_residency',
    { reason: 'A brief intentional handoff', expected_return_ms: 20000 },
    createResidentPrincipal(residentId),
  );
  assert.equal(result.success, true);
  assert.equal(result.data.operation, 'warm_lease');
  assert.equal(result.data.leased_model, 'ollama/qwen3-coder-next:latest');
  assert.equal(result.data.assigned_model, 'ollama/qwen3-coder-next:latest');
  assert.equal(result.data.model_switch_performed, false);
  assert.equal(result.data.model_load_requested, false);
  assert.match(result.data.meaning, /No model was selected, loaded, or switched/);
});
