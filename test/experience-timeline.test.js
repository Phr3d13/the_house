import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseStorage } from '../src/storage/index.js';
import { HouseAPI } from '../src/api/v1.js';
import { ToolExecutor } from '../src/tool/executor.js';
import { createResidentPrincipal } from '../src/security/authorization.js';
import { buildResidentExperienceTimeline } from '../src/agency/experience-timeline.js';

test('resident experience timeline combines original records without crossing resident boundaries', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'house-experience-timeline-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => { await storage.close(); await rm(directory, { recursive: true, force: true }); });

  const resident = storage.createResident({
    id: '00000000-0000-4000-8000-000000000031',
    name: 'Timeline Resident',
    system_prompt: 'Test',
    state: {},
  });
  const other = storage.createResident({
    id: '00000000-0000-4000-8000-000000000032',
    name: 'Other Resident',
    system_prompt: 'Test',
    state: {},
  });

  const chat = storage.createConversation({
    id: '00000000-0000-4000-8000-000000000041',
    resident_id: resident.id,
    summary: 'A conversation about the workshop',
  });
  storage.createConversationMessage({
    id: '00000000-0000-4000-8000-000000000051',
    conversation_id: chat.id,
    role: 'user',
    content: 'We should organize the workshop.',
    metadata: { source: 'test' },
  });
  const autonomy = storage.createConversation({
    id: '00000000-0000-4000-8000-000000000042',
    resident_id: resident.id,
    summary: 'Autonomy planning cycle',
    kind: 'autonomy',
  });
  storage.createConversationMessage({
    id: '00000000-0000-4000-8000-000000000052',
    conversation_id: autonomy.id,
    role: 'assistant',
    content: 'I should inspect the task list.',
  });
  for (const [id, role, content] of [
    ['00000000-0000-4000-8000-000000000053', 'user', 'Internal Dreaming prompt must not enter experience history.'],
    ['00000000-0000-4000-8000-000000000054', 'assistant', 'Internal Dreaming result must not enter experience history.'],
  ]) {
    storage.createConversationMessage({
      id,
      conversation_id: autonomy.id,
      role,
      content,
      metadata: { source: 'house-dreaming', dreaming_lifecycle: true },
    });
  }

  const activity = storage.addAgencyActivity({
    resident_id: resident.id,
    activity_type: 'decision',
    status: 'completed',
    summary: 'Selected the next workshop task',
    details: { source: 'test' },
  });
  storage.addAgencyActivity({
    resident_id: resident.id,
    activity_type: 'note',
    status: 'completed',
    summary: 'Internal Dreaming bookkeeping must not enter experience history.',
    details: { source: 'house-dreaming', run_id: 'dreaming-test-run' },
  });
  const checkpoint = storage.createWorkCheckpoint({
    resident_id: resident.id,
    conversation_id: autonomy.id,
    intent: 'Organize the workshop tools',
    completed_steps: ['Reviewed existing tools'],
    findings: ['Tools need clearer grouping'],
    unresolved_questions: ['Which labels should be used?'],
    next_action: 'Propose categories',
    status: 'active',
  });

  storage.createConversation({
    id: '00000000-0000-4000-8000-000000000043',
    resident_id: other.id,
    summary: 'Other resident private conversation',
  });
  storage.addAgencyActivity({
    resident_id: other.id,
    activity_type: 'decision',
    summary: 'Other resident private activity',
  });

  const api = new HouseAPI(storage);
  const response = api.listExperiences(resident.id, { limit: 200 });
  assert.equal(response.success, true);
  const { events, total, source_counts } = response.data;
  assert.equal(total, 6);
  assert.equal(events.length, 6);
  assert.ok(events.every(item => item.resident_id === resident.id));
  assert.ok(events.every(item => typeof item.occurred_at !== 'string' || /(?:Z|[+-][0-9]{2}:[0-9]{2})$/.test(item.occurred_at)),
    'resident-facing experience events must carry an explicit UTC or offset marker');
  assert.ok(events.some(item => item.id === `message:00000000-0000-4000-8000-000000000051`));
  assert.ok(events.some(item => item.id === `message:00000000-0000-4000-8000-000000000052`));
  assert.ok(events.some(item => item.source_id === activity.id && item.kind === 'agency_activity'));
  assert.ok(events.some(item => item.source_id === checkpoint.id && item.kind === 'work_checkpoint'));
  assert.equal(source_counts.conversations, 2);
  assert.equal(source_counts.messages, 2);
  assert.equal(source_counts.agency_activity, 1);
  assert.equal(source_counts.checkpoints, 1);
  assert.ok(!events.some(item => item.content.includes('Other resident')));
  assert.ok(!events.some(item => item.content.includes('Internal Dreaming')));
  assert.ok(!events.some(item => item.content.includes('Internal Dreaming bookkeeping')));

  const boundedTimeline = buildResidentExperienceTimeline(storage, resident.id, {
    limit: 200,
    messages_per_conversation: 1,
    activity_limit: 1,
  });
  assert.ok(boundedTimeline.events.some(item =>
    item.id === 'message:00000000-0000-4000-8000-000000000052',
  ), 'internal Dreaming messages must be removed before per-conversation pagination');
  assert.ok(!boundedTimeline.events.some(item => item.content.includes('Internal Dreaming')));
  assert.ok(boundedTimeline.events.some(item =>
    item.source_id === activity.id && item.kind === 'agency_activity',
  ), 'Dreaming activities must be filtered before the bounded activity query as well');

  const page = api.listExperiences(resident.id, { limit: 2, offset: 1 });
  assert.equal(page.data.events.length, 2);
  assert.equal(page.data.total, 6);
  assert.equal(api.listExperiences('missing-resident').success, false);

  const executor = new ToolExecutor({ storage });
  const principal = createResidentPrincipal(resident.id);
  const history = await executor.executeResidentCapability(
    resident.id,
    'house_search_experiences',
    { query: 'autonomy', limit: 10 },
    principal,
  );
  assert.equal(history.success, true);
  assert.ok(history.data.matches.some(item =>
    item.kind === 'conversation' &&
    item.metadata.conversation_kind === 'autonomy',
  ));
  assert.equal(history.data.truncated, false);
  assert.ok(history.data.searched_events >= 6);

  const messageHistory = await executor.executeResidentCapability(
    resident.id,
    'house_search_experiences',
    { query: 'task list', limit: 10 },
    principal,
  );
  assert.ok(messageHistory.data.matches.some(item =>
    item.kind === 'conversation_message' &&
    item.conversation_id === autonomy.id &&
    item.content.includes('task list'),
  ));

  const otherResidentHistory = await executor.executeResidentCapability(
    resident.id,
    'house_search_experiences',
    { query: 'Other resident private conversation', limit: 10 },
    principal,
  );
  assert.equal(otherResidentHistory.data.matches.length, 0);
});



test('exact experience pickup returns a bounded chronological neighborhood without crossing residents', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'house-experience-pickup-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => { await storage.close(); await rm(directory, { recursive: true, force: true }); });

  const resident = storage.createResident({
    id: '00000000-0000-4000-8000-000000000301',
    name: 'Pickup Resident', system_prompt: 'Test', state: {},
  });
  const other = storage.createResident({
    id: '00000000-0000-4000-8000-000000000302',
    name: 'Other Pickup Resident', system_prompt: 'Test', state: {},
  });
  const conversation = storage.createConversation({
    id: '00000000-0000-4000-8000-000000000311',
    resident_id: resident.id,
    summary: 'Conversation used to validate exact pickup.',
  });
  const messages = [
    // Deliberately non-sequential IDs: retrieval must preserve insertion order
    // when several SQLite timestamps have only second-level precision.
    { id: '00000000-0000-4000-8000-000000000323', role: 'user', content: 'The earlier workshop question.' },
    { id: '00000000-0000-4000-8000-000000000321', role: 'assistant', content: 'The exact omitted answer to pick up.' },
    { id: '00000000-0000-4000-8000-000000000322', role: 'user', content: 'The next exchange after that answer.' },
    { id: '00000000-0000-4000-8000-000000000324', role: 'user', content: 'Current prompt in this snapshot.' },
    { id: '00000000-0000-4000-8000-000000000325', role: 'user', content: 'Later queued message must not be read.' },
  ];
  for (const message of messages) {
    storage.createConversationMessage({
      ...message, conversation_id: conversation.id,
    });
  }
  const foreignConversation = storage.createConversation({
    id: '00000000-0000-4000-8000-000000000312',
    resident_id: other.id,
    summary: 'Another resident private conversation.',
  });
  storage.createConversationMessage({
    id: '00000000-0000-4000-8000-000000000326',
    conversation_id: foreignConversation.id,
    role: 'assistant',
    content: 'This other resident content must remain private.',
  });

  const executor = new ToolExecutor({ storage });
  const principal = createResidentPrincipal(resident.id);
  const pickup = await executor.executeResidentCapability(
    resident.id,
    'house_search_experiences',
    { experience_id: 'message:' + messages[1].id, radius: 1 },
    principal,
    null,
    { conversation_id: conversation.id, source_message_id: messages[3].id },
  );
  assert.equal(pickup.success, true);
  assert.equal(pickup.data.found, true);
  assert.equal(pickup.data.experience_id, 'message:' + messages[1].id);
  assert.deepEqual(pickup.data.events.map(item => item.id), [
    'message:' + messages[0].id,
    'message:' + messages[1].id,
    'message:' + messages[2].id,
  ]);
  assert.deepEqual(pickup.data.events.map(item => item.content), [
    'The earlier workshop question.',
    'The exact omitted answer to pick up.',
    'The next exchange after that answer.',
  ]);
  assert.equal(pickup.data.truncated, false);
  assert.equal(pickup.data.events.some(item =>
    item.content.includes('Current prompt') || item.content.includes('Later queued message'),
  ), false, 'exact pickup must not cross the current turn snapshot boundary');

  const historicalOnlyPickup = await executor.executeResidentCapability(
    resident.id,
    'house_search_experiences',
    { experience_id: 'message:' + messages[1].id, radius: 1 },
    principal,
  );
  assert.equal(historicalOnlyPickup.success, true);
  assert.deepEqual(historicalOnlyPickup.data.events.map(item => item.id), [
    'message:' + messages[0].id,
    'message:' + messages[1].id,
  ], 'without a trusted current-turn boundary, pickup must not include later messages');

  const missingBoundaryPickup = await executor.executeResidentCapability(
    resident.id,
    'house_search_experiences',
    { experience_id: 'message:' + messages[1].id, radius: 1 },
    principal,
    null,
    { conversation_id: conversation.id, source_message_id: 'missing-current-message' },
  );
  assert.equal(missingBoundaryPickup.success, true);
  assert.equal(missingBoundaryPickup.data.found, false,
    'an unresolved snapshot boundary must fail closed');

  const queuedPickup = await executor.executeResidentCapability(
    resident.id,
    'house_search_experiences',
    { experience_id: 'message:' + messages[4].id, radius: 1 },
    principal,
    null,
    { conversation_id: conversation.id, source_message_id: messages[3].id },
  );
  assert.equal(queuedPickup.success, true);
  assert.equal(queuedPickup.data.found, false,
    'an experience after the current turn must not be retrievable in that turn');

  const foreignPickup = await executor.executeResidentCapability(
    resident.id,
    'house_search_experiences',
    { experience_id: 'message:00000000-0000-4000-8000-000000000326', radius: 1 },
    principal,
  );
  assert.equal(foreignPickup.success, true);
  assert.equal(foreignPickup.data.found, false);
  assert.deepEqual(foreignPickup.data.events, []);
});


test('resident memory retrieval ranks multiple keywords and exposes paginated provenance', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'house-memory-retrieval-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => { await storage.close(); await rm(directory, { recursive: true, force: true }); });

  const resident = storage.createResident({
    id: '00000000-0000-4000-8000-000000000061',
    name: 'Memory Resident',
    system_prompt: 'Test',
    state: {},
  });
  const other = storage.createResident({
    id: '00000000-0000-4000-8000-000000000062',
    name: 'Other Memory Resident',
    system_prompt: 'Test',
    state: {},
  });
  storage.createMemory({
    id: '00000000-0000-4000-8000-000000000071',
    resident_id: resident.id,
    type: 'working_note',
    content: 'The House architecture uses rooms to represent a resident psyche and its memories.',
    metadata: { source: 'house-dreaming', dreaming_type: 'insight', source_ids: ['message:source-1'] },
  });
  storage.createMemory({
    id: '00000000-0000-4000-8000-000000000072',
    resident_id: resident.id,
    type: 'fact',
    content: 'The workshop inventory needs labels.',
    metadata: { source: 'resident-directed' },
  });
  storage.createMemory({
    id: '00000000-0000-4000-8000-000000000073',
    resident_id: other.id,
    type: 'fact',
    content: 'The House architecture and resident memories are private.',
    metadata: {},
  });

  const executor = new ToolExecutor({ storage });
  const principal = createResidentPrincipal(resident.id);
  const search = await executor.executeResidentCapability(
    resident.id, 'house_search_memories', { query: 'architecture resident psyche', limit: 10 }, principal,
  );
  assert.equal(search.success, true);
  assert.equal(search.data.matches.length, 1);
  assert.equal(search.data.matches[0].id, '00000000-0000-4000-8000-000000000071');
  assert.equal(search.data.matches[0].metadata.dreaming_type, 'insight');
  assert.deepEqual(search.data.matches[0].metadata.source_ids, ['message:source-1']);
  assert.equal(search.data.matches[0].relevance.query_coverage, 1);
  assert.equal(search.data.truncated, false);

  const firstPage = await executor.executeResidentCapability(
    resident.id, 'house_list_memories', { limit: 1, offset: 0 }, principal,
  );
  assert.equal(firstPage.success, true);
  assert.equal(firstPage.data.memories.length, 1);
  assert.equal(firstPage.data.has_more, true);
  assert.equal(firstPage.data.next_offset, 1);
  assert.ok(firstPage.data.memories[0].metadata);

  const secondPage = await executor.executeResidentCapability(
    resident.id, 'house_list_memories', { limit: 1, offset: firstPage.data.next_offset }, principal,
  );
  assert.equal(secondPage.data.memories.length, 1);
  assert.notEqual(secondPage.data.memories[0].id, firstPage.data.memories[0].id);
  assert.ok(![firstPage, secondPage].some(page =>
    page.data.memories.some(memory => memory.resident_id === other.id),
  ));
});

test('experience timeline preserves same-second message order across pages in older conversations', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'house-experience-message-sequence-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => { await storage.close(); await rm(directory, { recursive: true, force: true }); });

  const resident = storage.createResident({
    id: '00000000-0000-4000-8000-000000000111',
    name: 'Sequence Resident', system_prompt: 'Test', state: {},
  });
  const conversation = storage.createConversation({
    id: '00000000-0000-4000-8000-000000000112',
    resident_id: resident.id,
    summary: 'An older conversation with recent messages',
  });
  // The conversation itself began before the page cursor. Its later messages
  // must still be eligible for subsequent experience pages.
  storage.db.prepare(
    'UPDATE conversations SET created_at = :created_at, updated_at = :created_at WHERE id = :id',
  ).run({ ':created_at': '2026-12-01 09:00:00', ':id': conversation.id });

  const insert = storage.db.prepare(
    'INSERT INTO conversation_messages (id, conversation_id, role, content, created_at) ' +
    'VALUES (:id, :conversation_id, :role, :content, :created_at)',
  );
  const sameSecondMessages = [
    { id: 'zulu-first', content: 'First message by insertion order' },
    { id: 'alpha-second', content: 'Second message by insertion order' },
    { id: 'middle-third', content: 'Third message by insertion order' },
  ];
  for (const message of sameSecondMessages) {
    insert.run({
      ':id': message.id,
      ':conversation_id': conversation.id,
      ':role': 'user',
      ':content': message.content,
      ':created_at': '2026-12-10 11:00:00',
    });
  }

  const activity = storage.addAgencyActivity({
    id: 'timeline-same-second-activity',
    resident_id: resident.id,
    activity_type: 'decision',
    status: 'completed',
    summary: 'A non-message experience at the same timestamp',
  });
  storage.db.prepare(
    'UPDATE house_agency_activity SET created_at = :created_at WHERE id = :id',
  ).run({ ':created_at': '2026-12-10 11:00:00', ':id': activity.id });

  const { buildResidentExperienceTimeline } = await import('../src/agency/experience-timeline.js');
  const first = buildResidentExperienceTimeline(storage, resident.id, {
    limit: 2,
    sort: 'asc',
    after_occurred_at: '2026-12-10T10:59:59.000Z',
    conversation_limit: 20,
    messages_per_conversation: 2,
  });
  const firstMessages = first.events.filter(item => item.kind === 'conversation_message');
  assert.deepEqual(firstMessages.map(item => item.source_id), [
    'zulu-first',
    'alpha-second',
  ], 'same-second messages must follow House sequence, not lexical message IDs');
  assert.ok(firstMessages[0].message_sequence < firstMessages[1].message_sequence);
  assert.equal(first.truncated_sources, true);

  const last = firstMessages.at(-1);
  const second = buildResidentExperienceTimeline(storage, resident.id, {
    limit: 20,
    sort: 'asc',
    after_occurred_at: last.occurred_at,
    after_event_id: last.id,
    conversation_limit: 20,
    messages_per_conversation: 20,
  });
  assert.deepEqual(second.events.map(item => item.id), [
    'message:middle-third',
    'activity:timeline-same-second-activity',
  ], 'the next message and same-second non-message events must follow the message cursor');
  assert.equal(second.events[0].message_sequence,
    storage.getConversationMessageSequence('middle-third'));
  assert.ok(!second.events.some(item => item.source_id === 'zulu-first' || item.source_id === 'alpha-second'));
});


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


test('Doctor experience retrieval omits confidential reports and internal/shared conversations', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'house-doctor-experience-privacy-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => { await storage.close(); await rm(directory, { recursive: true, force: true }); });

  const doctor = storage.createResident({
    id: '00000000-0000-4000-8000-000000000901',
    name: 'Confidential Doctor', system_prompt: 'Test', state: {},
  });
  const patient = storage.createResident({
    id: '00000000-0000-4000-8000-000000000902',
    name: 'Other Resident', system_prompt: 'Test', state: {},
  });
  storage.setResidentCapabilityEnabled(doctor.id, 'house_doctor', true);

  const privateChat = storage.createConversation({
    id: '00000000-0000-4000-8000-000000000903',
    resident_id: doctor.id, summary: 'Ordinary private conversation',
  });
  storage.createConversationMessage({
    id: '00000000-0000-4000-8000-000000000904',
    conversation_id: privateChat.id, role: 'assistant',
    content: 'Ordinary private conversation content.',
  });
  const autonomy = storage.createConversation({
    id: '00000000-0000-4000-8000-000000000905',
    resident_id: doctor.id, summary: 'Confidential Doctor review work',
    kind: 'autonomy',
  });
  storage.createConversationMessage({
    id: '00000000-0000-4000-8000-000000000906',
    conversation_id: autonomy.id, role: 'user',
    content: 'PRIVATE_PATIENT_AUTONOMY_PAGE',
  });
  const shared = storage.createConversation({
    id: '00000000-0000-4000-8000-000000000907',
    resident_id: doctor.id, summary: 'Shared Doctor conversation',
    participant_resident_ids: [patient.id],
  });
  storage.createConversationMessage({
    id: '00000000-0000-4000-8000-000000000908',
    conversation_id: shared.id, role: 'user',
    content: 'PRIVATE_PATIENT_SHARED_CONTENT',
  });
  storage.addAgencyActivity({
    id: '00000000-0000-4000-8000-000000000909',
    resident_id: doctor.id, activity_type: 'note',
    summary: 'PRIVATE_PATIENT_DOCTOR_REPORT',
    details: { doctor_record_type: 'report', report_id: 'report-private', diagnosis: 'PRIVATE_PATIENT_DIAGNOSIS' },
  });
  storage.addAgencyActivity({
    id: '00000000-0000-4000-8000-000000000910',
    resident_id: doctor.id, activity_type: 'note',
    summary: 'PRIVATE_PATIENT_INSPECTION_RECEIPT',
    details: { doctor_record_type: 'inspection', snapshot_hash: 'private-hash' },
  });
  storage.addAgencyActivity({
    resident_id: doctor.id, activity_type: 'decision',
    summary: 'Non-confidential Doctor activity',
  });

  const api = new HouseAPI(storage);
  const response = api.listExperiences(doctor.id, { limit: 100 });
  assert.equal(response.success, true);
  const serialized = JSON.stringify(response.data.events);
  assert.doesNotMatch(serialized, /PRIVATE_PATIENT_AUTONOMY_PAGE|PRIVATE_PATIENT_SHARED_CONTENT|PRIVATE_PATIENT_DOCTOR_REPORT|PRIVATE_PATIENT_DIAGNOSIS|PRIVATE_PATIENT_INSPECTION_RECEIPT/);
  assert.match(serialized, /Ordinary private conversation content/);
  assert.match(serialized, /Non-confidential Doctor activity/);

  const executor = new ToolExecutor({ storage });
  const search = await executor.executeResidentCapability(
    doctor.id, 'house_search_experiences', { query: 'PRIVATE_PATIENT', limit: 20 },
    createResidentPrincipal(doctor.id),
  );
  assert.equal(search.success, true);
  assert.equal(search.data.matches.length, 0);

  const privatePickup = await executor.executeResidentCapability(
    doctor.id,
    'house_search_experiences',
    { experience_id: 'message:00000000-0000-4000-8000-000000000906', radius: 1 },
    createResidentPrincipal(doctor.id),
  );
  assert.equal(privatePickup.success, true);
  assert.equal(privatePickup.data.found, false);
  assert.deepEqual(privatePickup.data.events, []);
});



test('Dreaming experience view excludes internal autonomy cycles and housekeeping projections', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'house-reflectable-experiences-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => { await storage.close(); await rm(directory, { recursive: true, force: true }); });

  const resident = storage.createResident({
    id: '00000000-0000-4000-8000-000000000881',
    name: 'Reflectable Resident', system_prompt: 'Test', state: {},
  });
  const chat = storage.createConversation({
    resident_id: resident.id, summary: 'A real conversation about a useful discovery.',
  });
  storage.createConversationMessage({
    conversation_id: chat.id, role: 'user',
    content: 'I found a new source that changes our understanding.',
  });
  const autonomy = storage.createConversation({
    resident_id: resident.id, summary: 'Internal autonomy cycle transcript', kind: 'autonomy',
  });
  storage.createConversationMessage({
    conversation_id: autonomy.id, role: 'user', content: 'House-generated autonomy prompt.',
  });
  storage.createConversationMessage({
    conversation_id: autonomy.id, role: 'assistant', content: 'Generated cycle response.',
  });
  const cycleActivity = storage.addAgencyActivity({
    resident_id: resident.id, activity_type: 'decision', status: 'completed',
    summary: 'Resident autonomy cycle completed',
    details: { source: 'autonomy', wake_reason: 'work:intention' },
  });
  const ownerActivity = storage.addAgencyActivity({
    resident_id: resident.id, activity_type: 'decision', status: 'completed',
    summary: 'Owner selected a new direction',
    details: { actor: 'house-owner' },
  });
  const genuineFailure = storage.addAgencyActivity({
    resident_id: resident.id, activity_type: 'decision', status: 'failed',
    summary: 'Research could not verify the independent date',
    details: {
      source: 'house-resident-work-cycle',
      wake_reason: 'work:intention',
      status: 'failed',
      error: 'The available archive did not contain the required record.',
    },
  });
  const repeatedAdmissionFailure = storage.addAgencyActivity({
    resident_id: resident.id, activity_type: 'decision', status: 'failed',
    summary: 'Resident autonomy cycle did not complete',
    details: {
      source: 'house-resident-work-cycle',
      wake_reason: 'work:desire',
      status: 'failed',
      error: 'This resident has an interrupted provider or capability operation whose outcome is uncertain and requires reconciliation.',
    },
  });
  const housekeeping = storage.createWorkCheckpoint({
    resident_id: resident.id, intent: 'House work-stack completion projection',
    origin: 'house_work_stack', created_by: 'house', status: 'completed',
    completed_steps: ['House recorded work item work-1 as completed.'],
    findings: [], unresolved_questions: [],
  });
  const substantive = storage.createWorkCheckpoint({
    resident_id: resident.id, intent: 'Compare the new source against prior evidence',
    origin: 'house_work_stack', created_by: 'house', status: 'active',
    completed_steps: ['Compared the source against the earlier account.'],
    findings: ['The source establishes a previously unknown date.'],
    unresolved_questions: ['Can the date be independently corroborated?'],
    next_action: 'Find an independent record.',
  });

  const archive = buildResidentExperienceTimeline(storage, resident.id, { limit: 200 });
  const reflectable = buildResidentExperienceTimeline(storage, resident.id, {
    limit: 200, sort: 'asc', reflectable_only: true,
  });

  assert.ok(archive.events.some(item => item.content.includes('House-generated autonomy prompt.')),
    'the ordinary experience archive remains complete and searchable');
  assert.ok(archive.events.some(item => item.source_id === cycleActivity.id));
  assert.ok(archive.events.some(item => item.source_id === repeatedAdmissionFailure.id),
    'the ordinary archive retains scheduler admission diagnostics');
  assert.ok(reflectable.events.some(item => item.source_id === genuineFailure.id),
    'substantive failed decisions remain available to Dreaming');
  assert.ok(!reflectable.events.some(item => item.source_id === repeatedAdmissionFailure.id),
    'repeated generic scheduler admission failures are not resident experiences');
  assert.ok(reflectable.events.some(item => item.kind === 'conversation_message' &&
    item.content.includes('I found a new source')));
  assert.ok(reflectable.events.some(item => item.source_id === ownerActivity.id),
    'owner decisions remain available to Dreaming');
  assert.ok(reflectable.events.some(item => item.source_id === substantive.id),
    'checkpoints with actual progress and findings remain reflectable');
  assert.ok(!reflectable.events.some(item => item.content.includes('Internal autonomy cycle transcript')));
  assert.ok(!reflectable.events.some(item => item.content.includes('House-generated autonomy prompt.')));
  assert.ok(!reflectable.events.some(item => item.source_id === cycleActivity.id),
    'per-slice autonomy bookkeeping does not count as a new experience');
  assert.ok(!reflectable.events.some(item => item.source_id === housekeeping.id),
    'a checkpoint containing only the House completion marker is not a learning event');

  const boundedReflectable = buildResidentExperienceTimeline(storage, resident.id, {
    limit: 200,
    activity_limit: 1,
    reflectable_only: true,
  });
  assert.ok(boundedReflectable.events.some(item => item.source_id === genuineFailure.id),
    'noise is excluded before the activity limit so a real failure behind it remains reflectable');
  assert.ok(!boundedReflectable.events.some(item => item.source_id === repeatedAdmissionFailure.id));
});


test('Dreaming ignores generic tool invocation/result bookkeeping while preserving it in history', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'house-reflectable-tools-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => { await storage.close(); await rm(directory, { recursive: true, force: true }); });

  const resident = storage.createResident({
    id: '00000000-0000-4000-8000-000000000882',
    name: 'Tool History Resident', system_prompt: 'Test', state: {},
  });
  const invocation = storage.addAgencyActivity({
    resident_id: resident.id,
    activity_type: 'tool_invocation',
    status: 'started',
    summary: 'Resident invoked house_workspace_read',
    details: { tool_id: 'house_workspace_read' },
  });
  const result = storage.addAgencyActivity({
    resident_id: resident.id,
    activity_type: 'tool_result',
    status: 'succeeded',
    summary: 'Tool house_workspace_read completed',
    details: { tool_id: 'house_workspace_read', duration_ms: 12 },
  });
  const archive = buildResidentExperienceTimeline(storage, resident.id, { limit: 50 });
  const reflectable = buildResidentExperienceTimeline(storage, resident.id, {
    limit: 50, reflectable_only: true,
  });

  assert.ok(archive.events.some(item => item.source_id === invocation.id));
  assert.ok(archive.events.some(item => item.source_id === result.id));
  assert.ok(!reflectable.events.some(item =>
    item.source_id === invocation.id || item.source_id === result.id,
  ), 'generic tool activity summaries are operational telemetry, not independent experiences');
});
