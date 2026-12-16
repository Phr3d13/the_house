import test from 'node:test';
import assert from 'node:assert/strict';
import { compareRuntimeDriverVersions, validateRuntimeCatalog } from '../src/model-space/runtime-catalog.js';

const catalog = {
  schema_version: 1,
  platform: 'linux',
  architecture: 'amd64',
  backends: ['cuda', 'cpu'],
  minimum_driver_versions: { cuda: '550.54.14' },
};

const capabilities = {
  gpu: { devices: [{
    vendor: 'nvidia',
    backends: ['cuda'],
    driver_version: '555.42.02',
  }] },
};

test('runtime catalog compares numeric driver versions, not lexical strings', () => {
  assert.equal(compareRuntimeDriverVersions('550.9', '550.10'), -1);
  assert.equal(compareRuntimeDriverVersions('550.54.14', '550.54.14'), 0);
  assert.equal(compareRuntimeDriverVersions('555.1', '550.99'), 1);
  assert.equal(compareRuntimeDriverVersions('unknown', '550.54'), null);
});

test('runtime catalog accepts a matching target, backend, and driver', () => {
  assert.equal(validateRuntimeCatalog(catalog, {
    platform: 'linux', architecture: 'amd64', backend: 'cuda', capabilities,
  }).compatible, true);
});

test('runtime catalog rejects target and backend mismatches', () => {
  assert.equal(validateRuntimeCatalog(catalog, {
    platform: 'windows', architecture: 'amd64', backend: 'cuda', capabilities,
  }).compatible, false);
  assert.equal(validateRuntimeCatalog(catalog, {
    platform: 'linux', architecture: 'amd64', backend: 'rocm', capabilities,
  }).compatible, false);
});

test('runtime catalog falls back safely when a required driver is missing or too old', () => {
  const oldDriver = { gpu: { devices: [{ backends: ['cuda'], driver_version: '535.1' }] } };
  const unknownDriver = { gpu: { devices: [{ backends: ['cuda'] }] } };
  assert.equal(validateRuntimeCatalog(catalog, {
    platform: 'linux', architecture: 'amd64', backend: 'cuda', capabilities: oldDriver,
  }).compatible, false);
  assert.equal(validateRuntimeCatalog(catalog, {
    platform: 'linux', architecture: 'amd64', backend: 'cuda', capabilities: unknownDriver,
  }).compatible, false);
});

test('runtime catalog rejects malformed metadata rather than trusting it', () => {
  assert.equal(validateRuntimeCatalog({ ...catalog, schema_version: 9 }, {
    platform: 'linux', architecture: 'amd64', backend: 'cuda', capabilities,
  }).compatible, false);
  assert.equal(validateRuntimeCatalog({
    ...catalog, minimum_driver_versions: { cuda: 'latest' },
  }, {
    platform: 'linux', architecture: 'amd64', backend: 'cuda', capabilities,
  }).compatible, false);
});
