# Test organization

## Default test suite

Run `npm test` to execute the maintained, explicitly allowlisted Node test suite. The command is intentionally explicit rather than using a broad `test/*.test.js` glob. It runs serially and is designed around isolated test data and injected runtime adapters where appropriate. The remaining `.test.js` files are exactly the 23 files in that allowlist; legacy scripts have been moved out of automatic discovery.

## Legacy/manual integration scripts

Files ending in `.manual.js` are retained for historical or focused integration work. They are **not** part of `npm test` and are deliberately excluded from Node's automatic `node --test` filename discovery. Every manual script also requires `HOUSE_RUN_MANUAL_TESTS=1`; without that explicit opt-in, it stops before running its test body.

The following manual scripts import the real `HouseServer` and can start real local Letta app-server processes: `api.manual.js`, `failure-recovery.manual.js`, `full-shutdown.manual.js`, `runtime-live-integration.manual.js`, `shutdown-counter.manual.js`, `shutdown-slow.manual.js`, and `shutdown.manual.js`. The runtime integration and failure-recovery scripts use Ollama; failure recovery simulates a crash only through its retained ChildProcess handle after checking the process identity. `restart-integration.manual.js` uses the mock adapter and intentionally preserves its test database for inspection. The other manual scripts use mock adapters or storage-only code, but still have legacy assumptions and may bind fixed ports or manipulate test data. Other manual scripts may bind fixed local ports or manipulate test data. They are legacy utilities, not guaranteed to be isolated or safe for concurrent execution. Review the script's exact data paths, ports, runtime adapter, and cleanup behavior before running one. Run an individual script explicitly with Node only when you intend to perform that integration test, for example:

```sh
HOUSE_RUN_MANUAL_TESTS=1 node test/runtime-live-integration.manual.js
# Or, when deliberately testing crash recovery:
HOUSE_RUN_MANUAL_TESTS=1 node test/failure-recovery.manual.js
# Other real-runtime scripts are similarly opt-in; inspect each before use.
```

Do not run all manual scripts concurrently or use a broad shell glob to execute them. A manual script is not evidence that the default test suite covers that behavior.

## Live runtime boundary

Ordinary tests should inject a mock runtime adapter. Tests that start the real Letta app-server must be explicitly invoked as manual integration tests, use a dedicated disposable data directory, and must not discover, abort, or terminate processes they cannot positively identify as their own.
