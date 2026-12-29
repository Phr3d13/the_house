import test from "node:test";
import assert from "node:assert/strict";
import { mountCommonRoomWorkspace } from "../src/ui/common-room.js";

class FakeElement {
  constructor(tagName, ownerDocument) {
    this.tagName = String(tagName).toUpperCase();
    this.ownerDocument = ownerDocument;
    this.children = [];
    this.parentNode = null;
    this.attributes = new Map();
    this.listeners = new Map();
    this.dataset = {};
    this.style = {};
    this.className = "";
    this.id = "";
    this.hidden = false;
    this.disabled = false;
    this.open = false;
    this.value = "";
    this.scrollTop = 0;
    this.scrollHeight = 0;
    this._text = "";
  }

  get textContent() {
    return this._text + this.children.map(child => child.textContent).join("");
  }

  set textContent(value) {
    this.replaceChildren();
    this._text = String(value ?? "");
  }

  get classList() {
    const element = this;
    return {
      add(...names) {
        const values = new Set(element.className.split(/\s+/).filter(Boolean));
        for (const name of names) values.add(name);
        element.className = [...values].join(" ");
      },
      remove(...names) {
        const removed = new Set(names);
        element.className = element.className.split(/\s+/).filter(name => name && !removed.has(name)).join(" ");
      },
      contains(name) {
        return element.className.split(/\s+/).includes(name);
      },
      toggle(name, force) {
        const shouldAdd = force === undefined ? !this.contains(name) : Boolean(force);
        if (shouldAdd) this.add(name);
        else this.remove(name);
        return shouldAdd;
      },
    };
  }

  append(...nodes) {
    for (const node of nodes) {
      if (node === null || node === undefined) continue;
      if (typeof node === "string" || typeof node === "number") {
        this._text += String(node);
        continue;
      }
      node.remove?.();
      node.parentNode = this;
      this.children.push(node);
    }
  }

  appendChild(node) {
    this.append(node);
    return node;
  }

  replaceChildren(...nodes) {
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    this._text = "";
    this.append(...nodes);
  }

  remove() {
    if (!this.parentNode) return;
    this.parentNode.children = this.parentNode.children.filter(child => child !== this);
    this.parentNode = null;
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
    if (name === "id") this.id = String(value);
    if (name === "class") this.className = String(value);
  }

  getAttribute(name) {
    return this.attributes.get(name) ?? null;
  }

  removeAttribute(name) {
    this.attributes.delete(name);
  }

  addEventListener(type, listener, options = {}) {
    const entries = this.listeners.get(type) || [];
    entries.push({ listener, once: Boolean(options?.once) });
    this.listeners.set(type, entries);
  }

  dispatchEvent(event) {
    const normalized = {
      ...event,
      type: event.type,
      target: event.target || this,
      currentTarget: this,
      defaultPrevented: Boolean(event.defaultPrevented),
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() {},
    };
    const entries = [...(this.listeners.get(normalized.type) || [])];
    for (const entry of entries) entry.listener(normalized);
    this.listeners.set(normalized.type, entries.filter(entry => !entry.once));
    return !normalized.defaultPrevented;
  }

  click() {
    if (this.disabled) return;
    this.dispatchEvent({ type: "click" });
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }

  querySelectorAll(selector) {
    const matches = [];
    const normalized = selector.toLowerCase();
    const visit = node => {
      for (const child of node.children) {
        const tagMatches = /^[a-z][a-z0-9-]*$/i.test(selector) && child.tagName.toLowerCase() === normalized;
        const idMatches = selector.startsWith("#") && child.id === selector.slice(1);
        const attributeMatches = selector.startsWith("[") &&
          [...child.attributes.keys()].some(name => selector.includes(name));
        if (tagMatches || idMatches || attributeMatches) matches.push(child);
        visit(child);
      }
    };
    visit(this);
    return matches;
  }

  contains(candidate) {
    if (candidate === this) return true;
    return this.children.some(child => child.contains(candidate));
  }

  focus() {
    this.ownerDocument.activeElement = this;
  }

  showModal() {
    this.open = true;
    this.ownerDocument.activeElement = this;
  }

  close() {
    if (!this.open) return;
    this.open = false;
    this.dispatchEvent({ type: "close" });
  }

  getClientRects() {
    return this.hidden ? [] : [{}];
  }
}

class FakeDocument {
  constructor() {
    this.activeElement = null;
    this.body = new FakeElement("body", this);
  }

  createElement(tagName) {
    return new FakeElement(tagName, this);
  }

  getElementById(id) {
    return this.body.querySelector("#" + id);
  }
}

function findByText(root, tagName, text) {
  if (root.tagName === tagName && root.textContent.trim() === text) return root;
  for (const child of root.children) {
    const match = findByText(child, tagName, text);
    if (match) return match;
  }
  return null;
}

async function drainUiTasks() {
  for (let index = 0; index < 8; index += 1) {
    await new Promise(resolve => setTimeout(resolve, 0));
  }
}

function makeWorkspace({
  decision = "accept",
  showConversation = false,
  messages = [],
  hiddenResidentIds = [],
  conversationParticipants = [],
} = {}) {
  const previousDocument = globalThis.document;
  const previousWindow = globalThis.window;
  const documentRef = new FakeDocument();
  globalThis.document = documentRef;
  globalThis.window = {
    location: {
      origin: "http://house.test",
      href: "http://house.test/?space=room-1",
      search: "?space=room-1",
    },
    history: {
      state: null,
      replaceState(_state, _title, url) { this.lastUrl = url; },
    },
    setInterval() { return 1; },
    clearInterval() {},
    confirm() { return true; },
  };

  const root = new FakeElement("main", documentRef);
  const rootNodes = new Map();
  root.querySelector = selector => {
    if (!selector.startsWith("#")) return null;
    const id = selector.slice(1);
    for (const node of rootNodes.values()) {
      if (node.id === id) return node;
      const descendant = node.querySelector(selector);
      if (descendant) return descendant;
    }
    if (!rootNodes.has(selector)) rootNodes.set(selector, new FakeElement("div", documentRef));
    return rootNodes.get(selector);
  };

  const conversation = {
    id: "conversation-1",
    title: "The invited discussion",
    summary: "The invited discussion",
    resident_id: "resident-1",
    is_primary: false,
    is_archived: false,
  };
  const invitation = {
    id: "invitation-1",
    conversation_id: conversation.id,
    room_id: "room-1",
    summary: conversation.title,
    invited_by_name: "Room host",
  };
  const memberRows = [
    {
      member_kind: "user",
      member_id: "house-owner",
      role: "admin",
      user: { id: "house-owner", display_name: "Owner participant" },
    },
    {
      member_kind: "user",
      member_id: "user-2",
      role: "member",
      user: { id: "user-2", display_name: "Friend Two" },
    },
    {
      member_kind: "resident",
      member_id: "resident-1",
      role: "member",
      resident: { id: "resident-1", name: "Resident One" },
    },
    {
      member_kind: "resident",
      member_id: "resident-2",
      role: "member",
      resident: { id: "resident-2", name: "Resident Two" },
    },
  ];
  const calls = [];
  let currentConversationParticipants = [...conversationParticipants];
  let roomConversationReads = 0;
  const request = async (url, init = {}) => {
    const parsed = new URL(url);
    const method = String(init.method || "GET").toUpperCase();
    const path = parsed.pathname.replace("/api/v1", "") + parsed.search;
    calls.push({ method, path });
    let data = {};
    if (method === "GET" && path === "/participant/rooms?type=commons") {
      data = [{
        id: "room-1",
        name: "Common Room",
        type: "commons",
        canonical_purpose: "common",
        owner_kind: "house",
        owner_id: "house-owner",
      }];
    } else if (method === "GET" && path === "/participant/rooms/room-1") {
      data = { id: "room-1", name: "Private room", type: "private", owner_kind: "user", owner_id: "house-owner" };
    } else if (method === "GET" && path === "/participant/rooms/room-1/members") {
      data = memberRows;
    } else if (method === "GET" && path === "/rooms/room-1/conversations") {
      roomConversationReads += 1;
      data = showConversation || roomConversationReads > 1 ? [conversation] : [];
    } else if (method === "GET" && path === "/rooms/room-1/management") {
      data = { members: memberRows };
    } else if (method === "GET" && path === "/conversations/invitations") {
      data = [invitation];
    } else if (method === "POST" && path === "/conversations/conversation-1/invitations/" + decision) {
      data = { id: invitation.id, status: decision === "accept" ? "accepted" : "declined" };
    } else if (method === "GET" && path === "/conversations/conversation-1/participants") {
      data = currentConversationParticipants;
    } else if (method === "POST" && path === "/conversations/conversation-1/invitations") {
      const body = JSON.parse(init.body || "{}");
      data = { id: "conversation-invitation-1", status: "pending", ...body };
      const participantKind = body.resident_id ? "resident" : "user";
      const participantId = body.resident_id || body.user_id;
      currentConversationParticipants.push({
        participant_kind: participantKind,
        participant_id: participantId,
        status: "pending",
        display_name: participantId,
      });
    } else if (method === "GET" && path === "/conversations/conversation-1/state?limit=100") {
      data = { messages };
    } else {
      throw new Error("Unexpected UI request: " + method + " " + path);
    }
    return {
      ok: true,
      status: 200,
      async json() { return { success: true, data }; },
    };
  };

  const workspace = mountCommonRoomWorkspace({
    root,
    request,
    apiBaseUrl: "http://house.test/api/v1",
    getAccessRole: () => "owner",
    getParticipantAvailable: () => true,
    getHiddenResidentIds: () => hiddenResidentIds,
  });

  return {
    documentRef,
    root,
    calls,
    workspace,
    restore() {
      globalThis.document = previousDocument;
      globalThis.window = previousWindow;
    },
  };
}

test("the owner People drawer omits residents hidden from the owner sidebar", async t => {
  const fixture = makeWorkspace({ hiddenResidentIds: ["resident-2"] });
  t.after(fixture.restore);
  fixture.workspace.setRoute("room", true, "room-1");
  await drainUiTasks();

  const people = fixture.root.querySelector("#houseSpacePeopleList");
  assert.ok(findByText(people, "STRONG", "Resident One"),
    "a resident who remains sidebar-visible is still listed");
  assert.equal(findByText(people, "STRONG", "Resident Two"), null,
    "a resident hidden from the owner sidebar is omitted from the new People drawer");
});

test("conversation invitation controls are visible and work in Common Room and Invite Only threads", async () => {
  for (const route of ["common-room", "room"]) {
    const fixture = makeWorkspace({
      showConversation: true,
      conversationParticipants: [
        {
          participant_kind: "user",
          participant_id: "house-owner",
          display_name: "Owner participant",
          status: "accepted",
          role: "owner",
        },
        {
          participant_kind: "resident",
          participant_id: "resident-1",
          display_name: "Resident One",
          status: "accepted",
          role: "owner",
        },
      ],
    });
    try {
      fixture.workspace.setRoute(route, true, route === "room" ? "room-1" : null);
      await drainUiTasks();

      const thread = fixture.root.querySelector("#houseSpaceMainContent");
      const inviteButton = findByText(thread, "BUTTON", "Invite to conversation");
      const participantDetails = thread.querySelector("details");
      assert.ok(inviteButton, route + " shows an explicit conversation invitation action");
      assert.ok(participantDetails, route + " has its conversation participant panel");
      assert.equal(participantDetails.open, false, "the participant list starts collapsed");
      assert.equal(
        participantDetails.querySelector("summary")?.textContent,
        "Conversation participants",
        "the disclosure is clearly scoped to the selected conversation",
      );
      inviteButton.click();
      assert.equal(participantDetails.open, true, route + " opens the participant panel");
      assert.equal(inviteButton.getAttribute("aria-expanded"), "true");
      const inviteForm = participantDetails.querySelector("form");
      const select = inviteForm?.querySelector("select");
      assert.ok(select, route + " exposes the invitee chooser");
      assert.ok(select.children.some(option => option.textContent === "Person · Friend Two"));
      assert.ok(select.children.some(option => option.textContent === "Resident · Resident Two"));

      select.value = "user:user-2";
      inviteForm.dispatchEvent({ type: "submit" });
      await drainUiTasks();
      assert.ok(
        fixture.calls.some(call => call.method === "POST" &&
          call.path === "/conversations/conversation-1/invitations"),
        route + " sends an invitation to the selected conversation, not the whole space",
      );
    } finally {
      fixture.restore();
    }
  }
});

test("linked owner participant accepts a room-conversation invitation from an Invite Only space", async t => {
  const fixture = makeWorkspace();
  t.after(fixture.restore);
  fixture.workspace.setRoute("room", true, "room-1");
  await drainUiTasks();

  const invitationButton = findByText(
    fixture.root.querySelector("#houseSpaceConversationList"),
    "BUTTON",
    "Conversation invitations",
  );
  assert.ok(invitationButton, "the linked human participant gets the invitation inbox control");

  invitationButton.click();
  await drainUiTasks();

  const dialog = fixture.documentRef.body.children.find(node => node.tagName === "DIALOG");
  assert.ok(dialog?.open, "the invitation inbox opens as a modal dialog");
  assert.equal(
    fixture.calls.some(call => call.path === "/conversations/conversation-1/state?limit=100"),
    false,
    "a pending invitation does not trigger transcript loading",
  );

  const accept = findByText(dialog, "BUTTON", "Accept");
  assert.ok(accept, "the pending invitation presents an explicit Accept action");
  accept.click();
  await drainUiTasks();

  assert.ok(
    fixture.calls.some(call => call.method === "POST" &&
      call.path === "/conversations/conversation-1/invitations/accept"),
    "acceptance is submitted through the conversation invitation endpoint",
  );
  assert.ok(
    fixture.calls.some(call => call.path === "/conversations/conversation-1/state?limit=100"),
    "the UI loads the transcript only after the invitation is accepted",
  );
  assert.equal(dialog.open, false, "accepting the current-room invitation closes the inbox");
  assert.ok(
    findByText(fixture.root.querySelector("#houseSpaceMainContent"), "H2", "The invited discussion"),
    "acceptance opens the invited conversation in the current space",
  );
});

test("linked owner participant accepts a room-conversation invitation from the Common Room UI", async t => {
  const fixture = makeWorkspace();
  t.after(fixture.restore);
  fixture.workspace.setRoute("common-room", true);
  await drainUiTasks();

  const invitationButton = findByText(
    fixture.root.querySelector("#houseSpaceConversationList"),
    "BUTTON",
    "Conversation invitations",
  );
  assert.ok(invitationButton, "the linked human participant gets the Common Room invitation inbox control");

  invitationButton.click();
  await drainUiTasks();

  const dialog = fixture.documentRef.body.children.find(node => node.tagName === "DIALOG");
  assert.ok(dialog?.open, "the Common Room invitation inbox opens as a modal dialog");
  assert.equal(
    fixture.calls.some(call => call.path === "/conversations/conversation-1/state?limit=100"),
    false,
    "a pending Common Room invitation does not trigger transcript loading",
  );

  findByText(dialog, "BUTTON", "Accept")?.click();
  await drainUiTasks();

  assert.ok(
    fixture.calls.some(call => call.method === "POST" &&
      call.path === "/conversations/conversation-1/invitations/accept"),
    "acceptance is submitted through the conversation invitation endpoint",
  );
  assert.ok(
    fixture.calls.some(call => call.path === "/conversations/conversation-1/state?limit=100"),
    "the Common Room UI loads the transcript only after acceptance",
  );
  assert.equal(dialog.open, false, "accepting the invitation closes the Common Room inbox");
  assert.ok(
    findByText(fixture.root.querySelector("#houseSpaceMainContent"), "H2", "The invited discussion"),
    "acceptance opens the invited conversation in the Common Room",
  );
});

test("mixed room messages are attributed to their actual human and resident authors", async t => {
  const fixture = makeWorkspace({
    showConversation: true,
    messages: [
      {
        id: "primary-resident-message",
        role: "assistant",
        content: "A response from the conversation's primary resident.",
        metadata: null,
      },
      {
        id: "human-participant-message",
        role: "user",
        content: "A message from another human participant.",
        metadata: {
          sender: {
            kind: "user",
            id: "user-2",
            display_name: "Friend Two",
          },
        },
      },
      {
        id: "secondary-resident-contribution",
        role: "assistant",
        content: "A contribution from a different resident.",
        metadata: {
          source: "house_room_conversation_contribution",
          sender: {
            kind: "resident",
            id: "resident-2",
            display_name: "Resident Two",
          },
        },
      },
    ],
  });
  t.after(fixture.restore);
  fixture.workspace.setRoute("room", true, "room-1");
  await drainUiTasks();

  const thread = fixture.root.querySelector("#houseSpaceMainContent");
  const primaryAuthor = findByText(thread, "STRONG", "Resident One");
  const secondaryAuthor = findByText(thread, "STRONG", "Resident Two");
  const humanAuthor = findByText(thread, "STRONG", "Friend Two");
  assert.ok(primaryAuthor, "ordinary assistant replies retain the primary resident attribution");
  assert.ok(secondaryAuthor, "a resident-authored contribution uses the sender identity recorded by House");
  assert.ok(humanAuthor, "a human message uses the sender identity recorded by House");
  assert.ok(primaryAuthor.parentNode?.parentNode?.textContent.includes(
    "A response from the conversation's primary resident.",
  ));
  assert.ok(humanAuthor.parentNode?.parentNode?.textContent.includes(
    "A message from another human participant.",
  ), "the human participant's message appears in that participant's message card");
  assert.ok(secondaryAuthor.parentNode?.parentNode?.textContent.includes(
    "A contribution from a different resident.",
  ), "the secondary resident's contribution appears in that resident's message card");
  assert.equal(
    primaryAuthor.parentNode?.parentNode?.textContent.includes("A contribution from a different resident."),
    false,
    "the secondary resident's contribution is not credited to the primary resident",
  );
});

test("linked owner participant can decline a room-conversation invitation without opening its transcript", async t => {
  const fixture = makeWorkspace({ decision: "decline" });
  t.after(fixture.restore);
  fixture.workspace.setRoute("room", true, "room-1");
  await drainUiTasks();

  findByText(
    fixture.root.querySelector("#houseSpaceConversationList"),
    "BUTTON",
    "Conversation invitations",
  )?.click();
  await drainUiTasks();

  const dialog = fixture.documentRef.body.children.find(node => node.tagName === "DIALOG");
  assert.ok(dialog?.open);
  findByText(dialog, "BUTTON", "Decline")?.click();
  await drainUiTasks();

  assert.ok(
    fixture.calls.some(call => call.method === "POST" &&
      call.path === "/conversations/conversation-1/invitations/decline"),
    "decline is submitted through the conversation invitation endpoint",
  );
  assert.equal(
    fixture.calls.some(call => call.path === "/conversations/conversation-1/state?limit=100"),
    false,
    "declining never loads the conversation transcript",
  );
  assert.equal(dialog.textContent.includes("Invitation declined."), true);
});
