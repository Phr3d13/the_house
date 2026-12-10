import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createWorkspaceTools } from '../src/tool/workspace.js';
import { ToolExecutor } from '../src/tool/executor.js';
import { createResidentPrincipal } from '../src/security/authorization.js';

async function withWorkspace(run) {
  const parent = await mkdtemp(path.join(os.tmpdir(), 'house-workspace-'));
  const root = path.join(parent, 'project');
  const outside = path.join(parent, 'outside.txt');
  await mkdir(root);
  await mkdir(path.join(root, 'src'));
  await writeFile(path.join(root, 'README.md'), '# The House\nWorkspace capability test phrase.\n');
  await writeFile(path.join(root, 'src', 'server.js'), 'export const house = true;\n');
  await writeFile(path.join(root, '.env'), 'HOUSE_OWNER_API_KEY=not-for-residents\n');
  await writeFile(path.join(root, 'credentials.json'), '{"token":"not-for-residents"}\n');
  await writeFile(path.join(root, 'private.pem'), 'private-key-material\n');
  await writeFile(path.join(root, '.hidden.txt'), 'hidden text\n');
  await mkdir(path.join(root, 'node_modules'));
  await mkdir(path.join(root, 'secrets'));
  await writeFile(path.join(root, 'node_modules', 'dependency.js'), 'dependency phrase\n');
  await writeFile(path.join(root, 'secrets', 'private.txt'), 'secret phrase\n');
  await writeFile(outside, 'outside-root secret phrase\n');
  await symlink(outside, path.join(root, 'outside-link.txt'));
  try {
    await run({ root, tools: createWorkspaceTools({ rootDir: root }) });
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
}

test('workspace listing excludes hidden, dependency, sensitive, and symlink entries', async () => {
  await withWorkspace(async ({ tools }) => {
    const result = await tools.list();
    const names = result.entries.map(entry => entry.name);
    assert.ok(names.includes('README.md'));
    assert.ok(names.includes('src'));
    assert.ok(!names.includes('.env'));
    assert.ok(!names.includes('credentials.json'));
    assert.ok(!names.includes('private.pem'));
    assert.ok(!names.includes('.hidden.txt'));
    assert.ok(!names.includes('node_modules'));
    assert.ok(!names.includes('secrets'));
    assert.ok(!names.includes('outside-link.txt'));
    assert.equal(result.read_only, true);
    assert.equal(result.workspace, 'configured-root');
  });
});

test('workspace read returns UTF-8 text and rejects traversal, hidden, sensitive, symlink, binary, and oversized files', async () => {
  await withWorkspace(async ({ root, tools }) => {
    const result = await tools.read({ path: 'README.md' });
    assert.match(result.content, /Workspace capability test phrase/);
    assert.equal(result.read_only, true);
    await assert.rejects(tools.read({ path: '../outside.txt' }), /Parent traversal/);
    await assert.rejects(tools.read({ path: '.env' }), /hidden workspace paths/);
    await assert.rejects(tools.read({ path: 'credentials.json' }), /excluded from resident access/);
    await assert.rejects(tools.read({ path: 'outside-link.txt' }), /Symbolic links/);
    await writeFile(path.join(root, 'binary.dat'), Buffer.from([0, 1, 2]));
    await assert.rejects(tools.read({ path: 'binary.dat' }), /Binary files/);
    await writeFile(path.join(root, 'large.txt'), 'x'.repeat(128 * 1024 + 1));
    await assert.rejects(tools.read({ path: 'large.txt' }), /exceeds the 131072-byte read limit/);
  });
});

test('workspace search is bounded and skips hidden, sensitive, dependency, and symlink content', async () => {
  await withWorkspace(async ({ tools }) => {
    const result = await tools.search({ query: 'Workspace capability' });
    assert.equal(result.matches.length, 1);
    assert.equal(result.matches[0].path, 'README.md');
    assert.equal(result.matches[0].line, 2);
    assert.equal(result.read_only, true);
    const excluded = await tools.search({ query: 'not-for-residents' });
    assert.equal(excluded.matches.length, 0);
    const secretDirectory = await tools.search({ query: 'secret phrase' });
    assert.equal(secretDirectory.matches.length, 0);
    const bounded = await tools.search({ query: 'phrase', limit: 1 });
    assert.ok(bounded.matches.length <= 1);
  });
});

test('workspace capabilities execute only for the bound resident and return SDK-safe read-only results', async () => {
  await withWorkspace(async ({ root }) => {
    let workspaceEnabled = true;
    const storage = {
      getResident: id => id === 'resident-workspace' ? { id, name: 'Jarvis', status: 'active' } : null,
      isResidentCapabilityEnabled: (id, capability) =>
        id === 'resident-workspace' && capability.startsWith('house_workspace_') && workspaceEnabled,
      addAgencyActivity: () => {},
    };
    const executor = new ToolExecutor({
      storage,
      workspace: createWorkspaceTools({ rootDir: root }),
    });
    const tools = executor.getSDKTools('resident-workspace');
    const names = tools.map(tool => tool.name);
    for (const name of ['house_workspace_list', 'house_workspace_read', 'house_workspace_search']) {
      assert.ok(names.includes(name));
    }
    const read = tools.find(tool => tool.name === 'house_workspace_read');
    const result = await read.execute('read-readme', { path: 'README.md' });
    const payload = JSON.parse(result.content[0].text);
    assert.equal(payload.success, true);
    assert.match(payload.data.content, /Workspace capability test phrase/);
    workspaceEnabled = false;
    const revoked = JSON.parse((await read.execute('read-after-revoke', { path: 'README.md' })).content[0].text);
    assert.equal(revoked.success, false);
    assert.match(revoked.error, /revoked/);
    const denied = await executor.executeResidentCapability(
      'resident-workspace', 'house_workspace_read', { path: 'README.md' },
      createResidentPrincipal('different-resident'),
    ).catch(error => error);
    assert.match(denied.message, /trusted principal/);
  });
});
