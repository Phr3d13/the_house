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

class HouseDebugLogger {
  constructor() {
    this.enabled = process.env.HOUSE_DEBUG === '1' || process.env.HOUSE_DEBUG === 'true';
  }

  setEnabled(enabled = true) { this.enabled = Boolean(enabled); }

  log(category, event, details = {}, level = 'info') {
    if (!this.enabled) return;
    const record = {
      timestamp: new Date().toISOString(),
      level,
      category: String(category || 'house'),
      event: String(event || 'event'),
      ...clean(details),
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
