import type { Tx } from '../db/pool.js';

export type SeatStatus = 'available' | 'held' | 'sold';
export interface SeatChange {
  id: number;
  status: SeatStatus;
  version: number;
}

export const SEAT_CHANNEL = 'seat_changes';
const CODE: Record<SeatStatus, string> = { available: 'a', held: 'h', sold: 's' };
const CHUNK = 200; // keeps each payload well under Postgres' 8000-byte NOTIFY limit

/**
 * Queue seat-change notifications inside the caller's transaction. Postgres
 * delivers NOTIFY only on COMMIT, so listeners never see a change that was
 * rolled back, and every API replica's SSE clients receive it.
 */
export async function notifySeatChanges(tx: Tx, eventId: string, changes: SeatChange[]): Promise<void> {
  for (let i = 0; i < changes.length; i += CHUNK) {
    const payload = JSON.stringify({
      e: eventId,
      c: changes.slice(i, i + CHUNK).map((c) => [c.id, CODE[c.status], c.version]),
    });
    await tx.query('SELECT pg_notify($1, $2)', [SEAT_CHANNEL, payload]);
  }
}

export function decodeSeatChanges(payload: string): { eventId: string; changes: SeatChange[] } | null {
  try {
    const parsed = JSON.parse(payload) as { e: string; c: [number, string, number][] };
    const status = (code: string): SeatStatus => (code === 'h' ? 'held' : code === 's' ? 'sold' : 'available');
    return { eventId: parsed.e, changes: parsed.c.map(([id, s, version]) => ({ id, status: status(s), version })) };
  } catch {
    return null;
  }
}
