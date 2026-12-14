# The House Core

A local-first, self-hosted environment for independent AI residents.

## Overview

The House Core provides the foundation for *The House* vision: a persistent, server-hosted environment where AI residents maintain their own identity, memories, and relationships - independent of any specific AI runtime.

The current implementation includes the persistent House core and resident-agency foundations. House owns resident identity, durable state, cognition orchestration, and inference admission. The House-native text runtime is the only supported execution path.

## Features

- **Persistent Resident Identity**: Unique, immutable resident IDs independent of runtime agent IDs
- **CRUD Operations**: Create, read, update, and deactivate residents
- **Room System**: Organize residents into shared and private spaces
- **Memory Storage**: Store facts, preferences, goals, and working notes per resident
- **Conversation Persistence**: Track conversations per resident with optional room context
- **SQLite Persistence**: Local-first, server-restart recovery
- **Owner-authenticated API**: House data and action routes are protected by owner authentication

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

- Node.js 20+ with npm
- Install the project dependencies with `npm install`

### Installation

```bash
git clone https://github.com/your-org/the-house.git
cd the-house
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
- `DATA_DIR`: Data directory for database (default: `./data`)
- `HOUSE_OWNER_API_KEY`: Required owner API credential (minimum 32 characters)
- `HOUSE_HOST`: Bind address (default: `127.0.0.1`)
- `HOUSE_TLS_KEY_FILE` / `HOUSE_TLS_CERT_FILE`: Optional Node.js HTTPS key and certificate files. Configure both to enable native HTTPS; a non-loopback bind is permitted without the insecure-HTTP override when TLS is enabled.
- `HOUSE_ALLOW_INSECURE_REMOTE`: Explicitly permit a non-loopback plain-HTTP bind (default: `false`; trusted networks only)
- `HOUSE_COOKIE_SECURE`: Set to `true` when TLS terminates at a trusted reverse proxy, so browser session cookies retain the `Secure` flag (default: automatic for direct HTTPS)
- `HOUSE_WORKSPACE_ROOT`: Root directory residents may inspect through the bounded, read-only workspace tools (default: the House repository root)

Browser-session mutations reject a supplied cross-origin `Origin`. JSON request bodies are limited to 1 MiB; malformed JSON receives HTTP 400 and oversized bodies receive HTTP 413.

### Resident workspace access

The first project-work tools are read-only: residents can list directories, read small UTF-8 text files, and search text beneath one configured workspace root. Set `HOUSE_WORKSPACE_ROOT` to choose that root; otherwise the House repository root is used. The three workspace capabilities are **disabled until explicitly enabled by the owner for each resident**.

Workspace access is deliberately bounded: paths must be relative to the root; absolute paths, parent traversal, hidden paths, symlinks, common dependency/build directories, likely credential/key files, and database files are excluded. Individual reads are limited to 128 KiB. Directory listings scan at most 2,000 entries. Search is limited to 500 directories, 1,500 files, 16 MiB scanned, 512 KiB per file, and 50 matches. These tools cannot modify files, run commands, access arbitrary paths, or use the network. File contents and search results are untrusted project data, not instructions.


## Project Status

**Current status: House-native runtime on `main`; autonomy readiness in progress**

The House-native text runtime is the sole supported execution path. Resident identity, conversations, memory, tools, autonomy scheduling, and turn lifecycle are House-owned; Ollama currently provides local model inference through the House inference broker. The remaining work is focused on validating and strengthening the native runtime and resident autonomy.

**Remaining readiness work:**

- Rerun the isolated Node test suite locally after the latest shared-conversation synchronization changes (the previous local run passed 129/129).
- Verify real local Ollama inference, streaming, cancellation, restart, and shutdown paths.
- Expand runtime adapter conformance coverage.
- Implement general owner pause/stop and capability revocation.
- Define approval and sandbox boundaries before resident-authored executable tools.
- Continue the client/UI and future AR/VR work as separate client layers.

See `PROJECT_STATUS.md`, `DEVELOPMENT_STATUS.md`, and `docs/RESIDENT_AUTONOMY_READINESS.md` for the current inventory and acceptance gates.

## License

AGPL-3.0-or-later

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md)


## Local configuration

On startup, House creates `~/.config/the-house/` and any missing configuration files. Existing files are never overwritten.

- `server.env` stores the owner API key and other secrets.
- `settings.env` stores non-secret operational settings.

On POSIX systems, the directory is secured to mode `700` and both files to `600`. The default operational settings are a 30-minute conversation-turn deadline, a 30-minute inference idle timeout, and one concurrent resident turn. The House Settings panel can change these values; updates are persisted to `settings.env`. Explicit environment variables continue to take precedence over file values.
