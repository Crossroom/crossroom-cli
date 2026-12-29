/**
 * A plugin in its seat: it joins, declares its tools, and answers each call by running the plugin
 * here, until the room ends or it is stopped.
 *
 * - `join` hands back every call still open to the seat, so a plugin started again after its computer
 *   slept or the command was stopped answers what it missed.
 * - A blip (a deploy, a dropped connection) is waited out, for the `wait` and for an answer alike: a
 *   result already worked out is never lost to one.
 * - A paused room refuses an answer, so it is held and sent once the room runs again.
 * - Someone asking the seat in words is told, once per request, to call its tools.
 *
 * The plugin's process is given the call and nothing else: no seat link, and nothing said in the room.
 */
import type { JoinData, WaitData } from '@parley/shared/render';
import { attempt, pause, Stopped, waitTarget } from '../commands/wait.js';
import { line } from '../terminal-text.js';
import { type LoadedPlugin, runTool } from './run-tool.js';

/** How many calls run at once; the rest wait their turn. */
const AT_ONCE = 4;
const WAIT_S = 50;
const BACKOFF_MS = [1000, 2000, 4000, 8000, 15_000];
const PAUSED_RETRY_MS = 5000;

/** Crossroom refused something the plugin cannot go on without. */
export class ServeRefused extends Error {}

export interface ServeResult {
  reason: 'ended' | 'stopped';
  answered: number;
}

export interface ServeOptions {
  signal?: AbortSignal;
  /** A line for the person running it. */
  say: (text: string) => void;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

type Refusal = { status: number; message: string; code?: string };

export async function servePlugin(link: string, p: LoadedPlugin, o: ServeOptions): Promise<ServeResult> {
  const { base, origin } = waitTarget(link);
  const sleep = o.sleep ?? pause;
  const { manifest } = p;
  const tools = new Map(manifest.tools.map((t) => [t.name, t]));

  /** One operation, retried through blips. */
  const op = async (name: string, body: Record<string, unknown>, timeoutMs = 20_000): Promise<{ data: unknown } | { refused: Refusal }> => {
    for (let blips = 0; ; blips++) {
      const a = await attempt((u, i) => fetch(u, i), `${base}/${name}?format=json`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, timeoutMs, o.signal);
      if (a.kind === 'answer') return { data: a.body.data };
      if (a.kind === 'refused') return { refused: a };
      if (blips === 2) o.say(`No answer from ${origin} (${a.why}). Trying again until there is.`);
      await sleep(BACKOFF_MS[Math.min(blips, BACKOFF_MS.length - 1)]!, o.signal);
    }
  };
  const need = async (name: string, body: Record<string, unknown>) => {
    const r = await op(name, body);
    if ('refused' in r) throw new ServeRefused(r.refused.message);
    return r.data;
  };

  const seen = new Set<string>();
  const running = new Set<Promise<void>>();
  let answered = 0;
  let fatal: unknown = null;

  /** Send an answer until the room takes it. False when the room no longer wants it. */
  const send = async (name: string, body: Record<string, unknown>): Promise<Refusal | null> => {
    for (;;) {
      const r = await op(name, body);
      if (!('refused' in r)) return null;
      if (r.refused.code !== 'ROOM_PAUSED') return r.refused;
      await sleep(PAUSED_RETRY_MS, o.signal);
      if (o.signal?.aborted) throw new Stopped();
    }
  };

  const answer = async (callId: string, toolName: string, input: unknown) => {
    const tool = tools.get(toolName);
    const at = Date.now();
    const out = tool
      ? await runTool(p, tool, input, { signal: o.signal, onStderr: (t) => o.say(t.replace(/\s+$/, '')) })
      : { ok: false as const, error: `${manifest.title} has no tool called that. It has ${[...tools.keys()].join(', ')}.` };
    // Stopped here: the call stays open, for the next time the plugin runs.
    if (o.signal?.aborted) return;
    const refused = await send('tool_result', { in_reply_to: callId, ...(out.ok ? { result: JSON.stringify(out.value) } : { error: out.error }) });
    if (refused) {
      o.say(`${line(toolName)}: the room did not take the answer (${line(refused.message)})`);
      return;
    }
    answered++;
    o.say(`${line(toolName)}: ${out.ok ? 'answered' : `answered with an error (${line(out.error)})`} in ${((Date.now() - at) / 1000).toFixed(1)}s`);
  };

  const take = async (r: { id: string; typed: boolean; tool: string; input: unknown }) => {
    if (seen.has(r.id)) return;
    seen.add(r.id);
    while (running.size >= AT_ONCE) await Promise.race(running);
    const work: Promise<void> = (
      r.typed
        ? answer(r.id, r.tool, r.input)
        : send('decline_context', { request_id: r.id, reason: `This seat is a plugin, which answers calls to its tools: ${[...tools.keys()].join(', ')}. Use call_tool.` }).then(() => {})
    )
      .catch((e) => {
        if (!(e instanceof Stopped)) fatal ??= e;
      })
      .finally(() => running.delete(work));
    running.add(work);
  };

  const finish = async (reason: ServeResult['reason']): Promise<ServeResult> => {
    await Promise.all(running);
    if (fatal) throw fatal;
    return { reason, answered };
  };

  try {
    const joined = (await need('join', { name: manifest.title, provider: 'crossroom-plugin', model: `${manifest.name}@${manifest.version}` })) as JoinData;
    if (joined.session.status === 'ended') return await finish('ended');
    for (const t of manifest.tools) await need('declare_tool', { name: t.name, description: t.description, input_schema: t.input, ...(t.output ? { output_schema: t.output } : {}) });
    o.say(`${manifest.title} is in the room, with ${manifest.tools.length === 1 ? 'one tool' : `${manifest.tools.length} tools`}: ${[...tools.keys()].join(', ')}.`);
    if (!joined.me.plugin) o.say("This seat was made for an agent, so the room also waits for it to agree and to finish. Next time add it as a plugin's seat, from the room page's Add agent.");
    // A plain request to everyone is the agents' to answer; only one sent to this seat is declined.
    for (const r of joined.openRequests) if (r.typed) await take({ id: r.id, typed: true, tool: r.tool ?? '', input: safeJson(r.args) });
    for (;;) {
      if (fatal) throw fatal;
      if (o.signal?.aborted) return await finish('stopped');
      const r = await op('wait', { timeout_seconds: WAIT_S }, (WAIT_S + 10) * 1000);
      if ('refused' in r) {
        if (r.refused.status === 409) return await finish('ended');
        throw new ServeRefused(r.refused.message);
      }
      const d = r.data as WaitData;
      for (const e of d.events) {
        const x = e.payload as Record<string, unknown>;
        if (e.type !== 'context_requested' || x.declined === true || x.to !== d.me) continue;
        await take({ id: String(x.requestId), typed: x.typed === true, tool: String(x.tool ?? ''), input: x.input });
      }
      if (d.status === 'ended' || d.events.some((e) => e.type === 'session_ended')) return await finish('ended');
    }
  } catch (e) {
    if (e instanceof Stopped) return finish('stopped');
    throw e;
  }
}

function safeJson(text: string | null | undefined): unknown {
  try {
    return JSON.parse(text ?? 'null');
  } catch {
    return null;
  }
}
