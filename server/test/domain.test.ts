import { describe, expect, it } from 'vitest';
import { signAdmission, verifyAdmission } from '../src/domain/admission.js';
import { findBestAvailable, rankBlocks, type CandidateSeat } from '../src/domain/bestAvailable.js';
import { pickCandidate } from '../src/services/holds.js';
import { generateSeats, rowLabel } from '../src/domain/layout.js';
import { freeRuns, orphansCreated } from '../src/domain/orphans.js';
import { quoteOrder } from '../src/domain/pricing.js';
import { decodeSeatChanges } from '../src/services/notify.js';
import { loadConfig } from '../src/config.js';

const row = (pattern: string) => [...pattern].map((c, i) => ({ number: i + 1, free: c === '.' })); // '.' free, 'x' taken

describe('layout', () => {
  it('labels rows A..Z then AA', () => {
    expect([0, 1, 25, 26, 27, 51, 52].map(rowLabel)).toEqual(['A', 'B', 'Z', 'AA', 'AB', 'AZ', 'BA']);
  });

  it('centres rows and grows fan-shaped sections', () => {
    const seats = generateSeats([
      { code: 'F', tier: 'T', rows: 3, seatsPerRow: 4, rowGrowth: 1, origin: { x: 0, y: 0 } },
    ]);
    const counts = ['A', 'B', 'C'].map((r) => seats.filter((s) => s.row === r).length);
    expect(counts).toEqual([4, 6, 8]);
    const rowA = seats.filter((s) => s.row === 'A').map((s) => s.x);
    expect(rowA).toEqual([-1.5, -0.5, 0.5, 1.5]);
    expect(seats.find((s) => s.row === 'C')!.y).toBeCloseTo(2.4);
  });

  it('rejects duplicate section codes and bad specs', () => {
    const s = { code: 'A', tier: 'T', rows: 1, seatsPerRow: 1, origin: { x: 0, y: 0 } };
    expect(() => generateSeats([s, s])).toThrow(/duplicate/);
    expect(() => generateSeats([{ ...s, rows: 0 }])).toThrow();
    expect(() => generateSeats([{ ...s, code: 'lower' }])).toThrow();
  });
});

describe('orphans', () => {
  it('splits rows into free runs, honouring numbering gaps', () => {
    expect(freeRuns(row('..x...'))).toEqual([
      [1, 2],
      [4, 5, 6],
    ]);
    expect(
      freeRuns([
        { number: 1, free: true },
        { number: 3, free: true },
      ]),
    ).toEqual([[1], [3]]);
  });

  it('flags a single seat stranded by the selection', () => {
    expect(orphansCreated(row('......'), [2, 3])).toEqual([1]);
    expect(orphansCreated(row('......'), [1, 2])).toEqual([]);
    expect(orphansCreated(row('x....x'), [2, 3])).toEqual([]);
    expect(orphansCreated(row('x....x'), [3, 4])).toEqual([2, 5]);
  });

  it('does not blame the buyer for pre-existing singles', () => {
    expect(orphansCreated(row('.x....'), [3, 4])).toEqual([]);
    expect(orphansCreated(row('.x...'), [3, 4])).toEqual([5]);
  });
});

describe('best available', () => {
  const seat = (
    id: number,
    rowName: string,
    number: number,
    x: number,
    y: number,
    extra: Partial<CandidateSeat> = {},
  ): CandidateSeat => ({
    id,
    section: 'S',
    row: rowName,
    number,
    x,
    y,
    tierCode: 'A',
    priceCents: 1000,
    free: true,
    ...extra,
  });
  // Two rows of 8; row A is closer to the stage at (0,0).
  const venue = (): CandidateSeat[] => {
    const seats: CandidateSeat[] = [];
    let id = 1;
    for (const [r, y] of [
      ['A', 1],
      ['B', 2],
    ] as const)
      for (let n = 1; n <= 8; n++) seats.push(seat(id++, r, n, n - 4.5, y));
    return seats;
  };

  it('picks the centred block in the closest row', () => {
    const best = findBestAvailable(venue(), { quantity: 2, focal: { x: 0, y: 0 }, preventOrphans: true });
    expect(best).toMatchObject({ row: 'A', seatIds: [4, 5] });
  });

  it('never returns a block with unavailable seats', () => {
    const seats = venue().map((s) => (s.row === 'A' && s.number === 4 ? { ...s, free: false } : s));
    const best = findBestAvailable(seats, { quantity: 3, focal: { x: 0, y: 0 }, preventOrphans: false })!;
    expect(best.seatIds).not.toContain(4);
    expect(best.seatIds).toHaveLength(3);
  });

  it('avoids stranding single seats when orphan prevention is on', () => {
    // Row A free run is seats 1..3 only: picking 2 strands one seat, so row B wins.
    const seats = venue().map((s) => (s.row === 'A' && s.number > 3 ? { ...s, free: false } : s));
    expect(findBestAvailable(seats, { quantity: 2, focal: { x: -3, y: 0 }, preventOrphans: true })!.row).toBe('B');
    expect(findBestAvailable(seats, { quantity: 2, focal: { x: -3, y: 0 }, preventOrphans: false })!.row).toBe('A');
  });

  it('applies price caps, tier and section filters and exclusions', () => {
    const seats = venue().map((s) => (s.row === 'A' ? { ...s, priceCents: 5000, tierCode: 'VIP' } : s));
    const q = { quantity: 2, focal: { x: 0, y: 0 }, preventOrphans: false };
    expect(findBestAvailable(seats, { ...q, maxPriceCents: 1000 })!.row).toBe('B');
    expect(findBestAvailable(seats, { ...q, tierCodes: ['VIP'] })!.row).toBe('A');
    expect(findBestAvailable(seats, { ...q, sections: ['NOPE'] })).toBeNull();
    expect(findBestAvailable(seats, { ...q, exclude: new Set([4]) })!.seatIds).not.toContain(4);
  });

  it('returns null when no contiguous block exists', () => {
    const seats = venue().map((s) => ({ ...s, free: s.number % 2 === 0 }));
    expect(findBestAvailable(seats, { quantity: 2, focal: { x: 0, y: 0 }, preventOrphans: false })).toBeNull();
    expect(() => findBestAvailable(seats, { quantity: 0, focal: { x: 0, y: 0 }, preventOrphans: false })).toThrow();
  });

  it('ranks blocks best-first and caps the list', () => {
    const ranked = rankBlocks(venue(), { quantity: 2, focal: { x: 0, y: 0 }, preventOrphans: false }, 5);
    expect(ranked).toHaveLength(5);
    expect(ranked[0]!.seatIds).toEqual([4, 5]);
    for (let i = 1; i < ranked.length; i++) expect(ranked[i]!.score).toBeGreaterThanOrEqual(ranked[i - 1]!.score);
  });

  it('spreads retries over a widening window of top blocks', () => {
    const ranked = Array.from({ length: 100 }, (_, i) => i);
    expect(pickCandidate(ranked, 1, () => 0.99)).toBe(0);
    expect(pickCandidate(ranked, 2, () => 0.99)).toBe(7);
    expect(pickCandidate(ranked, 3, () => 0.99)).toBe(15);
    expect(pickCandidate([], 3)).toBeUndefined();
  });

  it('is deterministic on ties', () => {
    const seats = venue();
    const a = findBestAvailable(seats, { quantity: 1, focal: { x: 0, y: 0 }, preventOrphans: false });
    const b = findBestAvailable([...seats].reverse(), { quantity: 1, focal: { x: 0, y: 0 }, preventOrphans: false });
    expect(a).toEqual(b);
  });
});

describe('pricing', () => {
  it('sums integer cents with a per-order fee', () => {
    const q = quoteOrder(
      [
        { seatId: 2, priceCents: 1000, feeCents: 150 },
        { seatId: 1, priceCents: 2500, feeCents: 200 },
      ],
      300,
    );
    expect(q).toMatchObject({ subtotalCents: 3500, feesCents: 650, totalCents: 4150 });
    expect(q.lines.map((l) => l.seatId)).toEqual([1, 2]);
  });
  it('rejects empty orders and fractional prices', () => {
    expect(() => quoteOrder([], 0)).toThrow();
    expect(() => quoteOrder([{ seatId: 1, priceCents: 10.5, feeCents: 0 }], 0)).toThrow();
  });
});

describe('admission tokens', () => {
  const secret = 'test-secret-of-sufficient-length';
  const claims = { eventId: 'e1', sessionId: 's1', exp: 2_000 };
  it('round-trips and binds event, session and expiry', () => {
    const t = signAdmission(claims, secret);
    expect(verifyAdmission(t, claims, secret, 1_000)).toEqual({ ok: true, claims });
    expect(verifyAdmission(t, { ...claims, sessionId: 's2' }, secret, 1_000)).toMatchObject({ ok: false });
    expect(verifyAdmission(t, { ...claims, eventId: 'e2' }, secret, 1_000)).toMatchObject({ ok: false });
    expect(verifyAdmission(t, claims, secret, 2_000)).toMatchObject({ ok: false, reason: 'admission expired' });
  });
  it('rejects tampering, wrong secrets and junk', () => {
    const t = signAdmission(claims, secret);
    const [p, s] = t.split('.');
    const forged = Buffer.from(JSON.stringify({ e: 'e1', s: 's1', x: 9_999 })).toString('base64url');
    expect(verifyAdmission(`${forged}.${s}`, claims, secret, 1_000)).toMatchObject({ reason: 'bad signature' });
    expect(verifyAdmission(t, claims, 'another-secret-entirely!!', 1_000)).toMatchObject({ reason: 'bad signature' });
    expect(verifyAdmission(`${p}`, claims, secret)).toMatchObject({ ok: false });
    expect(verifyAdmission(undefined, claims, secret)).toMatchObject({ ok: false });
  });
});

describe('misc', () => {
  it('decodes compact seat-change payloads', () => {
    expect(decodeSeatChanges('{"e":"x","c":[[1,"h",2],[3,"s",4],[5,"a",1]]}')).toEqual({
      eventId: 'x',
      changes: [
        { id: 1, status: 'held', version: 2 },
        { id: 3, status: 'sold', version: 4 },
        { id: 5, status: 'available', version: 1 },
      ],
    });
    expect(decodeSeatChanges('nope')).toBeNull();
  });
  it('validates configuration', () => {
    expect(loadConfig({ PORT: '8080', RUN_WORKER_INLINE: 'true' })).toMatchObject({
      PORT: 8080,
      RUN_WORKER_INLINE: true,
    });
    expect(() => loadConfig({ ADMISSION_SECRET: 'short' })).toThrow(/ADMISSION_SECRET/);
  });
});
