import test from "node:test";
import assert from "node:assert/strict";
import {
  getBrowserTimeZone,
  setHouseUiTimeZone,
  formatHouseUiDateTime,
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
