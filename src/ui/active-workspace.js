const ACTIVE_RESIDENT_KEY = "house.activeResident";
const ACTIVE_CONVERSATION_KEY = "house.activeConversation";

function normalizedRole(role) {
    if (role === "owner" || role === "user") return role;
    return String(role ?? "null");
}

function safeGet(storage, key) {
    try {
        return storage?.getItem(key) || null;
    } catch {
        return null;
    }
}

function safeSet(storage, key, value) {
    try {
        if (!storage) return false;
        storage.setItem(key, value);
        return true;
    } catch {
        return false;
    }
}

function safeRemove(storage, key) {
    try {
        storage?.removeItem(key);
    } catch {}
}

function readWithMigration(storage, fallbackStorage, key) {
    const current = safeGet(storage, key);
    if (current) {
        safeRemove(fallbackStorage, key);
        return current;
    }
    const legacy = safeGet(fallbackStorage, key);
    if (!legacy) return null;
    if (safeSet(storage, key, legacy)) safeRemove(fallbackStorage, key);
    return legacy;
}

function writeRememberedValue(storage, fallbackStorage, key, value) {
    if (typeof value !== "string" || !value.trim()) {
        safeRemove(storage, key);
        safeRemove(fallbackStorage, key);
        return;
    }
    if (safeSet(storage, key, value)) safeRemove(fallbackStorage, key);
    else safeSet(fallbackStorage, key, value);
}

export function readActiveResidentId(storage, fallbackStorage, role) {
    return readWithMigration(storage, fallbackStorage, `${ACTIVE_RESIDENT_KEY}.${normalizedRole(role)}`);
}

export function writeActiveResidentId(storage, fallbackStorage, role, residentId) {
    writeRememberedValue(storage, fallbackStorage, `${ACTIVE_RESIDENT_KEY}.${normalizedRole(role)}`, residentId);
}

export function readActiveConversationId(storage, fallbackStorage, role, residentId) {
    if (typeof residentId !== "string" || !residentId.trim()) return null;
    return readWithMigration(
        storage,
        fallbackStorage,
        `${ACTIVE_CONVERSATION_KEY}.${normalizedRole(role)}.${residentId}`,
    );
}

export function writeActiveConversationId(storage, fallbackStorage, role, residentId, conversationId) {
    if (typeof residentId !== "string" || !residentId.trim()) return;
    writeRememberedValue(
        storage,
        fallbackStorage,
        `${ACTIVE_CONVERSATION_KEY}.${normalizedRole(role)}.${residentId}`,
        conversationId,
    );
}

export function resolveResidentSelection(residents, rememberedResidentId) {
    if (!Array.isArray(residents) || residents.length === 0) return null;
    return residents.find(resident => resident.id === rememberedResidentId) || residents[0];
}

export function resolveConversationSelection(conversations, rememberedConversationId, activeConversationId = null) {
    if (!Array.isArray(conversations) || conversations.length === 0) return null;
    const preferredId = rememberedConversationId || activeConversationId;
    return conversations.find(conversation => conversation.id === preferredId) || conversations[0];
}
