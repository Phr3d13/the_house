import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Opt-in structured diagnostics for House.
 *
 * Never pass prompt bodies, memory text, credentials, image payloads, or raw
 * provider requests to this logger. The sanitizer is a final safety net, not
 * permission to log private content.
 */
const SECRET_KEY = /(prompt|content|memory($|_(text|content|body|value))|image($|_(bytes|payload|data|url))|token|secret|password|credential|authorization|cookie|api.?key|data.?url|payload|body|error_message|^message$|message_(text|body|content))/i;

function clean(value, key = '', depth = 0) {
  if (SECRET_KEY.test(key)) return '[redacted]';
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

class HouseDebugLogger {
  constructor() {
    this.enabled = false;
    this.categories = null;
    this.context = new AsyncLocalStorage();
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

  log(category, event, details = {}, level = 'info') {
    const normalizedCategory = String(category || 'house');
    if (!this.isCategoryEnabled(normalizedCategory)) return;
    const record = {
      ...clean(details),
      ...(this.context.getStore() || {}),
      timestamp: new Date().toISOString(),
      level,
      category: normalizedCategory,
      event: String(event || 'event'),
    };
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
