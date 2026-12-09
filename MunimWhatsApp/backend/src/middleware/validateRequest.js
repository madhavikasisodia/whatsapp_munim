import { ApiError } from '../utils/ApiError.js';

export function validateRequest(schema, source = 'body') {
  return (req, _res, next) => {
    const result = schema.safeParse(req[source]);
    if (!result.success) {
      return next(new ApiError(400, 'VALIDATION_ERROR', 'Request validation failed.', result.error.issues));
    }
    req.validated = { ...req.validated, [source]: result.data };
    return next();
  };
}
