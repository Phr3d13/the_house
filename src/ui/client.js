/**
 * Merge runtime availability with provider-discovered model metadata.
 * Provider metadata is descriptive only; it does not prove runtime compatibility.
 */
function mergeModelCatalogs(runtimeData = {}, ollamaData = {}) {
    const models = new Map();
    const runtimeEntries = Array.isArray(runtimeData)
        ? runtimeData
        : (Array.isArray(runtimeData.availableHandles) && runtimeData.availableHandles.length
            ? runtimeData.availableHandles
            : (Array.isArray(runtimeData.entries) ? runtimeData.entries
                : (Array.isArray(runtimeData.models) ? runtimeData.models : [])));

    for (const entry of runtimeEntries) {
        const handle = typeof entry === "string" ? entry : (entry?.handle || entry?.name);
        if (typeof handle !== "string" || !handle.trim()) continue;
        models.set(handle, { handle, runtimeAvailable: true, ollama: null });
    }

    for (const model of Array.isArray(ollamaData.models) ? ollamaData.models : []) {
        if (!model || typeof model.name !== "string" || !model.name.trim()) continue;
        const handle = `ollama/${model.name}`;
        const existing = models.get(handle);
        models.set(handle, {
            handle,
            runtimeAvailable: existing?.runtimeAvailable === true,
            ollama: {
                capabilities: Array.isArray(model.capabilities) ? model.capabilities : [],
                thinking: model.thinking && typeof model.thinking === "object" ? model.thinking : null,
                advertisedContext: model.advertised_context_length ?? null,
                allocatedContext: model.allocated_context_length ?? null,
                loaded: model.loaded === true,
                inspectionError: model.inspection_error || null,
            },
        });
    }
    return [...models.values()];
}

/**
 * The House Client
 * Simple web UI for managing and chatting with AI residents
 */

const API_BASE_URL = `${window.location.origin}/api/v1`;

let ownerLoginInProgress = null;

async function apiFetch(input, init = {}) {
    const options = { ...init, credentials: "same-origin" };
    let response = await fetch(input, options);
    if (response.status !== 401 || input === "/api/auth/login") return response;

    if (!ownerLoginInProgress) {
        ownerLoginInProgress = (async () => {
            const key = window.prompt("Enter the House owner API key to unlock this browser session:");
            if (!key) return false;
            const login = await fetch("/api/auth/login", {
                method: "POST",
                credentials: "same-origin",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ api_key: key })
            });
            if (!login.ok) {
                const result = await login.json().catch(() => ({}));
                throw new Error(result.error || "House owner authentication failed");
            }
            return true;
        })().finally(() => { ownerLoginInProgress = null; });
    }

    try {
        if (!await ownerLoginInProgress) return response;
    } catch (error) {
        window.alert(error.message);
        return response;
    }
    // The key is not persisted in browser storage or sent with ordinary API
    // requests. The server retains it only as an HttpOnly session cookie.
    return fetch(input, options);
}

// State
let residents = [];
let selectedResidentId = null;
let conversations = [];
let activeConversationId = null;
let residentSelectionRevision = 0;
let isLoadingResident = false;
const sendingResidentIds = new Set();
let conversationSyncInFlight = false;
let activeTurnId = null;
let isCancellingTurn = false;
let runtimeRecoveryStatus = 'none';
const reportedUncertainTurnErrors = new Set();

// DOM Elements
const residentList = document.getElementById("residentList");
const chatContainer = document.getElementById("chatContainer");
const messageInput = document.getElementById("messageInput");
const sendBtn = document.getElementById("sendBtn");
const stopBtn = document.getElementById("stopBtn");
const addResidentBtn = document.getElementById("addResidentBtn");

// Administration controls
const settingsModal = document.getElementById("houseSettingsModal");
const editModal = document.getElementById("editResidentModal");
const houseSettingsBtn = document.getElementById("houseSettingsBtn");
const editResidentBtn = document.getElementById("editResidentBtn");
const defaultModelSelect = document.getElementById("defaultModel");
const editNameInput = document.getElementById("editResidentName");
const editPromptInput = document.getElementById("editResidentPrompt");
const editModelSelect = document.getElementById("editResidentModel");
let availableModels = [];
let modelOptionDetails = new Map();

async function loadModels() {
    let runtimeData = {};
    let ollamaData = {};

    // Runtime availability is the compatibility baseline. Provider metadata
    // supplements it, but cannot prove that Letta can load a model or use
    // House tools with it.
    try {
        const response = await apiFetch(`${API_BASE_URL}/models`);
        const result = await response.json();
        if (!response.ok || !result.success) throw new Error(result.error || "Runtime model catalog unavailable");
        runtimeData = result.data || {};
    } catch (error) {
        console.warn("Runtime model catalog unavailable:", error.message);
    }

    try {
        const response = await apiFetch(`${API_BASE_URL}/providers/ollama/models`);
        const result = await response.json();
        if (!response.ok || !result.success) throw new Error(result.error || "Ollama model discovery failed");
        ollamaData = result.data || {};
    } catch (error) {
        console.warn("House Ollama model discovery unavailable:", error.message);
    }

    const catalog = mergeModelCatalogs(runtimeData, ollamaData);
    modelOptionDetails = new Map(catalog.map(model => [model.handle, model]));
    availableModels = catalog.map(model => model.handle);
    if (!availableModels.length) availableModels = ["ollama/qwen3:0.6b"];

    for (const select of [defaultModelSelect, editModelSelect]) {
        const selected = select.value;
        select.replaceChildren();
        for (const model of availableModels) {
            const option = document.createElement("option");
            option.value = model;
            const detail = modelOptionDetails.get(model);
            const providerCapabilities = detail?.ollama?.capabilities || [];
            const statusLabel = detail?.runtimeAvailable
                ? "runtime catalog"
                : (detail?.ollama ? "Ollama installed · runtime compatibility unverified" : "fallback");
            const capabilityLabel = providerCapabilities.length
                ? ` · Ollama advertises: ${providerCapabilities.join(", ")}`
                : "";
            option.textContent = `${model} · ${statusLabel}${capabilityLabel}`;
            if (detail?.ollama) {
                const facts = [
                    detail.runtimeAvailable ? "Listed by runtime catalog" : "Not listed by runtime catalog; compatibility unverified",
                    detail.ollama.loaded ? "Currently loaded" : "Not currently loaded",
                    detail.ollama.advertisedContext ? `Advertised context: ${detail.ollama.advertisedContext.toLocaleString()}` : null,
                    detail.ollama.allocatedContext ? `Allocated context: ${detail.ollama.allocatedContext.toLocaleString()}` : null,
                    detail.ollama.thinking ? `Ollama thinking metadata: ${(Array.isArray(detail.ollama.thinking.values) ? detail.ollama.thinking.values : []).join(", ")} (default: ${detail.ollama.thinking.default ?? "unspecified"})` : null,
                    detail.ollama.capabilities.length ? `Ollama-advertised capabilities (not runtime-verified): ${detail.ollama.capabilities.join(", ")}` : null,
                    detail.ollama.inspectionError ? `Metadata inspection: ${detail.ollama.inspectionError}` : null,
                ].filter(Boolean);
                option.title = facts.join(" · ");
            }
            select.appendChild(option);
        }
        if (selected && availableModels.includes(selected)) select.value = selected;
    }
}

async function openSettings() {
    await loadModels();
    const response = await apiFetch(`${API_BASE_URL}/settings`); const result = await response.json();
    if (!response.ok || !result.success) throw new Error(result.error || "Could not load settings");
    const model = result.data.default_model || "ollama/qwen3:0.6b";
    if (![...defaultModelSelect.options].some(o => o.value === model)) { const o = document.createElement("option"); o.value=model; o.textContent=model; defaultModelSelect.appendChild(o); }
    defaultModelSelect.value = model; settingsModal.classList.remove("hidden");
}
const capabilityDescriptions = {
    house_datetime: "Read the current House date and time.",
    house_system_info: "Read basic House system information.",
    house_list_goals: "View goals belonging to this resident.",
    house_create_goal: "Create goals for this resident.",
    house_list_tasks: "View tasks belonging to this resident.",
    house_create_task: "Create tasks for this resident.",
    house_update_task: "Update this resident's tasks.",
    house_list_checkpoints: "View this resident's saved work checkpoints.",
    house_create_checkpoint: "Save a durable work checkpoint.",
    house_update_checkpoint: "Update this resident's saved work checkpoint.",
    house_propose_tool: "Submit a tool proposal for owner review. This does not install or execute code."
};

const capabilityList = document.getElementById("residentCapabilityList");
const capabilityStatus = document.getElementById("residentCapabilityStatus");

async function loadResidentCapabilities(residentId) {
    capabilityList.replaceChildren();
    capabilityStatus.textContent = "Discovering available House tools…";
    const response = await apiFetch(`${API_BASE_URL}/residents/${encodeURIComponent(residentId)}/capabilities`, { cache: "no-store" });
    const result = await response.json();
    if (!response.ok || !result.success) throw new Error(result.error || "Could not discover resident tools");
    capabilityList.replaceChildren();
    for (const capability of result.data || []) {
        const row = document.createElement("div");
        row.className = "capability-row";
        const checkbox = document.createElement("input");
        checkbox.type = "checkbox";
        checkbox.id = `resident-capability-${capability.capability}`;
        checkbox.checked = capability.enabled === true;
        checkbox.dataset.capability = capability.capability;
        const label = document.createElement("label");
        label.htmlFor = checkbox.id;
        const name = document.createElement("span");
        name.className = "capability-name";
        name.textContent = capability.capability.replace(/^house_/, "").replaceAll("_", " ").replace(/^./, c => c.toUpperCase());
        const description = document.createElement("span");
        description.className = "capability-description";
        description.textContent = capabilityDescriptions[capability.capability] || "House-provided resident capability.";
        label.append(name, description);
        row.append(checkbox, label);
        capabilityList.appendChild(row);
        checkbox.addEventListener("change", () => updateResidentCapability(residentId, checkbox));
    }
    capabilityStatus.textContent = result.data?.length ? "Permission changes are saved immediately." : "No resident tools are currently available.";
}

async function updateResidentCapability(residentId, checkbox) {
    const previous = !checkbox.checked;
    checkbox.disabled = true;
    capabilityStatus.textContent = `Saving ${checkbox.dataset.capability.replaceAll("_", " ")}…`;
    try {
        const response = await apiFetch(`${API_BASE_URL}/residents/${encodeURIComponent(residentId)}/capabilities/${encodeURIComponent(checkbox.dataset.capability)}`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ enabled: checkbox.checked })
        });
        const result = await response.json();
        if (!response.ok || !result.success) throw new Error(result.error || "Could not update tool permission");
        capabilityStatus.textContent = `${checkbox.dataset.capability.replaceAll("_", " ")} ${checkbox.checked ? "enabled" : "revoked"}.`;
    } catch (error) {
        checkbox.checked = previous;
        capabilityStatus.textContent = `Permission change failed: ${error.message}`;
    } finally {
        checkbox.disabled = false;
    }
}

async function openResidentEditor() {
    const resident = residents.find(item => item.id === selectedResidentId); if (!resident) return;
    await loadModels(); editNameInput.value = resident.name || ""; editPromptInput.value = resident.system_prompt || "";
    const model = resident.state?.configuration?.model || "ollama/qwen3:0.6b";
    if (![...editModelSelect.options].some(o => o.value === model)) { const o = document.createElement("option"); o.value=model; o.textContent=model; editModelSelect.appendChild(o); }
    editModelSelect.value = model;
    editModal.classList.remove("hidden");
    try {
        await loadResidentCapabilities(resident.id);
    } catch (error) {
        capabilityList.textContent = "Tool discovery failed.";
        capabilityStatus.textContent = error.message;
    }
}
async function saveSettings() {
    const response = await apiFetch(`${API_BASE_URL}/settings`, {method:"PATCH",headers:{"Content-Type":"application/json"},body:JSON.stringify({default_model:defaultModelSelect.value})});
    const result=await response.json(); if(!response.ok || !result.success) throw new Error(result.error || "Could not save settings");
    settingsModal.classList.add("hidden"); showSystemMessage("House settings saved. Existing residents keep their assigned models.");
}
async function saveResidentConfiguration() {
    const resident=residents.find(item=>item.id===selectedResidentId); if(!resident) return;
    const response=await apiFetch(`${API_BASE_URL}/residents/${resident.id}`,{method:"PATCH",headers:{"Content-Type":"application/json"},body:JSON.stringify({name:editNameInput.value.trim(),system_prompt:editPromptInput.value,configuration:{model:editModelSelect.value}})});
    const result=await response.json(); if(!response.ok || !result.success) throw new Error(result.error || "Could not update resident");
    Object.assign(resident,result.data); renderResidentList(); editModal.classList.add("hidden");
    showSystemMessage("Resident configuration saved and applied to the existing runtime agent.");
}

// Modal elements
const addResidentModal = document.getElementById("addResidentModal");
const closeModalBtn = document.getElementById("closeModalBtn");
const cancelAddBtn = document.getElementById("cancelAddBtn");
const saveResidentBtn = document.getElementById("saveResidentBtn");
const residentNameInput = document.getElementById("residentName");
const residentPromptInput = document.getElementById("residentSystemPrompt");

/**
 * Fetch residents from the API
 */
async function fetchResidents() {
    try {
        const response = await apiFetch(`${API_BASE_URL}/residents`);
        if (!response.ok) throw new Error(`Failed to fetch residents: ${response.status}`);
        const result = await response.json();
        // API returns {success: true, data: {data: [...], pagination: {...}}}
        residents = result.data?.data || result.data || [];
        renderResidentList();
    } catch (error) {
        console.error("Error fetching residents:", error);
        showSystemMessage(`Error loading residents: ${error.message}`);
    }
}

/**
 * Render the resident list in the sidebar
 */
function updateSendButton() {
    sendBtn.disabled = isLoadingResident || !selectedResidentId || sendingResidentIds.has(selectedResidentId);
}

function renderResidentList() {
    residentList.innerHTML = "";

    if (residents.length === 0) {
        residentList.innerHTML = '<div style="padding: 16px; color: #888;">No residents yet. Click "+ Add Resident" to create one.</div>';
        return;
    }

    residents.forEach(resident => {
        const residentItem = document.createElement("div");
        residentItem.className = "resident-item";
        if (resident.id === selectedResidentId) {
            residentItem.classList.add("active");
        }
        const lifecycleLabel = resident.status === "active"
            ? "Enabled"
            : (resident.status === "deactivated" ? "Deactivated" : (resident.status || "Unknown"));
        residentItem.innerHTML = `
            <div class="resident-name">${escapeHtml(resident.name)}</div>
            <div class="resident-status" title="House lifecycle state, not live runtime health">Lifecycle: ${escapeHtml(lifecycleLabel)}</div>
        `;
        residentItem.addEventListener("click", () => selectResident(resident.id));
        residentList.appendChild(residentItem);
    });
}

/**
 * Select a resident and load their conversations
 */
async function selectResident(residentId) {
    const revision = ++residentSelectionRevision;
    selectedResidentId = residentId;
    activeConversationId = null;
    activeTurnId = null;
    isCancellingTurn = false;
    runtimeRecoveryStatus = 'none';
    updateTurnControls();
    conversations = [];
    isLoadingResident = true;
    updateSendButton();
    editResidentBtn.disabled = !residentId;
    chatContainer.innerHTML = "";
    renderResidentList();
    await loadConversations(residentId, revision);
    if (revision === residentSelectionRevision) {
        isLoadingResident = false;
        updateSendButton();
    }
}

/**
 * Load conversations for a resident. A selection revision prevents slower
 * responses for a previously selected resident from replacing the current
 * resident's conversation.
 */
async function loadConversations(residentId, revision = residentSelectionRevision) {
    try {
        const response = await apiFetch(`${API_BASE_URL}/residents/${residentId}/conversations`, { cache: "no-store" });
        if (!response.ok) throw new Error(`Failed to fetch conversations: ${response.status}`);
        const result = await response.json();
        if (revision !== residentSelectionRevision || residentId !== selectedResidentId) return;
        conversations = result.data || [];
        if (conversations.length > 0) {
            await loadConversationHistory(conversations[0].id, revision);
        } else {
            activeConversationId = null;
            showEmptyState("No conversation yet. Send a message to start one.");
        }
    } catch (error) {
        if (revision !== residentSelectionRevision) return;
        console.error("Error loading conversations:", error);
        showSystemMessage(`Error loading conversations: ${error.message}`);
    }
}

/**
 * Load message history for a conversation, only applying it if the same
 * resident selection is still current when the request completes.
 */
async function loadConversationHistory(conversationId, revision = residentSelectionRevision) {
    if (revision !== residentSelectionRevision) return;
    activeConversationId = conversationId;
    chatContainer.innerHTML = "";

    if (!conversationId) {
        showEmptyState("No conversation yet. Send a message to start one.");
        return;
    }

    try {
        const response = await apiFetch(`${API_BASE_URL}/conversations/${conversationId}/state?limit=100`, { cache: "no-store" });
        if (!response.ok) throw new Error(`Failed to fetch conversation state: ${response.status}`);
        const result = await response.json();
        if (revision !== residentSelectionRevision) return;
        const state = result.data || {};
        const activeTurn = (state.active_turns || []).find(turn => turn.status === "running") || null;
        if (activeTurn?.error) showUncertainTurnNotice(activeTurn);
        activeTurnId = activeTurn?.id || null;
        updateTurnControls();
        const messages = state.messages || [];
        if (messages.length === 0) {
            showEmptyState("This conversation is empty. Send a message to begin.");
        } else {
            messages.forEach(message => renderMessage(message));
        }
        setResidentThinking((state.active_turns || []).length > 0);
        scrollToBottom();
    } catch (error) {
        if (revision !== residentSelectionRevision) return;
        console.error("Error loading messages:", error);
        showSystemMessage(`Error loading messages: ${error.message}`);
    }
}

/**
 * Reconcile this browser with the House-owned conversation snapshot. Polling
 * is deliberately read-only: the server's durable turn records are the source
 * of truth for both messages and shared resident activity.
 */
async function syncConversationState() {
    // Keep polling while a local send is in flight. This lets this window observe
    // turns initiated by another House client; canonical message IDs make the
    // concurrent snapshot reconciliation safe for our own optimistic send too.
    if (document.hidden || isLoadingResident || !selectedResidentId || conversationSyncInFlight) return;
    const residentId = selectedResidentId;
    const revision = residentSelectionRevision;
    conversationSyncInFlight = true;
    try {
        await syncRuntimeRecovery(residentId);
        const conversationsResponse = await apiFetch(`${API_BASE_URL}/residents/${residentId}/conversations`);
        if (!conversationsResponse.ok) throw new Error(`Conversation discovery failed: ${conversationsResponse.status}`);
        const conversationsResult = await conversationsResponse.json();
        if (revision !== residentSelectionRevision || residentId !== selectedResidentId) return;
        const latestConversation = (conversationsResult.data || [])[0];
        if (!latestConversation) {
            activeTurnId = null;
            updateTurnControls();
            if (activeConversationId) {
                activeConversationId = null;
                chatContainer.innerHTML = "";
                showEmptyState("No conversation yet. Send a message to start one.");
            }
            setResidentThinking(false);
            return;
        }
        if (activeConversationId !== latestConversation.id) {
            activeConversationId = latestConversation.id;
            chatContainer.innerHTML = "";
        }
        const stateResponse = await apiFetch(`${API_BASE_URL}/conversations/${latestConversation.id}/state?limit=100`, { cache: "no-store" });
        if (!stateResponse.ok) throw new Error(`Conversation state refresh failed: ${stateResponse.status}`);
        const stateResult = await stateResponse.json();
        if (revision !== residentSelectionRevision || residentId !== selectedResidentId ||
            activeConversationId !== latestConversation.id) return;
        const state = stateResult.data || {};
        (state.messages || []).forEach(renderMessage);
        const activeTurn = (state.active_turns || []).find(turn => turn.status === "running") || null;
        if (activeTurn?.error) showUncertainTurnNotice(activeTurn);
        activeTurnId = activeTurn?.id || null;
        updateTurnControls();
        setResidentThinking(Boolean(activeTurn));
    } catch (error) {
        console.warn("Conversation synchronization unavailable:", error.message);
    } finally {
        conversationSyncInFlight = false;
    }
}

/**
 * Render a message in the chat container
 */
function renderMessage(message) {
    if (message.id) {
        const existing = [...chatContainer.querySelectorAll(".message[data-message-id]")]
            .find(element => element.dataset.messageId === message.id);
        if (existing) return;
    }
    chatContainer.querySelector(".chat-empty-state")?.remove();
    const messageDiv = document.createElement("div");
    messageDiv.className = `message ${message.role}`;
    if (message.id) messageDiv.dataset.messageId = message.id;

    const contentDiv = document.createElement("div");
    contentDiv.className = "message-content";
    contentDiv.textContent = message.content;

    messageDiv.appendChild(contentDiv);
    chatContainer.appendChild(messageDiv);
    scrollToBottom();
}

function updateTurnControls() {
    if (stopBtn) {
        const recovering = !activeTurnId && ['busy', 'unknown'].includes(runtimeRecoveryStatus);
        stopBtn.hidden = !activeTurnId && !recovering;
        stopBtn.disabled = isCancellingTurn || (!activeTurnId && !recovering);
        stopBtn.textContent = isCancellingTurn
            ? (recovering ? "Checking…" : "Stopping…")
            : (recovering ? "Cancel prior run" : "Stop");
        stopBtn.title = recovering
            ? "Checks whether the previous runtime operation is still active and, if so, requests cancellation. It may finish on its own."
            : "Stop the active House conversation turn.";
    }
}

async function syncRuntimeRecovery(residentId = selectedResidentId) {
    if (!residentId) return;
    try {
        const response = await apiFetch(
            `${API_BASE_URL}/residents/${encodeURIComponent(residentId)}/runtime-recovery`,
            { cache: "no-store" }
        );
        const result = await response.json();
        if (!response.ok || !result.success) return;
        if (residentId !== selectedResidentId) return;
        runtimeRecoveryStatus = result.data?.available
            ? (result.data.status || 'unknown')
            : 'none';
        updateTurnControls();
    } catch (error) {
        console.warn("Runtime recovery status unavailable:", error.message);
    }
}

function setResidentThinking(active) {
    let indicator = chatContainer.querySelector(".resident-thinking");
    if (active && !indicator) {
        indicator = document.createElement("div");
        indicator.className = "resident-thinking";
        indicator.setAttribute("role", "status");
        indicator.setAttribute("aria-live", "polite");
        indicator.innerHTML = '<span class="thinking-dots" aria-hidden="true"><span></span><span></span><span></span></span><span>The resident is forming a response...</span>';
        chatContainer.appendChild(indicator);
        scrollToBottom();
    } else if (!active && indicator && !sendingResidentIds.has(selectedResidentId)) {
        indicator.remove();
    }
}

/**
 * Show a non-conversational empty state in the chat pane. This is UI only
 * and must never be represented as a conversation message.
 */
function showEmptyState(text) {
    chatContainer.innerHTML = "";
    const emptyState = document.createElement("div");
    emptyState.className = "chat-empty-state";
    emptyState.textContent = text;
    emptyState.style.cssText = "padding: 32px 20px; text-align: center; color: #888;";
    chatContainer.appendChild(emptyState);
}

/**
 * Show a system message in the chat
 */
function showSystemMessage(text) {
    chatContainer.querySelector(".chat-empty-state")?.remove();
    const messageDiv = document.createElement("div");
    messageDiv.className = "message system";
    messageDiv.textContent = text;
    chatContainer.appendChild(messageDiv);
    scrollToBottom();
}

/**
 * Surface unresolved runtime outcomes without claiming the resident stopped.
 * The durable House turn remains running until backend completion/cancellation
 * is confirmed, so the owner must not blindly resend the same request.
 */
function showUncertainTurnNotice(turn) {
    if (!turn || turn.status !== "running" || !turn.error) return;
    const key = `${turn.id || turn.user_message_id || "unknown"}:${turn.error}`;
    if (reportedUncertainTurnErrors.has(key)) return;
    reportedUncertainTurnErrors.add(key);
    showSystemMessage(
        `The resident's turn is unresolved. The runtime may still be working; do not resend this message until the turn is checked. Runtime detail: ${turn.error}`
    );
}

/**
 * Send a message to the selected resident
 */
async function sendMessage() {
    const text = messageInput.value.trim();
    if (!text || !selectedResidentId || isLoadingResident || sendingResidentIds.has(selectedResidentId)) return;

    // Freeze the recipient and conversation for this turn. Changing residents
    // while the request is in flight must never retarget or misrender the reply.
    const targetResidentId = selectedResidentId;
    const selectionRevision = residentSelectionRevision;
    let targetConversationId = activeConversationId;
    sendingResidentIds.add(targetResidentId);
    updateSendButton();

    const optimisticMessage = {
        id: crypto.randomUUID(),
        role: "user",
        content: text,
        resident_id: targetResidentId,
        conversation_id: targetConversationId,
        created_at: new Date().toISOString()
    };
    renderMessage(optimisticMessage);
    const optimisticElement = chatContainer.lastElementChild;
    messageInput.value = "";
    messageInput.style.height = "auto";

    // The indicator is also driven by shared House turn state in other clients.
    setResidentThinking(true);

    try {
        if (!targetConversationId) {
            const convResponse = await apiFetch(`${API_BASE_URL}/conversations`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    resident_id: targetResidentId,
                    title: text.substring(0, 50)
                })
            });
            const convResult = await convResponse.json();
            if (!convResponse.ok || !convResult.success) {
                throw new Error(convResult.error || `Failed to create conversation: ${convResponse.status}`);
            }
            targetConversationId = convResult.data.id;
            if (selectionRevision === residentSelectionRevision) activeConversationId = targetConversationId;
        }

        const response = await apiFetch(`${API_BASE_URL}/conversations/${targetConversationId}/messages`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ id: optimisticMessage.id, idempotency_key: optimisticMessage.id, role: "user", content: text })
        });
        const result = await response.json();
        if (!response.ok || !result.success) {
            throw new Error(result.error || `House could not accept the message: ${response.status}`);
        }

        // The backend routes by the canonical conversation owner. Only update
        // this visible pane if the user is still viewing the originating resident.
        if (selectionRevision === residentSelectionRevision) setResidentThinking(false);
        if (selectionRevision !== residentSelectionRevision) return;
        const turn = result.data || {};
        optimisticElement?.remove();
        if (turn.user_message) renderMessage(turn.user_message);
        if (turn.assistant_message) renderMessage(turn.assistant_message);
        if (turn.status === "running" && (turn.outcome_uncertain || turn.error)) {
            showUncertainTurnNotice({ ...turn, id: turn.id || optimisticMessage.id });
        } else if (turn.status === "cancelled") {
            showSystemMessage("The resident's response was stopped.");
        } else if (turn.status === "failed") {
            showSystemMessage(`Your message is saved, but the resident could not complete the turn: ${turn.error || "Unknown runtime error"}`);
        } else if (turn.status === "stored") {
            showSystemMessage(turn.error || "Your message is saved in The House. The resident runtime is not currently available.");
        } else if (!turn.assistant_message) {
            showSystemMessage("Your message is saved. The resident has not returned a reply yet.");
        }
        if (conversations.length === 0) await loadConversations(targetResidentId, selectionRevision);
    } catch (error) {
        if (selectionRevision === residentSelectionRevision) setResidentThinking(false);
        if (selectionRevision !== residentSelectionRevision) return;
        console.error("Error sending message:", error);
        showSystemMessage(`Could not confirm the turn: ${error.message}. Refresh this conversation before retrying to avoid sending it twice.`);
    } finally {
        sendingResidentIds.delete(targetResidentId);
        if (selectionRevision === residentSelectionRevision) setResidentThinking(false);
        updateSendButton();
        await syncRuntimeRecovery(targetResidentId);
        updateTurnControls();
        messageInput.focus();
    }
}

async function cancelActiveTurn() {
    if (isCancellingTurn) return;
    const recovering = !activeTurnId && ['busy', 'unknown'].includes(runtimeRecoveryStatus);
    if (recovering) {
        const residentId = selectedResidentId;
        if (!residentId) return;
        const confirmed = window.confirm("The previous runtime operation may still be working and could finish on its own. House will check its current state and, if it is still active, request cancellation. Continue?");
        if (!confirmed) return;
        isCancellingTurn = true;
        updateTurnControls();
        try {
            const response = await apiFetch(
                `${API_BASE_URL}/residents/${encodeURIComponent(residentId)}/runtime-recovery/cancel`,
                { method: "POST" }
            );
            const result = await response.json();
            if (!response.ok || !result.success) throw new Error(result.error || `Recovery was not confirmed: ${response.status}`);
            runtimeRecoveryStatus = 'none';
            showSystemMessage(result.data?.recovered
                ? "The runtime operation had already finished. You can try messaging the resident again."
                : "The previous runtime operation was cancelled and the runtime is idle. You can try messaging the resident again.");
            await syncConversationState();
        } catch (error) {
            console.error("Could not recover resident runtime:", error);
            showSystemMessage(`Could not recover the resident runtime: ${error.message}`);
            await syncRuntimeRecovery(residentId);
        } finally {
            isCancellingTurn = false;
            updateTurnControls();
        }
        return;
    }
    if (!activeConversationId || !activeTurnId) return;
    const conversationId = activeConversationId;
    const turnId = activeTurnId;
    isCancellingTurn = true;
    updateTurnControls();
    try {
        const response = await apiFetch(
            `${API_BASE_URL}/conversations/${encodeURIComponent(conversationId)}/turns/${encodeURIComponent(turnId)}/cancel`,
            { method: "POST" }
        );
        const result = await response.json();
        if (!response.ok || !result.success) {
            throw new Error(result.error || `House could not stop the turn: ${response.status}`);
        }
        activeTurnId = null;
        updateTurnControls();
        await syncConversationState();
    } catch (error) {
        console.error("Could not cancel resident turn:", error);
        showSystemMessage(`Could not stop the resident's response: ${error.message}`);
    } finally {
        isCancellingTurn = false;
        updateTurnControls();
    }
}

/**
 * Create a new resident
 */
async function createResident() {
    const name = residentNameInput.value.trim();
    const systemPrompt = residentPromptInput.value.trim();

    if (!name) {
        alert("Please enter a name for the resident");
        return;
    }

    saveResidentBtn.disabled = true;

    try {
        const response = await apiFetch(`${API_BASE_URL}/residents`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name, system_prompt: systemPrompt || undefined })
        });

        if (!response.ok) {
            const errorData = await response.json();
            throw new Error(errorData.detail || `Failed to create resident: ${response.status}`);
        }

        const result = await response.json();
        // API returns {success: true, data: {...}} for residents
        const resident = result.data || result;
        residents.push(resident);
        renderResidentList();
        selectResident(resident.id);
        closeModal();

    } catch (error) {
        console.error("Error creating resident:", error);
        alert(`Error creating resident: ${error.message}`);
    } finally {
        saveResidentBtn.disabled = false;
    }
}

/**
 * Escape HTML to prevent XSS
 */
function escapeHtml(text) {
    const div = document.createElement("div");
    div.textContent = text;
    return div.innerHTML;
}

/**
 * Scroll chat to the bottom
 */
function scrollToBottom() {
    chatContainer.scrollTop = chatContainer.scrollHeight;
}

/**
 * Open the add resident modal
 */
function openAddResidentModal() {
    residentNameInput.value = "";
    residentPromptInput.value = "";
    addResidentModal.classList.remove("hidden");
    residentNameInput.focus();
}

/**
 * Close the add resident modal
 */
function closeModal() {
    addResidentModal.classList.add("hidden");
}

/**
 * Initialize the UI
 */
async function init() {
    await fetchResidents();
    houseSettingsBtn.addEventListener('click', () => openSettings().catch(e => alert(e.message)));
    editResidentBtn.addEventListener('click', () => openResidentEditor().catch(e => alert(e.message)));
    document.getElementById('closeSettingsBtn').addEventListener('click', () => settingsModal.classList.add('hidden'));
    document.getElementById('cancelSettingsBtn').addEventListener('click', () => settingsModal.classList.add('hidden'));
    document.getElementById('saveSettingsBtn').addEventListener('click', () => saveSettings().catch(e => alert(e.message)));
    document.getElementById('closeEditResidentBtn').addEventListener('click', () => editModal.classList.add('hidden'));
    document.getElementById('cancelEditResidentBtn').addEventListener('click', () => editModal.classList.add('hidden'));
    document.getElementById('saveEditResidentBtn').addEventListener('click', () => saveResidentConfiguration().catch(e => alert(e.message)));

    // Keep every open browser synchronized with House-owned conversation state.
    window.setInterval(syncConversationState, 1500);
    document.addEventListener("visibilitychange", () => {
        if (!document.hidden) syncConversationState();
    });

    // Load conversation history for the first resident if available
    if (residents.length > 0) {
        await selectResident(residents[0].id);
    }

    // Auto-resize textarea
    messageInput.addEventListener("input", function() {
        this.style.height = "auto";
        this.style.height = Math.min(this.scrollHeight, 200) + "px";
        updateSendButton();
    });

    // Event listeners
    sendBtn.addEventListener("click", sendMessage);
    stopBtn?.addEventListener("click", cancelActiveTurn);
    messageInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            sendMessage();
        }
    });

    addResidentBtn.addEventListener("click", openAddResidentModal);
    closeModalBtn.addEventListener("click", closeModal);
    cancelAddBtn.addEventListener("click", closeModal);
    saveResidentBtn.addEventListener("click", createResident);

    // Close modal on outside click
    addResidentModal.addEventListener("click", (e) => {
        if (e.target === addResidentModal) {
            closeModal();
        }
    });
}

// Initialize when DOM is ready
if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
} else {
    init();
}
