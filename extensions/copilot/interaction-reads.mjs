export function createInteractionReads(snapshot, { timeoutMs = 3000 } = {}) {
  let batch = null;
  let closed = false;
  function failure(frame, reply, status, error) {
    reply({ type: "interaction-read-result", requestId: frame.requestId, sessionId: frame.sessionId,
      generation: frame.generation, status: "error", httpStatus: status, error });
  }
  function read(frame, reply) {
    if (closed) { failure(frame, reply, 409, "Extension is stopping"); return; }
    if (batch?.timedOut) { failure(frame, reply, 504, "The SDK pending-request read has not finished"); return; }
    if (batch?.waiters.has(frame.requestId)) return;
    if (batch?.waiters.size >= 16) { failure(frame, reply, 429, "Too many pending-request readers"); return; }
    if (batch) { batch.waiters.set(frame.requestId, { frame, reply }); return; }
    const current = { waiters: new Map([[frame.requestId, { frame, reply }]]), timedOut: false, timer: null };
    batch = current;
    current.timer = setTimeout(() => {
      current.timedOut = true;
      for (const waiter of current.waiters.values()) failure(waiter.frame, waiter.reply, 504, "Timed out reading pending requests");
      current.waiters.clear();
    }, timeoutMs);
    void Promise.resolve().then(snapshot).then(value => {
      if (closed || current.timedOut) return;
      for (const { frame: target, reply: send } of current.waiters.values()) {
        send({ type: "interaction-read-result", requestId: target.requestId, sessionId: target.sessionId,
          generation: target.generation, status: "ok", snapshot: value });
      }
    }, () => {
      if (closed || current.timedOut) return;
      for (const waiter of current.waiters.values()) failure(waiter.frame, waiter.reply, 502, "The SDK could not read pending requests");
    }).finally(() => {
      clearTimeout(current.timer);
      current.waiters.clear();
      if (batch === current) batch = null;
    });
  }
  function close() {
    closed = true;
    if (batch) {
      clearTimeout(batch.timer);
      batch.waiters.clear();
    }
  }
  return { read, close };
}
