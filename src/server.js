'use strict';

const { pool } = require('./db');
const { migrate } = require('./migrate');
const { createApp } = require('./app');

const PORT = Number(process.env.PORT) || 3000;

async function main() {
  // Schema is ready before the API accepts traffic.
  await migrate();

  const app = createApp({ pool });
  const server = app.listen(PORT, () => {
    console.log(`Inventory API listening on port ${PORT}`);
  });

  const shutdown = (signal) => {
    console.log(`${signal} received, shutting down`);
    server.close(() => {
      pool.end().finally(() => process.exit(0));
    });
    // Do not hang forever on lingering keep-alive connections.
    setTimeout(() => process.exit(1), 10_000).unref();
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch(async (err) => {
  console.error('Startup failed:', err.message);
  await pool.end().catch(() => {});
  process.exit(1);
});
