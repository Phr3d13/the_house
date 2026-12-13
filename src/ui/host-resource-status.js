const RESOURCE_MODES = Object.freeze({
  normal: {
    label: "Resource policy: Normal",
    summary: "Optional background work is allowed.",
  },
  constrained: {
    label: "Resource policy: Limited",
    summary: "Optional background work is deferred while capacity recovers. Incoming requests continue.",
  },
  critical: {
    label: "Resource policy: Paused",
    summary: "All new background work is paused to protect host capacity. Incoming requests and safety events continue.",
  },
  unknown: {
    label: "Resource policy: Unknown",
    summary: "Host capacity data is missing, stale, or invalid. Optional background work remains paused.",
  },
});

const REASON_LABELS = Object.freeze({
  memory_capacity_constrained: "Available memory is low.",
  storage_capacity_constrained: "Free storage is low.",
  memory_capacity_critical: "Available memory is critically low.",
  storage_capacity_critical: "Free storage is critically low.",
  critical_recovery_hysteresis: "Waiting for memory and storage recovery headroom.",
  constrained_recovery_hysteresis: "Waiting for additional memory and storage headroom.",
  health_report_unavailable: "No host-health report is available.",
  health_report_stale: "The latest host-health report is stale.",
  health_report_timestamp_invalid: "The host-health report has an invalid timestamp.",
  memory_capacity_unavailable: "Memory capacity data is unavailable.",
  storage_capacity_unavailable: "Storage capacity data is unavailable.",
});

function finiteNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function hasCapacity(primary, fallback) {
  return [primary, fallback].some(candidate => {
    const total = finiteNumber(candidate?.total_bytes);
    const available = finiteNumber(candidate?.available_bytes);
    return total !== null && total > 0 && available !== null && available >= 0 && available <= total;
  });
}

function formatBytes(bytes) {
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const digits = unit >= 2 ? 1 : 0;
  return `${value.toFixed(digits)} ${units[unit]}`;
}

function formatCapacity(primary, fallback) {
  for (const candidate of [primary, fallback]) {
    const total = finiteNumber(candidate?.total_bytes);
    const available = finiteNumber(candidate?.available_bytes);
    if (total === null || total <= 0 || available === null || available < 0 || available > total) continue;
    return `${formatBytes(available)} free / ${formatBytes(total)} total`;
  }
  return "Unavailable";
}

function formatReason(reason) {
  if (typeof reason !== "string" || !reason.trim()) return "";
  return REASON_LABELS[reason] || `${reason.replace(/_/g, " ").replace(/^./, character => character.toUpperCase())}.`;
}

/**
 * Convert the owner-only /health response into display-safe, plain-language
 * fields. Unknown or malformed telemetry never becomes a healthy status.
 */
export function describeHostResourceStatus(payload) {
  const report = payload?.data && typeof payload.data === "object" ? payload.data : null;
  const decision = payload?.resource_governor && typeof payload.resource_governor === "object"
    ? payload.resource_governor : null;
  const reportedMode = decision?.mode;
  const memory = decision?.resources?.memory;
  const storage = decision?.resources?.storage;
  const fallbackMemory = report?.checks?.memory?.capacity;
  const fallbackStorage = report?.checks?.storage?.filesystem;
  const snapshotValid = payload?.success === true && report && decision &&
    Object.hasOwn(RESOURCE_MODES, reportedMode) &&
    hasCapacity(memory, fallbackMemory) && hasCapacity(storage, fallbackStorage);
  const mode = snapshotValid ? reportedMode : "unknown";
  const copy = RESOURCE_MODES[mode];
  const reasons = Array.isArray(decision?.reasons)
    ? [...new Set(decision.reasons.map(formatReason).filter(Boolean))]
    : [];
  if (mode === "unknown" && reasons.length === 0) {
    reasons.push("No fresh owner-authenticated host-health snapshot is available.");
  }
  const updated = typeof report?.captured_at === "string" &&
    Number.isFinite(Date.parse(report.captured_at))
    ? `Last check: ${new Date(report.captured_at).toLocaleTimeString()}`
    : "Last check: unavailable";

  return {
    mode,
    label: copy.label,
    summary: copy.summary,
    memory: formatCapacity(memory, fallbackMemory),
    storage: formatCapacity(storage, fallbackStorage),
    reason: reasons.join(" "),
    updated,
  };
}
