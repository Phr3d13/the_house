/**
 * Letta-specific provider execution handle.
 *
 * The runtime adapter receives this narrow object instead of retaining raw
 * SDK sessions throughout House turn/recovery bookkeeping. Letta protocol
 * details (abort_message, SDK status shape, and session identifiers) stay here.
 */
export class LettaExecutionHandle {
  #session;
  #closed = false;

  constructor(session) {
    if (!session || typeof session !== 'object') {
      throw new TypeError('Letta execution handle requires an SDK session object');
    }
    // Recovery may retain a deliberately partial SDK session: it needs only
    // status inspection, abort acknowledgement, and cleanup. Turn execution
    // methods are checked at the point of use.
    this.#session = session;
    Object.freeze(this);
  }

  get conversationId() {
    return this.#session.conversationId || null;
  }

  get agentId() {
    return this.#session.agentId || null;
  }

  async getDeviceStatus(options) {
    if (typeof this.#session.getDeviceStatus !== 'function') {
      return { isProcessing: null, raw: null };
    }
    const status = await this.#session.getDeviceStatus(options);
    return {
      isProcessing: status?.isProcessing === true
        ? true
        : status?.isProcessing === false
          ? false
          : null,
      activeRunIds: readActiveRunIds(status?.raw),
      raw: status?.raw && typeof status.raw === 'object' ? status.raw : null,
    };
  }

  send(message, options) {
    if (this.#closed) throw new Error('Letta execution handle is closed');
    if (typeof this.#session.send !== 'function') {
      throw new Error('Letta execution handle does not support turn sending');
    }
    return this.#session.send(message, options);
  }

  stream() {
    if (this.#closed) throw new Error('Letta execution handle is closed');
    if (typeof this.#session.stream !== 'function') {
      throw new Error('Letta execution handle does not support turn streaming');
    }
    return this.#session.stream();
  }

  async abortConfirmed(timeoutMs = 5000) {
    if (this.#closed || typeof this.#session.sendCommand !== 'function' ||
        typeof this.#session.conversationId !== 'string') return false;
    let timer;
    try {
      const request = this.#session.sendCommand({
        type: 'abort_message',
        runtime: {
          agent_id: this.#session.agentId ?? null,
          conversation_id: this.#session.conversationId,
        },
      }, {
        responseType: 'abort_message_response',
        timeoutMs,
      }).then(response => response?.success === true && response?.aborted === true);
      return await Promise.race([
        request,
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`Letta abort did not settle within ${timeoutMs}ms`)),
            timeoutMs,
          );
        }),
      ]);
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  // Best-effort local SDK transport interruption. Never use this as proof
  // that the provider stopped executing the backend run.
  async abort() {
    if (this.#closed || typeof this.#session.abort !== 'function') return false;
    try {
      await this.#session.abort();
      return true;
    } catch {
      return false;
    }
  }

  async close() {
    if (this.#closed) return true;
    if (typeof this.#session.close !== 'function') return false;
    try {
      await this.#session.close();
      this.#closed = true;
      return true;
    } catch {
      return false;
    }
  }

  get isClosed() {
    return this.#closed;
  }
}

function readActiveRunIds(raw) {
  if (!raw || typeof raw !== 'object') return [];
  const ids = Array.isArray(raw.active_run_ids)
    ? raw.active_run_ids
    : Array.isArray(raw.activeRunIds)
      ? raw.activeRunIds
      : [];
  return ids.filter(id => typeof id === 'string');
}
