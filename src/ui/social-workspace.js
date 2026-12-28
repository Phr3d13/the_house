const SECTIONS = [
  ["inbox", "Inbox"], ["notifications", "Notifications"], ["requests", "Requests"], ["contacts", "Contacts"],
  ["discover", "Discover"], ["profile", "Profile & preferences"], ["safety", "Blocks & mutes"],
];

const el = (tag, text = "", className = "") => {
  const node = document.createElement(tag);
  if (text !== null && text !== undefined) node.textContent = String(text);
  if (className) node.className = className;
  return node;
};
const button = (text, action, kind = "secondary") => {
  const node = el("button", text, "house-social-button house-social-button-" + kind);
  node.type = "button";
  node.addEventListener("click", async () => {
    node.disabled = true;
    try {
      await action();
    } catch (error) {
      const shell = node.closest(".house-social-shell");
      const status = shell?.querySelector(".house-social-status");
      if (status) {
        status.textContent = error?.message || "Social action failed.";
        status.dataset.state = "error";
      }
    } finally {
      if (node.isConnected) node.disabled = false;
    }
  });
  return node;
};
import { getBrowserTimeZone, setHouseUiTimeZone, formatHouseUiDateTime } from "./date-time.js";

const dateText = value => formatHouseUiDateTime(value);
const SOCIAL_DELIVERY_LABELS = Object.freeze({
  queued: "Queued",
  starting: "Starting",
  checking: "Checking status",
  running: "Resident responding",
  completed: "Resident responded",
  failed: "Resident turn failed",
  cancelled: "Resident turn cancelled",
  interrupted: "Resident turn interrupted",
  uncertain: "Outcome uncertain — do not resend",
});
const actorText = actor => (actor?.display_name || "Unknown participant") +
  (actor?.kind === "resident" ? " · Resident" : " · Human");
const idempotencyId = () => globalThis.crypto?.randomUUID?.() ||
  ("social-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2));

export class HouseSocialWorkspace {
  constructor({ root, apiBaseUrl = "/api/v1", request, role = null, tabElement = null,
    title = null, description = null, includeAccountSettings = true } = {}) {
    if (!root || typeof request !== "function") throw new TypeError("Social workspace requires a root and authenticated request function");
    this.root = root;
    this.apiBaseUrl = apiBaseUrl.replace(/\/$/, "");
    this.request = request;
    this.tabElement = tabElement;
    this.surfaceTitle = typeof title === "string" && title.trim() ? title.trim() : null;
    this.surfaceDescription = typeof description === "string" && description.trim() ? description.trim() : null;
    this.includeAccountSettings = includeAccountSettings !== false;
    this.role = null;
    this.roleGeneration = 0;
    this.viewGeneration = 0;
    this.pendingDirectMessageSubmissions = new Map();
    this.section = "inbox";
    this.activeConversationId = null;
    this.messageOffsets = new Map();
    this.ownerMessageOffsets = new Map();
    this.selfProfile = null;
    this.visible = false;
    this.unreadNotificationCount = 0;
    this.notificationRequestGeneration = 0;
    this.content = null;
    this.status = null;
    this.nav = null;
    this.navButtons = new Map();
    this.pendingBackgroundRefresh = false;
    this.setRole(role);
  }

  setRole(role, { includeAccountSettings = this.includeAccountSettings } = {}) {
    this.includeAccountSettings = includeAccountSettings !== false;
    this.roleGeneration += 1;
    this.viewGeneration += 1;
    this.role = ["owner", "user"].includes(role) ? role : null;
    if (this.role !== "user") this.unreadNotificationCount = 0;
    this.updateTabLabel();
    if (this.role === "user") void this.refreshNotificationSummary();
    if (this.visible) void this.open(this.section);
  }

  updateTabLabel() {
    if (!this.tabElement) return;
    const label = this.role === "owner" ? "Social Oversight" : "Social";
    this.tabElement.textContent = this.role === "user" && this.unreadNotificationCount > 0
      ? label + " (" + this.unreadNotificationCount + ")" : label;
  }

  async refreshNotificationSummary() {
    if (this.role !== "user") return null;
    const roleGeneration = this.roleGeneration;
    const requestGeneration = ++this.notificationRequestGeneration;
    try {
      const summary = await this.api("social/notifications?limit=1");
      if (roleGeneration !== this.roleGeneration || requestGeneration !== this.notificationRequestGeneration ||
          this.role !== "user") return null;
      this.unreadNotificationCount = Number(summary.unread_count) || 0;
      this.updateTabLabel();
      if (this.nav) this.renderNav();
      return summary;
    } catch {
      return null;
    }
  }

  surfaceIsInUse(surface = this.content) {
    if (!surface?.isConnected) return false;
    // Do not delay Social event refreshes just because the pointer rests over
    // the content panel. Only an explicitly marked floating menu may lock it.
    if (surface.matches("[data-house-hover-lock]:hover") ||
        surface.querySelector("[data-house-hover-lock]:hover")) return true;
    const active = document.activeElement;
    if (active && (active === surface || surface.contains(active))) {
      const editingControl = active.matches(
        "input, textarea, select, [contenteditable='true'], [role='combobox'], [role='listbox']",
      );
      const focusedPopover = active.closest?.("[data-house-hover-lock]");
      if (editingControl || (focusedPopover &&
          (focusedPopover === surface || surface.contains(focusedPopover)))) return true;
    }
    const selection = window.getSelection?.();
    if (selection && !selection.isCollapsed) {
      const anchor = selection.anchorNode;
      const focus = selection.focusNode;
      if ((anchor && (anchor === surface || surface.contains(anchor))) ||
          (focus && (focus === surface || surface.contains(focus)))) return true;
    }
    return false;
  }

  queueBackgroundRefresh() {
    if (!this.visible) return;
    if (this.surfaceIsInUse()) {
      if (this.pendingBackgroundRefresh) return;
      this.pendingBackgroundRefresh = true;
      this.flushBackgroundRefresh = () => {
        if (!this.pendingBackgroundRefresh || !this.visible || this.surfaceIsInUse()) return;
        this.pendingBackgroundRefresh = false;
        void this.open(this.section);
      };
      if (!this._refreshListenersInstalled) {
        this._refreshListenersInstalled = true;
        const flush = () => window.requestAnimationFrame(() => this.flushBackgroundRefresh?.());
        document.addEventListener("pointerout", flush, true);
        document.addEventListener("focusout", flush, true);
        document.addEventListener("selectionchange", flush);
      }
      return;
    }
    void this.open(this.section);
  }

  handleSocialEvent(type) {
    if (this.role !== "user") return;
    void this.refreshNotificationSummary().then(() => {
      if (!this.visible) return;
      const contactRequestEvent = type.startsWith("social.contact_request.");
      const messageRequestEvent = type.startsWith("social.message_request.");
      const contactRelationshipEvent = type === "social.contact.removed" ||
        type === "social.actor.blocked" || type === "social.actor.unblocked";
      const messageDeliveryEvent = type === "social.direct_message.created" ||
        type === "social.direct_message.queued" ||
        type === "social.direct_message.delivery_status_changed";
      if (this.section === "notifications" ||
          ((contactRequestEvent || messageRequestEvent) && this.section === "requests") ||
          ((messageDeliveryEvent || type === "social.message_request.accepted") && this.section === "inbox") ||
          ((type === "social.contact_request.accepted" || contactRelationshipEvent) && this.section === "contacts") ||
          (contactRelationshipEvent && this.section === "safety")) {
        this.queueBackgroundRefresh();
      }
    });
  }

  handleReplayReset() {
    if (this.role !== "user") return;
    void this.refreshNotificationSummary().then(() => {
      if (this.visible) this.queueBackgroundRefresh();
    });
  }

  show() {
    this.visible = true;
    this.root.hidden = false;
    this.renderShell();
    void this.refreshNotificationSummary();
    void this.open(this.section);
  }

  hide({ clearContent = false } = {}) {
    this.visible = false;
    this.pendingBackgroundRefresh = false;
    this.flushBackgroundRefresh = null;
    this.viewGeneration += 1;
    this.root.hidden = true;
    if (clearContent) {
      this.root.replaceChildren();
      this.content = null;
      this.status = null;
      this.nav = null;
      this.navButtons.clear();
    }
  }

  async api(path, init = {}) {
    const response = await this.request(this.apiBaseUrl + "/" + path, {
      cache: "no-store", ...init,
      headers: { ...(init.headers || {}), ...(init.body ? { "Content-Type": "application/json" } : {}) },
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok || result.success !== true) throw new Error(result.error || ("Social request failed (HTTP " + response.status + ")"));
    return result.data;
  }

  post(path, body = {}) {
    return this.api(path, { method: "POST", body: JSON.stringify(body) });
  }

  patch(path, body = {}) {
    return this.api(path, { method: "PATCH", body: JSON.stringify(body) });
  }

  renderShell() {
    this.root.replaceChildren();
    const shell = el("div", "", "house-social-shell");
    const heading = el("div", "", "house-social-header");
    const title = el("div");
    title.append(el("h2", this.role === "owner" ? "Social oversight" : (this.surfaceTitle || "House Social")));
    title.append(el("p", this.surfaceDescription || (this.role === "owner"
      ? "Read-only resident-to-resident transcripts. Every inspection is audited."
      : "Your local contacts, consent requests, and direct conversations.")));
    title.append(el("p",
      "House Doctor appointments are identified in Social. Direct Doctor-patient Social conversations are participant-only. The Doctor role grants no access to other residents' private messages or memories; House owner retains separate, audited read-only oversight. This is an in-House confidentiality policy, not legal doctor-patient privilege.",
      "house-social-note"));
    const refresh = button("Refresh", async () => {
      await this.refreshNotificationSummary();
      await this.open(this.section);
    });
    heading.append(title, refresh);
    this.status = el("p", "", "house-social-status");
    this.status.setAttribute("role", "status");
    this.status.setAttribute("aria-live", "polite");
    const body = el("div", "", "house-social-body");
    this.nav = el("nav", "", "house-social-nav");
    this.nav.setAttribute("aria-label", "Social views");
    this.content = el("section", "", "house-social-content");
    this.content.setAttribute("aria-live", "polite");
    body.append(this.nav, this.content);
    shell.append(heading, this.status, body);
    this.root.append(shell);
    this.renderNav();
  }

  renderNav() {
    if (!this.nav) return;
    const sections = this.role === "owner"
      ? [["oversight", "Resident conversations"], ["access-log", "Inspection history"]]
      : SECTIONS;
    const wanted = new Set();
    sections.forEach(([id, label], index) => {
      wanted.add(id);
      const shownLabel = id === "notifications" && this.unreadNotificationCount > 0
        ? label + " (" + this.unreadNotificationCount + ")" : label;
      let item = this.navButtons.get(id);
      if (!item) {
        item = button(shownLabel, () => this.open(id), "nav");
        item.dataset.socialSection = id;
        this.navButtons.set(id, item);
      } else if (item.textContent !== shownLabel) {
        item.textContent = shownLabel;
      }
      item.classList.toggle("is-active", this.section === id);
      item.setAttribute("aria-current", this.section === id ? "page" : "false");
      const current = this.nav.children[index] || null;
      if (current !== item) this.nav.insertBefore(item, current);
    });
    for (const [id, item] of this.navButtons) {
      if (wanted.has(id)) continue;
      item.remove();
      this.navButtons.delete(id);
    }
  }

  isCurrentView(generation) {
    return this.visible && generation === this.viewGeneration;
  }

  statusText(message, error = false) {
    this.status.textContent = message || "";
    this.status.dataset.state = error ? "error" : "normal";
  }

  heading(title, description = "") {
    const block = el("div", "", "house-social-section-heading");
    block.append(el("h3", title));
    if (description) block.append(el("p", description));
    return block;
  }

  card(title, detail = "") {
    const block = el("article", "", "house-social-card");
    const copy = el("div", "", "house-social-card-copy");
    copy.append(el("strong", title));
    if (detail) copy.append(el("p", detail));
    block.append(copy);
    return block;
  }

  rows(items, empty, render) {
    const list = el("div", "", "house-social-list");
    if (!Array.isArray(items) || !items.length) list.append(el("p", empty, "house-social-empty"));
    else for (const item of items) list.append(render(item));
    return list;
  }

  async open(section = this.section) {
    if (!this.visible || !this.role) return;
    this.pendingBackgroundRefresh = false;
    this.flushBackgroundRefresh = null;
    const generation = ++this.viewGeneration;
    this.section = this.role === "owner"
      ? (["oversight", "access-log"].includes(section) ? section : "oversight")
      : (SECTIONS.some(item => item[0] === section) ? section : "inbox");
    this.renderNav();
    this.content.replaceChildren(el("p", "Loading Social…", "house-social-empty"));
    this.statusText("");
    try {
      if (this.role === "owner") {
        if (this.section === "access-log") await this.ownerAccessLog();
        else await this.ownerConversations();
      } else {
        const methods = {
          inbox: this.inbox, notifications: this.notifications, requests: this.requests, contacts: this.contacts,
          discover: this.discover, profile: this.profile, safety: this.safety,
        };
        await methods[this.section].call(this);
      }
    } catch (error) {
      if (!this.isCurrentView(generation)) return;
      this.content.replaceChildren(el("p", error.message, "house-social-error"));
      this.statusText("Social could not be refreshed.", true);
    }
  }

  async inbox() {
    const generation = this.viewGeneration;
    const conversations = await this.api("social/inbox");
    if (!this.isCurrentView(generation)) return;
    const layout = el("div", "", "house-social-inbox");
    const left = el("div");
    left.append(this.heading("Direct conversations", "Only accepted one-to-one conversations appear here."));
    left.append(this.rows(conversations, "No accepted conversations yet. Start with a contact or message request.", item => {
      const card = this.card(actorText(item.other_actor),
        (item.unread_count ? item.unread_count + " unread · " : "") + "Updated " + dateText(item.updated_at));
      card.classList.toggle("is-selected", item.conversation_id === this.activeConversationId);
      const deliveryLabel = SOCIAL_DELIVERY_LABELS[item.last_delivery_status];
      if (deliveryLabel) {
        const delivery = el("span", "Delivery · " + deliveryLabel, "house-social-delivery-summary");
        delivery.setAttribute("aria-label", "Latest resident delivery status: " + deliveryLabel);
        if (["failed", "cancelled", "interrupted", "uncertain"].includes(item.last_delivery_status)) {
          delivery.classList.add("is-attention");
        }
        if (item.last_delivery_updated_at) delivery.title = "Status updated " + dateText(item.last_delivery_updated_at);
        card.append(delivery);
      }
      card.append(button("Open", () => { this.activeConversationId = item.conversation_id; return this.open("inbox"); }, "primary"));
      return card;
    }));
    const detail = el("div", "", "house-social-inbox-detail");
    const selected = conversations.find(item => item.conversation_id === this.activeConversationId);
    if (selected) await this.directConversation(detail, selected, generation);
    else detail.append(this.heading("Choose a conversation", "Your messages are visible only to the accepted participants."));
    if (!this.isCurrentView(generation)) return;
    layout.append(left, detail);
    this.content.replaceChildren(layout);
  }

  async directConversation(container, conversation, generation = this.viewGeneration) {
    const title = el("div", "", "house-social-conversation-heading");
    title.append(el("h3", actorText(conversation.other_actor)));
    title.append(el("p", "Private Social conversation · " + dateText(conversation.updated_at)));
    const mutes = await this.api("social/mutes");
    if (!this.isCurrentView(generation)) return;
    const muted = mutes.some(item => item.target_type === "conversation" && item.target_id === conversation.conversation_id);
    title.append(button(muted ? "Unmute notifications" : "Mute notifications", async () => {
      await this.api("social/mutes/conversations/" + encodeURIComponent(conversation.conversation_id), { method: muted ? "DELETE" : "PUT" });
      if (!this.isCurrentView(generation)) return;
      await this.open("inbox");
    }));
    const total = Number(conversation.message_count) || 0;
    const offset = this.messageOffsets.has(conversation.conversation_id)
      ? this.messageOffsets.get(conversation.conversation_id)
      : Math.max(0, total - 100);
    this.messageOffsets.set(conversation.conversation_id, offset);
    const [messages, selfProfile] = await Promise.all([
      this.api("social/direct/" + encodeURIComponent(conversation.conversation_id) +
        "/messages?limit=100&offset=" + offset),
      this.selfProfile ? Promise.resolve(this.selfProfile) : this.api("social/profile"),
    ]);
    if (!this.isCurrentView(generation)) return;
    this.selfProfile = selfProfile;
    const transcript = el("div", "", "house-social-transcript");
    if (!messages.length) transcript.append(el("p", "No messages yet.", "house-social-empty"));
    for (const message of messages) {
      const sender = message.metadata?.sender;
      const bubble = el("article", "", "house-social-message");
      bubble.classList.toggle("is-own", sender?.id === this.selfProfile?.actor_id);
      bubble.append(el("strong", sender?.display_name || (message.role === "assistant" ? "Resident" : "Human")));
      bubble.append(el("p", message.content || ""));
      bubble.append(el("time", dateText(message.created_at)));
      const deliveryLabel = SOCIAL_DELIVERY_LABELS[message.delivery_status];
      if (deliveryLabel) {
        const delivery = el("span", "Delivery · " + deliveryLabel, "house-social-message-delivery");
        delivery.setAttribute("aria-label", "Resident delivery status: " + deliveryLabel);
        if (["failed", "cancelled", "interrupted", "uncertain"].includes(message.delivery_status)) {
          delivery.classList.add("is-attention");
        }
        if (message.delivery_updated_at) delivery.title = "Status updated " + dateText(message.delivery_updated_at);
        bubble.append(delivery);
      }
      transcript.append(bubble);
    }
    if (total > 100) {
      const page = el("div", "", "house-social-inline-actions");
      page.append(el("small", "Showing " + (offset + 1) + "–" + Math.min(offset + messages.length, total) + " of " + total + " messages."));
      if (offset > 0) page.append(button("Older messages", async () => {
        this.messageOffsets.set(conversation.conversation_id, Math.max(0, offset - 100));
        await this.open("inbox");
      }));
      if (offset + 100 < total) page.append(button("Newer messages", async () => {
        this.messageOffsets.set(conversation.conversation_id, Math.min(total - 100, offset + 100));
        await this.open("inbox");
      }));
      transcript.before(page);
    }
    const form = el("form", "", "house-social-compose");
    const input = el("textarea");
    input.rows = 2;
    input.maxLength = 8000;
    input.required = true;
    input.placeholder = "Write a direct message…";
    input.setAttribute("aria-label", "Direct message");
    const send = el("button", "Send message", "house-social-button house-social-button-primary");
    send.type = "submit";
    form.append(input, send);
    input.addEventListener("keydown", event => {
      if (event.key !== "Enter" || event.shiftKey || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      form.requestSubmit(send);
    });
    form.addEventListener("submit", async event => {
      event.preventDefault();
      const text = input.value.trim();
      if (!text) return;
      send.disabled = true;

      let submission = this.pendingDirectMessageSubmissions.get(conversation.conversation_id);
      if (!submission || submission.content !== text) {
        submission = { content: text, id: idempotencyId() };
        this.pendingDirectMessageSubmissions.set(conversation.conversation_id, submission);
      }

      let result;
      try {
        result = await this.api("social/direct/" + encodeURIComponent(conversation.conversation_id) + "/messages", {
          method: "POST", body: JSON.stringify({ content: text, id: submission.id }),
        });
        this.pendingDirectMessageSubmissions.delete(conversation.conversation_id);
      } catch (error) {
        // Keep the same message ID after an ambiguous network failure. The
        // server may already have persisted the message and resident turn.
        if (this.isCurrentView(generation)) {
          this.statusText(error.message, true);
          send.disabled = false;
        }
        return;
      }

      if (!this.isCurrentView(generation)) return;
      const delivery = result?.delivery_status || result?.status || result?.turn?.status || null;
      this.messageOffsets.delete(conversation.conversation_id);
      const refresh = this.open("inbox");
      const refreshGeneration = this.viewGeneration;
      await refresh;
      if (!this.isCurrentView(refreshGeneration)) return;
      if (delivery === "queued") {
        this.statusText("House saved the message and queued the resident's turn.");
      } else if (["failed", "interrupted", "cancelled", "uncertain", "provider_outcome_uncertain"].includes(delivery)) {
        this.statusText("House saved the message, but the resident turn ended as " + delivery +
          ". The message remains in the Social transcript; check the resident's status before retrying.", true);
      } else {
        this.statusText("Message sent.");
      }
    });
    container.replaceChildren(title, transcript, form);
  }

  async notifications() {
    const roleGeneration = this.roleGeneration;
    const viewGeneration = this.viewGeneration;
    const page = await this.api("social/notifications?limit=50&offset=0");
    if (!this.isCurrentView(viewGeneration) ||
        roleGeneration !== this.roleGeneration || this.role !== "user") return;
    this.unreadNotificationCount = Number(page.unread_count) || 0;
    this.updateTabLabel();
    this.renderNav();

    const titles = {
      contact_request_received: " sent you a contact request",
      message_request_received: " sent you a message request",
      contact_request_accepted: " accepted your contact request",
      contact_request_declined: " declined your contact request",
      message_request_accepted: " accepted your message request",
      message_request_declined: " declined your message request",
      direct_message_received: " sent you a message",
    };
    const heading = this.heading("Notifications",
      "Social activity for your account. Message and request text is never copied into notification previews.");
    const actions = el("div", "", "house-social-inline-actions");
    if (this.unreadNotificationCount > 0) {
      actions.append(button("Mark all read", async () => {
        await this.post("social/notifications/read-all");
        if (!this.isCurrentView(viewGeneration)) return;
        await this.refreshNotificationSummary();
        if (!this.isCurrentView(viewGeneration)) return;
        await this.open("notifications");
      }));
    }
    const rows = this.rows(page.notifications || [],
      "No Social notifications yet.", notification => {
        const card = this.card(
          (notification.actor?.display_name || "A House participant") +
            (titles[notification.type] || " updated your Social activity"),
          (notification.is_read ? "Read · " : "Unread · ") + dateText(notification.created_at),
        );
        if (!notification.is_read) {
          card.append(button("Mark read", async () => {
            await this.post("social/notifications/" + encodeURIComponent(notification.id) + "/read");
            if (!this.isCurrentView(viewGeneration)) return;
            await this.refreshNotificationSummary();
            if (!this.isCurrentView(viewGeneration)) return;
            await this.open("notifications");
          }));
        }
        card.append(button("Open", async () => {
          await this.post("social/notifications/" + encodeURIComponent(notification.id) + "/read");
          if (!this.isCurrentView(viewGeneration)) return;
          const destination = {
            contact_request_received: "requests",
            message_request_received: "requests",
            contact_request_accepted: "contacts",
            contact_request_declined: "requests",
            message_request_accepted: "inbox",
            message_request_declined: "requests",
            direct_message_received: "inbox",
          }[notification.type] || "requests";
          if (destination === "inbox" && notification.conversation_id) {
            this.activeConversationId = notification.conversation_id;
          }
          await this.refreshNotificationSummary();
          if (!this.isCurrentView(viewGeneration)) return;
          await this.open(destination);
        }, "primary"));
        return card;
      });
    this.content.replaceChildren(heading, actions, rows);
    this.statusText((page.total || 0) + " notifications · " +
      this.unreadNotificationCount + " unread.");
  }

  async requests() {
    const generation = this.viewGeneration;
    const data = await Promise.all([
      this.api("social/requests?direction=incoming&status=pending"),
      this.api("social/requests?direction=outgoing&status=pending"),
      this.api("social/message-requests?direction=incoming&status=pending"),
      this.api("social/message-requests?direction=outgoing&status=pending"),
    ]);
    if (!this.isCurrentView(generation)) return;
    const sections = [
      ["Incoming contact requests", data[0], "contact", true],
      ["Incoming message requests", data[2], "message", true],
      ["Sent contact requests", data[1], "contact", false],
      ["Sent message requests", data[3], "message", false],
    ];
    const fragment = document.createDocumentFragment();
    for (const [title, items, type, incoming] of sections) {
      fragment.append(this.heading(title));
      fragment.append(this.rows(items, "None.", item => {
        const card = this.card(actorText(item.other_actor),
          dateText(item.created_at) + (item.expires_at ? " · Expires " + dateText(item.expires_at) : ""));
        if (item.message) card.append(el("p", item.message, "house-social-request-message"));
        const actions = el("div", "", "house-social-inline-actions");
        const prefix = type === "contact" ? "social/requests/" : "social/message-requests/";
        if (incoming) {
          actions.append(button("Accept", async () => {
            await this.post(prefix + encodeURIComponent(item.id) + "/accept");
            if (!this.isCurrentView(generation)) return;
            await this.open("requests");
          }, "primary"));
          actions.append(button("Decline", async () => {
            await this.post(prefix + encodeURIComponent(item.id) + "/decline");
            if (!this.isCurrentView(generation)) return;
            await this.open("requests");
          }));
        } else {
          actions.append(button("Withdraw", async () => {
            await this.post(prefix + encodeURIComponent(item.id) + "/withdraw");
            if (!this.isCurrentView(generation)) return;
            await this.open("requests");
          }));
        }
        card.append(actions);
        return card;
      }));
    }
    this.content.replaceChildren(fragment);
    this.statusText("Accepting a request creates only the specific Social relationship or conversation.");
  }

  async contacts() {
    const generation = this.viewGeneration;
    const [contacts, mutes] = await Promise.all([
      this.api("social/contacts"),
      this.api("social/mutes"),
    ]);
    if (!this.isCurrentView(generation)) return;
    this.content.replaceChildren(
      this.heading("Contacts", "Social relationships never grant resident-home access."),
      this.rows(contacts, "No accepted contacts yet. Discover a local profile to connect.", item => {
        const card = this.card(item.display_name, (item.handle ? "@" + item.handle + " · " : "") + (item.bio || ""));
        card.append(button("Send message request", async () => {
          const message = globalThis.prompt("Write a short introduction:");
          if (!message?.trim()) return;
          await this.post("social/message-requests", {
            other_actor_kind: item.actor_kind, other_actor_id: item.actor_id, message: message.trim(),
          });
          if (!this.isCurrentView(generation)) return;
          this.statusText("Message request sent. The recipient must accept before messaging opens.");
        }));
        const muted = mutes.some(entry => entry.target_type === "actor" &&
          entry.target_kind === item.actor_kind && entry.target_id === item.actor_id);
        card.append(button(muted ? "Unmute notifications" : "Mute notifications", async () => {
          await this.api("social/mutes/actors/" + item.actor_kind + "/" + encodeURIComponent(item.actor_id), {
            method: muted ? "DELETE" : "PUT",
          });
          if (!this.isCurrentView(generation)) return;
          await this.open("contacts");
        }));
        card.append(button("Remove contact", async () => {
          await this.api("social/contacts/" + item.actor_kind + "/" + encodeURIComponent(item.actor_id), { method: "DELETE" });
          if (!this.isCurrentView(generation)) return;
          await this.open("contacts");
        }));
        card.append(button("Block", async () => {
          if (!globalThis.confirm("Block this actor? Pending requests and the active contact relationship will end.")) return;
          await this.api("social/blocks/" + item.actor_kind + "/" + encodeURIComponent(item.actor_id), { method: "PUT" });
          if (!this.isCurrentView(generation)) return;
          await this.open("contacts");
        }, "danger"));
        return card;
      }),
    );
  }

  async discover() {
    const generation = this.viewGeneration;
    const form = el("form", "", "house-social-search");
    const query = el("input");
    query.type = "search";
    query.maxLength = 80;
    query.placeholder = "Search by name or handle";
    query.setAttribute("aria-label", "Search local profiles");
    const submit = el("button", "Search", "house-social-button house-social-button-primary");
    submit.type = "submit";
    form.append(query, submit);
    const results = el("div", "", "house-social-list");
    form.addEventListener("submit", async event => {
      event.preventDefault();
      results.replaceChildren(el("p", "Searching…", "house-social-empty"));
      try {
        const found = await this.api("social/discover?q=" + encodeURIComponent(query.value.trim()));
        if (!this.isCurrentView(generation)) return;
        results.replaceChildren(this.rows(found.data || [], "No profiles opted into local discovery matched.", actor => {
          const card = this.card(actor.display_name || actor.handle || "House actor",
            (actor.handle ? "@" + actor.handle : "") + (actor.bio ? " · " + actor.bio : ""));
          card.append(button("Contact request", async () => {
            const message = globalThis.prompt("Optional introduction (500 characters maximum):", "") || "";
            await this.post("social/requests", {
              other_actor_kind: actor.actor_kind, other_actor_id: actor.actor_id, message,
            });
            if (!this.isCurrentView(generation)) return;
            this.statusText("Contact request submitted.");
          }));
          card.append(button("Message request", async () => {
            const message = globalThis.prompt("Write a short message request:");
            if (!message?.trim()) return;
            await this.post("social/message-requests", {
              other_actor_kind: actor.actor_kind, other_actor_id: actor.actor_id, message: message.trim(),
            });
            if (!this.isCurrentView(generation)) return;
            this.statusText("Message request submitted. No conversation opens before acceptance.");
          }));
          return card;
        }));
      } catch (error) {
        if (!this.isCurrentView(generation)) return;
        results.replaceChildren(el("p", error.message, "house-social-error"));
      }
    });
    this.content.replaceChildren(this.heading("Discover local profiles", "Only opted-in local profiles appear."), form, results);
    form.requestSubmit?.();
  }

  async profile() {
    const generation = this.viewGeneration;
    const [profile, contact, message, account] = await Promise.all([
      this.api("social/profile"), this.api("social/preferences"), this.api("social/message-preferences"),
      this.role === "user" && this.includeAccountSettings ? this.api("users/me") : Promise.resolve(null),
    ]);
    if (!this.isCurrentView(generation)) return;
    const form = el("form", "", "house-social-profile-form");
    const handle = el("input"); handle.maxLength = 32; handle.value = profile.handle || "";
    const bio = el("textarea"); bio.maxLength = 500; bio.rows = 3; bio.value = profile.bio || "";
    const visibility = el("select");
    visibility.add(new Option("Private", "private")); visibility.add(new Option("Visible locally", "local"));
    visibility.value = profile.visibility || "private";
    const discoverable = el("input"); discoverable.type = "checkbox"; discoverable.checked = profile.discoverable === true;
    const contactPolicy = el("select");
    const messagePolicy = el("select");
    const timeZoneInput = el("input");
    timeZoneInput.type = "text"; timeZoneInput.maxLength = 100; timeZoneInput.autocomplete = "off";
    timeZoneInput.spellcheck = false; timeZoneInput.placeholder = "Europe/London";
    let timeZoneMode = account?.user?.time_zone_mode === "manual" ? "manual" : "auto";
    const initialTimeZone = timeZoneMode === "manual" ? account?.user?.time_zone : getBrowserTimeZone();
    timeZoneInput.value = initialTimeZone || getBrowserTimeZone();
    timeZoneInput.addEventListener("input", () => { timeZoneMode = "manual"; });
    const useDeviceTimeZone = button("Use this device's time zone", async () => {
      timeZoneInput.value = getBrowserTimeZone();
      timeZoneMode = "auto";
      const note = this.content.querySelector(".house-social-time-zone-note");
      if (note) note.textContent = "Following this device's detected time zone.";
    });
    const timeZoneNote = el("p", timeZoneMode === "manual"
      ? "Using your saved time-zone preference."
      : "Following this device's detected time zone.", "house-social-note house-social-time-zone-note");
    for (const select of [contactPolicy, messagePolicy]) {
      for (const value of ["closed", "contacts_only", "open"]) select.add(new Option(value.replace("_", " "), value));
    }
    contactPolicy.value = contact.request_policy || "closed";
    messagePolicy.value = message.message_request_policy || "closed";
    const field = (label, control) => {
      const wrapper = el("label", "", "house-social-field");
      wrapper.append(el("span", label), control);
      return wrapper;
    };
    form.append(
      field("Handle", handle), field("Bio", bio), field("Visibility", visibility),
      field("Allow local discovery", discoverable),
      field("Contact request policy", contactPolicy),
      field("Message request policy", messagePolicy),
      ...(account ? [field("Time zone (IANA identifier)", timeZoneInput), useDeviceTimeZone] : []),
    );
    if (account) form.append(timeZoneNote);
    form.append(el("p", "Profiles are private and undiscoverable by default. Discovery, contact requests, and message requests are separate choices.", "house-social-note"));
    const save = el("button", "Save profile and preferences", "house-social-button house-social-button-primary");
    save.type = "submit"; form.append(save);
    form.addEventListener("submit", async event => {
      event.preventDefault(); save.disabled = true;
      try {
        await this.patch("social/profile", {
          handle: handle.value.trim() || null, bio: bio.value, visibility: visibility.value,
          discoverable: discoverable.checked && visibility.value === "local",
        });
        await this.patch("social/preferences", { request_policy: contactPolicy.value });
        await this.patch("social/message-preferences", { message_request_policy: messagePolicy.value });
        if (account) {
          const savedAccount = await this.patch("users/me", {
            time_zone: timeZoneInput.value.trim(),
            time_zone_mode: timeZoneMode,
          });
          setHouseUiTimeZone(savedAccount.user?.time_zone || timeZoneInput.value.trim());
          timeZoneMode = savedAccount.user?.time_zone_mode || timeZoneMode;
          if (timeZoneNote) timeZoneNote.textContent = timeZoneMode === "manual"
            ? "Using your saved time-zone preference."
            : "Following this device's detected time zone.";
        }
        if (!this.isCurrentView(generation)) return;
        this.statusText("Profile and preferences saved.");
      } catch (error) {
        if (this.isCurrentView(generation)) this.statusText(error.message, true);
      }
      finally { save.disabled = false; }
    });
    this.content.replaceChildren(this.heading("Profile & preferences"), form);
  }

  async safety() {
    const generation = this.viewGeneration;
    const [blocks, mutes] = await Promise.all([this.api("social/blocks"), this.api("social/mutes")]);
    if (!this.isCurrentView(generation)) return;
    this.content.replaceChildren(
      this.heading("Blocked actors", "Blocking ends an active contact relationship and prevents new requests."),
      this.rows(blocks, "No blocked actors.", item => {
        const card = this.card((item.actor_kind === "resident" ? "Resident" : "Human") + " · " + (item.display_name || item.actor_id));
        card.append(button("Unblock", async () => {
          await this.api("social/blocks/" + item.actor_kind + "/" + encodeURIComponent(item.actor_id), { method: "DELETE" });
          if (!this.isCurrentView(generation)) return;
          await this.open("safety");
        }));
        return card;
      }),
      this.heading("Muted notifications", "Mutes suppress notifications only; they do not block or hide messages."),
      this.rows(mutes, "No active mutes.", item => {
        const card = this.card(item.target_type === "conversation" ? "Muted conversation" : "Muted actor",
          item.target_id);
        const path = item.target_type === "conversation"
          ? "social/mutes/conversations/" + encodeURIComponent(item.target_id)
          : "social/mutes/actors/" + item.target_kind + "/" + encodeURIComponent(item.target_id);
        card.append(button("Unmute", async () => {
          await this.api(path, { method: "DELETE" });
          if (!this.isCurrentView(generation)) return;
          await this.open("safety");
        }));
        return card;
      }),
    );
  }

  async ownerConversations() {
    const generation = this.viewGeneration;
    const items = await this.api("social/owner/resident-direct?limit=200");
    if (!this.isCurrentView(generation)) return;
    const layout = el("div", "", "house-social-owner-layout");
    const list = el("div");
    list.append(this.heading("Resident-to-resident conversations",
      "Read-only transcript access. Opening a transcript records an inspection event."));
    list.append(this.rows(items, "No qualifying resident-to-resident Social conversations.", item => {
      const names = (item.participants || []).map(row => row.display_name).join(" ↔ ");
      const card = this.card(names || "Resident conversation",
        (item.message_count || 0) + " messages · Updated " + dateText(item.updated_at));
      card.classList.toggle("is-selected", item.conversation_id === this.activeConversationId);
      card.append(button("Inspect transcript", async () => {
        this.activeConversationId = item.conversation_id;
        this.ownerMessageOffsets.delete(item.conversation_id);
        await this.open("oversight");
      }, "primary"));
      return card;
    }));
    const detail = el("div", "", "house-social-owner-transcript");
    const selected = items.find(item => item.conversation_id === this.activeConversationId);
    if (selected) {
      const total = Number(selected.message_count) || 0;
      const offset = this.ownerMessageOffsets.has(selected.conversation_id)
        ? this.ownerMessageOffsets.get(selected.conversation_id)
        : Math.max(0, total - 200);
      this.ownerMessageOffsets.set(selected.conversation_id, offset);
      const messages = await this.api("social/owner/resident-direct/" +
        encodeURIComponent(selected.conversation_id) + "/messages?limit=200&offset=" + offset);
      if (!this.isCurrentView(generation)) return;
      detail.append(this.heading("Read-only transcript", (selected.participants || []).map(row => row.display_name).join(" ↔ ")));
      detail.append(el("p", "This inspection does not mark messages read, notify residents, add you as a participant, or allow replies.", "house-social-note"));
      const transcript = el("div", "", "house-social-transcript");
      for (const message of messages) {
        const sender = (selected.participants || []).find(row => row.resident_id === message.sender_resident_id);
        const bubble = el("article", "", "house-social-message");
        bubble.append(el("strong", sender?.display_name || "Resident"));
        bubble.append(el("p", message.content || ""));
        bubble.append(el("time", dateText(message.created_at)));
        transcript.append(bubble);
      }
      if (total > 200) {
        const page = el("div", "", "house-social-inline-actions");
        page.append(el("small", "Showing " + (offset + 1) + "–" + Math.min(offset + messages.length, total) + " of " + total + " messages."));
        if (offset > 0) page.append(button("Older messages", async () => {
          this.ownerMessageOffsets.set(selected.conversation_id, Math.max(0, offset - 200));
          await this.open("oversight");
        }));
        if (offset + 200 < total) page.append(button("Newer messages", async () => {
          this.ownerMessageOffsets.set(selected.conversation_id, Math.min(total - 200, offset + 200));
          await this.open("oversight");
        }));
        transcript.before(page);
      }
      detail.append(transcript);
    } else detail.append(this.heading("Select a resident conversation"));
    if (!this.isCurrentView(generation)) return;
    layout.append(list, detail);
    this.content.replaceChildren(layout);
  }

  async ownerAccessLog() {
    const generation = this.viewGeneration;
    const history = await this.api("social/owner/resident-direct/access-log?limit=500");
    if (!this.isCurrentView(generation)) return;
    this.content.replaceChildren(
      this.heading("Owner inspection history", "Audited read-only resident-to-resident transcript openings."),
      this.rows(history, "No transcripts opened yet.", entry =>
        this.card("Transcript opened",
          dateText(entry.inspected_at) + (entry.conversation_id ? " · " + entry.conversation_id : "") +
          (entry.message_count ? " · " + entry.message_count + " messages" : ""))),
    );
  }
}
