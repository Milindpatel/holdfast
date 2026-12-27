import { freeRuns, orphansCreated } from './orphans.js';

export interface CandidateSeat {
  id: number;
  section: string;
  row: string;
  number: number;
  x: number;
  y: number;
  tierCode: string;
  priceCents: number;
  free: boolean;
}

export interface BestAvailableQuery {
  quantity: number;
  focal: { x: number; y: number };
  preventOrphans: boolean;
  maxPriceCents?: number;
  tierCodes?: string[];
  sections?: string[];
  /** Seat ids to treat as unavailable (e.g. lost in a race on a previous attempt). */
  exclude?: ReadonlySet<number>;
}

export interface BestAvailableResult {
  seatIds: number[];
  section: string;
  row: string;
  score: number;
}

/**
 * Rank blocks of `quantity` side-by-side seats, best first.
 *
 * Every window of `quantity` consecutive free seats in every row is a
 * candidate. Candidates are filtered by price/tier/section, rejected if they
 * would strand a single seat (when orphan prevention is on), and scored by the
 * distance from the block's centre to the venue's focal point (centre stage).
 * Ties break on lower total price, then on section/row/number so the result is
 * deterministic. O(seats × quantity + candidates × log limit).
 */
export function rankBlocks(seats: CandidateSeat[], q: BestAvailableQuery, limit = 1): BestAvailableResult[] {
  if (!Number.isInteger(q.quantity) || q.quantity < 1) throw new RangeError('quantity must be a positive integer');
  const tiers = q.tierCodes?.length ? new Set(q.tierCodes) : undefined;
  const sections = q.sections?.length ? new Set(q.sections) : undefined;

  const rows = new Map<string, CandidateSeat[]>();
  for (const seat of seats) {
    const key = `${seat.section}\u0000${seat.row}`;
    let list = rows.get(key);
    if (!list) rows.set(key, (list = []));
    list.push(seat);
  }

  type Ranked = BestAvailableResult & { price: number; sortKey: string };
  const better = (a: Ranked, b: Ranked) =>
    a.score < b.score - 1e-9 ||
    (Math.abs(a.score - b.score) <= 1e-9 && (a.price < b.price || (a.price === b.price && a.sortKey < b.sortKey)));
  const top: Ranked[] = [];

  for (const rowSeats of rows.values()) {
    const first = rowSeats[0];
    if (!first) continue;
    if (sections && !sections.has(first.section)) continue;
    const view = rowSeats.map((s) => ({ number: s.number, free: s.free && !q.exclude?.has(s.id) }));
    const byNumber = new Map(rowSeats.map((s) => [s.number, s]));

    for (const run of freeRuns(view)) {
      for (let start = 0; start + q.quantity <= run.length; start++) {
        const numbers = run.slice(start, start + q.quantity);
        const block = numbers.map((n) => byNumber.get(n)!);
        if (tiers && !block.every((s) => tiers.has(s.tierCode))) continue;
        if (q.maxPriceCents !== undefined && block.some((s) => s.priceCents > q.maxPriceCents!)) continue;
        if (q.preventOrphans && orphansCreated(view, numbers).length > 0) continue;

        const cx = block.reduce((a, s) => a + s.x, 0) / block.length;
        const cy = block.reduce((a, s) => a + s.y, 0) / block.length;
        const candidate: Ranked = {
          seatIds: block.map((s) => s.id),
          section: first.section,
          row: first.row,
          score: Math.hypot(cx - q.focal.x, cy - q.focal.y),
          price: block.reduce((a, s) => a + s.priceCents, 0),
          sortKey: `${first.section}|${first.row.padStart(3, ' ')}|${String(numbers[0]).padStart(4, '0')}`,
        };
        if (top.length === limit && !better(candidate, top[top.length - 1]!)) continue;
        let i = top.length;
        while (i > 0 && better(candidate, top[i - 1]!)) i--;
        top.splice(i, 0, candidate);
        if (top.length > limit) top.pop();
      }
    }
  }
  return top.map(({ seatIds, section, row, score }) => ({
    seatIds,
    section,
    row,
    score: Math.round(score * 1000) / 1000,
  }));
}

/** The single best block, or null if none satisfies the query. */
export function findBestAvailable(seats: CandidateSeat[], q: BestAvailableQuery): BestAvailableResult | null {
  return rankBlocks(seats, q, 1)[0] ?? null;
}
