/**
 * Translate House capability authorization decisions into the Letta SDK's
 * approval callback protocol. Authorization itself remains House-owned.
 */
export function createLettaToolApprovalCallback(authorizeHouseTool) {
  if (typeof authorizeHouseTool !== 'function') {
    throw new TypeError('A House tool authorization callback is required');
  }

  return async function canUseLettaTool(toolName) {
    const decision = await authorizeHouseTool(toolName);
    if (decision?.allowed === true) return { behavior: 'allow' };
    return {
      behavior: 'deny',
      message: typeof decision?.message === 'string'
        ? decision.message
        : 'The House did not authorize this resident capability.',
    };
  };
}
