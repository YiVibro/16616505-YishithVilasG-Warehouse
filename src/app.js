'use strict';

const express = require('express');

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

  // Endpoints from DESIGN.md. Handlers are added in the next step.
  const notImplemented = (req, res) => {
    res.status(501).json({ error: 'NOT_IMPLEMENTED' });
  };

  app.post('/inventory/receive', notImplemented);
  app.post('/inventory/pick', notImplemented);
  app.post('/inventory/move', notImplemented);
  app.get('/inventory/:bin', notImplemented);
  app.get('/transactions/:bin', notImplemented);
  app.get('/stream/inventory', notImplemented);

  app.use((req, res) => {
    res.status(404).json({ error: 'NOT_FOUND' });
  });

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err.type === 'entity.parse.failed') {
      return res.status(400).json({ error: 'INVALID_JSON' });
    }
    console.error('Unhandled error:', err);
    return res.status(500).json({ error: 'INTERNAL_ERROR' });
  });

  return app;
}

module.exports = { createApp };
