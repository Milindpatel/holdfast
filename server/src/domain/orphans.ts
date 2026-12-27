/**
 * Orphan-seat detection.
 *
 * An orphan is a single free seat left stranded between unavailable seats (or
 * a row edge) *as a result of* a selection. Pre-existing singles never block a
 * purchase — otherwise the last seats in a row could become unsellable through
 * no fault of the buyer.
 */
export interface RowSeat {
  number: number;
  free: boolean;
}

/** Maximal runs of consecutively numbered free seats, as arrays of seat numbers. */
export function freeRuns(row: RowSeat[], taken: ReadonlySet<number> = new Set()): number[][] {
  const sorted = [...row].sort((a, b) => a.number - b.number);
  const runs: number[][] = [];
  let current: number[] = [];
  let prev: number | undefined;
  for (const seat of sorted) {
    const free = seat.free && !taken.has(seat.number);
    const contiguous = prev !== undefined && seat.number === prev + 1;
    if (free && contiguous && current.length > 0) {
      current.push(seat.number);
    } else {
      if (current.length) runs.push(current);
      current = free ? [seat.number] : [];
    }
    prev = seat.number;
  }
  if (current.length) runs.push(current);
  return runs;
}

/** Seat numbers that would become orphans if `selected` were taken from `row`. */
export function orphansCreated(row: RowSeat[], selected: Iterable<number>): number[] {
  const taken = new Set(selected);
  const before = new Map<number, number>();
  for (const run of freeRuns(row)) for (const n of run) before.set(n, run.length);
  const orphans: number[] = [];
  for (const run of freeRuns(row, taken)) {
    const only = run[0];
    if (run.length === 1 && only !== undefined && (before.get(only) ?? 1) > 1) orphans.push(only);
  }
  return orphans;
}
