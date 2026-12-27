export type ChargeResult =
  { outcome: 'succeeded'; chargeId: string } | { outcome: 'declined'; chargeId: string; reason: string };

/** Thrown when the outcome of a charge is unknown (timeout, dropped connection). */
export class PaymentUnknownError extends Error {
  constructor(message = 'payment outcome unknown') {
    super(message);
    this.name = 'PaymentUnknownError';
  }
}

/**
 * The provider contract holdfast relies on. Every call is keyed by our order
 * id, so retries and reconciliation are safe by construction.
 */
export interface PaymentProvider {
  charge(req: { idempotencyKey: string; amountCents: number; token: string }): Promise<ChargeResult>;
  /** What happened to a key, if the provider ever saw it. */
  retrieve(idempotencyKey: string): Promise<ChargeResult | null>;
  /**
   * Make sure a key can never be charged in the future, returning the final
   * outcome. If a charge already succeeded it is returned unchanged.
   */
  voidKey(idempotencyKey: string): Promise<ChargeResult>;
  refund(chargeId: string): Promise<void>;
}
