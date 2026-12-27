import type { CreateEventInput } from './services/events.js';

const inDays = (d: number) => new Date(Date.now() + d * 86_400_000).toISOString();

const tiers = [
  { code: 'PREMIUM', name: 'Premium', priceCents: 18900, feeCents: 1250 },
  { code: 'STANDARD', name: 'Standard', priceCents: 9900, feeCents: 850 },
  { code: 'VALUE', name: 'Value', priceCents: 4900, feeCents: 500 },
];

// Stage sits at (0, 0); seats fan out towards +y.
const sections = [
  { code: 'ORCH', tier: 'PREMIUM', rows: 8, seatsPerRow: 14, rowGrowth: 1, origin: { x: 0, y: 3 } },
  { code: 'LEFT', tier: 'STANDARD', rows: 10, seatsPerRow: 8, origin: { x: -21, y: 5 } },
  { code: 'RIGHT', tier: 'STANDARD', rows: 10, seatsPerRow: 8, origin: { x: 21, y: 5 } },
  { code: 'BALC', tier: 'VALUE', rows: 6, seatsPerRow: 30, rowGrowth: 1, origin: { x: 0, y: 17 } },
];

export const demoEvents: CreateEventInput[] = [
  {
    name: 'The Midnight Orchestra — Live',
    venueName: 'Harbourfront Hall',
    startsAt: inDays(30),
    focal: { x: 0, y: 0 },
    tiers,
    sections,
    settings: { holdTtlSeconds: 300, orderFeeCents: 300, maxSeatsPerOrder: 8 },
  },
  {
    name: 'Stadium Tour On-Sale (waiting room)',
    venueName: 'Harbourfront Hall',
    startsAt: inDays(60),
    focal: { x: 0, y: 0 },
    tiers,
    sections,
    settings: {
      holdTtlSeconds: 180,
      orderFeeCents: 300,
      maxSeatsPerOrder: 4,
      queueEnabled: true,
      admitPerTick: 5,
      maxActiveShoppers: 25,
      admissionWindowSeconds: 300,
    },
  },
];
