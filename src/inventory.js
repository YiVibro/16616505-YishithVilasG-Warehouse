'use strict';

const crypto = require('node:crypto');
const { pool } = require('./db');
const { publishCommittedEvents } = require('./events');

const MAX_ID_LEN = 64;
const MAX_QUANTITY = 1_000_000_000;

class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ValidationError';
  }
}

// ---------------------------------------------------------------------------
// Validation (no DB access)
// ---------------------------------------------------------------------------

function requireObject(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new ValidationError('request body must be a JSON object');
  }
  return body;
}

function requireString(body, field) {
  const value = body[field];
  if (typeof value !== 'string' || value.trim() === '' || value.length > MAX_ID_LEN) {
    throw new ValidationError(
      `"${field}" is required and must be a non-empty string of at most ${MAX_ID_LEN} characters`
    );
  }
  return value;
}

function requireQuantity(body) {
  const value = body.quantity;
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0 || value > MAX_QUANTITY) {
    throw new ValidationError('"quantity" is required and must be a positive integer');
  }
  return value;
}

function optionalClientTs(body) {
  const value = body.client_ts;
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) {
    throw new ValidationError('"client_ts" must be an ISO-8601 timestamp string');
  }
  return value;
}

// order_id: optional, PICK only. Absent and null are the same; anything else
// must be a non-empty string.
function parseOrderId(body) {
  const value = body.order_id;
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.trim() === '' || value.length > MAX_ID_LEN) {
    throw new ValidationError(
      `"order_id" must be a non-empty string of at most ${MAX_ID_LEN} characters when provided`
    );
  }
  return value;
}

function forbidOrderId(body) {
  if (body.order_id !== undefined && body.order_id !== null) {
    throw new ValidationError('"order_id" is only allowed on PICK');
  }
}

function parseReceive(body) {
  const b = requireObject(body);
  forbidOrderId(b);
  return {
    type: 'RECEIVE',
    transaction_id: requireString(b, 'transaction_id'),
    operator_id: requireString(b, 'operator_id'),
    bin: requireString(b, 'bin'),
    product_id: requireString(b, 'product_id'),
    batch_id: requireString(b, 'batch_id'),
    quantity: requireQuantity(b),
    order_id: null,
    client_ts: optionalClientTs(b),
  };
}

function parsePick(body) {
  const b = requireObject(body);
  return {
    type: 'PICK',
    transaction_id: requireString(b, 'transaction_id'),
    operator_id: requireString(b, 'operator_id'),
    bin: requireString(b, 'bin'),
    product_id: requireString(b, 'product_id'),
    batch_id: requireString(b, 'batch_id'),
    quantity: requireQuantity(b),
    order_id: parseOrderId(b),
    client_ts: optionalClientTs(b),
  };
}

function parseMove(body) {
  const b = requireObject(body);
  forbidOrderId(b);
  return {
    type: 'MOVE',
    transaction_id: requireString(b, 'transaction_id'),
    operator_id: requireString(b, 'operator_id'),
    from_bin: requireString(b, 'from_bin'),
    to_bin: requireString(b, 'to_bin'),
    product_id: requireString(b, 'product_id'),
    batch_id: requireString(b, 'batch_id'),
    quantity: requireQuantity(b),
    order_id: null,
    client_ts: optionalClientTs(b),
  };
}

// ---------------------------------------------------------------------------
// Idempotency fingerprint
// ---------------------------------------------------------------------------

// SHA-256 over a fixed-order JSON array of the semantic fields. client_ts is
// deliberately excluded so a retry with a fresh timestamp is still a replay.
function payloadHash(type, operatorId, sourceBin, destBin, productId, batchId, quantity, orderId) {
  const canonical = JSON.stringify([
    type,
    operatorId,
    sourceBin ?? null,
    destBin ?? null,
    productId,
    batchId,
    quantity,
    orderId ?? null,
  ]);
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

// ---------------------------------------------------------------------------
// SQL. Each statement is the single atomic step of its transaction:
//   - INSERT INTO ledger ... ON CONFLICT (transaction_id) DO NOTHING claims
//     the transaction_id and writes the final result in the same row;
//   - BEFORE that insert is evaluated, the bin row(s) are locked and the stock
//     change is applied by conditional UPDATEs (no JS read-then-write).
// Because the ledger is append-only there is no "pending" row to finalise
// later, so claim + stock change + result are one statement. If the claim
// conflicts, the statement returns no ledger row; the caller ROLLBACKs
// (undoing the stock change) and reads the stored result.
// ---------------------------------------------------------------------------

const RECEIVE_SQL = `
WITH target AS MATERIALIZED (
  SELECT bin_id, product_id, batch_id, quantity
    FROM bins
   WHERE bin_id = $1::text
   FOR UPDATE
),
attempt AS (
  UPDATE bins b
     SET quantity   = b.quantity + $2::int,
         product_id = COALESCE(b.product_id, $3::text),
         batch_id   = COALESCE(b.batch_id, $4::text),
         updated_at = now()
    FROM target t
   WHERE b.bin_id = t.bin_id
     AND (b.quantity = 0 OR (b.product_id = $3::text AND b.batch_id = $4::text))
  RETURNING b.quantity
),
outcome AS MATERIALIZED (
  SELECT 'APPLIED'::text AS status,
         NULL::text     AS reason,
         a.quantity     AS bin_quantity
    FROM attempt a
  UNION ALL
  SELECT 'REJECTED'::text,
         CASE WHEN t.bin_id IS NULL THEN 'BIN_NOT_FOUND' ELSE 'BATCH_MISMATCH' END,
         t.quantity
    FROM (SELECT 1) AS one
    LEFT JOIN target t ON true
   WHERE NOT EXISTS (SELECT 1 FROM attempt)
),
ledger_insert AS (
  INSERT INTO ledger (
    transaction_id, type, status, reason, operator_id, order_id,
    source_bin, dest_bin, product_id, batch_id, quantity,
    payload_hash, response, client_ts
  )
  SELECT $5::text, 'RECEIVE', o.status, o.reason, $6::text, NULL,
         NULL, $1::text, $3::text, $4::text, $2::int,
         $7::text,
         jsonb_build_object(
           'transaction_id', $5::text,
           'status',         o.status,
           'type',           'RECEIVE',
           'bin',            $1::text,
           'product_id',     $3::text,
           'batch_id',       $4::text,
           'quantity',       $2::int,
           'bin_quantity',   o.bin_quantity,
           'reason',         o.reason,
           'operator_id',    $6::text
         ),
         $8::timestamptz
    FROM outcome o
  ON CONFLICT (transaction_id) DO NOTHING
  RETURNING status, response, server_ts
)
SELECT status, response, server_ts FROM ledger_insert
`;

const PICK_SQL = `
WITH target AS MATERIALIZED (
  SELECT bin_id, product_id, batch_id, quantity
    FROM bins
   WHERE bin_id = $1::text
   FOR UPDATE
),
attempt AS (
  UPDATE bins b
     SET quantity   = b.quantity - $2::int,
         product_id = CASE WHEN b.quantity = $2::int THEN NULL ELSE b.product_id END,
         batch_id   = CASE WHEN b.quantity = $2::int THEN NULL ELSE b.batch_id END,
         updated_at = now()
    FROM target t
   WHERE b.bin_id = t.bin_id
     AND b.product_id = $3::text
     AND b.batch_id = $4::text
     AND b.quantity >= $2::int
  RETURNING b.quantity
),
outcome AS MATERIALIZED (
  SELECT 'APPLIED'::text AS status,
         NULL::text     AS reason,
         a.quantity     AS bin_quantity
    FROM attempt a
  UNION ALL
  SELECT 'REJECTED'::text,
         CASE
           WHEN t.bin_id IS NULL THEN 'BIN_NOT_FOUND'
           WHEN t.quantity = 0 THEN 'INSUFFICIENT_STOCK'
           WHEN t.product_id IS DISTINCT FROM $3::text
             OR t.batch_id IS DISTINCT FROM $4::text THEN 'BATCH_MISMATCH'
           ELSE 'INSUFFICIENT_STOCK'
         END,
         t.quantity
    FROM (SELECT 1) AS one
    LEFT JOIN target t ON true
   WHERE NOT EXISTS (SELECT 1 FROM attempt)
),
ledger_insert AS (
  INSERT INTO ledger (
    transaction_id, type, status, reason, operator_id, order_id,
    source_bin, dest_bin, product_id, batch_id, quantity,
    payload_hash, response, client_ts
  )
  SELECT $5::text, 'PICK', o.status, o.reason, $6::text, $7::text,
         $1::text, NULL, $3::text, $4::text, $2::int,
         $8::text,
         jsonb_build_object(
           'transaction_id', $5::text,
           'status',         o.status,
           'type',           'PICK',
           'bin',            $1::text,
           'product_id',     $3::text,
           'batch_id',       $4::text,
           'quantity',       $2::int,
           'bin_quantity',   o.bin_quantity,
           'reason',         o.reason,
           'operator_id',    $6::text,
           'order_id',       $7::text
         ),
         $9::timestamptz
    FROM outcome o
  ON CONFLICT (transaction_id) DO NOTHING
  RETURNING status, response, server_ts
)
SELECT status, response, server_ts FROM ledger_insert
`;

const MOVE_SQL = `
WITH target AS MATERIALIZED (
  SELECT bin_id, product_id, batch_id, quantity
    FROM bins
   WHERE bin_id IN ($1::text, $2::text)
   ORDER BY bin_id
   FOR UPDATE
),
src AS MATERIALIZED (
  SELECT * FROM target WHERE bin_id = $1::text
),
dst AS MATERIALIZED (
  SELECT * FROM target WHERE bin_id = $2::text
),
decision AS MATERIALIZED (
  SELECT CASE
           WHEN $1::text = $2::text THEN 'SAME_BIN'
           WHEN s.bin_id IS NULL OR d.bin_id IS NULL THEN 'BIN_NOT_FOUND'
           WHEN s.quantity = 0 THEN 'INSUFFICIENT_STOCK'
           WHEN s.product_id IS DISTINCT FROM $3::text
             OR s.batch_id IS DISTINCT FROM $4::text THEN 'BATCH_MISMATCH'
           WHEN s.quantity < $5::int THEN 'INSUFFICIENT_STOCK'
           WHEN d.quantity > 0
             AND (d.product_id IS DISTINCT FROM $3::text
               OR d.batch_id IS DISTINCT FROM $4::text) THEN 'BATCH_MISMATCH'
           ELSE NULL
         END AS reason,
         s.quantity AS from_qty,
         d.quantity AS to_qty
    FROM (SELECT 1) AS one
    LEFT JOIN src s ON true
    LEFT JOIN dst d ON true
),
debit AS (
  UPDATE bins b
     SET quantity   = b.quantity - $5::int,
         product_id = CASE WHEN b.quantity = $5::int THEN NULL ELSE b.product_id END,
         batch_id   = CASE WHEN b.quantity = $5::int THEN NULL ELSE b.batch_id END,
         updated_at = now()
    FROM src s, decision dec
   WHERE b.bin_id = $1::text
     AND dec.reason IS NULL
     AND b.product_id = $3::text
     AND b.batch_id = $4::text
     AND b.quantity >= $5::int
  RETURNING b.quantity
),
credit AS (
  UPDATE bins b
     SET quantity   = b.quantity + $5::int,
         product_id = COALESCE(b.product_id, $3::text),
         batch_id   = COALESCE(b.batch_id, $4::text),
         updated_at = now()
    FROM dst d, debit db, decision dec
   WHERE b.bin_id = $2::text
     AND dec.reason IS NULL
     AND (b.quantity = 0 OR (b.product_id = $3::text AND b.batch_id = $4::text))
  RETURNING b.quantity
),
outcome AS MATERIALIZED (
  SELECT 'APPLIED'::text AS status,
         NULL::text     AS reason,
         db.quantity    AS from_bin_quantity,
         cr.quantity    AS to_bin_quantity
    FROM debit db, credit cr
  UNION ALL
  SELECT 'REJECTED'::text,
         dec.reason,
         dec.from_qty,
         dec.to_qty
    FROM decision dec
   WHERE dec.reason IS NOT NULL
),
ledger_insert AS (
  INSERT INTO ledger (
    transaction_id, type, status, reason, operator_id, order_id,
    source_bin, dest_bin, product_id, batch_id, quantity,
    payload_hash, response, client_ts
  )
  SELECT $6::text, 'MOVE', o.status, o.reason, $7::text, NULL,
         $1::text, $2::text, $3::text, $4::text, $5::int,
         $8::text,
         jsonb_build_object(
           'transaction_id',    $6::text,
           'status',            o.status,
           'type',              'MOVE',
           'from_bin',          $1::text,
           'to_bin',            $2::text,
           'product_id',        $3::text,
           'batch_id',          $4::text,
           'quantity',          $5::int,
           'from_bin_quantity', o.from_bin_quantity,
           'to_bin_quantity',   o.to_bin_quantity,
           'reason',            o.reason,
           'operator_id',       $7::text
         ),
         $9::timestamptz
    FROM outcome o
  ON CONFLICT (transaction_id) DO NOTHING
  RETURNING status, response, server_ts
)
SELECT status, response, server_ts FROM ledger_insert
`;

// ---------------------------------------------------------------------------
// Transaction runner: one client, BEGIN / COMMIT / ROLLBACK on that client.
// ---------------------------------------------------------------------------

// APPLIED -> 201 Created. A stored business rejection -> 422 Unprocessable
// Content (distinct from 409 IDEMPOTENCY_CONFLICT for a reused transaction_id
// with a different payload).
function httpStatusFor(ledgerStatus) {
  return ledgerStatus === 'APPLIED' ? 201 : 422;
}

// SSE events describe the bin state AFTER the committed change:
//   RECEIVE / PICK -> one event for the bin
//   MOVE           -> two events, source bin first then destination bin
// quantity is the resulting quantity in that bin; product_id / batch_id are
// null when the bin is now empty. ts is the ledger row's server_ts.
function buildAppliedEvents(type, response, serverTs) {
  const ts = (serverTs instanceof Date ? serverTs : new Date(serverTs)).toISOString();
  const transaction_id = response.transaction_id;

  if (type === 'MOVE') {
    const fromQty = response.from_bin_quantity;
    const toQty = response.to_bin_quantity;
    return [
      {
        bin: response.from_bin,
        product_id: fromQty === 0 ? null : response.product_id,
        batch_id: fromQty === 0 ? null : response.batch_id,
        quantity: fromQty,
        transaction_id,
        ts,
      },
      {
        bin: response.to_bin,
        product_id: response.product_id,
        batch_id: response.batch_id,
        quantity: toQty,
        transaction_id,
        ts,
      },
    ];
  }

  const quantity = response.bin_quantity;
  return [
    {
      bin: response.bin,
      product_id: quantity === 0 ? null : response.product_id,
      batch_id: quantity === 0 ? null : response.batch_id,
      quantity,
      transaction_id,
      ts,
    },
  ];
}

async function runOperation(type, sql, values, transactionId, hash) {
  const client = await pool.connect();
  let result;

  try {
    await client.query('BEGIN');

    // Step 1 inside the transaction: claim transaction_id in the ledger
    // (INSERT ... ON CONFLICT (transaction_id) DO NOTHING) together with the
    // conditional stock change.
    const { rows } = await client.query(sql, values);

    if (rows.length > 0) {
      // COMMIT must resolve before any SSE event is built or published.
      await client.query('COMMIT');
      const row = rows[0];
      result = {
        httpStatus: httpStatusFor(row.status),
        body: row.response,
        replayed: false,
        // Only a fresh APPLIED commit mutates stock. REJECTED rows change
        // nothing, so they emit no event.
        events: row.status === 'APPLIED' ? buildAppliedEvents(type, row.response, row.server_ts) : [],
      };
    } else {
      // The transaction_id already existed. Undo anything this transaction
      // touched, then return what the original transaction stored.
      await client.query('ROLLBACK');

      const existing = await client.query(
        'SELECT status, payload_hash, response FROM ledger WHERE transaction_id = $1',
        [transactionId]
      );

      if (existing.rowCount === 0) {
        // Defensive: no conflict and no stored row means the statement did not
        // reach the insert (should not happen).
        throw new Error(`Operation ${transactionId} produced neither a new nor an existing ledger row`);
      }

      const stored = existing.rows[0];
      if (stored.payload_hash !== hash) {
        result = {
          httpStatus: 409,
          body: {
            error: 'IDEMPOTENCY_CONFLICT',
            message: 'transaction_id was already used with a different payload',
            transaction_id: transactionId,
          },
          replayed: false,
        };
      } else {
        result = {
          httpStatus: httpStatusFor(stored.status),
          body: stored.response,
          replayed: true,
        };
      }
    }
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  return result;
}

function sendResult(res, result) {
  if (result.replayed) res.set('Idempotent-Replay', 'true');
  return res.status(result.httpStatus).json(result.body);
}

// Wraps a handler with validation / timeout / unexpected error mapping.
function handler(fn) {
  return async (req, res) => {
    try {
      await fn(req, res);
    } catch (err) {
      if (err instanceof ValidationError) {
        return res.status(400).json({ error: 'VALIDATION_ERROR', message: err.message });
      }
      if (err && err.code === '55P03') {
        return res.status(503).json({
          error: 'LOCK_TIMEOUT',
          message: 'The bin is busy; retry with the same transaction_id',
        });
      }
      if (err && err.code === '57014') {
        return res.status(503).json({
          error: 'STATEMENT_TIMEOUT',
          message: 'The request took too long; retry with the same transaction_id',
        });
      }
      console.error(`[inventory] ${req.method} ${req.originalUrl} failed:`, err);
      return res.status(500).json({ error: 'INTERNAL_ERROR' });
    }
  };
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

const receive = handler(async (req, res) => {
  const p = parseReceive(req.body);
  const hash = payloadHash('RECEIVE', p.operator_id, null, p.bin, p.product_id, p.batch_id, p.quantity, null);
  const result = await runOperation(
    'RECEIVE',
    RECEIVE_SQL,
    [p.bin, p.quantity, p.product_id, p.batch_id, p.transaction_id, p.operator_id, hash, p.client_ts],
    p.transaction_id,
    hash
  );
  // runOperation only returns events after a fresh APPLIED COMMIT; replays,
  // rejections, conflicts and rollbacks carry none.
  publishCommittedEvents(result.events);
  return sendResult(res, result);
});

const pick = handler(async (req, res) => {
  const p = parsePick(req.body);
  const hash = payloadHash('PICK', p.operator_id, p.bin, null, p.product_id, p.batch_id, p.quantity, p.order_id);
  const result = await runOperation(
    'PICK',
    PICK_SQL,
    [p.bin, p.quantity, p.product_id, p.batch_id, p.transaction_id, p.operator_id, p.order_id, hash, p.client_ts],
    p.transaction_id,
    hash
  );
  publishCommittedEvents(result.events);
  return sendResult(res, result);
});

const move = handler(async (req, res) => {
  const p = parseMove(req.body);
  const hash = payloadHash('MOVE', p.operator_id, p.from_bin, p.to_bin, p.product_id, p.batch_id, p.quantity, null);
  const result = await runOperation(
    'MOVE',
    MOVE_SQL,
    [p.from_bin, p.to_bin, p.product_id, p.batch_id, p.quantity, p.transaction_id, p.operator_id, hash, p.client_ts],
    p.transaction_id,
    hash
  );
  publishCommittedEvents(result.events);
  return sendResult(res, result);
});

// ---------------------------------------------------------------------------
// Reads: plain SELECTs on the pool (MVCC, no locks, no transaction)
// ---------------------------------------------------------------------------

const getBin = handler(async (req, res) => {
  const bin = req.params.bin;
  if (typeof bin !== 'string' || bin.length === 0 || bin.length > MAX_ID_LEN) {
    return res.status(400).json({ error: 'VALIDATION_ERROR', message: '"bin" must be a non-empty string of at most 64 characters' });
  }

  const { rows } = await pool.query(
    `SELECT bin_id AS bin, product_id, batch_id, quantity, plant, warehouse, zone, updated_at
       FROM bins
      WHERE bin_id = $1`,
    [bin]
  );

  if (rows.length === 0) {
    return res.status(404).json({ error: 'BIN_NOT_FOUND', bin });
  }
  return res.json(rows[0]);
});

const getTransactions = handler(async (req, res) => {
  const bin = req.params.bin;
  if (typeof bin !== 'string' || bin.length === 0 || bin.length > MAX_ID_LEN) {
    return res.status(400).json({ error: 'VALIDATION_ERROR', message: '"bin" must be a non-empty string of at most 64 characters' });
  }

  const status = req.query.status === undefined ? null : req.query.status;
  if (status !== null && status !== 'APPLIED' && status !== 'REJECTED') {
    return res.status(400).json({ error: 'VALIDATION_ERROR', message: '"status" must be APPLIED or REJECTED' });
  }

  let limit = 100;
  if (req.query.limit !== undefined) {
    const raw = String(req.query.limit);
    if (!/^[1-9][0-9]*$/.test(raw) || Number(raw) > 500) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', message: '"limit" must be an integer between 1 and 500' });
    }
    limit = Number(raw);
  }

  const { rows } = await pool.query(
    `SELECT ledger_id, transaction_id, type, status, reason, operator_id, order_id,
            source_bin, dest_bin, product_id, batch_id, quantity,
            client_ts, server_ts, response
       FROM ledger
      WHERE (source_bin = $1 OR dest_bin = $1)
        AND ($2::text IS NULL OR status = $2::text)
      ORDER BY ledger_id DESC
      LIMIT $3::int`,
    [bin, status, limit]
  );

  return res.json({ bin, transactions: rows });
});

module.exports = { receive, pick, move, getBin, getTransactions };
