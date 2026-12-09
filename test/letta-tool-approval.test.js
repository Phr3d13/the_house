import test from 'node:test';
import assert from 'node:assert/strict';
import { createLettaToolApprovalCallback } from '../src/runtime/letta-tool-approval.js';

test('Letta approval protocol maps an affirmative House authorization to allow', async () => {
  const calls = [];
  const callback = createLettaToolApprovalCallback(async (name) => {
    calls.push(name);
    return { allowed: true };
  });
  assert.deepEqual(await callback('house_datetime'), { behavior: 'allow' });
  assert.deepEqual(calls, ['house_datetime']);
});

test('Letta approval protocol maps House denials and preserves safe denial messages', async () => {
  const callback = createLettaToolApprovalCallback(async () => ({
    allowed: false,
    message: 'Owner authorization is required.',
  }));
  assert.deepEqual(await callback('unapproved_tool'), {
    behavior: 'deny',
    message: 'Owner authorization is required.',
  });
});

test('Letta approval protocol fails closed for malformed House decisions', async () => {
  const callback = createLettaToolApprovalCallback(async () => ({ allowed: 'yes' }));
  assert.deepEqual(await callback('unknown'), {
    behavior: 'deny',
    message: 'The House did not authorize this resident capability.',
  });
});

test('Letta approval protocol requires a House authorization callback', () => {
  assert.throws(
    () => createLettaToolApprovalCallback(null),
    /House tool authorization callback is required/,
  );
});
