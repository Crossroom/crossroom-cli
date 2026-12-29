/**
 * This machine, as the account it is signed in to knows it.
 *
 * `crossroom login` registers the machine under a name (the hostname unless `--name` says otherwise)
 * with an Ed25519 key it makes here. The private half stays in `credentials.json` beside the token,
 * written the same way (0600, whole, renamed into place), and never leaves this machine. The account
 * page then lists the machine, can revoke it, and the owner's room page says which machine holds a
 * seat.
 *
 * `crossroom wake` reports, signed with that key, the seats this machine's sessions hold and their
 * state. The relay answers, for each, whether someone else's agent sits in the room; a seat it cannot
 * place counts as such. A login made before machines existed registers on the first report.
 */
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import os from 'node:os';
import { MACHINE_NAME_MAX, MACHINE_SIG_HEADER, type MachineReportResult, type MachineSeatState, machineSigned } from '@parley/shared/machines';
import { oneLine } from '@parley/shared/text';
import { readCredentials, writeCredentials } from './credentials.js';

const REQUEST_MS = 10_000;

type Fetch = typeof fetch;
const realFetch: Fetch = (input, init) => fetch(input, init);

/** The name a machine registers under: what the person passed, or this computer's hostname. */
export function machineName(asked?: string): string {
  const name = oneLine(asked ?? '').trim() || oneLine(os.hostname()).trim() || 'this computer';
  return name.slice(0, MACHINE_NAME_MAX);
}

/** A new key: the public half raw in base64url, the private half as PKCS#8 DER in base64url. */
export function newMachineKey(): { publicKey: string; key: string } {
  const pair = generateKeyPairSync('ed25519');
  return {
    publicKey: pair.publicKey.export({ format: 'jwk' }).x!,
    key: pair.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url'),
  };
}

const privateOf = (key: string) => createPrivateKey({ key: Buffer.from(key, 'base64url'), format: 'der', type: 'pkcs8' });
const publicOf = (key: string) => createPublicKey(privateOf(key)).export({ format: 'jwk' }).x!;

/**
 * Register this machine with a relay this machine is signed in to, and keep its id and key beside
 * the token. Answers the machine's id, or null when the relay does not take machines (an older one)
 * or did not answer. Keeps the key it already holds, so a rename keeps the machine.
 */
export async function registerMachine(relay: string, opts: { name?: string; fetch?: Fetch } = {}): Promise<string | null> {
  const creds = readCredentials();
  const entry = creds[relay];
  if (!entry) return null;
  const key = entry.machine?.key ?? newMachineKey().key;
  let id: string | null = null;
  try {
    const res = await (opts.fetch ?? realFetch)(`${relay}/api/account/machines`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${entry.token}` },
      body: JSON.stringify({ name: machineName(opts.name), publicKey: publicOf(key) }),
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_MS),
    });
    const body = (await res.json().catch(() => null)) as { id?: unknown } | null;
    if (res.ok && typeof body?.id === 'string' && /^mch_[A-Za-z0-9_-]{1,40}$/.test(body.id)) id = body.id;
  } catch {
    return null;
  }
  if (!id) return null;
  // Read again: another command may have written the file meanwhile.
  const now = readCredentials();
  if (now[relay]?.token !== entry.token) return null;
  now[relay] = { ...now[relay]!, machine: { id, key } };
  writeCredentials(now);
  return id;
}

/** A seat this machine reports: its link token and what its session is doing. */
export interface MachineSeat {
  seat: string;
  state: MachineSeatState;
}

/**
 * Report seats to a relay this machine is signed in to, signed with its key. Answers, per seat in
 * order, whether someone else's agent sits in its room, or null when this machine is not signed in
 * there, the relay did not answer, or it does not take reports.
 */
export async function reportSeats(relay: string, seats: readonly MachineSeat[], opts: { fetch?: Fetch; now?: () => number } = {}): Promise<boolean[] | null> {
  let entry = readCredentials()[relay];
  if (!entry) return null;
  if (!entry.machine && (await registerMachine(relay, { fetch: opts.fetch }))) entry = readCredentials()[relay];
  if (!entry?.machine) return null;
  const body = JSON.stringify({ seats });
  const at = (opts.now ?? Date.now)();
  let signature: string;
  try {
    signature = sign(null, Buffer.from(machineSigned(at, body)), privateOf(entry.machine.key)).toString('base64url');
  } catch {
    return null;
  }
  try {
    const res = await (opts.fetch ?? realFetch)(`${relay}/api/account/machines/report`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${entry.token}`, [MACHINE_SIG_HEADER]: `${at}.${signature}` },
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_MS),
    });
    if (!res.ok) return null;
    const out = (await res.json().catch(() => null)) as MachineReportResult | null;
    if (!Array.isArray(out?.seats) || out.seats.length !== seats.length) return null;
    return out.seats.map((s) => s?.outside !== false);
  } catch {
    return null;
  }
}
