# Test organization

## Default test suite

Run `npm test` to execute the maintained, explicitly allowlisted Node test suite. The allowlist in `package.json` includes every maintained `test/*.test.js` file (58 files at the time of this update). Tests run serially and use isolated test data and injected runtime adapters where appropriate.

The test count reported by Node is the number of individual test cases, not the number of test files. Keep the allowlist synchronized when adding or retiring a `.test.js` file.

## Manual integration scripts

Files ending in `.manual.js` are retained for historical or focused integration work. They are not part of `npm test` or Node's automatic `node --test` filename discovery. Every manual script imports an opt-in guard and refuses to run unless `HOUSE_RUN_MANUAL_TESTS=1` is set.

The following scripts import the real `HouseServer` and can start real local Letta app-server processes:

- `api.manual.js`
- `failure-recovery.manual.js`
- `full-shutdown.manual.js`
- `runtime-live-integration.manual.js`
- `shutdown-counter.manual.js`
- `shutdown-slow.manual.js`
- `shutdown.manual.js`
- `simple-server.manual.js`

The runtime-live integration and failure-recovery scripts use Ollama. Failure recovery simulates a crash only through its retained ChildProcess handle, after verifying the process identity and start time.

`restart-integration.manual.js` uses the mock adapter and intentionally preserves its test database for inspection. Other manual scripts use mock adapters, storage-only code, or isolated HTTP behavior, but remain legacy utilities; review their ports, data paths, and cleanup behavior before running them. Do not run manual scripts concurrently or use a broad shell glob.

To deliberately run a live integration:

```sh
HOUSE_RUN_MANUAL_TESTS=1 node test/runtime-live-integration.manual.js
```

For the explicit crash-recovery integration:

```sh
HOUSE_RUN_MANUAL_TESTS=1 node test/failure-recovery.manual.js
```

## Live runtime boundary

Ordinary tests should inject a mock runtime adapter. Tests that start the real Letta app-server must be explicitly invoked, use a dedicated disposable data directory, and must not discover, abort, or terminate processes they cannot positively identify as their own.
