/**
 * Muse Code sessions on this computer.
 *
 * Recent: its own index, `<data>/muse/session-index.db`, opened read-only for an allowlist of
 * columns. The index also holds each session's first prompt and searchable text, which are never
 * selected, and the logs it points at are never opened.
 * Live: `muse sessions --json`, which reads Muse's registry of running sessions and joins none.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { resolveBin } from '../runners/adapters.js';
import { isRecord, num, parseJson, samePath, str } from './files.js';
import { type LiveState, type ProbeContext, type ProbeSession, SESSION_ID, type SessionProbe } from './probe.js';

const LIVE_TIMEOUT_MS = 4000;
/** How long an answer stands in for `live()`, which may not spawn anything. */
const LIVE_TTL_MS = 30_000;
/** Rows read before folder and kind narrow them. */
const ROWS_MAX = 2000;

const open: LiveState = { status: 'unknown', surface: 'unknown', exit: 'none' };

export const museIndex = (ctx: Pick<ProbeContext, 'home' | 'env'>) =>
  path.join(ctx.env.XDG_DATA_HOME || path.join(ctx.home, '.local', 'share'), 'muse', 'session-index.db');

/** The ids in what `muse sessions --json` prints, or undefined when it cannot be read. */
export function runningIds(output: string): Set<string> | undefined {
  const value = parseJson(output);
  if (!isRecord(value) || !Array.isArray(value.sessions)) return undefined;
  return new Set(value.sessions.flatMap((s) => (isRecord(s) ? (str(s.sessionId, 200) ?? []) : [])));
}

/** Muse records Windows folders in the extended-length form, which nobody types: `\\?\D:\work` is `D:\work`. */
const plainFolder = (folder: string | undefined) => folder?.replace(/^\\\\\?\\(?=[A-Za-z]:\\)/, '');

const COLUMNS = 'session_id, workspace_root, title, updated_at_us, msp_parent_session_id';

async function rows(file: string, where: string, params: Array<string | number>): Promise<ProbeSession[]> {
  if (!existsSync(file)) return [];
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db
      .prepare(`SELECT ${COLUMNS} FROM sessions ${where}`)
      .all(...params)
      .flatMap((r): ProbeSession[] => {
        const id = str(r.session_id, 200);
        if (!id || !SESSION_ID.test(id)) return [];
        const at = num(r.updated_at_us);
        return [
          {
            nativeId: id,
            cwd: plainFolder(str(r.workspace_root)),
            title: str(r.title, 1000),
            lastActiveAt: at === undefined ? undefined : Math.floor(at / 1000),
            live: null,
            source: 'files',
            kind: r.msp_parent_session_id ? 'subagent' : 'interactive',
          },
        ];
      });
  } finally {
    db.close();
  }
}

export function museProbe(ctx: ProbeContext): SessionProbe {
  const file = museIndex(ctx);
  let known: { ids: Set<string> | undefined; at: number } | undefined;
  const running = async () => {
    const binary = ctx.driver().executable ?? resolveBin('muse');
    let ids: Set<string> | undefined;
    if (binary && !/\.(cmd|bat)$/i.test(binary))
      ids = runningIds(await ctx.process.run(binary, ['sessions', '--json'], { timeoutMs: LIVE_TIMEOUT_MS, maxBytes: 256 * 1024 }).catch(() => ''));
    known = { ids, at: ctx.now() };
    return ids;
  };
  /** A session Muse did not answer for is shown open: a second copy of a running one is the mistake to avoid. */
  const state = (ids: Set<string> | undefined, id: string): LiveState | null => (!ids || ids.has(id) ? { ...open } : null);
  return {
    harness: 'muse',
    live(id) {
      return Promise.resolve(state(known && ctx.now() - known.at < LIVE_TTL_MS ? known.ids : undefined, id));
    },
    async list(options) {
      const all = await rows(file, 'ORDER BY updated_at_us DESC LIMIT ?', [ROWS_MAX]);
      if (!all.length) return { sessions: [], source: 'files' };
      const ids = await running();
      const wanted = all
        .filter((s) => s.kind !== 'subagent' && (!options.directory || (s.cwd !== undefined && samePath(s.cwd, options.directory))))
        .map((s) => ({ ...s, live: state(ids, s.nativeId) }))
        .filter((s) => !options.liveOnly || s.live);
      return {
        sessions: wanted.slice(0, options.limit),
        source: 'files',
        truncated: wanted.length > options.limit,
        ...(ids ? {} : { detail: 'Muse Code did not say which sessions are running, so all are shown as open.' }),
      };
    },
    async find(id) {
      const [found] = await rows(file, 'WHERE session_id = ?', [id]);
      return found ? { ...found, live: state(await running(), id) } : undefined;
    },
  };
}
