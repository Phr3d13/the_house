import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GitHubResidentDeveloper } from '../../src/development/github-developer.js';
import { ToolExecutor } from '../../src/tool/executor.js';
import { DatabaseStorage } from '../../src/storage/index.js';

function response(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  };
}

function parseSDKToolResult(result) {
  assert.ok(result && Array.isArray(result.content), 'SDK tools must return AgentToolResult.content');
  const text = result.content.filter(part => part.type === 'text').map(part => part.text || '').join('\n');
  return JSON.parse(text);
}

test('resident developer tool requires both owner configuration and a live explicit grant', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'house-developer-tool-integration-'));
  const storage = new DatabaseStorage(join(dataDir, 'house.db'));
  await storage.initialize();
  const resident = storage.createResident({
    id: 'developer-tool-resident',
    name: 'Developer Tool Resident',
    system_prompt: 'Use bounded House developer tools.',
    state: {},
  });

  const apiCalls = [];
  const token = 'test-github-token-never-returned-to-the-resident';
  const branchHead = 'a'.repeat(40);
  const developer = new GitHubResidentDeveloper({
    token,
    repositories: [{ owner: 'example', name: 'house' }],
    now: () => new Date('2026-12-25T12:30:00.000Z'),
    fetchImpl: async (url, options = {}) => {
      const parsed = new URL(url);
      const endpoint = parsed.pathname.replace('/repos/example/house', '').replace(/\/$/, '');
      apiCalls.push({ url: parsed.toString(), method: options.method || 'GET', authorization: options.headers?.Authorization });
      if (endpoint === '') {
        return response({
          default_branch: 'main',
          private: true,
          description: 'A private House test repository.',
          html_url: 'https://github.com/example/house',
          pushed_at: null,
        });
      }
      if (endpoint === '/git/ref/heads/main') {
        return response({ object: { sha: branchHead } });
      }
      if (endpoint === '/git/refs' && options.method === 'POST') {
        const body = JSON.parse(options.body);
        return response({ ref: body.ref, object: { sha: body.sha } }, 201);
      }
      return response({ message: 'Unexpected endpoint' }, 404);
    },
  });

  const unconfiguredDeveloper = new GitHubResidentDeveloper({
    token: '',
    repositories: [],
    fetchImpl: async () => {
      throw new Error('An unconfigured service must never make a request');
    },
  });
  const unconfiguredExecutor = new ToolExecutor({ storage, developer: unconfiguredDeveloper });
  const executor = new ToolExecutor({ storage, developer });

  t.after(async () => {
    await storage.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  assert.equal(
    unconfiguredExecutor.getSDKTools(resident.id).some(tool => tool.name === 'house_developer'),
    false,
    'the capability is not exposed when the owner has not configured GitHub',
  );
  assert.equal(
    executor.getSDKTools(resident.id).some(tool => tool.name === 'house_developer'),
    false,
    'the capability is not exposed before the owner grants it',
  );

  storage.setResidentCapabilityEnabled(resident.id, 'house_developer', true);
  const grantedTool = executor.getSDKTools(resident.id)
    .find(tool => tool.name === 'house_developer');
  assert.ok(grantedTool, 'the tool appears only after the explicit grant');

  // A tool definition already delivered to a runtime must not preserve
  // authority after the owner revokes the durable capability.
  storage.setResidentCapabilityEnabled(resident.id, 'house_developer', false);
  const revoked = parseSDKToolResult(await grantedTool.execute('revoked-call', {
    action: 'create_branch',
    repository: 'example/house',
    title: 'A resident-owned branch',
  }));
  assert.equal(revoked.success, false);
  assert.match(revoked.error, /revoked|disabled/i);
  assert.equal(apiCalls.length, 0, 'revocation blocks before any GitHub request');

  storage.setResidentCapabilityEnabled(resident.id, 'house_developer', true);
  const activeTool = executor.getSDKTools(resident.id)
    .find(tool => tool.name === 'house_developer');
  const created = parseSDKToolResult(await activeTool.execute('active-call', {
    action: 'create_branch',
    repository: 'example/house',
    title: 'A resident-owned branch',
  }));

  assert.equal(created.success, true, created.error);
  assert.match(created.data.branch, /^resident\/developer-tool-resident\/a-resident-owned-branch-20261225123000-[a-f0-9]{8}$/);
  assert.equal(created.data.base_branch, 'main');
  assert.equal(created.data.base_sha, branchHead);
  assert.equal(apiCalls.length, 3, 'only the repo metadata, base ref, and branch creation are called');
  assert.ok(apiCalls.every(call => call.authorization === 'Bearer ' + token));
  assert.equal(JSON.stringify(created).includes(token), false);
});
