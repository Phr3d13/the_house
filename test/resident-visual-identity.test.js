import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseStorage } from '../src/storage/index.js';
import {
  proposeResidentPalette, getResidentVisualIdentity, reviewResidentPalette,
  activateResidentPalette, setResidentPaletteFavorite, duplicateResidentPalette, updateResidentPalette,
} from '../src/identity/resident-visual-identity.js';
import { ToolExecutor } from '../src/tool/executor.js';
import { createResidentPrincipal } from '../src/security/authorization.js';

const palette = {
  name: 'Midnight Library',
  rationale: 'A calm, focused palette with warm accents and readable text.',
  primary: '#62a0ea',
  accent: '#f2b84b',
  background: '#101820',
  surface: '#1b2836',
  text: '#f5f7fa',
  muted: '#b8c4d1',
  user_message: '#263445',
  assistant_message: '#1b2836',
  border: '#526273',
  link: '#8fc4ff',
};

test('resident palette proposals remain pending until owner approval, then become active', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'house-visual-identity-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => { await storage.close(); await rm(directory, { recursive: true, force: true }); });
  const resident = storage.createResident({
    id: 'visual-identity-resident', name: 'Palette Resident',
    system_prompt: 'Test resident', state: { existing_setting: true },
  });

  const proposal = proposeResidentPalette(storage, resident.id, palette);
  assert.equal(proposal.status, 'pending');
  assert.equal(proposal.palette.name, 'Midnight Library');
  let identity = getResidentVisualIdentity(storage, resident.id);
  assert.equal(identity.active_palette, null);
  assert.equal(identity.proposals.length, 1);
  assert.equal(storage.getResident(resident.id).state.existing_setting, true);

  const reviewed = reviewResidentPalette(storage, resident.id, proposal.id, 'approved');
  assert.equal(reviewed.proposal.status, 'approved');
  assert.equal(reviewed.active_palette.name, 'Midnight Library');
  identity = getResidentVisualIdentity(storage, resident.id);
  assert.equal(identity.active_palette.proposal_id, proposal.id);
  assert.equal(identity.proposals[0].status, 'approved');
  assert.throws(() => reviewResidentPalette(storage, resident.id, proposal.id, 'rejected'), /Only pending/);
});

test('resident palette validation rejects unsafe contrast and malformed colors', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'house-visual-identity-validation-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => { await storage.close(); await rm(directory, { recursive: true, force: true }); });
  const resident = storage.createResident({
    id: 'visual-identity-validation', name: 'Palette Validation',
    system_prompt: 'Test resident', state: {},
  });
  assert.throws(() => proposeResidentPalette(storage, resident.id, {
    ...palette, text: '#222222', background: '#ffffff',
  }), /contrast/);
  assert.throws(() => proposeResidentPalette(storage, resident.id, {
    ...palette, accent: 'red',
  }), /six-digit hex color/);
  assert.equal(getResidentVisualIdentity(storage, resident.id).proposals.length, 0);
});

test('palette preflight validation rejects invalid input before the mutating capability boundary', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'house-visual-identity-preflight-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => { await storage.close(); await rm(directory, { recursive: true, force: true }); });
  const resident = storage.createResident({
    id: 'visual-identity-preflight', name: 'Palette Preflight',
    system_prompt: 'Test resident', state: {},
  });
  const executor = new ToolExecutor({ storage });
  let executionStarting = false;
  const result = await executor.executeResidentCapability(
    resident.id,
    'house_propose_color_palette',
    { ...palette, primary: '#101820' },
    createResidentPrincipal(resident.id),
    null,
    { onExecutionStarting() { executionStarting = true; } },
  );

  assert.equal(result.success, false);
  assert.equal(result.not_executed, true);
  assert.match(result.error, /primary against background has contrast/);
  assert.equal(executionStarting, false,
    'pure contrast validation must happen before House records the mutation boundary');
  assert.equal(getResidentVisualIdentity(storage, resident.id).proposals.length, 0);
});

test('palette decisions reject missing proposals and invalid decisions', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'house-visual-identity-review-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => { await storage.close(); await rm(directory, { recursive: true, force: true }); });
  const resident = storage.createResident({
    id: 'visual-identity-review', name: 'Palette Review',
    system_prompt: 'Test resident', state: {},
  });
  assert.throws(() => reviewResidentPalette(storage, resident.id, 'missing', 'approved'), /not found/);
  assert.throws(() => reviewResidentPalette(storage, resident.id, 'missing', 'maybe'), /Decision must/);
});

test('House resident capability creates a persisted pending palette proposal', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'house-visual-identity-tool-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => { await storage.close(); await rm(directory, { recursive: true, force: true }); });
  const resident = storage.createResident({
    id: 'visual-identity-tool', name: 'Palette Tool Resident',
    system_prompt: 'Test resident', state: {},
  });
  const tool = new ToolExecutor({ storage }).getSDKTools(resident.id)
    .find(item => item.name === 'house_propose_color_palette');
  assert.ok(tool);
  const result = JSON.parse((await tool.execute('palette-proposal', palette)).content[0].text);
  assert.equal(result.success, true);
  assert.equal(result.data.status, 'pending');
  assert.equal(getResidentVisualIdentity(storage, resident.id).proposals.length, 1);
});


test('palette proposals are idempotent and pending proposals are never evicted by a count limit', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'house-visual-identity-retention-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => { await storage.close(); await rm(directory, { recursive: true, force: true }); });
  const resident = storage.createResident({
    id: 'visual-identity-retention', name: 'Palette Retention',
    system_prompt: 'Test resident', state: {},
  });
  const first = proposeResidentPalette(storage, resident.id, palette);
  const retry = proposeResidentPalette(storage, resident.id, palette);
  assert.equal(retry.id, first.id, 'an identical pending retry must reuse the existing proposal');
  for (let index = 0; index < 22; index += 1) {
    proposeResidentPalette(storage, resident.id, { ...palette, name: `Palette ${index + 1}` });
  }
  const identity = getResidentVisualIdentity(storage, resident.id);
  assert.equal(identity.proposals.length, 23);
  assert.equal(identity.proposals.every(item => item.status === 'pending'), true);
  assert.equal(identity.proposals.some(item => item.id === first.id), true);
});

test('approved palettes can be saved without activation, favorited, restored, and duplicated', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'house-visual-identity-library-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => { await storage.close(); await rm(directory, { recursive: true, force: true }); });
  const legacyApproved = {
    id: 'legacy-approved-proposal', palette: { ...palette, name: 'Legacy Palette' },
    status: 'approved', created_at: '2026-12-10T00:00:00.000Z',
    reviewed_at: '2026-12-11T00:00:00.000Z', review_note: null,
  };
  const resident = storage.createResident({
    id: 'visual-identity-library', name: 'Palette Library',
    system_prompt: 'Test resident', state: { visual_identity: { proposals: [legacyApproved] } },
  });
  const proposal = proposeResidentPalette(storage, resident.id, palette);
  const saved = reviewResidentPalette(storage, resident.id, proposal.id, 'approved', '', { kind: 'user', subjectId: 'user-a' }, { activate: false });
  assert.equal(saved.proposal.status, 'approved');
  assert.equal(saved.active_palette, null, 'save-only approval must not change the active palette');
  assert.equal(saved.palette_library.length, 2, 'a new approval must carry earlier approved proposals into the library');
  assert.equal(saved.palette_library.some(item => item.palette.name === 'Legacy Palette'), true);
  const savedEntry = saved.palette_library.find(item => item.proposal_id === proposal.id);
  assert.equal(savedEntry.palette.name, 'Midnight Library');
  assert.deepEqual(savedEntry.created_by, { kind: 'resident', id: resident.id });
  assert.deepEqual(savedEntry.approved_by, { kind: 'user', id: 'user-a' });
  const paletteId = savedEntry.id;
  const favorite = setResidentPaletteFavorite(storage, resident.id, paletteId, true);
  assert.equal(favorite.entry.favorite, true);
  const updated = updateResidentPalette(storage, resident.id, paletteId, {
    ...savedEntry.palette, name: 'Midnight Library - Warmer', accent: '#d39b32',
  });
  assert.equal(updated.entry.palette.name, 'Midnight Library - Warmer');
  const duplicate = duplicateResidentPalette(storage, resident.id, paletteId, 'Midnight Library - Variant', { kind: 'user', subjectId: 'user-a' });
  assert.equal(duplicate.entry.palette.name, 'Midnight Library - Variant');
  assert.deepEqual(duplicate.entry.created_by, { kind: 'user', id: 'user-a' });
  assert.equal(duplicate.palette_library.length, 3);
  const restored = activateResidentPalette(storage, resident.id, paletteId);
  assert.equal(restored.active_palette.name, 'Midnight Library - Warmer');
  assert.equal(restored.active_palette.library_palette_id, paletteId);
  assert.equal(getResidentVisualIdentity(storage, resident.id).palette_library.length, 3);
});
