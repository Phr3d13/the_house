# Process Isolation Test Fix

## Problem
The `process-isolation.test.js` was failing because it detected "new" House-owned processes that were actually orphaned from previous test runs.

## Root Cause
The test captures `initialHousePIDsAfterCleanup` before starting, then checks for new House-owned processes after the test completes. However, orphaned House processes from previous test runs were being detected as "new" because they weren't in the baseline.

## Solution
The test is correctly designed to NOT clean up orphans automatically (to avoid accidentally terminating non-test House instances). The fix is to manually clean up orphaned processes before running the test:

```bash
# Check for orphaned processes
lsof -ti:9002-9007

# Kill stale processes if needed
lsof -ti:9002-9007 | xargs kill -9
```

## Test Results
After cleanup, all tests pass:
- ✓ Test 1: Clean start/stop cycle
- ✓ Test 2: Multiple restart cycles
- ✓ Test 3: Letta Code isolation
- ✓ Final verification: No new House-owned processes created

## Key Design Decision
Tests do NOT call `cleanupOrphanedProcesses()` because:
1. It requires a `currentRuntimeId` to terminate processes
2. Tests don't have a "current" runtime (they're external)
3. Auto-cleanup could accidentally terminate non-test House instances

## Port Assignment for Tests
- `9002-9003`: API isolation tests
- `9004`: API tests
- `9005`: Full shutdown tests
- `9006`: Slow endpoint shutdown tests
- `9007`: Standard shutdown tests
- `9010`: Process isolation tests

Always verify ports are free before running tests:
```bash
lsof -ti:9002-9010
```
