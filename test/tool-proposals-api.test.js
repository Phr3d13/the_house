import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HouseServer, TEST_OWNER_API_KEY } from './helpers/server.js';

async function startIsolatedServer(t) {
  const directory = await mkdtemp(join(tmpdir(), 'house-tool-proposals-api-'));
  const server = new HouseServer({
    dataDir: directory,
    ownerApiKey: TEST_OWNER_API_KEY,
  });

  // Exercise the real HTTP dispatcher with isolated storage and no runtime.
  server.port = 0;
  server.initialize = async function initializeForProposalApiTest() {
    await this.storage.initialize();
    await this.toolRegistry.initialize(directory);
    this.storage.setServerInstance(this);
    this.toolExecutor.setStorage(this.storage);
    this.isInitialized = true;
  };

  await server.start();
  const baseUrl = `http://127.0.0.1:${server.server.address().port}`;
  t.after(async () => {
    await server.stop();
    await rm(directory, { recursive: true, force: true });
  });
  return { server, baseUrl };
}

async function ownerRequest(baseUrl, path, init = {}) {
  const headers = new Headers(init.headers || {});
  headers.set('X-API-Key', TEST_OWNER_API_KEY);
  return fetch(`${baseUrl}${path}`, { ...init, headers });
}

test('tool proposal review API is owner-authenticated and persists metadata-only decisions', async (t) => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const proposal = await server.toolRegistry.createToolProposal('resident-jarvis', {
    name: 'bounded_workspace_search',
    description: 'Search an explicitly approved House workspace.',
    rationale: 'A resident needs a bounded way to find project documents.',
    parameters: {
      type: 'object',
      properties: { query: { type: 'string' } },
      required: ['query'],
    },
  });

  const unauthenticated = await fetch(`${baseUrl}/api/tools/proposals`);
  assert.equal(unauthenticated.status, 401);

  const listed = await ownerRequest(baseUrl, '/api/tools/proposals');
  assert.equal(listed.status, 200);
  assert.deepEqual((await listed.json()).proposals.map(item => item.id), [proposal.id]);

  const review = await ownerRequest(baseUrl, `/api/tools/proposals/${encodeURIComponent(proposal.id)}/review`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      decision: 'approved',
      reviewNote: 'Approved for a separate implementation review; no provider or credentials selected.',
    }),
  });
  assert.equal(review.status, 200);
  const reviewed = (await review.json()).proposal;
  assert.equal(reviewed.status, 'approved');
  assert.equal(reviewed.reviewedByOwnerId, 'house-owner');
  assert.match(reviewed.reviewNote, /separate implementation review/);
  assert.ok(reviewed.reviewedAt);

  // Approval is a review record only: it must not create an executable tool.
  assert.equal(server.toolRegistry.getTool(proposal.id), null);
  assert.equal(server.toolExecutor.getTool(proposal.id), null);

  const persisted = await ownerRequest(baseUrl, `/api/tools/proposals/${encodeURIComponent(proposal.id)}`);
  assert.equal(persisted.status, 200);
  assert.equal((await persisted.json()).proposal.status, 'approved');

  const secondDecision = await ownerRequest(baseUrl, `/api/tools/proposals/${encodeURIComponent(proposal.id)}/review`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ decision: 'rejected' }),
  });
  assert.equal(secondDecision.status, 400);
  assert.equal(server.toolRegistry.getToolProposal(proposal.id).status, 'approved');
});
