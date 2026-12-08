const express = require('express');
const { randomUUID } = require('crypto');
const { log } = require('./logger');
const { notFound, errorHandler } = require('./errors');

/**
 * Request context: reuse the caller's X-Request-Id (set by the gateway) or create one,
 * echo it back, and log every request once it finishes. The same id travels through
 * every service call, so one payment can be traced across all service logs.
 */
function requestContext(service) {
  return (req, res, next) => {
    req.id = req.get('x-request-id') || randomUUID();
    req.headers['x-request-id'] = req.id; // forwarded by the gateway proxy
    res.set('x-request-id', req.id);
    const started = process.hrtime.bigint();
    res.on('finish', () => {
      if (req.path === '/health') return;
      const ms = Number(process.hrtime.bigint() - started) / 1e6;
      log(service, 'info', 'request', {
        requestId: req.id,
        method: req.method,
        path: req.originalUrl,
        status: res.statusCode,
        ms: Math.round(ms),
      });
    });
    next();
  };
}

function createApp(service, { parseJson = true } = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.use(requestContext(service));
  if (parseJson) app.use(express.json({ limit: '100kb' }));
  app.get('/health', (req, res) => res.json({ status: 'UP', service }));
  return app;
}

/** Adds the 404 + error handlers (must be last) and starts listening. */
function start(app, service, port) {
  app.use(notFound);
  app.use(errorHandler(service));
  return app.listen(port, () => log(service, 'info', `listening on :${port}`));
}

module.exports = { createApp, start };
