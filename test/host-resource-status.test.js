import test from 'node:test';
import assert from 'node:assert/strict';
import { describeHostResourceStatus } from '../src/ui/host-resource-status.js';

const GIB = 1024 ** 3;

function payload(mode, overrides = {}) {
  return {
    success: true,
    data: {
      captured_at: '2026-12-13T18:00:00.000Z',
      checks: {
        memory: { capacity: { total_bytes: 16 * GIB, available_bytes: 4 * GIB } },
        storage: { filesystem: { total_bytes: 500 * GIB, available_bytes: 120 * GIB } },
      },
    },
    resource_governor: {
      mode,
      reasons: [],
      resources: {
        memory: { total_bytes: 16 * GIB, available_bytes: 4 * GIB },
        storage: { total_bytes: 500 * GIB, available_bytes: 120 * GIB },
      },
    },
    ...overrides,
  };
}

test('resource status names each admission mode without overstating host health', () => {
  const cases = [
    ['normal', 'Resource policy: Normal', 'Optional background work is allowed.'],
    ['constrained', 'Resource policy: Limited', 'Optional background work is deferred'],
    ['critical', 'Resource policy: Paused', 'All new background work is paused'],
    ['unknown', 'Resource policy: Unknown', 'Host capacity data is missing'],
  ];

  for (const [mode, label, summary] of cases) {
    const view = describeHostResourceStatus(payload(mode));
    assert.equal(view.mode, mode);
    assert.equal(view.label, label);
    assert.ok(view.summary.includes(summary));
  }
});

test('resource status reports available RAM and House storage from governor or health evidence', () => {
  const view = describeHostResourceStatus(payload('constrained'));
  assert.equal(view.memory, '4.0 GiB free / 16.0 GiB total');
  assert.equal(view.storage, '120.0 GiB free / 500.0 GiB total');
  assert.match(view.updated, /^Last check:/);

  const fallback = payload('normal');
  fallback.resource_governor.resources.memory = { status: 'unknown' };
  assert.equal(describeHostResourceStatus(fallback).memory, '4.0 GiB free / 16.0 GiB total');
});

test('missing or malformed health evidence stays unknown and never displays false capacity', () => {
  const missing = describeHostResourceStatus(null);
  assert.equal(missing.mode, 'unknown');
  assert.equal(missing.label, 'Resource policy: Unknown');
  assert.equal(missing.memory, 'Unavailable');
  assert.equal(missing.storage, 'Unavailable');

  const malformed = payload('normal');
  malformed.data.checks.memory.capacity.available_bytes = null;
  malformed.resource_governor.resources.memory.available_bytes = Number.NaN;
  const view = describeHostResourceStatus(malformed);
  assert.equal(view.mode, 'unknown');
  assert.equal(view.memory, 'Unavailable');
});
