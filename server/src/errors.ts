export type ErrorCode =
  | 'validation_failed'
  | 'not_found'
  | 'unauthorized'
  | 'forbidden'
  | 'seats_unavailable'
  | 'orphan_seat'
  | 'no_seats_found'
  | 'hold_expired'
  | 'hold_not_active'
  | 'limit_exceeded'
  | 'admission_required'
  | 'idempotency_mismatch'
  | 'checkout_in_progress'
  | 'payment_declined'
  | 'event_not_on_sale'
  | 'conflict';

const STATUS: Record<ErrorCode, number> = {
  validation_failed: 400,
  not_found: 404,
  unauthorized: 401,
  forbidden: 403,
  seats_unavailable: 409,
  orphan_seat: 422,
  no_seats_found: 409,
  hold_expired: 410,
  hold_not_active: 409,
  limit_exceeded: 422,
  admission_required: 403,
  idempotency_mismatch: 422,
  checkout_in_progress: 409,
  payment_declined: 402,
  event_not_on_sale: 409,
  conflict: 409,
};

export class AppError extends Error {
  readonly status: number;
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'AppError';
    this.status = STATUS[code];
  }
}
