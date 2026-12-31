/** House-owned provider-neutral contract for one bounded inference invocation. */
export const INFERENCE_ADAPTER_CONTRACT_VERSION = 1;
export const INFERENCE_EVENT_SCHEMA_VERSION = 1;
export const MAX_INFERENCE_TOOL_DEFINITIONS = 64;
const ROLES = new Set(['system', 'user', 'assistant', 'tool']);
const TYPES = new Set(['activity', 'content.delta', 'tool.call', 'usage', 'completed', 'failed', 'cancelled']);

function required(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(`Inference ${label} must be a non-empty string`);
  return value;
}

export function normalizeInferenceRequest(request) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) throw new TypeError('Inference request must be an object');
  const requestId = required(request.request_id, 'request_id');
  const turnId = required(request.turn_id, 'turn_id');
  const residentId = required(request.resident_id, 'resident_id');
  if (!request.model || typeof request.model !== 'object') throw new TypeError('Inference model selection is required');
  const providerId = required(request.model.provider_id, 'model provider_id');
  const modelId = required(request.model.model_id, 'model model_id');
  if (!Array.isArray(request.messages) || !request.messages.length) throw new TypeError('Inference messages must be a non-empty array');
  const messages = request.messages.map((message, i) => {
    if (!message || typeof message !== 'object' || !ROLES.has(message.role)) throw new TypeError(`Inference message ${i} has an unsupported role`);
    if (typeof message.content !== 'string') throw new TypeError(`Inference message ${i} content must be a string`);
    const normalized = { role: message.role, content: message.content };
    if (message.images !== undefined) {
      if (message.role !== 'user' || !Array.isArray(message.images) ||
          message.images.length < 1 || message.images.length > 4) {
        throw new TypeError(`Inference message ${i} images must contain 1 to 4 images on a user message`);
      }
      let totalImageBytes = 0;
      normalized.images = Object.freeze(message.images.map((image, imageIndex) => {
        if (typeof image !== 'string') throw new TypeError(`Inference message ${i} image ${imageIndex} must be a data URL`);
        const match = image.match(/^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/]+=*)$/);
        if (!match) {
          throw new TypeError(`Inference message ${i} image ${imageIndex} must be a JPEG, PNG, or WebP data URL`);
        }
        const padding = match[2].endsWith('==') ? 2 : match[2].endsWith('=') ? 1 : 0;
        const decodedBytes = Math.floor(match[2].length * 3 / 4) - padding;
        if (decodedBytes > 6 * 1024 * 1024) {
          throw new TypeError(`Inference message ${i} image ${imageIndex} exceeds the 6 MiB decoded image limit`);
        }
        totalImageBytes += decodedBytes;
        if (totalImageBytes > 8 * 1024 * 1024) throw new TypeError('Inference images exceed the 8 MiB combined limit');
        return image;
      }));
    }
    if (message.role === 'assistant' && message.tool_calls !== undefined) {
      if (!Array.isArray(message.tool_calls) || message.tool_calls.length > 16) {
        throw new TypeError(`Inference message ${i} assistant tool_calls must be an array of at most 16 calls`);
      }
      // An empty tool-call list is semantically identical to an assistant
      // message with no tool_calls field. Omit it at the provider boundary;
      // providers and adapters should only receive actual tool-call batches.
      if (message.tool_calls.length > 0) {
        normalized.tool_calls = Object.freeze(message.tool_calls.map((call, callIndex) => {
          const id = required(call?.id, `message ${i} tool call ${callIndex} id`);
          const name = required(call?.name, `message ${i} tool call ${callIndex} name`);
          if (!call.arguments || typeof call.arguments !== 'object' || Array.isArray(call.arguments) ||
              JSON.stringify(call.arguments).length > 16000) {
            throw new TypeError(`Inference message ${i} tool call ${callIndex} arguments must be a bounded object`);
          }
          return Object.freeze({ id, name, arguments: Object.freeze({ ...call.arguments }) });
        }));
      }
    }
    if (message.role === 'tool') {
      normalized.tool_call_id = required(message.tool_call_id, `message ${i} tool_call_id`);
      normalized.name = required(message.name, `message ${i} tool name`);
    }
    return Object.freeze(normalized);
  });
  const tools = request.tools === undefined ? [] : request.tools;
  // Keep a finite ceiling while allowing the expanded House capability catalog
  // and resident-enabled additions to reach providers without silently dropping tools.
  if (!Array.isArray(tools) || tools.length > MAX_INFERENCE_TOOL_DEFINITIONS) {
    throw new TypeError(`Inference tools must be an array of at most ${MAX_INFERENCE_TOOL_DEFINITIONS} definitions`);
  }
  const normalizedTools = tools.map((tool, index) => {
    if (!tool || tool.type !== 'function' || !tool.function || typeof tool.function !== 'object') {
      throw new TypeError(`Inference tool ${index} must be a function definition`);
    }
    const name = required(tool.function.name, `tool ${index} name`);
    const description = typeof tool.function.description === 'string' ? tool.function.description.slice(0, 2000) : '';
    const parameters = tool.function.parameters;
    if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters) ||
        parameters.type !== 'object' || JSON.stringify(parameters).length > 16000) {
      throw new TypeError(`Inference tool ${index} parameters must be a bounded object schema`);
    }
    return Object.freeze({ type: 'function', function: Object.freeze({
      name, description, parameters: Object.freeze({ ...parameters }),
    }) });
  });
  const deadline = request.deadline_at ?? null;
  if (deadline !== null && (typeof deadline !== 'string' || !Number.isFinite(Date.parse(deadline)))) throw new TypeError('Inference deadline_at must be a valid ISO-8601 timestamp');
  const signal = request.signal ?? null;
  if (signal && (typeof signal.addEventListener !== 'function' || typeof signal.aborted !== 'boolean')) throw new TypeError('Inference signal must be an AbortSignal');
  const thinking = request.thinking;
  if (thinking !== undefined && typeof thinking !== 'boolean') {
    throw new TypeError('Inference thinking must be a boolean when provided');
  }
  const input = request.options ?? {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('Inference options must be an object');
  const options = {};
  for (const [key, min, max] of [['temperature', 0, 2], ['top_p', 0, 1]]) {
    if (input[key] !== undefined) {
      if (typeof input[key] !== 'number' || !Number.isFinite(input[key]) || input[key] < min || input[key] > max) throw new TypeError(`Inference ${key} is out of range`);
      options[key] = input[key];
    }
  }
  if (input.max_output_tokens !== undefined) {
    if (!Number.isSafeInteger(input.max_output_tokens) || input.max_output_tokens < 1) throw new TypeError('Inference max_output_tokens must be a positive safe integer');
    options.max_output_tokens = input.max_output_tokens;
  }
  if (input.stop !== undefined) {
    if (!Array.isArray(input.stop) || input.stop.some(item => typeof item !== 'string')) throw new TypeError('Inference stop must be an array of strings');
    options.stop = Object.freeze([...input.stop]);
  }
  if (input.keep_alive !== undefined) {
    const value = input.keep_alive;
    if (!(typeof value === 'string' && (value === '-1' || /^\d+(ms|s|m|h)$/.test(value))) &&
        !(typeof value === 'number' && Number.isFinite(value) && (value >= 0 || value === -1))) {
      throw new TypeError('Inference keep_alive must be a non-negative duration string or number');
    }
    options.keep_alive = value;
  }
  const responseFormat = request.response_format;
  if (responseFormat !== undefined && (!responseFormat || typeof responseFormat !== 'object' || Array.isArray(responseFormat) || JSON.stringify(responseFormat).length > 16000)) throw new TypeError('Inference response_format must be a bounded JSON schema object');
  return Object.freeze({
    contract_version: INFERENCE_ADAPTER_CONTRACT_VERSION,
    request_id: requestId, turn_id: turnId, resident_id: residentId,
    model: Object.freeze({ provider_id: providerId, model_id: modelId }),
    messages: Object.freeze(messages), tools: Object.freeze(normalizedTools), options: Object.freeze(options),
    ...(thinking !== undefined ? { thinking } : {}),
    ...(responseFormat !== undefined ? { response_format: Object.freeze(structuredClone(responseFormat)) } : {}),
    deadline_at: deadline, signal,
  });
}

export function normalizeInferenceEvent(event, { requestId, expectedSequence } = {}) {
  if (!event || typeof event !== 'object' || Array.isArray(event)) throw new TypeError('Inference event must be an object');
  if (event.schema_version !== INFERENCE_EVENT_SCHEMA_VERSION) throw new TypeError(`Inference event schema_version must be ${INFERENCE_EVENT_SCHEMA_VERSION}`);
  const id = required(event.request_id, 'event request_id');
  if (requestId && id !== requestId) throw new TypeError('Inference event request_id does not match its request');
  if (!Number.isSafeInteger(event.sequence) || event.sequence < 1) throw new TypeError('Inference event sequence must be a positive safe integer');
  if (expectedSequence !== undefined && event.sequence !== expectedSequence) throw new TypeError(`Inference event sequence must be ${expectedSequence}`);
  if (!TYPES.has(event.type)) throw new TypeError(`Unsupported inference event type: ${event.type}`);
  if (typeof event.occurred_at !== 'string' || !Number.isFinite(Date.parse(event.occurred_at))) throw new TypeError('Inference event occurred_at must be a valid timestamp');
  const data = event.data ?? {};
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new TypeError('Inference event data must be an object');
  let normalized;
  switch (event.type) {
    case 'activity':
      if (data.kind !== 'thinking') throw new TypeError('Inference activity kind is unsupported');
      normalized = { kind: 'thinking' }; break;
    case 'content.delta':
      if (typeof data.text !== 'string' || !data.text.length) throw new TypeError('Inference content.delta requires non-empty text');
      normalized = { text: data.text }; break;
    case 'tool.call': {
      const name = required(data.name, 'tool call name');
      const callId = required(data.id, 'tool call id');
      if (!data.arguments || typeof data.arguments !== 'object' || Array.isArray(data.arguments)) {
        throw new TypeError('Inference tool.call arguments must be an object');
      }
      const serialized = JSON.stringify(data.arguments);
      if (serialized.length > 16000) throw new TypeError('Inference tool.call arguments exceed 16 KB');
      normalized = { id: callId, name, arguments: Object.freeze({ ...data.arguments }) };
      break;
    }
    case 'usage':
      normalized = {};
      for (const key of [
        'input_tokens', 'output_tokens', 'total_tokens',
        'cached_input_tokens', 'cache_write_tokens', 'reasoning_tokens',
      ]) {
        if (data[key] !== undefined) {
          if (!Number.isSafeInteger(data[key]) || data[key] < 0) throw new TypeError(`Inference usage ${key} must be a non-negative safe integer`);
          normalized[key] = data[key];
        }
      }
      for (const key of ['duration_ms', 'time_to_first_content_ms']) {
        if (data[key] !== undefined) {
          if (typeof data[key] !== 'number' || !Number.isFinite(data[key]) || data[key] < 0) {
            throw new TypeError(`Inference usage ${key} must be a non-negative finite number`);
          }
          normalized[key] = data[key];
        }
      }
      if (!Object.keys(normalized).length) throw new TypeError('Inference usage event requires at least one metric');
      break;
    case 'completed':
      normalized = { finish_reason: typeof data.finish_reason === 'string' ? data.finish_reason : 'stop' };
      if (data.usage && typeof data.usage === 'object' && !Array.isArray(data.usage)) normalized.usage = Object.freeze({ ...data.usage });
      break;
    case 'failed': {
      normalized = { code: required(data.code, 'failure code'), message: required(data.message, 'failure message'), retryable: data.retryable === true };
      if (data.diagnostics && typeof data.diagnostics === 'object' && !Array.isArray(data.diagnostics)) {
        const serialized = JSON.stringify(data.diagnostics);
        if (serialized.length > 4000) throw new TypeError('Inference failure diagnostics exceed 4 KB');
        normalized.diagnostics = Object.freeze({ ...data.diagnostics });
      }
      break;
    }
    case 'cancelled':
      normalized = { confirmed: data.confirmed === true, reason: typeof data.reason === 'string' ? data.reason : null }; break;
  }
  return Object.freeze({ schema_version: INFERENCE_EVENT_SCHEMA_VERSION, request_id: id, sequence: event.sequence, type: event.type, occurred_at: new Date(event.occurred_at).toISOString(), data: Object.freeze(normalized) });
}

/**
 * Adapter lifecycle contract:
 * - Optional prepareInference(request, { signal }) may perform bounded,
 *   read-only provider checks, but must not submit an inference request.
 * - startInference(request) must cross the provider dispatch boundary before
 *   its first asynchronous suspension. Any asynchronous preparation belongs
 *   in prepareInference so House can classify cancellation accurately.
 */
export function assertInferenceAdapter(adapter) {
  if (!adapter || typeof adapter !== 'object') throw new TypeError('Inference adapter must be an object');
  if (adapter.contractVersion !== INFERENCE_ADAPTER_CONTRACT_VERSION) throw new TypeError(`Inference adapter contractVersion must be ${INFERENCE_ADAPTER_CONTRACT_VERSION}`);
  if (typeof adapter.startInference !== 'function') throw new TypeError('Inference adapter must implement startInference()');
  if (adapter.prepareInference !== undefined && typeof adapter.prepareInference !== 'function') {
    throw new TypeError('Inference adapter prepareInference must be a function when provided');
  }
  return adapter;
}

export function assertInferenceExecutionHandle(handle) {
  if (!handle || typeof handle !== 'object') throw new TypeError('Inference execution handle must be an object');
  if (!handle.events || typeof handle.events[Symbol.asyncIterator] !== 'function') throw new TypeError('Inference execution handle events must be an AsyncIterable');
  if (typeof handle.cancel !== 'function') throw new TypeError('Inference execution handle must implement cancel()');
  if (typeof handle.close !== 'function') throw new TypeError('Inference execution handle must implement close()');
  return handle;
}


/**
 * Create a per-request stream validator. It enforces contiguous sequence
 * numbers and exactly one terminal event; events after termination are
 * rejected rather than silently appended to a completed invocation.
 */
export function createInferenceEventValidator(requestId) {
  const id = required(requestId, 'request_id');
  let expectedSequence = 1;
  let terminal = false;
  return event => {
    if (terminal) throw new TypeError('Inference stream emitted an event after its terminal event');
    const normalized = normalizeInferenceEvent(event, {
      requestId: id,
      expectedSequence,
    });
    expectedSequence += 1;
    if (['completed', 'failed', 'cancelled'].includes(normalized.type)) terminal = true;
    return normalized;
  };
}

/**
 * Return true only for an explicit backend-confirmed cancellation.
 * Rejections and non-boolean acknowledgements fail closed.
 */
export async function cancelInferenceConfirmed(handle, options = {}) {
  assertInferenceExecutionHandle(handle);
  try {
    return (await handle.cancel(options)) === true;
  } catch {
    return false;
  }
}
