const { AppError, unauthorized } = require('./errors');

/**
 * Small REST client for service-to-service calls.
 * - forwards X-Request-Id so logs line up across services
 * - 5 s timeout
 * - a downstream error is re-thrown with the same status/code, so e.g. a 409 from
 *   tuition-service surfaces to the client as the same 409
 */
function createClient(baseUrl, targetName) {
  return async function call(method, path, { body, requestId } = {}) {
    let res;
    try {
      res = await fetch(baseUrl + path, {
        method,
        headers: {
          'content-type': 'application/json',
          ...(requestId ? { 'x-request-id': requestId } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(5000),
      });
    } catch (err) {
      throw new AppError(503, 'UPSTREAM_UNAVAILABLE', `${targetName} is unavailable (${err.name})`);
    }

    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = { message: text };
    }
    if (!res.ok) {
      throw new AppError(
        res.status,
        data?.code || 'UPSTREAM_ERROR',
        data?.message || `${targetName} responded ${res.status}`,
        data?.details,
      );
    }
    return data;
  };
}

/** The gateway verifies the JWT and forwards the user id in X-User-Id. Services trust it. */
function currentUserId(req) {
  const id = Number(req.get('x-user-id'));
  if (!Number.isInteger(id) || id <= 0) throw unauthorized('UNAUTHENTICATED', 'Missing authenticated user');
  return id;
}

module.exports = { createClient, currentUserId };
