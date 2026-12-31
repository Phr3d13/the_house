import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildHouseTemporalGuidance,
  createHouseTemporalContext,
  normalizeHouseTimestamp,
  resolveHouseTimeZone,
} from '../src/context/temporal-context.js';

test('temporal guidance distinguishes historical request time from accepted work and current time', () => {
  const context = createHouseTemporalContext({
    now: new Date('2026-12-29T21:00:00.000Z'),
    timeZone: 'America/New_York',
  });
  const guidance = buildHouseTemporalGuidance(context);
  assert.match(guidance, /source-message timestamp/);
  assert.match(guidance, /accepted_at/);
  assert.match(guidance, /work-item created_at\/updated_at/);
  assert.match(guidance, /latest work-item\/intention status and next_action/);
  assert.match(guidance, /not current speech/);
});


test('House clock anchors current December independently from older thread history', () => {
  const context = createHouseTemporalContext({
    now: new Date('2026-12-20T21:00:00.000Z'),
    timeZone: 'America/New_York',
  });
  assert.equal(context.timestamp_utc, '2026-12-20T21:00:00.000Z');
  assert.equal(context.local_date, '2026-12-20');
  assert.equal(context.local_time, '16:00:00');
  assert.equal(context.date_display, 'Sunday, December 20, 2026');
  assert.equal(context.current_month_name, 'December');
  assert.equal(context.current_month_status, 'in_progress');
  assert.equal(context.current_month_start, '2026-12-01');
  assert.equal(context.current_month_end, '2026-12-31');
  assert.equal(context.days_remaining_in_month, 11);
  assert.match(buildHouseTemporalGuidance(context), /earlier this month/);
  assert.match(buildHouseTemporalGuidance(context), /conversation start timestamps.*not as the present/i);
  assert.match(buildHouseTemporalGuidance(context), /human_temporal_context.*authenticated current human speaker/i);
  assert.match(buildHouseTemporalGuidance(context), /does not replace the authoritative House clock/i);
});

test('House and human clocks describe one instant in independent local time zones', () => {
  const now = '2026-12-20T21:00:00.000Z';
  const house = createHouseTemporalContext({ now, timeZone: 'America/New_York' });
  const human = createHouseTemporalContext({ now: house.timestamp_utc, timeZone: 'Europe/London' });
  assert.equal(house.timestamp_utc, human.timestamp_utc);
  assert.equal(house.local_time, '16:00:00');
  assert.equal(human.local_time, '21:00:00');
  assert.equal(house.time_zone, 'America/New_York');
  assert.equal(human.time_zone, 'Europe/London');
});

test('House clock handles local dates that differ from UTC around New Year', () => {
  const context = createHouseTemporalContext({
    now: new Date('2027-01-01T02:00:00.000Z'),
    timeZone: 'America/New_York',
  });
  assert.equal(context.local_date, '2026-12-31');
  assert.equal(context.current_month_name, 'December');
  assert.equal(context.current_year, 2026);
  assert.equal(context.current_month_status, 'in_progress');
});

test('House clock distinguishes a new local month and leap-year month length', () => {
  const context = createHouseTemporalContext({
    now: new Date('2028-03-01T05:30:00.000Z'),
    timeZone: 'America/New_York',
  });
  assert.equal(context.local_date, '2028-03-01');
  assert.equal(context.current_month_name, 'March');
  assert.equal(context.current_month_end, '2028-03-31');
  assert.equal(context.days_remaining_in_month, 30);
});

test('model-facing SQLite timestamps are explicitly marked UTC without altering offset timestamps', () => {
  assert.equal(normalizeHouseTimestamp('2026-12-20 04:04:00'), '2026-12-20T04:04:00Z');
  assert.equal(normalizeHouseTimestamp('2026-12-20 04:04:00.123'), '2026-12-20T04:04:00.123Z');
  assert.equal(normalizeHouseTimestamp('2026-12-20T04:04:00'), '2026-12-20T04:04:00Z');
  assert.equal(normalizeHouseTimestamp('2026-12-20T04:04:00.123'), '2026-12-20T04:04:00.123Z');
  assert.equal(normalizeHouseTimestamp('2026-12-20T04:04:00.000Z'), '2026-12-20T04:04:00.000Z');
  assert.equal(normalizeHouseTimestamp('2026-12-20T04:04:00-05:00'), '2026-12-20T04:04:00-05:00');
});

test('House accepts valid IANA zones and rejects unknown zones', () => {
  assert.equal(resolveHouseTimeZone('America/New_York'), 'America/New_York');
  assert.throws(() => resolveHouseTimeZone('Not/A_Real_Zone'), /valid IANA/);
  assert.throws(() => createHouseTemporalContext({ now: 'not a date', timeZone: 'UTC' }), /valid current instant/);
});
