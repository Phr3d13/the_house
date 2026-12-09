/**
 * Minimal five-field UTC cron matcher used by House schedules.
 * Supports lists, ranges, wildcards, and positive step values.
 */

function parseField(source, minimum, maximum, { sundayAlias = false } = {}) {
  if (typeof source !== 'string' || !source) throw new Error('Cron field is empty');
  const values = new Set();

  for (const part of source.split(',')) {
    if (!part) throw new Error('Cron list contains an empty item');
    const [base, stepText, ...extra] = part.split('/');
    if (extra.length || (stepText !== undefined && !/^\\d+$/.test(stepText))) {
      throw new Error('Cron step syntax is invalid');
    }
    const step = stepText === undefined ? 1 : Number(stepText);
    if (!Number.isSafeInteger(step) || step < 1) throw new Error('Cron step must be a positive integer');

    let start;
    let end;
    if (base === '*') {
      start = minimum;
      end = maximum;
    } else if (/^\\d+$/.test(base)) {
      start = Number(base);
      // In cron, a stepped single value means that value through the field end.
      end = stepText === undefined ? start : maximum;
    } else {
      const range = base.match(/^(\\d+)-(\\d+)$/);
      if (!range) throw new Error('Cron field value or range is invalid');
      start = Number(range[1]);
      end = Number(range[2]);
    }

    if (start < minimum || start > maximum || end < minimum || end > maximum || start > end) {
      throw new Error('Cron field value is out of range');
    }
    for (let value = start; value <= end; value += step) {
      values.add(sundayAlias && value === 7 ? 0 : value);
    }
  }

  return values;
}

export function isValidCronExpression(expression) {
  try {
    const fields = expression.trim().split(/\\s+/);
    if (fields.length !== 5) return false;
    parseField(fields[0], 0, 59);
    parseField(fields[1], 0, 23);
    parseField(fields[2], 1, 31);
    parseField(fields[3], 1, 12);
    parseField(fields[4], 0, 7, { sundayAlias: true });
    return true;
  } catch {
    return false;
  }
}

export function cronMatchesDate(expression, date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime()) || !isValidCronExpression(expression)) {
    return false;
  }

  const [minuteField, hourField, dayField, monthField, weekdayField] = expression.trim().split(/\\s+/);
  const minute = parseField(minuteField, 0, 59);
  const hour = parseField(hourField, 0, 23);
  const day = parseField(dayField, 1, 31);
  const month = parseField(monthField, 1, 12);
  const weekday = parseField(weekdayField, 0, 7, { sundayAlias: true });

  const dayOfMonth = date.getUTCDate();
  const dayOfWeek = date.getUTCDay();
  const monthOfYear = date.getUTCMonth() + 1;
  const dayRestricted = dayField !== '*';
  const weekdayRestricted = weekdayField !== '*';
  const calendarDayMatches = dayRestricted && weekdayRestricted
    ? day.has(dayOfMonth) || weekday.has(dayOfWeek)
    : day.has(dayOfMonth) && weekday.has(dayOfWeek);

  return minute.has(date.getUTCMinutes()) &&
    hour.has(date.getUTCHours()) &&
    month.has(monthOfYear) &&
    calendarDayMatches;
}
