import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { withTx, type Db, type Tx } from '../db/pool.js';
import { quoteOrder } from '../domain/pricing.js';
import { AppError } from '../errors.js';
import { PaymentUnknownError, type ChargeResult, type PaymentProvider } from '../payments/provider.js';
import { lockSeats } from './holds.js';
import { notifySeatChanges, type SeatChange } from './notify.js';

export const checkoutSchema = z
  .object({
    holdId: z.uuid(),
    paymentToken: z.string().min(1).max(100),
  })
  .strict();

export interface OrderView {
  id: string;
  eventId: string;
  holdId: string;
  status: 'pending' | 'paid' | 'failed';
  subtotalCents: number;
  feesCents: number;
  totalCents: number;
  paymentRef: string | null;
  failureReason: string | null;
  createdAt: string;
  seats: { id: number; section: string; row: string; number: number; priceCents: number; feeCents: number }[];
}

export interface CheckoutContext {
  eventId: string;
  sessionId: string;
  idempotencyKey: string;
}

export interface CheckoutResult {
  order: OrderView;
  /** True when the response replays an earlier request with the same key. */
  replayed: boolean;
}

const KEY_RE = /^[A-Za-z0-9_.:-]{8,100}$/;

/**
 * Checkout runs in three steps so that no database transaction stays open
 * across the network call to the payment provider:
 *
 *   1. reserve  — validate the hold under lock, price it, insert a pending
 *                 order and extend the hold by the payment grace period;
 *   2. charge   — call the provider, keyed by the order id;
 *   3. finalize — mark seats sold and the order paid, or fail the order.
 *
 * A crash or timeout between 2 and 3 leaves a pending order that the
 * reconciler resolves by asking the provider (see reconcilePendingOrders).
 */
export async function checkout(
  db: Db,
  provider: PaymentProvider,
  ctx: CheckoutContext,
  rawBody: unknown,
): Promise<CheckoutResult> {
  if (!KEY_RE.test(ctx.idempotencyKey)) {
    throw new AppError('validation_failed', 'Idempotency-Key header must be 8-100 chars of [A-Za-z0-9_.:-]');
  }
  const parsed = checkoutSchema.safeParse(rawBody);
  if (!parsed.success)
    throw new AppError('validation_failed', 'invalid checkout request', { issues: parsed.error.issues });
  const body = parsed.data;
  const requestHash = createHash('sha256')
    .update(JSON.stringify([ctx.sessionId, body.holdId, body.paymentToken]))
    .digest('hex');

  const reserved = await reserve(db, ctx, body.holdId, requestHash);
  if (reserved.replay) return { order: reserved.replay, replayed: true };
  const { orderId, totalCents } = reserved;

  let result: ChargeResult;
  try {
    result = await provider.charge({ idempotencyKey: orderId, amountCents: totalCents, token: body.paymentToken });
  } catch (err) {
    if (err instanceof PaymentUnknownError) {
      // Outcome unknown: leave the order pending for the reconciler. The hold's
      // grace period keeps the seats safe meanwhile.
      return { order: await getOrder(db, orderId, ctx.sessionId), replayed: false };
    }
    throw err;
  }
  await finalizeOrder(db, provider, orderId, result);
  return { order: await getOrder(db, orderId, ctx.sessionId), replayed: false };
}

async function reserve(
  db: Db,
  ctx: CheckoutContext,
  holdId: string,
  requestHash: string,
): Promise<
  { replay: OrderView; orderId?: never; totalCents?: never } | { replay?: never; orderId: string; totalCents: number }
> {
  return withTx(db, async (tx) => {
    const existing = await tx.query<{ id: string; requestHash: string; status: string }>(
      `SELECT id, request_hash AS "requestHash", status FROM orders WHERE event_id = $1 AND idempotency_key = $2`,
      [ctx.eventId, ctx.idempotencyKey],
    );
    const prior = existing.rows[0];
    if (prior) {
      if (prior.requestHash !== requestHash) {
        throw new AppError('idempotency_mismatch', 'Idempotency-Key was already used with a different request');
      }
      return { replay: await getOrder(tx, prior.id, ctx.sessionId) };
    }

    const holdRes = await tx.query<{
      sessionId: string;
      eventId: string;
      status: string;
      seatCount: number;
      live: boolean;
      orderFeeCents: number;
      graceSeconds: number;
    }>(
      `SELECT h.session_id AS "sessionId", h.event_id AS "eventId", h.status, h.seat_count AS "seatCount",
              h.expires_at > now() AS live, e.order_fee_cents AS "orderFeeCents", e.payment_grace_seconds AS "graceSeconds"
         FROM holds h JOIN events e ON e.id = h.event_id
        WHERE h.id = $1 FOR UPDATE OF h`,
      [holdId],
    );
    const hold = holdRes.rows[0];
    if (!hold || hold.sessionId !== ctx.sessionId || hold.eventId !== ctx.eventId) {
      throw new AppError('not_found', 'hold not found');
    }
    if (hold.status !== 'active') throw new AppError('hold_not_active', `hold is ${hold.status}`);
    if (!hold.live) throw new AppError('hold_expired', 'hold has expired; please select seats again');

    const seats = await lockSeats(tx, [], holdId);
    const mine = seats.filter((s) => s.holdId === holdId && s.status === 'held');
    if (mine.length !== hold.seatCount) throw new AppError('hold_expired', 'some held seats were released');

    const priced = await tx.query<{ seatId: number; priceCents: number; feeCents: number }>(
      `SELECT s.id AS "seatId", t.price_cents AS "priceCents", t.fee_cents AS "feeCents"
         FROM seats s JOIN price_tiers t ON t.id = s.tier_id WHERE s.hold_id = $1 AND s.status = 'held'`,
      [holdId],
    );
    const quote = quoteOrder(priced.rows, hold.orderFeeCents);
    const orderId = randomUUID();
    try {
      const inserted = await tx.query(
        `INSERT INTO orders (id, event_id, hold_id, session_id, idempotency_key, request_hash, status,
                             subtotal_cents, fees_cents, total_cents)
         VALUES ($1, $2, $3, $4, $5, $6, 'pending', $7, $8, $9)
         ON CONFLICT (event_id, idempotency_key) DO NOTHING`,
        [
          orderId,
          ctx.eventId,
          holdId,
          ctx.sessionId,
          ctx.idempotencyKey,
          requestHash,
          quote.subtotalCents,
          quote.feesCents,
          quote.totalCents,
        ],
      );
      if (inserted.rowCount === 0) throw new AppError('checkout_in_progress', 'a request with this key is in progress');
    } catch (err) {
      if ((err as { code?: string }).code === '23505') {
        throw new AppError('checkout_in_progress', 'a payment for this hold is already in progress');
      }
      throw err;
    }

    // Protect the seats for the duration of the payment.
    await tx.query(
      `WITH h AS (
         UPDATE holds SET expires_at = greatest(expires_at, now() + make_interval(secs => $2))
          WHERE id = $1 RETURNING expires_at)
       UPDATE seats SET held_until = (SELECT expires_at FROM h) WHERE hold_id = $1 AND status = 'held'`,
      [holdId, hold.graceSeconds],
    );
    return { orderId, totalCents: quote.totalCents };
  });
}

/**
 * Apply a provider outcome to a pending order. Idempotent: a non-pending order
 * is left untouched, so the request path and the reconciler can race safely.
 */
export async function finalizeOrder(
  db: Db,
  provider: PaymentProvider,
  orderId: string,
  result: ChargeResult,
): Promise<'paid' | 'failed' | 'noop'> {
  let refundChargeId: string | null = null;
  const outcome = await withTx(db, async (tx) => {
    const { rows } = await tx.query<{ status: string; holdId: string; eventId: string; sessionId: string }>(
      `SELECT status, hold_id AS "holdId", event_id AS "eventId", session_id AS "sessionId"
         FROM orders WHERE id = $1 FOR UPDATE`,
      [orderId],
    );
    const order = rows[0];
    if (!order || order.status !== 'pending') return 'noop' as const;

    if (result.outcome === 'declined') {
      await tx.query(
        `UPDATE orders SET status = 'failed', failure_reason = $2, payment_ref = $3, updated_at = now() WHERE id = $1`,
        [orderId, result.reason, result.chargeId],
      );
      return 'failed' as const;
    }

    const hold = await tx.query<{ seatCount: number; status: string }>(
      `SELECT seat_count AS "seatCount", status FROM holds WHERE id = $1 FOR UPDATE`,
      [order.holdId],
    );
    const seats = await lockSeats(tx, [], order.holdId);
    const mine = seats.filter((s) => s.holdId === order.holdId && s.status === 'held');
    if (hold.rows[0]?.status !== 'active' || mine.length !== hold.rows[0].seatCount) {
      // Money was taken but the seats are gone (payment outlived the grace
      // period). Never oversell: fail the order and refund.
      await tx.query(
        `UPDATE orders SET status = 'failed', failure_reason = 'hold_lost_after_payment', payment_ref = $2,
                           updated_at = now() WHERE id = $1`,
        [orderId, result.chargeId],
      );
      refundChargeId = result.chargeId;
      return 'failed' as const;
    }

    await tx.query(
      `INSERT INTO order_items (order_id, seat_id, price_cents, fee_cents)
       SELECT $1, s.id, t.price_cents, t.fee_cents
         FROM seats s JOIN price_tiers t ON t.id = s.tier_id WHERE s.hold_id = $2 AND s.status = 'held'`,
      [orderId, order.holdId],
    );
    const sold = await tx.query<SeatChange>(
      `UPDATE seats SET status = 'sold', held_until = NULL, version = version + 1
        WHERE hold_id = $1 AND status = 'held' RETURNING id, status, version`,
      [order.holdId],
    );
    await tx.query(`UPDATE holds SET status = 'converted', closed_at = now() WHERE id = $1`, [order.holdId]);
    await tx.query(`UPDATE orders SET status = 'paid', payment_ref = $2, updated_at = now() WHERE id = $1`, [
      orderId,
      result.chargeId,
    ]);
    // Free the shopper's waiting-room slot for the next person in line.
    await tx.query(
      `UPDATE queue_entries SET admission_expires_at = least(admission_expires_at, now())
        WHERE event_id = $1 AND session_id = $2 AND status = 'admitted'`,
      [order.eventId, order.sessionId],
    );
    await notifySeatChanges(tx, order.eventId, sold.rows);
    return 'paid' as const;
  });
  if (refundChargeId) await provider.refund(refundChargeId);
  return outcome;
}

/**
 * Resolve orders stuck in `pending` (process crash or provider timeout).
 * voidKey() makes the provider's answer final, so a late-arriving charge can
 * never succeed after we have decided the order failed.
 */
export async function reconcilePendingOrders(db: Db, provider: PaymentProvider, olderThanSeconds: number, limit = 50) {
  const { rows } = await db.query<{ id: string }>(
    `SELECT id FROM orders WHERE status = 'pending' AND created_at < now() - make_interval(secs => $1)
      ORDER BY created_at LIMIT $2`,
    [olderThanSeconds, limit],
  );
  let resolved = 0;
  for (const { id } of rows) {
    const result = (await provider.retrieve(id)) ?? (await provider.voidKey(id));
    if ((await finalizeOrder(db, provider, id, result)) !== 'noop') resolved++;
  }
  return resolved;
}

export async function getOrder(db: Db | Tx, orderId: string, sessionId: string): Promise<OrderView> {
  if (!z.uuid().safeParse(orderId).success) throw new AppError('not_found', 'order not found');
  const { rows } = await db.query<OrderView & { sessionId: string }>(
    `SELECT id, event_id AS "eventId", hold_id AS "holdId", session_id AS "sessionId", status,
            subtotal_cents AS "subtotalCents", fees_cents AS "feesCents", total_cents AS "totalCents",
            payment_ref AS "paymentRef", failure_reason AS "failureReason", created_at AS "createdAt"
       FROM orders WHERE id = $1`,
    [orderId],
  );
  const row = rows[0];
  if (!row || row.sessionId !== sessionId) throw new AppError('not_found', 'order not found');
  const items = await db.query<OrderView['seats'][number]>(
    `SELECT s.id, s.section, s.row_label AS row, s.seat_number AS number, i.price_cents AS "priceCents",
            i.fee_cents AS "feeCents"
       FROM order_items i JOIN seats s ON s.id = i.seat_id
      WHERE i.order_id = $1 ORDER BY s.section, s.row_label, s.seat_number`,
    [orderId],
  );
  const { sessionId: _omit, ...order } = row;
  void _omit;
  return { ...order, createdAt: new Date(order.createdAt).toISOString(), seats: items.rows };
}
