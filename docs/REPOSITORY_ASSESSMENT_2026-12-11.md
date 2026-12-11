# Repository Catalog and Static Assessment — 2026-12-11

## Scope and method

This is a static assessment of the current `resident-autonomy-readiness` branch of `Phr3d13/the_house` and the `main` branch of `Phr3d13/the_house_client`. It catalogs the tracked code surface, follows the principal trust and lifecycle boundaries, and records confirmed defects patched during this pass.

It is not a claim that every possible defect has been found. No local checkout, local Ollama instance, live House database, or live Letta process was accessed. The Node test suite was not executed in this assessment. GitHub Actions history was inspected, but the latest failed-run logs were no longer retrievable (GitHub returned 404 for the job log).

## Code catalog

### House server repository

At the time of the inventory, the readiness branch contained 214 tracked files, including:

- 63 JavaScript source files (64 files total under `src/`, including the UI memory note).
- 73 automated `*.test.js` files under `test/`.
- 16 manual/integration test scripts or records under `test/`.
- 32 architecture, design, operational, and feature documents under `docs/`.
- Four standalone smoke-test/helper scripts under `scripts/`.
- Two real-integration runner files under `test_integration/`.

Source subsystem map:

| Subsystem | Files | Responsibility |
| --- | ---: | --- |
| API / server | 2 | HTTP boundary, routing, request parsing, orchestration |
| Storage / schema | 2 | SQLite migrations, canonical records, durable turns, leases |
| Runtime | 15 | House-native runtime, Letta compatibility adapter, lifecycle, process ownership, contracts |
| Inference | 7 | Provider contract, Ollama adapter, admission, broker, residency, model selection |
| Agency | 5 | Autonomy scheduler, durable work stack, experience timeline, dreaming |
| Tools | 7 | Capability registry, execution, approval, diagnostics, workspace access, idempotency |
| Security | 5 | Principal authorization, owner API key/session, request origin, resident capabilities |
| Actions / schedules | 4 | Schedule schemas, registry, cron, scheduler |
| Spaces | 1 | Resident personal and shared House spaces |
| Events / streaming | 2 | Event bus and SSE |
| Context / memory / identity | 3 | Resident context, memory ranking, visual identity |
| Web research | 1 | Public web search/read with destination validation |
| UI | 3 | Server-served client, model catalog, UI memory notes |
| Other | 6 | Configuration, HTTP URL parsing, turn coordination, types, and supporting modules |

### House client repository

The client repository currently contains five tracked files: the browser UI (`index.html`), a small Node HTTP/static-file/API proxy (`server.js`), package metadata, README, and license. It has no automated test suite. The browser UI uses same-origin API paths and an HttpOnly owner session cookie; dynamic resident/message content inspected in this pass is inserted with `textContent` or DOM APIs rather than interpolated into HTML.

## Confirmed findings patched in this pass

### 1. Native model default and precedence were inconsistent

**Finding:** `HouseServer` supplied `ollama/qwen3:4b-instruct` as a default `nativeModel`. That non-null value took precedence in `createDefaultRuntimeAdapter` over the House default model loaded from settings, making the documented low-resource `ollama/qwen3:0.6b` default ineffective for the native runtime unless explicitly overridden.

**Patch:**
- `HouseServer.nativeModel` is now null unless an explicit option or `HOUSE_NATIVE_MODEL` override is supplied.
- The native adapter now falls back to `options.model`, then `ollama/qwen3:0.6b`.
- Tests assert the default model and the HouseServer default-model configuration.

### 2. House server allowed accidental plaintext remote exposure

**Finding:** The server used plain HTTP and accepted arbitrary `HOUSE_HOST` values, including wildcard/LAN interfaces, without an explicit acknowledgement that owner credentials and session traffic would be unencrypted.

**Patch:**
- Loopback binds remain the default.
- Non-loopback binds now fail closed unless `HOUSE_ALLOW_INSECURE_REMOTE=true` (or the equivalent explicit constructor option) is set.
- Explicitly enabled remote binds emit a security warning.
- Added an authorization-boundary test for the default refusal.

**Operational note:** The override does not add TLS. For remote access, bind House to loopback behind a trusted HTTPS reverse proxy. The override is an explicit risk acceptance, not a secure transport mode.

### 3. Client proxy allowed symlink escape from its static root

**Finding:** The client checked lexical path containment but then read the path directly. A symlink located inside the client directory could resolve to a file outside that directory.

**Patch:**
- Resolve the requested asset with `realpath`.
- Enforce containment against the canonical client root before reading.
- Reject non-file targets.
- Add baseline static response headers: `nosniff`, frame denial, no-referrer, and no-store.

### 4. Client proxy could be exposed over plaintext HTTP without explicit acknowledgement

**Finding:** The client listened on loopback by default but accepted non-loopback `CLIENT_HOST` values without a runtime guard.

**Patch:**
- Non-loopback binds now fail closed unless `CLIENT_ALLOW_INSECURE_REMOTE=true`.
- Explicit remote binds emit a warning.
- README documents the opt-in and HTTPS reverse-proxy expectation.

### 5. Generated local runtime/test state was committed

**Finding:** The repository tracked a local Letta `settings.local.json`, a generated House identity, a generated runtime PID record, and a SQLite integration-test database under `test_integration/.test-data/`.

**Patch:**
- Removed those generated local-state files from the readiness branch.
- Added `.letta/settings.local.json` and `test_integration/.test-data/` to `.gitignore`.

### 6. Project documentation contradicted the actual runtime default

**Finding:** `README.md` and `PROJECT_STATUS.md` described Letta as the current/default runtime even though the readiness branch selects `house-text` by default.

**Patch:** Updated both documents to describe House-native as the default and Letta as an explicit compatibility profile.

### 7. Owner sign-in had no failed-attempt throttling

**Finding:** The owner API key comparison was constant-time and required a minimum 32-character configured key, but the login endpoint had no per-address failed-attempt limit.

**Patch:**
- Added an in-memory, bounded failed-login limiter (10 failures per address per 15 minutes, with a bounded address map).
- The HTTP login route checks the limit before reading the credential body, returns 429 with `Retry-After`, records failed credentials, and clears the bucket after a successful login.
- Added unit and HTTP-boundary tests.

### 8. Client proxy could send owner cookies to a remote HTTP API

**Finding:** The client accepted a non-loopback `HOUSE_API_URL` over plain HTTP and forwards browser cookies and authorization headers to that upstream.

**Patch:**
- Non-loopback HTTP upstreams now fail closed unless `CLIENT_ALLOW_INSECURE_API_HTTP=true` is explicitly set.
- Exact browser origins for a trusted HTTPS reverse proxy can be configured through `CLIENT_ALLOWED_ORIGINS`; wildcard origins are not supported.
- `CLIENT_UPSTREAM_ORIGIN` can present the same upstream host/port with an HTTPS origin scheme when House uses secure cookies behind TLS termination.
- Client documentation now describes the remote proxy requirements.

## Controls reviewed with no defect confirmed in the inspected paths

- **Owner HTTP boundary:** `/api/` routes require the owner API key or an ephemeral owner session. Browser login/logout and cookie-authenticated mutations validate Origin; the cookie is HttpOnly and SameSite=Strict. API responses are marked no-store.
- **Principal model:** resident principals are created by trusted House orchestration, not from caller-supplied resident IDs. Owner and resident authorization paths are distinct.
- **Database privacy and ownership:** data directory creation requests mode 0700; SQLite database and existing sidecars are tightened to 0600 on POSIX. The instance lease is acquired before schema mutation.
- **Runtime process ownership:** process discovery is diagnostic; termination paths require ownership verification and use fixed executable/argument arrays rather than a shell.
- **Capability execution:** House tools validate resident scope; tool approval decisions require an owner principal; arbitrary custom JavaScript and arbitrary HTTP schedule actions are disabled.
- **Workspace tools:** read-only, bounded listing/reading/search, sensitive-path exclusions, symlink rejection, and image size/dimension limits are present.
- **Public web research:** validates HTTP(S), blocks private/loopback destinations, validates each redirect, pins DNS answers to the actual request, bounds response size, and applies an overall timeout.
- **Inference cancellation:** local stream interruption is not treated as proof of backend cancellation; uncertain provider outcomes are preserved rather than silently replayed or declared stopped.
- **Autonomy retry policy:** automatic retries are bounded and restricted to explicitly safe transport failures; possible side effects and uncertain outcomes are not replayed automatically.

## Remaining gaps / follow-up gates

These are not represented as fixed by this pass.

1. **Run the tests locally.** The 72 automated test files were not executed here. Run the focused tests listed below, then the full `npm test` suite on the target Node/Arch environment.
2. **Investigate CI failures.** The ten most recent visible workflow runs inspected for this branch were push-triggered and failed. The current workflow file is manual-dispatch-only. The latest failed job logs could not be retrieved, so the failure cause is unknown. Do not infer that these failures are code failures or billing failures without fresh logs.
3. **Add a client test harness.** The client repository has no automated tests. Static path containment, proxy Origin handling, disconnect cleanup, and SSE forwarding should have isolated tests.
4. **General API request throttling remains absent.** Owner login failures are now throttled per remote address, but authenticated API requests do not have a general rate limit. Keep the server loopback-only unless a trusted transport boundary is present.
5. **Resident HTTP authentication remains unimplemented.** The public API is owner-only by design in the current POC. Do not expose resident credentials or treat route IDs as resident authentication.
6. **Remote opt-in is plaintext.** Both bind overrides permit unencrypted HTTP. They are only for trusted isolated networks; use HTTPS termination for any untrusted network.
7. **Workspace path race hardening.** The workspace tool checks symlinks and canonical containment before file operations, but it does not use descriptor-relative `openat` traversal. A concurrent local filesystem mutation between validation and read is a residual same-host TOCTOU risk.
8. **Dependency/security review is outstanding.** No `npm audit`, lockfile provenance review, or license/dependency policy review was performed in this static pass.
9. **Real integration remains outstanding.** Do not substitute tests against the live House DB, live Letta Code app-server, or unrelated processes. Plan an isolated Ollama/Letta integration run separately.
10. **Broader docs reconciliation remains.** The two top-level status/overview documents were corrected; all historical design documents were not rewritten because some intentionally describe prior stages and migration history.

## Local verification commands

After pulling the House branch:

```bash
node --test \
  test/default-adapter.test.js \
  test/server-runtime-injection.test.js \
  test/server-auth-boundary.test.js \
  test/login-rate-limiter.test.js
```

Then run the full isolated suite:

```bash
npm test
```

For the client repository, at minimum run syntax validation after pulling:

```bash
node --check server.js
```

No test result is implied by this document.
