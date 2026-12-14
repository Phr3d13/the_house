import test from 'node:test';
import assert from 'node:assert/strict';
import { hasExplicitProviderOutcomeUncertainty, isLegacyProviderOutcomeUncertain } from '../src/inference/provider-outcome-classification.js';

test('explicit provider uncertainty evidence is distinguishable from a live request', () => {
  assert.equal(hasExplicitProviderOutcomeUncertainty({
    status: 'running', dispatch_state: 'unknown', error: null,
  }), false);
  assert.equal(hasExplicitProviderOutcomeUncertainty({
    status: 'running', dispatch_state: 'unknown',
    error: 'Inference was interrupted, but backend cancellation could not be confirmed',
  }), true);
});

test('legacy provider uncertainty does not mistake completed migration-default turns for active dispatches', () => {
  assert.equal(isLegacyProviderOutcomeUncertain({
    status: 'completed', dispatch_state: 'unknown', error: null,
  }), false);
  assert.equal(isLegacyProviderOutcomeUncertain({
    status: 'failed', dispatch_state: 'unknown', error: 'A non-provider House failure',
  }), false);
  assert.equal(isLegacyProviderOutcomeUncertain({
    status: 'interrupted', dispatch_state: 'unknown', error: 'Server restarted',
  }), true);
  assert.equal(isLegacyProviderOutcomeUncertain({
    status: 'running', dispatch_state: 'unknown', error: null,
  }), true);
  assert.equal(isLegacyProviderOutcomeUncertain({
    status: 'failed', dispatch_state: 'unknown',
    error: 'Inference was interrupted, but backend cancellation could not be confirmed',
  }), true);
  assert.equal(isLegacyProviderOutcomeUncertain({
    status: 'cancelled', dispatch_state: 'in_flight', error: null,
  }), true);
});
