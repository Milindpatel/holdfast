import { randomUUID } from 'node:crypto';
import type { Db } from '../db/pool.js';
import { PaymentUnknownError, type ChargeResult, type PaymentProvider } from './provider.js';

/**
 * Offline payment provider backed by its own table, standing in for an
 * external ledger. Test tokens:
 *   tok_visa     → succeeds
 *   tok_decline  → declined (card_declined)
 *   tok_timeout  → charge succeeds but the response is "lost" (throws PaymentUnknownError)
 *   tok_slow     → succeeds after a delay
 */
export class MockPaymentProvider implements PaymentProvider {
  constructor(
    private readonly db: Db,
    private readonly slowMs = 300,
  ) {}

  async charge(req: { idempotencyKey: string; amountCents: number; token: string }): Promise<ChargeResult> {
    if (!Number.isInteger(req.amountCents) || req.amountCents < 0) throw new Error('invalid amount');
    const declined = req.token === 'tok_decline';
    if (!['tok_visa', 'tok_decline', 'tok_timeout', 'tok_slow'].includes(req.token)) {
      return this.record(req.idempotencyKey, req.amountCents, 'declined', 'invalid_token');
    }
    if (req.token === 'tok_slow') await new Promise((r) => setTimeout(r, this.slowMs));
    const result = await this.record(
      req.idempotencyKey,
      req.amountCents,
      declined ? 'declined' : 'succeeded',
      declined ? 'card_declined' : null,
    );
    if (req.token === 'tok_timeout') throw new PaymentUnknownError('upstream timeout after charge was accepted');
    return result;
  }

  async retrieve(idempotencyKey: string): Promise<ChargeResult | null> {
    const { rows } = await this.db.query<{
      outcome: 'succeeded' | 'declined';
      chargeId: string;
      reason: string | null;
    }>(
      `SELECT outcome, charge_id AS "chargeId", decline_reason AS reason FROM mock_charges WHERE idempotency_key = $1`,
      [idempotencyKey],
    );
    const row = rows[0];
    if (!row) return null;
    return row.outcome === 'succeeded'
      ? { outcome: 'succeeded', chargeId: row.chargeId }
      : { outcome: 'declined', chargeId: row.chargeId, reason: row.reason ?? 'declined' };
  }

  async voidKey(idempotencyKey: string): Promise<ChargeResult> {
    return this.record(idempotencyKey, 0, 'declined', 'voided');
  }

  async refund(chargeId: string): Promise<void> {
    await this.db.query(`UPDATE mock_charges SET refunded_at = now() WHERE charge_id = $1 AND refunded_at IS NULL`, [
      chargeId,
    ]);
  }

  /** First write for a key wins; later calls replay the stored outcome. */
  private async record(
    key: string,
    amountCents: number,
    outcome: 'succeeded' | 'declined',
    reason: string | null,
  ): Promise<ChargeResult> {
    const prefix = outcome === 'succeeded' ? 'ch' : 'dc';
    await this.db.query(
      `INSERT INTO mock_charges (idempotency_key, amount_cents, outcome, charge_id, decline_reason)
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT (idempotency_key) DO NOTHING`,
      [key, amountCents, outcome, `${prefix}_${randomUUID().replaceAll('-', '').slice(0, 20)}`, reason],
    );
    return (await this.retrieve(key))!;
  }
}
