'use strict';

const { EventEmitter } = require('node:events');

// In-process pub/sub for the SSE stream (GET /stream/inventory).
//
// This is sufficient because the API runs as ONE instance: every committed
// mutation happens in this process, so every connected SSE client is fed from
// this emitter. If multiple API instances were ever started, each instance
// would only see its own commits; cross-instance fan-out would need
// PostgreSQL LISTEN/NOTIFY (each instance LISTENs and re-publishes) or a
// transactional outbox read from the ledger table.
const emitter = new EventEmitter();
emitter.setMaxListeners(0); // one listener per connected SSE client

const HEARTBEAT_MS = 15_000;

/**
 * Publish events for a fresh, APPLIED operation whose COMMIT has already
 * resolved. Callers must never invoke this before COMMIT, on ROLLBACK, or for
 * replays / rejections / conflicts.
 * Event shape: { bin, product_id, batch_id, quantity, transaction_id, ts }
 */
function publishCommittedEvents(events) {
  if (!Array.isArray(events) || events.length === 0) return;
  for (const event of events) emitter.emit('inventory', event);
}

/** Express handler for GET /stream/inventory (Server-Sent Events). */
function streamInventory(req, res) {
  res.status(200);
  res.set({
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no', // disable proxy buffering if one is ever added
  });
  res.flushHeaders();
  res.write('retry: 2000\n\n'); // reconnect delay hint for browsers

  const send = (event) => {
    if (res.writableEnded || res.destroyed) return;
    res.write(`data: ${JSON.stringify(event)}\n\n`);
  };

  emitter.on('inventory', send);

  // Comment frames keep idle connections (and proxies) alive; they are not
  // delivered as events to EventSource clients.
  const heartbeat = setInterval(() => {
    if (res.writableEnded || res.destroyed) return;
    res.write(': heartbeat\n\n');
  }, HEARTBEAT_MS);
  heartbeat.unref();

  const cleanup = () => {
    clearInterval(heartbeat);
    emitter.off('inventory', send);
  };
  req.on('close', cleanup);
  res.on('close', cleanup);
}

module.exports = { publishCommittedEvents, streamInventory, HEARTBEAT_MS };
