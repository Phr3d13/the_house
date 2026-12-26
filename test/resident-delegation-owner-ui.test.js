import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('owner resident cards place collaboration authorization and delegation summaries above two work histories', async () => {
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
  assert.match(css, /\.resident-work-history-grid\s*\{[^}]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/s);
  assert.match(css, /@media \(max-width: 680px\)\s*\{\s*\.resident-work-history-grid\s*\{\s*grid-template-columns:\s*minmax\(0,\s*1fr\)/);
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
