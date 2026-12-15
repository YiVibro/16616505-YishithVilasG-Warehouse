# Prompts

The prompts given by the user, in chronological order (verbatim). The initial design
brief was sent twice around a server restart; the identical repeat is not duplicated here.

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

---

## Prompt 6

create the prompt.md file which has the prompt i given to you

---

## Prompt 7

Implement POST /inventory/receive, POST /inventory/pick, POST /inventory/move,
GET /inventory/:bin and GET /transactions/:bin following DESIGN.md exactly.

Hard rules:
- Every mutation runs on ONE client from pool.connect(), with BEGIN/COMMIT/ROLLBACK
  on that same client. Never use pool.query() for statements inside a transaction.
- Step 1 inside the transaction: INSERT into ledger with ON CONFLICT (transaction_id)
  DO NOTHING. If it conflicted, return the stored result (and 409 if payload differs).
- Stock changes use conditional SQL (e.g. UPDATE ... SET qty = qty - $1 WHERE bin = $2
  AND qty >= $1 AND batch_id = $3), never a JS if-check on a value read earlier.
- Rejections (insufficient stock, batch mismatch) are saved in the ledger with status
  REJECTED and committed, and return a clear 409 with a reason.
- MOVE locks both bins in alphabetical order.
- Validate input (positive integer quantity, required fields) -> 400.
Return JSON with transaction_id, status, and the resulting bin quantity.
Also:
- Accept the brief's sample field names: "bin" for RECEIVE/PICK, "from_bin"/"to_bin" for MOVE.
  Store them as source_bin/dest_bin in the ledger.
- In src/db.js set lock_timeout=2000ms and statement_timeout=5000ms on every connection
  (Pool "options": "-c lock_timeout=2000 -c statement_timeout=5000").
- Put the write logic in src/inventory.js; keep app.js thin.

---

## Prompt 8

commit it and push it to github

---

## Prompt 9

Add GET /stream/inventory as Server-Sent Events. After a mutation COMMITS successfully,
publish an event {bin, product_id, batch_id, quantity, transaction_id, ts} to all
connected SSE clients. Never publish before commit or on rollback. Send a heartbeat
every 15 seconds. Use an in-process EventEmitter (document that multiple instances
would need Postgres LISTEN/NOTIFY).

---

## Prompt 10

commit it and push it to github

---

## Prompt 11

Write a test script (scripts/verify.js) that runs against the running API and checks:
1. The sample stream: TXN-101 receive 100 into A-12, TXN-102 move 20 to B-05,
   TXN-103 pick 70, TXN-103 retried -> A-12 must be 10 and the retry returns the same result.
2. Race: reset a bin to 10, fire Pick 8 and Pick 5 with Promise.all at the same time
   -> exactly 1 success, 1 rejection, final quantity 2 or 5, never negative.
3. Concurrent duplicate: send the SAME transaction_id 20 times in parallel
   -> stock changes once, all responses identical.
4. Batch mix: receiving BATCH-002 into a bin with BATCH-001 -> rejected.
5. A small load test: 200 parallel requests, print p95 latency.
Print PASS/FAIL for each.

---

## Prompt 12

yes commit now and push

---

## Prompt 13

In src/inventory.js line 392, a business rejection returns 409 ,but a payload conflict also returns 409, and your DESIGN.md says rejections return 422. Right now a client can't tell "not enough stock" apart from "you reused an ID with different data". Change it to 422 and update the expected code in verify.js. Then rerun the tests and commit

---

## Prompt 14

rename the file prompt.md to PROMPTS.md

---

## Prompt 15

Write README.md with exact steps to run , example curl commands or any other api testing applications for
every endpoint, and how to run scripts/verify.js

---

## Prompt 16

commit it and push it  

---

## Prompt 17

create  DECISIONS.md with summary,and where the AI was wrong and where i caught it

---

## Prompt 18

now fill the prompts i given to you in the PROMPTS.md file
