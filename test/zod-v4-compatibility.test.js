import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ToolSchema,
  validateTool,
  validateToolProposal,
} from '../src/tool/schemas.js';
import {
  ActionPayloadSchemas,
  validateSchedule,
} from '../src/action/schemas.js';

test('Zod 4 tool schemas parse records with explicit string keys', () => {
  const tool = ToolSchema.parse({
    id: 'tool-1234',
    name: 'Example tool',
    description: 'A valid example tool description.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string' },
      },
      required: ['query'],
    },
  });

  assert.deepEqual(tool.parameters.properties, { query: { type: 'string' } });
  assert.deepEqual(tool.allowedResidentIds, []);
  assert.equal(tool.enabled, true);
});

test('Zod 4 validation errors use issues and retain House error messages', () => {
  assert.throws(
    () => validateTool({ id: 'tool-invalid', name: '', description: 'short' }),
    /Tool validation failed:/,
  );

  assert.throws(
    () => validateToolProposal({
      id: 'proposal-1234',
      name: 'Bounded proposal',
      description: 'A proposal description long enough to pass.',
      rationale: 'A rationale.',
      parameters: {
        type: 'object',
        properties: {},
        required: Array.from({ length: 101 }, (_, index) => `field_${index}`),
      },
      proposedByResidentId: 'resident-a',
      status: 'pending',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
    /Tool proposal validation failed:/,
  );
});

test('Zod 4 action schemas preserve custom schedule validation and record payloads', () => {
  assert.deepEqual(
    ActionPayloadSchemas['call-tool'].parse({
      toolId: 'builtin-datetime',
      arguments: { timezone: 'UTC' },
    }),
    {
      toolId: 'builtin-datetime',
      arguments: { timezone: 'UTC' },
    },
  );

  assert.throws(
    () => validateSchedule({
      id: 'schedule-1234',
      residentId: 'resident-a',
      name: 'Invalid recurring schedule',
      triggerType: 'recurring',
      trigger: 'not a cron expression',
      action: { type: 'call-tool', payload: { toolId: 'builtin-datetime' } },
    }),
    /valid five-field UTC cron expression/,
  );
});
