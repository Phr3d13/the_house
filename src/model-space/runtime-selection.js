/**
 * Rank runtime backends using only capabilities that the enrolled worker
 * explicitly reports. CPU is always the last-resort preference; the server
 * separately filters this list against runtime packages it can actually serve.
 */
export function getModelSpaceRuntimeBackendPreferences(capabilities = {}) {
  const devices = Array.isArray(capabilities?.gpu?.devices) ? capabilities.gpu.devices : [];
  const computeBackends = new Set(
    Array.isArray(capabilities?.compute?.available_backends)
      ? capabilities.compute.available_backends.filter(value => typeof value === 'string')
      : [],
  );
  const supports = (vendor, backend) => devices.some(device =>
    device && device.vendor === vendor &&
    Array.isArray(device.backends) && device.backends.includes(backend));
  const preferences = [];
  const add = backend => {
    if (!preferences.includes(backend)) preferences.push(backend);
  };

  if (supports('nvidia', 'cuda') || computeBackends.has('cuda')) add('cuda');
  if (supports('amd', 'rocm') || computeBackends.has('rocm')) add('rocm');
  if (supports('apple', 'metal') || computeBackends.has('metal')) add('metal');
  if (devices.some(device =>
    device && ['nvidia', 'amd', 'intel'].includes(device.vendor) &&
    Array.isArray(device.backends) && device.backends.includes('vulkan')) ||
    computeBackends.has('vulkan')) add('vulkan');

  add('cpu');
  return Object.freeze(preferences);
}

/**
 * Select the highest-ranked backend that both the worker can use and House
 * has packaged for the worker's OS/architecture. When availableBackends is
 * omitted this preserves the capability-only selection API for diagnostics.
 */
export function selectModelSpaceRuntimeBackend(capabilities = {}, availableBackends = null) {
  const preferences = getModelSpaceRuntimeBackendPreferences(capabilities);
  const devices = Array.isArray(capabilities?.gpu?.devices) ? capabilities.gpu.devices : [];
  if (availableBackends === null || availableBackends === undefined) {
    const backend = preferences[0];
    const reasons = {
      cuda: 'NVIDIA hardware reports CUDA availability.',
      rocm: 'AMD hardware reports ROCm availability.',
      metal: 'Apple hardware reports Metal availability.',
      vulkan: 'A GPU reports Vulkan availability.',
      cpu: devices.length
        ? 'No compatible GPU backend was reported; selecting the CPU fallback.'
        : 'No supported GPU was reported; selecting the CPU fallback.',
    };
    return Object.freeze({ backend, reason: reasons[backend] });
  }

  const available = availableBackends instanceof Set
    ? availableBackends
    : new Set(Array.isArray(availableBackends) ? availableBackends : []);
  const backend = preferences.find(candidate => available.has(candidate)) || null;
  if (!backend) {
    return Object.freeze({
      backend: null,
      reason: 'No runtime package matches the worker hardware; no compatible CPU fallback is staged.',
    });
  }
  const preferred = preferences[0];
  const reason = backend === preferred
    ? 'Selected the highest-ranked compatible backend reported by the worker.'
    : 'Preferred ' + preferred.toUpperCase() + ' runtime is unavailable; falling back to ' +
      backend.toUpperCase() + '.';
  return Object.freeze({ backend, reason });
}
