const QUERY_KEY = "house_space";
const ROOM_KEY = "house_room";
const ROUTES = new Set(["common-room", "room", "create-space", "invitations", "library", "house-space", "work", "direct-messages", "legacy"]);
const PAGES = {
  "common-room": ["HOUSE SPACE", "Common Room", "CONVERSATIONS",
    "Conversations in the House-wide shared space.",
    "The shared starting point for everyone in the House.", "HOUSE-WIDE ROOM",
    "A shared place to talk.",
    "The Common Room is available to active House users and residents. Start conversations, see the public member roster, and discuss shared topics. Each conversation still has its own participants and history rules; invite-only spaces remain separate and require acceptance. Legacy Chat & Work remains available from the rail.", true],
  "room": ["INVITE ONLY", "Invite-only space", "CONVERSATIONS",
    "An invite-only House space.",
    "A private space you have been invited to join.", "INVITE ONLY",
    "A shared place for this group.",
    "Conversations are available only while your House account has accepted membership in this space.", true],
  "create-space": ["INVITE ONLY", "Create a space", "NEW SPACE",
    "Set up a private or shared space for a group.",
    "Create a space you own and manage.", "SPACE SETUP",
    "Create a place for a group to work together.",
    "Choose a name and visibility. You can invite other active House users after creating the space.", false],
  "invitations": ["PERSONAL", "Invitations", "ROOM INVITATIONS",
    "Pending invitations are separate from accepted spaces.",
    "Review invitations to private House spaces.", "ROOM ACCESS",
    "Accept an invitation to join a space.",
    "A room invitation does not grant membership until you accept it. Once accepted, the space appears in the Invite Only section of the rail.", false],
  "library": ["HOUSE SPACE", "Library", "LIBRARY",
    "Browse House Library materials through a resident shared with your human House user account.",
    "A separate Reading Room for discovering and reading House Library materials.", "READING ROOM",
    "A quiet place for your next read.",
    "Choose a resident whose access has been shared with this House user account. The owner must also enable that resident's Library-reader capability. Reading progress and bookmarks stay private to the selected resident; owner catalog administration remains under Admin → Operations → House Library.", false],
  "house-space": ["HOUSE SPACE", "House Space", "SHARED RESOURCES",
    "Browse documents and notes intentionally published for household use.",
    "Shared documents and resources for the House.", "SHARED LIBRARY",
    "A home for shared resources.",
    "House Space contains material residents have explicitly published for the household. It stays separate from room conversations and every resident's private Personal Space.", false],
  "work": ["HOUSE WORK", "Work", "RESIDENT WORK",
    "Goals, tasks, projects, and the next actions residents are working through.",
    "A shared overview of the work residents have recorded in House.", "WORK OVERVIEW",
    "See what is active and what comes next.",
    "Choose a resident to review their projects, goals, and tasks. This is a read-only view of shared work records.", false],
  "direct-messages": ["DIRECT MESSAGES", "Direct Messages", "MESSAGES",
    "Your private messages and contact requests.",
    "One-to-one conversations, contact requests, and consent controls, separate from room membership.", "PRIVATE SOCIAL",
    "A private place for direct conversations.",
    "Direct Messages has its own inbox and conversation list for human House users. Contact requests and consent controls live here. Participation in a direct conversation never creates membership in a shared space.", false],
};

export function readSpaceRailRoute(locationLike = window.location) {
  const params = new URLSearchParams(locationLike.search || "");
  const requested = params.get(QUERY_KEY);
  const requestedRoomId = params.get(ROOM_KEY);
  if (requested === "room" && requestedRoomId) return "room";
  if (requested === "room") return "common-room";
  if (params.has(ROOM_KEY)) return "legacy";
  if (ROUTES.has(requested)) return requested;
  // Preserve existing deep links and fragment navigation by leaving them in Legacy.
  if ([...params.keys()].some(key => key !== QUERY_KEY) || locationLike.hash) return "legacy";
  return "common-room";
}

export function buildSpaceRailRouteUrl(locationLike, route, roomId = null) {
  if (!ROUTES.has(route)) throw new TypeError("Unknown House space route");
  if (route === "room" && (typeof roomId !== "string" || !roomId.trim())) {
    throw new TypeError("An accepted room ID is required for an invite-only route");
  }
  const url = new URL(locationLike.href);
  url.searchParams.set(QUERY_KEY, route);
  if (route === "room") url.searchParams.set(ROOM_KEY, roomId);
  else url.searchParams.delete(ROOM_KEY);
  return url.pathname + url.search + url.hash;
}

export function resolveSpaceRailReturnDestination(destination) {
  const route = destination?.route;
  const roomId = destination?.roomId;
  if (route === "room" && typeof roomId === "string" && roomId.trim()) {
    return { route: "room", roomId };
  }
  if (ROUTES.has(route) && route !== "legacy" && route !== "room") {
    return { route, roomId: null };
  }
  return { route: "common-room", roomId: null };
}

export function mountSpaceRail({ root = document.getElementById("houseSpaceShell"),
  getAccessRole = () => null, onOpenAdmin = () => {}, onRouteChange = () => {} } = {}) {
  if (!root) return { setAccessRole() {}, navigate() {}, returnToNewShell() { return false; }, getRoute: () => "legacy" };
  const admin = root.querySelector("#houseSpaceAdminButton");
  const $ = id => root.querySelector("#" + id);
  const contextEyebrow = $("houseSpaceContextEyebrow");
  const contextTitle = $("houseSpaceContextTitle");
  const contextLabel = $("houseSpaceContextLabel");
  const contextEmpty = $("houseSpaceContextEmpty");
  const conversationList = $("houseSpaceConversationList");
  const workContext = $("houseSpaceWorkContext");
  const contextToggle = $("houseSpaceContextToggle");
  const mainEyebrow = $("houseSpaceMainEyebrow");
  const mainTitle = $("houseSpaceMainTitle");
  const mainSummary = $("houseSpaceMainSummary");
  const stateLabel = $("houseSpaceStateLabel");
  const stateTitle = $("houseSpaceStateTitle");
  const stateDescription = $("houseSpaceStateDescription");
  const peopleToggle = $("houseSpacePeopleToggle");
  const peoplePanel = $("houseSpacePeoplePanel");
  const peopleClose = $("houseSpacePeopleClose");
  const legacyApp = document.querySelector(".app");
  let accessRole = getAccessRole();
  let participantAvailable = accessRole === "user";
  let route = readSpaceRailRoute();
  let roomId = route === "room" ? new URLSearchParams(window.location.search || "").get(ROOM_KEY) : null;
  let lastNewDestination = resolveSpaceRailReturnDestination({ route, roomId });
  let peopleOpen = false;

  function closePeople({ restoreFocus = false } = {}) {
    const wasOpen = peopleOpen;
    peopleOpen = false;
    if (peoplePanel) peoplePanel.hidden = true;
    peopleToggle?.setAttribute("aria-expanded", "false");
    if (restoreFocus && wasOpen && peopleToggle && !peopleToggle.hidden) peopleToggle.focus();
  }
  function closeContext() {
    root.classList.remove("is-context-open");
    contextToggle?.setAttribute("aria-expanded", "false");
  }
  function render() {
    const page = PAGES[route] || PAGES["common-room"];
    root.dataset.route = route;
    const shellVisible = Boolean(accessRole) && route !== "legacy";
    const isDirectMessages = shellVisible && route === "direct-messages";
    root.classList.toggle("is-social-route", isDirectMessages);
    const directMessagesButton = root.querySelector("#houseSpaceDirectMessagesButton");
    root.hidden = !shellVisible;
    if (legacyApp) {
      legacyApp.inert = shellVisible;
      if (shellVisible) legacyApp.setAttribute("aria-hidden", "true");
      else legacyApp.removeAttribute("aria-hidden");
    }
    const skipLink = document.querySelector('.house-skip-link');
    if (skipLink) skipLink.href = shellVisible ? "#houseSpaceMain" : "#mainContent";
    for (const button of root.querySelectorAll("[data-space-route]")) {
      const selected = button.dataset.spaceRoute === route &&
        (route !== "room" || button.dataset.roomId === roomId);
      button.classList.toggle("is-active", selected);
      button.setAttribute("aria-current", selected ? "page" : "false");
    }
    if (contextEyebrow) contextEyebrow.textContent = page[0];
    if (contextTitle) contextTitle.textContent = page[1];
    if (contextLabel) contextLabel.textContent = page[2];
    if (contextEmpty) contextEmpty.textContent = page[3];
    const workActive = shellVisible && route === "work";
    if (contextEmpty) contextEmpty.hidden = workActive;
    if (conversationList) conversationList.hidden = workActive;
    if (workContext) workContext.hidden = !workActive;
    if (mainEyebrow) mainEyebrow.textContent =
      workActive ? "THE HOUSE / WORK" :
      ["direct-messages", "invitations"].includes(route) ? "THE HOUSE / PERSONAL" :
      route === "room" ? "THE HOUSE / INVITE ONLY" : "THE HOUSE / SHARED SPACE";
    if (mainTitle) mainTitle.textContent = page[1];
    if (mainSummary) mainSummary.textContent = page[4];
    if (stateLabel) stateLabel.textContent = page[5];
    if (stateTitle) stateTitle.textContent = page[6];
    if (stateDescription) stateDescription.textContent = page[7];
    if (peopleToggle) {
      peopleToggle.hidden = !page[8];
      peopleToggle.textContent = route === "room" ? "People & invitations" : "People";
      peopleToggle.setAttribute("aria-label",
        route === "room" ? "Open space people and invitation management" : "Open people panel");
    }
    const peopleTitle = $("houseSpacePeopleTitle");
    if (peopleTitle) peopleTitle.textContent = route === "room" ? "People & invitations" : "People";
    if (!page[8]) closePeople();
    if (peoplePanel) peoplePanel.hidden = !peopleOpen || !page[8];
    if (peopleToggle) peopleToggle.setAttribute("aria-expanded", String(peopleOpen && page[8]));
    if (admin) admin.hidden = accessRole !== "owner";
    if (directMessagesButton) directMessagesButton.hidden = !participantAvailable;
    onRouteChange(route, shellVisible, roomId);
  }
  function navigate(nextRoute, { roomId: nextRoomId = null, replace = false, focus = true } = {}) {
    if (!ROUTES.has(nextRoute)) return false;
    if (nextRoute === "room" && (typeof nextRoomId !== "string" || !nextRoomId.trim())) return false;
    const normalizedRoomId = nextRoute === "room" ? nextRoomId : null;
    if (nextRoute === route && normalizedRoomId === roomId) return true;
    if (nextRoute !== "legacy") {
      lastNewDestination = resolveSpaceRailReturnDestination({ route: nextRoute, roomId: normalizedRoomId });
    }
    route = nextRoute;
    roomId = normalizedRoomId;
    const state = { ...(window.history.state && typeof window.history.state === "object" ? window.history.state : {}), houseSpaceRoute: route, houseRoomId: roomId };
    const url = buildSpaceRailRouteUrl(window.location, route, roomId);
    window.history[replace ? "replaceState" : "pushState"](state, "", url);
    closePeople();
    closeContext();
    render();
    if (focus && route !== "legacy") $("houseSpaceMain")?.focus();
    if (route === "legacy") document.getElementById("mainContent")?.focus();
    return true;
  }
  for (const button of root.querySelectorAll("[data-space-route]")) {
    button.addEventListener("click", () => navigate(button.dataset.spaceRoute, {
      roomId: button.dataset.roomId || null,
    }));
  }
  root.addEventListener("click", event => {
    const button = event.target?.closest?.('[data-space-route="room"]');
    if (!button || !root.contains(button)) return;
    navigate("room", { roomId: button.dataset.roomId || null });
  });
  admin?.addEventListener("click", () => { if (accessRole === "owner") onOpenAdmin(); });
  contextToggle?.addEventListener("click", () => {
    const open = !root.classList.contains("is-context-open");
    if (open) closePeople();
    root.classList.toggle("is-context-open", open);
    contextToggle.setAttribute("aria-expanded", String(open));
  });
  peopleToggle?.addEventListener("click", () => {
    if (!PAGES[route]?.[8]) return;
    if (peopleOpen) {
      closePeople();
      return;
    }
    peopleOpen = true;
    closeContext();
    if (peoplePanel) peoplePanel.hidden = false;
    peopleToggle.setAttribute("aria-expanded", "true");
    peopleClose?.focus();
  });
  peopleClose?.addEventListener("click", () => closePeople({ restoreFocus: true }));
  root.addEventListener("keydown", event => {
    if (event.key !== "Escape" || !peopleOpen) return;
    event.preventDefault();
    closePeople({ restoreFocus: true });
  });
  root.addEventListener("keydown", event => {
    if (event.key !== "Escape" || !root.classList.contains("is-context-open")) return;
    event.preventDefault();
    closeContext();
    contextToggle?.focus();
  });
  window.addEventListener("popstate", () => {
    const peopleWasOpen = peopleOpen;
    const contextWasOpen = root.classList.contains("is-context-open");
    route = readSpaceRailRoute();
    roomId = route === "room" ? new URLSearchParams(window.location.search || "").get(ROOM_KEY) : null;
    if (route !== "legacy") {
      lastNewDestination = resolveSpaceRailReturnDestination({ route, roomId });
    }
    closePeople();
    closeContext();
    render();
    if (peopleWasOpen || contextWasOpen) {
      const focusTarget = route === "legacy" ? document.getElementById("mainContent") : $("houseSpaceMain");
      focusTarget?.focus();
    }
  });
  function returnToNewShell() {
    const destination = resolveSpaceRailReturnDestination(lastNewDestination);
    return navigate(destination.route, { roomId: destination.roomId });
  }
  function setAccessRole(role, linkedParticipantAvailable = role === "user") {
    accessRole = role === "owner" || role === "user" ? role : null;
    participantAvailable = accessRole === "user" || Boolean(linkedParticipantAvailable);
    if (!participantAvailable && lastNewDestination.route === "direct-messages") {
      lastNewDestination = resolveSpaceRailReturnDestination({ route: "common-room" });
    }
    if (!participantAvailable && route === "direct-messages") {
      navigate("common-room", { replace: true, focus: false });
      return;
    }
    if (accessRole && route !== "legacy" && !window.location.search && !window.location.hash) {
      const state = { ...(window.history.state && typeof window.history.state === "object" ? window.history.state : {}), houseSpaceRoute: route };
      window.history.replaceState(state, "", buildSpaceRailRouteUrl(window.location, route, roomId));
    }
    render();
  }
  render();
  return { setAccessRole, navigate, returnToNewShell, getRoute: () => route };
}
