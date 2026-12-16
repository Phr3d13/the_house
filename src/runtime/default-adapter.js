/** House-native runtime factory. */
import { HouseTextResidentRuntime } from './house-text-runtime.js';
import { HouseInferenceBroker } from '../inference/inference-broker.js';
import { OllamaInferenceAdapter } from '../inference/ollama-adapter.js';
import { ModelSpaceInferenceAdapter } from '../model-space/inference-adapter.js';
import { defaultOllamaDaemonPath, isExecutableOllamaDaemon, OllamaDaemonSupervisor } from '../inference/ollama-daemon-supervisor.js';

function configuredInferenceMode(env) {
  const mode = String(env.HOUSE_INFERENCE_MODE || 'auto').trim().toLowerCase();
  if (!['auto', 'managed', 'external'].includes(mode)) {
    throw new Error('HOUSE_INFERENCE_MODE must be auto, managed, or external');
  }
  return mode;
}

export async function createDefaultRuntimeAdapter(options = {}) {
  if (options.runtimeProfile && options.runtimeProfile !== 'house-text') {
    throw new Error(`Unsupported runtime profile: ${options.runtimeProfile}. House-native is the only supported runtime.`);
  }
  const env = options.env || process.env;
  const model = options.nativeModel ?? env.HOUSE_NATIVE_MODEL ?? options.model ?? 'ollama/qwen3:0.6b';
  const idleTimeoutMs = options.inferenceIdleTimeoutMs ?? Number(env.HOUSE_INFERENCE_IDLE_TIMEOUT_MS ?? 30 * 60 * 1000);
  const mode = configuredInferenceMode(env);
  const daemonPath = options.inferenceDaemonPath || env.HOUSE_INFERENCE_DAEMON_PATH || defaultOllamaDaemonPath();
  const explicitExternalUrl = typeof env.HOUSE_OLLAMA_BASE_URL === 'string' && env.HOUSE_OLLAMA_BASE_URL.trim();
  if (mode === 'managed' && explicitExternalUrl) {
    throw new Error('HOUSE_OLLAMA_BASE_URL cannot be combined with HOUSE_INFERENCE_MODE=managed; unset the external URL or select external mode.');
  }

  let useManagedDaemon = mode === 'managed' || Boolean(options.inferenceDaemonSupervisor);
  if (mode === 'auto' && !explicitExternalUrl) {
    useManagedDaemon = Boolean(options.inferenceDaemonSupervisor) ||
      await isExecutableOllamaDaemon(daemonPath);
  }
  if (mode === 'external') useManagedDaemon = false;

  let supervisor = null;
  let baseUrl = explicitExternalUrl || 'http://127.0.0.1:11434';
  if (useManagedDaemon) {
    supervisor = options.inferenceDaemonSupervisor || new OllamaDaemonSupervisor({
      dataDir: options.dataDir,
      env,
      binaryPath: daemonPath,
    });
    try {
      const daemon = await supervisor.start();
      baseUrl = daemon.base_url || supervisor.baseUrl;
    } catch (error) {
      error.houseInferenceSupervisor ||= supervisor;
      throw error;
    }
  } else if (mode === 'managed') {
    // The supervisor itself provides the detailed build/path error.
    throw new Error('House-managed inference was requested, but no usable daemon executable was found at ' + daemonPath);
  } else if (mode === 'auto' && !explicitExternalUrl) {
    console.log('[House inference] Bundled daemon is not built; using the configured external Ollama service.');
  }

  let broker = null;
  try {
    const adapters = [new OllamaInferenceAdapter({ baseUrl })];
    if (options.modelSpaceRegistry) {
      adapters.push(new ModelSpaceInferenceAdapter({ registry: options.modelSpaceRegistry }));
    }
    broker = new HouseInferenceBroker({
      scheduler: options.inferenceScheduler,
      idleTimeoutMs,
      storage: options.storage ?? null,
      adapters,
    });
    const runtime = new HouseTextResidentRuntime({ broker, model });
    runtime.inferenceMode = useManagedDaemon ? 'managed' : 'external';
    runtime.inferenceBaseUrl = baseUrl;
    runtime.inferenceDaemonSupervisor = supervisor;
    const stop = runtime.stop.bind(runtime);
    runtime.stop = async () => {
      await stop();
      await broker.close();
      if (supervisor) await supervisor.stop();
    };
    return runtime;
  } catch (error) {
    try {
      await broker?.close?.();
    } catch (closeError) {
      error = new AggregateError(
        [error, closeError],
        'Runtime construction failed and the inference adapter could not be closed cleanly',
      );
    }
    if (supervisor) {
      try { await supervisor.stop(); }
      catch (stopError) {
        const combined = new AggregateError(
          [error, stopError],
          'House runtime construction failed and the managed inference daemon could not be confirmed stopped',
        );
        combined.houseInferenceSupervisor = supervisor;
        throw combined;
      }
    }
    throw error;
  }
}
