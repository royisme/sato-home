// The agent's own MCP servers in a pi task (k-ext-1). pi loads this file with `-e`, beside
// pi-approval-ext.ts, when pi-session.ts found at least one server the load guard keeps in the file
// HOMEAGENT_MCP_FILE names. It builds pi's own MCP support with a reader that returns nothing, so pi
// reads no `mcp.json` of the owner's (`--no-mcp` stays on), and registers each server the guard keeps,
// judged again here with the task's scope. A call to a server's tool passes pi-approval-ext.ts like
// any call (claude/policy.ts allows it with a verdict row).
//
// A stdio server's environment gets an empty value for every inherited variable outside the kept
// environment (mcp-load.ts `blankedEnv`), so no provider key and no HOMEAGENT_* value reaches it. A shared key
// the owner bound to a server in `~/.homeagent/mcp-key-scopes.json` (k-mcpkey-1) reaches that server only: as a
// pi literal in its own `env`/`headers`/`oauth` references, and in a stdio server's environment. The keys are
// read from HOMEAGENT_KEYS_HOME (the gateway's home, set by pi-session.ts), else `~/.homeagent`; HOMEAGENT_HOME
// in this child is the scope's `~`. `blankedEnv` blanks HOMEAGENT_KEYS_HOME for every server.
// Imports name the file, as pi's extension loader wants; nothing imported here reads the gateway's config.

import { createMcpExtension } from "@earendil-works/pi-coding-agent";
import { registerScopedMcpServers } from "./mcp-load.ts";
import { scope } from "./task-scope.ts";

/** The slice of pi's extension API this file touches (pi `docs/extensions.md`, registerMcpServer). */
type ExtensionApi = { registerMcpServer(name: string, config: Record<string, unknown>): void };

export default async function (pi: ExtensionApi) {
  await createMcpExtension({ loadConfig: () => ({ servers: [], errors: [] }) })(pi);
  registerScopedMcpServers(pi, scope());
}
