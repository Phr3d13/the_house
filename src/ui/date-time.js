let activeTimeZone = null;

export function getBrowserTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

export function setHouseUiTimeZone(value = null) {
  if (value === null || value === undefined || value === "") {
    activeTimeZone = null;
    return activeTimeZone;
  }
  if (typeof value !== "string" || value.length > 100 || /[\0\r\n]/.test(value)) {
    throw new TypeError("A valid IANA time-zone identifier is required");
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value }).format(new Date(0));
  } catch {
    throw new TypeError("A valid IANA time-zone identifier is required");
  }
  activeTimeZone = value;
  return activeTimeZone;
}

export function parseHouseUiTimestamp(value) {
  if (value instanceof Date) return value;
  if (typeof value !== "string" && typeof value !== "number") return null;
  let normalized = value;
  if (typeof value === "string") {
    const trimmed = value.trim();
    const sqliteUtc = trimmed.match(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}(?:\.\d+)?)$/);
    if (sqliteUtc) normalized = sqliteUtc[1] + "T" + sqliteUtc[2] + "Z";
    else if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(trimmed)) normalized = trimmed + "Z";
  }
  const date = new Date(normalized);
  return Number.isFinite(date.getTime()) ? date : null;
}

function formatWithOptions(value, options) {
  const date = parseHouseUiTimestamp(value);
  if (!date) return "Date unavailable";
  const formatOptions = { ...options };
  if (activeTimeZone) formatOptions.timeZone = activeTimeZone;
  return new Intl.DateTimeFormat(undefined, formatOptions).format(date);
}

export function formatHouseUiDateTime(value) {
  return formatWithOptions(value, { dateStyle: "medium", timeStyle: "short" });
}

export function formatHouseUiMessageTime(value) {
  const formatted = formatWithOptions(value, {
    month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
  });
  return formatted === "Date unavailable" ? "" : formatted;
}

export function formatHouseUiDate(value) {
  return formatWithOptions(value, { dateStyle: "medium" });
}

export function formatHouseUiTime(value) {
  return formatWithOptions(value, { timeStyle: "short" });
}
