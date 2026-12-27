import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { withTx, type Db, type Tx } from '../db/pool.js';
import { verifyAdmission } from '../domain/admission.js';
import { rankBlocks, type CandidateSeat } from '../domain/bestAvailable.js';
import { orphansCreated } from '../domain/orphans.js';
import { quoteOrder } from '../domain/pricing.js';
import { AppError } from '../errors.js';
import { getEvent, type EventRow } from './events.js';
import { notifySeatChanges, type SeatChange } from './notify.js';

export const createHoldSchema = z.union([
  z.object({ seatIds: z.array(z.number().int().positive()).min(1).max(50) }).strict(),
  z
    .object({
      bestAvailable: z
        .object({
          quantity: z.number().int().min(1).max(50),
          maxPriceCents: z.number().int().min(0).optional(),
          tiers: z.array(z.string()).max(20).optional(),
          sections: z.array(z.string()).max(40).optional(),
        })
        .strict(),
    })
    .strict(),
]);
export type CreateHoldBody = z.infer<typeof createHoldSchema>;

export interface HoldContext {
  eventId: string;
  sessionId: string;
  admissionToken?: string;
  admissionSecret: string;
}

export interface HoldView {
  id: string;
  eventId: string;
  status: 'active' | 'released' | 'expired' | 'converted';
  expiresAt: string;
  seats: {
    id: number;
    section: string;
    row: string;
    number: number;
    tier: string;
    priceCents: number;
    feeCents: number;
  }[];
  quote: { subtotalCents: number; feesCents: number; totalCents: number };
}

const MAX_BEST_AVAILABLE_ATTEMPTS = 6;

/**
 * Under an on-sale stampede every shopper computes the same "best" block. The
 * first attempt takes the true best; retries pick at random among a widening
 * set of the top-ranked blocks so concurrent losers spread out instead of
 * colliding on the runner-up again.
 */
export function pickCandidate<T>(ranked: T[], attempt: number, random = Math.random): T | undefined {
  if (attempt <= 1 || ranked.length <= 1) return ranked[0];
  const window = Math.min(ranked.length, 2 ** (attempt + 1));
  return ranked[Math.floor(random() * window)];
}

function assertSellable(event: EventRow, ctx: HoldContext, quantity: number) {
  if (event.status !== 'on_sale') throw new AppError('event_not_on_sale', 'event is not on sale');
  if (quantity > event.maxSeatsPerOrder) {
    throw new AppError('limit_exceeded', `at most ${event.maxSeatsPerOrder} seats per order`, {
      max: event.maxSeatsPerOrder,
    });
  }
  if (event.queueEnabled) {
    const check = verifyAdmission(ctx.admissionToken, ctx, ctx.admissionSecret);
    if (!check.ok) throw new AppError('admission_required', `waiting room admission required: ${check.reason}`);
  }
}

/**
 * Place a hold for a shopper, either on explicit seats or on the best
 * available block. A shopper has at most one active hold per event: a new
 * hold atomically replaces the previous one (seats shared by both stay held).
 */
export async function createHold(db: Db, ctx: HoldContext, rawBody: unknown): Promise<HoldView> {
  const parsed = createHoldSchema.safeParse(rawBody);
  if (!parsed.success) throw new AppError('validation_failed', 'invalid hold request', { issues: parsed.error.issues });
  const body = parsed.data;
  const event = await getEvent(db, ctx.eventId);

  if ('seatIds' in body) {
    const ids = [...new Set(body.seatIds)];
    assertSellable(event, ctx, ids.length);
    return holdSeats(db, event, ctx.sessionId, ids);
  }

  const { quantity } = body.bestAvailable;
  assertSellable(event, ctx, quantity);
  const exclude = new Set<number>();
  for (let attempt = 1; attempt <= MAX_BEST_AVAILABLE_ATTEMPTS; attempt++) {
    const candidates = await loadCandidates(db, event.id, ctx.sessionId);
    const ranked = rankBlocks(
      candidates,
      {
        quantity,
        focal: event.focal,
        preventOrphans: event.preventOrphans,
        maxPriceCents: body.bestAvailable.maxPriceCents,
        tierCodes: body.bestAvailable.tiers,
        sections: body.bestAvailable.sections,
        exclude,
      },
      2 ** (MAX_BEST_AVAILABLE_ATTEMPTS + 1),
    );
    const pick = pickCandidate(ranked, attempt);
    if (!pick) throw new AppError('no_seats_found', `no block of ${quantity} adjacent seats matches the request`);
    try {
      return await holdSeats(db, event, ctx.sessionId, pick.seatIds);
    } catch (err) {
      // Another shopper won the race for part of the block. Exclude what we
      // lost and search again over a fresh snapshot.
      if (err instanceof AppError && (err.code === 'seats_unavailable' || err.code === 'orphan_seat')) {
        const lost = (err.details?.seatIds as number[] | undefined) ?? pick.seatIds;
        lost.forEach((id) => exclude.add(id));
        continue;
      }
      throw err;
    }
  }
  throw new AppError('no_seats_found', 'seats are selling fast; no block could be secured, please retry');
}

/** Unlocked snapshot used for searching; correctness is re-checked under row locks in holdSeats. */
async function loadCandidates(db: Db, eventId: string, sessionId: string): Promise<CandidateSeat[]> {
  const { rows } = await db.query<CandidateSeat>(
    `SELECT s.id, s.section, s.row_label AS row, s.seat_number AS number, s.x, s.y,
            t.code AS "tierCode", t.price_cents AS "priceCents",
            (s.status = 'available' OR (s.status = 'held' AND (s.held_until < now() OR h.session_id = $2))) AS free
       FROM seats s
       JOIN price_tiers t ON t.id = s.tier_id
       LEFT JOIN holds h ON h.id = s.hold_id AND h.status = 'active'
      WHERE s.event_id = $1`,
    [eventId, sessionId],
  );
  return rows;
}

interface LockedSeat {
  id: number;
  eventId: string;
  section: string;
  row: string;
  status: string;
  holdId: string | null;
  free: boolean;
}

/**
 * Lock seat rows in primary-key order. Every code path that mutates seats goes
 * through an id-ordered FOR UPDATE, so overlapping transactions queue instead
 * of deadlocking.
 */
async function lockSeats(tx: Tx, ids: number[], ownHoldId: string | null): Promise<LockedSeat[]> {
  const { rows } = await tx.query<LockedSeat>(
    `SELECT id, event_id AS "eventId", section, row_label AS row, status, hold_id AS "holdId",
            (status = 'available'
              OR (status = 'held' AND held_until < now())
              OR (status = 'held' AND hold_id = $2)) AS free
       FROM seats
      WHERE id = ANY($1::bigint[]) OR (hold_id = $2 AND status = 'held')
      ORDER BY id
        FOR UPDATE`,
    [ids, ownHoldId],
  );
  return rows;
}

async function holdSeats(db: Db, event: EventRow, sessionId: string, ids: number[]): Promise<HoldView> {
  const holdId = randomUUID();
  const changes: SeatChange[] = [];
  try {
    await withTx(db, async (tx) => {
      const old = await tx.query<{ id: string }>(
        `SELECT id FROM holds WHERE event_id = $1 AND session_id = $2 AND status = 'active' FOR UPDATE`,
        [event.id, sessionId],
      );
      const oldHoldId = old.rows[0]?.id ?? null;

      const locked = await lockSeats(tx, ids, oldHoldId);
      const byId = new Map(locked.map((s) => [s.id, s]));
      const missing = ids.filter((id) => byId.get(id)?.eventId !== event.id);
      if (missing.length)
        throw new AppError('not_found', 'some seats do not exist for this event', { seatIds: missing });
      const taken = ids.filter((id) => !byId.get(id)!.free);
      if (taken.length) throw new AppError('seats_unavailable', 'some seats were just taken', { seatIds: taken });

      if (event.preventOrphans) await assertNoOrphans(tx, event.id, oldHoldId, ids);

      if (oldHoldId) {
        await tx.query(`UPDATE holds SET status = 'released', closed_at = now() WHERE id = $1`, [oldHoldId]);
        const released = await tx.query<SeatChange>(
          `UPDATE seats SET status = 'available', hold_id = NULL, held_until = NULL, version = version + 1
            WHERE hold_id = $1 AND status = 'held' AND NOT (id = ANY($2::bigint[]))
           RETURNING id, status, version`,
          [oldHoldId, ids],
        );
        changes.push(...released.rows);
      }

      const { rows } = await tx.query<{ expiresAt: Date }>(
        `INSERT INTO holds (id, event_id, session_id, status, seat_count, expires_at)
         VALUES ($1, $2, $3, 'active', $4, now() + make_interval(secs => $5))
         RETURNING expires_at AS "expiresAt"`,
        [holdId, event.id, sessionId, ids.length, event.holdTtlSeconds],
      );
      const held = await tx.query<SeatChange>(
        `UPDATE seats SET status = 'held', hold_id = $1, held_until = $2, version = version + 1
          WHERE id = ANY($3::bigint[])
         RETURNING id, status, version`,
        [holdId, rows[0]!.expiresAt, ids],
      );
      changes.push(...held.rows);
      await notifySeatChanges(tx, event.id, changes);
    });
  } catch (err) {
    // Two concurrent requests from the same shopper both tried to create "the" active hold.
    if ((err as { code?: string }).code === '23505') {
      throw new AppError('conflict', 'another hold request for this session is in progress');
    }
    throw err;
  }
  return getHold(db, holdId, sessionId);
}

/** Reject selections that would strand a single seat. Uses a consistent snapshot of the affected rows. */
async function assertNoOrphans(tx: Tx, eventId: string, oldHoldId: string | null, ids: number[]) {
  const { rows } = await tx.query<{ id: number; section: string; row: string; number: number; free: boolean }>(
    `SELECT s.id, s.section, s.row_label AS row, s.seat_number AS number,
            (s.status = 'available'
              OR (s.status = 'held' AND s.held_until < now())
              OR (s.status = 'held' AND s.hold_id = $3)
              OR s.id = ANY($2::bigint[])) AS free
       FROM seats s
      WHERE s.event_id = $1
        AND (s.section, s.row_label) IN (SELECT section, row_label FROM seats WHERE id = ANY($2::bigint[]))`,
    [eventId, ids, oldHoldId],
  );
  const selected = new Set(ids);
  const rowsByKey = new Map<string, typeof rows>();
  for (const r of rows) {
    const key = `${r.section}/${r.row}`;
    let list = rowsByKey.get(key);
    if (!list) rowsByKey.set(key, (list = []));
    list.push(r);
  }
  for (const [key, rowSeats] of rowsByKey) {
    const picked = rowSeats.filter((s) => selected.has(s.id)).map((s) => s.number);
    const orphans = orphansCreated(rowSeats, picked);
    if (orphans.length) {
      throw new AppError('orphan_seat', `selection would leave a single seat stranded in ${key}`, {
        row: key,
        orphanSeatNumbers: orphans,
        seatIds: rowSeats.filter((s) => selected.has(s.id)).map((s) => s.id),
      });
    }
  }
}

export async function getHold(db: Db, holdId: string, sessionId: string): Promise<HoldView> {
  if (!z.uuid().safeParse(holdId).success) throw new AppError('not_found', 'hold not found');
  const { rows } = await db.query<{
    id: string;
    eventId: string;
    sessionId: string;
    status: HoldView['status'];
    expiresAt: Date;
    orderFeeCents: number;
  }>(
    `SELECT h.id, h.event_id AS "eventId", h.session_id AS "sessionId",
            CASE WHEN h.status = 'active' AND h.expires_at < now() THEN 'expired' ELSE h.status END AS status,
            h.expires_at AS "expiresAt", e.order_fee_cents AS "orderFeeCents"
       FROM holds h JOIN events e ON e.id = h.event_id WHERE h.id = $1`,
    [holdId],
  );
  const hold = rows[0];
  if (!hold || hold.sessionId !== sessionId) throw new AppError('not_found', 'hold not found');
  const seats = await db.query<HoldView['seats'][number]>(
    `SELECT s.id, s.section, s.row_label AS row, s.seat_number AS number, t.code AS tier,
            t.price_cents AS "priceCents", t.fee_cents AS "feeCents"
       FROM seats s JOIN price_tiers t ON t.id = s.tier_id
      WHERE s.hold_id = $1 ORDER BY s.section, s.row_label, s.seat_number`,
    [holdId],
  );
  const quote = seats.rows.length
    ? quoteOrder(
        seats.rows.map((s) => ({ seatId: s.id, priceCents: s.priceCents, feeCents: s.feeCents })),
        hold.orderFeeCents,
      )
    : { subtotalCents: 0, feesCents: 0, totalCents: 0 };
  return {
    id: hold.id,
    eventId: hold.eventId,
    status: hold.status,
    expiresAt: new Date(hold.expiresAt).toISOString(),
    seats: seats.rows,
    quote: { subtotalCents: quote.subtotalCents, feesCents: quote.feesCents, totalCents: quote.totalCents },
  };
}

export async function releaseHold(db: Db, holdId: string, sessionId: string): Promise<void> {
  if (!z.uuid().safeParse(holdId).success) throw new AppError('not_found', 'hold not found');
  await withTx(db, async (tx) => {
    const { rows } = await tx.query<{ eventId: string; sessionId: string; status: string }>(
      `SELECT event_id AS "eventId", session_id AS "sessionId", status FROM holds WHERE id = $1 FOR UPDATE`,
      [holdId],
    );
    const hold = rows[0];
    if (!hold || hold.sessionId !== sessionId) throw new AppError('not_found', 'hold not found');
    if (hold.status !== 'active') throw new AppError('hold_not_active', `hold is ${hold.status}`);
    const pending = await tx.query(`SELECT 1 FROM orders WHERE hold_id = $1 AND status = 'pending'`, [holdId]);
    if (pending.rowCount) throw new AppError('checkout_in_progress', 'a payment for this hold is in progress');

    await lockSeats(tx, [], holdId);
    await tx.query(`UPDATE holds SET status = 'released', closed_at = now() WHERE id = $1`, [holdId]);
    const freed = await tx.query<SeatChange>(
      `UPDATE seats SET status = 'available', hold_id = NULL, held_until = NULL, version = version + 1
        WHERE hold_id = $1 AND status = 'held' RETURNING id, status, version`,
      [holdId],
    );
    await notifySeatChanges(tx, hold.eventId, freed.rows);
  });
}

export { lockSeats };
