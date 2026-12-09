import test from 'node:test';
import assert from 'node:assert/strict';
import { LettaRuntime } from '../src/runtime/index.js';

test('initial resident provisioning applies model settings and context limit before opening its conversation', async () => {
  const calls = [];
  const runtime = new LettaRuntime();
  runtime.isInitialized = true;
  runtime.runtimeId = 'house-runtime-test';
  runtime.storage = {
    updateResident(id, updates) {
      calls.push(['storage.updateResident', id, updates]);
      return { id, ...updates };
    },
  };
  runtime.client = {
    async createAgent(options) {
      calls.push(['createAgent', options]);
      return 'agent-dume';
    },
    agents: {
      async update(agentId, updates) {
        calls.push(['agents.update', agentId, updates]);
      },
    },
    conversations: {
      async list({ agentId }) {
        calls.push(['conversations.list', agentId]);
        return [{ id: 'conversation-dume' }];
      },
    },
  };

  const result = await runtime.createResident({
    id: 'resident-dume',
    name: 'Dum-E',
    system_prompt: 'You are Dum-E.',
    state: {
      configuration: {
        model: 'ollama/qwen3:0.6b',
        model_settings: { temperature: 0.2 },
        context_window_limit: 40960,
      },
    },
  });

  assert.equal(result.agentId, 'agent-dume');
  assert.equal(result.conversationId, 'conversation-dume');
  assert.deepEqual(calls[0], ['createAgent', {
    name: 'Dum-E',
    systemPrompt: 'You are Dum-E.',
    model: 'ollama/qwen3:0.6b',
  }]);
  assert.deepEqual(calls[1], ['agents.update', 'agent-dume', {
    modelSettings: { temperature: 0.2 },
    contextWindowLimit: 40960,
  }]);
  assert.equal(calls[2][0], 'conversations.list');
  assert.equal(calls.length, 3, 'runtime adapter must not persist House-owned resident records');
});

test('initial resident provisioning skips an empty model-configuration update', async () => {
  let updateCalls = 0;
  const runtime = new LettaRuntime();
  runtime.isInitialized = true;
  runtime.runtimeId = 'house-runtime-test';
  runtime.storage = { updateResident: (id, updates) => ({ id, ...updates }) };
  runtime.client = {
    async createAgent() { return 'agent-default'; },
    agents: { async update() { updateCalls += 1; } },
    conversations: { async list() { return [{ id: 'conversation-default' }]; } },
  };

  await runtime.createResident({
    id: 'resident-default',
    name: 'Default resident',
    state: { configuration: { model: 'ollama/qwen3:0.6b' } },
  });

  assert.equal(updateCalls, 0);
});


test('resuming an existing resident reapplies House-owned model configuration before restoring its conversation', async () => {
  const calls = [];
  const runtime = new LettaRuntime();
  runtime.isInitialized = true;
  runtime.runtimeId = 'house-runtime-resume';
  runtime.storage = {
    getResident(id) {
      assert.equal(id, 'resident-dume');
      return {
        id,
        state: {
          configuration: {
            model: 'ollama/qwen3:0.6b',
            model_settings: { temperature: 0.2 },
            context_window_limit: 40960,
          },
        },
      };
    },
  };
  runtime.client = {
    agents: {
      async update(agentId, updates) {
        calls.push(['agents.update', agentId, updates]);
      },
    },
    conversations: {
      async retrieve(conversationId) {
        calls.push(['conversations.retrieve', conversationId]);
        return { id: conversationId, agent_id: 'agent-dume' };
      },
    },
  };

  const resumed = await runtime.resumeResident(
    'resident-dume',
    'agent-dume',
    'conversation-dume',
  );

  assert.equal(resumed.conversationId, 'conversation-dume');
  assert.deepEqual(calls[0], ['agents.update', 'agent-dume', {
    model: 'ollama/qwen3:0.6b',
    modelSettings: { temperature: 0.2 },
    contextWindowLimit: 40960,
  }]);
  assert.deepEqual(calls[1], ['conversations.retrieve', 'conversation-dume']);
});
