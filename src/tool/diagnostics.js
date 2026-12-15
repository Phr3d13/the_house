/**
 * Narrow, read-only host diagnostics for resident capabilities.
 * No resident-supplied commands, paths, endpoints, or filters are accepted.
 */
import os from 'node:os';
import path from 'node:path';
import { statfs, readFile } from 'node:fs/promises';
import { execFile as execFileCallback } from 'node:child_process';
import { promisify } from 'node:util';
import { createModelStoreTriager } from '../inference/model-store-triage.js';

const execFile = promisify(execFileCallback);
const COMMAND_TIMEOUT_MS = 1800;
const COMMAND_MAX_BUFFER = 128 * 1024;
const FETCH_TIMEOUT_MS = 2500;

async function fixedCommand(command, args) {
  try {
    const { stdout } = await execFile(command, args, {
      timeout: COMMAND_TIMEOUT_MS,
      maxBuffer: COMMAND_MAX_BUFFER,
      windowsHide: true,
      encoding: 'utf8',
    });
    return { available: true, stdout: String(stdout || '').slice(0, COMMAND_MAX_BUFFER) };
  } catch (error) {
    return { available: false, reason: error.code === 'ENOENT' ? 'utility_unavailable' :
      error.killed ? 'command_timeout' : 'command_failed' };
  }
}

function localOllamaBase(value) {
  let url;
  try { url = new URL(value || 'http://127.0.0.1:11434'); }
  catch { return null; }
  if (!['http:', 'https:'].includes(url.protocol) ||
      !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
      url.username || url.password) return null;
  return url.origin;
}

async function ollamaPost(base, endpoint, body) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(new URL(endpoint, base), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!response.ok) return { available: false, reason: `http_${response.status}` };
    return { available: true, data: await response.json() };
  } catch (error) {
    return { available: false, reason: error.name === 'AbortError' ? 'request_timeout' : 'service_unreachable' };
  } finally {
    clearTimeout(timer);
  }
}

function modelCapabilityProfile(showResult) {
  if (!showResult.available) {
    return { available: false, source: 'ollama_api_show', reason: showResult.reason };
  }
  const data = showResult.data || {};
  const declared = Array.isArray(data.capabilities)
    ? [...new Set(data.capabilities.filter(value => typeof value === 'string'))]
    : [];
  const modelInfo = data.model_info && typeof data.model_info === 'object' ? data.model_info : {};
  const findNumeric = (suffix) => {
    const entry = Object.entries(modelInfo).find(([key, value]) =>
      key.endsWith(suffix) && Number.isFinite(Number(value)));
    return entry ? Number(entry[1]) : null;
  };
  const architecture = Object.entries(modelInfo).find(([key, value]) =>
    key.endsWith('.architecture') && typeof value === 'string')?.[1] || null;
  return {
    available: true,
    source: 'ollama_api_show',
    confidence: 'provider_declared',
    declared_capabilities: declared,
    native: {
      text_generation: declared.includes('completion'),
      tool_calling: declared.includes('tools'),
      vision: declared.includes('vision'),
      thinking: declared.includes('thinking'),
      embeddings: declared.includes('embedding'),
    },
    context_length_tokens: findNumeric('.context_length'),
    parameter_count: findNumeric('.parameter_count'),
    architecture,
    family: typeof data.details?.family === 'string' ? data.details.family : null,
  };
}

async function mapWithConcurrency(items, concurrency, mapper) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await mapper(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

async function ollamaGet(base, endpoint, timeoutMs = FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(new URL(endpoint, base), { signal: controller.signal });
    if (!response.ok) return { available: false, reason: `http_${response.status}` };
    return { available: true, data: await response.json() };
  } catch (error) {
    return { available: false, reason: error.name === 'AbortError' ? 'request_timeout' : 'service_unreachable' };
  } finally {
    clearTimeout(timer);
  }
}

async function availableMemoryBytes() {
  if (process.platform === 'linux') {
    try {
      const meminfo = await readFile('/proc/meminfo', 'utf8');
      const match = meminfo.match(/^MemAvailable:\s+(\d+)\s+kB$/m);
      if (match) return Number(match[1]) * 1024;
    } catch {
      // Fall back to Node's portable free-memory metric.
    }
  }
  return os.freemem();
}

async function diskSnapshot(directory) {
  try {
    const info = await statfs(directory);
    const blockSize = Number(info.bsize);
    return {
      available: true,
      total_bytes: Number(info.blocks) * blockSize,
      available_bytes: Number(info.bavail) * blockSize,
      used_bytes: (Number(info.blocks) - Number(info.bfree)) * blockSize,
    };
  } catch {
    return { available: false, reason: 'directory_unavailable' };
  }
}

async function gpuSnapshot() {
  const result = await fixedCommand('nvidia-smi', [
    '--query-gpu=name,memory.total,memory.used,memory.free,utilization.gpu,temperature.gpu',
    '--format=csv,noheader,nounits',
  ]);
  if (!result.available) return { available: false, reason: result.reason };
  const devices = result.stdout.trim().split('\n').filter(Boolean).map((line) => {
    const [name, total, used, free, utilization, temperature] = line.split(',').map(value => value.trim());
    return {
      name: name || 'NVIDIA GPU',
      memory_total_mib: Number(total),
      memory_used_mib: Number(used),
      memory_free_mib: Number(free),
      utilization_percent: Number(utilization),
      temperature_celsius: Number(temperature),
    };
  }).filter(device => Number.isFinite(device.memory_total_mib));
  return { available: devices.length > 0, devices, ...(devices.length ? {} : { reason: 'no_supported_device' }) };
}

export function createDiagnosticTools(options = {}) {
  const dataDirectory = path.resolve(options.dataDir || './data');
  const resolveOllamaBase = () => localOllamaBase(
    typeof options.getOllamaBaseUrl === 'function'
      ? options.getOllamaBaseUrl()
      : options.ollamaBaseUrl || process.env.OLLAMA_HOST,
  );
  const triageModelStore = createModelStoreTriager({
    storeDirectory: options.modelStoreTriageDirectory || process.env.HOUSE_MODEL_STORE_TRIAGE_DIRECTORY || null,
    pullHistoryPath: options.modelPullHistoryPath || null,
    logDirectory: options.houseLogDirectory || null,
  });

  return {
    async systemResources() {
      const [disk, gpu, availableMemory] = await Promise.all([diskSnapshot(dataDirectory), gpuSnapshot(), availableMemoryBytes()]);
      const cpus = os.cpus();
      return {
        captured_at: new Date().toISOString(),
        platform: process.platform,
        cpu: {
          logical_cores: cpus.length,
          model: cpus[0]?.model || null,
          load_average: os.loadavg(),
        },
        memory: {
          total_bytes: os.totalmem(),
          available_bytes: availableMemory,
          used_bytes: Math.max(0, os.totalmem() - availableMemory),
        },
        disk: { house_data_directory: disk },
        gpu,
        model_residency: typeof options.getResidencyStatus === 'function'
          ? options.getResidencyStatus()
          : { available: false, reason: 'residency_manager_unavailable' },
      };
    },

    async modelStoreTriage() {
      return triageModelStore();
    },

    async modelInventory() {
      const ollamaBase = resolveOllamaBase();
      if (!ollamaBase) return { available: false, reason: 'ollama_endpoint_not_allowed' };
      const [tags, running] = await Promise.all([
        ollamaGet(ollamaBase, '/api/tags'),
        ollamaGet(ollamaBase, '/api/ps'),
      ]);
      if (!tags.available) return { available: false, reason: tags.reason, loaded_models: [], installed_models: [] };
      const loaded = new Map((running.available ? running.data.models || [] : [])
        .map(model => [model.name, model]));
      const models = (tags.data.models || []).slice(0, 200);
      const installed = await mapWithConcurrency(models, 4, async model => {
        const active = loaded.get(model.name);
        // /api/show reads metadata only; it does not load the model into memory.
        const show = await ollamaPost(ollamaBase, '/api/show', { model: model.name, verbose: false });
        return {
          name: model.name,
          size_bytes: Number.isFinite(model.size) ? model.size : null,
          modified_at: model.modified_at || null,
          family: model.details?.family || null,
          parameter_size: model.details?.parameter_size || null,
          quantization: model.details?.quantization_level || null,
          loaded: Boolean(active),
          capability_profile: modelCapabilityProfile(show),
          ...(active ? {
            loaded_size_bytes: Number.isFinite(active.size) ? active.size : null,
            vram_bytes: Number.isFinite(active.size_vram) ? active.size_vram : null,
            expires_at: active.expires_at || null,
          } : {}),
        };
      });
      return {
        available: true,
        captured_at: new Date().toISOString(),
        ollama: ollamaBase,
        installed_models: installed,
        loaded_models_available: running.available,
        loaded_models_reason: running.available ? null : running.reason,
      };
    },

    async providerStatus() {
      const ollamaBase = resolveOllamaBase();
      if (!ollamaBase) return { available: false, reason: 'ollama_endpoint_not_allowed' };
      // A cheap read-only health probe: do not issue /api/show calls or load models.
      const [tags, running] = await Promise.all([
        ollamaGet(ollamaBase, '/api/tags', 1200),
        ollamaGet(ollamaBase, '/api/ps', 1200),
      ]);
      if (!tags.available) {
        return {
          available: false,
          reason: tags.reason,
          provider: 'ollama',
          endpoint: ollamaBase,
        };
      }
      const installed = (Array.isArray(tags.data?.models) ? tags.data.models : [])
        .slice(0, 200)
        .map(model => ({
          name: typeof model.name === 'string' ? model.name : null,
          size_bytes: Number.isFinite(model.size) ? model.size : null,
          modified_at: model.modified_at || null,
        }));
      const loaded = running.available && Array.isArray(running.data?.models)
        ? running.data.models.slice(0, 200).map(model => ({
            name: typeof model.name === 'string' ? model.name : null,
            size_bytes: Number.isFinite(model.size) ? model.size : null,
            vram_bytes: Number.isFinite(model.size_vram) ? model.size_vram : null,
          }))
        : [];
      return {
        available: true,
        provider: 'ollama',
        endpoint: ollamaBase,
        captured_at: new Date().toISOString(),
        installed_model_count: installed.length,
        installed_models: installed,
        loaded_models_available: running.available,
        loaded_models_reason: running.available ? null : running.reason,
        loaded_model_count: loaded.length,
        loaded_models: loaded,
      };
    },

    async processSnapshot() {
      const [processes, listeners] = await Promise.all([
        fixedCommand('ps', ['-eo', 'pid=,comm=,%cpu=,%mem=', '--sort=-%cpu']),
        fixedCommand('ss', ['-ltnH']),
      ]);
      const rows = processes.available ? processes.stdout.trim().split('\n').filter(Boolean) : [];
      const allSnapshot = rows.slice(0, 500).map(line => {
        const match = line.trim().match(/^(\d+)\s+(\S+)\s+([\d.]+)\s+([\d.]+)$/);
        return match ? {
          pid: Number(match[1]), name: match[2],
          cpu_percent: Number(match[3]), memory_percent: Number(match[4]),
        } : null;
      }).filter(Boolean);
      const snapshot = allSnapshot.slice(0, 40);
      const listening = listeners.available ? listeners.stdout.trim().split('\n').filter(Boolean).slice(0, 100)
        .map(line => {
          const fields = line.trim().split(/\s+/);
          return { local_address: fields[3] || null };
        }) : [];
      const names = new Set(allSnapshot.map(item => item.name.toLowerCase()));
      return {
        captured_at: new Date().toISOString(),
        process_list_available: processes.available,
        process_list_reason: processes.reason || null,
        processes: snapshot,
        total_processes_observed: allSnapshot.length,
        listening_ports_available: listeners.available,
        listening_ports_reason: listeners.reason || null,
        listening_ports: listening,
        services: {
          house_core: { running: true, pid: process.pid },
          ollama: { process_detected: names.has('ollama') || names.has('ollama_llama_server') },
          letta: (() => {
            if (!options.getRuntimeStatus) {
              return { process_detected: [...names].some(name => name.includes('letta')) };
            }
            const status = options.getRuntimeStatus() || {};
            return {
              initialized: status.initialized === true,
              pid: Number.isInteger(status.pid) ? status.pid : null,
              active_session_count: Number.isInteger(status.sessionCount) ? status.sessionCount : 0,
              uptime_ms: Number.isFinite(status.uptime) ? status.uptime : 0,
            };
          })(),
        },
      };
    },
  };
}
