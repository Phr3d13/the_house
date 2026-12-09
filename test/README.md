# Test organization

## Default test suite

Run `npm test` to execute the maintained, explicitly allowlisted Node test suite. The command is intentionally explicit rather than using a broad `test/*.test.js` glob. It runs serially and is designed around isolated test data and injected runtime adapters where appropriate.

## Legacy/manual integration scripts

Files ending in `.manual.js` are retained for historical or focused integration work. They are **not** part of `npm test` and are deliberately excluded from Node's automatic `node --test` filename discovery.

In particular, `runtime-live-integration.manual.js` and `failure-recovery.manual.js` import the real `HouseServer`, start a real local Letta app-server, and use Ollama; they are not mock-runtime tests. The failure-recovery script simulates a crash only through the retained ChildProcess handle after checking the process identity. Other manual scripts may bind fixed local ports or manipulate test data. They are legacy utilities, not guaranteed to be isolated or safe for concurrent execution. Review the script's exact data paths, ports, runtime adapter, and cleanup behavior before running one. Run an individual script explicitly with Node only when you intend to perform that integration test, for example:

```sh
node test/runtime-live-integration.manual.js
# Or, when deliberately testing crash recovery:
node test/failure-recovery.manual.js
```

Do not run all manual scripts concurrently or use a broad shell glob to execute them. A manual script is not evidence that the default test suite covers that behavior.

## Live runtime boundary

Ordinary tests should inject a mock runtime adapter. Tests that start the real Letta app-server must be explicitly invoked as manual integration tests, use a dedicated disposable data directory, and must not discover, abort, or terminate processes they cannot positively identify as their own.
