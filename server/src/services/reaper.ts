import type { Db } from '../db/pool.js';
import { withTx } from '../db/pool.js';
import { lockSeats } from './holds.js';
import { notifySeatChanges, type SeatChange } from './notify.js';

/**
 * Expire lapsed holds and return their seats to inventory. SKIP LOCKED lets
 * any number of worker replicas share the work without blocking each other or
 * a shopper who is checking out the same hold. Correctness does not depend on
 * the reaper's timeliness: hold attempts already treat lapsed seats as free.
 */
export async function reapExpiredHolds(db: Db, batchSize = 200): Promise<number> {
  return withTx(db, async (tx) => {
    const { rows } = await tx.query<{ id: string; eventId: string }>(
      `WITH due AS (
         SELECT h.id FROM holds h
          WHERE h.status = 'active' AND h.expires_at < now()
            AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.hold_id = h.id AND o.status = 'pending')
          ORDER BY h.expires_at
          LIMIT $1
            FOR UPDATE SKIP LOCKED)
       UPDATE holds h SET status = 'expired', closed_at = now()
         FROM due WHERE h.id = due.id
       RETURNING h.id, h.event_id AS "eventId"`,
      [batchSize],
    );
    if (rows.length === 0) return 0;
    const ids = rows.map((r) => r.id);
    const seatIds = (
      await tx.query<{ id: number }>(`SELECT id FROM seats WHERE hold_id = ANY($1::uuid[]) AND status = 'held'`, [ids])
    ).rows.map((r) => r.id);
    await lockSeats(tx, seatIds, null);
    const freed = await tx.query<SeatChange & { eventId: string }>(
      `UPDATE seats SET status = 'available', hold_id = NULL, held_until = NULL, version = version + 1
        WHERE hold_id = ANY($1::uuid[]) AND status = 'held'
       RETURNING id, status, version, event_id AS "eventId"`,
      [ids],
    );
    const byEvent = new Map<string, SeatChange[]>();
    for (const { eventId, ...change } of freed.rows) {
      let list = byEvent.get(eventId);
      if (!list) byEvent.set(eventId, (list = []));
      list.push(change);
    }
    for (const [eventId, changes] of byEvent) await notifySeatChanges(tx, eventId, changes);
    return rows.length;
  });
}
