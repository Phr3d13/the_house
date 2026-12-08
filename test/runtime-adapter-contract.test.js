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
    'initialize', 'createResident', 'resumeResident', 'generateResponse', 'deleteResident', 'stop',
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
