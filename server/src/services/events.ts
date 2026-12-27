import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { withTx, type Db } from '../db/pool.js';
import { generateSeats, sectionSpecSchema } from '../domain/layout.js';
import { AppError } from '../errors.js';

export const createEventSchema = z
  .object({
    name: z.string().min(1).max(200),
    venueName: z.string().min(1).max(200),
    startsAt: z.iso.datetime({ offset: true }),
    status: z.enum(['draft', 'on_sale', 'closed']).default('on_sale'),
    focal: z.object({ x: z.number(), y: z.number() }).default({ x: 0, y: 0 }),
    tiers: z
      .array(
        z.object({
          code: z.string().min(1).max(20),
          name: z.string().min(1).max(80),
          priceCents: z.number().int().min(0),
          feeCents: z.number().int().min(0).default(0),
        }),
      )
      .min(1),
    sections: z.array(sectionSpecSchema).min(1).max(40),
    settings: z
      .object({
        holdTtlSeconds: z.number().int().min(10).max(3600).default(420),
        paymentGraceSeconds: z.number().int().min(5).max(900).default(120),
        maxSeatsPerOrder: z.number().int().min(1).max(50).default(8),
        preventOrphans: z.boolean().default(true),
        orderFeeCents: z.number().int().min(0).default(0),
        queueEnabled: z.boolean().default(false),
        admitPerTick: z.number().int().min(1).max(10_000).default(25),
        maxActiveShoppers: z.number().int().min(1).max(100_000).default(200),
        admissionWindowSeconds: z.number().int().min(10).max(7200).default(600),
      })
      .prefault({}),
  })
  .superRefine((v, ctx) => {
    const codes = new Set(v.tiers.map((t) => t.code));
    if (codes.size !== v.tiers.length)
      ctx.addIssue({ code: 'custom', message: 'tier codes must be unique', path: ['tiers'] });
    v.sections.forEach((s, i) => {
      if (!codes.has(s.tier))
        ctx.addIssue({ code: 'custom', message: `unknown tier ${s.tier}`, path: ['sections', i, 'tier'] });
    });
  });

export type CreateEventInput = z.input<typeof createEventSchema>;

export interface EventRow {
  id: string;
  name: string;
  venueName: string;
  startsAt: string;
  status: 'draft' | 'on_sale' | 'closed';
  focal: { x: number; y: number };
  holdTtlSeconds: number;
  paymentGraceSeconds: number;
  maxSeatsPerOrder: number;
  preventOrphans: boolean;
  orderFeeCents: number;
  queueEnabled: boolean;
  admitPerTick: number;
  maxActiveShoppers: number;
  admissionWindowSeconds: number;
}

const EVENT_COLUMNS = `id, name, venue_name AS "venueName", starts_at AS "startsAt", status,
  json_build_object('x', focal_x, 'y', focal_y) AS focal,
  hold_ttl_seconds AS "holdTtlSeconds", payment_grace_seconds AS "paymentGraceSeconds",
  max_seats_per_order AS "maxSeatsPerOrder", prevent_orphans AS "preventOrphans",
  order_fee_cents AS "orderFeeCents", queue_enabled AS "queueEnabled", admit_per_tick AS "admitPerTick",
  max_active_shoppers AS "maxActiveShoppers", admission_window_seconds AS "admissionWindowSeconds"`;

export async function createEvent(db: Db, raw: unknown): Promise<EventRow & { seatCount: number }> {
  const parsed = createEventSchema.safeParse(raw);
  if (!parsed.success) {
    throw new AppError('validation_failed', 'invalid event', { issues: parsed.error.issues });
  }
  const input = parsed.data;
  const seats = generateSeats(input.sections);
  const id = randomUUID();
  const st = input.settings;

  await withTx(db, async (tx) => {
    await tx.query(
      `INSERT INTO events (id, name, venue_name, starts_at, status, focal_x, focal_y, hold_ttl_seconds,
         payment_grace_seconds, max_seats_per_order, prevent_orphans, order_fee_cents, queue_enabled,
         admit_per_tick, max_active_shoppers, admission_window_seconds)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
      [
        id,
        input.name,
        input.venueName,
        input.startsAt,
        input.status,
        input.focal.x,
        input.focal.y,
        st.holdTtlSeconds,
        st.paymentGraceSeconds,
        st.maxSeatsPerOrder,
        st.preventOrphans,
        st.orderFeeCents,
        st.queueEnabled,
        st.admitPerTick,
        st.maxActiveShoppers,
        st.admissionWindowSeconds,
      ],
    );
    const tierIds = new Map<string, string>();
    for (const t of input.tiers) {
      const tierId = randomUUID();
      tierIds.set(t.code, tierId);
      await tx.query(
        'INSERT INTO price_tiers (id, event_id, code, name, price_cents, fee_cents) VALUES ($1,$2,$3,$4,$5,$6)',
        [tierId, id, t.code, t.name, t.priceCents, t.feeCents],
      );
    }
    // One round trip for the whole seat map, however large.
    await tx.query(
      `INSERT INTO seats (event_id, section, row_label, seat_number, x, y, tier_id)
       SELECT $1, * FROM unnest($2::text[], $3::text[], $4::int[], $5::float8[], $6::float8[], $7::uuid[])`,
      [
        id,
        seats.map((s) => s.section),
        seats.map((s) => s.row),
        seats.map((s) => s.number),
        seats.map((s) => s.x),
        seats.map((s) => s.y),
        seats.map((s) => tierIds.get(s.tier)!),
      ],
    );
  });
  return { ...(await getEvent(db, id)), seatCount: seats.length };
}

export async function getEvent(db: Db, id: string): Promise<EventRow> {
  if (!z.uuid().safeParse(id).success) throw new AppError('not_found', 'event not found');
  const { rows } = await db.query<EventRow>(`SELECT ${EVENT_COLUMNS} FROM events WHERE id = $1`, [id]);
  const row = rows[0];
  if (!row) throw new AppError('not_found', 'event not found');
  return { ...row, startsAt: new Date(row.startsAt).toISOString() };
}

export async function listEvents(db: Db) {
  const { rows } = await db.query(
    `SELECT e.id, e.name, e.venue_name AS "venueName", e.starts_at AS "startsAt", e.status,
            e.queue_enabled AS "queueEnabled",
            count(s.*)::int AS "seatCount",
            count(s.*) FILTER (WHERE s.status = 'sold')::int AS "soldCount"
       FROM events e LEFT JOIN seats s ON s.event_id = e.id
      GROUP BY e.id ORDER BY e.starts_at`,
  );
  return rows;
}

export async function getTiers(db: Db, eventId: string) {
  const { rows } = await db.query(
    `SELECT code, name, price_cents AS "priceCents", fee_cents AS "feeCents"
       FROM price_tiers WHERE event_id = $1 ORDER BY price_cents DESC`,
    [eventId],
  );
  return rows as { code: string; name: string; priceCents: number; feeCents: number }[];
}

/** Effective seat state: a held seat whose hold has lapsed is shown as available. */
export const EFFECTIVE_STATUS_SQL = `CASE WHEN s.status = 'held' AND s.held_until < now() THEN 'available' ELSE s.status END`;

export async function getSeatSnapshot(db: Db, eventId: string) {
  await getEvent(db, eventId);
  const { rows } = await db.query(
    `SELECT s.id, s.section, s.row_label AS row, s.seat_number AS number, s.x, s.y, t.code AS tier,
            ${EFFECTIVE_STATUS_SQL} AS status, s.version
       FROM seats s JOIN price_tiers t ON t.id = s.tier_id
      WHERE s.event_id = $1 ORDER BY s.id`,
    [eventId],
  );
  return rows as {
    id: number;
    section: string;
    row: string;
    number: number;
    x: number;
    y: number;
    tier: string;
    status: 'available' | 'held' | 'sold';
    version: number;
  }[];
}

export async function getEventStats(db: Db, eventId: string) {
  await getEvent(db, eventId);
  const { rows } = await db.query(
    `SELECT
       (SELECT count(*) FROM seats s WHERE s.event_id = $1 AND ${EFFECTIVE_STATUS_SQL} = 'available')::int AS available,
       (SELECT count(*) FROM seats s WHERE s.event_id = $1 AND ${EFFECTIVE_STATUS_SQL} = 'held')::int AS held,
       (SELECT count(*) FROM seats s WHERE s.event_id = $1 AND s.status = 'sold')::int AS sold,
       (SELECT count(*) FROM orders WHERE event_id = $1 AND status = 'paid')::int AS "paidOrders",
       (SELECT coalesce(sum(total_cents), 0) FROM orders WHERE event_id = $1 AND status = 'paid')::bigint AS "revenueCents",
       (SELECT count(*) FROM holds WHERE event_id = $1 AND status = 'active' AND expires_at > now())::int AS "activeHolds",
       (SELECT count(*) FROM queue_entries WHERE event_id = $1 AND status = 'waiting')::int AS "queueWaiting",
       (SELECT count(*) FROM queue_entries WHERE event_id = $1 AND status = 'admitted'
                                      AND admission_expires_at > now())::int AS "queueActive"`,
    [eventId],
  );
  return rows[0];
}
