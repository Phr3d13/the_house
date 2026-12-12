/**
 * Bounded Server-Sent Events transport for normalized House runtime events.
 *
 * The event bus never waits for a slow network client: publication only
 * enqueues. Each connection has a bounded queue and is closed on overflow,
 * requiring the client to reconnect and refresh durable conversation checkpoints.
 */
export function attachHouseEventStream({
  req,
  res,
  eventBus,
  onClose = () => {},
  heartbeatMs = 25_000,
  maxQueue = 128,
} = {}) {
  if (!req || !res || !eventBus || typeof eventBus.subscribe !== 'function') {
    throw new TypeError('House event stream requires request, response, and event bus');
  }
  if (!Number.isInteger(maxQueue) || maxQueue < 1) {
    throw new TypeError('House event stream maxQueue must be a positive integer');
  }

  let closed = false;
  let writing = false;
  const queue = [];
  let unsubscribe = () => {};

  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    unsubscribe();
    res.off('close', cleanup);
    res.off('error', cleanup);
    onClose();
  };

  const end = () => {
    if (closed) return;
    cleanup();
    if (!res.writableEnded) res.end();
  };

  const write = async chunk => {
    if (closed || res.destroyed || res.writableEnded) return false;
    if (res.write(chunk)) return true;
    await new Promise(resolve => {
      const done = () => {
        res.off('drain', done);
        res.off('close', done);
        resolve();
      };
      res.once('drain', done);
      res.once('close', done);
    });
    return !closed && !res.destroyed && !res.writableEnded;
  };

  const pump = async () => {
    if (writing || closed) return;
    writing = true;
    try {
      while (queue.length && !closed) {
        const event = queue.shift();
        const frame = `id: ${event.event_id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
        if (!await write(frame)) break;
      }
    } finally {
      writing = false;
      if (queue.length && !closed && !res.destroyed) queueMicrotask(pump);
    }
  };

  const heartbeat = setInterval(() => {
    if (!closed && !writing && queue.length === 0 && !res.writableNeedDrain) {
      void write(': keep-alive\n\n');
    }
  }, heartbeatMs);
  heartbeat.unref?.();

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders?.();
  // Ask EventSource to retry promptly; the browser restores missed assistant
  // text from durable turn checkpoints after the connection is re-established.
  res.write(': house-event-stream\nretry: 1500\n\n');

  res.once('close', cleanup);
  res.once('error', cleanup);

  unsubscribe = eventBus.subscribe(event => {
    if (closed) return;
    if (queue.length >= maxQueue) {
      // Do not silently drop events and do not let one slow client stall a
      // resident turn. Disconnect; the client must refresh canonical state.
      end();
      return;
    }
    queue.push(event);
    void pump();
  });

  return end;
}
