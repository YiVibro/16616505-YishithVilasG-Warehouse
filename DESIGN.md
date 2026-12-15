# Warehouse Inventory Backend — Design

**Stack:** Node.js + Express + PostgreSQL, run with Docker Compose. One API process, one Postgres primary, default `READ COMMITTED` isolation. PostgreSQL is the single source of truth: all correctness rules live in SQL constraints and row locks, not in application code.

**API surface** (all six endpoints are required by the brief)

| Method and path | Purpose |
|---|---|
| `POST /inventory/receive` | Receive `quantity` of `product_id` + `batch_id` into a bin |
| `POST /inventory/pick` | Pick `quantity` of `product_id` + `batch_id` from a bin; optional `order_id` |
| `POST /inventory/move` | Move `quantity` from `from_bin` to `to_bin` |
| `GET /inventory/:bin` | Current stock in a bin — plain `SELECT` |
| `GET /transactions/:bin` | Ledger history for a bin (as source or destination, including `REJECTED` rows, filterable by `status`) — plain `SELECT` |
| `GET /stream/inventory` | SSE stream of committed inventory events |

**Request body (write endpoints):** `transaction_id`, `operator_id`, `product_id`, `batch_id`, `quantity`, `bin` (RECEIVE, PICK) or `from_bin` / `to_bin` (MOVE — stored as `source_bin` / `dest_bin` in the ledger), optional `order_id` (PICK only), optional `client_ts`. Validation rules are in `ASSUMPTIONS.md`.

**Write path (every `POST /inventory/receive`, `/pick`, `/move`)**

Each write runs on one pooled client, with `BEGIN` / `COMMIT` / `ROLLBACK` issued on that same client.

1. Validate payload shape — no DB access. Malformed → `400`, nothing recorded.
2. `BEGIN`.
3. One atomic SQL statement: lock the bin row(s) (`SELECT … FOR UPDATE`, alphabetically by `bin_id` for MOVE), apply the conditional `UPDATE`(s) (§1, §4, §5), and `INSERT` the final ledger row — `APPLIED` with the post-state, or `REJECTED` with a reason — carrying `transaction_id`, `operator_id`, `order_id`, canonical `payload_hash` and the `response` body. The `INSERT` uses `ON CONFLICT (transaction_id) DO NOTHING RETURNING …`. The ledger is append-only, so there is no pending row to finalise later: claim, stock change and result are written together.
4. A ledger row came back → `COMMIT`, then return the stored response (`201` for `APPLIED`; `422` with `reason` for `REJECTED` — distinct from the `409` payload conflict below). Rejections are committed rows just like successes.
5. No row came back → the `transaction_id` was already used: `ROLLBACK` (this undoes the stock change from step 3), load the existing ledger row, and replay its stored response verbatim (`Idempotent-Replay: true`, same status and body) if the `payload_hash` matches, or return `409 IDEMPOTENCY_CONFLICT` if it differs (§2).
6. *After* commit: if the operation was freshly `APPLIED`, publish the SSE event(s) on `/stream/inventory`; rollbacks, replays and rejections emit nothing.

---

## 1. Race conditions: two picks (8 and 5) on A-12 with 10 units

Both requests run the same statement:

```sql
UPDATE bins
   SET quantity   = quantity - $qty,
       product_id = CASE WHEN quantity = $qty THEN NULL ELSE product_id END,
       batch_id   = CASE WHEN quantity = $qty THEN NULL ELSE batch_id END
 WHERE bin_id = $bin
   AND product_id = $product AND batch_id = $batch
   AND quantity >= $qty
RETURNING quantity;
```

Postgres takes a row lock on A-12 for the first `UPDATE`; the second waits. When the first commits, the second re-evaluates its `WHERE` against the newly committed row version: `10 - 8 = 2 < 5`, so it matches **0 rows**. Result: one `APPLIED`, one clean rejection — whichever arrives first wins, and a pick of 10 succeeds when alone.

The application never reads quantity to decide whether to write; the `WHERE` clause *is* the decision. On 0 rows, a follow-up `SELECT` only picks the rejection reason (`BIN_NOT_FOUND` / `BATCH_MISMATCH` / `INSUFFICIENT_STOCK`) — it authorizes nothing. `CHECK (quantity >= 0)` is a second line of defense.

## 2. Idempotency

- `ledger.transaction_id` is `UNIQUE`. The ledger row is written in the **same transaction** as the stock change, so stock and outcome commit or roll back together.
- **Concurrent duplicates:** both requests execute the same statement. The first takes the row lock, inserts the ledger row and commits. The second waits (on the bin row lock or the unique index), then its `INSERT … ON CONFLICT DO NOTHING` returns no row. It rolls back (its stock change is undone) and returns the stored original response. Net effect: applied once.
- **Retry after a lost response:** the `INSERT` conflicts, the transaction rolls back, and the stored response is returned with the same status and body (header `Idempotent-Replay: true`).
- **Same `transaction_id`, different payload:** `payload_hash` differs → `409 Conflict`, no state change. The hash is SHA-256 over canonical JSON of the semantic fields (`type`, `operator_id`, `source_bin`, `dest_bin`, `product_id`, `batch_id`, `quantity`, `order_id`; absent `order_id` normalized to null). `client_ts` is excluded so a retry with a fresh timestamp is still a replay.
- **Rejections are ledger rows too**, so retrying a rejected id returns the same rejection. Because the replay path rolls back its own stock change, a rejected id can never "become" applied later, even if stock has since arrived.

## 3. Offline conflict: "Pick 20" arrives after the bin was emptied

The bin has `quantity = 0`, so the conditional `UPDATE` matches 0 rows (`0 < 20`). The same statement classifies `INSUFFICIENT_STOCK` (an empty bin is always insufficient stock, not a batch mismatch) and inserts a ledger row `status = REJECTED, reason = INSUFFICIENT_STOCK` (with `operator_id`, `order_id`, payload hash and response), which is committed and returned as `422`. Stock is untouched, so it can never go negative.

Rejections are stored, so retries replay the same rejection instead of re-evaluating. A supervisor reconciles via `GET /transactions/:bin` filtered to rejected rows and tells the operator to re-scan; a fresh attempt after restock uses a **new** `transaction_id`. Minor edge: the reason is classified after the failed write, so a receipt committing in that instant could mislabel the reason — it never affects stock.

## 4. Batch isolation

Invariant: a non-empty bin holds exactly one `(product_id, batch_id)`; at `quantity = 0` the bin is free for any batch. Representation: occupied → `product_id`, `batch_id` NOT NULL; empty → both NULL (history stays in the ledger).

- **RECEIVE** atomically adopts or checks the batch:

```sql
UPDATE bins
   SET quantity   = quantity + $qty,
       product_id = COALESCE(product_id, $product),
       batch_id   = COALESCE(batch_id, $batch)
 WHERE bin_id = $bin
   AND (quantity = 0 OR (product_id = $product AND batch_id = $batch))
RETURNING quantity;
```

  An empty bin has NULL product/batch, so `COALESCE` adopts the incoming batch. A bin occupied by another product/batch matches 0 rows → `REJECTED / BATCH_MISMATCH` (no auto-spill to another bin).
- **PICK** (and the debit side of MOVE) clears `product_id`/`batch_id` when quantity reaches 0, freeing the bin.
- **MOVE** destination follows the RECEIVE rule: empty → adopts the moved batch; occupied with the same batch → credited; occupied otherwise → rejected.
- The rule lives in the `WHERE` clause, under the row lock, with `CHECK` constraints as backstop.

## 5. MOVE

Debit and credit happen in one transaction. Deadlock hazard: A→B and B→A running concurrently. Every MOVE first locks both bins in ascending `bin_id` order, so all transactions acquire overlapping locks in the same global order:

```sql
SELECT bin_id FROM bins WHERE bin_id IN ($from, $to) ORDER BY bin_id FOR UPDATE;
```

Then: conditional debit on source (`quantity >= $qty`, batch match, clear at 0) and conditional credit on destination (empty or same product+batch). If either guard matches 0 rows → ledger `REJECTED` with the reason, no bin changed. Both succeed → ledger `MOVE / APPLIED` carrying the same `operator_id`. `COMMIT` makes both changes visible together. `source_bin = dest_bin` is rejected as `SAME_BIN` before locking.

## 6. Append-only ledger

No code path issues `UPDATE` or `DELETE` on `ledger`. **Built now:** a `BEFORE UPDATE OR DELETE` trigger on `ledger` raises an exception. **Planned, not built:** a dedicated API DB role granted only `INSERT, SELECT` on `ledger` (with `UPDATE, DELETE, TRUNCATE` revoked). Until then the API connects as the table owner, so the trigger is the active enforcement. Corrections are new compensating operations with new `transaction_id`s; rejections are never deleted. `bins` is current state; `ledger` is immutable history.

## 7. Dashboard reads and SSE

- **GET reads:** `GET /inventory/:bin` and `GET /transactions/:bin` are plain `SELECT`s, no locks, no `FOR UPDATE`. MVCC gives each query a consistent snapshot of committed data; readers never block writers and writers never block readers.
- **SSE:** `GET /stream/inventory` is a `text/event-stream` response per connected client. Handlers publish `{ bin, product_id, batch_id, quantity, transaction_id, ts }` to an in-process `EventEmitter` only **after** `COMMIT` has resolved for a fresh `APPLIED` operation. `quantity` (and `product_id` / `batch_id`) are the bin's state after the commit; `ts` is the ledger row's `server_ts`. RECEIVE and PICK emit one event for the bin; MOVE emits two events, source bin first then destination bin, sharing `transaction_id` and `ts`. ROLLBACK, replays, `409` payload conflicts and `REJECTED` rows (no stock change) emit nothing. A `: heartbeat` comment frame is sent to every client every 15 seconds.
- **SSE is a live hint only.** There is no server-side history or cursor replay on the stream: events during a disconnect or between a commit and an emit are simply missed. On connect and on every reconnect, the dashboard re-reads `GET /inventory/:bin` for the true state (and `GET /transactions/:bin` if it needs the exact history). The ledger table, not the stream, is the source of truth.
- **Single instance:** in-process publish/subscribe is sufficient because there is one API process. If more than one instance were run, each would only see its own commits; fan-out across instances would need PostgreSQL `LISTEN/NOTIFY` (each instance `LISTEN`s for new ledger rows and re-publishes to its SSE clients) or a transactional outbox polled from the ledger.

## 8. Data model

```sql
CREATE TABLE bins (
  bin_id     TEXT PRIMARY KEY,
  product_id TEXT,                                   -- NULL when empty
  batch_id   TEXT,                                   -- NULL when empty
  quantity   INTEGER NOT NULL DEFAULT 0 CHECK (quantity >= 0),
  plant      TEXT,                                   -- plain columns, not enforced
  warehouse  TEXT,
  zone       TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((quantity = 0) = (product_id IS NULL)),     -- empty <=> no product
  CHECK ((product_id IS NULL) = (batch_id IS NULL))  -- batch accompanies product
);

CREATE TABLE ledger (
  ledger_id      BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  transaction_id TEXT NOT NULL,
  type           TEXT NOT NULL CHECK (type IN ('RECEIVE','MOVE','PICK')),
  status         TEXT NOT NULL CHECK (status IN ('APPLIED','REJECTED')),
  reason         TEXT,          -- INSUFFICIENT_STOCK | BATCH_MISMATCH | BIN_NOT_FOUND | SAME_BIN
  operator_id    TEXT NOT NULL,
  order_id       TEXT,          -- PICK only
  source_bin     TEXT,
  dest_bin       TEXT,
  product_id     TEXT,
  batch_id       TEXT,
  quantity       INTEGER NOT NULL CHECK (quantity > 0),
  payload_hash   TEXT NOT NULL, -- SHA-256 of canonical semantic payload
  response       JSONB NOT NULL,-- original response body, replayed on retry
  client_ts      TIMESTAMPTZ,   -- audit only
  server_ts      TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(), -- official time
  CONSTRAINT ledger_transaction_id_key UNIQUE (transaction_id),  -- idempotency
  CHECK (status = 'APPLIED' OR reason IS NOT NULL),
  CHECK (order_id IS NULL OR type = 'PICK')
);

CREATE INDEX ledger_recent_idx   ON ledger (server_ts DESC, ledger_id DESC);           -- dashboard feed
CREATE INDEX ledger_source_idx   ON ledger (source_bin, ledger_id DESC) WHERE source_bin IS NOT NULL;
CREATE INDEX ledger_dest_idx     ON ledger (dest_bin, ledger_id DESC) WHERE dest_bin   IS NOT NULL;
CREATE INDEX ledger_rejected_idx ON ledger (ledger_id) WHERE status = 'REJECTED';      -- supervisor queue
```

The migration seeds two empty bins, **A-12** and **B-05** (`quantity = 0`, `product_id` / `batch_id` NULL); `plant`, `warehouse`, `zone` are free-text columns that are stored but never validated or used in any rule. `server_ts` uses `clock_timestamp()` — the actual insert time, not transaction start — and is the official order. `ledger_id` is the internal sequence and SSE event id.

## Why this holds at 100–200 txn/s

Transactions are three short statements with no network or SSE work inside them. A single Postgres handles this rate comfortably; row locks only contend when requests touch the *same* bin, which is exactly the serialization the domain requires. Different bins proceed in parallel. Connection pool ≈ 20–30 per instance with `lock_timeout`/`statement_timeout` set to fail fast. The client receives its answer immediately after `COMMIT`; fan-out to dashboards is decoupled via SSE.
