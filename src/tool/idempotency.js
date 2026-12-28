/**
 * House capability retry/idempotency contract.
 *
 * This module describes the safety class of each House-owned capability. It
 * does not implement retries or make mutations idempotent. The canonical
 * execution identity is the existing (turn_id, call_id) pair in the durable
 * capability journal.
 */

const REPEATABLE_READ = Object.freeze({
  effect_class: 'read_only',
  repeatability: 'safe_to_repeat',
  retry_requires_owner_review: false,
  automatic_retry: false,
  rationale: 'Reads House state or runtime metadata without changing it.',
});

const HOUSE_MUTATION = Object.freeze({
  effect_class: 'house_mutation',
  repeatability: 'not_assumed',
  retry_requires_owner_review: true,
  idempotency_key_required_for_future_retry: true,
  automatic_retry: false,
  rationale: 'Changes House-owned state; duplicate execution may create or overwrite records.',
});

const HOUSE_MUTATION_WITH_TURN_DECISION = Object.freeze({
  ...HOUSE_MUTATION,
  recovery_contract: 'turn_stamped_decision',
});
const HOUSE_MUTATION_WITH_LIFECYCLE_MARKER = Object.freeze({
  ...HOUSE_MUTATION,
  recovery_contract: 'lifecycle_continuation_marker',
});
const HOUSE_MUTATION_WITH_ATOMIC_RECEIPT = Object.freeze({
  ...HOUSE_MUTATION,
  recovery_contract: 'atomic_effect_receipt',
});
const HOUSE_CONFIGURATION = Object.freeze({
  effect_class: 'house_configuration',
  repeatability: 'idempotent_configuration',
  retry_requires_owner_review: false,
  automatic_retry: false,
  rationale: 'Changes resident tool inventory as idempotent House configuration; it does not invoke a resident-domain capability.',
});

export const RESIDENT_CAPABILITY_EXECUTION_POLICIES = Object.freeze({
  house_datetime: REPEATABLE_READ,
  house_system_info: REPEATABLE_READ,
  house_system_resources: REPEATABLE_READ,
  house_model_inventory: REPEATABLE_READ,
  house_model_store_triage: REPEATABLE_READ,
  house_process_snapshot: REPEATABLE_READ,
  house_list_goals: REPEATABLE_READ,
  house_list_tasks: REPEATABLE_READ,
  house_list_checkpoints: REPEATABLE_READ,
  house_list_work_runs: REPEATABLE_READ,
  house_inspect_work_run: REPEATABLE_READ,
  house_list_capabilities: REPEATABLE_READ,
  house_steward: HOUSE_MUTATION,
  house_librarian: HOUSE_MUTATION,
  house_library_reader: HOUSE_MUTATION,
  house_save_scratch: HOUSE_MUTATION,
  house_update_scratch: HOUSE_MUTATION,
  house_delete_scratch: HOUSE_MUTATION,
  house_create_document: HOUSE_MUTATION,
  house_update_document: HOUSE_MUTATION,
  house_delete_document: HOUSE_MUTATION,
  house_publish_to_house_space: HOUSE_MUTATION,
  house_restore_item_version: HOUSE_MUTATION,
  house_list_scratch: REPEATABLE_READ,
  house_search_scratch: REPEATABLE_READ,
  house_list_documents: REPEATABLE_READ,
  house_read_document: REPEATABLE_READ,
  house_item_history: REPEATABLE_READ,
  house_search_documents: REPEATABLE_READ,
  house_list_memories: REPEATABLE_READ,
  house_search_memories: REPEATABLE_READ,
  house_search_experiences: REPEATABLE_READ,
  house_list_tool_history: REPEATABLE_READ,
  house_read_tool_call: REPEATABLE_READ,
  house_record_tool_learning: HOUSE_MUTATION,
  house_list_recovery_operations: REPEATABLE_READ,
  house_inspect_recovery_operation: REPEATABLE_READ,
  house_list_autonomy_sessions: REPEATABLE_READ,
  house_read_autonomy_session: REPEATABLE_READ,
  house_list_dreaming_sessions: REPEATABLE_READ,
  house_read_dreaming_session: REPEATABLE_READ,
  house_web_search: REPEATABLE_READ,
  house_web_read: REPEATABLE_READ,
  house_knowyourmeme: REPEATABLE_READ,
  house_workspace_list: REPEATABLE_READ,
  house_workspace_read: REPEATABLE_READ,
  house_workspace_read_image: REPEATABLE_READ,
  house_workspace_search: REPEATABLE_READ,
  house_list_recent_changes: REPEATABLE_READ,

  house_create_goal: HOUSE_MUTATION,
  house_workspace_write: HOUSE_MUTATION,
  house_workspace_write_markdown: HOUSE_MUTATION,
  house_developer: HOUSE_MUTATION, 
  house_create_task: HOUSE_MUTATION,
  house_update_task: HOUSE_MUTATION,
  house_create_checkpoint: HOUSE_MUTATION,
  house_update_checkpoint: HOUSE_MUTATION_WITH_ATOMIC_RECEIPT,
  house_manage_intention: HOUSE_MUTATION_WITH_TURN_DECISION,
  house_manage_interrupted_work: HOUSE_MUTATION_WITH_LIFECYCLE_MARKER,
  house_doctor: HOUSE_MUTATION,
  house_resolve_recovery_operation: HOUSE_MUTATION,
  house_resolve_provider_outcome: HOUSE_MUTATION,
  house_manage_desire: HOUSE_MUTATION,
  house_rest: HOUSE_MUTATION,
  house_start_work_run: HOUSE_MUTATION,
  house_manage_work_run: HOUSE_MUTATION,
  house_propose_tool: HOUSE_MUTATION,
  house_propose_color_palette: HOUSE_MUTATION,
  house_save_memory: HOUSE_MUTATION,
  house_update_memory: HOUSE_MUTATION,
  house_dispute_memory: HOUSE_MUTATION,
  house_archive_memory: HOUSE_MUTATION,
  house_delete_memory: HOUSE_MUTATION,
  house_restore_memory: HOUSE_MUTATION,
  house_read_memory_history: REPEATABLE_READ,
  house_link_memories: HOUSE_MUTATION,
  house_retract_memory_link: HOUSE_MUTATION,
  house_list_memory_links: REPEATABLE_READ,
  // This capability also has a read-only "list" action; classify the capability
  // conservatively as a mutation so a future retry can never assume safety.
  house_manage_memory_tags: HOUSE_MUTATION,
  house_request_model_residency: HOUSE_MUTATION,
  house_request_model_handoff: HOUSE_MUTATION,
  house_return_to_assigned_model: HOUSE_MUTATION,
  house_dream: HOUSE_MUTATION,
  // Social profile and contact tools include consent-changing operations;
  // classify the mixed read/write surface conservatively as a mutation.
  house_social_profile: HOUSE_MUTATION,
  house_social_contacts: HOUSE_MUTATION,
  house_social_messages: HOUSE_MUTATION,
  house_resident_room: HOUSE_MUTATION,
  house_room_conversations: HOUSE_MUTATION,
  house_resident_collaboration: HOUSE_MUTATION,
});

// House-managed infrastructure can participate in the same recovery
// classification without being represented as resident-grantable tools.
const HOUSE_INFRASTRUCTURE_EXECUTION_POLICIES = Object.freeze({
  house_tool_catalog: HOUSE_CONFIGURATION,
});

export function getCapabilityExecutionPolicy(capability) {
  if (typeof capability !== 'string') return null;
  if (Object.hasOwn(RESIDENT_CAPABILITY_EXECUTION_POLICIES, capability)) {
    return RESIDENT_CAPABILITY_EXECUTION_POLICIES[capability];
  }
  return Object.hasOwn(HOUSE_INFRASTRUCTURE_EXECUTION_POLICIES, capability)
    ? HOUSE_INFRASTRUCTURE_EXECUTION_POLICIES[capability]
    : null;
}

const READ_ONLY_CAPABILITY_ACTIONS = new Map([
  ['house_manage_intention', new Set(['list'])],
  ['house_manage_desire', new Set(['list'])],
  ['house_manage_interrupted_work', new Set(['list'])],
  ['house_doctor', new Set(['overview', 'inspect', 'consultation'])],
  ['house_steward', new Set(['overview'])],
  ['house_librarian', new Set(['overview', 'search', 'inspect', 'list_shelves', 'find_duplicates'])],
  ['house_library_reader', new Set(['browse', 'search', 'read', 'list_chapters', 'get_progress', 'list_progress', 'list_bookmarks'])],
  ['house_manage_memory_tags', new Set(['list'])],
  ['house_social_profile', new Set(['get', 'discover'])],
  ['house_social_contacts', new Set(['get_overview', 'list_contacts', 'list_requests', 'list_blocks'])],
  ['house_social_messages', new Set([
    'get_inbox', 'get_preferences', 'list_mutes', 'list_requests', 'list_conversations', 'list_messages',
  ])],
  ['house_resident_room', new Set(['get_overview', 'list_invitations', 'list_membership_events'])],
  ['house_developer', new Set(['list_repositories', 'inspect_repository', 'list_files', 'read_file', 'inspect_branch_diff', 'inspect_pull_request'])],
  ['house_resident_collaboration', new Set(['list', 'inspect'])],
  ['house_room_conversations', new Set([
    'list_invitations', 'list_room_invitations',
    'list_rooms', 'list_room_members', 'list_conversations', 'list_follows', 'read_conversation',
    'record_attention_review',
  ])],
]);

/**
 * Classify read-only actions inside capabilities whose overall surface also
 * contains mutations. This is shared by authorization, mutation budgeting,
 * and interrupted-operation recovery so those paths cannot drift apart.
 */
export function isReadOnlyCapabilityAction(capability, args = {}) {
  return READ_ONLY_CAPABILITY_ACTIONS.get(capability)?.has(args?.action) === true;
}

/**
 * Return the canonical journal identity for one capability attempt.
 * Reusing this pair identifies the same attempt; it does not authorize
 * re-execution or prove that an earlier uncertain attempt had no effect.
 */
export function getCapabilityExecutionIdentity({ turn_id, call_id } = {}) {
  if (typeof turn_id !== 'string' || !turn_id.trim() ||
      typeof call_id !== 'string' || !call_id.trim()) {
    throw new Error('House turn ID and capability call ID are required');
  }
  return Object.freeze({ turn_id, call_id });
}
