const byId = (root, id) => root?.querySelector("#" + id) || null;

function node(tag, className = "", text = "") {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== "") element.textContent = String(text);
    return element;
}

function safeList(value) {
    if (Array.isArray(value)) return value;
    if (Array.isArray(value?.data)) return value.data;
    return [];
}

function dateLabel(value) {
    if (!value) return "";
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return String(value);
    return new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(date);
}

function statusLabel(value) {
    return String(value || "unspecified").replace(/[_-]+/g, " ");
}

function isOpenTask(task) {
    return !["completed", "cancelled", "canceled", "archived"].includes(String(task.status || "").toLowerCase());
}

function isActiveGoal(goal) {
    return !["completed", "cancelled", "canceled", "archived"].includes(String(goal.status || "").toLowerCase());
}

export function mountHouseWorkWorkspace({ root, contextRoot, request, apiBaseUrl } = {}) {
    if (!root || !contextRoot || typeof request !== "function" || typeof apiBaseUrl !== "string") {
        return Object.freeze({ setRoute() {}, setAccessRole() {}, refresh() {} });
    }

    let visible = false;
    let accessRole = null;
    let residents = [];
    let selectedResidentId = null;
    let selectedWork = null;
    let loadRevision = 0;
    let residentRevision = 0;
    let loadingResidents = false;
    let loadingWork = false;
    let statusMessage = "";

    async function api(path) {
        const response = await request(apiBaseUrl + path, { cache: "no-store" });
        const result = await response.json().catch(() => ({}));
        if (!response.ok || result.success !== true) {
            throw new Error(result.error || ("House returned HTTP " + response.status));
        }
        return result.data;
    }

    function setStatus(message, state = "neutral") {
        statusMessage = message;
        const status = byId(root, "houseWorkStatus");
        if (!status) return;
        status.textContent = message;
        status.dataset.state = state;
        status.hidden = !message;
    }

    function renderContext() {
        contextRoot.replaceChildren();
        if (!residents.length) {
            contextRoot.append(node("p", "house-work-sidebar-empty",
                loadingResidents ? "Loading residents…" : accessRole === "owner"
                    ? "No residents are visible here. Open Resident Manager to show one."
                    : "No residents are currently shared with this account."));
            return;
        }
        const list = node("div", "house-work-resident-list");
        for (const resident of residents) {
            const button = node("button", "house-work-resident-button");
            button.type = "button";
            button.classList.toggle("is-active", resident.id === selectedResidentId);
            button.setAttribute("aria-current", resident.id === selectedResidentId ? "true" : "false");
            button.append(node("strong", "", resident.name || "Unnamed resident"));
            const meta = selectedWork?.residentId === resident.id
                ? selectedWork.goals.filter(isActiveGoal).length + " active goals · " +
                    selectedWork.tasks.filter(isOpenTask).length + " open tasks"
                : "View resident work";
            button.append(node("span", "", meta));
            button.addEventListener("click", () => {
                if (resident.id === selectedResidentId) return;
                selectedResidentId = resident.id;
                selectedWork = null;
                renderContext();
                void loadSelectedResident();
            });
            list.append(button);
        }
        contextRoot.append(list);
    }

    function addBadge(container, label, value) {
        const chip = node("span", "house-work-chip", label);
        if (value) chip.append(node("strong", "", value));
        container.append(chip);
    }

    function renderSection(title, description, records, kind) {
        const section = node("section", "house-work-section house-work-section-" + kind);
        const heading = node("div", "house-work-section-heading");
        heading.append(node("div", "", ""));
        const copy = heading.firstChild;
        copy.append(node("h2", "", title), node("p", "", description));
        copy.className = "house-work-section-copy";
        heading.append(node("span", "house-work-section-count", String(records.length)));
        section.append(heading);

        if (!records.length) {
            section.append(node("p", "house-work-section-empty", "Nothing here yet."));
            return section;
        }

        const list = node("div", "house-work-record-list");
        for (const record of records) {
            const card = node("article", "house-work-record");
            const titleText = record.title || "Untitled";
            card.append(node("h3", "", titleText));
            if (record.description) card.append(node("p", "house-work-record-description", record.description));
            const meta = node("div", "house-work-record-meta");
            addBadge(meta, "Status", statusLabel(record.status));
            if (Number.isFinite(Number(record.priority))) addBadge(meta, "Priority", String(record.priority));
            if (record.review_at) addBadge(meta, "Review", dateLabel(record.review_at));
            if (record.due_at) addBadge(meta, "Due", dateLabel(record.due_at));
            card.append(meta);
            if (kind === "tasks" && record.next_action) {
                const next = node("p", "house-work-next-action");
                next.append(node("strong", "", "Next action"), document.createTextNode(" " + record.next_action));
                card.append(next);
            }
            list.append(card);
        }
        section.append(list);
        return section;
    }

    function renderWork() {
        root.replaceChildren();
        const page = node("div", "house-work-page");
        const header = node("header", "house-work-page-header");
        const titleGroup = node("div", "house-work-page-title");
        titleGroup.append(
            node("p", "house-work-eyebrow", "THE HOUSE / WORK"),
            node("h2", "", selectedWork?.residentName ? selectedWork.residentName + "’s work" : "Resident work"),
            node("p", "", "A shared overview of projects, goals, tasks, and next actions."),
        );
        const refreshButton = node("button", "house-work-refresh", "Refresh");
        refreshButton.type = "button";
        refreshButton.disabled = loadingResidents || loadingWork;
        refreshButton.addEventListener("click", () => void refresh());
        header.append(titleGroup, refreshButton);
        page.append(header);

        const status = node("p", "house-work-status", statusMessage);
        status.id = "houseWorkStatus";
        status.setAttribute("role", "status");
        status.setAttribute("aria-live", "polite");
        status.hidden = !statusMessage;
        page.append(status);

        if (loadingResidents) {
            page.append(node("div", "house-work-empty", "Loading the residents available to this account…"));
            root.append(page);
            return;
        }
        if (!residents.length) {
            const empty = node("section", "house-work-empty");
            empty.append(
                node("h3", "", accessRole === "owner" ? "No residents are visible" : "No shared residents yet"),
                node("p", "", accessRole === "owner"
                    ? "Residents hidden from the owner sidebar are omitted here. Open Resident Manager to make one visible."
                    : "When a resident is shared with this account, their projects, goals, and tasks will appear here."),
            );
            page.append(empty);
            root.append(page);
            return;
        }
        if (loadingWork) {
            page.append(node("div", "house-work-empty", "Loading work records…"));
            root.append(page);
            return;
        }
        if (!selectedWork) {
            const empty = node("section", "house-work-empty");
            empty.append(
                node("h3", "", "Work overview unavailable"),
                node("p", "", statusMessage || "House could not load this resident’s work records."),
            );
            const retry = node("button", "house-work-refresh", "Try again");
            retry.type = "button";
            retry.addEventListener("click", () => void loadSelectedResident());
            empty.append(retry);
            page.append(empty);
            root.append(page);
            return;
        }

        const goals = selectedWork.goals;
        const tasks = selectedWork.tasks;
        const projects = selectedWork.projects;
        const metrics = node("div", "house-work-metrics");
        for (const [label, value] of [
            ["Active goals", goals.filter(isActiveGoal).length],
            ["Open tasks", tasks.filter(isOpenTask).length],
            ["Projects", projects.length],
        ]) {
            const metric = node("div", "house-work-metric");
            metric.append(node("span", "", label), node("strong", "", String(value)));
            metrics.append(metric);
        }
        page.append(metrics);

        const columns = node("div", "house-work-sections");
        columns.append(
            renderSection("Tasks and next actions", "What is currently on the list.", tasks, "tasks"),
            renderSection("Goals and direction", "Longer-term aims and priorities.", goals, "goals"),
            renderSection("Projects", "Work grouped into ongoing projects.", projects, "projects"),
        );
        page.append(columns);
        if (!goals.length && !tasks.length && !projects.length) {
            const empty = node("p", "house-work-empty-note",
                "Nothing in the work queue yet. Goals, tasks, and projects will appear here as this resident creates them.");
            page.append(empty);
        }
        root.append(page);
    }

    async function loadResidents() {
        const revision = ++residentRevision;
        loadRevision += 1;
        loadingResidents = true;
        loadingWork = false;
        residents = [];
        selectedWork = null;
        setStatus("");
        renderContext();
        renderWork();
        try {
            const data = await api("/residents?page=1&perPage=200");
            if (revision !== residentRevision || !visible) return;
            const firstPage = Array.isArray(data?.data) ? data.data : safeList(data);
            const totalPages = Math.max(1, Number(data?.pagination?.total_pages) || 1);
            const rows = [...firstPage];
            for (let page = 2; page <= totalPages; page += 1) {
                const nextPage = await api("/residents?page=" + page + "&perPage=200");
                if (revision !== residentRevision || !visible) return;
                const pageRows = Array.isArray(nextPage?.data) ? nextPage.data : safeList(nextPage);
                if (!pageRows.length) break;
                rows.push(...pageRows);
            }
            residents = rows.filter(resident =>
                resident &&
                typeof resident.id === "string" &&
                (accessRole !== "owner" || resident.sidebar_visible !== false));
            const current = residents.find(resident => resident.id === selectedResidentId);
            selectedResidentId = current?.id || residents[0]?.id || null;
            loadingResidents = false;
            renderContext();
            if (selectedResidentId) await loadSelectedResident();
            else renderWork();
        } catch (error) {
            if (revision !== residentRevision || !visible) return;
            loadingResidents = false;
            residents = [];
            selectedResidentId = null;
            setStatus("Could not load available residents: " + error.message, "error");
            renderContext();
            renderWork();
        }
    }

    async function loadSelectedResident() {
        if (!visible || !selectedResidentId) return;
        const residentId = selectedResidentId;
        const revision = ++loadRevision;
        loadingWork = true;
        selectedWork = null;
        setStatus("");
        renderContext();
        renderWork();
        const base = "/residents/" + encodeURIComponent(residentId);
        try {
            const [goalsData, tasksData, projectsData] = await Promise.all([
                api(base + "/goals?limit=100&offset=0"),
                api(base + "/tasks?limit=100&offset=0"),
                api(base + "/projects"),
            ]);
            if (revision !== loadRevision || !visible || selectedResidentId !== residentId) return;
            selectedWork = {
                residentId,
                residentName: residents.find(item => item.id === residentId)?.name || "Resident",
                goals: safeList(goalsData),
                tasks: safeList(tasksData),
                projects: safeList(projectsData),
            };
            loadingWork = false;
            setStatus("");
            renderContext();
            renderWork();
        } catch (error) {
            if (revision !== loadRevision || !visible || selectedResidentId !== residentId) return;
            loadingWork = false;
            selectedWork = null;
            setStatus("Could not load this resident’s work: " + error.message, "error");
            renderContext();
            renderWork();
        }
    }

    async function refresh() {
        if (!visible) return;
        if (!residents.length) return loadResidents();
        await loadSelectedResident();
    }

    function setRoute(route, shellVisible, role = accessRole) {
        const nextVisible = route === "work" && shellVisible === true;
        const roleChanged = role !== accessRole;
        accessRole = role === "owner" || role === "user" ? role : null;
        if (!nextVisible) {
            if (visible) {
                visible = false;
                residentRevision += 1;
                loadRevision += 1;
                loadingResidents = false;
                loadingWork = false;
                selectedWork = null;
                residents = [];
                selectedResidentId = null;
                contextRoot.replaceChildren();
                root.replaceChildren();
            }
            return;
        }
        const newlyVisible = !visible;
        visible = true;
        if (newlyVisible || roleChanged || !residents.length) void loadResidents();
    }

    function setAccessRole(role) {
        const nextRole = role === "owner" || role === "user" ? role : null;
        if (nextRole === accessRole) return;
        accessRole = nextRole;
        if (visible) void loadResidents();
    }

    return Object.freeze({
        setRoute,
        setAccessRole,
        refresh,
        refreshResidents: async () => {
            if (visible) await loadResidents();
        },
    });
}
