# holdfast

holdfast is a ticketing engine for the moment a popular show goes on sale. Thousands of shoppers want the same seats in the same second, and the system must never sell a seat twice, never charge a card without delivering seats, and never strand single seats nobody will buy. It is built in TypeScript on PostgreSQL. Seat holds are leased with deadlock-free row locking and lapse on their own. Best-available seating is a real search with orphan-seat rules. A waiting room hands out HMAC-signed admission tokens. Checkout is idempotent and never holds a transaction open across the payment call, and a reconciler settles payments whose outcome got lost. A React box office shows the seat map changing live over Server-Sent Events.

![Live seat map: green is open, marigold is held by other shoppers, plum is your hold, grey is sold](docs/seat-map.svg)

## Features

- **Oversell-proof seat holds.** Every seat mutation goes through an id-ordered `SELECT … FOR UPDATE`, so racing transactions queue instead of deadlocking. A test fires 40 shoppers at the same four seats: exactly one wins, and the other 39 get a precise `409 seats_unavailable` naming the contested seats.
- **Self-expiring leases.** Each hold has a TTL. Seats from a lapsed hold can be taken over immediately with a single-row predicate on a denormalised `held_until`, so correctness never waits on the reaper. A background reaper uses `SKIP LOCKED` and is safe to run with any number of replicas.
- **Best-available search.** It ranks every window of N adjacent seats by distance from centre stage, with price caps and tier/section filters. Under a stampede, retries pick at random from a widening window of top-ranked blocks, so losers spread out instead of colliding again. That took a 60-shopper herd from 8 to about 20 successful holds out of a theoretical 25.
- **Orphan-seat prevention.** A selection is rejected if it would strand a single seat. Singles that already existed don't block a buyer, so the last seats in a row stay sellable.
- **Waiting room.** Admission is FIFO, with a per-tick admission rate and a cap on concurrent shoppers. A per-event advisory lock lets several workers admit at once without over-admitting. Admission is a short-lived HMAC token bound to event and session, checked on the hot hold path without a database read. A shopper's slot is freed as soon as they buy.
- **Idempotent three-phase checkout.** Phase 1 reserves the hold under lock, prices it and extends it by a payment grace period. Phase 2 charges the provider, keyed by order id. Phase 3 finalises. `Idempotency-Key` replays return the original order, and reusing a key with a different request returns `422`.
- **Payment reconciliation.** Orders left pending (timeout, crash) are resolved by asking the provider. `voidKey` makes "never charged" final, so a late charge can't land after the order failed. If seats were lost while payment was in flight, the order fails and is refunded rather than oversold.
- **Database-enforced invariants.** `order_items.seat_id UNIQUE` (a seat is sold once), a `CHECK` tying seat status to its hold, one active hold per shopper, and one live order per hold.
- **Live seat map.** `NOTIFY` is emitted inside the mutating transaction, so it is delivered only on commit. A single `LISTEN` connection per process fans out to SSE clients. Per-seat versions let the browser apply updates in any order and merge them with a snapshot without losing anything.
- **Offline by default.** The mock payment provider has its own ledger table, and test cards cover approve, decline, timeout-after-charge and slow approval. No API keys are needed anywhere.

## Architecture

```mermaid
flowchart LR
  subgraph Browser
    UI[React box office<br/>seat map + ticket stub]
  end
  subgraph API["API replicas (Fastify)"]
    H[holds service<br/>best-available + orphan rules]
    O[orders service<br/>3-phase checkout]
    Q[waiting room<br/>HMAC admission]
    F[SeatFeed<br/>LISTEN seat_changes]
  end
  subgraph Workers["Worker replicas"]
    R[hold reaper<br/>SKIP LOCKED]
    A[admission ticks<br/>advisory lock]
    C[payment reconciler]
  end
  PG[(PostgreSQL<br/>seats · holds · orders<br/>queue · mock_charges)]
  PAY[[Payment provider<br/>mock, keyed by order id]]

  UI -- REST + X-Session-Id --> H & O & Q
  F -- SSE seat deltas --> UI
  H & O & Q --> PG
  O -- charge --> PAY
  PG -- NOTIFY on commit --> F
  R & A --> PG
  C -- retrieve / voidKey --> PAY
  C --> PG
```

A hold's life cycle:

```mermaid
stateDiagram-v2
  [*] --> active: POST /holds
  active --> released: DELETE /holds/:id or replaced by a new hold
  active --> expired: TTL lapses (reaper), or seats taken over lazily
  active --> converted: payment succeeded (finalize)
  active --> active: payment declined, shopper retries
```

### Code map

| Path                              | What lives there                                                                                     |
| --------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `server/src/domain/`              | Pure logic: seat-map generation, orphan detection, best-available ranking, pricing, admission tokens |
| `server/src/services/holds.ts`    | Lock ordering, hold replacement, lazy takeover of lapsed seats, retry jitter                         |
| `server/src/services/orders.ts`   | Reserve → charge → finalize, idempotency, reconciliation                                             |
| `server/src/services/queue.ts`    | Waiting-room join/position/admission                                                                 |
| `server/src/services/reaper.ts`   | Replica-safe hold expiry                                                                             |
| `server/src/realtime/seatFeed.ts` | LISTEN/NOTIFY → SSE fan-out with reconnect + resync                                                  |
| `server/migrations/001_init.sql`  | Schema and the invariants the database itself enforces                                               |
| `web/src/`                        | React UI; `seatState.ts` holds the versioned, order-independent update logic                         |

## Tech stack

TypeScript 6, Node.js 22, Fastify 5, PostgreSQL 16+ (`pg`), Zod 4, React 19, Vite 8, Vitest 5, ESLint 10 with typescript-eslint, Prettier, Docker Compose and GitHub Actions.

## Quick start

With Docker:

```bash
docker compose up --build        # Postgres, the API + UI, and two worker replicas
open http://localhost:3000       # two demo shows are created on first boot (SEED_DEMO=true)
```

Without Docker (needs a local PostgreSQL):

```bash
npm ci
createdb holdfast && createdb holdfast_test        # or use any Postgres you have
export DATABASE_URL=postgres://postgres:postgres@localhost:5432/holdfast
npm run seed                                       # migrates and creates two demo shows
npm run build -w web
WEB_DIST=../web/dist RUN_WORKER_INLINE=true npm run dev   # API + UI on http://localhost:3000
```

For UI work with hot reload, run `npm run dev -w web` (Vite on :5173, proxying `/api` to :3000).

Simulate an on-sale rush against the running API:

```bash
npm run sim:onsale -w server -- --shoppers 300 --concurrency 60
# picks the last event (the waiting-room show) unless --event <id> is given
```

On the workspace this was built in, 90 concurrent shoppers on the open-sale demo finished in 1.4 s: 81 paid and 9 were declined by test cards, with zero double-sold seats.

### API at a glance

| Method & path                                            | Notes                                                                                                                       |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/events`                                       | Admin (`Authorization: Bearer $ADMIN_TOKEN`); body is tiers + section layout + settings                                     |
| `GET /api/events`, `/api/events/:id`, `/seats`, `/stats` | Browse; seat snapshot includes per-seat `version`                                                                           |
| `GET /api/events/:id/stream`                             | SSE: `ready`, `seats` (`[{id,status,version}]`), `resync`                                                                   |
| `POST/GET/DELETE /api/events/:id/queue`                  | Join, poll (returns `admissionToken` once admitted), leave                                                                  |
| `POST /api/events/:id/holds`                             | `{ "seatIds": [...] }` or `{ "bestAvailable": { "quantity": 2, "maxPriceCents": 10000 } }`; `X-Admission-Token` when queued |
| `GET/DELETE /api/holds/:id`                              | Inspect with quote / release                                                                                                |
| `POST /api/events/:id/orders`                            | `Idempotency-Key` required; `201` paid, `202` pending, `402` declined                                                       |
| `GET /api/orders/:id`                                    | Order with seats                                                                                                            |

Every shopper request carries `X-Session-Id`. Errors share one shape: `{ "error": { "code", "message", "details" } }`.

Test cards: `tok_visa` approves, `tok_decline` declines, `tok_timeout` charges then drops the response (the reconciler settles it), `tok_slow` approves after a delay.

## Testing

```bash
npm run lint        # eslint + prettier --check
npm run typecheck
npm run build
npm test            # server: unit + Postgres integration suites; web: state logic
```

The committed `package-lock.json` pins every transitive version but omits registry URLs and integrity hashes to keep it small; `npm install` restores them.

Integration tests use `TEST_DATABASE_URL` (default `postgres://postgres:postgres@localhost:5432/holdfast_test`) and truncate it between tests. CI runs everything against a Postgres 17 service container and also builds the Docker image.

The suites include the races that matter:

- 40 shoppers racing for the same seats, where exactly one wins
- a 60-shopper best-available stampede, checking that no seat is ever double-held
- overlapping holds requested in opposite seat orders, with no deadlocks
- 10 concurrent checkouts of one hold, producing exactly one charge
- 20 concurrent admission ticks against a cap of 7, admitting exactly 7
- a lost payment response that the reconciler marks paid
- a crash before the charge, after which the order is voided and a late charge is refused
- seats lost during payment, which ends in a refund and zero oversell
- direct SQL that bypasses the app and is rejected by constraints

## Design decisions and trade-offs

- **PostgreSQL is the single source of truth, with no Redis.** Seat inventory needs real transactions and constraints more than raw throughput. Row locks, `SKIP LOCKED`, advisory locks and `LISTEN/NOTIFY` cover holds, workers, admission and fan-out with one dependency. The waiting room is what keeps write load on the seats table bounded during a rush.
- **Lazy expiry plus a reaper.** Holds lapse logically at `held_until`, and the reaper only tidies up. A slow or dead reaper can delay the stats but can never block a sale or cause an oversell.
- **Lock ordering over retries-on-deadlock.** Every path locks seats by primary key, so deadlocks can't happen by construction, which beats detecting and retrying them.
- **Snapshot search, locked commit.** Best-available searches an unlocked snapshot and then rechecks under lock, with retries. Locking the whole venue during search would serialise every buyer.
- **Orphan checks are best-effort under extreme races.** The row snapshot used for the orphan rule is read inside the hold transaction, but neighbouring seats aren't locked, so a perfectly simultaneous neighbour purchase can still strand a seat. Locking whole rows would fix that at a large cost in contention.
- **No transaction across the payment call.** Holding row locks while a card network responds is the classic outage pattern. The grace-period extension protects the seats instead, and the reconciler covers crashes.
- **Admission tokens are stateless.** Verifying an HMAC is cheaper than a queue lookup on every hold request. The cost is that a token stays valid until it expires even after its slot is freed, which is bounded by the admission window.
- **Sessions are anonymous headers.** That's fine for a demo but not authentication. See the roadmap.
- **Strict orphan policy.** Near sell-out it can leave a few seats unsellable by best-available. Relaxing the rule as inventory runs low is on the roadmap.

## Roadmap

- Real authentication: signed shopper sessions and admin roles instead of a header and a static token
- A Stripe adapter for the `PaymentProvider` interface (Payment Intents with idempotency keys, webhook-driven finalisation)
- Pinch-zoom and pan on the seat map, with larger touch targets on phones
- Relaxed orphan rules near sell-out, and split-party seating across adjacent rows
- Prometheus metrics (hold contention, retry counts, queue latency) and a k6 on-sale load profile
- Seat-level price changes (dynamic pricing) with a versioned price snapshot in each hold

## License

MIT © 2026 Milind Patel
