const make = (tag, className = "", text = null) => {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== null && text !== undefined) element.textContent = String(text);
  return element;
};

function dateLabel(value) {
  if (!value) return "";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleString([], {
    month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
  });
}

export function mountInviteOnlySpaces({
  root = document.getElementById("houseSpaceShell"),
  request = (url, init) => fetch(url, init),
  apiBaseUrl = window.location.origin + "/api/v1",
  getAccessRole = () => null,
  onNavigate = () => {},
} = {}) {
  if (!root) return { setAccessRole() {}, setRoute() {}, refresh: async () => {} };

  const roomList = root.querySelector("#houseSpaceInviteRooms");
  const createSpaceButton = root.querySelector("#houseSpaceCreateSpaceButton");
  const invitationsButton = root.querySelector("#houseSpaceInvitationsButton");
  const invitationsCount = root.querySelector("#houseSpaceInvitationCount");
  const mainContent = root.querySelector("#houseSpaceMainContent");
  const mainTitle = root.querySelector("#houseSpaceMainTitle");
  const mainSummary = root.querySelector("#houseSpaceMainSummary");
  const contextTitle = root.querySelector("#houseSpaceContextTitle");
  const contextLabel = root.querySelector("#houseSpaceContextLabel");
  const contextEmpty = root.querySelector("#houseSpaceContextEmpty");
  let accessRole = getAccessRole();
  let participantAvailable = accessRole === "user";
  let route = null;
  let visible = false;
  let rooms = [];
  let invitations = [];
  let loading = false;
  let generation = 0;
  let actionInFlight = null;
  let invitationFeedback = "";
  let invitationFeedbackState = "";
  let invitationLoadError = "";
  let adminRoomAccessCandidates = [];
  let adminRoomGrantFeedback = "";
  let adminRoomGrantFeedbackState = "";

  function isHumanParticipant() {
    return accessRole === "user" || (accessRole === "owner" && participantAvailable);
  }

  function isOwnerAdminParticipant() {
    return accessRole === "owner" && participantAvailable;
  }

  function participantScopedPath(path, init = {}) {
    if (accessRole !== "owner" || !participantAvailable ||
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
      cache: "no-store",
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok || result.success !== true) {
      const error = new Error(result.error || "House could not complete this request.");
      error.status = response.status;
      error.code = result.code || null;
      throw error;
    }
    return result.data;
  }

  function renderRoomRail() {
    if (!roomList) return;
    roomList.replaceChildren();
    if (createSpaceButton) createSpaceButton.hidden = !isHumanParticipant();
    if (!isHumanParticipant()) return;
    const available = rooms.filter(room => room && room.id && room.canonical_purpose !== "common");
    if (!available.length) {
      roomList.append(make("p", "house-space-invite-empty",
        "No invite-only spaces are available to your human participant yet."));
    }
    for (const room of available) {
      const button = make("button", "house-space-room-rail-button");
      button.type = "button";
      button.dataset.spaceRoute = "room";
      button.dataset.roomId = room.id;
      const routeParams = new URLSearchParams(window.location.search || "");
      const selected = routeParams.get("house_space") === "room" && routeParams.get("house_room") === room.id;
      button.classList.toggle("is-active", selected);
      button.setAttribute("aria-current", selected ? "page" : "false");
      button.title = room.name || "Invite-only space";
      button.setAttribute("aria-label", "Open invite-only space " + (room.name || "Invite-only space"));
      const icon = make("span", "house-space-rail-icon", "◇");
      icon.setAttribute("aria-hidden", "true");
      const label = make("span", "house-space-room-rail-name", room.name || "Private space");
      button.append(icon, label);
      roomList.append(button);
    }
    renderHouseOwnedRoomGrantActions();
  }

  function renderHouseOwnedRoomGrantActions() {
    if (!roomList || !isOwnerAdminParticipant()) return;
    const participantRoomIds = new Set(rooms.map(room => room?.id).filter(Boolean));
    const candidates = adminRoomAccessCandidates.filter(space =>
      space?.id && !participantRoomIds.has(space.id) && space.participant_role !== "admin");
    if (!candidates.length && !adminRoomGrantFeedback) return;

    const section = make("section", "house-space-admin-room-grants");
    section.append(make("p", "house-space-state-label", "HOUSE ADMIN SPACES"));
    if (candidates.length) {
      section.append(make("p", "house-space-invite-empty",
        "These spaces are owned by House Admin. Grant your linked human participant access before opening one."));
    }
    for (const space of candidates) {
      const button = make("button", "house-space-room-rail-button",
        "Grant participant access · " + (space.name || "Invite-only space"));
      button.type = "button";
      button.disabled = Boolean(actionInFlight);
      button.title = "Add the linked human participant as a space administrator";
      button.setAttribute("aria-label", "Grant linked human participant administrator access to " +
        (space.name || "invite-only space"));
      button.addEventListener("click", () => void grantOwnerParticipantRoomAccess(space));
      section.append(button);
    }
    if (adminRoomGrantFeedback) {
      const status = make("p", "house-space-invite-empty", adminRoomGrantFeedback);
      status.setAttribute("role", "status");
      status.setAttribute("aria-live", "polite");
      if (adminRoomGrantFeedbackState === "error") status.dataset.state = "error";
      section.append(status);
    }
    roomList.append(section);
  }

  async function grantOwnerParticipantRoomAccess(space) {
    if (!isOwnerAdminParticipant() || !space?.id || actionInFlight) return;
    if (!window.confirm(
      "Add your linked human participant as a space administrator for “" + (space.name || "this space") + "”? " +
      "House Admin remains the owner. New membership begins now; earlier room history stays unavailable."
    )) return;

    actionInFlight = "grant:" + space.id;
    adminRoomGrantFeedback = "Granting linked participant access…";
    adminRoomGrantFeedbackState = "";
    renderRoomRail();
    try {
      await api("/admin/rooms/" + encodeURIComponent(space.id) +
        "/linked-owner-participant-manager", { method: "POST" });
      adminRoomGrantFeedback = "Access granted. Opening the space…";
      await refresh();
      onNavigate("room", { roomId: space.id });
    } catch (error) {
      adminRoomGrantFeedback = error.message || "Participant access could not be granted.";
      adminRoomGrantFeedbackState = "error";
    } finally {
      actionInFlight = null;
      renderRoomRail();
    }
  }

  function renderInvitationCount() {
    const count = isHumanParticipant() ? invitations.length : 0;
    if (invitationsButton) invitationsButton.hidden = !isHumanParticipant();
    if (invitationsCount) {
      invitationsCount.hidden = count < 1;
      invitationsCount.textContent = count > 99 ? "99+" : String(count);
    }
  }

  function setInboxChrome() {
    if (mainTitle) mainTitle.textContent = "Invitations";
    if (mainSummary) mainSummary.textContent = "Review invitations to private House spaces.";
    if (contextTitle) contextTitle.textContent = "Invitations";
    if (contextLabel) contextLabel.textContent = "PENDING";
    if (contextEmpty) {
      contextEmpty.hidden = false;
      contextEmpty.textContent = "Pending invitations are separate from accepted spaces.";
    }
  }

  function renderCreateSpace() {
    if (!mainContent || !visible || route !== "create-space") return;
    if (mainTitle) mainTitle.textContent = "Create a space";
    if (mainSummary) mainSummary.textContent = "Create a user-owned space and invite other active House users.";
    if (contextTitle) contextTitle.textContent = "New space";
    if (contextLabel) contextLabel.textContent = "SPACE SETUP";
    if (contextEmpty) {
      contextEmpty.hidden = false;
      contextEmpty.textContent = "You will be the space owner and first administrator.";
    }
    mainContent.replaceChildren();
    const page = make("section", "house-room-create-card");
    page.append(make("p", "house-space-state-label", "INVITE ONLY / NEW SPACE"));
    if (!isHumanParticipant()) {
      page.append(
        make("h2", "", "Space creation belongs to a human participant"),
        make("p", "house-room-form-intro",
          "This destination requires a linked human participant identity. The owner administrator view remains separate from personal room membership."),
      );
      mainContent.append(page);
      return;
    }
    page.append(
      make("h2", "", "Create a space"),
      make("p", "house-room-form-intro",
        "You will own this space and start as its administrator. Invite other active House users after it is created. Every invitee must accept before becoming a member."),
    );
    const form = make("form", "house-room-create-form");
    const nameLabel = make("label", "house-room-form-label", "Space name");
    const nameInput = make("input", "house-room-form-input");
    nameInput.type = "text";
    nameInput.name = "name";
    nameInput.required = true;
    nameInput.minLength = 2;
    nameInput.maxLength = 80;
    nameInput.autocomplete = "off";
    nameInput.placeholder = "e.g. Research group";
    nameLabel.append(nameInput);

    const descriptionLabel = make("label", "house-room-form-label", "Description (optional)");
    const descriptionInput = make("textarea", "house-room-form-input house-room-form-textarea");
    descriptionInput.name = "description";
    descriptionInput.rows = 3;
    descriptionInput.maxLength = 500;
    descriptionInput.placeholder = "What is this space for?";
    descriptionLabel.append(descriptionInput);

    const typeLabel = make("label", "house-room-form-label", "Space type");
    const typeSelect = make("select", "house-room-form-select");
    typeSelect.name = "type";
    typeSelect.append(
      new Option("Private", "private"),
      new Option("Shared", "shared"),
    );
    typeLabel.append(typeSelect);
    form.append(nameLabel, descriptionLabel, typeLabel);
    form.append(make("p", "house-room-form-note",
      "Both types require accepted membership. The type is a label for organizing spaces; it does not make a space public."));
    const actions = make("div", "house-room-form-actions");
    const submit = make("button", "house-room-action-button", "Create space");
    submit.type = "submit";
    const cancel = make("button", "house-room-cancel-button", "Cancel");
    cancel.type = "button";
    cancel.addEventListener("click", () => onNavigate("common-room"));
    actions.append(submit, cancel);
    const feedback = make("p", "house-room-form-feedback");
    feedback.setAttribute("role", "status");
    feedback.setAttribute("aria-live", "polite");
    form.addEventListener("submit", async event => {
      event.preventDefault();
      if (actionInFlight) return;
      const name = nameInput.value.trim();
      if (name.length < 2) {
        feedback.textContent = "Enter a name with at least two characters.";
        return;
      }
      actionInFlight = "create-space";
      submit.disabled = true;
      feedback.textContent = "Creating space…";
      try {
        const created = await api("/rooms", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name,
            description: descriptionInput.value.trim() || undefined,
            type: typeSelect.value,
          }),
        });
        await refresh();
        onNavigate("room", { roomId: created.id });
      } catch (error) {
        feedback.textContent = error.message || "The space could not be created.";
        feedback.dataset.state = "error";
      } finally {
        actionInFlight = null;
        submit.disabled = false;
      }
    });
    form.append(actions, feedback);
    page.append(form);
    mainContent.append(page);
    nameInput.focus();
  }

  function renderInbox() {
    if (!mainContent || !visible || route !== "invitations") return;
    setInboxChrome();
    mainContent.replaceChildren();
    if (!isHumanParticipant()) {
      const restricted = make("section", "house-room-invitations-page");
      restricted.append(make("p", "house-space-state-label", "PERSONAL / ROOM ACCESS"));
      restricted.append(make("h2", "", "Invitations require a human participant identity"));
      restricted.append(make("p", "house-room-invitations-intro", "The owner administrator view is not itself a room participant. A linked human participant identity is required to receive and accept personal invitations."));
      mainContent.append(restricted);
      return;
    }
    const page = make("section", "house-room-invitations-page");
    page.append(make("p", "house-space-state-label", "PERSONAL / ROOM ACCESS"));
    page.append(make("h2", "", "Room invitations"));
    page.append(make("p", "house-room-invitations-intro",
      "An invitation is not membership until you accept it. Accepted spaces then appear in the Invite Only section of the rail."));
    const status = make("p", "house-room-invitations-status");
    status.setAttribute("role", "status");
    status.setAttribute("aria-live", "polite");
    status.textContent = invitationFeedback || invitationLoadError;
    if (invitationFeedbackState) status.dataset.state = invitationFeedbackState;
    else if (invitationLoadError) status.dataset.state = "error";
    const list = make("div", "house-room-invitation-list");
    if (loading && !invitations.length) {
      list.append(make("p", "house-room-empty", "Loading invitations…"));
    } else if (!invitations.length) {
      list.append(make("p", "house-room-empty", "You have no pending room invitations."));
    } else {
      for (const invitation of invitations) {
        const card = make("article", "house-room-invitation-card");
        const heading = make("div", "house-room-invitation-heading");
        heading.append(make("h3", "", invitation.room_name || "Invite-only space"));
        heading.append(make("span", "house-room-invitation-type", invitation.room_type || "private"));
        card.append(heading);
        const inviter = invitation.inviter_display_name || "A House member";
        card.append(make("p", "house-room-invitation-copy", "Invited by " + inviter));
        const history = invitation.history_access === "all_history"
          ? "Accepting grants access to the room history."
          : "Accepting grants access from the time you join; earlier history remains unavailable.";
        card.append(make("p", "house-room-invitation-history", history));
        const expiry = dateLabel(invitation.expires_at);
        if (expiry) card.append(make("p", "house-room-invitation-expiry", "Expires " + expiry));
        const actions = make("div", "house-room-invitation-actions");
        const accept = make("button", "house-room-action-button", "Accept");
        accept.type = "button";
        const decline = make("button", "house-room-cancel-button", "Decline");
        decline.type = "button";
        const disabled = actionInFlight === invitation.id;
        accept.disabled = disabled;
        decline.disabled = disabled;
        accept.addEventListener("click", () => void respond(invitation, "accept", status));
        decline.addEventListener("click", () => void respond(invitation, "decline", status));
        actions.append(accept, decline);
        card.append(actions);
        list.append(card);
      }
    }
    page.append(list, status);
    mainContent.append(page);
  }

  async function respond(invitation, decision, statusNode) {
    if (!invitation?.id || actionInFlight) return;
    actionInFlight = invitation.id;
    invitationFeedback = decision === "accept" ? "Accepting invitation…" : "Declining invitation…";
    invitationFeedbackState = "";
    renderInbox();
    try {
      await api("/room-invitations/" + encodeURIComponent(invitation.id) + "/" + decision, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      await refresh();
      if (decision === "accept" && rooms.some(room => room.id === invitation.room_id)) {
        onNavigate("room", { roomId: invitation.room_id });
      } else if (route === "invitations" && visible) {
        renderInbox();
        const status = mainContent?.querySelector(".house-room-invitations-status");
        invitationFeedback = decision === "accept" ? "Invitation accepted. The space is now in your rail." : "Invitation declined.";
        invitationFeedbackState = "";
      }
    } catch (error) {
      if (route === "invitations" && visible) {
        renderInbox();
        const status = mainContent?.querySelector(".house-room-invitations-status");
        invitationFeedback = error.message || "The invitation could not be updated.";
        invitationFeedbackState = "error";
      }
    } finally {
      actionInFlight = null;
      if (route === "invitations" && visible) renderInbox();
    }
  }

  async function refresh() {
    const current = ++generation;
    if (!isHumanParticipant()) {
      rooms = [];
      invitations = [];
      renderRoomRail();
      renderInvitationCount();
      return "current";
    }
    loading = true;
    renderRoomRail();
    renderInvitationCount();
    try {
      const [roomData, invitationData, adminRoomData] = await Promise.all([
        api("/rooms"),
        api("/room-invitations"),
        isOwnerAdminParticipant()
          ? api("/admin/rooms/linked-owner-participant-access").catch(() => [])
          : Promise.resolve([]),
      ]);
      if (current !== generation) return "superseded";
      rooms = Array.isArray(roomData) ? roomData.filter(room => room?.canonical_purpose !== "common") : [];
      invitations = Array.isArray(invitationData) ? invitationData : [];
      adminRoomAccessCandidates = Array.isArray(adminRoomData) ? adminRoomData : [];
      invitationLoadError = "";
      renderRoomRail();
      renderInvitationCount();
      return "current";
    } catch (error) {
      if (current !== generation) return "superseded";
      rooms = [];
      invitations = [];
      adminRoomAccessCandidates = [];
      invitationLoadError = error.message || "Room invitations could not be loaded.";
      renderRoomRail();
      renderInvitationCount();
      if (route === "invitations" && visible) renderInbox();
      return "error";
    } finally {
      if (current === generation) {
        loading = false;
        if (route === "invitations" && visible) renderInbox();
      }
    }
  }

  async function validateRoomRoute(roomId) {
    if (!isHumanParticipant() || !roomId) {
      onNavigate("common-room", { replace: true });
      return;
    }

    // setAccessRole() and the Space Rail's initial route render can both
    // request the same room directory during bootstrap. A newer refresh
    // supersedes the earlier one; the older promise must not validate against
    // an empty/stale rooms array and redirect a valid Invite Only route.
    let refreshOutcome = "superseded";
    for (let attempt = 0; attempt < 3 && refreshOutcome === "superseded"; attempt += 1) {
      if (!visible || route !== "room") return;
      refreshOutcome = await refresh();
    }
    if (!visible || route !== "room" || refreshOutcome !== "current") return;
    if (!rooms.some(room => room.id === roomId)) {
      onNavigate("common-room", { replace: true });
    }
  }

  function setAccessRole(role, linkedParticipantAvailable = role === "user") {
    accessRole = role === "user" ? "user" : role === "owner" ? "owner" : null;
    participantAvailable = accessRole === "user" || Boolean(linkedParticipantAvailable);
    if (isHumanParticipant()) void refresh();
    else {
      generation += 1;
      rooms = [];
      invitations = [];
      renderRoomRail();
      renderInvitationCount();
    }
    if (route === "create-space" && visible) renderCreateSpace();
  }

  function setRoute(nextRoute, shellVisible, roomId = null) {
    const enteringInbox = nextRoute === "invitations" && (!visible || route !== "invitations");
    if (enteringInbox) {
      invitationFeedback = "";
      invitationFeedbackState = "";
      invitationLoadError = "";
    }
    route = nextRoute;
    visible = Boolean(shellVisible);
    if (!visible) return;
    if (route === "create-space") {
      renderCreateSpace();
    } else if (route === "invitations") {
      if (isHumanParticipant()) void refresh();
      renderInbox();
    } else if (route === "room") {
      void validateRoomRoute(roomId);
    }
  }

  createSpaceButton?.addEventListener("click", () => onNavigate("create-space"));
  renderRoomRail();
  renderInvitationCount();

  return { setAccessRole, setRoute, refresh };
}
