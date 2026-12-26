import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const stewardshipUi = await readFile(new URL('../../src/ui/owner-admin-pages.js', import.meta.url), 'utf8');
const designSystem = await readFile(new URL('../../src/ui/design-system.css', import.meta.url), 'utf8');

test('Owner Stewardship exposes improvement proposals as a keyboard-accessible fourth tab', () => {
  assert.match(stewardshipUi, /\["improvements", "Improvements"\]/);
  assert.match(stewardshipUi, /role: "tab", "aria-selected": selected/);
  assert.match(stewardshipUi, /event\.key === "ArrowRight"/);
  assert.match(stewardshipUi, /event\.key === "ArrowLeft"/);
  assert.match(stewardshipUi, /activeStewardshipView === "improvements"\) page\.append\(renderImprovementProposals\(\)\)/);
});

test('proposal UI reads the owner queue and records only the supported review decisions', () => {
  assert.match(stewardshipUi, /\/owner\/stewardship\/improvements\?status=/);
  assert.match(stewardshipUi, /\/owner\/stewardship\/improvements\/".*\/review/);
  assert.match(stewardshipUi, /\["accept_for_planning", "Accept for planning"\]/);
  assert.match(stewardshipUi, /\["defer", "Defer"\]/);
  assert.match(stewardshipUi, /\["reject", "Reject"\]/);
  assert.match(stewardshipUi, /JSON\.stringify\(\{ decision: decision\.value, note: note\.value\.trim\(\) \}\)/);
  assert.match(stewardshipUi, /note\.maxLength = 1200/);
  assert.match(stewardshipUi, /Accepting a proposal means accepting it for planning only/);
});

test('proposal detail shows the submitted plan, linked retrospectives, and append-only review events', () => {
  for (const field of [
    'problem_statement',
    'proposed_change',
    'expected_benefit',
    'risk_assessment',
    'validation_plan',
    'rollback_plan',
  ]) {
    assert.match(stewardshipUi, new RegExp('proposal\\.' + field));
  }
  assert.match(stewardshipUi, /proposal\.retrospectives/);
  assert.match(stewardshipUi, /retrospective\.lesson/);
  assert.match(stewardshipUi, /retrospective\.follow_up/);
  assert.match(stewardshipUi, /proposal\.events/);
  assert.match(stewardshipUi, /event\.details\?\.note/);
  assert.match(stewardshipUi, /proposal\.review_note/);
});

test('proposal cards remain readable on narrow screens and use existing House visual tokens', () => {
  assert.match(designSystem, /\.owner-admin-proposal-card/);
  assert.match(designSystem, /\.owner-admin-proposal-field/);
  assert.match(designSystem, /\.owner-admin-proposal-review-form/);
  assert.match(designSystem, /@media\s*\(max-width:\s*520px\)\s*\{[\s\S]*?\.owner-admin-tabs\s*\{\s*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/);
});
