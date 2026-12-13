export function getStandaloneProviderOutcomes(records = [], providerOutcomes = []) {
    const checkpointTurnIds = new Set(
        records.map(record => record?.turn?.id).filter(id => typeof id === "string" && id.length > 0),
    );
    return providerOutcomes.filter(outcome => !checkpointTurnIds.has(outcome?.turn_id));
}

export function getStandaloneCapabilityOutcomes(records = [], capabilityOutcomes = []) {
    const checkpointCallKeys = new Set();
    for (const record of records) {
        const turnId = record?.turn?.id;
        if (typeof turnId !== "string" || !turnId) continue;
        for (const call of record.tool_calls || []) {
            if (typeof call?.call_id === "string" && call.call_id) {
                checkpointCallKeys.add(`${turnId}\u0000${call.call_id}`);
            }
        }
    }
    return capabilityOutcomes.filter(outcome => {
        const turnId = outcome?.turn_id;
        const callId = outcome?.call?.call_id;
        return !checkpointCallKeys.has(`${turnId || ""}\u0000${callId || ""}`);
    });
}
