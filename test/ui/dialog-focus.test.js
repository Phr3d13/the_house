import test from "node:test";
import assert from "node:assert/strict";
import { createDialogFocusManager } from "../../src/ui/dialog-focus.js";

function createDocument() {
    const listeners = new Map();
    return {
        activeElement: null,
        addEventListener(type, listener) {
            if (!listeners.has(type)) listeners.set(type, new Set());
            listeners.get(type).add(listener);
        },
        removeEventListener(type, listener) {
            listeners.get(type)?.delete(listener);
        },
        dispatch(event) {
            for (const listener of [...(listeners.get(event.type) || [])]) listener(event);
        },
        listenerCount(type) {
            return listeners.get(type)?.size || 0;
        },
    };
}

function createFocusable(documentRef, {
    visible = true,
    tabIndex = 0,
    disabled = false,
    hidden = false,
    hiddenAncestor = false,
} = {}) {
    return {
        tabIndex,
        disabled,
        hidden,
        focusCount: 0,
        closest(selector) {
            return hiddenAncestor && selector.includes("[hidden]") ? {} : null;
        },
        getClientRects() {
            return visible ? [{}] : [];
        },
        focus() {
            this.focusCount += 1;
            documentRef.activeElement = this;
        },
    };
}

function createDialog(documentRef, focusableElements) {
    return {
        ownerDocument: documentRef,
        contains(element) {
            return element === this || focusableElements.includes(element);
        },
        querySelectorAll() {
            return focusableElements;
        },
        focus() {
            documentRef.activeElement = this;
        },
    };
}

function keydown(documentRef, key, shiftKey = false) {
    const event = {
        type: "keydown",
        key,
        shiftKey,
        defaultPrevented: false,
        preventDefault() {
            this.defaultPrevented = true;
        },
    };
    documentRef.dispatch(event);
    return event;
}

test("dialog focus starts at the requested control, wraps Tab, and restores the opener", () => {
    const documentRef = createDocument();
    const opener = createFocusable(documentRef);
    const first = createFocusable(documentRef);
    const last = createFocusable(documentRef);
    const dialog = createDialog(documentRef, [first, last]);
    documentRef.activeElement = opener;

    const manager = createDialogFocusManager(dialog);
    manager.activate({ initialFocus: first });
    assert.equal(documentRef.activeElement, first);

    documentRef.activeElement = last;
    assert.equal(keydown(documentRef, "Tab").defaultPrevented, true);
    assert.equal(documentRef.activeElement, first);

    assert.equal(keydown(documentRef, "Tab", true).defaultPrevented, true);
    assert.equal(documentRef.activeElement, last);

    manager.deactivate();
    assert.equal(documentRef.activeElement, opener);
    assert.equal(documentRef.listenerCount("keydown"), 0);
});

test("dialog focus skips hidden and disabled controls and recovers focus from outside", () => {
    const documentRef = createDocument();
    const hidden = createFocusable(documentRef, { hidden: true });
    const disabled = createFocusable(documentRef, { disabled: true });
    const hiddenAncestor = createFocusable(documentRef, { hiddenAncestor: true });
    const first = createFocusable(documentRef);
    const last = createFocusable(documentRef);
    const dialog = createDialog(documentRef, [hidden, disabled, hiddenAncestor, first, last]);

    const manager = createDialogFocusManager(dialog);
    manager.activate();
    assert.equal(documentRef.activeElement, first);

    const outside = createFocusable(documentRef);
    documentRef.activeElement = outside;
    assert.equal(keydown(documentRef, "Tab").defaultPrevented, true);
    assert.equal(documentRef.activeElement, first);

    documentRef.activeElement = outside;
    assert.equal(keydown(documentRef, "Tab", true).defaultPrevented, true);
    assert.equal(documentRef.activeElement, last);

    manager.deactivate({ restoreFocus: false });
});

test("Escape invokes only the supplied dismissal callback", () => {
    const documentRef = createDocument();
    const first = createFocusable(documentRef);
    const dialog = createDialog(documentRef, [first]);
    let dismissals = 0;
    const manager = createDialogFocusManager(dialog, { onEscape: () => { dismissals += 1; } });

    manager.activate();
    assert.equal(keydown(documentRef, "Escape").defaultPrevented, true);
    assert.equal(dismissals, 1);

    manager.deactivate({ restoreFocus: false });
    keydown(documentRef, "Escape");
    assert.equal(dismissals, 1);
    assert.equal(documentRef.listenerCount("keydown"), 0);
});
