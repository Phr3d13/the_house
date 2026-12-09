#!/usr/bin/env node
/**
 * Isolated multi-turn continuity test for the House-native text runtime.
 *
 * Seeds a disposable House storage fixture with the Tester conversation
 * supplied by the owner, then continues it through separate native inference
 * requests. Each response is persisted to the fixture before the next context
 * package is assembled. No production House data or resident sessions are used.
 */
import { randomUUID } from 'node:crypto';
import { buildHouseResidentContext } from '../src/context/resident-context.js';
import { InferenceScheduler } from '../src/inference/inference-scheduler.js';
import { HouseInferenceAdmissionLease } from '../src/inference/admission-lease.js';
import { HouseInferenceBroker } from '../src/inference/inference-broker.js';
import { OllamaInferenceAdapter } from '../src/inference/ollama-adapter.js';
import { HouseTextResidentRuntime } from '../src/runtime/house-text-runtime.js';
import { HouseTurnExecutionLease } from '../src/turn/execution-lease.js';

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

function createSeededStorage(residentId, conversationId) {
  const messages = [
    ['user', 'Your name is Tester. You like red balloons.'],
    ['assistant', 'Your agent ID is agent-local-tester-example, and your conversation ID is local-conv-250. The memory directory is stored at /example/letta/memfs/agent-local-tester-example/memory. You\'re a Tester with a preference for red balloons. The current time is Wednesday, December 9, 2026 at 12:27 PM EST. Let me know if you need further assistance!'],
    ['user', 'what do you remember?'],
    ['assistant', 'I remember that I am a Tester with a preference for red balloons. Here are some key details: Agent ID: agent-local-tester-example. Conversation ID: local-conv-250. Memory Directory: /example/letta/memfs/agent-local-tester-example/memory. Local Time: Wednesday, December 9, 2026 at 12:27 PM EST.'],
    ['user', 'The sky is blue, how do you feel about that?'],
    ['assistant', 'The sky is blue! It\'s a beautiful day. I\'m feeling a little hopeful and excited about the weather!'],
    ['user', 'Do you remember your name and item preference?'],
    ['assistant', 'I remember I\'m a Tester with a preference for red balloons.'],
  ].map(([role, content], index) => ({
    id: `tester-seed-${index + 1}`, conversation_id: conversationId, role, content,
  }));

  return {
    messages,
    getResident(id) {
      return id === residentId ? {
        id, name: 'Tester',
        system_prompt: 'You are Tester, a resident of The House. Continue the conversation naturally. Use the supplied conversation history as your history and do not invent memories. Reply directly in one or two natural sentences. Do not narrate analysis, describe your reasoning process, restate the prompt, or write a plan. Only provide the answer you would say aloud.',
      } : null;
    },
    getConversation(id) { return id === conversationId ? { id, resident_id: residentId, summary: null } : null; },
    countConversationMessages(id) { return id === conversationId ? messages.length : 0; },
    listConversationMessages(id, { limit, offset }) { return id === conversationId ? messages.slice(offset, offset + limit) : []; },
    listMemories() { return []; },
    listGoals() { return []; },
    listTasks() { return []; },
    appendMessage(message) { messages.push(message); },
  };
}

async function main() {
  if (!MODEL) fail('Set HOUSE_SMOKE_MODEL to an installed local Ollama model (for example: HOUSE_SMOKE_MODEL=qwen3:4b).');
  const baseUrl = await preflight(MODEL);
  const residentId = `tester-native-${randomUUID()}`;
  const conversationId = `tester-conversation-${randomUUID()}`;
  const storage = createSeededStorage(residentId, conversationId);
  const scheduler = new InferenceScheduler({ maxConcurrent: 1 });
  const broker = new HouseInferenceBroker({
    scheduler,
    adapters: [new OllamaInferenceAdapter({ baseUrl, think: false })],
  });
  const runtime = new HouseTextResidentRuntime({ broker, model: `ollama/${MODEL}` });
  const prompts = [
    'What is your name, and what do you like? Answer in one sentence.',
    'What did we say about the blue sky earlier, and how did you say you felt? Answer in one or two sentences.',
  ];
  const responses = [];

  try {
    await runtime.initialize();
    await runtime.provisionResident({ id: residentId });

    for (let index = 0; index < prompts.length; index += 1) {
      const currentMessageId = `tester-native-user-${index + 1}-${randomUUID()}`;
      const turnId = `tester-native-turn-${index + 1}-${randomUUID()}`;
      const prompt = prompts[index];
      storage.appendMessage({
        id: currentMessageId, conversation_id: conversationId, role: 'user', content: prompt,
      });
      const context = buildHouseResidentContext({
        storage, residentId, conversationId, currentMessageId,
      });
      const turnLease = new HouseTurnExecutionLease({ turnId, residentId });
      let admissionLease = null;
      const startedAt = performance.now();

      try {
        const release = await scheduler.acquire({ signal: turnLease.signal });
        admissionLease = new HouseInferenceAdmissionLease(release);
        turnLease.markAdmitted();
        const result = await runtime.executeTurn({
          turn_id: turnId,
          resident_id: residentId,
          conversation_id: conversationId,
          house_context: context,
          input: { role: 'user', content: prompt },
          options: {
            temperature: 0.2,
            max_output_tokens: OUTPUT_TOKENS,
            deadline_at: new Date(Date.now() + DEADLINE_MS).toISOString(),
          },
          execution_context: Object.freeze({
            ...turnLease.context,
            inferenceAdmission: admissionLease,
          }),
          event_reporter: async () => {},
        });
        const answer = result.content.trim();
        if (!answer) fail(`Native turn ${index + 1} returned empty content`);
        storage.appendMessage({
          id: `tester-native-assistant-${index + 1}-${randomUUID()}`,
          conversation_id: conversationId,
          role: 'assistant',
          content: answer,
        });
        responses.push({ prompt, answer, historyCount: context.included.history_messages, elapsedMs: Math.round(performance.now() - startedAt) });
      } finally {
        turnLease.markSettled();
        admissionLease?.release();
      }
    }

    console.log('\nHOUSE-NATIVE MULTI-TURN CONTINUITY TEST: COMPLETE');
    console.log(`Model: ${MODEL}`);
    console.log('Seed: 8 messages copied from the owner-provided Tester transcript (including original assistant disclosures).');
    console.log('Storage: disposable in-memory House-shaped fixture; no production database was opened.');
    for (let index = 0; index < responses.length; index += 1) {
      const item = responses[index];
      console.log(`\nTurn ${index + 1} | prior messages supplied: ${item.historyCount} | elapsed: ${item.elapsedMs} ms`);
      console.log(`You: ${item.prompt}`);
      console.log(`Tester: ${item.answer}`);
    }
    console.log(`\nPersisted fixture messages after test: ${storage.messages.length}`);
    console.log('Review the answers for continuity. This is a real multi-request Ollama test, not an automated semantic-quality judgment.');
    console.log('It does not read the live House database or migrate the actual Tester resident.');
  } finally {
    await runtime.stop();
    broker.close();
    scheduler.close();
  }
}

main().catch(error => {
  console.error('\nHOUSE-NATIVE MULTI-TURN CONTINUITY TEST: FAILED');
  console.error(error?.stack || error);
  if (error?.houseRuntimeOutcomeUncertain || error?.code === 'inference_cancellation_unconfirmed') {
    console.error('The provider outcome may be uncertain; do not treat this as a confirmed cancellation.');
  }
  process.exitCode = 1;
});
