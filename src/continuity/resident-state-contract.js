/**
 * Versioned resident-state portability contract.
 *
 * This is an inventory/allowlist for the future database scanner, exporter,
 * importer, and continuity snapshot service. It does not read or write House
 * storage. Keep destination authority and operational journals out of exports.
 */

export const RESIDENT_STATE_FORMAT = 'the-house/resident-state';
export const RESIDENT_STATE_FORMAT_VERSION = 1;

export const RESIDENT_STATE_ARTIFACT_KINDS = Object.freeze({
  SNAPSHOT: 'resident_snapshot',
  EXPORT: 'resident_export',
});

function freezeCollections(collections) {
  return Object.freeze(Object.fromEntries(
    Object.entries(collections).map(([name, tables]) => [name, Object.freeze([...tables])]),
  ));
}

/**
 * Portable resident-owned data. The serializer must project fields rather than
 * blindly copying rows: see docs/architecture/resident-state-portability.md.
 * Cross-resident delegation records are intentionally excluded: their bounded
 * task context, decisions, and results belong to both participants and cannot
 * be safely exported as one resident's private history.
 */
export const RESIDENT_STATE_EXPORT_COLLECTIONS = freezeCollections({
  identity: [
    'residents',
  ],
  memories: [
    'memories',
    'memory_revisions',
    'memory_tags',
    'memory_tag_assignments',
    'memory_links',
  ],
  conversations: [
    'conversations',
    'conversation_messages',
    'conversation_turns',
    'conversation_message_attachments',
    'house_conversation_participants',
  ],
  planning: [
    'house_goals',
    'house_tasks',
    'house_projects',
    'house_project_members',
    'house_agency_activity',
  ],
  work: [
    'house_work_checkpoints',
    'house_work_runs',
    'house_work_run_interjections',
  ],
  relationships: [
    'house_relationships',
    'house_shared_conversations',
    'house_shared_conversation_members',
    'house_shared_messages',
  ],
});

export const RESIDENT_STATE_EXPORT_TABLES = Object.freeze(
  Object.values(RESIDENT_STATE_EXPORT_COLLECTIONS).flat(),
);

/**
 * Tables/records that can inform a compact continuity snapshot. A snapshot
 * stores semantic state and source references; it does not copy these tables.
 */
export const RESIDENT_STATE_SNAPSHOT_STORAGE_TABLES = Object.freeze([
  'house_resident_snapshots',
  'house_resident_snapshot_requests',
  'house_resident_snapshot_state',
]);

export const RESIDENT_STATE_SNAPSHOT_SOURCE_TABLES = Object.freeze([
  'residents',
  'memories',
  'house_goals',
  'house_tasks',
  'house_projects',
  'house_agency_activity',
  'house_work_checkpoints',
  'house_work_runs',
  'conversations',
  'conversation_messages',
  'conversation_turns',
  'house_runtime_events',
]);

/**
 * Source-only structures inspected for relationship/room/actor resolution.
 * They are not copied as active destination memberships or permissions.
 */
export const RESIDENT_STATE_CONDITIONAL_REFERENCE_TABLES = Object.freeze([
  'house_social_instance',
  'rooms',
  'room_members',
  'house_social_direct_pairs',
]);

/**
 * Destination-owned authority, identity, consent, and infrastructure.
 * These are never imported as resident state.
 */
export const RESIDENT_STATE_DESTINATION_ONLY_TABLES = Object.freeze([
  'resident_capability_controls',
  'house_user_resident_access',
  'house_directory_resident_grants',
  'house_shared_directories',
  'house_users',
  'house_user_api_keys',
  'house_social_profiles',
  'house_social_contact_preferences',
  'house_social_contact_requests',
  'house_social_relationships',
  'house_social_blocks',
  'house_social_audit_events',
  'house_social_message_preferences',
  'house_social_message_requests',
  'house_social_mutes',
  'house_social_notifications',
  'house_social_owner_inspections',
  'model_space_nodes',
  'model_space_enrollment_keys',
  'house_instance_lease',
  'server_instance',
  'schema_version',
  'shutdown_state',
]);

/**
 * Operational records are not part of a resident export. Source identifiers
 * may be retained as provenance where needed, but records are not replayed.
 */
export const RESIDENT_STATE_OPERATIONAL_TABLES = Object.freeze([
  'conversation_turn_tool_calls',
  'conversation_turn_tool_call_reviews',
  'inference_invocations',
  'house_runtime_events',
  'house_provider_attempts',
  'house_provider_recovery_reviews',
  'house_work_run_recovery_reviews',
  'house_capability_effect_receipts',
  'house_memory_link_effect_receipts',
  'memory_dreaming_cursors',
  'memory_dreaming_runs',
]);

/**
 * Reference handling rules shared by database import and portable packages.
 */
export const RESIDENT_STATE_REFERENCE_POLICIES = Object.freeze({
  resident: 'Preserve source identity; map every resident reference through the import identity map.',
  resident_pair: 'Import the relationship only when both endpoints are selected or explicitly mapped.',
  project_owner: 'Import a project only when its owner is selected or explicitly mapped.',
  shared_conversation_member: 'Import membership only for selected or explicitly mapped residents.',
  house_user: 'Keep as an external source-actor reference unless the owner explicitly maps it to an existing destination user; never import the account.',
  room: 'Map to an existing destination room only after owner selection; otherwise retain source provenance without creating a room.',
  source_event: 'Preserve source event identity as provenance only; never treat source cursors as destination cursors.',
});

export function listResidentStateExportTables() {
  return [...RESIDENT_STATE_EXPORT_TABLES];
}

export function listResidentStateSnapshotSourceTables() {
  return [...RESIDENT_STATE_SNAPSHOT_SOURCE_TABLES];
}
