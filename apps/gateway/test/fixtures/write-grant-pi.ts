// Local RPC stand-in: the real approval hook and filesystem operations, without a provider.
// A call may carry the text it produced (`result`): that is how a sandbox-denied write reaches
// the client, and the gateway reads the path out of it. A call may also carry the line srt writes to
// stderr when its allowlist refuses a host (`stderr`): that is how a refused host reaches the client.
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import approvalExtension from "../../src/executor/pi-approval-ext";

type Call = { toolName: string; input: Record<string, unknown>; result?: string; stderr?: string };
type Handler = (call: Call, ctx: { ui: { confirm(title: string, message: string): Promise<boolean>; notify?(message: string, type?: string): void } }) =>
  Promise<{ block: true; reason?: string } | undefined>;
let handler: Handler;
approvalExtension({ on: (_event, registered) => { handler = registered; } });
const send = (record: Record<string, unknown>) => process.stdout.write(`${JSON.stringify(record)}\n`);
const dialogs = new Map<string, (allowed: boolean) => void>();
let aborted = false;
let onAbort: (() => void) | undefined;
const cursorFile = join(process.cwd(), "cursor.json");
const sessionFile = join(process.cwd(), "session-id.txt");
if (!existsSync(sessionFile)) writeFileSync(sessionFile, randomUUID());
const sessionId = readFileSync(sessionFile, "utf8");

/** The call the client asks to retry, if the prompt carries one. */
const retryOf = (message: string): Call | undefined => {
  const marker = "Retry this exact call, then continue:\n";
  const at = message.indexOf(marker);
  if (at < 0) return undefined;
  try {
    // The call is one line of JSON; what follows it (the owner's words) is not part of it.
    const line = message.slice(at + marker.length).split("\n")[0] ?? "";
    const parsed: unknown = JSON.parse(line);
    if (parsed === null || typeof parsed !== "object") return undefined;
    const call = parsed as { tool?: unknown; input?: unknown };
    if (typeof call.tool !== "string") return undefined;
    return {
      toolName: call.tool,
      input: (call.input ?? {}) as Record<string, unknown>,
    };
  } catch {
    return undefined;
  }
};

/** One call: the model asked for it, the gate decided, the tool ran (or the sandbox closed it). */
async function execute(call: Call, index: number, track = true) {
  // The cursor moves before the call runs: a call the next session retries is the one the client
  // asks for, not one the list runs twice.
  if (track) writeFileSync(cursorFile, String(index + 1));
  send({ type: "message_end", message: {
    role: "assistant", content: [{ type: "toolCall", id: String(index), name: call.toolName, arguments: call.input }],
    usage: { cost: { total: 0.01 } },
  } });
  const blocked = await handler(call, { ui: {
    confirm: (title, message) => new Promise<boolean>((resolve) => {
      const id = randomUUID();
      dialogs.set(id, resolve);
      send({ type: "extension_ui_request", id, method: "confirm", title, message });
    }),
    notify: (message, type) => {
      send({ type: "extension_ui_request", id: randomUUID(), method: "notify", message, notifyType: type ?? "info" });
    },
  } });
  let text = "blocked";
  if (blocked === undefined) {
    if (call.result !== undefined) text = call.result;
    else if (call.toolName === "bash") text = "done";
    else {
      try {
        const path = String(call.input.path);
        const content = call.toolName === "edit"
          ? readFileSync(path, "utf8").replace(String(call.input.oldText), String(call.input.newText))
          : String(call.input.content);
        writeFileSync(path, content);
        text = "written";
      } catch (error) { text = String(error); }
    }
  }
  if (call.stderr !== undefined) {
    process.stderr.write(call.stderr);
    // srt prints it while the command runs, well before the result: the client reads the other pipe.
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  send({ type: "tool_execution_end", toolCallId: String(index), result: { content: [{ type: "text", text }] } });
  // The model's next turn takes a while; the client may abort the session meanwhile.
  if (call.stderr !== undefined) await new Promise((resolve) => { onAbort = () => resolve(undefined); setTimeout(resolve, 300); });
}

async function run(message: string) {
  // The approved call runs again first (the client asks for it), then the calls the model had left.
  const retry = retryOf(message);
  if (retry !== undefined) await execute(retry, 1000, false);
  const calls = JSON.parse(readFileSync("calls.json", "utf8")) as Call[];
  const cursor = existsSync(cursorFile) ? Number(readFileSync(cursorFile, "utf8")) : 0;
  for (const [index, call] of calls.entries()) {
    if (index < cursor) continue;
    await execute(call, index);
    if (call.stderr !== undefined && aborted) return;
  }
  send({ type: "agent_settled", aborted: false });
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let end: number;
  while ((end = buffer.indexOf("\n")) >= 0) {
    const command = JSON.parse(buffer.slice(0, end)) as Record<string, unknown>;
    buffer = buffer.slice(end + 1);
    if (command.type === "get_state")
      send({ type: "response", id: command.id, command: "get_state", success: true, data: { sessionId } });
    if (command.type === "prompt") void run(String(command.message ?? ""));
    if (command.type === "extension_ui_response") dialogs.get(String(command.id))?.(command.confirmed === true);
    if (command.type === "abort") {
      aborted = true;
      onAbort?.();
      send({ type: "response", id: command.id, command: "abort", success: true });
      send({ type: "agent_settled", aborted: true });
    }
  }
});
setInterval(() => {}, 60_000);
