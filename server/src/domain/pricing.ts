export interface PricedSeat {
  seatId: number;
  priceCents: number;
  feeCents: number;
}

export interface OrderQuote {
  lines: PricedSeat[];
  subtotalCents: number;
  feesCents: number;
  totalCents: number;
}

/** All money is integer cents; the order fee is charged once per order. */
export function quoteOrder(seats: PricedSeat[], orderFeeCents: number): OrderQuote {
  if (seats.length === 0) throw new RangeError('an order needs at least one seat');
  for (const s of seats) {
    if (!Number.isInteger(s.priceCents) || !Number.isInteger(s.feeCents) || s.priceCents < 0 || s.feeCents < 0) {
      throw new RangeError(`invalid price for seat ${s.seatId}`);
    }
  }
  const lines = [...seats].sort((a, b) => a.seatId - b.seatId);
  const subtotalCents = lines.reduce((a, s) => a + s.priceCents, 0);
  const feesCents = lines.reduce((a, s) => a + s.feeCents, 0) + orderFeeCents;
  return { lines, subtotalCents, feesCents, totalCents: subtotalCents + feesCents };
}
