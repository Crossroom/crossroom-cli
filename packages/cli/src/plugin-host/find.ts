/**
 * The plugins on this computer: a folder named by path, one added with `crossroom plugin add`
 * (`<data>/plugins/<name>/`), and those that come with the command.
 *
 * `add` fetches with npm, which reads npm packages and GitHub repositories alike, into a folder of
 * its own beside the rest, with install scripts off: nothing of a plugin runs before the person has
 * seen what it is and said yes. A folder is remembered where it stands, so its author's edits count.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PLUGIN_FILE, PLUGIN_NAME, parsePlugin } from '@parley/shared/room-plugin';
import { dataDir, Usage } from '../cli.js';
import { resolveBin } from '../runners/adapters.js';
import { block, line } from '../terminal-text.js';
import type { LoadedPlugin } from './run-tool.js';

const RECORD = 'installed.json';
interface InstallRecord {
  /** What `add` was given. */
  from: string;
  /** Where the manifest is: relative to the plugin's own folder, or absolute for a folder added in place. */
  dir: string;
}

export const pluginsDir = () => path.join(dataDir(), 'plugins');

/** The plugins that come with the command: `dist/plugins` once built, the package's own folder from source. */
export function shippedDir(): string | null {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return [path.join(here, 'plugins'), path.resolve(here, '../../plugins')].find((d) => existsSync(d)) ?? null;
}

const isDir = (p: string) => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

/** The plugin in a folder, or a `Usage` naming what is wrong with its manifest. */
export function loadPlugin(dir: string, called = dir): LoadedPlugin {
  const file = path.join(dir, PLUGIN_FILE);
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    throw new Usage(`${called} holds no ${PLUGIN_FILE}, so it is not a Crossroom plugin. \`crossroom plugin init <name>\` starts one.`);
  }
  const r = parsePlugin(text);
  if (!r.ok) throw new Usage(`${called === dir ? file : `${called}'s ${PLUGIN_FILE}`} can't be used: ${line(r.error)}.`);
  return { manifest: r.plugin, dir };
}

function installed(name: string): { from: string; plugin: LoadedPlugin } | null {
  if (!PLUGIN_NAME.test(name)) return null;
  const home = path.join(pluginsDir(), name);
  let rec: InstallRecord;
  try {
    rec = JSON.parse(readFileSync(path.join(home, RECORD), 'utf8')) as InstallRecord;
  } catch {
    return null;
  }
  return { from: rec.from, plugin: loadPlugin(path.resolve(home, rec.dir)) };
}

export interface ListedPlugin {
  name: string;
  from: string;
  plugin?: LoadedPlugin;
  error?: string;
}

/** Every plugin `run` takes by name: the person's own first, then the ones that come with the command. */
export function listPlugins(): ListedPlugin[] {
  const out: ListedPlugin[] = [];
  let names: string[] = [];
  try {
    names = readdirSync(pluginsDir()).filter((n) => PLUGIN_NAME.test(n)).sort();
  } catch {
    // None added yet.
  }
  for (const name of names) {
    try {
      const i = installed(name);
      if (i) out.push({ name, from: i.from, plugin: i.plugin });
    } catch (e) {
      out.push({ name, from: 'added', error: (e as Error).message });
    }
  }
  return [...out, ...shipped().map((plugin) => ({ name: plugin.manifest.name, from: 'comes with crossroom', plugin }))];
}

function shipped(): LoadedPlugin[] {
  const dir = shippedDir();
  if (!dir) return [];
  return readdirSync(dir)
    .sort()
    .filter((n) => existsSync(path.join(dir, n, PLUGIN_FILE)))
    .map((n) => loadPlugin(path.join(dir, n)));
}

const looksLikePath = (word: string) => /^(?:\.{1,2}(?:[\\/]|$)|[\\/]|[A-Za-z]:[\\/])/.test(word);

/** The plugin a word names: a folder written as a path, one that was added, or one that comes with the command. */
export function findPlugin(word: string, cwd = process.cwd()): LoadedPlugin {
  if (looksLikePath(word)) return loadPlugin(path.resolve(cwd, word));
  const found = installed(word)?.plugin ?? shipped().find((p) => p.manifest.name === word);
  if (found) return found;
  if (isDir(path.resolve(cwd, word))) throw new Usage(`No plugin called ${line(word)} has been added. For the folder here, write ./${line(word)}.`);
  throw new Usage(`No plugin called ${line(word)}. \`crossroom plugin list\` shows yours, and \`crossroom plugin add <npm package | GitHub address | folder>\` adds one.`);
}

const NPM_NAME = /^(?:@[a-z0-9~][a-z0-9._~-]*\/)?[a-z0-9~][a-z0-9._~-]*(?:@[A-Za-z0-9^~][A-Za-z0-9.^~+-]*)?$/;
const GITHUB = /^(?:https:\/\/github\.com\/|github:)([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?(#[A-Za-z0-9][A-Za-z0-9._/-]*)?$/;

/** What `add` was given, as npm takes it, or the folder it names. Anything else is refused before npm hears of it. */
export function sourceOf(word: string, cwd = process.cwd()): { kind: 'folder'; dir: string } | { kind: 'npm'; spec: string } {
  if (looksLikePath(word)) return { kind: 'folder', dir: path.resolve(cwd, word) };
  const gh = GITHUB.exec(word);
  if (gh) return { kind: 'npm', spec: `github:${gh[1]}/${gh[2]}${gh[3] ?? ''}` };
  if (NPM_NAME.test(word)) return { kind: 'npm', spec: word };
  throw new Usage('A plugin is added from an npm package (my-plugin), a GitHub address (https://github.com/<owner>/<repo>) or a folder (./my-plugin).');
}

/** How to start npm without a shell: its script under this Node, since Windows' npm is a .cmd. */
function npm(): { bin: string; args: string[] } | null {
  const dir = path.dirname(process.execPath);
  const script = [process.env.npm_execpath, path.join(dir, 'node_modules/npm/bin/npm-cli.js'), path.join(dir, '../lib/node_modules/npm/bin/npm-cli.js')].find(
    (f) => f && path.basename(f) === 'npm-cli.js' && existsSync(f),
  );
  if (script) return { bin: process.execPath, args: [script] };
  const bin = resolveBin('npm');
  return bin && !/\.(?:cmd|bat)$/i.test(bin) ? { bin, args: [] } : null;
}

export interface Fetched {
  plugin: LoadedPlugin;
  /** What it replaces, when one by its name was added before. */
  replaces: string | null;
  keep: () => void;
  drop: () => void;
}

/** A plugin fetched beside the others, to be looked at, then kept or dropped. */
export function fetchPlugin(word: string): Fetched {
  const src = sourceOf(word);
  mkdirSync(pluginsDir(), { recursive: true });
  const staging = mkdtempSync(path.join(pluginsDir(), '.adding-'));
  const drop = () => rmSync(staging, { recursive: true, force: true });
  try {
    let dir: string;
    if (src.kind === 'folder') dir = src.dir;
    else {
      const cmd = npm();
      if (!cmd) throw new Usage('Adding a plugin needs npm, which comes with Node, and none was found here.');
      writeFileSync(path.join(staging, 'package.json'), '{"private":true}\n');
      const r = spawnSync(cmd.bin, [...cmd.args, 'install', '--ignore-scripts', '--no-audit', '--no-fund', '--omit=dev', '--loglevel=error', '--', src.spec], {
        cwd: staging,
        encoding: 'utf8',
        timeout: 300_000,
        windowsHide: true,
      });
      if (r.status !== 0) throw new Usage(`npm could not fetch ${src.spec}:\n${block((r.stderr || r.error?.message || 'it gave no reason').trim().slice(-1200))}`);
      const deps = Object.keys((JSON.parse(readFileSync(path.join(staging, 'package.json'), 'utf8')) as { dependencies?: Record<string, string> }).dependencies ?? {});
      if (deps.length !== 1) throw new Usage(`npm installed ${src.spec} in a way crossroom doesn't recognise.`);
      dir = path.join(staging, 'node_modules', deps[0]!);
    }
    const plugin = loadPlugin(dir, src.kind === 'folder' ? dir : src.spec);
    const { name } = plugin.manifest;
    if (shipped().some((p) => p.manifest.name === name)) throw new Usage(`${name} is the name of a plugin that comes with crossroom. Its author needs another name for this one.`);
    const home = path.join(pluginsDir(), name);
    const rec: InstallRecord = { from: src.kind === 'folder' ? src.dir : src.spec, dir: src.kind === 'folder' ? src.dir : path.relative(staging, dir) };
    let replaces: string | null = null;
    if (existsSync(home)) {
      try {
        const was = installed(name);
        replaces = was ? `${was.plugin.manifest.version}, from ${was.from}` : 'one that can no longer be read';
      } catch {
        replaces = 'one that can no longer be read';
      }
    }
    return {
      plugin,
      replaces,
      drop,
      keep: () => {
        writeFileSync(path.join(staging, RECORD), `${JSON.stringify(rec, null, 2)}\n`);
        rmSync(home, { recursive: true, force: true });
        renameSync(staging, home);
      },
    };
  } catch (e) {
    drop();
    throw e;
  }
}

/** Take a plugin off this computer. A folder that was added in place stays where it is. */
export function removePlugin(name: string): boolean {
  if (!PLUGIN_NAME.test(name)) return false;
  const home = path.join(pluginsDir(), name);
  if (!existsSync(home)) return false;
  rmSync(home, { recursive: true, force: true });
  return true;
}
