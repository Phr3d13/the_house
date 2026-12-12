# Native Runtime Tool-Parity Audit

**Date:** 2026-12-10  
**Branch:** `resident-autonomy-readiness`  
**Scope:** House-owned resident capabilities supplied to the Letta SDK session versus those offered by the House-native text runtime.

## Finding

Before this change, the House-native runtime exposed only two House capabilities: `house_datetime` and `house_save_memory`.

The Letta adapter's `ToolExecutor.getSDKTools()` supplied **19 House-owned capability tools**. Therefore, the native runtime had a 17-tool parity gap. One of those missing tools, `house_system_info`, was already present in the Letta tool set but its direct House capability execution branch was missing; that gap is now corrected.

## House-owned capability inventory

| Area | Capabilities |
| --- | --- |
| Runtime and diagnostics | `house_datetime`, `house_system_info`, `house_system_resources`, `house_model_inventory`, `house_process_snapshot` |
| Read-only workspace | `house_workspace_list`, `house_workspace_read`, `house_workspace_search` |
| Goals | `house_list_goals`, `house_create_goal` |
| Tasks | `house_list_tasks`, `house_create_task`, `house_update_task` |
| Work checkpoints | `house_list_checkpoints`, `house_create_checkpoint`, `house_update_checkpoint` |
| Memory | `house_save_memory` |
| Capability governance | `house_list_capabilities`, `house_propose_tool` |

Total: **19 House-owned capabilities**.

## Authorization and execution parity

- Both runtimes use House-bound resident identity, resident ownership checks, capability enablement controls, and execution-time revocation checks. The native runtime routes all capabilities through `executeResidentCapability`; the Letta adapter uses that path for the capability catalog and its two built-in wrappers retain their existing `executeTool` path.
- Read-only operations require `resident:read`; mutations require `resident:write`.
- The three system diagnostic capabilities (`house_system_resources`, `house_model_inventory`, `house_process_snapshot`) require an owner approval for each invocation. They remain disabled until explicitly enabled for the resident.
- The three workspace capabilities remain disabled until explicitly enabled for the resident. They remain bounded, read-only, and confined to the configured workspace root.
- Other capabilities retain their existing House defaults and execution-time authorization.
- Resident-authored tools remain proposals/metadata only. Neither runtime treats an approved proposal as executable code.
- Process visibility is read-only. Process termination is not part of this catalog.

## Changes made

1. The native runtime now receives OpenAI-compatible tool schemas generated from the same House SDK capability catalog used by the Letta adapter. This avoids maintaining a second independent schema inventory.
2. House supplies only capabilities enabled for that resident to the native turn. Disabled capabilities are not advertised.
3. The native runtime validates tool calls against the exact schemas House supplied, then routes execution through the same House capability executor and execution-time authorization checks.
4. The missing `house_system_info` executor branch is implemented and classified as read-only.
5. The native tool-call journal now accepts every registered House capability, rather than only datetime and memory-save calls.
6. Tests cover the expanded native catalog, disabled-capability exclusion, system-information execution, sequential tool calls, multiple calls in one response, and API-level journaling/persistence.

## Remaining differences and explicit non-parity

This closes the **House-owned capability catalog gap**, but it does not make every runtime behavior identical:

- The native runtime now supports bounded multi-tool workflows: up to **five capability calls and six inference invocations per turn**. Calls returned together are executed sequentially; additional calls can be requested in follow-up model invocations. Every call is journaled and re-authorized by House. This is intentionally bounded to prevent unending tool loops.
- Letta SDK-provided base tools are not House-owned capabilities. The adapter's approval callback denies any tool that is not in the House-bound tool set. They are not silently granted to the native runtime.
- Letta's runtime/session lifecycle, provider transcript, and SDK-specific interaction features are not recreated by this capability migration. House continues to own canonical identity, authorization, conversation history, turn lifecycle, and durable state.
- No shell execution, arbitrary code execution, unrestricted filesystem access, network search API, process termination, or automatic execution of resident-authored tool proposals is introduced.

## Validation status

Code and focused tests have been updated on this branch. The test suite has **not** been run by the remote editing session. Run `npm test` locally after pulling before treating the changes as validated. No CI run is claimed.
