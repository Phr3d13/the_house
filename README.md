# The House Core

A local-first, self-hosted environment for independent AI residents.

## Overview

The House Core provides the foundation for *The House* vision: a persistent, server-hosted environment where AI residents maintain their own identity, memories, and relationships - independent of any specific AI runtime.

This repository implements **Milestone 1: Resident Identity & Persistence** - the minimal, runtime-independent core for resident identity and data persistence.

## Features

- **Persistent Resident Identity**: Unique, immutable resident IDs independent of runtime agent IDs
- **CRUD Operations**: Create, read, update, and deactivate residents
- **Room System**: Organize residents into shared and private spaces
- **Memory Storage**: Store facts, preferences, goals, and working notes per resident
- **Conversation Persistence**: Track conversations per resident with optional room context
- **SQLite Persistence**: Local-first, server-restart recovery
- **REST API**: JSON:API-compliant endpoints

## Architecture

The architecture follows a three-layer model:

```
┌─────────────────────────────────────────┐
│           API Layer (HTTP)              │
│  /api/v1/residents, /api/v1/rooms, ...  │
└─────────────────────────────────────────┘
              ↓
┌─────────────────────────────────────────┐
│         Storage Layer (SQLite)          │
│     Residents, Rooms, Memories, ...     │
└─────────────────────────────────────────┘
              ↓
┌─────────────────────────────────────────┐
│         Runtime Layer (External)        │
│    Ollama, OpenAI, Claude, ...          │
└─────────────────────────────────────────┘
```

## Quick Start

### Prerequisites

- Node.js 20+ with npm
- No external dependencies required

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

## Testing

```bash
npm test
```

The default command runs the isolated Node test suite using temporary databases, mocked runtime sessions, and in-memory fixtures. It does not start a Letta app-server, connect to a live Ollama model, or use the running House installation. Older manual integration scripts that launch real runtime processes or bind fixed ports are intentionally excluded from the default test command and should be run only as a separately planned integration exercise.

## Configuration

### Owner authentication

All House data and action endpoints under `/api/` require an authenticated House owner. The `/api/auth/login`, `/api/auth/logout`, and `/api/auth/session` routes are the limited session-lifecycle exceptions. Configure a unique secret of at least 32 characters. The server automatically loads the optional private environment file `~/.config/the-house/server.env` at startup, before creating its server instance. For example, create it once:

```bash
mkdir -p ~/.config/the-house
chmod 700 ~/.config/the-house
umask 077
printf 'HOUSE_OWNER_API_KEY=%s\\n' "$(node -e 'console.log(require("node:crypto").randomBytes(32).toString("base64url"))')" > ~/.config/the-house/server.env
chmod 600 ~/.config/the-house/server.env
```

After that, ordinary `npm start` loads the saved key automatically. You do not need to `source` the file or export the variable manually. An explicitly supplied, non-empty process environment variable takes precedence over the file. To use a different file, set `HOUSE_CONFIG_FILE` to its path before starting the server.

The browser UI prompts for this key when it first receives an authentication challenge. The key is exchanged for an eight-hour, HttpOnly, SameSite=Strict session cookie; it is not written to local storage or embedded in browser code. API clients may instead send the key in an `X-API-Key` header or an `Authorization: Bearer` header.

If neither the process environment nor the optional config file supplies a valid key, protected API calls fail closed with HTTP 503. There is deliberately no built-in/default credential. Restarting the server invalidates browser sessions.

The server binds to loopback (`127.0.0.1`) by default. To expose it on another interface, explicitly set `HOUSE_HOST` (for example, `0.0.0.0`) and provide appropriate network-level protection and HTTPS. Do not expose an HTTP owner key over an untrusted network.

### Environment Variables

- `PORT`: Server port (default: `8000`)
- `DATA_DIR`: Data directory for database (default: `./data`)
- `HOUSE_OWNER_API_KEY`: Required owner API credential (minimum 32 characters)
- `HOUSE_HOST`: Bind address (default: `127.0.0.1`)
- `HOUSE_COOKIE_SECURE`: Set to `true` when TLS terminates at a trusted reverse proxy, so browser session cookies retain the `Secure` flag (default: automatic for direct HTTPS)

Browser-session mutations reject a supplied cross-origin `Origin`. JSON request bodies are limited to 1 MiB; malformed JSON receives HTTP 400 and oversized bodies receive HTTP 413.

## Project Status

**Milestone 1: Resident Identity & Persistence** ✅

- [x] Unique persistent resident IDs
- [x] CRUD operations (create, retrieve, update, deactivate)
- [x] Server-restart recovery via SQLite
- [x] REST API with JSON:API compliance
- [x] Documentation
- [x] Automated tests

**Upcoming Milestones:**

- Milestone 2: Runtime integration (Letta, Ollama, etc.)
- Milestone 3: Resident-to-runtime mapping and session management
- Milestone 4: Memory synchronization and embedding storage
- Milestone 5: Room-based collaboration and conversation routing
- Milestone 6: User Interface (human + resident interaction)
- Milestone 7: Real-time communication (WebSocket)

## License

AGPL-3.0-or-later

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md)
