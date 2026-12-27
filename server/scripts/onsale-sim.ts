/**
 * Simulate an on-sale rush against a running API:
 *   npm run sim:onsale -w server -- --event <id> --shoppers 300
 * Every shopper joins the waiting room (if enabled), asks for 1-4 best-available
 * seats and pays (10% with a declining test card). It prints outcome tallies
 * and the event's stats; double sales are impossible by the order_items.seat_id
 * UNIQUE constraint, which you can confirm with
 *   SELECT count(*) - count(DISTINCT seat_id) FROM order_items;
 */
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    api: { type: 'string', default: process.env.API_URL ?? 'http://localhost:3000' },
    event: { type: 'string' },
    shoppers: { type: 'string', default: '200' },
    concurrency: { type: 'string', default: '50' },
  },
});
const api = values.api!;
const total = Number(values.shoppers);
const concurrency = Number(values.concurrency);

async function call(path: string, init: RequestInit & { session: string; token?: string }) {
  const headers: Record<string, string> = { 'x-session-id': init.session };
  if (init.body) headers['content-type'] = 'application/json';
  if (init.token) headers['x-admission-token'] = init.token;
  Object.assign(headers, init.headers as Record<string, string> | undefined);
  const res = await fetch(api + path, { ...init, headers });
  const body = res.status === 204 ? null : await res.json();
  return { status: res.status, body };
}

const eventId =
  values.event ?? ((await (await fetch(`${api}/api/events`)).json()) as { events: { id: string }[] }).events.at(-1)?.id;
if (!eventId) throw new Error('no event found; run npm run seed first');

const tally: Record<string, number> = {};
const bump = (k: string) => (tally[k] = (tally[k] ?? 0) + 1);

async function shopper() {
  const session = `sim_${randomUUID().slice(0, 12)}`;
  let token: string | undefined;
  const q = await call(`/api/events/${eventId}/queue`, { method: 'POST', session });
  if (q.status >= 400) return bump(`queue_${q.body?.error?.code ?? q.status}`);
  if (q.body?.status !== 'not_required') {
    for (let i = 0; i < 600; i++) {
      const s = await call(`/api/events/${eventId}/queue`, { method: 'GET', session });
      if (s.body.status === 'admitted') {
        token = s.body.admissionToken;
        break;
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    if (!token) return bump('gave_up_in_queue');
  }
  const quantity = 1 + Math.floor(Math.random() * 4);
  const hold = await call(`/api/events/${eventId}/holds`, {
    method: 'POST',
    session,
    token,
    body: JSON.stringify({ bestAvailable: { quantity } }),
  });
  if (hold.status !== 201) return bump(`hold_${hold.body.error.code}`);
  const order = await call(`/api/events/${eventId}/orders`, {
    method: 'POST',
    session,
    headers: { 'idempotency-key': `sim-${randomUUID()}` },
    body: JSON.stringify({ holdId: hold.body.id, paymentToken: Math.random() < 0.1 ? 'tok_decline' : 'tok_visa' }),
  });
  bump(order.status === 201 ? 'paid' : `order_${order.body.error?.code ?? order.status}`);
}

const started = Date.now();
let next = 0;
await Promise.all(
  Array.from({ length: concurrency }, async () => {
    while (next < total) {
      next++;
      await shopper();
    }
  }),
);
const stats = await (await fetch(`${api}/api/events/${eventId}/stats`)).json();
console.log(
  JSON.stringify({ eventId, shoppers: total, seconds: (Date.now() - started) / 1000, outcomes: tally, stats }, null, 2),
);
