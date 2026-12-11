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

/**
 * Prefer the adapter-neutral lifecycle surface. The legacy fallbacks keep
 * third-party/test adapters on contract v1 working during the transition.
 */
export async function provisionRuntimeResident(adapter, resident) {
  if (typeof adapter?.provisionResident === 'function') {
    const result = await adapter.provisionResident(resident);
    if (!result?.association || typeof result.association !== 'object') {
      throw new Error('Runtime adapter provisionResident() must return an association');
    }
    return {
      runtime_id: result.runtime_id || adapter.runtimeId || null,
      data: result.association,
    };
  }

  const result = await adapter.createResident(resident);
  if (!result?.agentId || !result?.conversationId) {
    throw new Error('Runtime did not return a valid resident session mapping');
  }
  return {
    runtime_id: result.runtimeId || adapter.runtimeId || null,
    data: { agent_id: result.agentId, conversation_id: result.conversationId },
  };
}

export async function restoreRuntimeResident(adapter, residentId, association) {
  if (typeof adapter?.restoreResident === 'function') {
    return adapter.restoreResident(residentId, association.data);
  }
  if (typeof association?.data?.agent_id !== 'string') {
    throw new Error('Legacy runtime adapter requires an agent_id association');
  }
  return adapter.resumeResident(
    residentId,
    association.data.agent_id,
    association.data.conversation_id || null
  );
}

export async function configureRuntimeResident(adapter, residentId, association, configuration) {
  if (typeof adapter?.configureResident === 'function') {
    return adapter.configureResident(residentId, association.data, configuration);
  }
  if (typeof association?.data?.agent_id !== 'string') {
    throw new Error('Legacy runtime adapter requires an agent_id association');
  }
  return adapter.updateResidentConfiguration(
    residentId,
    association.data.agent_id,
    configuration
  );
}
