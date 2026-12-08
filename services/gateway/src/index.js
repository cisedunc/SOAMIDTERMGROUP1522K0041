/**
 * api-gateway — the only service exposed to the browser.
 * - routes /api/* to the right service (and nothing else: /internal/* is never reachable)
 * - verifies the JWT and forwards the user id as X-User-Id (any client-sent X-User-Id is dropped)
 * - assigns X-Request-Id for tracing across services
 * - serves the API documentation (Swagger UI) at /api/docs
 */
const fs = require('fs');
const path = require('path');
const cors = require('cors');
const yaml = require('js-yaml');
const swaggerUi = require('swagger-ui-express');
const jwt = require('jsonwebtoken');
const { createProxyMiddleware } = require('http-proxy-middleware');
const { createApp, start } = require('../../../shared/app');
const { unauthorized, notFoundError } = require('../../../shared/errors');
const { log } = require('../../../shared/logger');

const SERVICE = 'api-gateway';
const PORT = Number(process.env.PORT || 8080);
const JWT_SECRET = process.env.JWT_SECRET || 'dev-secret-change-me';

const ACCOUNT_URL = process.env.ACCOUNT_URL || 'http://localhost:3001';
const TUITION_URL = process.env.TUITION_URL || 'http://localhost:3002';
const PAYMENT_URL = process.env.PAYMENT_URL || 'http://localhost:3003';

const routes = [
  { prefix: '/api/auth', target: ACCOUNT_URL, public: true },
  { prefix: '/api/users', target: ACCOUNT_URL },
  { prefix: '/api/tuitions', target: TUITION_URL },
  { prefix: '/api/payments', target: PAYMENT_URL },
];
const matches = (path, prefix) => path === prefix || path.startsWith(prefix + '/');

// Body must stay unparsed so the proxy can stream it to the service.
const app = createApp(SERVICE, { parseJson: false });

app.use(
  cors({
    origin: (process.env.CORS_ORIGIN || 'http://localhost:5173').split(','),
    exposedHeaders: ['x-request-id'],
  }),
);

// API documentation (public): Swagger UI at /api/docs, raw spec at /api/openapi.json
const spec = yaml.load(fs.readFileSync(path.join(__dirname, '../../../docs/openapi.yaml'), 'utf8'));
app.get('/api/openapi.json', (req, res) => res.json(spec));
app.use('/api/docs', swaggerUi.serve, swaggerUi.setup(spec, { customSiteTitle: 'iBanking API' }));

// Authentication
app.use('/api', (req, res, next) => {
  delete req.headers['x-user-id'];
  const route = routes.find((r) => matches(req.originalUrl.split('?')[0], r.prefix));
  if (!route) throw notFoundError('ROUTE_NOT_FOUND', `No route for ${req.method} ${req.originalUrl}`);
  if (route.public) return next();

  const [scheme, token] = (req.get('authorization') || '').split(' ');
  if (scheme !== 'Bearer' || !token) throw unauthorized('UNAUTHENTICATED', 'Missing bearer token');
  try {
    req.headers['x-user-id'] = String(jwt.verify(token, JWT_SECRET).sub);
  } catch {
    throw unauthorized('INVALID_TOKEN', 'Token is invalid or expired');
  }
  next();
});

// Routing: /api/payments/123 -> PAYMENT_URL/payments/123
for (const r of routes) {
  app.use(
    createProxyMiddleware({
      target: r.target,
      changeOrigin: true,
      pathFilter: r.prefix,
      pathRewrite: { '^/api': '' },
      on: {
        error: (err, req, res) => {
          log(SERVICE, 'error', 'proxy error', { requestId: req.id, target: r.target, error: err.message });
          if (res.headersSent) return res.end();
          res.writeHead(503, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              status: 503,
              code: 'SERVICE_UNAVAILABLE',
              message: 'Upstream service is unavailable',
              path: req.originalUrl,
              requestId: req.id,
              timestamp: new Date().toISOString(),
            }),
          );
        },
      },
    }),
  );
}

start(app, SERVICE, PORT);
