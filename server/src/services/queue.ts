import { randomUUID } from 'node:crypto';
import type { Db } from '../db/pool.js';
import { withTx } from '../db/pool.js';
import { signAdmission } from '../domain/admission.js';
import { AppError } from '../errors.js';
import { getEvent } from './events.js';

export type QueueStatus =
  | { status: 'not_required' }
  | { status: 'waiting'; position: number; waitingTotal: number; estimatedWaitSeconds: number }
  | { status: 'admitted'; admissionToken: string; admissionExpiresAt: string }
  | { status: 'expired' }
  | { status: 'not_joined' };

/**
 * Join the waiting room. Idempotent per shopper; a shopper whose admission
 * lapsed rejoins at the back of the line with a fresh ticket.
 */
export async function joinQueue(db: Db, eventId: string, sessionId: string, secret: string, tickSeconds: number) {
  const event = await getEvent(db, eventId);
  if (!event.queueEnabled) return { status: 'not_required' } as const;
  if (event.status !== 'on_sale') throw new AppError('event_not_on_sale', 'event is not on sale');
  await db.query(
    `INSERT INTO queue_entries (id, event_id, session_id, status) VALUES ($1, $2, $3, 'waiting')
     ON CONFLICT (event_id, session_id) DO UPDATE
       SET status = 'waiting', ticket = nextval(pg_get_serial_sequence('queue_entries', 'ticket')),
           joined_at = now(), admitted_at = NULL, admission_expires_at = NULL
     WHERE queue_entries.status = 'left'
        OR (queue_entries.status = 'admitted' AND queue_entries.admission_expires_at <= now())`,
    [randomUUID(), eventId, sessionId],
  );
  return queueStatus(db, eventId, sessionId, secret, tickSeconds);
}

export async function queueStatus(
  db: Db,
  eventId: string,
  sessionId: string,
  secret: string,
  tickSeconds: number,
): Promise<QueueStatus> {
  const event = await getEvent(db, eventId);
  if (!event.queueEnabled) return { status: 'not_required' };
  const { rows } = await db.query<{ status: string; ticket: number; admissionExpiresAt: Date | null; live: boolean }>(
    `SELECT status, ticket, admission_expires_at AS "admissionExpiresAt", admission_expires_at > now() AS live
       FROM queue_entries WHERE event_id = $1 AND session_id = $2`,
    [eventId, sessionId],
  );
  const entry = rows[0];
  if (!entry || entry.status === 'left') return { status: 'not_joined' };
  if (entry.status === 'admitted') {
    if (!entry.live || !entry.admissionExpiresAt) return { status: 'expired' };
    const exp = Math.floor(entry.admissionExpiresAt.getTime() / 1000);
    return {
      status: 'admitted',
      admissionToken: signAdmission({ eventId, sessionId, exp }, secret),
      admissionExpiresAt: entry.admissionExpiresAt.toISOString(),
    };
  }
  const pos = await db.query<{ ahead: number; total: number }>(
    `SELECT count(*) FILTER (WHERE ticket < $2)::int AS ahead, count(*)::int AS total
       FROM queue_entries WHERE event_id = $1 AND status = 'waiting'`,
    [eventId, entry.ticket],
  );
  const position = pos.rows[0]!.ahead + 1;
  return {
    status: 'waiting',
    position,
    waitingTotal: pos.rows[0]!.total,
    estimatedWaitSeconds: Math.ceil(position / event.admitPerTick) * tickSeconds,
  };
}

export async function leaveQueue(db: Db, eventId: string, sessionId: string) {
  await db.query(`UPDATE queue_entries SET status = 'left' WHERE event_id = $1 AND session_id = $2`, [
    eventId,
    sessionId,
  ]);
}

/**
 * Admit the next shoppers in ticket order, at most `admit_per_tick` per tick
 * and never more than `max_active_shoppers` concurrently. A per-event
 * transaction-scoped advisory lock means several worker replicas can run this
 * at once without over-admitting; losers simply skip the event this tick.
 */
export async function admitTick(db: Db): Promise<number> {
  const events = await db.query<{ id: string }>(`SELECT id FROM events WHERE queue_enabled AND status = 'on_sale'`);
  let admitted = 0;
  for (const { id } of events.rows) {
    admitted += await withTx(db, async (tx) => {
      const lock = await tx.query<{ ok: boolean }>(`SELECT pg_try_advisory_xact_lock(hashtext('admit:' || $1)) AS ok`, [
        id,
      ]);
      if (!lock.rows[0]?.ok) return 0;
      const res = await tx.query(
        `WITH cfg AS (
           SELECT admit_per_tick, max_active_shoppers, admission_window_seconds FROM events WHERE id = $1),
         active AS (
           SELECT count(*)::int AS n FROM queue_entries
            WHERE event_id = $1 AND status = 'admitted' AND admission_expires_at > now()),
         next AS (
           SELECT q.id FROM queue_entries q
            WHERE q.event_id = $1 AND q.status = 'waiting'
            ORDER BY q.ticket
            LIMIT greatest(0, least((SELECT admit_per_tick FROM cfg),
                                    (SELECT max_active_shoppers FROM cfg) - (SELECT n FROM active))))
         UPDATE queue_entries q
            SET status = 'admitted', admitted_at = now(),
                admission_expires_at = now() + make_interval(secs => (SELECT admission_window_seconds FROM cfg))
           FROM next WHERE q.id = next.id`,
        [id],
      );
      return res.rowCount ?? 0;
    });
  }
  return admitted;
}
