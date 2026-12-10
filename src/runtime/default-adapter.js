/**
 * Selects the House runtime profile. House-native is the default; Letta remains
 * available as an explicit compatibility profile. Native mode uses local Ollama inference.
 */
export async function createDefaultRuntimeAdapter(options = {}) {
  const profile = options.runtimeProfile ?? process.env.HOUSE_RUNTIME ?? 'house-text';
  if (profile === 'letta') {
    const { LettaRuntime } = await import('./index.js');
    return new LettaRuntime(options);
  }
  if (profile === 'house-text') {
    const [{ HouseTextResidentRuntime }, { HouseInferenceBroker }, { OllamaInferenceAdapter }] =
      await Promise.all([
        import('./house-text-runtime.js'),
        import('../inference/inference-broker.js'),
        import('../inference/ollama-adapter.js'),
      ]);
    const model = options.nativeModel ?? process.env.HOUSE_NATIVE_MODEL ?? options.model ?? 'ollama/qwen3:4b-instruct';
    const idleTimeoutMs = options.inferenceIdleTimeoutMs ??
      Number(process.env.HOUSE_INFERENCE_IDLE_TIMEOUT_MS ?? 10 * 60 * 1000);
    const broker = new HouseInferenceBroker({
      scheduler: options.inferenceScheduler,
      idleTimeoutMs,
      adapters: [new OllamaInferenceAdapter({ baseUrl: process.env.HOUSE_OLLAMA_BASE_URL || 'http://127.0.0.1:11434' })],
    });
    const runtime = new HouseTextResidentRuntime({ broker, model });
    const stop = runtime.stop.bind(runtime);
    runtime.stop = async () => {
      await stop();
      broker.close();
    };
    return runtime;
  }
  throw new Error(`Unsupported HOUSE_RUNTIME profile: ${profile}. Expected "letta" or "house-text".`);
}
