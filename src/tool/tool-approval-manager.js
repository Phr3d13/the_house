/**
 * Owner approval for resident tool calls.
 * One-shot decisions and conversation-scoped tool grants are bound to immutable invocation snapshots.
 */
import { createHash, randomUUID } from 'node:crypto';
import { isHousePrincipal } from '../security/authorization.js';

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  }
  return value;
}

function snapshot(value) {
  return JSON.parse(JSON.stringify(value ?? {}));
}

export class ToolApprovalManager {
  constructor(options = {}) {
    this.storage = options.storage || null;
    this.timeoutMs = Math.min(Math.max(Number(options.timeoutMs) || 120000, 1000), 300000);
    this.pending = new Map();
    this.sessionGrants = new Map();
  }

  listPending() {
    return [...this.pending.values()].map(entry => ({
      id: entry.id,
      resident_id: entry.residentId,
      resident_name: entry.residentName,
      tool_name: entry.toolName,
      description: entry.description,
      arguments: snapshot(entry.arguments),
      arguments_hash: entry.argumentsHash,
      requested_at: entry.requestedAt,
      expires_at: entry.expiresAt,
      session_id: entry.sessionId,
    }));
  }

  async request(input = {}) {
    if (typeof input.residentId !== 'string' || typeof input.toolName !== 'string') {
      throw new TypeError('A resident and tool name are required for owner approval');
    }
    if (input.signal?.aborted) throw new Error('Tool execution cancelled before owner approval');
    const args = snapshot(input.arguments);
    const sessionId = typeof input.sessionId === 'string' && input.sessionId.trim()
      ? input.sessionId.trim() : null;
    const grantKey = sessionId ? JSON.stringify([input.residentId, sessionId, input.toolName]) : null;
    if (grantKey && this.sessionGrants.has(grantKey)) {
      const grant = this.sessionGrants.get(grantKey);
      this.#record({ residentId: input.residentId, toolName: input.toolName,
        argumentsHash: createHash('sha256').update(JSON.stringify(canonical(args))).digest('hex'),
        id: randomUUID() }, 'approved_session', 'Tool invocation automatically approved by an active session grant.');
      return { approved: true, sessionApproved: true, argumentsHash: createHash('sha256')
        .update(JSON.stringify(canonical(args))).digest('hex'), grantCreatedAt: grant.createdAt };
    }
    const argsHash = createHash('sha256').update(JSON.stringify(canonical(args))).digest('hex');
    const id = randomUUID();
    const requestedAt = new Date().toISOString();
    const auditInput = input.audit_context && typeof input.audit_context === 'object' &&
      !Array.isArray(input.audit_context) ? input.audit_context : {};
    const doctorActionAudit = input.toolName === 'house_doctor' &&
      typeof auditInput.report_id === 'string' && auditInput.report_id.length > 0 &&
      typeof auditInput.action_work_item_id === 'string' && auditInput.action_work_item_id.length > 0 &&
      typeof auditInput.patient_resident_id === 'string' && auditInput.patient_resident_id.length > 0 &&
      typeof auditInput.target_work_item_id === 'string' && auditInput.target_work_item_id.length > 0
      ? {
          report_id: auditInput.report_id.slice(0, 200),
          action_work_item_id: auditInput.action_work_item_id.slice(0, 200),
          patient_resident_id: auditInput.patient_resident_id.slice(0, 200),
          target_work_item_id: auditInput.target_work_item_id.slice(0, 200),
        }
      : null;
    const entry = {
      id, residentId: input.residentId, residentName: input.residentName || 'Resident',
      toolName: input.toolName, sessionId,
      description: input.description || 'Resident requested a diagnostic operation.',
      arguments: args, argumentsHash: argsHash, requestedAt,
      auditContext: doctorActionAudit,
      expiresAt: new Date(Date.now() + this.timeoutMs).toISOString(),
      resolve: null, timer: null, abortHandler: null, signal: input.signal || null,
    };

    const decision = await new Promise(resolve => {
      entry.resolve = resolve;
      this.pending.set(id, entry);
      entry.timer = setTimeout(() => {
        this.#record(entry, 'expired', 'Owner approval timed out; the invocation was not executed.');
        this.#settle(entry, {
          approved: false, reason: 'owner_approval_timeout',
          message: 'Owner approval timed out; the tool was not executed.',
        });
      }, this.timeoutMs);
      if (input.signal) {
        entry.abortHandler = () => {
          this.#record(entry, 'cancelled', 'Tool invocation was cancelled before owner approval.');
          this.#settle(entry, {
            approved: false, reason: 'invocation_cancelled',
            message: 'Tool invocation was cancelled before owner approval.',
          });
        };
        input.signal.addEventListener('abort', entry.abortHandler, { once: true });
        if (input.signal.aborted) entry.abortHandler();
      }
      this.#record(entry, 'pending', 'Resident tool invocation is awaiting owner approval.');
    });
    return decision;
  }

  #settle(entry, decision) {
    if (!this.pending.has(entry.id)) return false;
    this.pending.delete(entry.id);
    clearTimeout(entry.timer);
    if (entry.signal && entry.abortHandler) entry.signal.removeEventListener('abort', entry.abortHandler);
    entry.resolve(decision);
    return true;
  }

  #record(entry, status, summary, reason = null) {
    try {
      this.storage?.addAgencyActivity?.({
        resident_id: entry.residentId,
        activity_type: 'tool_approval',
        status,
        summary,
        details: {
          invocation_id: entry.id,
          tool_id: entry.toolName,
          arguments_hash: entry.argumentsHash,
          ...(entry.auditContext ? {
            doctor_record_type: 'action_approval',
            doctor_resident_id: entry.residentId,
            ...entry.auditContext,
            approval_recorded_at: new Date().toISOString(),
          } : {}),
          ...(reason ? { reason: String(reason).slice(0, 500) } : {}),
        },
      });
    } catch {
      // Audit transport failure must not convert a denial into execution.
    }
  }

  decide(id, input = {}, ownerPrincipal = null) {
    if (!isHousePrincipal(ownerPrincipal) || ownerPrincipal.kind !== 'owner') {
      return { success: false, error: 'An authenticated House owner must decide tool approvals.' };
    }
    if (!['approve', 'approve_session', 'deny'].includes(input.decision)) {
      return { success: false, error: 'Decision must be approve, approve_session, or deny.' };
    }
    const entry = this.pending.get(id);
    if (!entry) return { success: false, error: 'Approval request is no longer pending.' };
    const reason = typeof input.reason === 'string' ? input.reason.trim().slice(0, 500) : '';
    const approved = input.decision !== 'deny';
    const approveForSession = input.decision === 'approve_session';
    if (approveForSession && !entry.sessionId) {
      return { success: false, error: 'A conversation session is required for a session-scoped approval.' };
    }
    if (approveForSession) {
      const key = JSON.stringify([entry.residentId, entry.sessionId, entry.toolName]);
      this.sessionGrants.set(key, { residentId: entry.residentId, sessionId: entry.sessionId,
        toolName: entry.toolName, createdAt: new Date().toISOString() });
    }
    this.#record(entry, approved ? 'approved' : 'denied',
      approveForSession ? 'Owner approved this tool type for the current conversation session.' :
        (approved ? 'Owner approved this tool invocation once.' : 'Owner denied this tool invocation.'),
      reason || null);
    const settled = this.#settle(entry, approved ? {
      approved: true, invocationId: entry.id, argumentsHash: entry.argumentsHash,
      ...(approveForSession ? { sessionApproved: true } : {}),
    } : {
      approved: false, reason: 'owner_denied',
      message: reason ? `Owner denied this request: ${reason}` : 'Owner denied this tool invocation.',
    });
    return settled ? { success: true, data: { id, decision: input.decision } } :
      { success: false, error: 'Approval request was already resolved.' };
  }
}
