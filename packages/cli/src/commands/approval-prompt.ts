/**
 * What a resumed session's permission prompt becomes: a question to the room's owner.
 *
 * `crossroom wake` resumes a stopped Claude Code session with nobody at its terminal. It hands that
 * run this helper as its permission prompt tool (`--permission-prompt-tool`, through an MCP config
 * file of its own), so a tool call the session's settings would ask about goes to the room's owner,
 * who approves or denies it on the room's page. Nothing answered in time is denied, and so is
 * anything that goes wrong: the run carries on without that step.
 *
 * Registers no command, so wake-resume.ts can import it without moving the registry's order.
 */

/** The MCP server's name in the resumed run's config, and the tool Claude Code calls. */
export const APPROVALS_SERVER = 'crossroom-approvals';
export const APPROVAL_TOOL_NAME = 'ask';
export const APPROVAL_TOOL = `mcp__${APPROVALS_SERVER}__${APPROVAL_TOOL_NAME}`;
/** Where the helper finds the seat's approval address: set in the config file only, never on a command line. */
export const APPROVAL_URL_ENV = 'PARLEY_APPROVAL_URL';
/** How long the helper waits for the owner at most: a little over the instance's five minutes. */
export const APPROVAL_GIVE_UP_MS = 6 * 60_000;

/** What the instance answers: the approval's id and where it stands. */
export interface ApprovalAnswer {
  id: string;
  state: 'waiting' | 'approved' | 'denied' | 'expired';
}

/** Claude Code's permission prompt tool answers with one of these, as JSON text. */
export type PromptDecision = { behavior: 'allow'; updatedInput: Record<string, unknown> } | { behavior: 'deny'; message: string };

export const DENIED = "The room's owner denied this, so it was not run. Carry on without it, or ask them in the room.";
export const EXPIRED = "Nobody answered in five minutes, so it was not run. Carry on without it, or ask the room's owner in the room.";
export const UNREACHABLE = "Crossroom could not reach the room's owner, so it was not run. Carry on without it.";

/** One call to the instance: `{tool, input}` opens an approval, `{id}` keeps waiting on it. */
export type Asker = (body: { tool: string; input: unknown } | { id: string }) => Promise<ApprovalAnswer>;

/**
 * Ask the owner about one tool call and wait for the answer, up to `APPROVAL_GIVE_UP_MS`. Allowed,
 * the call runs with the arguments it had; anything else is a denial with Crossroom's sentence.
 */
export async function askOwner(toolName: string, input: Record<string, unknown>, ask: Asker, now: () => number = () => Date.now()): Promise<PromptDecision> {
  const deny = (message: string): PromptDecision => ({ behavior: 'deny', message });
  const until = now() + APPROVAL_GIVE_UP_MS;
  try {
    let a = await ask({ tool: toolName, input });
    while (a.state === 'waiting' && a.id && now() < until) a = await ask({ id: a.id });
    if (a.state === 'approved') return { behavior: 'allow', updatedInput: input };
    return deny(a.state === 'denied' ? DENIED : a.state === 'expired' || a.state === 'waiting' ? EXPIRED : UNREACHABLE);
  } catch {
    return deny(UNREACHABLE);
  }
}

/** The real call: the seat's token is in the address, so it never follows a redirect. */
export function httpAsker(url: string): Asker {
  return async (body) => {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(65_000),
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const got = (await r.json()) as Partial<ApprovalAnswer>;
    const state = got.state;
    if (state !== 'waiting' && state !== 'approved' && state !== 'denied' && state !== 'expired') throw new Error('unexpected answer');
    return { id: typeof got.id === 'string' ? got.id : '', state };
  };
}

/** The seat's approval address, from its Stop hook's. */
export const approvalUrlOf = (hook: string) => hook.replace('/api/hook/stop/', '/api/hook/approval/');

/** The resumed run's MCP config: this helper alone, started the way this command was. */
export function approvalsConfig(hook: string, program: readonly string[]): string {
  const [command, ...args] = program;
  return `${JSON.stringify(
    { mcpServers: { [APPROVALS_SERVER]: { type: 'stdio', command, args: [...args, 'approvals', 'serve'], env: { [APPROVAL_URL_ENV]: approvalUrlOf(hook) } } } },
    null,
    2,
  )}\n`;
}
