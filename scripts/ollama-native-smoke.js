#!/usr/bin/env node
/**
 * Explicit, isolated smoke test for the House-native text runtime.
 *
 * This script never opens the House database, starts/stops the House server,
 * or accesses resident sessions. It uses a disposable in-memory context and
 * sends exactly one bounded text request to a locally installed Ollama model.
 */
import { randomUUID } from 'node:crypto';
import { buildHouseResidentContext } from '../src/context/resident-context.js';
import { InferenceScheduler } from '../src/inference/inference-scheduler.js';
import { HouseInferenceAdmissionLease } from '../src/inference/admission-lease.js';
import { HouseInferenceBroker } from '../src/inference/inference-broker.js';
import { OllamaInferenceAdapter } from '../src/inference/ollama-adapter.js';
import { HouseTextResidentRuntime } from '../src/runtime/house-text-runtime.js';
import { HouseTurnExecutionLease } from '../src/turn/execution-lease.js';

const DEFAULT_BASE_URL = 'http://127.0.0.1:11434';
const MODEL = process.env.HOUSE_SMOKE_MODEL?.trim();
const BASE_URL = process.env.HOUSE_OLLAMA_URL || DEFAULT_BASE_URL;
const DEADLINE_MS = 180_000;
const CONTEXT_MARKER = 'HOUSE_NATIVE_CONTEXT_OK';

function fail(message) {
  throw new Error(message);
}

async function fetchJson(url, timeoutMs) {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  let body;
  try {
    body = await response.json();
  } catch {
    fail(`Ollama returned non-JSON data from ${url}`);
  }
  if (!response.ok) {
    fail(`Ollama returned HTTP ${response.status}: ${body?.error || 'unknown error'}`);
  }
  return body;
}

async function preflight(model, baseUrl) {
  const url = new URL(baseUrl);
  if (url.protocol !== 'http:' || !new Set(['127.0.0.1', 'localhost', '[::1]']).has(url.hostname)) {
    fail('Smoke test only permits a local Ollama HTTP endpoint');
  }
  const base = url.toString().replace(/\/$/, '');
  const tags = await fetchJson(`${base}/api/tags`, 5000);
  const installed = Array.isArray(tags.models) ? tags.models.map(item => item.name).filter(Boolean) : [];
  if (!installed.includes(model)) {
    fail(`Model "${model}" is not listed by Ollama. Installed models: ${installed.join(', ') || '(none)'}`);
  }

  // Do not compete with an already-loaded resident/model. This is a guard,
  // not a cross-process lock; run only when no House resident turn is active.
  const running = await fetchJson(`${base}/api/ps`, 3000);
  const activeModels = Array.isArray(running.models) ? running.models.map(item => item.name).filter(Boolean) : [];
  if (activeModels.length) {
    fail(
      `Ollama currently has model(s) loaded: ${activeModels.join(', ')}. ` +
      'No inference was sent. Wait until they unload and retry during a quiet House window.',
    );
  }
  return base;
}

function createDisposableStorage(residentId, conversationId, currentMessageId) {
  const messages = [
    { id: 'prior-user', role: 'user', content: 'What response style do I prefer?' },
    { id: 'prior-assistant', role: 'assistant', content: 'You prefer concise, direct answers.' },
    { id: currentMessageId, role: 'user', content: 'Please acknowledge this isolated House-native runtime test in one short sentence.' },
  ];
  return {
    getResident(id) {
      return id === residentId ? {
        id,
        name: 'Smoke Test Resident',
        system_prompt:
          'You are a disposable test resident for The House. Be concise. ' +
          `When asked to acknowledge this test, include the exact marker ${CONTEXT_MARKER}.`,
      } : null;
    },
    getConversation(id) {
      return id === conversationId ? { id, resident_id: residentId, summary: null } : null;
    },
    countConversationMessages(id) {
      return id === conversationId ? messages.length : 0;
    },
    listConversationMessages(id, { limit, offset }) {
      return id === conversationId ? messages.slice(offset, offset + limit) : [];
    },
    listMemories(id) {
      return id === residentId ? [{
        id: 'smoke-preference',
        resident_id: residentId,
        type: 'preference',
        content: `When confirming a smoke test, include ${CONTEXT_MARKER}.`,
      }] : [];
    },
    listGoals() { return []; },
    listTasks() { return []; },
  };
}

async function main() {
  if (!MODEL) {
    fail('Set HOUSE_SMOKE_MODEL to an installed local Ollama model (for example: HOUSE_SMOKE_MODEL=qwen3:4b).');
  }

  const baseUrl = await preflight(MODEL, BASE_URL);
  const residentId = `smoke-resident-${randomUUID()}`;
  const conversationId = `smoke-conversation-${randomUUID()}`;
  const currentMessageId = `smoke-message-${randomUUID()}`;
  const turnId = `smoke-turn-${randomUUID()}`;
  const storage = createDisposableStorage(residentId, conversationId, currentMessageId);
  const houseContext = buildHouseResidentContext({
    storage,
    residentId,
    conversationId,
    currentMessageId,
  });

  const scheduler = new InferenceScheduler({ maxConcurrent: 1 });
  const adapter = new OllamaInferenceAdapter({ baseUrl, think: false });
  const broker = new HouseInferenceBroker({ scheduler, adapters: [adapter] });
  const observedEvents = [];
  let firstContentAt = null;
  const observedBroker = {
    execute(request, options = {}) {
      return broker.execute(request, {
        ...options,
        onEvent: async event => {
          observedEvents.push(event);
          if (event.type === 'content.delta' && firstContentAt === null) {
            firstContentAt = performance.now();
          }
          await options.onEvent?.(event);
        },
      });
    },
  };
  const runtime = new HouseTextResidentRuntime({
    broker: observedBroker,
    model: `ollama/${MODEL}`,
  });
  const turnLease = new HouseTurnExecutionLease({ turnId, residentId });
  let admissionLease = null;
  const startedAt = performance.now();

  try {
    await runtime.initialize();
    await runtime.provisionResident({ id: residentId });
    const release = await scheduler.acquire({ signal: turnLease.signal });
    admissionLease = new HouseInferenceAdmissionLease(release);
    turnLease.markAdmitted();

    const result = await runtime.executeTurn({
      turn_id: turnId,
      resident_id: residentId,
      conversation_id: conversationId,
      house_context: houseContext,
      input: {
        role: 'user',
        content: 'Please acknowledge this isolated House-native runtime test in one short sentence.',
      },
      options: {
        temperature: 0.2,
        max_output_tokens: 96,
        deadline_at: new Date(Date.now() + DEADLINE_MS).toISOString(),
      },
      execution_context: Object.freeze({
        ...turnLease.context,
        inferenceAdmission: admissionLease,
      }),
      event_reporter: async () => {},
    });

    const elapsedMs = Math.round(performance.now() - startedAt);
    const firstTokenMs = firstContentAt === null ? null : Math.round(firstContentAt - startedAt);
    const usage = observedEvents.find(event => event.type === 'usage')?.data || null;
    const response = result.content.trim();
    if (!response) fail('House-native runtime returned an empty response');

    console.log('\nHOUSE-NATIVE OLLAMA SMOKE TEST: PASS');
    console.log(`Model: ${MODEL}`);
    console.log(`Context: ${houseContext.included.history_messages} prior messages, ${houseContext.included.memories} memories, ${houseContext.included.goals} goals, ${houseContext.included.tasks} tasks`);
    console.log(`Time to first content: ${firstTokenMs === null ? 'not observed' : `${firstTokenMs} ms`}`);
    console.log(`Total elapsed: ${elapsedMs} ms`);
    console.log(`Token usage: ${usage ? JSON.stringify(usage) : 'not reported by provider'}`);
    console.log(`Context marker observed: ${response.includes(CONTEXT_MARKER) ? 'yes' : 'no (inspect response below)'}`);
    console.log('\nResident response:\n' + response);
    console.log('\nThis validates one isolated House context -> House text runtime -> broker -> Ollama turn.');
    console.log('It does not validate House API persistence, tools, cancellation confirmation, or production resident migration.');
  } finally {
    turnLease.markSettled();
    admissionLease?.release();
    await runtime.stop();
    broker.close();
    scheduler.close();
  }
}

main().catch(error => {
  console.error('\nHOUSE-NATIVE OLLAMA SMOKE TEST: FAILED');
  console.error(error?.stack || error);
  if (error?.houseRuntimeOutcomeUncertain || error?.code === 'inference_cancellation_unconfirmed') {
    console.error('The provider outcome may be uncertain; do not treat this as a confirmed cancellation.');
  }
  process.exitCode = 1;
});
