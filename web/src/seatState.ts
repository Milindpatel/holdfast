export type SeatStatus = 'available' | 'held' | 'sold';

export interface Seat {
  id: number;
  section: string;
  row: string;
  number: number;
  x: number;
  y: number;
  tier: string;
  status: SeatStatus;
  version: number;
}

export interface SeatChange {
  id: number;
  status: SeatStatus;
  version: number;
}

/**
 * Apply live changes to a seat map. Each seat carries a version that the
 * server increments on every transition, so stale or duplicated updates (for
 * example ones buffered while the snapshot was loading) are ignored and
 * updates can be applied in any order.
 */
export function applySeatChanges(seats: Map<number, Seat>, changes: SeatChange[]): Map<number, Seat> {
  let next: Map<number, Seat> | null = null;
  for (const c of changes) {
    const current = (next ?? seats).get(c.id);
    if (!current || c.version <= current.version) continue;
    next ??= new Map(seats);
    next.set(c.id, { ...current, status: c.status, version: c.version });
  }
  return next ?? seats;
}

export function indexSeats(list: Seat[]): Map<number, Seat> {
  return new Map(list.map((s) => [s.id, s]));
}

export function formatCents(cents: number): string {
  return new Intl.NumberFormat('en-CA', { style: 'currency', currency: 'CAD' }).format(cents / 100);
}

export function formatCountdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

/** Merge a fresh snapshot with live state, keeping whichever is newer per seat. */
export function mergeSnapshot(current: Map<number, Seat>, snapshot: Seat[]): Map<number, Seat> {
  const next = new Map<number, Seat>();
  for (const s of snapshot) {
    const live = current.get(s.id);
    next.set(s.id, live && live.version > s.version ? { ...s, status: live.status, version: live.version } : s);
  }
  return next;
}
