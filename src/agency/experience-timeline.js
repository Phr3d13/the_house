import { hasDoctorConfidentiality, isDoctorPrivateActivity } from '../security/doctor-confidentiality.js';
import { normalizeHouseTimestamp } from '../context/temporal-context.js';

/**
 * Build a bounded, resident-scoped episodic timeline from canonical House records.
 *
 * This is a read-only projection: source conversations, messages, agency activity,
 * and checkpoints remain authoritative and are never rewritten by this module.
 */
function boundedInteger(value, fallback, min, max) {
  const parsed = Number.parseInt(value, 10);
  const result = Number.isFinite(parsed) ? parsed : fallback;
  return Math.min(Math.max(result, min), max);
}

function timestampMs(value) {
  if (typeof value !== 'string' || !value.trim()) return NaN;
  const trimmed = value.trim();
  // SQLite CURRENT_TIMESTAMP values have no timezone suffix but are UTC.
  // Date.parse() treats these as local time, which shifts cursor boundaries
  // on machines outside UTC and can replay already-reflected experiences.
  return Date.parse(normalizeHouseTimestamp(trimmed));
}

function isInternalLifecycleMessage(message) {
  let metadata = message?.metadata;
  if (typeof metadata === 'string') {
    try { metadata = JSON.parse(metadata); } catch { metadata = null; }
  }
  return (metadata?.source === 'house-dreaming' && metadata?.dreaming_lifecycle === true) ||
    (metadata?.source === 'house-snapshot' && metadata?.snapshot_lifecycle === true);
}

function hasReflectableCheckpointEvidence(checkpoint) {
  const houseProjection = checkpoint?.created_by === 'house' ||
    checkpoint?.origin === 'house_work_stack';
  if (!houseProjection) return true;
  const isMeaningful = value => typeof value === 'string' && value.trim() &&
    !/^House recorded work item .+ as completed\.$/i.test(value.trim());
  return ['completed_steps', 'findings', 'unresolved_questions'].some(field =>
    Array.isArray(checkpoint?.[field]) && checkpoint[field].some(isMeaningful),
  );
}

function event({ id, resident_id, kind, source, source_id, occurred_at, content, metadata = {}, conversation_id = null }) {
  return {
    id,
    resident_id,
    kind,
    source,
    source_id,
    conversation_id,
    occurred_at: normalizeHouseTimestamp(occurred_at || null),
    content: typeof content === 'string' ? content : JSON.stringify(content ?? {}),
    metadata,
  };
}

// Message timestamps returned by SQLite have one-second precision. The House
// message sequence is the authoritative order for messages sharing that
// timestamp; message IDs are identifiers, not clocks. Other event stores do not
// share this sequence, so same-time non-message events use a stable ID order
// after the conversation-message group.
function compareTimelineTies(left, right) {
  const leftIsMessage = left.kind === 'conversation_message';
  const rightIsMessage = right.kind === 'conversation_message';
  if (leftIsMessage !== rightIsMessage) return leftIsMessage ? -1 : 1;
  if (leftIsMessage && rightIsMessage &&
      Number.isSafeInteger(left.timeline_sequence) &&
      Number.isSafeInteger(right.timeline_sequence) &&
      left.timeline_sequence !== right.timeline_sequence) {
    return left.timeline_sequence - right.timeline_sequence;
  }
  return String(left.id).localeCompare(String(right.id));
}

function compareTimelineItemToCursor(item, cursorId, cursorMessageSequence = null) {
  const cursorIsMessage = cursorId.startsWith('message:');
  const itemIsMessage = item.kind === 'conversation_message';
  if (itemIsMessage !== cursorIsMessage) return itemIsMessage ? -1 : 1;
  if (itemIsMessage && cursorIsMessage &&
      Number.isSafeInteger(item.timeline_sequence) &&
      Number.isSafeInteger(cursorMessageSequence)) {
    return item.timeline_sequence - cursorMessageSequence;
  }
  return String(item.id).localeCompare(cursorId);
}

export function buildResidentExperienceTimeline(storage, residentId, options = {}) {
  if (!storage || typeof storage.getResident !== 'function') throw new TypeError('House storage is required');
  if (typeof residentId !== 'string' || !residentId.trim()) throw new TypeError('residentId is required');
  if (!storage.getResident(residentId)) return null;

  const limit = boundedInteger(options.limit, 100, 1, 200);
  const offset = boundedInteger(options.offset, 0, 0, 1000000);
  const conversationLimit = boundedInteger(options.conversation_limit, 100, 1, 1000);
  const messagesPerConversation = boundedInteger(options.messages_per_conversation, 20, 1, 200);
  const activityLimit = boundedInteger(options.activity_limit, 200, 1, 2000);
  const checkpointLimit = boundedInteger(options.checkpoint_limit, 200, 1, 2000);
  const sortOrder = options.sort === 'asc' ? 'asc' : 'desc';
  const afterAt = timestampMs(options.after_occurred_at);
  const afterId = typeof options.after_event_id === 'string' ? options.after_event_id : '';
  const requestedConversationId = typeof options.conversation_id === 'string' && options.conversation_id.trim()
    ? options.conversation_id.trim() : null;
  const cursorMessageId = afterId.startsWith('message:') ? afterId.slice('message:'.length) : null;
  const cursorMessage = cursorMessageId && typeof storage.getConversationMessage === 'function'
    ? storage.getConversationMessage(cursorMessageId) : null;
  const cursorConversation = cursorMessage?.conversation_id && typeof storage.getConversation === 'function'
    ? storage.getConversation(cursorMessage.conversation_id) : null;
  const cursorConversationVisible = Boolean(cursorConversation &&
    (cursorConversation.resident_id === residentId ||
     storage.isConversationParticipant?.(cursorConversation.id, 'resident', residentId) === true));
  const cursorMessageSequence = cursorConversationVisible &&
    typeof storage.getConversationMessageSequence === 'function'
      ? storage.getConversationMessageSequence(cursorMessageId) : null;
  const cursorOptions = Number.isFinite(afterAt)
    ? {
        after_occurred_at: options.after_occurred_at,
        after_event_id: afterId,
        ...(Number.isSafeInteger(cursorMessageSequence)
          ? { after_timeline_sequence: cursorMessageSequence } : {}),
      }
    : {};
  // A conversation is a container, not an event at its start timestamp.
  // Storage retains older containers when they have messages after this cursor.
  const allConversations = requestedConversationId
    ? [storage.getConversation(requestedConversationId)]
        .filter(conversation => conversation?.resident_id === residentId)
    : storage.listConversations(residentId, {
        includeAutonomy: true,
        limit: conversationLimit,
        offset: 0,
        ...cursorOptions,
      });
  const conversationsTruncated = !requestedConversationId &&
    allConversations.length >= conversationLimit;
  const isDoctorResident = hasDoctorConfidentiality(storage, residentId);
  const conversations = isDoctorResident
    ? allConversations.filter(conversation => {
        if (conversation.kind === 'autonomy' || conversation.kind === 'social_direct' || conversation.room_id) return false;
        if (typeof storage.getConversationParticipants !== 'function') return false;
        let participants;
        try { participants = storage.getConversationParticipants(conversation.id); } catch { return false; }
        return Array.isArray(participants) && !participants.some(participant =>
          participant?.status === 'accepted' &&
          !(participant.participant_kind === 'resident' && participant.participant_id === residentId));
      })
    : allConversations;
  const cursorMessageIsInScope = Boolean(cursorMessage &&
    conversations.some(conversation => conversation.id === cursorMessage.conversation_id));
  const scopedCursorMessageSequence = cursorMessageIsInScope
    ? cursorMessageSequence : null;
  // For a message cursor, use the global monotonic sequence only for messages
  // at the cursor's timestamp. For a non-message cursor, all messages at that
  // timestamp sort before it and must be excluded.
  const messageCursorOptions = Number.isFinite(afterAt)
    ? {
        after_occurred_at: options.after_occurred_at,
        ...(Number.isSafeInteger(scopedCursorMessageSequence)
          ? { after_timeline_sequence: scopedCursorMessageSequence } : {}),
      }
    : {};
  const candidates = [];
  const sourceCounts = { conversations: 0, messages: 0, agency_activity: 0, checkpoints: 0 };
  let messagesTruncated = false;

  for (const conversation of conversations) {
    // The autonomy conversation is an internal execution transcript. Its
    // prompts and generated replies remain searchable in full history, but
    // are not independent experiences for Dreaming to reflect back into itself.
    if (options.reflectable_only === true && conversation.kind === 'autonomy') continue;
    if (conversation.summary) {
      candidates.push(event({
        id: `conversation:${conversation.id}`,
        resident_id: residentId,
        kind: 'conversation',
        source: 'house.conversations',
        source_id: conversation.id,
        conversation_id: conversation.id,
        occurred_at: conversation.created_at,
        content: conversation.summary,
        metadata: { conversation_kind: conversation.kind || 'chat', room_id: conversation.room_id || null },
      }));
      sourceCounts.conversations++;
    }
    const experienceOptions = { ...messageCursorOptions, excludeDreamingLifecycle: true };
    const messageCount = storage.countConversationMessages(conversation.id, experienceOptions);
    const messageOffset = Number.isFinite(afterAt)
      ? 0 : Math.max(messageCount - messagesPerConversation, 0);
    if (messageCount > messagesPerConversation) messagesTruncated = true;
    const messages = storage.listConversationMessages(conversation.id, {
      limit: messagesPerConversation,
      offset: messageOffset,
      ...experienceOptions,
    });
    for (const message of messages) {
      // Internal Dreaming turn prompts/results are lifecycle bookkeeping, not
      // experiences to feed back into the next reflection pass.
      if (isInternalLifecycleMessage(message)) continue;
      candidates.push({
        ...event({
          id: `message:${message.id}`,
          resident_id: residentId,
          kind: 'conversation_message',
          source: 'house.conversation_messages',
          source_id: message.id,
          conversation_id: conversation.id,
          occurred_at: message.created_at,
          content: message.content,
          metadata: { role: message.role, message_metadata: message.metadata || null },
        }),
        timeline_sequence: Number.isSafeInteger(message.sequence) ? message.sequence : null,
      });
      sourceCounts.messages++;
    }
  }

  const allActivities = storage.listAgencyActivity(residentId, {
    limit: activityLimit,
    offset: 0,
    ...cursorOptions,
    excludeDreamingLifecycle: true,
    // Filter known scheduler refusal noise before the bounded storage query
    // applies its limit, so operational bursts cannot starve real experiences.
    excludeAutonomyCycleFailureNoise: options.reflectable_only === true,
  });
  const requestedWorkRunId = typeof options.work_run_id === 'string' ? options.work_run_id : null;
  const requestedCheckpointIds = new Set(Array.isArray(options.checkpoint_ids)
    ? options.checkpoint_ids.filter(id => typeof id === 'string') : []);
  const requestedTaskId = typeof options.task_id === 'string' ? options.task_id : null;
  const requestedGoalId = typeof options.goal_id === 'string' ? options.goal_id : null;
  const hasWorkScope = Boolean(
    requestedWorkRunId || requestedCheckpointIds.size || requestedTaskId || requestedGoalId,
  );
  const activities = allActivities.filter(activity => {
    if (isDoctorPrivateActivity(activity) || activity?.details?.source === 'house-dreaming') return false;
    if (options.reflectable_only === true &&
        (activity?.details?.source === 'autonomy' ||
         ['checkpoint', 'tool_invocation', 'tool_result'].includes(activity?.activity_type))) return false;
    if (!requestedConversationId && !hasWorkScope) return true;
    return Boolean(
      (requestedTaskId && activity.task_id === requestedTaskId) ||
      (requestedGoalId && activity.goal_id === requestedGoalId)
    );
  });
  for (const activity of activities) {
    candidates.push(event({
      id: `activity:${activity.id}`,
      resident_id: residentId,
      kind: 'agency_activity',
      source: 'house.agency_activity',
      source_id: activity.id,
      occurred_at: activity.created_at,
      content: activity.summary,
      metadata: {
        activity_type: activity.activity_type,
        status: activity.status,
        goal_id: activity.goal_id,
        task_id: activity.task_id,
        details: activity.details || {},
      },
    }));
    sourceCounts.agency_activity++;
  }

  const checkpoints = storage.listWorkCheckpoints(residentId, {
    limit: checkpointLimit, offset: 0, ...cursorOptions,
  }).filter(checkpoint => {
    if (options.reflectable_only === true && !hasReflectableCheckpointEvidence(checkpoint)) return false;
    if (!requestedConversationId && !hasWorkScope) return true;
    if (requestedWorkRunId && checkpoint.work_run_id === requestedWorkRunId) return true;
    if (requestedCheckpointIds.has(checkpoint.id)) return true;
    if (requestedTaskId && checkpoint.task_id === requestedTaskId) return true;
    if (requestedGoalId && checkpoint.goal_id === requestedGoalId) return true;
    return !hasWorkScope && Boolean(requestedConversationId) &&
      checkpoint.conversation_id === requestedConversationId;
  });
  for (const checkpoint of checkpoints) {
    candidates.push(event({
      id: `checkpoint:${checkpoint.id}`,
      resident_id: residentId,
      kind: 'work_checkpoint',
      source: 'house.work_checkpoints',
      source_id: checkpoint.id,
      conversation_id: checkpoint.conversation_id || null,
      occurred_at: checkpoint.updated_at || checkpoint.created_at,
      content: checkpoint.intent,
      metadata: {
        status: checkpoint.status,
        work_run_id: checkpoint.work_run_id || null,
        goal_id: checkpoint.goal_id,
        task_id: checkpoint.task_id,
        completed_steps: checkpoint.completed_steps,
        findings: checkpoint.findings,
        unresolved_questions: checkpoint.unresolved_questions,
        next_action: checkpoint.next_action,
      },
    }));
    sourceCounts.checkpoints++;
  }

  candidates.sort((a, b) => {
    const leftAt = timestampMs(a.occurred_at);
    const rightAt = timestampMs(b.occurred_at);
    const timeOrder = Number.isFinite(leftAt) && Number.isFinite(rightAt)
      ? leftAt - rightAt
      : String(a.occurred_at || '').localeCompare(String(b.occurred_at || ''));
    return (sortOrder === 'asc' ? timeOrder : -timeOrder) ||
      compareTimelineTies(a, b) * (sortOrder === 'asc' ? 1 : -1);
  });
  const cursorFiltered = Number.isFinite(afterAt)
    ? candidates.filter(item => {
      if (!item.occurred_at) return false;
      const eventAt = timestampMs(item.occurred_at);
      if (!Number.isFinite(eventAt)) return false;
      return eventAt > afterAt || (eventAt === afterAt && afterId &&
        compareTimelineItemToCursor(item, afterId, scopedCursorMessageSequence) > 0);
    })
    : candidates;
  const events = cursorFiltered.slice(offset, offset + limit).map(item => {
    const publicEvent = { ...item };
    // The ordering sequence is global to the House. Keep it private so the
    // resident cannot infer activity counts or gaps in other conversations.
    delete publicEvent.timeline_sequence;
    return publicEvent;
  });
  return {
    resident_id: residentId,
    events,
    total: cursorFiltered.length,
    limit,
    offset,
    source_counts: sourceCounts,
    truncated_sources: messagesTruncated || conversationsTruncated ||
      allActivities.length >= activityLimit || checkpoints.length >= checkpointLimit,
    retrieval_bounds: { conversations: conversationLimit, messages_per_conversation: messagesPerConversation, agency_activity: activityLimit, checkpoints: checkpointLimit },
  };
}

function experienceConversationVisibleToResident(storage, residentId, conversation) {
  if (!conversation) return false;
  const ownsConversation = conversation.resident_id === residentId;
  const isAcceptedParticipant = typeof storage.isConversationParticipant === 'function' &&
    storage.isConversationParticipant(conversation.id, 'resident', residentId) === true;
  if (!ownsConversation && !isAcceptedParticipant) return false;
  if (!hasDoctorConfidentiality(storage, residentId)) return true;
  if (conversation.kind === 'autonomy' || conversation.kind === 'social_direct' || conversation.room_id) return false;
  if (typeof storage.getConversationParticipants !== 'function') return false;
  let participants;
  try { participants = storage.getConversationParticipants(conversation.id); } catch { return false; }
  return Array.isArray(participants) && !participants.some(participant =>
    participant?.status === 'accepted' &&
    !(participant.participant_kind === 'resident' && participant.participant_id === residentId));
}

function messageExperience(residentId, message) {
  return event({
    id: 'message:' + message.id,
    resident_id: residentId,
    kind: 'conversation_message',
    source: 'house.conversation_messages',
    source_id: message.id,
    conversation_id: message.conversation_id,
    occurred_at: message.created_at,
    content: message.content,
    metadata: { role: message.role, message_metadata: message.metadata || null },
  });
}

/**
 * Retrieve one exact resident-owned experience and a small chronological
 * neighborhood around it. This is intentionally ID-based: it does not perform
 * a broad search, and it never turns an omitted-history pointer into an
 * automatic context dump.
 */
export function readResidentExperienceNeighborhood(storage, residentId, experienceId, options = {}) {
  if (!storage || typeof storage.getResident !== 'function') {
    throw new TypeError('House storage is required');
  }
  if (typeof residentId !== 'string' || !residentId.trim()) {
    throw new TypeError('residentId is required');
  }
  if (typeof experienceId !== 'string' || !/^(message|conversation|activity|checkpoint):[^:]+$/.test(experienceId)) {
    throw new TypeError('experienceId must be a namespaced House experience ID');
  }
  if (!storage.getResident(residentId)) return { found: false, experience_id: experienceId, events: [] };

  const radius = boundedInteger(options.radius, 2, 0, 5);
  const [kind, sourceId] = experienceId.split(/:(.+)/s).slice(0, 2);

  if (kind === 'message') {
    if (typeof storage.getConversationMessage !== 'function' ||
        typeof storage.getConversation !== 'function' ||
        typeof storage.listConversationMessages !== 'function' ||
        typeof storage.countConversationMessages !== 'function') {
      return { found: false, experience_id: experienceId, events: [] };
    }
    const target = storage.getConversationMessage(sourceId);
    if (!target || target.id !== sourceId) return { found: false, experience_id: experienceId, events: [] };
    const conversation = storage.getConversation(target.conversation_id);
    if (!experienceConversationVisibleToResident(storage, residentId, conversation)) {
      return { found: false, experience_id: experienceId, events: [] };
    }

    // Interactive tool retrieval must observe the same persisted-message
    // snapshot as the turn that requested it. Later queued messages may already
    // exist in storage, but they are not part of this turn's history.
    const requestedBoundaryId = typeof options.before_message_id === 'string'
      ? options.before_message_id : null;
    const requestedBoundary = requestedBoundaryId
      ? storage.getConversationMessage(requestedBoundaryId) : null;
    if (requestedBoundaryId &&
        (!requestedBoundary || requestedBoundary.conversation_id !== conversation.id)) {
      return { found: false, experience_id: experienceId, events: [] };
    }
    const boundaryMessage = requestedBoundary || null;
    if (boundaryMessage) {
      const targetPosition = storage.countConversationMessages(conversation.id, {
        before_message_id: target.id,
      });
      const boundaryPosition = storage.countConversationMessages(conversation.id, {
        before_message_id: boundaryMessage.id,
      });
      if (targetPosition >= boundaryPosition) {
        return { found: false, experience_id: experienceId, events: [] };
      }
    }

    const beforeCount = storage.countConversationMessages(conversation.id, {
      before_message_id: target.id,
    });
    const beforeOffset = Math.max(0, beforeCount - radius);
    const before = radius > 0 ? storage.listConversationMessages(conversation.id, {
      limit: radius,
      offset: beforeOffset,
      before_message_id: target.id,
      order_by_rowid: true,
    }) : [];
    const afterCursor = {
      after_message_id: target.id,
      order_by_rowid: true,
      ...(boundaryMessage ? { before_message_id: boundaryMessage.id } : {}),
    };
    const afterCount = boundaryMessage
      ? storage.countConversationMessages(conversation.id, afterCursor) : 0;
    // Without a current-turn snapshot boundary, do not include messages after
    // the target: they may have been queued after the prompt being answered.
    const after = radius > 0 && boundaryMessage ? storage.listConversationMessages(conversation.id, {
      limit: radius,
      ...afterCursor,
    }) : [];
    // The storage cursors use the conversation's row order, including
    // ties in SQLite's second-resolution timestamps. Keep this sequence as-is;
    // sorting by random message IDs would scramble same-second exchanges.
    const events = [...before, target, ...after]
      .map(message => messageExperience(residentId, message));
    return {
      found: true,
      experience_id: experienceId,
      kind: 'conversation_message',
      conversation_id: conversation.id,
      events,
      radius,
      has_more_before: beforeCount > before.length,
      has_more_after: afterCount > after.length,
      truncated: beforeCount > before.length || afterCount > after.length,
      note: 'Exact experience retrieved with a bounded neighborhood from the same resident-owned conversation, in chronological order.',
    };
  }

  if (kind === 'conversation') {
    if (typeof storage.getConversation !== 'function') {
      return { found: false, experience_id: experienceId, events: [] };
    }
    const conversation = storage.getConversation(sourceId);
    if (!experienceConversationVisibleToResident(storage, residentId, conversation) ||
        typeof conversation.summary !== 'string' || !conversation.summary) {
      return { found: false, experience_id: experienceId, events: [] };
    }
    return {
      found: true,
      experience_id: experienceId,
      kind: 'conversation',
      events: [event({
        id: experienceId, resident_id: residentId, kind: 'conversation',
        source: 'house.conversations', source_id: sourceId,
        conversation_id: sourceId, occurred_at: conversation.created_at,
        content: conversation.summary,
        metadata: { conversation_kind: conversation.kind || 'chat', room_id: conversation.room_id || null },
      })],
      radius: 0,
      has_more_before: false,
      has_more_after: false,
      truncated: false,
      note: 'Exact conversation summary retrieved. Message history is a separate set of experience events.',
    };
  }

  if (kind === 'activity') {
    const activity = typeof storage.getAgencyActivity === 'function'
      ? storage.getAgencyActivity(sourceId) : null;
    if (!activity || activity.resident_id !== residentId ||
        (hasDoctorConfidentiality(storage, residentId) && isDoctorPrivateActivity(activity))) {
      return { found: false, experience_id: experienceId, events: [] };
    }
    return {
      found: true,
      experience_id: experienceId,
      kind: 'agency_activity',
      events: [event({
        id: experienceId, resident_id: residentId, kind: 'agency_activity',
        source: 'house.agency_activity', source_id: sourceId,
        occurred_at: activity.created_at, content: activity.summary,
        metadata: {
          activity_type: activity.activity_type, status: activity.status,
          goal_id: activity.goal_id, task_id: activity.task_id,
          details: activity.details || {},
        },
      })],
      radius: 0,
      has_more_before: false,
      has_more_after: false,
      truncated: false,
      note: 'Exact resident-owned activity record retrieved. Surrounding activity is not included in this bounded mode.',
    };
  }

  const checkpoint = typeof storage.getWorkCheckpoint === 'function'
    ? storage.getWorkCheckpoint(sourceId) : null;
  if (!checkpoint || checkpoint.resident_id !== residentId) {
    return { found: false, experience_id: experienceId, events: [] };
  }
  return {
    found: true,
    experience_id: experienceId,
    kind: 'work_checkpoint',
    events: [event({
      id: experienceId, resident_id: residentId, kind: 'work_checkpoint',
      source: 'house.work_checkpoints', source_id: sourceId,
      conversation_id: checkpoint.conversation_id || null,
      occurred_at: checkpoint.updated_at || checkpoint.created_at,
      content: checkpoint.intent,
      metadata: {
        status: checkpoint.status, goal_id: checkpoint.goal_id,
        task_id: checkpoint.task_id, completed_steps: checkpoint.completed_steps,
        findings: checkpoint.findings, unresolved_questions: checkpoint.unresolved_questions,
        next_action: checkpoint.next_action,
      },
    })],
    radius: 0,
    has_more_before: false,
    has_more_after: false,
    truncated: false,
    note: 'Exact resident-owned work checkpoint retrieved. Related checkpoints are not included in this bounded mode.',
  };
}

