import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '../src/db/pool.js';
import { signAdmission } from '../src/domain/admission.js';
import { AppError } from '../src/errors.js';
import { getSeatSnapshot } from '../src/services/events.js';
import { createHold, getHold, releaseHold } from '../src/services/holds.js';
import { reapExpiredHolds } from '../src/services/reaper.js';
import { expireHold, makeEvent, seatId, session, setupDb } from './helpers/db.js';

const SECRET = 'integration-test-admission-secret';
let db: Db;

beforeEach(async () => {
  db ??= await setupDb();
  await db.query(
    'TRUNCATE order_items, orders, mock_charges, queue_entries, seats, holds, price_tiers, events CASCADE',
  );
});
afterAll(async () => db?.end());

const ctx = (eventId: string, sessionId: string, admissionToken?: string) => ({
  eventId,
  sessionId,
  admissionToken,
  admissionSecret: SECRET,
});

async function expectError(p: Promise<unknown>, code: string) {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(AppError);
  expect((err as AppError).code).toBe(code);
  return err as AppError;
}

describe('holds', () => {
  it('holds explicit seats with a priced quote and a TTL', async () => {
    const event = await makeEvent(db);
    const ids = [await seatId(db, event.id, 'MAIN', 'A', 1), await seatId(db, event.id, 'MAIN', 'A', 2)];
    const hold = await createHold(db, ctx(event.id, session()), { seatIds: ids });
    expect(hold.status).toBe('active');
    expect(hold.seats.map((s) => s.id).sort()).toEqual(ids.sort());
    expect(hold.quote).toEqual({ subtotalCents: 20000, feesCents: 1200, totalCents: 21200 });
    const ttl = (Date.parse(hold.expiresAt) - Date.now()) / 1000;
    expect(ttl).toBeGreaterThan(400);
    expect(ttl).toBeLessThanOrEqual(421);
  });

  it('refuses seats someone else holds, and reports which', async () => {
    const event = await makeEvent(db);
    const a1 = await seatId(db, event.id, 'MAIN', 'A', 1);
    const a2 = await seatId(db, event.id, 'MAIN', 'A', 2);
    await createHold(db, ctx(event.id, session()), { seatIds: [a1, a2] });
    const err = await expectError(
      createHold(db, ctx(event.id, session()), { seatIds: [a2, await seatId(db, event.id, 'MAIN', 'A', 3)] }),
      'seats_unavailable',
    );
    expect(err.details?.seatIds).toEqual([a2]);
  });

  it('rejects selections that strand a single seat', async () => {
    const event = await makeEvent(db);
    const err = await expectError(
      createHold(db, ctx(event.id, session()), {
        seatIds: [await seatId(db, event.id, 'MAIN', 'A', 2), await seatId(db, event.id, 'MAIN', 'A', 3)],
      }),
      'orphan_seat',
    );
    expect(err.details?.orphanSeatNumbers).toEqual([1]);
  });

  it('allows orphans when the event opts out', async () => {
    const event = await makeEvent(db, { settings: { preventOrphans: false } });
    const hold = await createHold(db, ctx(event.id, session()), {
      seatIds: [await seatId(db, event.id, 'MAIN', 'A', 2)],
    });
    expect(hold.seats).toHaveLength(1);
  });

  it('replaces a shopper’s previous hold atomically, keeping shared seats', async () => {
    const event = await makeEvent(db);
    const s = session();
    const ids = await Promise.all([1, 2, 3, 4].map((n) => seatId(db, event.id, 'MAIN', 'A', n)));
    const first = await createHold(db, ctx(event.id, s), { seatIds: [ids[0]!, ids[1]!] });
    const second = await createHold(db, ctx(event.id, s), { seatIds: [ids[0]!, ids[1]!, ids[2]!, ids[3]!] });
    expect((await getHold(db, first.id, s)).status).toBe('released');
    expect(second.seats).toHaveLength(4);
    const snapshot = await getSeatSnapshot(db, event.id);
    expect(snapshot.filter((x) => x.status === 'held')).toHaveLength(4);
  });

  it('lets another shopper take over seats from a lapsed hold before the reaper runs', async () => {
    const event = await makeEvent(db);
    const ids = await Promise.all([1, 2].map((n) => seatId(db, event.id, 'MAIN', 'A', n)));
    const s1 = session();
    const old = await createHold(db, ctx(event.id, s1), { seatIds: ids });
    await expireHold(db, old.id);
    const s2 = session();
    const fresh = await createHold(db, ctx(event.id, s2), { seatIds: ids });
    expect(fresh.seats).toHaveLength(2);
    // The reaper then closes the old hold without touching the new owner's seats.
    expect(await reapExpiredHolds(db)).toBe(1);
    expect((await getHold(db, old.id, s1)).status).toBe('expired');
    expect((await getHold(db, fresh.id, s2)).seats).toHaveLength(2);
  });

  it('releases holds only for their owner', async () => {
    const event = await makeEvent(db);
    const s = session();
    const hold = await createHold(db, ctx(event.id, s), { bestAvailable: { quantity: 2 } });
    await expectError(releaseHold(db, hold.id, session()), 'not_found');
    await releaseHold(db, hold.id, s);
    await expectError(releaseHold(db, hold.id, s), 'hold_not_active');
    expect((await getSeatSnapshot(db, event.id)).every((x) => x.status === 'available')).toBe(true);
  });

  it('enforces per-order limits, sale status and validation', async () => {
    const event = await makeEvent(db, { settings: { maxSeatsPerOrder: 2 } });
    await expectError(createHold(db, ctx(event.id, session()), { bestAvailable: { quantity: 3 } }), 'limit_exceeded');
    await expectError(createHold(db, ctx(event.id, session()), { seatIds: [] }), 'validation_failed');
    await expectError(createHold(db, ctx(event.id, session()), { seatIds: [999999] }), 'not_found');
    const draft = await makeEvent(db, { status: 'draft' });
    await expectError(
      createHold(db, ctx(draft.id, session()), { bestAvailable: { quantity: 1 } }),
      'event_not_on_sale',
    );
  });

  it('picks best available seats closest to the stage, filtered by price', async () => {
    const event = await makeEvent(db);
    const best = await createHold(db, ctx(event.id, session()), { bestAvailable: { quantity: 2 } });
    expect(best.seats.map((s) => `${s.section}${s.row}${s.number}`)).toEqual(['MAINA5', 'MAINA6']);
    const cheap = await createHold(db, ctx(event.id, session()), {
      bestAvailable: { quantity: 3, maxPriceCents: 5000 },
    });
    expect(new Set(cheap.seats.map((s) => s.section))).toEqual(new Set(['REAR']));
    await expectError(createHold(db, ctx(event.id, session()), { bestAvailable: { quantity: 11 } }), 'limit_exceeded');
  });

  it('requires a valid admission token when the waiting room is on', async () => {
    const event = await makeEvent(db, { settings: { queueEnabled: true } });
    const s = session();
    await expectError(createHold(db, ctx(event.id, s), { bestAvailable: { quantity: 1 } }), 'admission_required');
    const otherSession = signAdmission(
      { eventId: event.id, sessionId: session(), exp: Date.now() / 1000 + 60 },
      SECRET,
    );
    await expectError(
      createHold(db, ctx(event.id, s, otherSession), { bestAvailable: { quantity: 1 } }),
      'admission_required',
    );
    const token = signAdmission({ eventId: event.id, sessionId: s, exp: Math.floor(Date.now() / 1000) + 60 }, SECRET);
    expect((await createHold(db, ctx(event.id, s, token), { bestAvailable: { quantity: 1 } })).seats).toHaveLength(1);
  });
});

describe('concurrency', () => {
  it('exactly one of 40 racing shoppers wins the same seats', async () => {
    const event = await makeEvent(db);
    const ids = await Promise.all([3, 4, 5, 6].map((n) => seatId(db, event.id, 'MAIN', 'A', n)));
    const results = await Promise.allSettled(
      Array.from({ length: 40 }, () => createHold(db, ctx(event.id, session()), { seatIds: ids })),
    );
    const won = results.filter((r) => r.status === 'fulfilled');
    expect(won).toHaveLength(1);
    for (const r of results) {
      if (r.status === 'rejected') expect((r.reason as AppError).code).toBe('seats_unavailable');
    }
    const { rows } = await db.query(`SELECT count(DISTINCT hold_id)::int AS n FROM seats WHERE id = ANY($1)`, [ids]);
    expect(rows[0].n).toBe(1);
  });

  it('a best-available stampede never double-holds a seat and sells out cleanly', async () => {
    // 50 seats, 60 shoppers wanting 2 each: at most 25 can succeed.
    const event = await makeEvent(db, {
      sections: [{ code: 'GA', tier: 'A', rows: 5, seatsPerRow: 10, origin: { x: 0, y: 1 } }],
    });
    const results = await Promise.allSettled(
      Array.from({ length: 60 }, () => createHold(db, ctx(event.id, session()), { bestAvailable: { quantity: 2 } })),
    );
    const holds = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
    const seatIds = holds.flatMap((h) => h.seats.map((s) => s.id));
    expect(new Set(seatIds).size).toBe(seatIds.length);
    // Jittered retries spread the herd; random picks can fragment rows a little.
    expect(holds.length).toBeGreaterThanOrEqual(15);
    expect(holds.length).toBeLessThanOrEqual(25);
    for (const r of results) {
      if (r.status === 'rejected') expect(['no_seats_found']).toContain((r.reason as AppError).code);
    }
    const { rows } = await db.query(
      `SELECT count(*)::int AS n FROM seats s JOIN holds h ON h.id = s.hold_id WHERE s.event_id = $1 AND s.status = 'held' AND h.status = 'active'`,
      [event.id],
    );
    expect(rows[0].n).toBe(seatIds.length);
  });

  it('sequential best-available pairs sell a venue out with no stranded seats', async () => {
    const event = await makeEvent(db, {
      sections: [{ code: 'GA', tier: 'A', rows: 5, seatsPerRow: 10, origin: { x: 0, y: 1 } }],
    });
    for (let i = 0; i < 25; i++) await createHold(db, ctx(event.id, session()), { bestAvailable: { quantity: 2 } });
    await expectError(createHold(db, ctx(event.id, session()), { bestAvailable: { quantity: 1 } }), 'no_seats_found');
    expect((await getSeatSnapshot(db, event.id)).every((x) => x.status === 'held')).toBe(true);
  });

  it('overlapping multi-seat holds in opposite orders do not deadlock', async () => {
    const event = await makeEvent(db, { settings: { preventOrphans: false } });
    const ids = await Promise.all([1, 2, 3, 4, 5, 6, 7, 8].map((n) => seatId(db, event.id, 'MAIN', 'A', n)));
    const reversed = [...ids].reverse();
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, (_, i) =>
        createHold(db, ctx(event.id, session()), { seatIds: i % 2 ? ids : reversed }),
      ),
    );
    for (const r of results) if (r.status === 'rejected') expect((r.reason as AppError).code).toBe('seats_unavailable');
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  });
});
