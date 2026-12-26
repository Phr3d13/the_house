/**
 * House-owned resident capability identifiers.
 * These names are stable House contracts, not Letta tool IDs.
 */
export const RESIDENT_CAPABILITIES = Object.freeze([
  'house_datetime', 'house_system_info', 'house_system_resources', 'house_model_inventory', 'house_model_store_triage', 'house_process_snapshot', 'house_request_model_residency',
  'house_request_model_handoff', 'house_return_to_assigned_model',
  'house_workspace_list', 'house_workspace_read', 'house_workspace_read_image', 'house_workspace_search', 'house_list_recent_changes', 'house_workspace_write', 'house_workspace_write_markdown', 'house_developer',
  'house_list_goals', 'house_create_goal', 'house_manage_intention', 'house_manage_desire', 'house_manage_interrupted_work', 'house_doctor', 'house_steward', 'house_librarian', 'house_library_reader', 'house_rest',
  'house_start_work_run', 'house_list_work_runs', 'house_inspect_work_run', 'house_manage_work_run', 'house_list_recovery_operations', 'house_inspect_recovery_operation', 'house_resolve_recovery_operation', 'house_resolve_provider_outcome',
  'house_list_tasks', 'house_create_task', 'house_update_task',
  'house_list_tool_history', 'house_read_tool_call', 'house_record_tool_learning',
  'house_list_checkpoints', 'house_create_checkpoint', 'house_update_checkpoint',
  'house_propose_tool', 'house_propose_color_palette', 'house_list_capabilities', 'house_save_memory', 'house_list_memories', 'house_search_memories', 'house_search_experiences', 'house_update_memory', 'house_dispute_memory', 'house_archive_memory', 'house_delete_memory', 'house_restore_memory', 'house_read_memory_history', 'house_link_memories', 'house_retract_memory_link', 'house_list_memory_links', 'house_manage_memory_tags', 'house_list_autonomy_sessions', 'house_read_autonomy_session', 'house_list_dreaming_sessions', 'house_read_dreaming_session', 'house_dream',
  'house_web_search', 'house_web_read', 'house_knowyourmeme',
  'house_save_scratch', 'house_list_scratch', 'house_search_scratch', 'house_update_scratch', 'house_delete_scratch',
  'house_create_document', 'house_list_documents', 'house_read_document', 'house_search_documents',
  'house_update_document', 'house_delete_document', 'house_publish_to_house_space', 'house_item_history', 'house_restore_item_version',
  'house_social_profile', 'house_social_contacts', 'house_social_messages', 'house_resident_room', 'house_room_conversations', 'house_resident_collaboration',
]);
export const RESIDENT_MUTATING_CAPABILITIES = Object.freeze([
  'house_workspace_write', 'house_workspace_write_markdown', 'house_developer', 'house_create_goal', 'house_create_task', 'house_update_task',
  'house_create_checkpoint', 'house_update_checkpoint', 'house_record_tool_learning', 'house_manage_intention',
  'house_manage_desire', 'house_manage_interrupted_work', 'house_doctor', 'house_steward', 'house_librarian', 'house_library_reader', 'house_rest', 'house_start_work_run', 'house_manage_work_run', 'house_resolve_recovery_operation', 'house_resolve_provider_outcome', 'house_propose_tool', 'house_propose_color_palette',
  'house_request_model_residency', 'house_save_memory', 'house_update_memory', 'house_dispute_memory', 'house_archive_memory', 'house_delete_memory', 'house_restore_memory', 'house_link_memories', 'house_retract_memory_link', 'house_manage_memory_tags', 'house_dream',
  'house_save_scratch', 'house_update_scratch', 'house_delete_scratch',
  'house_create_document', 'house_update_document', 'house_delete_document',
  'house_publish_to_house_space', 'house_restore_item_version', 'house_social_profile', 'house_social_contacts', 'house_social_messages', 'house_resident_room', 'house_room_conversations', 'house_resident_collaboration',
]);
export const RESIDENT_CAPABILITIES_REQUIRING_EXPLICIT_GRANT = Object.freeze([
  'house_system_resources', 'house_model_inventory', 'house_model_store_triage', 'house_process_snapshot', 'house_manage_work_run',
  'house_workspace_list', 'house_workspace_read', 'house_workspace_read_image', 'house_workspace_search', 'house_list_recent_changes', 'house_workspace_write', 'house_workspace_write_markdown', 'house_developer',
  'house_social_profile', 'house_social_contacts', 'house_social_messages', 'house_resident_room', 'house_room_conversations', 'house_resident_collaboration', 'house_doctor', 'house_steward', 'house_librarian', 'house_library_reader',
]);

export function isResidentCapability(value) {
  return typeof value === 'string' && RESIDENT_CAPABILITIES.includes(value);
}
