import test from 'node:test';
import assert from 'node:assert/strict';
import sqlite from 'node:sqlite';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { exportResidentsFromHouseDatabaseFile, ResidentExportError } from '../../src/continuity/resident-exporter.js';
import { RESIDENT_STATE_EXPORT_COLLECTIONS } from '../../src/continuity/resident-state-contract.js';

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'house-resident-export-test-'));
  const path = join(directory, 'house.sqlite');
  const db = new sqlite.Database(path);
  t.after(() => { try { db.close(); } catch {} return rm(directory, { recursive: true, force: true }); });
  db.exec('CREATE TABLE schema_version (version TEXT PRIMARY KEY, applied_at TEXT)');
  db.prepare('INSERT INTO schema_version VALUES (?, ?)').run('1.47.0', '2026-12-20');
  db.exec('CREATE TABLE house_social_instance (id TEXT PRIMARY KEY, instance_uuid TEXT)');
  db.prepare('INSERT INTO house_social_instance VALUES (?, ?)').run('primary', 'source-house');
  const all = [...new Set(Object.values(RESIDENT_STATE_EXPORT_COLLECTIONS).flat())];
  const columns = {
    memories: ['id','resident_id','type','content','metadata','created_at','status','revision','updated_at'],
    residents: ['id','name','system_prompt','state','created_at'],
    conversations: ['id','resident_id','summary','created_at','kind','updated_at'],
    conversation_messages: ['id','conversation_id','role','content','metadata','created_at'],
    conversation_message_attachments: ['id','message_id','mime_type','byte_size','data','created_at'],
    conversation_turns: ['id','resident_id','conversation_id','user_message_id','status','error','assistant_message_id','created_at','started_at','finished_at','updated_at'],
    house_projects: ['id','owner_resident_id','title','description','status','shared_context','created_at','updated_at'],
    house_project_members: ['project_id','resident_id','role','joined_at'],
    house_work_runs: ['id','resident_id','conversation_id','title','objective','status','max_duration_ms','slice_timeout_ms','started_at','deadline_at','completed_slices','next_action','last_checkpoint_id','source_turn_id','last_turn_id','error','created_at','updated_at','finished_at','archived_at'],
    house_work_checkpoints: ['id','resident_id','goal_id','task_id','conversation_id','intent','completed_steps','findings','unresolved_questions','next_action','status','created_at','updated_at','work_item_id','checkpoint_version','source_event_ids','work_run_id','origin','created_by','source_turn_id'],
    house_work_run_interjections: ['id','run_id','resident_id','content','status','delivered_turn_id','created_at','delivered_at'],
    house_relationships: ['id','resident_a_id','resident_b_id','relationship_type','status','context','created_at','updated_at'],
    house_shared_conversations: ['id','title','created_by_resident_id','status','created_at','updated_at'],
    house_shared_conversation_members: ['conversation_id','resident_id','role','joined_at'],
    house_shared_messages: ['id','conversation_id','sender_resident_id','content','metadata','created_at'],
  };
  for (const table of all) {
    const cols = columns[table] || (table === 'memory_tag_assignments'
      ? ['resident_id','memory_id','tag_id','assigned_at']
      : ['id','resident_id','created_at']);
    const definitions = cols.map(name => '"' + name + '" ' + (name === 'data' ? 'BLOB' : name === 'byte_size' ? 'INTEGER' : 'TEXT'));
    db.exec('CREATE TABLE "' + table + '" (' + definitions.join(', ') + ')');
  }
  db.prepare('INSERT INTO residents VALUES (?, ?, ?, ?, ?)').run(
    'resident-a', 'Jarvis', 'Be helpful', JSON.stringify({ personality: 'curious', api_key: 'must-not-export', runtime_id: 'private' }), '2026-01-01',
  );
  db.prepare('INSERT INTO residents VALUES (?, ?, ?, ?, ?)').run('resident-b', 'Other', 'Other prompt', '{}', '2026-01-01');
  return { db, path };
}

test('exports selected resident state, filters authority, and extracts content-addressed attachment assets', async t => {
  const f = await fixture(t);
  f.db.prepare('INSERT INTO memories VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    'memory-a','resident-a','fact','Likes astronomy',JSON.stringify({source:'chat',api_key:'secret'}),'2026-01-02','active','1','2026-01-03',
  );
  f.db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?, ?)').run('conversation-a','resident-a','History','2026-01-01','chat','2026-01-02');
  f.db.prepare('INSERT INTO conversation_messages VALUES (?, ?, ?, ?, ?, ?)').run('message-a','conversation-a','user','Hello','{}','2026-01-01');
  f.db.prepare('INSERT INTO conversation_messages VALUES (?, ?, ?, ?, ?, ?)').run('message-system','conversation-a','system','private runtime prompt','{}','2026-01-01');
  const bytes = Buffer.from('attachment payload');
  f.db.prepare('INSERT INTO conversation_message_attachments VALUES (?, ?, ?, ?, ?, ?)').run('attachment-a','message-a','text/plain',bytes.length,bytes,'2026-01-01');
  f.db.prepare('INSERT INTO house_relationships VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('rel-a','resident-a','resident-b','friend','active','context','2026-01-01','2026-01-02');
  const before = await readFile(f.path);

  const exported = await exportResidentsFromHouseDatabaseFile(f.path, ['resident-a']);
  const after = await readFile(f.path);
  assert.deepEqual(after, before, 'source database must remain byte-for-byte unchanged');
  assert.equal(exported.manifest.format, 'the-house/resident-state');
  assert.equal(exported.manifest.format_version, 1);
  assert.deepEqual(exported.manifest.residents.map(item => item.id), ['resident-a']);
  assert.equal(exported.manifest.collections.identity.residents[0].state.includes('api_key'), false);
  assert.equal(exported.manifest.collections.identity.residents[0].state.includes('runtime_id'), false);
  assert.equal(exported.manifest.collections.memories.memories[0].metadata.includes('api_key'), false);
  assert.equal(exported.manifest.collections.conversations.conversation_messages.length, 1);
  assert.equal(exported.manifest.collections.conversations.conversation_messages[0].role, 'user');
  assert.equal(exported.manifest.collections.relationships.house_relationships.length, 0,
    'relationships to unselected residents must not be exported');
  const attachment = exported.manifest.collections.conversations.conversation_message_attachments[0];
  const digest = createHash('sha256').update(bytes).digest('hex');
  assert.equal(attachment.sha256, digest);
  assert.deepEqual(exported.assets[digest], bytes);
  assert.equal(exported.manifest.assets.length, 1);
});

test('exports relationships only when both residents are selected', async t => {
  const f = await fixture(t);
  f.db.prepare('INSERT INTO house_relationships VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    'rel-a','resident-a','resident-b','friend','active','context','2026-01-01','2026-01-02',
  );
  const exported = await exportResidentsFromHouseDatabaseFile(f.path, ['resident-a','resident-b']);
  assert.equal(exported.manifest.collections.relationships.house_relationships.length, 1);
});


test('preserves JSON arrays while sanitizing checkpoint and evidence fields', async t => {
  const f = await fixture(t);
  f.db.prepare('INSERT INTO house_work_checkpoints VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(
    'checkpoint-json','resident-a',null,null,null,'Research','["step one","step two"]','{"summary":"done"}','["question one"]','continue','complete','2026-01-01','2026-01-01',null,1,'["event-a","event-b"]',null,'resident','owner',null,
  );
  const exported = await exportResidentsFromHouseDatabaseFile(f.path, ['resident-a']);
  const checkpoint = exported.manifest.collections.work.house_work_checkpoints[0];
  assert.deepEqual(JSON.parse(checkpoint.completed_steps), ['step one', 'step two']);
  assert.deepEqual(JSON.parse(checkpoint.unresolved_questions), ['question one']);
  assert.deepEqual(JSON.parse(checkpoint.source_event_ids), []);
});

test('rejects invalid or missing resident selections before producing an artifact', async t => {
  const f = await fixture(t);
  await assert.rejects(exportResidentsFromHouseDatabaseFile(f.path, []), error =>
    error instanceof ResidentExportError && error.code === 'INVALID_EXPORT_SELECTION');
  await assert.rejects(exportResidentsFromHouseDatabaseFile(f.path, ['missing']), error =>
    error instanceof ResidentExportError && error.code === 'EXPORT_RESIDENT_NOT_FOUND');
});

test('shared conversations follow selected membership and live work is exported as inert history', async t => {
  const f = await fixture(t);
  f.db.prepare('INSERT INTO house_shared_conversations VALUES (?, ?, ?, ?, ?, ?)').run(
    'shared-a','Shared history','resident-b','active','2026-01-01','2026-01-02',
  );
  f.db.prepare('INSERT INTO house_shared_conversation_members VALUES (?, ?, ?, ?)').run(
    'shared-a','resident-a','member','2026-01-01',
  );
  f.db.prepare('INSERT INTO house_shared_conversation_members VALUES (?, ?, ?, ?)').run(
    'shared-a','resident-b','owner','2026-01-01',
  );
  f.db.prepare('INSERT INTO house_shared_messages VALUES (?, ?, ?, ?, ?, ?)').run(
    'shared-message','shared-a','resident-b','Shared content','{}','2026-01-01',
  );
  f.db.prepare('INSERT INTO house_work_runs VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(
    'run-a','resident-a',null,'Research','Explore','running',300000,30000,'2026-01-01','2026-01-02',0,'continue',null,null,null,null,'2026-01-01','2026-01-01',null,null,
  );
  f.db.prepare('INSERT INTO house_work_checkpoints VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(
    'checkpoint-a','resident-a',null,null,null,'Research','[]','{}','[]','continue','active','2026-01-01','2026-01-01',null,1,'[]', 'run-a','resident','owner',null,
  );
  f.db.prepare('INSERT INTO house_work_run_interjections VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    'pending-interjection','run-a','resident-a','Do something','pending',null,'2026-01-01',null,
  );
  f.db.prepare('INSERT INTO house_work_run_interjections VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    'delivered-interjection','run-a','resident-a','Already delivered','delivered',null,'2026-01-01','2026-01-01',
  );
  const exported = await exportResidentsFromHouseDatabaseFile(f.path, ['resident-a']);
  const shared = exported.manifest.collections.relationships;
  assert.equal(shared.house_shared_conversations.length, 1);
  assert.deepEqual(shared.house_shared_conversation_members.map(row => row.resident_id), ['resident-a']);
  assert.equal(shared.house_shared_messages.length, 1);
  const work = exported.manifest.collections.work;
  assert.equal(work.house_work_runs[0].status, 'cancelled');
  assert.equal(work.house_work_checkpoints[0].status, 'interrupted');
  assert.deepEqual(work.house_work_run_interjections.map(row => row.id), ['delivered-interjection']);
});
