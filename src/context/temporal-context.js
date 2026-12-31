const DEFAULT_TIME_ZONE = (() => {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; }
  catch { return 'UTC'; }
})();

export function resolveHouseTimeZone(value = undefined) {
  const timeZone = typeof value === 'string' && value.trim() ? value.trim() : DEFAULT_TIME_ZONE;
  if (timeZone.length > 100 || /[\0\r\n]/.test(timeZone)) {
    throw new TypeError('House time zone must be a valid IANA time-zone identifier');
  }
  try { new Intl.DateTimeFormat('en-US', { timeZone: timeZone }).format(new Date(0)); }
  catch { throw new TypeError('House time zone must be a valid IANA time-zone identifier'); }
  return timeZone;
}

function parts(date, timeZone, options) {
  return Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: timeZone, ...options })
    .formatToParts(date).filter(part => part.type !== 'literal').map(part => [part.type, part.value]));
}

export function normalizeHouseTimestamp(value) {
  if (typeof value !== 'string') return value ?? null;
  // SQLite CURRENT_TIMESTAMP values are UTC but have neither a T separator nor
  // an offset. Make that convention explicit only at the model-facing boundary.
  const trimmed = value.trim();
  const sqliteUtc = trimmed.match(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}(?:\.\d+)?)$/);
  if (sqliteUtc) return sqliteUtc[1] + 'T' + sqliteUtc[2] + 'Z';
  const naiveIsoUtc = trimmed.match(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?$/);
  if (naiveIsoUtc) return trimmed + 'Z';
  return value;
}

export function createHouseTemporalContext({ now = new Date(), timeZone = undefined } = {}) {
  const instant = now instanceof Date ? new Date(now.getTime()) : new Date(now);
  if (!Number.isFinite(instant.getTime())) throw new TypeError('House temporal context requires a valid current instant');
  const zone = resolveHouseTimeZone(timeZone);
  const date = parts(instant, zone, { year: 'numeric', month: '2-digit', day: '2-digit' });
  const time = parts(instant, zone, { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
  const year = Number(date.year);
  const month = Number(date.month);
  const day = Number(date.day);
  const localDate = date.year + '-' + date.month + '-' + date.day;
  const localTime = time.hour + ':' + time.minute + ':' + time.second;
  const monthName = new Intl.DateTimeFormat('en-US', { timeZone: zone, month: 'long' }).format(instant);
  const weekday = new Intl.DateTimeFormat('en-US', { timeZone: zone, weekday: 'long' }).format(instant);
  const monthEndDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const timeZoneName = parts(instant, zone, { timeZoneName: 'long' }).timeZoneName || zone;
  return Object.freeze({
    timestamp_utc: instant.toISOString(),
    time_zone: zone,
    time_zone_name: timeZoneName,
    local_date: localDate,
    local_time: localTime,
    local_datetime: localDate + ' ' + localTime,
    date_display: weekday + ', ' + monthName + ' ' + day + ', ' + year,
    weekday: weekday,
    current_month_name: monthName,
    current_month_number: month,
    current_year: year,
    current_month_status: 'in_progress',
    current_month_start: date.year + '-' + date.month + '-01',
    current_month_end: date.year + '-' + date.month + '-' + String(monthEndDay).padStart(2, '0'),
    days_remaining_in_month: monthEndDay - day,
  });
}

export function buildHouseTemporalGuidance(temporalContext) {
  if (!temporalContext || typeof temporalContext.local_date !== 'string') return '';
  return [
    'AUTHORITATIVE HOUSE PRESENT — TEMPORAL GROUNDING:',
    'House current local date is ' + (temporalContext.date_display || temporalContext.local_date) +
      '; the local time is ' + (temporalContext.local_time || 'not available') + ' in ' +
      (temporalContext.time_zone || 'the configured House time zone') + '.',
    'The canonical current instant is ' + (temporalContext.timestamp_utc || 'not available') +
      ' UTC. Treat this House clock as the authoritative present; never infer today from conversation summaries, the oldest visible message, memories, tool history, or event timestamps.',
    'The current calendar month, ' + (temporalContext.current_month_name || 'current month') + ' ' +
      (temporalContext.current_year || '') + ', is still in progress. Dates earlier than today but in this same month are earlier this month, not last month, not a prior month, and not evidence that the entire month has elapsed.',
    'Distinguish elapsed days from elapsed months and years. A future date later in the current month is upcoming. A date before today in the current month is earlier this month. Use last month or last year only when the calendar month or year has actually changed relative to the House clock.',
    'Treat conversation start timestamps as the date a thread began, not as the present. Summaries and remembered experiences describe historical events; compare their timestamps to the authoritative House present before choosing past, present, or future language. Do not describe an event as "back in" the current month when that month is still in progress; prefer "earlier this month".',
    'For work continuity, keep separate the source-message timestamp (when a request was made), accepted_at (when a resident chose to accept it), work-item created_at/updated_at (when House queued or changed its lifecycle record), and the authoritative current House instant. An old source message can originate a still-active accepted commitment, but it is not current speech. Determine whether work remains active from the latest work-item/intention status and next_action, not merely from the age of the source message or by replaying its original instructions as though newly spoken.',
    'When human_temporal_context is present, it is the authenticated current human speaker\'s local clock for conversational references such as "my time" or "where I am". It describes the same current instant in that human\'s time zone; it does not replace the authoritative House clock and must never be used for House operations, autonomy, or Dreaming. Do not infer a human\'s local time zone when this context is absent.',
  ].join(' ');
}
