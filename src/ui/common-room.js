const el = (tag, className = "", text = null) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== null && text !== undefined) node.textContent = String(text);
  return node;
};

function messageTime(value) {
  if (!value) return "";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleString([], {
    month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
  });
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
  let loadGeneration = 0;
  let messageGeneration = 0;
  let pollTimer = null;
  let busy = false;

  function isHumanParticipantSession() {
    const role = getAccessRole();
    return role === "user" || (role === "owner" && getParticipantAvailable());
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
    return members.filter(member => member.member_kind === "resident" && member.resident?.id);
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
    const detailsForm = el("form", "house-room-details-form");
    const detailsHeading = el("h4", "house-room-management-subtitle", "Space details");
    const currentRoom = data.room || room || {};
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
    const residents = Array.isArray(data.resident_invitees) ? data.resident_invitees : [];
    const peopleGroup = el("optgroup");
    peopleGroup.label = "People";
    for (const user of people) {
      const option = el("option", "", (user.display_name || user.login_name || "House user") +
        (user.login_name ? " · @" + user.login_name : ""));
      option.value = "user:" + user.id;
      peopleGroup.append(option);
    }
    if (people.length) select.append(peopleGroup);
    const residentGroup = el("optgroup");
    residentGroup.label = "Residents";
    for (const resident of residents) {
      const option = el("option", "", resident.name || "Resident");
      option.value = "resident:" + resident.id;
      residentGroup.append(option);
    }
    if (residents.length) select.append(residentGroup);
    if (!people.length && !residents.length) {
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

    const pending = Array.isArray(data.pending_invitations) ? data.pending_invitations : [];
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
    const residents = residentMembers().sort((a, b) => memberName(a).localeCompare(memberName(b)));
    const humans = humanMembers().sort((a, b) => memberName(a).localeCompare(memberName(b)));
    if (peopleDescription) {
      peopleDescription.textContent = currentRoute === "room"
        ? "People and residents who have accepted access to this invite-only space. Conversation participation and history access remain separate."
        : "Everyone with an active House account or resident identity can enter the Common Room. Individual conversations still have their own participation and history rules.";
    }
    if (roomManager && currentRoute === "room") peopleList.append(renderRoomManagement());
    const addGroup = (label, list) => {
      const group = el("section", "house-room-people-group");
      group.append(el("h3", "house-room-people-group-title", label + " · " + list.length));
      const ul = el("ul", "house-room-people-items");
      for (const member of list) {
        const item = el("li", "house-room-person");
        const avatar = el("span", "house-room-person-mark", memberName(member).trim().slice(0, 1).toLocaleUpperCase() || "?");
        avatar.setAttribute("aria-hidden", "true");
        const details = el("span", "house-room-person-details");
        details.append(el("strong", "", memberName(member)));
        const isRoomOwner = room?.owner_kind === member.member_kind && member.member_id === room.owner_id;
        const roleLabel = member.member_kind === "resident" ? "Resident"
          : isRoomOwner ? "Space owner"
            : member.role === "admin" ? "Space administrator" : "House member";
        details.append(el("small", "", roleLabel));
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
              (nextRole === "admin" ? "Make " : "Remove administrator role from ") + memberName(member));
            roleButton.addEventListener("click", () => void changeRoomMemberRole(member, nextRole));
            actions.append(roleButton);
          }
          if (member.role !== "admin" || isCurrentUserRoomOwner()) {
            const remove = el("button", "house-room-management-quiet house-room-member-remove",
              managementAction === "remove:" + member.member_kind + ":" + member.member_id ? "Removing…" : "Remove");
            remove.type = "button";
            remove.disabled = Boolean(managementAction);
            remove.setAttribute("aria-label", "Remove " + memberName(member) + " from this space");
            remove.addEventListener("click", () => void removeRoomMember(member));
            actions.append(remove);
          }
          if (actions.childElementCount) item.append(actions);
        }
        ul.append(item);
      }
      group.append(ul);
      peopleList.append(group);
    };
    addGroup("People", humans);
    addGroup("Residents", residents);
    if (!humans.length && !residents.length) {
      peopleList.append(el("p", "house-room-empty", "No active members are currently visible."));
    }
  }

  function renderConversationList() {
    if (!conversationList) return;
    conversationList.replaceChildren();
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
      const resident = members.find(member => member.member_kind === "resident" && member.member_id === conversation.resident_id);
      bottom.textContent = (resident ? memberName(resident) : "House conversation") +
        (Number(conversation.unread_count) > 0 ? " · " + conversation.unread_count + " unread" : "");
      button.append(top, bottom);
      button.addEventListener("click", () => selectConversation(conversation.id));
      list.append(button);
    }
    conversationList.append(list);
  }

  function renderEmptyMain(title, detail, actionLabel = null, action = null) {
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
      const appendInviteeGroup = (legendText, invitees, kind, emptyText) => {
        const fieldset = el("fieldset", "house-room-invitees");
        fieldset.append(el("legend", "house-room-form-label", legendText));
        if (!invitees.length) {
          fieldset.append(el("p", "house-room-empty", emptyText));
        } else {
          for (const member of invitees) {
            const label = el("label", "house-room-invitee");
            const checkbox = el("input");
            checkbox.type = "checkbox";
            checkbox.dataset.inviteeKind = kind;
            checkbox.value = member.member_id;
            if (kind === "resident") selectedResidentInvitees.push(checkbox);
            label.append(checkbox, el("span", "", memberName(member)));
            fieldset.append(label);
          }
        }
        form.append(fieldset);
      };

      const inviteablePeople = humanMembers()
        .filter(member => member.member_id !== currentUserId)
        .sort((a, b) => memberName(a).localeCompare(memberName(b)));
      appendInviteeGroup(
        "Invite people",
        inviteablePeople,
        "user",
        "No other active House people are available to invite.",
      );

      if (isHumanParticipantSession()) {
        const inviteableResidents = residentMembers()
          .sort((a, b) => memberName(a).localeCompare(memberName(b)));
        appendInviteeGroup(
          "Invite additional residents",
          inviteableResidents,
          "resident",
          "No other active residents are available to invite.",
        );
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
  function renderThreadShell(conversation) {
    mainContent.replaceChildren();
    const thread = el("section", "house-room-thread");
    const header = el("header", "house-room-thread-heading");
    const title = conversation.title || conversation.summary || "Conversation";
    header.append(el("h2", "", title));
    const resident = members.find(member => member.member_kind === "resident" && member.member_id === conversation.resident_id);
    header.append(el("p", "", "With " + (resident ? memberName(resident) : "a House resident") +
      (conversation.is_primary ? " · Primary conversation" : "")));
    if (conversation.is_archived) header.append(el("span", "house-room-archived", "Archived · read only"));
    const messageList = el("div", "house-room-messages");
    messageList.id = "houseRoomMessages";
    const composer = el("form", "house-room-composer");
    const textarea = el("textarea", "house-room-composer-input");
    textarea.rows = 2;
    textarea.maxLength = 20000;
    textarea.placeholder = currentRoute === "room" ? "Message this space…" : "Message the Common Room conversation…";
    textarea.setAttribute("aria-label", "Write a message");
    const send = el("button", "house-room-action-button", "Send");
    send.type = "submit";
    composer.append(textarea, send);
    const feedback = el("p", "house-room-composer-feedback");
    feedback.setAttribute("role", "status");
    if (conversation.is_archived) {
      textarea.disabled = true;
      send.disabled = true;
      textarea.placeholder = "This conversation is archived and read only.";
    }
    composer.addEventListener("submit", async event => {
      event.preventDefault();
      const content = textarea.value.trim();
      if (!content || busy || conversation.is_archived) return;
      busy = true;
      send.disabled = true;
      feedback.textContent = "Sending…";
      try {
        await api("/conversations/" + encodeURIComponent(conversation.id) + "/messages", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ role: "user", content }),
        });
        textarea.value = "";
        feedback.textContent = "Message sent.";
        await refreshMessages(conversation.id, false);
        await refreshConversations(true);
      } catch (error) {
        feedback.textContent = error.message || "Message could not be sent.";
      } finally {
        busy = false;
        send.disabled = Boolean(conversation.is_archived);
        textarea.focus();
      }
    });
    const status = el("p", "house-room-thread-status");
    status.id = "houseRoomLiveStatus";
    status.setAttribute("role", "status");
    status.setAttribute("aria-live", "polite");
    thread.append(header, messageList, composer, feedback, status);
    mainContent.append(thread);
  }

  function renderMessages(messages, silent = false) {
    const list = $("houseRoomMessages");
    if (!list) return;
    const stickToBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 100 || !list.children.length;
    list.replaceChildren();
    if (!Array.isArray(messages) || !messages.length) {
      list.append(el("p", "house-room-empty", "No messages yet. Start the conversation."));
      return;
    }
    for (const message of messages) {
      const role = message.role || "system";
      const article = el("article", "house-room-message house-room-message-" + role);
      const streamResidentId = conversations.find(item => item.id === activeConversationId)?.resident_id;
      const author = role === "assistant"
        ? (members.find(member => member.member_kind === "resident" && member.member_id === streamResidentId)?.resident?.name || "Resident")
        : role === "user" ? "House member" : role === "tool" ? "Tool activity" : "House";
      const meta = el("div", "house-room-message-meta");
      meta.append(el("strong", "", author));
      const time = messageTime(message.created_at);
      if (time) meta.append(el("time", "", time));
      article.append(meta, el("p", "house-room-message-content", message.content || ""));
      list.append(article);
    }
    if (stickToBottom && !silent) list.scrollTop = list.scrollHeight;
    else if (stickToBottom) list.scrollTop = list.scrollHeight;
  }

  async function refreshMessages(conversationId, silent = false) {
    const generation = ++messageGeneration;
    try {
      const state = await api("/conversations/" + encodeURIComponent(conversationId) + "/state?limit=100");
      if (!visible || activeConversationId !== conversationId || generation !== messageGeneration) return;
      renderMessages(state.messages || [], silent);
      setStatus("");
    } catch (error) {
      if (generation === messageGeneration && error.status === 404) {
        await refreshConversations(false);
        return;
      }
      if (generation === messageGeneration) setStatus(error.message || "Could not refresh messages.", true);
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
    if (updateQuery) setSelectedConversationQuery(conversationId);
    renderConversationList();
    renderThreadShell(conversation);
    await refreshMessages(conversationId, false);
  }

  async function loadRoom() {
    const generation = ++loadGeneration;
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

  return { setRoute, refresh };
}
