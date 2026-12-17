import { RESIDENT_MUTATING_CAPABILITIES } from '../security/resident-capabilities.js';

export const AGENCY_ACTION_LIMIT_CODE = 'AGENCY_ACTION_LIMIT_REACHED';
export const AGENCY_ACTION_LIMIT_REASON = 'agency_action_limit_reached';
export const AGENCY_ACTION_LIMIT_MESSAGE =
  'This agency cycle has reached its permitted action limit.';

const READ_ONLY_MUTATION_ACTIONS = new Map([
  ['house_manage_intention', new Set(['list'])],
  ['house_manage_desire', new Set(['list'])],
  ['house_manage_interrupted_work', new Set(['list'])],
  ['house_maintain_residents', new Set(['overview', 'inspect'])],
  ['house_manage_memory_tags', new Set(['list'])],
  ['house_social_profile', new Set(['get', 'discover'])],
  ['house_social_contacts', new Set(['list_contacts', 'list_requests', 'list_blocks'])],
  ['house_social_messages', new Set(['get_preferences', 'list_requests', 'list_conversations', 'list_messages'])],
]);

/**
 * The same mutation-budget classification is used by native and SDK tool
 * execution. Listing actions are observations, not mutation attempts.
 */
export function isMutatingResidentCapabilityInvocation(capability, args = {}) {
  if (!RESIDENT_MUTATING_CAPABILITIES.includes(capability)) return false;
  return !READ_ONLY_MUTATION_ACTIONS.get(capability)?.has(args.action);
}

/**
 * A budget rejection happens before the capability executor is entered.
 * Preserve that fact in every runtime's normal tool-result envelope.
 */
export function createAgencyActionLimitRejection() {
  return {
    success: false,
    code: AGENCY_ACTION_LIMIT_CODE,
    reason: AGENCY_ACTION_LIMIT_REASON,
    error: AGENCY_ACTION_LIMIT_MESSAGE,
    not_executed: true,
  };
}

function readResult(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value !== 'string') return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Recognize the exact pre-metadata action-limit response written by older
 * builds. This is intentionally narrow: other failed mutations remain
 * uncertain unless their own durable evidence proves otherwise.
 */
export function isAgencyActionLimitRejection(call) {
  if (!call || typeof call !== 'object' || call.status === 'succeeded') return false;
  const result = readResult(call.result);
  return result.code === AGENCY_ACTION_LIMIT_CODE ||
    result.reason === AGENCY_ACTION_LIMIT_REASON ||
    result.error === AGENCY_ACTION_LIMIT_MESSAGE ||
    call.error === AGENCY_ACTION_LIMIT_MESSAGE;
}
