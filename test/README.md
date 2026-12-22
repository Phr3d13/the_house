# Test organization

## Default test suite

Run `npm test` to execute every maintained `*.test.js` file found recursively under `test/`. `scripts/run-tests.js` discovers these files automatically and runs them with two concurrent Node test workers by default (`HOUSE_TEST_CONCURRENCY` can adjust this). The reported test count is the number of individual test cases, not the number of test files.

The runner sets `HOUSE_INFERENCE_MODE=external` and `HOUSE_TEST_RUN=1`. This keeps the test suite from starting or stopping a developer's live inference daemon. Tests should use isolated temporary data and injected/fake adapters; they should not depend on the user's running House instance or a live Ollama model.

## Finding slow tests

Run `npm run test:timings` to execute the same default suite with Node's spec reporter. It adds elapsed times to individual test results so slow cases are visible. It does not run a second suite or change the configured test concurrency. The ordinary `npm test` output and behavior remain unchanged.

## Manual UI and platform acceptance\n\n`MANUAL_ACCEPTANCE_CHECKLIST.md` records visual and platform checks that are intentionally not run on every CI change. Use it for browser-level presentation checks, resident import/export flows, and a real HTTPS listener smoke test.\n\n## Manual integration scripts

Files ending in `.manual.js` are opt-in utilities and are not part of `npm test` or Node's automatic `node --test` filename discovery. Each retained script imports `manual-opt-in.js` and refuses to run unless `HOUSE_RUN_MANUAL_TESTS=1` is set.

The retained scripts are:

- `api-isolation.manual.js`: starts two HouseServer instances on ports 9002 and 9003 to check database isolation.
- `api.manual.js`: exercises REST endpoints using a HouseServer on port 9004.
- `full-shutdown.manual.js`: exercises HouseServer shutdown with a request in flight on port 9005.
- `shutdown-counter.manual.js`: checks request-counter behavior using ports 9000 and 9001.
- `shutdown.manual.js`: checks HouseServer shutdown and concurrent-stop behavior on port 9007.
- `storage.manual.js`: exercises the storage layer with a unique test data directory.

The HouseServer scripts use fixed local ports and may initialize the configured runtime. Run them one at a time, review their data paths, and do not run them alongside another process using those ports. These scripts are deliberately separate from the fast default suite.
