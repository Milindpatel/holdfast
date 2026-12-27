import { randomUUID } from 'node:crypto';
import { migrate } from '../../src/db/migrate.js';
import { createPool, type Db } from '../../src/db/pool.js';
import { createEvent, type CreateEventInput } from '../../src/services/events.js';

export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/holdfast_test';

export async function setupDb(max = 30): Promise<Db> {
  const db = createPool(TEST_DATABASE_URL, max);
  await migrate(db);
  await db.query(
    'TRUNCATE order_items, orders, mock_charges, queue_entries, seats, holds, price_tiers, events RESTART IDENTITY CASCADE',
  );
  return db;
}

export const session = () => `s_${randomUUID().replaceAll('-', '').slice(0, 16)}`;

export function eventInput(
  overrides: Partial<CreateEventInput> & { settings?: CreateEventInput['settings'] } = {},
): CreateEventInput {
  return {
    name: 'Test Show',
    venueName: 'Test Hall',
    startsAt: new Date(Date.now() + 86_400_000).toISOString(),
    focal: { x: 0, y: 0 },
    tiers: [
      { code: 'A', name: 'Front', priceCents: 10000, feeCents: 500 },
      { code: 'B', name: 'Back', priceCents: 5000, feeCents: 300 },
    ],
    sections: [
      { code: 'MAIN', tier: 'A', rows: 2, seatsPerRow: 10, origin: { x: 0, y: 2 } },
      { code: 'REAR', tier: 'B', rows: 3, seatsPerRow: 10, origin: { x: 0, y: 10 } },
    ],
    ...overrides,
    settings: { orderFeeCents: 200, ...overrides.settings },
  };
}

export async function makeEvent(db: Db, overrides: Parameters<typeof eventInput>[0] = {}) {
  return createEvent(db, eventInput(overrides));
}

export async function seatId(db: Db, eventId: string, section: string, row: string, number: number): Promise<number> {
  const { rows } = await db.query<{ id: number }>(
    'SELECT id FROM seats WHERE event_id = $1 AND section = $2 AND row_label = $3 AND seat_number = $4',
    [eventId, section, row, number],
  );
  if (!rows[0]) throw new Error(`no seat ${section}/${row}/${number}`);
  return rows[0].id;
}

/** Push a hold's expiry into the past to simulate time passing. */
export async function expireHold(db: Db, holdId: string) {
  await db.query(`UPDATE holds SET expires_at = now() - interval '1 second' WHERE id = $1`, [holdId]);
  await db.query(`UPDATE seats SET held_until = now() - interval '1 second' WHERE hold_id = $1 AND status = 'held'`, [
    holdId,
  ]);
}
