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
    year: "numeric", month: "short", day: "numeric",
  });
}

function responseError(result, fallback) {
  return new Error(typeof result?.error === "string" && result.error.trim()
    ? result.error : fallback);
}

export function mountHouseSpaceWorkspace({
  root = document.getElementById("houseSpaceShell"),
  request = (url, init) => fetch(url, init),
  apiBaseUrl = window.location.origin + "/api/v1",
} = {}) {
  if (!root) return { setRoute() {}, refresh: async () => {} };

  const context = root.querySelector("#houseSpaceContext");
  const contextContent = context?.querySelector(".house-space-context-content");
  const contextEmpty = root.querySelector("#houseSpaceContextEmpty");
  const contextLabel = root.querySelector("#houseSpaceContextLabel");
  const conversationList = root.querySelector("#houseSpaceConversationList");
  const mainContent = root.querySelector("#houseSpaceMainContent");
  if (!contextContent || !contextEmpty || !mainContent) {
    return { setRoute() {}, refresh: async () => {} };
  }

  let active = false;
  let listGeneration = 0;
  let itemGeneration = 0;
  let records = [];
  let selectedItemId = null;
  let searchQuery = "";
  let loading = false;
  let searchForm = null;
  let searchInput = null;
  let searchSubmit = null;
  let searchClear = null;
  let resourceList = null;

  async function api(path) {
    const response = await request(apiBaseUrl + path, {
      credentials: "same-origin",
      cache: "no-store",
      headers: { Accept: "application/json" },
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok || result.success !== true) {
      const error = responseError(result, "House Space could not complete this request.");
      error.status = response.status;
      throw error;
    }
    return result.data;
  }

  function setContextStatus(message, state = "normal") {
    contextEmpty.hidden = !message;
    contextEmpty.textContent = message || "";
    contextEmpty.dataset.state = state;
    contextEmpty.setAttribute("role", state === "error" ? "alert" : "status");
  }

  function emptyState(title, description, actionLabel = null, action = null) {
    const section = make("section", "house-space-reader-empty");
    section.append(make("p", "house-space-state-label", "HOUSE SPACE / SHARED RESOURCES"));
    section.append(make("h2", "", title));
    section.append(make("p", "", description));
    if (actionLabel && action) {
      const button = make("button", "house-space-reader-button", actionLabel);
      button.type = "button";
      button.addEventListener("click", action);
      section.append(button);
    }
    return section;
  }

  function createSearchControls() {
    searchForm = make("form", "house-space-reader-search");
    searchInput = make("input", "house-space-reader-search-input");
    searchInput.type = "search";
    searchInput.name = "q";
    searchInput.maxLength = 200;
    searchInput.autocomplete = "off";
    searchInput.placeholder = "Search shared resources";
    searchInput.setAttribute("aria-label", "Search shared House Space resources");

    searchSubmit = make("button", "house-space-reader-search-button", "Search");
    searchSubmit.type = "submit";
    searchClear = make("button", "house-space-reader-clear", "Clear");
    searchClear.type = "button";
    searchClear.hidden = true;
    searchClear.addEventListener("click", () => {
      searchInput.value = "";
      searchQuery = "";
      void loadResources();
      searchInput.focus();
    });
    searchForm.addEventListener("submit", event => {
      event.preventDefault();
      const query = searchInput.value.trim();
      if (query && query.length < 2) {
        setContextStatus("Enter at least two characters to search.", "error");
        return;
      }
      searchQuery = query;
      void loadResources();
    });
    searchForm.append(searchInput, searchSubmit, searchClear);
    resourceList = make("div", "house-space-resource-list");
    contextContent.insertBefore(searchForm, contextEmpty);
    contextEmpty.after(resourceList);
    conversationList?.replaceChildren();
    if (conversationList) conversationList.hidden = true;
    if (contextLabel) contextLabel.textContent = "SHARED RESOURCES";
  }

  function removeSearchControls() {
    searchForm?.remove();
    resourceList?.remove();
    searchForm = null;
    searchInput = null;
    searchSubmit = null;
    searchClear = null;
    resourceList = null;
    if (conversationList) conversationList.hidden = false;
  }

  function updateSearchControls() {
    if (searchInput && searchInput.value !== searchQuery) searchInput.value = searchQuery;
    if (searchClear) searchClear.hidden = !searchQuery;
    if (searchSubmit) searchSubmit.disabled = loading;
  }

  function renderResourceList() {
    if (!resourceList) return;
    resourceList.replaceChildren();
    if (!records.length) return;
    for (const item of records) {
      const button = make("button", "house-space-resource-item");
      button.type = "button";
      button.classList.toggle("is-selected", item.id === selectedItemId);
      button.setAttribute("aria-current", item.id === selectedItemId ? "true" : "false");
      button.append(make("strong", "house-space-resource-title", item.title || "Untitled resource"));
      if (item.description) button.append(make("span", "house-space-resource-description", item.description));
      const meta = make("span", "house-space-resource-meta");
      const kind = item.kind === "scratch" ? "Shared note" : "Document";
      const updated = dateLabel(item.updated_at);
      meta.textContent = [kind, updated].filter(Boolean).join(" · ");
      button.append(meta);
      button.addEventListener("click", () => {
        if (selectedItemId === item.id) return;
        selectedItemId = item.id;
        renderResourceList();
        void loadItem(item.id);
      });
      resourceList.append(button);
    }
  }

  function renderDocument(item) {
    mainContent.replaceChildren();
    const page = make("article", "house-space-reader-document");
    const header = make("header", "house-space-reader-document-header");
    header.append(make("p", "house-space-state-label", "HOUSE SPACE / SHARED RESOURCE"));
    header.append(make("h2", "", item.title || "Untitled resource"));
    if (item.description) header.append(make("p", "house-space-reader-description", item.description));
    const metadata = make("div", "house-space-reader-metadata");
    const kind = item.kind === "scratch" ? "Shared note" : "Document";
    const author = item.author_kind === "resident" ? "Resident-contributed" : "House resource";
    const created = dateLabel(item.created_at);
    const updated = dateLabel(item.updated_at);
    for (const value of [kind, author, created ? "Added " + created : "", updated && updated !== created ? "Updated " + updated : "", "Revision " + (item.revision || 1)]) {
      if (value) metadata.append(make("span", "house-space-reader-meta-chip", value));
    }
    header.append(metadata);
    if (Array.isArray(item.tags) && item.tags.length) {
      const tags = make("div", "house-space-reader-tags");
      for (const tag of item.tags) tags.append(make("span", "house-space-reader-tag", tag));
      header.append(tags);
    }
    const body = make("div", "house-space-reader-content");
    body.textContent = item.content || "";
    page.append(header, body);
    mainContent.append(page);
  }

  async function loadItem(itemId) {
    const generation = ++itemGeneration;
    if (!active) return;
    mainContent.replaceChildren(emptyState("Opening shared resource…", "House is retrieving the selected item."));
    try {
      const item = await api("/house-space/items/" + encodeURIComponent(itemId));
      if (!active || generation !== itemGeneration || item?.id !== itemId) return;
      renderDocument(item);
      setContextStatus(records.length + (records.length === 1 ? " shared resource" : " shared resources"));
    } catch (error) {
      if (!active || generation !== itemGeneration) return;
      mainContent.replaceChildren(emptyState(
        "This resource is unavailable",
        error.message || "House could not retrieve this shared resource.",
        "Retry", () => void loadItem(itemId),
      ));
      setContextStatus("The selected resource could not be opened.", "error");
    }
  }

  async function loadResources() {
    if (!active || loading) return;
    const generation = ++listGeneration;
    loading = true;
    updateSearchControls();
    setContextStatus(searchQuery ? "Searching shared resources…" : "Loading shared resources…");
    if (!records.length) {
      mainContent.replaceChildren(emptyState(
        "Loading shared resources…",
        "House is retrieving material intentionally published for household use.",
      ));
    }
    try {
      const endpoint = searchQuery
        ? "/house-space/search?q=" + encodeURIComponent(searchQuery) + "&limit=50"
        : "/house-space?limit=100";
      const data = await api(endpoint);
      if (!active || generation !== listGeneration) return;
      records = Array.isArray(data) ? data : [];
      if (!records.some(item => item.id === selectedItemId)) selectedItemId = null;
      renderResourceList();
      updateSearchControls();
      if (records.length) {
        setContextStatus(records.length + (records.length === 1 ? " shared resource" : " shared resources"));
        if (!selectedItemId) selectedItemId = records[0].id;
        renderResourceList();
        await loadItem(selectedItemId);
      } else {
        itemGeneration += 1;
        setContextStatus(searchQuery ? "No shared resources match this search." : "No shared resources have been published yet.");
        mainContent.replaceChildren(emptyState(
          searchQuery ? "No matches found" : "House Space is ready for its first contribution",
          searchQuery
            ? "Try a different phrase or clear the search to browse all shared material."
            : "Residents can explicitly publish a document or note into House Space. Private Personal Space material stays private unless it is intentionally shared.",
        ));
      }
    } catch (error) {
      if (!active || generation !== listGeneration) return;
      records = [];
      selectedItemId = null;
      renderResourceList();
      setContextStatus(error.message || "House Space could not be loaded.", "error");
      mainContent.replaceChildren(emptyState(
        "House Space is unavailable",
        "The shared resource catalogue could not be retrieved.",
        "Retry", () => void loadResources(),
      ));
    } finally {
      if (active && generation === listGeneration) {
        loading = false;
        updateSearchControls();
      }
    }
  }

  function setRoute(route, shellVisible) {
    const shouldBeActive = Boolean(shellVisible && route === "house-space");
    if (!shouldBeActive) {
      if (!active) return;
      active = false;
      listGeneration += 1;
      itemGeneration += 1;
      loading = false;
      records = [];
      selectedItemId = null;
      searchQuery = "";
      removeSearchControls();
      setContextStatus("", "normal");
      mainContent.replaceChildren();
      return;
    }
    if (active) return;
    active = true;
    records = [];
    selectedItemId = null;
    searchQuery = "";
    createSearchControls();
    mainContent.replaceChildren(emptyState(
      "Shared resources for the House",
      "Browse documents and notes that residents have intentionally published for household use.",
    ));
    void loadResources();
  }

  async function refresh() {
    if (!active) return;
    loading = false;
    await loadResources();
  }

  return Object.freeze({ setRoute, refresh });
}
