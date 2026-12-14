# House Inference System

## Goal

Make inference infrastructure a House-owned subsystem while preserving the rule that model execution is replaceable and resident identity is not.

The first implementation is an in-repository Ollama-derived daemon under `inference/daemon/`. It runs as a separate, unprivileged process. House remains responsible for resident identity, turns, memory, tools, authorization, work, and durable recovery.

This is an incremental ownership project, not a replacement of the existing House inference contract in one step.

## Existing House foundation

House already owns these provider-neutral components:

| Responsibility | Existing implementation |
|---|---|
| Request and event contract | `src/inference/contract.js` |
| Request orchestration and normalized lifecycle | `src/inference/inference-broker.js` |
| Priority lanes and fair admission | `src/inference/inference-scheduler.js` |
| Resident holds and temporary residency policy | `src/inference/model-residency-manager.js` |
| Current Ollama transport adapter | `src/inference/ollama-adapter.js` |
| Resident turn and tool lifecycle | `src/runtime/house-text-runtime.js` |

These components are the compatibility boundary for residents. They should not be discarded merely because the execution daemon is being replaced.

See [INFERENCE_BACKEND_CONTRACT.md](./INFERENCE_BACKEND_CONTRACT.md) for the request, event, and cancellation contract.

## Ownership boundaries

| Concern | House | Inference daemon |
|---|---|---|
| Resident and conversation identity | Authority | Never owns |
| Turn and request identity | Authority; supplies stable IDs | Preserves and reports them |
| Priority, resident fairness, work policy | Authority | Enforces House-provided scheduling hints and capacity |
| Installed-model metadata | Selects and records desired models | Reports local model artifacts and capabilities |
| Model placement and runner allocation | Sets policy and intent | Determines feasible placement and reports actual state |
| Residency | Owns resident holds and temporary leases | Executes load/retain/unload operations and reports facts |
| Cancellation | Requests it and records the outcome | Stops backend execution and confirms only when it can prove termination |
| Hardware telemetry | Consumes normalized telemetry | Collects backend/device facts and reports provenance |
| Weights and model formats | Owns House-level model identity and policy | Reads, validates, and executes model artifacts |

The House scheduler and daemon scheduler have distinct jobs. House admission answers *which resident operation should be allowed to proceed?* Daemon scheduling answers *how can the requested model execute safely with the available devices, memory, and loaded runners?* We must not create competing independent priority queues or let either layer report the other's state as fact.

The residency manager is policy, not telemetry. A House hold or warm lease expresses desired retention; it does not prove that a model is loaded, idle, generating, or occupying a particular device.

## Upstream baseline

The initial baseline is the Ollama `v0.40.22` release:

- Repository: [ollama/ollama](https://github.com/ollama/ollama)
- Tag: `v0.40.22`
- Exact tag commit: `e6d2dbc2842c67bbb5d5c3fa84139e7c226fe694`
- License: MIT; the imported subtree's license and copyright notices must remain intact.
- Go module currently declares Go `1.26.11`.
- Its `LLAMA_CPP_VERSION` pin is `b13085`, resolving to llama.cpp commit `aa16847d7c49c1094d076dc8e1cdd2413b485a98`.

The latest Ollama release tag is the baseline for a repeatable first import. Upstream `main` was newer at reconnaissance time; it is not silently substituted for the selected release. A later upstream update must be an explicit, reviewed change to the lock file and source snapshot.

## Import and source-management policy

The entire upstream repository is imported initially at `inference/daemon/`, retaining its internal layout. Ollama's build, CLI, server, model handling, runner integration, platform code, tests, and native build files are coupled; pruning files before a reproducible baseline build would make it harder to distinguish our changes from import damage.

The source import uses a verified Git archive snapshot. The exact upstream tag and commit are separately pinned in `inference/upstream-lock.json`. The helper clones Ollama into a temporary directory using the upstream repository's native SHA-1 object format, verifies the tag against the pinned commit, exports the source tree, and commits those files in House's own repository. This deliberately avoids importing or translating upstream Git objects, so it works whether the House repository uses SHA-1 or SHA-256. Ollama's commit history is not embedded in House; the exact upstream repository, tag, commit, and MIT license remain recorded and preserved.

The helper `scripts/import-ollama-subtree.sh` retains its historical filename but now performs this source-snapshot import. It verifies the expected branch, a clean worktree, the tag, and the exact pinned commit before writing `inference/daemon/`. Run it only from a clean checkout of `work/house-inference-system`. It is a one-time developer bootstrap and refuses to overwrite an existing import. Future upstream updates must be explicit, reviewed source-snapshot replacements that update the lock file; this bootstrap helper is not an updater.

Initially retain Ollama's Go module path and source layout. Do not mechanically rename its module or packages during the import: that would obscure whether the upstream baseline builds. House-owned Go packages and patches can be introduced after the baseline is reproducible.

## Initial daemon process supervision

House can supervise the imported daemon as a child of the House server process.
In `HOUSE_INFERENCE_MODE=auto` (the default), House uses the bundled daemon when
its build executable is present and no explicit `HOUSE_OLLAMA_BASE_URL` is
configured. Otherwise it preserves the external-Ollama adapter. Set
`HOUSE_INFERENCE_MODE=managed` to require the bundled daemon, or
`HOUSE_INFERENCE_MODE=external` to opt out.

Managed mode binds only to `127.0.0.1), chooses an unused local port by default,
and waits for the daemon version endpoint before making it the inference
adapter. A fixed port can be selected with `HOUSE_INFERENCE_PORT`; House refuses
to attach to a service already listening there. The daemon receives a separate
model directory under the House data directory by default
(`data/inference/models`), or an explicit `HOUSE_INFERENCE_MODELS` path. Do
not point two daemons at the same writable model store.

House starts the daemon during runtime initialization and stops only the exact
child process it created, after active House turns have drained. It first sends
a graceful termination signal and escalates only against that same child
process if it does not exit. It never searches for or kills a system Ollama
process. Bundled runtime library paths are added to the child environment so
the user does not need to export native library paths manually. An unexpected
daemon exit is surfaced; automatic restart and the versioned daemon control API
remain later work.

## Engine strategy

The imported Ollama source initially retains its pinned llama.cpp source revision and existing build integration. llama.cpp is not yet copied into this repository. This keeps the first import bounded while recording the exact execution-engine revision.

When House needs to change llama.cpp internals, or when fully reproducible/offline source builds justify it, import a separately pinned llama.cpp source snapshot under `inference/engines/llama.cpp/`. At that point, update Ollama's CMake source configuration to use the in-repository checkout and preserve both projects' license notices. The engine boundary must remain replaceable.

## Required House-owned runtime capabilities

The migration is not complete until the daemon can provide:

1. **Correlated request lifecycle.** Preserve the House `request_id`, `turn_id`, and `resident_id` across admission, model load, prompt processing, generation, cancellation, and terminal events.
2. **Truthful execution states.** Distinguish accepted, queued, loading, prompt evaluation, generating, cancellation requested, cancelled-confirmed, completed, failed, and unknown. Do not infer backend state from an HTTP socket alone.
3. **Confirmed cancellation.** A disconnect or local stream close is not cancellation confirmation. Only acknowledge cancellation after the execution backend confirms it has stopped and the request's resources are no longer in use.
4. **Request-level inspection.** Expose active and historical request IDs, the runner/model association, queue/load/generation phase, cancellation status, and resource-release status without exposing prompt or generated content in diagnostic telemetry.
5. **Resource observability.** Report device identity, total/free/used memory, model placement/offload, active contexts, KV/cache allocation where available, and the source/freshness of every measurement. Unknown telemetry remains unknown.
6. **Controlled model lifecycle.** House requests model retention, loading, switching, and unloading through explicit operations; the daemon reports actual outcome. Never equate a lease expiry with model unload or backend idle.
7. **Safe process supervision.** Run as a separate user process, support graceful shutdown and restart, and never kill an unrelated system Ollama process or another user's workload.
8. **Versioned local control API.** Use a private local transport with explicit authentication/permissions. Do not expose an unauthenticated inference-management endpoint to the network.

## Migration sequence

### Phase 1 — Import and reproduce

- Import the pinned Ollama release under `inference/daemon/`.
- Preserve the upstream source layout, module, build files, tests, and licenses.
- Build the untouched upstream baseline on the primary development platform.
- Record Go, CMake, compiler, CUDA, and other native prerequisites.
- Do not change House's runtime selection or model store.

### Phase 2 — Establish the House daemon boundary

- Define a versioned daemon control API and structured request lifecycle.
- Add a House process supervisor with explicit ownership, health, and shutdown semantics.
- Add request correlation end to end.
- Keep the existing `OllamaInferenceAdapter` as the working provider until the new daemon passes the same contract tests.

### Phase 3 — Take control of execution

- Replace or adapt upstream scheduling so House priority/admission and backend resource scheduling cooperate.
- Add backend-confirmed cancellation and request inspection.
- Add authoritative model residency and resource telemetry.
- Add deterministic recovery for daemon crashes and uncertain requests; never replay an uncertain side effect.

### Phase 4 — Remove the external Ollama dependency

- Connect House directly to its own daemon.
- Preserve the existing provider-neutral contract and regression suite.
- Add explicit model-store compatibility/migration rather than assuming two daemons can safely mutate the same store.
- Remove the external Ollama adapter only after parity and recovery validation.

### Phase 5 — Engine independence

- Import and modify llama.cpp when needed.
- Keep an engine adapter boundary so additional engines can be evaluated without changing resident lifecycle or House tool execution.
- Build and validate Linux, Windows, and macOS releases independently.

## Non-goals for the first import

- Do not change the default House runtime.
- Do not migrate, delete, or rewrite the user's existing Ollama model store.
- Do not move model weights into Git.
- Do not enable network access to the daemon management API.
- Do not add root privileges, automatic process killing, or hidden retries.
- Do not remove Ollama components until the imported baseline builds and their role is understood.
- Do not import llama.cpp in the same change as Ollama; keep the first baseline independently diagnosable.

## Initial validation

The first import is successful only when:

- the imported source snapshot matches the exact tag commit in the lock file;
- upstream license and attribution files are present;
- the untouched Go and native build paths are reproducible;
- the daemon starts independently of the existing external Ollama service;
- a basic generation request can be correlated from House to backend and back;
- cancellation and resource telemetry are tested as separate properties.

The Node test suite remains important for House integration, but it does not replace the daemon's Go, CMake, and native integration tests.


## Managed inference settings

The owner-facing House Settings panel persists managed-daemon tuning in the private
`settings.env` file alongside House's other non-secret settings. The supported
controls are the model store directory (`HOUSE_INFERENCE_MODELS`), context
length (`OLLAMA_CONTEXT_LENGTH`), flash attention (`OLLAMA_FLASH_ATTENTION`),
KV-cache quantization (`OLLAMA_KV_CACHE_TYPE`), and parallel requests
(`OLLAMA_NUM_PARALLEL`). A blank model-store path uses House's
`data/inference/models` directory. Defaults are 65,536 tokens,
enabled, `q8_0`, and 4 respectively.

These settings are loaded before the House runtime is constructed and copied into
the environment of the House-owned daemon. Saving them does not reconfigure an
already-running daemon; restart House to apply changes. They do not modify an
external Ollama service. Explicit `HOUSE_INFERENCE_*` environment values remain
available as deployment overrides.
