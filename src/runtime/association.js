/**
 * House-owned helpers for persisting opaque runtime-adapter associations.
 *
 * New records use runtime_info.adapters[adapterId].data. The legacy top-level
 * Letta fields remain dual-written/read during the compatibility migration so
 * existing resident records and the current Letta adapter continue to work.
 */

export function getRuntimeAssociation(runtimeInfo, adapterId) {
  if (!runtimeInfo || typeof runtimeInfo !== 'object' || typeof adapterId !== 'string' || !adapterId) {
    return null;
  }

  const current = runtimeInfo.adapters?.[adapterId];
  if (current && typeof current === 'object' && current.data && typeof current.data === 'object') {
    return {
      adapter_id: adapterId,
      runtime_id: current.runtime_id || null,
      data: current.data,
      legacy: false,
    };
  }

  // Backward compatibility for residents provisioned before namespaced
  // associations existed. Only the Letta adapter understands these fields.
  if (adapterId === 'letta' && typeof runtimeInfo.agentId === 'string' && runtimeInfo.agentId) {
    return {
      adapter_id: 'letta',
      runtime_id: runtimeInfo.runtimeId || null,
      data: {
        agent_id: runtimeInfo.agentId,
        conversation_id: runtimeInfo.conversationId || null,
      },
      legacy: true,
    };
  }

  return null;
}

export function setRuntimeAssociation(runtimeInfo, adapterId, association = {}) {
  if (typeof adapterId !== 'string' || !adapterId.trim()) {
    throw new TypeError('Runtime adapter ID must be a non-empty string');
  }
  if (!association.data || typeof association.data !== 'object' || Array.isArray(association.data)) {
    throw new TypeError('Runtime association data must be an object');
  }

  const next = {
    ...(runtimeInfo && typeof runtimeInfo === 'object' ? runtimeInfo : {}),
    adapters: {
      ...(runtimeInfo?.adapters && typeof runtimeInfo.adapters === 'object' ? runtimeInfo.adapters : {}),
      [adapterId]: {
        runtime_id: association.runtime_id || null,
        data: association.data,
        updated_at: association.updated_at || new Date().toISOString(),
      },
    },
  };

  // Temporary dual-write keeps older Letta-aware code and older House versions
  // able to resume residents during the migration window.
  if (adapterId === 'letta') {
    const agentId = association.data.agent_id;
    const conversationId = association.data.conversation_id;
    if (typeof agentId === 'string' && agentId) next.agentId = agentId;
    if (typeof conversationId === 'string' && conversationId) next.conversationId = conversationId;
    if (association.runtime_id) next.runtimeId = association.runtime_id;
  }

  return next;
}
