/**
 * Cached server-side client for the independent OllamaDB model catalog.
 *
 * The API key never leaves House. The catalog is public metadata; only a
 * bounded popular-model index and recent searches are persisted locally.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import { searchManagedModelCatalog } from '../ui/managed-model-catalog-search.js';

const API_BASE_URL = 'https://ollamadb.dev/api/v1';
const CACHE_VERSION = 1;
const MAX_CACHE_BYTES = 8 * 1024 * 1024;
const MAX_POPULAR_MODELS = 100;
const MAX_RECENT_MODELS = 100;
const MAX_SEARCHES = 80;
const MAX_MODELS_PER_SEARCH = 40;
const DEFAULT_REFRESH_INTERVAL_MS = 15 * 60 * 1000;
const DEFAULT_SEARCH_TTL_MS = 2 * 60 * 60 * 1000;
const REQUEST_INTERVAL_MS = 1250;
const MAX_KEYED_REQUESTS_PER_MINUTE = 48;

function asText(value, maxLength = 1000) {
  return typeof value === 'string' && value.trim()
    ? value.trim().slice(0, maxLength)
    : null;
}

function asNumber(value) {
  if (typeof value === 'string' && !value.trim()) return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function normalizeCapabilities(value) {
  const values = Array.isArray(value) ? value
    : typeof value === 'string' ? value.split(/[,,]/) : [];
  return [...new Set(values
    .filter(item => typeof item === 'string')
    .map(item => item.trim().toLowerCase())
    .filter(Boolean))].slice(0, 24);
}

export function normalizeOllamaDbModel(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  const family = asText(item.family ?? item.model_family, 255);
  const tag = asText(item.tag ?? item.model_tag, 128);
  const suppliedIdentifier = asText(
    item.identifier ?? item.model_identifier ?? item.name ?? item.model ?? item.full_name ?? item.model_name,
    255,
  );
  const familyTagIdentifier = family && tag
    ? (family.includes(':') ? family : `${family}:${tag}`)
    : null;
  // A display-oriented name may contain only the family. Prefer a complete
  // family:tag identifier whenever the API supplies the tag separately.
  const identifier = suppliedIdentifier?.includes(':')
    ? suppliedIdentifier
    : (familyTagIdentifier || suppliedIdentifier || family || null);
  if (!identifier || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,254}$/.test(identifier) ||
      identifier.split('/').some(part => part === '..')) return null;

  const normalizedFamily = family || identifier.split(':')[0];
  const params = asNumber(item.params ?? item.parameters ?? item.parameter_count ?? item.params_count);
  const size = asNumber(item.size ?? item.size_bytes ?? item.download_size);
  const contextLength = asNumber(item.context_length ?? item.context ?? item.context_window);
  const capability = normalizeCapabilities(item.capability ?? item.capabilities);
  return {
    identifier,
    family: normalizedFamily,
    tag: tag || (identifier.includes(':') ? identifier.slice(identifier.indexOf(':') + 1) : 'latest'),
    description: asText(item.description, 1200),
    params,
    size,
    context_length: contextLength,
    quantization: asText(item.quantization ?? item.quantization_level ?? item.quant, 80),
    capability,
    pulls: asNumber(item.pulls ?? item.pull_count),
    last_updated: asText(item.last_updated ?? item.updated_at, 80),
    url: typeof item.url === 'string' && /^https:\/\/ollama\.com\//i.test(item.url)
      ? item.url.slice(0, 500) : null,
  };
}

function extractModels(payload) {
  const values = Array.isArray(payload?.data) ? payload.data
    : Array.isArray(payload?.models) ? payload.models
      : Array.isArray(payload?.items) ? payload.items : [];
  const unique = new Map();
  for (const value of values) {
    const model = normalizeOllamaDbModel(value);
    if (model) unique.set(model.identifier.toLowerCase(), model);
  }
  return [...unique.values()];
}

function matchesQuery(model, query) {
  const needle = query.toLowerCase();
  return [
    model.identifier, model.family, model.tag, model.description,
    model.quantization, ...(model.capability || []),
  ].some(value => typeof value === 'string' && value.toLowerCase().includes(needle));
}

function extractUpdatedAt(meta) {
  const candidates = [
    meta?.data_updated_at, meta?.data_updated, meta?.updated_at,
    meta?.last_updated, meta?.last_update,
  ];
  return candidates.find(value => typeof value === 'string' && value.trim()) || null;
}

function sanitizeError(error) {
  const message = error?.message || String(error || 'Catalog request failed');
  return String(message).replace(/[\r\n\t]/g, ' ').slice(0, 240);
}

export class OllamaDbCatalog {
  constructor(options = {}) {
    if (typeof options.apiKeyProvider !== 'function') {
      throw new TypeError('OllamaDB API key provider is required');
    }
    this.apiKeyProvider = options.apiKeyProvider;
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    if (typeof this.fetchImpl !== 'function') throw new TypeError('A fetch implementation is required');
    this.cachePath = options.cachePath || null;
    this.now = options.now || Date.now;
    this.timeoutMs = options.timeoutMs ?? 8000;
    this.refreshIntervalMs = options.refreshIntervalMs ?? DEFAULT_REFRESH_INTERVAL_MS;
    this.searchTtlMs = options.searchTtlMs ?? DEFAULT_SEARCH_TTL_MS;
    this.requestIntervalMs = options.requestIntervalMs ?? REQUEST_INTERVAL_MS;
    this.maxKeyedRequestsPerMinute = options.maxKeyedRequestsPerMinute ?? MAX_KEYED_REQUESTS_PER_MINUTE;
    this.popularModels = [];
    this.recentModels = [];
    this.searches = Object.create(null);
    this.catalogUpdatedAt = null;
    this.catalogRevision = 0;
    this.lastRefreshedAt = null;
    this.lastCheckedAt = null;
    this.lastError = null;
    this.retryAfterAt = 0;
    this.keyedRequestTimes = [];
    this.lastKeyedRequestAt = 0;
    this.keyedRequestQueue = Promise.resolve();
    this.refreshPromise = null;
    this.persistPromise = Promise.resolve();
    this.initialized = false;
  }

  async initialize() {
    if (this.initialized) return this.getCatalog();
    this.initialized = true;
    if (this.cachePath) {
      try {
        const statAndText = await readFile(this.cachePath, 'utf8');
        if (Buffer.byteLength(statAndText, 'utf8') <= MAX_CACHE_BYTES) {
          const cache = JSON.parse(statAndText);
          if (cache?.version === CACHE_VERSION) {
            this.popularModels = extractModels({ data: cache.popular_models }).slice(0, MAX_POPULAR_MODELS);
            this.recentModels = extractModels({ data: cache.recent_models }).slice(0, MAX_RECENT_MODELS);
            this.catalogUpdatedAt = asText(cache.catalog_updated_at, 100);
            this.catalogRevision = Number.isSafeInteger(cache.catalog_revision) && cache.catalog_revision >= 0
              ? cache.catalog_revision : 0;
            this.lastRefreshedAt = asText(cache.last_refreshed_at, 80);
            this.lastCheckedAt = asText(cache.last_checked_at, 80);
            const searches = cache.searches && typeof cache.searches === 'object' && !Array.isArray(cache.searches)
              ? Object.entries(cache.searches).slice(-MAX_SEARCHES) : [];
            this.searches = Object.create(null);
            for (const [query, entry] of searches) {
              if (!/^[a-z0-9 ._:/-]{2,100}$/i.test(query) || !Array.isArray(entry?.models)) continue;
              this.searches[query] = {
                saved_at: asText(entry.saved_at, 80),
                catalog_revision: Number.isSafeInteger(entry.catalog_revision) ? entry.catalog_revision : null,
                models: extractModels({ data: entry.models }).slice(0, MAX_MODELS_PER_SEARCH),
              };
            }
          }
        }
      } catch (error) {
        if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) {
          this.lastError = 'Could not read the local OllamaDB catalog cache: ' + sanitizeError(error);
        }
      }
    }
    this.refreshIfStale();
    return this.getCatalog();
  }

  #apiKey() {
    try {
      const value = this.apiKeyProvider();
      return typeof value === 'string' ? value.trim() : '';
    } catch {
      return '';
    }
  }

  #status() {
    const apiKey = this.#apiKey();
    return {
      configured: Boolean(apiKey),
      key_format_valid: !apiKey || apiKey.startsWith('odb_'),
      model_count: this.popularModels.length + this.recentModels.length,
      popular_model_count: this.popularModels.length,
      recent_model_count: this.recentModels.length,
      cached_search_count: Object.keys(this.searches).length,
      catalog_updated_at: this.catalogUpdatedAt,
      cache_updated_at: this.lastRefreshedAt,
      last_checked_at: this.lastCheckedAt,
      refreshing: Boolean(this.refreshPromise),
      last_error: this.lastError,
    };
  }

  getCatalog(options = {}) {
    if (options.refresh !== false) this.refreshIfStale({ force: options.force === true });
    return {
      provider: 'ollamadb',
      popular_models: [...this.popularModels],
      recent_models: [...this.recentModels],
      status: this.#status(),
    };
  }

  async refresh(options = {}) {
    await this.refreshIfStale({ force: options.force === true });
    return this.getCatalog({ refresh: false });
  }

  refreshIfStale(options = {}) {
    if (this.refreshPromise) return this.refreshPromise;
    const last = this.lastRefreshedAt ? Date.parse(this.lastRefreshedAt) : 0;
    const stale = !last || !Number.isFinite(last) || this.now() - last >= this.refreshIntervalMs;
    if (!options.force && !stale) return Promise.resolve(this.#status());
    if (!this.#apiKey()) return Promise.resolve(this.#status());
    this.refreshPromise = this.#refreshPopular()
      .catch(error => {
        this.lastError = sanitizeError(error);
        return this.#status();
      })
      .finally(() => { this.refreshPromise = null; });
    return this.refreshPromise;
  }

  async #request(path, options = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const headers = { Accept: 'application/json' };
    if (options.apiKey) headers.Authorization = 'Bearer ' + options.apiKey;
    try {
      const response = await this.fetchImpl(API_BASE_URL + path, {
        method: 'GET',
        headers,
        signal: controller.signal,
      });
      if (!response.ok) {
        if (response.status === 429) {
          const retryAfter = Number(response.headers?.get?.('retry-after'));
          this.retryAfterAt = this.now() + (Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 60_000);
          throw new Error('OllamaDB rate limit reached; cached model results will be used until Retry-After expires');
        }
        if (response.status === 401 || response.status === 403) {
          throw new Error('OllamaDB rejected the saved API key; check the credential in House Settings');
        }
        throw new Error('OllamaDB request failed with HTTP ' + response.status);
      }
      const payload = await response.json();
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new Error('OllamaDB returned an invalid JSON response');
      }
      return payload;
    } catch (error) {
      if (error?.name === 'AbortError') throw new Error('OllamaDB request timed out');
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async #acquireKeyedRequestSlot() {
    let release;
    const previous = this.keyedRequestQueue;
    this.keyedRequestQueue = new Promise(resolve => { release = resolve; });
    await previous.catch(() => {});
    try {
      let now = this.now();
      this.keyedRequestTimes = this.keyedRequestTimes.filter(time => now - time < 60_000);
      // Honor an upstream Retry-After without holding a browser autocomplete
      // request open. Search falls back to cached results until the window ends.
      if (now < this.retryAfterAt || this.keyedRequestTimes.length >= this.maxKeyedRequestsPerMinute) return false;

      const waitMs = Math.max(0, this.lastKeyedRequestAt + this.requestIntervalMs - now);
      if (waitMs > 0) {
        await new Promise(resolve => setTimeout(resolve, waitMs));
        now = this.now();
        this.keyedRequestTimes = this.keyedRequestTimes.filter(time => now - time < 60_000);
      }
      if (now < this.retryAfterAt || this.keyedRequestTimes.length >= this.maxKeyedRequestsPerMinute) return false;
      this.lastKeyedRequestAt = now;
      this.keyedRequestTimes.push(now);
      return true;
    } finally {
      release();
    }
  }

  async #refreshPopular() {
    const apiKey = this.#apiKey();
    if (!apiKey || !apiKey.startsWith('odb_')) {
      this.lastError = apiKey ? 'The saved OllamaDB key should start with odb_.' : null;
      return this.#status();
    }
    this.lastCheckedAt = new Date(this.now()).toISOString();

    // /meta is public. It lets the cache report upstream freshness without
    // spending a keyed request or treating catalog dates as model digests.
    let meta = null;
    try { meta = await this.#request('/meta'); } catch {}
    const upstreamUpdatedAt = extractUpdatedAt(meta);
    if (upstreamUpdatedAt) this.catalogUpdatedAt = upstreamUpdatedAt;

    if (!await this.#acquireKeyedRequestSlot()) {
      await this.#persist();
      return this.#status();
    }
    const params = new URLSearchParams({
      sort_by: 'pulls',
      order: 'desc',
      limit: String(MAX_POPULAR_MODELS),
    });
    const payload = await this.#request('/models?' + params.toString(), { apiKey });
    const popularModels = extractModels(payload).slice(0, MAX_POPULAR_MODELS);
    if (!popularModels.length && Number(payload.total_count) !== 0) {
      throw new Error('OllamaDB returned no valid popular model records');
    }
    this.popularModels = popularModels;
    this.lastError = null;

    // A second bounded index gives newly published models a chance to appear
    // before popularity counts catch up. Preserve the previous recent index if
    // this optional request fails; the popular index remains usable.
    if (await this.#acquireKeyedRequestSlot()) {
      try {
        const recentParams = new URLSearchParams({
          sort_by: 'last_updated',
          order: 'desc',
          limit: String(MAX_RECENT_MODELS),
        });
        const recentPayload = await this.#request('/models?' + recentParams.toString(), { apiKey });
        const recentModels = extractModels(recentPayload).slice(0, MAX_RECENT_MODELS);
        if (recentModels.length || Number(recentPayload.total_count) === 0) {
          this.recentModels = recentModels;
        } else {
          throw new Error('OllamaDB returned no valid recently updated model records');
        }
      } catch (error) {
        this.lastError = 'Popular models refreshed; recent-model refresh failed: ' + sanitizeError(error);
      }
    }

    this.catalogRevision += 1;
    this.lastRefreshedAt = new Date(this.now()).toISOString();
    const responseUpdatedAt = extractUpdatedAt(payload);
    if (responseUpdatedAt) this.catalogUpdatedAt = responseUpdatedAt;
    await this.#persist();
    return this.#status();
  }

  async search(query) {
    const search = typeof query === 'string' ? query.trim().slice(0, 100) : '';
    const local = this.#findCachedModels(search);
    if (search.length < 2) {
      return { search, models: local.slice(0, 12), source: 'cache', refreshing: false, status: this.#status() };
    }

    const key = search.toLowerCase();
    const cached = this.searches[key];
    const cachedAt = cached?.saved_at ? Date.parse(cached.saved_at) : 0;
    const cacheFresh = Array.isArray(cached?.models) && Number.isFinite(cachedAt) &&
      Number.isSafeInteger(cached.catalog_revision) &&
      cached.catalog_revision === this.catalogRevision &&
      this.now() - cachedAt < this.searchTtlMs;
    const apiKey = this.#apiKey();
    if (!apiKey || !apiKey.startsWith('odb_') || cacheFresh) {
      return {
        search,
        models: searchManagedModelCatalog(this.#mergeModels(cached?.models || [], local), search, 25),
        source: cacheFresh ? 'cache' : (local.length ? 'cache' : 'none'),
        refreshing: false,
        status: this.#status(),
      };
    }

    if (!await this.#acquireKeyedRequestSlot()) {
      return {
        search,
        models: searchManagedModelCatalog(this.#mergeModels(cached?.models || [], local), search, 25),
        source: 'cache',
        refreshing: false,
        rate_limited: true,
        status: this.#status(),
      };
    }

    try {
      const params = new URLSearchParams({
        search,
        limit: String(MAX_MODELS_PER_SEARCH),
        sort_by: 'pulls',
        order: 'desc',
      });
      const payload = await this.#request('/models?' + params.toString(), { apiKey });
      const remote = extractModels(payload).slice(0, MAX_MODELS_PER_SEARCH);
      if (!remote.length && Number(payload.total_count) > 0) {
        throw new Error('OllamaDB returned no valid model records for this search');
      }
      this.searches[key] = {
        saved_at: new Date(this.now()).toISOString(),
        catalog_revision: this.catalogRevision,
        models: remote,
      };
      const keys = Object.keys(this.searches);
      while (keys.length > MAX_SEARCHES) delete this.searches[keys.shift()];
      this.lastError = null;
      await this.#persist();
      return {
        search,
        models: searchManagedModelCatalog(this.#mergeModels(remote, local), search, 25),
        source: 'cache+ollamadb',
        refreshing: false,
        status: this.#status(),
      };
    } catch (error) {
      this.lastError = sanitizeError(error);
      return {
        search,
        models: searchManagedModelCatalog(this.#mergeModels(cached?.models || [], local), search, 25),
        source: 'cache',
        refreshing: false,
        error: this.lastError,
        status: this.#status(),
      };
    }
  }

  #findCachedModels(query) {
    const models = [...this.popularModels, ...this.recentModels];
    for (const entry of Object.values(this.searches)) {
      if (Array.isArray(entry?.models)) models.push(...entry.models);
    }
    const unique = this.#mergeModels([], models);
    return query ? unique.filter(model => matchesQuery(model, query)) : unique;
  }

  #mergeModels(first, second) {
    const unique = new Map();
    for (const model of [...first, ...second]) {
      const normalized = normalizeOllamaDbModel(model);
      if (normalized) unique.set(normalized.identifier.toLowerCase(), normalized);
    }
    return [...unique.values()];
  }

  async #persist() {
    if (!this.cachePath) return;
    const snapshot = JSON.stringify({
      version: CACHE_VERSION,
      popular_models: this.popularModels.slice(0, MAX_POPULAR_MODELS),
      recent_models: this.recentModels.slice(0, MAX_RECENT_MODELS),
      searches: this.searches,
      catalog_updated_at: this.catalogUpdatedAt,
      catalog_revision: this.catalogRevision,
      last_refreshed_at: this.lastRefreshedAt,
      last_checked_at: this.lastCheckedAt,
    });
    if (Buffer.byteLength(snapshot, 'utf8') > MAX_CACHE_BYTES) {
      // Recent query results are expendable; keep the bounded popular index.
      this.searches = Object.create(null);
      return this.#persist();
    }
    this.persistPromise = this.persistPromise.catch(() => {}).then(async () => {
      await mkdir(dirname(this.cachePath), { recursive: true, mode: 0o700 });
      const temporaryPath = this.cachePath + '.' + process.pid + '.' + randomBytes(5).toString('hex') + '.tmp';
      await writeFile(temporaryPath, snapshot, { encoding: 'utf8', mode: 0o600 });
      await rename(temporaryPath, this.cachePath);
    });
    await this.persistPromise;
  }
}
