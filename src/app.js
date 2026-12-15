'use strict';

const express = require('express');
const inventory = require('./inventory');

function createApp({ pool }) {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json());

  app.get('/health', async (req, res) => {
    try {
      await pool.query('SELECT 1');
      res.json({ status: 'ok' });
    } catch (err) {
      res.status(503).json({ status: 'unavailable' });
    }
  });

  app.post('/inventory/receive', inventory.receive);
  app.post('/inventory/pick', inventory.pick);
  app.post('/inventory/move', inventory.move);
  app.get('/inventory/:bin', inventory.getBin);
  app.get('/transactions/:bin', inventory.getTransactions);

  // SSE stream — implemented in a later step.
  app.get('/stream/inventory', (req, res) => {
    res.status(501).json({ error: 'NOT_IMPLEMENTED' });
  });

  app.use((req, res) => {
    res.status(404).json({ error: 'NOT_FOUND' });
  });

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err.type === 'entity.parse.failed') {
      return res.status(400).json({ error: 'INVALID_JSON' });
    }
    if (err.type === 'entity.too.large') {
      return res.status(413).json({ error: 'PAYLOAD_TOO_LARGE' });
    }
    console.error('Unhandled error:', err);
    return res.status(500).json({ error: 'INTERNAL_ERROR' });
  });

  return app;
}

module.exports = { createApp };
