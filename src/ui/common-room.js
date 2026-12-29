import { formatHouseUiMessageTime } from "./date-time.js";

const ROOM_IMAGE_MIME_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const ROOM_IMAGE_MAX_FILE_BYTES = 6 * 1024 * 1024;
const ROOM_IMAGE_MAX_TOTAL_BYTES = 8 * 1024 * 1024;
const ROOM_IMAGE_MAX_COUNT = 4;

function readRoomImageAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener("load", () => {
      if (typeof reader.result === "string") resolve(reader.result);
      else reject(new Error("The selected image could not be read."));
    }, { once: true });
    reader.addEventListener("error", () => {
      reject(reader.error || new Error("The selected image could not be read."));
    }, { once: true });
    reader.readAsDataURL(file);
  });
}

const el = (tag, className = "", text = null) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== null && text !== undefined) node.textContent = String(text);
  return node;
};

function messageTime(value) {
  return formatHouseUiMessageTime(value);
}

function responseError(result, fallback) {
  const error = new Error(typeof result?.error === "string" && result.error.trim() ? result.error : fallback);
  error.code = result?.code || null;
  return error;
}

export function mountCommonRoomWorkspace({
  root = document.getElementById("houseSpaceShell"),
  request = (url, init) => fetch(url, init),
  apiBaseUrl = window.location.origin + "/api/v1",
  getAccessRole = () => null,
  getParticipantAvailable = () => getAccessRole() === "user",
  getHiddenResidentIds = () => [],
  onLeaveRoom = () => {},
  onRoomAccessLost = () => {},
  onRoomUpdated = () => {},
} = {}) {
  if (!root) return { setRoute() {}, refresh() {} };

  const $ = id => root.querySelector("#" + id);
  const contextEmpty = $("houseSpaceContextEmpty");
  const contextTitle = $("houseSpaceContextTitle");
  const mainTitle = $("houseSpaceMainTitle");
  const mainSummary = $("houseSpaceMainSummary");
  const mainEyebrow = $("houseSpaceMainEyebrow");
  const conversationList = $("houseSpaceConversationList");
  const mainContent = $("houseSpaceMainContent");
  const peopleList = $("houseSpacePeopleList");
  const peopleDescription = $("houseSpacePeopleDescription");
  const leaveRoomButton = $("houseSpaceLeaveRoomButton");
  const leaveRoomStatus = $("houseSpaceLeaveRoomStatus");
  let currentUserId = null;
  let currentRoute = null;
  let currentRoomId = null;
  let visible = false;
  let room = null;
  let members = [];
  let conversations = [];
  let roomManager = false;
  let roomManagement = null;
  let managementNotice = null;
  let managementAction = null;
  let activeConversationId = null;
  let threadParticipants = [];
  let threadParticipantNotice = null;
  let threadParticipantAction = false;
  let threadParticipantPanel = null;
  let conversationInvitationDialog = null;
  let creatingConversation = false;

  function isResidentSidebarVisible(residentId) {
    if (getAccessRole() !== "owner") return true;
    const hiddenIds = getHiddenResidentIds();
    return Array.isArray(hiddenIds) && !hiddenIds.includes(residentId);
  }

  function getResidentVisibilitySignature() {
    if (getAccessRole() !== "owner") return "all";
    const hiddenIds = getHiddenResidentIds();
    return Array.isArray(hiddenIds)
      ? "owner:" + hiddenIds.slice().sort().join("\\u0000")
      : "owner:loading";
  }

  let residentVisibilitySignature = getResidentVisibilitySignature();
  let conversationInvitationAction = false;
  let participantLoadGeneration = 0;
  let loadGeneration = 0;
  let messageGeneration = 0;
  const messageRefreshPromises = new Map();
  let messageHistoryConversationId = null;
  let messageHistoryLoaded = false;
  let lastMessageSequence = 0;
  let pollTimer = null;
  let busy = false;

  function isHumanParticipantSession() {
    const role = getAccessRole();
    return role === "user" || (role === "owner" && getParticipantAvailable());
  }

  function isOwnerAdminSession() {
    return getAccessRole() === "owner" && getParticipantAvailable();
  }

  function participantScopedPath(path, init = {}) {
    if (getAccessRole() !== "owner" || !getParticipantAvailable() ||
        String(init.method || "GET").toUpperCase() !== "GET") return path;
    const queryIndex = path.indexOf("?");
    const pathname = queryIndex >= 0 ? path.slice(0, queryIndex) : path;
    const query = queryIndex >= 0 ? path.slice(queryIndex) : "";
    if (pathname === "/rooms") return "/participant/rooms" + query;
    if (/^\/rooms\/[^/]+(?:\/members)?$/.test(pathname)) {
      return pathname.replace(/^\/rooms/, "/participant/rooms") + query;
    }
    return path;
  }

  async function api(path, init = {}) {
    const requestPath = participantScopedPath(path, init);
    const response = await request(apiBaseUrl + requestPath, {
      ...init,
      credentials: "same-origin",
      cache: init.cache || "no-store",
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok || result.success !== true) {
      const error = responseError(result, "House could not complete this request.");
      error.status = response.status;
      throw error;
    }
    return result.data;
  }

  async function loadRoomMessageAttachmentImage(image, attachmentPath) {
    try {
      const response = await request(apiBaseUrl + attachmentPath, {
        credentials: "same-origin",
        cache: "force-cache",
      });
      if (!response.ok) throw new Error("Attachment request failed: " + response.status);
      const blob = await response.blob();
      if (!blob.type.startsWith("image/")) {
        throw new Error("The attachment response was not an image.");
      }
      const objectUrl = URL.createObjectURL(blob);
      image.addEventListener("load", () => URL.revokeObjectURL(objectUrl), { once: true });
      image.addEventListener("error", () => {
        URL.revokeObjectURL(objectUrl);
        image.alt = "Attached image could not be displayed";
      }, { once: true });
      image.src = objectUrl;
      if (typeof image.decode === "function") {
        try { await image.decode(); } catch { /* the image error state remains visible */ }
        image.removeAttribute("data-loading");
      }
    } catch (error) {
      image.alt = "Attached image unavailable: " + error.message;
      image.title = image.alt;
      image.removeAttribute("data-loading");
    }
  }

  function renderRoomMessageAttachments(article, message) {
    const attachments = Array.isArray(message.attachments)
      ? message.attachments.filter(item =>
        typeof item?.id === "string" && ROOM_IMAGE_MIME_TYPES.has(item.mime_type))
      : [];
    if (!attachments.length || !message.id || !message.conversation_id) return;

    const gallery = el("div", "house-room-message-attachments");
    for (const attachment of attachments) {
      const image = el("img", "house-room-message-attachment");
      image.alt = "Image attached to this message";
      image.loading = "lazy";
      image.decoding = "async";
      image.dataset.loading = "true";
      const attachmentPath = "/conversations/" + encodeURIComponent(message.conversation_id) +
        "/messages/" + encodeURIComponent(message.id) +
        "/attachments/" + encodeURIComponent(attachment.id);
      image.title = "Open image in a new tab";
      image.addEventListener("click", () => {
        window.open(apiBaseUrl + attachmentPath, "_blank", "noopener");
      });
      void loadRoomMessageAttachmentImage(image, attachmentPath);
      gallery.append(image);
    }
    article.append(gallery);
  }

  function setStatus(message, isError = false) {
    const status = $("houseRoomLiveStatus");
    if (!status) return;
    status.textContent = message || "";
    status.dataset.state = isError ? "error" : "normal";
  }

  function setSelectedConversationQuery(conversationId) {
    const url = new URL(window.location.href);
    if (conversationId) url.searchParams.set("conversation", conversationId);
    else url.searchParams.delete("conversation");
    window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
  }

  function stopPolling() {
    if (pollTimer !== null) window.clearInterval(pollTimer);
    pollTimer = null;
  }

  function startPolling() {
    stopPolling();
    pollTimer = window.setInterval(() => {
      if (!visible || !["common-room", "room"].includes(currentRoute) || !room) return;
      void refreshConversations(true);
      if (activeConversationId) void refreshMessages(activeConversationId, true);
    }, 8000);
  }

  function memberName(member) {
    return member.member_kind === "user"
      ? (member.user?.display_name || "House member")
      : (member.resident?.name || "Resident");
  }

  function residentMembers() {
    return members.filter(member =>
      member.member_kind === "resident" &&
      member.resident?.id &&
      isResidentSidebarVisible(member.member_id));
  }

  function humanMembers() {
    return members.filter(member => member.member_kind === "user" && member.user?.id);
  }

  function isCurrentUserRoomOwner() {
    return currentRoute === "room" && isHumanParticipantSession() && currentUserId &&
      room?.owner_kind === "user" && room.owner_id === currentUserId;
  }

  function canManageCurrentRoom() {
    if (currentRoute !== "room" || !isHumanParticipantSession() || !currentUserId || !room) return false;
    return isCurrentUserRoomOwner() || members.some(member =>
      member.member_kind === "user" && member.member_id === currentUserId && member.role === "admin");
  }

  async function refreshRoomManagement() {
    if (!roomManager || !currentRoomId || !visible) return;
    const generation = loadGeneration;
    try {
      const data = await api("/rooms/" + encodeURIComponent(currentRoomId) + "/management");
      if (!visible || generation !== loadGeneration || currentRoute !== "room") return;
      roomManagement = data;
      members = Array.isArray(data.members) ? data.members : members;
      const nextRoom = data.room || room;
      const roomChanged = Boolean(nextRoom && room &&
        (nextRoom.name !== room.name || nextRoom.description !== room.description));
      room = nextRoom;
      if (roomChanged) {
        const title = room.name || "Invite-only space";
        if (contextTitle) contextTitle.textContent = title;
        if (mainTitle) mainTitle.textContent = title;
        if (mainSummary) mainSummary.textContent = "An invite-only space · " + (room.type || "private");
        onRoomUpdated(room);
      }
      renderPeople();
    } catch (error) {
      if (!visible || generation !== loadGeneration || currentRoute !== "room") return;
      roomManager = false;
      roomManagement = null;
      managementNotice = {
        message: error.message || "Room management access changed. Reload this space to refresh permissions.",
        error: true,
      };
      renderPeople();
    }
  }

  function renderRoomManagement() {
    const section = el("section", "house-room-management");
    section.append(el("h3", "house-room-people-group-title", "Manage this space"));
    section.append(el("p", "house-room-management-intro",
      "Invitations do not grant access until accepted. New members can see conversation history from the time they join."));
    if (roomManagement?.error) {
      section.append(el("p", "house-room-management-error", roomManagement.error));
      return section;
    }
    const data = roomManagement || {};
    const currentRoom = data.room || room || {};
    if (currentRoom.owner_kind !== "house") {
      const detailsForm = el("form", "house-room-details-form");
      const detailsHeading = el("h4", "house-room-management-subtitle", "Space details");
      const nameLabel = el("label", "house-room-management-label", "Space name");
      const nameInput = el("input", "house-room-management-input");
      nameInput.type = "text";
      nameInput.name = "name";
      nameInput.required = true;
      nameInput.minLength = 2;
      nameInput.maxLength = 80;
      nameInput.value = currentRoom.name || "";
      nameLabel.append(nameInput);
      const descriptionLabel = el("label", "house-room-management-label", "Description");
      const descriptionInput = el("textarea", "house-room-management-input house-room-management-textarea");
      descriptionInput.name = "description";
      descriptionInput.rows = 3;
      descriptionInput.maxLength = 500;
      descriptionInput.value = currentRoom.description || "";
      descriptionLabel.append(descriptionInput);
      const detailsButton = el("button", "house-room-management-button", "Save details");
      detailsButton.type = "submit";
      detailsButton.disabled = Boolean(managementAction);
      detailsForm.append(detailsHeading, nameLabel, descriptionLabel, detailsButton);
      detailsForm.addEventListener("submit", event => {
        event.preventDefault();
        void saveRoomDetails(nameInput.value, descriptionInput.value);
      });
      section.append(detailsForm);
      section.append(el("p", "house-room-management-intro",
        "Visibility and ownership cannot be changed here. Name and description updates are recorded in the room journal."));
    } else {
      section.append(el("p", "house-room-management-intro",
        "House Admin remains responsible for this space's name and description. Your linked human participant can manage invitations and members."));
    }

    const inviteForm = el("form", "house-room-management-invite");
    const label = el("label", "house-room-management-label", "Invite a person or resident");
    const select = el("select", "house-room-management-select");
    select.name = "invitee";
    select.required = true;
    const placeholder = el("option", "", "Choose an active House member or resident");
    placeholder.value = "";
    placeholder.disabled = true;
    placeholder.selected = true;
    select.append(placeholder);
    const people = Array.isArray(data.invitees) ? data.invitees : [];
    const residents = Array.isArray(data.resident_invitees)
      ? data.resident_invitees.filter(resident => isResidentSidebarVisible(resident?.id))
      : [];
    const invitees = [
      ...people.map(user => ({
        kind: "user",
        id: user.id,
        label: (user.display_name || user.login_name || "House user") +
          (user.login_name ? " · @" + user.login_name : ""),
      })),
      ...residents.map(resident => ({
        kind: "resident",
        id: resident.id,
        label: resident.name || "Resident",
      })),
    ].sort((a, b) => a.label.localeCompare(b.label));
    for (const invitee of invitees) {
      const option = el("option", "",
        (invitee.kind === "resident" ? "Resident · " : "Person · ") + invitee.label);
      option.value = invitee.kind + ":" + invitee.id;
      select.append(option);
    }
    if (!invitees.length) {
      select.disabled = true;
      label.append(select);
      inviteForm.append(label, el("p", "house-room-management-empty",
        "There are no other active House people or residents available to invite."));
    } else {
      label.append(select);
      const inviteButton = el("button", "house-room-management-button", "Send invitation");
      inviteButton.type = "submit";
      inviteButton.disabled = Boolean(managementAction);
      inviteForm.append(label, inviteButton);
      inviteForm.addEventListener("submit", event => {
        event.preventDefault();
        const separator = select.value.indexOf(":");
        if (separator < 0) return;
        void sendRoomInvitation(select.value.slice(0, separator), select.value.slice(separator + 1));
      });
    }
    section.append(inviteForm);

    const pending = (Array.isArray(data.pending_invitations) ? data.pending_invitations : [])
      .filter(invitation => invitation.invitee_kind !== "resident" ||
        isResidentSidebarVisible(invitation.invitee_id));
    const pendingSection = el("div", "house-room-pending-invitations");
    pendingSection.append(el("h4", "house-room-management-subtitle", "Pending invitations · " + pending.length));
    if (!pending.length) {
      pendingSection.append(el("p", "house-room-management-empty", "No invitations are waiting for a response."));
    } else {
      const list = el("ul", "house-room-pending-list");
      for (const invitation of pending) {
        const item = el("li", "house-room-pending-item");
        const copy = el("span", "house-room-pending-copy");
        const inviteeLabel = invitation.invitee_kind === "resident" ? "Resident · " : "Person · ";
        copy.append(el("strong", "", inviteeLabel +
          (invitation.invitee_display_name || invitation.invitee_login_name || "House member")));
        const expiry = invitation.expires_at ? messageTime(invitation.expires_at) : "";
        copy.append(el("small", "", expiry ? "Expires " + expiry : "Waiting for acceptance"));
        const withdraw = el("button", "house-room-management-quiet", "Withdraw");
        withdraw.type = "button";
        withdraw.disabled = Boolean(managementAction);
        withdraw.addEventListener("click", () => void withdrawRoomInvitation(invitation));
        item.append(copy, withdraw);
        list.append(item);
      }
      pendingSection.append(list);
    }
    section.append(pendingSection);
    const settingsHistory = Array.isArray(data.settings_history) ? data.settings_history : [];
    const historySection = el("div", "house-room-settings-history");
    historySection.append(el("h4", "house-room-management-subtitle", "Recent detail changes"));
    if (!settingsHistory.length) {
      historySection.append(el("p", "house-room-management-empty", "No detail changes recorded yet."));
    } else {
      const historyList = el("ul", "house-room-settings-history-list");
      for (const event of settingsHistory.slice(0, 5)) {
        const item = el("li", "house-room-settings-history-item");
        const details = event.details || {};
        const nameChanged = details.previous_name !== details.name;
        const descriptionChanged = details.previous_description !== details.description;
        const changeCopy = nameChanged && descriptionChanged ? "Name and description updated"
          : nameChanged ? "Name changed from “" + details.previous_name + "” to “" + details.name + "”"
            : "Description updated";
        item.append(el("span", "", changeCopy));
        item.append(el("small", "", messageTime(event.created_at)));
        historyList.append(item);
      }
      historySection.append(historyList);
    }
    section.append(historySection);

    const notice = el("p", "house-room-management-status", managementNotice?.message || "Space and membership changes are recorded in the room journal.");
    notice.setAttribute("role", "status");
    notice.setAttribute("aria-live", "polite");
    if (managementNotice?.error) notice.dataset.state = "error";
    section.append(notice);
    return section;
  }

  async function saveRoomDetails(name, description) {
    if (!roomManager || !currentRoomId || managementAction) return;
    managementAction = "details";
    managementNotice = { message: "Saving space details…" };
    renderPeople();
    try {
      await api("/rooms/" + encodeURIComponent(currentRoomId) + "/management", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, description }),
      });
      managementAction = null;
      managementNotice = { message: "Space details saved." };
      await refreshRoomManagement();
    } catch (error) {
      managementAction = null;
      managementNotice = { message: error.message || "Space details could not be saved.", error: true };
      renderPeople();
    }
  }

  async function sendRoomInvitation(inviteeKind, inviteeId) {
    if (!roomManager || !currentRoomId || !["user", "resident"].includes(inviteeKind) ||
        !inviteeId || managementAction) return;
    managementAction = "invite";
    managementNotice = { message: "Sending invitation…" };
    renderPeople();
    try {
      await api("/rooms/" + encodeURIComponent(currentRoomId) + "/invitations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          invitee_kind: inviteeKind,
          invitee_id: inviteeId,
          history_access: "from_acceptance",
        }),
      });
      managementNotice = {
        message: inviteeKind === "resident"
          ? "Invitation sent. The resident will decide through its own House autonomy."
          : "Invitation sent. The person must accept before joining this space.",
      };
      managementAction = null;
      await refreshRoomManagement();
    } catch (error) {
      managementAction = null;
      managementNotice = { message: error.message || "The invitation could not be sent.", error: true };
      renderPeople();
    }
  }

  async function grantLinkedOwnerParticipantRoomManager() {
    if (!isOwnerAdminSession() || currentRoute !== "room" || !currentRoomId ||
        room?.owner_kind !== "house" || managementAction) return;
    const alreadyMember = members.some(member =>
      member.member_kind === "user" && member.member_id === "house-owner");
    const action = alreadyMember ? "promote" : "add";
    if (!window.confirm(
      "Grant the linked human participant space administrator access? House Admin remains the accountable owner. " +
      "Existing membership history limits are preserved; this does not grant House Admin access to private conversations."
    )) return;

    managementAction = "grant-linked-owner-participant";
    managementNotice = { message: "Granting linked participant access…" };
    renderPeople();
    try {
      await api("/admin/rooms/" + encodeURIComponent(currentRoomId) +
        "/linked-owner-participant-manager", { method: "POST" });
      const roster = await api("/rooms/" + encodeURIComponent(currentRoomId) + "/members");
      members = Array.isArray(roster) ? roster : members;
      roomManager = canManageCurrentRoom();
      managementAction = null;
      managementNotice = {
        message: action === "promote"
          ? "Your linked human participant is now a space administrator. House Admin remains the owner."
          : "Your linked human participant has been added as a space administrator. House Admin remains the owner.",
      };
      if (roomManager) await refreshRoomManagement();
      else renderPeople();
    } catch (error) {
      managementAction = null;
      managementNotice = {
        message: error.message || "Linked participant access could not be granted.",
        error: true,
      };
      renderPeople();
    }
  }

  async function withdrawRoomInvitation(invitation) {
    if (!roomManager || !invitation?.id || managementAction) return;
    managementAction = "withdraw:" + invitation.id;
    managementNotice = { message: "Withdrawing invitation…" };
    renderPeople();
    try {
      await api("/room-invitations/" + encodeURIComponent(invitation.id), { method: "DELETE" });
      managementAction = null;
      managementNotice = { message: "Invitation withdrawn." };
      await refreshRoomManagement();
    } catch (error) {
      managementAction = null;
      managementNotice = { message: error.message || "The invitation could not be withdrawn.", error: true };
      renderPeople();
    }
  }

  async function removeRoomMember(member) {
    if (!roomManager || !currentRoomId || !member ||
        !["user", "resident"].includes(member.member_kind) ||
        (member.member_kind === "user" && member.member_id === currentUserId) ||
        (member.member_kind === "user" && member.role === "admin" && !isCurrentUserRoomOwner()) ||
        (room?.owner_kind === member.member_kind && member.member_id === room.owner_id) ||
        managementAction) return;
    const label = member.member_kind === "resident"
      ? (member.resident?.name || "this resident")
      : (member.user?.display_name || "this member");
    if (typeof window.confirm === "function" &&
        !window.confirm("Remove " + label + " from " + (room?.name || "this space") + "? They will lose access to its conversations.")) return;
    managementAction = "remove:" + member.member_kind + ":" + member.member_id;
    managementNotice = { message: "Removing member…" };
    renderPeople();
    try {
      await api("/rooms/" + encodeURIComponent(currentRoomId) + "/members/" +
        member.member_kind + "/" + encodeURIComponent(member.member_id), { method: "DELETE" });
      managementAction = null;
      managementNotice = { message: label + " was removed from this space." };
      await refreshRoomManagement();
    } catch (error) {
      managementAction = null;
      managementNotice = { message: error.message || "The member could not be removed.", error: true };
      renderPeople();
    }
  }

  async function changeRoomMemberRole(member, nextRole) {
    if (!isCurrentUserRoomOwner() || !currentRoomId || !member ||
        member.member_kind !== "user" || member.member_id === room?.owner_id ||
        !["member", "admin"].includes(nextRole) || managementAction) return;
    const label = member.user?.display_name || "this member";
    const verb = nextRole === "admin" ? "make a space administrator" : "remove space administrator privileges from";
    const consequence = nextRole === "admin"
      ? "They will be able to invite users and remove ordinary members, but only you can appoint administrators."
      : "They will keep ordinary space membership and conversation access.";
    if (typeof window.confirm === "function" &&
        !window.confirm("Are you sure you want to " + verb + " " + label + "? " + consequence)) return;
    managementAction = "role:" + member.member_id;
    managementNotice = { message: nextRole === "admin" ? "Updating administrator access…" : "Updating membership role…" };
    renderPeople();
    try {
      await api("/rooms/" + encodeURIComponent(currentRoomId) + "/members/user/" +
        encodeURIComponent(member.member_id) + "/role", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ role: nextRole }),
        });
      managementAction = null;
      managementNotice = {
        message: nextRole === "admin"
          ? label + " is now a space administrator."
          : label + " is now an ordinary space member.",
      };
      await refreshRoomManagement();
    } catch (error) {
      managementAction = null;
      managementNotice = { message: error.message || "The room role could not be updated.", error: true };
      renderPeople();
    }
  }

  function renderPeople() {
    if (!peopleList) return;
    peopleList.replaceChildren();
    const visibleMembers = [...humanMembers(), ...residentMembers()]
      .sort((a, b) => memberName(a).localeCompare(memberName(b)));
    if (peopleDescription) {
      peopleDescription.textContent = currentRoute === "room"
        ? "People and residents who have accepted access to this invite-only space. Conversation participation and history access remain separate."
        : "Everyone with an active House account or resident identity can enter the Common Room. Individual conversations still have their own participation and history rules.";
    }
    if (roomManager && currentRoute === "room") {
      peopleList.append(renderRoomManagement());
    } else if (currentRoute === "room" && isHumanParticipantSession()) {
      const accessNotice = el("section", "house-room-management");
      accessNotice.append(el("h3", "house-room-people-group-title", "Space invitations"));
      accessNotice.append(el("p", "house-room-management-intro",
        room?.owner_kind === "house"
          ? "This space is owned by House Admin. Your linked human participant does not inherit Admin ownership. House Admin can explicitly grant that participant its own space administrator membership."
          : "Only the space owner or a space administrator can invite people and residents to this space."));
      if (room?.owner_kind === "house" && isOwnerAdminSession()) {
        const linkedMember = members.find(member =>
          member.member_kind === "user" && member.member_id === "house-owner");
        const grantButton = el("button", "house-room-management-button",
          linkedMember ? "Make my human participant a space administrator" : "Add my human participant as a space administrator");
        grantButton.type = "button";
        grantButton.disabled = Boolean(managementAction);
        grantButton.addEventListener("click", () => void grantLinkedOwnerParticipantRoomManager());
        accessNotice.append(grantButton);
        if (managementNotice?.message) {
          const status = el("p", "house-room-management-status", managementNotice.message);
          status.setAttribute("role", "status");
          status.setAttribute("aria-live", "polite");
          if (managementNotice.error) status.dataset.state = "error";
          accessNotice.append(status);
        }
      }
      peopleList.append(accessNotice);
    }

    const group = el("section", "house-room-people-group");
    group.append(el("h3", "house-room-people-group-title", "Members · " + visibleMembers.length));
    const ul = el("ul", "house-room-people-items");
    for (const member of visibleMembers) {
      const item = el("li", "house-room-person");
      const name = memberName(member);
      const avatar = el("span", "house-room-person-mark", name.trim().slice(0, 1).toLocaleUpperCase() || "?");
      avatar.setAttribute("aria-hidden", "true");
      const details = el("span", "house-room-person-details");
      details.append(el("strong", "", name));
      const kindLabel = member.member_kind === "resident" ? "Resident" : "Person";
      const isRoomOwner = room?.owner_kind === member.member_kind && member.member_id === room.owner_id;
      const roleLabel = isRoomOwner ? "Space owner"
        : member.member_kind === "user" && member.role === "admin" ? "Space administrator" : null;
      details.append(el("small", "", roleLabel ? kindLabel + " · " + roleLabel : kindLabel));
      item.append(avatar, details);
      const isOtherHuman = member.member_kind === "user" && member.member_id !== currentUserId;
      const isRemovableResident = member.member_kind === "resident";
      if (roomManager && currentRoute === "room" && !isRoomOwner &&
          (isOtherHuman || isRemovableResident)) {
        const actions = el("div", "house-room-member-actions");
        if (isOtherHuman && isCurrentUserRoomOwner()) {
          const nextRole = member.role === "admin" ? "member" : "admin";
          const roleButton = el("button", "house-room-management-quiet house-room-member-role",
            managementAction === "role:" + member.member_id
              ? "Updating…"
              : nextRole === "admin" ? "Make admin" : "Remove admin");
          roleButton.type = "button";
          roleButton.disabled = Boolean(managementAction);
          roleButton.setAttribute("aria-label",
            (nextRole === "admin" ? "Make " : "Remove administrator role from ") + name);
          roleButton.addEventListener("click", () => void changeRoomMemberRole(member, nextRole));
          actions.append(roleButton);
        }
        if (member.role !== "admin" || isCurrentUserRoomOwner()) {
          const remove = el("button", "house-room-management-quiet house-room-member-remove",
            managementAction === "remove:" + member.member_kind + ":" + member.member_id ? "Removing…" : "Remove");
          remove.type = "button";
          remove.disabled = Boolean(managementAction);
          remove.setAttribute("aria-label", "Remove " + name + " from this space");
          remove.addEventListener("click", () => void removeRoomMember(member));
          actions.append(remove);
        }
        if (actions.childElementCount) item.append(actions);
      }
      ul.append(item);
    }
    group.append(ul);
    peopleList.append(group);
    if (!visibleMembers.length) {
      peopleList.append(el("p", "house-room-empty", "No active members are currently visible."));
    }
  }
  async function openConversationInvitations() {
    if (!isHumanParticipantSession() || !visible || conversationInvitationDialog?.open) return;

    const dialog = el("dialog", "house-room-conversation-invitation-dialog");
    dialog.style.cssText = "width:min(620px,calc(100vw - 28px));max-height:85vh;overflow:auto;border:1px solid var(--house-border);border-radius:14px;background:var(--house-surface);color:var(--house-text);padding:20px;";
    const heading = el("h2", "", "Conversation invitations");
    const introduction = el("p", "house-room-management-intro",
      "These invitations are separate from space membership. Accepting one joins only that conversation.");
    const status = el("p", "house-room-thread-participant-status");
    status.setAttribute("role", "status");
    status.setAttribute("aria-live", "polite");
    const list = el("div", "house-room-conversation-invitation-list");
    list.style.cssText = "display:grid;gap:10px;margin:12px 0;";
    const close = el("button", "house-room-action-button", "Close");
    close.type = "button";
    close.addEventListener("click", () => dialog.close());
    dialog.append(heading, introduction, status, list, close);
    dialog.addEventListener("close", () => {
      dialog.remove();
      if (conversationInvitationDialog === dialog) conversationInvitationDialog = null;
    }, { once: true });
    document.body.append(dialog);
    conversationInvitationDialog = dialog;
    dialog.showModal();
    status.textContent = "Loading invitations…";

    try {
      const rows = await api("/conversations/invitations");
      const invitations = (Array.isArray(rows) ? rows : [])
        .filter(invitation => typeof invitation?.room_id === "string" && invitation.room_id);
      list.replaceChildren();
      if (!invitations.length) {
        status.textContent = "There are no pending Common Room or Invite Only conversation invitations.";
        return;
      }
      status.textContent = invitations.length + " pending invitation" +
        (invitations.length === 1 ? "" : "s");
      for (const invitation of invitations) {
        const card = el("article", "house-room-conversation-invitation");
        card.style.cssText = "padding:12px;border:1px solid var(--house-border);border-radius:10px;";
        card.append(el("strong", "", invitation.summary || "House conversation"));
        const location = invitation.room_id === room?.id
          ? (currentRoute === "room" ? "this Invite Only space" : "the Common Room")
          : "another House space";
        card.append(el("p", "house-room-management-intro",
          "Invited by " + (invitation.invited_by_name || "a House participant") + " · " + location));
        const actions = el("div", "house-room-conversation-invitation-actions");
        actions.style.cssText = "display:flex;gap:8px;justify-content:flex-end;margin-top:10px;";
        const accept = el("button", "house-room-action-button", "Accept");
        const decline = el("button", "house-room-management-quiet", "Decline");
        accept.type = "button";
        decline.type = "button";
        const respond = async decision => {
          if (conversationInvitationAction) return;
          conversationInvitationAction = true;
          accept.disabled = true;
          decline.disabled = true;
          status.textContent = decision === "accept" ? "Accepting invitation…" : "Declining invitation…";
          try {
            await api("/conversations/" + encodeURIComponent(invitation.conversation_id) +
              "/invitations/" + decision, { method: "POST" });
            card.remove();
            if (decision === "decline") {
              status.textContent = "Invitation declined.";
            } else if (invitation.room_id === room?.id) {
              status.textContent = "Invitation accepted. Opening conversation…";
              dialog.close();
              await refreshConversations(false);
              if (conversations.some(item => item.id === invitation.conversation_id)) {
                await selectConversation(invitation.conversation_id);
              } else {
                setStatus("Invitation accepted, but the conversation is not currently available in this space.", true);
              }
            } else {
              status.textContent = "Invitation accepted. Open the invited space from the rail to find its conversation.";
            }
          } catch (error) {
            status.textContent = error.message || "The invitation could not be updated.";
            accept.disabled = false;
            decline.disabled = false;
          } finally {
            conversationInvitationAction = false;
          }
        };
        accept.addEventListener("click", () => void respond("accept"));
        decline.addEventListener("click", () => void respond("decline"));
        actions.append(accept, decline);
        card.append(actions);
        list.append(card);
      }
    } catch (error) {
      status.textContent = error.message || "Conversation invitations could not be loaded.";
    }
  }

  function renderConversationList() {
    if (!conversationList) return;
    conversationList.replaceChildren();
    if (isHumanParticipantSession()) {
      const invitations = el("button", "house-room-new-button", "Conversation invitations");
      invitations.type = "button";
      invitations.addEventListener("click", () => void openConversationInvitations());
      conversationList.append(invitations);
    }
    const create = el("button", "house-room-new-button", "+ New conversation");
    create.type = "button";
    create.addEventListener("click", renderCreateForm);
    conversationList.append(create);
    if (!conversations.length) {
      conversationList.append(el("p", "house-room-empty", "No conversations yet. Start one to open the first discussion."));
      return;
    }
    const list = el("div", "house-room-conversation-items");
    for (const conversation of conversations) {
      const button = el("button", "house-room-conversation-item" +
        (conversation.id === activeConversationId ? " is-selected" : ""));
      button.type = "button";
      button.setAttribute("aria-current", conversation.id === activeConversationId ? "true" : "false");
      const title = conversation.title || conversation.summary || "Conversation";
      const top = el("span", "house-room-conversation-title");
      top.append(el("strong", "", title));
      if (conversation.is_primary) top.append(el("span", "house-room-primary-badge", "PRIMARY"));
      const bottom = el("span", "house-room-conversation-meta");
      const resident = residentMembers().find(member => member.member_id === conversation.resident_id);
      bottom.textContent = (resident ? memberName(resident) : "House conversation") +
        (Number(conversation.unread_count) > 0 ? " · " + conversation.unread_count + " unread" : "");
      button.append(top, bottom);
      button.addEventListener("click", () => selectConversation(conversation.id));
      list.append(button);
    }
    conversationList.append(list);
  }

  function renderEmptyMain(title, detail, actionLabel = null, action = null) {
    creatingConversation = false;
    mainContent.replaceChildren();
    const panel = el("div", "house-room-empty-state");
    panel.append(el("span", "house-space-welcome-mark", "⌂"));
    panel.append(el("p", "house-space-state-label", currentRoute === "room" ? "INVITE ONLY" : "COMMON ROOM"));
    panel.append(el("h2", "", title));
    panel.append(el("p", "", detail));
    if (actionLabel && action) {
      const button = el("button", "house-room-action-button", actionLabel);
      button.type = "button";
      button.addEventListener("click", action);
      panel.append(button);
    }
    mainContent.append(panel);
  }

  function renderLoading() {
    creatingConversation = false;
    if (conversationList) conversationList.replaceChildren(el("p", "house-room-empty", "Loading conversations…"));
    renderEmptyMain(
      currentRoute === "room" ? "Opening invite-only space…" : "Opening the Common Room…",
      currentRoute === "room" ? "Rechecking membership and loading this space." : "Loading authorized conversations and the public member roster.",
    );
  }

  function renderError(error) {
    const detail = error?.message || "The selected space could not be loaded.";
    if (conversationList) {
      conversationList.replaceChildren(el("p", "house-room-error", detail));
      const retry = el("button", "house-room-action-button", "Try again");
      retry.type = "button";
      retry.addEventListener("click", () => void loadRoom());
      conversationList.append(retry);
    }
    renderEmptyMain(currentRoute === "room" ? "This invite-only space could not load." : "The Common Room could not load.", detail, "Retry", () => void loadRoom());
  }

  function renderCreateForm() {
    if (!mainContent || !room) return;
    creatingConversation = true;
    const role = getAccessRole();
    const ownerManagedCommonRoomCreation = role === "owner" && !getParticipantAvailable();
    const isCommonRoom = currentRoute === "common-room";
    mainContent.replaceChildren();
    const card = el("section", "house-room-create-card");
    card.append(el("p", "house-space-state-label", currentRoute === "room" ? "INVITE ONLY" : "COMMON ROOM"));
    card.append(el("h2", "", "Start a conversation"));
    card.append(el("p", "house-room-form-intro",
      isCommonRoom
        ? "Choose a lead resident, then invite any mix of people and additional residents. Each invitation stays pending until its recipient accepts."
        : currentRoute === "room"
          ? "Choose a resident to include in this space. You will participate in the new conversation; other members can be invited through the conversation's separate acceptance flow."
          : "Choose a resident to include. You will be a participant in the new conversation; other people can be invited later."));
    const form = el("form", "house-room-create-form");
    const residentLabel = el("label", "house-room-form-label", "Lead resident");
    const residentSelect = el("select", "house-room-form-select");
    residentSelect.required = true;
    residentSelect.append(new Option("Choose a resident…", ""));
    for (const member of residentMembers().sort((a, b) => memberName(a).localeCompare(memberName(b)))) {
      residentSelect.append(new Option(memberName(member), member.member_id));
    }
    residentLabel.append(residentSelect);
    const titleLabel = el("label", "house-room-form-label", "Conversation title (optional)");
    const titleInput = el("input", "house-room-form-input");
    titleInput.type = "text";
    titleInput.maxLength = 100;
    titleInput.placeholder = "e.g. House plans";
    titleLabel.append(titleInput);
    form.append(residentLabel, titleLabel);

    const selectedResidentInvitees = [];
    if (isCommonRoom) {
      const inviteablePeople = humanMembers()
        .filter(member => member.member_id !== currentUserId);
      const inviteableResidents = isHumanParticipantSession() ? residentMembers() : [];
      const invitees = [
        ...inviteablePeople.map(member => ({ member, inviteeKind: "user" })),
        ...inviteableResidents.map(member => ({ member, inviteeKind: "resident" })),
      ].sort((a, b) => memberName(a.member).localeCompare(memberName(b.member)) ||
        a.inviteeKind.localeCompare(b.inviteeKind));

      const fieldset = el("fieldset", "house-room-invitees");
      fieldset.append(el("legend", "house-room-form-label", "Invite participants"));
      if (!invitees.length) {
        fieldset.append(el("p", "house-room-empty",
          "No other active House people or residents are available to invite."));
      } else {
        for (const invitee of invitees) {
          const label = el("label", "house-room-invitee");
          const checkbox = el("input");
          checkbox.type = "checkbox";
          checkbox.dataset.inviteeKind = invitee.inviteeKind;
          checkbox.value = invitee.member.member_id;
          if (invitee.inviteeKind === "resident") selectedResidentInvitees.push(checkbox);
          const typeLabel = invitee.inviteeKind === "resident" ? "Resident" : "Person";
          label.append(checkbox, el("span", "", memberName(invitee.member) + " · " + typeLabel));
          fieldset.append(label);
        }
      }
      form.append(fieldset);

      if (isHumanParticipantSession()) {
        form.append(el("p", "house-room-form-note",
          "The lead resident is included automatically. Additional residents receive separate invitations and decide whether to join."));
        residentSelect.addEventListener("change", () => {
          for (const checkbox of selectedResidentInvitees) {
            if (checkbox.value === residentSelect.value) checkbox.checked = false;
            checkbox.disabled = checkbox.value === residentSelect.value;
          }
        });
      }
    }

    const actions = el("div", "house-room-form-actions");
    const submit = el("button", "house-room-action-button", "Create conversation");
    submit.type = "submit";
    const cancel = el("button", "house-room-cancel-button", "Cancel");
    cancel.type = "button";
    cancel.addEventListener("click", () => {
      if (activeConversationId) void selectConversation(activeConversationId);
      else renderEmptyMain("No conversation selected.", "Choose a conversation from the list, or start a new one.");
    });
    actions.append(submit, cancel);
    form.append(actions);
    const feedback = el("p", "house-room-form-feedback");
    feedback.setAttribute("role", "status");
    form.addEventListener("submit", async event => {
      event.preventDefault();
      if (busy) return;
      const residentId = residentSelect.value;
      if (!residentId) {
        feedback.textContent = "Choose a lead resident.";
        return;
      }
      const title = titleInput.value.trim();
      const selectedUsers = [...form.querySelectorAll('input[data-invitee-kind="user"]:checked')]
        .map(input => input.value);
      const selectedResidents = selectedResidentInvitees
        .filter(input => input.checked && input.value !== residentId)
        .map(input => input.value);
      if (ownerManagedCommonRoomCreation && !selectedUsers.length) {
        feedback.textContent = "Invite at least one active House member.";
        return;
      }
      busy = true;
      submit.disabled = true;
      feedback.textContent = "Creating conversation…";
      try {
        const participantInvites = ownerManagedCommonRoomCreation
          ? { participant_user_ids: selectedUsers }
          : { user_ids: selectedUsers };
        const body = {
          resident_id: residentId,
          title: title || undefined,
          summary: title || ((room?.name || "Common Room") + " discussion"),
          ...(isCommonRoom ? participantInvites : {}),
        };
        const created = await api("/rooms/" + encodeURIComponent(room.id) + "/conversations", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });

        const failedResidentInvites = [];
        for (const inviteeResidentId of selectedResidents) {
          try {
            await api("/conversations/" + encodeURIComponent(created.id) + "/invitations", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ resident_id: inviteeResidentId }),
            });
          } catch {
            failedResidentInvites.push(inviteeResidentId);
          }
        }

        activeConversationId = created.id;
        setSelectedConversationQuery(activeConversationId);
        await refreshConversations(false);
        await selectConversation(activeConversationId, { updateQuery: false });
        if (failedResidentInvites.length) {
          const failedNames = failedResidentInvites.map(id =>
            memberName(residentMembers().find(member => member.member_id === id) || {
              member_kind: "resident",
              resident: { name: "a resident" },
            }));
          setStatus("Conversation created, but invitations could not be sent to: " + failedNames.join(", ") + ".", true);
        } else if (selectedResidents.length) {
          setStatus("Resident invitations sent. Each resident decides whether to join.");
        } else if (selectedUsers.length) {
          setStatus("People invitations sent. They must accept before the conversation appears for them.");
        }
      } catch (error) {
        feedback.textContent = error.message || "Conversation could not be created.";
      } finally {
        busy = false;
        submit.disabled = false;
      }
    });
    card.append(form, feedback);
    mainContent.append(card);
    residentSelect.focus();
  }
  function renderThreadParticipants(conversation) {
    if (!threadParticipantPanel || !conversation) return;
    threadParticipantPanel.replaceChildren();

    if (threadParticipantNotice) {
      const notice = el("p", "house-room-thread-participant-status", threadParticipantNotice.message);
      notice.setAttribute("role", "status");
      notice.setAttribute("aria-live", "polite");
      if (threadParticipantNotice.error) notice.dataset.state = "error";
      threadParticipantPanel.append(notice);
    }

    const visibleParticipants = threadParticipants.filter(participant =>
      ["accepted", "pending"].includes(participant.status) &&
      (participant.participant_kind !== "resident" ||
        isResidentSidebarVisible(participant.participant_id)));
    const roster = el("ul", "house-room-thread-participant-list");
    for (const participant of visibleParticipants) {
      const item = el("li", "house-room-thread-participant-item");
      const kind = participant.participant_kind === "resident" ? "Resident" : "Person";
      const status = participant.status === "pending" ? "Invitation pending" : "Joined";
      item.append(
        el("strong", "", kind + " · " + (participant.display_name || kind)),
        el("small", "", status),
      );
      roster.append(item);
    }
    if (visibleParticipants.length) {
      threadParticipantPanel.append(roster);
    } else if (!threadParticipantNotice) {
      threadParticipantPanel.append(el("p", "house-room-thread-participant-empty",
        "No participants are listed for this conversation."));
    }

    const currentParticipant = visibleParticipants.find(participant =>
      participant.participant_kind === "user" &&
      participant.participant_id === currentUserId &&
      participant.status === "accepted");
    if (!isHumanParticipantSession() || !currentParticipant || conversation.is_archived) return;

    const existing = new Set(visibleParticipants.map(participant =>
      participant.participant_kind + ":" + participant.participant_id));
    const invitees = humanMembers()
      .filter(member => member.user?.id && !existing.has("user:" + member.user.id))
      .map(member => ({
        kind: "user",
        id: member.user.id,
        label: "Person · " + memberName(member),
      }));

    const canInviteResidents = currentParticipant.role === "owner" ||
      (currentRoute === "room" && canManageCurrentRoom());
    if (canInviteResidents) {
      for (const member of residentMembers()) {
        if (member.resident?.id && !existing.has("resident:" + member.resident.id)) {
          invitees.push({
            kind: "resident",
            id: member.resident.id,
            label: "Resident · " + memberName(member),
          });
        }
      }
    }
    invitees.sort((a, b) => a.label.localeCompare(b.label));

    if (!invitees.length) {
      threadParticipantPanel.append(el("p", "house-room-thread-participant-empty",
        canInviteResidents
          ? "Everyone in this space is already part of this conversation or has a pending invitation."
          : "No other people are available to invite. The conversation owner or a space manager can invite additional residents."));
      return;
    }

    const form = el("form", "house-room-thread-invite-form");
    const label = el("label", "house-room-thread-invite-label", "Invite a person or resident");
    const select = el("select", "house-room-thread-invite-select");
    select.required = true;
    select.name = "invitee";
    const placeholder = el("option", "", "Choose someone from this space");
    placeholder.value = "";
    placeholder.disabled = true;
    placeholder.selected = true;
    select.append(placeholder);
    for (const invitee of invitees) {
      const option = el("option", "", invitee.label);
      option.value = invitee.kind + ":" + invitee.id;
      select.append(option);
    }
    label.append(select);
    const button = el("button", "house-room-thread-invite-button",
      threadParticipantAction ? "Sending…" : "Send invitation");
    button.type = "submit";
    button.disabled = threadParticipantAction;
    form.append(label, button);
    form.addEventListener("submit", event => {
      event.preventDefault();
      const separator = select.value.indexOf(":");
      if (separator < 0) return;
      void inviteConversationParticipant(
        conversation,
        select.value.slice(0, separator),
        select.value.slice(separator + 1),
      );
    });
    threadParticipantPanel.append(form);
  }

  async function refreshThreadParticipants(conversation) {
    const generation = ++participantLoadGeneration;
    threadParticipants = [];
    threadParticipantNotice = { message: "Loading participants…" };
    renderThreadParticipants(conversation);
    try {
      const participants = await api("/conversations/" +
        encodeURIComponent(conversation.id) + "/participants");
      if (!visible || generation !== participantLoadGeneration ||
          activeConversationId !== conversation.id) return;
      threadParticipants = Array.isArray(participants) ? participants : [];
      threadParticipantNotice = null;
      renderThreadParticipants(conversation);
    } catch (error) {
      if (!visible || generation !== participantLoadGeneration ||
          activeConversationId !== conversation.id) return;
      threadParticipantNotice = {
        message: error.message || "Conversation participants could not be loaded.",
        error: true,
      };
      renderThreadParticipants(conversation);
    }
  }

  async function inviteConversationParticipant(conversation, inviteeKind, inviteeId) {
    if (!conversation || conversation.is_archived || threadParticipantAction ||
        !["user", "resident"].includes(inviteeKind) || !inviteeId) return;
    threadParticipantAction = true;
    threadParticipantNotice = { message: "Sending invitation…" };
    renderThreadParticipants(conversation);
    try {
      const invitation = inviteeKind === "resident"
        ? { resident_id: inviteeId }
        : { user_id: inviteeId };
      await api("/conversations/" + encodeURIComponent(conversation.id) + "/invitations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(invitation),
      });
      const participants = await api("/conversations/" +
        encodeURIComponent(conversation.id) + "/participants");
      if (activeConversationId !== conversation.id) return;
      threadParticipants = Array.isArray(participants) ? participants : [];
      threadParticipantNotice = {
        message: inviteeKind === "resident"
          ? "Invitation sent. The resident will decide through its own House autonomy."
          : "Invitation sent. The person must accept before joining this conversation.",
      };
    } catch (error) {
      if (activeConversationId !== conversation.id) return;
      threadParticipantNotice = {
        message: error.message || "The invitation could not be sent.",
        error: true,
      };
    } finally {
      threadParticipantAction = false;
      if (activeConversationId === conversation.id) renderThreadParticipants(conversation);
    }
  }

  function renderThreadShell(conversation) {
    creatingConversation = false;
    mainContent.replaceChildren();
    const thread = el("section", "house-room-thread");
    const header = el("header", "house-room-thread-heading");
    const title = conversation.title || conversation.summary || "Conversation";
    header.append(el("h2", "", title));
    const resident = residentMembers().find(member => member.member_id === conversation.resident_id);
    header.append(el("p", "", "With " + (resident ? memberName(resident) : "a House resident") +
      (conversation.is_primary ? " · Primary conversation" : "")));
    if (conversation.is_archived) header.append(el("span", "house-room-archived", "Archived · read only"));
    const participantDetails = el("details", "house-room-thread-participants");
    participantDetails.id = "houseRoomConversationParticipants";
    const participantSummary = el("summary", "", "Conversation participants");
    participantDetails.append(participantSummary);
    threadParticipantPanel = el("div", "house-room-thread-participant-panel");
    threadParticipantPanel.id = "houseRoomConversationParticipantPanel";
    participantDetails.append(threadParticipantPanel);
    participantDetails.hidden = !isHumanParticipantSession();

    const headingActions = el("div", "house-room-thread-heading-actions");
    if (isHumanParticipantSession() && !conversation.is_archived) {
      const inviteButton = el("button", "house-room-action-button house-room-invite-conversation",
        "Invite to conversation");
      inviteButton.type = "button";
      inviteButton.title = "Invite people or residents to this conversation only";
      inviteButton.setAttribute("aria-label", "Invite people or residents to this conversation");
      inviteButton.setAttribute("aria-controls", "houseRoomConversationParticipantPanel");
      inviteButton.setAttribute("aria-expanded", "false");
      inviteButton.addEventListener("click", () => {
        participantDetails.open = true;
        inviteButton.setAttribute("aria-expanded", "true");
        const select = threadParticipantPanel?.querySelector("select");
        if (select) select.focus();
        else participantSummary.focus();
        participantDetails.scrollIntoView?.({ block: "nearest" });
      });
      participantDetails.addEventListener("toggle", () => {
        inviteButton.setAttribute("aria-expanded", String(participantDetails.open));
      });
      headingActions.append(inviteButton);
    }
    if (currentRoute === "room" && roomManager) {
      const manageSpace = el("button", "house-room-action-button house-room-manage-space",
        "Manage space & invitations");
      manageSpace.type = "button";
      manageSpace.addEventListener("click", () => {
        const peopleToggle = root.querySelector("#houseSpacePeopleToggle");
        if (peopleToggle && !peopleToggle.hidden) peopleToggle.click();
      });
      headingActions.append(manageSpace);
    }
    if (headingActions.children.length) header.append(headingActions);
    const messageList = el("div", "house-room-messages");
    messageList.id = "houseRoomMessages";
    const composer = el("form", "house-room-composer");
    const attach = el("button", "house-room-action-button house-room-attach-button", "Attach");
    attach.type = "button";
    attach.setAttribute("aria-label", "Attach images");
    attach.title = "Attach up to four JPEG, PNG, or WebP images";
    const filePicker = el("input", "house-room-attachment-input");
    filePicker.type = "file";
    filePicker.accept = "image/jpeg,image/png,image/webp";
    filePicker.multiple = true;
    filePicker.hidden = true;
    filePicker.setAttribute("aria-label", "Choose images to attach");
    const textarea = el("textarea", "house-room-composer-input");
    textarea.rows = 2;
    textarea.maxLength = 20000;
    textarea.placeholder = currentRoute === "room" ? "Message this space…" : "Message the Common Room conversation…";
    textarea.setAttribute("aria-label", "Write a message");
    const send = el("button", "house-room-action-button", "Send");
    send.type = "submit";
    composer.append(attach, filePicker, textarea, send);
    const attachmentSelection = el("div", "house-room-attachment-selection");
    const attachmentSummary = el("span", "house-room-attachment-selection-label");
    const clearAttachments = el("button", "house-room-attachment-clear", "Remove");
    clearAttachments.type = "button";
    clearAttachments.setAttribute("aria-label", "Remove selected images");
    attachmentSelection.append(attachmentSummary, clearAttachments);
    attachmentSelection.hidden = true;
    const feedback = el("p", "house-room-composer-feedback");
    let pendingSend = null;
    let selectedAttachmentFiles = [];
    feedback.setAttribute("role", "status");

    function renderAttachmentSelection() {
      attachmentSelection.hidden = selectedAttachmentFiles.length === 0;
      attachmentSummary.textContent = selectedAttachmentFiles.length
        ? "Attached to next message: " + selectedAttachmentFiles.map(file => file.name).join(", ")
        : "";
    }

    function clearSelectedAttachments() {
      selectedAttachmentFiles = [];
      filePicker.value = "";
      renderAttachmentSelection();
    }

    attach.addEventListener("click", () => filePicker.click());
    clearAttachments.addEventListener("click", () => {
      clearSelectedAttachments();
      feedback.textContent = "";
    });
    filePicker.addEventListener("change", () => {
      const chosen = Array.from(filePicker.files || []);
      filePicker.value = "";
      if (!chosen.length) return;
      if (chosen.length > ROOM_IMAGE_MAX_COUNT) {
        feedback.textContent = "Choose up to four images.";
        return;
      }
      if (chosen.some(file => !ROOM_IMAGE_MIME_TYPES.has(file.type))) {
        feedback.textContent = "Only JPEG, PNG, and WebP images can be attached.";
        return;
      }
      if (chosen.some(file => file.size > ROOM_IMAGE_MAX_FILE_BYTES)) {
        feedback.textContent = "Each image must be 6 MiB or smaller.";
        return;
      }
      if (chosen.reduce((total, file) => total + file.size, 0) > ROOM_IMAGE_MAX_TOTAL_BYTES) {
        feedback.textContent = "The combined image size must be 8 MiB or smaller.";
        return;
      }
      selectedAttachmentFiles = chosen;
      renderAttachmentSelection();
      feedback.textContent = "";
    });
    if (conversation.is_archived) {
      textarea.disabled = true;
      send.disabled = true;
      attach.disabled = true;
      filePicker.disabled = true;
      textarea.placeholder = "This conversation is archived and read only.";
    }
    textarea.addEventListener("keydown", event => {
      if (event.key !== "Enter" || event.shiftKey || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      composer.requestSubmit(send);
    });
    composer.addEventListener("submit", async event => {
      event.preventDefault();
      const content = textarea.value.trim();
      if ((!content && !selectedAttachmentFiles.length) || busy || conversation.is_archived) return;
      busy = true;
      send.disabled = true;
      attach.disabled = true;
      filePicker.disabled = true;
      const filesToSend = selectedAttachmentFiles.slice();
      feedback.textContent = filesToSend.length ? "Preparing attachments…" : "Sending…";
      try {
        const images = await Promise.all(filesToSend.map(readRoomImageAsDataUrl));
        const imageSignature = images.join("\n");
        const messageId = pendingSend?.content === content &&
          pendingSend?.imageSignature === imageSignature ? pendingSend.id : crypto.randomUUID();
        pendingSend = { id: messageId, content, imageSignature };
        feedback.textContent = "Sending…";
        const payload = { id: messageId, role: "user", content };
        if (images.length) payload.images = images;
        await api("/conversations/" + encodeURIComponent(conversation.id) + "/messages", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": messageId,
          },
          body: JSON.stringify(payload),
        });
        if (textarea.value.trim() === content) textarea.value = "";
        pendingSend = null;
        clearSelectedAttachments();
        feedback.textContent = "Message sent.";
        await refreshMessages(conversation.id, false);
        await refreshConversations(true);
      } catch (error) {
        feedback.textContent = error.message || "Message could not be sent.";
      } finally {
        busy = false;
        send.disabled = Boolean(conversation.is_archived);
        attach.disabled = Boolean(conversation.is_archived);
        filePicker.disabled = Boolean(conversation.is_archived);
        textarea.focus();
      }
    });
    const status = el("p", "house-room-thread-status");
    status.id = "houseRoomLiveStatus";
    status.setAttribute("role", "status");
    status.setAttribute("aria-live", "polite");
    thread.append(header, participantDetails, messageList, feedback, status, attachmentSelection, composer);
    mainContent.append(thread);
  }

  function createRoomMessageElement(message) {
    const role = message.role || "system";
    const article = el("article", "house-room-message house-room-message-" + role);
    if (typeof message.id === "string" && message.id) article.dataset.messageId = message.id;

    const streamResidentId = conversations.find(item => item.id === activeConversationId)?.resident_id;
    const sender = message.metadata?.sender &&
      ["user", "resident", "owner"].includes(message.metadata.sender.kind) &&
      typeof message.metadata.sender.id === "string" &&
      message.metadata.sender.id.trim()
      ? message.metadata.sender : null;
    const senderMember = sender && members.find(member =>
      member.member_kind === sender.kind && member.member_id === sender.id);
    const senderName = senderMember?.user?.display_name || senderMember?.resident?.name ||
      (typeof sender?.display_name === "string" && sender.display_name.trim()) || null;
    const isResidentContribution = role === "assistant" &&
      message.metadata?.source === "house_room_conversation_contribution" &&
      sender?.kind === "resident";
    const primaryResident = members.find(member =>
      member.member_kind === "resident" && member.member_id === streamResidentId);
    const author = role === "assistant"
      ? (isResidentContribution ? senderName || "Resident" : primaryResident?.resident?.name || "Resident")
      : role === "user" ? senderName || "House member" : role === "tool" ? "Tool activity" : "House";
    const meta = el("div", "house-room-message-meta");
    meta.append(el("strong", "", author));
    const time = messageTime(message.created_at);
    if (time) meta.append(el("time", "", time));
    article.append(meta, el("p", "house-room-message-content", message.content || ""));
    renderRoomMessageAttachments(article, message);
    return article;
  }

  function renderMessages(messages, { append = false } = {}) {
    const list = $("houseRoomMessages");
    if (!list) return;

    // Appending at the end leaves older content and its scroll anchor intact.
    // Only follow the conversation when the reader was already at the bottom.
    const wasAtBottom = !append || !list.children.length ||
      list.scrollHeight - list.scrollTop - list.clientHeight < 100;
    if (!append) list.replaceChildren();

    if (!Array.isArray(messages) || !messages.length) {
      if (!append) list.append(el("p", "house-room-empty", "No messages yet. Start the conversation."));
      return;
    }

    list.querySelector(".house-room-empty")?.remove();
    const existingIds = new Set(Array.from(
      list.querySelectorAll(".house-room-message[data-message-id]"),
      item => item.dataset.messageId,
    ));
    let appended = 0;
    for (const message of messages) {
      if (message?.id && existingIds.has(message.id)) continue;
      const article = createRoomMessageElement(message);
      list.append(article);
      if (message?.id) existingIds.add(message.id);
      appended += 1;
    }
    if (appended && wasAtBottom) list.scrollTop = list.scrollHeight;
  }

  async function refreshMessages(conversationId, silent = false) {
    // Avoid overlapping polls for the same transcript. If a manual refresh
    // arrives during a poll, let that request finish and then check again.
    const pending = messageRefreshPromises.get(conversationId);
    if (pending) {
      await pending;
      if (visible && activeConversationId === conversationId) {
        return refreshMessages(conversationId, silent);
      }
      return;
    }

    const generation = ++messageGeneration;
    const initialLoad = !messageHistoryLoaded || messageHistoryConversationId !== conversationId;
    const params = new URLSearchParams({ limit: "100" });
    if (!initialLoad) params.set("after_sequence", String(lastMessageSequence));
    const refresh = (async () => {
      try {
        const state = await api("/conversations/" + encodeURIComponent(conversationId) +
          "/state?" + params.toString());
        if (!visible || activeConversationId !== conversationId || generation !== messageGeneration) return;
        const messages = Array.isArray(state.messages) ? state.messages : [];
        renderMessages(messages, { append: !initialLoad });
        for (const message of messages) {
          const sequence = Number(message.sequence);
          if (Number.isSafeInteger(sequence) && sequence > lastMessageSequence) {
            lastMessageSequence = sequence;
          }
        }
        messageHistoryConversationId = conversationId;
        messageHistoryLoaded = true;
        setStatus("");
      } catch (error) {
        if (generation === messageGeneration && error.status === 404) {
          await refreshConversations(false);
          return;
        }
        if (generation === messageGeneration) setStatus(error.message || "Could not refresh messages.", true);
      }
    })();
    messageRefreshPromises.set(conversationId, refresh);
    try {
      await refresh;
    } finally {
      if (messageRefreshPromises.get(conversationId) === refresh) {
        messageRefreshPromises.delete(conversationId);
      }
    }
  }

  async function refreshConversations(silent = false) {
    if (!room) return;
    try {
      const rows = await api("/rooms/" + encodeURIComponent(room.id) + "/conversations");
      if (!Array.isArray(rows)) throw new Error("House returned an invalid conversation list.");
      conversations = rows;
      renderConversationList();
      if (activeConversationId && !conversations.some(item => item.id === activeConversationId)) {
        activeConversationId = null;
        threadParticipantPanel = null;
        threadParticipants = [];
        participantLoadGeneration += 1;
        messageGeneration += 1;
        setSelectedConversationQuery(null);
        renderEmptyMain("Conversation access changed.", "This conversation is no longer available to your account.");
      }
    } catch (error) {
      if (currentRoute === "room" && error.status === 404) {
        messageGeneration += 1;
        activeConversationId = null;
        room = null;
        currentUserId = null;
        members = [];
        conversations = [];
        setSelectedConversationQuery(null);
        renderConversationList();
        peopleList?.replaceChildren();
        if (leaveRoomButton) leaveRoomButton.hidden = true;
        renderEmptyMain("Space access changed.", "House no longer lists this room for your account.");
        onRoomAccessLost();
        return;
      }
      if (!silent) setStatus(error.message || "Conversation list could not refresh.", true);
    }
  }

  async function selectConversation(conversationId, { updateQuery = true } = {}) {
    const conversation = conversations.find(item => item.id === conversationId);
    if (!conversation) return;
    activeConversationId = conversationId;
    messageGeneration += 1;
    messageHistoryConversationId = conversationId;
    messageHistoryLoaded = false;
    lastMessageSequence = 0;
    if (updateQuery) setSelectedConversationQuery(conversationId);
    renderConversationList();
    renderThreadShell(conversation);
    void refreshThreadParticipants(conversation);
    await refreshMessages(conversationId, false);
  }

  async function loadRoom() {
    const generation = ++loadGeneration;
    participantLoadGeneration += 1;
    threadParticipants = [];
    threadParticipantNotice = null;
    threadParticipantAction = false;
    threadParticipantPanel = null;
    roomManager = false;
    roomManagement = null;
    managementNotice = null;
    managementAction = null;
    members = [];
    renderPeople();
    renderLoading();
    try {
      if (currentRoute === "room") {
        if (!currentRoomId) throw new Error("An accepted invite-only room is required.");
        room = await api("/rooms/" + encodeURIComponent(currentRoomId));
        if (room.canonical_purpose === "common") throw new Error("Open the Common Room from the main rail.");
        if (getAccessRole() === "owner" && getParticipantAvailable()) {
          currentUserId = "house-owner";
        } else {
          const profile = await api("/users/me");
          currentUserId = profile?.user?.id || null;
        }
        const isRoomOwner = room.owner_kind === "user" && room.owner_id === currentUserId;
        if (leaveRoomButton) leaveRoomButton.hidden = isRoomOwner || !currentUserId;
        if (leaveRoomStatus) {
          leaveRoomStatus.hidden = true;
          leaveRoomStatus.textContent = "";
        }
        const roomTitle = room.name || "Invite-only space";
        const eyebrow = root.querySelector("#houseSpaceContextEyebrow");
        if (eyebrow) eyebrow.textContent = "INVITE ONLY";
        if (contextTitle) contextTitle.textContent = roomTitle;
        if (mainTitle) mainTitle.textContent = roomTitle;
        if (mainSummary) mainSummary.textContent = "An invite-only space · " + (room.type || "private");
        if (mainEyebrow) mainEyebrow.textContent = "THE HOUSE / INVITE ONLY";
      } else {
        if (getAccessRole() === "owner") {
          currentUserId = "house-owner";
        } else if (isHumanParticipantSession()) {
          const profile = await api("/users/me");
          currentUserId = profile?.user?.id || null;
        } else {
          currentUserId = null;
        }
        if (leaveRoomButton) leaveRoomButton.hidden = true;
        if (leaveRoomStatus) {
          leaveRoomStatus.hidden = true;
          leaveRoomStatus.textContent = "";
        }
        const rooms = await api("/rooms?type=commons");
        room = Array.isArray(rooms) ? rooms.find(item => item.canonical_purpose === "common") || null : null;
        if (!room) throw new Error("The canonical Common Room is not available to this account.");
        const eyebrow = root.querySelector("#houseSpaceContextEyebrow");
        if (eyebrow) eyebrow.textContent = "HOUSE SPACE";
        if (contextTitle) contextTitle.textContent = "Common Room";
        if (mainTitle) mainTitle.textContent = "Common Room";
        if (mainSummary) mainSummary.textContent = "The shared starting point for everyone in the House.";
        if (mainEyebrow) mainEyebrow.textContent = "THE HOUSE / SHARED SPACE";
      }
      if (contextEmpty) contextEmpty.hidden = true;
      const [roster, streams] = await Promise.all([
        api("/rooms/" + encodeURIComponent(room.id) + "/members"),
        api("/rooms/" + encodeURIComponent(room.id) + "/conversations"),
      ]);
      if (!visible || generation !== loadGeneration) return;
      members = Array.isArray(roster) ? roster : [];
      conversations = Array.isArray(streams) ? streams : [];
      roomManager = canManageCurrentRoom();
      roomManagement = null;
      managementNotice = null;
      managementAction = null;
      if (roomManager) {
        try {
          roomManagement = await api("/rooms/" + encodeURIComponent(room.id) + "/management");
          members = Array.isArray(roomManagement.members) ? roomManagement.members : members;
        } catch (error) {
          roomManagement = { error: error.message || "Room management is not available." };
        }
      }
      if (!visible || generation !== loadGeneration) return;
      renderPeople();
      renderConversationList();
      if (!conversations.length) {
        activeConversationId = null;
        setSelectedConversationQuery(null);
        renderEmptyMain(
          currentRoute === "room" ? "A private place to talk." : "A shared place to talk.",
          "There are no conversations yet. Start one to open the first discussion.",
          "New conversation",
          renderCreateForm,
        );
        return;
      }
      const params = new URLSearchParams(window.location.search);
      const requested = params.get("conversation");
      const selected = conversations.find(item => item.id === requested)
        || conversations.find(item => item.is_primary)
        || conversations[0];
      await selectConversation(selected.id, { updateQuery: !requested || requested !== selected.id });
    } catch (error) {
      if (generation === loadGeneration && currentRoute === "room" && error.status === 404) {
        onRoomAccessLost();
        return;
      }
      if (generation === loadGeneration) renderError(error);
    }
  }

  function refreshResidentVisibility() {
    const nextSignature = getResidentVisibilitySignature();
    if (nextSignature === residentVisibilitySignature) return;
    residentVisibilitySignature = nextSignature;
    if (!visible) return;
    renderPeople();
    renderConversationList();
    const activeConversation = conversations.find(item => item.id === activeConversationId);
    if (activeConversation && threadParticipantPanel) {
      renderThreadParticipants(activeConversation);
    }
    if (creatingConversation) renderCreateForm();
  }

  async function refresh() {
    if (visible && ["common-room", "room"].includes(currentRoute)) await loadRoom();
  }

  async function leaveCurrentRoom() {
    if (!room || currentRoute !== "room" || !currentRoomId || busy || !currentUserId) return;
    busy = true;
    if (leaveRoomButton) leaveRoomButton.disabled = true;
    if (leaveRoomStatus) {
      leaveRoomStatus.hidden = false;
      leaveRoomStatus.textContent = "Leaving space…";
    }
    try {
      await api("/rooms/" + encodeURIComponent(currentRoomId) + "/membership", {
        method: "DELETE",
      });
      onLeaveRoom(currentRoomId);
    } catch (error) {
      if (leaveRoomStatus) {
        leaveRoomStatus.textContent = error.message || "Could not leave this space.";
        leaveRoomStatus.dataset.state = "error";
      }
    } finally {
      busy = false;
      if (leaveRoomButton) leaveRoomButton.disabled = false;
    }
  }

  leaveRoomButton?.addEventListener("click", () => void leaveCurrentRoom());

  function setRoute(route, shellVisible, roomId = null) {
    if (conversationInvitationDialog?.open) conversationInvitationDialog.close();
    currentRoute = route;
    currentRoomId = route === "room" ? roomId : null;
    visible = Boolean(shellVisible && ["common-room", "room"].includes(route));
    if (!visible) {
      loadGeneration += 1;
      messageGeneration += 1;
      stopPolling();
      if (leaveRoomButton) leaveRoomButton.hidden = true;
      if (leaveRoomStatus) {
        leaveRoomStatus.hidden = true;
        leaveRoomStatus.textContent = "";
      }
      // Do not leave previously authorized conversation text mounted behind
      // another destination or the Legacy application. Re-fetch on re-entry.
      room = null;
      currentUserId = null;
      members = [];
      conversations = [];
      roomManager = false;
      roomManagement = null;
      managementNotice = null;
      managementAction = null;
      activeConversationId = null;
      threadParticipantPanel = null;
      threadParticipants = [];
      threadParticipantNotice = null;
      threadParticipantAction = false;
      participantLoadGeneration += 1;
      conversationList?.replaceChildren();
      mainContent?.replaceChildren();
      peopleList?.replaceChildren();
      if (contextEmpty) {
        contextEmpty.hidden = false;
        contextEmpty.textContent = "Open the Common Room to load its conversations.";
      }
      return;
    }
    void loadRoom();
    startPolling();
  }

  return { setRoute, refresh, refreshResidentVisibility };
}
