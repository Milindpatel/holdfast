import { existsSync } from 'node:fs';
import path from 'node:path';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import type { Config } from '../config.js';
import type { Db } from '../db/pool.js';
import { AppError } from '../errors.js';
import type { PaymentProvider } from '../payments/provider.js';
import type { SeatFeed } from '../realtime/seatFeed.js';
import { createEvent, getEvent, getEventStats, getSeatSnapshot, getTiers, listEvents } from '../services/events.js';
import { createHold, getHold, releaseHold } from '../services/holds.js';
import { checkout, getOrder } from '../services/orders.js';
import { joinQueue, leaveQueue, queueStatus } from '../services/queue.js';

export interface AppDeps {
  db: Db;
  config: Pick<Config, 'ADMIN_TOKEN' | 'ADMISSION_SECRET' | 'WORKER_INTERVAL_MS' | 'LOG_LEVEL' | 'WEB_DIST'>;
  provider: PaymentProvider;
  feed?: SeatFeed;
  logger?: boolean;
}

const SESSION_RE = /^[A-Za-z0-9_-]{8,64}$/;

function sessionOf(req: FastifyRequest): string {
  const id = req.headers['x-session-id'];
  if (typeof id !== 'string' || !SESSION_RE.test(id)) {
    throw new AppError('unauthorized', 'X-Session-Id header (8-64 chars of [A-Za-z0-9_-]) is required');
  }
  return id;
}

function header(req: FastifyRequest, name: string): string | undefined {
  const v = req.headers[name];
  return typeof v === 'string' ? v : undefined;
}

type IdParams = { id: string };

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const { db, config, provider, feed } = deps;
  const tickSeconds = Math.max(1, Math.round(config.WORKER_INTERVAL_MS / 1000));
  const app = Fastify({
    logger: deps.logger === false ? false : { level: config.LOG_LEVEL },
    bodyLimit: 256 * 1024,
  });

  // Accept bodyless POSTs (e.g. joining the queue) even when clients send a JSON content type.
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    const text = typeof body === 'string' ? body : body.toString('utf8');
    if (text.trim() === '') return done(null, undefined);
    try {
      done(null, JSON.parse(text));
    } catch {
      done(new AppError('validation_failed', 'request body is not valid JSON'), undefined);
    }
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof AppError) {
      return reply.status(err.status).send({ error: { code: err.code, message: err.message, details: err.details } });
    }
    const e = err as { validation?: unknown; statusCode?: number; message?: string };
    if (e.validation || e.statusCode === 400) {
      return reply.status(400).send({ error: { code: 'validation_failed', message: e.message } });
    }
    if (e.statusCode && e.statusCode < 500) {
      return reply.status(e.statusCode).send({ error: { code: 'bad_request', message: e.message } });
    }
    req.log.error({ err }, 'unhandled error');
    return reply.status(500).send({ error: { code: 'internal', message: 'internal server error' } });
  });

  app.get('/healthz', async () => {
    await db.query('SELECT 1');
    return { ok: true };
  });

  // ---- events -------------------------------------------------------------
  app.post('/api/events', async (req, reply) => {
    if (header(req, 'authorization') !== `Bearer ${config.ADMIN_TOKEN}`) {
      throw new AppError('unauthorized', 'admin token required');
    }
    return reply.status(201).send(await createEvent(db, req.body));
  });
  app.get('/api/events', async () => ({ events: await listEvents(db) }));
  app.get<{ Params: IdParams }>('/api/events/:id', async (req) => {
    const event = await getEvent(db, req.params.id);
    return { ...event, tiers: await getTiers(db, event.id) };
  });
  app.get<{ Params: IdParams }>('/api/events/:id/seats', async (req) => ({
    seats: await getSeatSnapshot(db, req.params.id),
  }));
  app.get<{ Params: IdParams }>('/api/events/:id/stats', async (req) => getEventStats(db, req.params.id));

  // ---- waiting room -------------------------------------------------------
  app.post<{ Params: IdParams }>('/api/events/:id/queue', async (req) =>
    joinQueue(db, req.params.id, sessionOf(req), config.ADMISSION_SECRET, tickSeconds),
  );
  app.get<{ Params: IdParams }>('/api/events/:id/queue', async (req) =>
    queueStatus(db, req.params.id, sessionOf(req), config.ADMISSION_SECRET, tickSeconds),
  );
  app.delete<{ Params: IdParams }>('/api/events/:id/queue', async (req, reply) => {
    await leaveQueue(db, req.params.id, sessionOf(req));
    return reply.status(204).send();
  });

  // ---- holds --------------------------------------------------------------
  app.post<{ Params: IdParams }>('/api/events/:id/holds', async (req, reply) => {
    const hold = await createHold(
      db,
      {
        eventId: req.params.id,
        sessionId: sessionOf(req),
        admissionToken: header(req, 'x-admission-token'),
        admissionSecret: config.ADMISSION_SECRET,
      },
      req.body,
    );
    return reply.status(201).send(hold);
  });
  app.get<{ Params: IdParams }>('/api/holds/:id', async (req) => getHold(db, req.params.id, sessionOf(req)));
  app.delete<{ Params: IdParams }>('/api/holds/:id', async (req, reply) => {
    await releaseHold(db, req.params.id, sessionOf(req));
    return reply.status(204).send();
  });

  // ---- orders -------------------------------------------------------------
  app.post<{ Params: IdParams }>('/api/events/:id/orders', async (req, reply) => {
    const key = header(req, 'idempotency-key');
    if (!key) throw new AppError('validation_failed', 'Idempotency-Key header is required');
    await getEvent(db, req.params.id);
    const { order, replayed } = await checkout(
      db,
      provider,
      { eventId: req.params.id, sessionId: sessionOf(req), idempotencyKey: key },
      req.body,
    );
    if (replayed) reply.header('idempotent-replayed', 'true');
    if (order.status === 'failed' && order.failureReason) {
      return reply.status(402).send({
        error: { code: 'payment_declined', message: `payment failed: ${order.failureReason}` },
        order,
      });
    }
    return reply.status(order.status === 'pending' ? 202 : 201).send(order);
  });
  app.get<{ Params: IdParams }>('/api/orders/:id', async (req) => getOrder(db, req.params.id, sessionOf(req)));

  // ---- live seat stream (Server-Sent Events) ------------------------------
  app.get<{ Params: IdParams }>('/api/events/:id/stream', async (req, reply) => {
    if (!feed) throw new AppError('not_found', 'live updates are disabled');
    const event = await getEvent(db, req.params.id);
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    const send = (type: string, data: unknown) => res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
    send('ready', { eventId: event.id });
    const unsubscribe = feed.subscribe(
      event.id,
      (changes) => send('seats', changes),
      () => send('resync', {}),
    );
    const heartbeat = setInterval(() => res.write(': ping\n\n'), 15_000);
    req.raw.on('close', () => {
      clearInterval(heartbeat);
      unsubscribe();
    });
  });

  // ---- static web UI (production build) -----------------------------------
  if (config.WEB_DIST && existsSync(config.WEB_DIST)) {
    await app.register(fastifyStatic, { root: path.resolve(config.WEB_DIST) });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith('/api/')) {
        return reply.status(404).send({ error: { code: 'not_found', message: 'route not found' } });
      }
      return reply.sendFile('index.html');
    });
  }

  return app;
}
