import test from 'node:test';
import assert from 'node:assert/strict';
import { GitHubResidentDeveloper } from '../../src/development/github-developer.js';

const SHA = Object.freeze({
  base: 'a'.repeat(40),
  tree: 'b'.repeat(40),
  blob: 'c'.repeat(40),
  nextTree: 'd'.repeat(40),
  commit: 'e'.repeat(40),
});

function response(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  };
}

function service(fetchImpl, overrides = {}) {
  return new GitHubResidentDeveloper({
    token: 'test-token-not-real',
    repositories: [{ owner: 'example', name: 'house' }],
    fetchImpl,
    now: () => new Date('2026-12-25T12:30:00.000Z'),
    ...overrides,
  });
}

function repoUrl(url) {
  const path = new URL(url).pathname.replace('/repos/example/house', '');
  return path === '/' ? '' : path;
}

test('developer access is disabled until both a token and an allowlist are configured', async () => {
  const unavailable = new GitHubResidentDeveloper({ token: '', repositories: [] });
  assert.equal(unavailable.configured, false);
  assert.deepEqual(unavailable.status(), {
    configured: false,
    repository_count: 0,
    credential_present: false,
  });
  await assert.rejects(
    unavailable.execute('jarvis_ii', { action: 'list_repositories' }),
    /not configured/,
  );
});

test('repository allowlist rejects invalid entries and duplicates', () => {
  assert.throws(() => new GitHubResidentDeveloper({
    token: 'x',
    repositories: [{ owner: '../example', name: 'house' }],
  }), /valid owner and name/);
  assert.throws(() => new GitHubResidentDeveloper({
    token: 'x',
    repositories: [
      { owner: 'example', name: 'house' },
      { owner: 'EXAMPLE', name: 'HOUSE' },
    ],
  }), /duplicate/);
});

test('residents cannot access repositories outside the configured allowlist', async () => {
  let calls = 0;
  const developer = service(async () => { calls += 1; return response({}); });
  await assert.rejects(
    developer.execute('jarvis_ii', { action: 'inspect_repository', repository: 'other/repo' }),
    /not in the owner-configured/,
  );
  assert.equal(calls, 0);
});

test('branch creation always starts from the configured default branch and scopes the name to its resident', async () => {
  const calls = [];
  const developer = service(async (url, options) => {
    calls.push({ url, options });
    const endpoint = repoUrl(url);
    if (endpoint === '') return response({ default_branch: 'main', private: true });
    if (endpoint === '/git/ref/heads/main') return response({ object: { sha: SHA.base } });
    if (endpoint === '/git/refs' && options.method === 'POST') {
      return response({ ref: JSON.parse(options.body).ref });
    }
    return response({}, 404);
  });

  const result = await developer.execute('Jarvis_II', {
    action: 'create_branch',
    repository: 'example/house',
    title: 'Fix work queue',
  });

  assert.match(result.branch, /^resident\/jarvis_ii\/fix-work-queue-20261225123000-[a-f0-9]{8}$/);
  assert.equal(result.base_branch, 'main');
  assert.equal(result.base_sha, SHA.base);
  const create = calls.find(call => repoUrl(call.url) === '/git/refs');
  assert.equal(JSON.parse(create.options.body).sha, SHA.base);
  assert.equal(JSON.parse(create.options.body).ref, 'refs/heads/' + result.branch);
});

test('write_files creates a single commit with an expected-head guard and non-forced ref update', async () => {
  let branchHead = SHA.base;
  const calls = [];
  const branch = 'resident/jarvis_ii/fix-test-20261225123000-abcdef12';
  const developer = service(async (url, options = {}) => {
    const endpoint = repoUrl(url);
    calls.push({ endpoint, method: options.method || 'GET', body: options.body ? JSON.parse(options.body) : null });
    if (endpoint === '/git/ref/heads/' + branch) return response({ object: { sha: branchHead } });
    if (endpoint === '/git/commits/' + SHA.base) return response({ tree: { sha: SHA.tree } });
    if (endpoint === '/git/trees/' + SHA.tree) return response({ tree: [] });
    if (endpoint === '/git/blobs' && options.method === 'POST') return response({ sha: SHA.blob });
    if (endpoint === '/git/trees' && options.method === 'POST') return response({ sha: SHA.nextTree });
    if (endpoint === '/git/commits' && options.method === 'POST') {
      assert.deepEqual(JSON.parse(options.body).parents, [SHA.base]);
      return response({ sha: SHA.commit });
    }
    if (endpoint === '/git/refs/heads/' + branch && options.method === 'PATCH') {
      const body = JSON.parse(options.body);
      assert.equal(body.force, false);
      branchHead = body.sha;
      return response({ ref: 'refs/heads/' + branch });
    }
    return response({}, 404);
  });

  const result = await developer.execute('jarvis_ii', {
    action: 'write_files',
    repository: 'example/house',
    branch,
    expected_head_sha: SHA.base,
    commit_message: 'Add a small focused test',
    changes: [{ operation: 'create', path: 'test/new-case.test.js', content: 'import test from "node:test";\\ntest("example", () => {});\\n' }],
  });

  assert.equal(result.commit_sha, SHA.commit);
  assert.equal(result.head_sha, SHA.commit);
  assert.equal(result.changed_files[0].path, 'test/new-case.test.js');
  assert.equal(result.total_bytes_written, Buffer.byteLength('import test from "node:test";\\ntest("example", () => {});\\n'));
  const treeWrite = calls.find(call => call.endpoint === '/git/trees' && call.method === 'POST');
  assert.deepEqual(treeWrite.body.tree, [{
    path: 'test/new-case.test.js', mode: '100644', type: 'blob', sha: SHA.blob,
  }]);
});

test('write_files refuses a stale branch head without creating any Git objects', async () => {
  let writes = 0;
  const branch = 'resident/jarvis_ii/fix-test-20261225123000-abcdef12';
  const developer = service(async (url, options = {}) => {
    const endpoint = repoUrl(url);
    if (endpoint === '/git/ref/heads/' + branch) return response({ object: { sha: SHA.blob } });
    if (options.method === 'POST' || options.method === 'PATCH') writes += 1;
    return response({}, 404);
  });
  const result = await developer.execute('jarvis_ii', {
    action: 'write_files',
    repository: 'example/house',
    branch,
    expected_head_sha: SHA.base,
    commit_message: 'Do not apply stale work',
    changes: [{ operation: 'create', path: 'src/example.js', content: 'export {};\\n' }],
  });
  assert.equal(result.conflict, true);
  assert.equal(writes, 0);
});

test('resident branch ownership and sensitive paths are enforced before API access', async () => {
  let calls = 0;
  const developer = service(async () => { calls += 1; return response({}); });
  await assert.rejects(
    developer.execute('jarvis_ii', {
      action: 'write_files',
      repository: 'example/house',
      branch: 'resident/chuckles/unrelated-branch',
      expected_head_sha: SHA.base,
      commit_message: 'Bad target',
      changes: [{ operation: 'create', path: 'src/x.js', content: 'x' }],
    }),
    /belonging to this resident/,
  );
  await assert.rejects(
    developer.execute('jarvis_ii', {
      action: 'write_files',
      repository: 'example/house',
      branch: 'resident/jarvis_ii/fix-test-20261225123000-abcdef12',
      expected_head_sha: SHA.base,
      commit_message: 'Try a secret',
      changes: [{ operation: 'create', path: 'secrets/config.js', content: 'x' }],
    }),
    /excluded|Sensitive/,
  );
  await assert.rejects(
    developer.execute('jarvis_ii', {
      action: 'write_files',
      repository: 'example/house',
      branch: 'resident/jarvis_ii/fix-test-20261225123000-abcdef12',
      expected_head_sha: SHA.base,
      commit_message: 'Try CI',
      changes: [{ operation: 'create', path: '.github/workflows/ci.yml', content: 'name: injected' }],
    }),
    /Hidden|automation/,
  );
  assert.equal(calls, 0);
});

test('pull request inspection rejects unowned branches and reports CI without exposing logs', async () => {
  const branch = 'resident/jarvis_ii/fix-test-20261225123000-abcdef12';
  const developer = service(async (url) => {
    const endpoint = repoUrl(url);
    if (endpoint === '/pulls/12') return response({
      number: 12, title: 'A contained fix', html_url: 'https://github.com/example/house/pull/12',
      state: 'open', draft: false, mergeable: true,
      head: { ref: branch, sha: SHA.commit, repo: { full_name: 'example/house' } },
      base: { ref: 'main' },
    });
    if (endpoint === '/commits/' + SHA.commit + '/check-runs') {
      return response({ check_runs: [
        { name: 'House CI', status: 'completed', conclusion: 'success', details_url: 'https://github.com/example/house/actions/runs/1', output: { title: 'private log' } },
      ] });
    }
    if (endpoint === '') return response({ default_branch: 'main' });
    return response({}, 404);
  });
  const result = await developer.execute('jarvis_ii', {
    action: 'inspect_pull_request', repository: 'example/house', number: 12,
  });
  assert.equal(result.checks_complete, true);
  assert.equal(result.checks[0].conclusion, 'success');
  assert.equal(Object.hasOwn(result.checks[0], 'output'), false);
  assert.match(result.merge_authority, /Owner review and merge only/);
});


test('branch diff inspection is restricted to the resident branch and returns bounded patches', async () => {
  const branch = 'resident/jarvis_ii/fix-test-20261225123000-abcdef12';
  const developer = service(async (url) => {
    const endpoint = repoUrl(url);
    if (endpoint === '') return response({ default_branch: 'main' });
    if (endpoint === '/git/ref/heads/' + branch) return response({ object: { sha: SHA.commit } });
    if (endpoint === '/compare/main...' + branch) return response({
      ahead_by: 1, behind_by: 0, head_commit: { sha: SHA.commit },
      files: [{ filename: 'src/example.js', status: 'modified', additions: 2, deletions: 1, patch: '@@ -1 +1 @@\\n-old\\n+new' }],
    });
    return response({}, 404);
  });
  const result = await developer.execute('jarvis_ii', {
    action: 'inspect_branch_diff', repository: 'example/house', branch,
  });
  assert.equal(result.base_branch, 'main');
  assert.equal(result.head_sha, SHA.commit);
  assert.equal(result.changed_files[0].path, 'src/example.js');
  assert.match(result.changed_files[0].patch, /-old/);
});

test('pull request creation is idempotent and targets only the configured default branch', async () => {
  const branch = 'resident/jarvis_ii/fix-test-20261225123000-abcdef12';
  const calls = [];
  const developer = service(async (url, options = {}) => {
    const endpoint = repoUrl(url);
    calls.push({ endpoint, method: options.method || 'GET', body: options.body ? JSON.parse(options.body) : null });
    if (endpoint === '') return response({ default_branch: 'main' });
    if (endpoint === '/git/ref/heads/' + branch) return response({ object: { sha: SHA.commit } });
    if (endpoint.startsWith('/pulls?')) return response([]);
    if (endpoint === '/pulls' && options.method === 'POST') {
      return response({
        number: 14, html_url: 'https://github.com/example/house/pull/14', state: 'open',
        head: { sha: SHA.commit },
      });
    }
    return response({}, 404);
  });
  const result = await developer.execute('jarvis_ii', {
    action: 'open_pull_request', repository: 'example/house', branch,
    title: 'A small tested fix', body: 'What changed and how it was tested.', draft: true,
  });
  assert.equal(result.number, 14);
  assert.equal(result.head_sha, SHA.commit);
  const create = calls.find(call => call.endpoint === '/pulls' && call.method === 'POST');
  assert.equal(create.body.base, 'main');
  assert.equal(create.body.head, branch);
  assert.equal(create.body.draft, true);
  assert.equal(create.body.maintainer_can_modify, true);
});


test('pull request inspection paginates checks and never marks a truncated result complete', async () => {
  const branch = 'resident/jarvis_ii/fix-test-20261225123000-abcdef12';
  const developer = service(async (url) => {
    const parsed = new URL(url);
    const endpoint = parsed.pathname.replace('/repos/example/house', '');
    if (endpoint === '/pulls/15') return response({
      number: 15, title: 'Many checks', html_url: 'https://github.com/example/house/pull/15',
      state: 'open', draft: false, mergeable: true,
      head: { ref: branch, sha: SHA.commit, repo: { full_name: 'example/house' } },
      base: { ref: 'main' },
    });
    if (endpoint === '/commits/' + SHA.commit + '/check-runs') {
      const page = Number(parsed.searchParams.get('page') || 1);
      if (page === 1) {
        return response({ check_runs: Array.from({ length: 100 }, (_, index) => ({
          name: 'Check ' + index, status: 'completed', conclusion: 'success',
        })) });
      }
      return response({ check_runs: [{ name: 'Late check', status: 'in_progress', conclusion: null }] });
    }
    if (endpoint === '') return response({ default_branch: 'main' });
    return response({}, 404);
  });

  const result = await developer.execute('jarvis_ii', {
    action: 'inspect_pull_request', repository: 'example/house', number: 15,
  });
  assert.equal(result.checks.length, 101);
  assert.equal(result.checks_truncated, false);
  assert.equal(result.checks_complete, false);
  assert.equal(result.checks.at(-1).name, 'Late check');
});

test('a timed-out GitHub write is reported as an unknown outcome, not as a confirmed failure', async () => {
  const developer = service(async (url, options = {}) => {
    const endpoint = repoUrl(url);
    if (endpoint === '') return response({ default_branch: 'main' });
    if (endpoint === '/git/ref/heads/main') return response({ object: { sha: SHA.base } });
    if (endpoint === '/git/refs' && options.method === 'POST') {
      throw new Error('simulated connection loss after dispatch');
    }
    return response({}, 404);
  });

  await assert.rejects(
    developer.execute('jarvis_ii', {
      action: 'create_branch', repository: 'example/house', title: 'Fix a contained issue',
    }),
    /write outcome is unknown.*Inspect the branch.*before retrying/i,
  );
});ort test from 'node:test';
import assert from 'node:assert/strict';
import { GitHubResidentDeveloper } from '../../src/development/github-developer.js';

const SHA = Object.freeze({
  base: 'a'.repeat(40),
  tree: 'b'.repeat(40),
  blob: 'c'.repeat(40),
  nextTree: 'd'.repeat(40),
  commit: 'e'.repeat(40),
});

function response(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  };
}

function service(fetchImpl, overrides = {}) {
  return new GitHubResidentDeveloper({
    token: 'test-token-not-real',
    repositories: [{ owner: 'example', name: 'house' }],
    fetchImpl,
    now: () => new Date('2026-12-25T12:30:00.000Z'),
    ...overrides,
  });
}

function repoUrl(url) {
  const path = new URL(url).pathname.replace('/repos/example/house', '');
  return path === '/' ? '' : path;
}

test('developer access is disabled until both a token and an allowlist are configured', async () => {
  const unavailable = new GitHubResidentDeveloper({ token: '', repositories: [] });
  assert.equal(unavailable.configured, false);
  assert.deepEqual(unavailable.status(), {
    configured: false,
    repository_count: 0,
    credential_present: false,
  });
  await assert.rejects(
    unavailable.execute('jarvis_ii', { action: 'list_repositories' }),
    /not configured/,
  );
});

test('repository allowlist rejects invalid entries and duplicates', () => {
  assert.throws(() => new GitHubResidentDeveloper({
    token: 'x',
    repositories: [{ owner: '../example', name: 'house' }],
  }), /valid owner and name/);
  assert.throws(() => new GitHubResidentDeveloper({
    token: 'x',
    repositories: [
      { owner: 'example', name: 'house' },
      { owner: 'EXAMPLE', name: 'HOUSE' },
    ],
  }), /duplicate/);
});

test('residents cannot access repositories outside the configured allowlist', async () => {
  let calls = 0;
  const developer = service(async () => { calls += 1; return response({}); });
  await assert.rejects(
    developer.execute('jarvis_ii', { action: 'inspect_repository', repository: 'other/repo' }),
    /not in the owner-configured/,
  );
  assert.equal(calls, 0);
});

test('branch creation always starts from the configured default branch and scopes the name to its resident', async () => {
  const calls = [];
  const developer = service(async (url, options) => {
    calls.push({ url, options });
    const endpoint = repoUrl(url);
    if (endpoint === '') return response({ default_branch: 'main', private: true });
    if (endpoint === '/git/ref/heads/main') return response({ object: { sha: SHA.base } });
    if (endpoint === '/git/refs' && options.method === 'POST') {
      return response({ ref: JSON.parse(options.body).ref });
    }
    return response({}, 404);
  });

  const result = await developer.execute('Jarvis_II', {
    action: 'create_branch',
    repository: 'example/house',
    title: 'Fix work queue',
  });

  assert.match(result.branch, /^resident\/jarvis_ii\/fix-work-queue-20261225123000-[a-f0-9]{8}$/);
  assert.equal(result.base_branch, 'main');
  assert.equal(result.base_sha, SHA.base);
  const create = calls.find(call => repoUrl(call.url) === '/git/refs');
  assert.equal(JSON.parse(create.options.body).sha, SHA.base);
  assert.equal(JSON.parse(create.options.body).ref, 'refs/heads/' + result.branch);
});

test('write_files creates a single commit with an expected-head guard and non-forced ref update', async () => {
  let branchHead = SHA.base;
  const calls = [];
  const branch = 'resident/jarvis_ii/fix-test-20261225123000-abcdef12';
  const developer = service(async (url, options = {}) => {
    const endpoint = repoUrl(url);
    calls.push({ endpoint, method: options.method || 'GET', body: options.body ? JSON.parse(options.body) : null });
    if (endpoint === '/git/ref/heads/' + branch) return response({ object: { sha: branchHead } });
    if (endpoint === '/git/commits/' + SHA.base) return response({ tree: { sha: SHA.tree } });
    if (endpoint === '/git/trees/' + SHA.tree) return response({ tree: [] });
    if (endpoint === '/git/blobs' && options.method === 'POST') return response({ sha: SHA.blob });
    if (endpoint === '/git/trees' && options.method === 'POST') return response({ sha: SHA.nextTree });
    if (endpoint === '/git/commits' && options.method === 'POST') {
      assert.deepEqual(JSON.parse(options.body).parents, [SHA.base]);
      return response({ sha: SHA.commit });
    }
    if (endpoint === '/git/refs/heads/' + branch && options.method === 'PATCH') {
      const body = JSON.parse(options.body);
      assert.equal(body.force, false);
      branchHead = body.sha;
      return response({ ref: 'refs/heads/' + branch });
    }
    return response({}, 404);
  });

  const result = await developer.execute('jarvis_ii', {
    action: 'write_files',
    repository: 'example/house',
    branch,
    expected_head_sha: SHA.base,
    commit_message: 'Add a small focused test',
    changes: [{ operation: 'create', path: 'test/new-case.test.js', content: 'import test from "node:test";\\ntest("example", () => {});\\n' }],
  });

  assert.equal(result.commit_sha, SHA.commit);
  assert.equal(result.head_sha, SHA.commit);
  assert.equal(result.changed_files[0].path, 'test/new-case.test.js');
  assert.equal(result.total_bytes_written, Buffer.byteLength('import test from "node:test";\\ntest("example", () => {});\\n'));
  const treeWrite = calls.find(call => call.endpoint === '/git/trees' && call.method === 'POST');
  assert.deepEqual(treeWrite.body.tree, [{
    path: 'test/new-case.test.js', mode: '100644', type: 'blob', sha: SHA.blob,
  }]);
});

test('write_files refuses a stale branch head without creating any Git objects', async () => {
  let writes = 0;
  const branch = 'resident/jarvis_ii/fix-test-20261225123000-abcdef12';
  const developer = service(async (url, options = {}) => {
    const endpoint = repoUrl(url);
    if (endpoint === '/git/ref/heads/' + branch) return response({ object: { sha: SHA.blob } });
    if (options.method === 'POST' || options.method === 'PATCH') writes += 1;
    return response({}, 404);
  });
  const result = await developer.execute('jarvis_ii', {
    action: 'write_files',
    repository: 'example/house',
    branch,
    expected_head_sha: SHA.base,
    commit_message: 'Do not apply stale work',
    changes: [{ operation: 'create', path: 'src/example.js', content: 'export {};\\n' }],
  });
  assert.equal(result.conflict, true);
  assert.equal(writes, 0);
});

test('resident branch ownership and sensitive paths are enforced before API access', async () => {
  let calls = 0;
  const developer = service(async () => { calls += 1; return response({}); });
  await assert.rejects(
    developer.execute('jarvis_ii', {
      action: 'write_files',
      repository: 'example/house',
      branch: 'resident/chuckles/unrelated-branch',
      expected_head_sha: SHA.base,
      commit_message: 'Bad target',
      changes: [{ operation: 'create', path: 'src/x.js', content: 'x' }],
    }),
    /belonging to this resident/,
  );
  await assert.rejects(
    developer.execute('jarvis_ii', {
      action: 'write_files',
      repository: 'example/house',
      branch: 'resident/jarvis_ii/fix-test-20261225123000-abcdef12',
      expected_head_sha: SHA.base,
      commit_message: 'Try a secret',
      changes: [{ operation: 'create', path: 'secrets/config.js', content: 'x' }],
    }),
    /excluded|Sensitive/,
  );
  await assert.rejects(
    developer.execute('jarvis_ii', {
      action: 'write_files',
      repository: 'example/house',
      branch: 'resident/jarvis_ii/fix-test-20261225123000-abcdef12',
      expected_head_sha: SHA.base,
      commit_message: 'Try CI',
      changes: [{ operation: 'create', path: '.github/workflows/ci.yml', content: 'name: injected' }],
    }),
    /Hidden|automation/,
  );
  assert.equal(calls, 0);
});

test('pull request inspection rejects unowned branches and reports CI without exposing logs', async () => {
  const branch = 'resident/jarvis_ii/fix-test-20261225123000-abcdef12';
  const developer = service(async (url) => {
    const endpoint = repoUrl(url);
    if (endpoint === '/pulls/12') return response({
      number: 12, title: 'A contained fix', html_url: 'https://github.com/example/house/pull/12',
      state: 'open', draft: false, mergeable: true,
      head: { ref: branch, sha: SHA.commit, repo: { full_name: 'example/house' } },
      base: { ref: 'main' },
    });
    if (endpoint === '/commits/' + SHA.commit + '/check-runs') {
      return response({ check_runs: [
        { name: 'House CI', status: 'completed', conclusion: 'success', details_url: 'https://github.com/example/house/actions/runs/1', output: { title: 'private log' } },
      ] });
    }
    if (endpoint === '') return response({ default_branch: 'main' });
    return response({}, 404);
  });
  const result = await developer.execute('jarvis_ii', {
    action: 'inspect_pull_request', repository: 'example/house', number: 12,
  });
  assert.equal(result.checks_complete, true);
  assert.equal(result.checks[0].conclusion, 'success');
  assert.equal(Object.hasOwn(result.checks[0], 'output'), false);
  assert.match(result.merge_authority, /Owner review and merge only/);
});


test('branch diff inspection is restricted to the resident branch and returns bounded patches', async () => {
  const branch = 'resident/jarvis_ii/fix-test-20261225123000-abcdef12';
  const developer = service(async (url) => {
    const endpoint = repoUrl(url);
    if (endpoint === '') return response({ default_branch: 'main' });
    if (endpoint === '/git/ref/heads/' + branch) return response({ object: { sha: SHA.commit } });
    if (endpoint === '/compare/main...' + branch) return response({
      ahead_by: 1, behind_by: 0, head_commit: { sha: SHA.commit },
      files: [{ filename: 'src/example.js', status: 'modified', additions: 2, deletions: 1, patch: '@@ -1 +1 @@\\n-old\\n+new' }],
    });
    return response({}, 404);
  });
  const result = await developer.execute('jarvis_ii', {
    action: 'inspect_branch_diff', repository: 'example/house', branch,
  });
  assert.equal(result.base_branch, 'main');
  assert.equal(result.head_sha, SHA.commit);
  assert.equal(result.changed_files[0].path, 'src/example.js');
  assert.match(result.changed_files[0].patch, /-old/);
});

test('pull request creation is idempotent and targets only the configured default branch', async () => {
  const branch = 'resident/jarvis_ii/fix-test-20261225123000-abcdef12';
  const calls = [];
  const developer = service(async (url, options = {}) => {
    const endpoint = repoUrl(url);
    calls.push({ endpoint, method: options.method || 'GET', body: options.body ? JSON.parse(options.body) : null });
    if (endpoint === '') return response({ default_branch: 'main' });
    if (endpoint === '/git/ref/heads/' + branch) return response({ object: { sha: SHA.commit } });
    if (endpoint.startsWith('/pulls?')) return response([]);
    if (endpoint === '/pulls' && options.method === 'POST') {
      return response({
        number: 14, html_url: 'https://github.com/example/house/pull/14', state: 'open',
        head: { sha: SHA.commit },
      });
    }
    return response({}, 404);
  });
  const result = await developer.execute('jarvis_ii', {
    action: 'open_pull_request', repository: 'example/house', branch,
    title: 'A small tested fix', body: 'What changed and how it was tested.', draft: true,
  });
  assert.equal(result.number, 14);
  assert.equal(result.head_sha, SHA.commit);
  const create = calls.find(call => call.endpoint === '/pulls' && call.method === 'POST');
  assert.equal(create.body.base, 'main');
  assert.equal(create.body.head, branch);
  assert.equal(create.body.draft, true);
  assert.equal(create.body.maintainer_can_modify, true);
});


test('pull request inspection paginates checks and never marks a truncated result complete', async () => {
  const branch = 'resident/jarvis_ii/fix-test-20261225123000-abcdef12';
  const developer = service(async (url) => {
    const parsed = new URL(url);
    const endpoint = parsed.pathname.replace('/repos/example/house', '');
    if (endpoint === '/pulls/15') return response({
      number: 15, title: 'Many checks', html_url: 'https://github.com/example/house/pull/15',
      state: 'open', draft: false, mergeable: true,
      head: { ref: branch, sha: SHA.commit, repo: { full_name: 'example/house' } },
      base: { ref: 'main' },
    });
    if (endpoint === '/commits/' + SHA.commit + '/check-runs') {
      const page = Number(parsed.searchParams.get('page') || 1);
      if (page === 1) {
        return response({ check_runs: Array.from({ length: 100 }, (_, index) => ({
          name: 'Check ' + index, status: 'completed', conclusion: 'success',
        })) });
      }
      return response({ check_runs: [{ name: 'Late check', status: 'in_progress', conclusion: null }] });
    }
    if (endpoint === '') return response({ default_branch: 'main' });
    return response({}, 404);
  });

  const result = await developer.execute('jarvis_ii', {
    action: 'inspect_pull_request', repository: 'example/house', number: 15,
  });
  assert.equal(result.checks.length, 101);
  assert.equal(result.checks_truncated, false);
  assert.equal(result.checks_complete, false);
  assert.equal(result.checks.at(-1).name, 'Late check');
});

test('a timed-out GitHub write is reported as an unknown outcome, not as a confirmed failure', async () => {
  const branch = 'resident/jarvis_ii/fix-test-20261225123000-abcdef12';
  const developer = service(async (url, options = {}) => {
    const endpoint = repoUrl(url);
    if (endpoint === '') return response({ default_branch: 'main' });
    if (endpoint === '/git/ref/heads/main') return response({ object: { sha: SHA.base } });
    if (endpoint === '/git/refs' && options.method === 'POST') throw new Error('simulated connection loss after dispatch');
    return response({}, 404);
  });

  await assert.rejects(
    developer.execute('jarvis_ii', {
      action: 'create_branch', repository: 'example/house', title: 'Fix a contained issue',
    }),
    /write outcome is unknown.*Inspect the branch.*before retrying/i,
  );
});
