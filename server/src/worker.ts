import { loadConfig } from './config.js';
import { createPool, type Db } from './db/pool.js';
import { migrate } from './db/migrate.js';
import type { PaymentProvider } from './payments/provider.js';
import { MockPaymentProvider } from './payments/mockProvider.js';
import { admitTick } from './services/queue.js';
import { reapExpiredHolds } from './services/reaper.js';
import { reconcilePendingOrders } from './services/orders.js';

export interface WorkerTickResult {
  admitted: number;
  expiredHolds: number;
  reconciledOrders: number;
}

export async function runWorkerTick(
  db: Db,
  provider: PaymentProvider,
  reconcileAfterSeconds: number,
): Promise<WorkerTickResult> {
  const expiredHolds = await reapExpiredHolds(db);
  const reconciledOrders = await reconcilePendingOrders(db, provider, reconcileAfterSeconds);
  const admitted = await admitTick(db);
  return { admitted, expiredHolds, reconciledOrders };
}

/** Background loop; returns a stop function that waits for the in-flight tick. */
export function startWorkerLoop(
  db: Db,
  provider: PaymentProvider,
  opts: {
    intervalMs: number;
    reconcileAfterSeconds: number;
    onTick?: (r: WorkerTickResult) => void;
    onError?: (e: unknown) => void;
  },
): () => Promise<void> {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let inflight: Promise<void> = Promise.resolve();
  const loop = () => {
    inflight = runWorkerTick(db, provider, opts.reconcileAfterSeconds)
      .then((r) => opts.onTick?.(r))
      .catch((e) => opts.onError?.(e))
      .finally(() => {
        if (!stopped) timer = setTimeout(loop, opts.intervalMs);
      });
  };
  loop();
  return async () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    await inflight;
  };
}

const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  const config = loadConfig();
  const db = createPool(config.DATABASE_URL, 4);
  await migrate(db);
  const provider = new MockPaymentProvider(db);
  const stop = startWorkerLoop(db, provider, {
    intervalMs: config.WORKER_INTERVAL_MS,
    reconcileAfterSeconds: config.RECONCILE_AFTER_SECONDS,
    onTick: (r) => {
      if (r.admitted || r.expiredHolds || r.reconciledOrders) console.log(JSON.stringify({ msg: 'worker tick', ...r }));
    },
    onError: (e) => console.error('worker tick failed', e),
  });
  console.log(`holdfast worker running every ${config.WORKER_INTERVAL_MS}ms`);
  const shutdown = async () => {
    await stop();
    await db.end();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
