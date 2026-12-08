const { log } = require('./logger');

/**
 * An error that maps directly to an HTTP response.
 * Every service returns errors in the same shape:
 * { status, code, message, details, path, requestId, timestamp }
 */
class AppError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const badRequest = (code, message, details) => new AppError(400, code, message, details);
const unauthorized = (code, message) => new AppError(401, code, message);
const forbidden = (code, message) => new AppError(403, code, message);
const notFoundError = (code, message) => new AppError(404, code, message);
const conflict = (code, message, details) => new AppError(409, code, message, details);
const gone = (code, message) => new AppError(410, code, message);
const unprocessable = (code, message, details) => new AppError(422, code, message, details);

/** Validate `data` against a zod schema, throwing a 400 with per-field details on failure. */
function validate(schema, data) {
  const result = schema.safeParse(data ?? {});
  if (!result.success) {
    const details = result.error.issues.map((i) => ({ field: i.path.join('.') || '(body)', message: i.message }));
    throw badRequest('VALIDATION_ERROR', 'Request data is invalid', details);
  }
  return result.data;
}

function notFound(req, res, next) {
  next(notFoundError('ROUTE_NOT_FOUND', `No route for ${req.method} ${req.path}`));
}

function errorHandler(service) {
  // eslint-disable-next-line no-unused-vars
  return (err, req, res, next) => {
    let status = err.status || err.statusCode || 500;
    let code = err instanceof AppError ? err.code : status < 500 ? 'BAD_REQUEST' : 'INTERNAL_ERROR';
    let message = err.message;

    if (err.type === 'entity.parse.failed') {
      status = 400;
      code = 'INVALID_JSON';
      message = 'Request body is not valid JSON';
    }
    if (status >= 500 && !(err instanceof AppError)) {
      log(service, 'error', 'unhandled error', { requestId: req.id, error: err.message, stack: err.stack });
      message = 'Unexpected server error';
    }

    res.status(status).json({
      status,
      code,
      message,
      details: err.details,
      path: req.originalUrl,
      requestId: req.id,
      timestamp: new Date().toISOString(),
    });
  };
}

module.exports = {
  AppError,
  badRequest,
  unauthorized,
  forbidden,
  notFoundError,
  conflict,
  gone,
  unprocessable,
  validate,
  notFound,
  errorHandler,
};
