import { HOUSE_PRODUCT_NAVIGATION_AREAS, PRODUCT_NAVIGATION_STATUS_LABELS } from "./product-navigation-plan.js";
import { resolveNextNavigationEntryId } from "./navigation-model.js";
import { createDialogFocusManager } from "./dialog-focus.js";

const byId = id => document.getElementById(id);

function createDestinationCard(destination) {
    const card = document.createElement("article");
    card.className = "product-navigation-card";
    card.dataset.status = destination.status;

    const heading = document.createElement("div");
    heading.className = "product-navigation-card-heading";

    const title = document.createElement("h3");
    title.textContent = destination.label;

    const status = document.createElement("span");
    status.className = "product-navigation-status";
    status.dataset.status = destination.status;
    status.textContent = PRODUCT_NAVIGATION_STATUS_LABELS[destination.status] || "Planned";

    const description = document.createElement("p");
    description.textContent = destination.description;

    heading.append(title, status);
    card.append(heading, description);
    return card;
}

/**
 * Mount the shared User / Client / Resident navigation map.
 *
 * The rail buttons are shared product-navigation entry points. The built-in
 * House hamburger remains a distinct Admin control; the standalone Client
 * can reuse this component and provide a different hamburger action.
 */
export function mountProductNavigation() {
    const menu = byId("productNavigationMenu");
    const tabsHost = byId("productNavigationTabs");
    const panelsHost = byId("productNavigationPanels");
    const title = byId("productNavigationTitle");
    const summary = byId("productNavigationSummary");
    const closeButton = byId("productNavigationCloseButton");
    if (!menu || !tabsHost || !panelsHost || !title || !summary || !closeButton) {
        return Object.freeze({ open() {}, close() {} });
    }

    let activeAreaId = null;
    let isOpen = false;
    const railButtons = [...document.querySelectorAll("[data-product-navigation-area]")];
    const tabButtons = new Map();
    const panels = new Map();

    for (const area of HOUSE_PRODUCT_NAVIGATION_AREAS) {
        const tab = document.createElement("button");
        tab.className = "product-navigation-tab";
        tab.type = "button";
        tab.id = `productNavigationTab-${area.id}`;
        tab.setAttribute("role", "tab");
        tab.setAttribute("aria-controls", `productNavigationPanel-${area.id}`);
        tab.setAttribute("aria-selected", "false");
        tab.tabIndex = -1;
        tab.textContent = area.label;
        tab.addEventListener("click", () => selectArea(area.id));
        tabsHost.append(tab);
        tabButtons.set(area.id, tab);

        const panel = document.createElement("section");
        panel.className = "product-navigation-area";
        panel.id = `productNavigationPanel-${area.id}`;
        panel.setAttribute("role", "tabpanel");
        panel.setAttribute("aria-labelledby", tab.id);
        panel.tabIndex = 0;
        panel.hidden = true;

        const grid = document.createElement("div");
        grid.className = "product-navigation-grid";
        for (const destination of area.destinations) {
            grid.append(createDestinationCard(destination));
        }
        panel.append(grid);
        panelsHost.append(panel);
        panels.set(area.id, panel);
    }

    const focusManager = createDialogFocusManager(menu, {
        onEscape: () => close({ restoreFocus: true }),
    });

    function selectArea(areaId) {
        const area = HOUSE_PRODUCT_NAVIGATION_AREAS.find(item => item.id === areaId);
        if (!area) return false;
        activeAreaId = area.id;
        title.textContent = area.label;
        summary.textContent = area.summary;
        for (const candidate of HOUSE_PRODUCT_NAVIGATION_AREAS) {
            const selected = candidate.id === area.id;
            const tab = tabButtons.get(candidate.id);
            const panel = panels.get(candidate.id);
            tab?.setAttribute("aria-selected", String(selected));
            if (tab) tab.tabIndex = selected ? 0 : -1;
            if (panel) panel.hidden = !selected;
        }
        return true;
    }

    function open(areaId, { restoreFocus = false } = {}) {
        if (!selectArea(areaId)) return;
        menu.hidden = false;
        menu.setAttribute("aria-hidden", "false");
        for (const button of railButtons) {
            button.setAttribute("aria-expanded", String(button.dataset.productNavigationArea === activeAreaId));
        }
        if (!isOpen) {
            isOpen = true;
            focusManager.activate({ initialFocus: () => tabButtons.get(activeAreaId) });
        } else if (restoreFocus) {
            tabButtons.get(activeAreaId)?.focus();
        }
    }

    function close({ restoreFocus = true } = {}) {
        if (!isOpen) return;
        isOpen = false;
        menu.hidden = true;
        menu.setAttribute("aria-hidden", "true");
        for (const button of railButtons) button.setAttribute("aria-expanded", "false");
        focusManager.deactivate({ restoreFocus });
    }

    for (const button of railButtons) {
        button.setAttribute("aria-expanded", "false");
        button.addEventListener("click", () => open(button.dataset.productNavigationArea));
    }

    tabsHost.addEventListener("keydown", event => {
        const nextId = resolveNextNavigationEntryId(
            HOUSE_PRODUCT_NAVIGATION_AREAS,
            activeAreaId,
            event.key,
            "owner",
        );
        if (!nextId) return;
        event.preventDefault();
        selectArea(nextId);
        tabButtons.get(nextId)?.focus();
    });

    closeButton.addEventListener("click", () => close({ restoreFocus: true }));
    menu.addEventListener("click", event => {
        if (event.target === menu) close({ restoreFocus: true });
    });

    selectArea(HOUSE_PRODUCT_NAVIGATION_AREAS[0]?.id);
    return Object.freeze({
        open,
        close,
        get activeAreaId() { return activeAreaId; },
    });
}
