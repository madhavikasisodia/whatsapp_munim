import { ApiError } from './ApiError.js';

export function validatePaise(value) {
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) {
    throw new ApiError(400, 'INVALID_AMOUNT', 'amount_paise must be a positive integer string.');
  }
  try {
    const parsed = BigInt(value);
    if (parsed > 9_223_372_036_854_775_807n) throw new Error('out of range');
  } catch {
    throw new ApiError(400, 'INVALID_AMOUNT', 'amount_paise is outside the supported range.');
  }
  return value;
}
