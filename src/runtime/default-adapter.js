/** House-native runtime factory. */
import { HouseTextResidentRuntime } from './house-text-runtime.js';
import { HouseInferenceBroker } from '../inference/inference-broker.js';
import { OllamaInferenceAdapter } from '../inference/ollama-adapter.js';
export async function createDefaultRuntimeAdapter(options = {}) {
  if (options.runtimeProfile && options.runtimeProfile !== 'house-text') throw new Error(`Unsupported runtime profile: ${options.runtimeProfile}. House-native is the only supported runtime.`);
  const model = options.nativeModel ?? process.env.HOUSE_NATIVE_MODEL ?? options.model ?? 'ollama/qwen3:0.6b';
  const idleTimeoutMs = options.inferenceIdleTimeoutMs ?? Number(process.env.HOUSE_INFERENCE_IDLE_TIMEOUT_MS ?? 30 * 60 * 1000);
  const broker = new HouseInferenceBroker({ scheduler: options.inferenceScheduler, idleTimeoutMs, storage: options.storage ?? null,
    adapters: [new OllamaInferenceAdapter({ baseUrl: process.env.HOUSE_OLLAMA_BASE_URL || 'http://127.0.0.1:11434' })] });
  const runtime = new HouseTextResidentRuntime({ broker, model });
  const stop = runtime.stop.bind(runtime);
  runtime.stop = async () => { await stop(); broker.close(); };
  return runtime;
}
