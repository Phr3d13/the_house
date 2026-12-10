/**
 * House-owned, permission-scoped context assembly for resident turns.
 *
 * This first version deliberately exposes only the current resident's own
 * identity, conversation, memories, goals, and tasks. Shared-room/project data
 * and other residents' information are excluded until their visibility rules
 * are explicitly defined.
 */
import { buildResidentExperienceTimeline } from '../agency/experience-timeline.js';

const DEFAULT_LIMITS = Object.freeze({
  history_messages: 24,
  history_message_chars: 6000,
  history_total_chars: 18000,
  memories: 12,
  memory_chars: 3000,
  goals: 8,
  goal_field_chars: 2000,
  tasks: 12,
  task_field_chars: 1500,
  recent_experiences: 8,
  experience_chars: 1800,
});

function boundedText(value, maxChars) {
  if (typeof value !== 'string') return '';
  return value.length > maxChars ? value.slice(0, maxChars) : value;
}

function positiveLimit(value, fallback, maximum) {
  return Number.isSafeInteger(value) && value > 0 ? Math.min(value, maximum) : fallback;
}

function freezeRows(rows) {
  return Object.freeze(rows.map(row => Object.freeze(row)));
}

/**
 * Build a bounded context package for a single resident-owned conversation.
 * The caller must pass the current persisted user-message ID so it is not
 * duplicated: the runtime receives that message separately as turn input.
 */
export function buildHouseResidentContext({
  storage,
  residentId,
  conversationId,
  currentMessageId,
  limits = {},
} = {}) {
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

  const resident = storage.getResident(residentId);
  if (!resident) throw new Error('Cannot assemble context for a missing House resident');
  const conversation = storage.getConversation(conversationId);
  if (!conversation || conversation.resident_id !== residentId) {
    throw new Error('Cannot assemble context from a conversation not owned by this resident');
  }

  const historyLimit = positiveLimit(limits.history_messages, DEFAULT_LIMITS.history_messages, 100);
  const historyMessageChars = positiveLimit(limits.history_message_chars, DEFAULT_LIMITS.history_message_chars, 20000);
  const historyTotalChars = positiveLimit(limits.history_total_chars, DEFAULT_LIMITS.history_total_chars, 50000);
  const memoryLimit = positiveLimit(limits.memories, DEFAULT_LIMITS.memories, 50);
  const memoryChars = positiveLimit(limits.memory_chars, DEFAULT_LIMITS.memory_chars, 10000);
  const goalLimit = positiveLimit(limits.goals, DEFAULT_LIMITS.goals, 30);
  const goalFieldChars = positiveLimit(limits.goal_field_chars, DEFAULT_LIMITS.goal_field_chars, 5000);
  const taskLimit = positiveLimit(limits.tasks, DEFAULT_LIMITS.tasks, 50);
  const taskFieldChars = positiveLimit(limits.task_field_chars, DEFAULT_LIMITS.task_field_chars, 5000);

  const totalMessages = typeof storage.countConversationMessages === 'function'
    ? storage.countConversationMessages(conversationId)
    : null;
  const offset = Number.isSafeInteger(totalMessages)
    ? Math.max(0, totalMessages - (historyLimit + 1))
    : 0;
  const rawHistory = storage.listConversationMessages(conversationId, {
    limit: historyLimit + 1,
    offset,
  });
  let remainingHistoryChars = historyTotalChars;
  const history = [];
  for (const message of rawHistory || []) {
    if (!message || message.id === currentMessageId ||
        !['user', 'assistant'].includes(message.role) ||
        typeof message.content !== 'string') continue;
    if (remainingHistoryChars <= 0) break;
    const content = boundedText(message.content, Math.min(historyMessageChars, remainingHistoryChars));
    if (!content) continue;
    history.push({
      role: message.role,
      content,
      ...(typeof message.created_at === 'string' ? { created_at: message.created_at } : {}),
    });
    remainingHistoryChars -= content.length;
  }

  const allowedMemoryTypes = new Set(['fact', 'preference', 'working_note']);
  const memories = typeof storage.listMemories === 'function'
    ? storage.listMemories(residentId, { limit: memoryLimit * 3 })
      .filter(memory => memory && memory.resident_id === residentId && allowedMemoryTypes.has(memory.type))
      .slice(0, memoryLimit)
      .map(memory => ({
        type: memory.type,
        content: boundedText(memory.content, memoryChars),
        ...(typeof memory.created_at === 'string' ? { created_at: memory.created_at } : {}),
      }))
      .filter(memory => memory.content)
    : [];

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
        ...(task.due_at ? { due_at: task.due_at } : {}),
        ...(task.next_action ? { next_action: boundedText(task.next_action, taskFieldChars) } : {}),
      }))
    : [];

  // Episodic recall supplements derived memories with a small, recent slice
  // of the resident's original House experiences. Exclude the active
  // conversation because its history is already supplied above.
  const experienceLimit = positiveLimit(
    limits.recent_experiences, DEFAULT_LIMITS.recent_experiences, 20
  );
  const experienceChars = positiveLimit(
    limits.experience_chars, DEFAULT_LIMITS.experience_chars, 6000
  );
  const hasTimelineStorage = [
    'listConversations', 'countConversationMessages', 'listConversationMessages',
    'listAgencyActivity', 'listWorkCheckpoints',
  ].every(method => typeof storage[method] === 'function');
  const timeline = hasTimelineStorage
    ? buildResidentExperienceTimeline(storage, residentId, { limit: 200, offset: 0 })
    : null;
  const recentExperiences = (timeline?.events || [])
    .filter(item => item.conversation_id !== conversationId)
    .filter(item => item.kind !== 'conversation_message' ||
      ['user', 'assistant'].includes(item.metadata?.role))
    .slice(0, experienceLimit)
    .map(item => ({
      kind: item.kind,
      source_id: item.source_id,
      ...(item.occurred_at ? { occurred_at: item.occurred_at } : {}),
      content: boundedText(item.content, experienceChars),
    }))
    .filter(item => item.content);

  return Object.freeze({
    version: 1,
    resident: Object.freeze({
      id: resident.id,
      name: boundedText(resident.name, 200),
      system_prompt: boundedText(resident.system_prompt, 12000),
    }),
    conversation: Object.freeze({
      id: conversation.id,
      ...(conversation.summary ? { summary: boundedText(conversation.summary, 4000) } : {}),
    }),
    conversation_history: freezeRows(history),
    memories: freezeRows(memories),
    goals: freezeRows(goals),
    tasks: freezeRows(tasks),
    recent_experiences: freezeRows(recentExperiences),
    included: Object.freeze({
      history_messages: history.length,
      memories: memories.length,
      goals: goals.length,
      tasks: tasks.length,
      recent_experiences: recentExperiences.length,
    }),
  });
}
