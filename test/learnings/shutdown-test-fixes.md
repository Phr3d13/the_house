# Test Shutdown Fix

## Problem
Test failures occurred intermittently because tests waited only 200ms after `server.stop()` before checking for terminated processes, but Letta app-server termination can take up to 10 seconds (SIGTERM → 10s → SIGKILL).

## Root Cause
- Letta app-server shutdown sequence: SIGTERM → wait up to 10s → SIGKILL
- Tests checked for process termination after only 200ms
- This caused race conditions where tests would fail when the Letta app-server from a previous test was still terminating

## Solution
Changed wait times after `server.stop()` from 200ms to 10000ms (10 seconds) in test files:
- `test/process-isolation.test.js`: 2 occurrences (lines 127 and 184)
- `test/comprehensive.test.js`: 2 occurrences (lines 158 and 197)

## Files Modified
- `test/process-isolation.test.js`: Increased wait time after `server.stop()` from 200ms to 10s
- `test/comprehensive.test.js`: Increased wait time after `server.stop()` from 200ms to 10s

## Test Port Assignment
To avoid conflicts when running tests in parallel, use these port ranges:
- `9002-9003`: API isolation tests (server1/server2)
- `9004`: API tests
- `9005`: Full shutdown tests
- `9006`: Slow endpoint shutdown tests
- `9007`: Standard shutdown tests

Always check `lsof -ti:9002-9007` before running tests to kill any stale processes.
