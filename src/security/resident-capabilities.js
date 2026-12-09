/**
 * House-owned resident capability identifiers.
 * These names are stable House contracts, not Letta tool IDs.
 */
export const RESIDENT_CAPABILITIES = Object.freeze([
  'house_datetime', 'house_system_info', 'house_list_goals', 'house_create_goal',
  'house_list_tasks', 'house_create_task', 'house_update_task',
  'house_list_checkpoints', 'house_create_checkpoint', 'house_update_checkpoint',
  'house_propose_tool', 'house_list_capabilities',
]);
export function isResidentCapability(value) {
  return typeof value === 'string' && RESIDENT_CAPABILITIES.includes(value);
}
