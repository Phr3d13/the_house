/**
 * Optional metadata for staged Model Space inference bundles.
 *
 * Legacy bundles without house-runtime-catalog.json remain usable. When the
 * catalog is present it is authoritative: malformed or incompatible metadata
 * prevents the bundle from being offered to a worker.
 */

const SUPPORTED_PLATFORMS = new Set(['linux', 'windows', 'darwin']);
const SUPPORTED_ARCHITECTURES = new Set(['amd64', 'arm64']);
const SUPPORTED_BACKENDS = new Set(['cpu', 'cuda', 'rocm', 'vulkan', 'metal']);

function versionParts(value) {
  if (typeof value !== 'string' || !/^\\d+(?:\\.\\d+){0,3}$/.test(value.trim())) return null;
  return value.trim().split('.').map(part => Number(part));
}

export function compareRuntimeDriverVersions(actual, minimum) {
  const left = versionParts(actual);
  const right = versionParts(minimum);
  if (!left || !right) return null;
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const a = left[index] || 0;
    const b = right[index] || 0;
    if (a !== b) return a > b ? 1 : -1;
  }
  return 0;
}

/**
 * Validate catalog metadata against a worker's reported hardware. Driver
 * requirements are keyed by backend and are checked against a matching GPU.
 */
export function validateRuntimeCatalog(catalog, {
  platform,
  architecture,
  backend,
  capabilities = {},
} = {}) {
  if (!catalog || typeof catalog !== 'object' || Array.isArray(catalog) ||
      catalog.schema_version !== 1) {
    return { compatible: false, reason: 'Runtime catalog metadata is missing or has an unsupported schema.' };
  }
  if (!SUPPORTED_PLATFORMS.has(catalog.platform) ||
      !SUPPORTED_ARCHITECTURES.has(catalog.architecture) ||
      !Array.isArray(catalog.backends) ||
      catalog.backends.length === 0 ||
      catalog.backends.some(value => !SUPPORTED_BACKENDS.has(value))) {
    return { compatible: false, reason: 'Runtime catalog metadata contains unsupported platform, architecture, or backend values.' };
  }
  if (catalog.platform !== platform || catalog.architecture !== architecture) {
    return { compatible: false, reason: 'Runtime catalog target does not match the worker platform and architecture.' };
  }
  if (!catalog.backends.includes(backend)) {
    return { compatible: false, reason: 'Runtime catalog does not declare the selected backend.' };
  }

  const requirements = catalog.minimum_driver_versions &&
    typeof catalog.minimum_driver_versions === 'object' &&
    !Array.isArray(catalog.minimum_driver_versions)
    ? catalog.minimum_driver_versions : {};
  const minimum = requirements[backend];
  if (minimum === undefined) return { compatible: true, reason: 'Runtime catalog target and backend match.' };
  if (typeof minimum !== 'string' || !versionParts(minimum)) {
    return { compatible: false, reason: 'Runtime catalog has an invalid minimum driver version.' };
  }
  const devices = Array.isArray(capabilities?.gpu?.devices) ? capabilities.gpu.devices : [];
  const matching = devices.filter(device =>
    device && Array.isArray(device.backends) && device.backends.includes(backend));
  if (matching.length === 0) {
    return { compatible: false, reason: 'No worker GPU reports the required backend driver.' };
  }
  const versions = matching.map(device => device.driver_version || device.driverVersion || '')
    .filter(value => typeof value === 'string');
  if (versions.length === 0 || versions.some(value => !versionParts(value))) {
    return { compatible: false, reason: 'The worker driver version is unknown; the minimum requirement cannot be verified.' };
  }
  if (!versions.some(value => compareRuntimeDriverVersions(value, minimum) >= 0)) {
    return { compatible: false, reason: 'The worker driver is older than the runtime minimum.' };
  }
  return { compatible: true, reason: 'Runtime catalog target, backend, and driver requirements match.' };
}
