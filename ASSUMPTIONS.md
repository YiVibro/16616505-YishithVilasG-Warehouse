# Assumptions & Conflict Resolutions

## Assumptions

### Deployment and scale
- **Single API instance.** One Node.js/Express process and one PostgreSQL primary; no load balancer, replicas, or external message bus. This is what makes the in-process SSE emitter sufficient.
- **Docker Compose** runs only the API and the database. No reverse proxy, TLS termination, or rate limiting.
- **Load profile:** 50 handheld scanners, 100–200 write transactions/sec at peak. One transaction is one logical operation: `RECEIVE` or `PICK` touches one bin; `MOVE` touches exactly two. There are no multi-line orders under one `transaction_id`.
- **Isolation level** is PostgreSQL's default `READ COMMITTED`. No `SERIALIZABLE` retry loop is used.

### Client behaviour and request fields
- **The client generates `transaction_id`** (UUID) once per logical operation, stores it locally before the first send, and reuses it unchanged on every retry — including retries after an app restart or hours offline. Non-empty string, max 64 chars.
- **`operator_id` is required on every write request** (RECEIVE, PICK, MOVE). Non-empty string, max 64 chars. It is trusted exactly as sent — there is no authentication and no verification against an operator directory.
- **`order_id` is optional and allowed on PICK only.** When present it is recorded in the ledger, included in the payload hash and echoed in the response. Sending `order_id` on RECEIVE or MOVE is a `400` validation error. Absent and `null` are treated the same.
- **`client_ts`** is optional ISO-8601 sent by the scanner, stored as-is for audit. It is never used for ordering or for any decision.
- **Retries:** network errors, timeouts and 5xx responses are ambiguous, so the client retries with the same `transaction_id`. `400` validation errors mean nothing was recorded and the client may fix the payload (with the same id, since nothing was stored).
- **Business rejections are terminal for that `transaction_id`.** To try again after a supervisor resolves the cause (e.g., restock), the client uses a new `transaction_id`. Reusing the old one always returns the old rejection.
- No client trusts its own clock for correctness; a scanner offline for hours may have a badly skewed clock.

### Operations and domain
- **No authentication or authorization.** No login, roles, or permissions; authentication is out of scope for this exercise. `operator_id` is stored as an audit attribute but is not proof of identity.
- **Bins are pre-provisioned master data.** The migration seeds bins **A-12** and **B-05**, both empty. An unknown `bin_id` is rejected as `BIN_NOT_FOUND`; bins are never auto-created.
- **`plant`, `warehouse` and `zone` are plain, nullable text columns on `bins`.** They are informational only: not validated against any master data, not used in any rule, and not included in the payload hash. The seed rows may leave them NULL.
- **`product_id` and `batch_id`** are opaque strings. There is no product or batch master table, no expiry or FEFO logic, no price.
- **Quantity** is a positive whole number of units. Zero, negative, or fractional quantities are `400` validation errors. Operations never reserve stock; there are no backorders or partial picks.
- **One bin holds at most one `(product_id, batch_id)`.** An empty bin (`quantity = 0`) has both fields `NULL` and accepts any batch.
- **`PICK` and `MOVE` must state `product_id` and `batch_id`**, which must match the source bin; a mismatch is `REJECTED / BATCH_MISMATCH`. This is how the operator confirms the right batch.
- **`MOVE` with `source_bin = dest_bin`** is rejected as `SAME_BIN`.
- **Rejection reasons:** `INSUFFICIENT_STOCK`, `BATCH_MISMATCH`, `BIN_NOT_FOUND`, `SAME_BIN`. A rejection changes no stock and reserves nothing.
- **Ledger retention is unlimited** — no archiving, partitioning, or deletion.

### Consistency and delivery
- **Server time is the official time.** `server_ts` is PostgreSQL's `clock_timestamp()` at ledger insert. Ordering, audit and dashboard display use server time. `client_ts` is informational only.
- **Idempotency comparison covers semantic fields only:** `type`, `operator_id`, `source_bin`, `dest_bin`, `product_id`, `batch_id`, `quantity`, `order_id`. Everything else (including `client_ts` and plant/warehouse/zone) is ignored for hash comparison.
- **Replays are byte-identical in body and status code**, with an `Idempotent-Replay: true` response header. A stored business rejection is returned as `422` with its `reason` (and replayed as `422`). `409 IDEMPOTENCY_CONFLICT` is returned only when the hash differs.
- **Reads see committed data as of the query's snapshot.** A GET that races an in-flight write may not include it; it will include it on the next read.
- **SSE (`GET /stream/inventory`) is a live, best-effort hint, not the system of record.** There is no server-side replay or cursor: events can be missed during a disconnect or a crash between commit and emit, and duplicates are possible. On connect and on every reconnect the dashboard re-reads `GET /inventory/:bin` for the true state (and `GET /transactions/:bin` for exact history).

### Data protection
- **Ledger rows store `operator_id` and, for PICK, `order_id`**, plus snapshots of post-operation bin state in `ledger.response` for audit and replay. Apart from the operator identifier there is no personal data.
- **Append-only is enforced by a database trigger** on `ledger` (built) that raises an exception on `UPDATE` or `DELETE`. A dedicated restricted API DB role (only `INSERT, SELECT` on `ledger`; `UPDATE, DELETE, TRUNCATE` revoked) is **planned, not built** — until then the API connects as the table owner.
- `bins` is mutable current state; `ledger` is immutable history.

---

## Stakeholder conflicts and how I resolved them

1. **Offline operations vs. never-negative stock.**
   Warehouse staff want offline scans to "just work" and not be lost. Finance/audit wants stock to never go negative or be wrong. *Resolution:* an offline pick that arrives too late is never applied and never silently dropped — it is stored in the ledger as `REJECTED / INSUFFICIENT_STOCK` and surfaced to a supervisor for reconciliation. The operator learns the outcome on reconnect and re-scans if appropriate. Accuracy wins; the work is acknowledged and visible, not discarded.

2. **Retrying a rejection later vs. "same id = same answer".**
   An operator (or client retry loop) might resend the rejected pick after a restock and expect it to now succeed. *Resolution:* `transaction_id` identifies one attempt, with one terminal answer. Replaying the old id always returns the stored rejection; the retry path rolls back any stock change it attempted, so it cannot slip through after stock arrives. A fresh attempt requires a fresh `transaction_id`. This keeps retries safe and outcomes predictable.

3. **Client event time vs. server arrival time.**
   A scanner that was offline from 09:00 to 14:00 sends a pick stamped 09:00, but the bin was legitimately emptied at 11:00. *Resolution:* `client_ts` is stored for audit only; the official order is server time at insert. An operation is judged against the stock state when it arrives, so the 14:00 arrival is rejected even though its client timestamp predates the emptying. Arrival order wins because it is the only order the database can enforce.

4. **Throughput (100–200 txn/s) vs. strict consistency on hot bins.**
   Ops wants low latency and no failed requests; inventory wants no overselling. *Resolution:* no table locks, no app-level mutex, no distributed lock, and no optimistic retry loop. Atomic conditional `UPDATE`s take only a row lock on the bin being touched. Requests on the same bin serialize (the conflict is real and must serialize); requests on different bins run fully in parallel. Waiting on a hot row is bounded by `lock_timeout` so callers fail fast rather than hang.

5. **Batch isolation vs. putaway convenience.**
   Receiving staff would like to top up whichever bin has space, even with a different batch. *Resolution:* a non-empty bin rejects a different product/batch with `BATCH_MISMATCH`. Mixing batches in a bin breaks traceability and recall handling, which outweighs the convenience; staff must use an empty bin or an occupied bin with the same batch. A bin becomes free for any batch only when its quantity reaches 0.

6. **Append-only ledger vs. correcting mistakes or hiding noise.**
   Supervisors may want to fix a wrong entry in place or delete rejected entries so the ledger looks clean. *Resolution:* the ledger is never updated or deleted. Mistakes are corrected with a new compensating transaction (and a new `transaction_id`); rejections stay visible in `GET /transactions/:bin` for the supervisor. The ledger is the audit trail, not a tidy view. Enforcement is a trigger today; the restricted DB role is a planned hardening step.

7. **Real-time dashboards vs. write latency and isolation.**
   The dashboard wants live updates; writers must not be slowed down or blocked by readers. *Resolution:* GET endpoints are plain `SELECT`s under MVCC and never block writers; SSE events are published only after commit, outside the transaction, so pushing to dashboards adds zero latency to the write path. Because SSE is only a hint, a dropped event makes the dashboard briefly stale, never wrong — the next re-read or refresh corrects it.

8. **Single-instance simplicity vs. resilience and scale-out.**
   A single API process is a single point of failure, and in-process SSE does not reach clients connected to another instance. *Resolution:* accepted for this assessment: no committed write is lost if the API crashes because the ledger is durable, and dashboards recover true state by re-reading `GET /inventory/:bin` after reconnecting. Running multiple API instances is a follow-up that would replace the in-process emitter with PostgreSQL `LISTEN/NOTIFY` or an outbox table; row-level correctness in the database is unchanged by that step.

9. **Reused `transaction_id` with a different payload.**
   A buggy client might reuse an id for a genuinely new operation. *Resolution:* respond `409 Conflict` and change nothing. Treating it as a replay would silently drop the new operation; applying it would break idempotency. Surfacing the bug is the safest choice.

10. **Trusting `operator_id` vs. authenticating operators.**
    Compliance would prefer verified identities. *Resolution:* authentication is out of scope, so `operator_id` is accepted as sent and recorded on every ledger row (and hashed for idempotency). Accountability is by recorded identifier only; a retry with a different `operator_id` under the same `transaction_id` is a `409` payload conflict, not a replay.

---

## Open questions I would confirm with stakeholders

- Is batch verification on `PICK`/`MOVE` required, or may a pick name only the bin and product?
- Is `operator_id` ever verified against an identity source, or is it purely an audit label for now?
- Do bins need auto-creation on first `RECEIVE` instead of pre-provisioning?
- Should `plant`, `warehouse` and `zone` become validated/used in filtering, or stay informational?
- How long must the ledger be kept, and is archival/partitioning required eventually?
- Is horizontal scale-out (multiple API instances) in scope for launch?
