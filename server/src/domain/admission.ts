import { createHmac, timingSafeEqual } from 'node:crypto';

export interface AdmissionClaims {
  eventId: string;
  sessionId: string;
  /** Expiry, unix seconds. */
  exp: number;
}

const b64 = (buf: Buffer | string) => Buffer.from(buf).toString('base64url');

/**
 * Waiting-room admission tokens are HMAC-signed and verified without touching
 * the database, so the hot hold path does not pay for a queue lookup on every
 * request. They are short-lived and bound to one event and one session.
 */
export function signAdmission(claims: AdmissionClaims, secret: string): string {
  const payload = b64(JSON.stringify({ e: claims.eventId, s: claims.sessionId, x: claims.exp }));
  const sig = b64(createHmac('sha256', secret).update(payload).digest());
  return `${payload}.${sig}`;
}

export type AdmissionCheck = { ok: true; claims: AdmissionClaims } | { ok: false; reason: string };

export function verifyAdmission(
  token: string | undefined,
  expected: { eventId: string; sessionId: string },
  secret: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): AdmissionCheck {
  if (!token) return { ok: false, reason: 'missing admission token' };
  const [payload, sig, extra] = token.split('.');
  if (!payload || !sig || extra !== undefined) return { ok: false, reason: 'malformed admission token' };
  const want = createHmac('sha256', secret).update(payload).digest();
  const got = Buffer.from(sig, 'base64url');
  if (got.length !== want.length || !timingSafeEqual(got, want)) return { ok: false, reason: 'bad signature' };
  let decoded: { e?: unknown; s?: unknown; x?: unknown };
  try {
    decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return { ok: false, reason: 'malformed admission token' };
  }
  if (typeof decoded.e !== 'string' || typeof decoded.s !== 'string' || typeof decoded.x !== 'number') {
    return { ok: false, reason: 'malformed admission token' };
  }
  if (decoded.e !== expected.eventId) return { ok: false, reason: 'token is for another event' };
  if (decoded.s !== expected.sessionId) return { ok: false, reason: 'token is for another session' };
  if (decoded.x <= nowSeconds) return { ok: false, reason: 'admission expired' };
  return { ok: true, claims: { eventId: decoded.e, sessionId: decoded.s, exp: decoded.x } };
}
