# Prompts

The prompts given by the user, in order.

---

## Prompt 1

hello,help me to build the project,i will give you all the requirements

---

## Prompt 2

C:\Users\yishi\Downloads\acematrix  use this folder instead

---

## Prompt 3

I am doing a 90-minute backend assessment. Do NOT write any application code yet.
Create two files: DESIGN.md (1-2 pages) and ASSUMPTIONS.md.

System: warehouse inventory backend. Bins hold stock (product_id, batch_id, quantity).
Operations: RECEIVE, MOVE, PICK. 50 handheld scanners, unreliable Wi-Fi, 100-200 txn/sec.
Stack: Node.js + Express + PostgreSQL, run with Docker Compose.

DESIGN.md must explain:
1. Preventing race conditions: two picks (8 and 5) on bin A-12 with 10 units at the same
   millisecond -> exactly 1 success, 1 clean rejection. Use atomic conditional UPDATE
   or SELECT ... FOR UPDATE inside one DB transaction. No read-then-write in app code.
2. Idempotency: transaction_id has a UNIQUE constraint in the ledger table. The ledger
   insert happens in the SAME DB transaction as the stock change, so even two concurrent
   requests with the same transaction_id apply once. A retry returns the stored original
   result. Same transaction_id with a different payload -> 409.
3. Offline conflict: an offline operator's "Pick 20" arrives after the bin was emptied.
   Never allow negative stock: record it in the ledger as REJECTED with reason
   INSUFFICIENT_STOCK so a supervisor can reconcile it. Rejections are stored, so retries
   get the same answer.
4. Batch isolation: a bin with qty > 0 only accepts the same product_id + batch_id.
   When qty reaches 0, the bin becomes free for any batch.
5. MOVE: debit and credit in one DB transaction; lock both bins in sorted order to avoid deadlocks.
6. Ledger is append-only (never UPDATE or DELETE history).
7. Dashboard: GET reads use plain SELECT (Postgres MVCC, readers don't block writers).
   SSE endpoint pushes events only AFTER the transaction commits.
8. Data model: bins table, ledger table, indexes.

ASSUMPTIONS.md: list assumptions clearly (single API instance, client generates
transaction_id, client_ts is stored but server time is the official order, no auth, etc.).
Also list the stakeholder conflicts and how I chose to resolve them.

---

## Prompt 4

Update DESIGN.md and ASSUMPTIONS.md (no code yet):
1. Replace the API surface with the brief's required endpoints: POST /inventory/receive,
   POST /inventory/pick, POST /inventory/move, GET /inventory/:bin,
   GET /transactions/:bin, GET /stream/inventory (SSE). Update every reference.
2. Add operator_id (required) and order_id (optional, PICK only) to the request, the
   ledger table, and the payload hash. Remove the assumption saying no operator data is
   stored. Auth is still out of scope; operator_id is trusted as sent.
3. Change the bins CHECK to: CHECK ((quantity = 0) = (product_id IS NULL)).
4. SSE: remove the claim that cursor replay loses nothing. Say SSE is a live hint; on
   reconnect the dashboard re-reads GET /inventory/:bin for the true state.
5. Say the migration seeds bins A-12 and B-05. Add plant/warehouse/zone as plain columns
   on bins (not enforced), as an assumption.
6. Append-only: keep the trigger; mark the restricted DB role as "planned, not built".
7. Keep DESIGN.md to about 2 pages.

---

## Prompt 5

Based on DESIGN.md, create the project skeleton:
- docker-compose.yml with PostgreSQL (named volume for persistent data) and the API service
- Node.js + Express app, using the "pg" library with a connection pool
- SQL migration that creates the bins and ledger tables with the constraints from DESIGN.md
  (UNIQUE transaction_id, CHECK quantity >= 0, indexes on bin columns in ledger)
- Run the migration automatically on startup
Keep it simple. No ORM. No UI. No auth.
