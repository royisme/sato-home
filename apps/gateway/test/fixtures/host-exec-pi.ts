// Local RPC stand-in for the host_exec path (s-host-1): the real approval hook and the real
// host_exec tool of pi-ask-ext.ts, without a provider. A call that sets `parallel` is not awaited, so
// two dialogs can be open at once. Calls come from calls.json in the working directory; the cursor
// file keeps a later prompt from running them again. Like pi, it settles once per run.
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import approvalExtension from "../../src/executor/pi-approval-ext";
import askExtension from "../../src/executor/pi-ask-ext";

type Call = { toolName: string; input: Record<string, unknown>; parallel?: boolean };
type Ui = {
  confirm(title: string, message: string): Promise<boolean>;
  editor(title: string, prefill?: string): Promise<string | undefined>;
  notify(message: string, type?: string): void;
};
type Tool = { name: string; execute(id: string, params: unknown, signal: AbortSignal, onUpdate: () => void, ctx: { ui: Ui }): Promise<{ content: { text: string }[] }> };

let gate: (call: Call, ctx: { ui: Ui }) => Promise<{ block: true } | undefined>;
approvalExtension({ on: (_event, registered) => { gate = registered as typeof gate; } });
const tools = new Map<string, Tool>();
askExtension({ registerTool: (tool) => { tools.set((tool as unknown as Tool).name, tool as unknown as Tool); } });

const send = (record: Record<string, unknown>) => process.stdout.write(`${JSON.stringify(record)}\n`);
const dialogs = new Map<string, (command: Record<string, unknown>) => void>();
const cursorFile = join(process.cwd(), "cursor.json");
const sessionFile = join(process.cwd(), "session-id.txt");
if (!existsSync(sessionFile)) writeFileSync(sessionFile, randomUUID());
const sessionId = readFileSync(sessionFile, "utf8");
let aborted = false;

const ask = <T>(method: string, fields: Record<string, unknown>, answer: (command: Record<string, unknown>) => T) =>
  new Promise<T>((resolve) => {
    const id = randomUUID();
    dialogs.set(id, (command) => resolve(answer(command)));
    send({ type: "extension_ui_request", id, method, ...fields });
  });

const ui: Ui = {
  confirm: (title, message) => ask("confirm", { title, message }, (command) => command.confirmed === true),
  editor: (title, prefill) =>
    ask("editor", { title, prefill }, (command) => (typeof command.value === "string" ? command.value : undefined)),
  notify: (message, type) => send({ type: "extension_ui_request", id: randomUUID(), method: "notify", message, notifyType: type ?? "info" }),
};

/** One call: the model asked for it, the gate decided, the tool ran. */
async function execute(call: Call, index: number) {
  writeFileSync(cursorFile, String(index + 1));
  send({ type: "message_end", message: {
    role: "assistant", content: [{ type: "toolCall", id: String(index), name: call.toolName, arguments: call.input }],
    usage: { cost: { total: 0.01 } },
  } });
  let text = "blocked";
  if ((await gate(call, { ui })) === undefined) {
    if (call.toolName === "host_exec") {
      const tool = tools.get("host_exec")!;
      text = (await tool.execute(String(index), call.input, new AbortController().signal, () => {}, { ui })).content[0]!.text;
    } else {
      writeFileSync(String(call.input.path), String(call.input.content));
      text = "written";
    }
  }
  send({ type: "tool_execution_end", toolCallId: String(index), result: { content: [{ type: "text", text }] } });
}

async function run() {
  aborted = false;
  const calls = JSON.parse(readFileSync("calls.json", "utf8")) as Call[];
  const cursor = existsSync(cursorFile) ? Number(readFileSync(cursorFile, "utf8")) : 0;
  const open: Promise<void>[] = [];
  for (const [index, call] of calls.entries()) {
    if (index < cursor) continue;
    const done = execute(call, index);
    open.push(done);
    if (call.parallel !== true) await done;
  }
  await Promise.all(open);
  send({ type: "agent_settled", aborted });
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
    if (command.type === "prompt") void run();
    if (command.type === "extension_ui_response") dialogs.get(String(command.id))?.(command);
    if (command.type === "abort") {
      send({ type: "response", id: command.id, command: "abort", success: true });
      aborted = true;
    }
  }
});
setInterval(() => {}, 60_000);
