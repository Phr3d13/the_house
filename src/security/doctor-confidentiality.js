const LEGACY_DOCTOR_ACTIVITY_TYPES = new Map([
  ['doctor_inspection', 'inspection'],
  ['doctor_report', 'report'],
  ['doctor_report_dispatch', 'report_dispatch'],
  ['doctor_report_acknowledged', 'report_acknowledged'],
]);
const DOCTOR_RECORD_TYPES = new Set([
  'inspection',
  'report',
  'report_dispatch',
  'report_acknowledged',
  'action_approval',
  'action_result',
  'incident',
  'incident_assignment',
  'incident_reviewed',
  'incident_delivery_failure',
]);

export function getDoctorPrivateActivityType(activity) {
  const recordType = activity?.details?.doctor_record_type;
  if (DOCTOR_RECORD_TYPES.has(recordType)) return recordType;
  return LEGACY_DOCTOR_ACTIVITY_TYPES.get(activity?.activity_type) || null;
}

export function isDoctorPrivateActivity(activity) {
  return getDoctorPrivateActivityType(activity) !== null;
}

/** Doctor confidentiality remains after capability revocation while records exist. */
export function hasDoctorConfidentiality(storage, residentId) {
  const controls = storage?.listResidentCapabilityControls?.(residentId);
  if (Array.isArray(controls) &&
      controls.some(control => control?.capability === 'house_doctor')) return true;
  if (storage?.isResidentCapabilityEnabled?.(residentId, 'house_doctor') === true) return true;
  const lifecycle = storage?.getResidentAutonomySettings?.(residentId)?.lifecycle;
  if (Array.isArray(lifecycle?.items) &&
      lifecycle.items.some(item => ['doctor_page', 'doctor_action', 'doctor_consultation'].includes(item?.type))) return true;
  if (typeof storage?.listAgencyActivity === 'function') {
    const activities = storage.listAgencyActivity(residentId, { limit: 2000, offset: 0 });
    if (Array.isArray(activities) && activities.some(isDoctorPrivateActivity)) return true;
  }
  return false;
}
