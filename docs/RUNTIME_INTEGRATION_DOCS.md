# The House Runtime Integration - Documentation

## Overview

The House runtime integration provides Letta Agent SDK integration for House residents. This document describes the implementation, testing results, and troubleshooting instructions.

## Key Features

1. **Runtime Management**: Starts Letta app-server with UUID-based handshake for process ownership verification
2. **Resident Lifecycle**: Attach/detach runtime to residents, manage sessions
3. **Failure Recovery**: Recover from app-server crashes by persisting agent IDs
4. **Safe Process Management**: Prevents killing unrelated Letta processes

## Architecture

```
┌─────────────────────────────────────────────────────────────────┐
│                         House Server                            │
│  ┌─────────────────────┐  ┌─────────────────────────────────┐   │
│  │  Runtime Manager    │  │  Process Manager                │   │
│  │  - Start/stop app-  │  │  - Process ownership verify     │   │
│  │    server           │  │  - PID file management          │   │
│  │  - Session manage-  │  │  - Orphan detection             │   │
│  │    ment             │  │  - Safe termination             │   │
│  └─────────────────────┘  └─────────────────────────────────┘   │
│           │                          │                          │
│           └──────────┬───────────────┘                          │
│                      ▼                                          │
│           ┌─────────────────────┐                               │
│           │  Letta App-Server   │                               │
│           │  (WebSocket)        │                               │
│           └─────────────────────┘                               │
└─────────────────────────────────────────────────────────────────┘
                              │
                              ▼
              ┌───────────────────────────────┐                   │
              │  Letta Agent SDK              │                   │
              │  - Send messages              │                   │
              │  - Poll for responses         │                   │
              └───────────────────────────────┘                   │
```

## Integration Points

### 1. Server Initialization

```javascript
const server = new HouseServer({
  port: 8000,
  dataDir: './data',
  runtime: {
    model: 'ollama/qwen3:0.6b',
  },
});

await server.initialize();
await server.start();
```

### 2. Resident Runtime Attachment

```javascript
// Attach runtime to resident
await fetch(`${BASE_URL}/api/v1/residents/${residentId}/runtime-attach`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
});

// Send message
await fetch(`${BASE_URL}/api/v1/residents/${residentId}/message`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ message: 'Hello', stream: false }),
});

// Detach runtime
await fetch(`${BASE_URL}/api/v1/residents/${residentId}/runtime-detach`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
});
```

## Testing

### Test Files

- `test/runtime-integration.js`: Full integration test
- `test/failure-recovery.test.js`: Crash recovery test
- `test/api.test.js`: API endpoint tests
- `test/full-shutdown.test.js`: Shutdown protocol tests

### Running Tests

```bash
# Set unique port for each test file
# Port ranges: 9002-9007 (see MEMORY.md)

# Runtime integration test
lsof -ti:9007 | xargs kill -9
node test/runtime-integration.js

# Failure recovery test
lsof -ti:9005 | xargs kill -9
node test/failure-recovery.test.js
```

### Test Results

#### Runtime Integration Test (✓ PASSED)
- Server initialization: ✓
- Resident creation: ✓
- Runtime attachment: ✓
- Message sending: ✓
- Runtime detachment: ✓
- Shutdown protocol: ✓

#### Failure Recovery Test (✓ PASSED)
- Initial startup: ✓
- Message sending: ✓
- Crash simulation: ✓
- Recovery: ✓
- State persistence: ✓

## Process Ownership Verification

### PID File Format

```json
{
  "runtimeId": "house-runtime-1796601172497-house-bc",
  "houseIdentity": "house-bc69a224-ec1d-4861-a025-969210287a0d",
  "houseIdentityPrefix": "house-bc",
  "startTime": 1796601172497,
  "pid": 279468,
  "createdAt": 1796601172500
}
```

### Verification Flow

1. Process exists (`process.kill(pid, 0)`)
2. Process is Letta app-server (command line check)
3. Identity file exists and is valid JSON
4. House identity matches
5. Runtime ID matches (or is from same House instance)
6. Process start time matches (PID reuse protection)

### Safety Features

- **Orphan Detection**: Only terminates processes from same House session
- **PID Reuse Protection**: Verifies start time matches
- **Identity Verification**: Requires UUID-based handshake
- **Graceful Termination**: SIGTERM → 5s → SIGKILL

## Troubleshooting

### Port Already in Use

```bash
# Check for processes on port
lsof -ti:8000

# Kill all processes on port
lsof -ti:8000 | xargs kill -9
```

### Process Already Running

```bash
# Check for Letta app-server processes
ps aux | grep "letta app-server"

# Check for PID files
ls -la data/runtime/letta-pid-*
```

### Runtime Attachment Fails

1. Check app-server is running: `lsof -ti:8000`
2. Check runtime directory: `ls -la data/runtime/`
3. Check app-server logs for connection errors

### Message Sending Fails

1. Check resident has runtime attached
2. Check app-server WebSocket connection
3. Check conversation ID is valid

## Failure Recovery

### Manual Recovery Steps

1. Identify crashed app-server PID
2. Remove PID file: `rm data/runtime/letta-pid-<pid>`
3. Restart House server
4. Resident will be automatically resumed

### Automatic Recovery

The runtime manager automatically detects orphaned processes on startup and removes their PID files, allowing fresh app-server startup.

## Configuration

### Runtime Options

```javascript
{
  model: 'ollama/qwen3:0.6b',  // Model to use
  storage: null,               // Storage instance (optional)
  dataDir: './data',          // Data directory
}
```

### Data Directory Structure

```
data/
├── .house-identity      # House UUID (persistent)
├── house.db             # SQLite database
└── runtime/
    ├── letta-pid-<pid>  # Process identity files
    └── ...              # Runtime artifacts
```

## Best Practices

1. **Unique Ports**: Use different ports for parallel tests
2. **Cleanup**: Always clean up test data directories
3. **Process Monitoring**: Monitor app-server process health
4. **Error Handling**: Handle runtime detachment gracefully

## Future Improvements

1. **Health Checks**: Add app-server health check endpoint
2. **Connection Pooling**: Pool WebSocket connections
3. **Retry Logic**: Add automatic retry for transient failures
4. **Metrics**: Add runtime metrics and monitoring
