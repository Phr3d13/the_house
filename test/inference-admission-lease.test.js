import test from 'node:test';
import assert from 'node:assert/strict';
import { HouseInferenceAdmissionLease } from '../src/inference/admission-lease.js';

test('admission lease transfers a permit once and releases idempotently', () => {
  let releases = 0;
  const lease = new HouseInferenceAdmissionLease(() => releases++);
  const release = lease.claim();
  assert.equal(lease.getSnapshot().claimed, true);
  release();
  assert.equal(lease.release(), false);
  assert.equal(releases, 1);
  assert.throws(() => lease.claim(), /already been claimed/);
});

test('admission lease rejects forged objects and release before claim is safe', () => {
  assert.throws(() => {
    const fake = Object.create(HouseInferenceAdmissionLease.prototype);
    fake.claim();
  }, /Invalid House inference admission lease/);
  let releases = 0;
  const lease = new HouseInferenceAdmissionLease(() => releases++);
  assert.equal(lease.release(), true);
  assert.equal(releases, 1);
  assert.throws(() => lease.claim(), /already been released/);
});
