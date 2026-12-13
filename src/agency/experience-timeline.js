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

function event({ id, resident_id, kind, source, source_id, occurred_at, content, metadata = {}, conversation_id = null }) {
  return {
    id,
    resident_id,
    kind,
    source,
    source_id,
    conversation_id,
    occurred_at: occurred_at || null,
    content: typeof content === 'string' ? content : JSON.stringify(content ?? {}),
    metadata,
  };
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
  const conversations = storage.listConversations(residentId, {
    includeAutonomy: true,
    limit: conversationLimit,
    offset: 0,
  });
  const candidates = [];
  const sourceCounts = { conversations: 0, messages: 0, agency_activity: 0, checkpoints: 0 };
  let messagesTruncated = false;

  for (const conversation of conversations) {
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
    const messageCount = storage.countConversationMessages(conversation.id);
    const messageOffset = Math.max(messageCount - messagesPerConversation, 0);
    if (messageCount > messagesPerConversation) messagesTruncated = true;
    const messages = storage.listConversationMessages(conversation.id, { limit: messagesPerConversation, offset: messageOffset });
    for (const message of messages) {
      candidates.push(event({
        id: `message:${message.id}`,
        resident_id: residentId,
        kind: 'conversation_message',
        source: 'house.conversation_messages',
        source_id: message.id,
        conversation_id: conversation.id,
        occurred_at: message.created_at,
        content: message.content,
        metadata: { role: message.role, message_metadata: message.metadata || null },
      }));
      sourceCounts.messages++;
    }
  }

  for (const activity of storage.listAgencyActivity(residentId, { limit: activityLimit, offset: 0 })) {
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

  for (const checkpoint of storage.listWorkCheckpoints(residentId, { limit: checkpointLimit, offset: 0 })) {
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

  candidates.sort((a, b) => String(b.occurred_at || '').localeCompare(String(a.occurred_at || '')));
  return {
    resident_id: residentId,
    events: candidates.slice(offset, offset + limit),
    total: candidates.length,
    limit,
    offset,
    source_counts: sourceCounts,
    truncated_sources: messagesTruncated || conversations.length >= conversationLimit ||
      sourceCounts.agency_activity >= activityLimit || sourceCounts.checkpoints >= checkpointLimit,
    retrieval_bounds: { conversations: conversationLimit, messages_per_conversation: messagesPerConversation, agency_activity: activityLimit, checkpoints: checkpointLimit },
  };
}
