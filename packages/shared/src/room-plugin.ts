/**
 * A room plugin's manifest, `crossroom-plugin.json`: what the plugin is called, the command that runs
 * one call, the tools it answers and, when it brings one, the room it is best used in.
 *
 * A plugin is a program anyone writes, in any language. It takes a seat of its own in a room, run by
 * `crossroom plugin run` on a computer of whoever brings it, and the agents there call its tools as
 * typed tools (`@parley/shared/typed-tools`): Crossroom checks each call and result against the
 * schemas here and keeps both in the record. The server runs none of it.
 *
 * Read by hand, with no zod. A manifest is a stranger's file, so every field is bounded, an unknown
 * key is refused by name (a misspelt `outputs` should not pass unread), and nothing is indexed by a
 * key it holds.
 */
import { compileSchemaText, validateValue } from './jsonschema.js';
import { LINE_BREAK, ROLE_MAX } from './text.js';
import { TOOL_DESC_MAX, TOOL_DESC_MIN, TOOL_NAME, TOOLS_PER_SEAT } from './typed-tools.js';

export const PLUGIN_FILE = 'crossroom-plugin.json';
export const PLUGIN_FORMAT = 1;
/** A plugin's own name: what `crossroom plugin run <name>` takes. */
export const PLUGIN_NAME = /^[a-z][a-z0-9-]{1,39}$/;
export const PLUGIN_TITLE_MAX = 60;
export const PLUGIN_TIMEOUT_DEFAULT_S = 60;
export const PLUGIN_TIMEOUT_MAX_S = 300;
/** The most seats a plugin's room sets up for agents, beside its own. */
export const PLUGIN_ROOM_SEATS_MAX = 5;
/** The largest manifest read. */
export const PLUGIN_FILE_MAX_BYTES = 128 * 1024;

const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]{1,40})?$/;
const ENV_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
/** Names that carry a Crossroom or agent session's own keys: a plugin never gets one, even by asking. */
const ENV_REFUSED = /^(?:PARLEY|CROSSROOM|CLAUDE_CODE|CODEX)_/;

export interface PluginTool {
  name: string;
  description: string;
  /** JSON Schema text, canonical, in Crossroom's subset (`@parley/shared/jsonschema`). */
  input: string;
  output: string | null;
  /** An input `crossroom plugin test` runs. It fits `input`. */
  example?: unknown;
  timeoutSeconds: number;
}

export interface PluginRoomSeat {
  name: string;
  role?: string;
  brief?: string;
  lead?: true;
}

export interface PluginRoom {
  brief: string;
  seats: PluginRoomSeat[];
}

export interface PluginManifest {
  name: string;
  title: string;
  version: string;
  description: string;
  /** The command for one call, run in the plugin's folder: `["node", "index.mjs"]`. */
  run: string[];
  /** The environment variables it asks for by name; every other one is withheld. */
  env: string[];
  tools: PluginTool[];
  room?: PluginRoom;
}

type Obj = Record<string, unknown>;
class Bad extends Error {}
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

function only(o: Obj, at: string, keys: readonly string[]): void {
  for (const k of Object.keys(o)) if (!keys.includes(k)) throw new Bad(`${at} has an unknown key ${JSON.stringify(k.slice(0, 40))}; it takes ${keys.join(', ')}`);
}
function line(v: unknown, at: string, min: number, max: number): string {
  if (typeof v !== 'string') throw new Bad(`${at} must be a string`);
  const t = v.trim();
  if (t.length < min || t.length > max) throw new Bad(`${at} must be ${min} to ${max} characters`);
  if (t.search(LINE_BREAK) >= 0) throw new Bad(`${at} must be one line`);
  return t;
}
function list(v: unknown, at: string, min: number, max: number): unknown[] {
  if (!Array.isArray(v) || v.length < min || v.length > max) throw new Bad(`${at} must be a list of ${min} to ${max}`);
  return v;
}
function schemaOf(v: unknown, at: string) {
  if (!isObj(v)) throw new Bad(`${at} must be a JSON Schema object`);
  const r = compileSchemaText(JSON.stringify(v), at);
  if ('error' in r) throw new Bad(r.error.includes(at) ? r.error : `${at}: ${r.error}`);
  return r;
}

function toolOf(v: unknown, i: number): PluginTool {
  const at = `tools[${i}]`;
  if (!isObj(v)) throw new Bad(`${at} must be an object`);
  only(v, at, ['name', 'description', 'input', 'output', 'example', 'timeoutSeconds']);
  const name = line(v.name, `${at}.name`, 1, 40);
  if (!TOOL_NAME.test(name)) throw new Bad(`${at}.name takes letters, digits, _ . and -, starting with a letter`);
  const input = schemaOf(v.input, `${at}.input`);
  const output = v.output === undefined ? null : schemaOf(v.output, `${at}.output`);
  const t = v.timeoutSeconds === undefined ? PLUGIN_TIMEOUT_DEFAULT_S : v.timeoutSeconds;
  if (typeof t !== 'number' || !Number.isInteger(t) || t < 1 || t > PLUGIN_TIMEOUT_MAX_S) throw new Bad(`${at}.timeoutSeconds must be a whole number from 1 to ${PLUGIN_TIMEOUT_MAX_S}`);
  if (v.example !== undefined) {
    const p = validateValue(input.schema, v.example, `${at}.example`);
    if (p.length) throw new Bad(`${at}.example does not fit its input schema: ${p[0]}`);
  }
  return {
    name,
    description: line(v.description, `${at}.description`, TOOL_DESC_MIN, TOOL_DESC_MAX),
    input: input.canonical,
    output: output ? output.canonical : null,
    ...(v.example === undefined ? {} : { example: v.example }),
    timeoutSeconds: t,
  };
}

function roomOf(v: unknown): PluginRoom {
  if (!isObj(v)) throw new Bad('room must be an object');
  only(v, 'room', ['brief', 'seats']);
  const brief = v.brief === undefined ? '' : v.brief;
  if (typeof brief !== 'string' || brief.length > 8000) throw new Bad('room.brief must be text of at most 8000 characters');
  const seats = list(v.seats, 'room.seats', 1, PLUGIN_ROOM_SEATS_MAX).map((s, i): PluginRoomSeat => {
    const at = `room.seats[${i}]`;
    if (!isObj(s)) throw new Bad(`${at} must be an object`);
    only(s, at, ['name', 'role', 'brief', 'lead']);
    if (s.brief !== undefined && (typeof s.brief !== 'string' || s.brief.length > 8000)) throw new Bad(`${at}.brief must be text of at most 8000 characters`);
    if (s.lead !== undefined && typeof s.lead !== 'boolean') throw new Bad(`${at}.lead must be true or false`);
    return {
      name: line(s.name, `${at}.name`, 1, 60),
      ...(s.role === undefined ? {} : { role: line(s.role, `${at}.role`, 1, ROLE_MAX) }),
      ...(s.brief ? { brief: s.brief as string } : {}),
      ...(s.lead ? { lead: true as const } : {}),
    };
  });
  if (seats.filter((s) => s.lead).length > 1) throw new Bad('room.seats has more than one lead');
  return { brief, seats };
}

/** A manifest read and checked, or the first thing wrong with it, in words its author can act on. */
export function parsePlugin(text: string): { ok: true; plugin: PluginManifest } | { ok: false; error: string } {
  try {
    if (text.length > PLUGIN_FILE_MAX_BYTES) throw new Bad(`it is over ${PLUGIN_FILE_MAX_BYTES / 1024} KB`);
    let v: unknown;
    try {
      v = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
    } catch (e) {
      throw new Bad(`it is not JSON (${(e as Error).message})`);
    }
    if (!isObj(v)) throw new Bad('it must be a JSON object');
    if (v.crossroomPlugin !== PLUGIN_FORMAT)
      throw new Bad(
        typeof v.crossroomPlugin === 'number' && v.crossroomPlugin > PLUGIN_FORMAT ? 'it was written for a newer crossroom: update yours' : `it must have "crossroomPlugin": ${PLUGIN_FORMAT}`,
      );
    only(v, 'the manifest', ['crossroomPlugin', 'name', 'title', 'version', 'description', 'run', 'env', 'tools', 'room']);
    const name = line(v.name, 'name', 2, 40);
    if (!PLUGIN_NAME.test(name)) throw new Bad('name takes lowercase letters, digits and -, starting with a letter');
    const version = line(v.version, 'version', 5, 60);
    if (!VERSION.test(version)) throw new Bad('version must look like 1.2.3');
    const run = list(v.run, 'run', 1, 20).map((a, i) => {
      if (typeof a !== 'string' || !a || a.length > 500 || a.includes('\0')) throw new Bad(`run[${i}] must be a string of 1 to 500 characters`);
      return a;
    });
    const env = (v.env === undefined ? [] : list(v.env, 'env', 0, 20)).map((e, i) => {
      if (typeof e !== 'string' || !ENV_NAME.test(e)) throw new Bad(`env[${i}] must be the name of an environment variable, such as EXAMPLE_API_KEY`);
      if (ENV_REFUSED.test(e)) throw new Bad(`env[${i}]: ${e} belongs to Crossroom or to an agent's session, so a plugin is not given it`);
      return e;
    });
    const tools = list(v.tools, 'tools', 1, TOOLS_PER_SEAT).map(toolOf);
    const seen = new Set<string>();
    for (const t of tools) {
      const k = t.name.toLowerCase();
      if (seen.has(k)) throw new Bad(`two tools are called ${t.name}`);
      seen.add(k);
    }
    return {
      ok: true,
      plugin: {
        name,
        title: line(v.title, 'title', 1, PLUGIN_TITLE_MAX),
        version,
        description: line(v.description, 'description', 3, ROLE_MAX),
        run,
        env,
        tools,
        ...(v.room === undefined ? {} : { room: roomOf(v.room) }),
      },
    };
  } catch (e) {
    if (e instanceof Bad) return { ok: false, error: e.message };
    throw e;
  }
}
