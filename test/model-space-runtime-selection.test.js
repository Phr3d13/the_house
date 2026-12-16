import test from 'node:test';
import assert from 'node:assert/strict';
import { selectModelSpaceRuntimeBackend } from '../src/model-space/runtime-selection.js';

test('Model Space prefers reported NVIDIA CUDA support', () => {
  assert.deepEqual(selectModelSpaceRuntimeBackend({
    gpu: { devices: [
      { vendor: 'nvidia', backends: ['cuda', 'vulkan'] },
    ] },
    compute: { available_backends: ['cpu', 'cuda', 'vulkan'] },
  }), {
    backend: 'cuda',
    reason: 'NVIDIA hardware reports CUDA availability.',
  });
});

test('Model Space selects ROCm for AMD hardware when available', () => {
  assert.equal(selectModelSpaceRuntimeBackend({
    gpu: { devices: [{ vendor: 'amd', backends: ['rocm', 'vulkan'] }] },
    compute: { available_backends: ['cpu', 'rocm', 'vulkan'] },
  }).backend, 'rocm');
});

test('Model Space selects Metal for Apple hardware when available', () => {
  assert.equal(selectModelSpaceRuntimeBackend({
    gpu: { devices: [{ vendor: 'apple', backends: ['metal'] }] },
    compute: { available_backends: ['cpu', 'metal'] },
  }).backend, 'metal');
});

test('Model Space selects Vulkan for supported Intel and fallback GPUs', () => {
  assert.equal(selectModelSpaceRuntimeBackend({
    gpu: { devices: [{ vendor: 'intel', backends: ['vulkan'] }] },
  }).backend, 'vulkan');
  assert.equal(selectModelSpaceRuntimeBackend({
    gpu: { devices: [{ vendor: 'amd', backends: ['vulkan'] }] },
  }).backend, 'vulkan');
});

test('Model Space selects CPU if acceleration is not actually available', () => {
  assert.equal(selectModelSpaceRuntimeBackend({
    gpu: { status: 'available', devices: [{ vendor: 'nvidia', backends: [] }] },
    compute: { available_backends: ['cpu'] },
  }).backend, 'cpu');
  assert.equal(selectModelSpaceRuntimeBackend({}).backend, 'cpu');
});

test('Legacy NVIDIA telemetry cannot by itself claim CUDA availability', () => {
  assert.equal(selectModelSpaceRuntimeBackend({
    gpu: { status: 'available', source: 'nvidia-smi', devices: [{ name: 'NVIDIA GPU' }] },
  }).backend, 'cpu');
});
