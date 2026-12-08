import test from 'node:test';
import assert from 'node:assert/strict';
import { ToolExecutor } from '../src/tool/executor.js';

test('House exposes only reviewed built-in capabilities to resident sessions', () => {
  const executor = new ToolExecutor();
  const tools = executor.getSDKTools('resident-alpha');

  assert.deepEqual(tools.map((tool) => tool.name), [
    'house_datetime', 'house_system_info', 'house_list_goals',
    'house_create_goal', 'house_list_tasks', 'house_create_task', 'house_update_task',
    'house_list_checkpoints', 'house_create_checkpoint', 'house_update_checkpoint',
  ]);
  assert.ok(tools.every((tool) => typeof tool.execute === 'function'));
  assert.ok(tools.every((tool) => tool.parameters.type === 'object'));
});

test('resident SDK tool calls execute through the House executor', async () => {
  const executor = new ToolExecutor();
  const [dateTool, infoTool] = executor.getSDKTools('resident-alpha');

  const dateResult = JSON.parse(await dateTool.execute(
    'call-date', {}, undefined, undefined,
    { agentId: 'runtime-agent-a', conversationId: 'conversation-a' },
  ));
  assert.equal(dateResult.success, true);
  assert.match(dateResult.data, /^\\d{4}-\\d{2}-\\d{2}T/);

  const infoResult = JSON.parse(await infoTool.execute(
    'call-info', {}, undefined, undefined,
    { agentId: 'runtime-agent-a', conversationId: 'conversation-a' },
  ));
  assert.equal(infoResult.success, true);
  assert.equal(infoResult.data.platform, process.platform);
  assert.equal(executor.getStats().executedTools.length, 2);
});

test('registered metadata-only tools are not exposed as executable SDK tools', () => {
  const registry = {
    getTool: () => ({ id: 'tool-example', enabled: true }),
    getAllTools: () => [{ id: 'tool-example', name: 'example', enabled: true }],
    canResidentUseTool: () => true,
  };
  const executor = new ToolExecutor({ toolRegistry: registry });
  const names = executor.getSDKTools('resident-alpha').map((tool) => tool.name);

  assert.ok(names.includes('house_create_goal'));
  assert.ok(names.includes('house_create_task'));
  assert.equal(names.length, 10);
  assert.equal(executor.getTool('tool-example'), null);
});
