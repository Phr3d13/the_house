# Test organization

## Default test suite

Run `npm test` to execute every maintained `*.test.js` file found recursively under `test/`. `scripts/run-tests.js` discovers these files automatically and runs them serially. Tests should use isolated test data and injected House runtime adapters; they must not connect to the user's running House instance or local Ollama unless explicitly designated as manual integration tests.

The test count reported by Node is the number of individual test cases, not the number of test files. No separate allowlist needs maintenance.

## Manual integration scripts

Files ending in `.manual.js` are retained for historical or focused integration work. They are not part of `npm test` or Node's automatic `node --test` filename discovery. Every manual script imports an opt-in guard and refuses to run unless `HOUSE_RUN_MANUAL_TESTS=1` is set.

The following scripts import the real `HouseServer` and can connect to local Ollama inference:

- `api.manual.js`
- `failure-recovery.manual.js`
- `full-shutdown.manual.js`
- `shutdown-counter.manual.js`
- `shutdown-slow.manual.js`
- `shutdown.manual.js`
- `simple-server.manual.js`

`restart-integration.manual.js` uses the mock adapter and intentionally preserves its test database for inspection. Other manual scripts use mock adapters, storage-only code, or isolated HTTP behavior, but remain legacy utilities; review their ports, data paths, and cleanup behavior before running them. Do not run manual scripts concurrently or use a broad shell glob.

For the explicit crash-recovery integration:

```sh
HOUSE_RUN_MANUAL_TESTS=1 node test/failure-recovery.manual.js
```

## Live runtime boundary

Ordinary tests should inject a mock runtime adapter. Tests that connect to real Ollama must be explicitly invoked and use a dedicated disposable data directory. They must not interfere with the user's running House installation.
