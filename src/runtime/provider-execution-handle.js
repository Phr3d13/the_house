/**
 * House-owned provider execution handle contract.
 *
 * A provider adapter returns a handle for one execution transport. The handle
 * may be full (turn execution + recovery) or recovery-only (status, confirmed
 * cancellation, and cleanup). Provider protocol fields must be normalized
 * before crossing this boundary.
 */

export async function readExecutionStatus(handle, options = {}) {
  if (typeof handle?.getStatus !== 'function') {
    return { busy: null, operationIds: [] };
  }
  const status = await handle.getStatus(options);
  return {
    busy: status?.busy === true ? true : status?.busy === false ? false : null,
    operationIds: Array.isArray(status?.operationIds)
      ? status.operationIds.filter(id => typeof id === 'string')
      : [],
  };
}

/**
 * True only when the provider explicitly confirms that the operation stopped.
 * A transport interruption or a best-effort abort is not confirmation.
 */
export async function cancelExecutionConfirmed(handle, timeoutMs = 5000) {
  if (typeof handle?.cancel !== 'function') return false;
  try {
    const result = await handle.cancel({ timeoutMs });
    return result === true || result?.confirmed === true;
  } catch {
    return false;
  }
}

/** Best-effort local transport interruption; never proves backend cancellation. */
export async function interruptExecution(handle) {
  if (typeof handle?.interrupt !== 'function') return false;
  try {
    return (await handle.interrupt()) === true;
  } catch {
    return false;
  }
}

/** Await transport cleanup and fail closed when cleanup cannot be confirmed. */
export async function closeExecutionHandle(handle) {
  if (typeof handle?.close !== 'function') return false;
  try {
    return (await handle.close()) !== false;
  } catch {
    return false;
  }
}
