# Resident Health and Continuity

## Purpose

House should keep residents safe, coherent, and able to continue their work without requiring the owner to supervise ordinary software failures.

The owner's responsibility is limited to things genuinely outside House's authority: physical hardware, external services and credentials, operating-system or administrator actions, additional storage or power, and human decisions House is not authorized to make.

House is responsible for what it can control inside its own boundary: durable state, execution, scheduling, model/provider coordination, capability outcomes, recovery, housekeeping, and truthful reporting.

The owner should not become a routine retry button, queue manager, or interpreter of House's internal recovery records. Escalation is reserved for a physical intervention, unavailable external authority/resource, an irreversible decision requiring human consent, or a credible threat to resident identity, memory, safety, or continuity that House cannot safely contain.

## Steward role and deterministic recovery boundary

The long-term operating model adds an autonomous resident **Steward** who owns House operational follow-through. The Steward is not a replacement for the deterministic House supervisor described in this document.

- **House supervisor:** authoritative for health probes, evidence classification, recovery eligibility, idempotency, isolation/quarantine, resource admission, and hard safety barriers. It continues operating if every resident is asleep, paused, unavailable, or unable to obtain inference.
- **Steward resident:** accountable for interpreting incidents, maintaining the operational agenda, consulting specialists, choosing among authorized runbooks, following through until verification, challenging recurring failure patterns, and communicating meaningful outcomes.
- **Doctor resident:** confidential specialist who can diagnose and independently review a bounded incident packet. The Doctor advises; the Steward retains responsibility for the decision and its result.

The Steward's decisions are bounded by House's deterministic controls. It cannot mark unknown state healthy, clear an uncertainty hold without exact evidence, bypass a capability grant, override owner pause, or replay an unsafe side effect. If the safest current action is isolation, the Steward owns continued investigation and revisit—not a request for the owner to diagnose the machine.

The Steward is scheduled through normal resident autonomy and does not wait for the owner to log in or arrive. It maintains a durable reviewed-through checkpoint and resumes from an incremental briefing of new incidents, matched historical resolutions, decisions needing challenge, novel cases for Doctor consultation, unresolved safe holds, and systemic improvement work. It advances that checkpoint only after successfully reviewing the relevant records.

Owner escalation is for genuine owner intent/consent, policy decisions, or external/physical intervention that House cannot provide. A status notification may explain an unresolved hold, but should not ask the owner to certify provider state, inspect logs, choose a recovery button, or perform ordinary technical reconciliation.

See [Resident Roles, Offices, and Operational Stewardship](RESIDENT_ROLES_AND_OFFICES.md) for the role charter, consultation protocol, briefing structure, and summon policy.

## Design invariants

1. **Evidence before status.** A resident model's explanation is useful diagnostic input, but it is not proof. Durable House records, provider evidence, operating-system sensors, and verified read-after-write state are authoritative.
2. **No shadow ledger.** Conversation turns, provider-attempt records, capability journals, work items, checkpoints, work-run records, lifecycle state, and existing diagnostic events remain the sources of truth. A supervisor may publish a compact incident summary, but must not duplicate the underlying lifecycle or recovery state in a second database.
3. **Deterministic control.** Recovery eligibility, retry decisions, isolation, resource admission, and escalation are policy decisions implemented by House. A model may help explain or propose a repair; it cannot declare an uncertain side effect safe or bypass the allowlist.
4. **Bounded, reversible remediation.** House may automatically perform only pre-authorized, scoped, idempotent or verifiable operations. It must preserve durable identity and history and must not silently broaden filesystem, process, network, or administrative authority.
5. **Scope the hold.** A failed work item or uncertain operation should block only the affected item, capability, provider lane, or model where safe. Freeze an entire resident only when identity/data integrity is at risk or no safe execution path remains.
6. **Unknown is not healthy.** Missing hardware sensors, inaccessible provider state, or unavailable probes must be reported as unknown/unavailable, not silently converted to healthy.
7. **Lifecycle is not health.** Resident rest, owner pause, scheduled autonomy, a live conversation turn, and a health/recovery hold are different dimensions. A resident choosing to rest is not an error or an owner escalation.

## Current foundations

House already has durable pieces that should be connected rather than replaced:

- src/agency/resident-work-stack.js owns resident lifecycle, pending/claimed work, leases, intentions, desires, and checkpoint synchronization.
- src/agency/autonomy-scheduler.js performs startup and periodic reconciliation for ordinary work and long-running work runs. Their run-level lifecycle policies remain separate, while both now use the same attempt inspection and settlement primitive.
- src/tool/recovery-coordinator.js classifies durable capability calls, provider attempts, and exact work-attempt turn lookups, and settles expired claimed work items against their exact turn. It is deliberately evidence-first: missing identity or uncertain mutation/provider outcomes remain unknown; a missing turn proves not-executed only after an exact-key lookup succeeds. "safe_to_repeat" permits a new operation, never replay of an old request. Verification and compensation are reserved until operation-specific protocols exist.
- src/tool/interrupted-work-recovery.js resolves ordinary interrupted checkpoints; work-run checkpoints intentionally follow their work-run control path.
- src/tool/capability-recovery.js exposes owner-review listings using the shared classifier.
- src/tool/idempotency.js distinguishes repeatability, but does not itself make mutation retries idempotent.
- src/runtime/house-text-runtime.js already has bounded inference segments, stream-resume logic, and a runtime-level record of unconfirmed provider cancellation.
- src/tool/diagnostics.js has read-only snapshots for RAM capacity, House data-directory disk capacity, NVIDIA GPU/VRAM, model inventory, process state, and listening sockets.
- src/api/v1.js has outcome holds and owner-facing recovery/review endpoints. The public health response is currently a liveness check, not a complete readiness or health assessment.
- src/spaces/resident-spaces.js stores disposable scratch separately from Git-backed content. Expired scratch is now removed only by the fixed, bounded maintenance runbook; reads/listing never trigger deletion.

The remaining gap is completing the coordination path and extending typed failure reporting to every subsystem. The first HouseIssueManager slice now connects host-health transitions, canonical turn failures/uncertainty, the existing resource governor, and the bounded maintenance runbook. It records compact issue lifecycle events in the existing House event journal rather than creating a second attempt ledger.

## HouseIssueManager (first coordination implementation)

`HouseServer` now owns a `HouseIssueManager`. It reconstructs active issues from the durable House event journal before the first health assessment, then consumes each HostHealthMonitor assessment and canonical conversation-turn terminal events.

The manager currently:

- Deduplicates health problems by subsystem and records owner-only `house.issue.opened`, `house.issue.updated`, and `house.issue.resolved` transitions.
- Keeps the source of truth in its original subsystem: health snapshots, conversation turns, provider-attempt records, capability journals, work/checkpoint state, and maintenance runbook results are not copied into a parallel recovery ledger.
- Retains bounded, content-free summaries of canonical `turn.failed` and `turn.uncertain` events. Subsequent successful turns can mark a retryable/ordinary failure as recovered; an uncertain side effect remains isolated and still requires its exact recovery evidence.
- Uses the ResourceGovernor's existing admission policy. It does not add a competing scheduler, terminate processes, replay requests, or infer provider idleness from a closed stream.
- When filesystem capacity is degraded, it runs the existing `prune_expired_disposable_space_scratch` runbook once for that incident. This runbook is restricted to individually validated expired disposable scratch; it cannot delete durable content, SQLite/WAL files, memories, identity, permissions, work journals, or user documents.
- Waits for a later health assessment to verify cleanup. If capacity remains low after the bounded cleanup, the issue becomes an owner action because House cannot manufacture physical storage or silently delete durable data.
- Treats database-integrity failures, uncorrectable memory errors, and GPU temperatures at or above 90°C as owner-boundary conditions. No database repair, hardware control, privileged action, or destructive cleanup is attempted.
- Preserves an open issue when a later probe is unknown. Only an explicit healthy observation closes it. If journal history has been trimmed beyond the replay window, it reports `history_incomplete` rather than claiming there are no issues.

The owner-authenticated `GET /api/v1/health` response includes an `issue_manager` snapshot with active issues, severity, evidence, House actions, unresolved owner actions, recent runtime failures, and journal coverage. The owner event stream receives the corresponding issue lifecycle events; ordinary user streams do not. The terminal HUD shows a count of managed issues or owner actions.

**Current coverage is intentionally explicit:** this manager consumes structured host-health assessments and canonical turn failure/uncertainty events. It does not parse arbitrary console text or stack traces into automated repair decisions. Remaining work is to give important subsystems typed failure/reporting contracts, expand read-only probes and safe operation-specific runbooks, and connect each to deterministic verification. No new database schema migration is required for this phase.

## Health model

Health belongs to House and the resident's execution environment, not to the resident's personality or autonomy preference.

Each subsystem should have one of these states:

| State | Meaning |
|---|---|
| healthy | Required checks completed and no policy threshold is currently crossed. |
| degraded | A limitation or pressure exists, but safe operation remains possible. |
| recovering | House is executing a bounded recovery or maintenance action. |
| isolated | An affected provider, capability, model lane, or work item is quarantined to prevent unsafe continuation. |
| owner_action_required | A physical intervention, external credential/permission, external resource, or human decision is genuinely required. |
| unknown | The relevant probe is unavailable, unsupported, or inconclusive. |

Health is tracked per subsystem (storage, database, memory/compute, GPU, inference provider, runtime, tool execution, and continuity records). The aggregate state is the most severe supported state, but the report must retain the subsystem, evidence, timestamp, coverage, impact, and action taken.

A missing sensor never contributes a healthy result. For example, MemAvailable is a capacity measurement, not proof that RAM hardware is healthy. Where Linux RAS/EDAC counters exist, House can report correctable and uncorrectable memory events; where they do not exist, RAM hardware health remains unknown. The same rule applies to SMART/NVMe health telemetry and controller limitations.

Useful references:
- Linux kernel RAS overview: https://www.kernel.org/doc/html/latest/ras/index.html
- Linux EDAC interface: https://www.kernel.org/doc/html/latest/driver-api/edac.html
- smartmontools smartctl manual: https://www.smartmontools.org/browser/trunk/smartmontools/smartctl.8.in

All such probes are optional and read-only. House must not install utilities, request root, change BIOS/firmware, alter overclock/fan settings, or invoke privileged repair commands as part of ordinary monitoring.

## One recovery contract

There should be one attempt-level recovery coordinator shared by owner-facing turns, autonomy slices, long-running work, and eventually dreaming. Work runs remain an authorization, deadline, pause/resume, interjection, and reporting wrapper; they should not own a second recovery engine.

The coordinator should inspect the existing durable records and classify each interrupted attempt:

| Classification | Required evidence | Permitted response |
|---|---|---|
| not_executed | Dispatch/effect boundary was never crossed, or a durable journal explicitly proves it. | Requeue or retry the action. |
| completed | A durable result exists, or read-after-write confirms the desired state. | Settle the work item and checkpoint. |
| safe_to_repeat | The operation has a stable idempotency key or an equivalent deduplication guarantee. | Retry using that same idempotency contract. |
| verifiable | The target state can be read independently and compared with the intended result. | Verify, settle, retry, or report a conflict. |
| compensatable | The exact effect and safe inverse are known and explicitly allowlisted. | Apply the bounded compensating action and verify it. |
| unknown | The side effect may have occurred but cannot be proven either way. | Quarantine; never blindly replay. Escalate only when House cannot safely contain the risk. |

Autonomy mutation-budget rejections happen before the capability executor is entered. They must be journaled as `not_executed` with a stable machine-readable reason, so they never create a side-effect uncertainty hold. Recovery recognizes the exact legacy action-limit rejection written by older builds; unrelated failed mutations remain unknown unless their own evidence proves otherwise.

The capability executor must distinguish handler entry from the first operation that can change House state. Each handler performs its local validation and read-only ownership checks first, then marks its effect boundary immediately before the first mutation or external dispatch. A failure before that boundary is `not_executed`; after it, the result remains unknown unless the underlying service supplies explicit proof of non-commit (for example, a confirmed transaction rollback). Wrappers must preserve that machine-readable outcome rather than infer it from error text. This prevents ordinary validation failures from becoming resident-wide safety holds without weakening protection for partial or ambiguous writes.

Never replay an old provider turn or tool call merely because a lease expired. A safe continuation is a new attempt linked to the old attempt's durable records. For provider work, aborting an HTTP stream is not proof that backend generation stopped; a provider adapter must expose reliable status/cancel confirmation before House may treat the lane as idle. Until then, isolate that lane and preserve unrelated safe work.

Recovery should be idempotent across process restart and should close every crash window: claim, turn persistence, provider dispatch, tool execution, side effect, journal result, turn settlement, and work-item settlement.

## Supervisor responsibilities

Implement a server-owned supervisor with five cooperating responsibilities. It is policy/control code, not another resident or autonomous agent.

### 1. Evidence collection

Collect bounded, timestamped observations from existing House diagnostics and durable records. Extend coverage to relevant mount points, database state/backup evidence, model/provider availability, GPU/VRAM and supported thermal data, Linux EDAC/RAS counters, and optional drive SMART/NVMe health. Keep probe availability and coverage explicit.

Do not expose detailed host telemetry through a public unauthenticated endpoint. Keep liveness, readiness, and owner-authorized diagnostic health views distinct.

### 2. Health evaluation

Apply deterministic thresholds, hysteresis, and deduplication. Distinguish current resource capacity from hardware health and transient pressure from persistent faults. Store the latest observation in memory and emit durable diagnostic events for meaningful transitions; do not create a parallel attempt ledger.

### 3. Recovery coordination

Consolidate the ordinary-work and work-run reconciliation paths around the same attempt-level decision matrix. Preserve the existing API and owner controls during rollout; they become exceptional diagnostics and override paths, not routine recovery gates.

### 4. Resource and maintenance policy

Use allowlisted runbooks. Start with low-risk actions: expire disposable scratch, rotate or bound diagnostic traces, remove known reproducible temporary files, and clear explicitly rebuildable caches. Run database maintenance only under database ownership and never delete a database, WAL, checkpoint, memory, identity, or recovery journal to create free space.

Storage protection tiers:

- **Never automatically delete:** resident identity, memories, permissions, work/checkpoint journals, active intentions, database records, and user-created durable documents.
- **Rebuildable:** derived indexes and explicitly reproducible caches.
- **Ephemeral:** expired disposable scratch, bounded debug traces, known temporary files and attachments.
- **Long-lived/versioned:** durable personal and shared content. Retention requires an explicit policy, auditability, and a backup/restore story.

On resource pressure, first defer optional work, reduce new inference admission, and release idle model leases. InferenceScheduler.setMaxConcurrent() is an existing control point. Do not kill arbitrary processes or interrupt active tool side effects to free resources. For disk pressure, stop nonessential writes before risking durable state; preserve SQLite database and WAL files.

### 5. Escalation gate

Owner escalation is appropriate only when:
- House has exhausted safe cleanup and requires additional physical storage, power, cooling, or replacement hardware.
- Hardware/OS evidence indicates a physical fault that House cannot repair, such as repeated uncorrectable memory errors or a drive reporting imminent failure.
- An external service requires credentials, account access, payment, authorization, or a human-only decision.
- A resident's identity, durable memory, or safety is at material risk and House cannot contain the problem without owner authority.

The escalation should state the observed evidence, what House already did, what remains blocked, and the exact external action needed. Routine retries, stale queue entries, model stream failures, and recoverable internal errors should not create owner tasks.

## Implementation sequence

1. **Lifecycle terminal semantics (implemented in this batch):** house_rest is a terminal native-runtime control. House records rest, stops the current inference chain, returns a deterministic acknowledgment, completes the House conversation turn, and does not execute later calls in that model tool batch. Pending work remains durable. The UI clears the live-turn state and displays resident-chosen rest even when scheduled autonomy is disabled.
2. **Shared recovery coordinator (classification and stale-claim settlement implemented):** ordinary work and work runs now use one restart-safe attempt coordinator to resolve the exact turn, validate identity, inspect provider/capability evidence, and requeue or settle the claimed item. Active workers retain their claim; uncertain provider/tool effects use the existing outcome-review flow; structural ambiguity retains the separate owner-attestation flow. Run-level authorization/deadline/pause policy remains separate. Further work: consolidate edge settlement windows and add crash-injection coverage across every persistence boundary.
3. **Host-health monitoring:** start after storage and runtime initialization and perform an initial check before admitting scheduled work. Continue with periodic/event-driven sampling. Track probe coverage, hysteresis, and health transitions.
4. **Resource governor and inference admission (first slices implemented):** read-only capacity/pressure policy gates optional work, while purpose-specific inference lanes prioritize urgent work and age queued requests to prevent starvation. The first separately allowlisted maintenance runbook is implemented for expired disposable scratch. Next: resource-aware model lease decisions.
5. **Operation-specific recovery:** add idempotency/read-after-write contracts to local House mutations first; then external capability adapters and provider status/cancellation contracts. Give dreaming the same bounded recoverable inference stages.
6. **Owner escalation and interfaces:** expose concise owner-action items and optional diagnostics through the protected owner view. Keep server UI and standalone client behavior in parity; residents should see truthful lifecycle state without exposing owner-only host details.
7. **Resilience acceptance:** exercise crashes at every persistence/dispatch/side-effect boundary, disk full, RAM pressure and hardware sensor absence, GPU pressure, provider uncertainty, and restart recovery.

## InferenceScheduler purpose lanes (first prioritization slice)

The shared `InferenceScheduler` now orders queued whole-operation inference permits by House purpose. The ordering is applied after per-resident FIFO admission, so one resident's turns remain serial while eligible work from other residents competes by lane:

| Lane | Base priority | Intended work |
|---|---:|---|
| `safety` | 100 | Safety-event responses and other urgent external signals |
| `interactive` | 90 | Live owner/resident conversations and explicitly requested manual dreaming |
| `recovery` | 80 | Interrupted-turn recovery and checkpoint-approved continuation |
| `work_run` | 70 | Owner-authorized, bounded long-running work slices |
| `evidence` | 65 | Completed tool-result ingestion and memory review |
| `autonomy` | 50 | Resident intentions, continuations, and self-directed work |
| `standard` | 50 | Compatibility lane for direct scheduler/broker callers that do not specify a purpose |
| `background` | 30 | Desire review and other low-urgency background reflection |
| `dreaming` | 10 | Scheduled reflection and desire formation |

Priorities are deterministic. Requests at the same effective priority retain FIFO order. To prevent starvation, every non-safety queued request gains 10 priority points for each five seconds it waits, capped one point below the safety lane so emergency admission remains reserved. The queue is re-evaluated whenever a permit is admitted or released. A sufficiently old non-safety request can therefore catch up with newer non-safety arrivals instead of remaining behind them forever. Continuous safety traffic may intentionally delay routine work.

The API classifies live conversations as `interactive`; safety events as `safety`; checkpoint recovery and replay of an uncompleted owner message as `recovery`; bounded owner work runs as `work_run`; resident intentions and ordinary autonomy as `autonomy`; completed tool-result ingestion and memory review as `evidence`, and desire review as `background`; and scheduled dreaming as `dreaming`. A manually requested dreaming pass inherits `interactive` priority because it is part of an explicit live interaction. The turn's lane is carried through native-runtime inference continuations and vision handoffs, while scheduled dreaming declares its own lane at the broker boundary.

This is queue ordering, not preemption. Once an operation has a permit, House does not interrupt it or move it to another lane. The scheduler continues to operate at its configured concurrency; lane selection changes only which queued operation receives the next available permit. Per-resident FIFO remains in force, and queued cancellation/deadline behavior is unchanged.

## Safe maintenance runbooks (first allowlisted operation)

`HouseServer` owns a `MaintenanceRunbooks` coordinator. Runbooks are compiled into a fixed House allowlist; callers cannot provide target paths, shell commands, deletion patterns, or custom cleanup procedures. The first runbook is `prune_expired_disposable_space_scratch`.

It operates only inside `spaces/ephemeral/<resident-id>/<item-uuid>.json` and requires every candidate to pass all of these checks:

- The item is stored in the ephemeral Personal Space namespace under a valid resident directory and UUID filename.
- The JSON parses, and its internal item ID, `scope: "personal"`, `resident_id`, `kind: "scratch"`, `disposable: true`, and expiry timestamp all match the file's location and expected shape.
- Its expiry timestamp is at least 24 hours in the past. That is an additional grace period after the item's own TTL expires.
- The file is a regular non-symlink file and remains byte-for-byte and inode/stat-identical between inspection and the final pre-delete check.

Malformed, unmarked, symlinked, oversized, or otherwise ambiguous records are retained and counted for review. The scan is capped at 2,000 directory entries and 10 MiB read; one run can delete at most 50 files and 5 MiB. Each file deletion is revalidated under a per-resident House lock. A stale/changed candidate is skipped rather than deleted.

The runbook performs one pass after the initial host-health assessment at startup, then repeats every 30 minutes by default. Shutdown stops its timer and drains a running pass before runtime or storage teardown. The owner-authenticated `GET /api/v1/health` response exposes the latest runbook status, counts, bounds, and timestamps. Start and completion events are appended to the existing House runtime-event journal before/after mutation; no separate maintenance ledger is created.

This first runbook does **not** touch Git-backed Personal Space or House Space, memories, identity, permissions, goals, work items, checkpoints, conversations, SQLite/WAL files, tool journals, workspace files, diagnostic traces, packages, general caches, attachments, or operating-system temporary directories. It does not invoke inference, shell commands, root privileges, or process controls. Additional cleanup targets require their own explicit allowlist entry and operation-specific safety policy.

## Acceptance criteria

- Routine software failures recover without owner intervention.
- No provider or capability side effect is duplicated by recovery.
- A provider lane is not reused until backend idleness is proven or it is safely isolated.
- A local work-item failure does not freeze unrelated safe resident activity.
- No automatic cleanup deletes identity, memories, permissions, durable user content, database/WAL, checkpoints, or recovery journals.
- Missing hardware telemetry remains unknown.
- Resource pressure reduces optional admission before it threatens durable state.
- Resident rest, owner pause, autonomy disabled, active conversation, and health holds remain distinguishable.
- Owner escalation is deduplicated and only requests actions that are genuinely outside House's control.
- Recovery remains deterministic after restart and leaves an auditable trail.


## Read-only HostHealthMonitor (first implementation)

The first monitor implementation is deliberately observational. It is owned by `HouseServer`, starts after storage/runtime initialization and completes its initial assessment before the autonomy scheduler starts, then refreshes on a configurable interval (default 60 seconds). Shutdown stops the timer and drains an in-flight assessment before runtime or storage teardown.

The latest report is held in memory; it is not a second incident database. The owner-authenticated `GET /api/v1/health` endpoint returns that latest snapshot without starting new probes. Each report has a schema version, capture time, trigger reason, aggregate state, and per-subsystem evidence.

Current read-only observations:

- **Memory:** available/total capacity, swap totals, Linux memory pressure-stall information where exposed, and EDAC correctable/uncorrectable counters where exposed. Available RAM below 512 MiB or 5% is marked degraded. Missing or incomplete EDAC counters keep physical-memory health unknown; capacity is never treated as proof of hardware health.
- **CPU and I/O observations:** logical core count, CPU model, one/five/fifteen-minute load averages, and CPU/I/O pressure-stall information where exposed. Load average is reported as queue pressure, not mislabeled as CPU utilization.
- **Storage:** House data-directory capacity, database file size, WAL/SHM/journal sidecar sizes, SQLite `quick_check`, and foreign-key violations. Available filesystem space below 1 GiB or 5% is marked degraded. SQLite consistency checks run at startup and then no more often than the configured check interval (default 15 minutes).
- **GPU:** NVIDIA device name, VRAM totals/free space, utilization, and temperature from the existing bounded `nvidia-smi` probe. A reported temperature at or above 90°C is marked degraded; no fan, clock, or power controls are invoked.
- **Inference:** when the active runtime's configured provider is Ollama, a bounded local Ollama `/api/tags` and `/api/ps` read. The report includes installed and loaded model names/sizes without calling `/api/show`, loading a model, or dispatching inference. Other providers are reported as not covered by this Ollama probe rather than incorrectly marked unavailable.
- **House:** database lease ownership, runtime initialization, inference scheduler admission state, turn coordinator state, and autonomy/action scheduler state.

A missing probe is represented as `unknown`; an unavailable local Ollama endpoint is not conflated with a supported-but-unreachable provider. The aggregate report stays `unknown` when required hardware health is not observable. In particular, this first phase does **not** yet probe SMART/NVMe disk health, and an OS that does not expose EDAC counters cannot provide a physical-RAM health verdict.

Configuration:
- `HOUSE_HOST_HEALTH_INTERVAL_MS` — periodic assessment interval (default 60000).
- `HOUSE_HOST_HEALTH_INTEGRITY_INTERVAL_MS` — minimum time between SQLite consistency checks (default 900000).

This phase does not change inference concurrency, pause residents, retry operations, kill processes, clean files, compact storage, or modify system settings. Those controls remain out of scope until the observations have been validated on real hosts and a separate allowlisted resource-governance policy is designed.


## ResourceGovernor (first admission controls)

The first resource-governor slice is wired to the read-only HostHealthMonitor. It consumes the latest snapshot without starting additional probes and publishes its current decision alongside the owner-authenticated `GET /api/v1/health` response.

The policy has four modes:

- **normal:** current RAM and House data-directory capacity are above the constrained thresholds, and no observed pressure signal is above its admission threshold; routine autonomy and scheduled dreaming may run.
- **constrained:** available RAM is below 4 GiB or 3%, filesystem capacity is below 5 GiB or 1%, or sustained CPU/memory/I/O/GPU pressure crosses a constrained threshold. Defer resident-initiated background items, ordinary post-turn continuations, and scheduled dreaming. Incoming owner/resident requests and safety events remain eligible. Checkpoint-approved recovery continuations and owner-authorized work runs may proceed.
- **critical:** available RAM is below 1 GiB or 1.5%, filesystem capacity is below 2 GiB or 0.25%, or severe pressure crosses a critical threshold. Do not admit new background slices, including approved work runs and checkpoint-approved recovery continuations. Incoming owner/resident requests and safety events remain eligible.
- **unknown:** the health report is missing, stale (older than three monitor intervals, with a three-minute minimum), or lacks valid RAM/filesystem capacity values. Treat optional work as unsafe to admit until a fresh usable report exists; preserve incoming requests and safety events.

Pressure policy consumes existing observations only; it starts no new probes. It evaluates Linux PSI 'avg60' values rather than one-second spikes. CPU pressure becomes constrained at 35% and critical at 75%. Memory pressure becomes constrained at 'some' 15% or 'full' 1.5%, and critical at 'some' 50% or 'full' 8%. I/O pressure uses more tolerant thresholds because 'some' stalls can affect an individual task while the rest of the host remains productive: it becomes constrained at 'some' 35% or 'full' 3%, and critical at 'some' 75% or 'full' 12%. The 'full' metric remains a stronger signal of host-wide I/O starvation. The GPU is constrained at 88°C and critical at 90°C. Low VRAM headroom is considered pressure only when paired with GPU utilization: at most 8% free while utilization is at least 90% is constrained; at most 4% free while utilization is at least 98% is critical. Model residency alone therefore does not trigger a hold. Swap occupancy is exposed in the decision for context but is not used by itself as a pressure threshold, because allocated swap does not establish that the host is actively paging.

If a previously observed critical condition is followed by a missing, stale, or incomplete health report, the governor keeps the critical admission hold until a fresh report proves the recovery margin has been cleared. The same principle applies per pressure signal: missing telemetry cannot clear a pressure hold that was already active. Pressure hysteresis requires CPU PSI below 50% to leave critical and below 25% to leave constrained. Memory PSI 'some' and 'full' must both fall below 30%/4% to leave critical and 10%/0.75% to leave constrained. I/O PSI 'some' and 'full' must both fall below 55%/8% to leave critical and 25%/2% to leave constrained. GPU recovery requires complete device readings, temperature below 87°C/85°C to leave critical/constrained, respectively, and no concurrent low-headroom/high-utilization condition at the corresponding recovery margins (6%/92% and 12%/80%). Capacity hysteresis requires at least 2 GiB and 2% RAM plus 4 GiB and 0.5% filesystem capacity to leave critical; at least 6 GiB and 5% RAM plus 10 GiB and 1.5% filesystem capacity to leave constrained. The monitor continues to own its existing health status and SQLite integrity cadence.

Admission happens before a work item is claimed or a new scheduled self-directed item is created. Deferred durable items remain pending with their existing identity, attempt history, lease, checkpoint, and deadline; no queue entry is discarded, rewritten, or retried. The autonomy scheduler records `deferred_resource_pressure` in its existing resident settings and retries the admission decision on a later tick. Scheduled dreaming is gated both while a resident is asleep and after an autonomy slice.

This phase does **not** interrupt active turns or tool side effects, alter global inference concurrency, unload a model, delete durable files, terminate processes, or invoke privileged system controls. A missing or stale health report narrows optional admission rather than being reported as healthy. The first safe maintenance runbook and resource-aware model residency policy are described below.

## Resource-aware model residency (first policy integration)

The existing `ModelResidencyManager` remains the single owner of active inference records, resident model holds, and temporary handoff leases. It now consumes the same `ResourceGovernor` decision used by autonomy admission. The broker synchronizes that decision before inference dispatch, residency lease requests, resident wake/rest transitions, and residency status reads. Completed HostHealthMonitor assessments also trigger a bounded reconciliation of idle resident-held models; the result and current resource mode are visible through the owner health snapshot and `house_system_resources` diagnostics.

Residency policy:

- **normal:** awake resident holds use an indefinite provider keep-alive (`-1`); temporary leases retain their existing bounded duration and new leases may be granted within the existing warm-lease capacity.
- **constrained:** awake resident holds use the existing conservative keep-alive window (30 seconds by default) rather than pinning models indefinitely. New temporary warm leases are denied. Existing leases remain valid until their original expiry and are not extended.
- **critical:** idle awake-held models are asked to unload (`keep_alive: 0`) on the next reconciliation. A currently active inference is never interrupted; its completion path applies the current policy after the provider stream and execution handle have closed. New temporary warm leases are denied.
- **unknown:** new temporary warm leases are denied, but House does not evict an awake resident's preferred model solely because telemetry is missing. Existing lease expiries remain authoritative.

The broker never unloads a model while House records an active inference for it or while an unexpired temporary lease protects it. Resident rest, model reassignment, and pressure reconciliation all observe those same protections. If a resident changes its assigned model, the prior model is not unloaded while another resident still holds it or a temporary lease is active. A cold assigned model is not loaded merely to establish a hold; its next real inference carries the current keep-alive policy.

This is deliberately the first policy slice, not a model placement optimizer. It uses the existing global health/resource mode and current House hold/lease state; it does not predict each model's VRAM/RAM footprint, select an alternative model, evict unrelated Ollama models, alter Ollama parallelism, or unload models belonging only to external clients. Provider changes occur only through the adapter's explicit `retainModel` contract, which must operate on an already-loaded model. Ollama's `/api/ps` observation and keep-alive operations are used by the existing adapter; providers without this retention contract retain their own behavior and cannot be force-managed by House.


## Operation-specific House mutation recovery (first contracts)

Recovery now verifies three resident-owned mutation paths against their exact durable House evidence before presenting an owner review:

- **Intention decisions:** the lifecycle intention record retains resident decision entries with the originating House turn ID. A matching create/update/complete/abandon decision proves the operation was persisted. A create request that resolves to an already-active intention with the same normalized title is treated as the existing deduplicated success. Missing or truncated decision evidence remains unknown.
- **Interrupted-work continuation:** House persists the continuation work item, recovered-checkpoint marker, and checkpoint continuation link. A matching marker proves the continuation was accepted. When the authoritative lifecycle is readable and the checkpoint remains interrupted with none of these markers, House can prove that the resume did not take effect. This never replays the source turn.
- **Checkpoint update:** native House calls now carry their exact tool-call ID into the capability executor. The checkpoint update and its `house_capability_effect_receipts` row commit in one SQLite transaction. The receipt is keyed by `(turn_id, call_id)` and binds the resident, capability, and checkpoint target. A missing receipt does not clear an older uncertain call; only the new transaction can establish this proof.

The shared recovery coordinator consumes these verifiers for startup holds, work/checkpoint inspection, and stale-work settlement. No generic failed mutation is promoted to success, and no uncertain provider outcome is inferred from local House state. The initial receipt contract covers `house_update_checkpoint`; other mutation capabilities remain conservative until they receive their own operation-specific transaction or verification contract.

## Resident-led recovery investigation and owner-gated resolution

Residents now have a bounded, resident-scoped recovery investigation capability. `house_inspect_recovery_operation` reads the original turn and capability journal, relevant conversation messages, lifecycle intentions/work items, related checkpoints, owner reviews, and provider-attempt history. Results are bounded; truncation is explicit. Inspection does not write a recovery decision.

`house_resolve_recovery_operation` accepts only a confirmed-applied or confirmed-not-applied proposal with an evidence note. It is a House mutation and must pass through the existing per-invocation owner approval wall before writing a formal owner review. The approval request displays the target turn/call, proposed decision, and evidence note. The journal status is not rewritten, the old call is never replayed, and the operation does not unpause the resident.

The existing `house_manage_interrupted_work:resume` action is also owner-approval-gated; its `list` action remains read-only and does not prompt. A resume creates a new continuation and never replays the interrupted turn.

Capability review is blocked while any provider outcome for the resident remains uncertain. Residents now have a read-only `house_list_recovery_operations` inventory for the entire resident backlog and a separate `house_resolve_provider_outcome` capability for the provider barrier; these are not interchangeable with capability-call resolution. The inventory returns exact identifier pairs for every bounded unresolved item and reports truncation explicitly. Residents should use it before resolving, then inspect individual turns to collect operation-specific evidence.

The provider resolver is request-scoped. For a journaled attempt, the resident must supply the exact `turn_id` and `request_id` returned by inspection. A legacy untracked dispatch has no request ID, so the argument is omitted only when inspection explicitly identifies that legacy case. Reviewing one provider request never clears another unresolved request on the same turn. Existing owner-facing bulk reconciliation remains available separately.

Both resident recovery resolvers require a one-shot owner approval for the exact invocation; neither inherits nor creates a conversation-scoped session grant. This applies to both capability-call decisions and provider-idle attestations. `confirmed_provider_idle` additionally requires the explicit `I_VERIFIED_PROVIDER_IDLE` attestation; approval means the owner is independently affirming that the provider is no longer processing the exact request. A warm-lease expiry, missing response, later successful turn, or model-generated assertion is not proof of provider idle. `unable_to_determine` and `deferred` record the owner's review but leave the provider safety hold active.

Provider recovery never clears capability-call reviews, never unpauses the resident, and never authorizes replay. Refreshing the capability hold never clears an independent owner pause. After the provider barrier is removed, each unresolved capability still requires its own evidence-based owner review.
