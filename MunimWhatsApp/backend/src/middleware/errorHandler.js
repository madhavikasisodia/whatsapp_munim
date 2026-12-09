import { log } from '../utils/logger.js';

export function notFoundHandler(_req, _res, next) {
  const error = new Error('Route not found.');
  error.status = 404;
  error.code = 'NOT_FOUND';
  next(error);
}

export function errorHandler(error, req, res, _next) {
  const status = Number.isInteger(error.status) ? error.status : 500;
  const code = error.code || 'INTERNAL_ERROR';
  if (status >= 500) log('error', 'Request failed', { method: req.method, path: req.path, error: error.message });
  res.status(status).json({
    error: {
      code,
      message: status >= 500 ? 'An unexpected server error occurred.' : error.message,
      ...(error.details ? { details: error.details } : {})
    }
  });
}
