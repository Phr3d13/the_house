import test from "node:test";
import assert from "node:assert/strict";
import {
  getBrowserTimeZone,
  setHouseUiTimeZone,
  parseHouseUiTimestamp,
  formatHouseUiDateTime,
  formatHouseUiMessageTime,
  formatHouseUiDate,
  formatHouseUiTime,
} from "../src/ui/date-time.js";

test("browser timestamp formatter interprets SQLite timestamps as UTC before applying account zone", () => {
  setHouseUiTimeZone("America/Los_Angeles");
  const expected = new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium", timeStyle: "short", timeZone: "America/Los_Angeles",
  }).format(new Date("2026-12-20T21:00:00Z"));
  assert.equal(formatHouseUiDateTime("2026-12-20 21:00:00"), expected);
  assert.equal(formatHouseUiDateTime("2026-12-20T21:00:00"), expected);
  assert.equal(formatHouseUiDateTime("2026-12-20T21:00:00Z"), expected);
  assert.equal(formatHouseUiDateTime("2026-12-20T16:00:00-05:00"), expected);
  assert.equal(parseHouseUiTimestamp("2026-12-20 21:00:00")?.toISOString(), "2026-12-20T21:00:00.000Z");
  assert.equal(parseHouseUiTimestamp("2026-12-20T21:00:00")?.toISOString(), "2026-12-20T21:00:00.000Z");
  assert.equal(parseHouseUiTimestamp("2026-12-20T16:00:00-05:00")?.toISOString(), "2026-12-20T21:00:00.000Z");
  const expectedMessageTime = new Intl.DateTimeFormat(undefined, {
    month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
    timeZone: "America/Los_Angeles",
  }).format(new Date("2026-12-20T21:00:00Z"));
  assert.equal(formatHouseUiMessageTime("2026-12-20 21:00:00"), expectedMessageTime);
  assert.equal(formatHouseUiMessageTime("not a timestamp"), "");
});

test("browser timestamp formatter exposes date-only and time-only variants and resets to device zone", () => {
  setHouseUiTimeZone("Europe/London");
  const instant = new Date("2026-12-20T21:00:00Z");
  assert.equal(formatHouseUiDate("2026-12-20 21:00:00"), new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium", timeZone: "Europe/London",
  }).format(instant));
  assert.equal(formatHouseUiTime("2026-12-20 21:00:00"), new Intl.DateTimeFormat(undefined, {
    timeStyle: "short", timeZone: "Europe/London",
  }).format(instant));
  assert.ok(getBrowserTimeZone());
  assert.equal(setHouseUiTimeZone(null), null);
  assert.equal(formatHouseUiDateTime("not a timestamp"), "Date unavailable");
  assert.throws(() => setHouseUiTimeZone("Not/A_Real_Zone"), /valid IANA/);
});

test("IANA time-zone formatting follows daylight-saving transitions", () => {
  setHouseUiTimeZone("America/New_York");
  const before = "2026-03-08T06:30:00Z";
  const after = "2026-03-08T07:30:00Z";
  const expectedBefore = new Intl.DateTimeFormat(undefined, {
    timeStyle: "short", timeZone: "America/New_York",
  }).format(new Date(before));
  const expectedAfter = new Intl.DateTimeFormat(undefined, {
    timeStyle: "short", timeZone: "America/New_York",
  }).format(new Date(after));
  assert.equal(formatHouseUiTime(before), expectedBefore);
  assert.equal(formatHouseUiTime(after), expectedAfter);
  assert.notEqual(expectedBefore, expectedAfter);
});
