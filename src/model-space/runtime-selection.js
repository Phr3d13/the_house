/**
 * Select the best runtime backend reported by an enrolled worker.
 *
 * This chooses only among acceleration APIs that the worker actually reports
 * as available. CPU remains the universal fallback. Package availability is
 * checked separately by the server before it serves a runtime.
 */
export function selectModelSpaceRuntimeBackend(capabilities = {}) {
  const devices = Array.isArray(capabilities?.gpu?.devices) ? capabilities.gpu.devices : [];
  const computeBackends = new Set(
    Array.isArray(capabilities?.compute?.available_backends)
      ? capabilities.compute.available_backends.filter(value => typeof value === 'string')
      : [],
  );
  const supports = (vendor, backend) => devices.some(device =>
    device && device.vendor === vendor &&
    Array.isArray(device.backends) && device.backends.includes(backend));

  if (supports('nvidia', 'cuda') || computeBackends.has('cuda')) {
    return Object.freeze({ backend: 'cuda', reason: 'NVIDIA hardware reports CUDA availability.' });
  }
  if (supports('amd', 'rocm') || computeBackends.has('rocm')) {
    return Object.freeze({ backend: 'rocm', reason: 'AMD hardware reports ROCm availability.' });
  }
  if (supports('apple', 'metal') || computeBackends.has('metal')) {
    return Object.freeze({ backend: 'metal', reason: 'Apple hardware reports Metal availability.' });
  }
  if (devices.some(device =>
    device && ['nvidia', 'amd', 'intel'].includes(device.vendor) &&
    Array.isArray(device.backends) && device.backends.includes('vulkan')) ||
    computeBackends.has('vulkan')) {
    return Object.freeze({ backend: 'vulkan', reason: 'A GPU reports Vulkan availability.' });
  }
  return Object.freeze({
    backend: 'cpu',
    reason: devices.length
      ? 'No compatible GPU backend was reported; selecting the CPU fallback.'
      : 'No supported GPU was reported; selecting the CPU fallback.',
  });
}
