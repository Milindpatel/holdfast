import { loadConfig } from './config.js';
import { migrate } from './db/migrate.js';
import { createPool } from './db/pool.js';
import { demoEvents } from './demoEvents.js';
import { buildApp } from './http/app.js';
import { MockPaymentProvider } from './payments/mockProvider.js';
import { SeatFeed } from './realtime/seatFeed.js';
import { createEvent } from './services/events.js';
import { startWorkerLoop } from './worker.js';

const config = loadConfig();
const db = createPool(config.DATABASE_URL, 20);
await migrate(db);
if (config.SEED_DEMO) {
  const { rows } = await db.query<{ n: number }>('SELECT count(*)::int AS n FROM events');
  if (rows[0]!.n === 0) for (const input of demoEvents) await createEvent(db, input);
}
const provider = new MockPaymentProvider(db);
const feed = new SeatFeed(config.DATABASE_URL);
await feed.start();
const app = await buildApp({ db, config, provider, feed });

const stopWorker = config.RUN_WORKER_INLINE
  ? startWorkerLoop(db, provider, {
      intervalMs: config.WORKER_INTERVAL_MS,
      reconcileAfterSeconds: config.RECONCILE_AFTER_SECONDS,
      onError: (e) => app.log.error({ err: e }, 'worker tick failed'),
    })
  : async () => undefined;

await app.listen({ port: config.PORT, host: config.HOST });

const shutdown = async () => {
  await app.close();
  await stopWorker();
  await feed.stop();
  await db.end();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
