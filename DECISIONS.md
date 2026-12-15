# Decisions, Corrections & Retrospective

This file records the main engineering decisions behind the warehouse inventory backend, and an honest account of where the AI got things wrong and the user caught it.

---

## 1. Summary of decisions

### Architecture and stack
- **Node.js + Express + PostgreSQL, no ORM** — raw parameterised SQL via `pg` (`Pool`), because all correctness rules live in SQL constraints and row locks. No UI, no authentication (out of scope for the brief).
- **Single API instance, single Postgres primary**, `READ COMMITTED` isolation. Docker Compose runs `postgres:16-alpine` with the named volume `acematrix_pgdata` and the API container (Node 22 Alpine).
- **Migrations run automatically on startup** before the API listens: `src/migrate.js` applies pending `migrations/*.sql` in filename order, each in its own transaction, records them in `schema_migrations`, and serialises runners with a Postgres advisory lock. `001_init.sql` creates the schema and seeds the empty bins `A-12` and `B-05`.
- **Connection pool** (`src/db.js`): `PG_POOL_MAX` default 20; every connection gets `options: '-c lock_timeout=2000 -c statement_timeout=5000'`. Lock/statement timeouts return `503` so clients fail fast and retry with the same `transaction_id`.

### Data model (PostgreSQL is the source of truth)
- **`bins`** is current state: one row per bin holding at most one `(product_id, batch_id)`. Empty = `quantity 0`, `product_id` and `batch_id` NULL. Constraints: `quantity >= 0`, `(quantity = 0) = (product_id IS NULL)`, `(product_id IS NULL) = (batch_id IS NULL)`. `plant`, `warehouse`, `zone` are plain nullable text columns, not validated or used in any rule.
- **`ledger`** is immutable history: one row per `transaction_id`, storing type, status, reason, `operator_id`, `order_id`, bins (`source_bin` / `dest_bin`), product, batch, quantity, `payload_hash`, the stored `response` JSONB, `client_ts` (audit only) and `server_ts` (`clock_timestamp()`, the official time). `UNIQUE(transaction_id)` for idempotency; `CHECK (quantity > 0)`, `CHECK (status = 'APPLIED' OR reason IS NOT NULL)`, `CHECK (order_id IS NULL OR type = 'PICK')`.
- **Indexes:** recent feed `(server_ts DESC, ledger_id DESC)`, per-bin history on `source_bin` and `dest_bin` `(bin, ledger_id DESC)`, and a partial index on rejected rows for the supervisor queue.
- **Append-only:** a `BEFORE UPDATE OR DELETE` trigger on `ledger` raises an exception. Corrections are new compensating operations with new `transaction_id`s. A dedicated restricted DB role (INSERT/SELECT only on `ledger`) is **planned, not built**; the API currently connects as the table owner.

### Write path and concurrency
- **One pooled client per mutation**, with `BEGIN` / `COMMIT` / `ROLLBACK` on that same client; `pool.query()` is never used for statements inside a transaction.
- **Step 1 inside the transaction** is the ledger `INSERT … ON CONFLICT (transaction_id) DO NOTHING`, combined in one atomic SQL statement with the bin lock (`SELECT … FOR UPDATE`), conditional stock `UPDATE`(s), and the final stored result. Because the ledger is append-only there is no "pending" row to update later, so the idempotency claim, stock change and result are written together.
- **No JS read-then-write:** stock decisions are made by SQL guards (`quantity >= $qty`, batch match, empty-or-same-batch). Rejections fall out of 0-row updates inside the same statement, are saved as `REJECTED` ledger rows with a reason, committed, and returned as `422`.
- **Idempotency:** `payload_hash` is SHA-256 over the semantic fields (`type`, `operator_id`, `source_bin`, `dest_bin`, `product_id`, `batch_id`, `quantity`, `order_id`), excluding `client_ts`. If the claim conflicts, the transaction rolls back (undoing any speculative stock change) and the stored row is loaded: same hash → replay stored status/body verbatim with `Idempotent-Replay: true`; different hash → `409 IDEMPOTENCY_CONFLICT`.
- **Rejections are terminal for their `transaction_id`** — retrying a rejected id returns the same `422` rejection even if stock arrives later; a fresh attempt needs a new `transaction_id`.
- **Status-code split:** `201` APPLIED, `422` REJECTED (business rejection with `reason`: `INSUFFICIENT_STOCK`, `BATCH_MISMATCH`, `BIN_NOT_FOUND`, `SAME_BIN`), `409` only for `IDEMPOTENCY_CONFLICT`, `400` validation, `404` unknown bin/route.
- **Batch isolation:** occupied bins accept only the same product+batch; picking/moving out to zero clears product/batch and frees the bin. No auto-spill to another bin.
- **MOVE:** `SELECT bin_id FROM bins WHERE bin_id IN ($from, $to) ORDER BY bin_id FOR UPDATE` locks both bins in alphabetical order before the conditional debit and credit (both or neither). `from_bin = to_bin` is rejected as `SAME_BIN`.
- **Field names:** the API accepts the brief's `bin` (RECEIVE/PICK) and `from_bin` / `to_bin` (MOVE), stored as `source_bin` / `dest_bin` in the ledger.

### Reads and SSE
- **GET endpoints** (`GET /inventory/:bin`, `GET /transactions/:bin` with optional `status` / `limit`) are plain `SELECT`s on the pool — MVCC, no locks, readers never block writers. `GET /transactions/:bin` returns rows where the bin is source or destination, including rejections.
- **SSE (`GET /stream/inventory`)** uses an in-process `EventEmitter` (documented: multiple API instances would need Postgres `LISTEN/NOTIFY` or an outbox). Events `{ bin, product_id, batch_id, quantity, transaction_id, ts }` are published **only after `COMMIT` resolves for a fresh `APPLIED` operation**. `quantity` / product / batch reflect the bin state after the commit (`null` when emptied); MOVE emits two events (source then destination) with the same `transaction_id` and `ts`. Rollbacks, replays, `409`s and `REJECTED` rows emit nothing. A `: heartbeat` comment is sent every 15 seconds.
- **SSE is a live hint only:** no server-side history/cursor replay; on connect or reconnect the dashboard re-reads `GET /inventory/:bin`.

### Testing and tooling
- **`scripts/verify.js` (`npm run verify`)** runs against the live API and prints PASS/FAIL for: sample stream `TXN-101..103` + retry + `409` conflict check, Pick 8 vs Pick 5 race, 20-way concurrent duplicate, batch-mix rejection, and a 200-parallel-request load test (160 GET + 40 PICK) reporting p95. It connects directly to Postgres only to reset fixtures (`TRUNCATE ledger RESTART IDENTITY`, reset `A-12` / `B-05`), making fixed sample IDs repeatable.

---

## 2. Where the AI was wrong — and where the user caught it

These were real errors or overreaches in the first draft of `DESIGN.md` / `ASSUMPTIONS.md` (or during implementation) that the user corrected.

| # | What the AI got wrong | How the user caught it | Fix |
|---|---|---|---|
| 1 | **Wrong API surface.** The first design invented generic endpoints (`POST /operations`, `GET /bins`, `GET /ledger`, `GET /events`) instead of the brief's required endpoints. | User's "Update DESIGN.md and ASSUMPTIONS.md" prompt, item 1: replace the API surface with the brief's six endpoints and update every reference. | API surface rewritten to `POST /inventory/receive`, `/pick`, `/move`, `GET /inventory/:bin`, `GET /transactions/:bin`, `GET /stream/inventory`; all references updated, and the implementation follows it. |
| 2 | **Claimed no operator data was stored and omitted `operator_id` / `order_id`.** Those fields were missing from the request, the ledger table and the payload hash. | Same prompt, item 2: add required `operator_id` and optional PICK-only `order_id` to request, ledger and hash; remove the "no operator data" assumption; auth still out of scope. | Added `operator_id TEXT NOT NULL` and `order_id TEXT` (with `order_id IS NULL OR type = 'PICK'` check) to the ledger, both to the payload hash (excluding `client_ts`), validation (`order_id` on RECEIVE/MOVE → 400), and the data-protection assumption rewritten. |
| 3 | **Weak `bins` CHECK.** The original constraints did not tie "empty" to "no product": `quantity = 0 OR product_id IS NOT NULL` plus the pairing check still allowed `quantity = 0` with a stale product/batch. | Same prompt, item 3: change the bins CHECK to `CHECK ((quantity = 0) = (product_id IS NULL))`. | Constraint replaced exactly as requested (the product/batch pairing check is kept as a supporting constraint); the SQL paths already cleared product/batch at quantity 0, and the constraint now enforces it. |
| 4 | **Overclaimed SSE durability.** The design said an SSE cursor replay from the ledger meant no event could be lost ("a crash between commit and emit therefore loses no data"), which was more machinery and more promise than the brief wanted. | Same prompt, item 4: remove the claim that cursor replay loses nothing; say SSE is a live hint and on reconnect the dashboard re-reads `GET /inventory/:bin`. | Removed cursor replay from the design, assumption and implementation: SSE emits `data:` events only, no `id`/replay protocol; `DESIGN.md` and `ASSUMPTIONS.md` now state SSE is a best-effort live hint and the dashboard re-reads `GET /inventory/:bin` on connect/reconnect. |
| 5 | **Missing seed data and location columns.** The first migration model had no seeded bins and no `plant` / `warehouse` / `zone` columns. | Same prompt, item 5: state that the migration seeds `A-12` and `B-05`, and add `plant` / `warehouse` / `zone` as plain (unenforced) columns on `bins` as an assumption. | Added nullable plain columns to `bins` in the schema and assumption; `001_init.sql` seeds empty `A-12` and `B-05`. |
| 6 | **Described a restricted DB role as if it existed.** The append-only section said the API role is granted only `INSERT, SELECT` with `UPDATE/DELETE/TRUNCATE` revoked — but no such role is created by the migration; only the trigger is real. | Same prompt, item 6: keep the trigger and mark the restricted DB role as "planned, not built". | Both docs now mark the restricted role as planned/not built and note the API connects as the table owner, with the trigger as the active enforcement. |
| 7 | **Conflated `409` payload conflict with business rejection.** When implementing the endpoints, the AI followed the "return a clear 409 with a reason" instruction by changing `DESIGN.md`'s `422` rejections to `409` — so "not enough stock" and "you reused an ID with different data" shared one status code. Changing the design doc to match the code hid the problem instead of surfacing it. | User caught it directly: *"a business rejection returns 409, but a payload conflict also returns 409, and your DESIGN.md says rejections return 422. Right now a client can't tell 'not enough stock' apart from 'you reused an ID with different data'."* | Business rejections now return `422` (`httpStatusFor`), payload conflicts remain `409 IDEMPOTENCY_CONFLICT`; `DESIGN.md` and `ASSUMPTIONS.md` aligned back to `422`; `verify.js` updated to expect `422` and a new check explicitly asserts the `409` conflict vs `422` rejection distinction. |

### Other corrections made along the way (not user-caught, for the record)
- During the skeleton step, `docker compose up -d --build` reported the old API container as still "Running" after a source change, so requests hit the old 501 stub build. Switched to `docker compose up -d --build --force-recreate --wait` for redeploys.
- The first load-test mix in `verify.js` was write-heavy (100 picks on two bins) and its p95 could approach the 2 s `lock_timeout`; reduced to 160 GET + 40 PICK so the test is not flaky on a slower machine.
- `verify.js` initially assumed an empty ledger for its `APPLIED` filter check; it now only asserts that the filter returns `APPLIED` rows (the script resets the ledger at the start for the fixed sample IDs).

---

## 3. Known limitations / deliberately not built

- No authentication or authorisation; `operator_id` is trusted as sent. Bins are pre-provisioned (unknown bin → rejected `BIN_NOT_FOUND`), no product/batch master data, no expiry/FEFO, no partial picks or reservations.
- Restricted ledger DB role is planned, not built (trigger only today).
- Single API instance: in-process SSE fan-out; multiple instances would need Postgres `LISTEN/NOTIFY` or an outbox.
- SSE is a hint, not a durable feed; no replay/history on the stream.
- Rejection-reason classification under an extreme concurrent change (e.g. a bin emptied and refilled between snapshot and lock) can pick `BATCH_MISMATCH` vs `INSUFFICIENT_STOCK` imperfectly; stock is never affected.
- `scripts/verify.js` resets fixtures via direct DB access (truncates the ledger) — test use only.

---

## 4. Commit history

| Commit | Summary |
|---|---|
| `5850219` | Add design and assumptions before implementation |
| `a1f7cf5` | Created project skeleton |
| `d0bb025` | Implement inventory receive, pick, move and read endpoints (incl. `PROMPTS.md`) |
| `2e13b00` | Add SSE inventory stream with post-commit event publishing |
| `e3eb1f4` | Add end-to-end verification script |
| `2f00f45` | Return 422 for business rejections, keep 409 for payload conflicts |
| `c366ad7` | Add README with run steps, API examples and verification guide; rename `prompt.md` → `PROMPTS.md` |
