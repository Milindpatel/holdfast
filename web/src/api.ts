import type { Seat, SeatChange } from './seatState';

export interface EventSummary {
  id: string;
  name: string;
  venueName: string;
  startsAt: string;
  queueEnabled: boolean;
  seatCount: number;
  soldCount: number;
}
export interface Tier {
  code: string;
  name: string;
  priceCents: number;
  feeCents: number;
}
export interface EventDetail extends EventSummary {
  focal: { x: number; y: number };
  maxSeatsPerOrder: number;
  holdTtlSeconds: number;
  tiers: Tier[];
}
export interface Hold {
  id: string;
  status: string;
  expiresAt: string;
  seats: { id: number; section: string; row: string; number: number; tier: string; priceCents: number }[];
  quote: { subtotalCents: number; feesCents: number; totalCents: number };
}
export interface Order {
  id: string;
  status: 'pending' | 'paid' | 'failed';
  totalCents: number;
  failureReason: string | null;
  seats: { id: number; section: string; row: string; number: number }[];
}
export type QueueState =
  | { status: 'not_required' | 'expired' | 'not_joined' }
  | { status: 'waiting'; position: number; waitingTotal: number; estimatedWaitSeconds: number }
  | { status: 'admitted'; admissionToken: string; admissionExpiresAt: string };
export interface Stats {
  available: number;
  held: number;
  sold: number;
  paidOrders: number;
  revenueCents: number;
  queueWaiting: number;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** One anonymous shopper per browser tab; survives reloads when storage is available. */
function sessionId(): string {
  try {
    const existing = sessionStorage.getItem('holdfast-session');
    if (existing) return existing;
    const id = `web_${crypto.randomUUID().replaceAll('-', '').slice(0, 20)}`;
    sessionStorage.setItem('holdfast-session', id);
    return id;
  } catch {
    return (memorySession ??= `web_${crypto.randomUUID().replaceAll('-', '').slice(0, 20)}`);
  }
}
let memorySession: string | undefined;

async function request<T>(path: string, init: RequestInit = {}, extra: Record<string, string> = {}): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: {
      ...(init.body ? { 'content-type': 'application/json' } : {}),
      'x-session-id': sessionId(),
      ...extra,
    },
  });
  if (res.status === 204) return undefined as T;
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, body.error?.code ?? 'error', body.error?.message ?? res.statusText);
  return body as T;
}

export const api = {
  events: () => request<{ events: EventSummary[] }>('/api/events').then((r) => r.events),
  event: (id: string) => request<EventDetail>(`/api/events/${id}`),
  seats: (id: string) => request<{ seats: Seat[] }>(`/api/events/${id}/seats`).then((r) => r.seats),
  stats: (id: string) => request<Stats>(`/api/events/${id}/stats`),
  joinQueue: (id: string) => request<QueueState>(`/api/events/${id}/queue`, { method: 'POST' }),
  queue: (id: string) => request<QueueState>(`/api/events/${id}/queue`),
  hold: (id: string, body: unknown, admissionToken?: string) =>
    request<Hold>(
      `/api/events/${id}/holds`,
      { method: 'POST', body: JSON.stringify(body) },
      admissionToken ? { 'x-admission-token': admissionToken } : {},
    ),
  release: (holdId: string) => request<void>(`/api/holds/${holdId}`, { method: 'DELETE' }),
  checkout: (eventId: string, holdId: string, paymentToken: string, idempotencyKey: string) =>
    request<Order>(
      `/api/events/${eventId}/orders`,
      { method: 'POST', body: JSON.stringify({ holdId, paymentToken }) },
      { 'idempotency-key': idempotencyKey },
    ),
  order: (id: string) => request<Order>(`/api/orders/${id}`),
};

export function subscribeSeats(eventId: string, onChanges: (c: SeatChange[]) => void, onResync: () => void) {
  const source = new EventSource(`/api/events/${eventId}/stream`);
  source.addEventListener('seats', (e) => onChanges(JSON.parse((e as MessageEvent).data)));
  source.addEventListener('resync', onResync);
  // The browser reconnects automatically; refetch the snapshot to cover the gap.
  source.addEventListener('ready', onResync);
  return () => source.close();
}
