/**
 * Returns actionable interrupted checkpoints for the generic recovery flow.
 *
 * Work-run checkpoints have their own owner/resident workflow, and a checkpoint
 * already used to create a continuation is historical evidence, not pending
 * recovery work. Keep this policy shared by the owner API and resident tool.
 */
export function listResidentInterruptedWorkCheckpoints(
  storage,
  residentId,
  lifecycle,
  { limit = 20, offset = 0 } = {},
) {
  if (typeof storage?.listWorkCheckpoints !== 'function') return [];

  const boundedLimit = Number.isInteger(limit) ? Math.max(1, Math.min(limit, 500)) : 20;
  const boundedOffset = Number.isInteger(offset) ? Math.max(0, Math.min(offset, 1_000_000)) : 0;
  const end = boundedOffset + boundedLimit;
  const recoveredIds = new Set(
    Array.isArray(lifecycle?.recovered_checkpoint_ids)
      ? lifecycle.recovered_checkpoint_ids.filter(value => typeof value === 'string')
      : [],
  );
  const items = Array.isArray(lifecycle?.items) ? lifecycle.items : [];
  const workItemsById = new Map(items.map(item => [item.id, item]));
  const continuationCheckpointIds = new Set(items
    .map(item => item?.payload?.recovery_checkpoint_id)
    .filter(value => typeof value === 'string' && value));
  const results = [];
  const pageSize = 500;
  let rawOffset = 0;

  while (results.length < end) {
    const page = storage.listWorkCheckpoints(residentId, {
      status: 'interrupted',
      limit: pageSize,
      offset: rawOffset,
      exclude_recovered: true,
      exclude_work_runs: true,
    });
    if (!Array.isArray(page) || page.length === 0) break;

    for (const checkpoint of page) {
      if (!checkpoint || typeof checkpoint.id !== 'string') continue;
      if (checkpoint.recovery_continuation_id ||
          recoveredIds.has(checkpoint.id) ||
          continuationCheckpointIds.has(checkpoint.id)) continue;

      const sourceItem = workItemsById.get(checkpoint.work_item_id);
      const workRunId = checkpoint.work_run_id ||
        sourceItem?.payload?.work_run_id ||
        (sourceItem?.type === 'work_run' ? sourceItem.source_id : null);
      if (workRunId) continue;

      results.push(checkpoint);
      if (results.length >= end) return results.slice(boundedOffset, end);
    }

    if (page.length < pageSize) break;
    rawOffset += page.length;
  }

  return results.slice(boundedOffset, end);
}
