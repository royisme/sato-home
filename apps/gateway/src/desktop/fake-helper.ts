// Test fixture: a fake desktop helper speaking newline-delimited JSON-RPC on stdio, for desktop.test.ts.
// Each action that reaches it is appended to the file named by argv[2], so a test proves a refusal never did.
import { appendFileSync } from "node:fs";

const actLog = process.argv[2];

const answer = (method: string, params: Record<string, unknown>): unknown => {
  switch (method) {
    case "list_windows":
      return [
        { id: "w1", app: "TextEdit", bundleId: "com.apple.TextEdit", title: "Untitled" },
        { id: "w2", app: "1Password", bundleId: "com.1password.1password", title: "Vault" },
      ];
    case "observe_tree":
      return [
        { ref: "e1", role: "AXButton", name: "OK" },
        { ref: "e2", role: "AXTextField", name: "token sk-abcdefghijklmnopqrstuv" }, // secret-scan: allow
      ];
    case "screenshot":
      return { path: "/tmp/fake-desktop-shot.png" };
    case "act":
      if (actLog) appendFileSync(actLog, `${JSON.stringify(params)}\n`);
      return { done: true, action: params.action, elementRef: params.elementRef };
    default:
      throw new Error(`unknown method ${method}`);
  }
};

const decoder = new TextDecoder();
let buffer = "";
for await (const chunk of Bun.stdin.stream()) {
  buffer += decoder.decode(chunk, { stream: true });
  let nl = buffer.indexOf("\n");
  while (nl >= 0) {
    const line = buffer.slice(0, nl);
    buffer = buffer.slice(nl + 1);
    nl = buffer.indexOf("\n");
    if (!line.trim()) continue;
    const req = JSON.parse(line) as { id: number; method: string; params?: Record<string, unknown> };
    let reply: unknown;
    try {
      reply = { jsonrpc: "2.0", id: req.id, result: answer(req.method, req.params ?? {}) };
    } catch (e) {
      reply = { jsonrpc: "2.0", id: req.id, error: { code: -32601, message: e instanceof Error ? e.message : String(e) } };
    }
    process.stdout.write(`${JSON.stringify(reply)}\n`);
  }
}
