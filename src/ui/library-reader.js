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

function positionLabel(position) {
  const value = Math.max(0, Number(position) || 0);
  return value.toLocaleString() + " character" + (value === 1 ? "" : "s");
}

/**
 * The API helper unwraps the outer response. Ordinary /residents returns a
 * paginated object, while the linked-owner Reading Room selector returns
 * its eligible resident rows directly as an array.
 */
export function normalizeLibraryReaderResidents(payload) {
  if (Array.isArray(payload)) return payload;
  return Array.isArray(payload?.data) ? payload.data : [];
}

export function mountHouseLibraryWorkspace({
  root = document.getElementById("houseSpaceShell"),
  request = (url, init) => fetch(url, init),
  apiBaseUrl = window.location.origin + "/api/v1",
  getAccessRole = () => null,
  getParticipantAvailable = () => false,
} = {}) {
  if (!root) return { setRoute() {}, setAccessRole() {}, refresh: async () => {} };

  const context = root.querySelector("#houseSpaceContext");
  const contextContent = context?.querySelector(".house-space-context-content");
  const contextTitle = root.querySelector("#houseSpaceContextTitle");
  const contextLabel = root.querySelector("#houseSpaceContextLabel");
  const contextEmpty = root.querySelector("#houseSpaceContextEmpty");
  const conversationList = root.querySelector("#houseSpaceConversationList");
  const mainTitle = root.querySelector("#houseSpaceMainTitle");
  const mainSummary = root.querySelector("#houseSpaceMainSummary");
  const mainContent = root.querySelector("#houseSpaceMainContent");
  if (!contextContent || !contextEmpty || !mainContent) {
    return { setRoute() {}, setAccessRole() {}, refresh: async () => {} };
  }

  let active = false;
  let accessRole = getAccessRole();
  let participantReaderMode = accessRole === "owner" && getParticipantAvailable() === true;
  let generation = 0;
  let itemGeneration = 0;
  let activeResidentId = "";
  let residents = [];
  let overview = null;
  let catalogItems = [];
  let progressRecords = [];
  let selectedItem = null;
  let requestedBook = null;
  let selectedItemProgress = null;
  let selectedBookmarks = [];
  let selectedChapters = [];
  let searchQuery = "";
  let selectedShelf = "";
  let catalogOffset = 0;
  let catalogHasMore = false;
  let busy = false;
  let readerOffset = 0;
  let readerNextOffset = 0;
  let readerTotalCharacters = 0;
  let readerDone = false;
  let currentChunk = null;
  let currentReaderNode = null;
  let resourceList = null;
  let residentSelect = null;
  let shelfSelect = null;
  let shelfLoadMoreButton = null;
  let shelves = [];
  let shelfOffset = 0;
  let shelfHasMore = false;
  let searchForm = null;
  let searchInput = null;
  let searchButton = null;
  let clearSearchButton = null;
  let loadMoreButton = null;

  async function api(path, init = {}) {
    const response = await request(apiBaseUrl + path, {
      credentials: "same-origin",
      cache: "no-store",
      headers: { Accept: "application/json", ...(init.headers || {}) },
      ...init,
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok || result.success !== true) {
      const error = new Error(result.error || "The Reading Room could not complete this request.");
      error.status = response.status;
      error.code = result.code || null;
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

  function emptyState(title, description, actionLabel = null, action = null, eyebrow = "LIBRARY / READING ROOM") {
    const section = make("section", "house-library-empty");
    section.append(make("p", "house-space-state-label", eyebrow));
    section.append(make("h2", "", title));
    section.append(make("p", "", description));
    if (actionLabel && action) {
      const button = make("button", "house-library-button", actionLabel);
      button.type = "button";
      button.addEventListener("click", action);
      section.append(button);
    }
    return section;
  }

  function clearReaderState() {
    itemGeneration += 1;
    selectedItem = null;
    selectedItemProgress = null;
    selectedBookmarks = [];
    selectedChapters = [];
    readerOffset = 0;
    readerNextOffset = 0;
    readerTotalCharacters = 0;
    readerDone = false;
    currentChunk = null;
    currentReaderNode = null;
  }

  function hideConversationList() {
    if (conversationList) {
      conversationList.replaceChildren();
      conversationList.hidden = true;
    }
  }

  function buildControls() {
    if (residentSelect) return;
    if (contextTitle) contextTitle.textContent = "Library";
    if (contextLabel) contextLabel.textContent = "HUMAN READING";
    hideConversationList();

    const residentLabel = make("label", "house-library-control-label", "Library access through");
    residentSelect = make("select", "house-library-select");
    residentSelect.setAttribute("aria-label", "Choose which resident's Library access grant to use");
    residentSelect.addEventListener("change", () => {
      const nextId = residentSelect.value;
      if (!nextId || nextId === activeResidentId) return;
      activeResidentId = nextId;
      overview = null;
      shelves = [];
      shelfOffset = 0;
      shelfHasMore = false;
      catalogItems = [];
      progressRecords = [];
      readerActive = false;
      clearReaderState();
      searchQuery = "";
      selectedShelf = "";
      catalogOffset = 0;
      renderCatalog();
      setContextStatus("Checking the selected Library…");
      mainContent.replaceChildren(emptyState("Opening Library…",
        "House is checking the Library access shared through this resident."));
      void loadResidentLibrary();
    });
    residentLabel.append(residentSelect);

    searchForm = make("form", "house-library-search");
    searchInput = make("input", "house-library-search-input");
    searchInput.type = "search";
    searchInput.maxLength = 160;
    searchInput.autocomplete = "off";
    searchInput.placeholder = "Search books and authors";
    searchInput.setAttribute("aria-label", "Search the House Library catalog");
    searchButton = make("button", "house-library-button house-library-search-button", "Search");
    searchButton.type = "submit";
    clearSearchButton = make("button", "house-library-quiet-button", "Clear");
    clearSearchButton.type = "button";
    clearSearchButton.hidden = true;
    clearSearchButton.addEventListener("click", () => {
      if (busy) return;
      if (searchInput) searchInput.value = "";
      searchQuery = "";
      if (clearSearchButton) clearSearchButton.hidden = true;
      catalogOffset = 0;
      clearReaderState();
      readerActive = false;
      selectedItem = null;
      void loadCatalog({ replace: true });
      searchInput?.focus();
    });
    searchForm.addEventListener("submit", event => {
      event.preventDefault();
      const query = searchInput.value.trim();
      if (query && query.length < 2) {
        setContextStatus("Enter at least two characters to search.", "error");
        return;
      }
      searchQuery = query;
      if (clearSearchButton) clearSearchButton.hidden = !searchQuery;
      catalogOffset = 0;
      clearReaderState();
      readerActive = false;
      selectedItem = null;
      void loadCatalog({ replace: true });
    });
    searchForm.append(searchInput, searchButton, clearSearchButton);

    const shelfLabel = make("label", "house-library-control-label", "Shelf");
    shelfSelect = make("select", "house-library-select");
    shelfSelect.setAttribute("aria-label", "Filter by Library shelf");
    shelfSelect.addEventListener("change", () => {
      selectedShelf = shelfSelect.value;
      renderCatalog();
    });
    shelfLabel.append(shelfSelect);
    shelfLoadMoreButton = make("button", "house-library-quiet-button", "Load more shelves");
    shelfLoadMoreButton.type = "button";
    shelfLoadMoreButton.hidden = true;
    shelfLoadMoreButton.addEventListener("click", () => void loadMoreShelves());

    resourceList = make("div", "house-library-catalog-list");
    contextContent.insertBefore(residentLabel, contextEmpty);
    contextEmpty.after(searchForm, shelfLabel, shelfLoadMoreButton, resourceList);
  }

  function removeControls() {
    residentSelect?.closest("label")?.remove();
    searchForm?.remove();
    shelfSelect?.closest("label")?.remove();
    shelfLoadMoreButton?.remove();
    resourceList?.remove();
    residentSelect = null;
    searchForm = null;
    searchInput = null;
    searchButton = null;
    clearSearchButton = null;
    shelfSelect = null;
    shelfLoadMoreButton = null;
    shelves = [];
    shelfOffset = 0;
    shelfHasMore = false;
    resourceList = null;
    loadMoreButton = null;
    if (conversationList) conversationList.hidden = false;
  }

  function renderResidents() {
    if (!residentSelect) return;
    const previous = activeResidentId;
    residentSelect.replaceChildren();
    for (const resident of residents) {
      const option = make("option", "", resident.name || "Unnamed resident");
      option.value = resident.id;
      if (resident.status && resident.status !== "active") option.textContent += " · " + resident.status;
      residentSelect.append(option);
    }
    if (residents.some(resident => resident.id === previous)) residentSelect.value = previous;
    else if (residents.length) residentSelect.value = residents[0].id;
    activeResidentId = residentSelect.value || "";
    residentSelect.disabled = residents.length < 2 || busy;
  }

  function renderShelves() {
    if (!shelfSelect) return;
    const prior = selectedShelf;
    shelfSelect.replaceChildren();
    shelfSelect.append(make("option", "", "All shelves"));
    for (const shelf of shelves) {
      const name = typeof shelf === "string" ? shelf : shelf?.name;
      if (!name) continue;
      const suffix = Number.isFinite(Number(shelf?.present_count))
        ? " (" + Number(shelf.present_count) + ")" : "";
      const option = make("option", "", name + suffix);
      option.value = name;
      shelfSelect.append(option);
    }
    selectedShelf = [...shelfSelect.options].some(option => option.value === prior) ? prior : "";
    shelfSelect.value = selectedShelf;
    if (shelfLoadMoreButton) {
      shelfLoadMoreButton.hidden = !shelfHasMore;
      shelfLoadMoreButton.disabled = busy;
    }
  }

  async function loadMoreShelves() {
    if (!active || !activeResidentId || busy || !shelfHasMore) return;
    const current = generation;
    const residentId = activeResidentId;
    busy = true;
    if (shelfLoadMoreButton) shelfLoadMoreButton.disabled = true;
    if (shelfSelect) shelfSelect.disabled = true;
    setContextStatus("Loading more shelves…");
    try {
      const data = await api("/residents/" + encodeURIComponent(residentId) +
        "/reading-room?limit=1&offset=0&shelf_limit=100&shelf_offset=" + shelfOffset);
      if (!active || current !== generation || residentId !== activeResidentId) return;
      const page = Array.isArray(data?.shelves) ? data.shelves : [];
      shelves = [...shelves, ...page];
      shelfOffset = Number(data?.shelf_offset || 0) + page.length;
      shelfHasMore = Boolean(data?.shelf_has_more);
      renderShelves();
      setContextStatus(catalogItems.length + (catalogItems.length === 1 ? " book" : " books") +
        (catalogHasMore ? " · more available" : ""));
    } catch (error) {
      if (!active || current !== generation || residentId !== activeResidentId) return;
      setContextStatus(error.message || "More Library shelves could not be loaded.", "error");
    } finally {
      if (active && current === generation) {
        busy = false;
        if (shelfSelect) shelfSelect.disabled = false;
        if (shelfLoadMoreButton) shelfLoadMoreButton.disabled = false;
        if (residentSelect) residentSelect.disabled = residents.length < 2;
      }
    }
  }

  function filteredCatalog() {
    return catalogItems.filter(item => !selectedShelf || item.shelf === selectedShelf);
  }

  function progressFor(itemId) {
    return progressRecords.find(record => record.item_id === itemId) || null;
  }

  function renderCatalog() {
    if (!resourceList) return;
    resourceList.replaceChildren();
    const visibleItems = filteredCatalog();
    if (!visibleItems.length) {
      resourceList.append(make("p", "house-library-sidebar-empty",
        selectedShelf ? "No books on this shelf match the current search." : "No readable books were found."));
      return;
    }
    for (const item of visibleItems) {
      const button = make("button", "house-library-catalog-item");
      button.type = "button";
      button.classList.toggle("is-selected", selectedItem?.id === item.id);
      button.setAttribute("aria-current", selectedItem?.id === item.id ? "true" : "false");
      button.append(make("strong", "house-library-catalog-title", item.title || "Untitled"));
      if (item.creator) button.append(make("span", "house-library-catalog-author", item.creator));
      const meta = make("span", "house-library-catalog-meta");
      const format = item.readable_format || item.format || "unknown";
      const saved = progressFor(item.id);
      meta.textContent = [String(format).toUpperCase(), item.shelf || "Unfiled",
        saved ? "Resume available" : ""].filter(Boolean).join(" · ");
      button.append(meta);
      if (format === "mobi") {
        button.append(make("span", "house-library-catalog-note", "Needs EPUB conversion"));
      }
      button.addEventListener("click", () => void openItem(item));
      resourceList.append(button);
    }
    if (catalogHasMore && !searchQuery) {
      loadMoreButton = make("button", "house-library-load-more", "Load more books");
      loadMoreButton.type = "button";
      loadMoreButton.disabled = busy;
      loadMoreButton.addEventListener("click", () => void loadCatalog({ replace: false }));
      resourceList.append(loadMoreButton);
    }
  }

  function renderAccessHelp(error) {
    readerActive = false;
    const isCapability = error?.code === "LIBRARY_READER_CAPABILITY_REQUIRED";
    const isNotConfigured = error?.code === "LIBRARY_NOT_CONFIGURED" ||
      error?.code === "LIBRARY_ROOT_INVALID" || error?.status === 409;
    clearReaderState();
    catalogItems = [];
    progressRecords = [];
    overview = null;
    shelves = [];
    shelfOffset = 0;
    shelfHasMore = false;
    if (shelfLoadMoreButton) shelfLoadMoreButton.hidden = true;
    if (resourceList) resourceList.replaceChildren();
    setContextStatus(isCapability ? "Reader access needs to be enabled." : "Library is not available.", "error");
    mainContent.replaceChildren(emptyState(
      isCapability ? "This resident's Reading Room is not enabled" :
        isNotConfigured ? "House Library is not ready yet" : "Reading Room access is unavailable",
      isCapability
        ? "Your House account can access this resident, but the owner has not enabled the house_library_reader capability yet. Ask the owner to open Admin → Operations → House Library and grant Reading Room access for this resident."
        : isNotConfigured
          ? "The owner needs to connect the House Library source folder and complete a catalog scan in Admin → Operations → House Library. Original book files remain read-only."
          : error?.message || "House could not open this resident's Reading Room. Your resident access and the owner-granted reader capability are checked on every request.",
      "Retry", () => void loadResidentLibrary(),
    ));
  }

  async function loadCatalog({ replace = true } = {}) {
    if (!active || !activeResidentId || busy) return;
    const current = generation;
    const residentId = activeResidentId;
    busy = true;
    readerActive = false;
    if (residentSelect) residentSelect.disabled = true;
    if (shelfSelect) shelfSelect.disabled = true;
    if (shelfLoadMoreButton) shelfLoadMoreButton.disabled = true;
    if (searchButton) searchButton.disabled = true;
    if (searchInput) searchInput.disabled = true;
    if (clearSearchButton) clearSearchButton.disabled = true;
    if (loadMoreButton) loadMoreButton.disabled = true;
    setContextStatus(searchQuery ? "Searching the catalog…" : "Loading the catalog…");
    try {
      let data;
      const overviewWasMissing = !overview;
      if (searchQuery) {
        data = await api("/residents/" + encodeURIComponent(residentId) +
          "/reading-room/search?q=" + encodeURIComponent(searchQuery) +
          "&limit=50&offset=" + catalogOffset);
      } else if (replace && !overview) {
        data = await api("/residents/" + encodeURIComponent(residentId) +
          "/reading-room?limit=100&offset=0&shelf_limit=100&shelf_offset=0");
        overview = data;
      } else {
        data = await api("/residents/" + encodeURIComponent(residentId) +
          "/reading-room?limit=100&offset=" + catalogOffset +
          "&shelf_limit=100&shelf_offset=0");
      }
      if (!active || current !== generation || residentId !== activeResidentId) return;
      const pageItems = Array.isArray(data?.items) ? data.items : [];
      if (replace) catalogItems = pageItems;
      else catalogItems = [...catalogItems, ...pageItems];
      if (searchQuery) {
        catalogHasMore = Boolean(data?.has_more);
      } else {
        if (!overview) overview = data;
        if (overviewWasMissing) {
          shelves = Array.isArray(data?.shelves) ? data.shelves : [];
          shelfOffset = Number(data?.shelf_offset || 0) + shelves.length;
          shelfHasMore = Boolean(data?.shelf_has_more);
        }
        catalogHasMore = Boolean(data?.has_more);
        renderShelves();
      }
      catalogOffset = Number(data?.offset || 0) + pageItems.length;
      renderCatalog();
      setContextStatus(catalogItems.length + (catalogItems.length === 1 ? " book" : " books") +
        (catalogHasMore ? " · more available" : ""));
      if (!selectedItem && !readerViewActive()) renderCatalogLanding();
    } catch (error) {
      if (!active || current !== generation || residentId !== activeResidentId) return;
      renderAccessHelp(error);
    } finally {
      if (active && current === generation) {
        busy = false;
        if (searchButton) searchButton.disabled = false;
        if (searchInput) searchInput.disabled = false;
        if (clearSearchButton) clearSearchButton.disabled = false;
        if (loadMoreButton) loadMoreButton.disabled = false;
        if (shelfSelect) shelfSelect.disabled = false;
        if (shelfLoadMoreButton) shelfLoadMoreButton.disabled = false;
        if (residentSelect) residentSelect.disabled = residents.length < 2;
      }
    }
  }

  let readerActive = false;

  function readerViewActive() {
    return readerActive;
  }

  function renderCatalogLanding() {
    if (readerActive) return;
    const resume = progressRecords.filter(record => catalogItems.some(item => item.id === record.item_id));
    const section = emptyState(
      "Find your next read",
      "Choose a book from the catalog, search by title or author, or resume something you've already started. The selected resident only grants access to the shared Library; your progress and bookmarks stay private to your human account.",
      null, null, "HOUSE LIBRARY / READING ROOM",
    );
    if (resume.length) {
      const resumePanel = make("section", "house-library-resume-panel");
      resumePanel.append(make("h3", "", "Pick up where you left off"));
      for (const record of resume.slice(0, 4)) {
        const button = make("button", "house-library-resume-item");
        button.type = "button";
        button.append(make("strong", "", record.title || "Untitled"));
        button.append(make("span", "", positionLabel(record.position) + " · " + (record.creator || "Unknown author")));
        button.addEventListener("click", () => {
          const item = catalogItems.find(entry => entry.id === record.item_id);
          if (item) void openItem(item, { resume: true });
        });
        resumePanel.append(button);
      }
      section.append(resumePanel);
    }
    mainContent.replaceChildren(section);
  }

  function renderBookDetails(item) {
    readerActive = false;
    mainContent.replaceChildren();
    const page = make("article", "house-library-book-details");
    page.append(make("p", "house-space-state-label", "HOUSE LIBRARY / READING ROOM"));
    page.append(make("h2", "", item.title || "Untitled"));
    if (item.creator) page.append(make("p", "house-library-byline", "by " + item.creator));
    if (item.description) page.append(make("p", "house-library-description", item.description));
    const meta = make("div", "house-library-meta-row");
    for (const value of [
      (item.readable_format || item.format || "unknown").toUpperCase(),
      item.shelf || "Unfiled",
      item.language || "",
      item.series || "",
      Number.isFinite(item.size_bytes) ? Math.round(item.size_bytes / 1024) + " KB" : "",
    ]) {
      if (value) meta.append(make("span", "house-library-meta-chip", value));
    }
    page.append(meta);

    if (item.readable_format === "mobi" || (item.format === "mobi" && item.readable_format !== "epub")) {
      page.append(make("p", "house-library-format-note",
        "This MOBI item is catalogued but not readable yet. Ask the owner to convert it to EPUB in Admin → Operations → House Library. The original file is not changed."));
    } else {
      const saved = selectedItemProgress?.position > 0 ? selectedItemProgress.position : 0;
      const actions = make("div", "house-library-book-actions");
      const start = make("button", "house-library-button", saved ? "Start at beginning" : "Start reading");
      start.type = "button";
      start.addEventListener("click", () => void startReading(0));
      actions.append(start);
      if (saved > 0) {
        const resume = make("button", "house-library-button house-library-primary", "Resume at " + positionLabel(saved));
        resume.type = "button";
        resume.addEventListener("click", () => void startReading(saved));
        actions.append(resume);
      }
      page.append(actions);
    }
    const bookmarks = renderBookmarkSection(false);
    if (bookmarks) page.append(bookmarks);
    mainContent.append(page);
  }

  function renderChapters() {
    if (!selectedChapters.length) return null;
    const nav = make("nav", "house-library-chapters");
    nav.setAttribute("aria-label", "Book chapters");
    nav.append(make("h3", "", "Chapters"));
    const list = make("div", "house-library-chapter-list");
    for (const chapter of selectedChapters) {
      const button = make("button", "house-library-chapter-button",
        chapter.index + ". " + (chapter.title || "Untitled chapter"));
      button.type = "button";
      button.addEventListener("click", () => void loadChunk(chapter.start_offset, false));
      list.append(button);
    }
    nav.append(list);
    return nav;
  }

  function renderBookmarkSection(inReader = true) {
    const section = make("section", "house-library-bookmarks");
    const heading = make("div", "house-library-section-heading");
    heading.append(make("h3", "", "Bookmarks"));
    section.append(heading);
    if (!selectedBookmarks.length) {
      section.append(make("p", "house-library-muted", inReader
        ? "No bookmarks for this book yet."
        : "Your saved bookmarks for this book will appear here."));
    } else {
      const list = make("div", "house-library-bookmark-list");
      for (const bookmark of selectedBookmarks) {
        const row = make("div", "house-library-bookmark-row");
        const jump = make("button", "house-library-bookmark-jump");
        jump.type = "button";
        jump.append(make("strong", "", bookmark.label || "Saved place"));
        jump.append(make("span", "", positionLabel(bookmark.position)));
        jump.addEventListener("click", () => void startReading(bookmark.position));
        const remove = make("button", "house-library-quiet-button", "Remove");
        remove.type = "button";
        remove.addEventListener("click", () => void deleteBookmark(bookmark));
        row.append(jump, remove);
        list.append(row);
      }
      section.append(list);
    }
    return section;
  }

  async function openItem(item, { resume = false } = {}) {
    if (!active || busy || !item?.id) return;
    clearReaderState();
    selectedItem = item;
    readerActive = false;
    busy = true;
    renderCatalog();
    setContextStatus("Opening " + (item.title || "book") + "…");
    mainContent.replaceChildren(emptyState("Opening book…",
      "Loading your personal reading progress and saved bookmarks. The selected resident is only the Library access grant."));
    const current = ++itemGeneration;
    const residentId = activeResidentId;
    const base = "/residents/" + encodeURIComponent(residentId) + "/reading-room";
    try {
      const [progressResult, bookmarkResult, chaptersResult] = await Promise.all([
        api(base + "/progress?item_id=" + encodeURIComponent(item.id)),
        api(base + "/bookmarks?item_id=" + encodeURIComponent(item.id)),
        item.readable_format === "epub"
          ? api(base + "/items/" + encodeURIComponent(item.id) + "/chapters").catch(() => null)
          : Promise.resolve(null),
      ]);
      if (!active || current !== itemGeneration || residentId !== activeResidentId) return;
      selectedItemProgress = progressResult || null;
      selectedBookmarks = Array.isArray(bookmarkResult) ? bookmarkResult : [];
      selectedChapters = Array.isArray(chaptersResult?.chapters) ? chaptersResult.chapters : [];
      busy = false;
      renderBookDetails(item);
      setContextStatus(item.title || "Selected book");
      if (resume && selectedItemProgress?.position > 0) {
        busy = false;
        await startReading(selectedItemProgress.position);
      }
    } catch (error) {
      if (!active || current !== itemGeneration) return;
      mainContent.replaceChildren(emptyState(
        "This book could not be opened",
        error.message || "House could not open this Library item or load your personal reading state.",
        "Try again", () => void openItem(item, { resume }),
      ));
      setContextStatus("Book unavailable.", "error");
    } finally {
      if (current === itemGeneration) busy = false;
    }
  }

  function renderReader(item, initialText = "") {
    readerActive = true;
    mainContent.replaceChildren();
    const page = make("article", "house-library-reader");
    const header = make("header", "house-library-reader-header");
    const back = make("button", "house-library-quiet-button", "← Back to book");
    back.type = "button";
    back.addEventListener("click", () => {
      readerActive = false;
      renderBookDetails(item);
    });
    const heading = make("div", "house-library-reader-title");
    heading.append(make("p", "house-space-state-label", "READING ROOM"));
    heading.append(make("h2", "", item.title || "Untitled"));
    if (item.creator) heading.append(make("p", "house-library-byline", item.creator));
    header.append(back, heading);
    const chapters = renderChapters();
    if (chapters) page.append(chapters);
    page.append(header);
    const text = make("div", "house-library-reading-text");
    if (initialText) text.append(make("div", "house-library-text-chunk", initialText));
    currentReaderNode = text;
    page.append(text);
    const actions = make("div", "house-library-reader-actions");
    let save = null;
    let bookmark = null;
    save = make("button", "house-library-button house-library-primary", "Save my place");
    save.type = "button";
    save.addEventListener("click", () => void saveProgress());
    bookmark = make("button", "house-library-button", "Bookmark my place");
    bookmark.type = "button";
    bookmark.addEventListener("click", () => void addBookmark());
    actions.append(save, bookmark);
    page.append(actions);
    const status = make("p", "house-library-reader-status");
    status.setAttribute("role", "status");
    status.setAttribute("aria-live", "polite");
    status.textContent = "Human reading · your progress and bookmarks are saved to your House account.";
    const next = make("button", "house-library-button house-library-next", "Load next section");
    next.type = "button";
    next.hidden = readerDone;
    next.addEventListener("click", () => void loadChunk(readerNextOffset, true));
    page.append(status, next);
    const bookmarks = renderBookmarkSection(true);
    if (bookmarks) page.append(bookmarks);
    mainContent.append(page);
    return { status, next, save, bookmark };
  }

  let readerControls = null;

  async function startReading(offset) {
    if (!selectedItem || busy) return;
    readerOffset = Math.max(0, Number(offset) || 0);
    readerNextOffset = readerOffset;
    currentChunk = null;
    readerDone = false;
    const item = selectedItem;
    readerControls = renderReader(item);
    await loadChunk(readerOffset, false);
  }

  async function loadChunk(offset, append) {
    if (!active || !selectedItem || busy) return;
    const item = selectedItem;
    const residentId = activeResidentId;
    const current = ++itemGeneration;
    const base = "/residents/" + encodeURIComponent(residentId) + "/reading-room/items/" +
      encodeURIComponent(item.id) + "/content?offset=" + Math.max(0, Number(offset) || 0) + "&limit=12000";
    busy = true;
    if (readerControls?.next) readerControls.next.disabled = true;
    if (readerControls?.status) readerControls.status.textContent = "Loading text…";
    try {
      const chunk = await api(base);
      if (!active || current !== itemGeneration || item.id !== selectedItem?.id || residentId !== activeResidentId) return;
      currentChunk = chunk;
      readerOffset = chunk.offset;
      readerNextOffset = chunk.next_offset;
      readerTotalCharacters = chunk.total_characters;
      readerDone = chunk.done === true;
      if (!readerActive) readerControls = renderReader(item);
      if (!append) currentReaderNode?.replaceChildren();
      const textBlock = make("div", "house-library-text-chunk");
      // Library source text is explicitly untrusted. It is inserted as text,
      // never interpreted as markup or executable content.
      textBlock.textContent = chunk.text || "";
      currentReaderNode?.append(textBlock);
      if (readerControls?.status) {
        readerControls.status.textContent = "Showing through " +
          positionLabel(readerNextOffset) + " of " + positionLabel(readerTotalCharacters) + ".";
      }
      if (readerControls?.next) {
        readerControls.next.hidden = readerDone;
        readerControls.next.disabled = false;
      }
      if (readerControls?.save) readerControls.save.disabled = false;
      if (readerControls?.bookmark) readerControls.bookmark.disabled = false;
    } catch (error) {
      if (!active || current !== itemGeneration) return;
      if (readerControls?.status) {
        readerControls.status.textContent = error.message || "This section could not be loaded.";
        readerControls.status.dataset.state = "error";
      } else {
        mainContent.replaceChildren(emptyState("This section could not be loaded",
          error.message || "House could not safely read the selected book.",
          "Retry", () => void loadChunk(offset, append)));
      }
    } finally {
      if (current === itemGeneration) {
        busy = false;
        if (readerControls?.next && !readerDone) readerControls.next.disabled = false;
      }
    }
  }

  async function saveProgress() {
    if (!selectedItem || !currentChunk || busy) return;
    const currentGeneration = generation;
    const currentItemId = selectedItem.id;
    const residentId = activeResidentId;
    busy = true;
    const position = Math.min(readerNextOffset, readerTotalCharacters);
    try {
      const saved = await api("/residents/" + encodeURIComponent(residentId) +
        "/reading-room/progress", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ item_id: currentItemId, position }),
        });
      if (!active || generation !== currentGeneration || selectedItem?.id !== currentItemId) return;
      selectedItemProgress = saved;
      progressRecords = [saved, ...progressRecords.filter(record => record.item_id !== saved.item_id)];
      if (readerControls?.status) readerControls.status.textContent = "Your place is saved at " + positionLabel(position) + ".";
      renderCatalog();
    } catch (error) {
      if (readerControls?.status) {
        readerControls.status.textContent = error.message || "Your reading position could not be saved.";
        readerControls.status.dataset.state = "error";
      }
    } finally {
      if (active && generation === currentGeneration) busy = false;
    }
  }

  async function addBookmark() {
    if (!selectedItem || !currentChunk || busy) return;
    const currentGeneration = generation;
    const currentItemId = selectedItem.id;
    const residentId = activeResidentId;
    busy = true;
    const position = Math.min(readerNextOffset, readerTotalCharacters);
    const label = "Position " + position.toLocaleString();
    try {
      const bookmark = await api("/residents/" + encodeURIComponent(residentId) +
        "/reading-room/items/" + encodeURIComponent(currentItemId) + "/bookmarks", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ position, label }),
        });
      if (!active || generation !== currentGeneration || selectedItem?.id !== currentItemId) return;
      if (bookmark && !selectedBookmarks.some(item => item.id === bookmark.id)) {
        selectedBookmarks = [bookmark, ...selectedBookmarks];
      }
      if (readerControls?.status) readerControls.status.textContent = "Bookmark saved at " + positionLabel(position) + ".";
      if (readerActive) {
        const page = mainContent.querySelector(".house-library-reader");
        const section = renderBookmarkSection(true);
        const existing = page?.querySelector(".house-library-bookmarks");
        if (existing) existing.replaceWith(section);
        else page?.append(section);
      }
    } catch (error) {
      if (readerControls?.status) {
        readerControls.status.textContent = error.message || "The bookmark could not be saved.";
        readerControls.status.dataset.state = "error";
      }
    } finally {
      if (active && generation === currentGeneration) busy = false;
    }
  }

  async function deleteBookmark(bookmark) {
    if (!bookmark?.id || busy) return;
    const currentGeneration = generation;
    const currentItemId = selectedItem?.id;
    const residentId = activeResidentId;
    busy = true;
    try {
      await api("/residents/" + encodeURIComponent(residentId) +
        "/reading-room/bookmarks/" + encodeURIComponent(bookmark.id), { method: "DELETE" });
      if (!active || generation !== currentGeneration || selectedItem?.id !== currentItemId) return;
      selectedBookmarks = selectedBookmarks.filter(item => item.id !== bookmark.id);
      const page = mainContent.querySelector(readerActive ? ".house-library-reader" : ".house-library-book-details");
      const existing = page?.querySelector(".house-library-bookmarks");
      const section = renderBookmarkSection(readerActive);
      if (existing) existing.replaceWith(section);
      else page?.append(section);
    } catch (error) {
      setContextStatus(error.message || "The bookmark could not be removed.", "error");
    } finally {
      if (active && generation === currentGeneration) busy = false;
    }
  }

  async function loadResidentLibrary() {
    if (!active || (accessRole !== "user" && !participantReaderMode) || !activeResidentId) return;
    const current = ++generation;
    const residentId = activeResidentId;
    busy = true;
    let loadedLibrary = false;
    if (residentSelect) residentSelect.disabled = true;
    if (searchButton) searchButton.disabled = true;
    if (searchInput) searchInput.disabled = true;
    if (clearSearchButton) clearSearchButton.disabled = true;
    if (shelfSelect) shelfSelect.disabled = true;
    if (shelfLoadMoreButton) shelfLoadMoreButton.disabled = true;
    clearReaderState();
    try {
      const [data, progress] = await Promise.all([
        api("/residents/" + encodeURIComponent(residentId) +
          "/reading-room?limit=100&offset=0&shelf_limit=100&shelf_offset=0"),
        api("/residents/" + encodeURIComponent(residentId) + "/reading-room/progress?limit=100&offset=0"),
      ]);
      if (!active || current !== generation || residentId !== activeResidentId) return;
      overview = data;
      shelves = Array.isArray(data?.shelves) ? data.shelves : [];
      shelfOffset = Number(data?.shelf_offset || 0) + shelves.length;
      shelfHasMore = Boolean(data?.shelf_has_more);
      catalogItems = Array.isArray(data?.items) ? data.items : [];
      progressRecords = Array.isArray(progress) ? progress : [];
      catalogOffset = catalogItems.length;
      catalogHasMore = Boolean(data?.has_more);
      searchQuery = "";
      selectedShelf = "";
      if (searchInput) searchInput.value = "";
      renderShelves();
      renderCatalog();
      setContextStatus(catalogItems.length + (catalogItems.length === 1 ? " book" : " books") +
        (catalogHasMore ? " · more available" : ""));
      renderCatalogLanding();
      loadedLibrary = true;
    } catch (error) {
      if (!active || current !== generation || residentId !== activeResidentId) return;
      renderAccessHelp(error);
    } finally {
      if (active && current === generation) {
        busy = false;
        if (residentSelect) residentSelect.disabled = residents.length < 2;
        if (searchButton) searchButton.disabled = false;
        if (searchInput) searchInput.disabled = false;
        if (clearSearchButton) clearSearchButton.disabled = false;
        if (shelfSelect) shelfSelect.disabled = false;
        if (shelfLoadMoreButton) shelfLoadMoreButton.disabled = false;
        if (loadMoreButton) loadMoreButton.disabled = false;
      }
      if (loadedLibrary && active && current === generation && requestedBook) {
        const target = requestedBook;
        requestedBook = null;
        const catalogMatch = catalogItems.find(item => item.id === target.id);
        void openItem(catalogMatch || target);
      }
    }
  }

  function openBook(item) {
    if (!item || typeof item.id !== "string" || !item.id) return false;
    requestedBook = item;
    if (active && !busy && activeResidentId) {
      const target = requestedBook;
      requestedBook = null;
      const catalogMatch = catalogItems.find(entry => entry.id === target.id);
      void openItem(catalogMatch || target);
    }
    return true;
  }

  async function loadResidents() {
    const current = ++generation;
    busy = true;
    readerActive = false;
    setContextStatus(participantReaderMode
      ? "Loading Library access grants…"
      : "Loading residents shared with this House account…");
    mainContent.replaceChildren(emptyState(
      "Loading House Library access…",
      participantReaderMode
        ? "House is listing resident Reading Room grants available to your linked human participant. Reading progress and bookmarks will be saved to your participant identity."
        : "House is listing only residents explicitly shared with your human House account. Reading progress and bookmarks will be saved to your user identity."));
    try {
      const data = participantReaderMode
        ? await api("/participant/reading-room/residents")
        : await api("/residents");
      if (!active || current !== generation) return;
      residents = normalizeLibraryReaderResidents(data);
      residents = residents.filter(resident => resident?.id);
      buildControls();
      renderResidents();
      if (!residents.length) {
        activeResidentId = "";
        setContextStatus(participantReaderMode
          ? "No Library access grants are available."
          : "No resident access has been granted.");
        mainContent.replaceChildren(emptyState(
          participantReaderMode ? "No shared House Library access is available yet" : "No Reading Room access is available yet",
          participantReaderMode
            ? "No resident currently has the owner-granted house_library_reader capability. Your reading progress and bookmarks are personal to your human participant and never use a resident identity."
            : "This House user account has not been granted access to any residents. Ask the owner to share a resident with your House account; Library access also requires the resident's owner-granted Reading Room capability. Your reading progress and bookmarks remain personal to your account.",
        ));
        return;
      }
      busy = false;
      await loadResidentLibrary();
    } catch (error) {
      if (!active || current !== generation) return;
      setContextStatus(error.message || "The resident list could not be loaded.", "error");
      mainContent.replaceChildren(emptyState("Your Reading Rooms are unavailable",
        error.message || "House could not list the residents shared with this account.",
        "Retry", () => void loadResidents()));
    } finally {
      if (active && current === generation) {
        busy = false;
        renderResidents();
      }
    }
  }

  function ownerNotice() {
    generation += 1;
    busy = false;
    readerActive = false;
    removeControls();
    hideConversationList();
    residents = [];
    activeResidentId = "";
    overview = null;
    catalogItems = [];
    progressRecords = [];
    requestedBook = null;
    clearReaderState();
    setContextStatus("Linked human participant required.");
    mainContent.replaceChildren(emptyState(
      "Link a human participant to use the Reading Room",
      "The House Admin identity remains separate from social participation. Link the owner's human participant identity to browse Libraries explicitly shared for human reading.",
      null, null, "HOUSE LIBRARY / ACCESS BOUNDARY",
    ));
  }

  function resetForExit() {
    generation += 1;
    itemGeneration += 1;
    active = false;
    busy = false;
    readerActive = false;
    requestedBook = null;
    residents = [];
    activeResidentId = "";
    overview = null;
    shelves = [];
    shelfOffset = 0;
    shelfHasMore = false;
    catalogItems = [];
    progressRecords = [];
    searchQuery = "";
    selectedShelf = "";
    catalogOffset = 0;
    catalogHasMore = false;
    clearReaderState();
    removeControls();
    setContextStatus("", "normal");
    mainContent.replaceChildren();
  }

  function setAccessRole(role, participantAvailable = getParticipantAvailable()) {
    const nextRole = role === "user" ? "user" : role === "owner" ? "owner" : null;
    const nextParticipantMode = nextRole === "owner" && participantAvailable === true;
    if (nextRole === accessRole && nextParticipantMode === participantReaderMode) return;
    accessRole = nextRole;
    participantReaderMode = nextParticipantMode;
    if (!active) return;
    if (accessRole === "owner" && participantReaderMode || accessRole === "user") {
      generation += 1;
      busy = false;
      readerActive = false;
      requestedBook = null;
      removeControls();
      residents = [];
      activeResidentId = "";
      overview = null;
      shelves = [];
      shelfOffset = 0;
      shelfHasMore = false;
      catalogItems = [];
      progressRecords = [];
      searchQuery = "";
      selectedShelf = "";
      catalogOffset = 0;
      catalogHasMore = false;
      clearReaderState();
      buildControls();
      void loadResidents();
    } else if (accessRole === "owner") ownerNotice();
    else resetForExit();
  }

  function setRoute(route, shellVisible, role = getAccessRole()) {
    const shouldBeActive = Boolean(shellVisible && route === "library");
    const nextRole = role === "user" || role === "owner" ? role : null;
    const nextParticipantMode = nextRole === "owner" && getParticipantAvailable() === true;
    if (!shouldBeActive) {
      if (active) resetForExit();
      return;
    }
    if (active && accessRole === nextRole && participantReaderMode === nextParticipantMode) return;
    if (active) resetForExit();
    active = true;
    accessRole = nextRole;
    participantReaderMode = nextParticipantMode;
    if (contextTitle) contextTitle.textContent = "Library";
    if (mainTitle) mainTitle.textContent = "Library";
    if (mainSummary) mainSummary.textContent = participantReaderMode
      ? "Browse House Library using a resident's Reading Room grant. Your progress and bookmarks belong to your human participant account."
      : "Browse House Library materials shared with your human account. Your progress and bookmarks belong to you, not a resident.";
    if (accessRole === "owner" && participantReaderMode) {
      buildControls();
      void loadResidents();
    } else if (accessRole === "owner") {
      buildControls();
      ownerNotice();
    } else if (accessRole === "user") {
      buildControls();
      void loadResidents();
    } else {
      setContextStatus("Sign in as a human House user.");
      mainContent.replaceChildren(emptyState(
        "Sign in to enter a Reading Room",
        "The Library reader uses a human House account and an explicit resident access grant. It does not use the owner session.",
      ));
    }
  }

  async function refresh() {
    if (!active) return;
    if (accessRole === "user" || participantReaderMode) await loadResidents();
    else if (accessRole === "owner") ownerNotice();
  }

  return Object.freeze({ setRoute, setAccessRole, refresh, openBook });
}
