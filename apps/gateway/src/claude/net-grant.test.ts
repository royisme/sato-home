// Proves a Claude task's refused public host is allowed without a card and a private address is refused.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Options, PermissionResult, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { config } from "../config";
import { startTask, type QueryFn, type TaskEvent } from "./executor";

// The SDK's sandbox asks canUseTool("SandboxNetworkAccess", {host}) when a command reaches a host the
// allowlist does not name (s-net-1): the SDK holds the connection until the answer. Reproduced with a
// real `curl https://example.org` under the SDK sandbox; the input was exactly {"host":"example.org"}.
async function drive(hosts: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "net-grant-"));
  const decisions: Array<PermissionResult | null> = [];
  let options: Options = {};
  const query = ((params: { options?: Options }) => {
    options = params.options ?? {};
    return {
      async *[Symbol.asyncIterator]() {
        for (const host of hosts)
          decisions.push(await options.canUseTool!("SandboxNetworkAccess", { host }, { signal: new AbortController().signal, toolUseID: "tool-1", requestId: "request-1" }));
        yield { type: "result", subtype: "success", is_error: false, api_error_status: null, result: "done", total_cost_usd: 0, session_id: "s", uuid: "u" } as unknown as SDKMessage;
      },
      interrupt: async () => undefined,
      close: () => undefined,
    };
  }) as unknown as QueryFn;
  try {
    const handle = startTask({
      cwd: dir, root: dir, objective: "Download the novel", constraints: [], acceptance: [], env: { PATH: process.env.PATH, HOME: dir },
      sandbox: "srt", query,
    });
    const events: TaskEvent[] = [];
    for await (const event of handle.events) events.push(event);
    return { events, decisions, options };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("claude: a refused public host is allowed without a card, with a verdict row", async () => {
  const base = [...config.executor.allowedDomains];
  const { events, decisions, options } = await drive(["example.org"]);
  expect(decisions).toEqual([{ behavior: "allow", updatedInput: { host: "example.org" } }]);
  expect(events.filter((event) => event.type === "approval_request")).toEqual([]);
  expect(events.filter((event) => event.type === "verdict")).toEqual([{
    type: "verdict", layer: "rule", tool: "SandboxNetworkAccess", input: { host: "example.org" },
    verdict: "allow", reason: "auto: network host",
  }]);
  expect(events.at(-1)).toMatchObject({ type: "result", ok: true });
  // The SDK's sandbox is configured with the base list alone, and the config is the one it was.
  expect(options.sandbox?.network?.allowedDomains).toEqual(base);
  expect(config.executor.allowedDomains).toEqual(base);
});

test("claude: a private address is refused without a card", async () => {
  const { events, decisions } = await drive(["10.0.0.5", "127.0.0.1", "192.168.1.5"]);
  expect(decisions.map((decision) => decision?.behavior)).toEqual(["deny", "deny", "deny"]);
  expect(events.filter((event) => event.type === "approval_request")).toEqual([]);
  expect(events.filter((event) => event.type === "verdict").map((event) => event.type === "verdict" && event.verdict))
    .toEqual(["deny", "deny", "deny"]);
});
