import { z } from 'zod';

export const sectionSpecSchema = z.object({
  code: z.string().regex(/^[A-Z0-9-]{1,12}$/, 'section code must be 1-12 chars of A-Z, 0-9 or -'),
  tier: z.string().min(1).max(20),
  rows: z.number().int().min(1).max(60),
  seatsPerRow: z.number().int().min(1).max(80),
  /** Extra seats added on each side of every successive row (fan-shaped sections). */
  rowGrowth: z.number().int().min(0).max(4).default(0),
  origin: z.object({ x: z.number(), y: z.number() }),
  seatSpacing: z.number().positive().default(1),
  rowSpacing: z.number().positive().default(1.2),
});

export type SectionSpec = z.input<typeof sectionSpecSchema>;

export interface GeneratedSeat {
  section: string;
  row: string;
  number: number;
  x: number;
  y: number;
  tier: string;
}

/** Row labels: A..Z, then AA, AB, ... */
export function rowLabel(index: number): string {
  let n = index;
  let label = '';
  do {
    label = String.fromCharCode(65 + (n % 26)) + label;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return label;
}

/**
 * Expand section specs into concrete seats. Rows are centred on the section
 * origin, so a row that grows by `rowGrowth` seats on each side stays
 * symmetric — a fan shape facing the stage at lower y.
 */
export function generateSeats(sections: SectionSpec[]): GeneratedSeat[] {
  const seats: GeneratedSeat[] = [];
  const seen = new Set<string>();
  for (const raw of sections) {
    const s = sectionSpecSchema.parse(raw);
    if (seen.has(s.code)) throw new Error(`duplicate section code ${s.code}`);
    seen.add(s.code);
    for (let r = 0; r < s.rows; r++) {
      const count = s.seatsPerRow + 2 * r * s.rowGrowth;
      const width = (count - 1) * s.seatSpacing;
      for (let i = 0; i < count; i++) {
        seats.push({
          section: s.code,
          row: rowLabel(r),
          number: i + 1,
          x: round(s.origin.x - width / 2 + i * s.seatSpacing),
          y: round(s.origin.y + r * s.rowSpacing),
          tier: s.tier,
        });
      }
    }
  }
  return seats;
}

const round = (v: number) => Math.round(v * 1000) / 1000;
