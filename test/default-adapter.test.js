import test from 'node:test';
import assert from 'node:assert/strict';
import { createDefaultRuntimeAdapter } from '../src/runtime/default-adapter.js';

test('defaults to the House-native runtime when no profile is configured', async (t) => {
  const previous = process.env.HOUSE_RUNTIME;
  delete process.env.HOUSE_RUNTIME;
  t.after(() => {
    if (previous === undefined) delete process.env.HOUSE_RUNTIME;
    else process.env.HOUSE_RUNTIME = previous;
  });

  const runtime = await createDefaultRuntimeAdapter();
  t.after(() => runtime.stop());

  assert.equal(runtime.constructor.name, 'HouseTextResidentRuntime');
});
