import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  api,
  ApiError,
  subscribeSeats,
  type EventDetail,
  type EventSummary,
  type Hold,
  type Order,
  type QueueState,
  type Stats,
} from './api';
import { SeatMap } from './SeatMap';
import { applySeatChanges, formatCents, formatCountdown, mergeSnapshot, type Seat } from './seatState';

export function App() {
  const [events, setEvents] = useState<EventSummary[]>([]);
  const [eventId, setEventId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api
      .events()
      .then((list) => {
        setEvents(list);
        setEventId((cur) => cur ?? list[0]?.id ?? null);
      })
      .catch(() => setError('The box office API is not reachable. Start it with npm run dev, then reload.'));
  }, []);

  return (
    <div className="shell">
      <header className="masthead">
        <h1>holdfast box office</h1>
        {events.length > 0 && (
          <label className="event-picker">
            <span className="visually-hidden">Event</span>
            <select value={eventId ?? ''} onChange={(e) => setEventId(e.target.value)}>
              {events.map((e) => (
                <option key={e.id} value={e.id}>
                  {e.name}
                </option>
              ))}
            </select>
          </label>
        )}
      </header>
      {error && <p className="notice">{error}</p>}
      {!error && events.length === 0 && (
        <p className="notice">No events yet. Run npm run seed to create two demo shows.</p>
      )}
      {eventId && <EventView key={eventId} eventId={eventId} />}
    </div>
  );
}

function EventView({ eventId }: { eventId: string }) {
  const [event, setEvent] = useState<EventDetail | null>(null);
  const [seats, setSeats] = useState<Map<number, Seat>>(new Map());
  const [stats, setStats] = useState<Stats | null>(null);
  const [queue, setQueue] = useState<QueueState | null>(null);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [quantity, setQuantity] = useState(2);
  const [hold, setHold] = useState<Hold | null>(null);
  const [order, setOrder] = useState<Order | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const resync = useCallback(() => {
    api.seats(eventId).then((snap) => setSeats((cur) => mergeSnapshot(cur, snap)));
  }, [eventId]);

  useEffect(() => {
    api.event(eventId).then(setEvent);
    const unsubscribe = subscribeSeats(eventId, (changes) => setSeats((cur) => applySeatChanges(cur, changes)), resync);
    const refreshStats = () =>
      api
        .stats(eventId)
        .then(setStats)
        .catch(() => undefined);
    refreshStats();
    const t = setInterval(refreshStats, 3000);
    return () => {
      unsubscribe();
      clearInterval(t);
    };
  }, [eventId, resync]);

  // Waiting room: join on arrival, then poll until admitted.
  useEffect(() => {
    if (!event?.queueEnabled) return;
    let stop = false;
    const poll = async (first: boolean) => {
      const state = first ? await api.joinQueue(eventId) : await api.queue(eventId);
      if (stop) return;
      setQueue(state);
      if (state.status === 'waiting') setTimeout(() => poll(false), 1500);
    };
    poll(true).catch(() => setMessage('Could not join the waiting room. Reload to try again.'));
    return () => {
      stop = true;
    };
  }, [event?.queueEnabled, eventId]);

  const admissionToken = queue?.status === 'admitted' ? queue.admissionToken : undefined;
  const gated = Boolean(event?.queueEnabled) && !admissionToken;
  const mine = useMemo(() => new Set(hold?.status === 'active' ? hold.seats.map((s) => s.id) : []), [hold]);
  const seatList = useMemo(() => [...seats.values()], [seats]);
  const tiers = useMemo(() => new Map(event?.tiers.map((t) => [t.code, t]) ?? []), [event]);

  const toggle = (seat: Seat) => {
    setMessage(null);
    setSelected((cur) => {
      const next = new Set(cur);
      if (next.has(seat.id)) next.delete(seat.id);
      else if (event && next.size < event.maxSeatsPerOrder) next.add(seat.id);
      else setMessage(`You can pick up to ${event?.maxSeatsPerOrder} seats.`);
      return next;
    });
  };

  const placeHold = async (body: unknown) => {
    setBusy(true);
    setMessage(null);
    try {
      const h = await api.hold(eventId, body, admissionToken);
      setHold(h);
      setSelected(new Set());
      setOrder(null);
    } catch (e) {
      setMessage(e instanceof ApiError ? explain(e) : 'Something went wrong placing the hold.');
    } finally {
      setBusy(false);
    }
  };

  const releaseHold = async () => {
    if (!hold) return;
    await api.release(hold.id).catch(() => undefined);
    setHold(null);
  };

  return (
    <main className="venue">
      <section className="map-panel" aria-labelledby="event-title">
        <div className="event-heading">
          <h2 id="event-title">{event?.name ?? 'Loading…'}</h2>
          {event && (
            <p className="event-meta">
              {event.venueName},{' '}
              {new Date(event.startsAt).toLocaleString('en-CA', { dateStyle: 'full', timeStyle: 'short' })}
            </p>
          )}
        </div>
        <SeatMap
          seats={seatList}
          focal={event?.focal ?? { x: 0, y: 0 }}
          mine={mine}
          selected={selected}
          onToggle={toggle}
          disabled={gated || busy}
        />
        <Legend tiers={event?.tiers ?? []} />
        {stats && (
          <dl className="stats">
            <div>
              <dt>Available</dt>
              <dd>{stats.available}</dd>
            </div>
            <div>
              <dt>On hold</dt>
              <dd>{stats.held}</dd>
            </div>
            <div>
              <dt>Sold</dt>
              <dd>{stats.sold}</dd>
            </div>
            <div>
              <dt>Revenue</dt>
              <dd>{formatCents(Number(stats.revenueCents))}</dd>
            </div>
            {event?.queueEnabled && (
              <div>
                <dt>In line</dt>
                <dd>{stats.queueWaiting}</dd>
              </div>
            )}
          </dl>
        )}
      </section>

      <aside className="stub" aria-live="polite">
        {gated ? (
          <WaitingRoom queue={queue} />
        ) : order?.status === 'paid' ? (
          <Confirmation order={order} onAgain={() => setOrder(null)} />
        ) : hold?.status === 'active' ? (
          <HoldTicket
            hold={hold}
            tiers={tiers}
            onExpire={() => {
              setHold(null);
              setMessage('Your hold ran out and the seats went back on sale. Pick seats again.');
            }}
            onRelease={releaseHold}
            onPaid={setOrder}
            eventId={eventId}
          />
        ) : (
          <div className="stub-body">
            <h3>Find seats</h3>
            <p className="hint">Tap seats on the map, or let us pick the best block of seats together.</p>
            <div className="best">
              <label htmlFor="qty">Seats</label>
              <div className="qty" role="radiogroup" aria-label="Number of seats" id="qty">
                {Array.from({ length: Math.min(event?.maxSeatsPerOrder ?? 4, 6) }, (_, i) => i + 1).map((n) => (
                  <button
                    key={n}
                    type="button"
                    role="radio"
                    aria-checked={quantity === n}
                    className={quantity === n ? 'on' : ''}
                    onClick={() => setQuantity(n)}
                  >
                    {n}
                  </button>
                ))}
              </div>
              <button
                type="button"
                className="primary"
                disabled={busy}
                onClick={() => placeHold({ bestAvailable: { quantity } })}
              >
                Hold best {quantity === 1 ? 'seat' : `${quantity} seats`}
              </button>
            </div>
            <button
              type="button"
              className="secondary"
              disabled={busy || selected.size === 0}
              onClick={() => placeHold({ seatIds: [...selected] })}
            >
              {selected.size
                ? `Hold ${selected.size} selected ${selected.size === 1 ? 'seat' : 'seats'}`
                : 'Select seats on the map'}
            </button>
          </div>
        )}
        {message && (
          <p className="message" role="alert">
            {message}
          </p>
        )}
      </aside>
    </main>
  );
}

function explain(e: ApiError): string {
  switch (e.code) {
    case 'seats_unavailable':
      return 'Someone grabbed one of those seats a moment ago. Pick again.';
    case 'orphan_seat':
      return 'That pick would leave a single empty seat on its own. Shift your selection by one seat.';
    case 'no_seats_found':
      return 'No block that size is left together. Try fewer seats.';
    case 'admission_required':
      return 'Your turn in the waiting room has ended. Reload to rejoin the line.';
    default:
      return e.message;
  }
}

function Legend({ tiers }: { tiers: { code: string; name: string; priceCents: number }[] }) {
  return (
    <div className="legend">
      <ul className="legend-states">
        <li>
          <span className="dot seat-available" /> Open
        </li>
        <li>
          <span className="dot seat-selected" /> Selected
        </li>
        <li>
          <span className="dot seat-mine" /> Yours
        </li>
        <li>
          <span className="dot seat-held" /> On hold
        </li>
        <li>
          <span className="dot seat-sold" /> Sold
        </li>
      </ul>
      <ul className="legend-tiers">
        {tiers.map((t) => (
          <li key={t.code}>
            {t.name} <strong>{formatCents(t.priceCents)}</strong>
          </li>
        ))}
      </ul>
    </div>
  );
}

function WaitingRoom({ queue }: { queue: QueueState | null }) {
  if (!queue || queue.status !== 'waiting') {
    return (
      <div className="stub-body">
        <h3>Joining the line…</h3>
      </div>
    );
  }
  return (
    <div className="stub-body waiting">
      <h3>You’re in line</h3>
      <p className="position">
        <span className="big">{queue.position}</span>
        <span>of {queue.waitingTotal} waiting</span>
      </p>
      <p className="hint">
        About {Math.max(1, Math.round(queue.estimatedWaitSeconds / 60))} min. Keep this tab open; seats unlock when it’s
        your turn.
      </p>
    </div>
  );
}

function HoldTicket(props: {
  hold: Hold;
  tiers: Map<string, { name: string }>;
  eventId: string;
  onExpire: () => void;
  onRelease: () => void;
  onPaid: (o: Order) => void;
}) {
  const { hold, onExpire } = props;
  const [now, setNow] = useState(() => Date.now());
  const [token, setToken] = useState('tok_visa');
  const [paying, setPaying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // One idempotency key per attempt: double-clicks and retries of the same attempt never charge twice.
  const attemptKey = useRef(`web-${crypto.randomUUID()}`);
  const remaining = Date.parse(hold.expiresAt) - now;

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(t);
  }, []);
  useEffect(() => {
    if (remaining <= 0 && !paying) onExpire();
  }, [remaining, paying, onExpire]);

  const pay = async () => {
    setPaying(true);
    setError(null);
    try {
      let order = await api.checkout(props.eventId, hold.id, token, attemptKey.current);
      for (let i = 0; order.status === 'pending' && i < 40; i++) {
        await new Promise((r) => setTimeout(r, 1500));
        order = await api.order(order.id);
      }
      if (order.status === 'paid') props.onPaid(order);
      else setError('Payment is still processing. We’ll keep your seats while it finishes.');
    } catch (e) {
      attemptKey.current = `web-${crypto.randomUUID()}`;
      setError(
        e instanceof ApiError && e.code === 'payment_declined'
          ? 'The card was declined. Try another card.'
          : e instanceof Error
            ? e.message
            : 'Payment failed.',
      );
    } finally {
      setPaying(false);
    }
  };

  return (
    <div className="stub-body ticket">
      <div className="ticket-head">
        <h3>Your seats are held</h3>
        <p
          className={`countdown ${remaining < 60_000 ? 'low' : ''}`}
          aria-label={`Hold ends in ${formatCountdown(remaining)}`}
        >
          {formatCountdown(remaining)}
        </p>
      </div>
      <ul className="ticket-seats">
        {hold.seats.map((s) => (
          <li key={s.id}>
            <span>
              {s.section}, row {s.row}, seat {s.number}
            </span>
            <span className="tier">{props.tiers.get(s.tier)?.name}</span>
            <span>{formatCents(s.priceCents)}</span>
          </li>
        ))}
      </ul>
      <div className="perforation" aria-hidden="true" />
      <dl className="totals">
        <div>
          <dt>Tickets</dt>
          <dd>{formatCents(hold.quote.subtotalCents)}</dd>
        </div>
        <div>
          <dt>Fees</dt>
          <dd>{formatCents(hold.quote.feesCents)}</dd>
        </div>
        <div className="grand">
          <dt>Total</dt>
          <dd>{formatCents(hold.quote.totalCents)}</dd>
        </div>
      </dl>
      <label className="card">
        Test card
        <select value={token} onChange={(e) => setToken(e.target.value)} disabled={paying}>
          <option value="tok_visa">Approves</option>
          <option value="tok_decline">Declines</option>
          <option value="tok_timeout">Times out, then settles</option>
          <option value="tok_slow">Slow approval</option>
        </select>
      </label>
      <button type="button" className="primary" onClick={pay} disabled={paying}>
        {paying ? 'Paying…' : `Pay ${formatCents(hold.quote.totalCents)}`}
      </button>
      <button type="button" className="link" onClick={props.onRelease} disabled={paying}>
        Release these seats
      </button>
      {error && (
        <p className="message" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

function Confirmation({ order, onAgain }: { order: Order; onAgain: () => void }) {
  return (
    <div className="stub-body confirmed">
      <h3>You’re going</h3>
      <p className="hint">
        Order {order.id.slice(0, 8)} is paid: {formatCents(order.totalCents)}.
      </p>
      <ul className="ticket-seats">
        {order.seats.map((s) => (
          <li key={s.id}>
            <span>
              {s.section}, row {s.row}, seat {s.number}
            </span>
          </li>
        ))}
      </ul>
      <button type="button" className="secondary" onClick={onAgain}>
        Buy more seats
      </button>
    </div>
  );
}
