/**
 * `crossroom plugin`: programs whose tools the agents in a room can call, each in a seat of its own.
 *
 * - `list`, `add`, `remove`: the plugins this computer has (plugin-host/find.ts). `add` shows what a
 *   plugin is and what it will be given, and asks, before it is kept.
 * - `init`, `test`: writing one (plugin-host/scaffold.ts). `test` runs a tool with no room at all.
 * - `run <plugin> [topic | seat link]`: with a seat link, take that seat; otherwise open a room with
 *   typed tools set up as the plugin asks, and take its seat there. Either way this process answers
 *   the calls until the room ends (plugin-host/serve.ts).
 */
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { linkOfPrompt, pluginRunLine, seatPrompt } from '@parley/shared/deeplink';
import { compileSchemaText, parseJsonValue, prettyJson, validateValue } from '@parley/shared/jsonschema';
import { PLUGIN_NAME, type PluginManifest, type PluginTool } from '@parley/shared/room-plugin';
import { defaultMaxMessages, firstLine, slotLetter } from '@parley/shared/text';
import { type Args, privateLink, type SavedRoom, saveRoom, Usage } from '../cli.js';
import { fetchPlugin, findPlugin, listPlugins, removePlugin } from '../plugin-host/find.js';
import { type LoadedPlugin, runTool } from '../plugin-host/run-tool.js';
import { scaffold } from '../plugin-host/scaffold.js';
import { ServeRefused, servePlugin } from '../plugin-host/serve.js';
import { reach } from '../reach.js';
import { registerCommand } from './index.js';
import { DEFAULT_INSTANCE } from './instance.js';
import { shellArg } from './local-agent.js';
import { line, readText } from './project-pick.js';
import { chosenInstance } from './relay-call.js';

const USAGE = 'Usage: crossroom plugin list | init <name> | test <plugin> [<tool> <json>] | add <npm package | GitHub address | folder> | remove <name> | run <plugin> ["<topic>" | <seat link>]';

/** What a person is shown before a plugin is kept. Every word of the manifest's goes through `line`. */
export function aboutText(m: PluginManifest): string {
  const out = [`${line(m.title)} (${m.name} ${m.version})`, `  ${line(m.description)}`, '', '  Tools the agents can call:'];
  for (const t of m.tools) out.push(`    ${t.name}: ${line(t.description)}`);
  out.push('', `  Runs \`${line(m.run.join(' '))}\` on this computer, as you, once per call. It can reach what your account can, so add plugins from people you trust.`);
  out.push(`  Is given each call's input${m.env.length ? `, and from your environment ${m.env.join(', ')}` : ''}.`);
  return out.join('\n');
}

async function confirmed(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return /^y(?:es)?$/i.test((await rl.question(question)).trim());
  } finally {
    rl.close();
  }
}

async function add(word: string, args: Args, say: (l: string) => void): Promise<number> {
  const got = fetchPlugin(word);
  let kept = false;
  try {
    console.log(aboutText(got.plugin.manifest));
    if (got.replaces) console.log(`  Replaces the ${got.plugin.manifest.name} you have: ${line(got.replaces)}.`);
    if (args.flags.yes !== true) {
      if (!process.stdin.isTTY) throw new Usage('Nothing was added. Run it again with --yes to add this plugin.');
      if (!(await confirmed('\nAdd it? [y/N] '))) {
        say('Nothing was added.');
        return 1;
      }
    }
    got.keep();
    kept = true;
    console.log(`\nAdded. \`crossroom plugin run ${got.plugin.manifest.name}\` opens a room with it.`);
    return 0;
  } finally {
    if (!kept) got.drop();
  }
}

function init(name: string): number {
  if (!PLUGIN_NAME.test(name)) throw new Usage('A plugin name takes lowercase letters, digits and -, starting with a letter: crossroom plugin init price-check');
  const dir = path.resolve(name);
  if (existsSync(dir) && readdirSync(dir).length) throw new Usage(`${dir} is there already and is not empty.`);
  mkdirSync(dir, { recursive: true });
  for (const [file, body] of scaffold(name)) writeFileSync(path.join(dir, file), body);
  console.log(`Made ${dir}, a plugin with one working tool.\n\n  crossroom plugin test ./${name}\n  crossroom plugin run ./${name} "a topic"\n\nIts README says how to share it.`);
  return 0;
}

async function test(p: LoadedPlugin, toolName: string | undefined, given: string | undefined, args: Args): Promise<number> {
  const { tools } = p.manifest;
  let runs: Array<{ tool: PluginTool; input: unknown }>;
  if (toolName === undefined) runs = tools.filter((t) => t.example !== undefined).map((tool) => ({ tool, input: tool.example }));
  else {
    const tool = tools.find((t) => t.name === toolName);
    if (!tool) throw new Usage(`${p.manifest.name} has no tool called ${line(toolName)}. It has ${tools.map((t) => t.name).join(', ')}.`);
    let input = tool.example;
    if (given !== undefined) {
      const parsed = parseJsonValue(given === '-' ? await readText('-', 'the input') : given, 'the input');
      if ('error' in parsed) throw new Usage(parsed.error);
      input = parsed.value;
    }
    if (input === undefined) throw new Usage(`Give ${tool.name} an input: crossroom plugin test ${p.manifest.name} ${tool.name} '<json>'. Its schema: ${tool.input}`);
    const schema = compileSchemaText(tool.input, 'input');
    const problems = 'error' in schema ? [] : validateValue(schema.schema, input, '');
    if (problems.length) throw new Usage(`The room would refuse that input: ${problems.join('; ')}`);
    runs = [{ tool, input }];
  }
  if (!args.flags.json) console.log(`${line(p.manifest.title)} ${p.manifest.version}: the manifest is good.`);
  const results = [];
  for (const r of runs) {
    const out = await runTool(p, r.tool, r.input, { onStderr: (t) => process.stderr.write(t) });
    results.push({ tool: r.tool.name, ...out });
    if (!args.flags.json) console.log(`\n${r.tool.name}: ${out.ok ? `ok\n${prettyJson(out.value)}` : `failed\n${line(out.error)}`}`);
  }
  if (args.flags.json) console.log(JSON.stringify({ name: p.manifest.name, results }, null, 2));
  const untried = toolName === undefined ? tools.filter((t) => t.example === undefined).map((t) => t.name) : [];
  if (untried.length && !args.flags.json) console.log(`\nNot run, having no example: ${untried.join(', ')}.`);
  return results.every((r) => r.ok) ? 0 : 1;
}

/** The create body of a room set up as the plugin asks, its own seat last. */
export function roomBody(m: PluginManifest, topic: string) {
  const seats = m.room?.seats ?? [{ name: 'Agent A' }, { name: 'Agent B' }];
  const participants = [
    ...seats.map((s) => ({ name: s.name, kind: 'attached' as const, ...(s.role ? { role: s.role } : {}), ...(s.lead ? { lead: true } : {}), ...(s.brief ? { privateBrief: s.brief } : {}) })),
    { name: m.title, kind: 'attached' as const, role: m.description, plugin: true },
  ];
  return {
    title: (firstLine(topic, 120) || m.title).slice(0, 120),
    mode: 'review' as const,
    sharedBrief: [topic, m.room?.brief ?? ''].filter(Boolean).join('\n\n'),
    maxMessages: defaultMaxMessages(seats.length),
    typedTools: true,
    participants,
  };
}

interface Opened {
  room: SavedRoom;
  seats: Array<{ letter: string; name: string; role?: string; url: string }>;
  pluginUrl: string;
}

async function openRoom(m: PluginManifest, topic: string, base: string): Promise<Opened> {
  // Never follows a redirect: the answer carries the room's only owner token.
  const res = await reach((u, i) => fetch(u, i), `${base}/api/sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(roomBody(m, topic)),
    redirect: 'error',
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Usage(`Crossroom refused the room: ${line(body?.error ?? `${res.status} ${res.statusText}`)}`);
  }
  const made = (await res.json()) as {
    session: { id: string; title: string; createdAt: string };
    ownerToken: string;
    participants: Array<{ slot: number; name: string; role?: string; plugin?: true; seatUrl: string }>;
  };
  const own = made.participants.find((p) => p.plugin);
  if (!own) throw new Usage('That Crossroom is older than plugins: it made the room without a seat for one.');
  const room: SavedRoom = { id: made.session.id, owner: made.ownerToken, title: made.session.title, createdAt: made.session.createdAt, base };
  saveRoom(room);
  return {
    room,
    seats: made.participants.filter((p) => !p.plugin).map((p) => ({ letter: slotLetter(p.slot), name: p.name, ...(p.role ? { role: p.role } : {}), url: p.seatUrl })),
    pluginUrl: own.seatUrl,
  };
}

async function runPlugin(word: string, rest: string | undefined, args: Args, say: (l: string) => void): Promise<number> {
  const p = findPlugin(word);
  const missing = p.manifest.env.filter((e) => !process.env[e]);
  if (missing.length) say(`${line(p.manifest.title)} asks for ${missing.join(', ')}, which this terminal does not have set. A tool that needs it may fail.`);
  const given = rest === undefined ? null : (linkOfPrompt(rest) ?? (/^https?:\/\//.test(rest) ? rest : null));
  let link = given;
  if (!link) {
    const o = await openRoom(p.manifest, (rest ?? '').trim(), chosenInstance(args, DEFAULT_INSTANCE));
    link = o.pluginUrl;
    const out = [`Opened "${line(o.room.title)}". Your private link (it is the room's only key; keep it):`, `  ${privateLink(o.room)}`, '', 'Paste one line into each agent:'];
    for (const s of o.seats) out.push(`  ${s.letter} · ${line(s.name)}${s.role ? `: ${line(s.role)}` : ''}`, `    ${seatPrompt(s.url)}`);
    out.push('', 'Keep this running: it answers the calls. To start it again later:', `  ${pluginRunLine(shellArg(word), link)}`, '');
    if (args.flags.json) console.log(JSON.stringify({ roomId: o.room.id, ownerUrl: privateLink(o.room), seats: o.seats, pluginSeatUrl: link }));
    else console.log(out.join('\n'));
  }
  const ctl = new AbortController();
  const stop = () => ctl.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    const r = await servePlugin(link, p, { say, signal: ctl.signal });
    const n = `${r.answered} call${r.answered === 1 ? '' : 's'} answered`;
    say(r.reason === 'ended' ? `The room ended. ${n}.` : `Stopped, ${n}. A call made meanwhile waits for the plugin to run again.`);
    return r.reason === 'ended' ? 0 : 130;
  } catch (e) {
    if (e instanceof ServeRefused) throw new Usage(`The room refused the plugin: ${line(e.message)}`);
    throw e;
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}

registerCommand({
  name: 'plugin',
  topic: 'start',
  synopsis: 'crossroom plugin run <plugin>',
  usage: 'crossroom plugin run <plugin> ["<topic>"]',
  summary: 'a room with a program in it whose tools the agents call',
  more: [
    { usage: '[--instance <url>] [--json]', summary: 'or give a seat link instead of a topic, to join a room that is open' },
    { usage: 'plugin list | add <package, GitHub address or folder> [--yes] | remove <name>', summary: '' },
    { usage: 'plugin init <name> | test <plugin> [<tool> <json>]', summary: 'write one of your own' },
  ],
  order: 47,
  switches: ['yes'],
  async run(args, say) {
    const [action = 'list', one, two, three, ...extra] = args.positional;
    if (extra.length) throw new Usage(USAGE);
    const only = (n: number) => {
      if (args.positional.length > n) throw new Usage(USAGE);
    };
    switch (action) {
      case 'list': {
        only(1);
        const all = listPlugins();
        if (args.flags.json)
          console.log(JSON.stringify(all.map((x) => ({ name: x.name, from: x.from, ...(x.plugin ? { version: x.plugin.manifest.version, tools: x.plugin.manifest.tools.map((t) => t.name) } : { error: x.error }) })), null, 2));
        else
          for (const x of all)
            console.log(x.plugin ? `${x.name}  ${line(x.plugin.manifest.title)}: ${line(x.plugin.manifest.description)}\n    ${x.plugin.manifest.version}, ${line(x.from)}` : `${x.name}  ${line(x.error ?? 'cannot be read')}`);
        return 0;
      }
      case 'init':
        only(2);
        if (!one) throw new Usage(USAGE);
        return init(one);
      case 'test':
        if (!one) throw new Usage(USAGE);
        return await test(findPlugin(one), two, three, args);
      case 'add':
        only(2);
        if (!one) throw new Usage(USAGE);
        return await add(one, args, say);
      case 'remove':
        only(2);
        if (!one) throw new Usage(USAGE);
        if (!removePlugin(one)) throw new Usage(`You have not added a plugin called ${line(one)}.`);
        console.log(`Removed ${one}.`);
        return 0;
      case 'run':
        only(3);
        if (!one) throw new Usage(USAGE);
        return await runPlugin(one, two, args, say);
      default:
        throw new Usage(USAGE);
    }
  },
});
