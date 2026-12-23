import test from 'node:test';
import assert from 'node:assert/strict';
import sqlite from 'node:sqlite';
import { DreamingCoordinator } from '../src/agency/dreaming-coordinator.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseStorage } from '../src/storage/index.js';
import { HouseInferenceBroker } from '../src/inference/inference-broker.js';
import { InferenceScheduler } from '../src/inference/inference-scheduler.js';
import { HouseTurnCoordinator } from '../src/turn/turn-coordinator.js';
import { createHouseTemporalContext } from '../src/context/temporal-context.js';
import {
  INFERENCE_ADAPTER_CONTRACT_VERSION,
  INFERENCE_EVENT_SCHEMA_VERSION,
} from '../src/inference/contract.js';

function makeStorage({ events, settings = { enabled: true } }) {
  const db = new sqlite.Database(':memory:');
  db.exec(`
    CREATE TABLE memory_dreaming_cursors (
      resident_id TEXT PRIMARY KEY NOT NULL,
      last_event_at TEXT,
      last_event_id TEXT,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE memory_dreaming_runs (
      id TEXT PRIMARY KEY NOT NULL,
      resident_id TEXT NOT NULL,
      trigger TEXT NOT NULL,
      status TEXT NOT NULL,
      source_count INTEGER NOT NULL DEFAULT 0,
      first_event_at TEXT,
      last_event_at TEXT,
      last_event_id TEXT,
      stage_results TEXT NOT NULL DEFAULT '[]',
      error TEXT,
      started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      finished_at TEXT
    );
  `);
  const memories = [];
  const activities = [];
  const turns = new Map();
  const conversations = new Map();
  const autonomyMessages = [];
  const turnAdmissions = [];
  let currentSettings = { ...settings };
  for (const id of ['turn-manual', 'turn-manual-partial']) {
    turns.set(id, {
      id, resident_id: 'resident-a', conversation_id: 'conversation-manual',
      status: 'running',
    });
  }
  const storage = {
    db,
    memories,
    activities,
    turns,
    turnAdmissions,
    addAgencyActivity(activity) { activities.push(activity); return activity; },
    getResident: id => ({ id, name: 'Test Resident' }),
    getResidentAutonomySettings: () => ({ ...currentSettings }),
    updateResidentAutonomySettings: (_id, value) => { currentSettings = { ...value }; },
    getConversation: id => conversations.get(id) || null,
    createConversation: input => {
      const conversation = { id: `autonomy-${input.resident_id}`, ...input };
      conversations.set(conversation.id, conversation);
      return conversation;
    },
    createConversationTurn: input => {
      const turn = {
        id: input.user_message.id,
        resident_id: input.resident_id,
        conversation_id: input.conversation_id,
        status: 'pending',
        idempotency_key: input.idempotency_key,
      };
      turns.set(turn.id, turn);
      autonomyMessages.push({
        id: input.user_message.id, role: 'user', content: input.user_message.content,
        created_at: '2026-12-11T00:00:01.000Z', metadata: input.user_message.metadata,
      });
      return { created: true, turn };
    },
    startConversationTurn: id => {
      const turn = turns.get(id);
      if (!turn || turn.status !== 'pending') return { started: false, turn };
      turn.status = 'running';
      return { started: true, turn };
    },
    getConversationTurn: id => turns.get(id) || null,
    completeConversationTurn: (id, assistantMessage) => {
      const turn = turns.get(id);
      if (!turn || turn.status !== 'running') throw new Error('Only a running turn can be completed');
      turn.status = 'completed';
      turn.assistant_message_id = assistantMessage.id;
      autonomyMessages.push({
        id: assistantMessage.id, role: 'assistant', content: assistantMessage.content,
        created_at: '2026-12-11T00:00:02.000Z', metadata: assistantMessage.metadata,
      });
      return { turn, assistant_message: assistantMessage };
    },
    failConversationTurn: (id, error) => {
      const turn = turns.get(id);
      if (turn && ['pending', 'running'].includes(turn.status)) {
        turn.status = 'failed';
        turn.error = String(error);
      }
      return turn;
    },
    cancelConversationTurn: (id, error) => {
      const turn = turns.get(id);
      if (turn && ['pending', 'running'].includes(turn.status)) {
        turn.status = 'cancelled';
        turn.error = String(error);
      }
      return turn;
    },
    markConversationTurnUncertain: (id, error) => {
      const turn = turns.get(id);
      if (turn) turn.error = String(error);
      return turn;
    },
    interruptConversationTurnForRecovery: id => {
      const turn = turns.get(id);
      if (turn) turn.status = 'interrupted';
      return turn;
    },
    isConversationParticipant: () => true,
    listConversations: (_residentId, options = {}) => {
      const chat = {
        id: 'conversation-1',
        created_at: '2026-12-10T00:00:00.000Z',
        summary: 'Test conversation',
        kind: 'chat',
      };
      const autonomy = [...conversations.values()].filter(item => item.resident_id === _residentId);
      return options.includeAutonomy ? [chat, ...autonomy] : [chat];
    },
    countConversationMessages: id => id === 'conversation-1' ? events.length : autonomyMessages.length,
    listConversationMessages: id => id === 'conversation-1'
      ? events.map((event, index) => ({
          id: event.id, role: index % 2 === 0 ? 'user' : 'assistant',
          content: event.content, created_at: event.occurred_at, metadata: {},
        }))
      : autonomyMessages,
    listAgencyActivity: () => [],
    listWorkCheckpoints: () => [],
    createMemory: memory => { memories.push(memory); return memory; },
  };
  storage.turnCoordinator = {
    async runTurn(options, operation) {
      turnAdmissions.push(options);
      const turn = turns.get(options.turnId);
      if (!turn || turn.resident_id !== options.residentId || turn.status !== 'running') {
        throw new Error('Test turn coordinator received a non-running House turn');
      }
      const inferenceAdmission = {
        claimed: false,
        released: false,
        claim() {
          if (this.claimed || this.released) throw new Error('Test admission lease was already consumed');
          this.claimed = true;
          return () => this.release();
        },
        release() {
          if (this.released) return false;
          this.released = true;
          return true;
        },
        getSnapshot() { return { claimed: this.claimed, released: this.released }; },
      };
      return operation({
        signal: new AbortController().signal,
        inferenceAdmission,
      });
    },
  };
  return storage;
}

function responseBroker({ desires = [], failDesires = false, uncertainPurpose = null, onExecute = null } = {}) {
  const requests = [];
  const admissionLeases = [];
  return {
    requests,
    admissionLeases,
    async execute(request, options = {}) {
      requests.push(request);
      admissionLeases.push(options.admissionLease || null);
      const payload = JSON.parse(request.messages[1].content);
      let releaseAdmission = null;
      try {
        onExecute?.(request, options);
        releaseAdmission = options.admissionLease?.claim?.() || null;
        if (uncertainPurpose === payload.purpose) {
          const error = new Error('Simulated provider cancellation could not be confirmed');
          error.code = 'inference_cancellation_unconfirmed';
          error.cancellationConfirmed = false;
          throw error;
        }
        if (failDesires && payload.purpose === 'identify_desires') {
          throw new Error('Test desire formation failure');
        }
        const { onEvent } = options;
        let result;
        if (payload.purpose === 'identify_desires') {
          result = desires.map(desire => ({ ...desire, source_ids: desire.source_ids || [payload.experiences[0]?.id].filter(Boolean) }));
        } else if (payload.purpose === 'reflect_batch') {
          result = [{
            type: 'lesson',
            content: 'A durable lesson supported by the recorded experience.',
            source_ids: payload.experiences.map(event => event.id),
          }];
        } else {
          result = payload.proposals;
        }
        await onEvent({
          type: 'content.delta',
          data: { text: JSON.stringify(result) },
        });
        return { status: 'completed' };
      } finally {
        releaseAdmission?.();
      }
    },
  };
}


test('Dreaming recovers empty and truncated structured output with one direct-JSON retry', async () => {
  const scenarios = [
    { name: 'thinking-only empty output', firstResponse: '' },
    { name: 'unterminated JSON output', firstResponse: '{"items":[{"type":"desire","content":"unfinished' },
    { name: 'provider-confirmed empty completion', firstResponse: '', retryableProviderFailure: true },
  ];

  for (const scenario of scenarios) {
    const events = Array.from({ length: 5 }, (_, index) => ({
      id: `structured-recovery-${scenario.name.replaceAll(' ', '-')}-${index}`,
      content: `Recorded experience ${index}`,
      occurred_at: `2026-12-10T0${index}:00:00.000Z`,
    }));
    const storage = makeStorage({ events });
    const requests = [];
    let desireAttempts = 0;
    const broker = {
      async execute(request, { onEvent }) {
        requests.push(request);
        const payload = JSON.parse(request.messages[1].content);
        let response;
        let finishReason = 'stop';
        if (payload.purpose === 'reflect_batch') {
          response = JSON.stringify({
            items: [{
              type: 'lesson',
              content: 'A durable lesson supported by the recorded experience.',
              source_ids: payload.experiences.map(event => event.id),
            }],
          });
        } else if (payload.purpose === 'consolidate_reflections') {
          response = JSON.stringify({ items: payload.proposals || [] });
        } else {
          desireAttempts += 1;
          response = desireAttempts === 1 ? scenario.firstResponse : '{"items":[]}';
          if (desireAttempts === 1) {
            finishReason = 'length';
            if (scenario.retryableProviderFailure) {
              const error = new Error('Ollama completed with thinking output but no assistant content.');
              error.code = 'ollama_empty_response';
              error.retryable = true;
              error.inferenceResult = {
                status: 'failed',
                terminal: {
                  type: 'failed',
                  data: { code: 'ollama_empty_response', retryable: true },
                },
              };
              throw error;
            }
          }
        }
        if (response) {
          await onEvent({ type: 'content.delta', data: { text: response } });
        }
        return {
          status: 'completed',
          terminal: { type: 'completed', data: { finish_reason: finishReason } },
          events: [],
        };
      },
    };
    const coordinator = new DreamingCoordinator({
      storage,
      turnCoordinator: storage.turnCoordinator,
      broker,
      model: { provider_id: 'ollama', model_id: 'ornith-1.5:9b' },
      now: () => new Date('2026-12-11T00:00:00.000Z'),
      minExperiences: 5,
    });

    const result = await coordinator.runManual('resident-a', { turn_id: 'turn-manual' });

    assert.equal(result.status, 'completed', scenario.name);
    const desireRequests = requests.filter(request =>
      JSON.parse(request.messages[1].content).purpose === 'identify_desires'
    );
    assert.equal(desireRequests.length, 2, scenario.name);
    assert.notEqual(desireRequests[0].request_id, desireRequests[1].request_id,
      'each provider retry must have a fresh request ID');
    assert.equal(desireRequests[0].turn_id, desireRequests[1].turn_id,
      'both attempts must remain attached to the same running House turn');
    assert.equal(desireRequests[0].deadline_at, desireRequests[1].deadline_at,
      'the retry must share the original stage deadline instead of extending the stage');
    assert.equal(desireRequests[0].options.max_output_tokens, 4096);
    assert.equal(desireRequests[0].thinking, undefined,
      'the first attempt preserves the selected model default reasoning mode');
    assert.equal(desireRequests[1].options.max_output_tokens, 8192);
    assert.equal(desireRequests[1].thinking, false,
      'the recovery attempt disables hidden reasoning so the JSON response can complete');

    const durableRun = storage.db.prepare(
      'SELECT stage_results FROM memory_dreaming_runs WHERE resident_id = ?',
    ).get('resident-a');
    const desireStage = JSON.parse(durableRun.stage_results).stages
      .find(stage => stage.stage === 'identify_desires');
    assert.equal(desireStage.attempt_count, 2);
    assert.equal(
      desireStage.attempt_diagnostics[0].status,
      scenario.retryableProviderFailure ? 'provider_failed' : 'invalid_structured_output',
    );
    assert.equal(desireStage.attempt_diagnostics[1].status, 'completed');
  }
});


test('scheduled Dreaming obtains a fresh admission permit instead of reusing the consumed lease on retry', async () => {
  const events = Array.from({ length: 5 }, (_, index) => ({
    id: `scheduled-structured-recovery-${index}`,
    content: `Recorded experience ${index}`,
    occurred_at: `2026-12-10T0${index}:00:00.000Z`,
  }));
  const storage = makeStorage({ events });
  const requests = [];
  const reflectionAdmissionLeases = [];
  let reflectionAttempts = 0;
  const broker = {
    async execute(request, options = {}) {
      requests.push(request);
      const payload = JSON.parse(request.messages[1].content);
      reflectionAdmissionLeases.push(
        payload.purpose === 'reflect_batch' ? options.admissionLease || null : undefined,
      );
      const releaseAdmission = options.admissionLease?.claim?.() || null;
      try {
        let response;
        let finishReason = 'stop';
        if (payload.purpose === 'reflect_batch') {
          reflectionAttempts += 1;
          response = reflectionAttempts === 1
            ? '{"items":['
            : JSON.stringify({
                items: [{
                  type: 'lesson',
                  content: 'A durable lesson supported by the recorded experience.',
                  source_ids: payload.experiences.map(event => event.id),
                }],
              });
          if (reflectionAttempts === 1) finishReason = 'length';
        } else if (payload.purpose === 'consolidate_reflections') {
          response = JSON.stringify({ items: payload.proposals || [] });
        } else {
          response = '{"items":[]}';
        }
        await options.onEvent({ type: 'content.delta', data: { text: response } });
        return {
          status: 'completed',
          terminal: { type: 'completed', data: { finish_reason: finishReason } },
          events: [],
        };
      } finally {
        releaseAdmission?.();
      }
    },
  };
  const coordinator = new DreamingCoordinator({
    storage,
    turnCoordinator: storage.turnCoordinator,
    broker,
    model: { provider_id: 'ollama', model_id: 'ornith-1.5:9b' },
    now: () => new Date('2026-12-11T00:00:00.000Z'),
    minExperiences: 5,
  });

  const result = await coordinator.runIfDue('resident-a');

  assert.equal(result.status, 'completed');
  const reflectionRequests = requests.filter(request =>
    JSON.parse(request.messages[1].content).purpose === 'reflect_batch'
  );
  assert.equal(reflectionRequests.length, 2);
  assert.ok(reflectionAdmissionLeases[0], 'the first scheduled stage consumes the House admission lease');
  assert.equal(reflectionAdmissionLeases[1], null,
    'the retry must acquire through the scheduler instead of reusing the one-shot lease');
});



test('Dreaming stops after two malformed structured-output attempts and keeps the cursor unconsumed', async () => {
  const events = Array.from({ length: 5 }, (_, index) => ({
    id: `structured-failure-${index}`,
    content: `Recorded experience ${index}`,
    occurred_at: `2026-12-10T0${index}:00:00.000Z`,
  }));
  const storage = makeStorage({ events });
  const requests = [];
  let desireAttempts = 0;
  const broker = {
    async execute(request, { onEvent }) {
      requests.push(request);
      const payload = JSON.parse(request.messages[1].content);
      let response;
      if (payload.purpose === 'reflect_batch') {
        response = JSON.stringify({
          items: [{
            type: 'lesson',
            content: 'A durable lesson supported by the recorded experience.',
            source_ids: payload.experiences.map(event => event.id),
          }],
        });
      } else if (payload.purpose === 'consolidate_reflections') {
        response = JSON.stringify({ items: payload.proposals || [] });
      } else {
        desireAttempts += 1;
        response = '{"items":[{"type":"desire","content":"unfinished';
      }
      if (response) await onEvent({ type: 'content.delta', data: { text: response } });
      return {
        status: 'completed',
        terminal: { type: 'completed', data: { finish_reason: 'length' } },
        events: [],
      };
    },
  };
  const coordinator = new DreamingCoordinator({
    storage,
    turnCoordinator: storage.turnCoordinator,
    broker,
    model: { provider_id: 'ollama', model_id: 'ornith-1.5:9b' },
    now: () => new Date('2026-12-11T00:00:00.000Z'),
    minExperiences: 5,
  });

  const result = await coordinator.runManual('resident-a', { turn_id: 'turn-manual' });

  assert.equal(result.status, 'partial');
  assert.match(result.desire_error, /invalid structured JSON/);
  const desireRequests = requests.filter(request =>
    JSON.parse(request.messages[1].content).purpose === 'identify_desires'
  );
  assert.equal(desireRequests.length, 2, 'recovery is bounded to one additional provider attempt');
  assert.notEqual(desireRequests[0].request_id, desireRequests[1].request_id);
  assert.equal(desireRequests[1].thinking, false);
  assert.equal(storage.getResidentAutonomySettings('resident-a').last_dream_status, 'partial');
  assert.equal(
    storage.db.prepare('SELECT COUNT(*) AS count FROM memory_dreaming_cursors').get().count,
    0,
    'failed structured output must not advance the durable experience cursor',
  );
});



test('scheduled dreaming uses a real running House turn for every durable provider attempt', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'house-dreaming-turn-lifecycle-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();

  const scheduler = new InferenceScheduler({ maxConcurrent: 1 });
  const turnCoordinator = new HouseTurnCoordinator({ inferenceScheduler: scheduler });
  const adapterRequests = [];
  const adapter = {
    providerId: 'fake',
    contractVersion: INFERENCE_ADAPTER_CONTRACT_VERSION,
    async startInference(request) {
      adapterRequests.push(request);
      const turn = storage.getConversationTurn(request.turn_id);
      const attempt = storage.getProviderAttempt(request.request_id);
      assert.equal(turn?.status, 'running', 'the House turn must be running before provider dispatch');
      assert.equal(turn?.resident_id, request.resident_id);
      assert.equal(attempt?.turn_id, request.turn_id);
      assert.equal(attempt?.status, 'dispatching', 'provider-attempt accounting must exist before adapter dispatch');

      const payload = JSON.parse(request.messages[1].content);
      const items = payload.purpose === 'reflect_batch'
        ? [{
            type: 'lesson',
            content: 'A durable lesson supported by this experience.',
            source_ids: payload.experiences.map(experience => experience.id),
          }]
        : payload.purpose === 'consolidate_reflections'
          ? payload.proposals
          : [];
      return {
        events: (async function* () {
          yield {
            schema_version: INFERENCE_EVENT_SCHEMA_VERSION,
            request_id: request.request_id,
            sequence: 1,
            type: 'content.delta',
            occurred_at: new Date().toISOString(),
            data: { text: JSON.stringify({ items }) },
          };
          yield {
            schema_version: INFERENCE_EVENT_SCHEMA_VERSION,
            request_id: request.request_id,
            sequence: 2,
            type: 'completed',
            occurred_at: new Date().toISOString(),
            data: { finish_reason: 'stop' },
          };
        })(),
        async cancel() { return true; },
        async close() { return true; },
      };
    },
  };
  const broker = new HouseInferenceBroker({
    scheduler,
    adapters: [adapter],
    storage,
    idleTimeoutMs: 5000,
  });
  t.after(async () => {
    turnCoordinator.close(new Error('Dreaming lifecycle test cleanup'));
    scheduler.close(new Error('Dreaming lifecycle test cleanup'));
    if (storage.db) await storage.close();
    await rm(directory, { recursive: true, force: true });
  });

  const resident = storage.createResident({
    id: '00000000-0000-4000-8000-000000000901',
    name: 'Dreaming Lifecycle Resident',
    system_prompt: 'Test',
    state: {},
  });
  const settings = storage.getResidentAutonomySettings(resident.id);
  storage.updateResidentAutonomySettings(resident.id, { ...settings, enabled: true });
  const conversation = storage.createConversation({
    id: '00000000-0000-4000-8000-000000000902',
    resident_id: resident.id,
    summary: 'A useful experience worth reflecting on.',
  });
  storage.createConversationMessage({
    id: '00000000-0000-4000-8000-000000000903',
    conversation_id: conversation.id,
    role: 'user',
    content: 'I found a useful way to organize the workshop.',
    metadata: { source: 'test' },
  });

  let scheduledTurnOptions = null;
  const originalRunTurn = turnCoordinator.runTurn.bind(turnCoordinator);
  turnCoordinator.runTurn = (options, operation) => {
    scheduledTurnOptions = options;
    return originalRunTurn(options, operation);
  };
  const coordinator = new DreamingCoordinator({
    storage,
    broker,
    turnCoordinator,
    model: { provider_id: 'fake', model_id: 'fake-model' },
    minIntervalMs: 0,
    minExperiences: 1,
    batchSize: 20,
  });

  const result = await coordinator.runIfDue(resident.id);

  assert.equal(result.status, 'completed');
  assert.equal(scheduledTurnOptions?.cooperativeYieldable, true);
  assert.equal(scheduledTurnOptions?.cooperativeYieldOnHumanInteraction, true);
  assert.ok(adapterRequests.every(request => {
    const remaining = Date.parse(request.deadline_at) - Date.now();
    return Number.isFinite(remaining) && remaining > 9 * 60 * 1000 && remaining <= 10 * 60 * 1000;
  }), 'each provider stage receives the configured ten-minute absolute deadline');
  assert.ok(adapterRequests.length >= 3, 'reflection, consolidation, and desire stages reached the provider');
  const requestIds = new Set(adapterRequests.map(request => request.request_id));
  const turnIds = new Set(adapterRequests.map(request => request.turn_id));
  assert.equal(requestIds.size, adapterRequests.length, 'provider request IDs remain unique per stage');
  assert.equal(turnIds.size, 1, 'all stages belong to one durable House turn');
  const houseTurnId = adapterRequests[0].turn_id;
  assert.notEqual(houseTurnId, adapterRequests[0].request_id);
  assert.equal(storage.getConversationTurn(houseTurnId)?.status, 'completed');
  for (const request of adapterRequests) {
    const attempt = storage.getProviderAttempt(request.request_id);
    assert.equal(attempt?.turn_id, houseTurnId);
    assert.equal(attempt?.resident_id, resident.id);
    assert.equal(attempt?.status, 'completed');
    assert.equal(storage.getInferenceInvocation(request.request_id)?.turn_id, houseTurnId);
  }
  assert.equal(scheduler.getStats().active, 0, 'the one-shot House admission permit is released after the session');
  assert.equal(scheduler.getStats().queued, 0);
});

test('scheduled Dreaming safely cancels an active provider request for human interaction', async t => {
  const events = Array.from({ length: 5 }, (_, index) => ({
    id: `yield-experience-${index}`,
    content: `Experience ${index}`,
    occurred_at: `2026-12-10T0${index}:00:00.000Z`,
  }));
  const storage = makeStorage({ events });
  const scheduler = new InferenceScheduler({ maxConcurrent: 1 });
  const turnCoordinator = new HouseTurnCoordinator({ inferenceScheduler: scheduler });
  storage.turnCoordinator = turnCoordinator;
  let startedRequest = null;
  let startCalls = 0;
  let cancelCalls = 0;
  let closeCalls = 0;
  const adapter = {
    providerId: 'fake',
    contractVersion: INFERENCE_ADAPTER_CONTRACT_VERSION,
    async startInference(request) {
      startCalls += 1;
      startedRequest = request;
      assert.equal(
        turnCoordinator.requestCooperativeYield('resident-a', 'owner_message'),
        true,
        'the scheduled House turn must be registered and yieldable while its provider request is active',
      );
      assert.equal(turnCoordinator.isCooperativeYieldRequested(request.turn_id), true,
        'the active House turn must retain its cooperative-yield request');
      assert.equal(request.signal.aborted, true,
        'the cooperative signal must reach the active provider request');
      assert.equal(request.signal.reason?.houseCooperativeYield, true,
        'the provider cancellation reason must identify a cooperative yield');
      return {
        events: (async function* () { await new Promise(() => {}); })(),
        async cancel() { cancelCalls += 1; return true; },
        async close() { closeCalls += 1; return true; },
      };
    },
  };
  const broker = new HouseInferenceBroker({ scheduler, adapters: [adapter] });
  const coordinator = new DreamingCoordinator({
    storage,
    turnCoordinator,
    broker,
    model: { provider_id: 'fake', model_id: 'fake-model' },
    minIntervalMs: 0,
    minExperiences: 1,
    // The real broker compares deadline_at with the wall clock. Keep this
    // integration test's injected Dreaming clock in the same time domain.
    now: () => new Date(),
    batchSize: 20,
  });
  t.after(() => {
    turnCoordinator.close(new Error('Dreaming yield test cleanup'));
    scheduler.close(new Error('Dreaming yield test cleanup'));
    storage.db.close();
  });

  const result = await coordinator.runIfDue('resident-a');

  assert.equal(result.status, 'cancelled',
    `expected a safe Dreaming yield; received ${JSON.stringify({
      result,
      startCalls,
      cancelCalls,
      closeCalls,
      yieldRequested: startedRequest
        ? turnCoordinator.isCooperativeYieldRequested(startedRequest.turn_id)
        : null,
    })}`);
  assert.equal(result.yielded, true);
  assert.ok(startedRequest, 'the active provider request was actually started');
  assert.equal(startCalls, 1, 'yielding reflection must not start a later inference stage');
  assert.equal(cancelCalls, 1, 'the broker asked the provider to cancel');
  assert.equal(closeCalls, 1, 'the broker closed the cancelled provider handle');
  assert.equal(scheduler.getStats().active, 0, 'confirmed backend idle releases the global inference permit');
  assert.equal(storage.memories.length, 0, 'an incomplete reflection pass must not persist uncommitted memories');
  const scheduledTurn = [...storage.turns.values()].find(turn =>
    turn.id !== 'turn-manual' && turn.id !== 'turn-manual-partial'
  );
  assert.ok(scheduledTurn, 'the scheduled House turn was persisted');
  assert.equal(scheduledTurn.status, 'cancelled');
  const runs = storage.db.prepare('SELECT status FROM memory_dreaming_runs').all();
  assert.deepEqual(runs.map(run => run.status), ['cancelled']);
  assert.equal(storage.db.prepare('SELECT COUNT(*) AS count FROM memory_dreaming_cursors').get().count, 0,
    'yielding must not advance the Dreaming cursor');
  assert.equal(storage.getResidentAutonomySettings('resident-a').last_dream_failure_count, 0,
    'a cooperative yield is not a provider failure');
});

test('scheduled Dreaming preserves provider uncertainty when a human yield cannot confirm backend idle', async t => {
  const events = Array.from({ length: 5 }, (_, index) => ({
    id: `uncertain-yield-experience-${index}`,
    content: `Experience ${index}`,
    occurred_at: `2026-12-10T0${index}:00:00.000Z`,
  }));
  const storage = makeStorage({ events });
  const scheduler = new InferenceScheduler({ maxConcurrent: 1 });
  const turnCoordinator = new HouseTurnCoordinator({ inferenceScheduler: scheduler });
  storage.turnCoordinator = turnCoordinator;
  let cancelCalls = 0;
  const adapter = {
    providerId: 'fake',
    contractVersion: INFERENCE_ADAPTER_CONTRACT_VERSION,
    async startInference(request) {
      assert.equal(
        turnCoordinator.requestCooperativeYield('resident-a', 'owner_message'),
        true,
      );
      assert.equal(request.signal.aborted, true);
      return {
        events: (async function* () { await new Promise(() => {}); })(),
        async cancel() { cancelCalls += 1; return false; },
        async close() { return true; },
      };
    },
  };
  const broker = new HouseInferenceBroker({ scheduler, adapters: [adapter] });
  const coordinator = new DreamingCoordinator({
    storage,
    turnCoordinator,
    broker,
    model: { provider_id: 'fake', model_id: 'fake-model' },
    minIntervalMs: 0,
    minExperiences: 1,
    // Match the broker's wall-clock deadline checks; a frozen historical
    // clock makes every request expire before provider dispatch.
    now: () => new Date(),
  });
  t.after(() => {
    turnCoordinator.close(new Error('Unconfirmed Dreaming yield test cleanup'));
    scheduler.close(new Error('Unconfirmed Dreaming yield test cleanup'));
    storage.db.close();
  });

  let runError = null;
  let runResult = null;
  try {
    runResult = await coordinator.runIfDue('resident-a');
  } catch (error) {
    runError = error;
  }
  assert.ok(runError,
    `expected uncertain provider cancellation to reject; returned ${JSON.stringify(runResult)}`);
  assert.equal(runError.code, 'inference_cancellation_unconfirmed');
  assert.equal(runError.cancellationConfirmed, false);
  assert.equal(cancelCalls, 1, 'the broker attempted cancellation exactly once');
  const scheduledTurn = [...storage.turns.values()].find(turn =>
    turn.id !== 'turn-manual' && turn.id !== 'turn-manual-partial'
  );
  assert.equal(scheduledTurn?.status, 'interrupted',
    'an unconfirmed provider outcome must remain an interrupted House turn');
  assert.match(scheduledTurn?.error || '', /could not be confirmed/i);
});

test('scheduled dreaming reflects accumulated resident experiences and records its durable outcome', async () => {
  const events = Array.from({ length: 6 }, (_, index) => ({
    id: `message-${index}`,
    content: `Recorded experience ${index}`,
    occurred_at: `2026-12-10T0${index}:00:00.000Z`,
  }));
  const storage = makeStorage({ events });
  const broker = responseBroker({
    onExecute(request, options) {
      assert.equal(storage.getConversationTurn(request.turn_id)?.status, 'running');
      assert.notEqual(request.request_id, request.turn_id);
      assert.equal(options.lane, 'dreaming');
    },
  });
  const coordinator = new DreamingCoordinator({
    storage,
    turnCoordinator: storage.turnCoordinator,
    broker,
    model: { provider_id: 'ollama', model_id: 'qwen3:4b' },
    now: () => new Date('2026-12-11T00:00:00.000Z'),
    getTemporalContext: () => createHouseTemporalContext({ now: new Date('2026-12-20T21:00:00.000Z'), timeZone: 'America/New_York' }),
    minExperiences: 5,
    minIntervalMs: 24 * 60 * 60 * 1000,
    batchSize: 3,
  });

  const result = await coordinator.runIfDue('resident-a');

  assert.equal(result.status, 'completed');
  assert.equal(result.source_count, 7, 'the experience timeline includes the conversation summary');
  assert.equal(result.memory_count, 3);
  assert.equal(storage.memories.length, 3);
  assert.equal(storage.memories[0].metadata.source, 'house-dreaming');
  assert.ok(storage.memories[0].metadata.source_ids.length > 0);
  assert.equal(broker.requests.length, 5, 'three reflection batches, consolidation, and desire formation');
  assert.match(broker.requests[0].messages[0].content, /Test Resident, reflecting on your own experiences/);
  assert.match(broker.requests[0].messages[0].content, /AUTHORITATIVE HOUSE PRESENT/);
  const dreamPayload = JSON.parse(broker.requests[0].messages[1].content);
  assert.equal(dreamPayload.temporal_context.local_date, '2026-12-20');
  assert.equal(dreamPayload.temporal_context.current_month_status, 'in_progress');
  assert.match(broker.requests[0].messages[0].content, /Your identity, memories, interests, and desires belong to you/);
  assert.match(broker.requests[0].messages[0].content, /does not author your inner life/);
  assert.equal(storage.getResidentAutonomySettings('resident-a').last_dream_status, 'completed');
  assert.equal(storage.getResidentAutonomySettings('resident-a').last_dream_memory_count, 3);
  assert.equal(storage.activities[0].activity_type, 'note');
  assert.equal(storage.activities[0].details.source, 'house-dreaming');
  assert.ok(result.session_id);
  assert.ok(broker.requests.every(request => request.request_id.startsWith(`dreaming:resident-a:${result.session_id}:`)), 'each inference request is correlated to its dreaming session');
  assert.ok(broker.requests.every(request => request.request_id.length <= 128), 'each inference request fits Ollama’s exact-slot status ID limit');
  const houseTurnIds = new Set(broker.requests.map(request => request.turn_id));
  assert.equal(houseTurnIds.size, 1, 'all stages share one durable House turn');
  assert.equal(storage.turnAdmissions.length, 1);
  assert.equal(storage.turnAdmissions[0].inferenceLane, 'dreaming');
  const houseTurnId = [...houseTurnIds][0];
  assert.equal(storage.getConversationTurn(houseTurnId).status, 'completed');
  assert.ok(broker.admissionLeases[0], 'the first provider request consumes the coordinator admission lease');
  assert.equal(storage.activities[0].details.run_id, result.session_id);
  assert.equal(storage.activities.at(-1).details.run_id, result.session_id);

  const second = await coordinator.runIfDue('resident-a');
  assert.deepEqual(second, { status: 'skipped', reason: 'minimum_interval_not_elapsed', experience_count: 0 });
});



test('Dreaming classifies the provider-attempt running-turn guard as a parent lifecycle failure', async () => {
  const events = Array.from({ length: 5 }, (_, index) => ({
    id: 'provider-turn-guard-' + index,
    content: 'Recorded experience ' + index,
    occurred_at: '2026-12-10T0' + index + ':00:00.000Z',
  }));
  const storage = makeStorage({ events });
  const broker = responseBroker({
    onExecute(request) {
      const payload = JSON.parse(request.messages[1].content);
      if (payload.purpose === 'reflect_batch') {
        storage.turns.get(request.turn_id).status = 'completed';
        throw new Error("Provider attempt must belong to the resident's running House turn");
      }
    },
  });
  const coordinator = new DreamingCoordinator({
    storage,
    turnCoordinator: storage.turnCoordinator,
    broker,
    model: { provider_id: 'ollama', model_id: 'qwen3:4b' },
    now: () => new Date('2026-12-11T00:45:00.000Z'),
    minIntervalMs: 24 * 60 * 60 * 1000,
    minExperiences: 5,
  });

  await assert.rejects(
    coordinator.runManual('resident-a', {
      conversation_id: 'conversation-manual',
      turn_id: 'turn-manual',
      source_message_id: 'message-manual',
    }),
    error => {
      assert.equal(error.code, 'dreaming_parent_turn_not_running');
      assert.equal(error.houseTurnNotRunning, true);
      assert.equal(error.houseTurnState.observed_status, 'completed');
      assert.match(error.cause?.message || '', /Provider attempt must belong/);
      return true;
    },
  );
  assert.equal(broker.requests.length, 1);
  assert.equal(
    storage.db.prepare('SELECT status FROM memory_dreaming_runs').get().status,
    'failed',
  );
  assert.equal(storage.getResidentAutonomySettings('resident-a').last_dream_status, 'failed');
});

test('Dreaming stops when its parent House turn becomes terminal between stages', async () => {
  const events = Array.from({ length: 5 }, (_, index) => ({
    id: 'turn-ended-during-dream-' + index,
    content: 'Recorded experience ' + index,
    occurred_at: '2026-12-10T0' + index + ':00:00.000Z',
  }));
  const storage = makeStorage({ events });
  let parentTurnEnded = false;
  const broker = responseBroker({
    onExecute(request) {
      const payload = JSON.parse(request.messages[1].content);
      if (payload.purpose === 'reflect_batch' && !parentTurnEnded) {
        parentTurnEnded = true;
        storage.turns.get(request.turn_id).status = 'completed';
      }
    },
  });
  const coordinator = new DreamingCoordinator({
    storage,
    turnCoordinator: storage.turnCoordinator,
    broker,
    model: { provider_id: 'ollama', model_id: 'qwen3:4b' },
    now: () => new Date('2026-12-11T00:45:00.000Z'),
    minIntervalMs: 24 * 60 * 60 * 1000,
    minExperiences: 5,
  });

  await assert.rejects(
    coordinator.runManual('resident-a', {
      conversation_id: 'conversation-manual',
      turn_id: 'turn-manual',
      source_message_id: 'message-manual',
    }),
    error => {
      assert.equal(error.code, 'dreaming_parent_turn_not_running');
      assert.equal(error.houseTurnNotRunning, true);
      assert.deepEqual(error.houseTurnState, {
        turn_id: 'turn-manual',
        resident_id: 'resident-a',
        observed_resident_id: 'resident-a',
        observed_status: 'completed',
      });
      return true;
    },
  );

  assert.equal(broker.requests.length, 1,
    'no later reflection or desire stage may dispatch against a terminal parent turn');
  assert.equal(broker.requests[0].turn_id, 'turn-manual');
  assert.equal(
    storage.db.prepare('SELECT status FROM memory_dreaming_runs').get().status,
    'failed',
    'the Dreaming run is recorded as failed rather than a misleading partial completion',
  );
  assert.equal(
    storage.getResidentAutonomySettings('resident-a').last_dream_status,
    'failed',
  );
  assert.equal(
    storage.db.prepare('SELECT COUNT(*) AS count FROM memory_dreaming_cursors').get().count,
    0,
    'an invalidated parent turn must not advance the Dreaming experience cursor',
  );
});

test('resident-initiated dreaming bypasses scheduled autonomy, interval, and experience thresholds', async () => {
  const storage = makeStorage({
    events: [{
      id: 'manual-experience-1',
      content: 'A recent experience worth reflecting on',
      occurred_at: '2026-12-11T00:30:00.000Z',
    }],
    settings: {
      enabled: false,
      last_dreamed_at: '2026-12-11T00:00:00.000Z',
      last_dream_status: 'completed',
    },
  });
  const broker = responseBroker();
  const coordinator = new DreamingCoordinator({
    storage,
    turnCoordinator: storage.turnCoordinator,
    broker,
    model: { provider_id: 'ollama', model_id: 'qwen3:4b' },
    now: () => new Date('2026-12-11T00:45:00.000Z'),
    minIntervalMs: 24 * 60 * 60 * 1000,
    minExperiences: 5,
  });

  const result = await coordinator.runManual('resident-a', {
    conversation_id: 'conversation-manual',
    turn_id: 'turn-manual',
    source_message_id: 'message-manual',
  });

  assert.equal(result.status, 'completed');
  assert.equal(result.trigger, 'manual');
  assert.equal(result.source_count, 1);
  assert.equal(result.memory_count, 1);
  assert.equal(storage.memories.length, 1);
  assert.equal(storage.getResidentAutonomySettings('resident-a').enabled, false);
  assert.equal(storage.getResidentAutonomySettings('resident-a').last_dream_trigger, 'manual');
  assert.equal(storage.activities[0].details.conversation_id, 'conversation-manual');
  assert.equal(storage.activities[0].details.turn_id, 'turn-manual');
  assert.ok(broker.requests.every(request => request.turn_id === 'turn-manual'));
  assert.equal(storage.turnAdmissions.length, 0, 'manual dreaming must reuse its parent turn without nested House admission');
  assert.equal(storage.activities[0].details.source_message_id, 'message-manual');
  assert.deepEqual(
    storage.activities.map(activity => [activity.status, activity.details.trigger]),
    [['started', 'manual'], ['completed', 'manual']],
  );
  assert.deepEqual(
    await coordinator.runIfDue('resident-a'),
    { status: 'skipped', reason: 'autonomy_disabled' },
    'manual dreaming must not silently enable scheduled autonomy',
  );
});

test('scheduled dreaming skips when there is not enough new experience', async () => {
  const storage = makeStorage({
    events: [{
      id: 'message-1',
      content: 'Only one experience',
      occurred_at: '2026-12-10T00:00:00.000Z',
    }],
  });
  const broker = responseBroker();
  const coordinator = new DreamingCoordinator({
    storage,
    turnCoordinator: storage.turnCoordinator,
    broker,
    model: { provider_id: 'ollama', model_id: 'qwen3:4b' },
    minExperiences: 5,
  });

  const result = await coordinator.runIfDue('resident-a');
  assert.equal(result.status, 'skipped');
  assert.equal(result.reason, 'not_enough_new_experience');
  assert.equal(broker.requests.length, 0);
  assert.equal(storage.memories.length, 0);
});

test('scheduled dreaming does not run for residents who have autonomy disabled', async () => {
  const storage = makeStorage({
    events: [],
    settings: { enabled: false },
  });
  const broker = responseBroker();
  const coordinator = new DreamingCoordinator({
    storage,
    turnCoordinator: storage.turnCoordinator,
    broker,
    model: { provider_id: 'ollama', model_id: 'qwen3:4b' },
  });

  const result = await coordinator.runIfDue('resident-a');
  assert.deepEqual(result, { status: 'skipped', reason: 'autonomy_disabled' });
  assert.equal(broker.requests.length, 0);
});


test('dreaming uses the resident configured model rather than the server fallback', async () => {
  const events = Array.from({ length: 5 }, (_, index) => ({
    id: `configured-model-${index}`,
    content: `Experience ${index}`,
    occurred_at: `2026-12-10T0${index}:00:00.000Z`,
  }));
  const storage = makeStorage({ events });
  storage.getResident = id => ({
    id,
    state: { configuration: { model: 'ollama/qwen3-coder-next:latest' } },
  });
  const broker = responseBroker();
  const coordinator = new DreamingCoordinator({
    storage,
    turnCoordinator: storage.turnCoordinator,
    broker,
    model: { provider_id: 'ollama', model_id: 'qwen3:4b' },
    now: () => new Date('2026-12-11T00:00:00.000Z'),
  });

  const result = await coordinator.runIfDue('resident-a');

  assert.equal(result.status, 'completed');
  assert.ok(broker.requests.length > 0);
  assert.ok(broker.requests.every(request =>
    request.model.model_id === 'qwen3-coder-next:latest'));
});


test('dreaming uses the canonical legacy model assignment when primary config is invalid', async () => {
  const events = Array.from({ length: 5 }, (_, index) => ({
    id: `legacy-model-${index}`,
    content: `Experience ${index}`,
    occurred_at: `2026-12-10T0${index}:00:00.000Z`,
  }));
  const storage = makeStorage({ events });
  storage.getResident = id => ({
    id,
    state: { configuration: { model: { provider_id: 'ollama' } } },
    model: 'ollama/gemma3:4b',
  });
  const broker = responseBroker();
  const coordinator = new DreamingCoordinator({
    storage,
    turnCoordinator: storage.turnCoordinator,
    broker,
    model: { provider_id: 'ollama', model_id: 'qwen3:4b' },
    now: () => new Date('2026-12-11T00:00:00.000Z'),
  });
  const result = await coordinator.runIfDue('resident-a');
  assert.equal(result.status, 'completed');
  assert.ok(broker.requests.length > 0);
  assert.ok(broker.requests.every(request => request.model.model_id === 'gemma3:4b'));
});

test('failed scheduled dreaming backs off briefly and retries instead of waiting a full day', async () => {
  const events = Array.from({ length: 5 }, (_, index) => ({
    id: `dream-retry-${index}`,
    content: `Experience ${index}`,
    occurred_at: `2026-12-10T0${index}:00:00.000Z`,
  }));
  const storage = makeStorage({ events });
  let now = new Date('2026-12-11T00:00:00.000Z');
  let fail = true;
  const successfulBroker = responseBroker();
  let provisionalWake = null;
  const broker = {
    requests: [],
    async execute(request, options) {
      this.requests.push(request);
      if (provisionalWake === null) {
        provisionalWake = storage.getResidentAutonomySettings('resident-a').last_dream_next_retry_at;
      }
      if (fail) throw new Error('temporary Ollama transport failure');
      return successfulBroker.execute(request, options);
    },
  };
  const coordinator = new DreamingCoordinator({
    storage, turnCoordinator: storage.turnCoordinator, broker,
    model: { provider_id: 'ollama', model_id: 'qwen3:4b' },
    now: () => new Date(now),
    minExperiences: 5,
  });

  const partial = await coordinator.runIfDue('resident-a');
  assert.equal(partial.status, 'partial');
  assert.equal(provisionalWake, '2026-12-11T00:05:00.000Z');
  assert.equal(storage.getResidentAutonomySettings('resident-a').last_dream_failure_count, 1);
  const failedAttemptRequestCount = broker.requests.length;

  now = new Date('2026-12-11T00:04:00.000Z');
  const backoff = await coordinator.runIfDue('resident-a');
  assert.equal(backoff.reason, 'dream_failure_backoff');
  assert.equal(broker.requests.length, failedAttemptRequestCount);

  now = new Date('2026-12-11T00:05:00.000Z');
  fail = false;
  const recovered = await coordinator.runIfDue('resident-a');
  assert.equal(recovered.status, 'completed');
  assert.equal(storage.getResidentAutonomySettings('resident-a').last_dream_failure_count, 0);
  assert.equal(storage.getResidentAutonomySettings('resident-a').last_dream_next_retry_at, null);
});

test('incremental dreaming treats SQLite timestamps as UTC and only reflects new experiences', async () => {
  const events = Array.from({ length: 6 }, (_, index) => ({
    id: `incremental-${index}`,
    content: `Experience ${index}`,
    occurred_at: `2026-12-10 0${index}:00:00`,
  }));
  const storage = makeStorage({
    events,
    settings: {
      enabled: true,
      last_dreamed_at: '2026-12-10T03:00:00.000Z',
    },
  });
  const broker = responseBroker();
  const coordinator = new DreamingCoordinator({
    storage,
    turnCoordinator: storage.turnCoordinator,
    broker,
    model: { provider_id: 'ollama', model_id: 'qwen3:4b' },
    // More than 24 hours after the previous successful dream, while the
    // two newest SQLite UTC timestamps remain newer than that checkpoint.
    now: () => new Date('2026-12-11T04:00:00.000Z'),
    minExperiences: 2,
  });

  const result = await coordinator.runIfDue('resident-a');
  assert.equal(result.status, 'completed');
  assert.equal(result.source_count, 2);
  const reflected = JSON.parse(broker.requests[0].messages[1].content);
  assert.deepEqual(
    reflected.experiences.map(event => event.id),
    ['message:incremental-4', 'message:incremental-5'],
  );
});


test('dreaming preserves valid reflection batches when another batch is malformed', async () => {
  const events = Array.from({ length: 6 }, (_, index) => ({
    id: `partial-${index}`, content: `Experience ${index}`,
    occurred_at: `2026-12-10T0${index}:00:00.000Z`,
  }));
  const storage = makeStorage({ events });
  const broker = { async execute(request, { onEvent }) {
    const payload = JSON.parse(request.messages[1].content);
    const response = payload.purpose === 'reflect_batch'
      ? (payload.batch_index === 0
        ? '[{"type":"lesson","content":"Valid lesson","source_ids":["message:partial-0"]}]'
        : '[{"type":"lesson","content":')
      : JSON.stringify(payload.proposals || []);
    await onEvent({ type: 'content.delta', data: { text: response } });
    return { status: 'completed' };
  }};
  const coordinator = new DreamingCoordinator({
    storage, turnCoordinator: storage.turnCoordinator, broker, model: { provider_id: 'ollama', model_id: 'qwen3:4b' },
    now: () => new Date('2026-12-11T00:00:00.000Z'), batchSize: 3,
  });
  const result = await coordinator.runManual('resident-a', { turn_id: 'turn-manual-partial' });
  assert.equal(result.status, 'partial');
  assert.equal(result.memory_count, 1);
  assert.equal(result.reflection_errors.length, 2, 'the summary plus six messages span three batches');
  assert.equal(storage.getResidentAutonomySettings('resident-a').last_dreamed_at, undefined);
  assert.equal(storage.getResidentAutonomySettings('resident-a').last_dream_status, 'partial');
});




test('scheduled Dreaming preserves an uncertain provider attempt as an interrupted House turn', async () => {
  const events = Array.from({ length: 5 }, (_, index) => ({
    id: `uncertain-dream-${index}`,
    content: `Recorded experience ${index}`,
    occurred_at: `2026-12-10T0${index}:00:00.000Z`,
  }));
  const storage = makeStorage({ events });
  const broker = responseBroker({ uncertainPurpose: 'reflect_batch' });
  const coordinator = new DreamingCoordinator({
    storage,
    turnCoordinator: storage.turnCoordinator,
    broker,
    model: { provider_id: 'ollama', model_id: 'qwen3:4b' },
    now: () => new Date('2026-12-11T00:00:00.000Z'),
    minExperiences: 5,
  });

  await assert.rejects(
    coordinator.runIfDue('resident-a'),
    error => error.code === 'inference_cancellation_unconfirmed' &&
      error.cancellationConfirmed === false,
  );

  const houseTurnId = broker.requests[0].turn_id;
  assert.equal(storage.getConversationTurn(houseTurnId).status, 'interrupted');
  assert.match(storage.getConversationTurn(houseTurnId).error, /could not be confirmed/i);
  const lifecycle = storage.getResidentAutonomySettings('resident-a').lifecycle;
  assert.equal(lifecycle.mode, 'asleep');
  assert.equal(lifecycle.reason, 'provider_outcome_uncertain');
  assert.equal(lifecycle.system_paused, true);
});

test('scheduled Dreaming reuses its admission lease when broker validation fails before claim', async () => {
  const events = Array.from({ length: 5 }, (_, index) => ({
    id: `pre-claim-${index}`,
    content: `Recorded experience ${index}`,
    occurred_at: `2026-12-10T0${index}:00:00.000Z`,
  }));
  const storage = makeStorage({ events });
  let rejectBeforeClaim = true;
  let firstAdmissionLease = null;
  const broker = responseBroker({
    onExecute(request, options) {
      const payload = JSON.parse(request.messages[1].content);
      if (payload.purpose === 'reflect_batch' && rejectBeforeClaim) {
        rejectBeforeClaim = false;
        firstAdmissionLease = options.admissionLease;
        throw new Error('Simulated broker validation rejection before admission claim');
      }
      if (payload.purpose === 'identify_desires') {
        assert.equal(options.admissionLease, firstAdmissionLease,
          'the next stage must retain the coordinator permit when the first broker call never claimed it');
      }
    },
  });
  const coordinator = new DreamingCoordinator({
    storage,
    turnCoordinator: storage.turnCoordinator,
    broker,
    model: { provider_id: 'ollama', model_id: 'qwen3:4b' },
    now: () => new Date('2026-12-11T00:00:00.000Z'),
    minExperiences: 5,
  });

  const result = await coordinator.runIfDue('resident-a');

  assert.equal(result.status, 'partial');
  assert.equal(result.reflection_errors.length, 1);
  assert.ok(firstAdmissionLease);
  assert.equal(broker.admissionLeases[0], firstAdmissionLease);
  assert.equal(broker.admissionLeases[1], firstAdmissionLease);
  assert.equal(firstAdmissionLease.getSnapshot().claimed, true,
    'the follow-up stage should consume and release the retained permit');
  assert.equal(firstAdmissionLease.getSnapshot().released, true);
  const houseTurnId = broker.requests[0].turn_id;
  assert.equal(storage.getConversationTurn(houseTurnId).status, 'completed');
  assert.equal(storage.turnAdmissions.length, 1);
});

test('a desire-stage failure leaves scheduled dreaming partial and does not consume its experience cursor', async () => {
  const events = Array.from({ length: 5 }, (_, index) => ({
    id: `desire-retry-${index}`,
    content: `Recorded experience ${index}`,
    occurred_at: `2026-12-10T0${index}:00:00.000Z`,
  }));
  const storage = makeStorage({ events });
  const broker = responseBroker({ failDesires: true });
  const coordinator = new DreamingCoordinator({
    storage,
    turnCoordinator: storage.turnCoordinator,
    broker,
    model: { provider_id: 'ollama', model_id: 'qwen3:4b' },
    now: () => new Date('2026-12-11T00:00:00.000Z'),
    minExperiences: 5,
  });

  const result = await coordinator.runIfDue('resident-a');

  assert.equal(result.status, 'partial');
  assert.match(result.desire_error, /Test desire formation failure/);
  assert.equal(storage.getResidentAutonomySettings('resident-a').last_dream_status, 'partial');
  assert.equal(storage.getResidentAutonomySettings('resident-a').last_dreamed_at, undefined);
  assert.equal(
    storage.db.prepare('SELECT resident_id FROM memory_dreaming_cursors WHERE resident_id = ?').get('resident-a'),
    undefined,
    'incomplete Dreaming must not advance the durable experience cursor',
  );
  assert.equal(storage.turns.get(broker.requests[0].turn_id).status, 'completed',
    'the House execution turn is terminal even though the Dreaming session is partial');
  const durableRun = storage.db.prepare(
    'SELECT status, error FROM memory_dreaming_runs WHERE resident_id = ?',
  ).get('resident-a');
  assert.equal(durableRun.status, 'partial');
  assert.match(durableRun.error, /desire formation: Test desire formation failure/);
});

test('dreaming can create grounded desires that wake a sleeping resident', async () => {
  const events = Array.from({ length: 5 }, (_, index) => ({
    id: `desire-event-${index}`,
    content: `A question or discovery from experience ${index}`,
    occurred_at: `2026-12-10T0${index}:00:00.000Z`,
  }));
  const storage = makeStorage({ events });
  const broker = responseBroker({
    desires: [{
      type: 'desire',
      content: 'Investigate the unresolved question that emerged in this conversation.',
    }],
  });
  const coordinator = new DreamingCoordinator({
    storage, turnCoordinator: storage.turnCoordinator, broker, model: { provider_id: 'ollama', model_id: 'qwen3:4b' },
    now: () => new Date('2026-12-11T00:00:00.000Z'), minExperiences: 5,
  });

  const result = await coordinator.runIfDue('resident-a');
  assert.equal(result.status, 'completed');
  assert.equal(result.desire_count, 1);
  assert.equal(result.desires[0].status, 'active');
  const lifecycle = storage.getResidentAutonomySettings('resident-a').lifecycle;
  assert.equal(lifecycle.mode, 'awake');
  assert.equal(lifecycle.reason, 'new_desire');
  assert.equal(lifecycle.items.at(-1).type, 'desire');
  assert.equal(lifecycle.items.at(-1).payload.content, result.desires[0].content);
});


test('Dreaming supplies existing desires and active intentions to novelty evaluation', async () => {
  const events = Array.from({ length: 5 }, (_, index) => ({
    id: `novelty-experience-${index}`,
    content: `A distinct recorded discovery number ${index}`,
    occurred_at: `2026-12-10T0${index}:00:00.000Z`,
  }));
  const storage = makeStorage({
    events,
    settings: {
      enabled: true,
      lifecycle: {
        version: 1, mode: 'asleep', reason: 'no_pending_work',
        desires: [{
          id: 'desire-existing-interest',
          content: 'Understand why internal autonomy repeats the same work.',
          status: 'considered',
          source_ids: ['older-experience'],
        }],
        intentions: [{
          id: 'intention-existing-interest',
          title: 'Improve autonomy continuity',
          description: 'Make ongoing work build on earlier discoveries.',
          next_action: 'Compare evidence from the last work slice.',
          status: 'active',
        }],
        items: [],
      },
    },
  });
  const broker = responseBroker();
  const coordinator = new DreamingCoordinator({
    storage,
    turnCoordinator: storage.turnCoordinator,
    broker,
    model: { provider_id: 'ollama', model_id: 'ornith-1.5:9b' },
    now: () => new Date('2026-12-11T00:00:00.000Z'),
    minExperiences: 5,
  });

  const result = await coordinator.runManual('resident-a', { turn_id: 'turn-manual' });
  assert.equal(result.status, 'completed');
  const request = broker.requests.find(item =>
    JSON.parse(item.messages[1].content).purpose === 'identify_desires',
  );
  assert.ok(request);
  const payload = JSON.parse(request.messages[1].content);
  assert.equal(payload.existing_desires[0].id, 'desire-existing-interest');
  assert.equal(payload.existing_desires[0].status, 'considered');
  assert.equal(payload.active_intentions[0].id, 'intention-existing-interest');
  assert.equal(payload.active_intentions[0].next_action, 'Compare evidence from the last work slice.');
});
