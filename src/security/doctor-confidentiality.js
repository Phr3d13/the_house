const DOCTOR_PRIVATE_ACTIVITY_TYPES = new Set([
  'doctor_inspection',
  'doctor_report',
  'doctor_report_dispatch',
  'doctor_report_acknowledged',
]);

/**
 * Doctor confidentiality survives capability revocation while durable Doctor
 * work or records remain. This marker is derived from existing House state;
 * it creates no parallel registry or database schema.
 */
export function hasDoctorConfidentiality(storage, residentId) {
  if (storage?.isResidentCapabilityEnabled?.(residentId, 'house_doctor') === true) return true;
  const lifecycle = storage?.getResidentAutonomySettings?.(residentId)?.lifecycle;
  if (Array.isArray(lifecycle?.items) &&
      lifecycle.items.some(item => ['doctor_page', 'doctor_action'].includes(item?.type))) return true;
  if (typeof storage?.listAgencyActivity === 'function') {
    const activities = storage.listAgencyActivity(residentId, { limit: 2000, offset: 0 });
    if (Array.isArray(activities) &&
        activities.some(item => DOCTOR_PRIVATE_ACTIVITY_TYPES.has(item?.activity_type))) return true;
  }
  return false;
}

export function isDoctorPrivateActivity(activity) {
  return DOCTOR_PRIVATE_ACTIVITY_TYPES.has(activity?.activity_type);
}

