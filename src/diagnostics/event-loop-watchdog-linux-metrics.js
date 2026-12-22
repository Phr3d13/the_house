const THREAD_CPU_TICK_FIELDS = ['user_ticks', 'system_ticks'];
const PROCESS_IO_COUNTER_FIELDS = [
  'rchar',
  'wchar',
  'syscr',
  'syscw',
  'read_bytes',
  'write_bytes',
  'cancelled_write_bytes',
];

/**
 * Parse /proc/<pid>/task/<pid>/stat for the main thread's CPU counters.
 * The comm field is parenthesized but may itself contain spaces or ')',
 * so the remaining fields must be located after the final closing ')'.
 */
export function parseLinuxMainThreadStat(content) {
  if (typeof content !== 'string') return null;
  const closingParen = content.lastIndexOf(')');
  if (closingParen < 0) return null;

  const fields = content.slice(closingParen + 1).trim().split(/\s+/);
  if (fields.length < 13) return null;

  const userTicks = Number(fields[11]);
  const systemTicks = Number(fields[12]);
  if (!Number.isSafeInteger(userTicks) || userTicks < 0
    || !Number.isSafeInteger(systemTicks) || systemTicks < 0) {
    return null;
  }

  return {
    user_ticks: userTicks,
    system_ticks: systemTicks,
  };
}

/** Parse the numeric counters exposed by /proc/<pid>/io. */
export function parseLinuxProcessIo(content) {
  if (typeof content !== 'string') return null;
  const allowed = new Set(PROCESS_IO_COUNTER_FIELDS);
  const counters = {};

  for (const line of content.split('\n')) {
    const match = line.trim().match(/^([a-z_]+):\s*(\d+)$/);
    if (!match || !allowed.has(match[1])) continue;
    const value = Number(match[2]);
    if (Number.isSafeInteger(value) && value >= 0) {
      counters[match[1]] = value;
    }
  }

  return Object.keys(counters).length ? counters : null;
}

function calculateCounterDelta(start, end, fields) {
  if (!start || !end) return null;
  const delta = {};
  for (const field of fields) {
    const before = start[field];
    const after = end[field];
    if (Number.isSafeInteger(before) && Number.isSafeInteger(after) && after >= before) {
      delta[field] = after - before;
    }
  }
  return Object.keys(delta).length ? delta : null;
}

/**
 * Return process resource-counter changes between a stall's detection and
 * recovery snapshots. Values stay in kernel ticks/counters to avoid assuming
 * a particular Linux clock-tick frequency.
 */
export function calculateLinuxStallResourceDelta(startSnapshot, endSnapshot) {
  return {
    main_thread_cpu_ticks: calculateCounterDelta(
      startSnapshot?.main_thread_cpu_ticks,
      endSnapshot?.main_thread_cpu_ticks,
      THREAD_CPU_TICK_FIELDS,
    ),
    process_io_counters: calculateCounterDelta(
      startSnapshot?.process_io_counters,
      endSnapshot?.process_io_counters,
      PROCESS_IO_COUNTER_FIELDS,
    ),
  };
}
