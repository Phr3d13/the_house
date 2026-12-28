import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { once } from "node:events";
import { HouseServer, TEST_OWNER_API_KEY } from "./helpers/server.js";
import { createUserApiKey } from "../src/security/user-api-key.js";
import { createOwnerPrincipal, createResidentPrincipal } from "../src/security/authorization.js";

function findChromium() {
  const candidates = [
    process.env.CHROME_BIN,
    "google-chrome-stable",
    "google-chrome",
    "chromium",
    "chromium-browser",
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (candidate.includes("/")) {
      if (existsSync(candidate)) {
        const executable = spawnSync("test", ["-x", candidate]);
        if (executable.status === 0) return candidate;
      }
      continue;
    }
    const result = spawnSync("which", [candidate], { encoding: "utf8" });
    const executable = result.status === 0 ? result.stdout.trim() : "";
    if (executable) return executable;
  }
  throw new Error(
    "A headless Chromium/Google Chrome executable is required for the real-browser acceptance test",
  );
}

class ChromiumCdpClient {
  constructor(socket) {
    this.socket = socket;
    this.nextId = 0;
    this.pending = new Map();
    socket.addEventListener("message", event => {
      let message;
      try {
        message = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (!message.id || !this.pending.has(message.id)) return;
      const pending = this.pending.get(message.id);
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) pending.reject(new Error(message.error.message || "Chrome DevTools command failed"));
      else pending.resolve(message.result || {});
    });
  }

  static async connect(url) {
    const socket = new WebSocket(url);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out connecting to Chromium DevTools")), 10000);
      socket.addEventListener("open", () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
      socket.addEventListener("error", event => {
        clearTimeout(timer);
        reject(new Error(event.message || "Chromium DevTools WebSocket failed"));
      }, { once: true });
    });
    return new ChromiumCdpClient(socket);
  }

  send(method, params = {}, sessionId = null) {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Chromium DevTools command timed out: ${method}`));
      }, 15000);
      this.pending.set(id, { resolve, reject, timer });
      this.socket.send(JSON.stringify({
        id,
        method,
        params,
        ...(sessionId ? { sessionId } : {}),
      }));
    });
  }

  async evaluate(sessionId, expression) {
    const response = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    }, sessionId);
    if (response.exceptionDetails) {
      throw new Error(response.exceptionDetails.text || "Browser page evaluation failed");
    }
    return response.result?.value;
  }

  close() {
    this.socket.close();
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("Chromium DevTools connection closed"));
    }
    this.pending.clear();
  }
}

async function launchChromium() {
  const directory = await mkdtemp(join(tmpdir(), "house-chromium-e2e-"));
  const executable = findChromium();
  const child = spawn(executable, [
    "--headless=new",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--no-sandbox",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-extensions",
    "--remote-debugging-address=127.0.0.1",
    "--remote-debugging-port=0",
    `--user-data-dir=${directory}`,
    "about:blank",
  ], { stdio: ["ignore", "ignore", "pipe"] });

  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", chunk => {
    stderr = (stderr + chunk).slice(-5000);
  });

  let activePort;
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Chromium exited during startup: ${stderr}`);
    }
    try {
      activePort = (await readFile(join(directory, "DevToolsActivePort"), "utf8"))
        .trim().split("\n");
      break;
    } catch {
      await delay(50);
    }
  }
  if (!activePort?.[0] || !activePort?.[1]) {
    child.kill("SIGTERM");
    throw new Error(`Chromium did not publish DevToolsActivePort: ${stderr}`);
  }

  try {
    const cdp = await ChromiumCdpClient.connect(
      `ws://127.0.0.1:${activePort[0]}${activePort[1]}`,
    );
    return {
      directory,
      child,
      cdp,
      async close() {
        // Ask Chrome to close every renderer/profile writer cleanly before
        // removing its temporary user-data directory.
        try {
          await Promise.race([cdp.send("Browser.close"), delay(2000)]);
        } catch {
          // The browser may close the DevTools socket before replying.
        }
        cdp.close();

        const waitForExit = async timeoutMs => {
          if (child.exitCode !== null || child.signalCode !== null) return true;
          return Promise.race([
            once(child, "exit").then(() => true),
            delay(timeoutMs).then(() => false),
          ]);
        };

        if (!(await waitForExit(3000))) {
          child.kill("SIGTERM");
          await waitForExit(3000);
        }
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
          await waitForExit(2000);
        }
        await rm(directory, {
          recursive: true,
          force: true,
          maxRetries: 20,
          retryDelay: 100,
        });
      },
    };
  } catch (error) {
    child.kill("SIGTERM");
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

async function waitForBrowser(cdp, sessionId, expression, description, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await cdp.evaluate(sessionId, expression);
    if (value) return value;
    await delay(100);
  }
  throw new Error(`Timed out waiting for browser state: ${description}`);
}

function createUser(server, displayName) {
  const loginName = displayName.toLowerCase().replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "").slice(0, 40);
  const user = server.storage.createHouseUser({
    login_name: loginName,
    display_name: displayName,
  });
  const credential = createUserApiKey();
  server.storage.createHouseUserApiKey({
    user_id: user.id,
    key_hash: credential.key_hash,
    key_prefix: credential.key_prefix,
  });
  return { user, key: credential.key };
}

async function createUserRoom(baseUrl, headers, name) {
  const response = await fetch(baseUrl + "/api/v1/rooms", {
    method: "POST",
    headers,
    body: JSON.stringify({ name, type: "private" }),
  });
  assert.equal(response.status, 201);
  return (await response.json()).data;
}

async function inviteRoomMember(baseUrl, headers, roomId, userId) {
  return fetch(baseUrl + "/api/v1/rooms/" + roomId + "/invitations", {
    method: "POST",
    headers,
    body: JSON.stringify({
      invitee_kind: "user",
      invitee_id: userId,
      history_access: "from_acceptance",
    }),
  });
}

async function startIsolatedServer(t, serverOptions = {}) {
  const directory = await mkdtemp(join(tmpdir(), "house-room-browser-e2e-"));
  const server = new HouseServer({
    dataDir: directory,
    ownerApiKey: TEST_OWNER_API_KEY,
    ...serverOptions,
  });
  server.port = 0;
  // Most browser acceptance tests need only the HTTP/UI shell and use this
  // lightweight initializer. Tests that inject a runtime must exercise the
  // real House startup path so the adapter is initialized and attached to API.
  if (!serverOptions.runtimeAdapter) {
    server.initialize = async function initializeForBrowserTest() {
      await this.storage.initialize();
      this.storage.setServerInstance(this);
      this.toolExecutor.setStorage(this.storage);
      this.isInitialized = true;
    };
  }
  await server.start();
  const baseUrl = `http://127.0.0.1:${server.server.address().port}`;
  t.after(async () => {
    await server.stop();
    await rm(directory, { recursive: true, force: true });
  });
  return { server, baseUrl };
}

test("real Chromium accepts a room-conversation invitation and restores its history correctly on mobile", {
  timeout: 90000,
}, async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const inviter = createUser(server, "Browser inviter");
  const invitee = createUser(server, "Browser invitee");
  const commonRoom = server.storage.getCanonicalRoom("common", "house", "house-owner");
  assert.ok(commonRoom, "the canonical Common Room exists after storage initialization");

  const resident = server.storage.createResident({
    id: "browser-room-invitation-resident",
    name: "Browser Resident",
    system_prompt: "Private test prompt; not visible to room participants.",
    state: {},
  });
  const conversation = server.storage.createConversation({
    resident_id: resident.id,
    room_id: commonRoom.id,
    summary: "Real browser invitation acceptance",
    title: "Browser invitation conversation",
    created_by_user_id: inviter.user.id,
  });
  const beforeAcceptance = "PRE_ACCEPTANCE_BROWSER_SENTINEL";
  const afterAcceptance = "POST_ACCEPTANCE_BROWSER_SENTINEL";
  server.storage.createConversationMessage({
    conversation_id: conversation.id,
    role: "assistant",
    content: beforeAcceptance,
  });
  const invitation = server.storage.inviteHouseUserToConversation(
    conversation.id,
    inviter.user.id,
    invitee.user.id,
  );
  assert.equal(invitation.invited, true);

  const browser = await launchChromium();
  t.after(() => browser.close());

  const target = await browser.cdp.send("Target.createTarget", { url: "about:blank" });
  const attached = await browser.cdp.send("Target.attachToTarget", {
    targetId: target.targetId,
    flatten: true,
  });
  const sessionId = attached.sessionId;
  await browser.cdp.send("Page.enable", {}, sessionId);
  await browser.cdp.send("Runtime.enable", {}, sessionId);
  await browser.cdp.send("Network.enable", {}, sessionId);
  await browser.cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 1440,
    height: 1000,
    deviceScaleFactor: 1,
    mobile: false,
  }, sessionId);

  await browser.cdp.send("Page.navigate", {
    url: `${baseUrl}/?house_space=common-room`,
  }, sessionId);
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "document.readyState === 'complete' && Boolean(document.querySelector('#ownerLoginForm'))",
    "the built-in WebUI login form",
  );

  await waitForBrowser(
    browser.cdp,
    sessionId,
    "(() => { const modal = document.querySelector('#ownerLoginModal'); return modal && getComputedStyle(modal).display !== 'none'; })()",
    "the unauthenticated login dialog",
  );

  const submitted = await browser.cdp.evaluate(sessionId, `(() => {
    const input = document.querySelector("#ownerApiKey");
    const submit = document.querySelector("#ownerLoginSubmit");
    if (!input || !submit) return false;
    input.value = ${JSON.stringify(invitee.key)};
    input.dispatchEvent(new Event("input", { bubbles: true }));
    submit.click();
    return true;
  })()`);
  assert.equal(submitted, true, "the real login form accepts the test human API key");

  await waitForBrowser(
    browser.cdp,
    sessionId,
    "(() => { const modal = document.querySelector('#ownerLoginModal'); const shell = document.querySelector('#houseSpaceShell'); return modal && getComputedStyle(modal).display === 'none' && shell && !shell.hidden; })()",
    "the authenticated House Space shell",
  );
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "Array.from(document.querySelectorAll('#houseSpaceConversationList button')).some(button => button.textContent.includes('Conversation invitations'))",
    "the Common Room conversation-invitation entry",
  );

  await browser.cdp.evaluate(sessionId, `(() => {
    window.__houseBrowserRequests = [];
    const originalFetch = window.fetch.bind(window);
    window.fetch = async (input, init = {}) => {
      const url = typeof input === "string" ? input : input?.url;
      window.__houseBrowserRequests.push({
        url: String(url || ""),
        method: String(init.method || input?.method || "GET").toUpperCase(),
      });
      return originalFetch(input, init);
    };
  })()`);

  const openedInbox = await browser.cdp.evaluate(sessionId, `(() => {
    const button = Array.from(document.querySelectorAll('#houseSpaceConversationList button'))
      .find(item => item.textContent.includes('Conversation invitations'));
    if (!button) return false;
    button.click();
    return true;
  })()`);
  assert.equal(openedInbox, true, "the invitation inbox opens through the visible Common Room control");

  const invitationDialog = await waitForBrowser(
    browser.cdp,
    sessionId,
    "(() => { const dialog = document.querySelector('dialog[open]'); return dialog && dialog.innerText.includes('Browser inviter'); })()",
    "the pending invitation with resident/human inviter attribution",
  );
  assert.equal(Boolean(invitationDialog), true);
  const pendingTranscriptRequests = await browser.cdp.evaluate(sessionId, `window.__houseBrowserRequests.filter(request =>
    request.url.includes("/conversations/${encodeURIComponent(conversation.id)}/state")
  ).length`);
  assert.equal(
    pendingTranscriptRequests,
    0,
    "the real UI does not request the protected transcript while the invitation is pending",
  );

  const accepted = await browser.cdp.evaluate(sessionId, `(() => {
    const dialog = document.querySelector('dialog[open]');
    const button = Array.from(dialog?.querySelectorAll('button') || [])
      .find(item => item.textContent.trim() === "Accept");
    if (!button) return false;
    button.click();
    return true;
  })()`);
  assert.equal(accepted, true, "the browser presents and submits the explicit Accept action");

  await waitForBrowser(
    browser.cdp,
    sessionId,
    `window.__houseBrowserRequests.some(request =>
      request.method === "POST" &&
      request.url.includes("/conversations/${encodeURIComponent(conversation.id)}/invitations/accept")
    )`,
    "the real browser's conversation-invitation acceptance request",
  );
  await waitForBrowser(
    browser.cdp,
    sessionId,
    `window.__houseBrowserRequests.some(request =>
      request.url.includes("/conversations/${encodeURIComponent(conversation.id)}/state")
    )`,
    "the transcript request after invitation acceptance",
  );
  const requestOrder = await browser.cdp.evaluate(sessionId, `(() => {
    const acceptIndex = window.__houseBrowserRequests.findIndex(request =>
      request.method === "POST" &&
      request.url.includes("/conversations/${encodeURIComponent(conversation.id)}/invitations/accept")
    );
    const transcriptIndex = window.__houseBrowserRequests.findIndex(request =>
      request.url.includes("/conversations/${encodeURIComponent(conversation.id)}/state")
    );
    return { acceptIndex, transcriptIndex };
  })()`);
  assert.ok(requestOrder.acceptIndex >= 0);
  assert.ok(
    requestOrder.transcriptIndex > requestOrder.acceptIndex,
    "the transcript is fetched only after the acceptance action is sent",
  );

  await waitForBrowser(
    browser.cdp,
    sessionId,
    "document.body.innerText.includes('Browser invitation conversation')",
    "the accepted conversation opening in the Common Room",
  );
  const oldMessageVisible = await browser.cdp.evaluate(
    sessionId,
    `document.body.innerText.includes(${JSON.stringify(beforeAcceptance)})`,
  );
  assert.equal(
    oldMessageVisible,
    false,
    "the accepted human participant does not see messages from before the invitation was accepted",
  );

  server.storage.createConversationMessage({
    conversation_id: conversation.id,
    role: "assistant",
    content: afterAcceptance,
  });

  await browser.cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 390,
    height: 844,
    deviceScaleFactor: 1,
    mobile: true,
    screenWidth: 390,
    screenHeight: 844,
  }, sessionId);
  await browser.cdp.send("Page.reload", { ignoreCache: true }, sessionId);
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "document.readyState === 'complete' && document.querySelector('#houseSpaceShell') && !document.querySelector('#ownerLoginModal')?.classList.contains('visible')",
    "the authenticated mobile House Space after refresh",
  );
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "Boolean(document.querySelector('#houseSpaceContextToggle')) && Boolean(document.querySelector('#houseSpaceConversationList'))",
    "the mobile Common Room context controls",
  );
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "Array.from(document.querySelectorAll('#houseSpaceConversationList button')).some(button => button.textContent.includes('Browser invitation conversation'))",
    "the accepted conversation appearing in the mobile list",
  );

  const mobileLayout = await browser.cdp.evaluate(sessionId, `(() => ({
    width: window.innerWidth,
    toggle: document.querySelector('#houseSpaceContextToggle')?.getAttribute('aria-expanded'),
    shellWidth: document.querySelector('#houseSpaceShell')?.getBoundingClientRect().width,
  }))()`);
  assert.ok(mobileLayout.width <= 420, "the browser is exercising a phone-sized viewport");
  assert.ok(mobileLayout.shellWidth > 0, "the mobile House Space shell is rendered");

  await browser.cdp.evaluate(sessionId, `document.querySelector('#houseSpaceContextToggle')?.click()`);
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "document.querySelector('#houseSpaceContextToggle')?.getAttribute('aria-expanded') === 'true'",
    "the mobile Contents drawer opening",
  );
  const selectedConversation = await browser.cdp.evaluate(sessionId, `(() => {
    const button = Array.from(document.querySelectorAll('#houseSpaceConversationList button'))
      .find(item => item.textContent.includes('Browser invitation conversation'));
    if (!button) return false;
    button.click();
    return true;
  })()`);
  assert.equal(selectedConversation, true, "the accepted conversation is selectable in the mobile drawer");

  await waitForBrowser(
    browser.cdp,
    sessionId,
    `document.body.innerText.includes(${JSON.stringify(afterAcceptance)})`,
    "the post-acceptance message in the mobile conversation view",
  );
  const finalHistory = await browser.cdp.evaluate(sessionId, `(() => ({
    oldMessageVisible: document.body.innerText.includes(${JSON.stringify(beforeAcceptance)}),
    newMessageVisible: document.body.innerText.includes(${JSON.stringify(afterAcceptance)}),
    horizontalOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
  }))()`);
  assert.equal(finalHistory.oldMessageVisible, false);
  assert.equal(finalHistory.newMessageVisible, true);
  assert.equal(finalHistory.horizontalOverflow, false, "the mobile room view does not overflow horizontally");
});

test("real Chromium accepts a resident-originated invitation inside an Invite Only space", {
  timeout: 90000,
}, async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const roomOwner = createUser(server, "Invite-only room owner");
  const invitee = createUser(server, "Invite-only discussion invitee");
  const ownerHeaders = {
    "X-API-Key": roomOwner.key,
    "Content-Type": "application/json",
  };
  const inviteeHeaders = {
    "X-API-Key": invitee.key,
    "Content-Type": "application/json",
  };
  const room = await createUserRoom(
    baseUrl,
    ownerHeaders,
    "Resident-led research room",
  );
  const roomInvitationResponse = await inviteRoomMember(
    baseUrl,
    ownerHeaders,
    room.id,
    invitee.user.id,
  );
  assert.equal(roomInvitationResponse.status, 201);
  const roomInvitation = (await roomInvitationResponse.json()).data;
  const roomMembership = await fetch(
    baseUrl + "/api/v1/room-invitations/" + roomInvitation.id + "/accept",
    { method: "POST", headers: inviteeHeaders },
  );
  assert.equal(roomMembership.status, 200);

  const resident = server.storage.createResident({
    id: "browser-invite-only-discussion-resident",
    name: "Discussion Starter",
    system_prompt: "Private test prompt; must never be exposed to room members.",
    state: {},
  });
  const residentInvitee = server.storage.createResident({
    id: "browser-invite-only-discussion-resident-invitee",
    name: "Second Room Resident",
    system_prompt: "Private second resident prompt.",
    state: {},
  });
  for (const roomResident of [resident, residentInvitee]) {
    server.storage.addRoomMemberForActor(room.id, "resident", roomResident.id, "member");
    server.storage.setResidentCapabilityEnabled(
      roomResident.id,
      "house_room_conversations",
      true,
    );
  }

  const originConversation = server.storage.createConversation({
    id: "browser-invite-only-origin-autonomy",
    resident_id: resident.id,
    kind: "autonomy",
  });
  const origin = server.storage.createConversationTurn({
    resident_id: resident.id,
    conversation_id: originConversation.id,
    idempotency_key: "browser-invite-only-origin-turn-key",
    user_message: {
      id: "browser-invite-only-origin-message",
      content: "Consider whether this room would benefit from a focused discussion.",
      metadata: { source: "autonomy_cycle" },
    },
  });
  assert.equal(server.storage.startConversationTurn(origin.turn.id).started, true);
  const provenance = {
    conversation_id: originConversation.id,
    turn_id: origin.turn.id,
    call_id: "browser-create-resident-discussion",
    source_message_id: origin.user_message.id,
    lifecycle_work_item: {
      id: "self-directed:browser-invite-only-resident",
      type: "self_directed",
    },
    agency_cycle: true,
  };
  const principal = createResidentPrincipal(resident.id);
  const capability = "house_room_conversations";
  const created = await server.toolExecutor.executeResidentCapability(
    resident.id,
    capability,
    {
      action: "create_conversation",
      room_id: room.id,
      title: "Resident-created Invite Only discussion",
      summary: "A resident-originated discussion inside a private room.",
      invite_resident_ids: [residentInvitee.id],
    },
    principal,
    null,
    provenance,
  );
  assert.equal(created.success, true);
  assert.equal(created.data.created, true);
  const conversation = created.data.conversation;
  const humanInvitation = await server.toolExecutor.executeResidentCapability(
    resident.id,
    capability,
    {
      action: "invite_user",
      conversation_id: conversation.id,
      user_id: invitee.user.id,
    },
    principal,
    null,
    { ...provenance, call_id: "browser-invite-human-to-resident-discussion" },
  );
  assert.equal(humanInvitation.success, true);
  assert.equal(humanInvitation.data.invited, true);
  assert.equal(humanInvitation.data.invited_by_kind, "resident");
  assert.equal(humanInvitation.data.invited_by_name, resident.name);

  const beforeAcceptance = "PRE_ACCEPTANCE_INVITE_ONLY_SENTINEL";
  const afterAcceptance = "POST_ACCEPTANCE_INVITE_ONLY_SENTINEL";
  server.storage.createConversationMessage({
    conversation_id: conversation.id,
    role: "assistant",
    content: beforeAcceptance,
  });
  const pendingRoomConversations = await (await fetch(
    baseUrl + "/api/v1/rooms/" + room.id + "/conversations",
    { headers: inviteeHeaders },
  )).json();
  assert.equal(pendingRoomConversations.success, true);
  assert.equal(
    pendingRoomConversations.data.some(item => item.id === conversation.id),
    false,
    "room membership alone does not list the resident-created discussion before acceptance",
  );

  const browser = await launchChromium();
  t.after(() => browser.close());
  const target = await browser.cdp.send("Target.createTarget", { url: "about:blank" });
  const attached = await browser.cdp.send("Target.attachToTarget", {
    targetId: target.targetId,
    flatten: true,
  });
  const sessionId = attached.sessionId;
  await browser.cdp.send("Page.enable", {}, sessionId);
  await browser.cdp.send("Runtime.enable", {}, sessionId);
  await browser.cdp.send("Network.enable", {}, sessionId);
  await browser.cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 1440,
    height: 1000,
    deviceScaleFactor: 1,
    mobile: false,
  }, sessionId);

  await browser.cdp.send("Page.navigate", {
    url: `${baseUrl}/?house_space=room&house_room=${encodeURIComponent(room.id)}`,
  }, sessionId);
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "document.readyState === 'complete' && Boolean(document.querySelector('#ownerLoginForm'))",
    "the Invite Only browser login form",
  );
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "(() => { const modal = document.querySelector('#ownerLoginModal'); return modal && getComputedStyle(modal).display !== 'none'; })()",
    "the Invite Only unauthenticated login dialog",
  );

  const submitted = await browser.cdp.evaluate(sessionId, `(() => {
    const input = document.querySelector("#ownerApiKey");
    const submit = document.querySelector("#ownerLoginSubmit");
    if (!input || !submit) return false;
    input.value = ${JSON.stringify(invitee.key)};
    input.dispatchEvent(new Event("input", { bubbles: true }));
    submit.click();
    return true;
  })()`);
  assert.equal(submitted, true);
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "(() => { const modal = document.querySelector('#ownerLoginModal'); const shell = document.querySelector('#houseSpaceShell'); return modal && getComputedStyle(modal).display === 'none' && shell && !shell.hidden && shell.dataset.route === 'room'; })()",
    "the authenticated Invite Only space",
  );
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "Array.from(document.querySelectorAll('#houseSpaceConversationList button')).some(button => button.textContent.includes('Conversation invitations'))",
    "the Invite Only conversation invitation control",
  );

  await browser.cdp.evaluate(sessionId, `(() => {
    window.__houseBrowserRequests = [];
    window.__houseBrowserUiErrors = [];
    window.addEventListener("error", event => window.__houseBrowserUiErrors.push(
      event.message || String(event.error || "browser error"),
    ));
    window.addEventListener("unhandledrejection", event => window.__houseBrowserUiErrors.push(
      String(event.reason?.stack || event.reason || "unhandled rejection"),
    ));
    const originalFetch = window.fetch.bind(window);
    window.fetch = async (input, init = {}) => {
      const url = typeof input === "string" ? input : input?.url;
      const method = String(init.method || input?.method || "GET").toUpperCase();
      window.__houseBrowserRequests.push({ url: String(url || ""), method });
      try {
        const response = await originalFetch(input, init);
        window.__houseBrowserRequests[window.__houseBrowserRequests.length - 1].status = response.status;
        return response;
      } catch (error) {
        window.__houseBrowserRequests[window.__houseBrowserRequests.length - 1].error = String(error);
        throw error;
      }
    };
  })()`);

  await browser.cdp.evaluate(sessionId, `(() => {
    const button = Array.from(document.querySelectorAll('#houseSpaceConversationList button'))
      .find(item => item.textContent.includes('Conversation invitations'));
    button?.click();
  })()`);
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "(() => { const dialog = document.querySelector('dialog[open]'); return dialog && dialog.innerText.includes('Discussion Starter'); })()",
    "the resident-originated invitation and its inviter attribution",
  );
  const pendingTranscriptRequests = await browser.cdp.evaluate(
    sessionId,
    `window.__houseBrowserRequests.filter(request =>
      request.url.includes("/conversations/${encodeURIComponent(conversation.id)}/state")
    ).length`,
  );
  assert.equal(
    pendingTranscriptRequests,
    0,
    "the human cannot load the resident-created thread before accepting",
  );

  const declined = await browser.cdp.evaluate(sessionId, `(() => {
    const dialog = document.querySelector('dialog[open]');
    const button = Array.from(dialog?.querySelectorAll('button') || [])
      .find(item => item.textContent.trim() === "Decline");
    button?.click();
    return Boolean(button);
  })()`);
  assert.equal(declined, true, "the resident-originated invitation presents an explicit Decline action");
  await waitForBrowser(
    browser.cdp,
    sessionId,
    `window.__houseBrowserRequests.some(request =>
      request.method === "POST" &&
      request.url.includes("/conversations/${encodeURIComponent(conversation.id)}/invitations/decline")
    )`,
    "the resident invitation decline request",
  );
  assert.equal(
    await browser.cdp.evaluate(sessionId, `window.__houseBrowserRequests.filter(request =>
      request.url.includes("/conversations/${encodeURIComponent(conversation.id)}/state")
    ).length`),
    0,
    "declining a resident invitation never fetches the protected transcript",
  );
  const declinedParticipant = server.storage.db.prepare(`
    SELECT status, invitation_id, invited_by_resident_id
    FROM house_conversation_participants
    WHERE conversation_id = ? AND participant_kind = 'user' AND participant_id = ?
  `).get(conversation.id, invitee.user.id);
  assert.equal(declinedParticipant.status, "declined");
  assert.equal(declinedParticipant.invitation_id, humanInvitation.data.invitation_id);
  assert.equal(declinedParticipant.invited_by_resident_id, resident.id);

  const closeInbox = await browser.cdp.evaluate(sessionId, `(() => {
    const dialog = document.querySelector('dialog[open]');
    const button = Array.from(dialog?.querySelectorAll('button') || [])
      .find(item => item.textContent.trim() === "Close");
    button?.click();
    return Boolean(button);
  })()`);
  assert.equal(closeInbox, true);
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "!document.querySelector('dialog[open]')",
    "the dismissed conversation invitation inbox",
  );

  const reissuedInvitation = await server.toolExecutor.executeResidentCapability(
    resident.id,
    capability,
    {
      action: "invite_user",
      conversation_id: conversation.id,
      user_id: invitee.user.id,
    },
    principal,
    null,
    { ...provenance, call_id: "browser-reissue-human-room-invitation" },
  );
  assert.equal(reissuedInvitation.success, true);
  assert.equal(reissuedInvitation.data.invited, true);
  assert.notEqual(
    reissuedInvitation.data.invitation_id,
    humanInvitation.data.invitation_id,
    "a declined invitation is reissued with a fresh invitation ID",
  );
  const pendingReissuedParticipant = server.storage.db.prepare(`
    SELECT status, invitation_id, invited_by_user_id, invited_by_resident_id
    FROM house_conversation_participants
    WHERE conversation_id = ? AND participant_kind = 'user' AND participant_id = ?
  `).get(conversation.id, invitee.user.id);
  assert.equal(pendingReissuedParticipant.status, "pending");
  assert.equal(pendingReissuedParticipant.invitation_id, reissuedInvitation.data.invitation_id);
  assert.equal(pendingReissuedParticipant.invited_by_user_id, null);
  assert.equal(pendingReissuedParticipant.invited_by_resident_id, resident.id);

  const reopenedInbox = await browser.cdp.evaluate(sessionId, `(() => {
    const button = Array.from(document.querySelectorAll('#houseSpaceConversationList button'))
      .find(item => item.textContent.includes('Conversation invitations'));
    button?.click();
    return Boolean(button);
  })()`);
  assert.equal(reopenedInbox, true, "the human can reopen the invitation inbox after a decline");
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "(() => { const dialog = document.querySelector('dialog[open]'); return dialog && dialog.innerText.includes('Discussion Starter'); })()",
    "the resident's reissued invitation",
  );
  const accepted = await browser.cdp.evaluate(sessionId, `(() => {
    const dialog = document.querySelector('dialog[open]');
    const button = Array.from(dialog?.querySelectorAll('button') || [])
      .find(item => item.textContent.trim() === "Accept");
    button?.click();
    return Boolean(button);
  })()`);
  assert.equal(accepted, true);
  try {
    await waitForBrowser(
      browser.cdp,
      sessionId,
      `window.__houseBrowserRequests.some(request =>
        request.method === "POST" &&
        request.url.includes("/conversations/${encodeURIComponent(conversation.id)}/invitations/accept")
      )`,
      "the resident invitation acceptance request",
    );
  } catch (error) {
    const diagnostic = await browser.cdp.evaluate(sessionId, `(() => ({
      location: window.location.href,
      dialogText: document.querySelector('dialog[open]')?.innerText || null,
      buttons: Array.from(document.querySelector('dialog[open]')?.querySelectorAll('button') || [])
        .map(button => ({ text: button.textContent.trim(), disabled: button.disabled })),
      requests: window.__houseBrowserRequests,
      uiErrors: window.__houseBrowserUiErrors,
    }))()`);
    throw new Error(error.message + " / browser diagnostics: " + JSON.stringify(diagnostic));
  }
  await waitForBrowser(
    browser.cdp,
    sessionId,
    `window.__houseBrowserRequests.some(request =>
      request.url.includes("/conversations/${encodeURIComponent(conversation.id)}/state")
    )`,
    "the transcript request after accepting the resident invitation",
  );
  const requestOrder = await browser.cdp.evaluate(sessionId, `(() => {
    const acceptedAt = window.__houseBrowserRequests.findIndex(request =>
      request.method === "POST" &&
      request.url.includes("/conversations/${encodeURIComponent(conversation.id)}/invitations/accept")
    );
    const transcriptAt = window.__houseBrowserRequests.findIndex(request =>
      request.url.includes("/conversations/${encodeURIComponent(conversation.id)}/state")
    );
    return { acceptedAt, transcriptAt };
  })()`);
  assert.ok(requestOrder.acceptedAt >= 0);
  assert.ok(requestOrder.transcriptAt > requestOrder.acceptedAt);

  const acceptedRoomConversations = await (await fetch(
    baseUrl + "/api/v1/rooms/" + room.id + "/conversations",
    { headers: inviteeHeaders },
  )).json();
  assert.equal(acceptedRoomConversations.success, true);
  assert.ok(
    acceptedRoomConversations.data.some(item => item.id === conversation.id),
    "an accepted resident-originated thread is listed for its human participant",
  );
  const acceptedConversationState = await (await fetch(
    baseUrl + "/api/v1/conversations/" + encodeURIComponent(conversation.id) + "/state?limit=100",
    { headers: inviteeHeaders },
  )).json();
  assert.equal(acceptedConversationState.success, true);
  assert.deepEqual(acceptedConversationState.data.messages, [],
    "the accepted human still does not receive pre-acceptance messages");

  await waitForBrowser(
    browser.cdp,
    sessionId,
    "document.body.innerText.includes('Resident-created Invite Only discussion')",
    "the accepted resident-created conversation in the Invite Only space",
  );
  assert.equal(
    await browser.cdp.evaluate(
      sessionId,
      `document.body.innerText.includes(${JSON.stringify(beforeAcceptance)})`,
    ),
    false,
    "accepting a resident invitation does not reveal earlier thread messages",
  );

  server.storage.createConversationMessage({
    conversation_id: conversation.id,
    role: "assistant",
    content: afterAcceptance,
  });
  const beforeReloadUrl = await browser.cdp.evaluate(sessionId, "window.location.href");
  assert.ok(
    beforeReloadUrl.includes("house_space=room") &&
    beforeReloadUrl.includes("house_room=" + encodeURIComponent(room.id)),
    "the accepted conversation remains on its Invite Only route before refresh",
  );
  await browser.cdp.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `(() => {
      window.__houseReloadRequests = [];
      window.__houseReloadUiErrors = [];
      window.addEventListener("error", event => window.__houseReloadUiErrors.push(
        event.message || String(event.error || "browser error"),
      ));
      window.addEventListener("unhandledrejection", event => window.__houseReloadUiErrors.push(
        String(event.reason?.stack || event.reason || "unhandled rejection"),
      ));
      const originalFetch = window.fetch.bind(window);
      window.fetch = async (input, init = {}) => {
        const url = typeof input === "string" ? input : input?.url;
        const entry = {
          url: String(url || ""),
          method: String(init.method || input?.method || "GET").toUpperCase(),
        };
        window.__houseReloadRequests.push(entry);
        try {
          const response = await originalFetch(input, init);
          entry.status = response.status;
          return response;
        } catch (error) {
          entry.error = String(error);
          throw error;
        }
      };
    })()`,
  }, sessionId);
  await browser.cdp.send("Page.reload", { ignoreCache: true }, sessionId);
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "document.readyState === 'complete' && document.querySelector('#houseSpaceShell') && !document.querySelector('#ownerLoginModal')?.classList.contains('visible')",
    "the authenticated Invite Only space after refresh",
  );
  const refreshedRoute = await browser.cdp.evaluate(sessionId, "window.location.href");
  assert.ok(
    refreshedRoute.includes("house_space=room") &&
    refreshedRoute.includes("house_room=" + encodeURIComponent(room.id)),
    "the browser stays on the same Invite Only space after refresh",
  );
  try {
    await waitForBrowser(
      browser.cdp,
      sessionId,
      "Array.from(document.querySelectorAll('#houseSpaceConversationList button')).some(button => button.textContent.includes('Resident-created Invite Only discussion'))",
      "the accepted resident-created thread in the refreshed Invite Only list",
    );
  } catch (error) {
    const diagnostic = await browser.cdp.evaluate(sessionId, `(async () => {
      const response = await fetch(
        "/api/v1/rooms/${room.id}/conversations",
        { credentials: "same-origin", cache: "no-store" },
      );
      const payload = await response.json().catch(() => ({}));
      return {
        beforeReloadUrl: ${JSON.stringify(beforeReloadUrl)},
        location: window.location.href,
        loginModalHidden: document.querySelector("#ownerLoginModal")?.classList.contains("hidden"),
        roomTitle: document.querySelector("#houseSpaceMainTitle")?.textContent || null,
        conversationButtons: Array.from(document.querySelectorAll("#houseSpaceConversationList button"))
          .map(button => button.textContent.trim()),
        mainText: document.querySelector("#houseSpaceMainContent")?.innerText || null,
        reloadRequests: window.__houseReloadRequests || [],
        reloadUiErrors: window.__houseReloadUiErrors || [],
        apiStatus: response.status,
        apiConversations: payload?.data?.map(item => ({
          id: item.id,
          title: item.title,
          summary: item.summary,
          archived_at: item.archived_at,
        })) || [],
        apiError: payload.error || null,
      };
    })()`);
    throw new Error(error.message + " / refreshed room-list diagnostics: " + JSON.stringify(diagnostic));
  }
  const reselected = await browser.cdp.evaluate(sessionId, `(() => {
    const button = Array.from(document.querySelectorAll('#houseSpaceConversationList button'))
      .find(item => item.textContent.includes("Resident-created Invite Only discussion"));
    button?.click();
    return Boolean(button);
  })()`);
  assert.equal(reselected, true, "the accepted resident-created conversation can be reopened from the Invite Only list");
  try {
    await waitForBrowser(
      browser.cdp,
      sessionId,
      `document.body.innerText.includes(${JSON.stringify(afterAcceptance)})`,
      "the new message in the accepted Invite Only conversation",
    );
  } catch (error) {
    const diagnostic = await browser.cdp.evaluate(sessionId, `(() => ({
      location: window.location.href,
      selectedConversation: new URLSearchParams(window.location.search).get("conversation"),
      roomTitle: document.querySelector("#houseSpaceMainTitle")?.textContent || null,
      conversationButtons: Array.from(document.querySelectorAll("#houseSpaceConversationList button"))
        .map(button => button.textContent.trim()),
      mainText: document.querySelector("#houseSpaceMainContent")?.innerText || null,
      bodyText: document.body.innerText.slice(-2500),
    }))()`);
    throw new Error(error.message + " / refreshed Invite Only diagnostics: " + JSON.stringify(diagnostic));
  }
  const finalState = await browser.cdp.evaluate(sessionId, `(() => ({
    oldMessageVisible: document.body.innerText.includes(${JSON.stringify(beforeAcceptance)}),
    newMessageVisible: document.body.innerText.includes(${JSON.stringify(afterAcceptance)}),
    roomTitleVisible: document.body.innerText.includes("Resident-led research room"),
    horizontalOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
  }))()`);
  assert.equal(finalState.oldMessageVisible, false);
  assert.equal(finalState.newMessageVisible, true);
  assert.equal(finalState.roomTitleVisible, true);
  assert.equal(finalState.horizontalOverflow, false);
});


test("real Chromium accepts an Invite Only room invitation without joining its existing conversations", {
  timeout: 90000,
}, async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const roomOwner = createUser(server, "room-membership-owner");
  const invitee = createUser(server, "room-membership-invitee");
  const ownerHeaders = {
    "X-API-Key": roomOwner.key,
    "Content-Type": "application/json",
  };
  const inviteeHeaders = {
    "X-API-Key": invitee.key,
    "Content-Type": "application/json",
  };
  const room = await createUserRoom(
    baseUrl,
    ownerHeaders,
    "Room membership consent test",
  );
  const resident = server.storage.createResident({
    id: "browser-room-membership-existing-thread-resident",
    name: "Existing Thread Resident",
    system_prompt: "Private resident prompt; not visible to room invitees.",
    state: {},
  });
  server.storage.addRoomMemberForActor(room.id, "resident", resident.id, "member");
  const existingConversation = server.storage.createConversation({
    resident_id: resident.id,
    room_id: room.id,
    summary: "An existing private conversation in the room.",
    title: "Existing room conversation — separate consent",
    created_by_user_id: roomOwner.user.id,
  });
  const hiddenMessage = "ROOM_MEMBER_BUT_NOT_THREAD_PARTICIPANT_SENTINEL";
  server.storage.createConversationMessage({
    conversation_id: existingConversation.id,
    role: "assistant",
    content: hiddenMessage,
  });

  const invitationResponse = await inviteRoomMember(
    baseUrl,
    ownerHeaders,
    room.id,
    invitee.user.id,
  );
  assert.equal(invitationResponse.status, 201);
  const roomInvitation = (await invitationResponse.json()).data;
  const beforeMembershipRooms = await (await fetch(
    baseUrl + "/api/v1/rooms",
    { headers: inviteeHeaders },
  )).json();
  assert.equal(beforeMembershipRooms.success, true);
  assert.equal(
    beforeMembershipRooms.data.some(item => item.id === room.id),
    false,
    "a pending room invitation does not grant room discovery",
  );
  assert.equal(
    (await fetch(
      baseUrl + "/api/v1/conversations/" + encodeURIComponent(existingConversation.id) + "/state?limit=100",
      { headers: inviteeHeaders },
    )).status,
    404,
    "a pending room invitation cannot reveal a conversation transcript",
  );

  const browser = await launchChromium();
  t.after(() => browser.close());
  const target = await browser.cdp.send("Target.createTarget", { url: "about:blank" });
  const attached = await browser.cdp.send("Target.attachToTarget", {
    targetId: target.targetId,
    flatten: true,
  });
  const sessionId = attached.sessionId;
  await browser.cdp.send("Page.enable", {}, sessionId);
  await browser.cdp.send("Runtime.enable", {}, sessionId);
  await browser.cdp.send("Network.enable", {}, sessionId);
  await browser.cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 1440,
    height: 1000,
    deviceScaleFactor: 1,
    mobile: false,
  }, sessionId);

  await browser.cdp.send("Page.navigate", {
    url: `${baseUrl}/?house_space=invitations`,
  }, sessionId);
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "document.readyState === 'complete' && Boolean(document.querySelector('#ownerLoginForm'))",
    "the room invitation browser login form",
  );
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "(() => { const modal = document.querySelector('#ownerLoginModal'); return modal && getComputedStyle(modal).display !== 'none'; })()",
    "the room invitation login dialog",
  );

  const submitted = await browser.cdp.evaluate(sessionId, `(() => {
    const input = document.querySelector("#ownerApiKey");
    const submit = document.querySelector("#ownerLoginSubmit");
    if (!input || !submit) return false;
    input.value = ${JSON.stringify(invitee.key)};
    input.dispatchEvent(new Event("input", { bubbles: true }));
    submit.click();
    return true;
  })()`);
  assert.equal(submitted, true);
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "(() => { const modal = document.querySelector('#ownerLoginModal'); const shell = document.querySelector('#houseSpaceShell'); return modal && getComputedStyle(modal).display === 'none' && shell && !shell.hidden && shell.dataset.route === 'invitations'; })()",
    "the authenticated Room Invitations page",
  );
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "Array.from(document.querySelectorAll('.house-room-invitation-card')).some(card => card.innerText.includes('Room membership consent test'))",
    "the pending invitation to the Invite Only room",
  );

  await browser.cdp.evaluate(sessionId, `(() => {
    window.__houseRoomInviteRequests = [];
    const originalFetch = window.fetch.bind(window);
    window.fetch = async (input, init = {}) => {
      const url = typeof input === "string" ? input : input?.url;
      const entry = {
        url: String(url || ""),
        method: String(init.method || input?.method || "GET").toUpperCase(),
      };
      window.__houseRoomInviteRequests.push(entry);
      try {
        const response = await originalFetch(input, init);
        entry.status = response.status;
        return response;
      } catch (error) {
        entry.error = String(error);
        throw error;
      }
    };
  })()`);

  const accepted = await browser.cdp.evaluate(sessionId, `(() => {
    const card = Array.from(document.querySelectorAll('.house-room-invitation-card'))
      .find(item => item.innerText.includes("Room membership consent test"));
    const button = Array.from(card?.querySelectorAll("button") || [])
      .find(item => item.textContent.trim() === "Accept");
    button?.click();
    return Boolean(button);
  })()`);
  assert.equal(accepted, true, "the room invitation card presents an explicit Accept action");
  await waitForBrowser(
    browser.cdp,
    sessionId,
    `window.__houseRoomInviteRequests.some(request =>
      request.method === "POST" &&
      request.url.includes("/room-invitations/${encodeURIComponent(roomInvitation.id)}/accept")
    )`,
    "the room invitation acceptance request",
  );
  await waitForBrowser(
    browser.cdp,
    sessionId,
    `window.location.search.includes("house_space=room") &&
      window.location.search.includes("house_room=${encodeURIComponent(room.id)}")`,
    "navigation into the newly accepted Invite Only room",
  );
  await waitForBrowser(
    browser.cdp,
    sessionId,
    `Array.from(document.querySelectorAll('#houseSpaceInviteRooms button'))
      .some(button => button.dataset.roomId === ${JSON.stringify(room.id)})`,
    "the accepted room appearing in the Space Rail",
  );
  await waitForBrowser(
    browser.cdp,
    sessionId,
    `Array.from(document.querySelectorAll('#houseSpaceConversationList button'))
      .some(button => button.textContent.includes("Conversation invitations"))`,
    "the accepted participant's conversation invitation inbox appearing",
  );
  const roomRouteState = await browser.cdp.evaluate(sessionId, `(() => ({
    route: document.querySelector("#houseSpaceShell")?.dataset.route || null,
    inviteOnlyRailEntry: Array.from(document.querySelectorAll('#houseSpaceInviteRooms button'))
      .some(button => button.dataset.roomId === ${JSON.stringify(room.id)}),
    conversationButtons: Array.from(document.querySelectorAll('#houseSpaceConversationList button'))
      .map(button => button.textContent.trim()),
    bodyText: document.body.innerText,
  }))()`);
  assert.equal(roomRouteState.route, "room");
  assert.equal(roomRouteState.inviteOnlyRailEntry, true);
  assert.ok(
    roomRouteState.conversationButtons.some(label => label.includes("Conversation invitations")),
    "the accepted human can now use the room's conversation invitation inbox",
  );
  assert.equal(
    roomRouteState.bodyText.includes(existingConversation.title),
    false,
    "room acceptance does not put an existing conversation into the human's list",
  );
  assert.equal(
    roomRouteState.bodyText.includes(hiddenMessage),
    false,
    "room acceptance never displays existing conversation history",
  );
  assert.equal(
    await browser.cdp.evaluate(sessionId, `window.__houseRoomInviteRequests.some(request =>
      request.url.includes("/conversations/${encodeURIComponent(existingConversation.id)}/state")
    )`),
    false,
    "the room UI never requests a transcript the human has not joined",
  );

  const acceptedRoomList = await (await fetch(
    baseUrl + "/api/v1/rooms",
    { headers: inviteeHeaders },
  )).json();
  assert.equal(acceptedRoomList.success, true);
  assert.ok(acceptedRoomList.data.some(item => item.id === room.id));
  const accessibleConversations = await (await fetch(
    baseUrl + "/api/v1/rooms/" + room.id + "/conversations",
    { headers: inviteeHeaders },
  )).json();
  assert.equal(accessibleConversations.success, true);
  assert.equal(
    accessibleConversations.data.some(item => item.id === existingConversation.id),
    false,
    "room membership alone does not add the human to existing conversation participants",
  );
  assert.equal(
    server.storage.getRoomMemberForActor(room.id, "user", invitee.user.id)?.member_id,
    invitee.user.id,
  );
  const threadParticipant = server.storage.db.prepare(`
    SELECT status
    FROM house_conversation_participants
    WHERE conversation_id = ? AND participant_kind = 'user' AND participant_id = ?
  `).get(existingConversation.id, invitee.user.id);
  assert.equal(threadParticipant, undefined,
    "no conversation participant row is created as a side effect of accepting room membership");
});


test("real Chromium lets a human invite a room resident into one conversation with resident consent", {
  timeout: 90000,
}, async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const human = createUser(server, "Human conversation host");
  const headers = {
    "X-API-Key": human.key,
    "Content-Type": "application/json",
  };
  const room = await createUserRoom(
    baseUrl,
    headers,
    "Human to resident conversation invitation",
  );
  const hostResident = server.storage.createResident({
    id: "browser-human-invites-resident-host",
    name: "Human's Conversation Resident",
    system_prompt: "Private host prompt.",
    state: {},
  });
  const invitedResident = server.storage.createResident({
    id: "browser-human-invites-resident-invitee",
    name: "Resident Invitee",
    system_prompt: "PRIVATE_INVITED_RESIDENT_PROMPT",
    state: { private_marker: "PRIVATE_INVITED_RESIDENT_STATE" },
  });
  for (const resident of [hostResident, invitedResident]) {
    server.storage.addRoomMemberForActor(room.id, "resident", resident.id, "member");
  }

  const conversation = server.storage.createConversation({
    id: "browser-human-to-resident-invitation:conversation",
    resident_id: hostResident.id,
    room_id: room.id,
    summary: "A discussion hosted by a human room manager.",
    title: "Human invites a resident — explicit consent",
    created_by_user_id: human.user.id,
  });
  const beforeAcceptance = "RESIDENT_INVITATION_PRE_ACCEPTANCE_SENTINEL";
  server.storage.createConversationMessage({
    conversation_id: conversation.id,
    role: "assistant",
    content: beforeAcceptance,
  });

  const capability = "house_room_conversations";
  const principal = createResidentPrincipal(invitedResident.id);
  server.storage.setResidentCapabilityEnabled(invitedResident.id, capability, false);

  const browser = await launchChromium();
  t.after(() => browser.close());
  const target = await browser.cdp.send("Target.createTarget", { url: "about:blank" });
  const attached = await browser.cdp.send("Target.attachToTarget", {
    targetId: target.targetId,
    flatten: true,
  });
  const sessionId = attached.sessionId;
  await browser.cdp.send("Page.enable", {}, sessionId);
  await browser.cdp.send("Runtime.enable", {}, sessionId);
  await browser.cdp.send("Network.enable", {}, sessionId);
  await browser.cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 1440,
    height: 1000,
    deviceScaleFactor: 1,
    mobile: false,
  }, sessionId);

  await browser.cdp.send("Page.navigate", {
    url: `${baseUrl}/?house_space=room&house_room=${encodeURIComponent(room.id)}`,
  }, sessionId);
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "document.readyState === 'complete' && Boolean(document.querySelector('#ownerLoginForm'))",
    "the human manager login form",
  );
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "(() => { const modal = document.querySelector('#ownerLoginModal'); return modal && getComputedStyle(modal).display !== 'none'; })()",
    "the human manager login dialog",
  );

  const submitted = await browser.cdp.evaluate(sessionId, `(() => {
    const input = document.querySelector("#ownerApiKey");
    const submit = document.querySelector("#ownerLoginSubmit");
    if (!input || !submit) return false;
    input.value = ${JSON.stringify(human.key)};
    input.dispatchEvent(new Event("input", { bubbles: true }));
    submit.click();
    return true;
  })()`);
  assert.equal(submitted, true);
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "(() => { const modal = document.querySelector('#ownerLoginModal'); const shell = document.querySelector('#houseSpaceShell'); return modal && getComputedStyle(modal).display === 'none' && shell && !shell.hidden && shell.dataset.route === 'room'; })()",
    "the authenticated Invite Only room",
  );
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "Array.from(document.querySelectorAll('#houseSpaceConversationList button')).some(button => button.textContent.includes('Human invites a resident'))",
    "the human-created conversation in the Invite Only space",
  );

  await browser.cdp.evaluate(sessionId, `(() => {
    window.__houseResidentInviteRequests = [];
    const originalFetch = window.fetch.bind(window);
    window.fetch = async (input, init = {}) => {
      const url = typeof input === "string" ? input : input?.url;
      const entry = {
        url: String(url || ""),
        method: String(init.method || input?.method || "GET").toUpperCase(),
        body: typeof init.body === "string" ? init.body : null,
      };
      window.__houseResidentInviteRequests.push(entry);
      try {
        const response = await originalFetch(input, init);
        entry.status = response.status;
        entry.payload = await response.clone().json().catch(() => null);
        return response;
      } catch (error) {
        entry.error = String(error);
        throw error;
      }
    };
  })()`);

  const opened = await browser.cdp.evaluate(sessionId, `(() => {
    const button = Array.from(document.querySelectorAll('#houseSpaceConversationList button'))
      .find(item => item.textContent.includes("Human invites a resident"));
    button?.click();
    return Boolean(button);
  })()`);
  assert.equal(opened, true);
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "document.querySelector('.house-room-thread')?.innerText.includes('Human invites a resident')",
    "the human-created conversation thread",
  );
  const participantsExpanded = await browser.cdp.evaluate(sessionId, `(() => {
    const details = document.querySelector(".house-room-thread-participants");
    const summary = details?.querySelector("summary");
    summary?.click();
    return Boolean(summary);
  })()`);
  assert.equal(participantsExpanded, true);
  await waitForBrowser(
    browser.cdp,
    sessionId,
    `Array.from(document.querySelectorAll(".house-room-thread-invite-select option"))
      .some(option => option.value === ${JSON.stringify("resident:" + invitedResident.id)})`,
    "the resident invitee from the accepted room roster",
  );

  const sent = await browser.cdp.evaluate(sessionId, `(() => {
    const select = document.querySelector(".house-room-thread-invite-select");
    const form = document.querySelector(".house-room-thread-invite-form");
    const submit = form?.querySelector('button[type="submit"]');
    if (!select || !form || !submit) return false;
    select.value = ${JSON.stringify("resident:" + invitedResident.id)};
    select.dispatchEvent(new Event("change", { bubbles: true }));
    submit.click();
    return true;
  })()`);
  assert.equal(sent, true);
  await waitForBrowser(
    browser.cdp,
    sessionId,
    `window.__houseResidentInviteRequests.some(request =>
      request.method === "POST" &&
      request.url.includes("/conversations/${encodeURIComponent(conversation.id)}/invitations") &&
      request.status === 201 &&
      JSON.parse(request.body || "{}").resident_id === ${JSON.stringify(invitedResident.id)}
    )`,
    "the human's resident-specific conversation invitation request",
  );
  await waitForBrowser(
    browser.cdp,
    sessionId,
    `document.querySelector(".house-room-thread-participant-panel")?.innerText.includes("Invitation pending") &&
      document.querySelector(".house-room-thread-participant-panel")?.innerText.includes("Resident Invitee")`,
    "the resident's pending invitation in the conversation participant roster",
  );

  const invitationRow = server.storage.db.prepare(`
    SELECT status, invitation_id, invited_by_user_id, invited_by_resident_id,
      joined_after_sequence
    FROM house_conversation_participants
    WHERE conversation_id = ? AND participant_kind = 'resident' AND participant_id = ?
  `).get(conversation.id, invitedResident.id);
  assert.equal(invitationRow.status, "pending");
  assert.ok(invitationRow.invitation_id);
  assert.equal(invitationRow.invited_by_user_id, human.user.id);
  assert.equal(invitationRow.invited_by_resident_id, null);
  assert.equal(invitationRow.joined_after_sequence, null);
  assert.equal(server.storage.isResidentAuthorizedForConversation(invitedResident.id, conversation.id), false);

  const beforeConsent = await server.toolExecutor.executeResidentCapability(
    invitedResident.id,
    capability,
    { action: "list_invitations" },
    principal,
  );
  assert.equal(beforeConsent.success, false);
  assert.equal(beforeConsent.not_executed, true,
    "the human invitation does not enable the resident's conversation capability or accept on their behalf");

  server.storage.setResidentCapabilityEnabled(invitedResident.id, capability, true);
  const invitationInbox = await server.toolExecutor.executeResidentCapability(
    invitedResident.id,
    capability,
    { action: "list_invitations" },
    principal,
  );
  assert.equal(invitationInbox.success, true);
  assert.equal(invitationInbox.data.length, 1);
  assert.equal(invitationInbox.data[0].invitation_id, invitationRow.invitation_id);
  assert.equal(invitationInbox.data[0].conversation_id, conversation.id);
  assert.equal(Object.hasOwn(invitationInbox.data[0], "summary"), false);
  assert.doesNotMatch(
    JSON.stringify(invitationInbox.data),
    /PRIVATE_INVITED_RESIDENT_PROMPT|PRIVATE_INVITED_RESIDENT_STATE/,
  );

  const accepted = await server.toolExecutor.executeResidentCapability(
    invitedResident.id,
    capability,
    { action: "accept_invitation", invitation_id: invitationRow.invitation_id },
    principal,
  );
  assert.equal(accepted.success, true);
  assert.equal(accepted.data.status, "accepted");
  assert.equal(server.storage.isResidentAuthorizedForConversation(invitedResident.id, conversation.id), true);
  const joined = server.storage.db.prepare(`
    SELECT status, joined_after_sequence, invited_by_user_id
    FROM house_conversation_participants
    WHERE conversation_id = ? AND participant_kind = 'resident' AND participant_id = ?
  `).get(conversation.id, invitedResident.id);
  assert.equal(joined.status, "accepted");
  assert.ok(joined.joined_after_sequence >= 1);
  assert.equal(joined.invited_by_user_id, human.user.id);

  const afterAcceptance = "RESIDENT_INVITATION_POST_ACCEPTANCE_SENTINEL";
  server.storage.createConversationMessage({
    conversation_id: conversation.id,
    role: "assistant",
    content: afterAcceptance,
  });
  const residentTranscript = await server.toolExecutor.executeResidentCapability(
    invitedResident.id,
    capability,
    { action: "read_conversation", conversation_id: conversation.id },
    principal,
  );
  assert.equal(residentTranscript.success, true);
  assert.deepEqual(
    residentTranscript.data.messages.map(message => message.content),
    [afterAcceptance],
    "resident consent grants only conversation history from the acceptance boundary",
  );

  await browser.cdp.send("Page.reload", { ignoreCache: true }, sessionId);
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "document.readyState === 'complete' && document.querySelector('#houseSpaceShell') && !document.querySelector('#ownerLoginModal')?.classList.contains('visible')",
    "the human manager's Invite Only room after reload",
  );
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "Boolean(document.querySelector('.house-room-thread-participants summary'))",
    "the refreshed conversation's Participants control",
  );
  const reopenedParticipants = await browser.cdp.evaluate(sessionId, `(() => {
    const details = document.querySelector(".house-room-thread-participants");
    const summary = details?.querySelector("summary");
    if (!details || !summary) return false;
    if (!details.open) summary.click();
    return details.open;
  })()`);
  assert.equal(reopenedParticipants, true,
    "the human can reopen the conversation participants panel after refresh");
  await waitForBrowser(
    browser.cdp,
    sessionId,
    `document.querySelector(".house-room-thread-participant-panel")?.innerText.includes("Resident · Resident Invitee") &&
      document.querySelector(".house-room-thread-participant-panel")?.innerText.includes("Joined")`,
    "the resident's accepted status in the human's refreshed participant roster",
  );
  const finalState = await browser.cdp.evaluate(sessionId, `(() => ({
    roomTitle: document.querySelector("#houseSpaceMainTitle")?.textContent || null,
    threadTitle: document.querySelector(".house-room-thread-heading h2")?.textContent || null,
    participantText: document.querySelector(".house-room-thread-participant-panel")?.innerText || null,
    oldMessageVisible: document.body.innerText.includes(${JSON.stringify(beforeAcceptance)}),
    newMessageVisible: document.body.innerText.includes(${JSON.stringify(afterAcceptance)}),
    horizontalOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
  }))()`);
  assert.equal(finalState.roomTitle, "Human to resident conversation invitation");
  assert.equal(finalState.threadTitle, conversation.title);
  assert.ok(finalState.participantText.includes("Joined"));
  assert.equal(finalState.oldMessageVisible, true,
    "the conversation creator retains their own existing conversation history");
  assert.equal(finalState.newMessageVisible, true);
  assert.equal(finalState.horizontalOverflow, false);
});


test("real Chromium hands off to Legacy Chat & Work without breaking resident chat or history", {
  timeout: 90000,
}, async t => {
  // Keep this as a real House turn path while replacing only inference with a
  // deterministic in-process adapter. House initializes and owns the adapter
  // through its normal server lifecycle; the browser still uses the legacy
  // composer and authenticated conversation API.
  const runtime = {
    contractVersion: 1,
    adapterId: "legacy-browser-acceptance",
    runtimeId: "legacy-browser-acceptance",
    isInitialized: false,
    activeSessions: new Map(),
    async initialize() { this.isInitialized = true; },
    async provisionResident(resident) {
      const session = Object.freeze({ resident_id: resident.id });
      this.activeSessions.set(resident.id, session);
      return { association: Object.freeze({}) };
    },
    async restoreResident(residentId) {
      const session = Object.freeze({ resident_id: residentId });
      this.activeSessions.set(residentId, session);
      return { association: Object.freeze({}) };
    },
    async executeTurn(request) {
      await request.options.onRuntimeDispatchStarted?.({
        turnId: request.turn_id,
        residentId: request.resident_id,
      });
      await request.options.onRuntimeDispatchAccepted?.({
        turnId: request.turn_id,
        residentId: request.resident_id,
      });
      return { content: "LEGACY_CHAT_WORK_RESPONSE: " + request.input.content };
    },
    async deleteResident(residentId) { this.activeSessions.delete(residentId); },
    async stop() {
      this.activeSessions.clear();
      this.isInitialized = false;
    },
  };
  const { server, baseUrl } = await startIsolatedServer(t, { runtimeAdapter: runtime });
  const createdResident = await server.api.createResident({
    id: "00000000-0000-4000-8000-000000000272",
    name: "Legacy Workspace Resident",
    system_prompt: "Private test prompt; never rendered in the chat history.",
    state: {},
  });
  assert.equal(createdResident.success, true, "the resident is created through the runtime-aware House API");
  const resident = createdResident.data;
  assert.equal(
    runtime.activeSessions.has(resident.id),
    true,
    "the test resident is provisioned in the injected runtime before it receives a turn",
  );
  const conversation = server.storage.createConversation({
    id: "legacy-browser-workspace-conversation",
    resident_id: resident.id,
    title: "Legacy workspace conversation",
    summary: "Preserve the original Chat & Work transcript across Space Rail navigation.",
  });
  const userMessage = "LEGACY_CHAT_WORK_USER_HISTORY_SENTINEL";
  const assistantMessage = "LEGACY_CHAT_WORK_ASSISTANT_HISTORY_SENTINEL";
  server.storage.createConversationMessage({
    conversation_id: conversation.id,
    role: "user",
    content: userMessage,
  });
  server.storage.createConversationMessage({
    conversation_id: conversation.id,
    role: "assistant",
    content: assistantMessage,
  });

  const browser = await launchChromium();
  t.after(() => browser.close());
  const target = await browser.cdp.send("Target.createTarget", { url: "about:blank" });
  const attached = await browser.cdp.send("Target.attachToTarget", {
    targetId: target.targetId,
    flatten: true,
  });
  const sessionId = attached.sessionId;
  await browser.cdp.send("Page.enable", {}, sessionId);
  await browser.cdp.send("Runtime.enable", {}, sessionId);
  await browser.cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 1440,
    height: 1000,
    deviceScaleFactor: 1,
    mobile: false,
  }, sessionId);

  await browser.cdp.send("Page.navigate", {
    url: `${baseUrl}/?house_space=common-room`,
  }, sessionId);
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "document.readyState === 'complete' && Boolean(document.querySelector('#ownerLoginForm'))",
    "the built-in WebUI login form",
  );
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "(() => { const modal = document.querySelector('#ownerLoginModal'); return modal && getComputedStyle(modal).display !== 'none'; })()",
    "the unauthenticated owner login dialog",
  );

  const submitted = await browser.cdp.evaluate(sessionId, `(() => {
    const input = document.querySelector("#ownerApiKey");
    const submit = document.querySelector("#ownerLoginSubmit");
    if (!input || !submit) return false;
    input.value = ${JSON.stringify(TEST_OWNER_API_KEY)};
    input.dispatchEvent(new Event("input", { bubbles: true }));
    submit.click();
    return true;
  })()`);
  assert.equal(submitted, true, "the real login form accepts the owner API key");

  await waitForBrowser(
    browser.cdp,
    sessionId,
    "(() => { const modal = document.querySelector('#ownerLoginModal'); const shell = document.querySelector('#houseSpaceShell'); return modal && getComputedStyle(modal).display === 'none' && shell && !shell.hidden && shell.dataset.route === 'common-room'; })()",
    "the authenticated Common Room shell",
  );

  const openedLegacy = await browser.cdp.evaluate(sessionId, `(() => {
    const button = document.querySelector('#houseSpaceShell [data-space-route="legacy"]');
    if (!button) return false;
    button.click();
    return true;
  })()`);
  assert.equal(openedLegacy, true, "the explicit Legacy Chat & Work entry is available");

  await waitForBrowser(
    browser.cdp,
    sessionId,
    "(() => { const shell = document.querySelector('#houseSpaceShell'); const app = document.querySelector('.app'); return shell?.hidden === true && app && !app.inert && !app.hasAttribute('aria-hidden') && app.getBoundingClientRect().width > 0; })()",
    "the original legacy application becoming the active full-page surface",
  );
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "Array.from(document.querySelectorAll('#residentList .resident-item')).some(item => item.textContent.includes('Legacy Workspace Resident'))",
    "the legacy resident list loading",
  );

  const selectedResident = await browser.cdp.evaluate(sessionId, `(() => {
    const item = Array.from(document.querySelectorAll('#residentList .resident-item'))
      .find(candidate => candidate.textContent.includes('Legacy Workspace Resident'));
    if (!item) return false;
    item.click();
    return true;
  })()`);
  assert.equal(selectedResident, true, "the original resident list remains interactive");

  await waitForBrowser(
    browser.cdp,
    sessionId,
    `document.querySelector('#workspaceResidentName')?.textContent.includes('Legacy Workspace Resident') &&
      document.querySelector('#chatContainer')?.innerText.includes(${JSON.stringify(assistantMessage)})`,
    "the selected resident's original conversation history",
  );
  const legacyWorkspace = await browser.cdp.evaluate(sessionId, `(() => {
    const app = document.querySelector('.app');
    const input = document.querySelector('#messageInput');
    const send = document.querySelector('#sendBtn');
    const chat = document.querySelector('#chatContainer');
    return {
      appVisible: Boolean(app && app.getBoundingClientRect().width > 0 && app.getBoundingClientRect().height > 0),
      appInert: Boolean(app?.inert),
      shellHidden: document.querySelector('#houseSpaceShell')?.hidden === true,
      residentName: document.querySelector('#workspaceResidentName')?.textContent || "",
      userHistoryVisible: chat?.innerText.includes(${JSON.stringify(userMessage)}) || false,
      assistantHistoryVisible: chat?.innerText.includes(${JSON.stringify(assistantMessage)}) || false,
      composerVisible: Boolean(input && input.getClientRects().length && getComputedStyle(input).visibility !== "hidden"),
      sendButtonVisible: Boolean(send && send.getClientRects().length && getComputedStyle(send).visibility !== "hidden"),
    };
  })()`);
  assert.equal(legacyWorkspace.appVisible, true);
  assert.equal(legacyWorkspace.appInert, false);
  assert.equal(legacyWorkspace.shellHidden, true);
  assert.ok(legacyWorkspace.residentName.includes("Legacy Workspace Resident"));
  assert.equal(legacyWorkspace.userHistoryVisible, true);
  assert.equal(legacyWorkspace.assistantHistoryVisible, true);
  assert.equal(legacyWorkspace.composerVisible, true);
  assert.equal(legacyWorkspace.sendButtonVisible, true);

  await browser.cdp.evaluate(sessionId, "window.history.back()");
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "(() => { const shell = document.querySelector('#houseSpaceShell'); const app = document.querySelector('.app'); return !shell?.hidden && shell?.dataset.route === 'common-room' && app?.inert === true; })()",
    "browser Back restoring the Space Rail and inerting the covered legacy app",
  );

  await browser.cdp.evaluate(sessionId, "window.history.forward()");
  await waitForBrowser(
    browser.cdp,
    sessionId,
    `(() => {
      const shell = document.querySelector('#houseSpaceShell');
      const app = document.querySelector('.app');
      const chat = document.querySelector('#chatContainer');
      return shell?.hidden === true && !app?.inert &&
        chat?.innerText.includes(${JSON.stringify(assistantMessage)});
    })()`,
    "browser Forward restoring the working Legacy Chat & Work transcript",
  );

  const prompt = "LEGACY_CHAT_WORK_SUBMISSION_SENTINEL";
  const responseText = "LEGACY_CHAT_WORK_RESPONSE: " + prompt;
  const clickedSend = await browser.cdp.evaluate(sessionId, `(() => {
    const input = document.querySelector("#messageInput");
    const send = document.querySelector("#sendBtn");
    if (!input || !send || send.disabled) return false;
    input.value = ${JSON.stringify(prompt)};
    input.dispatchEvent(new Event("input", { bubbles: true }));
    if (send.disabled) return false;
    send.click();
    return true;
  })()`);
  assert.equal(clickedSend, true, "the legacy composer submits an actual message");

  await waitForBrowser(
    browser.cdp,
    sessionId,
    `document.querySelector("#chatContainer")?.innerText.includes(${JSON.stringify(responseText)})`,
    "the House turn response rendered in the legacy transcript",
  );

  const submittedTurn = await browser.cdp.evaluate(sessionId, `(() => ({
    route: document.querySelector("#houseSpaceShell")?.hidden === true ? "legacy" : "space-rail",
    promptVisible: document.querySelector("#chatContainer")?.innerText.includes(${JSON.stringify(prompt)}) || false,
    responseVisible: document.querySelector("#chatContainer")?.innerText.includes(${JSON.stringify(responseText)}) || false,
    composerCleared: document.querySelector("#messageInput")?.value === "",
    sendEnabled: document.querySelector("#sendBtn")?.disabled === false,
  }))()`);
  assert.equal(submittedTurn.route, "legacy");
  assert.equal(submittedTurn.promptVisible, true);
  assert.equal(submittedTurn.responseVisible, true);
  assert.equal(submittedTurn.composerCleared, true);
  assert.equal(submittedTurn.sendEnabled, true);

  const persistedMessages = server.storage.listConversationMessages(conversation.id);
  assert.equal(persistedMessages.length, 4, "the original history and the new exchange are persisted");
  assert.equal(persistedMessages[2].role, "user");
  assert.equal(persistedMessages[2].content, prompt);
  assert.equal(persistedMessages[3].role, "assistant");
  assert.equal(persistedMessages[3].content, responseText);
  assert.equal(persistedMessages[3].metadata.reply_to_message_id, persistedMessages[2].id);
});


test("real Chromium surfaces owner tool approvals and keeps approve-once scoped to one invocation", {
  timeout: 90000,
}, async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const approvalRequest = {
    residentId: "legacy-browser-approval-resident",
    residentName: "Approval Test Resident",
    toolName: "house_workspace_write",
    description: "Update the owner-approved project note.",
    arguments: {
      operation: "update",
      path: "notes/owner-approval.md",
      content: "First invocation content",
    },
    sessionId: "owner-approval-conversation",
  };
  const firstDecisionPromise = server.toolApprovalManager.request(approvalRequest);
  const firstPending = server.toolApprovalManager.listPending()[0];
  assert.ok(firstPending, "the test creates a pending resident approval before owner login");

  t.after(() => {
    for (const pending of server.toolApprovalManager.listPending()) {
      server.toolApprovalManager.decide(
        pending.id,
        { decision: "deny", reason: "Browser acceptance cleanup" },
        createOwnerPrincipal(),
      );
    }
  });

  const browser = await launchChromium();
  t.after(() => browser.close());
  const target = await browser.cdp.send("Target.createTarget", { url: "about:blank" });
  const attached = await browser.cdp.send("Target.attachToTarget", {
    targetId: target.targetId,
    flatten: true,
  });
  const sessionId = attached.sessionId;
  await browser.cdp.send("Page.enable", {}, sessionId);
  await browser.cdp.send("Runtime.enable", {}, sessionId);
  await browser.cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 1440,
    height: 1000,
    deviceScaleFactor: 1,
    mobile: false,
  }, sessionId);

  await browser.cdp.send("Page.navigate", {
    url: `${baseUrl}/?house_space=common-room`,
  }, sessionId);
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "document.readyState === 'complete' && Boolean(document.querySelector('#ownerLoginForm'))",
    "the built-in WebUI login form",
  );
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "(() => { const modal = document.querySelector('#ownerLoginModal'); return modal && getComputedStyle(modal).display !== 'none'; })()",
    "the unauthenticated owner login dialog",
  );

  const loginSubmitted = await browser.cdp.evaluate(sessionId, `(() => {
    const input = document.querySelector("#ownerApiKey");
    const submit = document.querySelector("#ownerLoginSubmit");
    if (!input || !submit) return false;
    input.value = ${JSON.stringify(TEST_OWNER_API_KEY)};
    input.dispatchEvent(new Event("input", { bubbles: true }));
    submit.click();
    return true;
  })()`);
  assert.equal(loginSubmitted, true, "the real owner login form accepts the owner API key");

  await waitForBrowser(
    browser.cdp,
    sessionId,
    "(() => { const modal = document.querySelector('#ownerLoginModal'); const shell = document.querySelector('#houseSpaceShell'); return modal && getComputedStyle(modal).display === 'none' && shell && !shell.hidden && shell.dataset.route === 'common-room'; })()",
    "the authenticated Common Room shell",
  );

  await waitForBrowser(
    browser.cdp,
    sessionId,
    `(() => {
      const modal = document.querySelector("#toolApprovalsModal");
      const list = document.querySelector("#toolApprovalsList");
      return modal && !modal.classList.contains("hidden") &&
        list?.innerText.includes("Approval Test Resident requests house_workspace_write") &&
        list?.innerText.includes("notes/owner-approval.md") &&
        list?.innerText.includes("First invocation content") &&
        Array.from(list.querySelectorAll("button")).some(button => button.textContent.trim() === "Approve once");
    })()`,
    "the owner approval popup showing the exact pending invocation",
  );

  const clickedFirstApproval = await browser.cdp.evaluate(sessionId, `(() => {
    const button = Array.from(document.querySelectorAll("#toolApprovalsList button"))
      .find(candidate => candidate.textContent.trim() === "Approve once");
    if (!button || button.disabled) return false;
    button.click();
    return true;
  })()`);
  assert.equal(clickedFirstApproval, true, "the owner can choose Approve once in the real popup");

  await waitForBrowser(
    browser.cdp,
    sessionId,
    'document.querySelector("#toolApprovalsList")?.innerText.includes("There are no pending resident tool requests.")',
    "the first invocation disappearing after the owner decision",
  );
  const firstDecision = await firstDecisionPromise;
  assert.equal(firstDecision.approved, true);
  assert.equal(firstDecision.invocationId, firstPending.id);
  assert.equal(firstDecision.sessionApproved, undefined,
    "Approve once does not create a conversation-scoped standing grant");

  const secondDecisionPromise = server.toolApprovalManager.request({
    ...approvalRequest,
    arguments: {
      operation: "update",
      path: "notes/owner-approval.md",
      content: "Second invocation content",
    },
  });
  assert.equal(server.toolApprovalManager.listPending().length, 1,
    "a later invocation of the same tool type still needs its own decision");

  await waitForBrowser(
    browser.cdp,
    sessionId,
    `(() => {
      const modal = document.querySelector("#toolApprovalsModal");
      const list = document.querySelector("#toolApprovalsList");
      return modal && !modal.classList.contains("hidden") &&
        list?.innerText.includes("Second invocation content") &&
        Array.from(list.querySelectorAll("button")).some(button => button.textContent.trim() === "Approve once");
    })()`,
    "a second invocation appearing separately in the owner approval popup",
  );

  const clickedSecondApproval = await browser.cdp.evaluate(sessionId, `(() => {
    const button = Array.from(document.querySelectorAll("#toolApprovalsList button"))
      .find(candidate => candidate.textContent.trim() === "Approve once");
    if (!button || button.disabled) return false;
    button.click();
    return true;
  })()`);
  assert.equal(clickedSecondApproval, true);
  await waitForBrowser(
    browser.cdp,
    sessionId,
    'document.querySelector("#toolApprovalsList")?.innerText.includes("There are no pending resident tool requests.")',
    "the second invocation disappearing after its separate owner decision",
  );

  const secondDecision = await secondDecisionPromise;
  assert.equal(secondDecision.approved, true);
  assert.equal(secondDecision.sessionApproved, undefined);
  assert.equal(server.toolApprovalManager.listPending().length, 0);
});


test("real Chromium shows owner Developer Access configuration without exposing secrets or contacting GitHub", {
  timeout: 90000,
}, async t => {
  const secret = "owner-developer-status-secret-token-sentinel";
  const repositoryOwner = "private-developer-allowlist-owner";
  const repositoryName = "private-developer-allowlist-repository";
  let githubRequests = 0;
  const { server, baseUrl } = await startIsolatedServer(t, {
    developerGithubToken: secret,
    developerRepositories: [{ owner: repositoryOwner, name: repositoryName }],
    developerFetch: async () => {
      githubRequests += 1;
      throw new Error("Developer Access status must not contact GitHub.");
    },
  });

  const browser = await launchChromium();
  t.after(() => browser.close());
  const target = await browser.cdp.send("Target.createTarget", { url: "about:blank" });
  const attached = await browser.cdp.send("Target.attachToTarget", {
    targetId: target.targetId,
    flatten: true,
  });
  const sessionId = attached.sessionId;
  await browser.cdp.send("Page.enable", {}, sessionId);
  await browser.cdp.send("Runtime.enable", {}, sessionId);
  await browser.cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 1440,
    height: 1000,
    deviceScaleFactor: 1,
    mobile: false,
  }, sessionId);

  await browser.cdp.send("Page.navigate", {
    url: `${baseUrl}/?house_space=common-room`,
  }, sessionId);
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "document.readyState === 'complete' && Boolean(document.querySelector('#ownerLoginForm'))",
    "the built-in WebUI login form",
  );
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "(() => { const modal = document.querySelector('#ownerLoginModal'); return modal && getComputedStyle(modal).display !== 'none'; })()",
    "the unauthenticated owner login dialog",
  );

  const loginSubmitted = await browser.cdp.evaluate(sessionId, `(() => {
    const input = document.querySelector("#ownerApiKey");
    const submit = document.querySelector("#ownerLoginSubmit");
    if (!input || !submit) return false;
    input.value = ${JSON.stringify(TEST_OWNER_API_KEY)};
    input.dispatchEvent(new Event("input", { bubbles: true }));
    submit.click();
    return true;
  })()`);
  assert.equal(loginSubmitted, true, "the real owner login form accepts the owner API key");

  await waitForBrowser(
    browser.cdp,
    sessionId,
    "(() => { const modal = document.querySelector('#ownerLoginModal'); const rail = document.querySelector('#houseAdminRail'); return modal && getComputedStyle(modal).display === 'none' && rail && !rail.hidden; })()",
    "the authenticated owner administration rail",
  );

  const openedAdminMenu = await browser.cdp.evaluate(sessionId, `(() => {
    const button = document.querySelector("#houseAdminMenuButton");
    if (!button || button.hidden) return false;
    button.click();
    return true;
  })()`);
  assert.equal(openedAdminMenu, true);
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "(() => { const menu = document.querySelector('#sidebarMenu'); return menu && !menu.hidden && menu.getAttribute('aria-hidden') === 'false'; })()",
    "the owner administration menu",
  );

  const openedOperations = await browser.cdp.evaluate(sessionId, `(() => {
    const tab = document.querySelector("#operationsMenuCategoryTab");
    if (!tab || tab.hidden) return false;
    tab.click();
    return true;
  })()`);
  assert.equal(openedOperations, true);
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "document.querySelector('#operationsMenuPanel')?.hidden === false",
    "the Operations category",
  );

  const openedDeveloperAccess = await browser.cdp.evaluate(sessionId, `(() => {
    const button = document.querySelector("#developerAccessBtn");
    if (!button || button.hidden || button.closest("[hidden]")) return false;
    button.click();
    return true;
  })()`);
  assert.equal(openedDeveloperAccess, true, "Developer Access is reachable from the owner Operations menu");

  const status = await waitForBrowser(
    browser.cdp,
    sessionId,
    `(() => {
      const root = document.querySelector("#developerAccessModal");
      const text = root?.innerText || "";
      return root && !root.classList.contains("hidden") &&
        text.includes("Configuration present") &&
        text.includes("This is a local configuration check only.") &&
        text.includes("has not contacted GitHub") &&
        text.includes("explicit house_developer grant at execution time.")
        ? {
            text,
            credentialPresent: text.includes("GitHub credential") && text.includes("Present"),
            repositoryCount: text.includes("Allowlisted repositories") && text.includes("1"),
            capability: text.includes("Required resident grant") && text.includes("house_developer"),
          }
        : null;
    })()`,
    "the local Developer Access status and its explicit safety boundary",
  );

  assert.equal(status.credentialPresent, true);
  assert.equal(status.repositoryCount, true);
  assert.equal(status.capability, true);
  assert.equal(status.text.includes(secret), false, "the configured GitHub credential is never rendered");
  assert.equal(status.text.includes(repositoryOwner), false, "the private repository owner is never rendered");
  assert.equal(status.text.includes(repositoryName), false, "the private repository name is never rendered");
  assert.equal(githubRequests, 0, "opening or refreshing this page does not contact GitHub");

  const configuration = server.developerService.status();
  assert.deepEqual(configuration, {
    configured: true,
    repository_count: 1,
    credential_present: true,
  });
  assert.equal(githubRequests, 0);
});


test("real Chromium lets the owner appoint and release a resident through Roles & Offices without granting role capability", {
  timeout: 90000,
}, async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const resident = server.storage.createResident({
    id: "browser-roles-offices-resident",
    name: "Roles UI Resident",
    system_prompt: "Private role UI acceptance prompt.",
    state: { identity_marker: "resident-identity-preserved" },
  });

  const browser = await launchChromium();
  t.after(() => browser.close());
  const target = await browser.cdp.send("Target.createTarget", { url: "about:blank" });
  const attached = await browser.cdp.send("Target.attachToTarget", {
    targetId: target.targetId,
    flatten: true,
  });
  const sessionId = attached.sessionId;
  await browser.cdp.send("Page.enable", {}, sessionId);
  await browser.cdp.send("Runtime.enable", {}, sessionId);
  await browser.cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 1440,
    height: 1000,
    deviceScaleFactor: 1,
    mobile: false,
  }, sessionId);

  await browser.cdp.send("Page.navigate", {
    url: baseUrl + "/?house_space=common-room",
  }, sessionId);
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "document.readyState === 'complete' && Boolean(document.querySelector('#ownerLoginForm'))",
    "the built-in owner login form",
  );
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "(() => { const modal = document.querySelector('#ownerLoginModal'); return modal && getComputedStyle(modal).display !== 'none'; })()",
    "the owner login dialog",
  );

  const loginSubmitted = await browser.cdp.evaluate(sessionId, "(() => { const input = document.querySelector('#ownerApiKey'); const submit = document.querySelector('#ownerLoginSubmit'); if (!input || !submit) return false; input.value = " + JSON.stringify(TEST_OWNER_API_KEY) + "; input.dispatchEvent(new Event('input', { bubbles: true })); submit.click(); return true; })()");
  assert.equal(loginSubmitted, true, "the real owner login form accepts the owner API key");
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "(() => { const modal = document.querySelector('#ownerLoginModal'); const rail = document.querySelector('#houseAdminRail'); return modal && getComputedStyle(modal).display === 'none' && rail && !rail.hidden; })()",
    "the authenticated owner administration rail",
  );

  const openedMenu = await browser.cdp.evaluate(sessionId, "(() => { const button = document.querySelector('#houseAdminMenuButton'); if (!button || button.hidden) return false; button.click(); return true; })()");
  assert.equal(openedMenu, true);
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "(() => { const menu = document.querySelector('#sidebarMenu'); return menu && !menu.hidden && menu.getAttribute('aria-hidden') === 'false'; })()",
    "the owner administration menu",
  );

  const openedPeopleMemory = await browser.cdp.evaluate(sessionId, "(() => { const tab = document.querySelector('#peopleMemoryMenuCategoryTab'); if (!tab || tab.hidden) return false; tab.click(); return true; })()");
  assert.equal(openedPeopleMemory, true);
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "document.querySelector('#peopleMemoryMenuPanel')?.hidden === false",
    "the People & Memory category",
  );

  const openedRoles = await browser.cdp.evaluate(sessionId, "(() => { const button = document.querySelector('#rolesOfficesBtn'); if (!button || button.hidden || button.closest('[hidden]')) return false; button.click(); return true; })()");
  assert.equal(openedRoles, true, "Roles & Offices is reachable from the owner People & Memory menu");
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "(() => { const root = document.querySelector('#rolesOfficesModal'); return root && !root.classList.contains('hidden') && root.innerText.includes('Standard operating roles'); })()",
    "the owner Roles & Offices page",
  );

  const createSteward = await browser.cdp.evaluate(sessionId, "(() => { const button = Array.from(document.querySelectorAll('#rolesOfficesModal button')).find(item => item.textContent.trim() === 'Create House Steward'); if (!button || button.disabled) return false; button.click(); return true; })()");
  assert.equal(createSteward, true, "the owner can create the standard Steward role from the page");
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "Array.from(document.querySelectorAll('#rolesOfficesModal .owner-admin-role-card')).some(card => card.innerText.includes('House Steward'))",
    "the newly created House Steward office card",
  );

  const submittedAppointment = await browser.cdp.evaluate(sessionId, "(() => { const card = Array.from(document.querySelectorAll('#rolesOfficesModal .owner-admin-role-card')).find(item => item.innerText.includes('House Steward')); const form = card?.querySelector('.owner-admin-appoint-form'); const select = form?.querySelector('select'); const submit = form?.querySelector('button[type=submit]'); if (!select || !submit) return false; select.value = " + JSON.stringify(resident.id) + "; submit.click(); return true; })()");
  assert.equal(submittedAppointment, true, "the owner can select the active resident and submit an appointment");
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "(() => { const card = Array.from(document.querySelectorAll('#rolesOfficesModal .owner-admin-role-card')).find(item => item.innerText.includes('House Steward')); return card && card.innerText.includes('Roles UI Resident') && card.innerText.includes('Capability house_steward') && card.innerText.includes('Not granted') && Array.from(card.querySelectorAll('button')).some(button => button.textContent.trim() === 'End appointment'); })()",
    "the resident's active appointment and separate capability status",
  );

  const assignedCapability = server.api.listResidentCapabilities(resident.id).data
    .find(item => item.capability === "house_steward");
  assert.equal(assignedCapability?.enabled, false,
    "appointing a resident does not grant the separate house_steward capability");
  const assignedResident = server.storage.getResident(resident.id);
  assert.equal(assignedResident.name, "Roles UI Resident");
  assert.deepEqual(assignedResident.state, { identity_marker: "resident-identity-preserved" });

  const endedAppointment = await browser.cdp.evaluate(sessionId, "(() => { window.confirm = () => true; const card = Array.from(document.querySelectorAll('#rolesOfficesModal .owner-admin-role-card')).find(item => item.innerText.includes('House Steward')); const button = Array.from(card?.querySelectorAll('button') || []).find(item => item.textContent.trim() === 'End appointment'); if (!button || button.disabled) return false; button.click(); return true; })()");
  assert.equal(endedAppointment, true, "the owner can end the active appointment in the real page");
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "(() => { const card = Array.from(document.querySelectorAll('#rolesOfficesModal .owner-admin-role-card')).find(item => item.innerText.includes('House Steward')); return card && card.innerText.includes('Unassigned') && card.innerText.includes('No active appointment'); })()",
    "the role returning to an unassigned state",
  );

  const role = server.storage.db.prepare(
    "SELECT id FROM house_roles WHERE slug = ?",
  ).get("house-steward");
  assert.ok(role, "the role record remains after ending its appointment");
  const assignments = server.storage.listRoleAssignments(role.id);
  assert.equal(assignments.length, 1);
  assert.ok(assignments[0].ended_at, "the appointment is retained as historical institutional record");
  assert.equal(server.storage.getResident(resident.id).name, "Roles UI Resident",
    "ending the appointment does not delete or rename the resident");
  assert.equal(server.api.listResidentCapabilities(resident.id).data
    .find(item => item.capability === "house_steward")?.enabled, false);
});


test("real Chromium lets the owner connect and scan a House Library folder and grant a resident Reading Room access", {
  timeout: 90000,
}, async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const resident = server.storage.createResident({
    id: "browser-library-owner-resident",
    name: "Library UI Resident",
    system_prompt: "Private Library UI acceptance prompt.",
    state: {},
  });
  const fixtures = await mkdtemp(join(tmpdir(), "house-library-owner-browser-"));
  const root = join(fixtures, "collection");
  const shelf = join(root, "Science Fiction");
  const originalText = "A human-supplied book file. House must catalogue it without modifying the source.";
  await mkdir(shelf, { recursive: true });
  const textPath = join(shelf, "A Quiet Orbit.txt");
  await writeFile(textPath, originalText, "utf8");
  await writeFile(join(shelf, "Unsupported Manuscript.pdf"), "PDF is deliberately not catalogued.");
  t.after(async () => { await rm(fixtures, { recursive: true, force: true }); });

  const browser = await launchChromium();
  t.after(() => browser.close());
  const target = await browser.cdp.send("Target.createTarget", { url: "about:blank" });
  const attached = await browser.cdp.send("Target.attachToTarget", {
    targetId: target.targetId,
    flatten: true,
  });
  const sessionId = attached.sessionId;
  await browser.cdp.send("Page.enable", {}, sessionId);
  await browser.cdp.send("Runtime.enable", {}, sessionId);
  await browser.cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 1440,
    height: 1000,
    deviceScaleFactor: 1,
    mobile: false,
  }, sessionId);

  await browser.cdp.send("Page.navigate", {
    url: baseUrl + "/?house_space=common-room",
  }, sessionId);
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "document.readyState === 'complete' && Boolean(document.querySelector('#ownerLoginForm'))",
    "the built-in owner login form",
  );
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "(() => { const modal = document.querySelector('#ownerLoginModal'); return modal && getComputedStyle(modal).display !== 'none'; })()",
    "the owner login dialog",
  );

  const loginSubmitted = await browser.cdp.evaluate(sessionId, "(() => { const input = document.querySelector('#ownerApiKey'); const submit = document.querySelector('#ownerLoginSubmit'); if (!input || !submit) return false; input.value = " + JSON.stringify(TEST_OWNER_API_KEY) + "; input.dispatchEvent(new Event('input', { bubbles: true })); submit.click(); return true; })()");
  assert.equal(loginSubmitted, true);
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "(() => { const modal = document.querySelector('#ownerLoginModal'); const rail = document.querySelector('#houseAdminRail'); return modal && getComputedStyle(modal).display === 'none' && rail && !rail.hidden; })()",
    "the authenticated owner administration rail",
  );

  const openedMenu = await browser.cdp.evaluate(sessionId, "(() => { const button = document.querySelector('#houseAdminMenuButton'); if (!button || button.hidden) return false; button.click(); return true; })()");
  assert.equal(openedMenu, true);
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "(() => { const menu = document.querySelector('#sidebarMenu'); return menu && !menu.hidden && menu.getAttribute('aria-hidden') === 'false'; })()",
    "the owner administration menu",
  );

  const openedOperations = await browser.cdp.evaluate(sessionId, "(() => { const tab = document.querySelector('#operationsMenuCategoryTab'); if (!tab || tab.hidden) return false; tab.click(); return true; })()");
  assert.equal(openedOperations, true);
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "document.querySelector('#operationsMenuPanel')?.hidden === false",
    "the Operations category",
  );

  const openedLibrary = await browser.cdp.evaluate(sessionId, "(() => { const button = document.querySelector('#houseLibraryBtn'); if (!button || button.hidden || button.closest('[hidden]')) return false; button.click(); return true; })()");
  assert.equal(openedLibrary, true, "House Library is reachable from the owner Operations menu");
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "(() => { const root = document.querySelector('#houseLibraryModal'); return root && !root.classList.contains('hidden') && root.innerText.includes('Library source folder'); })()",
    "the owner House Library page",
  );

  const savedSource = await browser.cdp.evaluate(sessionId, "(() => { const root = document.querySelector('#houseLibraryModal'); const input = root?.querySelector('input[name=\"library-root\"]'); const form = input?.closest('form'); const submit = form?.querySelector('button[type=\"submit\"]'); if (!input || !form || !submit) return false; input.value = " + JSON.stringify(root) + "; input.dispatchEvent(new Event('input', { bubbles: true })); submit.click(); return true; })()");
  assert.equal(savedSource, true, "the owner can submit a source folder through the page");
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "document.querySelector('#houseLibraryModal [role=\"status\"]')?.innerText.includes('Library source folder saved')",
    "the Library source folder being saved",
  );

  const scanned = await browser.cdp.evaluate(sessionId, "(() => { const root = document.querySelector('#houseLibraryModal'); const button = Array.from(root?.querySelectorAll('button') || []).find(item => item.textContent.trim() === 'Scan now'); if (!button || button.disabled) return false; button.click(); return true; })()");
  assert.equal(scanned, true, "the owner can start a read-only catalogue scan");
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "(() => { const root = document.querySelector('#houseLibraryModal'); const text = root?.innerText || ''; return text.includes('A Quiet Orbit') && text.includes('TXT') && text.includes('Present') && text.includes('Catalog inventory'); })()",
    "the scanned TXT book appearing in the owner catalogue",
  );

  const catalogue = await browser.cdp.evaluate(sessionId, "(() => { const root = document.querySelector('#houseLibraryModal'); return { text: root?.innerText || '', paths: Array.from(root?.querySelectorAll('.owner-admin-assignment-row') || []).map(row => row.innerText) }; })()");
  assert.equal(catalogue.text.includes("Unsupported Manuscript.pdf"), false,
    "unsupported PDFs are not added to the Library catalogue");
  assert.ok(catalogue.paths.some(row => row.includes("A Quiet Orbit")),
    "the supported book appears as a catalogue entry");
  assert.equal(await readFile(textPath, "utf8"), originalText,
    "scanning leaves the user-supplied source file unchanged");

  const enabled = await browser.cdp.evaluate(sessionId, "(() => { const root = document.querySelector('#houseLibraryModal'); const section = Array.from(root?.querySelectorAll('.owner-admin-section') || []).find(item => item.querySelector('h3')?.textContent.trim() === 'Reading Room access'); const row = Array.from(section?.querySelectorAll('.owner-admin-assignment-row') || []).find(item => item.innerText.includes('Library UI Resident')); const button = Array.from(row?.querySelectorAll('button') || []).find(item => item.textContent.trim() === 'Enable Reading Room'); if (!button || button.disabled) return false; button.click(); return true; })()");
  assert.equal(enabled, true, "the owner can enable the resident's separate Reading Room grant");
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "(() => { const root = document.querySelector('#houseLibraryModal'); const section = Array.from(root?.querySelectorAll('.owner-admin-section') || []).find(item => item.querySelector('h3')?.textContent.trim() === 'Reading Room access'); const row = Array.from(section?.querySelectorAll('.owner-admin-assignment-row') || []).find(item => item.innerText.includes('Library UI Resident')); return row?.innerText.includes('Reader capability enabled') && Array.from(row.querySelectorAll('button')).some(button => button.textContent.trim() === 'Disable Reading Room'); })()",
    "the resident's Reading Room capability update in the owner page",
  );
  const readerCapability = server.api.listResidentCapabilities(resident.id).data
    .find(item => item.capability === "house_library_reader");
  assert.equal(readerCapability?.enabled, true,
    "the owner UI updates the resident capability through the House API");
});


test("real Chromium lets the owner inspect mixed Space membership without private content or membership overrides", {
  timeout: 90000,
}, async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const human = createUser(server, "Spaces Directory Human");
  const humanPeer = createUser(server, "Spaces Directory Peer");
  const activeResident = server.storage.createResident({
    id: "browser-spaces-directory-active-resident",
    name: "Spaces Directory Resident",
    system_prompt: "SPACES_PRIVATE_PROMPT_SENTINEL",
    state: { private_marker: "SPACES_PRIVATE_STATE_SENTINEL" },
  });
  const inactiveResident = server.storage.createResident({
    id: "browser-spaces-directory-inactive-resident",
    name: "Spaces Directory Inactive Resident",
    system_prompt: "Inactive resident private prompt.",
    state: {},
  });
  server.storage.deactivateResident(inactiveResident.id, "Excluded from the active House roster.");
  assert.equal(server.storage.getResident(inactiveResident.id).status, "deactivated");

  const commonRoom = server.storage.getCanonicalRoom("common", "house", "house-owner");
  const residentHome = server.storage.getCanonicalRoom("resident_home", "resident", activeResident.id);
  assert.ok(commonRoom, "the canonical Common Room exists");
  assert.ok(residentHome, "creating a resident provisions its Personal Space");

  const humanRoom = server.storage.createRoom({
    id: "browser-spaces-directory-human-room",
    name: "Astronomy Circle",
    description: "Public room metadata for directory search.",
    type: "private",
    owner_kind: "user",
    owner_id: human.user.id,
  });
  assert.ok(humanRoom);
  assert.ok(server.storage.addRoomMemberForActor(
    humanRoom.id, "user", humanPeer.user.id, "member", "from_acceptance",
  ));
  assert.ok(server.storage.addRoomMemberForActor(
    humanRoom.id, "resident", activeResident.id, "member", "from_acceptance",
  ));

  const privateConversation = server.storage.createConversation({
    resident_id: activeResident.id,
    room_id: humanRoom.id,
    title: "SPACES_PRIVATE_CONVERSATION_TITLE_SENTINEL",
    summary: "SPACES_PRIVATE_CONVERSATION_SUMMARY_SENTINEL",
    created_by_user_id: human.user.id,
  });
  server.storage.createConversationMessage({
    conversation_id: privateConversation.id,
    role: "assistant",
    content: "SPACES_PRIVATE_CONVERSATION_BODY_SENTINEL",
  });

  const browser = await launchChromium();
  t.after(() => browser.close());
  const target = await browser.cdp.send("Target.createTarget", { url: "about:blank" });
  const attached = await browser.cdp.send("Target.attachToTarget", {
    targetId: target.targetId,
    flatten: true,
  });
  const sessionId = attached.sessionId;
  await browser.cdp.send("Page.enable", {}, sessionId);
  await browser.cdp.send("Runtime.enable", {}, sessionId);
  await browser.cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 1440,
    height: 1000,
    deviceScaleFactor: 1,
    mobile: false,
  }, sessionId);

  await browser.cdp.send("Page.navigate", {
    url: baseUrl + "/?house_space=common-room",
  }, sessionId);
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "document.readyState === 'complete' && Boolean(document.querySelector('#ownerLoginForm'))",
    "the built-in owner login form",
  );
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "(() => { const modal = document.querySelector('#ownerLoginModal'); return modal && getComputedStyle(modal).display !== 'none'; })()",
    "the owner login dialog",
  );

  const loginSubmitted = await browser.cdp.evaluate(sessionId,
    "(() => { const input = document.querySelector('#ownerApiKey'); const submit = document.querySelector('#ownerLoginSubmit'); if (!input || !submit) return false; input.value = " +
    JSON.stringify(TEST_OWNER_API_KEY) +
    "; input.dispatchEvent(new Event('input', { bubbles: true })); submit.click(); return true; })()");
  assert.equal(loginSubmitted, true, "the real owner login form accepts the owner API key");
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "(() => { const modal = document.querySelector('#ownerLoginModal'); const rail = document.querySelector('#houseAdminRail'); return modal && getComputedStyle(modal).display === 'none' && rail && !rail.hidden; })()",
    "the authenticated owner administration rail",
  );

  const openedAdminMenu = await browser.cdp.evaluate(sessionId,
    "(() => { const button = document.querySelector('#houseAdminMenuButton'); if (!button || button.hidden) return false; button.click(); return true; })()");
  assert.equal(openedAdminMenu, true);
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "(() => { const menu = document.querySelector('#sidebarMenu'); return menu && !menu.hidden && menu.getAttribute('aria-hidden') === 'false'; })()",
    "the owner administration menu",
  );

  const openedHouseCategory = await browser.cdp.evaluate(sessionId,
    "(() => { const tab = document.querySelector('#houseMenuCategoryTab'); if (!tab || tab.hidden) return false; tab.click(); return true; })()");
  assert.equal(openedHouseCategory, true);
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "document.querySelector('#houseMenuPanel')?.hidden === false",
    "the House administration category",
  );

  const spyInstalled = await browser.cdp.evaluate(sessionId,
    "(() => { window.__spacesDirectoryRequests = []; window.__spacesAllApiRequests = []; const originalFetch = window.fetch.bind(window); window.fetch = async (input, init = {}) => { const rawUrl = typeof input === 'string' ? input : input?.url; const pathname = new URL(String(rawUrl || ''), window.location.href).pathname; const method = String(init.method || input?.method || 'GET').toUpperCase(); const initiatorStack = new Error().stack || ''; const response = await originalFetch(input, init); if (pathname.startsWith('/api/v1/')) { const record = { pathname, method, requestBody: typeof init.body === \"string\" ? init.body : null, status: response.status, body: await response.clone().text() }; window.__spacesAllApiRequests.push(record); if (initiatorStack.includes('owner-admin-pages.js')) window.__spacesDirectoryRequests.push(record); } return response; }; return true; })()");
  assert.equal(spyInstalled, true, "the browser records requests made by this page");

  const openedSpaces = await browser.cdp.evaluate(sessionId,
    "(() => { const button = document.querySelector('#spacesMembershipBtn'); if (!button || button.hidden || button.closest('[hidden]')) return false; button.click(); return true; })()");
  assert.equal(openedSpaces, true, "Spaces & Membership is reachable in the owner House menu");

  await waitForBrowser(
    browser.cdp,
    sessionId,
    "(() => { const root = document.querySelector('#spacesMembershipModal'); const status = root?.querySelector('.owner-admin-page-status'); return root && !root.classList.contains('hidden') && status?.innerText.includes('Loaded ') && root.querySelectorAll('.owner-admin-space-card').length > 0; })()",
    "the owner Spaces & Membership directory finishing its room and membership loads",
  );

  const pageState = await browser.cdp.evaluate(sessionId,
    "(() => { const root = document.querySelector('#spacesMembershipModal'); const cards = Array.from(root?.querySelectorAll('.owner-admin-space-card') || []); for (const card of cards) card.open = true; const byName = name => cards.find(card => card.querySelector('summary')?.innerText.includes(name)); const common = byName('Common Room'); const human = byName('Astronomy Circle'); const names = card => Array.from(card?.querySelectorAll('.owner-admin-space-member-identity strong') || []).map(item => item.textContent.trim()); return { text: root?.innerText || '', html: root?.innerHTML || '', commonNames: names(common), humanRoomNames: names(human), humanRoomSearch: human?.dataset.search || '', buttonLabels: Array.from(root?.querySelectorAll('button') || []).map(button => button.textContent.trim()), requests: window.__spacesDirectoryRequests || [], allRequests: window.__spacesAllApiRequests || [] }; })()");
  assert.ok(pageState.commonNames.includes(human.user.display_name),
    "the Common Room roster shows the active human participant");
  assert.ok(pageState.commonNames.includes(humanPeer.user.display_name),
    "the Common Room roster shows the second active human participant");
  assert.ok(pageState.commonNames.includes(activeResident.name),
    "the Common Room roster shows the active resident");
  assert.equal(pageState.commonNames.includes(inactiveResident.name), false,
    "deactivated residents are excluded from the Common Room roster");

  assert.ok(pageState.humanRoomNames.includes(human.user.display_name),
    "the private user-owned room shows its human owner");
  assert.ok(pageState.humanRoomNames.includes(humanPeer.user.display_name),
    "the private user-owned room shows its other human member");
  assert.ok(pageState.humanRoomNames.includes(activeResident.name),
    "the private user-owned room shows its resident member");

  assert.ok(pageState.text.includes("read-only"),
    "the page explains that this is a read-only directory");
  assert.ok(pageState.text.includes("does not add owner invite"),
    "the page makes clear that owner-side invitation and removal controls are not provided");
  assert.equal(pageState.buttonLabels.some(label => /invite|accept|remove|kick|add member|remove member/i.test(label)), false,
    "the owner directory exposes no invitation or membership-override buttons");

  const searchResults = await browser.cdp.evaluate(sessionId,
    "(() => { const root = document.querySelector('#spacesMembershipModal'); const search = root?.querySelector('input[type=search]'); const card = Array.from(root?.querySelectorAll('.owner-admin-space-card') || []).find(item => item.querySelector('summary')?.innerText.includes('Astronomy Circle')); if (!search || !card) return null; const check = query => { search.value = query; search.dispatchEvent(new Event('input', { bubbles: true })); return !card.hidden; }; const byName = check('Astronomy Circle'); const byType = check('private'); const byOwner = check(" +
    JSON.stringify(human.user.id) +
    "); const byMember = check('Spaces Directory Resident'); const noMatch = !check('spaces-directory-no-such-room'); search.value = ''; search.dispatchEvent(new Event('input', { bubbles: true })); return { byName, byType, byOwner, byMember, noMatch }; })()");
  assert.ok(searchResults, "the room directory exposes its filter input");
  assert.equal(searchResults.byName, true, "search matches room names");
  assert.equal(searchResults.byType, true, "search matches room type");
  assert.equal(searchResults.byOwner, true, "search matches room owner metadata");
  assert.equal(searchResults.byMember, true, "search matches public member names");
  assert.equal(searchResults.noMatch, true, "a non-matching filter hides the room card");

  const apiRequests = pageState.requests;
  assert.ok(apiRequests.length > 0, "the Spaces & Membership page makes its own room metadata requests");
  assert.equal(apiRequests.every(request => request.method === "GET" &&
    (request.pathname === "/api/v1/rooms" ||
      /^\/api\/v1\/rooms\/[^/]+\/members$/.test(request.pathname))), true,
  "calls initiated by owner-admin-pages.js are limited to the room list and per-room membership projections; observed: " +
    JSON.stringify(apiRequests.map(({ pathname, method }) => ({ pathname, method }))));
  const roomListRequests = apiRequests.filter(request => request.pathname === "/api/v1/rooms");
  const memberRequests = apiRequests.filter(request => request.pathname !== "/api/v1/rooms");
  assert.equal(roomListRequests.length, 1, "the directory loads the room list once");
  const roomList = JSON.parse(roomListRequests[0].body);
  assert.equal(roomList.success, true);
  assert.ok(Array.isArray(roomList.data));
  assert.equal(memberRequests.length, roomList.data.length,
    "the directory requests one membership projection for each listed room");

  const commonMemberRequest = memberRequests.find(request =>
    request.pathname === "/api/v1/rooms/" + commonRoom.id + "/members");
  const humanRoomMemberRequest = memberRequests.find(request =>
    request.pathname === "/api/v1/rooms/" + humanRoom.id + "/members");
  assert.ok(commonMemberRequest, "the directory loads Common Room's public membership projection");
  assert.ok(humanRoomMemberRequest, "the directory loads the human-owned room's public membership projection");
  const commonRoster = JSON.parse(commonMemberRequest.body).data;
  const humanRoomRoster = JSON.parse(humanRoomMemberRequest.body).data;
  assert.ok(commonRoster.some(member => member.member_kind === "user" &&
    member.user?.display_name === human.user.display_name));
  assert.ok(commonRoster.some(member => member.member_kind === "resident" &&
    member.resident?.name === activeResident.name));
  assert.equal(commonRoster.some(member => member.member_kind === "resident" &&
    member.resident?.name === inactiveResident.name), false);

  for (const member of [...commonRoster, ...humanRoomRoster]) {
    assert.equal(Object.hasOwn(member, "system_prompt"), false);
    assert.equal(Object.hasOwn(member, "state"), false);
    assert.equal(Object.hasOwn(member, "runtime_info"), false);
    if (member.user) {
      assert.deepEqual(Object.keys(member.user).sort(), ["display_name", "id"],
        "human membership contains only public identity fields");
    }
    if (member.resident) {
      assert.deepEqual(Object.keys(member.resident).sort(), ["id", "name"],
        "resident membership contains only public identity fields");
    }
  }

  const capturedResponses = pageState.allRequests.map(request => request.body).join("\n");
  for (const sentinel of [
    "SPACES_PRIVATE_PROMPT_SENTINEL",
    "SPACES_PRIVATE_STATE_SENTINEL",
    "SPACES_PRIVATE_CONVERSATION_TITLE_SENTINEL",
    "SPACES_PRIVATE_CONVERSATION_SUMMARY_SENTINEL",
    "SPACES_PRIVATE_CONVERSATION_BODY_SENTINEL",
    human.key,
    humanPeer.key,
  ]) {
    assert.equal(pageState.text.includes(sentinel), false,
      "private data is absent from the owner directory: " + sentinel);
    assert.equal(pageState.html.includes(sentinel), false,
      "private data is absent from the owner directory DOM: " + sentinel);
    assert.equal(capturedResponses.includes(sentinel), false,
      "private data is absent from the directory API responses: " + sentinel);
  }
});


test("real Chromium lets the owner review Steward requests and proposals without granting implementation authority", {
  timeout: 90000,
}, async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const steward = server.storage.createResident({
    id: "browser-owner-stewardship-resident",
    name: "Browser Stewardship Resident",
    system_prompt: "STEWARD_PRIVATE_PROMPT_SENTINEL",
    state: { private_marker: "STEWARD_PRIVATE_STATE_SENTINEL" },
  });
  const stewardRole = server.storage.createRole({
    slug: "house-steward",
    name: "House Steward",
    charter: "Coordinates bounded operational review and proposes improvements for owner consideration.",
  });
  assert.ok(stewardRole);
  assert.ok(server.storage.assignResidentToRole(stewardRole.id, steward.id, "house-owner"));
  assert.notEqual(
    server.storage.isResidentCapabilityEnabled(steward.id, "house_steward"),
    true,
    "the browser fixture appoints a Steward without granting the separate Steward capability",
  );

  const summonId = "browser-owner-stewardship-summon";
  const proposalId = "browser-owner-stewardship-proposal";
  const now = new Date().toISOString();
  server.storage.db.prepare(`
    INSERT INTO house_owner_summons (
      id, issue_id, episode_started_at, issue_revision, source_event_id,
      source_event_cursor, subsystem, title, severity, decision_needed,
      owner_reason, safe_state, status, created_at, updated_at
    ) VALUES (
      :id, :issue_id, :episode_started_at, 1, :source_event_id,
      1, 'storage', :title, 'high', :decision_needed,
      :owner_reason, :safe_state, 'open', :created_at, :updated_at
    )
  `).run({
    ":id": summonId,
    ":issue_id": "browser-owner-stewardship-storage",
    ":episode_started_at": now,
    ":source_event_id": "browser-owner-stewardship-source-event",
    ":title": "Storage requires an owner decision",
    ":decision_needed": "Choose whether to expand storage or approve a separate retention review.",
    ":owner_reason": "The bounded automatic cleanup did not reclaim enough space.",
    ":safe_state": "House preserved resident and conversation data and paused further cleanup.",
    ":created_at": now,
    ":updated_at": now,
  });
  server.storage.db.prepare(`
    INSERT INTO house_owner_summon_events (
      id, summon_id, event_id, source_event_id, event_type, actor_kind,
      actor_id, event_data_json, created_at
    ) VALUES (
      :id, :summon_id, :event_id, :source_event_id, 'created', 'house',
      'house', '{}', :created_at
    )
  `).run({
    ":id": "browser-owner-stewardship-summon-created",
    ":summon_id": summonId,
    ":event_id": "browser-owner-stewardship-created-event",
    ":source_event_id": "browser-owner-stewardship-source-event",
    ":created_at": now,
  });

  // Seed the owner-review queue through the same durable tables used by the
  // resident proposal flow. The retrospective reference is deliberately a
  // fixture identifier; this browser test focuses on the owner's review UI.
  server.storage.db.prepare(`
    INSERT INTO house_role_steward_improvement_proposals (
      id, role_id, title, category, problem_statement, proposed_change,
      expected_benefit, risk_assessment, validation_plan, rollback_plan,
      retrospective_ids_json, status, originating_turn_id, originating_call_id,
      created_by_resident_id, created_at
    ) VALUES (
      :id, :role_id, :title, 'reliability', :problem_statement, :proposed_change,
      :expected_benefit, :risk_assessment, :validation_plan, :rollback_plan,
      :retrospective_ids_json, 'pending_owner_review', :turn_id, :call_id,
      :resident_id, :created_at
    )
  `).run({
    ":id": proposalId,
    ":role_id": stewardRole.id,
    ":title": "Improve bounded storage cleanup reporting",
    ":problem_statement": "The current owner summary does not make the cleanup boundary and retained data easy to distinguish.",
    ":proposed_change": "Add a concise before-and-after storage summary with explicit skipped and retained categories.",
    ":expected_benefit": "The owner can understand what House attempted without inspecting private resident data.",
    ":risk_assessment": "The report must not include paths, conversation contents, resident prompts, or raw process output.",
    ":validation_plan": "Verify the counts against an isolated fixture and ensure sensitive sentinels never appear.",
    ":rollback_plan": "Remove the summary projection and retain the existing safe cleanup behavior.",
    ":retrospective_ids_json": JSON.stringify(["browser-owner-stewardship-retrospective-fixture"]),
    ":turn_id": "browser-owner-stewardship-turn",
    ":call_id": "browser-owner-stewardship-call",
    ":resident_id": steward.id,
    ":created_at": now,
  });
  server.storage.db.prepare(`
    INSERT INTO house_role_steward_improvement_events (
      id, proposal_id, actor_kind, actor_id, event_type, details_json, created_at
    ) VALUES (
      :id, :proposal_id, 'resident', :actor_id, 'submitted', :details, :created_at
    )
  `).run({
    ":id": "browser-owner-stewardship-proposal-submitted",
    ":proposal_id": proposalId,
    ":actor_id": steward.id,
    ":details": JSON.stringify({ category: "reliability", title: "Improve bounded storage cleanup reporting" }),
    ":created_at": now,
  });

  const browser = await launchChromium();
  t.after(() => browser.close());
  const target = await browser.cdp.send("Target.createTarget", { url: "about:blank" });
  const attached = await browser.cdp.send("Target.attachToTarget", {
    targetId: target.targetId,
    flatten: true,
  });
  const sessionId = attached.sessionId;
  await browser.cdp.send("Page.enable", {}, sessionId);
  await browser.cdp.send("Runtime.enable", {}, sessionId);
  await browser.cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 1440,
    height: 1000,
    deviceScaleFactor: 1,
    mobile: false,
  }, sessionId);

  await browser.cdp.send("Page.navigate", {
    url: baseUrl + "/?house_space=common-room",
  }, sessionId);
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "document.readyState === 'complete' && Boolean(document.querySelector('#ownerLoginForm'))",
    "the built-in owner login form",
  );
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "(() => { const modal = document.querySelector('#ownerLoginModal'); return modal && getComputedStyle(modal).display !== 'none'; })()",
    "the owner login dialog",
  );

  const loginSubmitted = await browser.cdp.evaluate(sessionId,
    "(() => { const input = document.querySelector('#ownerApiKey'); const submit = document.querySelector('#ownerLoginSubmit'); if (!input || !submit) return false; input.value = " +
    JSON.stringify(TEST_OWNER_API_KEY) +
    "; input.dispatchEvent(new Event('input', { bubbles: true })); submit.click(); return true; })()");
  assert.equal(loginSubmitted, true);
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "(() => { const modal = document.querySelector('#ownerLoginModal'); const rail = document.querySelector('#houseAdminRail'); return modal && getComputedStyle(modal).display === 'none' && rail && !rail.hidden; })()",
    "the authenticated owner administration rail",
  );

  const spyInstalled = await browser.cdp.evaluate(sessionId,
    "(() => { window.__stewardshipRequests = []; window.__allStewardshipBrowserApiRequests = []; const originalFetch = window.fetch.bind(window); window.fetch = async (input, init = {}) => { const rawUrl = typeof input === 'string' ? input : input?.url; const pathname = new URL(String(rawUrl || ''), window.location.href).pathname; const method = String(init.method || input?.method || 'GET').toUpperCase(); const initiatorStack = new Error().stack || ''; const response = await originalFetch(input, init); if (pathname.startsWith('/api/v1/')) { const record = { pathname, method, requestBody: typeof init.body === 'string' ? init.body : null, status: response.status, body: await response.clone().text() }; window.__allStewardshipBrowserApiRequests.push(record); if (initiatorStack.includes('owner-admin-pages.js')) window.__stewardshipRequests.push(record); } return response; }; return true; })()");
  assert.equal(spyInstalled, true);

  const adminOpened = await browser.cdp.evaluate(sessionId,
    "(() => { const button = document.querySelector('#houseAdminMenuButton'); if (!button || button.hidden) return false; button.click(); return true; })()");
  assert.equal(adminOpened, true);
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "(() => { const menu = document.querySelector('#sidebarMenu'); return menu && !menu.hidden && menu.getAttribute('aria-hidden') === 'false'; })()",
    "the owner administration menu",
  );

  const operationsOpened = await browser.cdp.evaluate(sessionId,
    "(() => { const tab = document.querySelector('#operationsMenuCategoryTab'); if (!tab || tab.hidden) return false; tab.click(); return true; })()");
  assert.equal(operationsOpened, true);
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "document.querySelector('#operationsMenuPanel')?.hidden === false",
    "the Operations administration category",
  );

  const stewardshipOpened = await browser.cdp.evaluate(sessionId,
    "(() => { const button = document.querySelector('#ownerStewardshipBtn'); if (!button || button.hidden || button.closest('[hidden]')) return false; button.click(); return true; })()");
  assert.equal(stewardshipOpened, true);
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "(() => { const root = document.querySelector('#ownerStewardshipModal'); const status = root?.querySelector('.owner-admin-page-status'); return root && !root.classList.contains('hidden') && status?.innerText.startsWith('Updated '); })()",
    "the owner Stewardship overview loading its live digest",
  );

  const overview = await browser.cdp.evaluate(sessionId,
    "(() => { const root = document.querySelector('#ownerStewardshipModal'); return { text: root?.innerText || '', tabs: Array.from(root?.querySelectorAll('[role=tab]') || []).map(tab => ({ label: tab.innerText.trim(), selected: tab.getAttribute('aria-selected') })), requests: window.__stewardshipRequests || [] }; })()");
  assert.ok(overview.text.includes("Stewardship"));
  assert.ok(overview.text.includes("House Steward"));
  assert.ok(overview.text.includes(steward.name));
  assert.ok(overview.text.includes("Storage requires an owner decision"));
  assert.equal(overview.tabs.length, 4, "the Stewardship page exposes Overview, Owner Requests, Activity, and Improvements tabs");
  assert.equal(overview.tabs[0].selected, "true");

  const requestsTabOpened = await browser.cdp.evaluate(sessionId,
    "(() => { const tab = Array.from(document.querySelectorAll('#ownerStewardshipModal [role=tab]')).find(item => item.innerText.trim() === 'Owner Requests'); if (!tab) return false; tab.click(); return true; })()");
  assert.equal(requestsTabOpened, true);
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "document.querySelector('#ownerStewardshipModal')?.innerText.includes('Storage requires an owner decision')",
    "the owner request list showing the seeded open intervention",
  );

  const acknowledgeClicked = await browser.cdp.evaluate(sessionId,
    "(() => { const root = document.querySelector('#ownerStewardshipModal'); const card = Array.from(root?.querySelectorAll('.owner-admin-request-card') || []).find(item => item.innerText.includes('Storage requires an owner decision')); const button = Array.from(card?.querySelectorAll('button') || []).find(item => item.innerText.trim() === 'Acknowledge'); if (!button) return false; button.click(); return true; })()");
  assert.equal(acknowledgeClicked, true, "the owner can acknowledge a pending request from the browser UI");
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "(() => { const status = document.querySelector('#ownerStewardshipModal .owner-admin-page-status'); return status?.innerText.startsWith('Updated '); })()",
    "the Stewardship page refreshing after acknowledgment",
  );
  assert.equal(server.storage.getHouseOwnerSummon(summonId).status, "acknowledged");
  assert.equal(server.storage.getHouseOwnerSummon(summonId).acknowledged_by_user_id, "house-owner");
  const summonEvents = server.storage.listHouseOwnerSummonEvents(summonId);
  assert.deepEqual(summonEvents.map(event => event.event_type), ["acknowledged", "created"]);
  assert.equal(summonEvents[0].actor_kind, "owner");

  const improvementsTabOpened = await browser.cdp.evaluate(sessionId,
    "(() => { const tab = Array.from(document.querySelectorAll('#ownerStewardshipModal [role=tab]')).find(item => item.innerText.trim() === 'Improvements'); if (!tab) return false; tab.click(); return true; })()");
  assert.equal(improvementsTabOpened, true);
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "(() => { const root = document.querySelector('#ownerStewardshipModal'); const status = root?.querySelector('.owner-admin-page-status'); return root?.innerText.includes('Improve bounded storage cleanup reporting') && status?.innerText.includes('Loaded 1 of 1'); })()",
    "the Steward proposal queue showing the pending proposal",
  );

  const proposalDetailsOpened = await browser.cdp.evaluate(sessionId,
    "(() => { const root = document.querySelector('#ownerStewardshipModal'); const card = Array.from(root?.querySelectorAll('.owner-admin-proposal-card') || []).find(item => item.innerText.includes('Improve bounded storage cleanup reporting')); const details = card?.querySelector('.owner-admin-proposal-details'); const review = card?.querySelector('.owner-admin-proposal-review'); if (!details || !review) return false; details.open = true; review.open = true; return { text: card.innerText, maxLength: review.querySelector('textarea')?.maxLength }; })()");
  assert.ok(proposalDetailsOpened);
  assert.ok(proposalDetailsOpened.text.includes("Problem"));
  assert.ok(proposalDetailsOpened.text.includes("Proposed change"));
  assert.ok(proposalDetailsOpened.text.includes("Expected benefit"));
  assert.ok(proposalDetailsOpened.text.includes("Risks and boundaries"));
  assert.ok(proposalDetailsOpened.text.includes("Validation plan"));
  assert.ok(proposalDetailsOpened.text.includes("Rollback plan"));
  assert.ok(proposalDetailsOpened.text.includes("Owner review only"));
  assert.ok(proposalDetailsOpened.text.includes("does not authorize code changes"));
  assert.equal(proposalDetailsOpened.maxLength, 1200, "the owner note input enforces the documented bound");

  const reviewSubmitted = await browser.cdp.evaluate(sessionId,
    "(() => { const root = document.querySelector('#ownerStewardshipModal'); const card = Array.from(root?.querySelectorAll('.owner-admin-proposal-card') || []).find(item => item.innerText.includes('Improve bounded storage cleanup reporting')); const decision = card?.querySelector('select[aria-label=\"Steward proposal decision\"]'); const note = card?.querySelector('textarea'); const form = card?.querySelector('.owner-admin-proposal-review-form'); if (!decision || !note || !form) return false; decision.value = 'accept_for_planning'; decision.dispatchEvent(new Event('change', { bubbles: true })); note.value = 'Planning only; implementation and capability grants remain separate owner decisions.'; form.querySelector('button[type=submit]')?.click(); return true; })()");
  assert.equal(reviewSubmitted, true);
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "document.querySelector('#ownerStewardshipModal .owner-admin-page-status')?.innerText.includes('Accept for planning recorded')",
    "the owner UI confirming that the planning-only decision was recorded",
  );

  const reviewedProposal = server.storage.getRoleStewardImprovementProposal(proposalId);
  assert.equal(reviewedProposal.status, "accepted_for_planning");
  assert.equal(reviewedProposal.reviewed_by_owner_id, "house-owner");
  assert.equal(reviewedProposal.review_note,
    "Planning only; implementation and capability grants remain separate owner decisions.");
  assert.equal(reviewedProposal.version, 2);
  assert.deepEqual(reviewedProposal.events.map(event => event.event_type), [
    "submitted", "accepted_for_planning",
  ]);
  assert.equal(reviewedProposal.events[1].actor_kind, "owner");
  assert.equal(reviewedProposal.events[1].details.decision, "accept_for_planning");
  assert.notEqual(
    server.storage.isResidentCapabilityEnabled(steward.id, "house_steward"),
    true,
    "accepting a proposal for planning does not grant the Steward capability",
  );

  const acceptedFilter = await browser.cdp.evaluate(sessionId,
    "(() => { const root = document.querySelector('#ownerStewardshipModal'); const filter = root?.querySelector('select[aria-label=\"Filter Steward proposals\"]'); if (!filter) return false; filter.value = 'accepted_for_planning'; filter.dispatchEvent(new Event('change', { bubbles: true })); return true; })()");
  assert.equal(acceptedFilter, true);
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "(() => { const root = document.querySelector('#ownerStewardshipModal'); return root?.innerText.includes('Improve bounded storage cleanup reporting') && root?.innerText.includes('Planning only; implementation and capability grants remain separate owner decisions.'); })()",
    "the accepted-for-planning proposal appearing in its filtered review history",
  );

  const pageRequests = await browser.cdp.evaluate(sessionId,
    "(() => ({ requests: window.__stewardshipRequests || [], all: window.__allStewardshipBrowserApiRequests || [] }))()");
  assert.ok(pageRequests.requests.length > 0);
  assert.equal(pageRequests.requests.every(request =>
    (request.method === "GET" &&
      (request.pathname === "/api/v1/owner/stewardship/digest" ||
       request.pathname === "/api/v1/owner/summons" ||
       request.pathname === "/api/v1/owner/stewardship/improvements")) ||
    (request.method === "POST" &&
      (request.pathname === "/api/v1/owner/summons/" + summonId + "/acknowledge" ||
       request.pathname === "/api/v1/owner/stewardship/improvements/" + proposalId + "/review"))), true,
  "Stewardship owner-page calls stay within digest, request, proposal-list, acknowledge, and review endpoints: " +
    JSON.stringify(pageRequests.requests.map(({ pathname, method }) => ({ pathname, method }))));
  const reviewPosts = pageRequests.requests.filter(request =>
    request.method === "POST" && request.pathname.endsWith("/" + proposalId + "/review"));
  assert.equal(reviewPosts.length, 1, "the UI submits exactly one explicit proposal review decision");
  const reviewBody = JSON.parse(reviewPosts[0].requestBody);
  assert.deepEqual(reviewBody, {
    decision: "accept_for_planning",
    note: "Planning only; implementation and capability grants remain separate owner decisions.",
  });

  const allResponses = pageRequests.all.map(request => request.body).join("\n");
  for (const sentinel of [
    "STEWARD_PRIVATE_PROMPT_SENTINEL",
    "STEWARD_PRIVATE_STATE_SENTINEL",
  ]) {
    assert.equal(allResponses.includes(sentinel), false,
      "Stewardship API responses do not expose resident-private data: " + sentinel);
  }
});


test("real Chromium verifies responsive Space Rail anchoring, skip navigation, and reduced motion", {
  timeout: 90000,
}, async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const browser = await launchChromium();
  t.after(() => browser.close());

  const target = await browser.cdp.send("Target.createTarget", { url: "about:blank" });
  const attached = await browser.cdp.send("Target.attachToTarget", {
    targetId: target.targetId,
    flatten: true,
  });
  const sessionId = attached.sessionId;
  await browser.cdp.send("Page.enable", {}, sessionId);
  await browser.cdp.send("Runtime.enable", {}, sessionId);
  await browser.cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 1440,
    height: 1000,
    deviceScaleFactor: 1,
    mobile: false,
  }, sessionId);

  await browser.cdp.send("Page.navigate", {
    url: baseUrl + "/?house_space=common-room",
  }, sessionId);
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "document.readyState === 'complete' && Boolean(document.querySelector('#ownerLoginForm'))",
    "the built-in owner login form",
  );
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "(() => { const modal = document.querySelector('#ownerLoginModal'); return modal && getComputedStyle(modal).display !== 'none'; })()",
    "the owner login dialog",
  );

  const loginSubmitted = await browser.cdp.evaluate(sessionId,
    "(() => { const input = document.querySelector('#ownerApiKey'); const submit = document.querySelector('#ownerLoginSubmit'); if (!input || !submit) return false; input.value = " +
    JSON.stringify(TEST_OWNER_API_KEY) +
    "; input.dispatchEvent(new Event('input', { bubbles: true })); submit.click(); return true; })()");
  assert.equal(loginSubmitted, true);
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "(() => { const modal = document.querySelector('#ownerLoginModal'); const shell = document.querySelector('#houseSpaceShell'); const admin = document.querySelector('#houseSpaceAdminButton'); return modal && getComputedStyle(modal).display === 'none' && shell && !shell.hidden && admin && !admin.hidden; })()",
    "the authenticated owner Space Rail and its Administration control",
  );

  const desktopLayout = await browser.cdp.evaluate(sessionId, "(() => {
    const rail = document.querySelector('.house-space-rail');
    const admin = document.querySelector('#houseSpaceAdminButton');
    const skip = document.querySelector('.house-skip-link');
    const railRect = rail.getBoundingClientRect();
    const adminRect = admin.getBoundingClientRect();
    return {
      direction: getComputedStyle(rail).flexDirection,
      railBottom: railRect.bottom,
      adminBottom: adminRect.bottom,
      adminTop: adminRect.top,
      railTop: railRect.top,
      railHeight: railRect.height,
      adminVisible: !admin.hidden && admin.getClientRects().length > 0,
      skipHref: skip?.getAttribute('href') || null,
      skipBottomBeforeFocus: skip?.getBoundingClientRect().bottom ?? null,
    };
  })()");
  assert.equal(desktopLayout.direction, "column");
  assert.equal(desktopLayout.adminVisible, true);
  assert.ok(desktopLayout.adminBottom <= desktopLayout.railBottom);
  assert.ok(desktopLayout.railBottom - desktopLayout.adminBottom <= 20,
    "desktop Administration remains anchored at the bottom of the vertical Space Rail");
  assert.ok(desktopLayout.adminTop > desktopLayout.railTop + desktopLayout.railHeight / 2);
  assert.equal(desktopLayout.skipHref, "#houseSpaceMain");
  assert.ok(desktopLayout.skipBottomBeforeFocus < 0,
    "the skip link stays off-screen until keyboard focus reaches it");

  const skipFocused = await browser.cdp.evaluate(sessionId, "(() => {
    const skip = document.querySelector('.house-skip-link');
    skip?.focus();
    const rect = skip?.getBoundingClientRect();
    return {
      focused: document.activeElement === skip,
      top: rect?.top ?? -1,
      bottom: rect?.bottom ?? -1,
    };
  })()");
  assert.equal(skipFocused.focused, true);
  assert.ok(skipFocused.top >= 0 && skipFocused.bottom <= 100,
    "focusing the skip link brings it into the visible viewport");

  await browser.cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 390,
    height: 844,
    deviceScaleFactor: 1,
    mobile: true,
    screenWidth: 390,
    screenHeight: 844,
  }, sessionId);
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "getComputedStyle(document.querySelector('.house-space-rail')).flexDirection === 'row'",
    "the horizontal Space Rail at a narrow viewport",
  );

  const mobileLayout = await browser.cdp.evaluate(sessionId, "(() => {
    const rail = document.querySelector('.house-space-rail');
    const admin = document.querySelector('#houseSpaceAdminButton');
    const legacy = rail?.querySelector('[data-space-route=legacy]');
    return {
      direction: getComputedStyle(rail).flexDirection,
      overflowX: getComputedStyle(rail).overflowX,
      adminAfterLegacy: Boolean(legacy && admin && legacy.compareDocumentPosition(admin) & Node.DOCUMENT_POSITION_FOLLOWING),
      adminTabIndex: admin?.tabIndex ?? -1,
      railScrollWidth: rail?.scrollWidth ?? 0,
      railClientWidth: rail?.clientWidth ?? 0,
    };
  })()");
  assert.equal(mobileLayout.direction, "row");
  assert.equal(mobileLayout.overflowX, "auto");
  assert.equal(mobileLayout.adminAfterLegacy, true,
    "Administration stays at the far end of the horizontal rail after the other utility destinations");
  assert.equal(mobileLayout.adminTabIndex, 0);
  assert.ok(mobileLayout.railScrollWidth >= mobileLayout.railClientWidth);

  const mobileFocus = await browser.cdp.evaluate(sessionId, "(() => {
    const rail = document.querySelector('.house-space-rail');
    const admin = document.querySelector('#houseSpaceAdminButton');
    rail.scrollLeft = 0;
    admin.focus();
    const railRect = rail.getBoundingClientRect();
    const adminRect = admin.getBoundingClientRect();
    return {
      focused: document.activeElement === admin,
      scrollLeft: rail.scrollLeft,
      railLeft: railRect.left,
      railRight: railRect.right,
      adminLeft: adminRect.left,
      adminRight: adminRect.right,
      adminWidth: adminRect.width,
      adminHeight: adminRect.height,
    };
  })()");
  assert.equal(mobileFocus.focused, true);
  assert.ok(mobileFocus.adminWidth >= 44 && mobileFocus.adminHeight >= 44,
    "the mobile Administration touch target remains at least 44 by 44 CSS pixels");
  assert.ok(mobileFocus.adminLeft >= mobileFocus.railLeft - 1 &&
    mobileFocus.adminRight <= mobileFocus.railRight + 1,
  "keyboard focus scrolls the horizontal rail far enough to reveal Administration");

  const adminOpened = await browser.cdp.evaluate(sessionId,
    "(() => { const button = document.querySelector('#houseSpaceAdminButton'); if (!button || button.hidden) return false; button.click(); return true; })()");
  assert.equal(adminOpened, true);
  await waitForBrowser(
    browser.cdp,
    sessionId,
    "(() => { const menu = document.querySelector('#sidebarMenu'); const button = document.querySelector('#houseSpaceAdminButton'); return menu && !menu.hidden && menu.getAttribute('aria-hidden') === 'false' && button?.getAttribute('aria-expanded') === 'true'; })()",
    "the Administration menu opening from the mobile Space Rail",
  );

  await browser.cdp.send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-reduced-motion", value: "reduce" }],
  }, sessionId);
  const reducedMotion = await browser.cdp.evaluate(sessionId, "(() => {
    const button = document.querySelector('#houseSpaceAdminButton');
    const durations = getComputedStyle(button).transitionDuration.split(',').map(value => {
      const trimmed = value.trim();
      const duration = Number.parseFloat(trimmed) || 0;
      return trimmed.endsWith('ms') ? duration / 1000 : duration;
    });
    return {
      preferenceHonored: matchMedia('(prefers-reduced-motion: reduce)').matches,
      maxTransitionSeconds: Math.max(0, ...durations),
    };
  })()");
  assert.equal(reducedMotion.preferenceHonored, true);
  assert.ok(reducedMotion.maxTransitionSeconds <= 0.00001,
    "the Space Rail honors reduced motion by removing its animated transition");
});
