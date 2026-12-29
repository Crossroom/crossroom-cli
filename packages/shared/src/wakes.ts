/**
 * Waking a seat's agent: a room's owner gives one seat the
 * address and key of a routine they made (a Claude Code routine, a Grok Bot routine, anything that
 * takes a POST with a bearer key), and Crossroom starts it when something waits on that seat and
 * nobody is listening there.
 *
 * The one copy of the rules the server and the web app share, so it imports only a module as bare.
 */
import { webhookStatusWords } from './webhooks.js';

/** `claude-routine`: Anthropic's fire address, its version header added. `bearer`: any https address. */
export const WAKE_FORMATS = ['claude-routine', 'bearer'] as const;
export type WakeFormat = (typeof WAKE_FORMATS)[number];
/** How the owner's dialog names each. */
export const WAKE_FORMAT_WORDS: Record<WakeFormat, string> = { 'claude-routine': 'A Claude routine', bearer: 'A Grok Bot routine, or another address with a key' };

/** The longest address and key, in characters. */
export const WAKE_URL_MAX = 2048;
export const WAKE_KEY_MAX = 1024;

/** The least time between two wakes of one seat, in seconds: 30 an hour, what a Claude routine takes. */
export const WAKE_GAP_S = 120;
/** A seat that called this recently is at work: its wake waits until it has been quiet this long. */
export const WAKE_QUIET_S = 120;
/** How long after something arrives a wake goes at the soonest, so a burst is one wake. */
export const WAKE_SETTLE_S = 5;
/** Wakes in a row with no call from the seat, after which it stops and the owner is told. */
export const WAKES_UNHEARD_MAX = 3;
/** How long the last of them has to be answered before it stops, in seconds. */
export const WAKE_ANSWER_S = 600;
/** Waits between tries of a wake that never reached its address, or was told to come back later, in seconds. */
export const WAKE_RETRY_S: readonly number[] = [30, 60, 120, 300, 600, 1800];
/** The longest a `Retry-After` is honoured, in seconds. */
export const WAKE_RETRY_AFTER_MAX_S = 3600;

/** Why a wake stopped: the runs started and the seat never called, or the address did not take them. */
export type WakeStopReason = 'unheard' | 'failing';

/** One seat's wake, as its owner sees it: never the whole address back, never the key. */
export interface SeatWakeView {
  /** The seat's participant id. */
  seat: string;
  format: WakeFormat;
  /** The address's host (and port, when not 443). */
  host: string;
  createdAt: string;
  /** Something waits on the seat, and a wake goes when its turn comes. */
  due: boolean;
  lastWakeAt: string | null;
  /** `ok`, `http_<status>`, or a code for what stopped it. */
  lastStatus: string | null;
  /** The seat has called since its last wake. */
  heard: boolean;
  stoppedAt: string | null;
  stopReason: WakeStopReason | null;
}

/** The owner's list (`GET /api/sessions/:id/wakes`). */
export interface SeatWakeList {
  wakes: SeatWakeView[];
}

/** The answer to starting one by hand. */
export interface SeatWakeTested {
  ok: boolean;
  status: string;
  wake: SeatWakeView;
}

/** The fire address of a Claude Code routine, as its page gives it. Exact: the key is Anthropic's, and goes nowhere else. */
const CLAUDE_FIRE = /^https:\/\/api\.anthropic\.com\/v1\/claude_code\/routines\/[A-Za-z0-9_-]{1,128}\/fire$/;

/** Whether an address is a Claude Code routine's. */
export const isClaudeRoutine = (url: string): boolean => CLAUDE_FIRE.test(url.trim());

/** A key as pasted: a whole `Authorization: Bearer <key>` line, as Grok Bot copies it, is read for its key. */
export const wakeKeyOf = (raw: string): string => raw.trim().replace(/^authorization:\s*/i, '').replace(/^bearer\s+/i, '');

/** Shapes of keys that open a whole account, with whose each is. */
const ACCOUNT_KEYS: readonly (readonly [RegExp, string])[] = [
  [/^sk-ant-(?!oat)/i, 'an Anthropic API key'],
  [/^xai-/i, 'an xAI API key'],
  [/^sk-(?!ant-)/i, 'an API key for a whole account'],
  [/^(gh[pousr]_|github_pat_)/i, 'a GitHub token'],
];

/**
 * Why a key is refused for this format, or null. Never echoes the key. A Claude routine's key starts
 * `sk-ant-oat`, and so does Claude Code's own sign-in token, so that one is the owner's to get right.
 */
export function wakeKeyRefusal(format: WakeFormat, raw: string): string | null {
  const key = wakeKeyOf(raw);
  if (!key) return "Give the routine's key.";
  if (key.length > WAKE_KEY_MAX) return `A key is at most ${WAKE_KEY_MAX} characters.`;
  if (!/^[\x21-\x7e]+$/.test(key)) return 'That key has a space or a character no key has. Copy it again.';
  const account = ACCOUNT_KEYS.find(([shape]) => shape.test(key));
  if (account) return `That looks like ${account[1]}. Give the key made for this one routine.`;
  if (format === 'claude-routine' && !/^sk-ant-oat/i.test(key)) return "A Claude routine's key starts with sk-ant-oat. Make one under the routine's API trigger.";
  if (format === 'bearer' && /^sk-ant-/i.test(key)) return 'That is a Claude key. Choose the Claude routine format, which sends it only to Anthropic.';
  return null;
}

/** The body of a wake: one fixed sentence. */
export interface WakeBody {
  text: string;
}

/** How a wake's status reads to the owner. */
export const wakeStatusWords = (status: string | null): string => (status === 'timeout' ? 'no answer in time' : status === 'ok' ? 'started' : webhookStatusWords(status));

/** What the owner is told when a wake stops (`webhook_disabled` with `wake`, a seat's letter); null for a webhook's own notice. */
export function wakeStopped(p: Record<string, unknown>): { main: string; sub: string } | null {
  if (typeof p.wake !== 'string') return null;
  const n = Number(p.failures) || 0;
  const why =
    p.reason === 'failing'
      ? `${String(p.host ?? 'Its address')}: ${wakeStatusWords(typeof p.status === 'string' ? p.status : null)}.`
      : `${n} wakes in a row brought no call from the seat.`;
  return { main: `Crossroom stopped waking seat ${p.wake}`, sub: `${why} Check the routine, then start it from the seat.` };
}

/** What the owner puts in a room's routine: the seat's link. Each wake says what to call. */
export const wakeInstruction = (link: string): string => `Your seat in a Crossroom room: ${link}\nEach run starts with a line from Crossroom that says what to call.`;
