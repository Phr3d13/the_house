/**
 * Per-invocation owner approval for resident tool calls.
 * Decisions are one-shot, bound to an immutable argument snapshot, and fail closed.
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
    }));
  }

  async request(input = {}) {
    if (typeof input.residentId !== 'string' || typeof input.toolName !== 'string') {
      throw new TypeError('A resident and tool name are required for owner approval');
    }
    if (input.signal?.aborted) throw new Error('Tool execution cancelled before owner approval');
    const args = snapshot(input.arguments);
    const argsHash = createHash('sha256').update(JSON.stringify(canonical(args))).digest('hex');
    const id = randomUUID();
    const requestedAt = new Date().toISOString();
    const entry = {
      id, residentId: input.residentId, residentName: input.residentName || 'Resident',
      toolName: input.toolName, description: input.description || 'Resident requested a diagnostic operation.',
      arguments: args, argumentsHash: argsHash, requestedAt,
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
    if (!['approve', 'deny'].includes(input.decision)) {
      return { success: false, error: 'Decision must be approve or deny.' };
    }
    const entry = this.pending.get(id);
    if (!entry) return { success: false, error: 'Approval request is no longer pending.' };
    const reason = typeof input.reason === 'string' ? input.reason.trim().slice(0, 500) : '';
    const approved = input.decision === 'approve';
    this.#record(entry, approved ? 'approved' : 'denied',
      approved ? 'Owner approved this tool invocation once.' : 'Owner denied this tool invocation.',
      reason || null);
    const settled = this.#settle(entry, approved ? {
      approved: true, invocationId: entry.id, argumentsHash: entry.argumentsHash,
    } : {
      approved: false, reason: 'owner_denied',
      message: reason ? `Owner denied this request: ${reason}` : 'Owner denied this tool invocation.',
    });
    return settled ? { success: true, data: { id, decision: input.decision } } :
      { success: false, error: 'Approval request was already resolved.' };
  }
}
