-- holdfast schema v1
-- Invariants enforced by the database, not only by application code:
--   * a seat is sold at most once                (order_items.seat_id UNIQUE)
--   * a held seat always points at its hold       (seats_hold_consistency CHECK)
--   * one checkout per hold, one order per key    (orders UNIQUE constraints)

CREATE TABLE events (
  id                   uuid PRIMARY KEY,
  name                 text        NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  venue_name           text        NOT NULL,
  starts_at            timestamptz NOT NULL,
  status               text        NOT NULL DEFAULT 'on_sale' CHECK (status IN ('draft', 'on_sale', 'closed')),
  focal_x              double precision NOT NULL DEFAULT 0,
  focal_y              double precision NOT NULL DEFAULT 0,
  hold_ttl_seconds     integer     NOT NULL DEFAULT 420 CHECK (hold_ttl_seconds BETWEEN 10 AND 3600),
  payment_grace_seconds integer    NOT NULL DEFAULT 120 CHECK (payment_grace_seconds BETWEEN 5 AND 900),
  max_seats_per_order  integer     NOT NULL DEFAULT 8 CHECK (max_seats_per_order BETWEEN 1 AND 50),
  prevent_orphans      boolean     NOT NULL DEFAULT true,
  order_fee_cents      integer     NOT NULL DEFAULT 0 CHECK (order_fee_cents >= 0),
  queue_enabled        boolean     NOT NULL DEFAULT false,
  admit_per_tick       integer     NOT NULL DEFAULT 25 CHECK (admit_per_tick > 0),
  max_active_shoppers  integer     NOT NULL DEFAULT 200 CHECK (max_active_shoppers > 0),
  admission_window_seconds integer NOT NULL DEFAULT 600 CHECK (admission_window_seconds > 0),
  created_at           timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE price_tiers (
  id          uuid PRIMARY KEY,
  event_id    uuid    NOT NULL REFERENCES events (id) ON DELETE CASCADE,
  code        text    NOT NULL,
  name        text    NOT NULL,
  price_cents integer NOT NULL CHECK (price_cents >= 0),
  fee_cents   integer NOT NULL DEFAULT 0 CHECK (fee_cents >= 0),
  UNIQUE (event_id, code)
);

CREATE TABLE holds (
  id          uuid PRIMARY KEY,
  event_id    uuid        NOT NULL REFERENCES events (id) ON DELETE CASCADE,
  session_id  text        NOT NULL,
  status      text        NOT NULL CHECK (status IN ('active', 'released', 'expired', 'converted')),
  seat_count  integer     NOT NULL CHECK (seat_count > 0),
  expires_at  timestamptz NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  closed_at   timestamptz
);
-- At most one live hold per shopper per event.
CREATE UNIQUE INDEX holds_one_active_per_session ON holds (event_id, session_id) WHERE status = 'active';
CREATE INDEX holds_active_expiry ON holds (expires_at) WHERE status = 'active';

CREATE TABLE seats (
  id          bigserial PRIMARY KEY,
  event_id    uuid    NOT NULL REFERENCES events (id) ON DELETE CASCADE,
  section     text    NOT NULL,
  row_label   text    NOT NULL,
  seat_number integer NOT NULL,
  x           double precision NOT NULL,
  y           double precision NOT NULL,
  tier_id     uuid    NOT NULL REFERENCES price_tiers (id),
  status      text    NOT NULL DEFAULT 'available' CHECK (status IN ('available', 'held', 'sold')),
  hold_id     uuid    REFERENCES holds (id),
  -- Denormalised hold expiry: lets a hold attempt take over an expired seat
  -- with a single-row predicate instead of a join (see services/holds.ts).
  held_until  timestamptz,
  version     integer NOT NULL DEFAULT 0,
  UNIQUE (event_id, section, row_label, seat_number),
  CONSTRAINT seats_hold_consistency CHECK (
    (status = 'available' AND hold_id IS NULL AND held_until IS NULL) OR
    (status = 'held'      AND hold_id IS NOT NULL AND held_until IS NOT NULL) OR
    (status = 'sold'      AND held_until IS NULL)
  )
);
CREATE INDEX seats_event_status ON seats (event_id, status);
CREATE INDEX seats_hold ON seats (hold_id) WHERE hold_id IS NOT NULL;

CREATE TABLE orders (
  id               uuid PRIMARY KEY,
  event_id         uuid        NOT NULL REFERENCES events (id) ON DELETE CASCADE,
  hold_id          uuid        NOT NULL REFERENCES holds (id),
  session_id       text        NOT NULL,
  idempotency_key  text        NOT NULL,
  request_hash     text        NOT NULL,
  status           text        NOT NULL CHECK (status IN ('pending', 'paid', 'failed')),
  subtotal_cents   integer     NOT NULL,
  fees_cents       integer     NOT NULL,
  total_cents      integer     NOT NULL,
  payment_ref      text,
  failure_reason   text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (event_id, idempotency_key)
);
-- A hold can have many failed attempts but only one pending-or-paid order.
CREATE UNIQUE INDEX orders_one_live_per_hold ON orders (hold_id) WHERE status IN ('pending', 'paid');
CREATE INDEX orders_pending ON orders (created_at) WHERE status = 'pending';

CREATE TABLE order_items (
  order_id    uuid    NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
  seat_id     bigint  NOT NULL UNIQUE REFERENCES seats (id),
  price_cents integer NOT NULL,
  fee_cents   integer NOT NULL,
  PRIMARY KEY (order_id, seat_id)
);

CREATE TABLE queue_entries (
  id                    uuid PRIMARY KEY,
  event_id              uuid        NOT NULL REFERENCES events (id) ON DELETE CASCADE,
  session_id            text        NOT NULL,
  ticket                bigserial   NOT NULL,
  status                text        NOT NULL CHECK (status IN ('waiting', 'admitted', 'left')),
  joined_at             timestamptz NOT NULL DEFAULT now(),
  admitted_at           timestamptz,
  admission_expires_at  timestamptz,
  UNIQUE (event_id, session_id)
);
CREATE INDEX queue_waiting ON queue_entries (event_id, ticket) WHERE status = 'waiting';
CREATE INDEX queue_admitted ON queue_entries (event_id, admission_expires_at) WHERE status = 'admitted';

-- Stand-in for an external payment provider's ledger (mock/offline mode).
-- Lives in its own table so the reconciler can "ask the provider" what happened.
CREATE TABLE mock_charges (
  idempotency_key text PRIMARY KEY,
  amount_cents    integer     NOT NULL,
  outcome         text        NOT NULL CHECK (outcome IN ('succeeded', 'declined')),
  charge_id       text        NOT NULL,
  decline_reason  text,
  refunded_at     timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now()
);
