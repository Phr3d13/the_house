import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolve } from 'node:path';

const execFileAsync = promisify(execFile);
const DEFAULT_REPOSITORY = 'Phr3d13/the_house';
const DEFAULT_BRANCH = 'main';
const COMMIT_PATTERN = /^[a-f0-9]{7,40}$/i;

function normalizeCommit(value) {
  return typeof value === 'string' && COMMIT_PATTERN.test(value.trim())
    ? value.trim().toLowerCase()
    : null;
}

function normalizeRepository(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value.trim())
    ? value.trim()
    : DEFAULT_REPOSITORY;
}

function normalizeBranch(value) {
  return typeof value === 'string' && value.trim() &&
    /^[A-Za-z0-9_.\/-]+$/.test(value.trim()) && !value.includes('..')
    ? value.trim()
    : DEFAULT_BRANCH;
}

function commitSummary(commit) {
  const sha = normalizeCommit(commit?.sha);
  if (!sha) return null;
  const message = typeof commit?.commit?.message === 'string'
    ? commit.commit.message.split('\n')[0].trim().slice(0, 240)
    : 'Commit message unavailable';
  const committedAt = commit?.commit?.committer?.date || commit?.commit?.author?.date || null;
  return {
    sha,
    short_sha: sha.slice(0, 8),
    message,
    committed_at: committedAt,
    url: typeof commit?.html_url === 'string' ? commit.html_url : null,
  };
}

async function readBuildFromEnvironmentOrGit({ repoRoot, env, runGit }) {
  const configuredCommit = normalizeCommit(env.HOUSE_BUILD_COMMIT);
  if (configuredCommit) {
    const configuredDirty = env.HOUSE_BUILD_DIRTY;
    return {
      commit: configuredCommit,
      branch: normalizeBranch(env.HOUSE_BUILD_REF || 'packaged'),
      dirty: configuredDirty === undefined || configuredDirty === ''
        ? null
        : ['1', 'true', 'yes'].includes(String(configuredDirty).toLowerCase()),
      source: 'build_metadata',
    };
  }

  if (!repoRoot) {
    return { commit: null, branch: null, dirty: null, source: 'unavailable' };
  }

  try {
    const commit = normalizeCommit(await runGit(['rev-parse', 'HEAD'], repoRoot));
    if (!commit) return { commit: null, branch: null, dirty: null, source: 'unavailable' };
    const [branchResult, statusResult] = await Promise.allSettled([
      runGit(['branch', '--show-current'], repoRoot),
      runGit(['status', '--porcelain', '--untracked-files=normal'], repoRoot),
    ]);
    const branch = branchResult.status === 'fulfilled' && branchResult.value
      ? branchResult.value
      : null;
    const dirty = statusResult.status === 'fulfilled' ? Boolean(statusResult.value) : null;
    return { commit, branch, dirty, source: 'git_checkout' };
  } catch {
    return { commit: null, branch: null, dirty: null, source: 'unavailable' };
  }
}

async function defaultRunGit(args, repoRoot) {
  const resolvedRoot = resolve(repoRoot);
  // House may run under a service account that differs from the checkout
  // owner. Trust this exact repository for these read-only probes instead of
  // requiring a machine-wide safe.directory setting.
  const safeDirectory = resolvedRoot.replaceAll('\\\\', '/');
  const { stdout } = await execFileAsync('git', [
    '-c', `safe.directory=${safeDirectory}`,
    ...args,
  ], {
    cwd: resolvedRoot,
    timeout: 2500,
    maxBuffer: 1024 * 1024,
    windowsHide: true,
  });
  return String(stdout || '').trim();
}

export class HouseVersionStatus {
  constructor(options = {}) {
    this.env = options.env || process.env;
    this.repoRoot = options.repoRoot || null;
    this.repository = normalizeRepository(
      options.repository || this.env.HOUSE_UPDATE_REPOSITORY || DEFAULT_REPOSITORY,
    );
    this.branch = normalizeBranch(
      options.branch || this.env.HOUSE_UPDATE_BRANCH || DEFAULT_BRANCH,
    );
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    this.runGit = options.runGit || defaultRunGit;
    this.readInstalledBuild = options.readInstalledBuild ||
      (() => readBuildFromEnvironmentOrGit({
        repoRoot: this.repoRoot,
        env: this.env,
        runGit: this.runGit,
      }));
    // Capture the loaded source revision once per server process. A later
    // checkout or pull must not make a still-running process report code it
    // has not loaded yet.
    this.installedBuildPromise = Promise.resolve()
      .then(() => this.readInstalledBuild())
      .catch(() => ({ commit: null, branch: null, dirty: null, source: 'unavailable' }));
    this.now = options.now || Date.now;
    this.cacheTtlMs = options.cacheTtlMs ?? 10 * 60 * 1000;
    this.refreshCooldownMs = options.refreshCooldownMs ?? 3 * 60 * 1000;
    this.cachedStatus = null;
    this.cachedAt = 0;
    this.lastAttemptAt = 0;
    this.inFlight = null;
  }

  async #githubJson(path) {
    const response = await this.fetchImpl(
      `https://api.github.com/repos/${this.repository}/${path}`,
      {
        headers: {
          Accept: 'application/vnd.github+json',
          'User-Agent': 'The-House-Version-Status',
        },
        signal: AbortSignal.timeout(7000),
      },
    );
    if (!response?.ok) {
      const status = Number(response?.status) || 0;
      const detail = status === 403 || status === 429
        ? 'GitHub API rate limit or access restriction'
        : status === 404
          ? 'The configured upstream repository or commit was not found'
          : `GitHub API returned HTTP ${status || 'an error'}`;
      throw new Error(detail);
    }
    return response.json();
  }

  async #loadStatus() {
    const checkedAt = new Date(this.now()).toISOString();
    let installed;
    try {
      installed = await this.installedBuildPromise;
    } catch {
      installed = { commit: null, branch: null, dirty: null, source: 'unavailable' };
    }
    const installedCommit = normalizeCommit(installed?.commit);
    const compareUrl = installedCommit
      ? `https://github.com/${this.repository}/compare/${installedCommit}...${this.branch}`
      : `https://github.com/${this.repository}/commits/${this.branch}`;

    const status = {
      installed: {
        commit: installedCommit,
        short_commit: installedCommit ? installedCommit.slice(0, 8) : null,
        branch: typeof installed?.branch === 'string' && installed.branch ? installed.branch : null,
        dirty: typeof installed?.dirty === 'boolean' ? installed.dirty : null,
        source: installed?.source || 'unavailable',
      },
      upstream: {
        repository: this.repository,
        branch: this.branch,
        commit: null,
        short_commit: null,
        message: null,
        committed_at: null,
        url: `https://github.com/${this.repository}/tree/${this.branch}`,
      },
      comparison: {
        status: 'unknown',
        commits_ahead: null,
        commits_behind: null,
        recent_commits: [],
        compare_url: compareUrl,
      },
      check_status: 'checking',
      check_error: null,
      checked_at: checkedAt,
    };

    try {
      const latestPromise = this.#githubJson(`commits/${encodeURIComponent(this.branch)}`);
      const comparePromise = installedCommit
        ? this.#githubJson(`compare/${installedCommit}...${encodeURIComponent(this.branch)}`)
        : Promise.resolve(null);
      const [latestResult, compareResult] = await Promise.allSettled([latestPromise, comparePromise]);

      const comparison = compareResult.status === 'fulfilled' ? compareResult.value : null;
      const comparisonCommits = Array.isArray(comparison?.commits) ? comparison.commits : [];
      let upstreamCommit = (latestResult.status === 'fulfilled' ? commitSummary(latestResult.value) : null) ||
        commitSummary(comparison?.head_commit) ||
        commitSummary(comparisonCommits.at(-1));
      // The commits/{ref} endpoint normally returns a commit object directly.
      // If GitHub returns a successful but unexpected payload, resolve the
      // branch's embedded commit as a second, independent source of its SHA.
      if (!upstreamCommit && latestResult.status === 'fulfilled') {
        try {
          const branchResult = await this.#githubJson(`branches/${encodeURIComponent(this.branch)}`);
          upstreamCommit = commitSummary(branchResult?.commit);
        } catch {
          // Preserve the original commit-lookup diagnosis below.
        }
      }
      if (upstreamCommit) {
        status.upstream = {
          ...status.upstream,
          commit: upstreamCommit.sha,
          short_commit: upstreamCommit.short_sha,
          message: upstreamCommit.message,
          committed_at: upstreamCommit.committed_at,
          url: upstreamCommit.url || status.upstream.url,
          repository: this.repository,
          branch: this.branch,
        };
      } else if (latestResult.status === 'rejected') {
        throw latestResult.reason;
      } else {
        throw new Error('The upstream repository did not return a usable commit identity');
      }

      if (compareResult.status === 'rejected') throw compareResult.reason;

      if (comparison) {
        const compareStatus = comparison?.status;
        const aheadBy = Number.isSafeInteger(comparison?.ahead_by) ? comparison.ahead_by : 0;
        const behindBy = Number.isSafeInteger(comparison?.behind_by) ? comparison.behind_by : 0;
        const recentCommits = (Array.isArray(comparison?.commits) ? comparison.commits : [])
          .map(commitSummary)
          .filter(Boolean)
          .slice(-5)
          .reverse();
        status.comparison = {
          status: compareStatus === 'identical'
            ? 'up_to_date'
            : compareStatus === 'ahead' && aheadBy > 0
              ? 'update_available'
              : compareStatus === 'behind'
                ? 'local_ahead'
                : compareStatus === 'diverged'
                  ? 'diverged'
                  : 'unknown',
          commits_ahead: aheadBy,
          commits_behind: behindBy,
          recent_commits: recentCommits,
          compare_url: compareUrl,
        };
      } else if (compareResult.status === 'rejected') {
        throw compareResult.reason;
      }

      status.check_status = installedCommit ? 'checked' : 'installed_revision_unknown';
      if (!installedCommit) {
        status.check_error = 'House could not identify the running commit, so newer commits cannot be counted reliably.';
      }
    } catch (error) {
      status.check_status = 'unavailable';
      status.check_error = error?.message || 'Could not check the upstream repository';
      status.comparison.status = 'unknown';
    }

    status.checked_at = new Date(this.now()).toISOString();
    return status;
  }

  async getStatus(options = {}) {
    const forceRefresh = options.forceRefresh === true;
    const now = this.now();
    if (this.inFlight) return this.inFlight;
    if (this.cachedStatus && !forceRefresh && now - this.cachedAt < this.cacheTtlMs) {
      return this.cachedStatus;
    }
    if (this.cachedStatus && forceRefresh && now - this.lastAttemptAt < this.refreshCooldownMs) {
      return { ...this.cachedStatus, refresh_throttled: true };
    }

    this.lastAttemptAt = now;
    const operation = this.#loadStatus();
    this.inFlight = operation;
    try {
      const result = await operation;
      this.cachedStatus = result;
      this.cachedAt = this.now();
      return result;
    } finally {
      if (this.inFlight === operation) this.inFlight = null;
    }
  }
}
