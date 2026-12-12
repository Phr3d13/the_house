import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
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
