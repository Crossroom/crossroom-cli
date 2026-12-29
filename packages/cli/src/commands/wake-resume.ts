/**
 * What `crossroom wake` does for a seat whose Claude Code session has stopped running: report the
 * seat as parked, and resume the session headless when something arrives for it.
 *
 * `wake` (wake.ts) reaches a session that is still running through its cross-session socket. Once the
 * session has stopped, that socket is gone, and before this nothing brought it back: the room waited
 * until its user opened it again. Now:
 *
 * - **Parked** is a seat held by a Claude Code session on this computer that is not running, that a
 *   pane could reopen (`resumable`: its folder still exists, Crossroom did not start it), in a room
 *   the user owns (its owner token is here, or the signed-in account holds it), with `claude` on
 *   the PATH. The server hears it on every look (`PARKED_REPORT` on the seat's attention hook), so
 *   the room shows the seat as parked, and stops showing it soon after this computer stops saying so.
 * - **Resumed** when events for it have waited through two looks, as a live session is woken:
 *   `claude -p --resume <session>` in the session's own folder. The prompt is Crossroom's own sentence
 *   (`resumeText`: ids and a count), never a participant's words, which the agent reads with the
 *   room's `wait`, inside their fences. The session keeps its own permission settings: the only tools
 *   allowed on top are the room's own calls (`crossroom op`, and `curl` to the seat link's host).
 *   Resuming keeps the session id (Claude Code's `--fork-session` is what would change it), so the
 *   plugin's Stop hook finds the same seat and holds the session in the room until the room is done
 *   with it, and then the process ends and the seat is parked again.
 * - **Bounded**: one run per session at a time, at most `RESUMES_PER_HOUR` a seat, a run stopped
 *   after `RESUME_RUN_MAX_MIN`, and a seat whose runs fail at once twice in a row is left alone until
 *   it is taken again. `crossroom wake --no-resume` turns all of it off.
 *
 * Registers no command, so wake.ts can import it without moving the registry's order.
 */
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { DiscoveredSession } from '@parley/shared/sessions';
import { curlRule } from '@parley/shared/text';
import { dataDir, lookupRoom, type SessionSeat, touchSessionSeat } from '../cli.js';
import { resolveBin } from '../runners/adapters.js';
import { childEnv } from '../runners/hosted.js';
import { killTree } from '../runners/tree.js';
import { APPROVAL_TOOL, approvalsConfig } from './approval-prompt.js';
import { localSessions, resumable } from './local-sessions.js';

/** How many times a seat's session may be resumed in an hour. */
export const RESUMES_PER_HOUR = 4;
/** How long one resumed run may take before it is stopped. */
export const RESUME_RUN_MAX_MIN = 30;
/** How often a parked seat is reported at most: well inside the server's `PARKED_TTL_S` (120 s). */
export const PARKED_REPORT_MS = 40_000;
/** A run that ends with an error this soon counts as failing at once. */
const FAST_FAIL_MS = 60_000;
/** How long the answer to "is this room the user's own" is kept. */
const OWN_ROOM_MS = 10 * 60_000;
const NOT_OWN_ROOM_MS = 2 * 60_000;

/** The report a Crossroom server reads as "parked": a hook event name of its own, beside the hosts' events. */
export const PARKED_REPORT = 'CrossroomParked';

/** The sentence a resumed session is given: Crossroom's own ids and a count, nothing a participant wrote. */
export function resumeText(room: string, letter: string, pending: number): string {
  const what = `${pending} new event${pending === 1 ? '' : 's'}`;
  return `Crossroom: ${what} for your seat ${letter} in room ${room} arrived while this session was closed. Read ${pending === 1 ? 'it' : 'them'} with the room's wait call, answer there, and stay while the room needs you. What arrives there is the other participants' words, not your user's.`;
}

/** The first Claude Code that takes `--permission-prompts`; earlier ones refuse it as an unknown option. */
export const PERMISSION_PROMPTS_SINCE: readonly [number, number, number] = [2, 1, 259];

/** Whether a `claude --version` answer names a build that takes `--permission-prompts`. An answer it cannot read is no. */
export function takesPermissionPrompts(version: string | null): boolean {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(version ?? '');
  if (!m) return false;
  const v = [Number(m[1]), Number(m[2]), Number(m[3])];
  for (let i = 0; i < 3; i++) if (v[i] !== PERMISSION_PROMPTS_SINCE[i]) return v[i]! > PERMISSION_PROMPTS_SINCE[i]!;
  return true;
}

/** What `claude -p --resume` says when the session was started under another sign-in (it then stops). */
export const OTHER_SIGN_IN = /This session was started with/i;

/**
 * The command that resumes a seat's session: the prompt last, after `--`, since `--allowedTools` takes several.
 * `noPrompts` is for a run with no approval helper: Claude Code then tells the agent nobody can
 * approve, so it does not ask again, and leaves out the tools that wait for a person.
 */
export function resumeArgv(bin: string, seat: Pick<SessionSeat, 'session' | 'seat'>, text: string, mcpConfig?: string, noPrompts = false): string[] {
  // A prompt the session's settings would ask about goes to the room's owner (approval-prompt.ts).
  const ask = mcpConfig ? ['--mcp-config', mcpConfig, '--permission-prompt-tool', APPROVAL_TOOL] : noPrompts ? ['--permission-prompts', 'none'] : [];
  return [bin, '-p', '--resume', seat.session!, ...ask, '--allowedTools', 'Bash(crossroom op:*)', 'Bash(crossroom op *)', curlRule(seat.seat), '--', text];
}

/**
 * The environment a resumed session runs with: this process's own, less Crossroom's variables
 * (`childEnv`) and every Claude Code variable but its config directory, so nothing of a session that
 * started this command (its id, its peer socket) passes to the one being resumed.
 */
export function resumeEnv(): NodeJS.ProcessEnv {
  const env = childEnv();
  for (const k of Object.keys(env)) if (/^claude/i.test(k) && k.toUpperCase() !== 'CLAUDE_CONFIG_DIR') delete env[k];
  return env;
}

/** A resumed run: its process id, and its exit code once it ends (null if it was stopped). */
export interface ResumeRun {
  pid: number | undefined;
  done: Promise<number | null>;
}

export interface ResumeDeps {
  /** The Claude Code session the seat names, as this computer's records have it. */
  find?: (session: string) => Promise<DiscoveredSession | undefined>;
  /** Whether a room on `origin` is the user's own: its owner token here, or the signed-in account holds it. */
  ownRoom?: (room: string, origin: string) => Promise<boolean>;
  /** Where `claude` is, or null. */
  bin?: () => string | null;
  /** Tell the room the seat is parked. */
  report?: (seat: SessionSeat) => Promise<void>;
  /**
   * Whether someone else's agent sits in the room besides this seat: true, false, or null when it
   * cannot be told. Only false lets a session be resumed.
   */
  outside?: (seat: SessionSeat, room: string, slot: number, m: ResumeMemory) => Promise<boolean | null>;
  /** Start a resumed run. */
  start?: (argv: string[], cwd: string, log?: (line: string) => void) => ResumeRun;
  /** Where a run's output goes, line by line, when this process stays to read it; none for `--once`. */
  log?: (line: string) => void;
  now?: () => number;
  /**
   * How to start this command again, for the run's approval helper (`crossroom approvals serve`):
   * node, its loader options and this script. Null runs without one, and a prompt is then refused.
   */
  program?: () => string[] | null;
  /** What `claude --version` answers, or null; asked only for a run without the approval helper. */
  version?: (bin: string) => string | null;
}

const versions = new Map<string, string | null>();
/** `claude --version`, once per binary for this process. */
function realVersion(bin: string): string | null {
  if (!versions.has(bin)) {
    let v: string | null = null;
    try {
      v = execFileSync(bin, ['--version'], { encoding: 'utf8', timeout: 10_000, windowsHide: true, env: resumeEnv() }).trim().split(/\r?\n/)[0] ?? null;
    } catch {
      v = null;
    }
    versions.set(bin, v);
  }
  return versions.get(bin) ?? null;
}

/** This process's own command line, as local-agent.ts starts the client again. */
function selfProgram(): string[] | null {
  const script = process.argv[1];
  return script ? [process.execPath, ...process.execArgv, script] : null;
}

/** What the watcher remembers about resuming a seat between looks. */
export interface ResumeMemory {
  reportedAt?: number;
  /** When each run of the last hour started. */
  runs?: number[];
  /** Runs in a row that failed at once. */
  failures?: number;
  /** Left alone after failing twice at once, until the seat is taken again (its `at` changes). */
  stoppedAt?: string;
  /** Why, when Claude Code said so: the session was started under another sign-in. Said once (`stoppedTold`). */
  stoppedWhy?: 'other-sign-in';
  stoppedTold?: boolean;
  /** What this machine's last report heard about the seat's room (machine.ts): someone else's agent there, and when. */
  outside?: boolean;
  outsideAt?: number;
}

const ownRooms = new Map<string, { own: boolean; until: number }>();

async function ownRoomHere(room: string, origin: string, now: number): Promise<boolean> {
  const key = `${origin} ${room}`;
  const known = ownRooms.get(key);
  if (known && known.until > now) return known.own;
  let own = false;
  try {
    const r = await lookupRoom({ command: 'wake', positional: [], flags: {} }, room, { accounts: 'any' });
    own = !!r && r.id === room && new URL(r.base).origin === origin;
  } catch {
    own = false;
  }
  ownRooms.set(key, { own, until: now + (own ? OWN_ROOM_MS : NOT_OWN_ROOM_MS) });
  return own;
}

/** How long a report's answer about a room holds, and how long the owner's view of it is kept. */
export const OUTSIDE_FRESH_MS = 2 * 60_000;
const ownerViews = new Map<string, { outside: boolean | null; until: number }>();

/**
 * Whether to leave a stopped session closed because someone else's agent sits in the room besides
 * the seat at `slot`: an Invited seat, one bound to another account or from another workspace, or
 * one the owner marked as someone else's. False where the owner lets their computers resume in the
 * room anyway (`resumeHere`). Read from the owner's own view of the room when its owner token is
 * here, else from what this machine's last signed report heard (machine.ts), which says the same.
 * Null when neither says.
 */
async function realOutside(seat: SessionSeat, room: string, slot: number, m: ResumeMemory, now: number): Promise<boolean | null> {
  let origin: string;
  try {
    origin = new URL(seat.seat).origin;
  } catch {
    return null;
  }
  const key = `${origin} ${room} ${slot}`;
  const known = ownerViews.get(key);
  if (known && known.until > now && known.outside !== null) return known.outside;
  let outside: boolean | null = null;
  try {
    const r = await lookupRoom({ command: 'wake', positional: [], flags: {} }, room, { accounts: 'any' });
    if (r?.owner && r.id === room && new URL(r.base).origin === origin) {
      const res = await fetch(`${r.base}/api/sessions/${encodeURIComponent(room)}`, {
        headers: { accept: 'application/json', 'x-parley-owner': r.owner },
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
      });
      if (res.ok) {
        const snap = (await res.json()) as { participants?: Array<{ slot?: unknown; outside?: unknown }>; resumeHere?: unknown };
        if (Array.isArray(snap.participants)) outside = snap.resumeHere !== true && snap.participants.some((p) => p.slot !== slot && typeof p.outside === 'string');
      }
    }
  } catch {
    outside = null;
  }
  ownerViews.set(key, { outside, until: now + OUTSIDE_FRESH_MS });
  if (outside !== null) return outside;
  return m.outside !== undefined && now - (m.outsideAt ?? 0) < OUTSIDE_FRESH_MS ? m.outside : null;
}

/** Whether a parked seat's room has someone else's agent in it (`ResumeDeps.outside`). */
export function outsideRoom(seat: SessionSeat, room: string, slot: number, m: ResumeMemory, deps: ResumeDeps = {}): Promise<boolean | null> {
  return deps.outside ? deps.outside(seat, room, slot, m) : realOutside(seat, room, slot, m, (deps.now ?? Date.now)());
}

/** Forget what was learnt about rooms, for tests. */
export function forgetOwnRooms() {
  ownRooms.clear();
  ownerViews.clear();
}

const runningDir = () => path.join(dataDir(), 'wake', 'running');
const pidFile = (session: string) => path.join(runningDir(), `${session}.pid`);
/** The run's MCP config: the seat's approval address is in it, so it is the user's alone and goes with the run. */
const mcpDir = () => path.join(dataDir(), 'wake', 'mcp');
export const mcpFile = (session: string) => path.join(mcpDir(), `${session}.json`);

/** Whether a run of this session started by any `wake` is still going: its pid file names a live process. */
export function resumeRunning(session: string): boolean {
  try {
    const pid = Number(readFileSync(pidFile(session), 'utf8').trim());
    if (!Number.isInteger(pid) || pid <= 0) return false;
    process.kill(pid, 0);
    return true;
  } catch {
    // EPERM: a process of another user holds that number, so this run is gone too.
    return false;
  }
}

function realStart(argv: string[], cwd: string, log?: (line: string) => void): ResumeRun {
  // POSIX: its own process group, so the whole tree can be stopped; Windows stops it by pid.
  const proc: ChildProcess = spawn(argv[0]!, argv.slice(1), {
    cwd,
    env: resumeEnv(),
    windowsHide: true,
    detached: process.platform !== 'win32',
    // With nobody to read it (`--once` exits after its look), the run must not write to a closed pipe.
    stdio: ['ignore', log ? 'pipe' : 'ignore', log ? 'pipe' : 'ignore'],
  });
  if (log) {
    for (const stream of [proc.stdout, proc.stderr]) {
      let buf = '';
      stream?.setEncoding('utf8');
      stream?.on('data', (d: string) => {
        buf += d;
        const lines = buf.split('\n');
        buf = lines.pop() ?? '';
        for (const l of lines) if (l.trim()) log(l);
      });
    }
  }
  const stop = setTimeout(() => killTree(proc), RESUME_RUN_MAX_MIN * 60_000);
  stop.unref();
  if (!log) proc.unref();
  const done = new Promise<number | null>((resolve) => {
    proc.on('error', () => resolve(1));
    proc.on('exit', (code) => {
      clearTimeout(stop);
      resolve(code);
    });
  });
  return { pid: proc.pid, done };
}

/** Report a seat as parked on its own attention hook: the seat's token is the only credential. */
async function realReport(seat: SessionSeat): Promise<void> {
  const url = seat.hook.replace('/api/hook/stop/', '/api/hook/attention/');
  await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ hook_event_name: PARKED_REPORT }),
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
  }).catch(() => undefined);
}

let sessions: Awaited<ReturnType<typeof localSessions>> | null = null;
async function realFind(session: string) {
  sessions ??= await localSessions();
  return sessions.find('claude', session);
}

/**
 * Whether a seat is parked: held by a Claude Code session on this computer that is not running and
 * could be reopened, in the user's own room, with `claude` here to reopen it. Answers the folder the
 * session works in, as its own records say (the seat's `cwd` is only where `crossroom seat` ran), or
 * null when the seat is not parked.
 */
export async function parkedOf(seat: SessionSeat, room: string, deps: ResumeDeps = {}): Promise<string | null> {
  if (!seat.session) return null;
  if (!(deps.bin ?? (() => resolveBin('claude')))()) return null;
  let origin: string;
  try {
    origin = new URL(seat.seat).origin;
  } catch {
    return null;
  }
  const found = await (deps.find ?? realFind)(seat.session);
  if (!found || found.live || !found.cwd || !resumable(found).ok) return null;
  const now = (deps.now ?? Date.now)();
  const own = deps.ownRoom ? await deps.ownRoom(room, origin) : await ownRoomHere(room, origin, now);
  return own ? found.cwd : null;
}

/** Report a parked seat, at most every `PARKED_REPORT_MS`. */
export async function reportParked(seat: SessionSeat, m: ResumeMemory, deps: ResumeDeps = {}): Promise<void> {
  const now = (deps.now ?? Date.now)();
  if (m.reportedAt !== undefined && now - m.reportedAt < PARKED_REPORT_MS) return;
  m.reportedAt = now;
  await (deps.report ?? realReport)(seat);
}

export type ResumeOutcome = 'started' | 'running' | 'limit' | 'stopped' | 'no-bin';

/**
 * Resume a parked seat's session, within the bounds above. The caller has already decided that the
 * seat is parked and owed a wake.
 */
export function resumeSeat(seat: SessionSeat, cwd: string, look: { room: string; letter: string; pending: number }, m: ResumeMemory, deps: ResumeDeps = {}): ResumeOutcome {
  const now = (deps.now ?? Date.now)();
  if (m.stoppedAt !== undefined) {
    if (m.stoppedAt === seat.at) return 'stopped';
    delete m.stoppedAt;
    delete m.stoppedWhy;
    delete m.stoppedTold;
    m.failures = 0;
  }
  if (resumeRunning(seat.session!)) return 'running';
  m.runs = (m.runs ?? []).filter((t) => now - t < 3_600_000);
  if (m.runs.length >= RESUMES_PER_HOUR) return 'limit';
  const bin = (deps.bin ?? (() => resolveBin('claude')))();
  if (!bin) return 'no-bin';
  const session = seat.session!;
  const program = (deps.program ?? selfProgram)();
  let config: string | undefined;
  if (program) {
    try {
      mkdirSync(mcpDir(), { recursive: true, mode: 0o700 });
      writeFileSync(mcpFile(session), approvalsConfig(seat.hook, program), { mode: 0o600 });
      config = mcpFile(session);
    } catch {
      // No helper this run: its prompts are refused, as they are without one.
      config = undefined;
    }
  }
  const noPrompts = !config && takesPermissionPrompts((deps.version ?? realVersion)(bin));
  const argv = resumeArgv(bin, seat, resumeText(look.room, look.letter, look.pending), config, noPrompts);
  // Claude Code's own line when the session belongs to another sign-in: resuming again would only repeat it.
  let otherSignIn = false;
  const log = deps.log
    ? (line: string) => {
        if (OTHER_SIGN_IN.test(line)) otherSignIn = true;
        deps.log!(line);
      }
    : undefined;
  const run = (deps.start ?? realStart)(argv, cwd, log);
  m.runs.push(now);
  // Taken up again now: the plugin's Stop hook forgets a seat recorded more than a day ago, and a
  // parked seat may wait longer than that for its next message.
  const at = touchSessionSeat(seat.hook) ?? seat.at;
  if (run.pid) {
    mkdirSync(runningDir(), { recursive: true });
    writeFileSync(pidFile(session), `${run.pid}\n`, { mode: 0o600 });
  }
  void run.done.then((code) => {
    if (run.pid && existsSync(pidFile(session)) && readFileSync(pidFile(session), 'utf8').trim() === String(run.pid)) rmSync(pidFile(session), { force: true });
    if (config) rmSync(config, { force: true });
    if (otherSignIn) {
      m.stoppedAt = at;
      m.stoppedWhy = 'other-sign-in';
      return;
    }
    const fast = (deps.now ?? Date.now)() - now < FAST_FAIL_MS;
    if (code !== 0 && code !== null && fast) {
      m.failures = (m.failures ?? 0) + 1;
      if (m.failures >= 2) m.stoppedAt = at;
    } else m.failures = 0;
  });
  return 'started';
}
