import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Db } from '../src/db/pool.js';
import { buildApp } from '../src/http/app.js';
import { MockPaymentProvider } from '../src/payments/mockProvider.js';
import { SeatFeed } from '../src/realtime/seatFeed.js';
import { eventInput, session, setupDb, TEST_DATABASE_URL } from './helpers/db.js';

let db: Db;
let app: FastifyInstance;
let feed: SeatFeed;
let base: string;
const ADMIN = 'test-admin-token';

beforeAll(async () => {
  db = await setupDb();
  feed = new SeatFeed(TEST_DATABASE_URL);
  await feed.start();
  app = await buildApp({
    db,
    feed,
    provider: new MockPaymentProvider(db),
    logger: false,
    config: {
      ADMIN_TOKEN: ADMIN,
      ADMISSION_SECRET: 'http-test-admission-secret',
      WORKER_INTERVAL_MS: 1000,
      LOG_LEVEL: 'silent',
    },
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const addr = app.server.address();
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
});
afterAll(async () => {
  await app?.close();
  await feed?.stop();
  await db?.end();
});

async function createEventViaApi(overrides = {}) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/events',
    headers: { authorization: `Bearer ${ADMIN}` },
    payload: eventInput(overrides),
  });
  expect(res.statusCode).toBe(201);
  return res.json() as { id: string; seatCount: number };
}

describe('HTTP API', () => {
  it('protects event creation and validates payloads', async () => {
    expect((await app.inject({ method: 'POST', url: '/api/events', payload: eventInput() })).statusCode).toBe(401);
    const bad = await app.inject({
      method: 'POST',
      url: '/api/events',
      headers: { authorization: `Bearer ${ADMIN}` },
      payload: {
        ...eventInput(),
        sections: [{ code: 'X', tier: 'NOPE', rows: 1, seatsPerRow: 1, origin: { x: 0, y: 0 } }],
      },
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe('validation_failed');
  });

  it('runs the full purchase flow: browse, hold, checkout, replay', async () => {
    const event = await createEventViaApi();
    expect(event.seatCount).toBe(50);
    const s = session();
    const detail = (await app.inject({ url: `/api/events/${event.id}` })).json();
    expect(detail.tiers.map((t: { code: string }) => t.code)).toEqual(['A', 'B']);
    const seats = (await app.inject({ url: `/api/events/${event.id}/seats` })).json().seats;
    expect(seats).toHaveLength(50);

    const holdRes = await app.inject({
      method: 'POST',
      url: `/api/events/${event.id}/holds`,
      headers: { 'x-session-id': s },
      payload: { bestAvailable: { quantity: 2 } },
    });
    expect(holdRes.statusCode).toBe(201);
    const hold = holdRes.json();
    expect(
      (await app.inject({ url: `/api/holds/${hold.id}`, headers: { 'x-session-id': session() } })).statusCode,
    ).toBe(404);

    const headers = { 'x-session-id': s, 'idempotency-key': `http-${randomUUID()}` };
    const order = await app.inject({
      method: 'POST',
      url: `/api/events/${event.id}/orders`,
      headers,
      payload: { holdId: hold.id, paymentToken: 'tok_visa' },
    });
    expect(order.statusCode).toBe(201);
    expect(order.json()).toMatchObject({ status: 'paid', totalCents: 21200 });
    const replay = await app.inject({
      method: 'POST',
      url: `/api/events/${event.id}/orders`,
      headers,
      payload: { holdId: hold.id, paymentToken: 'tok_visa' },
    });
    expect(replay.headers['idempotent-replayed']).toBe('true');
    expect(replay.json().id).toBe(order.json().id);

    const stats = (await app.inject({ url: `/api/events/${event.id}/stats` })).json();
    expect(stats).toMatchObject({ sold: 2, held: 0, available: 48, paidOrders: 1, revenueCents: 21200 });
  });

  it('maps domain errors to status codes', async () => {
    const event = await createEventViaApi();
    const s = session();
    const noSession = await app.inject({
      method: 'POST',
      url: `/api/events/${event.id}/holds`,
      payload: { bestAvailable: { quantity: 1 } },
    });
    expect(noSession.statusCode).toBe(401);
    expect((await app.inject({ url: '/api/events/not-a-uuid' })).statusCode).toBe(404);
    const hold = (
      await app.inject({
        method: 'POST',
        url: `/api/events/${event.id}/holds`,
        headers: { 'x-session-id': s },
        payload: { bestAvailable: { quantity: 1 } },
      })
    ).json();
    const taken = await app.inject({
      method: 'POST',
      url: `/api/events/${event.id}/holds`,
      headers: { 'x-session-id': session() },
      payload: { seatIds: [hold.seats[0].id] },
    });
    expect(taken.statusCode).toBe(409);
    expect(taken.json().error.code).toBe('seats_unavailable');
    const declined = await app.inject({
      method: 'POST',
      url: `/api/events/${event.id}/orders`,
      headers: { 'x-session-id': s, 'idempotency-key': `http-${randomUUID()}` },
      payload: { holdId: hold.id, paymentToken: 'tok_decline' },
    });
    expect(declined.statusCode).toBe(402);
    const missingKey = await app.inject({
      method: 'POST',
      url: `/api/events/${event.id}/orders`,
      headers: { 'x-session-id': s },
      payload: { holdId: hold.id, paymentToken: 'tok_visa' },
    });
    expect(missingKey.statusCode).toBe(400);
    const badJson = await app.inject({
      method: 'POST',
      url: `/api/events/${event.id}/holds`,
      headers: { 'x-session-id': s, 'content-type': 'application/json' },
      payload: '{nope',
    });
    expect(badJson.statusCode).toBe(400);
    expect(badJson.json().error.code).toBe('validation_failed');
    expect(
      (await app.inject({ method: 'DELETE', url: `/api/holds/${hold.id}`, headers: { 'x-session-id': s } })).statusCode,
    ).toBe(204);
  });

  it('gates holds behind the waiting room', async () => {
    const event = await createEventViaApi({ settings: { queueEnabled: true } });
    const s = session();
    const denied = await app.inject({
      method: 'POST',
      url: `/api/events/${event.id}/holds`,
      headers: { 'x-session-id': s },
      payload: { bestAvailable: { quantity: 1 } },
    });
    expect(denied.statusCode).toBe(403);
    const joined = await app.inject({
      method: 'POST',
      url: `/api/events/${event.id}/queue`,
      headers: { 'x-session-id': s, 'content-type': 'application/json' },
    });
    expect(joined.json()).toMatchObject({ status: 'waiting', position: 1 });
  });

  it('streams committed seat changes over SSE', async () => {
    const event = await createEventViaApi();
    const controller = new AbortController();
    const res = await fetch(`${base}/api/events/${event.id}/stream`, { signal: controller.signal });
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const readUntil = async (needle: string) => {
      while (!buffer.includes(needle)) {
        const { value, done } = await reader.read();
        if (done) throw new Error('stream ended');
        buffer += decoder.decode(value);
      }
    };
    await readUntil('event: ready');
    const hold = (
      await app.inject({
        method: 'POST',
        url: `/api/events/${event.id}/holds`,
        headers: { 'x-session-id': session() },
        payload: { bestAvailable: { quantity: 2 } },
      })
    ).json();
    await readUntil('event: seats');
    const line = buffer.split('\n').find((l, i, all) => all[i - 1] === 'event: seats' && l.startsWith('data: '))!;
    const changes = JSON.parse(line.slice(6)) as { id: number; status: string; version: number }[];
    expect(changes.map((c) => c.id).sort()).toEqual(hold.seats.map((x: { id: number }) => x.id).sort());
    expect(changes.every((c) => c.status === 'held' && c.version === 1)).toBe(true);
    controller.abort();
  });
});
