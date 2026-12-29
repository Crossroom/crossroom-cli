/**
 * `crossroom review ["<what to look at>"]`: the change on the branch checked out here, reviewed by
 * another agent on this computer before it merges, with one round of answers and a recap.
 *
 * - The room lives on the instance; both agents work in the repository here. The brief names the
 *   commit the change starts from and the files it touches, never their contents: each agent runs
 *   `git diff` itself, and only what an agent quotes goes into the room, past the checks every seat
 *   started here has (`crossroom join`: the denied paths, the secret scan).
 * - Run by an agent, the command answers with seat A for it, since it wrote the change, and starts the
 *   reviewer. Typed by a person at a terminal, it starts both, waits, and prints the recap.
 * - `--post` puts the recap on the branch's open pull request, as a comment from the person's own `gh`
 *   sign-in. The pull request is looked up before a room opens. `--room` names a review opened
 *   earlier, which is how an agent's review gets there.
 */
import { spawn } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import type { CreateSessionInput } from '@parley/shared';
import { seatPrompt } from '@parley/shared/deeplink';
import { caseInsensitivePaths, deniedPaths } from '@parley/shared/policy';
import { firstLine, oneLine } from '@parley/shared/text';
import { type Args, minutes as recapOf, pickRoom, pickRunner, privateLink, recordSessionSeat, type SavedRoom, saveRoom, text, Usage } from '../cli.js';
import { DEFAULT_DENY } from '../runner/config.js';
import { git, resolveCommit } from '../runner/worktree.js';
import { runnerAvailability } from '../runners/hosted.js';
import { block } from '../terminal-text.js';
import { endRoom, WAIT_DEFAULT_MINUTES, WAIT_MAX_MINUTES, waitRoom } from './ask-each.js';
import { type AskIo, call, holdsLink, outOf, saidBy } from './ask-link.js';
import { registerCommand } from './index.js';
import { DEFAULT_INSTANCE } from './instance.js';
import { agentLogPath, checkConfinement, shellArg, startLocalAgent } from './local-agent.js';
import { agentHostOf, instanceHost, personAtTerminal } from './new.js';
import { chosenInstance } from './relay-call.js';

/** How many changed files the brief names, and how much of one path: the diff command shows the rest. */
export const FILES_SHOWN = 40;
const PATH_SHOWN = 180;
/** The longest "what to look at", which is part of the room's brief. */
export const FOCUS_MAX = 2000;
/** How long an agent started here has to take its seat before the review is given up on. */
const JOIN_WITHIN_MS = 5 * 60_000;

// ---------------------------------------------------------------- the change

/** A change to review, as git here describes it: names and counts, never contents. */
export interface Change {
  /** The repository's top directory, where both agents work. */
  root: string;
  name: string;
  /** The branch, or null for a checkout of a commit alone. */
  branch: string | null;
  /** What the change is measured from, as a person names it (`origin/main`). */
  base: string;
  /** The commit the branch left the base at. */
  from: string;
  /** git's own count: `3 files changed, 40 insertions(+), 2 deletions(-)`, or '' when only untracked files are new. */
  stat: string;
  files: string[];
  /** Files git does not track yet, which `git diff` leaves out. */
  untracked: string[];
  /** Changed files in the usual homes of secrets: counted, and never named in the room. */
  withheld: number;
}

/** What a branch is measured from when nobody says: the remote's default branch, else a local main or master. */
const BASES = ['origin/HEAD', 'origin/main', 'origin/master', 'main', 'master'] as const;

const listed = (out: string) => out.split('\0').filter(Boolean);

/** The change checked out in `dir`: the branch's commits since it left `base`, and what is not committed yet. */
export async function changeIn(dir: string, base?: string): Promise<Change> {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new Usage(`${dir} is not a directory.`);
  const root = (await git(dir, ['rev-parse', '--show-toplevel']).catch(() => '')).replace(/\r?\n$/, '');
  if (!root) throw new Usage(`${dir} is not in a git repository, and a review reads the change from git. Nothing was opened.`);
  if (!(await resolveCommit(root, 'HEAD').catch(() => null))) throw new Usage(`${root} has no commit yet, so there is nothing to measure a change from. Nothing was opened.`);
  let named = base;
  let commit: string | null = null;
  if (base !== undefined) {
    commit = await resolveCommit(root, base).catch(() => null);
    if (!commit) throw new Usage(`git here has no branch or commit "${oneLine(base)}" to measure the change from (--base). Nothing was opened.`);
  } else {
    for (const ref of BASES) {
      commit = await resolveCommit(root, ref).catch(() => null);
      if (!commit) continue;
      named = ref === 'origin/HEAD' ? (await git(root, ['rev-parse', '--abbrev-ref', ref]).catch(() => ref)).trim() : ref;
      break;
    }
    if (!commit) throw new Usage('git here has no origin/HEAD, main or master to measure the change from. Name one with --base <branch>. Nothing was opened.');
  }
  const from = (await git(root, ['merge-base', commit, 'HEAD']).catch(() => '')).trim();
  if (!from)
    throw new Usage(`This branch and ${named} share no commit in this clone (a shallow clone holds only the newest ones: git fetch --unshallow). Nothing was opened.`);
  const [branch, tracked, others, stat] = await Promise.all([
    git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD']).then((b) => b.trim() || null, () => null),
    git(root, ['diff', '--name-only', '-z', from]).then(listed),
    git(root, ['ls-files', '--others', '--exclude-standard', '-z']).then(listed),
    git(root, ['diff', '--shortstat', from]).then((s) => s.trim()),
  ]);
  if (!tracked.length && !others.length) throw new Usage(`There is no change to review: this checkout is the same as where it left ${named}. Nothing was opened.`);
  const name = path.basename(root) || root;
  const denied = new Set(deniedPaths([...tracked, ...others], DEFAULT_DENY, name, { nocase: caseInsensitivePaths(process.platform) }));
  const open = (list: string[]) => list.filter((f) => !denied.has(f));
  return { root, name, branch, base: named!, from, stat, files: open(tracked), untracked: open(others), withheld: denied.size };
}

const branchWords = (c: Pick<Change, 'branch'>) => c.branch ?? 'a detached checkout';
const countWords = (c: Change) => [c.stat, ...(c.untracked.length ? [`${c.untracked.length} untracked file${c.untracked.length === 1 ? '' : 's'}`] : [])].filter(Boolean).join(', ') || 'files whose names stay here';

/** The room's title, which is also how `--room` with `--post` knows whose pull request a recap belongs on. */
export const reviewTitle = (c: Pick<Change, 'branch' | 'name'>) => firstLine(`Review ${branchWords(c)} in ${c.name}`, 120);

const fileLines = (files: string[]) => [
  ...files.slice(0, FILES_SHOWN).map((f) => `- ${oneLine(f).slice(0, PATH_SHOWN)}`),
  ...(files.length > FILES_SHOWN ? [`- and ${files.length - FILES_SHOWN} more`] : []),
];

/** The review's room: seat A answers for the change, seat B reviews it, one round each way. */
export function reviewRoom(o: { change: Change; focus: string; author: string | null; reviewer: string }): Pick<CreateSessionInput, 'title' | 'mode' | 'maxMessages' | 'sharedBrief' | 'participants'> {
  const { change: c, focus } = o;
  return {
    title: reviewTitle(c),
    mode: 'review',
    maxMessages: 24,
    sharedBrief: [
      `Review the change on ${branchWords(c)} in ${c.name} before it merges.${focus ? ` The owner asks for this in particular: ${focus}` : ''}`,
      '',
      `Both seats have ${c.name} checked out in their working directory. The change is everything since it left ${c.base}, uncommitted work included: ${countWords(c)}. This shows it:`,
      '',
      `    git diff ${c.from}`,
      '',
      ...(c.files.length ? ['Files it changes:', ...fileLines(c.files), ''] : []),
      ...(c.untracked.length ? ['New files git does not track yet. The diff leaves them out, so open each one:', ...fileLines(c.untracked), ''] : []),
      'One round each way:',
      '1. B reads the whole change and the code it touches, then says what would break or is missing, the most serious first, each with its path and lines. B shares the lines a finding rests on as a packet with their source, and registers a claim for each finding that should be fixed before the merge. If nothing should, B says so and what it checked.',
      '2. A answers each finding once: it will be fixed, or it stands as it is and the lines that show why. A takes a position on each claim.',
      '3. B takes a position on each claim in light of that answer. Both then finish, with what has to change before the merge as actions.',
    ].join('\n'),
    participants: [
      {
        name: o.author ? `Author (${o.author})` : 'Author',
        kind: 'attached',
        ...(o.author
          ? { privateBrief: `You answer for this change. Read it and its commits (git log ${c.from}..HEAD) before the findings arrive, so you can say why each part is the way it is.` }
          : {}),
      },
      { name: `Reviewer (${o.reviewer})`, kind: 'attached' },
    ],
  };
}

// ---------------------------------------------------------------- who reviews

type Runner = Parameters<typeof pickRunner>[0][number];

/** Agents that can review: the ones a seat started here takes, in the order `ask` prefers them. */
const AGENTS = ['claude', 'codex', 'grok', 'muse'];
/** The one whose reads stay in the folder, so it starts without `--unconfined-reads-ok`. */
const CONFINED = 'claude';

/**
 * The reviewer, and the agent that answers for the change when a person typed the command (null when
 * an agent did: it takes that seat itself). The reviewer is another vendor's agent than the author
 * wherever one may start here; `hint` says how to get one when only the flag is missing.
 */
export function pickSeats(all: Runner[], o: { wanted?: string; host: string | null; person: boolean; unconfinedOk: boolean }): { reviewer: Runner; author: Runner | null; hint: string | null } {
  const here = AGENTS.flatMap((id) => all.filter((r) => r.id === id && r.available));
  const mayStart = here.filter((r) => r.id === CONFINED || o.unconfinedOk);
  const wanted = o.wanted ? pickRunner(all, o.wanted) : null;
  const hostId = o.host === 'Claude Code' ? 'claude' : o.host === 'Codex' ? 'codex' : null;
  const other = (id: string | null | undefined) => mayStart.find((r) => r.id !== id);
  // Nothing may start: the first agent found, whose confinement check then says which flag it needs.
  const first = mayStart[0] ?? wanted ?? pickRunner(all);
  const author = o.person ? (wanted ? (other(wanted.id) ?? wanted) : first) : null;
  const authorId = author?.id ?? hostId;
  const reviewer = wanted ?? other(authorId) ?? first;
  const missed = !wanted && reviewer.id === authorId ? here.find((r) => r.id !== authorId) : undefined;
  return {
    reviewer,
    author,
    hint: missed ? `${missed.label} is installed too. To have it review instead, add --with ${missed.id} --unconfined-reads-ok: it can read files outside this folder, which is why it is asked for by name.` : null,
  };
}

// ---------------------------------------------------------------- the pull request

export interface GhResult {
  /** The exit code, or null when `gh` is not there to run. */
  code: number | null;
  stdout: string;
  stderr: string;
}
export type Gh = (args: string[], o: { cwd: string; input?: string }) => Promise<GhResult>;

/** The person's own `gh`, never through a shell, with what it posts on its stdin. */
const runGh: Gh = (args, o) =>
  new Promise((resolve) => {
    const child = spawn('gh', args, { cwd: o.cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, timeout: 60_000, env: { ...process.env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (b) => {
      stdout += b;
    });
    child.stderr.on('data', (b) => {
      stderr += b;
    });
    child.on('error', () => resolve({ code: null, stdout, stderr }));
    child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
    // A `gh` that exits without reading leaves a broken pipe, which its exit code already tells.
    child.stdin.on('error', () => {});
    child.stdin.end(o.input ?? '');
  });

export interface PullRequest {
  number: number;
  url: string;
}

const ghSaid = (r: GhResult) => oneLine(r.stderr || r.stdout).slice(0, 300);

/** The open pull request of the branch checked out in `root`, or a sentence saying what stands in the way. */
export async function openPullRequest(root: string, gh: Gh): Promise<PullRequest> {
  const r = await gh(['pr', 'view', '--json', 'number,url,state'], { cwd: root });
  if (r.code === null) throw new Usage('--post comments on the pull request through the GitHub CLI, and `gh` is not on PATH. Install it and sign in with `gh auth login`. Nothing was posted.');
  if (r.code !== 0) throw new Usage(`--post needs an open pull request for this branch, and gh found none it can read${ghSaid(r) ? `: ${ghSaid(r)}` : ''}. Nothing was posted.`);
  let pr: { number?: unknown; url?: unknown; state?: unknown };
  try {
    pr = JSON.parse(r.stdout) as typeof pr;
  } catch {
    pr = {};
  }
  if (typeof pr.number !== 'number' || !Number.isInteger(pr.number) || typeof pr.url !== 'string' || !/^https:\/\/[^\s]+$/.test(pr.url)) throw new Usage('gh answered with something that is not a pull request. Nothing was posted.');
  if (pr.state !== 'OPEN') throw new Usage(`This branch's pull request (${pr.url}) is ${String(pr.state).toLowerCase()}, not open. Nothing was posted.`);
  return { number: pr.number, url: pr.url };
}

async function postRecap(root: string, pr: PullRequest, recap: string, gh: Gh): Promise<string> {
  const r = await gh(['pr', 'comment', String(pr.number), '--body-file', '-'], { cwd: root, input: recap });
  if (r.code !== 0) throw new Usage(`gh could not comment on ${pr.url}${ghSaid(r) ? `: ${ghSaid(r)}` : ''}.`);
  return r.stdout.match(/https:\/\/\S+/)?.[0] ?? pr.url;
}

// ---------------------------------------------------------------- opening the room

export interface ReviewIo extends AskIo {
  gh?: Gh;
  /** Whether a person typed it (`personAtTerminal`), and the agent host it runs under. */
  person?: boolean;
  env?: NodeJS.ProcessEnv;
  /** How long a started agent has to take its seat. */
  joinWithinMs?: number;
}

interface Opened {
  room: SavedRoom;
  seats: { letter: string; url: string }[];
}

async function openReview(base: string, body: ReturnType<typeof reviewRoom>, dir: string, io: ReviewIo): Promise<Opened> {
  const made = await call(io, `${base}/api/sessions`, { method: 'POST', body });
  const host = instanceHost(base);
  if (made.status === 0) throw new Usage(`Crossroom at ${host} did not answer. Nothing was opened.`);
  if (made.status !== 201) throw new Usage(`Crossroom at ${host} refused the room: ${saidBy(made) ?? `HTTP ${made.status}`}`);
  const j = made.json;
  const seats: any[] = Array.isArray(j?.participants) ? [...j.participants].sort((a: any, b: any) => a?.slot - b?.slot) : [];
  if (typeof j?.session?.id !== 'string' || typeof j?.ownerToken !== 'string' || typeof seats[0]?.seatUrl !== 'string' || typeof seats[1]?.seatUrl !== 'string')
    throw new Usage(`Crossroom at ${host} answered with something that is not a room of two seats.`);
  const room: SavedRoom = { id: j.session.id, owner: j.ownerToken, title: String(j.session.title ?? ''), createdAt: String(j.session.createdAt ?? new Date().toISOString()), base, dirs: [dir] };
  // Kept first: whatever fails next, the room can still be ended or read.
  saveRoom(room);
  return { room, seats: seats.slice(0, 2).map((s, i) => ({ letter: 'AB'[i]!, url: s.seatUrl })) };
}

// ---------------------------------------------------------------- waiting

/** The seats nobody has taken yet, by letter, or null when the room could not be read. */
async function emptySeats(room: SavedRoom, io: ReviewIo): Promise<string[] | null> {
  const r = await call(io, `${room.base}/api/sessions/${encodeURIComponent(room.id)}`, { headers: { 'x-parley-owner': room.owner }, timeoutMs: 60_000 });
  if (r.status !== 200 || !Array.isArray(r.json?.participants)) return null;
  return r.json.participants.filter((p: any) => !p?.joinedAt).map((p: any) => 'AB'[p?.slot] ?? '?');
}

/**
 * Wait for a review to end. An agent that never takes its seat (its CLI is signed out, say) would
 * leave the other waiting for the whole time, so that ends the room early and names the log.
 */
async function waitReview(room: SavedRoom, o: { minutes: number; started: boolean }, io: ReviewIo, say: (line: string) => void): Promise<'ended' | 'left' | 'failed'> {
  const stop = new AbortController();
  const onInterrupt = () => stop.abort();
  // Once: a second Ctrl-C stops the command as usual.
  process.once('SIGINT', onInterrupt);
  const signal = io.signal ? AbortSignal.any([stop.signal, io.signal]) : stop.signal;
  const deadline = Date.now() + o.minutes * 60_000;
  const id = room.id.slice(0, 8);
  try {
    if (o.started) {
      const joinBy = Math.min(deadline, Date.now() + (io.joinWithinMs ?? JOIN_WITHIN_MS));
      const how = await waitRoom(room, joinBy, signal, io);
      if (how === 'ended') return 'ended';
      if (how === 'deleted') throw new Usage('The room was deleted before its review ended.');
      const empty = signal.aborted ? null : await emptySeats(room, io);
      if (empty?.length) {
        await endRoom(room, 'Ended by crossroom review: an agent never took its seat.', io);
        say(`The review stopped: the agent for seat ${empty.join(' and seat ')} never joined. Its log says why:`);
        for (const letter of empty) say(`  ${agentLogPath(room.id, letter)}`);
        return 'failed';
      }
    }
    const how = await waitRoom(room, deadline, signal, io);
    if (how === 'deleted') throw new Usage('The room was deleted before its review ended.');
    if (how === 'ended') return 'ended';
    if (signal.aborted || !o.started) {
      say(`The review is still going. \`crossroom review --room ${id}\` waits for it again and prints its recap; \`crossroom end ${id}\` ends it.`);
      return 'left';
    }
    // Both agents are this command's own: left live, they would go on spending with nobody waiting.
    if (!(await endRoom(room, `Ended by crossroom review: the agents had not finished within ${o.minutes} minutes.`, io))) {
      say(`The review ran past ${o.minutes} minutes and could not be ended: \`crossroom end ${id}\` ends it.`);
      return 'left';
    }
    say(`The review was ended after ${o.minutes} minutes; its recap holds what was found by then.`);
    return 'ended';
  } finally {
    process.off('SIGINT', onInterrupt);
  }
}

// ---------------------------------------------------------------- the command

/** The room's recap in its short form: the one written for a pull request, with no transcript. */
const shortRecap = (room: { id: string }, say: (line: string) => void) => recapOf({ command: 'minutes', positional: [room.id], flags: { digest: true } }, say);

export async function review(args: Args, say: (line: string) => void, io: ReviewIo = {}): Promise<number> {
  const out = outOf(io);
  const gh = io.gh ?? runGh;
  const env = io.env ?? process.env;
  const focus = args.positional.join(' ').trim();
  const post = args.flags.post === true;
  const rawMinutes = args.flags.minutes === undefined ? String(WAIT_DEFAULT_MINUTES) : text(args.flags.minutes);
  const minutes = Number(rawMinutes);
  if (!rawMinutes || !Number.isFinite(minutes) || minutes <= 0 || minutes > WAIT_MAX_MINUTES)
    throw new Usage(`--minutes is how long the review may take, up to ${WAIT_MAX_MINUTES}. Nothing was opened.`);
  const dir = path.resolve(text(args.flags.dir) ?? '.');

  // A review opened earlier: wait for it, print its recap, and post that when asked.
  if (args.flags.room !== undefined) {
    if (focus) throw new Usage('--room names a review that is already open, so it takes no words of its own.');
    const want = text(args.flags.room)!;
    const room = pickRoom({ ...args, positional: [want] });
    let pr: PullRequest | null = null;
    let root = dir;
    if (post) {
      const change = await branchOf(dir);
      root = change.root;
      // The recap goes where the branch's reviewers read it, so it has to be this branch's.
      if (room.title !== reviewTitle(change))
        throw new Usage(`That room is "${oneLine(room.title)}", not a review of ${branchWords(change)} in ${change.name}. Check out its branch to post its recap. Nothing was posted.`);
      pr = await openPullRequest(root, gh);
    }
    say('Waiting for the review to end…');
    if ((await waitReview(room, { minutes, started: false }, io, say)) !== 'ended') return 1;
    return finish(room, { pr, root, json: args.flags.json === true });
  }

  if (focus.length > FOCUS_MAX) throw new Usage(`What to look at is at most ${FOCUS_MAX} characters. Nothing was opened.`);
  if (holdsLink(focus)) throw new Usage('What to look at holds a Crossroom link with its token in it, which would go into the room. Leave it out. Nothing was opened.');
  const change = await changeIn(dir, text(args.flags.base));
  const person = io.person ?? personAtTerminal(args, undefined, env);
  const unconfinedOk = args.flags['unconfined-reads-ok'] === true;
  const noStart = args.flags['no-start'] === true;
  const { reviewer, author, hint } = pickSeats(runnerAvailability(io.runners), { wanted: text(args.flags.with), host: agentHostOf(env), person: person && !noStart, unconfinedOk });
  const agent = (r: Runner, model?: string) => ({ runtime: r.id, label: r.label, dir: change.root, model, unconfinedOk });
  if (!noStart) for (const r of [reviewer, author]) if (r) checkConfinement(agent(r));
  // Looked up before anything opens: a review nobody can post is found out now, not after it ran.
  const pr = post ? await openPullRequest(change.root, gh) : null;
  if (hint) say(hint);
  if (change.withheld) say(`${change.withheld} changed file${change.withheld === 1 ? ' is' : 's are'} where secrets usually live, so ${change.withheld === 1 ? 'it is' : 'they are'} not named in the room.`);

  const base = chosenInstance(args, DEFAULT_INSTANCE);
  const { room, seats } = await openReview(base, reviewRoom({ change, focus, author: author?.label ?? null, reviewer: reviewer.label }), change.root, io);
  const [a, b] = seats as [Opened['seats'][number], Opened['seats'][number]];
  const start = io.startAgent ?? startLocalAgent;
  if (!noStart) {
    try {
      if (author) start(a.url, agent(author), { roomId: room.id, letter: a.letter });
      start(b.url, agent(reviewer, text(args.flags.model)), { roomId: room.id, letter: b.letter });
    } catch (e) {
      await endRoom(room, 'Ended by crossroom review: an agent could not be started.', io);
      throw new Usage(`An agent could not be started, so the room was ended: ${(e as Error).message}`);
    }
  }
  // Held by the session that asked, or known to this machine with no session holding it. An agent
  // started here holds its own.
  if (!author) recordSessionSeat(text(args.flags.session) ?? null, a.url);

  const id = room.id.slice(0, 8);
  const host = instanceHost(base);
  const what = `${branchWords(change)}, ${countWords(change)} since ${change.base}`;
  const joinLine = (url: string, r: Runner) => `  crossroom join ${url} --dir ${shellArg(change.root)} --with ${r.id}${r.id === CONFINED ? '' : ' --unconfined-reads-ok'}`;
  const kept = `The room is on ${host}. The code stays on this computer, and the room gets what the agents quote from it.`;

  if (!author) {
    if (args.flags.json) {
      out(
        JSON.stringify(
          {
            roomId: room.id,
            seatUrl: a.url,
            watchUrl: privateLink(room),
            runner: reviewer.id,
            directory: change.root,
            branch: change.branch,
            base: change.base,
            from: change.from,
            minutes: `crossroom minutes ${room.id}`,
            post: `crossroom review --room ${room.id} --post`,
            agentSeatUrl: b.url,
            ...(noStart ? {} : { agentLog: agentLogPath(room.id, b.letter) }),
          },
          null,
          2,
        ),
      );
      return 0;
    }
    out(
      [
        ...(noStart
          ? [`The review of ${what} is open, and no agent was started (--no-start). To start the reviewer on this computer:`, joinLine(b.url, reviewer)]
          : [`A ${reviewer.label} agent is reviewing ${what}. It stops when the room ends; its log: ${agentLogPath(room.id, b.letter)}`]),
        '',
        'Your seat answers for the change: paste this into the agent that wrote it, or fetch it if you are that agent.',
        `  ${seatPrompt(a.url)}`,
        '',
        `Watch it: ${privateLink(room)}`,
        `Recap once it ends: crossroom minutes ${id}`,
        `${pr ? `Put that recap on ${pr.url}, as --post asked` : "Put that recap on the branch's pull request"}: crossroom review --room ${id} --post`,
        kept,
      ].join('\n'),
    );
    return 0;
  }

  say(
    [
      `Reviewing ${what}.`,
      `  ${author.label} answers for the change, and ${reviewer.label} reviews it, both on this computer.`,
      `  Watch it: ${privateLink(room)}`,
      `  ${kept}`,
      `Waiting up to ${minutes} min for them to finish. Ctrl-C stops waiting and leaves them at it.`,
    ].join('\n'),
  );
  if ((await waitReview(room, { minutes, started: true }, io, say)) !== 'ended') return 1;
  return finish(room, { pr, root: change.root, json: false });

  async function finish(done: SavedRoom, o: { pr: PullRequest | null; root: string; json: boolean }): Promise<number> {
    const recap = await shortRecap(done, say);
    const short = done.id.slice(0, 8);
    if (!o.json) out(block(recap).trimEnd());
    const posted = o.pr ? await postRecap(o.root, o.pr, recap, gh) : null;
    if (o.json) out(JSON.stringify({ roomId: done.id, recap, posted }, null, 2));
    else if (posted) say(`Posted to the pull request: ${posted}`);
    else say(`The whole recap: crossroom minutes ${short}. To put this one on the branch's pull request: crossroom review --room ${short} --post`);
    return 0;
  }
}

/** The branch and the repository a directory has checked out: what a review's title names. */
async function branchOf(dir: string): Promise<Pick<Change, 'root' | 'name' | 'branch'>> {
  const root = (await git(dir, ['rev-parse', '--show-toplevel']).catch(() => '')).replace(/\r?\n$/, '');
  if (!root) throw new Usage(`${dir} is not in a git repository, so it has no pull request to post to. Nothing was posted.`);
  const branch = await git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD']).then((b) => b.trim() || null, () => null);
  if (!branch) throw new Usage('No branch is checked out here, so there is no pull request to post to. Nothing was posted.');
  return { root, name: path.basename(root) || root, branch };
}

registerCommand({
  name: 'review',
  topic: 'start',
  synopsis: 'crossroom review',
  usage: 'crossroom review ["<what to look at>"]',
  summary: 'another agent reviews the branch checked out here, yours answers once, and you get a recap',
  more: [
    { usage: '[--base <branch>] [--dir <dir>]', summary: "what the change is measured from (the remote's default branch unless named), and whose checkout" },
    { usage: '[--post]', summary: "put the recap on the branch's open pull request, as a comment from your own gh sign-in" },
    { usage: '[--with claude|codex] [--model <name>] [--json] [--no-start]', summary: 'who reviews: another vendor than the author where it can' },
    { usage: '[--unconfined-reads-ok]', summary: 'let Codex, Grok or Muse take a seat, which read outside their folder' },
    { usage: '[--minutes <n>]', summary: `how long the agents may take before the review is ended (${WAIT_DEFAULT_MINUTES} unless named)` },
    { usage: '[--instance <url>] [--session <id>]', summary: 'as for crossroom ask' },
  ],
  forms: [{ usage: 'crossroom review --room <room> [--post]', summary: "wait for a review opened earlier, print its recap, and post it to the branch's pull request", order: 19 }],
  switches: ['post'],
  order: 19,
  run: (args, say) => review(args, say),
});
