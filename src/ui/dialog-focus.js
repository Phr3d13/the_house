const FOCUSABLE_SELECTOR = [
    "button:not(:disabled)",
    "a[href]",
    "input:not(:disabled):not([type='hidden'])",
    "select:not(:disabled)",
    "textarea:not(:disabled)",
    "[tabindex]:not([tabindex='-1'])",
].join(", ");

const NOOP_DIALOG_FOCUS_MANAGER = Object.freeze({
    activate() {},
    deactivate() {},
});

function isUsableFocusTarget(element) {
    if (!element || element.disabled || element.hidden || element.tabIndex < 0) return false;
    if (element.closest?.("[hidden], [inert], [aria-hidden='true']")) return false;
    return typeof element.getClientRects !== "function" || element.getClientRects().length > 0;
}

/**
 * Keep keyboard focus inside an open modal dialog and return it to the
 * previously focused control when the dialog closes.
 *
 * The caller remains responsible for showing/hiding the dialog and for
 * choosing whether Escape should dismiss it.
 */
export function createDialogFocusManager(dialog, { onEscape = null } = {}) {
    const documentRef = dialog?.ownerDocument;
    if (!dialog || !documentRef?.addEventListener || !documentRef?.removeEventListener) {
        return NOOP_DIALOG_FOCUS_MANAGER;
    }

    let active = false;
    let previousFocus = null;

    function getFocusableElements() {
        return [...dialog.querySelectorAll(FOCUSABLE_SELECTOR)].filter(isUsableFocusTarget);
    }

    function handleKeydown(event) {
        if (!active) return;

        if (event.key === "Escape" && typeof onEscape === "function") {
            event.preventDefault();
            onEscape(event);
            return;
        }

        if (event.key !== "Tab") return;

        const focusable = getFocusableElements();
        if (!focusable.length) {
            event.preventDefault();
            return;
        }

        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        const current = documentRef.activeElement;
        const focusIsOutsideDialog = !dialog.contains(current);

        if (event.shiftKey && (current === first || focusIsOutsideDialog)) {
            event.preventDefault();
            last.focus();
        } else if (!event.shiftKey && (current === last || focusIsOutsideDialog)) {
            event.preventDefault();
            first.focus();
        }
    }

    function activate({ initialFocus = null } = {}) {
        if (active) return;
        previousFocus = documentRef.activeElement;
        active = true;
        documentRef.addEventListener("keydown", handleKeydown, true);

        const requestedFocus = typeof initialFocus === "function" ? initialFocus() : initialFocus;
        const target = isUsableFocusTarget(requestedFocus)
            ? requestedFocus
            : getFocusableElements()[0];
        target?.focus?.();
    }

    function deactivate({ restoreFocus = true } = {}) {
        if (!active) return;
        active = false;
        documentRef.removeEventListener("keydown", handleKeydown, true);

        const target = previousFocus;
        previousFocus = null;
        if (restoreFocus && isUsableFocusTarget(target)) target.focus();
    }

    return Object.freeze({ activate, deactivate });
}
