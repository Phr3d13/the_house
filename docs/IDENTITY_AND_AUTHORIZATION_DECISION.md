# House Identity and Authorization Decision

Status: Accepted as the design direction for the resident-agency foundation
Date: 2026-12-08

## Context

The current HTTP server routes requests directly to House API methods. The server advertises an `X-API-Key` CORS header, but the request path does not validate that header or construct an authenticated principal. Resident IDs in URL paths and request bodies are therefore selectors, not proof of caller identity.

The risk is broader than shared conversations: resident CRUD, settings, goals, tasks, projects, checkpoints, agency cycles, tools, actions, and conversation endpoints are all reachable through the same unauthenticated HTTP boundary. Adding checks only to newly introduced routes would leave the trust model inconsistent.

## Decision

House will own authentication and authorization. No external identity provider is required for the initial local-first deployment.

The server will distinguish three principal classes:

1. **Owner principal** — a human administrator authenticated by a House-managed credential. This principal may administer the House and perform explicitly owner-only actions.
2. **Resident principal** — an internal, server-issued actor context bound to one canonical House resident ID. A resident principal is created only by trusted House runtime orchestration after resolving a resident from House storage. It is never created from a path parameter, JSON field, query parameter, or caller-supplied header.
3. **Unauthenticated principal** — requests that have not established either identity. These receive no access to protected House APIs.

The authenticated principal is passed as request context to authorization policy. Route parameters continue to identify target resources, but never establish the actor.

## Authorization rules

- Owner authority and resident identity are separate. A resident cannot become the owner by claiming an owner ID.
- A resident may act only within its own resident-scoped permissions and explicitly granted shared-resource memberships.
- Shared conversation membership answers whether a resident is a member of a resource; it does not authenticate the HTTP caller.
- Only the authenticated owner may perform owner administration, including owner-controlled archival and approval operations.
- Resident-to-resident operations must carry a trusted resident actor context and validate membership/relationship policy before reading or writing.
- Internal runtime/tool calls use a server-created resident principal. Tool arguments cannot override the actor or widen resource scope.
- Denials should be explicit (401 for missing/invalid authentication, 403 for authenticated but unauthorized) and must not disclose private resource existence unnecessarily.

## Credential handling

- The initial owner credential is generated or configured locally and stored as a secret, never committed to the repository or stored in ordinary House settings.
- Compare credentials using a timing-safe comparison. Do not log credentials, authorization headers, or derived secrets.
- Do not place credentials in URLs.
- Browser clients must not receive a permanent owner secret embedded in JavaScript. A browser session mechanism must protect against CSRF and use secure cookie settings when served over HTTPS.
- CORS is not an authentication mechanism. Wildcard CORS must not be treated as a security boundary.
- Bind local-only deployments to loopback by default. Remote access requires explicit configuration and documented transport protection.

## Implementation sequence

1. Introduce a House-owned principal model and centralized authorization policy, with unit tests that do not open sockets or touch live runtime services.
2. Add local owner authentication and session lifecycle, including credential initialization/rotation and safe failure behavior.
3. Bind authenticated request context at the HTTP boundary and apply a route policy matrix to every protected route, not just agency routes.
4. Add internal-only resident actor context for runtime/tool execution. Do not expose an endpoint that lets clients mint resident principals.
5. Migrate the browser client to the owner session flow without embedding credentials in client assets.
6. Add integration tests using temporary databases, isolated data directories, random ports, and mocked runtime adapters. Cover unauthenticated access, forged resident IDs, owner-only actions, cross-resident access, member/non-member access, expired/invalid sessions, and internal resident calls.
7. Only after the route matrix and tests are complete should network exposure beyond loopback be considered.

## Compatibility and safety

- Preserve existing resident IDs, conversations, runtime mappings, and data. Authentication is additive; it must not rewrite resident identity.
- Keep authentication and authorization contracts House-owned and independent of Letta.
- Keep the existing default model unchanged.
- Do not silently enable insecure compatibility mode. If a migration requires a temporary development bypass, it must be explicit, loopback-only, disabled by default, and impossible to activate accidentally in production.
- Do not claim the service is secure for untrusted networks until all protected routes are covered and the tests pass.

## Explicit non-goals

- No public signup, cloud identity provider, phone-number verification, or subscription dependency.
- No resident-controlled owner credentials.
- No arbitrary client assertion of resident identity.
- No broad rewrite of the server framework as part of the first authentication slice.


## Implemented first enforcement slice

The feature branch now includes `src/security/owner-api-key.js`, which validates a configured owner API key using fixed-length SHA-256 digests and Node's timing-safe comparison. `HouseServer` reads the secret from the `HOUSE_OWNER_API_KEY` environment variable (or an explicit server constructor option) and applies the owner check before dispatching every protected House data/action `/api/` route, including tools and actions. The dedicated `/api/auth/*` session-lifecycle routes apply their own origin and credential rules. The key may be supplied as `X-API-Key` or as a Bearer token.

- Missing or invalid credentials receive HTTP 401.
- If no sufficiently long owner key is configured, API requests fail closed with HTTP 503.
- `/health` and static UI assets remain available for diagnostics and loading.
- No default credential is generated, embedded, or committed.
- The browser UI now prompts for the owner key only after an API 401, exchanges it through `POST /api/auth/login`, and relies on the HttpOnly session cookie for subsequent requests. It does not persist the key in local storage or embed it in client assets.
- Sessions are random opaque tokens, held in memory, expire after eight hours, and are invalidated when the server restarts. Logout revokes the current token through `POST /api/auth/logout`.
- Session lifecycle is isolated in `src/security/owner-session-store.js` and has unit coverage.
- The server now binds to `127.0.0.1` by default. Remote binding requires explicit `HOUSE_HOST` configuration.
- The HTTP boundary currently treats all API callers as the owner. House resident principals and the centralized authorization policy are not yet wired into per-route authorization; residents do not yet authenticate independently over HTTP.
- The owner key may still be supplied directly by trusted API clients using `X-API-Key` or Bearer authentication. Never place that credential in browser JavaScript.

This is a first local operator-authentication boundary, not a completed multi-principal authorization system. Remote deployment should not be considered ready until route-level authorization, CSRF/origin behavior, and integration tests have been verified.


## Browser-session hardening follow-up

The current owner-session implementation additionally:

- Rejects cross-origin state-changing requests when a browser session cookie is used. The check compares the supplied Origin's host and scheme with the request Host and the configured transport; missing Origin remains available for non-browser clients.
- Uses `SameSite=Strict` and `HttpOnly` cookies, with `Secure` on direct HTTPS or when `HOUSE_COOKIE_SECURE=true` behind a trusted TLS-terminating proxy.
- Limits JSON request bodies to 1 MiB and returns HTTP 400 for malformed JSON or 413 for oversized bodies.
- Keeps the server loopback-bound unless `HOUSE_HOST` is explicitly changed.

The origin check now covers browser login, logout, and cookie-authenticated state-changing API requests. Origin-less non-browser clients remain supported. This is defense in depth alongside SameSite cookies, not a substitute for route-level authorization. The current external HTTP principal remains owner-only; the centralized policy is currently used to establish the owner boundary, not yet to authorize resident-specific HTTP actions. Resident actor contexts remain an internal orchestration concern and must be introduced only alongside explicit resident authentication/consent rules.


## Verification status

- GitHub Actions is unavailable because the repository owner's GitHub account is blocked from using Actions by a billing restriction. Do not interpret missing workflow results as either a pass or a code failure.
- Tests have been added for the security policy, owner credential/session primitives, origin validation, resident capability scoping, and runtime turn behavior. They have not been executed in this development environment.
- Static review is not a substitute for running the suite. The owner must run the isolated local test suite before this security milestone is considered verified.


## Resident lifecycle and runtime recovery

Deactivation is a House-owned lifecycle transition, not deletion of resident identity. Once deactivated, a resident cannot start new message turns or agency cycles, cannot obtain House capability tools, and is skipped during startup recovery. The runtime adapter attempts to abort an in-flight SDK turn with a bounded five-second wait, removes its active session mapping, and rejects queued turns after re-checking canonical House status. If the SDK does not confirm cancellation within that bound, the House records a warning rather than blocking deactivation indefinitely; cancellation is then best-effort and must be verified against the runtime during local smoke testing. The resident's House memories, conversations, goals, tasks, relationships, and runtime agent association remain available for owner-controlled reactivation or archival.

Permanent deletion first marks the resident inactive, asks the runtime adapter to stop active work and detach the session, and only then removes the House record. Runtime cleanup must never be treated as deleting the external Letta agent unless a separately reviewed deletion operation explicitly does so.

When an active resident needs a runtime session and no in-memory mapping exists, House first attempts to resume the agent recorded in House-owned `runtime_info`. It creates a new runtime agent only when no prior House-owned agent association exists. Provisioning is serialized per resident to prevent concurrent requests from creating duplicate runtime agents, and canonical status is re-checked after asynchronous startup to close deactivation races.


## Shared conversation membership revocation

The House conversation creator may revoke an invited member while the conversation remains active. Revocation removes only that resident's membership row: it immediately removes access to conversation metadata and history through membership-checked House APIs and prevents further posts. Existing messages remain in the shared transcript as historical contributions, attributed to their original sender. The creator cannot remove themselves; they may archive the conversation instead. Non-creators cannot revoke membership. The revocation is recorded in the creator's House agency activity audit.


Resident status changes are performed through dedicated lifecycle operations, not generic resident PATCH fields. Generic profile updates cannot reactivate a paused resident or bypass deactivation cleanup. The owner may explicitly reactivate a deactivated resident; this restores the same House identity and leaves runtime recovery lazy, resuming the existing runtime association on the next turn.
