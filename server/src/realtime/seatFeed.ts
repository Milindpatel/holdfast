import { EventEmitter } from 'node:events';
import pg from 'pg';
import { decodeSeatChanges, SEAT_CHANNEL, type SeatChange } from '../services/notify.js';

type Listener = (changes: SeatChange[]) => void;

/**
 * One LISTEN connection per process fans seat changes out to every SSE
 * subscriber. Reconnects with capped backoff; subscribers are told to
 * resync (refetch the snapshot) after a reconnect because notifications sent
 * while disconnected are lost.
 */
export class SeatFeed {
  private client: pg.Client | null = null;
  private readonly bus = new EventEmitter();
  private closed = false;
  private retryMs = 250;

  constructor(private readonly connectionString: string) {
    this.bus.setMaxListeners(0);
  }

  async start(): Promise<void> {
    const client = new pg.Client({ connectionString: this.connectionString });
    client.on('notification', (msg) => {
      if (msg.channel !== SEAT_CHANNEL || !msg.payload) return;
      const decoded = decodeSeatChanges(msg.payload);
      if (decoded) this.bus.emit(decoded.eventId, decoded.changes);
    });
    client.on('error', () => this.reconnect());
    client.on('end', () => this.reconnect());
    await client.connect();
    await client.query(`LISTEN ${SEAT_CHANNEL}`);
    this.client = client;
    this.retryMs = 250;
  }

  private reconnect() {
    if (this.closed || !this.client) return;
    const old = this.client;
    this.client = null;
    old.removeAllListeners();
    old.end().catch(() => undefined);
    setTimeout(() => {
      this.start()
        .then(() => this.bus.emit('__resync__'))
        .catch(() => {
          this.retryMs = Math.min(this.retryMs * 2, 10_000);
          this.client = old; // allow another reconnect attempt
          this.reconnect();
        });
    }, this.retryMs);
  }

  subscribe(eventId: string, onChanges: Listener, onResync: () => void): () => void {
    this.bus.on(eventId, onChanges);
    this.bus.on('__resync__', onResync);
    return () => {
      this.bus.off(eventId, onChanges);
      this.bus.off('__resync__', onResync);
    };
  }

  subscriberCount(eventId: string): number {
    return this.bus.listenerCount(eventId);
  }

  async stop(): Promise<void> {
    this.closed = true;
    const c = this.client;
    this.client = null;
    if (c) {
      c.removeAllListeners();
      await c.end().catch(() => undefined);
    }
  }
}
