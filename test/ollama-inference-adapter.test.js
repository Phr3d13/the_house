import test from 'node:test';
import assert from 'node:assert/strict';
import { OllamaInferenceAdapter, mapOllamaInferenceOptions } from '../src/inference/ollama-adapter.js';
import { compactCompletedToolHistory } from '../src/runtime/context-compaction.js';
import { InferenceScheduler } from '../src/inference/inference-scheduler.js';
import { HouseInferenceBroker } from '../src/inference/inference-broker.js';
import { ModelResidencyManager } from '../src/inference/model-residency-manager.js';

const request = (overrides = {}) => ({
  request_id: 'ollama-1',
  turn_id: 'turn-1',
  resident_id: 'resident-1',
  model: { provider_id: 'ollama', model_id: 'qwen3:4b' },
  messages: [{ role: 'system', content: 'Be concise.' }, { role: 'user', content: 'Hello' }],
  options: { temperature: 0.2, top_p: 0.8, max_output_tokens: 64, stop: ['END'] },
  ...overrides,
});

function ndjsonResponse(chunks, status = 200) {
  const body = chunks.map(chunk => JSON.stringify(chunk)).join('\n') + '\n';
  return new Response(body, {
    status,
    headers: { 'content-type': 'application/x-ndjson' },
  });
}

test('Ollama adapter maps normalized requests to local /api/chat and emits normalized events', async () => {
  let called;
  const adapter = new OllamaInferenceAdapter({
    fetchImpl: async (url, options) => {
      called = { url, options };
      return ndjsonResponse([
        { message: { role: 'assistant', content: 'Hello ' }, done: false },
        { message: { role: 'assistant', content: 'there.' }, done: false },
        { done: true, done_reason: 'stop', prompt_eval_count: 12, eval_count: 3 },
      ]);
    },
  });
  const broker = new HouseInferenceBroker({
    scheduler: new InferenceScheduler(),
    adapters: [adapter],
  });
  const result = await broker.execute(request());
  assert.equal(called.url, 'http://127.0.0.1:11434/api/chat');
  assert.equal(called.options.method, 'POST');
  const body = JSON.parse(called.options.body);
  assert.equal(body.model, 'qwen3:4b');
  assert.equal(body.stream, true);
  assert.equal(body.think, undefined);
  assert.deepEqual(body.options, { temperature: 0.2, top_p: 0.8, num_predict: 64, stop: ['END'] });
  assert.deepEqual(result.events.map(item => item.type), ['content.delta', 'content.delta', 'usage', 'completed']);
  assert.equal(result.events[0].data.text, 'Hello ');
  assert.equal(result.events[2].data.input_tokens, 12);
  assert.equal(result.events[2].data.output_tokens, 3);
  assert.equal(result.events[2].data.total_tokens, 15);
  assert.equal(Number.isFinite(result.events[2].data.time_to_first_content_ms), true);
  assert.equal(result.events[2].data.duration_ms, undefined);
});

test('Ollama coalesces system guidance into one leading message for strict chat templates', async () => {
  let body;
  const adapter = new OllamaInferenceAdapter({
    fetchImpl: async (_url, options) => {
      body = JSON.parse(options.body);
      return ndjsonResponse([
        { message: { role: 'assistant', content: 'Resumed.' }, done: false },
        { done: true, done_reason: 'stop' },
      ]);
    },
  });
  const broker = new HouseInferenceBroker({
    scheduler: new InferenceScheduler(),
    adapters: [adapter],
  });
  const messages = [
    { role: 'system', content: 'Resident system prompt.' },
    { role: 'system', content: 'House-provided context.' },
    { role: 'user', content: 'Inspect the project.' },
    { role: 'assistant', content: 'I started the inspection.' },
    { role: 'system', content: 'HOUSE INFERENCE STREAM RESUMPTION: Continue without repeating.' },
  ];

  await broker.execute(request({ messages }));

  assert.deepEqual(body.messages, [
    {
      role: 'system',
      content: [
        'Resident system prompt.',
        'House-provided context.',
        'HOUSE INFERENCE STREAM RESUMPTION: Continue without repeating.',
      ].join('\n\n'),
    },
    { role: 'user', content: 'Inspect the project.' },
    { role: 'assistant', content: 'I started the inspection.' },
  ]);
  assert.equal(body.messages.filter(message => message.role === 'system').length, 1,
    'strict templates receive exactly one leading system message');
});

test('Ollama does not retry deterministic Jinja template errors returned as HTTP 500', async () => {
  const adapter = new OllamaInferenceAdapter({
    fetchImpl: async () => new Response(JSON.stringify({
      error: 'Jinja Exception: System message must be at the beginning.',
    }), {
      status: 500,
      headers: { 'content-type': 'application/json' },
    }),
  });
  const broker = new HouseInferenceBroker({
    scheduler: new InferenceScheduler(),
    adapters: [adapter],
  });

  await assert.rejects(() => broker.execute(request()), error => {
    assert.equal(error.code, 'ollama_chat_template_error');
    assert.equal(error.retryable, false);
    assert.match(error.message, /System message must be at the beginning/);
    return true;
  });
});

test('Ollama still marks transient HTTP 500 errors as retryable', async () => {
  const adapter = new OllamaInferenceAdapter({
    fetchImpl: async () => new Response(JSON.stringify({
      error: 'temporary internal server failure',
    }), {
      status: 500,
      headers: { 'content-type': 'application/json' },
    }),
  });
  const broker = new HouseInferenceBroker({
    scheduler: new InferenceScheduler(),
    adapters: [adapter],
  });

  await assert.rejects(() => broker.execute(request()), error => {
    assert.equal(error.code, 'ollama_http_500');
    assert.equal(error.retryable, true);
    return true;
  });
});

test('Ollama receives a valid terminal message sequence after context-overflow compaction', async () => {
  const toolExchange = (id, result) => [
    {
      role: 'assistant',
      content: '',
      tool_calls: [{ id, name: 'house_web_read', arguments: { url: 'https://example.test' } }],
    },
    {
      role: 'tool',
      tool_call_id: id,
      name: 'house_web_read',
      content: JSON.stringify({ success: true, data: { content: result } }),
    },
  ];
  const compaction = compactCompletedToolHistory([
    { role: 'system', content: 'Resident policy.' },
    { role: 'user', content: 'Review the completed research and answer.' },
    ...toolExchange('read-1', 'first result '.repeat(500)),
    ...toolExchange('read-2', 'second result '.repeat(500)),
  ], { maxChars: 1000, preserveRecentMessages: 0 });

  assert.equal(compaction.compacted_groups, 2);

  let body;
  const adapter = new OllamaInferenceAdapter({
    fetchImpl: async (_url, options) => {
      body = JSON.parse(options.body);
      return ndjsonResponse([
        { message: { role: 'assistant', content: 'Recovered.' }, done: false },
        { done: true, done_reason: 'stop' },
      ]);
    },
  });
  const broker = new HouseInferenceBroker({
    scheduler: new InferenceScheduler(),
    adapters: [adapter],
  });

  await broker.execute(request({ messages: compaction.messages }));

  assert.equal(body.messages[0].role, 'system',
    'compacted tool history is internal system context, not assistant dialogue');
  assert.equal(body.messages.filter(message => message.role === 'assistant').length, 0,
    'compaction must not manufacture assistant messages');
  assert.equal((body.messages[0].content.match(/Historical result reference for house_web_read/g) || []).length, 2,
    'the leading internal context retains both compacted tool-result summaries');
});

test('Ollama recovers an unadvertised Qwen House tool call for House authorization', async () => {
  const rawToolCall = '<tool_call>{"name":"house_list_memories","arguments":{"limit":5}}</tool_call>';
  let requestBody;
  const adapter = new OllamaInferenceAdapter({
    fetchImpl: async (_url, options) => {
      requestBody = JSON.parse(options.body);
      return ndjsonResponse([{
        message: { role: 'assistant', content: rawToolCall },
        done: true,
        done_reason: 'stop',
        prompt_eval_count: 4513,
        eval_count: 22,
      }]);
    },
  });
  const broker = new HouseInferenceBroker({
    scheduler: new InferenceScheduler(),
    adapters: [adapter],
  });
  const result = await broker.execute(request({
    model: { provider_id: 'ollama', model_id: 'qwen3:0.6b' },
    tools: [{
      type: 'function',
      function: {
        name: 'house_tool_catalog',
        description: 'Acquire enabled House tools.',
        parameters: { type: 'object', properties: { action: { type: 'string' } } },
      },
    }],
  }));

  assert.deepEqual(requestBody.tools.map(tool => tool.function.name), ['house_tool_catalog']);
  assert.deepEqual(result.events.map(item => item.type), ['tool.call', 'usage', 'completed']);
  assert.equal(result.events[0].data.name, 'house_list_memories');
  assert.deepEqual(result.events[0].data.arguments, { limit: 5 });
  assert.equal(result.events.some(item => item.type === 'content.delta'), false,
    'a recovered tool call must not leak as raw XML assistant text');
});


test('Ollama recovers advertised House invocation markup without leaking it as assistant text', async () => {
  const rawInvocation = [
    '<invoke name="house_manage_interrupted_work">',
    '<parameter name="action">resume</parameter>',
    '<parameter name="checkpoint_id">checkpoint-123</parameter>',
    '</invoke>',
  ].join('\n');
  const adapter = new OllamaInferenceAdapter({
    fetchImpl: async () => ndjsonResponse([{
      message: { role: 'assistant', content: 'I am resuming the checkpoint.\n' + rawInvocation },
      done: true,
      done_reason: 'stop',
      prompt_eval_count: 100,
      eval_count: 20,
    }]),
  });
  const broker = new HouseInferenceBroker({
    scheduler: new InferenceScheduler(),
    adapters: [adapter],
  });
  const result = await broker.execute(request({
    tools: [{
      type: 'function',
      function: {
        name: 'house_manage_interrupted_work',
        description: 'Manage interrupted work.',
        parameters: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['resume', 'inspect'] },
            checkpoint_id: { type: 'string' },
          },
          required: ['action', 'checkpoint_id'],
          additionalProperties: false,
        },
      },
    }],
  }));

  assert.deepEqual(result.events.map(item => item.type), ['content.delta', 'tool.call', 'usage', 'completed']);
  assert.equal(result.events[0].data.text, 'I am resuming the checkpoint.\n');
  assert.equal(result.events[1].data.name, 'house_manage_interrupted_work');
  assert.deepEqual(result.events[1].data.arguments, {
    action: 'resume',
    checkpoint_id: 'checkpoint-123',
  });
  assert.equal(result.events.some(item => item.data?.text?.includes('<invoke')), false);
});

test('Ollama buffers advertised House invocation markup when tags and parameters span stream chunks', async () => {
  const adapter = new OllamaInferenceAdapter({
    fetchImpl: async () => ndjsonResponse([
      { message: { role: 'assistant', content: 'Resuming the saved work.\n<inv' }, done: false },
      { message: { role: 'assistant', content: 'oke name="house_manage_interrupted_work">\n<parameter name="action">re' }, done: false },
      { message: { role: 'assistant', content: 'sume</parameter>\n<parameter name="checkpoint_id">checkpoint-456</parameter>\n</inv' }, done: false },
      { message: { role: 'assistant', content: 'oke>' }, done: true, done_reason: 'stop' },
    ]),
  });
  const broker = new HouseInferenceBroker({
    scheduler: new InferenceScheduler(),
    adapters: [adapter],
  });
  const result = await broker.execute(request({
    tools: [{
      type: 'function',
      function: {
        name: 'house_manage_interrupted_work',
        description: 'Manage interrupted work.',
        parameters: {
          type: 'object',
          properties: {
            action: { type: 'string' },
            checkpoint_id: { type: 'string' },
          },
          required: ['action', 'checkpoint_id'],
          additionalProperties: false,
        },
      },
    }],
  }));

  assert.deepEqual(result.events.map(item => item.type), ['content.delta', 'tool.call', 'usage', 'completed']);
  assert.equal(result.events[0].data.text, 'Resuming the saved work.\n');
  assert.equal(result.events[1].data.name, 'house_manage_interrupted_work');
  assert.deepEqual(result.events[1].data.arguments, {
    action: 'resume',
    checkpoint_id: 'checkpoint-456',
  });
});

test('Ollama leaves unadvertised or code-fenced invocation markup as ordinary assistant content', async () => {
  const unadvertised = [
    '<invoke name="house_manage_interrupted_work">',
    '<parameter name="action">resume</parameter>',
    '</invoke>',
  ].join('\n');
  const fenced = [
    '\`\`\`xml',
    '<invoke name="house_other_tool">',
    '<parameter name="action">resume</parameter>',
    '</invoke>',
    '\`\`\`',
  ].join('\n');
  const rawText = 'Example not available as a tool:\n' + unadvertised + '\n' + fenced;
  const adapter = new OllamaInferenceAdapter({
    fetchImpl: async () => ndjsonResponse([{
      message: { role: 'assistant', content: rawText },
      done: true,
      done_reason: 'stop',
    }]),
  });
  const broker = new HouseInferenceBroker({
    scheduler: new InferenceScheduler(),
    adapters: [adapter],
  });
  const result = await broker.execute(request({
    tools: [{
      type: 'function',
      function: {
        name: 'house_other_tool',
        description: 'A different tool.',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
      },
    }],
  }));

  assert.deepEqual(result.events.map(item => item.type), ['content.delta', 'usage', 'completed']);
  assert.equal(result.events[0].data.text, rawText);
});

test('Ollama recovers raw Qwen tagged output for advertised House tools instead of leaking assistant text', async () => {
  const rawToolCall = '<tool_call>{"name":"house_search_memories","arguments":{"query":"sleep"}}</tool_call>';
  const adapter = new OllamaInferenceAdapter({
    fetchImpl: async () => ndjsonResponse([{
      message: { role: 'assistant', content: rawToolCall },
      done: true,
      done_reason: 'stop',
      prompt_eval_count: 100,
      eval_count: 18,
    }]),
  });
  const broker = new HouseInferenceBroker({
    scheduler: new InferenceScheduler(),
    adapters: [adapter],
  });
  const result = await broker.execute(request({
    model: { provider_id: 'ollama', model_id: 'qwen3:0.6b' },
    tools: [{
      type: 'function',
      function: {
        name: 'house_search_memories',
        description: 'Search resident memories.',
        parameters: { type: 'object', properties: { query: { type: 'string' } } },
      },
    }],
  }));

  assert.deepEqual(result.events.map(item => item.type), ['tool.call', 'usage', 'completed']);
  assert.equal(result.events[0].data.name, 'house_search_memories');
  assert.deepEqual(result.events[0].data.arguments, { query: 'sleep' });
  assert.equal(result.events.some(item => item.type === 'content.delta'), false,
    'raw Qwen control markup must never be surfaced as assistant content');
});

test('Ollama buffers raw Qwen House tool-call markup split across stream chunks', async () => {
  const adapter = new OllamaInferenceAdapter({
    fetchImpl: async () => ndjsonResponse([
      { message: { role: 'assistant', content: 'I am checking the URL. <tool_ca' }, done: false },
      { message: { role: 'assistant', content: 'll>{"name":"house_web_read","arguments":{"url":"https://example.test"}}' }, done: false },
      { message: { role: 'assistant', content: '</tool_call>' }, done: true, done_reason: 'stop' },
    ]),
  });
  const broker = new HouseInferenceBroker({
    scheduler: new InferenceScheduler(),
    adapters: [adapter],
  });
  const result = await broker.execute(request({
    tools: [{
      type: 'function',
      function: {
        name: 'house_web_read',
        description: 'Read a web page.',
        parameters: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
      },
    }],
  }));

  assert.deepEqual(result.events.map(item => item.type), [
    'content.delta', 'tool.call', 'usage', 'completed',
  ]);
  assert.equal(result.events[0].data.text, 'I am checking the URL. ');
  assert.equal(result.events[1].data.name, 'house_web_read');
  assert.deepEqual(result.events[1].data.arguments, { url: 'https://example.test' });
  assert.equal(result.events.some(item => item.data?.text?.includes('<tool_call')), false);
});

test('Ollama does not execute the same Qwen call twice when Ollama also reports a native tool call', async () => {
  const taggedArgs = { url: 'https://example.test', depth: 2 };
  const nativeArgs = { depth: 2, url: 'https://example.test' };
  const rawToolCall = '<tool_call>' + JSON.stringify({
    name: 'house_web_read', arguments: taggedArgs,
  }) + '</tool_call>';
  const adapter = new OllamaInferenceAdapter({
    fetchImpl: async () => ndjsonResponse([{
      message: {
        role: 'assistant',
        content: rawToolCall,
        tool_calls: [{ function: { name: 'house_web_read', arguments: nativeArgs } }],
      },
      done: true,
      done_reason: 'stop',
    }]),
  });
  const broker = new HouseInferenceBroker({
    scheduler: new InferenceScheduler(),
    adapters: [adapter],
  });
  const result = await broker.execute(request({
    tools: [{
      type: 'function',
      function: {
        name: 'house_web_read',
        description: 'Read a web page.',
        parameters: { type: 'object', properties: { url: { type: 'string' } } },
      },
    }],
  }));

  assert.equal(result.events.filter(item => item.type === 'tool.call').length, 1);
  assert.equal(result.events.some(item => item.type === 'content.delta'), false);
});

test('Ollama leaves raw Qwen tool-call examples inside Markdown fences as assistant content', async () => {
  const fenced = [
    '```xml',
    '<tool_call>{"name":"house_web_read","arguments":{"url":"https://example.test"}}</tool_call>',
    '```',
  ].join('\n');
  const adapter = new OllamaInferenceAdapter({
    fetchImpl: async () => ndjsonResponse([{
      message: { role: 'assistant', content: fenced },
      done: true,
      done_reason: 'stop',
    }]),
  });
  const broker = new HouseInferenceBroker({
    scheduler: new InferenceScheduler(),
    adapters: [adapter],
  });
  const result = await broker.execute(request({
    tools: [{
      type: 'function',
      function: {
        name: 'house_web_read',
        description: 'Read a web page.',
        parameters: { type: 'object', properties: { url: { type: 'string' } } },
      },
    }],
  }));

  assert.deepEqual(result.events.map(item => item.type), ['content.delta', 'usage', 'completed']);
  assert.equal(result.events[0].data.text, fenced);
  assert.equal(result.events.some(item => item.type === 'tool.call'), false,
    'documentation examples are not executable tool calls');
});

test('Ollama starts the HTTP request at startInference, before stream consumption', async () => {
  let fetchStarted = false;
  const adapter = new OllamaInferenceAdapter({
    fetchImpl: async () => {
      fetchStarted = true;
      return ndjsonResponse([
        { message: { role: 'assistant', content: 'Started eagerly.' }, done: false },
        { done: true, done_reason: 'stop', prompt_eval_count: 1, eval_count: 2 },
      ]);
    },
  });
  const handle = await adapter.startInference(request());
  assert.equal(fetchStarted, true);
  const events = [];
  for await (const item of handle.events) events.push(item);
  assert.deepEqual(events.map(item => item.type), ['content.delta', 'usage', 'completed']);
  await handle.close();
});

test('Ollama context discovery uses and retains the active allocation reported by /api/ps', async () => {
  let calls = 0;
  const adapter = new OllamaInferenceAdapter({
    fetchImpl: async url => {
      assert.equal(url, 'http://127.0.0.1:11434/api/ps');
      calls += 1;
      return new Response(JSON.stringify({ models: calls === 1 ? [
        { name: 'qwen3:4b', model: 'qwen3:4b', context_length: 32768 },
      ] : [] }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  assert.equal(await adapter.getContextWindow('qwen3:4b'), 32768);
  assert.equal(await adapter.getContextWindow('qwen3:4b'), 32768, 'a slow tool may let Ollama unload the model between steps');
  assert.equal(await adapter.getContextWindow('gemma3:4b'), null);
});

test('Ollama context-window HTTP failures get a distinct non-retryable classification', async () => {
  const adapter = new OllamaInferenceAdapter({
    fetchImpl: async () => new Response(JSON.stringify({
      error: 'the input length and num_predict exceed the context limit',
    }), { status: 400, headers: { 'content-type': 'application/json' } }),
  });
  const broker = new HouseInferenceBroker({ scheduler: new InferenceScheduler(), adapters: [adapter] });
  await assert.rejects(broker.execute(request()), error =>
    error.code === 'inference_context_window_exceeded' &&
    /context limit/.test(error.message) &&
    error.retryable === false,
  );
});

test('Ollama adapter translates HTTP errors into normalized failures', async () => {
  const adapter = new OllamaInferenceAdapter({
    fetchImpl: async () => new Response(JSON.stringify({ error: 'model not found' }), {
      status: 404, headers: { 'content-type': 'application/json' },
    }),
  });
  const broker = new HouseInferenceBroker({ scheduler: new InferenceScheduler(), adapters: [adapter] });
  await assert.rejects(broker.execute(request()), error =>
    error.code === 'ollama_http_404' && /model not found/.test(error.message) && error.retryable === false,
  );
});

test('Ollama CUDA OOM is normalized, not retried, and discards warm model residency', async () => {
  const providerMessage = [
    'llama-server process has terminated: exit status 1:',
    'cudaMalloc failed: out of memory',
    'ggml_gallocr_reserve_n_impl: failed to allocate CUDA0 buffer',
    'graph_reserve: failed to allocate compute buffers',
  ].join(' ');
  const unloadRequests = [];
  let inferenceCalls = 0;
  const adapter = new OllamaInferenceAdapter({
    fetchImpl: async (url, options = {}) => {
      if (url.endsWith('/api/chat')) {
        inferenceCalls += 1;
        return new Response(JSON.stringify({ error: providerMessage }), {
          status: 500, headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/api/ps')) {
        return new Response(JSON.stringify({
          models: [{ name: 'qwen3:4b', model: 'qwen3:4b' }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.endsWith('/api/generate')) {
        unloadRequests.push(JSON.parse(options.body));
        return new Response(JSON.stringify({ done: true }), {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error('Unexpected Ollama request: ' + url);
    },
  });
  const residencyManager = new ModelResidencyManager();
  residencyManager.setResidentAwake('resident-1', 'ollama/qwen3:4b');
  const broker = new HouseInferenceBroker({
    scheduler: new InferenceScheduler(),
    adapters: [adapter],
    residencyManager,
  });

  await assert.rejects(broker.execute(request()), error =>
    error.code === 'inference_gpu_out_of_memory' &&
    error.retryable === false &&
    /ran out of GPU memory and was disconnected/.test(error.message) &&
    !error.message.includes('cudaMalloc'),
  );
  assert.equal(inferenceCalls, 1, 'a GPU OOM must not replay the failed provider invocation');
  assert.deepEqual(unloadRequests, [{
    model: 'qwen3:4b',
    prompt: '',
    stream: false,
    keep_alive: 0,
  }], 'the broker must unload rather than re-pin the failed model');
  assert.equal(residencyManager.getResidentHolds().length, 1,
    'discarding a provider allocation does not erase the resident model assignment');
  assert.equal(residencyManager.getKeepAlive('ollama/qwen3:4b'), '-1',
    'the next deliberate invocation may reload the assigned model normally');
});

test('Ollama streamed CUDA OOM uses the same terminal non-retryable classification', async () => {
  const adapter = new OllamaInferenceAdapter({
    fetchImpl: async () => ndjsonResponse([{
      error: 'cudaMalloc failed: out of memory; failed to allocate CUDA0 buffer',
    }]),
  });
  const broker = new HouseInferenceBroker({ scheduler: new InferenceScheduler(), adapters: [adapter] });

  await assert.rejects(broker.execute(request()), error =>
    error.code === 'inference_gpu_out_of_memory' &&
    error.retryable === false &&
    error.diagnostics?.failure_kind === 'cuda_out_of_memory',
  );
});

test('Ollama marks Qwen XML tool-call parser failures retryable for House stream recovery', async () => {
  const adapter = new OllamaInferenceAdapter({
    fetchImpl: async () => ndjsonResponse([
      { message: { role: 'assistant', content: 'I will check that now.' }, done: false },
      { error: 'XML syntax error on line 10: unexpected EOF' },
    ]),
  });
  const broker = new HouseInferenceBroker({ scheduler: new InferenceScheduler(), adapters: [adapter] });
  await assert.rejects(broker.execute(request()), error =>
    error.code === 'ollama_stream_error' &&
    error.retryable === true &&
    /XML syntax error on line 10: unexpected EOF/.test(error.message) &&
    error.inferenceResult?.events?.some(item =>
      item.type === 'content.delta' && item.data.text === 'I will check that now.'
    ),
  );
});

test('Ollama marks Qwen missing-function-root parser failures retryable for House stream recovery', async () => {
  const parserError = 'expected element type <function> but have <parameter>';
  const adapter = new OllamaInferenceAdapter({
    fetchImpl: async () => ndjsonResponse([
      { message: { role: 'assistant', content: 'I started checking the result.' }, done: false },
      { error: parserError },
    ]),
  });
  const broker = new HouseInferenceBroker({ scheduler: new InferenceScheduler(), adapters: [adapter] });
  await assert.rejects(broker.execute(request()), error =>
    error.code === 'ollama_stream_error' &&
    error.retryable === true &&
    error.message === parserError &&
    error.inferenceResult?.events?.some(item =>
      item.type === 'content.delta' && item.data.text === 'I started checking the result.'
    ),
  );
});

test('Ollama keeps unrelated provider stream errors non-retryable', async () => {
  const adapter = new OllamaInferenceAdapter({
    fetchImpl: async () => ndjsonResponse([
      { error: 'model execution failed unexpectedly' },
    ]),
  });
  const broker = new HouseInferenceBroker({ scheduler: new InferenceScheduler(), adapters: [adapter] });
  await assert.rejects(broker.execute(request()), error =>
    error.code === 'ollama_stream_error' &&
    error.retryable === false &&
    /model execution failed unexpectedly/.test(error.message),
  );
});

test('Ollama adapter preserves underlying transport error diagnostics', async () => {
  const root = new Error('fetch failed');
  root.cause = Object.assign(new Error('socket hang up'), {
    code: 'ECONNRESET', name: 'SocketError',
  });
  const adapter = new OllamaInferenceAdapter({ fetchImpl: async () => { throw root; } });
  const broker = new HouseInferenceBroker({ scheduler: new InferenceScheduler(), adapters: [adapter] });
  await assert.rejects(broker.execute(request()), error =>
    error.code === 'ollama_transport_error' &&
    error.retryable === true &&
    error.diagnostics?.cause_code === 'ECONNRESET' &&
    error.diagnostics?.cause_message === 'socket hang up',
  );
});

test('Ollama adapter maps normalized tool continuation messages to its chat protocol', async () => {
  assert.throws(() => new OllamaInferenceAdapter({ baseUrl: 'https://example.com' }), /local HTTP endpoint/);
  let body;
  const adapter = new OllamaInferenceAdapter({
    fetchImpl: async (_url, options) => {
      body = JSON.parse(options.body);
      return ndjsonResponse([
        { message: { role: 'assistant', content: 'The clock says noon.' }, done: false },
        { done: true, done_reason: 'stop', prompt_eval_count: 8, eval_count: 6 },
      ]);
    },
  });
  const handle = await adapter.startInference(request({
    messages: [
      { role: 'assistant', content: 'Checking.', tool_calls: [
        { id: 'call-1', name: 'house_datetime', arguments: {} },
      ] },
      { role: 'tool', tool_call_id: 'call-1', name: 'house_datetime', content: '{"success":true}' },
    ],
  }));
  const events = [];
  for await (const item of handle.events) events.push(item);
  assert.deepEqual(body.messages, [
    { role: 'assistant', content: 'Checking.', tool_calls: [
      { function: { name: 'house_datetime', arguments: {} } },
    ] },
    { role: 'tool', content: '{"success":true}', tool_name: 'house_datetime' },
  ]);
  assert.deepEqual(events.map(item => item.type), ['content.delta', 'usage', 'completed']);
  await handle.close();
});

test('Ollama adapter closes its owned dispatcher exactly once', async () => {
  const adapter = new OllamaInferenceAdapter({ fetchImpl: async () => ndjsonResponse([]) });
  let closeCalls = 0;
  adapter.dispatcher = {
    async close() { closeCalls += 1; },
  };

  assert.equal(await adapter.close(), true);
  assert.equal(await adapter.close(), true);
  assert.equal(closeCalls, 1);
});

test('Ollama adapter does not close an injected dispatcher it does not own', async () => {
  let closeCalls = 0;
  const dispatcher = { async close() { closeCalls += 1; } };
  const adapter = new OllamaInferenceAdapter({
    dispatcher,
    fetchImpl: async () => ndjsonResponse([]),
  });

  assert.equal(await adapter.close(), false);
  assert.equal(closeCalls, 0);
});

test('Ollama generation option mapping is provider-local', () => {
  assert.deepEqual(mapOllamaInferenceOptions({ temperature: 0.5, max_output_tokens: 50 }), {
    temperature: 0.5, num_predict: 50,
  });
});

test('Ollama cancellation does not claim backend confirmation', async () => {
  let abortSeen = false;
  let markStarted;
  const started = new Promise(resolve => { markStarted = resolve; });
  const adapter = new OllamaInferenceAdapter({
    cancelDrainTimeoutMs: 1_000,
    fetchImpl: async (_url, { signal }) => {
      signal.addEventListener('abort', () => { abortSeen = true; }, { once: true });
      markStarted();
      return await new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('fetch aborted')), { once: true });
      });
    },
  });
  const handle = await adapter.startInference(request());
  const iterator = handle.events[Symbol.asyncIterator]();
  const pending = iterator.next();
  let iteratorSettled = false;
  pending.then(() => { iteratorSettled = true; }, () => { iteratorSettled = true; });
  await started;
  assert.equal(await handle.cancel(), false);
  assert.equal(abortSeen, true);
  // cancel() must not return until the in-flight iterator has unwound. The
  // broker holds its admission permit until this local transport cleanup ends.
  assert.equal(iteratorSettled, true);
  await assert.rejects(pending);
  await handle.close();
});


test('Ollama cancellation waits for delayed exact House backend-idle acknowledgement', async () => {
  const inferenceRequest = request({ request_id: 'req-cancel-ack' });
  let statusPolls = 0;
  const adapter = new OllamaInferenceAdapter({
    cancelDrainTimeoutMs: 1_000,
    fetchImpl: async (url, options = {}) => {
      if (url.endsWith('/api/chat')) {
        assert.equal(options.headers['X-House-Inference-ID'], inferenceRequest.request_id);
        return await new Promise((resolve, reject) => {
          const abort = () => reject(new Error('local Ollama request aborted'));
          if (options.signal.aborted) abort();
          else options.signal.addEventListener('abort', abort, { once: true });
        });
      }
      assert.match(url, /\/api\/house\/inference\/req-cancel-ack\/status$/);
      statusPolls++;
      const confirmed = statusPolls > 1;
      return new Response(JSON.stringify({
        request_id: inferenceRequest.request_id,
        // Cancellation may finish the HTTP response before the runner's
        // exact slot drains. A later status poll must observe the upgrade.
        finished: true,
        backend_idle_confirmed: confirmed,
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });

  const handle = await adapter.startInference(inferenceRequest);
  const iterator = handle.events[Symbol.asyncIterator]();
  const pending = iterator.next();
  const pendingRejected = assert.rejects(pending);
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(await handle.cancel(), true);
  assert.equal(statusPolls, 2, 'House status must reach a finished, idle-confirmed state');
  await pendingRejected;
  await handle.close();
});

test('Ollama continues exact backend-idle observation after the transport cancellation window expires', async () => {
  const startedAt = Date.now();
  let statusPolls = 0;
  const adapter = new OllamaInferenceAdapter({
    baseUrl: 'http://127.0.0.1:11434',
    cancelDrainTimeoutMs: 1000,
    fetchImpl: async url => {
      if (url.endsWith('/api/chat')) return new Promise(() => {});
      if (url.includes('/api/house/inference/')) {
        statusPolls += 1;
        return new Response(JSON.stringify({
          request_id: 'late-backend-idle',
          finished: true,
          backend_idle_confirmed: Date.now() - startedAt >= 1500,
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      throw new Error('Unexpected Ollama request');
    },
  });
  const handle = await adapter.startInference({
    request_id: 'late-backend-idle',
    model: { provider_id: 'ollama', model_id: 'qwen3:4b' },
    messages: [{ role: 'user', content: 'Continue working.' }],
    options: {},
  });
  const iterator = handle.events[Symbol.asyncIterator]();
  const pending = iterator.next();
  assert.equal(await handle.cancel(), false,
    'the first bounded cancellation check must remain uncertain');
  assert.equal(await handle.waitForBackendIdle({ timeoutMs: 3000 }), true,
    'the exact request can be confirmed idle after the initial cancellation window');
  assert.ok(statusPolls >= 2);
  await handle.close();
  void pending;
});

test('Ollama cancellation remains unconfirmed when House reports that the backend is not idle', async () => {
  const inferenceRequest = request({ request_id: 'req-cancel-not-idle' });
  const adapter = new OllamaInferenceAdapter({
    cancelDrainTimeoutMs: 1_000,
    fetchImpl: async (url, options = {}) => {
      if (url.endsWith('/api/chat')) {
        return await new Promise((resolve, reject) => {
          const abort = () => reject(new Error('local Ollama request aborted'));
          if (options.signal.aborted) abort();
          else options.signal.addEventListener('abort', abort, { once: true });
        });
      }
      return new Response(JSON.stringify({
        request_id: inferenceRequest.request_id,
        finished: true,
        backend_idle_confirmed: false,
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });

  const handle = await adapter.startInference(inferenceRequest);
  const pending = handle.events[Symbol.asyncIterator]().next();
  const pendingRejected = assert.rejects(pending);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(await handle.cancel(), false);
  await pendingRejected;
  await handle.close();
});

test('Ollama per-request thinking policy overrides the adapter default', async () => {
  const requestedModes = [];
  const adapter = new OllamaInferenceAdapter({
    think: true,
    fetchImpl: async (_url, options) => {
      requestedModes.push(JSON.parse(options.body).think);
      return ndjsonResponse([
        { message: { role: 'assistant', content: 'Visible answer.' }, done: false },
        { done: true, done_reason: 'stop' },
      ]);
    },
  });
  const broker = new HouseInferenceBroker({
    scheduler: new InferenceScheduler(),
    adapters: [adapter],
  });
  for (const override of [undefined, false, true]) {
    const result = await broker.execute(request(
      override === undefined ? {} : { thinking: override },
    ));
    assert.equal(result.status, 'completed');
  }
  assert.deepEqual(requestedModes, [true, false, true]);
});

test('Ollama adapter can explicitly disable thinking for bounded text turns', async () => {
  let body;
  const lifecycle = [];
  const adapter = new OllamaInferenceAdapter({
    think: false,
    fetchImpl: async (_url, options) => {
      body = JSON.parse(options.body);
      return ndjsonResponse([
        { message: { role: 'assistant', content: 'Visible answer.' }, done: false },
        { done: true, done_reason: 'stop', prompt_eval_count: 2, eval_count: 3 },
      ]);
    },
  });
  const handle = await adapter.startInference(request(), {
    onLifecycle: (phase, details) => lifecycle.push({ phase, details }),
  });
  const events = [];
  for await (const item of handle.events) events.push(item);
  assert.equal(body.think, false);
  assert.equal(lifecycle.find(item => item.phase === 'request_started')?.details.thinking_mode, 'disabled');
  assert.deepEqual(events.map(item => item.type), ['content.delta', 'usage', 'completed']);
  await handle.close();
});

test('Ollama adapter reports sanitized generation timing metrics on successful completions', async () => {
  const lifecycle = [];
  const adapter = new OllamaInferenceAdapter({
    fetchImpl: async () => ndjsonResponse([
      { message: { role: 'assistant', content: 'Measured.' }, done: false },
      { done: true, done_reason: 'stop', prompt_eval_count: 120, eval_count: 30,
        total_duration: 9_000_000_000, load_duration: 2_000_000_000,
        prompt_eval_duration: 3_000_000_000, eval_duration: 4_000_000_000 },
    ]),
  });
  const handle = await adapter.startInference(request({ options: { keep_alive: -1 } }), {
    onLifecycle: (phase, details) => lifecycle.push({ phase, details }),
  });
  const events = [];
  for await (const item of handle.events) events.push(item);
  assert.equal(lifecycle.find(item => item.phase === 'request_started').details.keep_alive, -1);
  assert.deepEqual(lifecycle.find(item => item.phase === 'generation_metrics').details, {
    provider_id: 'ollama', model_id: 'qwen3:4b',
    prompt_eval_count: 120, eval_count: 30, total_duration_ns: 9_000_000_000,
    load_duration_ns: 2_000_000_000, prompt_eval_duration_ns: 3_000_000_000,
    eval_duration_ns: 4_000_000_000, generation_tps: 7.5,
  });
  assert.equal(events[1].data.input_tokens, 120);
  assert.equal(events[1].data.output_tokens, 30);
  assert.equal(events[1].data.total_tokens, 150);
  assert.equal(events[1].data.duration_ms, 9000);
  assert.equal(Number.isFinite(events[1].data.time_to_first_content_ms), true);
  assert.deepEqual(events.map(item => item.type), ['content.delta', 'usage', 'completed']);
  assert.equal(JSON.stringify(events).includes('load_duration_ns'), false);
  await handle.close();
});

test('Ollama adapter safely handles absent and invalid generation metrics', async () => {
  const lifecycle = [];
  const adapter = new OllamaInferenceAdapter({
    fetchImpl: async () => ndjsonResponse([
      { message: { role: 'assistant', content: 'Still works.' }, done: false },
      { done: true, prompt_eval_count: -1, eval_count: 4, total_duration: 'bad',
        load_duration: 0, prompt_eval_duration: null, eval_duration: 0 },
    ]),
  });
  const handle = await adapter.startInference(request(), {
    onLifecycle: (phase, details) => lifecycle.push({ phase, details }),
  });
  for await (const item of handle.events) assert.ok(item);
  assert.deepEqual(lifecycle.find(item => item.phase === 'generation_metrics').details, {
    provider_id: 'ollama', model_id: 'qwen3:4b',
    prompt_eval_count: null, eval_count: 4, total_duration_ns: null, load_duration_ns: 0,
    prompt_eval_duration_ns: null, eval_duration_ns: 0, generation_tps: null,
  });
  await handle.close();
});

test('Ollama adapter preserves length-limited thinking-only output as a completed segment', async () => {
  const adapter = new OllamaInferenceAdapter({
    fetchImpl: async () => ndjsonResponse([
      { message: { role: 'assistant', thinking: 'Internal reasoning only.', content: '' }, done: false },
      { done: true, done_reason: 'length', prompt_eval_count: 2, eval_count: 64, total_duration: 9000, load_duration: 1000 },
    ]),
  });
  const broker = new HouseInferenceBroker({ scheduler: new InferenceScheduler(), adapters: [adapter] });
  const result = await broker.execute(request());

  assert.equal(result.status, 'completed');
  assert.equal(result.terminal.data.finish_reason, 'length');
  assert.deepEqual(result.events.map(item => item.type), ['activity', 'usage', 'completed']);
  assert.equal(result.events[1].data.input_tokens, 2);
  assert.equal(result.events[1].data.output_tokens, 64);
  assert.equal(result.events[1].data.duration_ms, 0.009);
  assert.equal(JSON.stringify(result.events).includes('Internal reasoning only.'), false);
});

test('Ollama adapter marks completed empty responses as retryable', async () => {
  const adapter = new OllamaInferenceAdapter({
    fetchImpl: async () => ndjsonResponse([
      { message: { role: 'assistant', thinking: 'Internal reasoning only.', content: '' }, done: false },
      { done: true, done_reason: 'stop', prompt_eval_count: 2, eval_count: 64 },
    ]),
  });
  const broker = new HouseInferenceBroker({ scheduler: new InferenceScheduler(), adapters: [adapter] });
  await assert.rejects(broker.execute(request()), error =>
    error.code === 'ollama_empty_response' &&
    error.retryable === true &&
    error.diagnostics?.done_reason === 'stop' &&
    error.diagnostics?.saw_content === false &&
    error.diagnostics?.saw_tool_call === false,
  );
});

test('Ollama adapter never forwards provider thinking fields as assistant content', async () => {
  const adapter = new OllamaInferenceAdapter({
    think: false,
    fetchImpl: async () => ndjsonResponse([
      { message: { role: 'assistant', thinking: 'private provider reasoning', content: '' }, done: false },
      { message: { role: 'assistant', thinking: 'more provider reasoning', content: 'My name is Tester and I like red balloons.' }, done: false },
      { done: true, done_reason: 'stop', prompt_eval_count: 10, eval_count: 12 },
    ]),
  });
  const handle = await adapter.startInference(request());
  const events = [];
  for await (const item of handle.events) events.push(item);
  assert.deepEqual(
    events.filter(item => item.type === 'content.delta').map(item => item.data.text),
    ['My name is Tester and I like red balloons.'],
  );
  assert.ok(events.some(item => item.type === 'activity' && item.data.kind === 'thinking'));
  assert.equal(events.some(item => JSON.stringify(item).includes('private provider reasoning')), false);
  await handle.close();
});


test('Ollama adapter normalizes function calls but leaves execution to House', async () => {
  let body;
  const tool = {
    type: 'function',
    function: {
      name: 'house_datetime',
      description: 'Read the House clock.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    },
  };
  const adapter = new OllamaInferenceAdapter({
    fetchImpl: async (_url, options) => {
      body = JSON.parse(options.body);
      return ndjsonResponse([
        {
          message: {
            role: 'assistant',
            tool_calls: [{ function: { name: 'house_datetime', arguments: {} } }],
          },
          done: true,
          done_reason: 'stop',
          prompt_eval_count: 12,
          eval_count: 4,
        },
      ]);
    },
  });
  const handle = await adapter.startInference(request({ tools: [tool] }));
  const events = [];
  for await (const item of handle.events) events.push(item);
  assert.deepEqual(body.tools, [tool]);
  assert.deepEqual(events.map(item => item.type), ['tool.call', 'usage', 'completed']);
  assert.deepEqual(events[0].data, {
    id: 'ollama-ollama-1-tool-0',
    name: 'house_datetime',
    arguments: {},
  });
  await handle.close();
});


test('Ollama adapter forwards structured JSON response formats to /api/chat', async () => {
  let body;
  const schema = { type: 'array', items: { type: 'string' } };
  const adapter = new OllamaInferenceAdapter({ fetchImpl: async (_url, options) => {
    body = JSON.parse(options.body);
    return ndjsonResponse([{ message: { role: 'assistant', content: '[]' }, done: false }, { done: true }]);
  }});
  const broker = new HouseInferenceBroker({ scheduler: new InferenceScheduler(), adapters: [adapter] });
  await broker.execute(request({ response_format: schema }));
  assert.deepEqual(body.format, schema);
});


test('Ollama adapter forwards keep_alive as a top-level residency hint', async () => {
  let body;
  const adapter = new OllamaInferenceAdapter({
    fetchImpl: async (_url, options) => {
      body = JSON.parse(options.body);
      return ndjsonResponse([
        { message: { role: 'assistant', content: 'Warm.' }, done: false },
        { done: true, done_reason: 'stop' },
      ]);
    },
  });
  const broker = new HouseInferenceBroker({
    scheduler: new InferenceScheduler(),
    adapters: [adapter],
  });
  await broker.execute(request({ options: { keep_alive: '30m' } }));
  assert.equal(body.keep_alive, '30m');
  assert.deepEqual(body.options, {});
});


test('broker applies conservative residency defaults and honors a granted temporary lease', async () => {
  const bodies = [];
  const retentionCalls = [];
  const adapter = new OllamaInferenceAdapter({
    fetchImpl: async (url, options = {}) => {
      if (url.endsWith('/api/ps')) {
        return { ok: true, json: async () => ({ models: [{ name: 'qwen3:4b', model: 'qwen3:4b' }] }) };
      }
      if (url.endsWith('/api/generate')) {
        retentionCalls.push(JSON.parse(options.body));
        return { ok: true, json: async () => ({ done: true, response: '' }) };
      }
      bodies.push(JSON.parse(options.body));
      return ndjsonResponse([
        { message: { role: 'assistant', content: 'Ready.' }, done: false },
        { done: true, done_reason: 'stop', prompt_eval_count: 1, eval_count: 1 },
      ]);
    },
  });
  const broker = new HouseInferenceBroker({
    scheduler: new InferenceScheduler(),
    adapters: [adapter],
  });
  await broker.execute(request());
  assert.equal(bodies[0].keep_alive, '30s');
  assert.equal(retentionCalls.length, 0);

  const lease = await broker.requestResidencyLease({
    modelKey: 'ollama/qwen3:4b',
    residentId: 'resident-1',
    reason: 'Temporarily switching to a vision-capable model.',
    expectedReturnMs: 45_000,
  });
  assert.equal(lease.granted, true);
  assert.equal(lease.retention, 'provider_confirmed');
  assert.equal(retentionCalls[0].keep_alive, '45s');
  await broker.execute(request({ request_id: 'ollama-2' }));
  assert.match(bodies[1].keep_alive, /^4[0-5]s$/);
  assert.equal(broker.getResidencyStatus().leases.length, 1);
  assert.equal(broker.releaseResidencyLease(lease.lease.id, 'resident-1'), true);
  assert.equal(broker.getResidencyStatus().leases.length, 0);
});


test('awake resident hold keeps a cold Ollama model indefinitely after its first inference', async () => {
  const bodies = [];
  const retentionCalls = [];
  let loaded = false;
  const adapter = new OllamaInferenceAdapter({
    fetchImpl: async (url, options = {}) => {
      if (url.endsWith('/api/ps')) {
        return { ok: true, json: async () => ({ models: loaded ? [{ name: 'qwen3:4b', model: 'qwen3:4b' }] : [] }) };
      }
      if (url.endsWith('/api/generate')) {
        retentionCalls.push(JSON.parse(options.body));
        return { ok: true, json: async () => ({ done: true, response: '' }) };
      }
      const body = JSON.parse(options.body);
      bodies.push(body);
      loaded = true;
      return ndjsonResponse([
        { message: { role: 'assistant', content: 'Continuing.' }, done: false },
        { done: true, done_reason: 'stop' },
      ]);
    },
  });
  const broker = new HouseInferenceBroker({
    scheduler: new InferenceScheduler(),
    adapters: [adapter],
  });

  const wake = await broker.setResidentAwake({
    residentId: 'resident-1',
    modelKey: 'ollama/qwen3:4b',
    reason: 'resident_awake',
  });
  assert.equal(wake.retained, true);
  assert.equal(wake.deferred, true, 'a cold model remains held for its first inference');
  assert.equal(broker.getResidencyStatus().resident_holds.length, 1);

  await broker.execute(request());
  assert.deepEqual(
    broker.getResidencyStatus().active,
    [],
    'completed inference must leave no active-model residency entry before rest',
  );
  assert.equal(bodies[0].keep_alive, -1);
  assert.equal(retentionCalls.at(-1).keep_alive, -1);
  assert.equal(broker.getResidencyStatus().resident_holds.length, 1);

  await broker.setResidentAsleep('resident-1');
  assert.equal(retentionCalls.at(-1).keep_alive, 0, 'rest explicitly releases the indefinite provider keep-alive');
  assert.equal(broker.getResidencyStatus().resident_holds.length, 0);
});

test('broker exposes provider-neutral lifecycle timings for Ollama transport phases', async () => {
  const lifecycle = [];
  const adapter = new OllamaInferenceAdapter({
    fetchImpl: async () => ndjsonResponse([
      { message: { role: 'assistant', content: 'Observable.' }, done: false },
      { done: true, done_reason: 'stop', prompt_eval_count: 2, eval_count: 1 },
    ]),
  });
  const broker = new HouseInferenceBroker({
    scheduler: new InferenceScheduler(),
    adapters: [adapter],
  });
  const result = await broker.execute(request(), {
    onLifecycle: event => lifecycle.push(event),
  });
  assert.equal(result.status, 'completed');
  const phases = lifecycle.map(event => event.phase);
  for (const phase of [
    'request.accepted',
    'admission.waiting',
    'admission.acquired',
    'provider.dispatch_started',
    'transport.request_started',
    'transport.response_headers',
    'transport.stream_chunk',
    'transport.first_content',
    'provider.terminal',
    'transport.closed',
    'execution_handle.closed',
    'admission.released',
  ]) assert.ok(phases.includes(phase), `missing lifecycle phase: ${phase}`);
  const headers = lifecycle.find(event => event.phase === 'transport.response_headers');
  assert.equal(headers.status, 200);
  const chunks = lifecycle.filter(event => event.phase === 'transport.stream_chunk');
  assert.ok(chunks.length >= 1);
  assert.ok(chunks.every(event => Number.isSafeInteger(event.byte_count) && event.byte_count >= 0));
  assert.equal(lifecycle.find(event => event.phase === 'transport.first_content').chunk_index, 1);
  assert.ok(lifecycle.every(event => event.request_id === 'ollama-1'));
  assert.ok(lifecycle.every(event => Number.isFinite(event.elapsed_ms)));
});

test('transport lifecycle identifies header failures before any response or stream bytes', async () => {
  const root = new Error('fetch failed');
  root.cause = Object.assign(new Error('Headers Timeout Error'), {
    code: 'UND_ERR_HEADERS_TIMEOUT',
    name: 'HeadersTimeoutError',
  });
  const lifecycle = [];
  const adapter = new OllamaInferenceAdapter({ fetchImpl: async () => { throw root; } });
  const broker = new HouseInferenceBroker({
    scheduler: new InferenceScheduler(),
    adapters: [adapter],
  });
  await assert.rejects(
    broker.execute(request(), { onLifecycle: event => lifecycle.push(event) }),
    error => error.code === 'ollama_transport_error' &&
      error.diagnostics?.cause_code === 'UND_ERR_HEADERS_TIMEOUT',
  );
  const failure = lifecycle.find(event => event.phase === 'transport.failed');
  assert.equal(failure.cause_code, 'UND_ERR_HEADERS_TIMEOUT');
  assert.equal(failure.response_headers_received, false);
  assert.equal(failure.stream_chunks, 0);
  assert.ok(lifecycle.some(event =>
    event.phase === 'transport.closed' &&
    event.response_headers_received === false
  ));
});


test('Ollama adapter configures a long response-header timeout independently of House idle timeout', async () => {
  let options;
  const dispatcher = { marker: true };
  const adapter = new OllamaInferenceAdapter({
    headersTimeoutMs: 45 * 60 * 1000,
    dispatcher,
    fetchImpl: async (_url, requestOptions) => {
      options = requestOptions;
      return ndjsonResponse([
        { message: { role: 'assistant', content: 'Delayed headers tolerated.' }, done: false },
        { done: true, done_reason: 'stop' },
      ]);
    },
  });
  const handle = await adapter.startInference(request());
  for await (const event of handle.events) assert.ok(event);
  assert.equal(options.dispatcher, dispatcher);
  assert.equal(adapter.headersTimeoutMs, 45 * 60 * 1000);
  await handle.close();
});

test('Ollama adapter validates its configurable response-header timeout', () => {
  assert.throws(() => new OllamaInferenceAdapter({ headersTimeoutMs: 999 }), /headersTimeoutMs/);
  assert.throws(() => new OllamaInferenceAdapter({ headersTimeoutMs: 7200001 }), /headersTimeoutMs/);
});


test('Ollama cancellation drain is bounded and broker finalizes an uncertain provider attempt', async () => {
  let markFetchStarted;
  const fetchStarted = new Promise(resolve => { markFetchStarted = resolve; });
  const adapter = new OllamaInferenceAdapter({
    cancelDrainTimeoutMs: 1000,
    fetchImpl: async () => {
      markFetchStarted();
      // Simulate a response body reader that ignores transport abort and never
      // unwinds. House must not wait forever for this generator's finally block.
      const body = new ReadableStream({
        pull() { return new Promise(() => {}); },
        cancel() {},
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'application/x-ndjson' } });
    },
  });
  const finishedAttempts = [];
  const storage = {
    beginProviderAttempt() {},
    markProviderAttemptRunning() {},
    finishProviderAttempt(record) { finishedAttempts.push(record); },
    recordInferenceInvocation() {},
  };
  const scheduler = new InferenceScheduler();
  const broker = new HouseInferenceBroker({ scheduler, adapters: [adapter], storage });
  const abort = new AbortController();
  const execution = broker.execute(request({ signal: abort.signal }));
  await fetchStarted;
  await new Promise(resolve => setImmediate(resolve));
  abort.abort(new Error('owner requested cancellation'));

  const startedAt = Date.now();
  await assert.rejects(execution, error =>
    error.code === 'inference_cancellation_unconfirmed' &&
    error.cancellationConfirmed === false,
  );
  const elapsed = Date.now() - startedAt;

  assert.ok(elapsed < 2500, `bounded cancellation took ${elapsed}ms`);
  assert.equal(finishedAttempts.length, 1);
  assert.equal(finishedAttempts[0].status, 'uncertain');
  assert.equal(finishedAttempts[0].error_code, 'inference_cancellation_unconfirmed');
  assert.equal(scheduler.getStats().active, 0);
  scheduler.close();
});

test('Ollama cancellation drain timeout rejects invalid configuration', () => {
  assert.throws(() => new OllamaInferenceAdapter({ cancelDrainTimeoutMs: 999 }), /cancelDrainTimeoutMs/);
  assert.throws(() => new OllamaInferenceAdapter({ cancelDrainTimeoutMs: 120001 }), /cancelDrainTimeoutMs/);
});
