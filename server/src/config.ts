import { z } from 'zod';

const schema = z.object({
  DATABASE_URL: z.string().default('postgres://postgres:postgres@localhost:5432/holdfast'),
  PORT: z.coerce.number().int().positive().default(3000),
  HOST: z.string().default('0.0.0.0'),
  /** Secret used to sign waiting-room admission tokens. */
  ADMISSION_SECRET: z.string().min(16).default('dev-only-admission-secret-change-me'),
  /** Bearer token required for admin routes (event creation). */
  ADMIN_TOKEN: z.string().min(8).default('dev-admin-token'),
  /** Run the reaper/admission/reconciler loop inside the API process. */
  RUN_WORKER_INLINE: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  WORKER_INTERVAL_MS: z.coerce.number().int().min(50).default(1000),
  /** Pending orders older than this are reconciled against the payment provider. */
  RECONCILE_AFTER_SECONDS: z.coerce.number().int().min(1).default(30),
  PAYMENT_PROVIDER: z.enum(['mock']).default('mock'),
  WEB_DIST: z.string().optional(),
  /** Create the demo shows on boot when the database has no events. */
  SEED_DEMO: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  LOG_LEVEL: z.string().default('info'),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid configuration: ${msg}`);
  }
  return parsed.data;
}
