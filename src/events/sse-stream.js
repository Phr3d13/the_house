/** Bounded SSE transport with durable replay of the globally ordered event tail. */
export function attachHouseEventStream({ req, res, eventBus, onClose = () => {}, filterEvent = null, heartbeatMs = 25_000, maxQueue = 128 } = {}) {
  if (!req || !res || !eventBus || typeof eventBus.subscribe !== 'function') {
    throw new TypeError('House event stream requires request, response, and event bus');
  }
  if (!Number.isInteger(maxQueue) || maxQueue < 1) throw new TypeError('House event stream maxQueue must be a positive integer');
  if (filterEvent !== null && typeof filterEvent !== 'function') throw new TypeError('House event stream filter must be a function');
  const rawCursor = req.headers?.['last-event-id'] || new URL(req.url || '/', 'http://localhost').searchParams.get('after');
  if (rawCursor !== null && rawCursor !== undefined && rawCursor !== '' && !/^(0|[1-9]\d*)$/.test(String(rawCursor))) {
    res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ success: false, error: 'Invalid House event cursor' }));
    return () => {};
  }
  let closed = false, writing = false, replaying = true, closeAfterReplayPage = false;
  const queue = [];
  let unsubscribe = () => {};
  let lastQueuedCursor = Number(rawCursor || 0);
  const cleanup = () => {
    if (closed) return;
    closed = true; clearInterval(heartbeat); unsubscribe();
    res.off('close', cleanup); res.off('error', cleanup); onClose();
  };
  const end = () => { if (!closed) { cleanup(); if (!res.writableEnded) res.end(); } };
  const write = async chunk => {
    if (closed || res.destroyed || res.writableEnded) return false;
    if (res.write(chunk)) return true;
    await new Promise(resolve => {
      const done = () => { res.off('drain', done); res.off('close', done); resolve(); };
      res.once('drain', done); res.once('close', done);
    });
    return !closed && !res.destroyed && !res.writableEnded;
  };
  const pump = async () => {
    if (writing || closed || replaying) return;
    writing = true;
    try {
      while (queue.length && !closed) {
        const event = queue.shift();
        if (event.cursor_only === true) {
          if (!await write(`id: ${event.stream_cursor}\n\n`)) break;
          continue;
        }
        let visible = true;
        if (filterEvent) {
          try { visible = filterEvent(event) !== false; } catch { visible = false; }
        }
        if (!visible) {
          if (Number.isSafeInteger(event.stream_cursor) &&
              !await write(`id: ${event.stream_cursor}\n\n`)) break;
          continue;
        }
        const id = Number.isSafeInteger(event.stream_cursor) ? `id: ${event.stream_cursor}\n` : '';
        if (!await write(`${id}event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)) break;
      }
    } finally {
      writing = false;
      if (closeAfterReplayPage && queue.length === 0 && !closed) end();
      else if (queue.length && !closed && !replaying && !res.destroyed) queueMicrotask(pump);
    }
  };
  const enqueue = event => {
    if (closed) return;
    if (Number.isSafeInteger(event.stream_cursor)) {
      if (event.stream_cursor <= lastQueuedCursor) return;
      lastQueuedCursor = event.stream_cursor;
    }
    let visible = true;
    if (filterEvent) {
      try { visible = filterEvent(event) !== false; } catch { visible = false; }
    }
    if (!visible && !Number.isSafeInteger(event.stream_cursor)) return;
    if (queue.length >= maxQueue) { end(); return; }
    queue.push(visible ? event : { cursor_only: true, stream_cursor: event.stream_cursor });
    void pump();
  };
  const heartbeat = setInterval(() => {
    if (!closed && !writing && queue.length === 0 && !res.writableNeedDrain) void write(': keep-alive\n\n');
  }, heartbeatMs);
  heartbeat.unref?.();
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.flushHeaders?.(); res.write(': house-event-stream\nretry: 1500\n\n');
  res.once('close', cleanup); res.once('error', cleanup);

  // Subscribe before the synchronous SQLite replay read to avoid a replay/live gap.
  unsubscribe = eventBus.subscribe(enqueue);
  let cursor = Number(rawCursor || 0);
  if (typeof eventBus.replayAfter === 'function') {
    if (rawCursor === null || rawCursor === undefined || rawCursor === '') {
      cursor = eventBus.storage?.getHouseRuntimeEventBounds?.().latest_cursor || 0;
      lastQueuedCursor = cursor;
    }
    const replay = eventBus.replayAfter(cursor, maxQueue);
    if (replay.reset_required) {
      const latest = replay.bounds?.latest_cursor || 0;
      queue.push({ schema_version: 1, event_id: `house-replay-reset:${latest}`, stream_cursor: latest,
        turn_id: null, resident_id: 'house', type: 'house.replay.reset', occurred_at: new Date().toISOString(),
        source: { kind: 'house', adapter_id: 'event-journal' }, data: { reason: 'cursor_expired', latest_cursor: latest } });
      lastQueuedCursor = latest;
    } else {
      for (const event of replay.events) enqueue(event);
      const replayedThrough = replay.events.at(-1)?.stream_cursor ?? cursor;
      closeAfterReplayPage = replay.bounds?.latest_cursor > replayedThrough;
    }
  }
  replaying = false; void pump();
  return end;
}
