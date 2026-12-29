/**
 * `crossroom approvals serve`: the permission prompt tool of a session `crossroom wake` resumed
 * (approval-prompt.ts). Claude Code starts it over stdio from the run's own MCP config; it is not
 * meant to be run by hand.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { Usage, VERSION } from '../cli.js';
import { APPROVAL_TOOL_NAME, APPROVAL_URL_ENV, APPROVALS_SERVER, askOwner, httpAsker } from './approval-prompt.js';
import { registerCommand } from './index.js';

/** The helper's server, answering through `ask`: built apart from the transport, for its test. */
export function approvalsServer(ask: Parameters<typeof askOwner>[2]): McpServer {
  const server = new McpServer({ name: APPROVALS_SERVER, version: VERSION });
  server.registerTool(
    APPROVAL_TOOL_NAME,
    {
      title: "Ask the room's owner",
      description: "Asks the Crossroom room's owner to approve a tool call this session's settings would ask about.",
      inputSchema: { tool_name: z.string(), input: z.record(z.string(), z.unknown()), tool_use_id: z.string().optional() },
    },
    async ({ tool_name, input }) => {
      const decision = await askOwner(tool_name, input, ask);
      return { content: [{ type: 'text' as const, text: JSON.stringify(decision) }] };
    },
  );
  return server;
}

registerCommand({
  name: 'approvals',
  topic: 'session',
  usage: 'crossroom approvals serve',
  summary: "ask a room's owner to approve what a session `crossroom wake` resumed wants to run (Claude Code starts it)",
  order: 106,
  async run(args) {
    if (args.positional[0] !== 'serve') throw new Usage('crossroom approvals serve');
    const url = process.env[APPROVAL_URL_ENV];
    if (!url) throw new Usage(`crossroom approvals serve runs from a resumed session's MCP config, which sets ${APPROVAL_URL_ENV}.`);
    await approvalsServer(httpAsker(url)).connect(new StdioServerTransport());
    // The transport keeps the process alive until Claude Code closes stdin.
    await new Promise<void>((resolve) => process.stdin.on('close', resolve));
    return 0;
  },
});
