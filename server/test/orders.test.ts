import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '../src/db/pool.js';
import { AppError } from '../src/errors.js';
import { MockPaymentProvider } from '../src/payments/mockProvider.js';
import { getSeatSnapshot } from '../src/services/events.js';
import { createHold, getHold, releaseHold } from '../src/services/holds.js';
import { checkout, getOrder, reconcilePendingOrders } from '../src/services/orders.js';
import { reapExpiredHolds } from '../src/services/reaper.js';
import { expireHold, makeEvent, session, setupDb } from './helpers/db.js';

const SECRET = 'integration-test-admission-secret';
let db: Db;
let provider: MockPaymentProvider;

beforeEach(async () => {
  db ??= await setupDb();
  provider = new MockPaymentProvider(db, 50);
  await db.query(
    'TRUNCATE order_items, orders, mock_charges, queue_entries, seats, holds, price_tiers, events CASCADE',
  );
});
afterAll(async () => db?.end());

let keyCounter = 0;
const key = () => `test-key-${Date.now()}-${keyCounter++}`;

async function heldSeats(quantity = 2, settings = {}) {
  const event = await makeEvent(db, { settings });
  const s = session();
  const hold = await createHold(
    db,
    { eventId: event.id, sessionId: s, admissionSecret: SECRET },
    { bestAvailable: { quantity } },
  );
  return { event, s, hold };
}

const codeOf = async (p: Promise<unknown>) =>
  (
    (await p.then(
      () => null,
      (e) => e,
    )) as AppError | null
  )?.code;

describe('checkout', () => {
  it('sells held seats, records line items and charges the quoted total', async () => {
    const { event, s, hold } = await heldSeats(2);
    const { order, replayed } = await checkout(
      db,
      provider,
      { eventId: event.id, sessionId: s, idempotencyKey: key() },
      { holdId: hold.id, paymentToken: 'tok_visa' },
    );
    expect(replayed).toBe(false);
    expect(order).toMatchObject({ status: 'paid', subtotalCents: 20000, feesCents: 1200, totalCents: 21200 });
    expect(order.paymentRef).toMatch(/^ch_/);
    expect(order.seats).toHaveLength(2);
    expect((await getHold(db, hold.id, s)).status).toBe('converted');
    const sold = (await getSeatSnapshot(db, event.id)).filter((x) => x.status === 'sold');
    expect(sold.map((x) => x.id).sort()).toEqual(hold.seats.map((x) => x.id).sort());
    const charge = await provider.retrieve(order.id);
    expect(charge?.outcome).toBe('succeeded');
  });

  it('replays the same Idempotency-Key without charging twice, and rejects key reuse', async () => {
    const { event, s, hold } = await heldSeats(2);
    const c = { eventId: event.id, sessionId: s, idempotencyKey: key() };
    const first = await checkout(db, provider, c, { holdId: hold.id, paymentToken: 'tok_visa' });
    const again = await checkout(db, provider, c, { holdId: hold.id, paymentToken: 'tok_visa' });
    expect(again.replayed).toBe(true);
    expect(again.order.id).toBe(first.order.id);
    expect(await codeOf(checkout(db, provider, c, { holdId: hold.id, paymentToken: 'tok_decline' }))).toBe(
      'idempotency_mismatch',
    );
    const { rows } = await db.query('SELECT count(*)::int AS n FROM mock_charges');
    expect(rows[0].n).toBe(1);
  });

  it('concurrent checkouts of one hold produce exactly one charge and one paid order', async () => {
    const { event, s, hold } = await heldSeats(2);
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, (_, i) =>
        checkout(
          db,
          provider,
          { eventId: event.id, sessionId: s, idempotencyKey: i % 2 ? 'shared-key-1' : key() },
          { holdId: hold.id, paymentToken: 'tok_visa' },
        ),
      ),
    );
    const paid = await db.query(`SELECT count(*)::int AS n FROM orders WHERE status = 'paid'`);
    expect(paid.rows[0].n).toBe(1);
    const charges = await db.query(`SELECT count(*)::int AS n FROM mock_charges WHERE outcome = 'succeeded'`);
    expect(charges.rows[0].n).toBe(1);
    for (const r of results) {
      if (r.status === 'rejected')
        expect(['checkout_in_progress', 'hold_not_active']).toContain((r.reason as AppError).code);
    }
  });

  it('a declined card fails the order but keeps the hold so the shopper can retry', async () => {
    const { event, s, hold } = await heldSeats(1);
    const c = { eventId: event.id, sessionId: s };
    const declined = await checkout(
      db,
      provider,
      { ...c, idempotencyKey: key() },
      { holdId: hold.id, paymentToken: 'tok_decline' },
    );
    expect(declined.order).toMatchObject({ status: 'failed', failureReason: 'card_declined' });
    expect((await getHold(db, hold.id, s)).status).toBe('active');
    const retry = await checkout(
      db,
      provider,
      { ...c, idempotencyKey: key() },
      { holdId: hold.id, paymentToken: 'tok_visa' },
    );
    expect(retry.order.status).toBe('paid');
  });

  it('refuses expired, foreign and released holds', async () => {
    const { event, s, hold } = await heldSeats(1);
    expect(
      await codeOf(
        checkout(
          db,
          provider,
          { eventId: event.id, sessionId: session(), idempotencyKey: key() },
          { holdId: hold.id, paymentToken: 'tok_visa' },
        ),
      ),
    ).toBe('not_found');
    await expireHold(db, hold.id);
    expect(
      await codeOf(
        checkout(
          db,
          provider,
          { eventId: event.id, sessionId: s, idempotencyKey: key() },
          { holdId: hold.id, paymentToken: 'tok_visa' },
        ),
      ),
    ).toBe('hold_expired');

    const other = await heldSeats(1);
    await releaseHold(db, other.hold.id, other.s);
    expect(
      await codeOf(
        checkout(
          db,
          provider,
          { eventId: other.event.id, sessionId: other.s, idempotencyKey: key() },
          { holdId: other.hold.id, paymentToken: 'tok_visa' },
        ),
      ),
    ).toBe('hold_not_active');
    expect(
      await codeOf(
        checkout(
          db,
          provider,
          { eventId: other.event.id, sessionId: other.s, idempotencyKey: 'bad key!' },
          { holdId: other.hold.id, paymentToken: 'tok_visa' },
        ),
      ),
    ).toBe('validation_failed');
  });

  it('extends the hold during payment so the reaper cannot steal seats mid-charge', async () => {
    const { event, s, hold } = await heldSeats(1, { holdTtlSeconds: 10, paymentGraceSeconds: 300 });
    const { order } = await checkout(
      db,
      provider,
      { eventId: event.id, sessionId: s, idempotencyKey: key() },
      { holdId: hold.id, paymentToken: 'tok_timeout' },
    );
    expect(order.status).toBe('pending');
    const { rows } = await db.query(
      `SELECT expires_at > now() + interval '200 seconds' AS extended FROM holds WHERE id = $1`,
      [hold.id],
    );
    expect(rows[0].extended).toBe(true);
    // Even if the hold lapses, holds with a pending payment are not reaped.
    await db.query(`UPDATE holds SET expires_at = now() - interval '1 second' WHERE id = $1`, [hold.id]);
    expect(await reapExpiredHolds(db)).toBe(0);
  });
});

describe('reconciliation', () => {
  it('completes an order whose payment response was lost', async () => {
    const { event, s, hold } = await heldSeats(2);
    const { order } = await checkout(
      db,
      provider,
      { eventId: event.id, sessionId: s, idempotencyKey: key() },
      { holdId: hold.id, paymentToken: 'tok_timeout' },
    );
    expect(order.status).toBe('pending');
    expect(await reconcilePendingOrders(db, provider, 0)).toBe(1);
    expect((await getOrder(db, order.id, s)).status).toBe('paid');
    expect(await reconcilePendingOrders(db, provider, 0)).toBe(0);
  });

  it('voids and fails an order that crashed before the charge was sent', async () => {
    const { event, s, hold } = await heldSeats(1);
    // Simulate a crash between reserve and charge: a pending order with no charge.
    const { order } = await checkout(
      db,
      provider,
      { eventId: event.id, sessionId: s, idempotencyKey: key() },
      { holdId: hold.id, paymentToken: 'tok_timeout' },
    );
    await db.query('DELETE FROM mock_charges WHERE idempotency_key = $1', [order.id]);
    expect(await reconcilePendingOrders(db, provider, 0)).toBe(1);
    expect(await getOrder(db, order.id, s)).toMatchObject({ status: 'failed', failureReason: 'voided' });
    // A late charge with the same key can no longer succeed.
    const late = await provider.charge({ idempotencyKey: order.id, amountCents: 100, token: 'tok_visa' });
    expect(late.outcome).toBe('declined');
    expect((await getHold(db, hold.id, s)).status).toBe('active');
  });

  it('refunds instead of overselling when the seats were lost during payment', async () => {
    const { event, s, hold } = await heldSeats(1);
    const { order } = await checkout(
      db,
      provider,
      { eventId: event.id, sessionId: s, idempotencyKey: key() },
      { holdId: hold.id, paymentToken: 'tok_timeout' },
    );
    // Grace period elapsed and another shopper took the seat.
    await expireHold(db, hold.id);
    const thief = session();
    await createHold(
      db,
      { eventId: event.id, sessionId: thief, admissionSecret: SECRET },
      { seatIds: hold.seats.map((x) => x.id) },
    );
    expect(await reconcilePendingOrders(db, provider, 0)).toBe(1);
    expect(await getOrder(db, order.id, s)).toMatchObject({
      status: 'failed',
      failureReason: 'hold_lost_after_payment',
    });
    const { rows } = await db.query(
      'SELECT refunded_at IS NOT NULL AS refunded FROM mock_charges WHERE idempotency_key = $1',
      [order.id],
    );
    expect(rows[0].refunded).toBe(true);
    const sold = await db.query(`SELECT count(*)::int AS n FROM seats WHERE event_id = $1 AND status = 'sold'`, [
      event.id,
    ]);
    expect(sold.rows[0].n).toBe(0);
  });
});

describe('database invariants', () => {
  it('a seat can never appear in two orders, even if application checks are bypassed', async () => {
    const { event, s, hold } = await heldSeats(1);
    const { order } = await checkout(
      db,
      provider,
      { eventId: event.id, sessionId: s, idempotencyKey: key() },
      { holdId: hold.id, paymentToken: 'tok_visa' },
    );
    await expect(
      db.query('INSERT INTO order_items (order_id, seat_id, price_cents, fee_cents) VALUES ($1, $2, 1, 1)', [
        order.id,
        hold.seats[0]!.id,
      ]),
    ).rejects.toThrow(/duplicate key/);
    await expect(db.query(`UPDATE seats SET status = 'held' WHERE event_id = $1`, [event.id])).rejects.toThrow(
      /seats_hold_consistency/,
    );
  });
});
