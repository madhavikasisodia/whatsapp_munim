import { createHash, timingSafeEqual } from 'node:crypto';
import { env } from '../config/env.js';
import { ApiError } from '../utils/ApiError.js';

export function internalAuth(req, _res, next) {
  const supplied = req.get('X-Internal-API-Key') || '';
  const expectedHash = createHash('sha256').update(env.INTERNAL_API_KEY).digest();
  const suppliedHash = createHash('sha256').update(supplied).digest();
  if (!timingSafeEqual(expectedHash, suppliedHash)) {
    return next(new ApiError(401, 'UNAUTHORIZED', 'A valid internal API key is required.'));
  }
  return next();
}
