/**
 * The machines an account signed in with `crossroom login` (agent mesh, Phase 3).
 *
 * A login registers itself as a machine: a name the person chose and an Ed25519 key, whose private
 * half stays in the machine's own credentials file. The machine then reports, signed, which seats its
 * sessions hold and in what state; the relay answers, per seat, whether someone else's agent sits in
 * the room, so the machine knows where it should not resume a session unattended.
 *
 * Zod-free, so the web app, the CLI and the server read the same words and numbers.
 */

/** The header a report's signature travels in: `<at>.<signature, base64url>`. */
export const MACHINE_SIG_HEADER = 'x-parley-machine-sig';
/** The first line of what a report signs, then its time (ms since the epoch), then its body. */
export const MACHINE_REPORT_SIGNED = 'parley-machine-report/1';
/** How far a report's time may be from the relay's clock, either way. */
export const MACHINE_REPORT_SKEW_MS = 5 * 60_000;
/** How long a report holds a seat on the owner's page without a new one. */
export const MACHINE_HELD_TTL_S = 120;
/** A machine's name, as the person typed it (or its hostname). One line once stored. */
export const MACHINE_NAME_MAX = 60;
/** The most seats one report names. */
export const MACHINE_REPORT_SEATS_MAX = 200;

/** What a machine says of a seat its sessions hold: running a turn, waiting in the room, or stopped and resumable. */
export type MachineSeatState = 'live' | 'running' | 'parked';
export const MACHINE_SEAT_STATES: readonly MachineSeatState[] = ['live', 'running', 'parked'];

/** The exact text a report signs. */
export function machineSigned(at: number, body: string): string {
  return `${MACHINE_REPORT_SIGNED}\n${at}\n${body}`;
}

/** A machine as its account lists it (`GET /api/account/machines`). */
export interface MachineView {
  id: string;
  name: string;
  createdAt: string;
  lastSeenAt: string | null;
  /** Whether this is the machine the listing was asked from. */
  current: boolean;
  /** The seats its last report held in the account's own rooms, while that report is fresh. */
  seats: Array<{ room: string; letter: string; state: MachineSeatState }>;
}

/** What a report answers, one entry per seat it named, in order. */
export interface MachineReportResult {
  seats: Array<{ outside: boolean }>;
}
