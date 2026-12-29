/**
 * Owner-facing Stewardship, Developer Access, Library, and Roles & Offices
 * pages for the built-in House administration menu. House APIs remain the
 * authorization and state authority.
 */

const byId = id => document.getElementById(id);

function node(tag, className = "", text = "") {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== "") element.textContent = String(text);
    return element;
}

function button(label, className, onClick, attributes = {}) {
    const element = node("button", className, label);
    element.type = "button";
    for (const [key, value] of Object.entries(attributes)) {
        if (value !== undefined && value !== null) element.setAttribute(key, String(value));
    }
    element.addEventListener("click", onClick);
    return element;
}

function formatDate(value) {
    if (!value) return "Not recorded";
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return String(value);
    return new Intl.DateTimeFormat(undefined, {
        dateStyle: "medium",
        timeStyle: "short",
    }).format(date);
}

function titleCase(value) {
    return String(value || "unknown")
        .replace(/[_-]+/g, " ")
        .replace(/\b\w/g, character => character.toUpperCase());
}

function badge(label, state = "neutral") {
    const item = node("span", "owner-admin-badge");
    item.dataset.state = state;
    item.textContent = label;
    return item;
}

function detailRow(label, value) {
    const row = node("div", "owner-admin-detail-row");
    row.append(node("span", "owner-admin-detail-label", label));
    row.append(node("span", "owner-admin-detail-value", value || "Not available"));
    return row;
}

function emptyState(title, description) {
    const panel = node("div", "owner-admin-empty-state");
    panel.append(node("h3", "", title), node("p", "", description));
    return panel;
}

function statusState(value) {
    const status = String(value || "").toLowerCase();
    if (["open", "owner_action_required", "degraded", "high", "critical"].includes(status)) return "attention";
    if (["acknowledged", "warning", "in_progress", "pending", "deferred"].includes(status)) return "pending";
    if (["resolved", "healthy", "completed", "success", "active", "enabled", "accepted_for_planning"].includes(status)) return "good";
    if (["withdrawn", "retired", "disabled", "declined", "failed", "unavailable", "rejected"].includes(status)) return "muted";
    return "neutral";
}

export function mountOwnerAdminPages({ apiBaseUrl, request, getAccessRole, getParticipantAvailable, onOpenReadingRoom }) {
    const stewardshipRoot = byId("ownerStewardshipModal");
    const rolesRoot = byId("rolesOfficesModal");
    const libraryRoot = byId("houseLibraryModal");
    const spacesRoot = byId("spacesMembershipModal");
    const developerRoot = byId("developerAccessModal");
    const stewardshipButton = byId("ownerStewardshipBtn");
    const rolesButton = byId("rolesOfficesBtn");
    const libraryButton = byId("houseLibraryBtn");
    const spacesMembershipButton = byId("spacesMembershipBtn");
    const developerButton = byId("developerAccessBtn");
    const badgeHost = byId("ownerStewardshipBadge");
    const stewardshipHost = stewardshipRoot?.querySelector("[data-owner-admin-content]");
    const rolesHost = rolesRoot?.querySelector("[data-owner-admin-content]");
    const libraryHost = libraryRoot?.querySelector("[data-owner-admin-content]");
    const spacesHost = spacesRoot?.querySelector("[data-owner-admin-content]");
    const developerHost = developerRoot?.querySelector("[data-owner-admin-content]");

    if (!stewardshipRoot || !rolesRoot || !libraryRoot || !spacesRoot || !developerRoot ||
        !stewardshipHost || !rolesHost || !libraryHost || !spacesHost || !developerHost) {
        return Object.freeze({ setAccessRole() {}, refresh() {} });
    }

    async function api(path, options = {}) {
        const response = await request(apiBaseUrl + path, {
            cache: "no-store",
            ...options,
            headers: {
                ...(options.headers || {}),
                ...(options.body === undefined ? {} : { "Content-Type": "application/json" }),
            },
        });
        const result = await response.json().catch(() => ({}));
        if (!response.ok || result.success !== true) {
            throw new Error(result.error || ("House returned HTTP " + response.status));
        }
        return result.data;
    }

    function isOwner() {
        return getAccessRole() === "owner";
    }

    // ---------------------------- Stewardship ----------------------------

    let stewardshipData = null;
    let summons = [];
    let summonsTotal = 0;
    let summonsLoadingMore = false;
    let activeStewardshipView = "overview";
    let improvementProposals = [];
    let improvementProposalTotal = 0;
    let improvementProposalStatus = "pending_owner_review";
    let improvementProposalLoading = false;
    let improvementProposalLoadingMore = false;
    let improvementProposalLoaded = false;
    let improvementProposalError = "";
    let improvementProposalLoadRevision = 0;
    const improvementProposalPageSize = 50;
    let requestFilter = "open";
    let stewardshipLoading = false;
    let stewardshipLoadRevision = 0;

    function updateSummonsBadge() {
        if (!badgeHost) return;
        const count = Number(stewardshipData?.summons?.counts?.open ?? summons.filter(item => item.status === "open").length);
        badgeHost.hidden = count < 1;
        badgeHost.textContent = count > 99 ? "99+" : String(count);
        badgeHost.setAttribute("aria-label", count + " open owner request" + (count === 1 ? "" : "s"));
    }

    function makeStewardshipHeader() {
        const header = node("header", "modal-header owner-admin-page-header");
        const copy = node("div");
        copy.append(
            node("p", "owner-admin-eyebrow", "Operations"),
            node("h2", "", "Stewardship"),
            node("p", "owner-admin-intro", "A clear view of what House has handled and whether it needs an owner decision.")
        );
        const actions = node("div", "owner-admin-header-actions");
        actions.append(button("Refresh", "btn btn-secondary", () => void loadStewardship()));
        actions.append(button("×", "close-btn", () => stewardshipRoot.classList.add("hidden"), {
            "aria-label": "Close Stewardship",
        }));
        header.append(copy, actions);
        return header;
    }

    function selectStewardshipView(id) {
        activeStewardshipView = id;
        if (id === "improvements") void loadImprovementProposals();
        else renderStewardship();
        stewardshipHost.querySelector('[role="tab"][aria-selected="true"]')?.focus({ preventScroll: true });
    }

    function makeStewardshipTabs() {
        const tabs = node("div", "owner-admin-tabs");
        tabs.setAttribute("role", "tablist");
        tabs.setAttribute("aria-label", "Stewardship sections");
        const entries = [
            ["overview", "Overview"],
            ["requests", "Owner Requests"],
            ["activity", "Activity"],
            ["improvements", "Improvements"],
        ];
        for (const [id, label] of entries) {
            const selected = id === activeStewardshipView;
            const tab = button(label, "owner-admin-tab", () => {
                selectStewardshipView(id);
            }, { role: "tab", "aria-selected": selected, tabindex: selected ? "0" : "-1" });
            tab.classList.toggle("is-active", selected);
            tab.addEventListener("keydown", event => {
                const currentIndex = entries.findIndex(entry => entry[0] === id);
                let nextIndex = currentIndex;
                if (event.key === "ArrowRight") nextIndex = (currentIndex + 1) % entries.length;
                else if (event.key === "ArrowLeft") nextIndex = (currentIndex + entries.length - 1) % entries.length;
                else if (event.key === "Home") nextIndex = 0;
                else if (event.key === "End") nextIndex = entries.length - 1;
                else return;
                event.preventDefault();
                selectStewardshipView(entries[nextIndex][0]);
            });
            tabs.append(tab);
        }
        return tabs;
    }

    function operationalOverview() {
        const operational = stewardshipData?.operational || {};
        const section = node("section", "owner-admin-section");
        const heading = node("div", "owner-admin-section-heading");
        heading.append(
            node("h3", "", "House operations"),
            badge(titleCase(operational.status || "unavailable"), statusState(operational.status))
        );
        section.append(heading);
        const metrics = node("div", "owner-admin-metric-grid");
        const metricValues = [
            ["Active issues", operational.active_issue_count ?? "—"],
            ["Need your attention", operational.owner_action_required_count ?? "—"],
            ["Open requests", stewardshipData?.summons?.counts?.open ?? summons.filter(item => item.status === "open").length],
            ["Acknowledged", stewardshipData?.summons?.counts?.acknowledged ?? summons.filter(item => item.status === "acknowledged").length],
        ];
        for (const [label, value] of metricValues) {
            const metric = node("div", "owner-admin-metric");
            metric.append(node("span", "owner-admin-metric-label", label), node("strong", "owner-admin-metric-value", value));
            metrics.append(metric);
        }
        section.append(metrics);
        const meta = node("p", "owner-admin-muted");
        const assessment = operational.latest_assessment_at
            ? "Latest operational assessment: " + formatDate(operational.latest_assessment_at) + ". "
            : "No operational assessment timestamp is available. ";
        const completeness = operational.history_complete === true
            ? "The issue history is complete."
            : "House cannot currently confirm that the full issue history is available.";
        meta.textContent = assessment + completeness;
        section.append(meta);
        return section;
    }

    function stewardshipRoleOverview() {
        const role = stewardshipData?.stewardship?.role;
        const section = node("section", "owner-admin-section");
        section.append(node("h3", "", "Steward appointment"));
        if (!role) {
            section.append(emptyState(
                "No Steward role is configured",
                "Create or appoint the House Steward in People & Memory → Roles & Offices."
            ));
            return section;
        }
        const card = node("div", "owner-admin-summary-card");
        const identity = node("div", "owner-admin-summary-heading");
        identity.append(
            node("strong", "", role.name || "House Steward"),
            badge(role.holder_name ? "Appointed" : "No appointment", role.holder_name ? "good" : "pending")
        );
        card.append(identity);
        card.append(node("p", "owner-admin-muted", role.holder_name
            ? "Current holder: " + role.holder_name
            : "No resident currently holds this role."));
        section.append(card);
        return section;
    }

    function recentOwnerRequests() {
        const section = node("section", "owner-admin-section");
        const heading = node("div", "owner-admin-section-heading");
        heading.append(node("h3", "", "Needs your attention"));
        heading.append(button("View all requests", "owner-admin-text-button", () => {
            activeStewardshipView = "requests";
            requestFilter = "open";
            renderStewardship();
        }));
        section.append(heading);
        const open = summons.filter(item => item.status === "open").slice(0, 3);
        if (!open.length) {
            section.append(emptyState(
                "Nothing needs you right now",
                "House has no open owner requests. Routine operational work stays with the Steward and House safeguards."
            ));
            return section;
        }
        for (const item of open) section.append(renderSummonCard(item, true));
        return section;
    }

    function renderOverview() {
        const content = node("div", "owner-admin-page-body");
        content.append(operationalOverview(), stewardshipRoleOverview(), recentOwnerRequests());
        return content;
    }

    function renderRequestCard(item) {
        const card = renderSummonCard(item, false);
        const details = node("details", "owner-admin-request-history");
        const summary = node("summary", "", "View request history");
        const history = node("div", "owner-admin-history-content");
        summary.addEventListener("click", () => {
            if (details.dataset.loaded === "true" || details.dataset.loading === "true") return;
            details.dataset.loading = "true";
            history.textContent = "Loading request history…";
            void api("/owner/summons/" + encodeURIComponent(item.id))
                .then(data => {
                    history.replaceChildren();
                    for (const event of data.events || []) {
                        const row = node("div", "owner-admin-history-row");
                        row.append(
                            badge(titleCase(event.event_type), statusState(event.event_type)),
                            node("span", "", formatDate(event.created_at)),
                            node("p", "", event.event_data?.resolution_note || event.event_data?.reason || event.event_data?.note || "")
                        );
                        history.append(row);
                    }
                    if (!history.childElementCount) history.textContent = "No lifecycle events were returned.";
                    details.dataset.loaded = "true";
                })
                .catch(error => {
                    history.textContent = "History unavailable: " + error.message;
                    details.dataset.loading = "";
                });
        });
        details.append(summary, history);
        card.append(details);
        return card;
    }

    function renderSummonCard(item, compact) {
        const card = node("article", "owner-admin-request-card");
        card.dataset.status = item.status || "unknown";
        const top = node("div", "owner-admin-request-top");
        const title = node("h4", "", item.title || item.issue_id || "House owner request");
        top.append(title, badge(titleCase(item.status), statusState(item.status)));
        card.append(top);
        const metadata = node("p", "owner-admin-request-meta",
            [item.subsystem, item.severity, item.issue_revision ? "Revision " + item.issue_revision : null]
                .filter(Boolean).map(titleCase).join(" · "));
        card.append(metadata);
        if (item.owner_reason) card.append(node("p", "owner-admin-request-summary", item.owner_reason));
        if (item.safe_state) {
            const safe = node("div", "owner-admin-safe-state");
            safe.append(node("strong", "", "What House is keeping safe"), node("p", "", item.safe_state));
            card.append(safe);
        }
        const explanation = item.decision_needed;
        if (explanation) {
            const action = node("div", "owner-admin-decision-needed");
            action.append(node("strong", "", "What House needs from you"), node("p", "", explanation));
            card.append(action);
        }
        const timestamps = node("p", "owner-admin-muted owner-admin-timestamp");
        timestamps.textContent = "Episode began " + formatDate(item.episode_started_at || item.created_at) +
            " · Updated " + formatDate(item.updated_at || item.created_at);
        card.append(timestamps);
        if (!compact && ["open", "acknowledged"].includes(item.status)) {
            const actions = node("div", "owner-admin-card-actions");
            if (item.status === "open") {
                actions.append(button("Acknowledge", "btn btn-secondary", async event => {
                    const actionButton = event.currentTarget;
                    actionButton.disabled = true;
                    try {
                        await api("/owner/summons/" + encodeURIComponent(item.id) + "/acknowledge", { method: "POST", body: "{}" });
                        await loadStewardship();
                    } catch (error) {
                        actionButton.disabled = false;
                        setStewardshipStatus("Could not acknowledge request: " + error.message, "error");
                    }
                }));
            }
            actions.append(button("Resolve", "btn btn-primary", () => showResolveForm(item, card)));
            card.append(actions);
        }
        return card;
    }

    function showResolveForm(item, card) {
        if (card.querySelector(".owner-admin-resolve-form")) return;
        const form = node("form", "owner-admin-resolve-form");
        const label = node("label", "", "Resolution note");
        const note = node("textarea", "form-input");
        note.maxLength = 1000;
        note.required = true;
        note.rows = 3;
        note.placeholder = "Record what you decided or what outside action was completed…";
        label.append(note);
        const actions = node("div", "owner-admin-card-actions");
        const submit = node("button", "btn btn-primary", "Record resolution");
        submit.type = "submit";
        const cancel = button("Cancel", "btn btn-secondary", () => form.remove());
        actions.append(submit, cancel);
        form.append(label, actions);
        form.addEventListener("submit", async event => {
            event.preventDefault();
            const resolutionNote = note.value.trim();
            if (!resolutionNote) {
                note.focus();
                return;
            }
            submit.disabled = true;
            try {
                await api("/owner/summons/" + encodeURIComponent(item.id) + "/resolve", {
                    method: "POST",
                    body: JSON.stringify({ resolution_note: resolutionNote }),
                });
                await loadStewardship();
            } catch (error) {
                submit.disabled = false;
                setStewardshipStatus("Could not record resolution: " + error.message, "error");
            }
        });
        card.append(form);
        note.focus();
    }

    function appendOlderRequestsControl(content) {
        if (summons.length >= summonsTotal && !summonsLoadingMore) return;
        const footer = node("div", "owner-admin-header-actions");
        footer.append(node("p", "owner-admin-muted",
            "Showing " + summons.length + " of " + summonsTotal + " owner requests."));
        const loadMore = button(
            summonsLoadingMore ? "Loading…" : "Load older requests",
            "btn btn-secondary",
            () => void loadMoreSummons(),
        );
        loadMore.disabled = summonsLoadingMore;
        footer.append(loadMore);
        content.append(footer);
    }

    async function loadMoreSummons() {
        if (!isOwner() || summonsLoadingMore || summons.length >= summonsTotal) return;
        const offset = summons.length;
        const revision = stewardshipLoadRevision;
        let statusMessage = "";
        let statusState = "info";
        summonsLoadingMore = true;
        renderStewardship();
        setStewardshipStatus("Loading older owner requests…");
        try {
            const result = await api("/owner/summons?status=all&limit=100&offset=" + offset);
            if (revision !== stewardshipLoadRevision || !isOwner()) return;
            const page = Array.isArray(result?.summons) ? result.summons : [];
            const known = new Set(summons.map(item => item.id));
            for (const item of page) {
                if (!item?.id || known.has(item.id)) continue;
                summons.push(item);
                known.add(item.id);
            }
            summonsTotal = Math.max(summons.length, Number(result?.total) || 0);
            if (!page.length) summonsTotal = summons.length;
            updateSummonsBadge();
            statusMessage = "Loaded " + page.length + " older owner request" + (page.length === 1 ? "" : "s") + ".";
        } catch (error) {
            if (revision !== stewardshipLoadRevision || !isOwner()) return;
            statusMessage = "Could not load older owner requests: " + error.message;
            statusState = "error";
        } finally {
            if (revision === stewardshipLoadRevision) {
                summonsLoadingMore = false;
                renderStewardship();
                if (statusMessage) setStewardshipStatus(statusMessage, statusState);
            }
        }
    }

    function renderRequests() {
        const content = node("div", "owner-admin-page-body");
        const toolbar = node("div", "owner-admin-filter-toolbar");
        toolbar.append(node("label", "", "Show"));
        const select = node("select", "form-input");
        select.setAttribute("aria-label", "Filter owner requests");
        for (const [value, label] of [
            ["open", "Open"],
            ["acknowledged", "Acknowledged"],
            ["resolved", "Resolved"],
            ["withdrawn", "Withdrawn"],
            ["all", "All requests"],
        ]) {
            const option = node("option", "", label);
            option.value = value;
            select.append(option);
        }
        select.value = requestFilter;
        select.addEventListener("change", () => {
            requestFilter = select.value;
            renderStewardship();
        });
        toolbar.append(select);
        content.append(toolbar);
        const filtered = summons.filter(item => requestFilter === "all" || item.status === requestFilter);
        if (!filtered.length) {
            const messages = {
                open: "There are no open owner requests.",
                acknowledged: "There are no acknowledged requests waiting for follow-up.",
                resolved: "No resolved requests are in the available history.",
                withdrawn: "No withdrawn requests are in the available history.",
                all: "No owner requests have been recorded.",
            };
            content.append(emptyState("No requests in this view", messages[requestFilter]));
            appendOlderRequestsControl(content);
            return content;
        }
        for (const item of filtered) content.append(renderRequestCard(item));
        appendOlderRequestsControl(content);
        return content;
    }

    function renderActivity() {
        const content = node("div", "owner-admin-page-body");
        const items = [];
        for (const decision of stewardshipData?.stewardship?.decisions || []) {
            items.push({
                kind: "decision",
                at: decision.created_at,
                title: titleCase(decision.decision),
                summary: decision.verification_summary || decision.rationale || decision.planned_action || "Steward decision recorded.",
                status: decision.verification_status,
                issue: decision.issue_id,
            });
        }
        for (const item of stewardshipData?.stewardship?.follow_through || []) {
            items.push({
                kind: "follow-through",
                at: item.created_at,
                title: "Bounded follow-through",
                summary: titleCase(item.runbook_id) + " · " + titleCase(item.execution?.status || "recorded"),
                status: item.execution?.status,
                issue: item.issue_id,
            });
        }
        for (const item of stewardshipData?.operational?.recently_resolved || []) {
            items.push({
                kind: "issue",
                at: item.resolved_at || item.last_seen_at,
                title: item.title || "Operational issue resolved",
                summary: item.summary || "House recorded this issue as resolved.",
                status: "resolved",
                issue: item.issue_id,
            });
        }
        items.sort((a, b) => new Date(b.at || 0).getTime() - new Date(a.at || 0).getTime());
        if (!items.length) {
            content.append(emptyState(
                "No Steward activity yet",
                "Decisions, verified follow-through, and recently resolved operational issues will appear here."
            ));
            return content;
        }
        const list = node("div", "owner-admin-activity-list");
        // The digest already bounds each source to its latest 20 records.
        // Render the complete merged set instead of silently dropping up to
        // 20 valid decisions/follow-through/resolutions at the UI boundary.
        for (const item of items) {
            const row = node("article", "owner-admin-activity-row");
            const header = node("div", "owner-admin-section-heading");
            header.append(node("strong", "", item.title), badge(titleCase(item.status || item.kind), statusState(item.status)));
            row.append(header);
            row.append(node("p", "", item.summary));
            row.append(node("p", "owner-admin-muted", (item.issue ? item.issue + " · " : "") + formatDate(item.at)));
            list.append(row);
        }
        content.append(list);
        return content;
    }

    function proposalField(container, heading, value) {
        if (typeof value !== "string" || !value.trim()) return;
        const field = node("section", "owner-admin-proposal-field");
        field.append(node("h5", "", heading), node("p", "", value));
        container.append(field);
    }

    function renderProposalHistory(proposal) {
        const details = node("details", "owner-admin-proposal-history");
        const events = Array.isArray(proposal.events) ? proposal.events : [];
        details.append(node("summary", "", "Proposal history (" + events.length + ")"));
        if (!events.length) {
            details.append(node("p", "owner-admin-muted", "No proposal events were returned."));
            return details;
        }
        const list = node("div", "owner-admin-proposal-events");
        for (const event of events) {
            const row = node("article", "owner-admin-proposal-event");
            const actor = event.actor_kind === "owner" ? "Owner"
                : event.actor_kind === "resident" ? "Steward"
                    : titleCase(event.actor_kind || "House");
            const heading = node("div", "owner-admin-section-heading");
            heading.append(
                node("strong", "", titleCase(event.event_type)),
                badge(actor, event.actor_kind === "owner" ? "good" : "neutral")
            );
            row.append(heading, node("p", "owner-admin-muted", formatDate(event.created_at)));
            if (event.details?.note) row.append(node("p", "", event.details.note));
            list.append(row);
        }
        details.append(list);
        return details;
    }

    function renderProposalRetrospectives(proposal) {
        const retrospectives = Array.isArray(proposal.retrospectives) ? proposal.retrospectives : [];
        const details = node("details", "owner-admin-proposal-retrospectives");
        details.append(node("summary", "", "Grounded in " + retrospectives.length + " retrospective" +
            (retrospectives.length === 1 ? "" : "s")));
        if (!retrospectives.length) {
            details.append(node("p", "owner-admin-muted", "The linked retrospective records are unavailable."));
            return details;
        }
        const list = node("div", "owner-admin-proposal-retrospective-list");
        for (const retrospective of retrospectives) {
            const item = node("article", "owner-admin-proposal-retrospective");
            const heading = node("div", "owner-admin-section-heading");
            heading.append(
                node("strong", "", retrospective.issue_id || "Steward retrospective"),
                badge(titleCase(retrospective.outcome || "unknown"), statusState(retrospective.outcome))
            );
            item.append(heading);
            if (retrospective.summary) item.append(node("p", "", retrospective.summary));
            proposalField(item, "Lesson", retrospective.lesson);
            proposalField(item, "Follow-up", retrospective.follow_up);
            item.append(node("p", "owner-admin-muted",
                "Recorded " + formatDate(retrospective.created_at) +
                (retrospective.id ? " · " + retrospective.id : "")));
            list.append(item);
        }
        details.append(list);
        return details;
    }

    function renderProposalReviewForm(proposal) {
        const details = node("details", "owner-admin-proposal-review");
        details.append(node("summary", "", "Record an owner decision"));
        const form = node("form", "owner-admin-proposal-review-form");
        const decisionLabel = node("label", "", "Decision");
        const decision = node("select", "form-input");
        decision.required = true;
        decision.setAttribute("aria-label", "Steward proposal decision");
        const placeholder = node("option", "", "Choose a decision…");
        placeholder.value = "";
        placeholder.disabled = true;
        placeholder.selected = true;
        decision.append(placeholder);
        for (const [value, label] of [
            ["accept_for_planning", "Accept for planning"],
            ["defer", "Defer"],
            ["reject", "Reject"],
        ]) {
            const option = node("option", "", label);
            option.value = value;
            decision.append(option);
        }
        decisionLabel.append(decision);

        const noteLabel = node("label", "", "Owner note (optional)");
        const note = node("textarea", "form-input");
        note.rows = 3;
        note.maxLength = 1200;
        note.placeholder = "Add context for the decision or what should be revisited later…";
        noteLabel.append(note);

        const actions = node("div", "owner-admin-card-actions");
        const submit = node("button", "btn btn-primary", "Record decision");
        submit.type = "submit";
        const cancel = button("Cancel", "btn btn-secondary", () => {
            details.open = false;
            form.reset();
        });
        actions.append(submit, cancel);
        form.append(decisionLabel, noteLabel, actions);
        form.addEventListener("submit", async event => {
            event.preventDefault();
            if (!decision.value) {
                decision.focus();
                return;
            }
            submit.disabled = true;
            decision.disabled = true;
            note.disabled = true;
            try {
                const resultLabel = decision.options[decision.selectedIndex]?.textContent || "Decision";
                await api("/owner/stewardship/improvements/" + encodeURIComponent(proposal.id) + "/review", {
                    method: "POST",
                    body: JSON.stringify({ decision: decision.value, note: note.value.trim() }),
                });
                await loadImprovementProposals();
                setStewardshipStatus(resultLabel + " recorded. This proposal's review is now part of its permanent history.");
            } catch (error) {
                submit.disabled = false;
                decision.disabled = false;
                note.disabled = false;
                setStewardshipStatus("Could not record the owner decision: " + error.message, "error");
            }
        });
        details.append(form);
        return details;
    }

    function renderImprovementProposal(proposal) {
        const card = node("article", "owner-admin-proposal-card");
        card.dataset.status = proposal.status || "unknown";
        const heading = node("div", "owner-admin-section-heading owner-admin-proposal-heading");
        const title = node("h3", "", proposal.title || "Untitled Steward proposal");
        heading.append(title, badge(titleCase(proposal.status), statusState(proposal.status)));
        card.append(heading);

        const meta = [
            proposal.role_name || "House Steward",
            titleCase(proposal.category || "uncategorized"),
            "Submitted " + formatDate(proposal.created_at),
        ];
        card.append(node("p", "owner-admin-request-meta", meta.join(" · ")));

        const content = node("details", "owner-admin-proposal-details");
        content.append(node("summary", "", "Read proposal and supporting plan"));
        proposalField(content, "Problem", proposal.problem_statement);
        proposalField(content, "Proposed change", proposal.proposed_change);
        proposalField(content, "Expected benefit", proposal.expected_benefit);
        proposalField(content, "Risks and boundaries", proposal.risk_assessment);
        proposalField(content, "Validation plan", proposal.validation_plan);
        proposalField(content, "Rollback plan", proposal.rollback_plan);
        content.append(renderProposalRetrospectives(proposal));
        card.append(content);

        if (proposal.status === "pending_owner_review") {
            const boundary = node("div", "owner-admin-safe-state");
            boundary.append(
                node("strong", "", "Owner review only"),
                node("p", "", "Accepting a proposal means accepting it for planning only. It does not authorize code changes, policy changes, capability grants, commands, repairs, or implementation.")
            );
            card.append(boundary, renderProposalReviewForm(proposal));
        } else {
            const reviewed = node("p", "owner-admin-muted");
            reviewed.textContent = "Reviewed " + formatDate(proposal.reviewed_at) +
                (proposal.reviewed_by_owner_id ? " · Owner decision recorded" : "");
            card.append(reviewed);
            if (proposal.review_note) proposalField(card, "Owner note", proposal.review_note);
        }
        card.append(renderProposalHistory(proposal));
        return card;
    }

    function renderImprovementProposals() {
        const content = node("div", "owner-admin-page-body");
        const toolbar = node("div", "owner-admin-filter-toolbar");
        toolbar.append(node("label", "", "Show"));
        const select = node("select", "form-input");
        select.setAttribute("aria-label", "Filter Steward proposals");
        for (const [value, label] of [
            ["pending_owner_review", "Awaiting review"],
            ["accepted_for_planning", "Accepted for planning"],
            ["deferred", "Deferred"],
            ["rejected", "Rejected"],
            ["all", "All proposals"],
        ]) {
            const option = node("option", "", label);
            option.value = value;
            select.append(option);
        }
        select.value = improvementProposalStatus;
        select.disabled = improvementProposalLoading && !improvementProposalLoaded;
        select.addEventListener("change", () => {
            improvementProposalStatus = select.value;
            void loadImprovementProposals();
            stewardshipHost.querySelector('[aria-label="Filter Steward proposals"]')?.focus({ preventScroll: true });
        });
        toolbar.append(select);
        content.append(toolbar);

        if (improvementProposalError) {
            const error = emptyState("Proposal queue unavailable", improvementProposalError);
            error.append(button("Retry", "btn btn-secondary", () => void loadImprovementProposals()));
            content.append(error);
            return content;
        }
        if (!improvementProposals.length) {
            if (improvementProposalLoading) {
                content.append(emptyState("Loading Steward proposals", "House is retrieving the owner-review queue."));
            } else if (!improvementProposalLoaded) {
                content.append(emptyState("Proposal queue not loaded", "Open this tab to load proposals submitted by the House Steward."));
            } else {
                const descriptions = {
                    pending_owner_review: "There are no Steward proposals waiting for an owner decision.",
                    accepted_for_planning: "No proposals have been accepted for planning.",
                    deferred: "No proposals have been deferred.",
                    rejected: "No proposals have been rejected.",
                    all: "No Steward improvement proposals have been recorded.",
                };
                content.append(emptyState("No proposals in this view", descriptions[improvementProposalStatus] || descriptions.all));
            }
        } else {
            const list = node("div", "owner-admin-proposal-list");
            for (const proposal of improvementProposals) list.append(renderImprovementProposal(proposal));
            content.append(list);
        }

        if (improvementProposalTotal > 0) {
            const footer = node("div", "owner-admin-header-actions");
            footer.append(node("p", "owner-admin-muted",
                "Showing " + improvementProposals.length + " of " + improvementProposalTotal + " proposals."));
            if (improvementProposals.length < improvementProposalTotal) {
                const more = button(improvementProposalLoadingMore ? "Loading…" : "Load more",
                    "btn btn-secondary", () => {
                        if (improvementProposalLoading) return;
                        more.disabled = true;
                        more.textContent = "Loading…";
                        void loadImprovementProposals({ append: true });
                    });
                more.disabled = improvementProposalLoading;
                footer.append(more);
            }
            content.append(footer);
        }
        return content;
    }

    async function loadImprovementProposals({ append = false } = {}) {
        if (!isOwner() || (append && (improvementProposalLoading ||
            improvementProposals.length >= improvementProposalTotal))) return;
        const revision = append ? improvementProposalLoadRevision : ++improvementProposalLoadRevision;
        const offset = append ? improvementProposals.length : 0;
        if (!append) {
            improvementProposals = [];
            improvementProposalTotal = 0;
            improvementProposalLoaded = false;
            improvementProposalError = "";
        }
        improvementProposalLoading = true;
        improvementProposalLoadingMore = append;
        if (activeStewardshipView === "improvements") {
            if (!append) renderStewardship();
            setStewardshipStatus(append ? "Loading more Steward proposals…" : "Loading Steward proposals…");
        }
        let statusMessage = "";
        let statusKind = "info";
        try {
            const result = await api("/owner/stewardship/improvements?status=" +
                encodeURIComponent(improvementProposalStatus) +
                "&limit=" + improvementProposalPageSize + "&offset=" + offset);
            if (revision !== improvementProposalLoadRevision || !isOwner()) return;
            const page = Array.isArray(result?.proposals) ? result.proposals : [];
            if (append) {
                const known = new Set(improvementProposals.map(item => item.id));
                for (const proposal of page) {
                    if (!proposal?.id || known.has(proposal.id)) continue;
                    improvementProposals.push(proposal);
                    known.add(proposal.id);
                }
            } else {
                improvementProposals = page;
            }
            improvementProposalTotal = Math.max(improvementProposals.length, Number(result?.total) || 0);
            improvementProposalLoaded = true;
            statusMessage = "Loaded " + improvementProposals.length + " of " + improvementProposalTotal + " Steward proposals.";
        } catch (error) {
            if (revision !== improvementProposalLoadRevision || !isOwner()) return;
            improvementProposalError = error.message;
            statusMessage = "Could not load Steward proposals: " + error.message;
            statusKind = "error";
        } finally {
            if (revision === improvementProposalLoadRevision) {
                improvementProposalLoading = false;
                improvementProposalLoadingMore = false;
                if (activeStewardshipView === "improvements") renderStewardship();
                if (statusMessage) setStewardshipStatus(statusMessage, statusKind);
            }
        }
    }

    let stewardshipStatus = null;

    function setStewardshipStatus(message, state = "info") {
        if (!stewardshipStatus) return;
        stewardshipStatus.textContent = message;
        stewardshipStatus.dataset.state = state;
    }

    function renderStewardship() {
        stewardshipHost.replaceChildren();
        const page = node("div", "owner-admin-page");
        page.append(makeStewardshipHeader(), makeStewardshipTabs());
        stewardshipStatus = node("p", "owner-admin-page-status");
        stewardshipStatus.setAttribute("role", "status");
        stewardshipStatus.setAttribute("aria-live", "polite");
        page.append(stewardshipStatus);
        if (!stewardshipData) {
            page.append(emptyState("Stewardship is loading", "House is retrieving its current operational digest and owner requests."));
        } else {
            if (activeStewardshipView === "overview") page.append(renderOverview());
            if (activeStewardshipView === "requests") page.append(renderRequests());
            if (activeStewardshipView === "activity") page.append(renderActivity());
            if (activeStewardshipView === "improvements") page.append(renderImprovementProposals());
        }
        stewardshipHost.append(page);
    }

    async function loadStewardship() {
        if (!isOwner() || stewardshipLoading) return;
        const revision = ++stewardshipLoadRevision;
        summonsLoadingMore = false;
        stewardshipLoading = true;
        if (stewardshipStatus) setStewardshipStatus("Refreshing the stewardship digest…");
        try {
            const results = await Promise.all([
                api("/owner/stewardship/digest"),
                api("/owner/summons?status=all&limit=100"),
            ]);
            if (revision !== stewardshipLoadRevision || !isOwner()) return;
            stewardshipData = results[0];
            summons = Array.isArray(results[1]?.summons) ? results[1].summons : [];
            summonsTotal = Math.max(summons.length, Number(results[1]?.total) || 0);
            summonsLoadingMore = false;
            updateSummonsBadge();
            renderStewardship();
            setStewardshipStatus("Updated " + formatDate(stewardshipData.generated_at) + ".");
        } catch (error) {
            if (revision !== stewardshipLoadRevision) return;
            renderStewardship();
            setStewardshipStatus("Stewardship is unavailable: " + error.message, "error");
        } finally {
            stewardshipLoading = false;
        }
    }

    function openStewardship() {
        if (!isOwner()) return;
        stewardshipRoot.classList.remove("hidden");
        activeStewardshipView = "overview";
        renderStewardship();
        void loadStewardship();
    }

    // --------------------------- Developer Access ---------------------------

    let developerStatusData = null;
    let developerStatusLoading = false;
    let developerStatusRevision = 0;
    let developerStatusMessage = "";

    function makeDeveloperAccessHeader() {
        const header = node("header", "modal-header owner-admin-page-header");
        const intro = node("div");
        intro.append(
            node("p", "owner-admin-eyebrow", "Operations"),
            node("h2", "", "Developer Access"),
            node("p", "owner-admin-intro", "Owner-controlled configuration for residents explicitly authorized to maintain allowlisted House source repositories.")
        );
        const actions = node("div", "owner-admin-header-actions");
        actions.append(button("Refresh", "btn btn-secondary", () => void loadDeveloperStatus()));
        actions.append(button("×", "close-btn", () => developerRoot.classList.add("hidden"), {
            "aria-label": "Close Developer Access",
        }));
        header.append(intro, actions);
        return header;
    }

    function renderDeveloperAccess() {
        developerHost.replaceChildren();
        const page = node("div", "owner-admin-page");
        page.append(makeDeveloperAccessHeader());
        const status = node("p", "owner-admin-page-status");
        status.setAttribute("role", "status");
        status.setAttribute("aria-live", "polite");
        status.textContent = developerStatusMessage || (developerStatusLoading
            ? "Checking local developer configuration…"
            : "Open this page to inspect the local configuration.");
        page.append(status);

        if (developerStatusLoading && !developerStatusData) {
            page.append(emptyState("Checking configuration", "House is reading local configuration state. It will not contact GitHub or reveal credentials."));
        } else if (!developerStatusData) {
            page.append(emptyState("Developer configuration unavailable", "Refresh to retry the owner-only configuration status request."));
        } else {
            const data = developerStatusData;
            const credentialPresent = data.credential_present === true;
            const repositoryCount = Math.max(0, Number(data.repository_count) || 0);
            const configured = data.configured === true;
            const summary = node("section", "owner-admin-section");
            const heading = node("div", "owner-admin-section-heading");
            heading.append(node("h3", "", "Configuration status"));
            heading.append(badge(configured ? "Configuration present" : "Setup required",
                configured ? "good" : "attention"));
            summary.append(heading);
            const metrics = node("div", "owner-admin-metric-grid");
            for (const [label, value] of [
                ["GitHub credential", credentialPresent ? "Present" : "Not configured"],
                ["Allowlisted repositories", String(repositoryCount)],
                ["Required resident grant", data.capability || "house_developer"],
            ]) {
                const metric = node("div", "owner-admin-metric");
                metric.append(node("span", "owner-admin-metric-label", label));
                metric.append(node("strong", "owner-admin-metric-value", value));
                metrics.append(metric);
            }
            summary.append(metrics);
            summary.append(node("p", "owner-admin-muted",
                data.verification === "local_configuration_only"
                    ? "This is a local configuration check only. House has not contacted GitHub, validated the token, or confirmed its repository permissions."
                    : "The verification level is not recognized; treat GitHub access as unverified."));
            page.append(summary);

            const steps = node("section", "owner-admin-section");
            steps.append(node("h3", "", "Enable resident source maintenance"));
            const list = node("ol", "owner-admin-steps");
            for (const instruction of [
                "Create a fine-grained GitHub personal access token restricted to only the repositories House should maintain.",
                "Grant Metadata read-only, Contents read/write, Pull requests read/write, and Checks read-only. Do not grant Actions, Workflows, administration, secrets, or organization permissions.",
                "Add HOUSE_DEVELOPER_GITHUB_TOKEN and HOUSE_DEVELOPER_REPOSITORIES to the private House server.env file. The repository allowlist is JSON; never put the token in a tracked file, workspace, resident memory, or prompt.",
                "Restart House after changing either setting, then refresh this page. Only configuration presence and the number of allowlisted repositories are shown here; repository names and credentials remain private.",
                "In People & Memory → Resident Manager, explicitly grant house_developer to the resident who will do the work. A role or tool-category listing alone does not grant access."
            ]) list.append(node("li", "", instruction));
            steps.append(list);
            const note = node("div", "owner-admin-safe-state");
            note.append(node("strong", "", "Important boundary"));
            note.append(node("p", "", "A resident still needs the explicit house_developer grant at execution time. Actual GitHub access is first exercised when that resident lists and inspects an allowlisted repository. Residents can open pull requests, but cannot merge them, alter GitHub Actions/workflows, or access a shell."));
            steps.append(note);
            const documentation = node("p", "owner-admin-muted");
            const link = node("a", "", "Resident developer workflow and exact setup contract");
            link.href = "https://github.com/Phr3d13/the_house/blob/main/docs/RESIDENT_DEVELOPER_WORKFLOW.md";
            link.target = "_blank";
            link.rel = "noopener noreferrer";
            documentation.append(link);
            steps.append(documentation);
            page.append(steps);
        }
        developerHost.append(page);
    }

    async function loadDeveloperStatus() {
        if (!isOwner() || developerStatusLoading) return;
        const revision = ++developerStatusRevision;
        developerStatusLoading = true;
        developerStatusMessage = "Checking local developer configuration…";
        renderDeveloperAccess();
        try {
            const result = await api("/developer/status");
            if (revision !== developerStatusRevision || !isOwner()) return;
            developerStatusData = result;
            developerStatusMessage = "Configuration status refreshed. GitHub access itself remains unverified.";
            renderDeveloperAccess();
        } catch (error) {
            if (revision !== developerStatusRevision || !isOwner()) return;
            developerStatusMessage = "Could not load developer configuration: " + error.message;
            renderDeveloperAccess();
        } finally {
            if (revision === developerStatusRevision) {
                developerStatusLoading = false;
                if (!developerRoot.classList.contains("hidden")) renderDeveloperAccess();
            }
        }
    }

    function openDeveloperAccess() {
        if (!isOwner()) return;
        developerRoot.classList.remove("hidden");
        renderDeveloperAccess();
        void loadDeveloperStatus();
    }

    // ----------------------------- Roles & Offices -----------------------------

    let roleRecords = [];
    let activeResidents = [];
    let residentRecords = [];
    let roleLoadRevision = 0;
    let rolesLoading = false;
    let rolesStatus = null;

    const recommendedRoles = [
        {
            slug: "house-steward",
            name: "House Steward",
            description: "Continuing operational stewardship for House.",
            charter: "Own House operational review and decisions. Investigate House issues using bounded authorized evidence, keep routine recovery with House, record decisions, verify outcomes, and summon the owner only when a genuine owner decision or outside intervention is required.",
        },
        {
            slug: "house-doctor",
            name: "House Doctor",
            description: "Independent confidential operational advice.",
            charter: "Provide independent, confidential diagnosis and advice to the House Steward using only bounded consultation packets. Advice never grants authority to act, and the Doctor does not receive blanket access to resident-private context.",
        },
        {
            slug: "house-librarian",
            name: "House Librarian",
            description: "Catalogue stewardship and library discovery.",
            charter: "Maintain the House Library catalogue and curated shelves. Correct metadata, identify duplicate or unavailable catalogue entries, and improve discovery using the Library service. Never modify original source files, manage reading permissions, inspect private reading progress or bookmarks, or access resident-private records.",
        },
    ];

    function capabilityForRole(role) {
        if (/doctor/i.test(role.slug || "")) return "house_doctor";
        if (/steward/i.test(role.slug || "")) return "house_steward";
        if (/librarian/i.test(role.slug || "")) return "house_librarian";
        return null;
    }

    function renderRolesHeader() {
        const header = node("header", "modal-header owner-admin-page-header");
        const copy = node("div");
        copy.append(
            node("p", "owner-admin-eyebrow", "People & Memory"),
            node("h2", "", "Roles & Offices"),
            node("p", "owner-admin-intro", "Manage continuing responsibilities and appointments without changing a resident’s identity or private records.")
        );
        const actions = node("div", "owner-admin-header-actions");
        actions.append(button("Refresh", "btn btn-secondary", () => void loadRoles()));
        actions.append(button("×", "close-btn", () => rolesRoot.classList.add("hidden"), {
            "aria-label": "Close Roles & Offices",
        }));
        header.append(copy, actions);
        return header;
    }

    async function loadRoleDetails(role) {
        const output = { role, assignments: [], assignmentsUnavailable: false, capability: null };
        try {
            output.assignments = await api("/roles/" + encodeURIComponent(role.id) + "/assignments?limit=100");
        } catch {
            output.assignmentsUnavailable = true;
        }
        const residentId = role.current_assignment?.resident_id;
        const capability = capabilityForRole(role);
        if (residentId && capability) {
            try {
                const entries = await api("/residents/" + encodeURIComponent(residentId) + "/capabilities");
                output.capability = Array.isArray(entries)
                    ? entries.find(item => item.capability === capability) || null
                    : null;
            } catch {
                output.capability = null;
            }
        }
        return output;
    }

    function showRoleEditor(role, card) {
        if (card.querySelector(".owner-admin-role-editor")) return;
        const form = node("form", "owner-admin-role-editor");
        const fields = [
            ["name", "Role name", "input", role.name || ""],
            ["description", "Description", "textarea", role.description || ""],
            ["charter", "Role charter", "textarea", role.charter || ""],
        ];
        const controls = {};
        for (const [key, labelText, tag, value] of fields) {
            const label = node("label", "owner-admin-role-editor-field");
            label.append(node("span", "", labelText));
            const input = node(tag, "form-input");
            input.name = key;
            if (tag === "input") {
                input.type = "text";
                input.maxLength = 100;
                input.required = true;
            } else {
                input.rows = key === "charter" ? 6 : 3;
                input.maxLength = key === "charter" ? 20000 : 1000;
            }
            input.value = value;
            controls[key] = input;
            label.append(input);
            form.append(label);
        }
        const actions = node("div", "owner-admin-card-actions");
        const save = node("button", "btn btn-primary", "Save role");
        save.type = "submit";
        const cancel = button("Cancel", "btn btn-secondary", () => form.remove());
        actions.append(save, cancel);
        form.append(actions);
        form.addEventListener("submit", async event => {
            event.preventDefault();
            const name = controls.name.value.trim();
            if (!name) {
                controls.name.focus();
                return;
            }
            save.disabled = true;
            try {
                await api("/roles/" + encodeURIComponent(role.id), {
                    method: "PATCH",
                    body: JSON.stringify({
                        name,
                        description: controls.description.value.trim(),
                        charter: controls.charter.value.trim(),
                    }),
                });
                await loadRoles();
                setRoleStatus((role.name || "Role") + " updated. The office and appointment history remain attached to this role.");
            } catch (error) {
                save.disabled = false;
                setRoleStatus("Could not update role: " + error.message, "error");
            }
        });
        card.append(form);
        controls.name.focus();
    }

    async function retireRole(role, actionButton) {
        if (role.current_assignment) {
            setRoleStatus("End the current appointment before retiring this role.", "error");
            return;
        }
        const confirmed = window.confirm(
            "Retire " + (role.name || "this role") + "? Its office, charter, and appointment history will remain as institutional records, but it can no longer receive appointments.",
        );
        if (!confirmed) return;
        actionButton.disabled = true;
        try {
            await api("/roles/" + encodeURIComponent(role.id) + "/retire", {
                method: "POST",
                body: "{}",
            });
            await loadRoles();
            setRoleStatus((role.name || "Role") + " retired. Its office and history were preserved.");
        } catch (error) {
            actionButton.disabled = false;
            setRoleStatus("Could not retire role: " + error.message, "error");
        }
    }

    function makeRoleCard(detail) {
        const role = detail.role;
        const assignment = role.current_assignment;
        const holder = assignment
            ? residentRecords.find(resident => resident.id === assignment.resident_id)
            : null;
        const capabilityName = capabilityForRole(role);
        const card = node("article", "owner-admin-role-card");
        const heading = node("div", "owner-admin-role-card-heading");
        const title = node("div");
        title.append(node("h3", "", role.name || titleCase(role.slug)));
        title.append(node("p", "owner-admin-muted", role.description || "Continuing House role"));
        heading.append(title, badge(titleCase(role.status), statusState(role.status)));
        card.append(heading);

        const facts = node("div", "owner-admin-detail-grid");
        facts.append(detailRow("Current holder", holder?.name || (assignment ? "Resident " + assignment.resident_id : "Unassigned")));
        facts.append(detailRow("Appointment", assignment?.assigned_at ? "Since " + formatDate(assignment.assigned_at) : "No active appointment"));
        facts.append(detailRow("Office", role.office?.room_id || role.office?.id || "Provisioning unavailable"));
        facts.append(detailRow("Capability " + (capabilityName || ""), capabilityName
            ? (detail.capability ? (detail.capability.enabled ? "Granted" : "Not granted") : (assignment ? "Could not verify" : "No holder"))
            : "No role-specific capability"));
        card.append(facts);

        const charter = node("details", "owner-admin-role-charter");
        charter.append(node("summary", "", "Role charter and appointment history"));
        if (role.charter) charter.append(node("p", "", role.charter));
        if (detail.assignmentsUnavailable) {
            charter.append(node("p", "owner-admin-muted", "Appointment history is currently unavailable."));
        } else if (Array.isArray(detail.assignments) && detail.assignments.length) {
            const history = node("div", "owner-admin-assignment-history");
            history.append(node("h4", "", "Appointments"));
            for (const entry of detail.assignments) {
                const resident = residentRecords.find(item => item.id === entry.resident_id);
                const row = node("div", "owner-admin-assignment-row");
                const name = resident?.name || "Resident " + entry.resident_id;
                row.append(
                    node("strong", "", name),
                    node("span", "", entry.ended_at ? "Ended " + formatDate(entry.ended_at) : "Current"),
                    node("span", "owner-admin-muted", "Appointed " + formatDate(entry.assigned_at))
                );
                if (entry.end_reason) row.append(node("p", "owner-admin-muted", entry.end_reason));
                history.append(row);
            }
            charter.append(history);
        } else {
            charter.append(node("p", "owner-admin-muted", "No prior appointments recorded."));
        }
        card.append(charter);

        if (role.status === "active") {
            const controls = node("div", "owner-admin-role-controls");
            controls.append(button("Edit role", "btn btn-secondary", () => showRoleEditor(role, card)));
            if (assignment) {
                controls.append(button("End appointment", "btn btn-secondary", async event => {
                    if (!window.confirm("End the current " + (role.name || "role") + " appointment? The resident keeps their identity and private records.")) return;
                    const actionButton = event.currentTarget;
                    actionButton.disabled = true;
                    try {
                        await api("/roles/" + encodeURIComponent(role.id) + "/assignments/current/end", {
                            method: "POST",
                            body: "{}",
                        });
                        await loadRoles();
                    } catch (error) {
                        actionButton.disabled = false;
                        setRoleStatus("Could not end appointment: " + error.message, "error");
                    }
                }));
                controls.append(node("p", "owner-admin-muted",
                    "End the current appointment before retiring this role."));
            } else {
                const form = node("form", "owner-admin-appoint-form");
                const label = node("label", "", "Appoint resident");
                const select = node("select", "form-input");
                select.required = true;
                const placeholder = node("option", "", "Choose an active resident…");
                placeholder.value = "";
                select.append(placeholder);
                for (const resident of activeResidents) {
                    const option = node("option", "", resident.name || "Unnamed resident");
                    option.value = resident.id;
                    select.append(option);
                }
                label.append(select);
                const appoint = node("button", "btn btn-primary", "Appoint");
                appoint.type = "submit";
                appoint.disabled = activeResidents.length === 0;
                form.append(label, appoint);
                form.addEventListener("submit", async event => {
                    event.preventDefault();
                    if (!select.value) return;
                    appoint.disabled = true;
                    try {
                        await api("/roles/" + encodeURIComponent(role.id) + "/assignments", {
                            method: "POST",
                            body: JSON.stringify({ resident_id: select.value }),
                        });
                        await loadRoles();
                    } catch (error) {
                        appoint.disabled = false;
                        setRoleStatus("Could not appoint resident: " + error.message, "error");
                    }
                });
                controls.append(form);
                const retire = button("Retire role", "btn btn-secondary", event => {
                    void retireRole(role, event.currentTarget);
                });
                controls.append(retire);
            }
            card.append(controls);
            if (assignment && capabilityName === "house_librarian" && detail.capability) {
                const granted = detail.capability?.enabled === true;
                controls.append(button(granted ? "Revoke Librarian capability" : "Grant Librarian capability",
                    "btn btn-secondary", async event => {
                        if (granted && !window.confirm("Revoke the Librarian catalogue-curation capability? The appointment and private office will remain in place.")) return;
                        const actionButton = event.currentTarget;
                        actionButton.disabled = true;
                        try {
                            await api("/residents/" + encodeURIComponent(assignment.resident_id) +
                                "/capabilities/" + encodeURIComponent(capabilityName), {
                                    method: "PATCH",
                                    body: JSON.stringify({ enabled: !granted }),
                                });
                            await loadRoles();
                        } catch (error) {
                            actionButton.disabled = false;
                            setRoleStatus("Could not " + (granted ? "revoke" : "grant") +
                                " the Librarian capability: " + error.message, "error");
                        }
                    }));
            }
        }
        return card;
    }

    function setRoleStatus(message, state = "info") {
        if (!rolesStatus) return;
        rolesStatus.textContent = message;
        rolesStatus.dataset.state = state;
    }

    function renderRoles() {
        rolesHost.replaceChildren();
        const page = node("div", "owner-admin-page");
        page.append(renderRolesHeader());
        rolesStatus = node("p", "owner-admin-page-status");
        rolesStatus.setAttribute("role", "status");
        rolesStatus.setAttribute("aria-live", "polite");
        page.append(rolesStatus);

        const suggestions = node("section", "owner-admin-section");
        suggestions.append(node("h3", "", "Standard operating roles"));
        const missing = recommendedRoles.filter(item => !roleRecords.some(role => role.slug === item.slug));
        if (missing.length) {
            const prompt = node("p", "owner-admin-muted",
                "Create the standard Steward, Doctor, and Librarian role records when you are ready to appoint residents. Creation does not grant resident capabilities.");
            suggestions.append(prompt);
            const buttons = node("div", "owner-admin-header-actions");
            for (const item of missing) {
                buttons.append(button("Create " + item.name, "btn btn-secondary", async event => {
                    const actionButton = event.currentTarget;
                    actionButton.disabled = true;
                    try {
                        await api("/roles", {
                            method: "POST",
                            body: JSON.stringify(item),
                        });
                        await loadRoles();
                    } catch (error) {
                        actionButton.disabled = false;
                        setRoleStatus("Could not create role: " + error.message, "error");
                    }
                }));
            }
            suggestions.append(buttons);
        } else {
            suggestions.append(node("p", "owner-admin-muted", "All standard operating roles are present."));
        }
        page.append(suggestions);

        const section = node("section", "owner-admin-section");
        section.append(node("h3", "", "House roles"));
        if (!roleRecords.length) {
            section.append(emptyState("No roles have been created", "Create a standard operating role above to begin."));
        } else {
            const grid = node("div", "owner-admin-role-grid");
            for (const role of roleRecords) {
                const details = roleDetailCache.get(role.id) || { role, assignments: [], capability: null };
                grid.append(makeRoleCard(details));
            }
            section.append(grid);
        }
        page.append(section);
        rolesHost.append(page);
    }

    const roleDetailCache = new Map();

    async function loadRoles() {
        if (!isOwner() || rolesLoading) return;
        const revision = ++roleLoadRevision;
        rolesLoading = true;
        try {
            const [roles, firstResidentPage] = await Promise.all([
                api("/roles?include_retired=true"),
                api("/residents?page=1&perPage=200"),
            ]);
            if (revision !== roleLoadRevision || !isOwner()) return;
            roleRecords = Array.isArray(roles) ? roles : [];
            const firstPageResidents = Array.isArray(firstResidentPage?.data)
                ? firstResidentPage.data
                : (Array.isArray(firstResidentPage) ? firstResidentPage : []);
            const totalResidentPages = Math.max(1, Number(firstResidentPage?.pagination?.total_pages) || 1);
            const additionalPages = await Promise.all(
                Array.from({ length: totalResidentPages - 1 }, (_, index) =>
                    api("/residents?page=" + (index + 2) + "&perPage=200")
                )
            );
            const residentList = [...firstPageResidents];
            for (const page of additionalPages) {
                const pageResidents = Array.isArray(page?.data) ? page.data : (Array.isArray(page) ? page : []);
                residentList.push(...pageResidents);
            }
            residentRecords = residentList.filter(resident => resident && resident.id);
            activeResidents = residentRecords.filter(resident =>
                !resident.status || resident.status === "active"
            );
            const details = await Promise.all(roleRecords.map(loadRoleDetails));
            if (revision !== roleLoadRevision || !isOwner()) return;
            roleDetailCache.clear();
            for (const item of details) roleDetailCache.set(item.role.id, item);
            renderRoles();
            setRoleStatus("Loaded " + roleRecords.length + " role record" + (roleRecords.length === 1 ? "" : "s") + ".");
        } catch (error) {
            if (revision !== roleLoadRevision) return;
            renderRoles();
            setRoleStatus("Roles & Offices is unavailable: " + error.message, "error");
        } finally {
            rolesLoading = false;
        }
    }

    function openRoles() {
        if (!isOwner()) return;
        rolesRoot.classList.remove("hidden");
        rolesHost.replaceChildren(emptyState(
            "Loading roles and appointments…",
            "House is retrieving role holders, capability grants, office references, and appointment history."
        ));
        void loadRoles();
    }



    // ------------------------- Spaces & Membership -------------------------

    let spacesRecords = [];
    let spacesLoading = false;
    let spacesLoadRevision = 0;
    let spacesStatus = null;
    let spacesStatusMessage = "";
    let spacesStatusState = "info";
    let spacesQuery = "";

    function setSpacesStatus(message, state = "info") {
        spacesStatusMessage = String(message || "");
        spacesStatusState = state;
        if (!spacesStatus) return;
        spacesStatus.textContent = spacesStatusMessage;
        spacesStatus.dataset.state = spacesStatusState;
    }

    function spacesOwnerLabel(room) {
        const kind = String(room?.owner_kind || "unknown");
        if (kind === "house") return "House";
        const label = titleCase(kind) + "-owned";
        return room?.owner_id ? label + " · " + room.owner_id : label;
    }

    function renderSpaceMember(member) {
        const row = node("div", "owner-admin-space-member");
        const identity = member?.member_kind === "user"
            ? (member.user?.display_name || "House member")
            : (member?.resident?.name || "Resident");
        const details = node("div", "owner-admin-space-member-identity");
        details.append(
            node("strong", "", identity),
            node("span", "owner-admin-muted", titleCase(member?.member_kind || "member") +
                (member?.role ? " · " + titleCase(member.role) : ""))
        );
        row.append(details);
        if (member?.joined_at) row.append(node("span", "owner-admin-muted", "Joined " + formatDate(member.joined_at)));
        return row;
    }

    function renderSpaceCard(record) {
        const room = record.room || {};
        const members = record.members;
        const details = node("details", "owner-admin-space-card");
        const summary = node("summary", "owner-admin-space-summary");
        const identity = node("span", "owner-admin-space-heading");
        identity.append(
            node("strong", "", room.name || "Unnamed space"),
            node("span", "owner-admin-muted",
                [room.canonical_purpose ? titleCase(room.canonical_purpose) : null, titleCase(room.type || "room")]
                    .filter(Boolean).join(" · "))
        );
        const countLabel = members === null
            ? "Membership unavailable"
            : members.length + " member" + (members.length === 1 ? "" : "s");
        summary.append(identity, badge(countLabel, members === null ? "muted" : "neutral"));
        details.append(summary);

        const body = node("div", "owner-admin-space-body");
        const metadata = node("div", "owner-admin-space-metadata");
        metadata.append(
            detailRow("Space type", titleCase(room.type || "unknown")),
            detailRow("Owner", spacesOwnerLabel(room)),
            detailRow("Created", formatDate(room.created_at)),
            detailRow("Updated", formatDate(room.updated_at))
        );
        body.append(metadata);
        if (room.description) body.append(node("p", "owner-admin-muted", room.description));

        const membersSection = node("section", "owner-admin-space-members");
        membersSection.append(node("h4", "", "Membership"));
        if (members === null) {
            membersSection.append(node("p", "owner-admin-muted",
                "The server did not return a membership projection for this space: " + (record.error || "unavailable") + "."));
        } else if (!members.length) {
            membersSection.append(node("p", "owner-admin-muted", "No explicit members were returned."));
        } else {
            const list = node("div", "owner-admin-space-member-list");
            for (const member of members.slice(0, 200)) list.append(renderSpaceMember(member));
            membersSection.append(list);
            if (members.length > 200) {
                membersSection.append(node("p", "owner-admin-muted",
                    "Showing 200 of " + members.length + " memberships. The server returned the full list."));
            }
        }
        body.append(membersSection);
        details.append(body);
        details.dataset.search = [
            room.name, room.description, room.type, room.owner_kind, room.owner_id,
            room.canonical_purpose,
            ...(Array.isArray(members) ? members.map(member =>
                member.member_kind === "user" ? member.user?.display_name : member.resident?.name
            ) : []),
        ].filter(Boolean).join(" ").toLocaleLowerCase();
        return details;
    }

    function renderSpacesMembership() {
        spacesHost.replaceChildren();
        const page = node("div", "owner-admin-page");
        const header = node("header", "modal-header owner-admin-page-header");
        const copy = node("div");
        copy.append(
            node("p", "owner-admin-eyebrow", "House"),
            node("h2", "", "Spaces & Membership"),
            node("p", "owner-admin-intro",
                "A directory of House rooms, their ownership, and the public membership details the server makes available to the owner.")
        );
        const actions = node("div", "owner-admin-header-actions");
        actions.append(button(spacesLoading ? "Refreshing…" : "Refresh", "btn btn-secondary", event => {
            event.currentTarget.disabled = true;
            void loadSpacesMembership();
        }));
        actions.append(button("×", "close-btn", () => spacesRoot.classList.add("hidden"), {
            "aria-label": "Close Spaces & Membership",
        }));
        header.append(copy, actions);
        page.append(header);

        spacesStatus = node("p", "owner-admin-page-status");
        spacesStatus.setAttribute("role", "status");
        spacesStatus.setAttribute("aria-live", "polite");
        page.append(spacesStatus);
        const metrics = node("div", "owner-admin-metric-grid");
        const houseOwned = spacesRecords.filter(item => item.room?.owner_kind === "house").length;
        const residentOwned = spacesRecords.filter(item => item.room?.owner_kind === "resident").length;
        const userOwned = spacesRecords.filter(item => item.room?.owner_kind === "user").length;
        const roleOwned = spacesRecords.filter(item => item.room?.owner_kind === "role").length;
        for (const [label, value] of [
            ["Spaces", spacesRecords.length],
            ["House-owned", houseOwned],
            ["Resident-owned", residentOwned],
            ["User / role-owned", userOwned + roleOwned],
        ]) {
            const metric = node("div", "owner-admin-metric");
            metric.append(node("span", "owner-admin-metric-label", label),
                node("strong", "owner-admin-metric-value", value));
            metrics.append(metric);
        }
        page.append(metrics);

        const scopeNote = node("section", "owner-admin-section");
        scopeNote.append(
            node("h3", "", "What this page can see"),
            node("p", "owner-admin-muted",
                "This is a metadata and membership directory, not an owner back door into private spaces. It requests only GET /rooms and GET /rooms/{id}/members. It does not read conversations, private memories, Personal Space, invitation records, or membership-event history. This first slice is read-only: it does not add owner invite, acceptance, or member-removal controls. Those lifecycle actions must continue to respect accountable room hosts and their existing permissions; role offices remain governed by Roles & Offices.")
        );
        page.append(scopeNote);

        const directory = node("section", "owner-admin-section");
        directory.append(node("h3", "", "Room directory"));
        const searchLabel = node("label", "owner-admin-space-search");
        searchLabel.append(node("span", "", "Filter spaces"));
        const search = node("input", "form-input");
        search.type = "search";
        search.autocomplete = "off";
        search.placeholder = "Search by name, type, owner, or member";
        search.value = spacesQuery;
        search.setAttribute("aria-label", "Filter spaces by name, type, owner, or member");
        searchLabel.append(search);
        directory.append(searchLabel);

        const cards = node("div", "owner-admin-space-list");
        const noMatches = emptyState("No matching spaces", "Change the filter to see other rooms.");
        noMatches.hidden = true;
        if (spacesLoading && !spacesRecords.length) {
            cards.append(emptyState("Loading spaces…", "House is retrieving room metadata and authorized membership summaries."));
        } else if (!spacesRecords.length) {
            cards.append(emptyState("No rooms were returned", "House has not created any rooms yet."));
        } else {
            for (const record of spacesRecords) cards.append(renderSpaceCard(record));
        }
        cards.append(noMatches);
        search.addEventListener("input", () => {
            spacesQuery = search.value;
            const query = spacesQuery.trim().toLocaleLowerCase();
            let visible = 0;
            for (const card of cards.querySelectorAll(".owner-admin-space-card")) {
                card.hidden = Boolean(query) && !card.dataset.search.includes(query);
                if (!card.hidden) visible += 1;
            }
            noMatches.hidden = visible > 0 || !query;
        });
        if (spacesQuery) search.dispatchEvent(new Event("input"));
        directory.append(cards);
        page.append(directory);
        spacesHost.append(page);
        setSpacesStatus(spacesStatusMessage, spacesStatusState);
    }

    async function loadSpacesMembership() {
        if (!isOwner() || spacesLoading) return;
        const revision = ++spacesLoadRevision;
        spacesLoading = true;
        renderSpacesMembership();
        try {
            const result = await api("/rooms");
            const rooms = Array.isArray(result) ? result : (Array.isArray(result?.data) ? result.data : []);
            const records = [];
            for (let index = 0; index < rooms.length; index += 8) {
                const batch = await Promise.all(rooms.slice(index, index + 8).map(async room => {
                    try {
                        const members = await api("/rooms/" + encodeURIComponent(room.id) + "/members");
                        return { room, members: Array.isArray(members) ? members : [] };
                    } catch (error) {
                        return { room, members: null, error: error.message || String(error) };
                    }
                }));
                records.push(...batch);
                if (revision !== spacesLoadRevision || !isOwner()) return;
            }
            if (revision !== spacesLoadRevision || !isOwner()) return;
            spacesRecords = records;
            renderSpacesMembership();
            setSpacesStatus("Loaded " + records.length + " room record" + (records.length === 1 ? "" : "s") +
                ". Membership summaries are public-identity projections only.");
        } catch (error) {
            if (revision !== spacesLoadRevision) return;
            spacesRecords = [];
            renderSpacesMembership();
            setSpacesStatus("Spaces & Membership is unavailable: " + error.message, "error");
        } finally {
            if (revision === spacesLoadRevision) {
                spacesLoading = false;
                if (!spacesRoot.classList.contains("hidden")) renderSpacesMembership();
            }
        }
    }

    function openSpacesMembership() {
        if (!isOwner()) return;
        spacesRoot.classList.remove("hidden");
        spacesRecords = [];
        spacesQuery = "";
        spacesStatusMessage = "";
        void loadSpacesMembership();
    }

    spacesMembershipButton?.addEventListener("click", openSpacesMembership);

    // -------------------------------- Library --------------------------------

    let libraryData = null;
    const libraryPageSize = 50;
    let libraryOffset = 0;
    let libraryStatus = null;
    let libraryStatusMessage = "";
    let libraryStatusState = "info";
    let libraryLoadRevision = 0;
    let libraryLoading = false;
    let libraryScanning = false;
    let readerResidents = null;
    let readerAccessError = "";
    let readerAccessLoading = false;
    let readerAccessLoadRevision = 0;
    const readerAccessBusy = new Set();

    async function loadReaderAccessResidents() {
        if (!isOwner() || readerAccessLoading) return;
        const revision = ++readerAccessLoadRevision;
        readerAccessLoading = true;
        readerAccessError = "";
        try {
            const firstPage = await api("/residents?page=1&perPage=200");
            const firstPageResidents = Array.isArray(firstPage?.data)
                ? firstPage.data
                : (Array.isArray(firstPage) ? firstPage : []);
            const totalPages = Math.max(1, Number(firstPage?.pagination?.total_pages) || 1);
            const additionalPages = await Promise.all(
                Array.from({ length: totalPages - 1 }, (_, index) =>
                    api("/residents?page=" + (index + 2) + "&perPage=200")
                )
            );
            const residents = [...firstPageResidents];
            for (const page of additionalPages) {
                const rows = Array.isArray(page?.data) ? page.data : (Array.isArray(page) ? page : []);
                residents.push(...rows);
            }
            if (revision !== readerAccessLoadRevision || !isOwner()) return;
            readerResidents = residents.filter(resident => resident && resident.id);
        } catch (error) {
            if (revision !== readerAccessLoadRevision) return;
            readerResidents = null;
            readerAccessError = error.message || "Resident access controls could not be loaded.";
        } finally {
            if (revision === readerAccessLoadRevision) readerAccessLoading = false;
        }
    }

    function renderReaderAccess() {
        const section = node("section", "owner-admin-section");
        section.append(node("h3", "", "Reading Room access"));
        section.append(node("p", "owner-admin-muted",
            "Enable each resident's Reading Room permission to make the shared Library available for human reading. Ordinary House user accounts also need that resident explicitly granted under People & Memory → Manage Users. The linked owner human participant does not need that extra user grant; the resident's Reading Room permission is still required. MOBI files may appear in the catalogue, but MOBI content is not supported by the Reading Room. This permission is independent of role appointments and the Librarian catalogue-curation capability. Revoking it does not erase private reading progress or bookmarks."));
        if (readerAccessLoading && !Array.isArray(readerResidents)) {
            section.append(emptyState("Loading resident access…", "House is retrieving each resident’s Reading Room grant."));
            return section;
        }
        if (readerAccessError) {
            section.append(emptyState("Resident access is unavailable", readerAccessError));
            section.append(button("Retry resident list", "btn btn-secondary", async event => {
                event.currentTarget.disabled = true;
                await loadReaderAccessResidents();
                renderLibrary();
            }));
            return section;
        }
        if (!Array.isArray(readerResidents) || readerResidents.length === 0) {
            section.append(emptyState("No residents to manage", "Create a resident before granting Reading Room access."));
            return section;
        }
        const list = node("div", "owner-admin-assignment-history");
        for (const resident of readerResidents) {
            const granted = Array.isArray(resident.enabled_capabilities) &&
                resident.enabled_capabilities.includes("house_library_reader");
            const row = node("div", "owner-admin-assignment-row");
            const identity = node("div");
            identity.append(
                node("strong", "", resident.name || "Unnamed resident"),
                node("span", "owner-admin-muted", resident.status === "active" ? "Active resident" : titleCase(resident.status || "unknown"))
            );
            const controls = node("div", "owner-admin-header-actions");
            controls.append(badge(granted ? "Reader capability enabled" : "Reader capability off", granted ? "good" : "muted"));
            controls.append(button(granted ? "Disable Reading Room" : "Enable Reading Room", "btn btn-secondary", async event => {
                if (granted && !window.confirm("Revoke Reading Room access for " + (resident.name || "this resident") + "? Their private progress and bookmarks will remain stored.")) return;
                const actionButton = event.currentTarget;
                actionButton.disabled = true;
                readerAccessBusy.add(resident.id);
                renderLibrary();
                try {
                    await api("/residents/" + encodeURIComponent(resident.id) + "/capabilities/house_library_reader", {
                        method: "PATCH",
                        body: JSON.stringify({ enabled: !granted }),
                    });
                    await loadReaderAccessResidents();
                    renderLibrary();
                    setLibraryStatus("Reading Room access " + (granted ? "revoked for " : "granted to ") + (resident.name || "resident") + ".");
                } catch (error) {
                    setLibraryStatus("Could not " + (granted ? "revoke" : "grant") + " Reading Room access: " + error.message, "error");
                } finally {
                    readerAccessBusy.delete(resident.id);
                    renderLibrary();
                }
            }, {
                "aria-label": (granted ? "Disable" : "Enable") + " Reading Room capability for " + (resident.name || "resident"),
            }));
            const toggle = controls.lastElementChild;
            toggle.disabled = readerAccessBusy.has(resident.id) || readerAccessLoading;
            row.append(identity, controls);
            list.append(row);
        }
        section.append(list);
        return section;
    }

    function libraryHeader() {
        const header = node("header", "modal-header owner-admin-page-header");
        const copy = node("div");
        copy.append(
            node("p", "owner-admin-eyebrow", "Operations"),
            node("h2", "", "House Library"),
            node("p", "owner-admin-intro", "Choose the existing books folder House should catalogue. Original files stay read-only.")
        );
        const actions = node("div", "owner-admin-header-actions");
        actions.append(button("Refresh", "btn btn-secondary", () => void loadLibrary()));
        if (libraryData?.configured) {
            const canOpenReader = getParticipantAvailable?.() === true &&
                typeof onOpenReadingRoom === "function";
            actions.append(button("Open Reading Room", "btn btn-secondary", () => {
                if (!canOpenReader) return;
                libraryRoot.classList.add("hidden");
                onOpenReadingRoom();
            }, {
                "aria-label": "Open the House Library Reading Room as the linked human participant",
                ...(canOpenReader ? {} : {
                    disabled: "disabled",
                    title: "Link the owner's human participant identity before reading.",
                }),
            }));
        }
        actions.append(button("×", "close-btn", () => libraryRoot.classList.add("hidden"), {
            "aria-label": "Close House Library",
        }));
        header.append(copy, actions);
        return header;
    }

    function setLibraryStatus(message, state = "info") {
        libraryStatusMessage = String(message || "");
        libraryStatusState = state;
        if (!libraryStatus) return;
        libraryStatus.textContent = libraryStatusMessage;
        libraryStatus.dataset.state = libraryStatusState;
    }

    function libraryMetrics(summary) {
        const metrics = node("div", "owner-admin-metric-grid");
        const entries = [
            ["Catalogued", summary?.total ?? 0],
            ["Present", summary?.present ?? 0],
            ["Missing", summary?.missing ?? 0],
            ["Awaiting conversion", summary?.conversion_pending ?? 0],
            ["Conversion failed", summary?.conversion_failed ?? 0],
        ];
        for (const [label, value] of entries) {
            const item = node("div", "owner-admin-metric");
            item.append(
                node("span", "owner-admin-metric-label", label),
                node("strong", "owner-admin-metric-value", value)
            );
            metrics.append(item);
        }
        return metrics;
    }

    async function loadLibraryCataloguePage(requestedOffset = 0) {
        const revision = libraryLoadRevision;
        const safeOffset = Math.max(0, Math.floor(Number(requestedOffset) / libraryPageSize) * libraryPageSize);
        let result = await api("/library?limit=" + libraryPageSize + "&offset=" + safeOffset);
        let offset = safeOffset;
        const total = Math.max(0, Number(result?.summary?.total) || 0);
        const items = Array.isArray(result?.items) ? result.items : [];
        if (offset > 0 && (offset >= total || !items.length)) {
            offset = total > 0
                ? Math.floor((total - 1) / libraryPageSize) * libraryPageSize
                : 0;
            result = await api("/library?limit=" + libraryPageSize + "&offset=" + offset);
        }
        if (revision !== libraryLoadRevision || !isOwner()) return null;
        libraryOffset = offset;
        libraryData = result;
        return result;
    }

    function renderLibraryPagination(items) {
        const total = Math.max(0, Number(libraryData?.summary?.total) || 0);
        if (total <= libraryPageSize && libraryOffset === 0) return null;
        const controls = node("div", "owner-admin-header-actions");
        const first = total ? libraryOffset + 1 : 0;
        const last = Math.min(libraryOffset + items.length, total);
        controls.append(node("p", "owner-admin-muted",
            "Showing " + first + "–" + last + " of " + total + " catalogue entries."));
        const previous = button("Previous", "btn btn-secondary", () => {
            void changeLibraryPage(libraryOffset - libraryPageSize);
        });
        previous.disabled = libraryLoading || libraryScanning || libraryOffset === 0;
        const next = button("Next", "btn btn-secondary", () => {
            void changeLibraryPage(libraryOffset + libraryPageSize);
        });
        next.disabled = libraryLoading || libraryScanning || libraryOffset + items.length >= total;
        controls.append(previous, next);
        return controls;
    }

    async function changeLibraryPage(requestedOffset) {
        if (!isOwner() || libraryLoading || libraryScanning) return;
        const previousOffset = libraryOffset;
        const revision = ++libraryLoadRevision;
        libraryLoading = true;
        setLibraryStatus("Loading Library catalogue page…");
        renderLibrary();
        try {
            await loadLibraryCataloguePage(requestedOffset);
            if (revision !== libraryLoadRevision || !isOwner()) return;
            renderLibrary();
            const total = Math.max(0, Number(libraryData?.summary?.total) || 0);
            const last = Math.min(libraryOffset + (libraryData?.items?.length || 0), total);
            setLibraryStatus("Showing catalogue entries " + (total ? libraryOffset + 1 : 0) + "–" + last + ".");
        } catch (error) {
            if (revision !== libraryLoadRevision) return;
            libraryOffset = previousOffset;
            setLibraryStatus("Could not load that catalogue page: " + error.message, "error");
        } finally {
            if (revision === libraryLoadRevision) {
                libraryLoading = false;
                if (!libraryRoot.classList.contains("hidden")) renderLibrary();
            }
        }
    }

    function renderLibrary() {
        libraryHost.replaceChildren();
        const page = node("div", "owner-admin-page");
        page.append(libraryHeader());
        libraryStatus = node("p", "owner-admin-page-status");
        libraryStatus.setAttribute("role", "status");
        libraryStatus.setAttribute("aria-live", "polite");
        page.append(libraryStatus);

        const source = libraryData?.source || null;
        const setup = node("section", "owner-admin-section");
        setup.append(node("h3", "", "Library source folder"));
        setup.append(node("p", "owner-admin-muted",
            "Enter an absolute path on the House host. House inventories EPUB, TXT, and MOBI files; hidden files, symbolic links, PDFs, and unsupported formats are skipped. Original files stay read-only; the source folder is never modified."));
        const form = node("form", "owner-admin-appoint-form");
        const label = node("label", "", "Absolute folder path");
        const input = node("input", "form-input");
        input.type = "text";
        input.name = "library-root";
        input.autocomplete = "off";
        input.spellcheck = false;
        input.placeholder = "/path/to/your/books";
        input.value = source?.root_path || "";
        input.required = true;
        input.maxLength = 4096;
        label.append(input);
        const actions = node("div", "owner-admin-header-actions");
        const save = node("button", "btn btn-primary", source ? "Update source folder" : "Connect folder");
        save.type = "submit";
        save.disabled = libraryLoading || libraryScanning;
        actions.append(save);
        const scan = button(libraryScanning ? "Scanning…" : "Scan now",
            "btn btn-secondary", async event => {
                if (!libraryData?.configured || libraryScanning) return;
                const actionButton = event.currentTarget;
                libraryScanning = true;
                renderLibrary();
                setLibraryStatus("Scanning the selected folder read-only…");
                let scanError = null;
                try {
                    const result = await api("/library/scan", { method: "POST", body: "{}" });
                    await loadLibraryCataloguePage(0);
                    renderLibrary();
                    setLibraryStatus("Scan complete. " + (result.summary?.visited_entries ?? 0) +
                        " entries visited; " + (result.summary?.epub ?? 0) + " EPUB, " +
                        (result.summary?.txt ?? 0) + " TXT, and " +
                        (result.summary?.mobi ?? 0) + " MOBI files catalogued.");
                } catch (error) {
                    scanError = error;
                } finally {
                    libraryScanning = false;
                    if (!libraryRoot.classList.contains("hidden")) {
                        await loadLibrary();
                        if (scanError) setLibraryStatus("Library scan failed: " + scanError.message, "error");
                    }
                }
            });
        scan.disabled = !libraryData?.configured || libraryScanning || libraryLoading;
        actions.append(scan);
        form.append(label, actions);
        form.addEventListener("submit", async event => {
            event.preventDefault();
            const requestedPath = input.value.trim();
            if (!requestedPath || libraryLoading || libraryScanning) return;
            save.disabled = true;
            try {
                await api("/library/source", {
                    method: "PUT",
                    body: JSON.stringify({ path: requestedPath }),
                });
                await loadLibraryCataloguePage(0);
                renderLibrary();
                setLibraryStatus("Library source folder saved. Run a scan to refresh its catalogue.");
            } catch (error) {
                save.disabled = false;
                setLibraryStatus("Could not save the Library folder: " + error.message, "error");
            }
        });
        setup.append(form);
        const converterStatus = libraryData?.converter;
        setup.append(node("p", "owner-admin-muted", converterStatus?.available
            ? "Optional Calibre conversion is available (" + converterStatus.version + "). Convert individual MOBI books on demand; House never changes the originals."
            : "Optional Calibre conversion is not available. Install it separately or set HOUSE_LIBRARY_EBOOK_CONVERT to its executable path; House never installs system packages."));
        page.append(setup);
        page.append(renderReaderAccess());

        if (libraryData?.configured) {
            const catalog = node("section", "owner-admin-section");
            const heading = node("div", "owner-admin-section-heading");
            heading.append(node("h3", "", "Catalog inventory"));
            heading.append(badge("Read-only source", "good"));
            catalog.append(heading, libraryMetrics(libraryData.summary));

            const formats = node("div", "owner-admin-muted");
            const byFormat = Array.isArray(libraryData.summary?.by_format)
                ? libraryData.summary.by_format : [];
            formats.textContent = byFormat.length
                ? byFormat.map(item => item.format.toUpperCase() + ": " + item.present +
                    " present / " + item.total + " total").join(" · ")
                : "No supported book files have been catalogued yet.";
            catalog.append(formats);

            const headingItems = node("div", "owner-admin-section-heading");
            headingItems.append(node("h4", "", "Books"));
            catalog.append(headingItems);
            const items = Array.isArray(libraryData.items) ? libraryData.items : [];
            if (!items.length) {
                catalog.append(emptyState("No books catalogued yet", "Run a scan after connecting your Library folder."));
            } else {
                const list = node("div", "owner-admin-assignment-history");
                const hasReadingAccess = getParticipantAvailable?.() === true &&
                    typeof onOpenReadingRoom === "function" &&
                    Array.isArray(readerResidents) &&
                    readerResidents.some(resident =>
                        Array.isArray(resident.enabled_capabilities) &&
                        resident.enabled_capabilities.includes("house_library_reader"));
                for (const item of items) {
                    const row = node("div", "owner-admin-assignment-row");
                    const title = node("div");
                    title.append(
                        node("strong", "", item.title || "Untitled"),
                        node("span", "owner-admin-muted", item.source_relative_path || "")
                    );
                    const metadata = node("div");
                    metadata.append(
                        badge(String(item.format || "unknown").toUpperCase(), "neutral"),
                        badge(item.availability === "present" ? "Present" : "Missing",
                            item.availability === "present" ? "good" : "muted")
                    );
                    const actions = node("div", "owner-admin-header-actions");
                    let hasActions = false;
                    if (item.format === "mobi") {
                        const conversionState = item.conversion_status || "pending";
                        metadata.append(badge("Conversion: " + titleCase(conversionState),
                            conversionState === "ready" ? "good" : conversionState === "failed" ? "danger" : "muted"));
                        if (item.availability === "present" && libraryData.converter?.available) {
                            const convert = button(
                                conversionState === "ready" ? "Rebuild EPUB" : "Convert to EPUB",
                                "btn btn-secondary", async event => {
                                    const actionButton = event.currentTarget;
                                    actionButton.disabled = true;
                                    setLibraryStatus("Converting the selected MOBI to a private EPUB derivative…");
                                    try {
                                        await api("/library/items/" + encodeURIComponent(item.id) + "/convert", {
                                            method: "POST",
                                            body: "{}",
                                        });
                                        await loadLibraryCataloguePage(0);
                                        renderLibrary();
                                        setLibraryStatus("MOBI conversion completed. The original source remains unchanged.");
                                    } catch (error) {
                                        actionButton.disabled = false;
                                        setLibraryStatus("MOBI conversion failed: " + error.message, "error");
                                    }
                                });
                            actions.append(convert);
                            hasActions = true;
                        }
                    }
                    const readable = item.availability === "present" &&
                        (item.format === "epub" || item.format === "txt" ||
                            (item.format === "mobi" && item.conversion_status === "ready"));
                    if (readable) {
                        const reason = getParticipantAvailable?.() !== true
                            ? "Link the owner's human participant identity before reading."
                            : "Enable Reading Room access for at least one resident to grant access to the shared Library.";
                        const read = button("Read", "btn btn-secondary", () => {
                            if (!hasReadingAccess) return;
                            libraryRoot.classList.add("hidden");
                            onOpenReadingRoom({
                                ...item,
                                readable_format: item.format === "mobi" ? "epub" : item.format,
                            });
                        }, {
                            "aria-label": "Read " + (item.title || "this book") + " as the linked human participant",
                            ...(hasReadingAccess ? {} : { disabled: "disabled", title: reason }),
                        });
                        actions.append(read);
                        hasActions = true;
                    }
                    row.append(title, metadata);
                    if (hasActions) row.append(actions);
                    list.append(row);
                }
                catalog.append(list);
            }
            const pagination = renderLibraryPagination(items);
            if (pagination) catalog.append(pagination);
            page.append(catalog);

            const scans = node("section", "owner-admin-section");
            scans.append(node("h3", "", "Recent scans"));
            if (!Array.isArray(libraryData.scans) || !libraryData.scans.length) {
                scans.append(emptyState("No scans recorded", "The first completed scan will appear here."));
            } else {
                const history = node("div", "owner-admin-assignment-history");
                for (const scanRecord of libraryData.scans) {
                    const row = node("div", "owner-admin-assignment-row");
                    row.append(
                        node("strong", "", titleCase(scanRecord.status)),
                        node("span", "owner-admin-muted",
                            formatDate(scanRecord.completed_at) + " · " + scanRecord.item_count + " catalogue entries")
                    );
                    if (scanRecord.error) row.append(node("p", "owner-admin-muted", scanRecord.error));
                    history.append(row);
                }
                scans.append(history);
            }
            page.append(scans);
        } else {
            page.append(emptyState("House Library is not connected",
                "Choose the folder on the House host where your existing EPUB, TXT, and MOBI books live."));
        }

        libraryHost.append(page);
        if (libraryStatusMessage) setLibraryStatus(libraryStatusMessage, libraryStatusState);
    }

    async function loadLibrary() {
        if (!isOwner() || libraryLoading) return;
        const revision = ++libraryLoadRevision;
        libraryOffset = 0;
        libraryLoading = true;
        try {
            await loadLibraryCataloguePage(0);
            await loadReaderAccessResidents();
            if (revision !== libraryLoadRevision || !isOwner()) return;
            renderLibrary();
            setLibraryStatus(libraryData.configured
                ? "Loaded " + (libraryData.summary?.total ?? 0) + " catalogue entries."
                : "Connect an existing folder to begin.");
        } catch (error) {
            if (revision !== libraryLoadRevision) return;
            libraryData = null;
            renderLibrary();
            setLibraryStatus("House Library is unavailable: " + error.message, "error");
        } finally {
            if (revision === libraryLoadRevision) {
                libraryLoading = false;
                if (!libraryRoot.classList.contains("hidden")) renderLibrary();
            }
        }
    }

    function openLibrary() {
        if (!isOwner()) return;
        libraryOffset = 0;
        libraryRoot.classList.remove("hidden");
        libraryHost.replaceChildren(emptyState("Loading House Library…",
            "House is retrieving the configured source and the latest catalogue inventory."));
        void loadLibrary();
    }

    stewardshipButton?.addEventListener("click", openStewardship);
    rolesButton?.addEventListener("click", openRoles);
    libraryButton?.addEventListener("click", openLibrary);
    developerButton?.addEventListener("click", openDeveloperAccess);

    function setAccessRole(role) {
        if (role !== "owner") {
            stewardshipLoadRevision += 1;
            developerStatusRevision += 1;
            developerStatusLoading = false;
            developerStatusData = null;
            developerStatusMessage = "";
            developerRoot.classList.add("hidden");
            summonsLoadingMore = false;
            improvementProposalLoadRevision += 1;
            improvementProposalLoading = false;
            improvementProposalLoadingMore = false;
            improvementProposals = [];
            improvementProposalTotal = 0;
            improvementProposalLoaded = false;
            improvementProposalError = "";
            roleLoadRevision += 1;
            libraryLoadRevision += 1;
            libraryLoading = false;
            libraryOffset = 0;
            libraryData = null;
            spacesLoadRevision += 1;
            spacesRecords = [];
            spacesLoading = false;
            spacesRoot.classList.add("hidden");
            readerAccessLoadRevision += 1;
            readerAccessLoading = false;
            readerResidents = null;
            readerAccessBusy.clear();
            if (badgeHost) badgeHost.hidden = true;
            libraryRoot.classList.add("hidden");
            return;
        }
        // Populate the small request count as soon as the owner session is
        // established, without requiring the owner to open Stewardship first.
        void loadStewardship();
    }

    stewardshipHost.append(emptyState("Stewardship", "Open this page to load the current owner digest."));
    rolesHost.append(emptyState("Roles & Offices", "Open this page to load House roles and appointments."));
    libraryHost.append(emptyState("House Library", "Connect an existing folder to load its catalogue."));
    spacesHost.append(emptyState("Spaces & Membership", "Open this page to inspect room metadata and authorized membership summaries."));
    developerHost.append(emptyState("Developer Access", "Open this page to inspect the local resident developer configuration."));

    return Object.freeze({
        setAccessRole,
        refresh: loadStewardship,
        refreshRoles: loadRoles,
        refreshLibrary: loadLibrary,
    });
}
