#!/usr/bin/env node
/**
 * Real local-Ollama smoke test for the first House-native capability.
 *
 * Uses a disposable House-shaped context and a minimal storage boundary for
 * ToolExecutor. It does not open the House database, start Letta, or touch any
 * live resident/session.
 */
import { randomUUID } from 'node:crypto';
import { InferenceScheduler } from '../src/inference/inference-scheduler.js';
import { HouseInferenceAdmissionLease } from '../src/inference/admission-lease.js';
import { HouseInferenceBroker } from '../src/inference/inference-broker.js';
import { OllamaInferenceAdapter } from '../src/inference/ollama-adapter.js';
import { HouseTextResidentRuntime } from '../src/runtime/house-text-runtime.js';
import { HouseTurnExecutionLease } from '../src/turn/execution-lease.js';
import { ToolExecutor } from '../src/tool/executor.js';
import { createResidentPrincipal } from '../src/security/authorization.js';

const MODEL = process.env.HOUSE_SMOKE_MODEL?.trim();
const BASE_URL = process.env.HOUSE_OLLAMA_URL || 'http://127.0.0.1:11434';
const DEADLINE_MS = 180_000;
const OUTPUT_TOKENS = 160;

function fail(message) { throw new Error(message); }

async function fetchJson(url, timeoutMs) {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  let body;
  try { body = await response.json(); } catch { fail(`Ollama returned non-JSON data from ${url}`); }
  if (!response.ok) fail(`Ollama returned HTTP ${response.status}: ${body?.error || 'unknown error'}`);
  return body;
}

async function preflight(model) {
  const url = new URL(BASE_URL);
  if (url.protocol !== 'http:' || !new Set(['127.0.0.1', 'localhost', '[::1]']).has(url.hostname)) {
    fail('Smoke test only permits a local Ollama HTTP endpoint');
  }
  const base = url.toString().replace(/\/$/, '');
  const tags = await fetchJson(`${base}/api/tags`, 5000);
  const installed = Array.isArray(tags.models) ? tags.models.map(item => item.name).filter(Boolean) : [];
  if (!installed.includes(model)) fail(`Model "${model}" is not installed. Installed: ${installed.join(', ') || '(none)'}`);
  const running = await fetchJson(`${base}/api/ps`, 3000);
  const active = Array.isArray(running.models) ? running.models.map(item => item.name).filter(Boolean) : [];
  if (active.length) fail(`Ollama already has model(s) loaded: ${active.join(', ')}. No inference was sent; retry during a quiet House window.`);
  return base;
}

async function main() {
  if (!MODEL) fail('Set HOUSE_SMOKE_MODEL to an installed local Ollama model (prefer an instruct model, e.g. HOUSE_SMOKE_MODEL=qwen3:4b-instruct).');
  const baseUrl = await preflight(MODEL);
  const residentId = `native-capability-smoke-${randomUUID()}`;
  const conversationId = `native-capability-conversation-${randomUUID()}`;
  const turnId = `native-capability-turn-${randomUUID()}`;
  const activity = [];
  const storage = {
    getResident(id) {
      return id === residentId ? { id, status: 'active', name: 'Native Capability Tester' } : null;
    },
    isResidentCapabilityEnabled(id, capability) {
      return id === residentId && capability === 'house_datetime';
    },
    addAgencyActivity(record) {
      activity.push(record);
      return record;
    },
  };
  const toolExecutor = new ToolExecutor({ storage });
  const scheduler = new InferenceScheduler({ maxConcurrent: 1 });
  const broker = new HouseInferenceBroker({
    scheduler,
    adapters: [new OllamaInferenceAdapter({ baseUrl, think: false })],
  });
  const runtime = new HouseTextResidentRuntime({ broker, model: `ollama/${MODEL}` });
  const turnLease = new HouseTurnExecutionLease({ turnId, residentId });
  let admissionLease = null;

  try {
    await runtime.initialize();
    await runtime.provisionResident({ id: residentId });
    const release = await scheduler.acquire({ signal: turnLease.signal });
    admissionLease = new HouseInferenceAdmissionLease(release);
    turnLease.markAdmitted();

    const prompt = 'Use the house_datetime capability to retrieve the current date and time. Do not estimate or answer from your own knowledge. Report the exact value returned by House in one concise sentence.';
    const result = await runtime.executeTurn({
      turn_id: turnId,
      resident_id: residentId,
      conversation_id: conversationId,
      house_context: Object.freeze({
        version: 1,
        resident: Object.freeze({
          id: residentId,
          name: 'Native Capability Tester',
          system_prompt: 'You are a resident of The House. Use House capabilities when asked. Never invent tool results.',
        }),
        conversation: Object.freeze({ id: conversationId, summary: null }),
        conversation_history: Object.freeze([]),
        memories: Object.freeze([]),
        goals: Object.freeze([]),
        tasks: Object.freeze([]),
      }),
      input: { role: 'user', content: prompt },
      available_capabilities: ['house_datetime'],
      capability_executor: (capability, args) => toolExecutor.executeResidentCapability(
        residentId, capability, args, createResidentPrincipal(residentId),
      ),
      options: {
        temperature: 0,
        max_output_tokens: OUTPUT_TOKENS,
        deadline_at: new Date(Date.now() + DEADLINE_MS).toISOString(),
      },
      execution_context: Object.freeze({
        ...turnLease.context,
        inferenceAdmission: admissionLease,
      }),
      event_reporter: async () => {},
    });

    if (!result.adapter_metadata.tool_calls?.includes('house_datetime')) {
      fail('The model did not request house_datetime; no capability execution was confirmed.');
    }
    if (result.adapter_metadata.inference_invocations !== 2) {
      fail('The native runtime did not complete its bounded second inference after the House tool result.');
    }
    if (!activity.some(item => item.activity_type === 'tool_result' && item.status === 'succeeded')) {
      fail('House did not record a successful capability result.');
    }

    console.log('\nHOUSE-NATIVE CAPABILITY SMOKE TEST: PASS');
    console.log(`Model: ${MODEL}`);
    console.log('Capability: house_datetime (read-only)');
    console.log('Execution: House ToolExecutor + resident principal + execution-time capability check');
    console.log('Continuation: second model invocation received the assistant tool-call and House tool-result messages; no further tools were offered.');
    console.log(`Resident response: ${result.content}`);
    console.log('Storage: disposable in-memory fixture; no House database or live resident was opened.');
    console.log('This validates one real local Ollama function call, House-authorized execution, and one bounded model continuation. It does not validate multi-tool workflows, production runtime selection, or resident migration.');
  } finally {
    turnLease.markSettled();
    admissionLease?.release();
    await runtime.stop();
    broker.close();
    scheduler.close();
  }
}

main().catch(error => {
  console.error('\nHOUSE-NATIVE CAPABILITY SMOKE TEST: FAILED');
  console.error(error?.stack || error);
  if (error?.houseRuntimeOutcomeUncertain || error?.code === 'inference_cancellation_unconfirmed') {
    console.error('The provider outcome may be uncertain; do not treat this as a confirmed cancellation.');
  }
  process.exitCode = 1;
});
