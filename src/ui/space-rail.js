const QUERY_KEY = "house_space";
const ROUTES = new Set(["common-room", "library", "house-space", "direct-messages", "legacy"]);
const PAGES = {
  "common-room": ["HOUSE SPACE", "Common Room", "CONVERSATIONS",
    "Conversation navigation will appear here when the Common Room is connected.",
    "The shared starting point for everyone in the House.", "SHELL FOUNDATION",
    "A shared place to talk.",
    "The new navigation shell is in place. Live room conversations and membership will be connected in the next slices. The existing Chat & Work experience remains available from Legacy.", true],
  "library": ["HOUSE SPACE", "Library", "LIBRARY",
    "Shelves and collections will appear here when the Library reader is connected.",
    "A shared place to discover and read House Library materials.", "NOT CONNECTED YET",
    "The Library has its own place.",
    "Library browsing stays separate from room conversations. Existing owner-side Library administration remains in Admin while the reader experience is connected.", false],
  "house-space": ["HOUSE SPACE", "House Space", "SHARED RESOURCES",
    "Shared documents and resources will appear here when House Space is connected.",
    "Shared documents and resources for the House.", "NOT CONNECTED YET",
    "A home for shared resources.",
    "House Space is a shared content destination, separate from conversation rooms and from each resident's private Personal Space.", false],
  "direct-messages": ["DIRECT MESSAGES", "Direct Messages", "MESSAGES",
    "Private conversations will appear here when Direct Messages are connected.",
    "Private person-to-person conversations, separate from room membership.", "NOT CONNECTED YET",
    "Private conversations, in their own place.",
    "Direct Messages will have their own conversation list. They will not be treated as rooms or as membership in a shared space.", false],
};

export function readSpaceRailRoute(locationLike = window.location) {
  const params = new URLSearchParams(locationLike.search || "");
  const requested = params.get(QUERY_KEY);
  if (ROUTES.has(requested)) return requested;
  // Preserve existing deep links and fragment navigation by leaving them in Legacy.
  if ([...params.keys()].some(key => key !== QUERY_KEY) || locationLike.hash) return "legacy";
  return "common-room";
}

export function buildSpaceRailRouteUrl(locationLike, route) {
  if (!ROUTES.has(route)) throw new TypeError("Unknown House space route");
  const url = new URL(locationLike.href);
  url.searchParams.set(QUERY_KEY, route);
  return url.pathname + url.search + url.hash;
}

export function mountSpaceRail({ root = document.getElementById("houseSpaceShell"),
  getAccessRole = () => null, onOpenAdmin = () => {}, onRouteChange = () => {} } = {}) {
  if (!root) return { setAccessRole() {}, navigate() {}, getRoute: () => "legacy" };
  const buttons = [...root.querySelectorAll("[data-space-route]")];
  const admin = root.querySelector("#houseSpaceAdminButton");
  const $ = id => root.querySelector("#" + id);
  const contextEyebrow = $("houseSpaceContextEyebrow");
  const contextTitle = $("houseSpaceContextTitle");
  const contextLabel = $("houseSpaceContextLabel");
  const contextEmpty = $("houseSpaceContextEmpty");
  const contextToggle = $("houseSpaceContextToggle");
  const mainEyebrow = $("houseSpaceMainEyebrow");
  const mainTitle = $("houseSpaceMainTitle");
  const mainSummary = $("houseSpaceMainSummary");
  const stateLabel = $("houseSpaceStateLabel");
  const stateTitle = $("houseSpaceStateTitle");
  const stateDescription = $("houseSpaceStateDescription");
  const peopleToggle = $("houseSpacePeopleToggle");
  const peoplePanel = $("houseSpacePeoplePanel");
  const legacyApp = document.querySelector(".app");
  let accessRole = getAccessRole();
  let route = readSpaceRailRoute();
  let peopleOpen = false;

  function closePeople() {
    peopleOpen = false;
    if (peoplePanel) peoplePanel.hidden = true;
    peopleToggle?.setAttribute("aria-expanded", "false");
  }
  function closeContext() {
    root.classList.remove("is-context-open");
    contextToggle?.setAttribute("aria-expanded", "false");
  }
  function render() {
    const page = PAGES[route] || PAGES["common-room"];
    root.dataset.route = route;
    const shellVisible = Boolean(accessRole) && route !== "legacy";
    root.hidden = !shellVisible;
    if (legacyApp) {
      legacyApp.inert = shellVisible;
      if (shellVisible) legacyApp.setAttribute("aria-hidden", "true");
      else legacyApp.removeAttribute("aria-hidden");
    }
    const skipLink = document.querySelector('.house-skip-link');
    if (skipLink) skipLink.href = shellVisible ? "#houseSpaceMain" : "#mainContent";
    for (const button of buttons) {
      const selected = button.dataset.spaceRoute === route;
      button.classList.toggle("is-active", selected);
      button.setAttribute("aria-current", selected ? "page" : "false");
    }
    if (contextEyebrow) contextEyebrow.textContent = page[0];
    if (contextTitle) contextTitle.textContent = page[1];
    if (contextLabel) contextLabel.textContent = page[2];
    if (contextEmpty) contextEmpty.textContent = page[3];
    if (mainEyebrow) mainEyebrow.textContent = route === "direct-messages" ? "THE HOUSE / PRIVATE" : "THE HOUSE / SHARED SPACE";
    if (mainTitle) mainTitle.textContent = page[1];
    if (mainSummary) mainSummary.textContent = page[4];
    if (stateLabel) stateLabel.textContent = page[5];
    if (stateTitle) stateTitle.textContent = page[6];
    if (stateDescription) stateDescription.textContent = page[7];
    if (peopleToggle) peopleToggle.hidden = !page[8];
    if (!page[8]) closePeople();
    if (peoplePanel) peoplePanel.hidden = !peopleOpen || !page[8];
    if (peopleToggle) peopleToggle.setAttribute("aria-expanded", String(peopleOpen && page[8]));
    if (admin) admin.hidden = accessRole !== "owner";
    onRouteChange(route, shellVisible);
  }
  function navigate(nextRoute, { replace = false, focus = true } = {}) {
    if (!ROUTES.has(nextRoute)) return false;
    if (nextRoute === route) return true;
    route = nextRoute;
    const state = { ...(window.history.state && typeof window.history.state === "object" ? window.history.state : {}), houseSpaceRoute: route };
    const url = buildSpaceRailRouteUrl(window.location, route);
    window.history[replace ? "replaceState" : "pushState"](state, "", url);
    closePeople();
    closeContext();
    render();
    if (focus && route !== "legacy") $("houseSpaceMain")?.focus();
    if (route === "legacy") document.getElementById("mainContent")?.focus();
    return true;
  }
  for (const button of buttons) button.addEventListener("click", () => navigate(button.dataset.spaceRoute));
  admin?.addEventListener("click", () => { if (accessRole === "owner") onOpenAdmin(); });
  contextToggle?.addEventListener("click", () => {
    const open = !root.classList.contains("is-context-open");
    if (open) closePeople();
    root.classList.toggle("is-context-open", open);
    contextToggle.setAttribute("aria-expanded", String(open));
  });
  peopleToggle?.addEventListener("click", () => {
    if (!PAGES[route]?.[8]) return;
    peopleOpen = !peopleOpen;
    if (peopleOpen) closeContext();
    if (peoplePanel) peoplePanel.hidden = !peopleOpen;
    peopleToggle.setAttribute("aria-expanded", String(peopleOpen));
  });
  $("houseSpacePeopleClose")?.addEventListener("click", closePeople);
  window.addEventListener("popstate", () => {
    route = readSpaceRailRoute();
    closePeople();
    closeContext();
    render();
  });
  function setAccessRole(role) {
    accessRole = role === "owner" || role === "user" ? role : null;
    if (accessRole && route !== "legacy" && !window.location.search && !window.location.hash) {
      const state = { ...(window.history.state && typeof window.history.state === "object" ? window.history.state : {}), houseSpaceRoute: route };
      window.history.replaceState(state, "", buildSpaceRailRouteUrl(window.location, route));
    }
    render();
  }
  render();
  return { setAccessRole, navigate, getRoute: () => route };
}
