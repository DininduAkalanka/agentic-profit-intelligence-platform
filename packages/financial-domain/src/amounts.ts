import type { ReviewReason } from '@profitguard/contracts';
import { Decimal } from 'decimal.js';

// Inputs have at most 20 significant digits. Products for the threshold have
// at most 62; sums over <= 1000 lines add at most three more digits.
export const Exact = Decimal.clone({ precision: 100, rounding: Decimal.ROUND_HALF_UP });
export class Review extends Error {
  readonly code: ReviewReason;
  constructor(code: ReviewReason) {
    super(code);
    this.code = code;
  }
}
export function amount(text: string | null, scale: number): Decimal {
  if (text === null) throw new Review('unknown_amount');
  const value = new Exact(text);
  if (value.dp() > scale) throw new Review('invalid_currency_precision');
  return value;
}
export function withinStorageRange(value: Decimal) {
  if (value.abs().gte('100000000000000') || value.dp() > 6) throw new Review('numeric_overflow');
  return value;
}
export function reviewReason(error: unknown) {
  if (error instanceof Review) return error.code;
  throw error;
}
