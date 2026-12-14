import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
const client = await readFile(new URL('../src/ui/client.js', import.meta.url), 'utf8');

test('Server WebUI design system: resident-aware workspace header is present and updated from House data', () => {
  assert.ok(html.includes('class="workspace-header"'));
  assert.ok(html.includes('id="workspaceResidentName"'));
  assert.ok(html.includes('id="workspaceResidentMeta"'));
  assert.ok(client.includes('function updateWorkspaceHeader()'));
  assert.ok(client.includes('workspaceResidentName.textContent'));
  assert.ok(client.includes('updateWorkspaceHeader();'));
});

test('Server WebUI design system: all ten resident palette tokens remain the design-system color source', () => {
  const tokens = ['--house-bg', '--house-surface', '--house-text', '--house-muted', '--house-primary', '--house-accent', '--house-user-message', '--house-assistant-message', '--house-border', '--house-link'];
  for (const token of tokens) assert.ok(html.includes(token), 'missing semantic palette token ' + token);
});

test('Server WebUI design system: scrollbars are slim, palette-aware, and preserve native scrolling', () => {
  assert.ok(html.includes('scrollbar-width: thin'));
  assert.ok(html.includes('::-webkit-scrollbar-thumb'));
  assert.ok(html.includes('scrollbar-color:'));
  assert.ok(!html.includes('scroll-behavior: smooth'));
});

test('Server WebUI design system: reduced motion and responsive workspace layouts are supported', () => {
  assert.ok(html.includes('prefers-reduced-motion: reduce'));
  assert.ok(html.includes('max-width: 680px'));
  assert.ok(html.includes('workspace-header'));
});

test('Server WebUI design system: feed and thread presentation primitives are reserved for future boards', () => {
  for (const selector of ['.house-card', '.house-feed', '.house-feed-item', '.house-thread', '.house-thread-replies', '.house-post-meta', '.house-filter-chip', '.house-composer']) {
    assert.ok(html.includes(selector), 'missing reusable board primitive ' + selector);
  }
});
test('resident operational status indicators follow the active palette', () => {
  assert.ok(html.includes('data-mode="normal"] .host-resource-status-dot { background: var(--house-primary'));
  assert.ok(html.includes('data-mode="constrained"] .host-resource-status-dot { background: var(--house-accent'));
  assert.ok(html.includes('data-mode="critical"] .host-resource-status-dot { background: var(--house-link'));
  assert.ok(html.includes('.resident-work-recovery-attention, .resident-work-recovery-blockers'));
});

