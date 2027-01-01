import test from 'node:test';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, writeFile, utimes, readFile, access } from 'node:fs/promises';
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
  const png=Buffer.alloc(24);
  Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]).copy(png,0);
  png.write('IHDR',12,'ascii');png.writeUInt32BE(2,16);png.writeUInt32BE(3,20);
  await writeFile(path.join(root,'diagram.png'),png);

  await writeFile(path.join(root, '.env'), 'HOUSE_OWNER_API_KEY=not-for-residents\n');
  await writeFile(path.join(root, 'credentials.json'), '{"token":"not-for-residents"}\n');
  await writeFile(path.join(root, 'private.pem'), 'private-key-material\n');
  await writeFile(path.join(root, 'api_key.txt'), 'api-key-material\n');
  await writeFile(path.join(root, 'service-account.json'), '{"private_key":"not-for-residents"}\n');
  await writeFile(path.join(root, 'terraform.tfstate'), '{"secret":"not-for-residents"}\n');
  await writeFile(path.join(root, 'kubeconfig'), 'token: not-for-residents\n');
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
    assert.ok(!names.includes('api_key.txt'));
    assert.ok(!names.includes('service-account.json'));
    assert.ok(!names.includes('terraform.tfstate'));
    assert.ok(!names.includes('kubeconfig'));
    assert.ok(!names.includes('.hidden.txt'));
    assert.ok(!names.includes('node_modules'));
    assert.ok(!names.includes('secrets'));
    assert.ok(!names.includes('outside-link.txt'));
    assert.equal(result.read_only, true);
    assert.equal(result.workspace, 'configured-root');
  });
});

test('workspace read returns UTF-8 text, rejects unsafe files, and pages through large files', async () => {
  await withWorkspace(async ({ root, tools }) => {
    const result = await tools.read({ path: 'README.md' });
    assert.match(result.content, /Workspace capability test phrase/);
    assert.equal(result.read_only, true);
    assert.equal(result.chunk_sha256,
      createHash('sha256').update(result.content, 'utf8').digest('hex'),
      'workspace reads must return the exact decoded chunk digest used by compaction');
    await assert.rejects(tools.read({ path: '../outside.txt' }), /Parent traversal/);
    await assert.rejects(tools.read({ path: '.env' }), /hidden workspace paths/);
    await assert.rejects(tools.read({ path: 'credentials.json' }), /excluded from resident access/);
    await assert.rejects(tools.read({ path: 'api_key.txt' }), /excluded from resident access/);
    await assert.rejects(tools.read({ path: 'service-account.json' }), /excluded from resident access/);
    await assert.rejects(tools.read({ path: 'terraform.tfstate' }), /excluded from resident access/);
    await assert.rejects(tools.read({ path: 'kubeconfig' }), /excluded from resident access/);
    await assert.rejects(tools.read({ path: 'outside-link.txt' }), /Symbolic links/);
    await writeFile(path.join(root, 'binary.dat'), Buffer.from([0, 1, 2]));
    await assert.rejects(tools.read({ path: 'binary.dat' }), /Binary files/);
    const largeText = 'a'.repeat(1023) + '😀' + 'b'.repeat(3500) + '\nend of large file\n';
    await writeFile(path.join(root, 'large.txt'), largeText);
    const pages = [];
    let offset = 0;
    let pageCount = 0;
    while (true) {
      const page = await tools.read({ path: 'large.txt', offset_bytes: offset, max_bytes: 1024 });
      pages.push(page.content);
      pageCount += 1;
      assert.equal(page.offset_bytes, offset);
      if (!page.has_more) {
        assert.equal(page.next_offset_bytes, Buffer.byteLength(largeText, 'utf8'));
        break;
      }
      assert.ok(page.next_offset_bytes > offset, 'every page must advance the byte cursor');
      offset = page.next_offset_bytes;
      assert.ok(pageCount < 20, 'large-file paging must remain bounded');
    }
    assert.ok(pageCount > 1, 'the large file should be returned in multiple chunks');
    assert.equal(pages.join(''), largeText, 'paged reads must preserve every UTF-8 character');
    await assert.rejects(
      tools.read({ path: 'large.txt', offset_bytes: Buffer.byteLength(largeText, 'utf8') + 1 }),
      /beyond the end of the file/,
    );
    await assert.rejects(
      tools.read({ path: 'large.txt', max_bytes: 512 }),
      /between 1024 and 131072/,
    );
  });
});

test('workspace text read rejects images and the dedicated image reader returns an ephemeral vision payload', async () => {
  await withWorkspace(async ({tools})=>{
    await assert.rejects(tools.read({path:'diagram.png'}), /use house_workspace_read_image instead/);
    const result=await tools.readImage({path:'diagram.png'});
    assert.equal(result.mime_type,'image/png');assert.equal(result.format,'png');
    assert.equal(result.width,2);assert.equal(result.height,3);
    assert.equal(result.vision_input,true);assert.equal(result.read_only,true);
    assert.match(result.ephemeral_image_data_url,/^data:image\/png;base64,/);
    assert.equal(Object.hasOwn(result,'content'),false);
    await assert.rejects(tools.readImage({path:'README.md'}), /not a supported PNG, JPEG, or WebP image/);
  });
});
test('workspace read rejects images with excessive dimensions', async () => {
  await withWorkspace(async ({root,tools})=>{
    const png=Buffer.alloc(24);
    Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]).copy(png,0);
    png.write('IHDR',12,'ascii');png.writeUInt32BE(9000,16);png.writeUInt32BE(9000,20);
    await writeFile(path.join(root,'oversized-dimensions.png'),png);
    await assert.rejects(tools.readImage({path:'oversized-dimensions.png'}),/dimensions exceed/);
    await assert.rejects(tools.read({path:'oversized-dimensions.png'}),/use house_workspace_read_image instead/);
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
    assert.equal(bounded.truncated, true, 'reaching the match cap must be reported as an incomplete search');
  });
});

test('workspace search treats space-separated terms as an all-terms file query across lines', async () => {
  await withWorkspace(async ({ root, tools }) => {
    await writeFile(path.join(root, 'src', 'temporal-context.js'),
      'export const temporalContext = true;\\n' +
      'const injectedClock = "authoritative";\\n' +
      'const conversation_started_at = "metadata";\\n');
    await writeFile(path.join(root, 'src', 'unrelated.js'), 'export const model = "ornith";\\n');

    const result = await tools.search({
      query: 'temporal injectedClock authoritative conversation_started_at',
    });
    assert.equal(result.match_mode, 'all_terms');
    assert.equal(result.all_terms_matched_in_any_file, true);
    assert.equal(result.complete_matches_found, 1);
    assert.match(result.match_summary, /All 4 search terms matched in 1 file/);
    assert.equal(result.matches.length, 1);
    const match = result.matches[0];
    assert.equal(match.path, 'src/temporal-context.js');
    assert.equal(match.matched_term_count, 4);
    assert.equal(match.total_terms, 4);
    assert.deepEqual(match.missing_terms, []);
    assert.equal(match.line_matches.length, 3);
    assert.ok(match.line_matches.every(line => Number.isSafeInteger(line.offset_bytes)));
  });
});

test('workspace search falls back to ranked partial matches with explicit X-of-Y evidence', async () => {
  await withWorkspace(async ({ root, tools }) => {
    await writeFile(path.join(root, 'src', 'best-partial.js'),
      'alpha appears here\\n' +
      'beta appears here\\n' +
      'gamma appears here\\n');
    await writeFile(path.join(root, 'src', 'second-partial.js'),
      'alpha and beta appear here\\n');
    await writeFile(path.join(root, 'src', 'weak-partial.js'),
      'delta appears here\\n');

    const result = await tools.search({ query: 'alpha beta gamma delta' });
    assert.equal(result.match_mode, 'partial_terms');
    assert.equal(result.all_terms_matched_in_any_file, false);
    assert.equal(result.complete_matches_found, 0);
    assert.equal(result.partial_matches_found, 4); // README also contains no query terms? It does not.
    assert.match(result.match_summary, /No file matched all 4 terms; showing the best partial matches \(up to 3 of 4 terms\)/);
    assert.equal(result.matches[0].path, 'src/best-partial.js');
    assert.equal(result.matches[0].matched_term_count, 3);
    assert.deepEqual(result.matches[0].matched_terms, ['alpha', 'beta', 'gamma']);
    assert.deepEqual(result.matches[0].missing_terms, ['delta']);
    assert.equal(result.matches[1].matched_term_count, 2);
    assert.ok(result.matches[0].match_ratio > result.matches[1].match_ratio);
  });
});

test('workspace search inspects larger text files and returns byte offsets for direct paging', async () => {
  await withWorkspace(async ({ root, tools }) => {
    const prefix = 'x'.repeat(600 * 1024);
    const fileContent = prefix + '\nLarge file search marker\n';
    await writeFile(path.join(root, 'large-search.txt'), fileContent);

    const result = await tools.search({ query: 'Large file search marker' });
    const match = result.matches.find(item => item.path === 'large-search.txt');
    assert.ok(match, 'search should inspect files larger than the former 512 KiB per-file limit');
    assert.equal(match.line, 2);
    assert.equal(match.offset_bytes, Buffer.byteLength(prefix + '\n', 'utf8'));
    assert.equal(result.truncated, false);

    const page = await tools.read({
      path: match.path,
      offset_bytes: match.offset_bytes,
      max_bytes: 1024,
    });
    assert.match(page.content, /^Large file search marker/);
  });
});


test('workspace capabilities are resident-bound and separate read-only inspection from guarded writes', async () => {
  await withWorkspace(async ({ root }) => {
    let workspaceEnabled = true;
    const storage = {
      getResident: id => id === 'resident-workspace' ? { id, name: 'Jarvis', status: 'active' } : null,
      isResidentCapabilityEnabled: (id, capability) =>
        id === 'resident-workspace' && (capability.startsWith('house_workspace_') || capability === 'house_list_recent_changes') && workspaceEnabled,
      addAgencyActivity: () => {},
    };
    const executor = new ToolExecutor({
      storage,
      workspace: createWorkspaceTools({ rootDir: root }),
    });
    const tools = executor.getSDKTools('resident-workspace');
    const names = tools.map(tool => tool.name);
    for (const name of ['house_workspace_list', 'house_workspace_read', 'house_workspace_read_image', 'house_workspace_search', 'house_list_recent_changes', 'house_workspace_write', 'house_workspace_write_markdown']) {
      assert.ok(names.includes(name));
    }
    const recent = tools.find(tool => tool.name === 'house_list_recent_changes');
    const recentPayload = JSON.parse((await recent.execute('recent-changes', { since_hours: 24 })).content[0].text);
    assert.equal(recentPayload.success, true);
    assert.equal(recentPayload.data.read_only, true);
    const read = tools.find(tool => tool.name === 'house_workspace_read');
    assert.equal(read.parameters.properties.offset_bytes.minimum, 0);
    assert.equal(read.parameters.properties.max_bytes.maximum, 131072);
    assert.equal(read.parameters.properties.max_bytes.default, 32768);
    const nativeRead = executor.getNativeToolDefinitions('resident-workspace', ['house_workspace_read'])
      .find(tool => tool.function.name === 'house_workspace_read');
    assert.equal(nativeRead.function.parameters.properties.offset_bytes.minimum, 0);
    assert.match(nativeRead.function.description, /next_offset_bytes/);
    const result = await read.execute('read-readme', { path: 'README.md' });
    const payload = JSON.parse(result.content[0].text);
    assert.equal(payload.success, true);
    assert.match(payload.data.content, /Workspace capability test phrase/);
    const imageRead = tools.find(tool => tool.name === 'house_workspace_read_image');
    const imagePayload = JSON.parse((await imageRead.execute('read-image', { path: 'diagram.png' })).content[0].text);
    assert.equal(imagePayload.success, true);
    assert.equal(imagePayload.data.vision_input, true);
    assert.equal(JSON.stringify(imagePayload).includes('ephemeral_image_data_url'), false);
    const markdownWriter = tools.find(tool => tool.name === 'house_workspace_write_markdown');
    assert.ok(markdownWriter);
    const markdownPayload = JSON.parse((await markdownWriter.execute('write-markdown', {
      operation: 'create', path: 'jarvis-notes.md', content: '# Jarvis notes\n',
    })).content[0].text);
    assert.equal(markdownPayload.success, true);
    assert.equal(await readFile(path.join(root, 'jarvis-notes.md'), 'utf8'), '# Jarvis notes\n');
    const rejectedMarkdownPayload = JSON.parse((await markdownWriter.execute('reject-code-file', {
      operation: 'create', path: 'accidental.js', content: 'not markdown',
    })).content[0].text);
    assert.equal(rejectedMarkdownPayload.success, false);
    assert.match(rejectedMarkdownPayload.error, /limited to \.md files/);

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


test('recent workspace changes are bounded, read-only, path-scoped, and extension-filtered', async () => {
  await withWorkspace(async ({ root, tools }) => {
    await writeFile(path.join(root, 'src', 'recent.js'), 'export const recent = true;\n');
    await writeFile(path.join(root, 'src', 'recent.json'), '{"recent":true}\n');
    const oldPath = path.join(root, 'src', 'old.js');
    await writeFile(oldPath, 'export const old = true;\n');
    const old = new Date(Date.now() - 48 * 60 * 60 * 1000);
    await utimes(oldPath, old, old);

    const result = await tools.listRecentChanges({
      since_hours: 24, path: 'src', extensions: ['.js'],
    });
    const paths = result.changes.map(change => change.path);
    assert.ok(paths.includes('src/recent.js'));
    assert.ok(paths.includes('src/server.js'));
    assert.ok(!paths.includes('src/recent.json'));
    assert.ok(!paths.includes('src/old.js'));
    assert.equal(result.read_only, true);
    assert.equal(result.path, 'src');
    assert.ok(result.changes.every(change => typeof change.modified_at === 'string' && Number.isFinite(change.size_bytes)));
    await assert.rejects(tools.listRecentChanges({ since_hours: 0 }), /since_hours/);
    await assert.rejects(tools.listRecentChanges({ path: '../outside.txt' }), /Parent traversal/);
    await assert.rejects(tools.listRecentChanges({ extensions: ['js'] }), /file extensions/);
  });
});

test('Markdown workspace writer is limited to creating and updating .md files', async () => {
  await withWorkspace(async ({ root, tools }) => {
    await mkdir(path.join(root, 'notes'));
    const created = await tools.writeMarkdown({ operation: 'create', path: 'notes/first.md', content: '# First note\n' });
    assert.equal(created.operation, 'create');
    assert.equal(await readFile(path.join(root, 'notes', 'first.md'), 'utf8'), '# First note\n');
    const updated = await tools.writeMarkdown({ operation: 'update', path: 'notes/first.md', content: '# Updated note\n' });
    assert.equal(updated.operation, 'update');
    assert.equal(await readFile(path.join(root, 'notes', 'first.md'), 'utf8'), '# Updated note\n');
    await assert.rejects(tools.writeMarkdown({ operation: 'create', path: 'notes/code.js', content: 'x' }), /limited to \.md files/);
    await assert.rejects(tools.writeMarkdown({ operation: 'create', path: 'notes/other.mdx', content: 'x' }), /limited to \.md files/);
    await assert.rejects(tools.writeMarkdown({ operation: 'delete', path: 'notes/first.md' }), /operation must be create or update/);
    await assert.rejects(tools.writeMarkdown({ operation: 'update', path: '.hidden.md', content: 'x' }), /hidden workspace paths|excluded from resident access/);
    await assert.rejects(tools.writeMarkdown({ operation: 'create', path: '../outside.md', content: 'x' }), /Parent traversal/);
  });
});

test('workspace writes support bounded create, update, and delete while rejecting unsafe targets', async () => {
  await withWorkspace(async ({ root, tools }) => {
    const created = await tools.write({ operation: 'create', path: 'src/generated.js', content: 'export const value = 1;\n' });
    assert.equal(created.operation, 'create');
    assert.equal(created.read_only, false);
    assert.equal(await readFile(path.join(root, 'src', 'generated.js'), 'utf8'), 'export const value = 1;\n');
    await assert.rejects(tools.write({ operation: 'create', path: 'src/generated.js', content: 'duplicate' }), /already exists/);

    const updated = await tools.write({ operation: 'update', path: 'src/generated.js', content: 'export const value = 2;\n' });
    assert.equal(updated.operation, 'update');
    assert.equal(await readFile(path.join(root, 'src', 'generated.js'), 'utf8'), 'export const value = 2;\n');

    await assert.rejects(tools.write({ operation: 'update', path: '.env', content: 'secret' }), /hidden workspace paths|excluded from resident access/);
    await assert.rejects(tools.write({ operation: 'create', path: '../outside.txt', content: 'escape' }), /Parent traversal/);
    await assert.rejects(tools.write({ operation: 'update', path: 'outside-link.txt', content: 'escape' }), /Symbolic links/);
    await assert.rejects(tools.write({ operation: 'delete', path: 'src' }), /regular files/);
    await assert.rejects(tools.write({ operation: 'update', path: 'missing.js', content: 'x' }), /does not exist/);
    await writeFile(path.join(root, 'src', 'binary-target.dat'), Buffer.from([0, 1, 2]));
    await assert.rejects(tools.write({ operation: 'update', path: 'src/binary-target.dat', content: 'text' }), /Binary files/);
    await assert.rejects(tools.write({ operation: 'delete', path: 'src/binary-target.dat' }), /Binary files/);
    await assert.rejects(tools.write({ operation: 'create', path: 'src/binary.js', content: 'bad\0content' }), /UTF-8 text/);
    const deleted = await tools.write({ operation: 'delete', path: 'src/generated.js' });
    assert.equal(deleted.deleted, true);
    await assert.rejects(access(path.join(root, 'src', 'generated.js')));
  });
});
