import test from 'node:test';
import assert from 'node:assert/strict';
import { ToolExecutor } from '../src/tool/executor.js';

test('House exposes only reviewed built-in capabilities to resident sessions', () => {
  const executor = new ToolExecutor();
  const tools = executor.getSDKTools('resident-alpha');

  assert.deepEqual(tools.map((tool) => tool.name), [
    'house_datetime',
    'house_system_info',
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

  assert.deepEqual(names, ['house_datetime', 'house_system_info']);
  assert.equal(executor.getTool('tool-example'), null);
});
