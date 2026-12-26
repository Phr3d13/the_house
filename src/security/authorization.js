/**
 * House-owned security principals and authorization policy.
 *
 * This module deliberately knows nothing about Letta, Ollama, HTTP headers,
 * or client-supplied resident IDs. Trusted server code creates principals;
 * request data is never a principal factory input.
 */

const PRINCIPAL_BRAND = Symbol('house.security.principal');

function principal(kind, subjectId, capabilities = []) {
  if (!['owner', 'owner-participant', 'resident', 'user', 'service'].includes(kind)) {
    throw new TypeError('Unsupported House principal kind');
  }
  if (typeof subjectId !== 'string' || !subjectId.trim()) {
    throw new TypeError('A principal subject ID is required');
  }
  return Object.freeze({
    [PRINCIPAL_BRAND]: true,
    kind,
    subjectId,
    capabilities: Object.freeze([...new Set(capabilities)]),
  });
}

/** Create an owner principal after successful House owner authentication. */
export function createOwnerPrincipal(ownerId = 'house-owner') {
  return principal('owner', ownerId, ['house:admin']);
}

/**
 * Create the owner's linked human participant identity after House owner
 * authentication. It is deliberately not an administrator principal and
 * cannot be created from request-supplied identity data.
 */
export function createOwnerParticipantPrincipal() {
  return principal('owner-participant', 'house-owner', ['participant:act']);
}

/**
 * Create a resident principal only inside trusted House orchestration after
 * resolving the canonical resident from House storage.
 */
export function createResidentPrincipal(residentId) {
  return principal('resident', residentId, ['resident:act']);
}

/**
 * Create a human user principal only after House validates its key or session.
 * A user principal carries identity only; resident access is checked against
 * the current grant table for every request.
 */
export function createUserPrincipal(userId) {
  return principal('user', userId, ['user:chat']);
}

/** Create a narrowly scoped internal service principal. */
export function createServicePrincipal(serviceId, capabilities = []) {
  return principal('service', serviceId, capabilities);
}

export function isHousePrincipal(value) {
  return Boolean(value && value[PRINCIPAL_BRAND] === true);
}

/**
 * Central authorization decision. The target resident ID is a resource
 * selector; the principal subject is the authenticated actor.
 */
export function authorize(principalValue, action, target = {}) {
  if (!isHousePrincipal(principalValue)) {
    return { allowed: false, statusCode: 401, reason: 'unauthenticated' };
  }

  if (principalValue.kind === 'owner') {
    return principalValue.capabilities.includes('house:admin')
      ? { allowed: true, statusCode: 200, reason: 'owner' }
      : { allowed: false, statusCode: 403, reason: 'missing_capability' };
  }


  if (principalValue.kind === 'owner-participant') {
    // The linked owner persona behaves like a human participant only. Unlike
    // a normal user account, it never receives resident-home grants or access
    // to resident-only shared-conversation APIs.
    if (action === 'room:read' || action === 'room:members:read') {
      const allowed = target.isMember === true || target.isOwner === true || target.isCommonRoom === true;
      return allowed ? { allowed: true, statusCode: 200, reason: 'participant_room_access' }
        : { allowed: false, statusCode: 404, reason: 'room_not_found' };
    }
    if (action === 'room:manage') {
      return target.isOwner === true ? { allowed: true, statusCode: 200, reason: 'participant_room_owner' }
        : { allowed: false, statusCode: 403, reason: 'room_owner_required' };
    }
    if (action === 'conversation:read' || action === 'conversation:write' ||
        action === 'conversation:manage') {
      return target.isMember === true
        ? { allowed: true, statusCode: 200, reason: 'conversation_member' }
        : { allowed: false, statusCode: 403, reason: 'not_a_member' };
    }
    return { allowed: false, statusCode: 403, reason: 'owner_participant_action_not_permitted' };
  }

  if (principalValue.kind === 'user') {
    if (action === 'room:read' || action === 'room:members:read') {
      const allowed = target.isMember === true || target.isOwner === true || target.isCommonRoom === true;
      return allowed ? { allowed: true, statusCode: 200, reason: 'room_access' }
        : { allowed: false, statusCode: 404, reason: 'room_not_found' };
    }
    if (action === 'room:manage') {
      return target.isOwner === true ? { allowed: true, statusCode: 200, reason: 'room_owner' }
        : { allowed: false, statusCode: 403, reason: 'room_owner_required' };
    }
    if (action === 'resident:read' || action === 'resident:conversation:read' ||
        action === 'resident:conversation:write') {
      return target.hasResidentGrant === true
        ? { allowed: true, statusCode: 200, reason: 'user_resident_grant' }
        : { allowed: false, statusCode: 403, reason: 'resident_access_not_granted' };
    }
    if (action === 'conversation:read' || action === 'conversation:write' ||
        action === 'conversation:manage') {
      return target.isMember === true
        ? { allowed: true, statusCode: 200, reason: 'conversation_member' }
        : { allowed: false, statusCode: 403, reason: 'not_a_member' };
    }
    return { allowed: false, statusCode: 403, reason: 'user_action_not_permitted' };
  }

  if (principalValue.kind === 'resident') {
    if (action === 'room:read' || action === 'room:members:read') {
      const allowed = target.isMember === true || target.isOwner === true || target.isCommonRoom === true;
      return allowed ? { allowed: true, statusCode: 200, reason: 'room_access' }
        : { allowed: false, statusCode: 404, reason: 'room_not_found' };
    }
    if (action === 'room:manage') {
      return target.isOwner === true ? { allowed: true, statusCode: 200, reason: 'room_owner' }
        : { allowed: false, statusCode: 403, reason: 'room_owner_required' };
    }
    if (action === 'resident:read' || action === 'resident:write' ||
        action === 'resident:agency' || action === 'resident:memory:read' ||
        action === 'resident:conversation:read' || action === 'resident:conversation:write') {
      return target.residentId === principalValue.subjectId
        ? { allowed: true, statusCode: 200, reason: 'resident_self' }
        : { allowed: false, statusCode: 403, reason: 'resident_scope_violation' };
    }
    if (action === 'shared-conversation:read' || action === 'shared-conversation:write') {
      return target.isMember === true
        ? { allowed: true, statusCode: 200, reason: 'shared_member' }
        : { allowed: false, statusCode: 403, reason: 'not_a_member' };
    }
    return { allowed: false, statusCode: 403, reason: 'owner_action_required' };
  }

  if (principalValue.kind === 'service') {
    return principalValue.capabilities.includes(action)
      ? { allowed: true, statusCode: 200, reason: 'service_capability' }
      : { allowed: false, statusCode: 403, reason: 'missing_capability' };
  }

  return { allowed: false, statusCode: 403, reason: 'unsupported_principal' };
}
