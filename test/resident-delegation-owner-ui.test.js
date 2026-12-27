import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('owner resident cards place collaboration authorization above full-width stacked work histories', async () => {
  const ui = await readFile(new URL('../src/ui/client.js', import.meta.url), 'utf8');
  const css = await readFile(new URL('../src/ui/design-system.css', import.meta.url), 'utf8');
  const cardStart = ui.indexOf('function createResidentListItem(resident)');
  const cardEnd = ui.indexOf('\nfunction updateResidentWorkRunButtonState', cardStart);
  assert.ok(cardStart >= 0 && cardEnd > cardStart);
  const card = ui.slice(cardStart, cardEnd);
  assert.ok(card.indexOf('collaborationControls') < card.indexOf('workHistoryGrid'));
  assert.match(card, /workHistoryGrid\.append\(workRunControls, workRecoveryControls\)/);
  assert.match(ui, /house_resident_collaboration/);
  assert.match(ui, /Allow resident-to-resident delegation/);
  assert.match(ui, /View full details/);
  assert.match(ui, /loadResidentDelegationDetails/);
  assert.match(ui, /appendResidentDelegationDetails/);
  const workHistoryGrid = css.match(/\.resident-work-history-grid\s*\{([^}]*)\}/s)?.[1] || "";
  assert.match(workHistoryGrid, /grid-template-columns:\s*minmax\(0,\s*1fr\)/);
  assert.doesNotMatch(workHistoryGrid, /repeat\(2,/);
  assert.doesNotMatch(css, /@media\s*\([^)]*\)\s*\{\s*\.resident-work-history-grid\s*\{/);
});

test('owner delegation details are read-only and fetched only by the explicit detail route', async () => {
  const server = await readFile(new URL('../src/server.js', import.meta.url), 'utf8');
  const routesStart = server.indexOf('// Owner-only delegation oversight.');
  const routesEnd = server.indexOf('// Owner-only inference usage telemetry.', routesStart);
  assert.ok(routesStart >= 0 && routesEnd > routesStart);
  const routes = server.slice(routesStart, routesEnd);
  assert.match(routes, /principal\?\.kind !== 'owner'/);
  assert.match(routes, /method === 'GET'/);
  assert.match(routes, /inspectResidentDelegation/);
  assert.doesNotMatch(routes, /method === 'POST'|method === 'PATCH'|method === 'DELETE'/);
});
