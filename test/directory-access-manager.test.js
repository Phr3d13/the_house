import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, writeFile, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  DirectoryAccessManager,
  validateSharedDirectoryPath,
} from '../src/tool/directory-access.js';
import { createWorkspaceTools } from '../src/tool/workspace.js';
import { ToolExecutor } from '../src/tool/executor.js';
import { createResidentPrincipal } from '../src/security/authorization.js';

function createFakeStorage(residents = [
  { id: 'resident-a', name: 'Jarvis', status: 'active' },
  { id: 'resident-b', name: 'Atticus', status: 'active' },
  { id: 'resident-c', name: 'Test Resident', status: 'deactivated' },
]) {
  const directories = new Map();
  const grants = new Map();
  const capabilityGrants = new Map();
  const key = (directoryId, residentId) => directoryId + '|' + residentId;
  return {
    directories,
    grants,
    residents,
    listResidents: () => ({ data: residents }),
    getResident: id => residents.find(resident => resident.id === id) || null,
    isResidentCapabilityEnabled: (residentId, capability) =>
      capabilityGrants.get(residentId + '|' + capability) === true,
    setResidentCapabilityEnabled: (residentId, capability, enabled) => {
      capabilityGrants.set(residentId + '|' + capability, enabled);
    },
    listSharedDirectories: () => [...directories.values()].map(directory => ({
      ...directory,
      grants: [...grants.values()].filter(grant => grant.directory_id === directory.id),
    })),
    getSharedDirectory: id => {
      const directory = directories.get(id);
      return directory ? {
        ...directory,
        grants: [...grants.values()].filter(grant => grant.directory_id === id),
      } : null;
    },
    createSharedDirectory: input => {
      if ([...directories.values()].some(item => item.canonical_path === input.canonical_path)) {
        throw new Error('Shared directory path already exists');
      }
      const directory = {
        ...input,
        id: input.id || 'directory-' + (directories.size + 1),
        active: true,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      directories.set(directory.id, directory);
      return { ...directory, grants: [] };
    },
    updateSharedDirectory: (id, updates) => {
      const directory = directories.get(id);
      if (!directory) return null;
      Object.assign(directory, updates, { updated_at: new Date().toISOString() });
      return { ...directory, grants: [...grants.values()].filter(grant => grant.directory_id === id) };
    },
    deleteSharedDirectory: id => {
      const deleted = directories.delete(id);
      for (const [grantKey, grant] of grants) {
        if (grant.directory_id === id) grants.delete(grantKey);
      }
      return deleted;
    },
    setSharedDirectoryGrant: (directoryId, residentId, permission) => {
      if (!directories.has(directoryId)) throw new Error('Shared directory not found');
      if (!residents.some(resident => resident.id === residentId)) throw new Error('Resident not found');
      const grantKey = key(directoryId, residentId);
      if (permission === null) {
        grants.delete(grantKey);
        return null;
      }
      const grant = { directory_id: directoryId, resident_id: residentId, permission };
      grants.set(grantKey, grant);
      return grant;
    },
    getResidentSharedDirectory: (directoryId, residentId) => {
      const directory = directories.get(directoryId);
      const grant = grants.get(key(directoryId, residentId));
      return directory?.active && grant ? { ...directory, permission: grant.permission } : null;
    },
    listResidentSharedDirectories: residentId => [...directories.values()]
      .filter(directory => directory.active && grants.has(key(directory.id, residentId)))
      .map(directory => ({
        id: directory.id,
        name: directory.name,
        canonical_path: directory.canonical_path,
        source: directory.source,
        permission: grants.get(key(directory.id, residentId)).permission,
      })),
    addAgencyActivity: () => {},
  };
}

async function withTempDirectory(run) {
  const parent = await mkdtemp(path.join(os.tmpdir(), 'house-directory-access-'));
  try {
    await run(parent);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
}

test('shared-directory root validation rejects unsafe or non-directory roots', async () => {
  await withTempDirectory(async parent => {
    const root = path.join(parent, 'share');
    const file = path.join(parent, 'document.txt');
    const hidden = path.join(parent, '.hidden-share');
    const protectedRoot = path.join(parent, 'private-storage');
    const link = path.join(parent, 'share-link');
    await mkdir(root);
    await mkdir(hidden);
    await mkdir(protectedRoot);
    await writeFile(file, 'not a directory');
    await symlink(root, link, 'dir');

    await assert.rejects(validateSharedDirectoryPath('relative/path'), /absolute/);
    await assert.rejects(validateSharedDirectoryPath(file), /existing directory/);
    await assert.rejects(validateSharedDirectoryPath(link), /symbolic link/);
    await assert.rejects(validateSharedDirectoryPath(hidden), /hidden/);
    await assert.rejects(
      validateSharedDirectoryPath(protectedRoot, { protectedPaths: [protectedRoot] }),
      /House-private/,
    );

    const valid = await validateSharedDirectoryPath(root, { protectedPaths: [protectedRoot] });
    assert.equal(valid.canonical_path, await (await import('node:fs/promises')).realpath(root));
    assert.deepEqual(valid.excluded_paths, []);

    const ordinaryDataRoot = path.join(parent, 'data', 'shared-books');
    await mkdir(ordinaryDataRoot, { recursive: true });
    const allowedDataRoot = await validateSharedDirectoryPath(ordinaryDataRoot);
    assert.equal(allowedDataRoot.canonical_path, ordinaryDataRoot,
      'unrelated user-managed data mounts remain eligible to share');
  });
});

test('active shared directory roots cannot overlap, but can be replaced after disabling the broader share', async () => {
  await withTempDirectory(async parent => {
    const broadPath = path.join(parent, 'projects');
    const nestedPath = path.join(broadPath, 'one-project');
    await mkdir(nestedPath, { recursive: true });
    const storage = createFakeStorage();
    const manager = new DirectoryAccessManager({ storage });

    const broad = await manager.createDirectory({ name: 'Projects', path: broadPath });
    storage.setSharedDirectoryGrant(broad.id, 'resident-a', 'read');
    await assert.rejects(
      manager.createDirectory({ name: 'One Project', path: nestedPath }),
      /overlaps/,
    );

    manager.updateDirectory(broad.id, { active: false });
    const nested = await manager.createDirectory({ name: 'One Project', path: nestedPath });
    assert.equal(nested.active, true);
    assert.equal(storage.listResidentSharedDirectories('resident-a').length, 0,
      'disabling a share revokes effective access without deleting its saved grant');

    storage.setSharedDirectoryGrant(nested.id, 'resident-a', 'read');
    const access = await manager.resolveResidentAccess('resident-a', nested.id);
    assert.equal(access.selectionRequired, false);
    assert.equal(access.directory.id, nested.id);
    assert.match((await access.tools.read({ path: 'README.md' }).catch(error => error.message)), /ENOENT|no such file/i);
  });
});

test('residents see only their own directory grants and must select when multiple shares are available', async () => {
  await withTempDirectory(async parent => {
    const firstPath = path.join(parent, 'first');
    const secondPath = path.join(parent, 'second');
    const otherPath = path.join(parent, 'other');
    await Promise.all([mkdir(firstPath), mkdir(secondPath), mkdir(otherPath)]);
    const storage = createFakeStorage();
    const manager = new DirectoryAccessManager({ storage });
    const first = await manager.createDirectory({ name: 'First share', path: firstPath });
    const second = await manager.createDirectory({ name: 'Second share', path: secondPath });
    const other = await manager.createDirectory({ name: 'Private to Atticus', path: otherPath });
    manager.setResidentGrant(first.id, 'resident-a', 'read');
    manager.setResidentGrant(second.id, 'resident-a', 'read_write');
    manager.setResidentGrant(other.id, 'resident-b', 'read');

    const selection = await manager.resolveResidentAccess('resident-a');
    assert.equal(selection.selectionRequired, true);
    assert.match(selection.message, /First share/);
    assert.match(selection.message, /Second share/);
    assert.doesNotMatch(selection.message, /Private to Atticus/);
    await assert.rejects(
      manager.resolveResidentAccess('resident-b', first.id),
      /not been granted/,
    );
    await assert.rejects(
      manager.resolveResidentAccess('resident-a', first.id, { write: true }),
      /read-only/,
    );
    assert.equal(storage.listResidentSharedDirectories('resident-a').length, 2);
  });
});

test('Markdown workspace writer respects the directory write grant without owner approval', async () => {
  await withTempDirectory(async parent => {
    const root = path.join(parent, 'share');
    await mkdir(root);
    let permission = 'read';
    let approvalRequests = 0;
    const storage = {
      getResident: id => id === 'resident-workspace' ? { id, name: 'Jarvis', status: 'active' } : null,
      isResidentCapabilityEnabled: (id, capability) => id === 'resident-workspace' && capability === 'house_workspace_write_markdown',
      addAgencyActivity: () => {},
    };
    const directoryAccessManager = {
      resolveResidentAccess: async (residentId, directoryId, { write = false } = {}) => {
        assert.equal(residentId, 'resident-workspace');
        assert.equal(directoryId, 'share-a');
        if (write && permission !== 'read_write') throw new Error('Resident has read-only access');
        return { selectionRequired: false, directory: { id: 'share-a', name: 'Shared project', permission }, tools: createWorkspaceTools({ rootDir: root }) };
      },
    };
    const approvalManager = { request: async () => { approvalRequests += 1; return { approved: true }; } };
    const executor = new ToolExecutor({ storage, directoryAccessManager, approvalManager });
    const principal = createResidentPrincipal('resident-workspace');
    assert.ok(executor.getSDKTools('resident-workspace').some(tool => tool.name === 'house_workspace_write_markdown'));
    const denied = await executor.executeResidentCapability('resident-workspace', 'house_workspace_write_markdown',
      { directory_id: 'share-a', operation: 'create', path: 'notes.md', content: '# blocked\n' }, principal);
    assert.equal(denied.success, false);
    assert.match(denied.error, /read-only/);
    assert.equal(approvalRequests, 0);
    permission = 'read_write';
    const written = await executor.executeResidentCapability('resident-workspace', 'house_workspace_write_markdown',
      { directory_id: 'share-a', operation: 'create', path: 'notes.md', content: '# allowed\n' }, principal);
    assert.equal(written.success, true);
    assert.equal(approvalRequests, 0);
    assert.equal(await readFile(path.join(root, 'notes.md'), 'utf8'), '# allowed\n');
  });
});

test('Markdown writer rechecks read_write directory access at the execution boundary', async () => {
  await withTempDirectory(async parent => {
    const root = path.join(parent, 'share');
    await mkdir(root);
    let permission = 'read_write';
    const storage = {
      getResident: id => id === 'resident-workspace' ? { id, name: 'Jarvis', status: 'active' } : null,
      isResidentCapabilityEnabled: (id, capability) =>
        id === 'resident-workspace' && capability === 'house_workspace_write_markdown',
      addAgencyActivity: () => {},
    };
    const directoryAccessManager = {
      resolveResidentAccess: async (residentId, directoryId, { write = false } = {}) => {
        assert.equal(residentId, 'resident-workspace');
        assert.equal(directoryId, 'share-a');
        if (write && permission !== 'read_write') throw new Error('Resident has read-only access');
        return {
          selectionRequired: false,
          directory: { id: 'share-a', name: 'Shared project', permission },
          tools: createWorkspaceTools({ rootDir: root }),
        };
      },
    };
    const executor = new ToolExecutor({ storage, directoryAccessManager });
    const result = await executor.executeResidentCapability(
      'resident-workspace',
      'house_workspace_write_markdown',
      { directory_id: 'share-a', operation: 'create', path: 'notes.md', content: '# should not be written\\n' },
      createResidentPrincipal('resident-workspace'),
      null,
      { onExecutionStarting: async () => { permission = 'read'; } },
    );

    assert.equal(result.success, false);
    assert.match(result.error, /read-only/);
    await assert.rejects(readFile(path.join(root, 'notes.md')));
  });
});

test('protected descendants remain excluded when an ancestor directory is shared', async () => {
  await withTempDirectory(async parent => {
    const root = path.join(parent, 'shared-home');
    const protectedChild = path.join(root, 'house-private-content');
    await mkdir(protectedChild, { recursive: true });
    await writeFile(path.join(root, 'public.txt'), 'public content');
    await writeFile(path.join(protectedChild, 'private.txt'), 'private classified content');
    const validated = await validateSharedDirectoryPath(root, { protectedPaths: [protectedChild] });
    const tools = createWorkspaceTools({
      rootDir: validated.canonical_path,
      excludedPaths: validated.excluded_paths,
    });

    const listing = await tools.list();
    assert.deepEqual(listing.entries.map(entry => entry.name), ['public.txt']);
    await assert.rejects(tools.read({ path: 'house-private-content/private.txt' }), /House-private/);
    const search = await tools.search({ query: 'private classified' });
    assert.equal(search.matches.length, 0);
    await assert.rejects(
      tools.write({ operation: 'create', path: 'house-private-content/new.txt', content: 'no' }),
      /House-private/,
    );
  });
});

test('legacy workspace import grants read_write for the Markdown-only writer capability', async () => {
  await withTempDirectory(async parent => {
    const storage = createFakeStorage();
    storage.setResidentCapabilityEnabled('resident-a', 'house_workspace_write_markdown', true);
    const manager = new DirectoryAccessManager({ storage });
    const result = await manager.initializeLegacyWorkspace(parent);
    assert.equal(result.created, true);
    const grant = storage.getSharedDirectory('legacy-workspace').grants.find(item => item.resident_id === 'resident-a');
    assert.equal(grant.permission, 'read_write');
  });
});

test('legacy workspace import preserves explicit capability grants without granting everyone', async () => {
  await withTempDirectory(async parent => {
    const storage = createFakeStorage();
    storage.setResidentCapabilityEnabled('resident-a', 'house_workspace_read', true);
    storage.setResidentCapabilityEnabled('resident-b', 'house_workspace_write', true);
    const manager = new DirectoryAccessManager({ storage });
    const result = await manager.initializeLegacyWorkspace(parent);

    assert.equal(result.created, true);
    assert.equal(result.grants_created, 2);
    const directory = storage.getSharedDirectory('legacy-workspace');
    assert.equal(directory.source, 'legacy_workspace');
    assert.equal(directory.grants.find(grant => grant.resident_id === 'resident-a').permission, 'read');
    assert.equal(directory.grants.find(grant => grant.resident_id === 'resident-b').permission, 'read_write');
    assert.equal(directory.grants.some(grant => grant.resident_id === 'resident-c'), false);

    const repeated = await manager.initializeLegacyWorkspace(parent);
    assert.equal(repeated.created, false);
    assert.equal(storage.listSharedDirectories().length, 1);
  });
});

test('executor checks folder ACL before approval and rechecks after approval before a write', async () => {
  await withTempDirectory(async parent => {
    const root = path.join(parent, 'share');
    await mkdir(root);
    const target = path.join(root, 'approved.txt');
    let permission = 'read';
    let approvalRequests = 0;
    let revokeDuringApproval = false;
    const storage = {
      getResident: id => id === 'resident-workspace'
        ? { id, name: 'Jarvis', status: 'active' } : null,
      isResidentCapabilityEnabled: (id, capability) =>
        id === 'resident-workspace' &&
        ['house_workspace_list', 'house_workspace_read', 'house_workspace_read_image',
          'house_workspace_search', 'house_list_recent_changes', 'house_workspace_write'].includes(capability),
      addAgencyActivity: () => {},
    };
    const directoryAccessManager = {
      resolveResidentAccess: async (residentId, directoryId, { write = false } = {}) => {
        assert.equal(residentId, 'resident-workspace');
        assert.equal(directoryId, 'share-a');
        if (!permission) throw new Error('Directory grant was revoked');
        if (write && permission !== 'read_write') throw new Error('Resident has read-only access');
        return {
          selectionRequired: false,
          directory: { id: 'share-a', name: 'Shared project', permission },
          tools: createWorkspaceTools({ rootDir: root }),
        };
      },
    };
    const approvalManager = {
      request: async () => {
        approvalRequests += 1;
        if (revokeDuringApproval) permission = null;
        return { approved: true };
      },
    };
    const executor = new ToolExecutor({
      storage,
      directoryAccessManager,
      approvalManager,
    });
    const tools = new Map(executor.getSDKTools('resident-workspace').map(tool => [tool.name, tool]));
    const residentPrincipal = createResidentPrincipal('resident-workspace');

    const read = await executor.executeResidentCapability(
      'resident-workspace',
      'house_workspace_read',
      { directory_id: 'share-a', path: 'missing.txt' },
      residentPrincipal,
    );
    assert.equal(read.success, false, 'the selected root may not contain the requested file');

    const writeTool = tools.get('house_workspace_write');
    assert.ok(writeTool);
    const denied = await executor.executeResidentCapability(
      'resident-workspace',
      'house_workspace_write',
      { directory_id: 'share-a', operation: 'create', path: 'approved.txt', content: 'blocked' },
      residentPrincipal,
    );
    assert.equal(denied.success, false);
    assert.match(denied.error, /read-only/);
    assert.equal(approvalRequests, 0, 'read-only folder grants are rejected before prompting the owner');

    permission = 'read_write';
    revokeDuringApproval = true;
    const revokedDuringApproval = await executor.executeResidentCapability(
      'resident-workspace',
      'house_workspace_write',
      { directory_id: 'share-a', operation: 'create', path: 'approved.txt', content: 'blocked' },
      residentPrincipal,
    );
    assert.equal(revokedDuringApproval.success, false);
    assert.match(revokedDuringApproval.error, /revoked/);
    assert.equal(approvalRequests, 1);
    await assert.rejects(readFile(target));
  });
});
