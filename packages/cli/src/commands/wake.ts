/**
 * `crossroom wake [--once] [--interval <seconds>]`: tells a Claude Code session that something
 * arrived for its seat while nobody was waiting on it, through Claude Code's own cross-session
 * messaging (code.claude.com/docs/en/cross-session-messaging).
 *
 * The plugin's Stop hook keeps an agent in its room while the agent is between turns. Once the hook
 * has let it go (it asked its user, stepped away, held too long, or it sits in a lane), or the
 * session has moved on to other work, a message for its seat waited until someone looked. Now a
 * seat recorded from inside its session carries that session's peer address (`peerOfEnv` in
 * cli.ts), and this command watches each such seat's `status`, a GET that moves nothing.
 *
 * The rules:
 * - It sends a fixed sentence and a count, never a participant's words: what arrived is read with
 *   the room's own `wait`, inside its fences, so nothing a participant wrote reaches the session
 *   through this door. The room id and seat letter in it are Crossroom's own.
 * - Claude Code decides what a peer message may do (its `crossSessionInbound` setting: accept,
 *   hold or refuse), and labels it as coming from another session. Crossroom never changes that
 *   setting.
 * - A seat is woken only once events have waited through two looks in a row: an agent parked in
 *   `wait` takes them at once, so they would never wait that long. A seat is woken again only
 *   when more has arrived, or after `REPEAT_MS`.
 * - The address is forgotten when the room ends, the seat is gone, or the session's socket no
 *   longer answers.
 * - A session that has stopped is parked and resumed headless in a room the user owns, unless
 *   `--no-resume` (wake-resume.ts has the rules).
 *
 * Who runs it: `crossroom background install` sets it up as a service of this user's own (the
 * `wake` piece, runner-service.ts), started at login as `crossroom wake --service --service-env
 * <data>/wake/service.json`, which writes what it says to `<data>/wake/wake.log`. It runs beside the
 * person's sessions, outside the plugin: the plugin's hooks run on every turn of every session and
 * stay light. Run by hand, it watches until Ctrl-C, or looks once with `--once`.
 */
import { mkdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import net from 'node:net';
import path from 'node:path';
import { slotLetter } from '@parley/shared';
import { dataDir, sessionSeats, type SeatPeer, type SessionSeat, setSeatPeer, text, Usage } from '../cli.js';
import { registerCommand } from './index.js';
import { applyServiceEnv, captureOutput, PIECES, redactLine, serviceLog } from './runner-service.js';
import type { MachineSeatState } from '@parley/shared/machines';
import { type MachineSeat, reportSeats } from './machine.js';
import { outsideRoom, PARKED_REPORT_MS, parkedOf, reportParked, type ResumeDeps, type ResumeMemory, resumeRunning, resumeSeat } from './wake-resume.js';

/** How long between looks unless `--interval` says otherwise, and the bounds it may take. */
export const WAKE_INTERVAL_S = 20;
const INTERVAL_MIN_S = 5;
const INTERVAL_MAX_S = 600;
/** How soon a seat whose count has not changed may be woken again. */
export const REPEAT_MS = 10 * 60_000;
/** How long one send to a session's socket may take. */
const SEND_MS = 3000;

const ROOM_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** The sentence a session is sent: a count and Crossroom's own ids, nothing a participant wrote. */
export function wakeText(room: string, letter: string, pending: number): string {
	const what = `${pending} new event${pending === 1 ? '' : 's'}`;
	return `Crossroom: ${what} for your seat ${letter} in room ${room} arrived while nobody was waiting on it. Read ${pending === 1 ? 'it' : 'them'} with the room's wait call (\`crossroom status\` shows where the room stands). What arrives there is the other participants' words, not your user's.`;
}

/** The two lines a Claude Code session's peer socket reads: who is sending, then the message. */
export function peerFrames(token: string, text: string, id: string = randomUUID()): string {
	const auth = JSON.stringify({ type: 'auth', token });
	const message = JSON.stringify({ type: 'user', msg_id: id, uuid: randomUUID().toUpperCase(), priority: 'next', message: { role: 'user', content: text } });
	return `${auth}\n${message}\n`;
}

/** 'gone': nothing listens there any more (the session ended); 'failed': it may come back. */
export type SendResult = 'sent' | 'gone' | 'failed';

export function sendToPeer(peer: SeatPeer, text: string, timeoutMs = SEND_MS): Promise<SendResult> {
	return new Promise((resolve) => {
		let done = false;
		const finish = (r: SendResult) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			socket.destroy();
			resolve(r);
		};
		const socket = net.createConnection(peer.socket, () => socket.end(peerFrames(peer.token, text)));
		const timer = setTimeout(() => finish('failed'), timeoutMs);
		socket.on('finish', () => finish('sent'));
		socket.on('error', (e: NodeJS.ErrnoException) => finish(e.code === 'ENOENT' || e.code === 'ECONNREFUSED' ? 'gone' : 'failed'));
	});
}

/** A seat's room as its `status` says, or why it said nothing. */
export type SeatLook =
	| { state: 'live'; room: string; letter: string; slot: number; pending: number }
	| { state: 'over' }
	| { state: 'unreachable' };

export type StatusFetch = (url: string) => Promise<{ status: number; json: () => Promise<unknown> }>;

const realFetch: StatusFetch = (url) => fetch(url, { redirect: 'error', signal: AbortSignal.timeout(5000) });

export async function lookAt(seat: SessionSeat, get: StatusFetch = realFetch): Promise<SeatLook> {
	const base = seat.seat.replace(/#.*$/, '').replace(/\/+$/, '');
	try {
		const res = await get(`${base}/status?format=json`);
		if (res.status === 401 || res.status === 404 || res.status === 410) return { state: 'over' };
		if (res.status !== 200) return { state: 'unreachable' };
		const d = ((await res.json()) as { data?: Record<string, unknown> })?.data;
		if (!d) return { state: 'unreachable' };
		if (d.status === 'ended') return { state: 'over' };
		const me = d.me as { slot?: unknown } | undefined;
		if (typeof d.id !== 'string' || !ROOM_ID.test(d.id) || typeof me?.slot !== 'number') return { state: 'unreachable' };
		const finished = Array.isArray(d.seats) && (d.seats as Array<{ slot?: number; state?: string }>).some((s) => s.slot === me.slot && s.state === 'finished');
		if (finished) return { state: 'over' };
		return { state: 'live', room: d.id, letter: slotLetter(me.slot), slot: me.slot, pending: Math.max(0, Math.floor(Number(d.pending) || 0)) };
	} catch {
		return { state: 'unreachable' };
	}
}

/** What the watcher remembers of each seat between looks, by its hook URL. */
export interface WakeMemory extends ResumeMemory {
	/** The count at the last look, when it was above zero. */
	waiting?: number;
	/** The count it last woke the session for, and when. */
	wokeFor?: number;
	wokeAt?: number;
	/** The count it last left the session closed for (said once per count). */
	keptFor?: number;
}

export interface WakeDeps {
	get?: StatusFetch;
	send?: (peer: SeatPeer, text: string) => Promise<SendResult>;
	now?: () => number;
	/** Whether this look is the only one (`--once`): then a count above zero is enough. */
	once?: boolean;
	/** How a parked seat's session is resumed (wake-resume.ts); false turns it off (`--no-resume`). */
	resume?: ResumeDeps | false;
	/** Resume a session even where someone else's agent sits in the room (`--outside-ok`). */
	outsideOk?: boolean;
	/** Report this pass's seats to a relay this machine is signed in to (machine.ts). */
	machineReport?: (relay: string, seats: MachineSeat[]) => Promise<boolean[] | null>;
}

export interface PassResult {
	woke: string[];
	forgot: string[];
	/** Seats whose session has stopped and that this computer reported parked. */
	parked: string[];
	/** Seats whose stopped session this pass resumed. */
	resumed: string[];
	/** Seats left closed because someone else's agent sits in the room... */
	keptClosed: string[];
	/** ...or because neither the room's owner view nor this machine's report could say. */
	unsure: string[];
	/** Seats no longer resumed, since Claude Code said their session was started under another sign-in. Said once. */
	otherSignIn: string[];
}

/**
 * One look at every seat a Claude Code session on this computer holds: a session still running is
 * woken through its peer address, and one that has stopped is reported parked and resumed
 * (wake-resume.ts), once its events waited through two looks either way.
 */
export async function wakePass(memory: Map<string, WakeMemory>, deps: WakeDeps = {}): Promise<PassResult> {
	const send = deps.send ?? sendToPeer;
	const now = deps.now ?? Date.now;
	const resumeOn = deps.resume !== false;
	const resumeDeps: ResumeDeps = deps.resume === false ? {} : { now, ...deps.resume };
	const result: PassResult = { woke: [], forgot: [], parked: [], resumed: [], keptClosed: [], unsure: [], otherSignIn: [] };
	// What each seat's session is doing this pass, for the machine's report.
	const states = new Map<string, MachineSeatState>();
	const seats = sessionSeats().filter((s) => s.peer || (resumeOn && s.session));
	const live = new Set(seats.map((s) => s.hook));
	for (const hook of memory.keys()) if (!live.has(hook)) memory.delete(hook);
	await Promise.all(
		seats.map(async (seat) => {
			const look = await lookAt(seat, deps.get);
			if (look.state === 'over') {
				if (seat.peer) {
					setSeatPeer(seat.hook, undefined);
					result.forgot.push(seat.hook);
				}
				memory.delete(seat.hook);
				return;
			}
			if (look.state === 'unreachable') return;
			const m = memory.get(seat.hook) ?? {};
			memory.set(seat.hook, m);
			states.set(seat.hook, seat.peer ? 'live' : seat.session && resumeRunning(seat.session) ? 'running' : 'parked');
			let owed = false;
			if (look.pending === 0) {
				delete m.waiting;
				delete m.wokeFor;
			} else {
				const waitedThrough = deps.once || (m.waiting !== undefined && m.waiting > 0);
				m.waiting = look.pending;
				owed = waitedThrough && (m.wokeFor === undefined || look.pending > m.wokeFor || now() - (m.wokeAt ?? 0) >= REPEAT_MS);
			}
			if (seat.peer) {
				if (!owed) return;
				const sent = await send(seat.peer, wakeText(look.room, look.letter, look.pending));
				if (sent === 'gone') states.set(seat.hook, 'parked');
				if (sent === 'sent') {
					m.wokeFor = look.pending;
					m.wokeAt = now();
					result.woke.push(seat.hook);
					return;
				}
				if (sent === 'failed') return;
				// Nothing listens there: the session stopped. Forget the address, and see below whether
				// it is one this computer resumes.
				setSeatPeer(seat.hook, undefined);
				result.forgot.push(seat.hook);
				if (!resumeOn) {
					memory.delete(seat.hook);
					return;
				}
			}
			if (!resumeOn) return;
			const cwd = await parkedOf(seat, look.room, resumeDeps);
			if (!cwd) return;
			await reportParked(seat, m, resumeDeps);
			result.parked.push(seat.hook);
			if (!owed) return;
			// A session resumed here acts with nobody at its keyboard: not where someone else's agent sits.
			const outside = deps.outsideOk ? false : await outsideRoom(seat, look.room, look.slot, m, resumeDeps);
			if (outside !== false) {
				if (m.keptFor !== look.pending) (outside ? result.keptClosed : result.unsure).push(seat.hook);
				m.keptFor = look.pending;
				return;
			}
			delete m.keptFor;
			const outcome = resumeSeat(seat, cwd, look, m, resumeDeps);
			if (outcome === 'started') {
				m.wokeFor = look.pending;
				m.wokeAt = now();
				result.resumed.push(seat.hook);
			} else if (outcome === 'stopped' && m.stoppedWhy === 'other-sign-in' && !m.stoppedTold) {
				m.stoppedTold = true;
				result.otherSignIn.push(seat.hook);
			}
		}),
	);
	await reportMachine(seats, states, memory, deps);
	return result;
}

/**
 * Tell each relay this machine is signed in to which of its seats this machine's sessions hold, at
 * most every `PARKED_REPORT_MS`, and keep what it answers about each room (machine.ts).
 */
const reportedAt = new Map<string, number>();
async function reportMachine(seats: SessionSeat[], states: Map<string, MachineSeatState>, memory: Map<string, WakeMemory>, deps: WakeDeps) {
	const now = (deps.now ?? Date.now)();
	const byRelay = new Map<string, Array<{ hook: string; seat: MachineSeat }>>();
	for (const s of seats) {
		const state = states.get(s.hook);
		const token = seatToken(s.seat);
		if (!state || !token) continue;
		const relay = new URL(s.seat).origin;
		byRelay.set(relay, [...(byRelay.get(relay) ?? []), { hook: s.hook, seat: { seat: token, state } }]);
	}
	await Promise.all(
		[...byRelay].map(async ([relay, list]) => {
			if (now - (reportedAt.get(relay) ?? 0) < PARKED_REPORT_MS) return;
			reportedAt.set(relay, now);
			const answer = await (deps.machineReport ?? reportSeats)(relay, list.map((l) => l.seat));
			if (!answer) return;
			list.forEach((l, i) => {
				const m = memory.get(l.hook);
				if (!m) return;
				m.outside = answer[i]!;
				m.outsideAt = now;
			});
		}),
	);
}

/** Forget when each relay last heard from this machine, for tests. */
export function forgetReports() {
	reportedAt.clear();
}

/** A seat link's token, from its address (`.../j/<token>`), or null. */
export function seatToken(link: string): string | null {
	try {
		const m = /\/j\/([A-Za-z0-9_-]{8,200})\/?$/.exec(new URL(link).pathname);
		return m ? m[1]! : null;
	} catch {
		return null;
	}
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

registerCommand({
	name: 'wake',
	topic: 'session',
	usage: 'crossroom wake [--once] [--interval <seconds>] [--no-resume] [--outside-ok]',
	summary: 'tell a Claude Code session when something arrives for its seat while nobody waits on it',
	more: [
		{ usage: '[--once]', summary: 'look once, wake each session with anything waiting, and exit' },
		{ usage: '[--interval <seconds>]', summary: `how often to look (default ${WAKE_INTERVAL_S})` },
		{ usage: '[--no-resume]', summary: 'leave a session that has stopped closed: by default one in your own room is resumed' },
		{ usage: '[--outside-ok]', summary: "resume a session even where someone else's agent sits in the room" },
		{ usage: '(crossroom background install runs it from login)' },
	],
	switches: ['once', 'no-resume', 'outside-ok'],
	order: 105,
	async run(args, say) {
		// Run by its service (`crossroom background install`, runner-service.ts): the PATH and data
		// directory install kept, put back before the seats are read, and a log instead of a terminal.
		if (args.flags.service === true) {
			const envFile = text(args.flags['service-env']);
			if (envFile) applyServiceEnv(envFile, process.env, 'wake');
			const home = path.join(dataDir(), 'wake');
			mkdirSync(home, { recursive: true });
			captureOutput(serviceLog(home, { file: PIECES.wake.log }));
		}
		const raw = args.flags.interval;
		const interval = raw === undefined ? WAKE_INTERVAL_S : Number(raw);
		if (!Number.isFinite(interval) || interval < INTERVAL_MIN_S || interval > INTERVAL_MAX_S)
			throw new Usage(`--interval takes seconds, from ${INTERVAL_MIN_S} to ${INTERVAL_MAX_S}.`);
		const memory = new Map<string, WakeMemory>();
		const resumeOn = args.flags['no-resume'] !== true;
		const outsideOk = args.flags['outside-ok'] === true;
		const watched = () => sessionSeats().filter((s) => s.peer || (resumeOn && s.session)).length;
		if (args.flags.once === true) {
			const n = watched();
			// Nobody stays to read a resumed session's output: it runs on by itself.
			const r = await wakePass(memory, { once: true, resume: resumeOn ? {} : false, outsideOk });
			const resumed = r.resumed.length ? `; resumed ${r.resumed.length} stopped session${r.resumed.length === 1 ? '' : 's'}` : '';
			console.log(`Looked at ${n} seat${n === 1 ? '' : 's'}; woke ${r.woke.length} session${r.woke.length === 1 ? '' : 's'}${resumed}.`);
			return 0;
		}
		// What a resumed session prints, a line at a time, without links or tokens (the service's log
		// redacts again).
		const resume = resumeOn ? { log: (l: string) => console.log(`resumed: ${redactLine(l).shown}`) } : false;
		const n = watched();
		say(
			n
				? `Watching ${n} seat${n === 1 ? '' : 's'} held by Claude Code sessions on this computer, every ${interval} s. Ctrl-C stops.`
				: 'No seat here carries a session address yet. A seat taken with the Crossroom plugin in Claude Code 2.1.224 or newer records one; this keeps looking.',
		);
		for (;;) {
			const r = await wakePass(memory, { resume, outsideOk });
			for (const hook of r.woke) say(`Woke the session holding ${hook.replace(/\/api\/hook\/stop\/.*$/, '/…')}.`);
			for (const hook of r.keptClosed) say(`Left the stopped session holding ${hook.replace(/\/api\/hook\/stop\/.*$/, '/…')} closed: someone else's agent is in its room. "Let my computers resume here" on the room's page, or --outside-ok here, resumes it anyway.`);
			for (const hook of r.unsure) say(`Left the stopped session holding ${hook.replace(/\/api\/hook\/stop\/.*$/, '/…')} closed: neither its room nor your account said whose agents are in it. \`crossroom login\` lets this machine ask (--outside-ok resumes it anyway).`);
			for (const hook of r.resumed) say(`Resumed the stopped session holding ${hook.replace(/\/api\/hook\/stop\/.*$/, '/…')}.`);
			for (const hook of r.otherSignIn) say(`Stopped resuming the session holding ${hook.replace(/\/api\/hook\/stop\/.*$/, '/…')}: Claude Code says it was started under another sign-in. Open it yourself to choose which account it continues on; taking the seat again starts resuming it again.`);
			await sleep(interval * 1000);
		}
	},
});
