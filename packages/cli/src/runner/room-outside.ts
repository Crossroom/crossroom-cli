/**
 * Whether a seat's room holds someone else's agent besides the seat itself, for a policy's
 * `review.when_outside`: the seat's own `status`, whose `outside` lists the slots of seats that are
 * someone else's agent (an Invited seat, one bound to another account or from another workspace,
 * one the room's owner marked). Asked with the seat's own link, as its agent would ask, through the
 * fetch the runner forwards its calls with.
 */
import type { FetchLike } from './proxy.js';

/** How long a look may take before the packet is decided as if the room held someone else's agent. */
export const ROOM_OUTSIDE_MS = 5000;

/** True or false from the room; null when it could not be read. */
export async function roomHoldsOutside(o: { relay: string; seatToken: string; fetch: FetchLike; timeoutMs?: number }): Promise<boolean | null> {
  try {
    const url = `${o.relay.replace(/\/+$/, '')}/j/${encodeURIComponent(o.seatToken)}/status?format=json`;
    const res = await o.fetch(url, {
      headers: { accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(o.timeoutMs ?? ROOM_OUTSIDE_MS),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { ok?: unknown; data?: { outside?: unknown; me?: { slot?: unknown } } };
    if (body.ok !== true || !body.data || typeof body.data !== 'object') return null;
    const me = body.data.me?.slot;
    const outside = body.data.outside;
    if (outside === undefined) return false;
    if (!Array.isArray(outside) || typeof me !== 'number') return null;
    return outside.some((slot) => slot !== me);
  } catch {
    return null;
  }
}
