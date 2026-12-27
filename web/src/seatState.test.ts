import { describe, expect, it } from 'vitest';
import { applySeatChanges, formatCountdown, indexSeats, type Seat } from './seatState';

const seat = (id: number, version = 0): Seat => ({
  id,
  section: 'S',
  row: 'A',
  number: id,
  x: id,
  y: 0,
  tier: 'A',
  status: 'available',
  version,
});

describe('applySeatChanges', () => {
  it('applies newer versions and ignores stale or unknown ones', () => {
    const seats = indexSeats([seat(1, 2), seat(2)]);
    const next = applySeatChanges(seats, [
      { id: 1, status: 'held', version: 1 },
      { id: 2, status: 'sold', version: 3 },
      { id: 99, status: 'held', version: 1 },
    ]);
    expect(next.get(1)!.status).toBe('available');
    expect(next.get(2)).toMatchObject({ status: 'sold', version: 3 });
    expect(seats.get(2)!.status).toBe('available');
  });

  it('is order-independent', () => {
    const changes = [
      { id: 1, status: 'held' as const, version: 1 },
      { id: 1, status: 'sold' as const, version: 2 },
    ];
    const a = applySeatChanges(indexSeats([seat(1)]), changes);
    const b = applySeatChanges(indexSeats([seat(1)]), [...changes].reverse());
    expect(a.get(1)).toEqual(b.get(1));
    expect(a.get(1)!.status).toBe('sold');
  });

  it('returns the same map when nothing changes', () => {
    const seats = indexSeats([seat(1, 5)]);
    expect(applySeatChanges(seats, [{ id: 1, status: 'held', version: 4 }])).toBe(seats);
  });
});

describe('formatCountdown', () => {
  it('formats minutes and seconds, never negative', () => {
    expect(formatCountdown(125_000)).toBe('2:05');
    expect(formatCountdown(-5)).toBe('0:00');
  });
});

describe('mergeSnapshot', () => {
  it('keeps live updates that are newer than the snapshot', async () => {
    const { mergeSnapshot } = await import('./seatState');
    const live = indexSeats([{ ...seat(1), status: 'sold', version: 4 }, seat(2, 1)]);
    const merged = mergeSnapshot(live, [
      { ...seat(1), status: 'held', version: 3 },
      { ...seat(2), status: 'held', version: 2 },
    ]);
    expect(merged.get(1)).toMatchObject({ status: 'sold', version: 4 });
    expect(merged.get(2)).toMatchObject({ status: 'held', version: 2 });
  });
});
