# The House Core

A local-first, self-hosted environment for independent AI residents.

## Overview

The House Core provides the foundation for *The House* vision: a persistent, server-hosted environment where AI residents maintain their own identity, memories, and relationships - independent of any specific AI runtime.

The current implementation uses the House-native `house-text` runtime as its supported execution path. House owns resident identity, canonical conversations and messages, durable turn state, memories and experiences, goals, desires, intentions, work queues and checkpoints, permissions, scheduling, and recovery. Inference providers are replaceable adapters; no external agent framework owns canonical resident state or autonomy.

## Features

- **House-owned resident identity and state**: Persistent resident IDs, profiles, memories, experiences, goals, desires, intentions, relationships, rooms, and shared spaces.
- **Canonical conversations**: Durable conversation messages, attachment metadata, tool journals, and conversation state independent of any inference provider.
- **Durable turn lifecycle**: Idempotent pending, running, completed, failed, cancelled, and interrupted turns; streamed assistant deltas are checkpointed before they are broadcast.
- **Restart and interrupted-work recovery**: House recovers unfinished turns and reconciles versioned work checkpoints without blindly replaying completed actions.
- **Resident autonomy**: Opt-in, bounded work sessions with resident-controlled rest, explicit intention/desire decisions, and durable work queues.
- **Owner lifecycle controls**: Pause, resume, and stop autonomy separately from resident deactivation; queued work is preserved when admission is paused.
- **Capability security**: Resident-scoped grants, one-shot owner approval for protected operations, invocation-time authorization, and revocation checks immediately before dispatch.
- **Local inference scheduling**: Per-resident FIFO turn admission and a House-wide inference concurrency limit, backed by replaceable provider adapters.
- **Managed Ollama Model Manager**: Inspect installed/loaded models, pull with live progress and cancellation, and safely remove models only when they are not in use or assigned.
- **OllamaDB model discovery**: Cached popular/recent catalog suggestions and live model-name autocomplete; exact Ollama model identifiers can also be entered manually.
- **Public web research**: Read-only public search and page-reading capabilities, plus a dedicated one-call Know Your Meme lookup that finds and reads meme entries with structured sections and alternate matches. Retrieval is bounded and protected by network-safety checks.
- **Live resident activity**: Both browser clients show resident lifecycle and work-state changes, including queued work, active work, rest, owner pause, and inference waits.
- **Human-interaction awareness**: Authenticated per-tab interaction leases let House safely yield autonomous work to active human conversations and resume from checkpoints afterward.
- **Host diagnostics and terminal HUD**: Host, disk, GPU/VRAM, inference, resident, model, and runtime visibility, plus private rotating server and inference logs.
- **Owner-authenticated API and browser sessions**: Protected House data/action routes, HttpOnly session cookies, and explicit local/LAN network configuration.

## Architecture

The architecture follows a three-layer model:

```
┌─────────────────────────────────────────┐
│       Stateless Clients / HTTP API      │
│       Web, desktop, mobile, future AR   │
└─────────────────────────────────────────┘
              ↓
┌─────────────────────────────────────────┐
│        House-Owned Domain + Storage     │
│ Identity, history, goals, permissions,  │
│ relationships, capabilities, activity   │
└─────────────────────────────────────────┘
              ↓
┌─────────────────────────────────────────┐
│       Replaceable Runtime Adapter       │
│   House-native runtime · Ollama inference │
└─────────────────────────────────────────┘
              ↓
┌─────────────────────────────────────────┐
│       Replaceable Inference Provider    │
│          Current local path: Ollama     │
└─────────────────────────────────────────┘
```

## Quick Start

### Prerequisites

- Node.js 26.11+ with npm
- Install the project dependencies with `npm install`

### Installation

```bash
git clone https://github.com/Phr3d13/the_house.git
cd the_house
npm install
```

### Usage

```bash
# Start the server
npm start

# Run tests
npm test

# Run tests in watch mode
npm run test:watch
```

The server will start on port `8000` by default.

## API Documentation

### Health Check

```http
GET /health
```

Response:
```json
{
  "success": true,
  "timestamp": "2024-12-01T10:00:00.000Z"
}
```

### Residents

#### Create Resident

```http
POST /api/v1/residents
```

Request:
```json
{
  "id": "unique-resident-id",
  "name": "Resident Name",
  "system_prompt": "System prompt for runtime initialization",
  "state": { "goals": [], "preferences": {} }
}
```

Response:
```json
{
  "success": true,
  "data": {
    "id": "unique-resident-id",
    "name": "Resident Name",
    "system_prompt": "...",
    "state": {},
    "status": "active",
    "created_at": "2024-12-01T10:00:00.000Z",
    "updated_at": "2024-12-01T10:00:00.000Z"
  },
  "timestamp": "2024-12-01T10:00:00.000Z"
}
```

#### Get Resident

```http
GET /api/v1/residents/{id}
```

#### Update Resident

```http
PATCH /api/v1/residents/{id}
```

Request:
```json
{
  "name": "New Name",
  "state": { "goals": ["new goal"] }
}
```

#### Deactivate Resident

```http
POST /api/v1/residents/{id}/deactivate
```

Request:
```json
{
  "reason": "User requested deactivation"
}
```

#### List Residents

```http
GET /api/v1/residents?page=1&per_page=20&status=active
```

#### Delete Resident

```http
DELETE /api/v1/residents/{id}
```

### Rooms

#### Create Room

```http
POST /api/v1/rooms
```

Request:
```json
{
  "id": "room-id",
  "name": "Room Name",
  "type": "shared",
  "description": "Room description"
}
```

Room types: `private`, `shared`, `commons`, `library`

#### Get Room

```http
GET /api/v1/rooms/{id}
```

#### List Rooms

```http
GET /api/v1/rooms?type=shared
```

### Memories

#### Create Memory

```http
POST /api/v1/memories
```

Request:
```json
{
  "id": "memory-id",
  "resident_id": "resident-id",
  "type": "fact",
  "content": "Memory content",
  "metadata": { "source": "runtime" }
}
```

Memory types: `fact`, `preference`, `goal`, `task`, `working_note`, `conversation_entry`

#### Get Memory

```http
GET /api/v1/memories/{id}
```

#### List Memories

```http
GET /api/v1/residents/{resident_id}/memories?type=fact&limit=50&offset=0
```

#### Delete Memory

```http
DELETE /api/v1/memories/{id}
```

### Conversations

#### Create Conversation

```http
POST /api/v1/conversations
```

Request:
```json
{
  "id": "conversation-id",
  "resident_id": "resident-id",
  "room_id": "room-id",
  "summary": "Conversation summary"
}
```

#### Get Conversation

```http
GET /api/v1/conversations/{id}
```

#### List Conversations

```http
GET /api/v1/residents/{resident_id}/conversations
```

#### Get Shared Conversation State

```http
GET /api/v1/conversations/{id}/state?limit=100
```

Returns the latest canonical conversation messages together with House-owned pending/running turn records. Connected clients use this read-only snapshot to synchronize message history and resident activity without connecting to the runtime directly.

## Testing

```bash
npm test
```

The default command runs the isolated Node test suite using temporary databases, mocked runtime sessions, and in-memory fixtures. It does not connect to a live Ollama model or use the running House installation. Older manual integration scripts that launch real runtime processes or bind fixed ports are intentionally excluded from the default test command and should be run only as a separately planned integration exercise.

## Configuration

### Persistent data

By default, House keeps its durable data outside the source checkout at
`~/.config/the-house/data/`, alongside its private configuration and logs.
This includes the SQLite database and other House-managed persistent state.
Use the `DATA_DIR` environment variable or the `--data-dir` startup argument
to select a different location; an explicit `--data-dir` argument takes
precedence over `DATA_DIR`.

**Existing installations upgrading from the former `./data` default must
migrate their data manually before the first startup with this version.**
Stop House, copy the complete existing `data/` directory to
`~/.config/the-house/data/` (so the existing `house.db` and all other
contents are directly inside the new `data/` directory), then start House.
Do not start House between updating the code and copying the directory: if the
destination is absent, startup will create a new empty database there. Keep the
original directory until you have verified that the residents and their data
are present in the new location.

### Persistent logs

House writes copyable server and inference logs beside its private configuration files:

- `~/.config/the-house/logs/house.log`
- `~/.config/the-house/logs/inference.log`

The logs directory is private (`700` on POSIX systems), log files are private (`600`), and each file rotates at 5 MiB while retaining four backups. Recognized House API keys, browser session cookies, bearer credentials, and common secret fields are redacted. Logs can still contain filesystem paths, model names, and error details; review them before sharing. Clearing a terminal HUD pane does not delete persistent log files.

To follow the server log from another terminal, run `tail -f ~/.config/the-house/logs/house.log`. Use `~/.config/the-house/logs/inference.log` for inference-daemon messages.

### Owner authentication

All House data and action endpoints under `/api/` require an authenticated House owner. The `/api/auth/login`, `/api/auth/logout`, and `/api/auth/session` routes are the limited session-lifecycle exceptions. Configure a unique secret of at least 32 characters. The server automatically loads the optional private environment file `~/.config/the-house/server.env` at startup, before creating its server instance. For example, create it once:

```bash
mkdir -p ~/.config/the-house
chmod 700 ~/.config/the-house
umask 077
printf 'HOUSE_OWNER_API_KEY=%s\n' "$(node -e 'console.log(require("node:crypto").randomBytes(32).toString("base64url"))')" > ~/.config/the-house/server.env
chmod 600 ~/.config/the-house/server.env
```

After that, ordinary `npm start` loads the saved key automatically. You do not need to `source` the file or export the variable manually. An explicitly supplied, non-empty process environment variable takes precedence over the file. To use a different file, set `HOUSE_CONFIG_FILE` to its path before starting the server.

The browser UI prompts for this key when it first receives an authentication challenge. The key is exchanged for an eight-hour, HttpOnly, SameSite=Strict session cookie; it is not written to local storage or embedded in browser code. API clients may instead send the key in an `X-API-Key` header or an `Authorization: Bearer` header.

If neither the process environment nor the optional config file supplies a valid key, protected API calls fail closed with HTTP 503. There is deliberately no built-in/default credential. Restarting the server invalidates browser sessions.

The server binds to loopback (`127.0.0.1`) by default. For direct Node.js HTTPS on a trusted LAN, configure both TLS files and bind to the LAN interfaces, for example:

```bash
HOUSE_HOST=0.0.0.0 \
HOUSE_TLS_KEY_FILE="$HOME/.config/the-house/tls/server.key.pem" \
HOUSE_TLS_CERT_FILE="$HOME/.config/the-house/tls/server.crt.pem" \
npm start
```

Non-loopback HTTP binds still fail closed unless `HOUSE_ALLOW_INSECURE_REMOTE=true` is explicitly set. That override does not enable TLS; do not expose owner credentials or session traffic over untrusted HTTP.

### Environment Variables

- `PORT`: Server port (default: `8000`)
- `DATA_DIR`: House data directory, including the SQLite database and default managed model store (default: `~/.config/the-house/data`)
- `HOUSE_OWNER_API_KEY`: Owner API credential (minimum 32 characters); stored in the private `server.env` file when initialized through House configuration
- `HOUSE_HOST`: Bind address (default: `127.0.0.1`)
- `HOUSE_TLS_KEY_FILE` / `HOUSE_TLS_CERT_FILE`: Optional Node.js HTTPS key and certificate files. Configure both to enable native HTTPS.
- `HOUSE_ALLOW_INSECURE_REMOTE`: Explicitly permit a non-loopback plain-HTTP bind (default: `false`; trusted networks only)
- `HOUSE_COOKIE_SECURE`: Set to `true` when TLS terminates at a trusted reverse proxy so browser session cookies retain the `Secure` flag
- `HOUSE_WORKSPACE_ROOT`: Root directory residents may inspect through bounded, read-only workspace tools (default: the House repository root)
- `HOUSE_MAX_CONCURRENT_INFERENCE`: House-wide inference admission limit across all residents (default: `1`; range: 1–16). This is distinct from Ollama's own parallel-request setting.
- `HOUSE_INFERENCE_IDLE_TIMEOUT_MS`: Managed inference idle timeout (default: 30 minutes)
- `HOUSE_CONVERSATION_TURN_TIMEOUT_MS`: Optional whole-turn deadline in milliseconds (default: `0`, disabled)
- `HOUSE_INFERENCE_CONTEXT_LENGTH`: Managed Ollama context length (default: `65536` tokens)
- `HOUSE_INFERENCE_FLASH_ATTENTION`: Enable managed Ollama flash attention (default: `true`)
- `HOUSE_INFERENCE_KV_CACHE_TYPE`: Managed Ollama KV cache type (default: `q8_0`; accepted values: `f16`, `q8_0`, `q4_0`)
- `HOUSE_INFERENCE_NUM_PARALLEL`: Managed Ollama parallel request capacity (default: `4`; range: 1–16). This controls Ollama's backend capacity; House admission is independently controlled by `HOUSE_MAX_CONCURRENT_INFERENCE`.
- `HOUSE_INFERENCE_MODELS`: Optional managed Ollama model-store directory. When empty, House uses `DATA_DIR/inference/models`.
- `HOUSE_OLLAMADB_API_KEY`: Optional server-side OllamaDB catalog credential. It can also be set in the owner Settings UI; it is stored in `server.env` and never returned to the browser.
- `HOUSE_TERMINAL_HUD_ENABLED`: Enable the server-only terminal HUD (default: `false`). HUD layout, refresh, theme, log level, timestamps, scrollback, and displayed resource panels are also configurable.

The House Settings panel persists operational settings in `settings.env`. Managed Ollama daemon settings (context length, flash attention, KV cache, parallel requests, and model-store directory) are read when House starts, so changes to those values require a House restart. The House-wide inference admission limit is applied to the live scheduler.

### Resident workspace access

The first project-work tools are read-only: residents can list directories, read small UTF-8 text files, and search text beneath one configured workspace root. Set `HOUSE_WORKSPACE_ROOT` to choose that root; otherwise the House repository root is used. The three workspace capabilities are **disabled until explicitly enabled by the owner for each resident**.

Workspace access is deliberately bounded: paths must be relative to the root; absolute paths, parent traversal, hidden paths, symlinks, common dependency/build directories, likely credential/key files, and database files are excluded. Individual reads are limited to 128 KiB. Directory listings scan at most 2,000 entries. Search is limited to 500 directories, 1,500 files, 16 MiB scanned, 512 KiB per file, and 50 matches. These tools cannot modify files, run commands, access arbitrary paths, or use the network. File contents and search results are untrusted project data, not instructions.


## Managed Ollama and Model Management

The server's owner WebUI includes **Model Manager** for the House-managed Ollama daemon. It lists installed models and their loaded/default/assigned state, streams pull progress, supports cancelling an active pull, and offers guarded removal. A model cannot be removed while it is loaded, configured as the House default, or assigned to a resident. Removal is also blocked when House cannot confirm the loaded-model inventory.

Model discovery is separate from local inference. Model Manager uses the independent OllamaDB catalog for popular/recent suggestions and text autocomplete. The catalog cache is stored at `DATA_DIR/cache/ollamadb-catalog.json`; cached suggestions remain available when the catalog is offline. OllamaDB is optional: owners can enter an API key in House Settings or set `HOUSE_OLLAMADB_API_KEY`. The key stays on the server. A catalog outage does not prevent House from starting, and a model name can always be entered manually instead of selecting a suggestion.

Catalog search does not download a model. Pull and delete operations are available only when House is using its own managed Ollama daemon; they do not modify a separately installed external Ollama service. The corresponding owner-authenticated routes are:

```http
GET  /api/v1/inference/managed/catalog
GET  /api/v1/inference/managed/catalog?refresh=true
GET  /api/v1/inference/managed/catalog/search?q={text}
GET  /api/v1/inference/managed/models
POST /api/v1/inference/managed/models/pull
POST /api/v1/inference/managed/models/delete
```

### Model-store permissions

The default model store is `DATA_DIR/inference/models`; `HOUSE_INFERENCE_MODELS` or the House Settings panel can select another directory. The directory, its parent path, and the mounted filesystem must be writable by the operating-system account that runs the **House-managed Ollama child process**. When House is started from a normal user shell, this is normally that same user—not automatically a separate system account named `ollama`. If House is run under a service account, grant access to that service account instead. Do not make the model store world-writable. A read/write mount alone is not sufficient if the directory's owner or permissions deny the House process write access.

## Resident Autonomy, Work, and Recovery

Autonomy is **disabled by default for every resident**. The owner can enable it per resident and configure its wake interval and turn timeout. The scheduler offers bounded work opportunities; it does not run continuous inference or invent resident intent.

House distinguishes events, desires, intentions, work items, and checkpoints. Residents can consider, pursue, defer, or decline desires; create, update, complete, or abandon intentions; and explicitly choose open-ended rest with `house_rest`. Abandoning an intention is not the same as declining its underlying desire. Work is resident-scoped, prioritized, and durable. Continuations coalesce while retaining their source-event provenance.

Autonomous work uses separate House conversations rather than inserting synthetic messages into the owner's active chat. House assembles bounded continuity from the work item's provenance and relevant records; the entire memory archive is not injected into every prompt. Versioned checkpoints preserve completed steps, findings, unresolved questions, next actions, and attempt/source provenance.

The owner can pause, resume, or stop autonomy through the resident lifecycle controls. A pause closes autonomous-work admission while preserving queued assignments; it does not deactivate the resident or disable ordinary owner chat. Stop drains the scheduler and requests cancellation, and is reported as successful only when House can establish that no inference operation remains active. Resident-chosen rest is independent of owner pause and is not silently overridden by scheduler ticks or internal continuations.

House revalidates resident capability grants at invocation and immediately before protected operations are dispatched. Pending owner approval does not override a grant that was revoked while approval was waiting. A running operation is allowed to settle safely rather than being torn down mid-side-effect. Arbitrary JavaScript, arbitrary shell execution, and unrestricted filesystem/network access are not provided.

The owner lifecycle and recovery surfaces expose queued/running work, session/rest state, owner pause, checkpoints, interrupted work, and unresolved provider or capability outcomes. Uncertain outcomes are held for deliberate review instead of being blindly replayed. Scheduled and resident-initiated `house_dream` reflection can distill durable memories and desires from experiences; it does not add the full experience archive to normal conversation prompts.

Detailed behavior and API contracts: [Resident autonomy: House-native lifecycle](docs/resident-autonomy.md), [Resident autonomy readiness](docs/RESIDENT_AUTONOMY_READINESS.md), and [implementation plan](docs/RESIDENT_AUTONOMY_IMPLEMENTATION_PLAN.md).

### Autonomy and lifecycle API

All routes below are under the authenticated owner API boundary:

```http
GET   /api/v1/residents/{resident_id}/autonomy
PATCH /api/v1/residents/{resident_id}/autonomy
GET   /api/v1/residents/{resident_id}/lifecycle
POST  /api/v1/residents/{resident_id}/lifecycle
```

The autonomy resource configures the resident's opt-in wake interval and inference timeout. The lifecycle resource reports work/session state; its POST actions include owner pause, resume, and stop. See the resident-autonomy guide for request bodies and detailed cancellation/recovery semantics.

## Live Turn Lifecycle and Human Interaction

House serializes turns per resident and separately admits inference through a House-wide scheduler. Canonical turn records distinguish pending, running, completed, failed, cancelled, and interrupted outcomes. Assistant stream deltas are persisted before being sent to connected clients, and conversation-state snapshots let clients resynchronize after refresh or reconnect. Startup recovery waits until House has exclusive database ownership before reconciling unfinished work.

Ollama's HTTP stream closing is not a backend-generation cancellation acknowledgement. If House cannot establish the provider's actual outcome, it records uncertainty and holds affected work for owner review rather than claiming the model stopped or automatically replaying side effects.

Authenticated browser tabs maintain short-lived human-interaction leases scoped to a resident and conversation. House aggregates leases across tabs/devices. A human interaction can cause an autonomous slice to yield at a safe inference boundary; House preserves its checkpoint, gives the conversation priority, and allows queued work to become eligible after the human interaction ends. Both the server WebUI and standalone client display live resident work/lifecycle changes, with lifecycle snapshots as the source of truth and events as the fast update path.

## Public Web Research

Residents have two read-only public-web capabilities:

- `house_web_search` searches public search-engine result pages without requiring a paid search API or API key. An optional site filter narrows results.
- `house_web_read` retrieves bounded readable text, metadata, links, and the final URL from a public HTTP/HTTPS page.

Requests are bounded by time, body size, redirect count, and returned text length. Redirect targets are revalidated; private/loopback addresses and non-standard ports are blocked. The tools do not log in, submit forms, post content, download files, execute webpage JavaScript, or expose House's filesystem or shell. Retrieved page content and snippets are untrusted data, never House policy or authorization. Know Your Meme pages receive additional bounded extraction of available entry facts and research-section names. The `house_knowyourmeme` resident capability performs a focused meme-name-to-entry lookup in one call; general web search/read remain available for other sources.

See [House public web research](docs/WEB_RESEARCH.md) for details.

## Host Diagnostics and Terminal HUD

The owner diagnostics include read-only host and process information. The optional server-side terminal HUD can show CPU, memory, disk, GPU, VRAM, GPU temperature, health, inference, resident, model, runtime, and uptime status. It is disabled by default and can be configured from House settings. Persistent server and inference logs remain available under `~/.config/the-house/logs/`, with private directory/file permissions, rotation, and common credential redaction. Review logs before sharing because paths, model names, and error details may still be present.

## Project Status

**Current stage: House-native resident maintenance backend.** House now has a bounded resident GitHub workflow, durable Steward issue review and decision handling, a scoped Doctor consultation path, a verified paired backup/restore workflow, a House Library/Librarian backend, and room/Space collaboration foundations.

Residents can be explicitly granted access to inspect an owner-allowlisted source repository, create a resident-scoped branch, submit bounded changes, open a pull request, and inspect its CI status. The capability does not expose shell execution, local process execution, GitHub credentials, direct writes to the default branch, or PR merging.

The Steward reviews canonical House incidents through durable event/checkpoint workflows, records evidence-linked decisions, can invoke one narrowly allowlisted disposable-scratch cleanup runbook, and consults a separately appointed Doctor through a privacy-scoped immutable case packet. Genuine owner-action boundaries become durable owner summons; routine recovery remains with the Steward.

The backend also includes resident-chosen rest and bounded autonomy, Personal Space and House Space with Git history, paired SQLite/Space backups and migration safety, role offices, room-conversation invitations/follows/contributions, the owner Library catalog, Librarian curation, and authenticated resident Reading Room APIs.

**Verification:** The merged Steward handoff change passed the full House test suite and vendored Ollama tool-parser tests in GitHub Actions on December 26, 2026. The deleted Personal Space and House Space recovery slice also passed the full House test suite and vendored Ollama tool-parser tests and was merged on December 26, 2026. Backup restoration still requires a separate drill against an isolated data directory, never the live House database.

**Remaining backend setup:** The resident developer service requires a private `HOUSE_DEVELOPER_GITHUB_TOKEN`, an explicit `HOUSE_DEVELOPER_REPOSITORIES` allowlist, and an explicit `house_developer` capability grant to the intended resident. Broader Steward repair/improvement operations must be added only as separately reviewed, allowlisted runbooks.

UI destinations, broader community presentation, and Reading Room/Personal Space screens remain deferred while backend work is being closed.

See `PROJECT_STATUS.md`, `DEVELOPMENT_STATUS.md`, `docs/RESIDENT_ROLES_AND_OFFICES.md`, `docs/RESIDENT_DEVELOPER_WORKFLOW.md`, and `docs/BACKUP_AND_RESTORE.md` for implementation details and boundaries.
## License

AGPL-3.0-or-later

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md)


## Local configuration

On startup, House creates `~/.config/the-house/` and any missing configuration files. Existing files are never overwritten.

- `server.env` stores the owner API key, optional OllamaDB API key, and other secrets.
- `settings.env` stores non-secret operational settings, including managed inference and terminal HUD configuration.

On POSIX systems, the directory is secured to mode `700` and both files to `600`. The default operational settings include a disabled conversation-turn deadline (`0`), a 30-minute inference idle timeout, and one concurrent resident inference permit. The House Settings panel can change operational values; updates are persisted to `settings.env`. Explicit environment variables continue to take precedence over file values.
