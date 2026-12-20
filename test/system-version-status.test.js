import test from 'node:test';
import assert from 'node:assert/strict';
import { HouseVersionStatus } from '../src/system/version-status.js';

const installedCommit = '1111111111111111111111111111111111111111';
const latestCommit = '2222222222222222222222222222222222222222';

function makeCommit(sha, message = 'Example change', committedAt = '2026-12-20T12:00:00Z') {
  return {
    sha,
    html_url: `https://github.com/Phr3d13/the_house/commit/${sha}`,
    commit: {
      message,
      committer: { date: committedAt },
    },
  };
}

function jsonResponse(data, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() { return data; },
  };
}

function createStatus({ compare, latest = makeCommit(latestCommit), fetchError = null, now = () => 1_800_000_000_000 } = {}) {
  const requests = [];
  const status = new HouseVersionStatus({
    repository: 'Phr3d13/the_house',
    branch: 'main',
    now,
    readInstalledBuild: async () => ({
      commit: installedCommit,
      branch: 'main',
      dirty: false,
      source: 'git_checkout',
    }),
    fetchImpl: async url => {
      requests.push(url);
      if (fetchError) throw fetchError;
      if (url.includes('/compare/')) return jsonResponse(compare);
      return jsonResponse(latest);
    },
  });
  return { status, requests };
}

test('reports an up-to-date checkout when its commit matches upstream', async () => {
  const { status, requests } = createStatus({
    latest: makeCommit(installedCommit, 'Current commit'),
    compare: { status: 'identical', ahead_by: 0, behind_by: 0, commits: [] },
  });

  const result = await status.getStatus();

  assert.equal(result.check_status, 'checked');
  assert.equal(result.installed.commit, installedCommit);
  assert.equal(result.comparison.status, 'up_to_date');
  assert.equal(result.comparison.commits_ahead, 0);
  assert.equal(requests.length, 2);
});

test('reports newer upstream commits and a small recent-commit list', async () => {
  const { status } = createStatus({
    compare: {
      status: 'ahead',
      ahead_by: 3,
      behind_by: 0,
      commits: [
        makeCommit('3333333333333333333333333333333333333333', 'First change'),
        makeCommit('4444444444444444444444444444444444444444', 'Second change'),
        makeCommit(latestCommit, 'Newest change'),
      ],
    },
    latest: makeCommit(latestCommit, 'Newest change'),
  });

  const result = await status.getStatus();

  assert.equal(result.comparison.status, 'update_available');
  assert.equal(result.comparison.commits_ahead, 3);
  assert.equal(result.upstream.commit, latestCommit);
  assert.equal(result.upstream.short_commit, '22222222');
  assert.equal(result.upstream.message, 'Newest change');
  assert.equal(result.comparison.recent_commits[0].message, 'Newest change');
  assert.match(result.comparison.compare_url, /compare\/11111111.*\.\.\.main$/);
});

test('falls back to the newest comparison commit when the upstream tip lookup is unusable', async () => {
  const { status } = createStatus({
    latest: {},
    compare: {
      status: 'ahead',
      ahead_by: 1,
      behind_by: 0,
      commits: [makeCommit(latestCommit, 'Comparison tip')],
      head_commit: makeCommit(latestCommit, 'Comparison tip'),
    },
  });

  const result = await status.getStatus();

  assert.equal(result.upstream.commit, latestCommit);
  assert.equal(result.upstream.short_commit, '22222222');
  assert.equal(result.upstream.message, 'Comparison tip');
  assert.equal(result.comparison.recent_commits[0].short_sha, '22222222');
});

test('distinguishes a local checkout that is ahead or has diverged from upstream', async () => {
  const localAhead = createStatus({
    compare: { status: 'behind', ahead_by: 0, behind_by: 2, commits: [] },
  });
  const aheadResult = await localAhead.status.getStatus();
  assert.equal(aheadResult.comparison.status, 'local_ahead');
  assert.equal(aheadResult.comparison.commits_behind, 2);

  const diverged = createStatus({
    compare: { status: 'diverged', ahead_by: 2, behind_by: 4, commits: [] },
  });
  const divergedResult = await diverged.status.getStatus();
  assert.equal(divergedResult.comparison.status, 'diverged');
});

test('accepts 64-character commit IDs for the installed checkout and GitHub upstream', async () => {
  const installedSha = 'a'.repeat(64);
  const upstreamSha = 'b'.repeat(64);
  const status = new HouseVersionStatus({
    repoRoot: '/house-checkout',
    env: {},
    now: () => 1_800_000_000_000,
    runGit: async args => {
      if (args[0] === 'rev-parse') return installedSha;
      if (args[0] === 'branch') return 'main';
      if (args[0] === 'status') return '';
      throw new Error(`Unexpected Git command: ${args.join(' ')}`);
    },
    fetchImpl: async url => url.includes('/compare/')
      ? jsonResponse({ status: 'ahead', ahead_by: 2, behind_by: 0, commits: [] })
      : jsonResponse(makeCommit(upstreamSha, 'SHA-256 upstream commit')),
  });

  const result = await status.getStatus();

  assert.equal(result.installed.commit, installedSha);
  assert.equal(result.installed.short_commit, 'aaaaaaaa');
  assert.equal(result.installed.source, 'git_checkout');
  assert.equal(result.upstream.commit, upstreamSha);
  assert.equal(result.upstream.short_commit, 'bbbbbbbb');
  assert.equal(result.comparison.status, 'update_available');
});

test('keeps installed commit information when GitHub is unavailable', async () => {
  const { status } = createStatus({ fetchError: new Error('network unavailable') });

  const result = await status.getStatus();

  assert.equal(result.installed.commit, installedCommit);
  assert.equal(result.check_status, 'unavailable');
  assert.match(result.check_error, /network unavailable/);
  assert.equal(result.comparison.status, 'unknown');
});

test('does not repeatedly contact GitHub while cached and throttles forced refreshes', async () => {
  let now = 1_800_000_000_000;
  const { status, requests } = createStatus({
    now: () => now,
    compare: { status: 'identical', ahead_by: 0, behind_by: 0, commits: [] },
    latest: makeCommit(installedCommit, 'Current commit'),
  });

  await status.getStatus();
  await status.getStatus();
  assert.equal(requests.length, 2);

  const throttled = await status.getStatus({ forceRefresh: true });
  assert.equal(throttled.refresh_throttled, true);
  assert.equal(requests.length, 2);

  now += 181_000;
  await status.getStatus({ forceRefresh: true });
  assert.equal(requests.length, 4);
});


test('keeps the startup revision stable after the source checkout moves', async () => {
  let now = 1_800_000_000_000;
  let reads = 0;
  const status = new HouseVersionStatus({
    now: () => now,
    readInstalledBuild: async () => {
      reads += 1;
      return {
        commit: reads === 1 ? installedCommit : latestCommit,
        branch: 'main',
        dirty: false,
        source: 'git_checkout',
      };
    },
    fetchImpl: async url => url.includes('/compare/')
      ? jsonResponse({ status: 'identical', ahead_by: 0, behind_by: 0, commits: [] })
      : jsonResponse(makeCommit(installedCommit, 'Startup commit')),
  });

  const first = await status.getStatus();
  assert.equal(first.installed.commit, installedCommit);

  now += 181_000;
  const refreshed = await status.getStatus({ forceRefresh: true });
  assert.equal(refreshed.installed.commit, installedCommit);
  assert.equal(reads, 1);
});

test('uses explicit build commit metadata when the checkout has no Git repository', async () => {
  const requests = [];
  const status = new HouseVersionStatus({
    env: {
      HOUSE_BUILD_COMMIT: installedCommit,
      HOUSE_BUILD_REF: 'release',
      HOUSE_BUILD_DIRTY: 'false',
    },
    fetchImpl: async url => {
      requests.push(url);
      if (url.includes('/compare/')) {
        return jsonResponse({ status: 'identical', ahead_by: 0, behind_by: 0, commits: [] });
      }
      return jsonResponse(makeCommit(installedCommit));
    },
    now: () => 1_800_000_000_000,
  });

  const result = await status.getStatus();

  assert.equal(result.installed.source, 'build_metadata');
  assert.equal(result.installed.branch, 'release');
  assert.equal(result.installed.dirty, false);
  assert.equal(result.comparison.status, 'up_to_date');
  assert.equal(requests.length, 2);
});
