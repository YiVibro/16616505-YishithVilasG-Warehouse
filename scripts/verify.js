#!/usr/bin/env node
'use strict';

/*
 * scripts/verify.js — end-to-end verification against the RUNNING API.
 *
 * Usage:
 *   docker compose up -d --build --wait
 *   node scripts/verify.js          (or: npm run verify)
 *
 * Environment overrides:
 *   API_URL       default http://localhost:3000
 *   DATABASE_URL  default postgres://ace:ace@localhost:5432/acematrix
 *
 * All operations under test go through HTTP. A direct Postgres connection is
 * used ONLY to reset fixture state between cases (empty the ledger at the
 * start so the fixed sample transaction IDs TXN-101..103 can be replayed on
 * every run, and set a bin to a known quantity for the race / duplicate /
 * batch / load cases).
 */

const { Client } = require('pg');

const API_URL = (process.env.API_URL || 'http://localhost:3000').replace(/\/$/, '');
const DATABASE_URL = process.env.DATABASE_URL || 'postgres://ace:ace@localhost:5432/acematrix';

const OP_ID = 'OP-VERIFY';
const RUN = `${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`;

const db = new Client({ connectionString: DATABASE_URL });
const results = [];

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

async function post(path, body) {
  const res = await fetch(API_URL + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch { /* ignore non-JSON body */ }
  return { status: res.status, body: json, headers: res.headers };
}

async function get(path) {
  const res = await fetch(API_URL + path);
  let json = null;
  try { json = await res.json(); } catch { /* ignore non-JSON body */ }
  return { status: res.status, body: json, headers: res.headers };
}

async function getBinQuantity(bin) {
  const res = await get(`/inventory/${encodeURIComponent(bin)}`);
  if (res.status !== 200) throw new Error(`GET /inventory/${bin} returned ${res.status}`);
  return res.body.quantity;
}

function receiveBody(txid, bin, product, batch, quantity) {
  return { transaction_id: txid, operator_id: OP_ID, bin, product_id: product, batch_id: batch, quantity };
}

function pickBody(txid, bin, product, batch, quantity, orderId) {
  const body = { transaction_id: txid, operator_id: OP_ID, bin, product_id: product, batch_id: batch, quantity };
  if (orderId !== undefined) body.order_id = orderId;
  return body;
}

function moveBody(txid, fromBin, toBin, product, batch, quantity) {
  return {
    transaction_id: txid,
    operator_id: OP_ID,
    from_bin: fromBin,
    to_bin: toBin,
    product_id: product,
    batch_id: batch,
    quantity,
  };
}

// ---------------------------------------------------------------------------
// Fixture resets (direct DB; test-only)
// ---------------------------------------------------------------------------

async function resetAll() {
  // TRUNCATE does not fire the row-level append-only trigger (it is not a
  // DELETE), so the test harness can start from a clean ledger.
  await db.query('TRUNCATE ledger RESTART IDENTITY');
  await db.query(
    "UPDATE bins SET quantity = 0, product_id = NULL, batch_id = NULL, updated_at = now() WHERE bin_id IN ('A-12', 'B-05')"
  );
}

async function resetBin(bin, quantity, productId, batchId) {
  if (quantity === 0) {
    const r = await db.query(
      'UPDATE bins SET quantity = 0, product_id = NULL, batch_id = NULL, updated_at = now() WHERE bin_id = $1',
      [bin]
    );
    if (r.rowCount !== 1) throw new Error(`resetBin: unknown bin ${bin}`);
  } else {
    const r = await db.query(
      'UPDATE bins SET quantity = $2, product_id = $3, batch_id = $4, updated_at = now() WHERE bin_id = $1',
      [bin, quantity, productId, batchId]
    );
    if (r.rowCount !== 1) throw new Error(`resetBin: unknown bin ${bin}`);
  }
}

// ---------------------------------------------------------------------------
// Test runner
// ---------------------------------------------------------------------------

async function runTest(name, fn) {
  const failures = [];
  const check = (cond, message, extra) => {
    if (!cond) {
      failures.push(extra !== undefined ? `${message} (got ${JSON.stringify(extra)})` : message);
    }
  };

  try {
    await fn(check);
  } catch (err) {
    failures.push(`threw: ${err && err.stack ? err.stack : err}`);
  }

  const ok = failures.length === 0;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
  for (const f of failures) console.log(`        - ${f}`);
  results.push({ name, ok });
}

// ---------------------------------------------------------------------------
// 1. Sample stream
// ---------------------------------------------------------------------------

async function testSampleStream(check) {
  // TXN-101: receive 100 into A-12
  const r1 = await post('/inventory/receive', receiveBody('TXN-101', 'A-12', 'PROD-001', 'BATCH-001', 100));
  check(r1.status === 201 && r1.body && r1.body.status === 'APPLIED', 'TXN-101 receive -> 201 APPLIED', r1);
  check(r1.body && r1.body.bin_quantity === 100, 'TXN-101 resulting A-12 quantity is 100', r1.body);

  // TXN-102: move 20 from A-12 to B-05
  const r2 = await post('/inventory/move', moveBody('TXN-102', 'A-12', 'B-05', 'PROD-001', 'BATCH-001', 20));
  check(r2.status === 201 && r2.body && r2.body.status === 'APPLIED', 'TXN-102 move -> 201 APPLIED', r2);
  check(r2.body && r2.body.from_bin_quantity === 80 && r2.body.to_bin_quantity === 20, 'TXN-102 leaves A-12=80, B-05=20', r2.body);

  // TXN-103: pick 70 from A-12
  const pick = pickBody('TXN-103', 'A-12', 'PROD-001', 'BATCH-001', 70, 'ORDER-001');
  const r3 = await post('/inventory/pick', pick);
  check(r3.status === 201 && r3.body && r3.body.status === 'APPLIED', 'TXN-103 pick -> 201 APPLIED', r3);
  check(r3.body && r3.body.bin_quantity === 10, 'TXN-103 resulting A-12 quantity is 10', r3.body);

  // TXN-103 retried with the same payload -> same stored result, no second deduction
  const r3retry = await post('/inventory/pick', pick);
  check(r3retry.status === 201, 'TXN-103 retry -> 201', r3retry);
  check(r3retry.headers.get('idempotent-replay') === 'true', 'TXN-103 retry flagged Idempotent-Replay', r3retry.headers.get('idempotent-replay'));
  check(
    JSON.stringify(r3retry.body) === JSON.stringify(r3.body),
    'TXN-103 retry returns the exact same result body',
    { first: r3.body, retry: r3retry.body }
  );

  // TXN-103 reused with a DIFFERENT payload -> 409 payload conflict, which
  // must be distinguishable from a 422 business rejection.
  const r3conflict = await post('/inventory/pick', { ...pick, quantity: 1 });
  check(
    r3conflict.status === 409 && r3conflict.body && r3conflict.body.error === 'IDEMPOTENCY_CONFLICT',
    'TXN-103 with a different payload -> 409 IDEMPOTENCY_CONFLICT (not 422)',
    r3conflict
  );

  const a12 = await getBinQuantity('A-12');
  const b05 = await getBinQuantity('B-05');
  check(a12 === 10, 'A-12 is 10 after the stream and retry', a12);
  check(b05 === 20, 'B-05 is 20 after the stream', b05);
}

// ---------------------------------------------------------------------------
// 2. Race: Pick 8 and Pick 5 on a bin with 10, at the same time
// ---------------------------------------------------------------------------

async function testRace(check) {
  const product = `PROD-RACE-${RUN}`;
  const batch = `BATCH-RACE-${RUN}`;
  await resetBin('A-12', 10, product, batch);

  const [r8, r5] = await Promise.all([
    post('/inventory/pick', pickBody(`RACE-8-${RUN}`, 'A-12', product, batch, 8)),
    post('/inventory/pick', pickBody(`RACE-5-${RUN}`, 'A-12', product, batch, 5)),
  ]);

  const statuses = [r8.status, r5.status].sort();
  check(statuses[0] === 201 && statuses[1] === 422, 'exactly 1 success (201) and 1 business rejection (422)', [r8.status, r5.status]);

  const winner = r8.status === 201 ? r8 : r5.status === 201 ? r5 : null;
  const loser = r8.status === 201 ? r5 : r8;

  check(winner !== null, 'there is a winning response', [r8.status, r5.status]);
  if (winner) {
    check(
      winner.body && winner.body.status === 'APPLIED' && (winner.body.bin_quantity === 2 || winner.body.bin_quantity === 5),
      'winner reports resulting quantity 2 (if 8 won) or 5 (if 5 won)',
      winner.body
    );
  }
  check(
    loser.status === 422 && loser.body && loser.body.status === 'REJECTED' && loser.body.reason === 'INSUFFICIENT_STOCK',
    'loser is a clean 422 REJECTED / INSUFFICIENT_STOCK',
    loser.body
  );

  const finalQty = await getBinQuantity('A-12');
  check(finalQty === 2 || finalQty === 5, 'final bin quantity is 2 or 5', finalQty);
  check(finalQty >= 0, 'final bin quantity is never negative', finalQty);
  if (winner) check(finalQty === winner.body.bin_quantity, 'final quantity equals the winner result', { finalQty, winner: winner.body });
  if (loser.body) check(loser.body.bin_quantity === finalQty, 'rejection reports the unchanged bin quantity', { loser: loser.body, finalQty });
}

// ---------------------------------------------------------------------------
// 3. Concurrent duplicate: same transaction_id sent 20 times in parallel
// ---------------------------------------------------------------------------

async function testConcurrentDuplicate(check) {
  const product = `PROD-DUP-${RUN}`;
  const batch = `BATCH-DUP-${RUN}`;
  const initial = 50;
  const pickQty = 5;
  await resetBin('A-12', initial, product, batch);

  const txid = `DUP-${RUN}`;
  const body = pickBody(txid, 'A-12', product, batch, pickQty);
  const responses = await Promise.all(Array.from({ length: 20 }, () => post('/inventory/pick', body)));

  const allApplied = responses.every((r) => r.status === 201 && r.body && r.body.status === 'APPLIED');
  check(allApplied, 'all 20 parallel requests return 201 APPLIED', responses.map((r) => r.status));

  const distinctBodies = new Set(responses.map((r) => JSON.stringify(r.body)));
  check(distinctBodies.size === 1, 'all 20 response bodies are identical', [...distinctBodies].slice(0, 3));
  check(
    responses.every((r) => r.body && r.body.bin_quantity === initial - pickQty && r.body.transaction_id === txid),
    `every response reports resulting quantity ${initial - pickQty}`,
    responses[0].body
  );

  const originals = responses.filter((r) => r.headers.get('idempotent-replay') !== 'true');
  check(originals.length === 1, 'exactly 1 original response and 19 replays', originals.length);

  const finalQty = await getBinQuantity('A-12');
  check(finalQty === initial - pickQty, `stock changed only once (${initial} -> ${initial - pickQty})`, finalQty);
}

// ---------------------------------------------------------------------------
// 4. Batch mix: receiving BATCH-002 into a bin holding BATCH-001 is rejected
// ---------------------------------------------------------------------------

async function testBatchMix(check) {
  const product = `PROD-MIX-${RUN}`;
  await resetBin('B-05', 25, product, 'BATCH-001');

  const r = await post('/inventory/receive', receiveBody(`MIX-${RUN}`, 'B-05', product, 'BATCH-002', 10));
  check(r.status === 422, 'receive BATCH-002 into BATCH-001 bin -> 422', r.status);
  check(r.body && r.body.status === 'REJECTED' && r.body.reason === 'BATCH_MISMATCH', 'rejected with reason BATCH_MISMATCH', r.body);

  const bin = await get('/inventory/B-05');
  check(
    bin.status === 200 && bin.body.quantity === 25 && bin.body.product_id === product && bin.body.batch_id === 'BATCH-001',
    'bin unchanged: still 25 of BATCH-001',
    bin.body
  );
}

// ---------------------------------------------------------------------------
// 5. Small load test: 200 parallel requests, print p95 latency
// ---------------------------------------------------------------------------

async function testLoad(check) {
  // 200 parallel requests: 160 reads (GET /inventory/:bin) + 40 writes
  // (PICK 1, 20 per bin). Serialized writes on the two bins stay well inside
  // the 2s lock_timeout even on a slow machine.
  const N = 200;
  const picksPerBin = 20;
  const readsPerBin = 80;
  const startQty = 500;
  const productA = `PROD-LOAD-A-${RUN}`;
  const productB = `PROD-LOAD-B-${RUN}`;
  const batchA = `BATCH-LOAD-A-${RUN}`;
  const batchB = `BATCH-LOAD-B-${RUN}`;
  await resetBin('A-12', startQty, productA, batchA);
  await resetBin('B-05', startQty, productB, batchB);

  const jobs = [];
  let pickIndex = 0;
  const picksScheduled = { 'A-12': 0, 'B-05': 0 };
  for (let i = 0; i < N; i++) {
    const useA = i % 2 === 0;
    const bin = useA ? 'A-12' : 'B-05';
    const isPick = picksScheduled[bin] < picksPerBin;

    if (isPick) {
      picksScheduled[bin]++;
      const body = pickBody(
        `LOAD-${RUN}-${pickIndex++}`,
        bin,
        useA ? productA : productB,
        useA ? batchA : batchB,
        1
      );
      jobs.push((async () => {
        const t0 = performance.now();
        const res = await post('/inventory/pick', body);
        const ms = performance.now() - t0;
        return { res, ms, kind: 'PICK' };
      })());
    } else {
      jobs.push((async () => {
        const t0 = performance.now();
        const res = await get(`/inventory/${bin}`);
        const ms = performance.now() - t0;
        return { res, ms, kind: 'GET' };
      })());
    }
  }

  const outcomes = await Promise.all(jobs);
  const latencies = outcomes.map((o) => o.ms).sort((a, b) => a - b);
  const pct = (p) => latencies[Math.min(N - 1, Math.max(0, Math.ceil((p / 100) * N) - 1))];
  const p50 = pct(50);
  const p95 = pct(95);
  const avg = latencies.reduce((a, b) => a + b, 0) / N;
  const max = latencies[N - 1];

  console.log(
    `       ${N} parallel requests (${readsPerBin * 2} GET + ${picksPerBin * 2} PICK): p50 ${p50.toFixed(1)} ms | p95 ${p95.toFixed(1)} ms | avg ${avg.toFixed(1)} ms | max ${max.toFixed(1)} ms`
  );

  const picksOk = outcomes.filter((o) => o.kind === 'PICK' && o.res.status === 201 && o.res.body && o.res.body.status === 'APPLIED').length;
  const getsOk = outcomes.filter((o) => o.kind === 'GET' && o.res.status === 200).length;
  check(picksOk === picksPerBin * 2, `all ${picksPerBin * 2} parallel picks succeeded`, picksOk);
  check(getsOk === readsPerBin * 2, `all ${readsPerBin * 2} parallel reads succeeded`, getsOk);
  check(Number.isFinite(p95), 'p95 latency computed', p95);

  const a = await getBinQuantity('A-12');
  const b = await getBinQuantity('B-05');
  check(a === startQty - picksPerBin, `A-12 ends at ${startQty - picksPerBin} after ${picksPerBin} picks`, a);
  check(b === startQty - picksPerBin, `B-05 ends at ${startQty - picksPerBin} after ${picksPerBin} picks`, b);
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  console.log(`Verifying ${API_URL} (run ${RUN})\n`);
  await db.connect();
  await resetAll();

  await runTest('1. Sample stream (TXN-101 receive, TXN-102 move, TXN-103 pick + retry)', testSampleStream);
  await runTest('2. Race: Pick 8 and Pick 5 on a bin with 10 in parallel', testRace);
  await runTest('3. Concurrent duplicate: same transaction_id sent 20 times in parallel', testConcurrentDuplicate);
  await runTest('4. Batch mix: BATCH-002 into a BATCH-001 bin is rejected', testBatchMix);
  await runTest('5. Load test: 200 parallel requests', testLoad);

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} tests passed`);

  await db.end().catch(() => {});
  process.exit(failed ? 1 : 0);
}

main().catch(async (err) => {
  console.error('verify.js failed to run:', err && err.message ? err.message : err);
  console.error('Is the API running (docker compose up -d --wait) and the database reachable?');
  await db.end().catch(() => {});
  process.exit(1);
});
