# Restart Integration Learning

## Key Learnings

### 1. Runtime Session Resume on Server Start

**Problem**: When the server restarts, the runtime's `activeSessions` Map is empty (in-memory), so `sendMessage()` fails with "No active session" error.

**Solution**: Modified `LettaRuntime.sendMessage()` to:
- Check if session exists in `activeSessions`
- If not, restore from database using `runtime_info.agentId`
- Call `this.client.resumeSession()` to restore the Letta session
- Re-populate `activeSessions` Map

### 2. Storage Reference in Runtime

**Problem**: `LettaRuntime.sendMessage()` needed to access storage to restore sessions, but `this.storage` was never initialized.

**Solution**: Added `storage` parameter to `LettaRuntime` constructor:
```javascript
constructor(options = {}) {
  this.storage = options.storage || null;
  // ...
}
```

Pass storage when initializing in `server.js`:
```javascript
this.runtime = new LettaRuntime({ 
  model: this.runtimeModel, 
  storage: this.storage 
});
```

### 3. API Response Handling

**Problem**: The `runtime-attach` endpoint always returns HTTP 200, even for errors (with `"success": false` in body). The test was checking `response.ok` which was `true`.

**Solution**: Changed test to check `result.success` instead of `response.ok`:
```javascript
const resumeResult = await resumeResponse.json();
if (!resumeResult.success) {
  // Rejected (expected)
} else {
  // Succeeded (unexpected)
}
```

### 4. Resume Residents on Server Initialize

**Solution**: Added `#resumeResidents()` private method to `server.js`:
- Iterates through all residents
- Logs those with `runtime_info.agentId` for restoration
- This helps developers understand what's happening on restart

### 5. Database Persistence

The following data is correctly persisted across restarts:
- `residents.runtime_info` (agentId, sessionId)
- `conversations` and `conversation_messages` (full conversation history)
- `shutdown_state` table (for shutdown tracking)

## Test Verification

The restart integration test verifies:
1. ✅ Runtime attach creates session
2. ✅ First message sent successfully
3. ✅ Server shutdown with proper protocol
4. ✅ Server restart (new process)
5. ✅ runtime_info persisted in database
6. ✅ Duplicate attach rejected
7. ✅ Previous messages retrieved
8. ✅ New message sent through resumed session
9. ✅ Full conversation history preserved
10. ✅ Agent responds coherently (knows about restart)
