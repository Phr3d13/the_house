import { resolveResidentModelSelectionDetails } from '../inference/resident-model-selection.js';
import { houseDebug } from '../diagnostics/debug-logger.js';
import { normalizeHouseTimestamp } from './temporal-context.js';
import { buildResidentMemoryContext, tokenizeRetrievalQuery } from '../memory/retrieval.js';

/**
 * House-owned, permission-scoped context assembly for resident turns.
 *
 * This first version deliberately exposes only the current resident's own
 * identity, conversation, goals, and tasks. Shared-room/project data
 * and other residents' information are excluded until their visibility rules
 * are explicitly defined.
 */

const DEFAULT_LIMITS = Object.freeze({
  history_messages: 12,
  history_message_chars: 3000,
  history_message_soft_overrun_chars: 600,
  history_total_chars: 8000,
  history_soft_overrun_chars: 1600,
  interrupted_response_chars: 20000,
  goals: 8,
  goal_field_chars: 2000,
  tasks: 12,
  task_field_chars: 1500,
});

function boundedText(value, maxChars) {
  if (typeof value !== 'string') return '';
  return value.length > maxChars ? value.slice(0, maxChars) : value;
}

function readMessageMetadata(message) {
  if (message?.metadata && typeof message.metadata === 'object' && !Array.isArray(message.metadata)) return message.metadata;
  if (typeof message?.metadata === 'string') {
    try {
      const parsed = JSON.parse(message.metadata);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

function isHumanInterjectionYield(message) {
  const metadata = readMessageMetadata(message);
  return message?.role === 'assistant' && typeof message.content === 'string' &&
    metadata.source === 'house_cooperative_yield' &&
    metadata.yielded_for_interjection === true;
}

function describeHumanInterruption(message) {
  if (!isHumanInterjectionYield(message)) return null;
  const checkpoint = readMessageMetadata(message).checkpoint || {};
  const completedCapabilities = Array.isArray(checkpoint.completed_capabilities)
    ? checkpoint.completed_capabilities.slice(-20).map(item => ({
        name: boundedText(item?.name, 128),
        call_id: boundedText(item?.call_id, 200),
        status: item?.status === 'succeeded' ? 'succeeded' : 'unknown',
      })).filter(item => item.name && item.call_id && item.status === 'succeeded')
    : [];
  return {
    kind: 'human_interjection',
    state: 'unfinished',
    completed_capabilities: completedCapabilities,
    tool_call_count: Number.isSafeInteger(checkpoint.tool_call_count) && checkpoint.tool_call_count >= 0 ? checkpoint.tool_call_count : null,
    inference_invocations: Number.isSafeInteger(checkpoint.inference_invocations) && checkpoint.inference_invocations >= 0 ? checkpoint.inference_invocations : null,
  };
}

function positiveLimit(value, fallback, maximum) {
  return Number.isSafeInteger(value) && value > 0 ? Math.min(value, maximum) : fallback;
}

function nonNegativeLimit(value, fallback, maximum) {
  return Number.isSafeInteger(value) && value >= 0 ? Math.min(value, maximum) : fallback;
}

function truncatePrefixAtNaturalBoundary(value, maxChars) {
  if (typeof value !== 'string' || maxChars <= 0) return '';
  if (value.length <= maxChars) return value;
  const candidate = value.slice(0, maxChars);
  const minimumUsefulBoundary = Math.max(1, Math.floor(maxChars * 0.45));
  const paragraphEnd = candidate.lastIndexOf('\n\n');
  if (paragraphEnd >= minimumUsefulBoundary) return candidate.slice(0, paragraphEnd).trimEnd();
  let sentenceEnd = -1;
  const sentencePattern = /[.!?](?:["'”’)}])?\s/g;
  for (const match of candidate.matchAll(sentencePattern)) {
    const end = match.index + match[0].length;
    if (end >= minimumUsefulBoundary) sentenceEnd = end;
  }
  if (sentenceEnd > 0) return candidate.slice(0, sentenceEnd).trimEnd();
  if (/\s$/.test(candidate) || /\s/.test(value[maxChars] || '')) return candidate.trimEnd();
  const wordEnd = Math.max(
    candidate.lastIndexOf(' '), candidate.lastIndexOf('\n'), candidate.lastIndexOf('\t'),
  );
  return wordEnd >= minimumUsefulBoundary ? candidate.slice(0, wordEnd).trimEnd() : '';
}

function truncateSuffixAtNaturalBoundary(value, maxChars) {
  if (typeof value !== 'string' || maxChars <= 0) return '';
  if (value.length <= maxChars) return value;
  const candidate = value.slice(-maxChars);
  const minimumUsefulBoundary = Math.max(1, Math.floor(maxChars * 0.15));
  const paragraphStart = candidate.indexOf('\n\n');
  if (paragraphStart >= 0 && paragraphStart <= Math.floor(maxChars * 0.4)) {
    return candidate.slice(paragraphStart + 2).trimStart();
  }
  const sentencePattern = /[.!?](?:["'”’)}])?\s/g;
  for (const match of candidate.matchAll(sentencePattern)) {
    const end = match.index + match[0].length;
    if (end >= minimumUsefulBoundary && end <= Math.floor(maxChars * 0.45)) {
      return candidate.slice(end).trimStart();
    }
  }
  const wordStart = candidate.search(/\s/);
  if (wordStart >= 0 && wordStart <= Math.floor(maxChars * 0.3)) {
    return candidate.slice(wordStart + 1).trimStart();
  }
  return candidate;
}

/**
 * Preserve both ends of an oversized message under the same character ceiling.
 * The middle remains available through the exact-message experience handoff.
 */
function truncateAtNaturalBoundary(value, maxChars) {
  if (typeof value !== 'string' || maxChars <= 0) return '';
  if (value.length <= maxChars) return value;
  const marker = '\n\n[... middle of message omitted ...]\n\n';
  if (maxChars <= marker.length + 2) {
    return truncatePrefixAtNaturalBoundary(value, maxChars) || value.slice(0, maxChars);
  }
  const contentBudget = maxChars - marker.length;
  const headBudget = Math.ceil(contentBudget / 2);
  const tailBudget = contentBudget - headBudget;
  const head = truncatePrefixAtNaturalBoundary(value, headBudget) ||
    value.slice(0, headBudget).trimEnd();
  const tail = truncateSuffixAtNaturalBoundary(value, tailBudget) ||
    value.slice(-tailBudget).trimStart();
  return head + marker + tail;
}

function isPrivateReaderContinuityConversation(storage, residentId, conversation) {
  if (!conversation || conversation.resident_id !== residentId ||
      conversation.kind === 'social_direct' || conversation.room_id != null ||
      typeof storage?.getConversationParticipants !== 'function') return false;
  try {
    const participants = storage.getConversationParticipants(conversation.id);
    if (!Array.isArray(participants)) return false;
    if (conversation.kind === 'autonomy') return participants.length === 0;
    if (conversation.kind !== 'private') return false;
    const residents = participants.filter(item => item?.participant_kind === 'resident');
    const users = participants.filter(item => item?.participant_kind === 'user');
    return participants.length === residents.length + users.length &&
      residents.length === 1 &&
      residents[0].participant_id === residentId &&
      residents[0].status === 'accepted' &&
      users.length <= 1 &&
      users.every(item => item?.status === 'accepted');
  } catch {
    return false;
  }
}

function buildLibraryReadingContinuity(storage, residentId, conversation, query) {
  if (!query || !isPrivateReaderContinuityConversation(storage, residentId, conversation) ||
      typeof storage?.isResidentCapabilityEnabled !== 'function' ||
      storage.isResidentCapabilityEnabled(residentId, 'house_library_reader') !== true ||
      typeof storage?.getLibrarySource !== 'function' ||
      typeof storage?.findLibraryItemsByTitleTerms !== 'function' ||
      typeof storage?.getLibraryReadingProgress !== 'function') return null;
  try {
    const source = storage.getLibrarySource();
    if (!source?.root_path) return null;
    const queryTerms = [...new Set(tokenizeRetrievalQuery(query))];
    if (!queryTerms.length) return null;
    const searchableTerms = queryTerms.slice(-50);
    const candidates = storage.findLibraryItemsByTitleTerms(source.root_path, {
      terms: searchableTerms, limit: 100,
    });
    const matches = (Array.isArray(candidates) ? candidates : []).filter(item => {
      const titleTerms = tokenizeRetrievalQuery(item?.title || '');
      return titleTerms.length > 0 && titleTerms.every(term => queryTerms.includes(term));
    });
    // Ambiguous duplicate titles are left for explicit get_progress/search.
    if (matches.length !== 1) return null;
    const row = storage.getLibraryReadingProgress(residentId, matches[0].id, source.root_path);
    if (!row) return null;
    return Object.freeze({
      item_id: boundedText(row.item_id, 200),
      title: boundedText(row.title, 300),
      creator: boundedText(row.creator, 200),
      format: boundedText(row.format, 32),
      status: ['in_progress', 'reached_end', 'completed'].includes(row.status)
        ? row.status : 'in_progress',
      position: Number.isSafeInteger(row.position) ? row.position : 0,
      source_changed: row.source_changed === true,
      updated_at: normalizeHouseTimestamp(row.updated_at || null),
    });
  } catch {
    // Optional Reader continuity must never block an ordinary resident turn.
    return null;
  }
}

function freezeRows(rows) {
  return Object.freeze(rows.map(row => Object.freeze(row)));
}

/**
 * Build a bounded context package for a resident participating in a House chat.
 * The primary resident keeps the legacy ownership path; a secondary resident
 * must have accepted membership. Private resident context is always assembled
 * from the requested resident's own record, never from the primary resident.
 * The caller must pass the current persisted user-message ID so it is not
 * duplicated: the runtime receives that message separately as turn input.
 */
export function buildHouseResidentContext({
  storage,
  residentId,
  conversationId,
  currentMessageId,
  turnId = null,
  lifecycleWorkItem = null,
  temporalContext = null,
  humanTemporalContext = null,
  limits = {},
} = {}) {
  const assemblyStartedAt = performance.now();
  if (!storage || typeof storage.getResident !== 'function' ||
      typeof storage.getConversation !== 'function' ||
      typeof storage.listConversationMessages !== 'function') {
    throw new TypeError('House context assembly requires House storage accessors');
  }
  if (typeof residentId !== 'string' || !residentId.trim() ||
      typeof conversationId !== 'string' || !conversationId.trim() ||
      typeof currentMessageId !== 'string' || !currentMessageId.trim()) {
    throw new TypeError('House context assembly requires resident, conversation, and current message IDs');
  }

  const conversation = storage.getConversation(conversationId);
  if (!conversation) {
    throw new Error('Cannot assemble context from a missing conversation');
  }
  const isPrimaryResident = conversation.resident_id === residentId;
  const isAcceptedSecondaryResident = !isPrimaryResident &&
    conversation.kind !== 'autonomy' &&
    typeof storage.isConversationParticipant === 'function' &&
    storage.isConversationParticipant(conversationId, 'resident', residentId) === true;
  if (!isPrimaryResident && !isAcceptedSecondaryResident) {
    throw new Error('Cannot assemble context for a resident who is not an accepted conversation participant');
  }
  const resident = storage.getResident(residentId);
  if (!resident) throw new Error('Cannot assemble context for a missing House resident');
  const modelSelection = resolveResidentModelSelectionDetails(resident);
  const roleLimit = positiveLimit(limits.roles, 6, 12);
  const roleCharterChars = positiveLimit(limits.role_charter_chars, 2000, 4000);
  let assignedRoles = [];
  if (typeof storage.listRoles === 'function') {
    try {
      const availableRoles = storage.listRoles({ includeRetired: false });
      if (Array.isArray(availableRoles)) {
        assignedRoles = availableRoles
          .filter(role => role?.status === 'active' &&
            role.current_assignment?.resident_id === residentId)
          .map(role => ({
            id: boundedText(role.id, 200),
            slug: boundedText(role.slug, 80),
            name: boundedText(role.name, 100),
            description: boundedText(role.description || '', 600),
            charter: boundedText(role.charter || '', roleCharterChars),
          }))
          .filter(role => role.id && role.name);
      }
    } catch {
      // A role-directory read failure must not make the resident conversation fail.
      assignedRoles = [];
    }
  }
  const assignedRolesTruncated = assignedRoles.length > roleLimit;
  assignedRoles = assignedRoles.slice(0, roleLimit);

  const historyLimit = positiveLimit(limits.history_messages, DEFAULT_LIMITS.history_messages, 100);
  const historyMessageChars = positiveLimit(limits.history_message_chars, DEFAULT_LIMITS.history_message_chars, 20000);
  const historyMessageSoftOverrunChars = nonNegativeLimit(
    limits.history_message_soft_overrun_chars,
    DEFAULT_LIMITS.history_message_soft_overrun_chars,
    5000,
  );
  const historyTotalChars = positiveLimit(limits.history_total_chars, DEFAULT_LIMITS.history_total_chars, 50000);
  const historySoftOverrunChars = nonNegativeLimit(
    limits.history_soft_overrun_chars,
    DEFAULT_LIMITS.history_soft_overrun_chars,
    10000,
  );
  const interruptedResponseChars = positiveLimit(
    limits.interrupted_response_chars,
    DEFAULT_LIMITS.interrupted_response_chars,
    50000,
  );
  const fullMessageCharacterCeiling = historyMessageChars + historyMessageSoftOverrunChars;
  const goalLimit = positiveLimit(limits.goals, DEFAULT_LIMITS.goals, 30);
  const goalFieldChars = positiveLimit(limits.goal_field_chars, DEFAULT_LIMITS.goal_field_chars, 5000);
  const taskLimit = positiveLimit(limits.tasks, DEFAULT_LIMITS.tasks, 50);
  const taskFieldChars = positiveLimit(limits.task_field_chars, DEFAULT_LIMITS.task_field_chars, 5000);

  // Snapshot only messages that existed before this exact turn's user
  // message. Later queued messages may already be persisted while this turn
  // waits for its resident slot; they must never leak into an earlier prompt.
  const historyBoundary = { before_message_id: currentMessageId };
  const totalMessages = typeof storage.countConversationMessages === 'function'
    ? storage.countConversationMessages(conversationId, historyBoundary) : null;
  const offset = Number.isSafeInteger(totalMessages)
    ? Math.max(0, totalMessages - historyLimit) : 0;
  const rawHistory = storage.listConversationMessages(conversationId, {
    limit: historyLimit, offset, ...historyBoundary,
  });
  // Reserve bounded extra history space for the latest response stopped by a
  // human interjection; this is the immediately preceding assistant contribution.
  const previousConversationMessage = (rawHistory || []).at(-1) || null;
  const latestInterjectionResponse = isHumanInterjectionYield(previousConversationMessage)
    ? previousConversationMessage : null;
  const interruptedResponseLength = typeof latestInterjectionResponse?.content === 'string'
    ? latestInterjectionResponse.content.length : 0;
  const interruptedResponseReserve = Math.min(interruptedResponseChars, interruptedResponseLength);
  const historyCharacterCeiling = historyTotalChars + historySoftOverrunChars + interruptedResponseReserve;
  // House-generated autonomy and resident-work prompts are durable records,
  // but they are not current user instructions. Keep them in experience history,
  // not conversational prompt history, and omit their paired assistant replies.
  const historicalCycleSources = new Set([
    'house-autonomy-cycle',
    'house-agency-cycle',
    'house-resident-work-cycle',
  ]);
  const historicalCyclePromptIds = new Set((rawHistory || [])
    .filter(message => message?.role === 'user' &&
      historicalCycleSources.has(message.metadata?.source) &&
      typeof message.id === 'string')
    .map(message => message.id));
  const isVisibleHistoryMessage = (message, cyclePromptIds) =>
    Boolean(message && ['user', 'assistant'].includes(message.role) &&
      typeof message.content === 'string' &&
      !cyclePromptIds.has(message.id) &&
      !cyclePromptIds.has(message.metadata?.reply_to_message_id));
  const describeVerifiedSender = rawSender => {
    if (!rawSender || typeof rawSender.id !== 'string' || !rawSender.id.trim()) return null;
    if (rawSender.kind === 'resident') {
      // Resident attribution is accepted only when the named resident is an
      // accepted participant in this exact conversation. Only their public
      // House display name is added; their private context is never loaded.
      if (typeof storage.isConversationParticipant !== 'function' ||
          storage.isConversationParticipant(conversationId, 'resident', rawSender.id) !== true) return null;
       const participant = storage.getResident?.(rawSender.id);
       if (!participant) return null;
       const isDoctor = storage.isResidentCapabilityEnabled?.(rawSender.id, 'house_doctor') === true;
       return {
         kind: 'resident',
         id: boundedText(rawSender.id, 200),
         display_name: boundedText(
           isDoctor ? `${participant.name || 'House resident'} · Doctor` : (participant.name || 'House resident'),
           120,
         ),
         ...(isDoctor ? { role_label: 'Doctor' } : {}),
         verified: true,
       };
    }
    if (['owner', 'user'].includes(rawSender.kind)) {
      return {
        kind: rawSender.kind,
        id: boundedText(rawSender.id, 200),
        display_name: boundedText(rawSender.display_name || 'House participant', 120),
        verified: true,
      };
    }
    return null;
  };
  const currentMessage = typeof storage.getConversationMessage === 'function'
    ? storage.getConversationMessage(currentMessageId) : null;
  const rawCurrentSender = currentMessage?.conversation_id === conversationId &&
    currentMessage.role === 'user' ? currentMessage.metadata?.sender : null;
  const currentSender = describeVerifiedSender(rawCurrentSender);
  // Allocate the bounded history budget from the newest preceding exchanges
  // backwards. The storage query is chronological (oldest first), but allowing
  // old messages to consume the character budget first can evict the very
  // exchanges needed to resolve the current turn. Reverse again before
  // returning so the model still receives a normal chronological transcript.
  let includedHistoryChars = 0;
  const newestHistory = [];
  const orderedRawHistory = rawHistory || [];
  let handoffMessage = null;
  let handoffReason = null;
  for (let index = orderedRawHistory.length - 1; index >= 0; index -= 1) {
    const message = orderedRawHistory[index];
    if (!isVisibleHistoryMessage(message, historicalCyclePromptIds) ||
        message.id === currentMessageId) continue;
    const interruption = describeHumanInterruption(message);
    const messageCharacterLimit = interruption ? interruptedResponseChars : historyMessageChars;
    const messageFullCharacterCeiling = interruption ? interruptedResponseChars : fullMessageCharacterCeiling;
    const remainingSoftChars = historyCharacterCeiling - includedHistoryChars;
    if (remainingSoftChars <= 0) {
      handoffMessage = message;
      handoffReason = 'history_window_boundary';
      break;
    }

    // Keep complete messages whenever they fit the applicable message ceiling.
    // The newest interrupted response has its own bounded allowance reserved above.
    const canKeepWhole = message.content.length <= messageFullCharacterCeiling &&
      message.content.length <= remainingSoftChars;
    const content = canKeepWhole
      ? message.content
      : truncateAtNaturalBoundary(message.content, Math.min(messageCharacterLimit, remainingSoftChars));
    if (!content) {
      handoffMessage = message;
      handoffReason = 'message_truncated';
      break;
    }
    const excerpted = content.length < message.content.length;
    const rawSender = message.metadata?.sender;
    const sender = describeVerifiedSender(rawSender);
    newestHistory.push({
      ...(typeof message.id === 'string' ? { id: boundedText(message.id, 200) } : {}),
      role: message.role, content,
      ...(typeof message.created_at === 'string' ? { created_at: normalizeHouseTimestamp(message.created_at) } : {}),
      ...(sender ? { sender } : {}),
      ...(interruption ? { interruption: Object.freeze(interruption) } : {}),
      ...(excerpted ? { excerpted: true } : {}),
    });
    includedHistoryChars += content.length;
    if (excerpted) {
      // This event is represented by a natural-boundary excerpt. Point back to
      // the exact original record, which remains available for full retrieval.
      handoffMessage = message;
      handoffReason = 'message_truncated';
      break;
    }
  }

  // If the bounded message count, rather than the character budget, clipped
  // the history, locate the nearest older human/assistant message. Internal
  // House cycle directives and their paired replies are not useful handoff
  // anchors, so skip them while scanning a small bounded tail.
  if (!handoffMessage && offset > 0 && typeof storage.listConversationMessages === 'function') {
    let scanEnd = offset;
    let scanned = 0;
    while (scanEnd > 0 && scanned < 160 && !handoffMessage) {
      const batchSize = Math.min(40, scanEnd, 160 - scanned);
      const batchOffset = scanEnd - batchSize;
      const earlier = storage.listConversationMessages(conversationId, {
        limit: batchSize, offset: batchOffset, ...historyBoundary,
      }) || [];
      const earlierCyclePromptIds = new Set(earlier
        .filter(message => message?.role === 'user' &&
          historicalCycleSources.has(message.metadata?.source) &&
          typeof message.id === 'string')
        .map(message => message.id));
      for (let index = earlier.length - 1; index >= 0; index -= 1) {
        const message = earlier[index];
        if (!isVisibleHistoryMessage(message, earlierCyclePromptIds)) continue;
        handoffMessage = message;
        handoffReason = 'history_window_boundary';
        break;
      }
      scanned += earlier.length;
      scanEnd = batchOffset;
    }
  }

  const history = newestHistory.reverse();
  const experienceHandoff = handoffMessage ? Object.freeze({
    experience_id: 'message:' + boundedText(handoffMessage.id, 200),
    kind: 'conversation_message',
    occurred_at: normalizeHouseTimestamp(handoffMessage.created_at || null),
    reason: handoffReason || 'history_window_boundary',
  }) : null;
  const conversationFocus = Object.freeze({
    version: 1, lookback_messages: 12,
    scoring_weights: Object.freeze({ recency: 40, key_subjects: 30, intent: 20, category: 10 }),
    thread_states: Object.freeze(['current', 'related', 'dormant', 'resumed', 'waiting', 'historical']),
  });
  const goals = typeof storage.listGoals === 'function'
    ? storage.listGoals(residentId, { status: 'active', limit: goalLimit })
      .filter(goal => goal && goal.resident_id === residentId && goal.status === 'active')
      .slice(0, goalLimit)
      .map(goal => ({
        title: boundedText(goal.title, goalFieldChars),
        description: boundedText(goal.description, goalFieldChars),
        priority: goal.priority,
        ...(goal.rationale ? { rationale: boundedText(goal.rationale, goalFieldChars) } : {}),
      }))
    : [];

  const activeTaskStatuses = new Set(['pending', 'in_progress', 'blocked']);
  const tasks = typeof storage.listTasks === 'function'
    ? storage.listTasks(residentId, { limit: taskLimit * 3 })
      .filter(task => task && task.resident_id === residentId && activeTaskStatuses.has(task.status))
      .slice(0, taskLimit)
      .map(task => ({
        title: boundedText(task.title, taskFieldChars),
        description: boundedText(task.description, taskFieldChars),
        status: task.status,
        priority: task.priority,
        ...(task.due_at ? { due_at: normalizeHouseTimestamp(task.due_at) } : {}),
        ...(task.next_action ? { next_action: boundedText(task.next_action, taskFieldChars) } : {}),
      }))
    : [];

  // An autonomous work item may refer back to an owner-facing turn.
  // Resolve those references through House storage and enforce resident and
  // conversation ownership before exposing the exchange to the runtime.
  let ownerInteraction = null;
  const workPayload = lifecycleWorkItem?.payload && typeof lifecycleWorkItem.payload === 'object'
    ? lifecycleWorkItem.payload : {};
  const requestedWorkRunId = typeof workPayload.work_run_id === 'string'
    ? workPayload.work_run_id : null;
  const candidateWorkRun = requestedWorkRunId && typeof storage.getWorkRun === 'function'
    ? storage.getWorkRun(requestedWorkRunId) : null;
  const workRun = candidateWorkRun?.resident_id === residentId ? candidateWorkRun : null;
  const workRunId = workRun?.id || null;
  let sourceTurn = typeof workPayload.turn_id === 'string' &&
      typeof storage.getConversationTurn === 'function'
    ? storage.getConversationTurn(workPayload.turn_id) : null;
  if (sourceTurn?.resident_id !== residentId) sourceTurn = null;
  const sourceConversationId = workPayload.conversation_id || sourceTurn?.conversation_id || null;
  const sourceConversation = sourceConversationId
    ? storage.getConversation(sourceConversationId) : null;
  if (sourceConversation?.resident_id === residentId) {
    const userMessageId = workPayload.message_id || sourceTurn?.user_message_id || null;
    const assistantMessageId = workPayload.assistant_message_id || sourceTurn?.assistant_message_id || null;
    const userMessage = userMessageId && typeof storage.getConversationMessage === 'function'
      ? storage.getConversationMessage(userMessageId) : null;
    const assistantMessage = assistantMessageId && typeof storage.getConversationMessage === 'function'
      ? storage.getConversationMessage(assistantMessageId) : null;
    ownerInteraction = {
      conversation_id: sourceConversation.id,
      turn_id: sourceTurn?.id || workPayload.turn_id || null,
      user_message: userMessage?.conversation_id === sourceConversation.id && userMessage.role === 'user'
        ? boundedText(userMessage.content, 6000)
        : boundedText(workPayload.owner_message || workPayload.content, 6000),
      user_message_created_at: normalizeHouseTimestamp(
        userMessage?.created_at || workPayload.source_message_created_at || null,
      ),
      source_speaker: userMessage?.conversation_id === sourceConversation.id && userMessage.role === 'user'
        ? describeVerifiedSender(userMessage.metadata?.sender)
        : workPayload.source_speaker_kind === 'owner'
          ? { kind: 'owner', display_name: 'House owner', verified: true } : null,
      assistant_response: assistantMessage?.conversation_id === sourceConversation.id && assistantMessage.role === 'assistant'
        ? boundedText(assistantMessage.content, 6000)
        : boundedText(workPayload.assistant_response, 6000),
      assistant_response_created_at: normalizeHouseTimestamp(assistantMessage?.created_at || null),
      assistant_message_id: assistantMessage?.id || workPayload.assistant_message_id || null,
      has_images: workPayload.has_images === true || Boolean(userMessage?.attachments?.length),
    };
  }
  const autonomySettings = typeof storage.getResidentAutonomySettings === 'function'
    ? storage.getResidentAutonomySettings(residentId) || {} : {};
  const lifecycle = autonomySettings.lifecycle && typeof autonomySettings.lifecycle === 'object'
    ? autonomySettings.lifecycle : {};
  // Lifecycle state is not ambient conversation context. Work runs receive
  // only their own intentions; intention work receives its exact intention.
  // A self-directed cycle is explicitly tasked with deciding which active
  // resident intentions, if any, remain worth pursuing.
  const requestedIntentionId = typeof workPayload.intention_id === 'string'
    ? workPayload.intention_id : null;
  const allActiveIntentions = (Array.isArray(lifecycle.intentions) ? lifecycle.intentions : [])
    .filter(item => item?.status === 'active');
  const selfDirectedReview = lifecycleWorkItem?.type === 'self_directed';
  const scopedActiveIntentions = allActiveIntentions.filter(item => (
    workRunId
      ? item.source_context?.work_run_id === workRunId
      : requestedIntentionId
        ? item.id === requestedIntentionId
        : selfDirectedReview
  ));
  const activeIntentionsTruncated = scopedActiveIntentions.length > 12;
  const activeIntentions = scopedActiveIntentions
    .slice(-12)
    .map(item => ({
      id: item.id,
      title: boundedText(item.title, 240),
      description: boundedText(item.description, 1000),
      next_action: boundedText(item.next_action, 300),
      created_at: normalizeHouseTimestamp(item.created_at || null),
      ...(item.source_context?.origin_kind
        ? { origin_kind: boundedText(item.source_context.origin_kind, 60) } : {}),
      ...(item.source_context?.accepted_at
        ? { accepted_at: normalizeHouseTimestamp(item.source_context.accepted_at) } : {}),
      ...(item.source_context?.source_message_created_at
        ? { source_message_created_at: normalizeHouseTimestamp(item.source_context.source_message_created_at) } : {}),
    }));
  // Checkpoints are historical records, not ambient conversation context.
  // Include only the current validated work run, or the exact checkpoint/work
  // item explicitly referenced by this lifecycle invocation.
  const recoveryCheckpointId = typeof workPayload.recovery_checkpoint_id === 'string'
    ? workPayload.recovery_checkpoint_id : null;
  const checkpointWorkItemId = typeof lifecycleWorkItem?.id === 'string'
    ? lifecycleWorkItem.id : null;
  const shouldLoadCheckpoints = Boolean(workRunId || recoveryCheckpointId || checkpointWorkItemId);
  const checkpointLimit = workRunId ? 100 : 1000;
  const recentCheckpoints = shouldLoadCheckpoints && typeof storage.listWorkCheckpoints === 'function'
    ? storage.listWorkCheckpoints(residentId, { limit: checkpointLimit, offset: 0 })
      .filter(item => item && item.resident_id === residentId && (
        workRunId
          ? item.work_run_id === workRunId
          : (recoveryCheckpointId && item.id === recoveryCheckpointId) ||
            (checkpointWorkItemId && item.work_item_id === checkpointWorkItemId)
      ))
      .slice(0, workRunId ? 20 : 1)
      .map(item => ({
        id: boundedText(item.id, 200),
        status: boundedText(item.status, 40),
        intent: boundedText(item.intent, 500),
        ...(item.work_run_id ? { work_run_id: boundedText(item.work_run_id, 200) } : {}),
        ...(item.work_item_id ? { work_item_id: boundedText(item.work_item_id, 200) } : {}),
        ...(item.session_id ? { session_id: boundedText(item.session_id, 200) } : {}),
        ...(Number.isInteger(item.attempt_number) ? { attempt_number: item.attempt_number } : {}),
        checkpoint_version: Number.isInteger(item.checkpoint_version) ? item.checkpoint_version : 1,
        source_event_ids: (Array.isArray(item.source_event_ids) ? item.source_event_ids : [])
          .slice(-10).map(sourceId => boundedText(sourceId, 200)),
        completed_steps: (Array.isArray(item.completed_steps) ? item.completed_steps : [])
          .slice(-4).map(step => boundedText(typeof step === 'string' ? step : step?.description || step?.content || JSON.stringify(step), 300)),
        findings: (Array.isArray(item.findings) ? item.findings : [])
          .slice(-4).map(finding => boundedText(typeof finding === 'string' ? finding : finding?.description || finding?.content || JSON.stringify(finding), 300)),
        unresolved_questions: (Array.isArray(item.unresolved_questions) ? item.unresolved_questions : [])
          .slice(-4).map(question => boundedText(typeof question === 'string' ? question : question?.question || question?.content || JSON.stringify(question), 300)),
        next_action: boundedText(item.next_action, 500),
        ...(item.updated_at || item.created_at
          ? { updated_at: normalizeHouseTimestamp(item.updated_at || item.created_at) } : {}),
      }))
    : [];
  const snapshotTaskId = typeof workPayload.task_id === 'string' &&
      storage.getTask?.(workPayload.task_id)?.resident_id === residentId
    ? workPayload.task_id : null;
  const snapshotGoalId = typeof workPayload.goal_id === 'string' &&
      storage.getGoal?.(workPayload.goal_id)?.resident_id === residentId
    ? workPayload.goal_id : null;
  // Semantic snapshots bridge an explicitly scoped work continuation. A
  // conversation ID alone is too broad: one chat can contain several unrelated
  // subjects, and a work-run snapshot must not become ambient chat context.
  const snapshotScope = workRunId
    ? { work_run_id: workRunId }
    : recoveryCheckpointId && storage.getWorkCheckpoint?.(recoveryCheckpointId)?.resident_id === residentId
      ? { checkpoint_id: recoveryCheckpointId }
      : snapshotTaskId ? { task_id: snapshotTaskId }
        : snapshotGoalId ? { goal_id: snapshotGoalId }
          : null;
  const storedContinuitySnapshot = snapshotScope && typeof storage.getApplicableResidentSnapshot === 'function'
    ? storage.getApplicableResidentSnapshot(residentId, snapshotScope)
    : null;
  const continuitySnapshot = storedContinuitySnapshot ? Object.freeze({
    snapshot_id: boundedText(storedContinuitySnapshot.id, 200),
    trigger_type: boundedText(storedContinuitySnapshot.trigger_type, 40),
    created_at: normalizeHouseTimestamp(storedContinuitySnapshot.created_at || null),
    scope: boundedText(storedContinuitySnapshot.matched_scope || '', 40),
    objective: boundedText(storedContinuitySnapshot.payload?.objective, 1600),
    progress: boundedText(storedContinuitySnapshot.payload?.progress, 2400),
    milestones: Object.freeze((storedContinuitySnapshot.payload?.milestones || []).slice(-10).map(item => boundedText(item, 500))),
    findings: Object.freeze((storedContinuitySnapshot.payload?.findings || []).slice(-10).map(item => boundedText(item, 500))),
    decisions: Object.freeze((storedContinuitySnapshot.payload?.decisions || []).slice(-10).map(item => boundedText(item, 500))),
    approach: boundedText(storedContinuitySnapshot.payload?.approach, 1600),
    unresolved_questions: Object.freeze((storedContinuitySnapshot.payload?.unresolved_questions || []).slice(-10).map(item => boundedText(item, 500))),
    blockers: Object.freeze((storedContinuitySnapshot.payload?.blockers || []).slice(-10).map(item => boundedText(item, 500))),
    next_action: boundedText(storedContinuitySnapshot.payload?.next_action, 1000),
  }) : null;
  const lifecycleWork = lifecycleWorkItem ? {
    id: boundedText(lifecycleWorkItem.id, 200),
    type: boundedText(lifecycleWorkItem.type, 80),
    source_id: boundedText(lifecycleWorkItem.source_id, 200),
    created_at: normalizeHouseTimestamp(lifecycleWorkItem.created_at || null),
    updated_at: normalizeHouseTimestamp(lifecycleWorkItem.updated_at || null),
    payload: workPayload,
    owner_interaction: ownerInteraction,
  } : null;
  // This policy is ambient House context for every resident. Doctor is a
  // public appointment label, not a permission to inspect patient transcripts
  // or memories; only accepted Social participants see their direct messages.
  const socialConfidentialityPolicy = 'House Doctor appointments are owner-assigned and visibly labelled in House Social. Treat Doctor-patient disclosures and operational observations as confidential; do not repeat them to other residents or shared rooms. Direct Social conversations are participant-only. The Doctor role grants no access to other residents private conversations, messages, memories, prompts, workspaces, goals, or tasks. House owner retains separate, audited, read-only platform oversight. This is an in-House confidentiality policy, not legal doctor-patient privilege.';
  const workRunContext = workRun ? Object.freeze({
    id: boundedText(workRun.id, 200),
    title: boundedText(workRun.title, 240),
    created_at: normalizeHouseTimestamp(workRun.created_at || null),
    updated_at: normalizeHouseTimestamp(workRun.updated_at || null),
    objective: boundedText(workRun.objective, 6000),
    status: boundedText(workRun.status, 40),
    deadline_at: normalizeHouseTimestamp(boundedText(workRun.deadline_at, 40)),
    max_duration_ms: workRun.max_duration_ms,
    slice_timeout_ms: workRun.slice_timeout_ms,
    completed_slices: Number.isSafeInteger(workRun.completed_slices) ? workRun.completed_slices : 0,
    next_action: boundedText(workRun.next_action, 1000),
    last_turn_id: boundedText(workRun.last_turn_id, 200),
    last_checkpoint_id: boundedText(workRun.last_checkpoint_id, 200),
  }) : null;

  // Quietly surface a small amount of the resident's own memory. Terse
  // follow-ups borrow only preceding visible exchanges; an active work run
  // contributes its exact objective and next action.
  const currentMessageContent = currentMessage?.conversation_id === conversationId &&
      currentMessage.role === 'user' && typeof currentMessage.content === 'string'
    ? boundedText(currentMessage.content, 800) : '';
  const currentMessageTerms = tokenizeRetrievalQuery(currentMessageContent);
  const readerContinuityQuery = [
    currentMessageContent,
    ...(currentMessageTerms.length >= 3 ? [] : history.slice(-2).map(message => message.content)),
  ].filter(value => typeof value === 'string' && value.trim()).join(' ').slice(0, 2400);
  const libraryReadingContinuity = buildLibraryReadingContinuity(
    storage, residentId, conversation, readerContinuityQuery,
  );
  const memoryQueryParts = [
    currentMessageContent,
    ...(currentMessageTerms.length >= 3 ? [] : history.slice(-2).map(message => message.content)),
    workRunContext?.title,
    workRunContext?.objective,
    workRunContext?.next_action,
    continuitySnapshot?.objective,
    continuitySnapshot?.progress,
    ...(continuitySnapshot?.findings || []),
    continuitySnapshot?.approach,
    continuitySnapshot?.next_action,
  ];
  const memoryQuery = memoryQueryParts.filter(value => typeof value === 'string' && value.trim())
    .join(' ').slice(0, 1200);
  let memories = null;
  const memoryRestrictedWorkTypes = new Set([
    'doctor_page', 'doctor_action', 'doctor_consultation',
    'steward_doctor_response', 'steward_issue_review', 'steward_issue_decision',
  ]);
  if (!memoryRestrictedWorkTypes.has(lifecycleWorkItem?.type)) {
    try {
      memories = buildResidentMemoryContext(storage, residentId, memoryQuery);
    } catch {
      // Optional context must not become a prerequisite for an ordinary turn.
      memories = null;
    }
  }

  // Content-free measurements of the exact House context package. These are
  // character counts, not tokenizer-derived token estimates; no source text is
  // copied into the measurement record.
  const componentCharacters = Object.freeze({
    resident_system_prompt: boundedText(resident.system_prompt, 12000).length,
    conversation_summary: conversation.summary ? boundedText(conversation.summary, 4000).length : 0,
    temporal_context: JSON.stringify(temporalContext).length,
    human_temporal_context: JSON.stringify(humanTemporalContext).length,
    conversation_history: JSON.stringify(history).length,
    experience_handoff: JSON.stringify(experienceHandoff).length,
    current_speaker: JSON.stringify(currentSender).length,
    conversation_focus: JSON.stringify(conversationFocus).length,
    goals: JSON.stringify(goals).length,
    tasks: JSON.stringify(tasks).length,
    roles: JSON.stringify(assignedRoles).length,
    lifecycle_work: JSON.stringify(lifecycleWork).length,
    work_run: JSON.stringify(workRunContext).length,
    active_intentions: JSON.stringify(activeIntentions).length,
    recent_checkpoints: JSON.stringify(recentCheckpoints).length,
    continuity_snapshot: JSON.stringify(continuitySnapshot).length,
    library_reading_continuity: JSON.stringify(libraryReadingContinuity).length,
    memories: JSON.stringify(memories).length,
    social_confidentiality_policy: socialConfidentialityPolicy.length,
  });
  const contextMeasurement = Object.freeze({
    unit: 'characters',
    components: componentCharacters,
    total_characters: Object.values(componentCharacters).reduce((sum, value) => sum + value, 0),
  });

  const context = Object.freeze({
    version: 1,
    measurement: contextMeasurement,
    resident: Object.freeze({
      id: resident.id,
      name: boundedText(resident.name, 200),
      system_prompt: boundedText(resident.system_prompt, 12000),
      ...(modelSelection ? {
        model: boundedText(modelSelection.model, 256),
        model_source: modelSelection.source,
      } : {}),
    }),
    conversation: Object.freeze({
      id: conversation.id,
      ...(conversation.summary ? { summary: boundedText(conversation.summary, 4000) } : {}),
      started_at: normalizeHouseTimestamp(conversation.created_at || null),
    }),
    temporal_context: temporalContext ? Object.freeze({ ...temporalContext }) : null,
    human_temporal_context: humanTemporalContext ? Object.freeze({ ...humanTemporalContext }) : null,
    current_message_created_at: normalizeHouseTimestamp(currentMessage?.created_at || null),
    conversation_history: freezeRows(history),
    experience_handoff: experienceHandoff,
    current_speaker: currentSender ? Object.freeze(currentSender) : null,
    conversation_focus: conversationFocus,
    social_confidentiality_policy: socialConfidentialityPolicy,
    goals: freezeRows(goals),
    tasks: freezeRows(tasks),
    roles: freezeRows(assignedRoles),
    roles_truncated: assignedRolesTruncated,
    lifecycle_work: lifecycleWork,
    work_run: workRunContext,
    active_intentions: freezeRows(activeIntentions),
    active_intentions_truncated: activeIntentionsTruncated,
    recent_checkpoints: freezeRows(recentCheckpoints),
    continuity_snapshot: continuitySnapshot,
    library_reading_continuity: libraryReadingContinuity,
    memories,
    included: Object.freeze({
      continuity_snapshot: Boolean(continuitySnapshot),
      library_reading_continuity: Boolean(libraryReadingContinuity),
      memories: memories ? {
        ambient: memories.ambient.length, relevant: memories.relevant.length,
        related: memories.related.length, searched: memories.searched_memories,
        truncated: memories.truncated,
      } : null,
      history_messages: history.length,
      experience_handoff: Boolean(experienceHandoff),
      current_speaker_verified: Boolean(currentSender),
      conversation_focus_messages: Math.min(history.length, conversationFocus.lookback_messages),
      goals: goals.length,
      tasks: tasks.length,
      roles: assignedRoles.length,
      roles_truncated: assignedRolesTruncated,
      active_intentions: activeIntentions.length,
      active_intentions_truncated: activeIntentionsTruncated,
     }),
  });
  houseDebug.log('context', 'context.assembled', {
    ...(typeof turnId === 'string' && turnId ? { trace_id: turnId, turn_id: turnId } : {}),
    resident_id: residentId,
    conversation_id: conversationId,
    current_message_id: currentMessageId,
    lifecycle_work_item_id: checkpointWorkItemId,
    lifecycle_work_type: lifecycleWorkItem?.type || null,
    work_run_id: workRunId,
    duration_ms: Math.round((performance.now() - assemblyStartedAt) * 100) / 100,
    measurement: contextMeasurement,
    history: {
      source_messages: Array.isArray(rawHistory) ? rawHistory.length : 0,
      included_messages: history.length,
      included_characters: history.reduce((total, message) => total + message.content.length, 0),
      nominal_character_budget: historyTotalChars,
      soft_character_ceiling: historyCharacterCeiling,
      soft_overrun_characters: Math.max(0, history.reduce((total, message) => total + message.content.length, 0) - historyTotalChars),
      excerpted_messages: history.filter(message => message.excerpted === true).length,
      experience_handoff: experienceHandoff ? {
        experience_id: experienceHandoff.experience_id,
        reason: experienceHandoff.reason,
      } : null,
    },
    goals: { included: goals.length },
    tasks: { included: tasks.length },
    roles: { included: assignedRoles.length, truncated: assignedRolesTruncated },
    lifecycle_work: { included: Boolean(lifecycleWork) },
    work_run: { included: Boolean(workRunContext) },
    intentions: {
      included: activeIntentions.length,
      truncated: activeIntentionsTruncated,
      scope: workRunId ? 'work_run' : requestedIntentionId ? 'intention' :
        selfDirectedReview ? 'self_directed_review' : 'none',
    },
    continuity_snapshot: { included: Boolean(continuitySnapshot), scope: continuitySnapshot?.scope || null },
    library_reading_continuity: { included: Boolean(libraryReadingContinuity) },
    checkpoints: {
      queried: shouldLoadCheckpoints,
      included: recentCheckpoints.length,
      scope: workRunId ? 'work_run' : recoveryCheckpointId ? 'recovery_checkpoint' :
        checkpointWorkItemId ? 'work_item' : 'none',
    },
  });
  return context;
}
