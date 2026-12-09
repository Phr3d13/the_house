import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertRuntimeAdapter,
  REQUIRED_RUNTIME_ADAPTER_METHODS,
  RUNTIME_ADAPTER_CONTRACT_VERSION,
} from '../src/runtime/contract.js';

function makeAdapter() {
  return {
    contractVersion: RUNTIME_ADAPTER_CONTRACT_VERSION,
    isInitialized: false,
    runtimeId: null,
    initialize() { this.isInitialized = true; this.runtimeId = 'mock-runtime'; },
    createResident() {},
    resumeResident() {},
    generateResponse() {},
    deleteResident() {},
    stop() {},
  };
}

test('House runtime adapter contract validates required methods and initialized identity', () => {
  const adapter = makeAdapter();
  assert.equal(assertRuntimeAdapter(adapter), adapter);
  assert.throws(() => assertRuntimeAdapter(adapter, { initialized: true }), /isInitialized = true/);
  adapter.initialize();
  assert.equal(assertRuntimeAdapter(adapter, { initialized: true }), adapter);
  assert.deepEqual(REQUIRED_RUNTIME_ADAPTER_METHODS, [
    'initialize', 'deleteResident', 'stop',
  ]);
});

test('House runtime adapter contract rejects missing methods and unsupported versions', () => {
  assert.throws(
    () => assertRuntimeAdapter({ contractVersion: 1 }),
    /must implement initialize\(\)/,
  );
  assert.throws(
    () => assertRuntimeAdapter({ contractVersion: 99 }),
    /contractVersion must be 1/,
  );
});


test('House runtime contract accepts adapter-neutral lifecycle and turn methods without legacy entry points', () => {
  const adapter = {
    contractVersion: RUNTIME_ADAPTER_CONTRACT_VERSION,
    isInitialized: true,
    runtimeId: 'native-runtime',
    initialize() {},
    provisionResident() {},
    restoreResident() {},
    executeTurn() {},
    deleteResident() {},
    stop() {},
  };
  assert.equal(assertRuntimeAdapter(adapter, { initialized: true }), adapter);
  assert.equal(Object.hasOwn(adapter, 'createResident'), false);
  assert.equal(Object.hasOwn(adapter, 'resumeResident'), false);
  assert.equal(Object.hasOwn(adapter, 'generateResponse'), false);
});

test('House runtime contract requires either neutral or legacy lifecycle and turn methods', () => {
  const adapter = {
    contractVersion: RUNTIME_ADAPTER_CONTRACT_VERSION,
    initialize() {},
    deleteResident() {},
    stop() {},
  };
  assert.throws(() => assertRuntimeAdapter(adapter), /provisionResident.*createResident/);
  adapter.createResident = () => {};
  assert.throws(() => assertRuntimeAdapter(adapter), /restoreResident.*resumeResident/);
  adapter.resumeResident = () => {};
  assert.throws(() => assertRuntimeAdapter(adapter), /executeTurn.*generateResponse/);
});
