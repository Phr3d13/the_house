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

## Testing

### Test Results
All 12 tests pass when run with `node --test --test-concurrency=1`:
- `test/api-isolation.test.js` - API endpoint isolation tests
- `test/api.test.js` - API CRUD operations for residents, rooms, memories, conversations
- `test/comprehensive.test.js` - Full system tests including runtime integration
- `test/failure-recovery.test.js` - App-server crash and recovery tests
- `test/full-shutdown.test.js` - Full shutdown protocol tests
- `test/process-isolation.test.js` - Process isolation and orphan detection
- `test/resident-manager.test.js` - Resident CRUD operations
- `test/runtime-integration.test.js` - Runtime integration tests
- `test/shutdown-counter.test.js` - Shutdown counter tests
- `test/shutdown-slow.test.js` - Slow endpoint shutdown tests
- `test/storage.test.js` - Database storage and foreign key tests
- `test/shutdown.test.js` - Shutdown deadline and request handling tests

### Test Configuration
- Tests run sequentially (`--test-concurrency=1`) to avoid port conflicts
- Total runtime: ~124 seconds
- Test files require `process.exit(0)` to prevent event loop hanging
- Port ranges: `9002-9007` for test isolation
