import { Agent } from 'undici';
import { INFERENCE_ADAPTER_CONTRACT_VERSION } from './contract.js';

const DEFAULT_HEADERS_TIMEOUT_MS = 30 * 60 * 1000;
const DEFAULT_CANCEL_DRAIN_TIMEOUT_MS = 5_000;
const MODEL_CAPABILITY_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const MODEL_CAPABILITY_FALLBACK_TTL_MS = 5 * 60 * 1000;
const MAX_CAPABILITY_DISCOVERY_MODELS = 32;
const CAPABILITY_DISCOVERY_BUDGET_MS = 15_000;
const MODEL_INSPECTION_TIMEOUT_MS = 5_000;
const CAPABILITY_REQUEST_TIMEOUT_MS = 2_500;

function normalizeCancelDrainTimeout(value) {
  const timeout = Number(value ?? DEFAULT_CANCEL_DRAIN_TIMEOUT_MS);
  if (!Number.isSafeInteger(timeout) || timeout < 1_000 || timeout > 120_000) {
    throw new TypeError('Ollama cancelDrainTimeoutMs must be an integer between 1000 and 120000');
  }
  return timeout;
}

function normalizeTimeout(value) {
  const timeout = Number(value ?? DEFAULT_HEADERS_TIMEOUT_MS);
  if (!Number.isSafeInteger(timeout) || timeout < 1000 || timeout > 2 * 60 * 60 * 1000) {
    throw new TypeError('Ollama headersTimeoutMs must be an integer between 1000 and 7200000');
  }
  return timeout;
}

const DEFAULT_BASE_URL = 'http://127.0.0.1:11434';

function normalizeBaseUrl(value) {
  const url = new URL(value ?? DEFAULT_BASE_URL);
  const localHosts = new Set(['127.0.0.1', 'localhost', '[::1]']);
  if (url.protocol !== 'http:' || !localHosts.has(url.hostname)) {
    throw new TypeError('Ollama adapter only permits a local HTTP endpoint (127.0.0.1, localhost, or ::1)');
  }
  return url.toString().replace(/\/$/, '');
}

function event(requestId, sequence, type, data) {
  return {
    schema_version: 1,
    request_id: requestId,
    sequence,
    type,
    occurred_at: new Date().toISOString(),
    data,
  };
}

/**
 * Some Ollama model templates (including Qwen3.5/Ornith 1.5) accept one
 * leading system message and reject system messages anywhere else in the
 * transcript. House uses system-role messages for runtime guidance throughout
 * a turn, so coalesce that guidance into one leading prompt at the Ollama
 * boundary. The user/assistant/tool transcript remains in its original order.
 */
function normalizeOllamaMessages(messages) {
  const systemContent = [];
  const conversation = [];
  for (const message of messages) {
    if (message.role === 'system') {
      if (message.content.length) systemContent.push(message.content);
    } else {
      conversation.push(message);
    }
  }
  if (!systemContent.length) return conversation;
  return [
    { role: 'system', content: systemContent.join('\n\n') },
    ...conversation,
  ];
}

function isContextWindowFailure(message) {
  const value = String(message || '').toLowerCase();
  return [
    /(?:context|n_ctx).{0,100}(?:exceed|too long|too large|too many|limit|maximum|overflow)/,
    /(?:exceed|too long|too large|overflow).{0,100}(?:context|n_ctx|token)/,
    /prompt (?:is )?too (?:long|large)/,
    /input (?:is )?too (?:long|large)/,
  ].some(pattern => pattern.test(value));
}

function isChatTemplateFailure(message) {
  const value = String(message || '');
  return [
    /Jinja Exception:/i,
    /(?:failed|error|exception).{0,60}(?:to )?(?:render|evaluate|execute).{0,40}template/i,
    /template.{0,60}(?:rendering|evaluation|execution) (?:failed|error|exception)/i,
  ].some(pattern => pattern.test(value));
}

function gpuOutOfMemoryFailure(message) {
  const value = String(message || '');
  const matches = [
    /cudaMalloc failed:\s*out of memory/i,
    /failed to allocate CUDA\d* buffer/i,
    /CUDA.{0,100}(?:out of memory|allocation failed|failed to allocate)/i,
    /(?:out of memory|allocation failed).{0,100}CUDA/i,
  ];
  if (!matches.some(pattern => pattern.test(value))) return null;
  return {
    code: 'inference_gpu_out_of_memory',
    message: 'The local inference worker ran out of GPU memory and was disconnected. House did not retry this turn.',
    retryable: false,
    diagnostics: {
      failure_kind: 'cuda_out_of_memory',
      backend_process_terminated: /llama-server process has terminated/i.test(value),
    },
  };
}

function isQwenXmlToolCallParseFailure(message) {
  // The vendored Qwen parsers use Go's encoding/xml for structured tool calls.
  // Malformed/truncated XML and a missing Qwen <function> root are recoverable
  // output-format failures: House can continue the same turn without executing
  // any tool calls from the failed inference invocation.
  const value = String(message || '').trim();
  return /^XML syntax error on line \d+:/i.test(value) ||
    /^expected element type <function> but have <parameter>$/i.test(value);
}

function readNonNegativeSafeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function ollamaGenerationMetrics(chunk) {
  const metrics = {
    prompt_eval_count: readNonNegativeSafeInteger(chunk.prompt_eval_count),
    eval_count: readNonNegativeSafeInteger(chunk.eval_count),
    total_duration_ns: readNonNegativeSafeInteger(chunk.total_duration),
    load_duration_ns: readNonNegativeSafeInteger(chunk.load_duration),
    prompt_eval_duration_ns: readNonNegativeSafeInteger(chunk.prompt_eval_duration),
    eval_duration_ns: readNonNegativeSafeInteger(chunk.eval_duration),
  };
  metrics.generation_tps = metrics.eval_count !== null && metrics.eval_duration_ns > 0
    ? Number((metrics.eval_count / (metrics.eval_duration_ns / 1e9)).toFixed(2))
    : null;
  return metrics;
}

function mapOptions(options = {}) {
  const mapped = {};
  if (options.temperature !== undefined) mapped.temperature = options.temperature;
  if (options.top_p !== undefined) mapped.top_p = options.top_p;
  if (options.max_output_tokens !== undefined) mapped.num_predict = options.max_output_tokens;
  if (options.stop !== undefined) mapped.stop = options.stop;
  return mapped;
}

/**
 * Some Qwen/Ollama combinations serialize a function call as tagged assistant
 * content instead of populating message.tool_calls. Buffer those tags across
 * stream chunks and recover only bounded House-native calls. Execution remains
 * in House, where the invocation's exposed-tool set and resident grants apply.
 */
const QWEN_TOOL_CALL_OPEN = '<tool_call>';
const QWEN_TOOL_CALL_CLOSE = '</tool_call>';
const MAX_QWEN_TOOL_CALL_ARGUMENT_CHARS = 16000;
// Leave room for the bounded function name and JSON envelope around arguments.
const MAX_QWEN_TOOL_CALL_MARKUP_CHARS = MAX_QWEN_TOOL_CALL_ARGUMENT_CHARS + 256;

function canonicalToolArgumentValue(value) {
  if (Array.isArray(value)) return value.map(canonicalToolArgumentValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [
      key, canonicalToolArgumentValue(value[key]),
    ]));
  }
  return value;
}

function toolCallSignature(name, args) {
  if (typeof name !== 'string') return null;
  return name + '\u0000' + JSON.stringify(canonicalToolArgumentValue(args ?? {}));
}

function parseQwenHouseToolCall(markup) {
  if (!markup.startsWith(QWEN_TOOL_CALL_OPEN) || !markup.endsWith(QWEN_TOOL_CALL_CLOSE)) {
    return null;
  }
  let payload;
  try {
    payload = JSON.parse(markup.slice(
      QWEN_TOOL_CALL_OPEN.length,
      -QWEN_TOOL_CALL_CLOSE.length,
    ).trim());
  } catch {
    return null;
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const name = typeof payload.name === 'string' ? payload.name.trim() : '';
  const args = payload.arguments ?? {};
  if (!/^house_[a-z0-9_]{1,120}$/i.test(name) ||
      !args || typeof args !== 'object' || Array.isArray(args) ||
      JSON.stringify(args).length > MAX_QWEN_TOOL_CALL_ARGUMENT_CHARS) {
    return null;
  }
  return { name, arguments: args };
}

/**
 * A Qwen <tool_call> block is control output, not user-facing assistant prose.
 * This parser buffers incomplete opening/closing tags across NDJSON chunks and
 * leaves malformed or Markdown-fenced examples untouched as ordinary content.
 */
function createQwenHouseToolCallStreamParser() {
  const state = { buffer: '', codeFence: null, fenceLineBuffer: '' };
  const consume = length => {
    const value = state.buffer.slice(0, length);
    state.buffer = state.buffer.slice(length);
    updateInvocationFenceState(state, value);
    return value;
  };
  return Object.freeze({
    push(value, final = false) {
      if (typeof value === 'string' && value) state.buffer += value;
      let content = '';
      const toolCalls = [];
      let iterations = 0;
      while (state.buffer.length && iterations++ < 1000) {
        const openIndex = state.buffer.indexOf(QWEN_TOOL_CALL_OPEN);
        if (openIndex === -1) {
          if (final) {
            content += consume(state.buffer.length);
            break;
          }
          let retainedSuffix = 0;
          const maxSuffix = Math.min(QWEN_TOOL_CALL_OPEN.length - 1, state.buffer.length);
          for (let length = maxSuffix; length > 0; length--) {
            if (state.buffer.endsWith(QWEN_TOOL_CALL_OPEN.slice(0, length))) {
              retainedSuffix = length;
              break;
            }
          }
          const safeLength = state.buffer.length - retainedSuffix;
          if (safeLength > 0) content += consume(safeLength);
          break;
        }
        if (openIndex > 0) {
          content += consume(openIndex);
          continue;
        }
        if (state.codeFence) {
          content += consume(QWEN_TOOL_CALL_OPEN.length);
          continue;
        }
        const closeIndex = state.buffer.indexOf(
          QWEN_TOOL_CALL_CLOSE, QWEN_TOOL_CALL_OPEN.length,
        );
        if (closeIndex === -1) {
          if (final || state.buffer.length > MAX_QWEN_TOOL_CALL_MARKUP_CHARS) {
            content += consume(state.buffer.length);
          }
          break;
        }
        const markupLength = closeIndex + QWEN_TOOL_CALL_CLOSE.length;
        if (markupLength > MAX_QWEN_TOOL_CALL_MARKUP_CHARS) {
          content += consume(markupLength);
          continue;
        }
        const markup = state.buffer.slice(0, markupLength);
        const parsed = parseQwenHouseToolCall(markup);
        if (!parsed) {
          content += consume(markupLength);
          continue;
        }
        toolCalls.push(parsed);
        state.buffer = state.buffer.slice(markupLength);
      }
      if (final && state.buffer.length) content += consume(state.buffer.length);
      if (final) updateInvocationFenceState(state, '', true);
      return { content, toolCalls };
    },
  });
}

const MAX_ADVERTISED_HOUSE_INVOKE_CHARS = 16000;
const INVOKE_CLOSE_TAG = '</invoke>';

function decodeInvocationXmlText(value) {
  let invalidCodePoint = false;
  const decoded = value.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, entity => {
    const name = entity.slice(1, -1).toLowerCase();
    if (name === 'amp') return '&';
    if (name === 'lt') return '<';
    if (name === 'gt') return '>';
    if (name === 'quot') return '"';
    if (name === 'apos') return "'";
    const codePoint = name.startsWith('#x')
      ? Number.parseInt(name.slice(2), 16)
      : Number.parseInt(name.slice(1), 10);
    const xmlCodePoint = codePoint === 0x9 || codePoint === 0xa || codePoint === 0xd ||
      (codePoint >= 0x20 && codePoint <= 0x10ffff &&
        !(codePoint >= 0xd800 && codePoint <= 0xdfff) &&
        codePoint !== 0xfffe && codePoint !== 0xffff);
    if (!Number.isInteger(codePoint) || !xmlCodePoint) {
      invalidCodePoint = true;
      return '';
    }
    return String.fromCodePoint(codePoint);
  });
  if (invalidCodePoint || /&(?:#[0-9]+|#x[0-9a-f]+|[a-z][a-z0-9]+);/i.test(decoded)) return null;
  return decoded;
}

function coerceInvocationParameter(value, schema) {
  const types = Array.isArray(schema?.type) ? schema.type : [schema?.type];
  const type = types.find(item => typeof item === 'string' && item !== 'null') ||
    (types.includes('null') ? 'null' : 'string');
  const trimmed = value.trim();
  let converted;
  if (type === 'string') {
    converted = value;
  } else if (type === 'integer') {
    if (!/^-?\d+$/.test(trimmed)) return { ok: false };
    converted = Number(trimmed);
    if (!Number.isSafeInteger(converted)) return { ok: false };
  } else if (type === 'number') {
    if (!/^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)) return { ok: false };
    converted = Number(trimmed);
    if (!Number.isFinite(converted)) return { ok: false };
  } else if (type === 'boolean') {
    if (trimmed !== 'true' && trimmed !== 'false') return { ok: false };
    converted = trimmed === 'true';
  } else if (type === 'object' || type === 'array') {
    try {
      converted = JSON.parse(trimmed);
    } catch {
      return { ok: false };
    }
    if (type === 'object' && (!converted || typeof converted !== 'object' || Array.isArray(converted))) {
      return { ok: false };
    }
    if (type === 'array' && !Array.isArray(converted)) return { ok: false };
  } else if (type === 'null') {
    if (trimmed !== 'null') return { ok: false };
    converted = null;
  } else {
    return { ok: false };
  }
  if (Array.isArray(schema?.enum) && !schema.enum.some(item => Object.is(item, converted))) {
    return { ok: false };
  }
  return { ok: true, value: converted };
}

function parseAdvertisedHouseInvocation(markup, tool) {
  const openEnd = markup.indexOf('>');
  if (openEnd < 0 || !markup.endsWith(INVOKE_CLOSE_TAG)) return null;
  const openTag = markup.slice(0, openEnd + 1);
  const opening = /^<invoke\s+name=(["'])(house_[a-z0-9_]{1,120})\1\s*>$/i.exec(openTag);
  if (!opening) return null;
  const parameters = tool?.function?.parameters;
  if (!parameters || typeof parameters !== 'object') return null;
  const properties = parameters.properties && typeof parameters.properties === 'object'
    ? parameters.properties : {};
  const body = markup.slice(openEnd + 1, -INVOKE_CLOSE_TAG.length);
  const args = {};
  const parameterPattern = /<parameter\s+name=(["'])([A-Za-z_][A-Za-z0-9_.-]{0,127})\1\s*>([\s\S]*?)<\/parameter\s*>/gy;
  let offset = 0;
  while (offset < body.length) {
    offset += /^[\t\r\n ]*/.exec(body.slice(offset))[0].length;
    if (offset >= body.length) break;
    parameterPattern.lastIndex = offset;
    const match = parameterPattern.exec(body);
    if (!match) return null;
    const key = match[2];
    if (key === '__proto__' || key === 'prototype' || key === 'constructor' ||
        Object.prototype.hasOwnProperty.call(args, key) || /<[^>]*>/.test(match[3])) return null;
    const decoded = decodeInvocationXmlText(match[3]);
    if (decoded === null) return null;
    let schema;
    if (Object.prototype.hasOwnProperty.call(properties, key)) {
      schema = properties[key];
    } else if (parameters.additionalProperties === true) {
      schema = { type: 'string' };
    } else if (parameters.additionalProperties && typeof parameters.additionalProperties === 'object') {
      schema = parameters.additionalProperties;
    } else {
      return null;
    }
    const converted = coerceInvocationParameter(decoded, schema);
    if (!converted.ok) return null;
    args[key] = converted.value;
    offset = parameterPattern.lastIndex;
  }
  if (Array.isArray(parameters.required) &&
      parameters.required.some(key => !Object.prototype.hasOwnProperty.call(args, key))) return null;
  if (JSON.stringify(args).length > MAX_ADVERTISED_HOUSE_INVOKE_CHARS) return null;
  return { name: opening[2], arguments: args };
}

function findLineStartInvocation(buffer) {
  let lineStart = 0;
  while (lineStart <= buffer.length) {
    const lineEnd = buffer.indexOf('\n', lineStart);
    const completeLine = lineEnd !== -1;
    const line = buffer.slice(lineStart, completeLine ? lineEnd : buffer.length);
    const indentation = /^[ \t]*/.exec(line)[0].length;
    const rest = line.slice(indentation);
    const index = lineStart + indentation;
    if (rest.startsWith('<invoke')) {
      const boundary = rest[7];
      if (!boundary || /[\s>]/.test(boundary)) return { index, partial: !boundary };
    } else if (!completeLine && (rest.length === 0 || '<invoke'.startsWith(rest))) {
      return { index, partial: true };
    }
    if (!completeLine) break;
    lineStart = lineEnd + 1;
  }
  return null;
}

function updateInvocationFenceState(state, text, final = false) {
  state.fenceLineBuffer += text;
  const updateLine = lineValue => {
    const line = lineValue.replace(/\r$/, '');
    const marker = /^[ \t]{0,3}(\x60{3,}|~{3,})/.exec(line);
    if (!state.codeFence && marker) {
      state.codeFence = { character: marker[1][0], length: marker[1].length };
    } else if (state.codeFence) {
      const closing = /^[ \t]{0,3}(\x60{3,}|~{3,})[ \t]*$/.exec(line);
      if (closing && closing[1][0] === state.codeFence.character &&
          closing[1].length >= state.codeFence.length) state.codeFence = null;
    }
  };
  let newline;
  while ((newline = state.fenceLineBuffer.indexOf('\n')) !== -1) {
    updateLine(state.fenceLineBuffer.slice(0, newline));
    state.fenceLineBuffer = state.fenceLineBuffer.slice(newline + 1);
  }
  if (final && state.fenceLineBuffer) {
    updateLine(state.fenceLineBuffer);
    state.fenceLineBuffer = '';
  }
}

/**
 * Recover only complete, line-oriented invocation blocks for tools advertised
 * to this exact inference request. House still applies its normal execution
 * authorization, resident grants, argument validation, and approval workflow.
 */
function createAdvertisedHouseInvocationStreamParser(tools = []) {
  const advertisedTools = new Map((Array.isArray(tools) ? tools : [])
    .filter(tool => /^house_[a-z0-9_]{1,120}$/i.test(tool?.function?.name || ''))
    .map(tool => [tool.function.name, tool]));
  const state = { buffer: '', codeFence: null, fenceLineBuffer: '' };
  const consume = length => {
    const value = state.buffer.slice(0, length);
    state.buffer = state.buffer.slice(length);
    updateInvocationFenceState(state, value);
    return value;
  };
  return Object.freeze({
    push(value, final = false) {
      if (typeof value === 'string' && value) state.buffer += value;
      let content = '';
      const toolCalls = [];
      let iterations = 0;
      while (state.buffer.length && iterations++ < 1000) {
        const candidate = findLineStartInvocation(state.buffer);
        if (!candidate) {
          content += consume(state.buffer.length);
          break;
        }
        if (candidate.index > 0) {
          content += consume(candidate.index);
          continue;
        }
        if (candidate.partial) break;
        if (state.codeFence) {
          const newline = state.buffer.indexOf('\n');
          if (newline === -1) {
            content += consume(state.buffer.length);
            break;
          }
          content += consume(newline + 1);
          continue;
        }
        const openEnd = state.buffer.indexOf('>');
        if (openEnd === -1) {
          if (final || state.buffer.length > MAX_ADVERTISED_HOUSE_INVOKE_CHARS) {
            content += consume(state.buffer.length);
          }
          break;
        }
        const openTag = state.buffer.slice(0, openEnd + 1);
        const opening = /^<invoke\s+name=(["'])(house_[a-z0-9_]{1,120})\1\s*>$/i.exec(openTag);
        if (!opening) {
          content += consume(openEnd + 1);
          continue;
        }
        const tool = advertisedTools.get(opening[2]);
        if (!tool) {
          content += consume(openEnd + 1);
          continue;
        }
        const closeIndex = state.buffer.indexOf(INVOKE_CLOSE_TAG, openEnd + 1);
        if (closeIndex === -1) {
          if (final || state.buffer.length > MAX_ADVERTISED_HOUSE_INVOKE_CHARS) {
            content += consume(state.buffer.length);
          }
          break;
        }
        const markupLength = closeIndex + INVOKE_CLOSE_TAG.length;
        if (markupLength > MAX_ADVERTISED_HOUSE_INVOKE_CHARS) {
          content += consume(markupLength);
          continue;
        }
        const markup = state.buffer.slice(0, markupLength);
        const parsed = parseAdvertisedHouseInvocation(markup, tool);
        if (!parsed) {
          content += consume(markupLength);
          continue;
        }
        toolCalls.push(parsed);
        state.buffer = state.buffer.slice(markupLength);
      }
      if (final && state.buffer.length) content += consume(state.buffer.length);
      if (final) updateInvocationFenceState(state, '', true);
      return { content, toolCalls };
    },
  });
}

async function* readNdjson(response, signal, onChunk = null) {
  if (!response.body) throw new Error('Ollama response did not include a streaming body');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      if (signal.aborted) throw signal.reason ?? new Error('Ollama inference cancelled');
      const { value, done } = await reader.read();
      if (done) break;
      onChunk?.(value?.byteLength ?? 0);
      buffer += decoder.decode(value, { stream: true });
      let newline;
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line) yield JSON.parse(line);
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) yield JSON.parse(buffer.trim());
  } finally {
    try { await reader.cancel(); } catch { /* stream may already be closed */ }
    reader.releaseLock();
  }
}

/**
 * Direct local Ollama /api/chat adapter.
 *
 * The adapter performs one bounded inference request and normalizes text and
 * function-call output. It never executes tools. House Core remains responsible
 * for capability authorization and execution. Aborting the HTTP stream does
 * not provide backend-confirmed cancellation.
 */
export class OllamaInferenceAdapter {
  constructor({ baseUrl = DEFAULT_BASE_URL, think, headersTimeoutMs = process.env.HOUSE_OLLAMA_HEADERS_TIMEOUT_MS, cancelDrainTimeoutMs = process.env.HOUSE_OLLAMA_CANCEL_DRAIN_TIMEOUT_MS, fetchImpl = globalThis.fetch, dispatcher = null } = {}) {
    if (typeof fetchImpl !== 'function') throw new TypeError('Ollama adapter requires fetch');
    if (think !== undefined && typeof think !== 'boolean') {
      throw new TypeError('Ollama think option must be a boolean when provided');
    }
    this.providerId = 'ollama';
    this.contractVersion = INFERENCE_ADAPTER_CONTRACT_VERSION;
    this.baseUrl = normalizeBaseUrl(baseUrl);
    this.think = think;
    this.fetch = fetchImpl;
    this.headersTimeoutMs = normalizeTimeout(headersTimeoutMs);
    this.cancelDrainTimeoutMs = normalizeCancelDrainTimeout(cancelDrainTimeoutMs);
    this.ownsDispatcher = !dispatcher;
    this.dispatcher = dispatcher || new Agent({ headersTimeout: this.headersTimeoutMs, bodyTimeout: 0 });
    this.dispatcherClosePromise = null;
    this.visionCapabilityCache = new Map();
    this.visionCapabilityPromises = new Map();
    this.preparedRequests = new WeakSet();
    this.contextWindowCache = new Map();
  }

  /**
   * Perform provider-side checks that do not start inference. House calls this
   * before it records the durable provider-dispatch boundary.
   */
  async prepareInference(request, { signal = request?.signal } = {}) {
    if (request?.model?.provider_id !== this.providerId) {
      throw new TypeError('Ollama adapter received a preparation request for another provider');
    }
    const hasImages = request.messages.some(message => Array.isArray(message.images) && message.images.length);
    if (!hasImages) return;
    await this.#assertVisionCapable(request.model.model_id, signal);
    this.preparedRequests.add(request);
  }

  /**
   * Poll House's exact request-status endpoint independently of the stream
   * transport. Ollama's llama-server slot reclaimer may confirm idle well after
   * the HTTP client has stopped consuming the response.
   */
  async waitForBackendIdle(requestId, {
    signal,
    timeoutMs = 24 * 60 * 60 * 1000,
    initialDelayMs = 250,
    maxDelayMs = 5_000,
  } = {}) {
    if (typeof requestId !== 'string' || !requestId.trim() || requestId.length > 128) {
      throw new TypeError('Ollama backend-idle polling requires an exact request ID');
    }
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 24 * 60 * 60 * 1000) {
      throw new TypeError('Ollama backend-idle polling timeout must be between 1000ms and 24 hours');
    }
    const deadline = Date.now() + timeoutMs;
    const url = `${this.baseUrl}/api/house/inference/${encodeURIComponent(requestId)}/status`;
    let delayMs = Math.max(50, initialDelayMs);
    let notFoundSince = null;

    const pause = ms => new Promise(resolve => {
      if (signal?.aborted) return resolve(false);
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', abort);
        resolve(true);
      }, ms);
      if (signal) timer.unref?.();
      const abort = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        resolve(false);
      };
      signal?.addEventListener('abort', abort, { once: true });
    });

    while (Date.now() < deadline) {
      if (signal?.aborted) return false;
      const remaining = Math.max(1, deadline - Date.now());
      const controller = new AbortController();
      const abortFromWatcher = () => controller.abort(signal.reason ?? new Error('Backend-idle observation stopped'));
      let abortWait = null;
      let rejectTimeout = null;
      const timeoutError = new Error('Ollama status request timed out');
      // Aborting fetch alone is insufficient once a response has arrived:
      // response.json() can remain blocked on a stalled body reader that ignores
      // the AbortSignal. Race both headers and body parsing against the same
      // bounded deadline so cancellation can never wait forever on diagnostics.
      const timedOut = new Promise((_, reject) => { rejectTimeout = reject; });
      const aborted = signal ? new Promise((_, reject) => {
        abortWait = () => reject(signal.reason ?? new Error('Backend-idle observation stopped'));
        if (signal.aborted) abortWait();
        else signal.addEventListener('abort', abortWait, { once: true });
      }) : new Promise(() => {});
      signal?.addEventListener('abort', abortFromWatcher, { once: true });
      const timer = setTimeout(() => {
        controller.abort(timeoutError);
        rejectTimeout(timeoutError);
      }, Math.min(1_500, remaining));
      // Background observers must not keep an otherwise-idle process alive.
      if (signal) timer.unref?.();
      let response = null;
      const discardBody = body => {
        try { Promise.resolve(body?.cancel?.()).catch(() => {}); } catch {}
      };
      try {
        response = await Promise.race([
          this.fetch(url, {
            method: 'GET',
            headers: { accept: 'application/json' },
            signal: controller.signal,
            dispatcher: this.dispatcher,
          }),
          timedOut,
          aborted,
        ]);
        if (response.status === 404) {
          discardBody(response.body);
          notFoundSince ??= Date.now();
          // A missing request record is expected briefly before dispatch
          // reaches Ollama, but a persistent 404 means this daemon cannot
          // prove the exact request's backend state.
          if (Date.now() - notFoundSince >= 30_000) return false;
        } else if (response.ok) {
          const status = await Promise.race([response.json(), timedOut, aborted]);
          if (status?.request_id !== requestId) return false;
          notFoundSince = null;
          if (status.finished === true && status.backend_idle_confirmed === true) return true;
        } else {
          notFoundSince = null;
          discardBody(response.body);
        }
      } catch (error) {
        discardBody(response?.body);
        if (signal?.aborted) return false;
        // The status endpoint is an observation channel. Transient socket
        // errors must not erase uncertainty; retry until the bounded deadline.
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abortFromWatcher);
        if (abortWait) signal?.removeEventListener('abort', abortWait);
      }
      const waited = await pause(Math.min(delayMs, Math.max(1, deadline - Date.now())));
      if (!waited) return false;
      delayMs = Math.min(maxDelayMs, Math.ceil(delayMs * 1.6));
    }
    return false;
  }

  // Close only the connection pool created by this adapter. A dispatcher
  // supplied by an embedding caller remains under that caller's ownership.
  async close() {
    if (!this.ownsDispatcher || typeof this.dispatcher?.close !== 'function') return false;
    if (this.dispatcherClosePromise) return this.dispatcherClosePromise;
    const operation = Promise.resolve()
      .then(() => this.dispatcher.close())
      .then(() => true);
    this.dispatcherClosePromise = operation.catch(error => {
      this.dispatcherClosePromise = null;
      throw error;
    });
    return this.dispatcherClosePromise;
  }

  async #assertVisionCapable(modelId, signal = null) {
    if (signal?.aborted) throw signal.reason ?? new Error('Ollama inference preparation was cancelled');
    const cached = this.visionCapabilityCache.get(modelId);
    if (cached && Date.now() - cached.checkedAt < 5 * 60 * 1000) {
      if (!cached.vision) throw new Error(`Ollama model ${modelId} does not declare vision support. Select a vision-capable model for image input.`);
      return;
    }
    const timeoutSignal = AbortSignal.timeout(2500);
    const requestSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const response = await this.fetch(`${this.baseUrl}/api/show`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ model: modelId, verbose: false }),
      signal: requestSignal,
    });
    if (!response.ok) throw new Error(`Could not verify vision capability for Ollama model ${modelId} (HTTP ${response.status})`);
    const metadata = await response.json();
    const vision = Array.isArray(metadata.capabilities) && metadata.capabilities.includes('vision');
    this.visionCapabilityCache.set(modelId, {
      digest: cached?.digest || null,
      vision,
      capabilities: Array.isArray(metadata.capabilities) ? metadata.capabilities : [],
      checkedAt: Date.now(),
    });
    if (!vision) throw new Error(`Ollama model ${modelId} does not declare vision support. Select a vision-capable model for image input.`);
  }

  /**
   * Return the context window actually allocated to a running model.
   * Ollama's /api/ps value reflects the loaded allocation, unlike the model's
   * native context length reported by /api/show or /api/tags.
   */
  async getContextWindow(modelId) {
    if (typeof modelId !== 'string' || !modelId.trim()) return null;
    try {
      const response = await this.fetch(this.baseUrl + '/api/ps', {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(1500),
      });
      if (!response.ok) return null;
      const body = await response.json();
      if (!Array.isArray(body.models)) return null;
      const model = body.models.find(item => item?.name === modelId || item?.model === modelId);
      if (Number.isSafeInteger(model?.context_length) && model.context_length > 0) {
        this.contextWindowCache.set(modelId, model.context_length);
        return model.context_length;
      }
      // A slow capability call may let Ollama unload the model between steps.
      // Keep the last observed allocation for that model; House's daemon
      // configuration is stable for the lifetime of this adapter.
      return this.contextWindowCache.get(modelId) ?? null;
    } catch {
      // Context discovery is best-effort. The caller keeps House's conservative
      // fallback budget when Ollama cannot report the loaded allocation.
      return null;
    }
  }

  async #getModelCapabilities(model, {
    deadlineAt = Date.now() + MODEL_INSPECTION_TIMEOUT_MS,
    requestTimeoutMs = MODEL_INSPECTION_TIMEOUT_MS,
  } = {}) {
    const modelId = model?.name;
    if (typeof modelId !== 'string' || !modelId.trim()) {
      throw new TypeError('Ollama model capability inspection requires a model name');
    }
    const digest = typeof model.digest === 'string' && model.digest.trim()
      ? model.digest.trim()
      : null;
    const cached = this.visionCapabilityCache.get(modelId);
    const ageMs = cached ? Date.now() - cached.checkedAt : Number.POSITIVE_INFINITY;
    const cacheValid = Boolean(cached && ageMs >= 0 && (
      digest !== null
        ? cached.digest === digest && ageMs < MODEL_CAPABILITY_CACHE_TTL_MS
        : cached.digest == null && ageMs < MODEL_CAPABILITY_FALLBACK_TTL_MS
    ));
    if (cacheValid) return [...cached.capabilities];

    const pending = this.visionCapabilityPromises.get(modelId);
    if (pending?.digest === digest) return [...await pending.promise];

    const promise = (async () => {
      const remainingMs = deadlineAt - Date.now();
      if (remainingMs <= 0) {
        throw new Error('Ollama model capability discovery exceeded its time budget');
      }
      const response = await this.fetch(this.baseUrl + '/api/show', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ model: modelId, verbose: false }),
        signal: AbortSignal.timeout(Math.max(1, Math.min(requestTimeoutMs, remainingMs))),
      });
      if (!response.ok) throw new Error('Ollama model inspection returned HTTP ' + response.status);
      const metadata = await response.json();
      const capabilities = Array.isArray(metadata.capabilities) ? metadata.capabilities : [];
      this.visionCapabilityCache.set(modelId, {
        digest,
        vision: capabilities.includes('vision'),
        capabilities,
        checkedAt: Date.now(),
      });
      return [...capabilities];
    })();
    const entry = { digest, promise };
    this.visionCapabilityPromises.set(modelId, entry);
    try {
      return [...await promise];
    } finally {
      if (this.visionCapabilityPromises.get(modelId) === entry) {
        this.visionCapabilityPromises.delete(modelId);
      }
    }
  }

  /** Discover installed models and provider-declared capabilities without loading them. */
  async listModels() {
    const [tagsResponse, runningResponse] = await Promise.all([
      this.fetch(this.baseUrl + '/api/tags', { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(5000) }),
      this.fetch(this.baseUrl + '/api/ps', { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(5000) }).catch(() => null),
    ]);
    if (!tagsResponse.ok) throw new Error('Ollama model inventory returned HTTP ' + tagsResponse.status);
    const tags = await tagsResponse.json();
    const running = runningResponse?.ok ? await runningResponse.json() : { models: [] };
    if (!Array.isArray(tags.models)) throw new Error('Ollama model inventory returned an invalid installed-model list');
    const loaded = new Set((Array.isArray(running.models) ? running.models : []).flatMap(model => [model?.name, model?.model]).filter(Boolean));
    const profiles = [];
    const installed = tags.models.slice(0, 200);
    for (let offset = 0; offset < installed.length; offset += 4) {
      const batch = await Promise.all(installed.slice(offset, offset + 4).map(async model => {
        const modelId = model?.name;
        if (typeof modelId !== 'string' || !modelId.trim()) return null;
        try {
          const capabilities = await this.#getModelCapabilities(model, {
            deadlineAt: Date.now() + MODEL_INSPECTION_TIMEOUT_MS,
          });
          return { provider_id: this.providerId, model_id: modelId, size_bytes: Number.isFinite(model.size) ? model.size : null,
            loaded: loaded.has(modelId), capabilities };
        } catch (error) {
          return { provider_id: this.providerId, model_id: modelId, size_bytes: Number.isFinite(model.size) ? model.size : null,
            loaded: loaded.has(modelId), capabilities: [], inspection_error: error.message };
        }
      }));
      profiles.push(...batch.filter(Boolean));
    }
    return profiles.sort((left, right) => Number(right.loaded) - Number(left.loaded) ||
      (left.size_bytes ?? Number.MAX_SAFE_INTEGER) - (right.size_bytes ?? Number.MAX_SAFE_INTEGER) ||
      left.model_id.localeCompare(right.model_id));
  }

  /** Discover installed models whose provider-declared capabilities include vision. */
  async listModelsWithCapabilities() {
    return (await this.listModels()).filter(model => model.capabilities.includes('vision'));
  }

  /**
   * Find one installed model with a declared capability without inspecting the
   * entire Ollama model store. The resident's assigned model is checked first,
   * followed by loaded models and then smaller installed models. Discovery is
   * bounded by both model count and elapsed time; capability metadata is cached
   * against Ollama's immutable model digest so repeated image turns do not
   * rescan model files.
   */
  async findModelWithCapability(capability, { preferredModelId = null } = {}) {
    if (typeof capability !== 'string' || !capability.trim()) {
      throw new TypeError('Ollama model capability discovery requires a capability name');
    }
    const [tagsResponse, runningResponse] = await Promise.all([
      this.fetch(this.baseUrl + '/api/tags', {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(5000),
      }),
      this.fetch(this.baseUrl + '/api/ps', {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(5000),
      }).catch(() => null),
    ]);
    if (!tagsResponse.ok) {
      throw new Error('Ollama model inventory returned HTTP ' + tagsResponse.status);
    }
    const tags = await tagsResponse.json();
    if (!Array.isArray(tags.models)) {
      throw new Error('Ollama model inventory returned an invalid installed-model list');
    }
    const running = runningResponse?.ok ? await runningResponse.json() : { models: [] };
    const loaded = new Set((Array.isArray(running.models) ? running.models : [])
      .flatMap(model => [model?.name, model?.model]).filter(Boolean));
    const installed = tags.models.slice(0, 200).filter(model =>
      typeof model?.name === 'string' && model.name.trim()
    );
    installed.sort((left, right) => {
      const leftPreferred = left.name === preferredModelId;
      const rightPreferred = right.name === preferredModelId;
      if (leftPreferred !== rightPreferred) return leftPreferred ? -1 : 1;
      const leftLoaded = loaded.has(left.name);
      const rightLoaded = loaded.has(right.name);
      if (leftLoaded !== rightLoaded) return leftLoaded ? -1 : 1;
      const leftSize = Number.isFinite(left.size) && left.size >= 0 ? left.size : Number.MAX_SAFE_INTEGER;
      const rightSize = Number.isFinite(right.size) && right.size >= 0 ? right.size : Number.MAX_SAFE_INTEGER;
      return leftSize - rightSize || left.name.localeCompare(right.name);
    });

    const deadlineAt = Date.now() + CAPABILITY_DISCOVERY_BUDGET_MS;
    for (const model of installed.slice(0, MAX_CAPABILITY_DISCOVERY_MODELS)) {
      if (Date.now() >= deadlineAt) break;
      let capabilities;
      try {
        capabilities = await this.#getModelCapabilities(model, {
          deadlineAt,
          requestTimeoutMs: CAPABILITY_REQUEST_TIMEOUT_MS,
        });
      } catch {
        if (Date.now() >= deadlineAt) break;
        continue;
      }
      if (capabilities.includes(capability)) {
        return {
          provider_id: this.providerId,
          model_id: model.name,
          size_bytes: Number.isFinite(model.size) ? model.size : null,
          loaded: loaded.has(model.name),
          capabilities,
        };
      }
    }
    return null;
  }

  /**
   * Extend the residency of a model that is already loaded. Ollama documents
   * an empty /api/generate prompt as a load/keep-alive operation. We first
   * inspect /api/ps so a lease never cold-loads a second model merely to warm it.
   */
  async retainModel(modelId, keepAlive) {
    if (typeof modelId !== 'string' || !modelId.trim()) throw new TypeError('Ollama model ID is required');
    const validDuration = typeof keepAlive === 'string' && /^(?:\d+(ms|s|m|h))$/.test(keepAlive);
    const validSentinel = typeof keepAlive === 'number' && (keepAlive === -1 || keepAlive === 0);
    if (!validDuration && !validSentinel) {
      throw new TypeError('Ollama residency keep-alive must be numeric -1/0 or a duration string');
    }
    const inventory = await this.fetch(`${this.baseUrl}/api/ps`, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(5000),
    });
    if (!inventory.ok) throw new Error(`Ollama model inventory returned HTTP ${inventory.status}`);
    const snapshot = await inventory.json();
    const loaded = Array.isArray(snapshot.models) && snapshot.models.some(model =>
      model?.name === modelId || model?.model === modelId
    );
    if (!loaded) return { retained: false, reason: 'model_not_loaded' };
    const response = await this.fetch(`${this.baseUrl}/api/generate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      signal: AbortSignal.timeout(5000),
      body: JSON.stringify({ model: modelId, prompt: '', stream: false, keep_alive: keepAlive }),
    });
    if (!response.ok) throw new Error(`Ollama model retention returned HTTP ${response.status}`);
    return { retained: true, model: modelId, keep_alive: keepAlive };
  }

  async startInference(request, { onLifecycle } = {}) {
    if (onLifecycle !== undefined && typeof onLifecycle !== 'function') {
      throw new TypeError('Ollama lifecycle observer must be a function');
    }
    if (request.model.provider_id !== this.providerId) {
      throw new TypeError('Ollama adapter received a request for another provider');
    }
    const hasImages = request.messages.some(message => Array.isArray(message.images) && message.images.length);
    if (hasImages && !this.preparedRequests.has(request)) {
      throw new Error('Ollama image inference must pass prepareInference() before provider dispatch');
    }
    if (hasImages) this.preparedRequests.delete(request);
    const controller = new AbortController();
    const abortFromRequest = () => controller.abort(
      request.signal.reason ?? new Error('Inference cancelled by House'),
    );
    if (request.signal?.aborted) abortFromRequest();
    else request.signal?.addEventListener('abort', abortFromRequest, { once: true });

    let closed = false;
    let terminal = false;
    let streamStarted = false;
    let settleStream;
    const requestStartedAt = Date.now();
    let lastChunkAt = requestStartedAt;
    let chunkCount = 0;
    let transportClosedReported = false;
    const reportLifecycle = (phase, details = {}) => {
      try {
        onLifecycle?.(phase, Object.freeze({
          provider_id: this.providerId,
          model_id: request.model.model_id,
          ...details,
        }));
      } catch { /* diagnostics must never change inference outcomes */ }
    };
    const reportTransportClosed = () => {
      if (transportClosedReported) return;
      transportClosedReported = true;
      reportLifecycle('closed', {
        elapsed_ms: Date.now() - requestStartedAt,
        response_headers_received: responseHeadersReceived,
        stream_chunks: chunkCount,
      });
    };
    let responseHeadersReceived = false;
    const streamSettled = new Promise(resolve => { settleStream = resolve; });
    // Start the HTTP request at startInference(), which is the broker's
    // explicit dispatch boundary. The async event stream consumes this promise.
    const messages = normalizeOllamaMessages(request.messages).map(message => {
      if (message.role === 'assistant' && message.tool_calls) {
        return {
          role: 'assistant',
          content: message.content,
          tool_calls: message.tool_calls.map(call => ({
            function: { name: call.name, arguments: call.arguments },
          })),
        };
      }
      if (message.role === 'tool') {
        return { role: 'tool', content: message.content, tool_name: message.name };
      }
      return {
        role: message.role,
        content: message.content,
        ...(message.images ? {
          images: message.images.map(image => image.slice(image.indexOf(',') + 1)),
        } : {}),
      };
    });
    const body = {
      model: request.model.model_id,
      messages,
      stream: true,
      options: mapOptions(request.options),
      ...(request.options.keep_alive !== undefined ? { keep_alive: request.options.keep_alive } : {}),
    };
    if (request.tools?.length) body.tools = request.tools;
    if (request.response_format !== undefined) body.format = request.response_format;
    const thinking = request.thinking ?? this.think;
    if (thinking !== undefined) body.think = thinking;
    const thinkingMode = thinking === undefined ? 'model_default' : thinking ? 'enabled' : 'disabled';
    reportLifecycle('request_started', {
      keep_alive: request.options.keep_alive ?? null,
      thinking_mode: thinkingMode,
    });
    const responsePromise = this.fetch(`${this.baseUrl}/api/chat`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/x-ndjson',
        'X-House-Inference-ID': request.request_id,
      },
      signal: controller.signal,
      dispatcher: this.dispatcher,
      body: JSON.stringify(body),
    });
    // The stream below will observe and normalize any rejection.
    responsePromise.catch(() => {});
    const events = (async function* () {
      streamStarted = true;
      let sequence = 1;
      const invocationMarkupParser = createAdvertisedHouseInvocationStreamParser(request.tools);
      const qwenToolCallParser = createQwenHouseToolCallStreamParser();
      let sawThinking = false;
      let sawContent = false;
      let firstContentAt = null;
      let sawToolCall = false;
      let toolCallIndex = 0;
      const emit = (type, data) => event(request.request_id, sequence++, type, data);
      try {
        const response = await responsePromise;
        responseHeadersReceived = true;
        reportLifecycle('response_headers', {
          status: response.status,
          content_type: response.headers?.get?.('content-type') || null,
          elapsed_ms: Date.now() - requestStartedAt,
        });

        if (!response.ok) {
          let detail = `Ollama returned HTTP ${response.status}`;
          try {
            const body = await response.json();
            if (typeof body.error === 'string') detail = body.error;
          } catch { /* keep status-derived detail */ }
          terminal = true;
          const gpuFailure = gpuOutOfMemoryFailure(detail);
          if (gpuFailure) {
            reportLifecycle('gpu_oom_detected', gpuFailure.diagnostics);
            yield emit('failed', gpuFailure);
            return;
          }
          const contextWindowFailure = isContextWindowFailure(detail);
          const chatTemplateFailure = isChatTemplateFailure(detail);
          yield emit('failed', {
            code: contextWindowFailure ? 'inference_context_window_exceeded'
              : chatTemplateFailure ? 'ollama_chat_template_error' : `ollama_http_${response.status}`,
            message: detail,
            // A deterministic Jinja/template rendering failure cannot improve
            // by replaying the same request. Do not spend the turn's bounded
            // stream-resume budget retrying it.
            retryable: !contextWindowFailure && !chatTemplateFailure &&
              (response.status === 429 || response.status >= 500),
          });
          return;
        }

        for await (const chunk of readNdjson(response, controller.signal, byteCount => {
          const now = Date.now();
          chunkCount += 1;
          reportLifecycle('stream_chunk', {
            chunk_index: chunkCount,
            byte_count: byteCount,
            gap_ms: now - lastChunkAt,
            elapsed_ms: now - requestStartedAt,
          });
          lastChunkAt = now;
        })) {
          if (typeof chunk.error === 'string') {
            terminal = true;
            const gpuFailure = gpuOutOfMemoryFailure(chunk.error);
            if (gpuFailure) {
              reportLifecycle('gpu_oom_detected', gpuFailure.diagnostics);
              yield emit('failed', gpuFailure);
              return;
            }
            const chatTemplateFailure = isChatTemplateFailure(chunk.error);
            yield emit('failed', {
              code: isContextWindowFailure(chunk.error) ? 'inference_context_window_exceeded'
                : chatTemplateFailure ? 'ollama_chat_template_error' : 'ollama_stream_error',
              message: chunk.error,
              retryable: !chatTemplateFailure && isQwenXmlToolCallParseFailure(chunk.error),
            });
            return;
          }
          if (typeof chunk.message?.thinking === 'string' && chunk.message.thinking.length) {
            sawThinking = true;
            // Signal activity without forwarding private reasoning text.
            yield emit('activity', { kind: 'thinking' });
          }
          const text = chunk.message?.content;
          const recoveredInvocations = invocationMarkupParser.push(
            typeof text === 'string' ? text : '', chunk.done === true,
          );
          const recoveredQwenCalls = qwenToolCallParser.push(
            recoveredInvocations.content, chunk.done === true,
          );
          const contentText = recoveredQwenCalls.content;
          if (typeof contentText === 'string' && contentText.length) {
            if (!sawContent) {
              firstContentAt = Date.now();
              reportLifecycle('first_content', {
                elapsed_ms: firstContentAt - requestStartedAt,
                chunk_index: chunkCount,
              });
            }
            sawContent = true;
            yield emit('content.delta', { text: contentText });
          }
          const nativeToolCalls = Array.isArray(chunk.message?.tool_calls)
            ? chunk.message.tool_calls : [];
          const priorToolCalls = [
            ...nativeToolCalls,
            ...(recoveredInvocations.toolCalls || []).map(call => ({
              function: { name: call.name, arguments: call.arguments },
            })),
          ];
          const priorToolCallSignatures = new Set(priorToolCalls.map(call =>
            toolCallSignature(call?.function?.name, call?.function?.arguments),
          ).filter(Boolean));
          const recoveredQwenToolCalls = recoveredQwenCalls.toolCalls
            .filter(call => !priorToolCallSignatures.has(
              toolCallSignature(call.name, call.arguments),
            ))
            .map(call => ({ function: { name: call.name, arguments: call.arguments } }));
          const toolCalls = [
            ...nativeToolCalls,
            ...(recoveredInvocations.toolCalls || []).map(call => ({
              function: { name: call.name, arguments: call.arguments },
            })),
            ...recoveredQwenToolCalls,
          ];
          if (toolCalls.length > 0) {
            for (const call of toolCalls) {
              const name = call?.function?.name;
              const args = call?.function?.arguments ?? {};
              if (typeof name !== 'string' || !name.trim() ||
                  !args || typeof args !== 'object' || Array.isArray(args)) {
                terminal = true;
                yield emit('failed', {
                  code: 'ollama_invalid_tool_call',
                  message: 'Ollama returned a malformed function call.',
                  retryable: false,
                });
                return;
              }
              sawToolCall = true;
              yield emit('tool.call', {
                id: typeof call.id === 'string' && call.id.trim()
                  ? call.id
                  : `ollama-${request.request_id}-tool-${toolCallIndex}`,
                name,
                arguments: args,
              });
              toolCallIndex += 1;
            }
          }
          if (chunk.done === true) {
            const finishReason = typeof chunk.done_reason === 'string'
              ? chunk.done_reason.trim().toLowerCase() : '';
            // Ollama can exhaust num_predict while producing only its separate
            // thinking field. That is a valid bounded segment, not an empty
            // provider failure: House can continue from the same logical turn.
            const endedByLength = finishReason === 'length';
            if (!sawContent && !sawToolCall && !endedByLength) {
              terminal = true;
              // Ollama has definitively closed this generation, but supplied no
              // assistant-visible answer or tool call. No output/action from this
              // segment was committed, so House can safely retry it within the
              // resident turn's existing bounded recovery policy.
              yield emit('failed', {
                code: 'ollama_empty_response',
                message: sawThinking
                  ? 'Ollama completed with thinking output but no assistant content.'
                  : 'Ollama completed without assistant content.',
                retryable: true,
                diagnostics: {
                  model: request.model.model_id,
                  done_reason: typeof chunk.done_reason === 'string' ? chunk.done_reason : null,
                  prompt_eval_count: Number.isSafeInteger(chunk.prompt_eval_count) ? chunk.prompt_eval_count : null,
                  eval_count: Number.isSafeInteger(chunk.eval_count) ? chunk.eval_count : null,
                  total_duration: Number.isSafeInteger(chunk.total_duration) ? chunk.total_duration : null,
                  load_duration: Number.isSafeInteger(chunk.load_duration) ? chunk.load_duration : null,
                  prompt_eval_duration: Number.isSafeInteger(chunk.prompt_eval_duration) ? chunk.prompt_eval_duration : null,
                  eval_duration: Number.isSafeInteger(chunk.eval_duration) ? chunk.eval_duration : null,
                  saw_thinking: sawThinking,
                  saw_content: sawContent,
                  saw_tool_call: sawToolCall,
                },
              });
              return;
            }
            const generationMetrics = ollamaGenerationMetrics(chunk);
            if (Object.values(generationMetrics).some(value => value !== null)) {
              // Operational telemetry only; never expose raw provider frames.
              reportLifecycle('generation_metrics', generationMetrics);
            }
            const usage = {};
            if (generationMetrics.prompt_eval_count !== null) usage.input_tokens = generationMetrics.prompt_eval_count;
            if (generationMetrics.eval_count !== null) usage.output_tokens = generationMetrics.eval_count;
            if (usage.input_tokens !== undefined && usage.output_tokens !== undefined) {
              usage.total_tokens = usage.input_tokens + usage.output_tokens;
            }
            // Keep the resident-facing event provider-neutral. Ollama's raw
            // nanosecond phase metrics remain in lifecycle diagnostics only.
            if (generationMetrics.total_duration_ns !== null) {
              usage.duration_ms = generationMetrics.total_duration_ns / 1e6;
            }
            if (firstContentAt !== null) {
              usage.time_to_first_content_ms = firstContentAt - requestStartedAt;
            }
            if (Object.keys(usage).length) yield emit('usage', usage);
            terminal = true;
            yield emit('completed', { finish_reason: typeof chunk.done_reason === 'string' ? chunk.done_reason : 'stop' });
            return;
          }
        }

        if (!terminal) {
          terminal = true;
          yield emit('failed', {
            code: 'ollama_stream_ended',
            message: 'Ollama stream ended without a terminal completion event',
            retryable: true,
          });
        }
      } catch (error) {
        if (controller.signal.aborted) throw error;
        const cause = error && typeof error.cause === 'object' ? error.cause : null;
        reportLifecycle('failed', {
          error_name: typeof error?.name === 'string' ? error.name.slice(0, 100) : null,
          error_code: typeof error?.code === 'string' ? error.code.slice(0, 100) : null,
          cause_name: typeof cause?.name === 'string' ? cause.name.slice(0, 100) : null,
          cause_code: typeof cause?.code === 'string' ? cause.code.slice(0, 100) : null,
          elapsed_ms: Date.now() - requestStartedAt,
          response_headers_received: responseHeadersReceived,
          stream_chunks: chunkCount,
        });
        terminal = true;
        const transportMessage = [
          error instanceof Error ? error.message : String(error),
          typeof cause?.message === 'string' ? cause.message : '',
        ].filter(Boolean).join(' | ');
        const gpuFailure = gpuOutOfMemoryFailure(transportMessage);
        if (gpuFailure) {
          reportLifecycle('gpu_oom_detected', gpuFailure.diagnostics);
          yield emit('failed', gpuFailure);
          return;
        }
        yield emit('failed', {
          code: 'ollama_transport_error',
          message: error instanceof Error ? error.message : String(error),
          retryable: true,
          diagnostics: {
            model: request.model.model_id,
            error_name: typeof error?.name === 'string' ? error.name.slice(0, 100) : null,
            error_code: typeof error?.code === 'string' ? error.code.slice(0, 100) : null,
            cause_name: typeof cause?.name === 'string' ? cause.name.slice(0, 100) : null,
            cause_code: typeof cause?.code === 'string' ? cause.code.slice(0, 100) : null,
            cause_message: typeof cause?.message === 'string' ? cause.message.slice(0, 500) : null,
          },
        });
      } finally {
        request.signal?.removeEventListener('abort', abortFromRequest);
        reportTransportClosed();
        settleStream();
      }
    })();

    let transportClosePromise = null;
    const cancelDrainTimeoutMs = this.cancelDrainTimeoutMs;
    const confirmBackendIdle = async () => {
      const confirmed = await this.waitForBackendIdle(request.request_id, {
        timeoutMs: this.cancelDrainTimeoutMs,
        initialDelayMs: 100,
        maxDelayMs: 500,
      });
      reportLifecycle(confirmed ? 'backend_idle_confirmed' : 'backend_idle_unconfirmed', {
        timeout_ms: this.cancelDrainTimeoutMs,
      });
      return confirmed;
    };

    const waitForTransportClose = () => {
      if (transportClosePromise) return transportClosePromise;
      transportClosePromise = (async () => {
        const withinDrainDeadline = async promise => {
          let timer = null;
          try {
            return await Promise.race([
              Promise.resolve(promise).then(value => ({ settled: true, value })),
              new Promise(resolve => {
                timer = setTimeout(() => resolve({ settled: false, value: null }), this.cancelDrainTimeoutMs);
              }),
            ]);
          } finally {
            if (timer) clearTimeout(timer);
          }
        };

        if (streamStarted) {
          // A provider/body reader can fail to unwind even after its AbortSignal
          // fires. Bound this wait so the broker can durably mark the outcome
          // uncertain and release its House admission permit instead of hanging
          // the entire resident lane forever.
          const drained = await withinDrainDeadline(streamSettled);
          if (!drained.settled) {
            reportLifecycle('transport_close_unconfirmed', {
              timeout_ms: this.cancelDrainTimeoutMs,
              stream_started: true,
            });
            return false;
          }
          reportTransportClosed();
          return true;
        }

        // A handle can be closed before its event iterator is first consumed.
        // Bound both fetch-header wait and body cancellation.
        const responseResult = await withinDrainDeadline(responsePromise);
        if (!responseResult.settled) {
          reportLifecycle('transport_close_unconfirmed', {
            timeout_ms: this.cancelDrainTimeoutMs,
            stream_started: false,
            phase: 'response_headers',
          });
          return false;
        }
        try {
          const cancelResult = responseResult.value?.body?.cancel?.();
          if (cancelResult) {
            const bodyResult = await withinDrainDeadline(cancelResult);
            if (!bodyResult.settled) {
              reportLifecycle('transport_close_unconfirmed', {
                timeout_ms: this.cancelDrainTimeoutMs,
                stream_started: false,
                phase: 'response_body_cancel',
              });
              return false;
            }
          }
        } catch {
          // Aborted fetches and already-closed bodies are expected here.
        }
        reportTransportClosed();
        return true;
      })();
      return transportClosePromise;
    };

    return {
      events,
      async cancel() {
        if (!controller.signal.aborted) controller.abort(new Error('Ollama stream transport interrupted'));
        // The exact-slot status endpoint is independent of the response body.
        // Observe both concurrently: a hung local reader must not prevent House
        // from receiving positive proof that llama-server has stopped.
        const [transportClosed, backendIdle] = await Promise.all([
          waitForTransportClose(),
          confirmBackendIdle(),
        ]);
        if (!transportClosed) {
          reportLifecycle('transport_close_unconfirmed', {
            timeout_ms: cancelDrainTimeoutMs,
            stream_started: streamStarted,
          });
        }
        return backendIdle;
      },
      waitForBackendIdle: options => this.waitForBackendIdle(request.request_id, options),
      async close() {
        if (closed) return false;
        closed = true;
        if (!terminal && !controller.signal.aborted) controller.abort(new Error('Ollama stream closed'));
        const transportClosed = await waitForTransportClose();
        request.signal?.removeEventListener('abort', abortFromRequest);
        return transportClosed;
      },
    };
  }
}

export { mapOptions as mapOllamaInferenceOptions };
