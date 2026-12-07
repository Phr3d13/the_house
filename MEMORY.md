# The House Memory

This file stores persistent memory for the agent.

## UI Implementation

### Current Status
- `index.html`: Full UI with sidebar, chat container, message input, and add-resident modal
- `src/ui/client.js`: Client-side logic for resident selection, messaging, and CRUD operations

### API Endpoints
- `GET /api/v1/residents` - List all residents
- `POST /api/v1/residents` - Create a new resident
- `GET /api/v1/residents/{id}/conversations` - List conversations for a resident
- `POST /api/v1/residents/{id}/conversations` - Create a new conversation
- `GET /api/v1/conversations/{id}/messages` - Get conversation messages
- `POST /api/v1/conversations/{id}/messages` - Send a message

### UI Features
- Resident list with active state highlighting
- Chat interface with user/assistant message styling
- Message input with auto-resizing textarea
- Add resident modal with name, system prompt fields
- Conversation history loading when selecting a resident

### Server
- `src/server.js` - Main server with static file serving for UI
- UI served at `/` and `/index.html`
- API endpoints at `/api/v1/*`

### Known Issues
- Need to wire message input to use runtime instead of storing as memories
- Conversation history loading needs testing with real runtime
