# Test Concurrency Issues

## Problem

When running all test suites together (`npm test`), some tests fail due to:
- **Port conflicts**: Multiple test suites trying to use the same ports
- **Orphaned processes**: Letta app-server processes from previous tests interfering
- **Timeouts**: Node.js test runner timeout (~10s) for long-running comprehensive tests

## Root Cause

The tests use fixed port ranges (9002-9028) and each test suite starts its own House instance. When tests run in parallel or sequentially without proper cleanup, there's:

1. **Port reuse**: A new test starts before the previous test's ports are released
2. **Orphaned processes**: Previous Letta app-server processes still running
3. **Long test duration**: Comprehensive tests take ~33s, Node test runner timeout

## Evidence

- **Individual test suites pass**: All tests pass when run individually
- **Process isolation test shows orphaned processes**: When run with other tests, shows many orphaned PIDs
- **Port conflicts detected**: `EADDRINUSE` errors when tests try to bind to same port

## Test Port Assignment

| Test Suite | Port Range | Purpose |
|------------|------------|---------|
| API isolation | 9002-9003 | Two isolated servers |
| API tests | 9004 | Single API test server |
| Shutdown tests | 9005-9028 | Each test uses unique port |

## Workarounds

1. **Run tests individually**:
   ```bash
   node --test test/api.test.js
   node --test test/runtime-integration.test.js
   node --test test/process-isolation.test.js
   ```

2. **Use unique ports per test file** (implemented)

3. **Increase Node.js test runner timeout** (not implemented)

## Recommendation

Run tests individually for development, or use a CI/CD pipeline that:
- Cleans up orphaned processes before each test run
- Uses unique port ranges per test suite
- Sets appropriate timeout values

## Files

- `test/process-isolation.test.js` - Validates process isolation
- `test/runtime-integration.test.js` - Runtime integration tests
- `test/api.test.js` - API endpoint tests
- `test/api-isolation.test.js` - Server isolation tests
