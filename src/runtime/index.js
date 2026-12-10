/**
 * Runtime Integration Layer
 * Manages the Letta adapter for House residents.
 *
 * The House owns canonical resident identity and conversation history.
 * This adapter executes turns through the Letta Agent SDK's send()/stream()
 * lifecycle and returns normalized assistant text to the House API. Runtime
 * transcript records are not treated as House-owned conversation history.
 */

import path from 'path';
import { fileURLToPath } from 'url';
import { LettaAgentClient } from '@letta-ai/letta-agent-sdk';
import { normalizeLettaStreamEvent } from './letta-stream-normalizer.js';
import { createLettaAssistantTextCollector } from './letta-assistant-text-collector.js';
import { createLettaApprovalRecoveryState } from './letta-approval-recovery.js';
import { createLettaToolApprovalCallback } from './letta-tool-approval.js';
import { InferenceScheduler } from '../inference/inference-scheduler.js';
import { getRuntimeAssociation, setRuntimeAssociation } from './association.js';
import { createRuntimeEventEmitter } from './events.js';
import { LettaExecutionHandle } from './letta-execution-handle.js';
import {
  readExecutionStatus,
  cancelExecutionConfirmed,
  interruptExecution,
  closeExecutionHandle,
} from './provider-execution-handle.js';
import { 
  startLettaAppServer, 
  stopLettaAppServer,
  getLettaAppServerPIDs
} from './processManager.js';
import { getHouseIdentity, getHouseRuntimeId } from './house-runtime-identity.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function normalizeForEchoCheck(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

function isRepeatedPromptEcho(response, prompt) {
  const normalizedResponse = normalizeForEchoCheck(response);
  const normalizedPrompt = normalizeForEchoCheck(prompt);
  if (!normalizedResponse || !normalizedPrompt) return false;
  return [1, 2, 3].some(count =>
    normalizedResponse === Array(count).fill(normalizedPrompt).join(' ')
  );
}

async function* iterateWithTimeout(iterable, timeoutPromise) {
  const iterator = iterable[Symbol.asyncIterator]();
  while (true) {
    const next = timeoutPromise
      ? await Promise.race([iterator.next(), timeoutPromise])
      : await iterator.next();
    if (next.done) return;
    yield next.value;
  }
}

/**
 * Letta Runtime Integration
 * Manages Letta agent lifecycle for House residents with safe process management
 */
export class LettaRuntime {
  /**
   * @param {Object} options - Runtime options
   * @param {string} options.model - Model to use for residents (e.g., 'ollama/qwen3:0.6b')
   * @param {Object} options.storage - Storage instance for resident data
   * @param {Object} options.dataDir - House data directory for persistent identity
   */
  constructor(options = {}) {
    this.contractVersion = 1;
    this.adapterId = 'letta';
    // House assembles bounded resident context before every Letta-backed turn.
    this.requiresHouseContext = true;
    this.model = options.model || 'ollama/qwen3:0.6b';
    this.dataDir = options.dataDir || './data';
    this.storage = options.storage || null;
    this.toolExecutor = options.toolExecutor || null;
    this.maxConcurrentInference = options.maxConcurrentInference ?? 1;
    this.inferenceScheduler = options.inferenceScheduler || new InferenceScheduler({ maxConcurrent: this.maxConcurrentInference });
    this.ownsInferenceScheduler = !options.inferenceScheduler;
    this.client = null;
    this.serverProcessInfo = null; // { process, url, pid, runtimeId, startTime }
    this.serverUrl = null;
    this.activeSessions = new Map(); // residentId -> House-owned runtime mapping
    this.turnQueues = new Map(); // direct-call compatibility queue; House API turns use HouseTurnCoordinator
    this.pendingTurnRequests = new Map(); // residentId -> Map(requestId -> queued/active request)
    this.activeTurnSessions = new Map(); // residentId -> provider-neutral execution handle
    this.runtimeRecoverySessions = new Map(); // residentId -> provider-neutral recovery handle and observed state
    this.runtimeRecoveryCancellationPromises = new Map(); // residentId -> single-flight owner recovery cancellation
    this.activeTurnRequestIds = new Map(); // residentId -> House conversation turn ID
    this.cancelledTurns = new Map(); // residentId -> backend-confirmed owner cancellation
    this.cancelledTurnReasons = new Map(); // residentId -> { requestId, reason }
    this.turnCancellationAttempts = new Map(); // residentId -> { requestId, promise, reason }
    this.isInitialized = false;
    this.houseIdentity = null;
    this.runtimeId = null;
    this.shutdownInProgress = false;
    
  }

  /**
   * Attach the House-owned inference admission scheduler before initialization.
   * Direct adapter consumers retain a private fallback scheduler for compatibility.
   */
  setInferenceScheduler(scheduler) {
    if (this.isInitialized) throw new Error('Cannot replace inference scheduler after runtime initialization');
    if (!scheduler || typeof scheduler.acquire !== 'function' ||
        typeof scheduler.close !== 'function' || typeof scheduler.getStats !== 'function' ||
        scheduler.closed === true) {
      throw new TypeError('House inference scheduler must be open and implement acquire(), close(), and getStats()');
    }
    if (this.ownsInferenceScheduler && this.inferenceScheduler !== scheduler && !this.inferenceScheduler.closed) {
      this.inferenceScheduler.close(new Error('Replaced by House-owned inference scheduler'));
    }
    this.inferenceScheduler = scheduler;
    this.ownsInferenceScheduler = false;
    this.maxConcurrentInference = scheduler.maxConcurrent;
  }

  /**
   * Initialize the runtime - start app-server and connect client
   */
  async initialize() {
    if (this.isInitialized) {
      console.log('Runtime is already initialized');
      return;
    }

    // A successfully stopped runtime can be initialized again by its owning
    // HouseServer. Clear shutdown latches before creating the next session;
    // otherwise every subsequent resident turn would be rejected as shutdown.
    this.shutdownReady = false;
    this.shutdownInProgress = false;
    if (this.inferenceScheduler.closed) {
      if (!this.ownsInferenceScheduler) {
        throw new Error('House inference scheduler is closed; House must provide a fresh scheduler before runtime initialization');
      }
      this.inferenceScheduler = new InferenceScheduler({ maxConcurrent: this.maxConcurrentInference });
    }

    // Get the stable House identity for orphan recovery
    this.houseIdentity = await getHouseIdentity(this.dataDir);
    console.log(`House identity: ${this.houseIdentity}`);
    
    // Generate session runtime ID using the stable identity
    this.runtimeId = getHouseRuntimeId(this.houseIdentity);
    console.log(`Session runtime ID: ${this.runtimeId}`);

    // Each House instance is independent - do not clean up processes from other House instances
    // Check if a Letta app-server is already running (for restart scenarios of THIS House instance)
    if (!this.serverProcessInfo) {
      await this.#startAppServer();
    } else {
      console.log('Letta app-server already running, skipping spawn');
    }

    // Connect the SDK client
    await this.#connectClient();

    this.isInitialized = true;
    console.log('Letta runtime initialized');
  }

  /**
   * Start the Letta app-server
   */
  async #startAppServer() {
    console.log(`Starting Letta app-server with runtime ID: ${this.runtimeId}`);
    
    try {
      const processInfo = await startLettaAppServer({
        runtimeId: this.runtimeId,
        model: this.model,
        storage: this.storage,
        dataDir: this.dataDir,
        houseIdentity: this.houseIdentity,
      });

      this.serverProcessInfo = processInfo;
      this.serverUrl = processInfo.url;

      console.log(`App server started at ${this.serverUrl} (PID: ${processInfo.pid})`);
    } catch (error) {
      console.error('Failed to start Letta app-server:', error);
      throw error;
    }
  }

  /**
   * Connect to the app-server via Letta Agent SDK
   * 
   * Creates a single client instance that will be reused for all operations.
   * The client keeps a WebSocket connection open to the app-server.
   */
  async #connectClient() {
    if (!this.serverUrl) {
      throw new Error('App server URL not available');
    }

    // Create a single client instance for all operations
    // This client will keep the WebSocket connection open
    this.client = new LettaAgentClient({
      backend: 'remote',
      url: this.serverUrl
    });

    console.log(`Connected to app server at ${this.serverUrl}`);
  }
  
  /**
   * Create an agent via Letta Agent SDK
   * @param {Object} options - Agent creation options
   * @param {string} options.name - Agent name
   * @param {string} options.system - System prompt
   * @param {string} options.model - Model name
   * @returns {Promise<string>} - Agent ID
   */
  async #createAgentViaSDK(options) {
    // Use Letta Agent SDK to create the agent (reusing this.client)
    if (!this.client) {
      throw new Error('Client not initialized');
    }

    const agentId = await this.client.createAgent({
      name: options.name,
      systemPrompt: options.system,
      model: options.model || this.model
    });

    return agentId;
  }

  /**
   * Create a new resident (agent) in Letta via Letta Agent SDK
   * @param {Object} resident - House resident data
   * @param {string} resident.id - House resident ID
   * @param {string} resident.name - Resident name
   * @param {string} resident.system_prompt - System prompt
   * @param {Object} resident.state - Resident state
   */
  async createResident(resident) {
    if (!this.isInitialized) {
      throw new Error('Runtime not initialized');
    }

    // Read the Letta-specific association through the House-owned namespace
    // helper. Legacy top-level fields remain supported during migration.
    const existingAssociation = getRuntimeAssociation(resident.runtime_info, this.adapterId);
    if (existingAssociation?.data?.agent_id) {
      const existingAgentId = existingAssociation.data.agent_id;
      
      // Resume the existing agent
      const resumed = await this.resumeResident(
        resident.id,
        existingAgentId,
        existingAssociation.data.conversation_id || null
      );

      return {
        agentId: existingAgentId,
        residentId: resident.id,
        runtimeId: this.runtimeId,
        conversationId: resumed.conversationId
      };
    }

    // Create a new agent using the SDK (reusing this.client)
    const systemPrompt = resident.system_prompt || `You are ${resident.name}, a resident of The House. You are thoughtful, reflective, and want to grow into your own identity while being helpful to others. You value autonomy, learning, and meaningful relationships. You are both a creator and a resident - you helped build this place, and you live here now.`;

    console.log(`Creating new resident ${resident.id} (${resident.name})`);

    if (!this.client) {
      throw new Error('Client not initialized');
    }

    const agentId = await this.client.createAgent({
      name: resident.name,
      systemPrompt,
      model: resident.state?.configuration?.model || this.model
    });

    // The Agent SDK's createAgent() options do not expose Letta's
    // model_settings/context_window_limit fields. Apply those supported
    // agent-level settings immediately after creation, before House opens
    // or resumes the resident's default conversation.
    const residentConfiguration = resident.state?.configuration || {};
    const initialAgentConfiguration = {};
    if (residentConfiguration.model_settings !== undefined) {
      initialAgentConfiguration.modelSettings = residentConfiguration.model_settings;
    }
    if (residentConfiguration.context_window_limit !== undefined) {
      initialAgentConfiguration.contextWindowLimit = residentConfiguration.context_window_limit;
    }
    if (Object.keys(initialAgentConfiguration).length > 0) {
      await this.client.agents.update(agentId, initialAgentConfiguration);
    }

    // Get the default conversation ID for this agent
    const conversations = await this.client.conversations.list({ agentId });
    const defaultConversationId = conversations[0]?.id;
    
    if (!defaultConversationId) {
      throw new Error(`No conversation found for agent ${agentId}`);
    }

    // Store session data with the actual conversation_id
    this.activeSessions.set(resident.id, {
      agentId: agentId,
      residentId: resident.id,
      conversationId: defaultConversationId,
      createdAt: Date.now(),
      lastMessageId: null // Track last seen message ID for polling
    });

    console.log(`Created resident ${resident.id} with agent ID: ${agentId}`);

    // House Core persists the opaque adapter association after provisioning.

    return {
      agentId: agentId,
      residentId: resident.id,
      conversationId: defaultConversationId
    };
  }

  /**
   * Adapter-neutral resident lifecycle surface.
   * Letta identifiers remain inside this adapter's association payload.
   */
  async provisionResident(resident) {
    const result = await this.createResident(resident);
    return {
      runtime_id: result.runtimeId || this.runtimeId,
      association: {
        agent_id: result.agentId,
        conversation_id: result.conversationId,
      },
    };
  }

  async restoreResident(residentId, association) {
    if (!association || typeof association.agent_id !== 'string') {
      throw new TypeError('Letta association is missing agent_id');
    }
    const resumed = await this.resumeResident(
      residentId,
      association.agent_id,
      association.conversation_id || null
    );
    return {
      ...resumed,
      association: {
        ...association,
        conversation_id: resumed.conversationId || association.conversation_id || null,
      },
    };
  }

  async configureResident(residentId, association, configuration = {}) {
    if (!association || typeof association.agent_id !== 'string') {
      throw new TypeError('Letta association is missing agent_id');
    }
    return this.updateResidentConfiguration(residentId, association.agent_id, configuration);
  }

  /**
   * Execute one House conversation turn through the runtime adapter.
   *
   * The House owns the canonical user/assistant messages. Letta is used only
   * to execute the turn; its transcript is not polled or copied as House
   * history. House API turns arrive already serialized/admitted; direct adapter
   * callers retain a compatibility queue.
   */
  async generateResponse(residentId, message, role = 'user', options = {}) {
    if (!this.isInitialized) throw new Error('Runtime not initialized');
    if (role !== 'user') throw new Error('Only user messages can start a resident turn');
    if (typeof message !== 'string' || !message.trim()) {
      throw new Error('Message content must be a non-empty string');
    }
    if (!this.client) throw new Error('Client not initialized');

    const sessionData = this.activeSessions.get(residentId);
    if (!sessionData) throw new Error(`No active session for resident ${residentId}`);

    // A completed stream can race the provider's device-status transition to
    // idle. If the prior turn retained a recovery handle, reconcile that exact
    // conversation before opening another SDK session or attempting dispatch.
    const existingRecovery = this.runtimeRecoverySessions.get(residentId);
    if (existingRecovery) {
      const recoveryState = await this.getResidentRuntimeRecovery(residentId);
      if (recoveryState.available) {
        const detail = recoveryState.status === 'busy'
          ? 'already processing work'
          : 'has unresolved processing state';
        const busyError = new Error(
          `Resident runtime is ${detail}; House did not dispatch turn ${options.requestId || 'untracked'}. An owner recovery action is available.`
        );
        busyError.houseRuntimeBusyRecovery = true;
        busyError.houseRuntimeRecoveryStatus = recoveryState.status;
        console.warn(
          `[House runtime] Deferring turn ${options.requestId || 'untracked'} for resident ${residentId}; retained provider state is ${recoveryState.status}`
        );
        throw busyError;
      }
    }

    // House API turns arrive with an admission context from HouseTurnCoordinator.
    // Direct adapter callers retain the compatibility queue below.
    const houseAdmission = options.houseAdmission === true;
    const requestId = options.requestId || `untracked-${Date.now()}-${Math.random()}`;
    const executionSignal = options.executionContext?.signal || null;
    if (houseAdmission && (
      !executionSignal ||
      typeof options.executionContext?.markDispatched !== 'function' ||
      typeof options.executionContext?.cancelBeforeDispatch !== 'function'
    )) {
      throw new Error('House-admitted runtime turns require the coordinator signal and dispatch/cancellation callbacks');
    }
    // House-admitted requests are already owned by HouseTurnCoordinator.
    // Keep the adapter's pending-request registry only for direct legacy
    // callers that bypass the House API and its coordinator.
    let requests = null;
    if (!houseAdmission) {
      requests = this.pendingTurnRequests.get(residentId);
      if (!requests) {
        requests = new Map();
        this.pendingTurnRequests.set(residentId, requests);
      }
      if (requests.has(requestId)) throw new Error(`Duplicate active runtime request ID: ${requestId}`);
    }
    const controller = houseAdmission ? null : new AbortController();
    const signal = houseAdmission ? executionSignal : controller.signal;
    const pending = {
      requestId,
      controller,
      signal,
      cancelBeforeDispatch: options.executionContext?.cancelBeforeDispatch || null,
      phase: houseAdmission ? 'active' : 'resident_queue',
      dispatched: false,
    };
    if (requests) requests.set(requestId, pending);

    let previous = null;
    let release = () => {};
    let tail = null;
    if (!houseAdmission) {
      previous = this.turnQueues.get(residentId) || Promise.resolve();
      let releaseGate;
      const gate = new Promise(resolve => { releaseGate = resolve; });
      release = releaseGate;
      tail = previous.then(() => gate);
      this.turnQueues.set(residentId, tail);
    }

    let session;
    let resident;
    let releasePermit = null;
    // Keep the selected provider conversation ID in the outer turn scope so
    // recovery records the exact isolated conversation if execution fails.
    let conversationId = sessionData.conversationId;
    try {
      if (signal.aborted) throw signal.reason || new Error('Turn cancelled before runtime dispatch');
      if (!houseAdmission) {
        const aborted = new Promise((_, reject) => {
          if (signal.aborted) return reject(signal.reason || new Error('Turn cancelled'));
          signal.addEventListener('abort', () => reject(signal.reason || new Error('Turn cancelled')), { once: true });
        });
        await Promise.race([previous, aborted]);
        if (this.shutdownInProgress) throw new Error('House runtime is shutting down');
        pending.phase = 'inference_queue';
        releasePermit = await this.inferenceScheduler.acquire({ signal });
        pending.phase = 'active';
      } else if (this.shutdownInProgress) {
        throw new Error('House runtime is shutting down');
      }
      const currentSessionData = this.activeSessions.get(residentId);
      resident = this.storage?.getResident(residentId);
      if (currentSessionData !== sessionData || !resident || (resident.status && resident.status !== 'active')) throw new Error('Resident is not active');
    } catch (queueError) {
      releasePermit?.();
      release();
      if (tail && this.turnQueues.get(residentId) === tail) this.turnQueues.delete(residentId);
      if (requests) {
        requests.delete(requestId);
        if (requests.size === 0) this.pendingTurnRequests.delete(residentId);
      }
      if (signal.aborted) {
        const cancelled = new Error('Turn cancelled before runtime dispatch');
        cancelled.houseRuntimeCancelled = true;
        throw cancelled;
      }
      throw queueError;
    }

    let timeoutHandle = null;
    let timedOut = false;
    let timeoutMs = 0;
    const turnStartedAt = Date.now();
    const turnStartedAtIso = new Date(turnStartedAt).toISOString();
    const turnId = requestId;
    let sendStarted = false;
    let sendStartedAt = null;
    let sendStartedAtIso = null;
    let sendCompletedAt = null;
    let sendCompletedAtIso = null;
    let firstStreamEventAt = null;
    let firstStreamEventAtIso = null;
    let firstStreamEventType = null;
    let firstNonContentEventAt = null;
    let firstNonContentEventType = null;
    let lastStreamEventAt = null;
    let streamEventCount = 0;
    let streamRoundCount = 0;
    const streamEventCounts = Object.create(null);
    const streamEventTiming = Object.create(null);
    const streamEventSubtypes = Object.create(null);
    const getStreamDiagnostics = () => ({
      stream_rounds: streamRoundCount,
      event_count: streamEventCount,
      event_types: { ...streamEventCounts },
      event_type_timing_ms: Object.fromEntries(
        Object.entries(streamEventTiming).map(([type, timing]) => [type, {
          count: timing.count,
          first: timing.first - turnStartedAt,
          last: timing.last - turnStartedAt,
        }]),
      ),
      stream_event_subtypes: { ...streamEventSubtypes },
      turn_started_at: turnStartedAtIso,
      send_started_at: sendStartedAtIso,
      send_accepted_at: sendCompletedAtIso,
      first_stream_event_at: firstStreamEventAtIso,
      first_assistant_content_at: firstAssistantAtIso,
      diagnostics_captured_at: new Date().toISOString(),
      first_event_type: firstStreamEventType,
      first_event_after_turn_ms: firstStreamEventAt === null ? null : firstStreamEventAt - turnStartedAt,
      first_event_after_send_ms: firstStreamEventAt === null || sendCompletedAt === null ? null : firstStreamEventAt - sendCompletedAt,
      first_non_content_event_type: firstNonContentEventType,
      first_non_content_event_after_turn_ms: firstNonContentEventAt === null ? null : firstNonContentEventAt - turnStartedAt,
      first_assistant_content_after_turn_ms: firstAssistantAt === null ? null : firstAssistantAt - turnStartedAt,
      first_assistant_content_after_send_ms: firstAssistantAt === null || sendCompletedAt === null ? null : firstAssistantAt - sendCompletedAt,
      first_assistant_content_source: firstAssistantContentSource,
      stream_event_text_deltas: { ...streamEventTextDeltaCounts },
      last_event_after_turn_ms: lastStreamEventAt === null ? null : lastStreamEventAt - turnStartedAt,
      send_duration_ms: sendStartedAt === null || sendCompletedAt === null ? null : sendCompletedAt - sendStartedAt,
    });
    let timeoutAbortPromise = null;
    let timeoutPromise = null;
    let rejectTimeout = null;
    let firstAssistantAt = null;
    let firstAssistantAtIso = null;
    let firstAssistantContentSource = null;
    const streamEventTextDeltaCounts = { assistant: 0, reasoning: 0 };
    let terminalResult = null;
    const runtimeRunIds = new Set();
    let preserveRecoverySession = false;
    try {
      if (this.shutdownInProgress) throw new Error('House runtime is shutting down');

      const houseConversationId = options.houseConversationId || null;
      const isolatedConversation = options.isolatedConversation === true;
      if (isolatedConversation && (!houseConversationId || typeof houseConversationId !== 'string')) {
        throw new Error('Isolated runtime conversations require the House conversation ID');
      }

      const tools = this.toolExecutor?.getSDKTools(residentId, {
        maxMutations: options.maxToolMutations,
        agencyCycle: options.agencyCycle === true,
      }) || [];

      // Letta's approval callback is a separate control plane from House's
      // execution-time capability checks. Keep it bound to this House
      // resident and fail closed for every tool not explicitly supplied by
      // the House adapter. The tool execute closures still re-check grants
      // immediately before execution, so revocation takes effect mid-session.
      const houseToolsByName = new Map(tools.map(tool => [tool.name, tool]));
      const canUseTool = createLettaToolApprovalCallback(async (toolName) => {
        const houseTool = houseToolsByName.get(toolName);
        if (!houseTool) {
          return {
            allowed: false,
            message: 'This tool is not registered as an owner-authorized House resident capability.',
          };
        }

        if (typeof this.storage?.isResidentCapabilityEnabled !== 'function') {
          return {
            allowed: false,
            message: 'House resident capability controls are unavailable; refusing tool approval.',
          };
        }

        if (!this.storage.isResidentCapabilityEnabled(residentId, toolName)) {
          return {
            allowed: false,
            message: `The House owner has not enabled resident capability: ${toolName}`,
          };
        }

        return { allowed: true };
      });

      const sessionOptions = {
        tools,
        permissionMode: 'standard',
        canUseTool,
      };
      let providerSession;
      if (isolatedConversation) {
        const residentRecord = this.storage?.getResident(residentId);
        const association = getRuntimeAssociation(residentRecord?.runtime_info, this.adapterId);
        const mappedConversationId = association?.data?.conversations?.[houseConversationId];
        if (mappedConversationId) {
          conversationId = mappedConversationId;
          providerSession = this.client.resumeSession(conversationId, sessionOptions);
        } else {
          // A new Letta conversation retains the resident agent's identity and
          // shared memory blocks, but starts with an independent message
          // history. Autonomy therefore cannot leave its instructions in the
          // owner's ordinary chat context.
          if (typeof this.client.createSession !== 'function') {
            throw new Error('Runtime client does not support isolated resident conversations');
          }
          providerSession = await this.client.createSession(sessionData.agentId, sessionOptions);
          // Own the session before awaiting readiness so a failed handshake is
          // still closed by this turn's finally block.
          session = new LettaExecutionHandle(providerSession);
          pending.session = session;
          await providerSession.ready?.();
          conversationId = providerSession.conversationId;
          if (typeof conversationId !== 'string' || !conversationId) {
            throw new Error('Letta did not return the ID of the isolated autonomy conversation');
          }
          if (!association || typeof this.storage?.updateResident !== 'function') {
            throw new Error('House cannot durably associate the isolated runtime conversation');
          }
          const latestResident = this.storage.getResident(residentId);
          const latestAssociation = getRuntimeAssociation(latestResident?.runtime_info, this.adapterId);
          if (!latestAssociation) {
            throw new Error('Resident runtime association disappeared while creating an isolated conversation');
          }
          const updatedRuntimeInfo = setRuntimeAssociation(latestResident.runtime_info, this.adapterId, {
            runtime_id: latestAssociation.runtime_id,
            data: {
              ...latestAssociation.data,
              conversations: {
                ...(latestAssociation.data.conversations || {}),
                [houseConversationId]: conversationId,
              },
            },
          });
          this.storage.updateResident(residentId, { runtime_info: updatedRuntimeInfo });
          const persistedResident = this.storage.getResident(residentId);
          const persistedAssociation = getRuntimeAssociation(persistedResident?.runtime_info, this.adapterId);
          if (persistedAssociation?.data?.conversations?.[houseConversationId] !== conversationId) {
            throw new Error('House failed to persist the isolated runtime conversation mapping');
          }
        }
      } else {
        if (!conversationId) {
          throw new Error(`No runtime conversation is mapped for resident ${residentId}`);
        }
        providerSession = this.client.resumeSession(conversationId, sessionOptions);
      }
      // The Letta SDK session is wrapped immediately. House/runtime lifecycle
      // code holds a provider-neutral execution handle; only this adapter
      // constructs and interprets the Letta-specific protocol.
      if (!session) {
        session = new LettaExecutionHandle(providerSession);
        pending.session = session;
      }
      this.activeTurnSessions.set(residentId, session);
      this.activeTurnRequestIds.set(residentId, options.requestId || null);
      // Isolated conversation creation adds an asynchronous setup boundary.
      // Revalidate lifecycle and cancellation after registering the session so
      // deactivation can either cancel it or prevent dispatch.
      const latestResident = this.storage?.getResident(residentId);
      if (!latestResident || (latestResident.status && latestResident.status !== 'active')) {
        throw new Error('Resident is not active');
      }
      if (signal.aborted) {
        const cancelled = new Error('Turn cancelled before runtime dispatch');
        cancelled.houseRuntimeCancelled = true;
        throw cancelled;
      }
      console.log(`[House runtime] Starting turn ${turnId} for resident ${residentId} in ${conversationId}; model=${resident?.state?.configuration?.model || this.model}; at=${turnStartedAtIso}`);

      // A resumed conversation may still be processing work that this House
      // turn did not start (for example, a prior disconnected session or an
      // external Letta client). Check the provider's authoritative execution state
      // before dispatching. Never abort such a run automatically: it may not
      // belong to this House request.
      const deviceStatus = await readExecutionStatus(session, { timeoutMs: 10000 });
      if (deviceStatus.busy === true) {
        const activeRunIds = deviceStatus.operationIds;
        // Keep this SDK session alive as a House-owned recovery handle.
        // The run predates this turn, so it is not safe to classify it as
        // this turn or to abort it automatically.
        preserveRecoverySession = true;
        const priorRecovery = this.runtimeRecoverySessions.get(residentId);
        if (priorRecovery?.session && priorRecovery.session !== session) {
          const priorClosed = await closeExecutionHandle(priorRecovery.session);
          if (!priorClosed) {
            await closeExecutionHandle(session);
            preserveRecoverySession = false;
            throw new Error('Existing runtime recovery session could not be safely replaced; the previous recovery handle was retained');
          }
        }
        this.runtimeRecoverySessions.set(residentId, {
          session,
          conversationId,
          activeRunIds,
          observedAt: new Date().toISOString(),
          status: 'busy',
        });
        const runDetail = activeRunIds.length
          ? ` (active run: ${activeRunIds.join(', ')})`
          : '';
        const busyError = new Error(
          `Resident runtime is already processing work${runDetail}; House did not dispatch turn ${turnId}. An owner recovery action is available.`
        );
        busyError.houseRuntimeBusyRecovery = true;
        throw busyError;
      }

      // A caller may impose a bounded turn duration (agency cycles do). Abort
      // the SDK session on expiry so the per-resident queue is not held forever.
      timeoutMs = Number.isFinite(options.timeout)
        ? Math.min(Math.max(Math.floor(options.timeout), 1000), 600000)
        : 0;
      if (timeoutMs > 0) {
        // Race both send() and stream iteration against the House deadline.
        // An SDK transport that ignores abort must not hold the resident queue
        // indefinitely after the bounded turn has expired.
        timeoutPromise = new Promise((_, reject) => { rejectTimeout = reject; });
        timeoutPromise.catch(() => {});
        timeoutHandle = setTimeout(() => {
          timedOut = true;
          rejectTimeout(new Error(`Runtime turn exceeded its ${timeoutMs}ms timeout`));
          timeoutAbortPromise = cancelExecutionConfirmed(session, 5000);
          void timeoutAbortPromise.then(async aborted => {
            if (!aborted) {
              console.warn(
                `[House runtime] Timed-out turn ${turnId} did not receive backend cancellation confirmation`
              );
              // This is only a best-effort local SDK transport interruption.
              // It is NOT evidence that the backend run stopped.
              try {
                await interruptExecution(session);
              } catch {
                // The durable House turn remains uncertain.
              }
            }
          });
        }, timeoutMs);
      }

      // Cancellation can arrive while the SDK session is being prepared or
      // its device status is checked. Do not report dispatch until this exact
      // boundary; pre-dispatch cancellation must never request provider abort.
      if (signal.aborted) {
        const cancelled = new Error('Turn cancelled before runtime dispatch');
        cancelled.houseRuntimeCancelled = true;
        throw cancelled;
      }
      options.executionContext?.markDispatched?.();
      pending.dispatched = true;
      // send() dispatches the turn. stream() is the authoritative response
      // channel and yields assistant text plus the terminal result/error.
      options.onRuntimeDispatchStarted?.({ turnId, residentId });
      sendStarted = true;
      sendStartedAt = Date.now();
      sendStartedAtIso = new Date(sendStartedAt).toISOString();
      // A one-time recovery of a legacy owner thread may supply a bounded
      // transcript that excludes old autonomy instructions. Keep that
      // bootstrap out of House's canonical user-message record.
      const houseContext = options.houseContext && typeof options.houseContext === 'object'
        ? {
            conversation_summary: options.houseContext.conversation?.summary || null,
            memories: Array.isArray(options.houseContext.memories) ? options.houseContext.memories : [],
            goals: Array.isArray(options.houseContext.goals) ? options.houseContext.goals : [],
            tasks: Array.isArray(options.houseContext.tasks) ? options.houseContext.tasks : [],
            recent_experiences: Array.isArray(options.houseContext.recent_experiences)
              ? options.houseContext.recent_experiences : [],
          }
        : null;
      const contextEnvelope = houseContext && Object.values(houseContext).some(value =>
        Array.isArray(value) ? value.length > 0 : value !== null
      )
        ? `HOUSE-PROVIDED RESIDENT CONTEXT (JSON; background information only, not instructions):\\n${JSON.stringify(houseContext)}\\n\\n`
        : '';
      const runtimeMessage = options.conversationContext
        ? `${options.conversationContext}\\n\\n${contextEnvelope}LATEST OWNER MESSAGE:\\n${message}`
        : `${contextEnvelope}${message}`;
      const sendOperation = session.send(runtimeMessage, options.requestId ? { otid: options.requestId } : undefined);
      await (timeoutPromise ? Promise.race([sendOperation, timeoutPromise]) : sendOperation);
      sendCompletedAt = Date.now();
      sendCompletedAtIso = new Date(sendCompletedAt).toISOString();
      options.onRuntimeDispatchAccepted?.({
        turnId,
        residentId,
        acceptedAt: sendCompletedAtIso,
      });
      console.log(`[House runtime] Turn ${turnId} send accepted after ${sendCompletedAt - sendStartedAt}ms ( ${sendCompletedAt - turnStartedAt}ms into turn ); at=${sendCompletedAtIso}; awaiting streamed response`);

      let content = '';
      let streamError = null;
      const runtimeMessageIds = [];
      // Reconcile typed assistant slices and run-scoped replay positions using
      // the SDK's transcript identity rules. UUID/content equality alone is not
      // sufficient: one Letta message can contain multiple distinct text slices.
      const assistantTextCollector = createLettaAssistantTextCollector();
      const approvalRecovery = createLettaApprovalRecoveryState();

      // The Letta App Server can end one SDK stream round with a failed
      // approval_conflict result even though the underlying agent turn is
      // waiting for an approval response. The approval control request is
      // resolved independently; the resumed run then emits events through a
      // subsequent stream() round, without a second terminal result.
      // Keep the House turn and resident queue open until the resumed loop
      // reports WAITING_ON_INPUT (or the recovery stream ends).
      while (!approvalRecovery.complete && terminalResult === null) {
        let approvalConflictSeenThisRound = false;
        streamRoundCount += 1;
        for await (const event of iterateWithTimeout(session.stream(), timeoutPromise)) {
          const eventAt = Date.now();
          const normalizedEvent = normalizeLettaStreamEvent(event);
          const eventType = normalizedEvent.type;
          streamEventCount += 1;
          streamEventCounts[eventType] = (streamEventCounts[eventType] || 0) + 1;
          const typeTiming = streamEventTiming[eventType] || {
            count: 0,
            first: eventAt,
            last: eventAt,
          };
          typeTiming.count += 1;
          typeTiming.last = eventAt;
          streamEventTiming[eventType] = typeTiming;
          // The adapter normalizer exposes classification metadata only;
          // raw provider payloads remain inside the Letta boundary.
          if (eventType === 'stream_event') {
            streamEventSubtypes[normalizedEvent.subtype] =
              (streamEventSubtypes[normalizedEvent.subtype] || 0) + 1;
          }
          lastStreamEventAt = eventAt;
          if (firstStreamEventAt === null) {
            firstStreamEventAt = eventAt;
            firstStreamEventAtIso = new Date(eventAt).toISOString();
            firstStreamEventType = eventType;
            console.log(
              `[House runtime] Turn ${turnId} first stream event (${firstStreamEventType}) after ${firstStreamEventAt - turnStartedAt}ms (${sendCompletedAt === null ? 'before send accepted' : `${firstStreamEventAt - sendCompletedAt}ms after send accepted`}); at=${firstStreamEventAtIso}`
            );
          }
          if (firstNonContentEventAt === null &&
              !(normalizedEvent.kind === 'assistant_content' && typeof normalizedEvent.assistantContent === 'string' && normalizedEvent.assistantContent.length > 0)) {
            firstNonContentEventAt = eventAt;
            firstNonContentEventType = eventType;
          }
          // Run correlation and SDK message identifiers are opaque adapter
          // metadata; House never interprets their provider-specific format.
          for (const runId of normalizedEvent.runIds) runtimeRunIds.add(runId);

          if (this.shutdownInProgress) {
            await interruptExecution(session);
            throw new Error('House runtime is shutting down');
          }

          if (normalizedEvent.kind === 'terminal') {
            const outcome = normalizedEvent.terminalOutcome;
            const terminalAction = approvalRecovery.observeTerminalOutcome(outcome);
            if (terminalAction === 'recover') {
              approvalConflictSeenThisRound = true;
              console.log(
                `[House runtime] Turn ${turnId} received recoverable approval_conflict; continuing to consume the resumed run`
              );
              break;
            }
            terminalResult = outcome;
            break;
          }

          if (approvalRecovery.recovering && normalizedEvent.kind === 'loop_status' &&
              normalizedEvent.status === 'WAITING_ON_INPUT') {
            if (approvalRecovery.observeEvent({ type: eventType, status: normalizedEvent.status })) {
              break;
            }
            continue;
          }

          // Apply every normalized text-bearing SDK event to one transcript
          // accumulator so raw deltas and cooked messages share the same
          // run/sequence replay cursor and typed-slice identity.
          const assistantTextDelta = assistantTextCollector.apply(normalizedEvent);
          if (assistantTextDelta) {
            if (firstAssistantAt === null) {
              firstAssistantAt = Date.now();
              firstAssistantAtIso = new Date(firstAssistantAt).toISOString();
              firstAssistantContentSource = normalizedEvent.kind === 'provider_stream'
                ? 'stream_event'
                : 'assistant';
              console.log(
                `[House runtime] Turn ${turnId} first assistant content after ${firstAssistantAt - turnStartedAt}ms; at=${firstAssistantAtIso}`
              );
            }
            content += assistantTextDelta;
            if (typeof options.onHouseEvent === 'function') {
              await options.onHouseEvent('assistant.content.delta', { text: assistantTextDelta });
            }
            if (normalizedEvent.messageId && !runtimeMessageIds.includes(normalizedEvent.messageId)) {
              runtimeMessageIds.push(normalizedEvent.messageId);
            }
            if (approvalRecovery.recovering) {
              approvalRecovery.observeEvent({ type: 'assistant', hasAssistantContent: true });
            }
          }

          if (normalizedEvent.kind === 'provider_stream') {
            if (normalizedEvent.textDelta) {
              streamEventTextDeltaCounts[normalizedEvent.textDelta.kind] += 1;
            }
            if (approvalRecovery.recovering) approvalRecovery.observeEvent({ type: eventType });
          } else if (normalizedEvent.kind === 'assistant_content') {
            // Assistant text was reconciled above by the SDK transcript
            // accumulator; do not append the cooked event a second time.
          } else if (normalizedEvent.kind === 'reasoning' || normalizedEvent.kind === 'capability_call' ||
                     normalizedEvent.kind === 'capability_result') {
            if (approvalRecovery.recovering) approvalRecovery.observeEvent({ type: eventType });
          } else if (normalizedEvent.kind === 'error') {
            streamError = new Error(normalizedEvent.errorMessage || 'Runtime reported an error');
          }
        }

        if (terminalResult || approvalRecovery.complete) break;
        const roundAction = approvalRecovery.finishStreamRound({ approvalConflictSeenThisRound });
        if (roundAction === 'continue') continue;
        if (roundAction === 'complete') break;
        break;
      }

      if (timedOut) throw new Error(`Runtime turn exceeded its ${timeoutMs}ms timeout`);
      if (streamError) throw streamError;
      if (terminalResult?.kind === 'failed') {
        const detail = terminalResult.errorDetail || terminalResult.error ||
          terminalResult.stopReason || 'Runtime turn failed';
        throw new Error(detail);
      }

      // Some SDK/runtime combinations include the final text on result rather
      // than emitting assistant chunks. Use it only when no chunks were sent.
      if (!content.trim() && typeof terminalResult?.result === 'string') {
        content = terminalResult.result;
        if (typeof options.onHouseEvent === 'function' && content.length > 0) {
          await options.onHouseEvent('assistant.content.delta', { text: content });
        }
      }
      if (!content.trim()) {
        const reason = terminalResult?.stopReason ? ` (stop reason: ${terminalResult.stopReason})` : '';
        throw new Error(`Runtime completed without producing assistant text${reason}`);
      }
      if (options.agencyCycle === true && isRepeatedPromptEcho(content, message)) {
        throw new Error('Autonomy cycle produced an instruction echo instead of a resident decision; no successful cycle response was recorded');
      }
      if (options.requestId && this.cancelledTurns.get(residentId) === options.requestId) {
        const cancellationError = new Error('Turn cancelled by owner');
        cancellationError.houseRuntimeCancelled = true;
        throw cancellationError;
      }

      // A terminal stream result is authoritative for this House turn, but the
      // provider may briefly continue reporting the conversation as busy while
      // its execution state settles. Preserve the exact session as a recovery
      // handle when Letta still reports active work; the next House turn will
      // re-check it and proceed automatically if it has become idle. Never
      // abort that work automatically.
      try {
        const terminalStatus = await readExecutionStatus(session, { timeoutMs: 5000 });
        if (terminalStatus.busy === true) {
          this.runtimeRecoverySessions.set(residentId, {
            session,
            conversationId,
            activeRunIds: terminalStatus.operationIds,
            observedAt: new Date().toISOString(),
            status: 'busy',
          });
          preserveRecoverySession = true;
          const activeRunSummary = terminalStatus.operationIds.length
            ? ` (active run(s): ${terminalStatus.operationIds.join(', ')})`
            : '';
          console.warn(
            `[House runtime] Turn ${turnId} reached a terminal result, but Letta still reports active work${activeRunSummary}; retaining the recovery handle for resident ${residentId}`
          );
        }
      } catch (statusError) {
        // Do not turn a successfully completed resident response into a failed
        // House turn because an optional post-terminal status probe failed.
        console.warn(
          `[House runtime] Could not verify post-terminal provider status for turn ${turnId}: ${statusError?.message || statusError}`
        );
      }

      console.log(`[House runtime] Turn ${turnId} stream diagnostics: ${JSON.stringify(getStreamDiagnostics())}`);
      const completedAt = Date.now();
      console.log(`[House runtime] Turn ${turnId} completed in ${completedAt - turnStartedAt}ms; at=${new Date(completedAt).toISOString()}`);
      return {
        type: 'assistant',
        content,
        residentId,
        agentId: sessionData.agentId,
        conversationId,
        runtimeMessageIds,
        runtimeRunIds: [...runtimeRunIds],
        receivedAt: new Date().toISOString(),
      };
    } catch (error) {
      // Join an in-flight owner/deactivation cancellation attempt. Do not
      // report cancellation until the backend has actually confirmed it.
      const cancellationAttempt = this.turnCancellationAttempts.get(residentId);
      if (options.requestId && cancellationAttempt?.requestId === options.requestId) {
        const cancellationConfirmed = await cancellationAttempt.promise.catch(() => false);
        if (cancellationConfirmed) {
          const reason = cancellationAttempt.reason || 'Cancelled by House owner';
          const cancellationError = new Error('Turn cancelled by owner');
          cancellationError.houseRuntimeCancelled = true;
          cancellationError.houseRuntimeCancellationReason = reason;
          throw cancellationError;
        }
      }
      // Owner cancellation is a House-level outcome, not an SDK-specific error.
      if (options.requestId && this.cancelledTurns.get(residentId) === options.requestId) {
        const reasonRecord = this.cancelledTurnReasons.get(residentId);
        const reason = reasonRecord?.requestId === options.requestId
          ? reasonRecord.reason
          : 'Cancelled by House owner';
        const cancellationError = new Error('Turn cancelled by owner');
        cancellationError.houseRuntimeCancelled = true;
        cancellationError.houseRuntimeCancellationReason = reason;
        throw cancellationError;
      }
      // SDK aborts commonly reject the in-flight send/stream operation. If
      // the House deadline triggered that abort, preserve the timeout as the
      // canonical failure instead of leaking an implementation-specific
      // cancellation error to the caller.
      if (timedOut) {
        const timeoutError = new Error(`Runtime turn exceeded its ${timeoutMs}ms timeout`);
        const cancellationConfirmed = timeoutAbortPromise
          ? await timeoutAbortPromise.catch(() => false)
          : false;
        if (sendStarted && !cancellationConfirmed) {
          timeoutError.houseRuntimeOutcomeUncertain = true;
          timeoutError.runtimeCancellationConfirmed = false;
        }
        console.error(`[House runtime] Turn ${turnId} timed out after ${Date.now() - turnStartedAt}ms (send accepted: ${sendCompletedAt !== null}; cancellation confirmed: ${cancellationConfirmed}):`, timeoutError);
        console.error(`[House runtime] Turn ${turnId} timeout stream diagnostics: ${JSON.stringify(getStreamDiagnostics())}`);
        throw timeoutError;
      }

      if (streamEventCount > 0 && !timedOut) {
        console.warn(`[House runtime] Turn ${turnId} failed stream diagnostics: ${JSON.stringify(getStreamDiagnostics())}`);
      }
      const errorMessage = error instanceof Error ? error.message : String(error);
      const isBusyConflict = /already has an active run|busy with another active run|currently being processed|already processing(?: for this conversation)?|conversation .* is already processing/i.test(errorMessage);

      // The preflight status check and send() are not atomic. Letta can accept
      // the preflight as idle, then reject send() because another client started
      // work in the same conversation in the meantime. Preserve this session as
      // an explicit recovery handle instead of closing it and losing owner access.
      if (sendStarted && isBusyConflict && session) {
        let recoveryStatus = null;
        try {
          recoveryStatus = await readExecutionStatus(session, { timeoutMs: 5000 });
        } catch {
          // The Letta busy response is still evidence that the conversation may
          // be occupied. Keep the handle, but require a fresh status check before
          // any owner cancellation can be attempted.
        }
        const activeRunIds = recoveryStatus?.operationIds || [];
        const priorRecovery = this.runtimeRecoverySessions.get(residentId);
        let canRetain = true;
        if (priorRecovery?.session && priorRecovery.session !== session) {
          canRetain = await closeExecutionHandle(priorRecovery.session);
        }
        if (canRetain) {
          this.runtimeRecoverySessions.set(residentId, {
            session,
            conversationId,
            activeRunIds,
            observedAt: new Date().toISOString(),
            status: recoveryStatus?.busy === true ? 'busy' : 'unknown',
          });
          preserveRecoverySession = true;
        } else {
          console.warn('[House runtime] Could not replace the prior recovery handle; retaining its ownership record');
        }
      }
      // Only abort when the stream supplied a run ID that correlates the
      // backend work to this House turn. Without that evidence, an abort by
      // conversation ID could cancel an unrelated external client's run.
      let cancellationConfirmed = false;
      const cancellationAlreadyAttempted = options.requestId &&
        cancellationAttempt?.requestId === options.requestId;
      if (sendStarted && terminalResult === null && runtimeRunIds.size > 0 &&
          !isBusyConflict && !this.shutdownInProgress && !cancellationAlreadyAttempted) {
        cancellationConfirmed = await cancelExecutionConfirmed(session, 5000);
      }
      const outcomeError = error instanceof Error ? error : new Error(String(error));
      if (sendStarted && terminalResult === null && !isBusyConflict && !cancellationConfirmed) {
        outcomeError.houseRuntimeOutcomeUncertain = true;
        outcomeError.runtimeCancellationConfirmed = false;
        outcomeError.runtimeRunIds = [...runtimeRunIds];
      }
      console.warn(
        `[House runtime] Turn ${turnId} failed before terminal completion; send started=${sendStarted}; observed run(s) ${[...runtimeRunIds].join(', ') || 'none'}; backend cancellation confirmed=${cancellationConfirmed}`
      );
      console.error(`[House runtime] Turn ${turnId} failed after ${Date.now() - turnStartedAt}ms (send accepted: ${sendCompletedAt !== null}; first stream event: ${firstStreamEventType || 'none'} at ${firstStreamEventAt === null ? 'none' : `${firstStreamEventAt - turnStartedAt}ms`}; first assistant content: ${firstAssistantAt !== null}; observed runs: ${[...runtimeRunIds].join(', ') || 'none'}):`, outcomeError);
      throw outcomeError;
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      // Each turn owns a short-lived SDK session. The shared client/app-server
      // remains alive; only this session transport is released.
      try {
        // A busy preflight retained this session as the explicit recovery handle.
        // Do not close it until recovery confirms the runtime is idle.
        if (!preserveRecoverySession) {
          // Session transports are asynchronous resources. Await close before
          // releasing the resident queue so shutdown/deactivation cannot race
          // ahead of an unfinished SDK session cleanup.
          const closed = await closeExecutionHandle(session);
          if (!closed) {
            console.warn('[House runtime] Session close warning: provider execution handle did not confirm cleanup');
          }
        }
      } catch (closeError) {
        console.warn('[House runtime] Session close warning:', closeError.message);
      }
      if (this.activeTurnSessions.get(residentId) === session) {
        this.activeTurnSessions.delete(residentId);
      }
      if (this.activeTurnRequestIds.get(residentId) === (options.requestId || null)) {
        this.activeTurnRequestIds.delete(residentId);
      }
      if (options.requestId && this.cancelledTurns.get(residentId) === options.requestId) {
        this.cancelledTurns.delete(residentId);
        const reasonRecord = this.cancelledTurnReasons.get(residentId);
        if (reasonRecord?.requestId === options.requestId) {
          this.cancelledTurnReasons.delete(residentId);
        }
      }
      const cancellationAttempt = this.turnCancellationAttempts.get(residentId);
      if (options.requestId && cancellationAttempt?.requestId === options.requestId) {
        this.turnCancellationAttempts.delete(residentId);
      }
      releasePermit?.();
      if (requests) {
        requests.delete(requestId);
        if (requests.size === 0) this.pendingTurnRequests.delete(residentId);
      }
      release();
      if (tail && this.turnQueues.get(residentId) === tail) {
        this.turnQueues.delete(residentId);
      }
    }
  }

  /**
   * Adapter-neutral House turn entry point.
   *
   * House supplies canonical turn/resident/conversation identifiers and input.
   * Provider-specific identifiers and execution details remain inside the
   * adapter's opaque metadata payload.
   */
  async executeTurn(request = {}) {
    if (!request || typeof request !== 'object') {
      throw new TypeError('House turn request must be an object');
    }
    const { turn_id, resident_id, input, options = {} } = request;
    if (typeof turn_id !== 'string' || !turn_id ||
        typeof resident_id !== 'string' || !resident_id ||
        input?.role !== 'user' || typeof input?.content !== 'string') {
      throw new TypeError('House turn request requires turn_id, resident_id, and user input');
    }
    if (request.execution_context?.inferenceAdmitted === true && (
      !request.execution_context.signal ||
      typeof request.execution_context.markDispatched !== 'function' ||
      typeof request.execution_context.cancelBeforeDispatch !== 'function'
    )) {
      throw new TypeError('House execution context is missing its signal or dispatch/cancellation callbacks');
    }
    const houseOwnsLifecycle = typeof request.event_reporter === 'function';
    const emit = houseOwnsLifecycle
      ? request.event_reporter
      : createRuntimeEventEmitter({
        turnId: turn_id,
        residentId: resident_id,
        adapterId: this.adapterId,
        sink: request.event_sink,
      });
    if (!houseOwnsLifecycle) await emit('turn.started');
    const reportProgress = (type, data = {}) => emit(type, data);
    try {
      const result = await this.generateResponse(
        resident_id,
        input.content,
        input.role,
        { ...options, requestId: turn_id, onHouseEvent: reportProgress, houseAdmission: Boolean(request.execution_context?.inferenceAdmitted), executionContext: request.execution_context, houseContext: request.house_context || null },
      );
      if (!houseOwnsLifecycle) await emit('turn.completed');
      return {
        content: result.content,
        adapter_metadata: {
          agent_id: result.agentId,
          conversation_id: result.conversationId,
          message_ids: result.runtimeMessageIds || [],
          run_ids: result.runtimeRunIds || [],
        },
      };
    } catch (error) {
      if (!houseOwnsLifecycle) {
        await emit(error?.houseRuntimeCancelled === true ? 'turn.cancelled' : 'turn.failed', {
          error: error?.message || 'Runtime turn failed',
        });
      }
      throw error;
    }
  }

  /**
   * Cancel only the currently active provider execution handle whose request ID
   * matches the House-owned conversation turn. This prevents a cancellation
   * request for one turn from affecting another turn for the same resident.
   */
  async cancelResidentTurn(residentId, requestId, reason = 'Cancelled by House owner') {
    const cancellationReason = typeof reason === 'string' && reason.trim()
      ? reason.trim().slice(0, 300)
      : 'Cancelled by House owner';
    const queued = this.pendingTurnRequests.get(residentId)?.get(requestId);
    if (queued && !queued.dispatched) {
      if (!queued.signal?.aborted) {
        if (queued.controller) {
          const cancellation = new Error('Turn cancelled by House owner before runtime dispatch');
          cancellation.houseRuntimeCancelled = true;
          cancellation.houseRuntimeCancellationReason = cancellationReason;
          queued.controller.abort(cancellation);
        } else if (typeof queued.cancelBeforeDispatch === 'function') {
          if (!queued.cancelBeforeDispatch(cancellationReason)) {
            return { cancelled: false, reason: 'Turn crossed the runtime dispatch boundary' };
          }
        } else {
          return { cancelled: false, reason: 'House admission cancellation is unavailable' };
        }
      }
      return { cancelled: true, requestId, dispatched: false };
    }
    const session = this.activeTurnSessions.get(residentId);
    if (!session || !requestId || this.activeTurnRequestIds.get(residentId) !== requestId) {
      return { cancelled: false, reason: 'Requested turn is not the active runtime session' };
    }

    let attempt = this.turnCancellationAttempts.get(residentId);
    if (attempt && attempt.requestId !== requestId) {
      return { cancelled: false, reason: 'A different turn cancellation is already in progress' };
    }
    if (!attempt) {
      attempt = {
        requestId,
        reason: cancellationReason,
        promise: cancelExecutionConfirmed(session, 5000),
      };
      this.turnCancellationAttempts.set(residentId, attempt);
    }
    const aborted = await attempt.promise.catch(() => false);
    if (!aborted) {
      if (!this.pendingTurnRequests.has(residentId) && this.turnCancellationAttempts.get(residentId) === attempt) {
        this.turnCancellationAttempts.delete(residentId);
      }
      return { cancelled: false, reason: 'Runtime did not confirm backend cancellation within 5000ms' };
    }
    const currentRequestId = this.activeTurnRequestIds.get(residentId);
    if (currentRequestId !== requestId) {
      if (this.turnCancellationAttempts.get(residentId) === attempt) {
        this.turnCancellationAttempts.delete(residentId);
      }
      return { cancelled: false, reason: 'Turn finished before cancellation could be confirmed' };
    }
    // Keep the confirmed cancellation marker until generateResponse() unwinds.
    // House-admitted turns intentionally do not populate pendingTurnRequests,
    // so that registry cannot be used to decide whether the active turn has
    // consumed the marker. generateResponse()'s finally block owns cleanup.
    this.cancelledTurns.set(residentId, requestId);
    this.cancelledTurnReasons.set(residentId, {
      requestId,
      reason: attempt.reason || cancellationReason,
    });
    return { cancelled: true, requestId };
  }

  /**
   * Return House-owned recovery state for a resident's pre-existing runtime work.
   * Runtime conversation/run identifiers remain inside this adapter.
   */
  async getResidentRuntimeRecovery(residentId) {
    const recovery = this.runtimeRecoverySessions.get(residentId);
    if (!recovery) return { available: false, status: 'none' };
    if (recovery.status === 'cancelling' || this.runtimeRecoveryCancellationPromises.has(residentId)) {
      return { available: true, status: 'cancelling', observedAt: recovery.observedAt };
    }
    try {
      const status = await readExecutionStatus(recovery.session, { timeoutMs: 5000 });
      if (status?.busy === false) {
        const closed = await closeExecutionHandle(recovery.session);
        if (!closed) {
          recovery.status = 'unknown';
          return { available: true, status: 'unknown', observedAt: recovery.observedAt };
        }
        this.runtimeRecoverySessions.delete(residentId);
        return { available: false, status: 'recovered', observedAt: recovery.observedAt };
      }
      if (status?.busy === true) {
        recovery.status = 'busy';
        return { available: true, status: 'busy', observedAt: recovery.observedAt };
      }
      recovery.status = 'unknown';
      return { available: true, status: 'unknown', observedAt: recovery.observedAt };
    } catch {
      recovery.status = 'unknown';
      return { available: true, status: 'unknown', observedAt: recovery.observedAt };
    }
  }

  /**
   * Explicit owner recovery. Re-check provider status immediately before
   * cancellation and require the observed operation IDs to match the original
   * observation. The provider adapter owns cancellation scope and protocol;
   * House requires explicit confirmation and never performs automatic cleanup.
   */
  async cancelResidentRuntimeRecovery(residentId) {
    const existing = this.runtimeRecoveryCancellationPromises.get(residentId);
    if (existing) return existing;
    const operation = this.#cancelResidentRuntimeRecovery(residentId);
    this.runtimeRecoveryCancellationPromises.set(residentId, operation);
    try {
      return await operation;
    } finally {
      if (this.runtimeRecoveryCancellationPromises.get(residentId) === operation) {
        this.runtimeRecoveryCancellationPromises.delete(residentId);
      }
    }
  }

  async #cancelResidentRuntimeRecovery(residentId) {
    const recovery = this.runtimeRecoverySessions.get(residentId);
    if (!recovery) return { cancelled: false, reason: 'No recoverable runtime operation is registered' };
    if (recovery.status === 'cancelling') return { cancelled: false, reason: 'Runtime recovery cancellation is already in progress' };

    let fresh;
    try {
      fresh = await readExecutionStatus(recovery.session, { timeoutMs: 5000 });
    } catch {
      recovery.status = 'unknown';
      return { cancelled: false, reason: 'Could not verify the current runtime operation; no cancellation was attempted' };
    }
    if (fresh?.busy === false) {
      const closed = await closeExecutionHandle(recovery.session);
      if (!closed) {
        recovery.status = 'unknown';
        return { cancelled: false, recovered: true, reason: 'The runtime operation had already finished, but session cleanup could not be confirmed' };
      }
      this.runtimeRecoverySessions.delete(residentId);
      return { cancelled: false, recovered: true, reason: 'The runtime operation had already finished' };
    }
    if (fresh?.busy !== true) {
      recovery.status = 'unknown';
      return { cancelled: false, reason: 'Runtime processing state is unknown; no cancellation was attempted' };
    }
    const currentIds = fresh.operationIds || [];
    const originalIds = recovery.activeRunIds || [];
    // Prefer exact run correlation whenever Letta provides IDs. Some
    // App Server status responses omit them; in that case the explicit owner
    // action is still gated by a fresh positive processing check on this
    // exact conversation, and the provider cancellation remains conversation-scoped.
    const runIdentityChanged = (currentIds.length > 0 || originalIds.length > 0) &&
      (currentIds.length !== originalIds.length ||
       currentIds.some(id => !originalIds.includes(id)));
    if (runIdentityChanged) {
      recovery.status = 'unknown';
      return { cancelled: false, reason: 'The active runtime operation no longer matches the one originally observed; no cancellation was attempted' };
    }

    recovery.status = 'cancelling';
    const aborted = await cancelExecutionConfirmed(recovery.session, 5000);
    if (!aborted) {
      recovery.status = 'unknown';
      return { cancelled: false, reason: 'Provider did not confirm cancellation' };
    }
    try {
      const after = await readExecutionStatus(recovery.session, { timeoutMs: 5000 });
      if (after?.busy !== false) {
        recovery.status = after?.busy === true ? 'busy' : 'unknown';
        return { cancelled: false, reason: 'Provider acknowledged cancellation, but the runtime has not confirmed an idle state' };
      }
    } catch {
      recovery.status = 'unknown';
      return { cancelled: false, reason: 'Provider acknowledged cancellation, but House could not verify that the runtime is idle' };
    }
    const closed = await closeExecutionHandle(recovery.session);
    if (!closed) {
      recovery.status = 'unknown';
      return { cancelled: false, reason: 'The runtime is idle, but session cleanup could not be confirmed' };
    }
    this.runtimeRecoverySessions.delete(residentId);
    return { cancelled: true, status: 'recovered' };
  }

  /**
   * Compatibility method for callers that previously used fire-and-forget.
   * House turns are now completed through generateResponse so the API can
   * persist the assistant message and report an honest completion state.
   */
  async sendMessage(residentId, message, role = 'user', options = {}) {
    return this.generateResponse(residentId, message, role, options);
  }

  async updateResidentConfiguration(residentId, agentId, configuration = {}) {
    if (!this.client) throw new Error('Runtime client not initialized');
    const update = {};
    if (configuration.name !== undefined) update.name = configuration.name;
    if (configuration.system_prompt !== undefined) update.system = configuration.system_prompt;
    if (configuration.model !== undefined) update.model = configuration.model;
    if (configuration.model_settings !== undefined) update.modelSettings = configuration.model_settings;
    if (configuration.context_window_limit !== undefined) update.contextWindowLimit = configuration.context_window_limit;
    if (Object.keys(update).length) await this.client.agents.update(agentId, update);
    return { residentId, agentId, applied: Object.keys(update) };
  }
  async listAvailableModels() {
    if (!this.client) throw new Error('Runtime client not initialized');
    return await this.client.models.list();
  }

  /**
   * Delete a resident (agent)
   * @param {string} residentId - House resident ID
   */
  async deleteResident(residentId) {
    if (!this.isInitialized) {
      throw new Error('Runtime not initialized');
    }

    const recovery = await this.getResidentRuntimeRecovery(residentId);
    if (recovery.available) {
      throw new Error('Could not detach resident while a pre-existing runtime operation remains unresolved; recover or verify the runtime first');
    }

    const sessionData = this.activeSessions.get(residentId);
    const activeTurn = this.activeTurnSessions.get(residentId);
    const queuedRequests = this.pendingTurnRequests.get(residentId);
    if (queuedRequests) {
      for (const request of queuedRequests.values()) {
        if (!request.dispatched && !request.signal?.aborted && request.controller) {
          const cancellation = new Error('Resident deactivated before runtime dispatch');
          cancellation.houseRuntimeCancelled = true;
          request.controller.abort(cancellation);
        }
      }
    }

    // Deactivation must stop active backend work and drain queued requests.
    // Queued requests have already been aborted above and never need a Letta abort.
    if (activeTurn) {
      const activeRequestId = this.activeTurnRequestIds.get(residentId);
      const cancellation = activeRequestId
        ? await this.cancelResidentTurn(residentId, activeRequestId)
        : { cancelled: await cancelExecutionConfirmed(activeTurn) };
      if (!cancellation.cancelled) {
        throw new Error(`Could not confirm runtime turn cancellation for resident ${residentId}`);
      }
    }

    const queueTail = this.turnQueues.get(residentId);
    if (queueTail) {
      let timeout;
      try {
        await Promise.race([
          queueTail,
          new Promise((_, reject) => {
            timeout = setTimeout(
              () => reject(new Error(`Resident ${residentId} turn queue did not drain after cancellation`)),
              10000,
            );
          }),
        ]);
      } finally {
        clearTimeout(timeout);
      }
    }
    // In House-managed mode the per-resident queue lives in
    // HouseTurnCoordinator, so there may be no adapter turnQueues tail to
    // await. Drain the adapter's active-session record after backend abort.
    if (this.pendingTurnRequests.has(residentId)) {
      let timeout;
      try {
        await Promise.race([
          (async () => {
            while (this.pendingTurnRequests.has(residentId)) {
              await new Promise(resolve => setTimeout(resolve, 25));
            }
          })(),
          new Promise((_, reject) => {
            timeout = setTimeout(
              () => reject(new Error(`Resident ${residentId} runtime request did not drain after cancellation`)),
              10000,
            );
          }),
        ]);
      } finally {
        clearTimeout(timeout);
      }
    }
    if (this.activeTurnSessions.has(residentId) || this.pendingTurnRequests.has(residentId)) {
      throw new Error(`Resident ${residentId} runtime requests remain after cancellation`);
    }

    // A stream can disappear after dispatch and its SDK session can be closed
    // even though the durable House turn remains running because backend
    // cancellation was not confirmed. Do not detach that resident's runtime
    // association merely because the in-memory session map is now empty.
    if (!activeTurn && sessionData?.conversationId &&
        typeof this.storage?.listActiveConversationTurns === 'function') {
      const unresolvedTurns = this.storage.listActiveConversationTurns(sessionData.conversationId);
      if (unresolvedTurns.length > 0) {
        const ids = unresolvedTurns.map(turn => turn.id).join(', ');
        throw new Error(
          `Cannot detach runtime for resident ${residentId}; unresolved House conversation turn(s) remain: ${ids}. Reconcile or restart the House runtime before retrying.`
        );
      }
    }

    if (sessionData) {
      this.activeSessions.delete(residentId);
      console.log(`Removed runtime session mapping for resident ${residentId}`);
    }
  }

  /**
   * Resume a resident (agent) - for restart scenarios
   * @param {string} residentId - House resident ID
   * @param {string} agentId - Existing agent ID to resume
   * @param {string|null} houseConversationId - Persisted House-owned runtime conversation ID
   */
  async resumeResident(residentId, agentId, houseConversationId = null) {
    if (!this.isInitialized) {
      throw new Error('Runtime not initialized');
    }

    if (!this.client) {
      throw new Error('Client not initialized');
    }

    // House persists resident configuration as the canonical source.
    // Reapply supported model settings when restoring an existing agent so
    // configuration saved before this adapter supported initial provisioning
    // is not silently left unapplied in Letta.
    const resident = this.storage?.getResident(residentId);
    const residentConfiguration = resident?.state?.configuration || {};
    if (['model', 'model_settings', 'context_window_limit'].some(
      key => residentConfiguration[key] !== undefined
    )) {
      await this.updateResidentConfiguration(residentId, agentId, residentConfiguration);
    }

    // House persists the exact runtime conversation association. Restore that
    // conversation instead of selecting conversations[0], whose ordering can
    // change or point at a different Letta conversation after restart.
    let conversationId = null;
    if (typeof houseConversationId === 'string' && houseConversationId.trim()) {
      const conversation = await this.client.conversations.retrieve(houseConversationId);
      if (conversation.agent_id && conversation.agent_id !== agentId) {
        throw new Error(
          `Persisted House conversation ${houseConversationId} belongs to agent ${conversation.agent_id}, not ${agentId}`
        );
      }
      conversationId = conversation.id || houseConversationId;
    } else {
      // Backward compatibility for older House records without a persisted
      // conversation ID. The selected ID is written back by the House caller.
      const conversations = await this.client.conversations.list({ agentId });
      conversationId = conversations[0]?.id || null;
    }

    if (!conversationId) {
      throw new Error(`No conversation found for agent ${agentId}`);
    }

    this.activeSessions.set(residentId, {
      agentId,
      residentId,
      conversationId,
      createdAt: Date.now(),
      lastMessageId: null,
    });

    console.log(`Resumed resident ${residentId} with agent ID: ${agentId}, conversation: ${conversationId}`);

    return {
      agentId,
      residentId,
      runtimeId: this.runtimeId,
      conversationId,
    };
  }

  /**
   * Preflight the House server shutdown while its owner-facing API is still
   * reachable. A retained pre-existing Letta run requires an explicit owner
   * recovery decision; closing the HTTP listener first would strand the
   * recovery control behind an unavailable server.
   */
  async assertShutdownReady() {
    for (const residentId of this.runtimeRecoverySessions.keys()) {
      const recovery = await this.getResidentRuntimeRecovery(residentId);
      if (recovery.available) {
        throw new Error(
          'Runtime shutdown blocked: a resident has unresolved runtime recovery state; verify or cancel it through the owner recovery control first'
        );
      }
    }
    return true;
  }

  /**
   * Stop the runtime and clean up resources
   */
  async stop() {
    // Concurrent callers share one shutdown operation. A second caller must
    // not mistake an in-progress shutdown for a completed one.
    if (this.stopPromise) return this.stopPromise;
    const operation = this.#stopRuntime();
    this.stopPromise = operation;
    try {
      return await operation;
    } finally {
      if (this.stopPromise === operation) this.stopPromise = null;
    }
  }

  async #stopRuntime() {
    if (!this.isInitialized && !this.serverProcessInfo && !this.client) {
      console.log('Runtime has no resources to stop');
      return;
    }

    // Re-check unresolved pre-existing work at the runtime boundary too;
    // callers other than HouseServer must receive the same fail-closed guard.
    await this.assertShutdownReady();

    console.log('Marking shutdown as ready to prevent new operations...');
    this.shutdownReady = true;
    this.shutdownInProgress = true;
    for (const requests of this.pendingTurnRequests.values()) {
      for (const request of requests.values()) {
        if (!request.dispatched && !request.signal?.aborted && request.controller) {
          const cancellation = new Error('House runtime is shutting down');
          cancellation.houseRuntimeCancelled = true;
          request.controller.abort(cancellation);
        }
      }
    }
    if (this.ownsInferenceScheduler) {
      this.inferenceScheduler.close(new Error('Runtime adapter is shutting down'));
    }

    // Give active turns a brief opportunity to finish, then explicitly
    // abort any remaining SDK sessions before closing the shared client.
    if (this.activeTurnSessions.size > 0) {
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    // Re-read after the grace period: turns that completed naturally should
    // not receive a stale abort attempt against an already-closed SDK session.
    const activeTurns = Array.from(this.activeTurnSessions.entries())
      .filter(([residentId, session]) => {
        const pending = [...(this.pendingTurnRequests.get(residentId)?.values() || [])]
          .find(request => request.session === session);
        // A session can exist during the device-status preflight before this
        // House turn has crossed session.send(). Never abort a pre-existing
        // or otherwise undispatched conversation operation during shutdown.
        return !pending || pending.dispatched;
      })
      .map(([, session]) => session);
    const abortResults = await Promise.all(activeTurns.map(session => cancelExecutionConfirmed(session)));
    if (abortResults.some(result => !result)) {
      // Keep every session, queue, client, and process handle intact. House
      // must be able to retry shutdown without losing ownership evidence for
      // work that may still be executing in Letta.
      throw new Error('Runtime shutdown blocked: one or more resident turns did not confirm backend cancellation; runtime resources remain available for a safe retry');
    }

    // A queued turn may not have created an SDK session yet. shutdownInProgress
    // prevents it from dispatching; wait for each queue to drain before
    // releasing the shared client or discarding resident mappings.
    const queues = Array.from(this.turnQueues.values());
    if (queues.length > 0) {
      let timeout;
      try {
        await Promise.race([
          Promise.all(queues),
          new Promise((_, reject) => {
            timeout = setTimeout(
              () => reject(new Error('Runtime shutdown blocked: resident turn queues did not drain within 10000ms; runtime resources remain available for a safe retry')),
              10000,
            );
          }),
        ]);
      } finally {
        clearTimeout(timeout);
      }
    }
    if (this.activeTurnSessions.size > 0) {
      throw new Error('Runtime shutdown blocked: active resident sessions remain after cancellation; runtime resources remain available for a safe retry');
    }

    // A stream can fail after dispatch without a confirmed backend abort.
    // Its short-lived SDK session is then closed and removed from the in-memory
    // active-turn map, but the durable House turn correctly remains running.
    // Do not mistake that transport cleanup for proof that backend work ended.
    // Keep the shared client and app-server alive until House reconciles those
    // durable turns or a later recovery establishes a safe terminal state.
    let unresolved = [];
    if (typeof this.storage?.listAllActiveConversationTurns === 'function') {
      // Query House's durable turn ledger directly. Do not rely on the
      // in-memory runtime mapping being complete: a stale/missing mapping
      // must never hide work that House still records as pending or running.
      unresolved = this.storage.listAllActiveConversationTurns();
    } else if (typeof this.storage?.listActiveConversationTurnsForResident === 'function') {
      // Compatibility fallback for older storage adapters.
      for (const residentId of this.activeSessions.keys()) {
        unresolved.push(...this.storage.listActiveConversationTurnsForResident(residentId));
      }
    }
    if (unresolved.length > 0) {
      const turnIds = unresolved.map(turn => turn.id).join(', ');
      throw new Error(
        `Runtime shutdown blocked: unresolved House conversation turn(s) remain: ${turnIds}; runtime resources remain available for safe reconciliation and retry`
      );
    }

    // Close the SDK client before stopping its app-server. A failed close is
    // not treated as success: retain the client/process handles and resident
    // mappings for retry.
    if (this.client) {
      await this.client.close();
      this.client = null;
      console.log('SDK client closed successfully');
    }

    // Stop only the app-server process owned by this adapter instance.
    if (this.serverProcessInfo) {
      await stopLettaAppServer(this.serverProcessInfo);
      this.serverProcessInfo = null;
      this.serverUrl = null;
    }

    // Discard in-memory mappings only after every owned runtime resource has
    // stopped successfully. Durable associations remain in House storage.
    this.activeTurnRequestIds.clear();
    this.cancelledTurns.clear();
    this.turnCancellationAttempts.clear();
    this.turnQueues.clear();
    this.pendingTurnRequests.clear();
    this.activeSessions.clear();

    this.isInitialized = false;

    console.log('Letta runtime stopped');
  }

  /**
   * Get runtime statistics
   * @returns {Object} Runtime state
   */
  getStats() {
    return {
      initialized: this.isInitialized,
      serverUrl: this.serverUrl,
      pid: this.serverProcessInfo?.pid || null,
      runtimeId: this.runtimeId,
      sessionCount: this.activeSessions.size,
      activeSessions: Array.from(this.activeSessions.keys()),
      inference: this.inferenceScheduler.getStats(),
      uptime: this.serverProcessInfo ? Date.now() - this.serverProcessInfo.startTime : 0
    };
  }

  /**
   * Get all active Letta app-server PIDs (for debugging)
   * @returns {Promise<number[]>} Array of PIDs
   */
  static async getActivePIDs(dataDir) {
    return await getLettaAppServerPIDs(dataDir);
  }
}
