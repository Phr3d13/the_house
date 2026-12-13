import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Opt-in structured diagnostics for House.
 *
 * Never pass prompt bodies, memory text, credentials, image payloads, or raw
 * provider requests to this logger. The sanitizer is a final safety net, not
 * permission to log private content.
 */
const SECRET_KEY = /(prompt|content|memory($|_(text|content|body|value))|image($|_(bytes|payload|data|url))|observation|token|secret|password|credential|authorization|cookie|api.?key|data.?url|payload|body|error_message|^message$|message_(text|body|content))/i;

// These exact fields contain numeric provider measurements, never prompt text.
// Keep the allowlist narrow and require finite numbers so a string accidentally
// supplied under one of these names is still redacted.
const SAFE_NUMERIC_METRIC_KEYS = new Set([
  'prompt_eval_count',
  'eval_count',
  'total_duration_ns',
  'load_duration_ns',
  'prompt_eval_duration_ns',
  'eval_duration_ns',
  'generation_tps',
]);

function clean(value, key = '', depth = 0) {
  const safeNumericMetric = typeof value === 'number' && Number.isFinite(value) && SAFE_NUMERIC_METRIC_KEYS.has(key);
  if (SECRET_KEY.test(key) && !safeNumericMetric) return '[redacted]';
  if (depth > 5) return '[depth-limited]';
  if (value === null || value === undefined || typeof value === 'boolean' ||
      typeof value === 'number') return value;
  if (typeof value === 'string') {
    return value.length > 300 ? `${value.slice(0, 300)}…[truncated]` : value;
  }
  if (Array.isArray(value)) return value.slice(0, 30).map(item => clean(item, '', depth + 1));
  if (typeof value === 'object') {
    const result = {};
    for (const [childKey, child] of Object.entries(value).slice(0, 60)) {
      result[childKey] = clean(child, childKey, depth + 1);
    }
    return result;
  }
  return String(value);
}

function parseCategories(value) {
  if (Array.isArray(value)) {
    return value.map(item => String(item).trim().toLowerCase()).filter(Boolean);
  }
  if (typeof value !== 'string') return [];
  return value.split(',').map(item => item.trim().toLowerCase()).filter(Boolean);
}

const DEFAULT_RETENTION = Object.freeze({
  maxRecords: 2000,
  maxBytes: 2 * 1024 * 1024,
  ttlMs: 30 * 60 * 1000,
});

class HouseDebugLogger {
  constructor() {
    this.enabled = false;
    this.categories = null;
    this.context = new AsyncLocalStorage();
    this.records = [];
    this.retention = { ...DEFAULT_RETENTION };
    this.retainedBytes = 0;
    const configured = process.env.HOUSE_DEBUG;
    if (configured === '1' || configured === 'true' || configured === '*') {
      this.setEnabled(true);
    } else if (typeof configured === 'string' && configured.trim()) {
      this.setCategories(configured);
    }
  }

  configure(value) {
    if (value === true || value === 1 || value === '1' || value === 'true' || value === '*' || value === 'all') {
      this.setEnabled(true);
      return;
    }
    if (value === false || value === 0 || value === '0' || value === 'false' || value === null || value === undefined || value === '') {
      this.setEnabled(false);
      return;
    }
    this.setCategories(value);
  }

  setEnabled(enabled = true) {
    this.enabled = Boolean(enabled);
    this.categories = null;
  }

  setCategories(categories) {
    const parsed = parseCategories(categories);
    if (parsed.includes('all') || parsed.includes('*')) {
      this.setEnabled(true);
      return;
    }
    this.categories = new Set(parsed);
    this.enabled = this.categories.size > 0;
  }

  isCategoryEnabled(category) {
    if (this.context.getStore()?.diagnostics_force === true) return true;
    if (!this.enabled) return false;
    if (!this.categories) return true;
    return this.categories.has(String(category || 'house').toLowerCase());
  }

  runWithContext(context, operation) {
    if (!context || typeof context !== 'object' || typeof operation !== 'function') {
      throw new TypeError('runWithContext requires context metadata and an operation');
    }
    return this.context.run({ ...(this.context.getStore() || {}), ...context }, operation);
  }

  setRetention(options = {}) {
    const next = {};
    for (const key of Object.keys(DEFAULT_RETENTION)) {
      if (options[key] === undefined) continue;
      const value = Number(options[key]);
      if (!Number.isSafeInteger(value) || value < 1) {
        throw new TypeError(`Diagnostic retention ${key} must be a positive safe integer`);
      }
      next[key] = value;
    }
    this.retention = { ...this.retention, ...next };
    this.pruneRecords();
    return this.getStatus();
  }

  pruneRecords(now = Date.now()) {
    const cutoff = now - this.retention.ttlMs;
    while (this.records.length && (
      Date.parse(this.records[0].record.timestamp) < cutoff ||
      this.records.length > this.retention.maxRecords ||
      this.retainedBytes > this.retention.maxBytes
    )) {
      const removed = this.records.shift();
      this.retainedBytes -= removed.bytes;
    }
  }

  retainRecord(record) {
    // Only correlated turn records are retained. Unscoped startup/server logs
    // remain on stdout but do not consume the trace buffer.
    if (typeof record.trace_id !== 'string' || !record.trace_id) return;
    const serialized = JSON.stringify(record);
    const bytes = Buffer.byteLength(serialized, 'utf8');
    if (bytes > this.retention.maxBytes) return;
    this.records.push({ record: structuredClone(record), bytes, retainedAt: Date.now() });
    this.retainedBytes += bytes;
    this.pruneRecords();
  }

  getTrace(traceId) {
    if (typeof traceId !== 'string' || !traceId.trim()) {
      throw new TypeError('getTrace requires a trace ID');
    }
    this.pruneRecords();
    const records = this.records
      .filter(item => item.record.trace_id === traceId)
      .map(item => structuredClone(item.record));
    if (!records.length) return null;
    return {
      trace_id: traceId,
      record_count: records.length,
      started_at: records[0].timestamp,
      last_event_at: records[records.length - 1].timestamp,
      records,
    };
  }

  getRecentTraces(limit = 20) {
    const boundedLimit = Math.max(1, Math.min(100, Number.isSafeInteger(Number(limit)) ? Number(limit) : 20));
    this.pruneRecords();
    const traces = new Map();
    this.records.forEach((item, index) => {
      const record = item.record;
      let trace = traces.get(record.trace_id);
      if (!trace) {
        trace = {
          trace_id: record.trace_id,
          record_count: 0,
          started_at: record.timestamp,
          last_event_at: record.timestamp,
          last_seen_index: index,
        };
        traces.set(record.trace_id, trace);
      }
      trace.record_count += 1;
      trace.last_event_at = record.timestamp;
      trace.last_seen_index = index;
    });
    return [...traces.values()]
      .sort((left, right) => right.last_seen_index - left.last_seen_index)
      .slice(0, boundedLimit)
      .map(({ last_seen_index, ...trace }) => ({ ...trace }));
  }

  exportTrace(traceId, { pretty = true } = {}) {
    const trace = this.getTrace(traceId);
    return trace ? JSON.stringify(trace, null, pretty ? 2 : 0) : null;
  }

  clearTraces(traceId = null) {
    if (traceId === null) {
      this.records = [];
      this.retainedBytes = 0;
      return 0;
    }
    const before = this.records.length;
    this.records = this.records.filter(item => item.record.trace_id !== traceId);
    const removed = before - this.records.length;
    this.retainedBytes = this.records.reduce((total, item) => total + item.bytes, 0);
    return removed;
  }

  getStatus() {
    this.pruneRecords();
    return {
      enabled: this.enabled,
      categories: this.categories ? [...this.categories] : (this.enabled ? ['all'] : []),
      retained_trace_count: new Set(this.records.map(item => item.record.trace_id)).size,
      retained_record_count: this.records.length,
      retained_bytes: this.retainedBytes,
      retention: { ...this.retention },
    };
  }

  log(category, event, details = {}, level = 'info') {
    const normalizedCategory = String(category || 'house');
    if (!this.isCategoryEnabled(normalizedCategory)) return;
    const scopedContext = this.context.getStore() || {};
    const { diagnostics_force: _diagnosticsForce, ...traceContext } = scopedContext;
    const record = {
      ...clean(details),
      ...traceContext,
      timestamp: new Date().toISOString(),
      level,
      category: normalizedCategory,
      event: String(event || 'event'),
    };
    this.retainRecord(record);
    // Scoped /trace capture stays out of ordinary server output when global diagnostics are off.
    if (scopedContext.diagnostics_force === true && !this.enabled) return;
    const line = `[House debug] ${JSON.stringify(record)}`;
    const output = level === 'error' ? console.error : level === 'warn' ? console.warn : console.info;
    output(line);
  }

  error(category, event, error, details = {}) {
    this.log(category, event, {
      ...details,
      error_name: error?.name || 'Error',
      error_code: error?.code || null,
      error_message: error?.message || String(error),
      retryable: error?.retryable ?? null,
      cancellation_confirmed: error?.cancellationConfirmed ?? null,
    }, 'error');
  }
}

export const houseDebug = new HouseDebugLogger();
