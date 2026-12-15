'use strict';

const { Pool } = require('pg');

const connectionString =
  process.env.DATABASE_URL || 'postgres://ace:ace@localhost:5432/acematrix';

const pool = new Pool({
  connectionString,
  max: Number(process.env.PG_POOL_MAX) || 20,
  // Applied to every new connection: fail fast instead of queueing on a hot
  // row (lock_timeout 2s) or letting one statement run away (statement_timeout 5s).
  options: '-c lock_timeout=2000 -c statement_timeout=5000',
});

// Idle clients can be dropped by the server (restart, network blip). Log it
// instead of crashing the process; the pool replaces the client on next use.
pool.on('error', (err) => {
  console.error('Postgres pool error:', err.message);
});

module.exports = { pool };
