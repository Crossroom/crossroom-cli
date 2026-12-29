/**
 * One call to a plugin's tool: its command started in its own folder, the call as JSON on stdin, the
 * result as JSON on stdout.
 *
 * A process per call keeps a plugin to a few lines in any language, and means an edit to it is in the
 * next call, with nothing to restart. The contract:
 * - stdin: `{"tool": "<name>", "input": <the call's args>}`, then end of file;
 * - exit 0: stdout is the result, one JSON value, held to the tool's output schema;
 * - any other exit: the call failed. `{"error": "<why>"}` on stdout is told to the caller; stderr goes
 *   to this terminal alone, since a stack trace names the paths of the computer it ran on.
 *
 * The environment is a short list plus what the manifest names, so a key in this shell that the
 * plugin did not ask for never reaches it, and Crossroom's own never do at all.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { compileSchemaText, parseJsonValue, validateValue } from '@parley/shared/jsonschema';
import type { PluginManifest, PluginTool } from '@parley/shared/room-plugin';
import { TOOL_ERROR_MAX } from '@parley/shared/typed-tools';
import { resolveBin } from '../runners/adapters.js';
import { killTree } from '../runners/tree.js';

/** A plugin found on this computer: its manifest and the folder it runs in. */
export interface LoadedPlugin {
  manifest: PluginManifest;
  dir: string;
}

export type ToolOutcome = { ok: true; value: unknown } | { ok: false; error: string };

/** The most stdout read before a call is stopped: well past any result a room takes. */
const STDOUT_MAX = 1024 * 1024;

const BASE_ENV = [
  'PATH', 'Path', 'PATHEXT', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TMPDIR', 'TMP', 'TEMP', 'SHELL',
  'SystemRoot', 'SYSTEMROOT', 'SystemDrive', 'ComSpec', 'COMSPEC', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'ProgramFiles', 'ProgramData',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE',
]; // prettier-ignore

export function pluginEnv(manifest: Pick<PluginManifest, 'env'>, from: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const k of [...BASE_ENV, ...manifest.env]) if (from[k] !== undefined) out[k] = from[k];
  return out;
}

/** The manifest's command as an executable: `node` is the one running this, a path is the plugin's own file. */
function commandOf(p: LoadedPlugin): string | null {
  const word = p.manifest.run[0]!;
  if (word === 'node') return process.execPath;
  if (/[\\/]/.test(word)) {
    const file = path.resolve(p.dir, word);
    return existsSync(file) ? file : null;
  }
  return resolveBin(word);
}

export interface RunToolOptions {
  signal?: AbortSignal;
  /** The plugin's own stderr, for the person running it. */
  onStderr?: (text: string) => void;
}

/** Run one call. Resolves with what the room is told; it never throws for something the plugin did. */
export async function runTool(p: LoadedPlugin, tool: PluginTool, input: unknown, o: RunToolOptions = {}): Promise<ToolOutcome> {
  const bin = commandOf(p);
  if (!bin) return { ok: false, error: `${p.manifest.title} could not start: ${p.manifest.run[0]} is not on the computer running it.` };
  if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(bin))
    return { ok: false, error: `${p.manifest.title} could not start: on Windows its run command must be a program, not a .cmd or .bat script.` };
  const ran = await new Promise<{ code: number | null; out: string; why?: 'timeout' | 'stopped' | 'size' | 'spawn' }>((resolve) => {
    const proc = spawn(bin, p.manifest.run.slice(1), {
      cwd: p.dir,
      env: pluginEnv(p.manifest),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      // killTree signals the group a POSIX child leads.
      detached: process.platform !== 'win32',
    });
    const chunks: Buffer[] = [];
    let size = 0;
    let why: 'timeout' | 'stopped' | 'size' | undefined;
    const stop = (reason: 'timeout' | 'stopped' | 'size') => {
      if (why) return;
      why = reason;
      killTree(proc);
    };
    const onAbort = () => stop('stopped');
    const timer = setTimeout(() => stop('timeout'), tool.timeoutSeconds * 1000);
    if (o.signal?.aborted) onAbort();
    o.signal?.addEventListener('abort', onAbort, { once: true });
    const done = (r: { code: number | null; why?: 'spawn' }) => {
      clearTimeout(timer);
      o.signal?.removeEventListener('abort', onAbort);
      resolve({ out: Buffer.concat(chunks).toString('utf8'), ...(why ? { why } : {}), ...r });
    };
    proc.once('error', () => done({ code: null, why: 'spawn' }));
    proc.once('close', (code) => done({ code }));
    proc.stdout.on('data', (b: Buffer) => {
      size += b.length;
      if (size > STDOUT_MAX) stop('size');
      else chunks.push(b);
    });
    proc.stderr.on('data', (b: Buffer) => o.onStderr?.(b.toString('utf8')));
    // A plugin that exits without reading its input closes the pipe under us.
    proc.stdin.on('error', () => {});
    proc.stdin.end(JSON.stringify({ tool: tool.name, input }));
  });
  if (ran.why === 'spawn') return { ok: false, error: `${p.manifest.title} could not start.` };
  if (ran.why === 'timeout') return { ok: false, error: `${tool.name} was stopped after ${tool.timeoutSeconds} seconds without an answer.` };
  if (ran.why === 'stopped') return { ok: false, error: `${p.manifest.title} was stopped before ${tool.name} answered.` };
  if (ran.why === 'size') return { ok: false, error: `${tool.name} printed more than a result can hold.` };
  if (ran.code !== 0) return { ok: false, error: failureOf(ran.out) ?? `${tool.name} failed (exit ${ran.code ?? 'by signal'}).` };
  const parsed = parseJsonValue(ran.out, 'result');
  if ('error' in parsed) return { ok: false, error: `${tool.name} did not print a result Crossroom can take: ${parsed.error}` };
  if (tool.output) {
    const schema = compileSchemaText(tool.output, 'output');
    const problems = 'error' in schema ? [] : validateValue(schema.schema, parsed.value, '/result');
    if (problems.length) return { ok: false, error: `${tool.name} printed a result its own schema refuses: ${problems[0]}` };
  }
  return { ok: true, value: parsed.value };
}

function failureOf(out: string): string | null {
  try {
    const v = JSON.parse(out) as { error?: unknown } | null;
    const t = typeof v?.error === 'string' ? v.error.trim() : '';
    return t ? t.slice(0, TOOL_ERROR_MAX) : null;
  } catch {
    return null;
  }
}
