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
  const sortOrder = options.sort === 'asc' ? 'asc' : 'desc';
  const afterAt = typeof options.after_occurred_at === 'string' && options.after_occurred_at.trim()
    ? Date.parse(options.after_occurred_at) : NaN;
  const afterId = typeof options.after_event_id === 'string' ? options.after_event_id : '';
  const cursorOptions = Number.isFinite(afterAt)
    ? { after_occurred_at: options.after_occurred_at, after_event_id: afterId }
    : {};
  const conversations = storage.listConversations(residentId, {
    includeAutonomy: true,
    limit: conversationLimit,
    offset: 0,
    ...cursorOptions,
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
    const messageCount = storage.countConversationMessages(conversation.id, cursorOptions);
    const messageOffset = Number.isFinite(afterAt)
      ? 0 : Math.max(messageCount - messagesPerConversation, 0);
    if (messageCount > messagesPerConversation) messagesTruncated = true;
    const messages = storage.listConversationMessages(conversation.id, {
      limit: messagesPerConversation,
      offset: messageOffset,
      ...cursorOptions,
    });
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

  const activities = storage.listAgencyActivity(residentId, {
    limit: activityLimit, offset: 0, ...cursorOptions,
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
    const timeOrder = String(a.occurred_at || '').localeCompare(String(b.occurred_at || ''));
    return (sortOrder === 'asc' ? timeOrder : -timeOrder) || a.id.localeCompare(b.id) * (sortOrder === 'asc' ? 1 : -1);
  });
  const cursorFiltered = Number.isFinite(afterAt)
    ? candidates.filter(item => {
      if (!item.occurred_at) return false;
      const eventAt = Date.parse(item.occurred_at);
      if (!Number.isFinite(eventAt)) return false;
      return eventAt > afterAt || (eventAt === afterAt && afterId && item.id.localeCompare(afterId) > 0);
    })
    : candidates;
  return {
    resident_id: residentId,
    events: cursorFiltered.slice(offset, offset + limit),
    total: cursorFiltered.length,
    limit,
    offset,
    source_counts: sourceCounts,
    truncated_sources: messagesTruncated || conversations.length >= conversationLimit ||
      activities.length >= activityLimit || checkpoints.length >= checkpointLimit,
    retrieval_bounds: { conversations: conversationLimit, messages_per_conversation: messagesPerConversation, agency_activity: activityLimit, checkpoints: checkpointLimit },
  };
}


test('cursor paging reads the earliest unseen messages instead of the newest bounded tail', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'house-experience-cursor-backlog-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => { await storage.close(); await rm(directory, { recursive: true, force: true }); });

  const resident = storage.createResident({
    id: '00000000-0000-4000-8000-000000000101',
    name: 'Backlog Resident', system_prompt: 'Test', state: {},
  });
  const conversation = storage.createConversation({
    id: '00000000-0000-4000-8000-000000000102',
    resident_id: resident.id,
    summary: 'A conversation with a large new-message backlog',
  });
  const insert = storage.db.prepare(
    'INSERT INTO conversation_messages (id, conversation_id, role, content, created_at) ' +
    'VALUES (:id, :conversation_id, :role, :content, :created_at)'
  );
  for (let index = 0; index < 150; index++) {
    insert.run({
      ':id': 'old-' + String(index).padStart(3, '0'),
      ':conversation_id': conversation.id,
      ':role': 'user',
      ':content': 'Old historical message ' + index,
      ':created_at': '2026-12-10 10:00:00',
    });
  }
  for (let index = 0; index < 120; index++) {
    insert.run({
      ':id': 'new-' + String(index).padStart(3, '0'),
      ':conversation_id': conversation.id,
      ':role': 'user',
      ':content': 'New unseen message ' + index,
      ':created_at': '2026-12-10 11:00:00',
    });
  }

  const { buildResidentExperienceTimeline } = await import('../src/agency/experience-timeline.js');
  const first = buildResidentExperienceTimeline(storage, resident.id, {
    limit: 100,
    sort: 'asc',
    after_occurred_at: '2026-12-10 10:59:59',
    after_event_id: 'message:old-149',
    messages_per_conversation: 100,
  });
  const firstMessages = first.events.filter(event => event.kind === 'conversation_message');
  assert.equal(firstMessages.length, 100);
  assert.equal(firstMessages[0].source_id, 'new-000');
  assert.equal(firstMessages.at(-1).source_id, 'new-099');
  assert.equal(first.truncated_sources, true);

  const last = firstMessages.at(-1);
  const second = buildResidentExperienceTimeline(storage, resident.id, {
    limit: 100,
    sort: 'asc',
    after_occurred_at: last.occurred_at,
    after_event_id: last.id,
    messages_per_conversation: 100,
  });
  const secondMessages = second.events.filter(event => event.kind === 'conversation_message');
  assert.equal(secondMessages.length, 20);
  assert.equal(secondMessages[0].source_id, 'new-100');
  assert.equal(secondMessages.at(-1).source_id, 'new-119');
});
