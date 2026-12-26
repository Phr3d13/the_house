import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { ResidentSpaces } from '../src/spaces/resident-spaces.js';

const exec = promisify(execFile);

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'house-spaces-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return new ResidentSpaces({ dataDir: root });
}

test('persistent Personal Space scratch notes and documents receive isolated Git histories', async t => {
  const spaces = await fixture(t);
  const first = await spaces.create({
    residentId: 'resident-alpha', kind: 'scratch', title: 'Research thought',
    content: 'A durable thought worth revisiting.', tags: ['research'],
  });
  assert.equal(first.git_versioned, true);
  assert.match(first.git_commit, /^[a-f0-9]{40}$/);

  const updated = await spaces.update({
    residentId: 'resident-alpha', item_id: first.id,
    content: 'A revised durable thought worth revisiting.',
  });
  assert.equal(updated.revision, 2);
  assert.notEqual(updated.git_commit, first.git_commit);
  const history = await spaces.history({ residentId: 'resident-alpha', item_id: first.id });
  assert.equal(history.history.length, 2);
  assert.match(history.history[0].message, /Update scratch/);
  assert.equal(history.history[0].author, 'House resident resident-alpha');

  const repo = path.join(spaces.gitRoot, 'personal', 'resident-alpha');
  const { stdout } = await exec('git', ['log', '--oneline'], { cwd: repo });
  assert.equal(stdout.trim().split('\n').length, 2);

  assert.equal(await spaces.read({ residentId: 'resident-beta', item_id: first.id }), null);
  const beta = await spaces.create({
    residentId: 'resident-beta', kind: 'document', title: 'Private',
    content: 'Belongs only to beta.',
  });
  assert.equal(beta.git_versioned, true);
  assert.notEqual(
    path.join(spaces.gitRoot, 'personal', 'resident-alpha'),
    path.join(spaces.gitRoot, 'personal', 'resident-beta'),
  );
});

test('disposable scratch notes stay outside Git and expire from the active workspace', async t => {
  const spaces = await fixture(t);
  const note = await spaces.create({
    residentId: 'resident-alpha', kind: 'scratch', title: 'Temporary calculation',
    content: 'Discard after use.', disposable: true, ttl_hours: 1,
  });
  assert.equal(note.git_versioned, false);
  assert.equal(note.disposable, true);
  assert.ok(note.expires_at);
  assert.equal(await spaces.read({ residentId: 'resident-alpha', item_id: note.id }) !== null, true);

  const file = path.join(spaces.ephemeralRoot, 'resident-alpha', `${note.id}.json`);
  const fs = await import('node:fs/promises');
  const expired = { ...note, expires_at: new Date(Date.now() - 1000).toISOString() };
  await fs.writeFile(file, JSON.stringify(expired));
  assert.equal(await spaces.read({ residentId: 'resident-alpha', item_id: note.id }), null);
  assert.deepEqual(await spaces.list({ residentId: 'resident-alpha', kind: 'scratch' }), []);
});

test('House Space is a separate shared Git repository and publication copies private content', async t => {
  const spaces = await fixture(t);
  const privateDoc = await spaces.create({
    residentId: 'resident-alpha', kind: 'document', title: 'Private research',
    content: 'Only my private original.',
  });
  const published = await spaces.publish({ residentId: 'resident-alpha', item_id: privateDoc.id });
  assert.equal(published.scope, 'house');
  assert.equal(published.created_by_resident_id, 'resident-alpha');
  assert.equal(published.content, privateDoc.content);
  assert.notEqual(published.id, privateDoc.id);
  assert.notEqual(published.git_commit, privateDoc.git_commit);

  await assert.rejects(
    spaces.update({ scope: 'house', residentId: 'resident-beta', item_id: published.id, content: 'Unauthorized edit.' }),
    /Only the House Space item creator/,
  );
  await assert.rejects(
    spaces.delete({ scope: 'house', residentId: 'resident-beta', item_id: published.id }),
    /Only the House Space item creator/,
  );

  const houseItems = await spaces.list({ scope: 'house', residentId: 'resident-beta' });
  assert.equal(houseItems.length, 1);
  assert.equal(houseItems[0].id, published.id);
  assert.equal(await spaces.read({ scope: 'house', residentId: 'resident-beta', item_id: published.id }) !== null, true);

  await spaces.update({
    residentId: 'resident-alpha', item_id: privateDoc.id, content: 'Private version two.',
  });
  const unchangedSharedCopy = await spaces.read({
    scope: 'house', residentId: 'resident-beta', item_id: published.id,
  });
  assert.equal(unchangedSharedCopy.content, 'Only my private original.');
  assert.equal(unchangedSharedCopy.git_versioned, true);
});

test('space search is bounded, scoped, and returns matching tags and content', async t => {
  const spaces = await fixture(t);
  await spaces.create({
    residentId: 'resident-alpha', kind: 'document', title: 'House architecture',
    content: 'A note about resident autonomy.', tags: ['design'],
  });
  await spaces.create({
    residentId: 'resident-beta', kind: 'document', title: 'Unrelated',
    content: 'Different private material.',
  });
  const matches = await spaces.search({
    residentId: 'resident-alpha', query: 'resident autonomy',
  });
  assert.equal(matches.length, 1);
  assert.equal(matches[0].relevance.coverage, 1);
});


test('safe scratch maintenance is bounded and deletes only verified disposable notes beyond the grace period', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'house-spaces-maintenance-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const nowMs = Date.parse('2026-12-13T18:00:00.000Z');
  const spaces = new ResidentSpaces({ dataDir: root, now: () => nowMs });
  const residentId = 'resident-alpha';
  const expiredOne = await spaces.create({
    residentId, kind: 'scratch', title: 'Expired scratch one',
    content: 'Disposable data one 🌈.', disposable: true, ttl_hours: 1,
  });
  const expiredTwo = await spaces.create({
    residentId, kind: 'scratch', title: 'Expired scratch two',
    content: 'Disposable data two.', disposable: true, ttl_hours: 1,
  });
  const withinGrace = await spaces.create({
    residentId, kind: 'scratch', title: 'Recently expired scratch',
    content: 'Keep during grace.', disposable: true, ttl_hours: 1,
  });
  const unmarked = await spaces.create({
    residentId, kind: 'scratch', title: 'Unmarked scratch',
    content: 'Do not infer disposability.', disposable: true, ttl_hours: 1,
  });
  const durableScratch = await spaces.create({
    residentId, kind: 'scratch', title: 'Durable scratch',
    content: 'Git-backed and must remain.',
  });
  const durableDocument = await spaces.create({
    residentId, kind: 'document', title: 'Durable document',
    content: 'Never part of scratch cleanup.',
  });

  const fs = await import('node:fs/promises');
  const directory = path.join(spaces.ephemeralRoot, residentId);
  const expiredAt = new Date(nowMs - 25 * 60 * 60 * 1000).toISOString();
  const withinGraceAt = new Date(nowMs - 12 * 60 * 60 * 1000).toISOString();

  for (const note of [expiredOne, expiredTwo]) {
    const target = path.join(directory, `${note.id}.json`);
    const stored = JSON.parse(await fs.readFile(target, 'utf8'));
    stored.expires_at = expiredAt;
    await fs.writeFile(target, JSON.stringify(stored));
  }
  {
    const target = path.join(directory, `${withinGrace.id}.json`);
    const stored = JSON.parse(await fs.readFile(target, 'utf8'));
    stored.expires_at = withinGraceAt;
    await fs.writeFile(target, JSON.stringify(stored));
  }
  {
    const target = path.join(directory, `${unmarked.id}.json`);
    const stored = JSON.parse(await fs.readFile(target, 'utf8'));
    stored.expires_at = expiredAt;
    stored.disposable = false;
    await fs.writeFile(target, JSON.stringify(stored));
  }
  const malformedId = randomUUID();
  const malformedFile = path.join(directory, `${malformedId}.json`);
  await fs.writeFile(malformedFile, '{not valid JSON');

  const preview = await spaces.inspectDisposableScratch({ nowMs, maxItems: 1 });
  assert.equal(preview.eligible_count, 2);
  assert.equal(preview.selected_count, 1);
  assert.equal(preview.bounded, true);
  assert.ok(preview.review_required_count >= 2);
  assert.equal(preview.candidates.length, 1);
  assert.ok(preview.candidates.every(candidate =>
    candidate.resident_id === residentId &&
    [expiredOne.id, expiredTwo.id].includes(candidate.item_id)));

  const byteLimited = await spaces.inspectDisposableScratch({ nowMs, maxScanBytes: 1 });
  assert.equal(byteLimited.bytes_scanned, 0);
  assert.equal(byteLimited.selected_count, 0);
  assert.equal(byteLimited.bounded, true, 'the scan stops reading when its byte budget is exhausted');

  const result = await spaces.cleanupDisposableScratch({ nowMs, maxItems: 10 });
  assert.equal(result.deleted_count, 2);
  assert.ok(result.bytes_reclaimed > 0);
  assert.ok(result.review_required_count >= 2);
  assert.equal(await spaces.read({ residentId, item_id: expiredOne.id }), null);
  assert.equal(await spaces.read({ residentId, item_id: expiredTwo.id }), null);
  assert.equal(await spaces.read({ residentId, item_id: withinGrace.id }), null,
    'expired notes remain hidden from resident scratch tools during cleanup grace');
  assert.ok((await fs.readFile(path.join(directory, `${withinGrace.id}.json`), 'utf8')).includes('Recently expired scratch'),
    'notes inside the grace period remain on disk');
  assert.equal(await spaces.read({ residentId, item_id: unmarked.id }), null,
    'unmarked ephemeral data remains hidden from resident scratch tools');
  assert.ok((await fs.readFile(path.join(directory, `${unmarked.id}.json`), 'utf8')).includes('"disposable":false'),
    'unmarked data is retained for review');
  assert.ok((await fs.readFile(malformedFile, 'utf8')).includes('not valid JSON'),
    'malformed records are retained for review');
  assert.ok(await spaces.read({ residentId, item_id: durableScratch.id }));
  assert.ok(await spaces.read({ residentId, item_id: durableDocument.id }));
});

test('residents can restore an earlier durable Space revision through a new Git commit', async t => {
  const spaces = await fixture(t);
  const residentId = 'resident-alpha';
  const created = await spaces.create({
    residentId, kind: 'document', title: 'Original title',
    description: 'Original description', content: 'Original content.', tags: ['first'],
  });
  await spaces.update({
    residentId, item_id: created.id,
    title: 'Revised title', description: 'Revised description',
    content: 'Revised content.', tags: ['second'],
  });
  const beforeRestore = await spaces.history({ residentId, item_id: created.id });
  const originalCommit = beforeRestore.history.at(-1).commit;

  const restored = await spaces.restoreVersion({
    residentId, item_id: created.id, commit_sha: originalCommit,
  });
  assert.equal(restored.title, 'Original title');
  assert.equal(restored.description, 'Original description');
  assert.equal(restored.content, 'Original content.');
  assert.deepEqual(restored.tags, ['first']);
  assert.equal(restored.revision, 3);
  assert.equal(restored.restored_from_commit, originalCommit);
  assert.notEqual(restored.git_commit, originalCommit);

  const current = await spaces.read({ residentId, item_id: created.id });
  assert.equal(current.content, 'Original content.');
  assert.equal(current.revision, 3);
  const afterRestore = await spaces.history({ residentId, item_id: created.id });
  assert.equal(afterRestore.history.length, 3);
  assert.equal(afterRestore.history[0].commit, restored.git_commit);
  assert.match(afterRestore.history[0].message, /Restore document/);
  assert.match(afterRestore.history[0].message, new RegExp(`from:${originalCommit}`));
  assert.equal(afterRestore.history[1].commit, beforeRestore.history[0].commit,
    'the pre-restore revision remains in its original place in history');
});

test('Space version restore rejects commits from another item and malformed commit identifiers', async t => {
  const spaces = await fixture(t);
  const first = await spaces.create({
    residentId: 'resident-alpha', kind: 'document', title: 'First item', content: 'First content.',
  });
  const second = await spaces.create({
    residentId: 'resident-alpha', kind: 'document', title: 'Second item', content: 'Second content.',
  });

  await assert.rejects(
    spaces.restoreVersion({
      residentId: 'resident-alpha', item_id: first.id, commit_sha: second.git_commit,
    }),
    /not part of this item’s recent version history/,
  );
  await assert.rejects(
    spaces.restoreVersion({
      residentId: 'resident-alpha', item_id: first.id, commit_sha: 'not-a-commit',
    }),
    /40-character historical Git commit SHA/,
  );
  assert.equal((await spaces.read({ residentId: 'resident-alpha', item_id: first.id })).content, 'First content.');
  assert.equal((await spaces.history({ residentId: 'resident-alpha', item_id: first.id })).history.length, 1);
});

test('House Space version restore is limited to the item creator', async t => {
  const spaces = await fixture(t);
  const created = await spaces.create({
    scope: 'house', residentId: 'resident-alpha',
    kind: 'document', title: 'Shared original', content: 'Shared original text.',
  });
  await spaces.update({
    scope: 'house', residentId: 'resident-alpha',
    item_id: created.id, content: 'Shared update.',
  });

  await assert.rejects(
    spaces.restoreVersion({
      scope: 'house', residentId: 'resident-beta',
      item_id: created.id, commit_sha: created.git_commit,
    }),
    /Only the House Space item creator may restore its versions/,
  );
  const restored = await spaces.restoreVersion({
    scope: 'house', residentId: 'resident-alpha',
    item_id: created.id, commit_sha: created.git_commit,
  });
  assert.equal(restored.content, 'Shared original text.');
  assert.equal(restored.revision, 3);
});



test('deleted Personal Space items can be restored from their own retained content history', async t => {
  const spaces = await fixture(t);
  const residentId = 'resident-deleted-personal';
  const created = await spaces.create({
    residentId, kind: 'document', title: 'Original personal item',
    description: 'Original description.', content: 'Original private content.', tags: ['original'],
  });
  await spaces.update({
    residentId, item_id: created.id,
    title: 'Updated personal item', content: 'Updated private content.', tags: ['updated'],
  });
  const beforeDelete = await spaces.history({ residentId, item_id: created.id, limit: 100 });
  const originalCommit = beforeDelete.history.at(-1).commit;
  const deletion = await spaces.delete({ residentId, item_id: created.id });
  assert.equal(deletion.deleted, true);
  assert.equal(await spaces.read({ residentId, item_id: created.id }), null);

  const deletedHistory = await spaces.history({ residentId, item_id: created.id, limit: 100 });
  assert.equal(deletedHistory.deleted, true);
  assert.equal(deletedHistory.latest_revision, 2);
  assert.ok(deletedHistory.history.some(entry => entry.message.startsWith('Delete document')));
  assert.equal(deletedHistory.history.at(-1).commit, originalCommit);

  const restored = await spaces.restoreVersion({
    residentId, item_id: created.id, commit_sha: originalCommit,
  });
  assert.equal(restored.title, 'Original personal item');
  assert.equal(restored.description, 'Original description.');
  assert.equal(restored.content, 'Original private content.');
  assert.deepEqual(restored.tags, ['original']);
  assert.equal(restored.revision, 3,
    'restoration advances beyond the last recorded revision, not merely the selected historical revision');
  assert.equal(restored.restored_after_delete, true);
  assert.equal(restored.restored_from_commit, originalCommit);
  assert.notEqual(restored.git_commit, originalCommit);

  const current = await spaces.read({ residentId, item_id: created.id });
  assert.equal(current.content, 'Original private content.');
  assert.equal(current.revision, 3);
  const afterRestore = await spaces.history({ residentId, item_id: created.id, limit: 100 });
  assert.equal(afterRestore.deleted, false);
  assert.equal(afterRestore.history[0].commit, restored.git_commit);
  assert.equal(afterRestore.history[1].message.startsWith('Delete document'), true);
});


test('deleted House Space items can be restored only by their creator', async t => {
  const spaces = await fixture(t);
  const creator = 'resident-house-creator';
  const otherResident = 'resident-house-reader';
  const created = await spaces.create({
    scope: 'house', residentId: creator, kind: 'document',
    title: 'Shared handbook', content: 'Original shared handbook.', tags: ['house'],
  });
  await spaces.update({
    scope: 'house', residentId: creator, item_id: created.id,
    content: 'Revised shared handbook.',
  });
  const beforeDelete = await spaces.history({
    scope: 'house', residentId: otherResident, item_id: created.id, limit: 100,
  });
  const originalCommit = beforeDelete.history.at(-1).commit;
  await spaces.delete({ scope: 'house', residentId: creator, item_id: created.id });

  const historyForReader = await spaces.history({
    scope: 'house', residentId: otherResident, item_id: created.id, limit: 100,
  });
  assert.equal(historyForReader.deleted, true,
    'shared House Space history remains readable to House residents after deletion');

  await assert.rejects(
    spaces.restoreVersion({
      scope: 'house', residentId: otherResident, item_id: created.id, commit_sha: originalCommit,
    }),
    /Only the House Space item creator may restore its versions/,
  );

  const restored = await spaces.restoreVersion({
    scope: 'house', residentId: creator, item_id: created.id, commit_sha: originalCommit,
  });
  assert.equal(restored.content, 'Original shared handbook.');
  assert.equal(restored.revision, 3);
  assert.equal(restored.restored_after_delete, true);
  const visible = await spaces.read({
    scope: 'house', residentId: otherResident, item_id: created.id,
  });
  assert.equal(visible.content, 'Original shared handbook.');
});


test('deleted Space restore rejects a deletion commit and unrelated repository commits', async t => {
  const spaces = await fixture(t);
  const created = await spaces.create({
    residentId: 'resident-delete-rejection',
    kind: 'document',
    title: 'Recoverable item',
    content: 'Retained item content.',
  });
  await spaces.delete({ residentId: 'resident-delete-rejection', item_id: created.id });
  const deletedHistory = await spaces.history({
    residentId: 'resident-delete-rejection', item_id: created.id, limit: 100,
  });
  const deletionCommit = deletedHistory.history.find(entry => entry.message.startsWith('Delete document')).commit;
  const unrelated = await spaces.create({
    residentId: 'resident-delete-rejection',
    kind: 'document',
    title: 'Unrelated item',
    content: 'Not the target item.',
  });

  await assert.rejects(
    spaces.restoreVersion({
      residentId: 'resident-delete-rejection', item_id: created.id, commit_sha: deletionCommit,
    }),
    /does not contain item content/,
  );
  await assert.rejects(
    spaces.restoreVersion({
      residentId: 'resident-delete-rejection', item_id: created.id, commit_sha: unrelated.git_commit,
    }),
    /not part of this item’s recent version history/,
  );
  assert.equal(await spaces.read({ residentId: 'resident-delete-rejection', item_id: created.id }), null);
});
