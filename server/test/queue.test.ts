import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '../src/db/pool.js';
import { verifyAdmission } from '../src/domain/admission.js';
import { MockPaymentProvider } from '../src/payments/mockProvider.js';
import { createHold } from '../src/services/holds.js';
import { checkout } from '../src/services/orders.js';
import { admitTick, joinQueue, leaveQueue, queueStatus } from '../src/services/queue.js';
import { runWorkerTick } from '../src/worker.js';
import { makeEvent, session, setupDb } from './helpers/db.js';

const SECRET = 'integration-test-admission-secret';
let db: Db;

beforeEach(async () => {
  db ??= await setupDb();
  await db.query(
    'TRUNCATE order_items, orders, mock_charges, queue_entries, seats, holds, price_tiers, events CASCADE',
  );
});
afterAll(async () => db?.end());

const queued = (settings = {}) =>
  makeEvent(db, { settings: { queueEnabled: true, admitPerTick: 2, maxActiveShoppers: 3, ...settings } });

describe('waiting room', () => {
  it('reports not_required when the event has no queue', async () => {
    const event = await makeEvent(db);
    expect(await joinQueue(db, event.id, session(), SECRET, 1)).toEqual({ status: 'not_required' });
  });

  it('assigns FIFO positions and is idempotent per shopper', async () => {
    const event = await queued();
    const shoppers = [session(), session(), session()];
    for (const s of shoppers) await joinQueue(db, event.id, s, SECRET, 1);
    await joinQueue(db, event.id, shoppers[0]!, SECRET, 1);
    const positions = await Promise.all(shoppers.map((s) => queueStatus(db, event.id, s, SECRET, 2)));
    expect(positions.map((p) => (p.status === 'waiting' ? p.position : -1))).toEqual([1, 2, 3]);
    expect(positions[2]).toMatchObject({ waitingTotal: 3, estimatedWaitSeconds: 4 });
  });

  it('admits per tick up to the active-shopper cap, with valid tokens', async () => {
    const event = await queued();
    const shoppers = Array.from({ length: 6 }, session);
    for (const s of shoppers) await joinQueue(db, event.id, s, SECRET, 1);
    expect(await admitTick(db)).toBe(2);
    expect(await admitTick(db)).toBe(1); // cap of 3 active reached
    expect(await admitTick(db)).toBe(0);
    const first = await queueStatus(db, event.id, shoppers[0]!, SECRET, 1);
    expect(first.status).toBe('admitted');
    if (first.status !== 'admitted') return;
    expect(verifyAdmission(first.admissionToken, { eventId: event.id, sessionId: shoppers[0]! }, SECRET).ok).toBe(true);
    expect(await queueStatus(db, event.id, shoppers[3]!, SECRET, 1)).toMatchObject({ status: 'waiting', position: 1 });
  });

  it('concurrent admission ticks from many workers never over-admit', async () => {
    const event = await queued({ admitPerTick: 50, maxActiveShoppers: 7 });
    for (let i = 0; i < 20; i++) await joinQueue(db, event.id, session(), SECRET, 1);
    await Promise.all(Array.from({ length: 10 }, () => admitTick(db)));
    await Promise.all(Array.from({ length: 10 }, () => admitTick(db)));
    const { rows } = await db.query(`SELECT count(*)::int AS n FROM queue_entries WHERE status = 'admitted'`);
    expect(rows[0].n).toBe(7);
  });

  it('frees a slot when an admitted shopper completes a purchase', async () => {
    const event = await queued({ admitPerTick: 1, maxActiveShoppers: 1 });
    const [a, b] = [session(), session()];
    await joinQueue(db, event.id, a, SECRET, 1);
    await joinQueue(db, event.id, b, SECRET, 1);
    await admitTick(db);
    const status = await queueStatus(db, event.id, a, SECRET, 1);
    if (status.status !== 'admitted') throw new Error('expected admission');
    const hold = await createHold(
      db,
      { eventId: event.id, sessionId: a, admissionToken: status.admissionToken, admissionSecret: SECRET },
      { bestAvailable: { quantity: 1 } },
    );
    expect(await admitTick(db)).toBe(0);
    await checkout(
      db,
      new MockPaymentProvider(db),
      { eventId: event.id, sessionId: a, idempotencyKey: 'queue-purchase-1' },
      { holdId: hold.id, paymentToken: 'tok_visa' },
    );
    expect(await admitTick(db)).toBe(1);
    expect((await queueStatus(db, event.id, b, SECRET, 1)).status).toBe('admitted');
  });

  it('lets a shopper whose admission lapsed rejoin at the back', async () => {
    const event = await queued({ admitPerTick: 1 });
    const [a, b] = [session(), session()];
    await joinQueue(db, event.id, a, SECRET, 1);
    await admitTick(db);
    await joinQueue(db, event.id, b, SECRET, 1);
    await db.query(
      `UPDATE queue_entries SET admission_expires_at = now() - interval '1 second' WHERE session_id = $1`,
      [a],
    );
    expect((await queueStatus(db, event.id, a, SECRET, 1)).status).toBe('expired');
    expect(await joinQueue(db, event.id, a, SECRET, 1)).toMatchObject({ status: 'waiting', position: 2 });
    await leaveQueue(db, event.id, a);
    expect((await queueStatus(db, event.id, a, SECRET, 1)).status).toBe('not_joined');
  });

  it('runs admission, reaping and reconciliation in one worker tick', async () => {
    const event = await queued();
    await joinQueue(db, event.id, session(), SECRET, 1);
    const r = await runWorkerTick(db, new MockPaymentProvider(db), 30);
    expect(r).toEqual({ admitted: 1, expiredHolds: 0, reconciledOrders: 0 });
  });
});
