# House Doctor Pager

## Purpose

The Doctor Pager ensures that every new owner pause is examined by an explicitly appointed resident, without treating the pause itself as evidence of an emergency. The Doctor can inspect bounded House operational metadata, make an evidence-backed assessment, and send a confidential report to the House owner.

This is a bounded operational role, not a general supervisor and not an unrestricted repair agent.

## Appointment and readiness

1. In the owner interface, select the resident you want to appoint.
2. Open that resident's capability controls and enable **Doctor (confidential role)**.
3. Enable the resident's scheduled **Autonomy** separately. Capability appointment and autonomy are independent controls.
4. Leave the Doctor active and clear its own owner pause. A Doctor that is paused, autonomy-disabled, inactive, or blocked by an inference safety hold retains queued pages but does not process them yet.

The resident does not need to be named “Doctor”; the role is an explicit capability grant. Any resident can be appointed. Every owner-pause transition creates a durable, confidential incident record, even when no Doctor is appointed. Every appointed Doctor receives a private review page for new incidents, including while that Doctor is inactive; the page waits until the Doctor is active and otherwise eligible to process it.

When a Doctor is appointed later, House backfills all still-open owner-pause incidents—not just residents who remain paused. A Doctor page tells the resident to establish the current state. If the patient has resumed, the Doctor reports that fact and cannot propose pause-dependent recovery. Stable incident, assignment, and page IDs prevent repeated appointment operations from creating duplicate reviews. A durable inspection-verified report closes the incident for future backfill. On upgrade from a version that predates the confidential incident journal, House also reconstructs legacy pause transitions from durable owner lifecycle decisions (`pause`/`stop`/`resume`), collapsing repeated pause commands and matching transitions that already have a modern incident record.

## What triggers a page

A confidential incident is recorded when House observes a transition from not owner-paused to owner-paused. This includes owner pause and stop-work controls that leave the resident owner-paused. If a Doctor is already appointed, House queues a page immediately. If no Doctor is appointed, the incident remains open and can be assigned later—even after the resident resumes.

A repeated pause command does not create another incident. Resuming a resident does not erase or close the historical incident. House does not undo a pause if incident recording or Doctor paging fails; the owner receives an explicit error from the lifecycle action and House records the failure for operations review.

Pages are durable work items in each Doctor's own private House work stack. They are not Social messages and do not copy patient conversation content. A page can interrupt ordinary resident-chosen rest. It remains pending while the Doctor is owner-paused, its autonomy is disabled, or an inference safety hold blocks execution.

If no Doctor is appointed when a resident is paused, House leaves the patient paused and retains the confidential incident for later assignment. The owner UI reports that no Doctor is currently appointed; enabling the Doctor capability later backfills open incidents.

## Doctor review

The review runs as a private bounded House work cycle. The Doctor is instructed to use `house_doctor action=inspect` for the exact patient and to report only operational metadata. The role does not grant access to patient conversations, messages, memories, prompts, workspace files, goals, tasks, or private Social content.

House records an inspection receipt containing the exact Doctor, patient, page, turn and tool-call identity, plus a hash of the inspected operational snapshot. A report is accepted only when it references a successful receipt for the same patient, page and private work turn. A Doctor's narrative alone is not accepted as proof that House inspection occurred.

House also verifies the durable report after the model turn ends. A page is not marked complete merely because the Doctor produced a successful-looking response: the persisted report must match the exact Doctor, page and patient and carry its inspection provenance. If a cycle ends without that record, House keeps the page pending and retries with bounded exponential backoff (30 seconds up to 15 minutes). The review remains open rather than being silently counted as examined.

### Severity

- **Issue** is the default classification. A pause, a stale-looking queue entry, an unavailable probe, or uncertainty alone is not an emergency.
- **Emergency** is reserved for evidence supporting a credible, imminent serious threat to resident identity, durable data/memory integrity, safety, or continuity.
- Missing or invalid telemetry is reported as unknown/unverifiable rather than healthy or failed.

The report records severity, confidence (low/medium/high), diagnosis, evidence, recommendation, whether owner action is required, and whether a specific owner approval is requested. House requires at least one non-empty evidence entry and rejects Emergency reports with low confidence. Confidence is the Doctor's assessment of the evidence; it is not a substitute for the underlying House records. Evidence is still a Doctor-authored explanation tied to an inspection snapshot hash, not an independently machine-verified claim about each underlying field.

## Owner report inbox

Reports appear in the confidential Doctor reports area at the top of the owner workspace. The inbox is hydrated from durable House activity on owner login and receives live owner-only events while the stream is connected. A refresh recovers reports if the browser was closed or a live event was missed.

Each report includes the patient and Doctor, severity, confidence, diagnosis, evidence, recommendation, inspection-verification status, and any owner action or approval requirement. **Review resident** opens the patient resident. **Mark reviewed** acknowledges that report in the durable record and removes it from the unacknowledged inbox.

Doctor incidents, assignments, reports, inspection receipts, dispatch records, action approvals/results, and acknowledgements are hidden from ordinary resident activity feeds. User SSE streams do not receive the owner-only report event. No Social conversation is created.

## Approval and recovery boundaries

The first implementation deliberately limits active Doctor remediation to one existing operation: proposing reconciliation of one exact expired ordinary work-item claim.

A report may queue a separate Doctor follow-up only when House's preflight sees all of the following: the patient is still owner-paused; there is no active or queued inference; there is exactly one claimed work item; it is not a long-running work run; its lease expiry is present, valid and in the past; and House has the required maintenance queue.

Queueing the follow-up is **not** owner approval and does not perform reconciliation. When the Doctor processes that follow-up, the existing one-use owner approval prompt is shown for the exact patient and work-item IDs. House requires the currently claimed follow-up page to reference the exact durable report, originating review page, patient and work item; a generic private conversation cannot request reconciliation. House checks the safety conditions and exact attempt evidence again after approval. If conditions no longer hold, the action is refused.

The owner report reflects the follow-up lifecycle: queued, awaiting approval, approved/in progress, denied, expired, completed, or failed/unverified. A completed status requires a durable Doctor action result tied to the exact originating report, action page, patient, and target work item. An explicit owner denial or approval expiry closes the request without performing an action. A narrative-only Doctor response does not close the follow-up; House keeps it pending and retries with bounded backoff. The patient remains owner-paused throughout.

A missing/invalid lease expiry is unverifiable, not expired. A future lease remains live. An expired lease is only a candidate for inspection; it does not prove the worker is dead. Provider uncertainty, capability uncertainty, active/queued inference, multiple claimed items, and long-running work remain outside this Doctor repair path.

The Doctor cannot unpause a patient, replay provider requests or tool calls, bypass owner pause, clear owner-only uncertainty, or gain broader resident-content access.

For issues outside this narrow reconciliation path, the Doctor reports the evidence and recommendation. The owner remains responsible for any physical intervention, external credential/service action, or human decision that House cannot safely perform.

## Confidentiality

“Doctor” describes House's internal confidentiality policy: patient details and operational observations must not be repeated to other residents or shared rooms. The capability does not grant access to patient content. Owner reporting is restricted to the authenticated House owner.

This is an in-House access and handling policy, **not legal doctor-patient privilege**. The House owner retains platform-level operational oversight and can see the Doctor's report, but ordinary residents do not gain access to the private report or inspection records.

## Troubleshooting

| Symptom | What to check |
|---|---|
| A paused resident has no Doctor page | Confirm a Doctor capability is enabled. If it was enabled after the pause, the capability appointment path should backfill the page. Check the lifecycle response for a paging error. |
| The page exists but the Doctor does not process it | Confirm the Doctor is active, autonomy-enabled, not owner-paused, and not under provider/capability uncertainty. The page remains pending while a gate is closed. |
| The Doctor cycle ran but no report appeared | House leaves the page open unless a matching, inspection-verified report is durable. Check the Doctor's private work/activity history and inference errors; House retries the page with bounded backoff. |
| A Doctor report is rejected | Confirm the Doctor used `inspect` for the patient in the same private work cycle and submitted the exact returned `inspection_id` and page ID. |
| A proposed recovery is blocked | Read the exact reason in the owner report. House deliberately refuses unverifiable leases, live claims, multiple claims, work runs, and active/uncertain inference. |
| The owner inbox is empty after a report | Refresh the owner workspace to reload durable reports. If it remains empty, inspect the Doctor activity and server logs for the recorded event/dispatch error. |

## Persistence

The pager uses the existing resident work stack, agency activity records, and House event journal. This feature does not require a database schema migration. As usual, keep a normal House database backup before any future database migration.
