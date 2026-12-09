/**
 * Minimal House-owned text resident runtime.
 *
 * This first native runtime deliberately handles one bounded text inference
 * request per House turn. It owns no durable resident identity, conversation
 * history, memory, tools, or autonomy. Those remain House Core responsibilities
 * and are intentionally not simulated here.
 */
import { randomUUID } from 'node:crypto';
import { HouseInferenceBroker } from '../inference/inference-broker.js';
import { RUNTIME_ADAPTER_CONTRACT_VERSION } from './contract.js';

function normalizeModel(model) {
  if (model && typeof model === 'object') {
    const providerId = model.provider_id;
    const modelId = model.model_id;
    if (typeof providerId !== 'string' || !providerId.trim() ||
        typeof modelId !== 'string' || !modelId.trim()) {
      throw new TypeError('House text runtime model requires provider_id and model_id');
    }
    return Object.freeze({ provider_id: providerId, model_id: modelId });
  }
  if (typeof model !== 'string' || !model.trim()) {
    throw new TypeError('House text runtime requires an explicit model');
  }
  const separator = model.indexOf('/');
  if (separator <= 0 || separator === model.length - 1) {
    throw new TypeError('House text runtime model must use provider/model format');
  }
  return Object.freeze({
    provider_id: model.slice(0, separator),
    model_id: model.slice(separator + 1),
  });
}

export class HouseTextResidentRuntime {
  constructor({ broker, model, storage, runtimeId } = {}) {
    if (!(broker instanceof HouseInferenceBroker) &&
        (!broker || typeof broker.execute !== 'function')) {
      throw new TypeError('HouseTextResidentRuntime requires a House inference broker');
    }
    this.contractVersion = RUNTIME_ADAPTER_CONTRACT_VERSION;
    this.adapterId = 'house-text';
    this.runtimeId = runtimeId || `house-text-${randomUUID()}`;
    this.broker = broker;
    this.model = normalizeModel(model);
    this.storage = storage || null;
    this.activeSessions = new Map();
    this.activeTurns = new Map();
    this.isInitialized = false;
    this.stopped = false;
  }

  async initialize() {
    if (this.stopped) throw new Error('House text runtime has been stopped');
    this.isInitialized = true;
    return this;
  }

  #readResident(residentId) {
    if (typeof residentId !== 'string' || !residentId.trim()) {
      throw new TypeError('House text runtime requires a House resident ID');
    }
    const resident = this.storage?.getResident?.(residentId);
    if (this.storage && !resident) throw new Error(`House resident not found: ${residentId}`);
    return resident || null;
  }

  async provisionResident(resident) {
    if (!this.isInitialized || this.stopped) throw new Error('House text runtime is not available');
    if (!resident || typeof resident.id !== 'string' || !resident.id.trim()) {
      throw new TypeError('provisionResident requires a House resident snapshot');
    }
    this.activeSessions.set(resident.id, Object.freeze({ resident_id: resident.id }));
    // No backend session or provider identifier exists in this runtime.
    return Object.freeze({ association: Object.freeze({}) });
  }

  async restoreResident(residentId) {
    if (!this.isInitialized || this.stopped) throw new Error('House text runtime is not available');
    const resident = this.#readResident(residentId);
    this.activeSessions.set(residentId, Object.freeze({ resident_id: residentId }));
    return Object.freeze({ association: Object.freeze({}) });
  }

  async configureResident(residentId) {
    this.#readResident(residentId);
    if (!this.activeSessions.has(residentId)) {
      throw new Error(`House resident is not provisioned in text runtime: ${residentId}`);
    }
    return true;
  }

  async executeTurn(request) {
    if (!this.isInitialized || this.stopped) throw new Error('House text runtime is not available');
    if (!request || typeof request !== 'object') throw new TypeError('House text runtime requires a turn request');
    const { turn_id: turnId, resident_id: residentId, input, execution_context: executionContext } = request;
    if (typeof turnId !== 'string' || !turnId.trim() ||
        typeof residentId !== 'string' || !residentId.trim()) {
      throw new TypeError('House text runtime requires House turn and resident IDs');
    }
    if (!input || input.role !== 'user' || typeof input.content !== 'string' || !input.content.trim()) {
      throw new TypeError('House text runtime currently accepts one non-empty user text input');
    }
    if (!this.activeSessions.has(residentId)) {
      throw new Error(`House resident is not provisioned in text runtime: ${residentId}`);
    }
    if (!executionContext?.inferenceAdmission ||
        typeof executionContext.markDispatched !== 'function' ||
        !executionContext.signal) {
      throw new TypeError('House text runtime requires an admitted House execution context');
    }
    if (this.activeTurns.has(residentId)) {
      throw new Error(`House text runtime already has an active turn for resident ${residentId}`);
    }

    const resident = this.#readResident(residentId);
    const systemPrompt = typeof resident?.system_prompt === 'string' && resident.system_prompt.trim()
      ? resident.system_prompt
      : 'You are an AI resident of The House. Respond helpfully and honestly.';
    const messages = [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: input.content },
    ];
    const options = request.options || {};
    const inferenceOptions = {};
    for (const key of ['temperature', 'top_p', 'max_output_tokens', 'stop']) {
      if (options[key] !== undefined) inferenceOptions[key] = options[key];
    }

    let content = '';
    const active = { turnId, residentId };
    this.activeTurns.set(residentId, active);
    try {
      if (executionContext.signal.aborted) {
        throw executionContext.signal.reason || new Error('House turn cancelled before inference dispatch');
      }
      // The House coordinator already owns and transferred the global permit.
      // Mark the exact boundary immediately before the broker can dispatch.
      executionContext.markDispatched();
      const result = await this.broker.execute({
        request_id: turnId,
        turn_id: turnId,
        resident_id: residentId,
        model: this.model,
        messages,
        options: inferenceOptions,
        deadline_at: typeof options.deadline_at === 'string' ? options.deadline_at : null,
        signal: executionContext.signal,
      }, {
        admissionLease: executionContext.inferenceAdmission,
        onEvent: async event => {
          if (event.type === 'content.delta') {
            content += event.data.text;
            if (typeof request.event_reporter === 'function') {
              await request.event_reporter('assistant.content.delta', { text: event.data.text });
            }
          }
        },
      });
      if (result.status !== 'completed' || !content.trim()) {
        throw new Error('House text inference completed without assistant text');
      }
      return Object.freeze({
        content,
        adapter_metadata: Object.freeze({
          runtime: 'house-text',
          inference_provider: this.model.provider_id,
          model: this.model.model_id,
        }),
      });
    } catch (error) {
      if (error?.code === 'inference_cancellation_unconfirmed' ||
          error?.cancellationConfirmed === false) {
        error.houseRuntimeOutcomeUncertain = true;
      }
      throw error;
    } finally {
      if (this.activeTurns.get(residentId) === active) this.activeTurns.delete(residentId);
    }
  }

  async deleteResident(residentId) {
    this.activeSessions.delete(residentId);
  }

  async stop() {
    this.stopped = true;
    this.isInitialized = false;
    this.activeSessions.clear();
    this.activeTurns.clear();
  }
}
