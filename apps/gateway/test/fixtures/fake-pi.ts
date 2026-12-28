// A stand-in for `pi --mode rpc` (pi `docs/rpc.md`, `rpc-commands.md`, `json.md`): it speaks the same
// JSONL protocol on stdin and stdout, so `src/executor/pi.ts` is exercised through its real spawn,
// framing and event mapping with no pi, no provider and no model call. Scenario names come from
// `FAKE_PI_SCENARIO`, which the test sets on the spawn options (the executor's own env allowlist drops
// it, so this also shows the allowlist does not leak).
//
// Scenarios:
//   events     get_state, then one assistant turn: text, a tool call, its result, settled
//   approval   a `confirm` dialog parks the run until the response says yes or no
//   steer      a `steer` command becomes a progress event (the text the test sent comes back)
//   exit       responds to the prompt, then exits 3 without a result (a child that dies mid-run)
//   abort      answers `abort`, then keeps the process alive: only a kill ends it
//   run        one tool call, then an approval dialog for ./check.sh; the response ends the run
//              (the whole timeline the driver prints, in one child)
//   idle       one tool round, then a text-only message (a `progress` with no tool in flight) and a
//              later tool call: `--kill-when-idle` must kill on that progress, before the next call.
//              With `--session` (a resume) the same scenario settles at once, so recovery finishes.
//   interrupt  the first prompt runs and never settles (only an abort ends it); a later prompt answers
//              "new instruction ran" and settles
//   scope      loads the real approval extension from the `-e` path and drives two bash calls
//              through it: an ordinary command (allowed, no dialog) and a hard stop (a dialog); the
//              response ends the run
//   ask        a `select` dialog parks the run until the client answers with a value
//   input      an `input` dialog; the client must answer it at once with `cancelled`
//   longtool   a bash call with a timeout that streams output and never ends by itself: a `steer`
//              ends the call (s-prog-1: the live record follows it from tool_use to tool_result)

const scenario = process.env.FAKE_PI_SCENARIO ?? "events";

const send = (record: Record<string, unknown>) => process.stdout.write(`${JSON.stringify(record)}\n`);

const USAGE = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0.01, output: 0.0023, cacheRead: 0, cacheWrite: 0, total: 0.0123 } };

/** One full assistant turn, including a tool call, as JSON mode emits it (docs/json.md). */
const oneTurn = (text: string) => {
  send({ type: "agent_start" });
  send({ type: "turn_start" });
  send({
    type: "message_end",
    message: {
      role: "assistant",
      content: [
        { type: "text", text },
        { type: "toolCall", id: "call_1", name: "bash", arguments: { command: "git status --short" } },
      ],
      stopReason: "toolUse",
      usage: USAGE,
      timestamp: Date.now(),
    },
  });
  send({ type: "tool_execution_start", toolCallId: "call_1", toolName: "bash", args: { command: "git status --short" } });
  // pi streams the tool's output while it runs; the executor reads it and emits no task event.
  send({
    type: "tool_execution_update",
    toolCallId: "call_1",
    toolName: "bash",
    args: { command: "git status --short" },
    partialResult: { content: [{ type: "text", text: " M src/a.ts" }], details: {} },
  });
  send({
    type: "tool_execution_end",
    toolCallId: "call_1",
    toolName: "bash",
    result: { content: [{ type: "text", text: " M src/a.ts" }], details: {} },
    isError: false,
  });
  send({ type: "turn_end", message: {}, toolResults: [] });
  send({ type: "agent_end", messages: [], willRetry: false });
  send({ type: "agent_settled", aborted: false });
};

/** The `longtool` scenario: a call that prints twice (with colours and CRLF) and keeps running. */
const longTool = () => {
  const args = { command: "sleep 1000", timeout: 1100 };
  const update = (text: string) =>
    send({
      type: "tool_execution_update",
      toolCallId: "call_long",
      toolName: "bash",
      args,
      partialResult: { content: [{ type: "text", text }], details: {} },
    });
  send({ type: "agent_start" });
  send({ type: "turn_start" });
  send({
    type: "message_end",
    message: {
      role: "assistant",
      content: [
        { type: "text", text: "running the build" },
        { type: "toolCall", id: "call_long", name: "bash", arguments: args },
      ],
      stopReason: "toolUse",
      usage: USAGE,
      timestamp: Date.now(),
    },
  });
  send({ type: "tool_execution_start", toolCallId: "call_long", toolName: "bash", args });
  update("");
  update("\u001b[32mbuilding\u001b[0m\r\nstep 1 of 3\r\n");
  update("\u001b[32mbuilding\u001b[0m\r\nstep 1 of 3\r\nstep 2 of 3\r\n");
};

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let index = buffer.indexOf("\n");
  while (index >= 0) {
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    if (line.trim() !== "") onCommand(JSON.parse(line) as Record<string, unknown>);
    index = buffer.indexOf("\n");
  }
});

/** The parked approval of the `approval` scenario: resolved by the matching extension_ui_response. */
let parked: { id: string } | undefined;

/** One `confirm` the extension is waiting on (the `scope` scenario), by request id. */
const pendingDialogs = new Map<string, (confirmed: boolean) => void>();

/** The `-e` path the executor passed: the approval extension pi would load. */
const extensionArg = (() => {
  const at = process.argv.indexOf("-e");
  return at >= 0 ? process.argv[at + 1] : undefined;
})();

/** The session a resume names: `--session <id>` is present only on a restart pass. */
const resumedSession = (() => {
  const at = process.argv.indexOf("--session");
  return at >= 0 ? process.argv[at + 1] : undefined;
})();

type ScopeEvent = { toolName: string; toolCallId?: string; input: Record<string, unknown> };
type ScopeHandler = (
  event: ScopeEvent,
  ctx: { ui: { confirm(title: string, message: string): Promise<boolean> } },
) => Promise<{ block: true; reason?: string } | undefined>;

/**
 * The `scope` scenario: the real extension decides two bash calls, as pi would run them, so the
 * test sees the scope the executor's env gives it and what it allows without a dialog. Nothing
 * here decides anything itself.
 */
const scopeRun = async () => {
  if (extensionArg === undefined) throw new Error("the scope scenario needs an -e extension path");
  const extension = (await import(extensionArg)) as {
    default(pi: { on(event: "tool_call", handler: ScopeHandler): void }): void;
  };
  const handlers: ScopeHandler[] = [];
  extension.default({ on: (_event, handler) => handlers.push(handler) });
  const handler = handlers[0];
  if (handler === undefined) throw new Error("the extension registered no tool_call handler");

  const commands = ["ls", "git push"];
  send({ type: "agent_start" });
  send({ type: "turn_start" });
  for (const [index, command] of commands.entries()) {
    const toolCallId = `call_${index + 1}`;
    send({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: toolCallId, name: "bash", arguments: { command } }],
        stopReason: "toolUse",
        usage: USAGE,
        timestamp: Date.now(),
      },
    });
    const id = `scope-${index + 1}`;
    const verdict = await handler(
      { toolName: "bash", toolCallId, input: { command } },
      {
        ui: {
          confirm: (title, message) =>
            new Promise<boolean>((resolve) => {
              pendingDialogs.set(id, resolve);
              send({ type: "extension_ui_request", id, method: "confirm", title, message });
            }),
        },
      },
    );
    send({
      type: "tool_execution_end",
      toolCallId,
      toolName: "bash",
      result: { content: [{ type: "text", text: verdict === undefined ? "ran" : "blocked" }], details: {} },
      isError: false,
    });
  }
  send({ type: "turn_end", message: {}, toolResults: [] });
  send({ type: "agent_end", messages: [], willRetry: false });
  send({ type: "agent_settled", aborted: false });
};

let prompts = 0;

const onCommand = (command: Record<string, unknown>) => {
  const id = command.id as string | undefined;

  if (command.type === "get_state") {
    send({
      type: "response",
      id,
      command: "get_state",
      success: true,
      data: { sessionId: "sess-fake-1", sessionFile: "/tmp/fake-session.jsonl", isStreaming: false },
    });
    return;
  }

  if (command.type === "extension_ui_response") {
    const resolve = pendingDialogs.get(String(command.id));
    if (resolve !== undefined) {
      pendingDialogs.delete(String(command.id));
      resolve(command.confirmed === true);
      return;
    }
    // The question the ask tool asked (s-ask-1): the client answers with the chosen option.
    if (command.id === "ask-1") {
      const text = command.cancelled === true ? "answered: cancelled" : `answered: ${String(command.value)}`;
      send({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop", usage: USAGE, timestamp: Date.now() } });
      send({ type: "agent_settled", aborted: false });
      return;
    }
    // The free-text dialog nobody answers: the client must refuse it at once.
    if (command.id === "input-1") {
      const text = command.cancelled === true ? "input: cancelled" : `input: ${String(command.value)}`;
      send({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop", usage: USAGE, timestamp: Date.now() } });
      send({ type: "agent_settled", aborted: false });
      return;
    }
    if (parked !== undefined && command.id === parked.id) {
      const allowed = command.confirmed === true;
      parked = undefined;
      send({
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: allowed ? "allowed by the owner" : "denied by the owner" }],
          stopReason: "stop",
          usage: USAGE,
          timestamp: Date.now(),
        },
      });
      send({ type: "agent_settled", aborted: false });
    }
    return;
  }

  if (command.type === "prompt") {
    send({ type: "response", id, command: "prompt", success: true, data: { disposition: "started" } });
    if (scenario === "events") oneTurn("first answer");
    if (scenario === "approval") {
      parked = { id: "appr-1" };
      send({
        type: "extension_ui_request",
        id: "appr-1",
        method: "confirm",
        title: "homeagent: bash",
        message: JSON.stringify({ tool: "bash", input: { command: "bun test" }, reason: "Bash: not the check argv" }),
      });
    }
    if (scenario === "run") {
      send({ type: "agent_start" });
      send({ type: "turn_start" });
      send({
        type: "message_end",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "appending the line" },
            { type: "toolCall", id: "call_1", name: "bash", arguments: { command: "git status --short" } },
          ],
          stopReason: "toolUse",
          usage: USAGE,
          timestamp: Date.now(),
        },
      });
      send({ type: "tool_execution_start", toolCallId: "call_1", toolName: "bash", args: { command: "git status --short" } });
      send({
        type: "tool_execution_end",
        toolCallId: "call_1",
        toolName: "bash",
        result: { content: [{ type: "text", text: " M hello.txt" }], details: {} },
        isError: false,
      });
      parked = { id: "appr-run" };
      send({
        type: "extension_ui_request",
        id: "appr-run",
        method: "confirm",
        title: "homeagent: bash",
        message: JSON.stringify({
          tool: "bash",
          input: { command: "./check.sh" },
          reason: "Bash: the project's check argv",
        }),
      });
    }
    if (scenario === "interrupt") {
      prompts += 1;
      if (prompts > 1) {
        send({
          type: "message_end",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "new instruction ran" }],
            stopReason: "stop",
            usage: USAGE,
            timestamp: Date.now(),
          },
        });
        send({ type: "agent_settled", aborted: false });
      }
    }
    if (scenario === "scope") void scopeRun();
    if (scenario === "longtool") longTool();
    if (scenario === "verdicts") {
      // Two fire-and-forget notifications the gate would send during one turn (s-aud-1): a verdict
      // on every tool call and, for a protected path, the refusal after it. Nothing here decides
      // anything itself.
      send({
        type: "extension_ui_request",
        id: "verdict-1",
        method: "notify",
        message: JSON.stringify({
          homeagent: "verdict",
          layer: "rule",
          tool: "Read",
          input: { file_path: "src/a.ts" },
          verdict: "allow",
          reason: "Read: inside the agent home",
        }),
      });
      send({
        type: "extension_ui_request",
        id: "verdict-2",
        method: "notify",
        message: JSON.stringify({
          homeagent: "verdict",
          layer: "rule",
          tool: "Bash",
          input: { command: "bun test x.test.ts" },
          verdict: "ask",
          reason: "Bash: not the check argv",
        }),
      });
      send({
        type: "extension_ui_request",
        id: "verdict-3",
        method: "notify",
        message: JSON.stringify({ homeagent: "refused", path: "/Users/alice/.ssh/id_rsa", reason: "under ~/.ssh" }),
      });
      send({
        type: "extension_ui_request",
        id: "verdict-4",
        method: "notify",
        message: JSON.stringify({ homeagent: "not-ours" }),
      });
      oneTurn("done");
    }
    if (scenario === "ask") {
      send({
        type: "extension_ui_request",
        id: "ask-1",
        method: "select",
        title: "Which one?",
        options: ["A", "B"],
      });
    }
    if (scenario === "input") {
      send({
        type: "extension_ui_request",
        id: "input-1",
        method: "input",
        title: "Your name?",
        placeholder: "type something",
      });
    }
    if (scenario === "idle") {
      if (resumedSession !== undefined) {
        // A resumable row: one short turn that settles, so the recovery pass can finish.
        send({ type: "agent_start" });
        send({ type: "turn_start" });
        send({
          type: "message_end",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "resumed and done" }],
            stopReason: "stop",
            usage: USAGE,
            timestamp: Date.now(),
          },
        });
        send({ type: "turn_end", message: {}, toolResults: [] });
        send({ type: "agent_end", messages: [], willRetry: false });
        send({ type: "agent_settled", aborted: false });
      } else {
        // Round one: a text block and a tool call in the same message (progress, then tool_use).
        send({ type: "agent_start" });
        send({ type: "turn_start" });
        send({
          type: "message_end",
          message: {
            role: "assistant",
            content: [
              { type: "text", text: "looking at the file" },
              { type: "toolCall", id: "call_1", name: "bash", arguments: { command: "git status --short" } },
            ],
            stopReason: "toolUse",
            usage: USAGE,
            timestamp: Date.now(),
          },
        });
        send({ type: "tool_execution_start", toolCallId: "call_1", toolName: "bash", args: { command: "git status --short" } });
        send({
          type: "tool_execution_end",
          toolCallId: "call_1",
          toolName: "bash",
          result: { content: [{ type: "text", text: " M hello.txt" }], details: {} },
          isError: false,
        });
        // Between rounds: a text-only message is the `progress` the driver kills on (no tool in flight).
        send({
          type: "message_end",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "moving on to the next round" }],
            stopReason: "stop",
            usage: USAGE,
            timestamp: Date.now(),
          },
        });
        // The next tool call the driver must never record: it kills on the progress above.
        send({
          type: "message_end",
          message: {
            role: "assistant",
            content: [{ type: "toolCall", id: "call_2", name: "bash", arguments: { command: "./check.sh" } }],
            stopReason: "toolUse",
            usage: USAGE,
            timestamp: Date.now(),
          },
        });
      }
    }
    if (scenario === "exit") process.exit(3);
    return;
  }

  if (command.type === "steer") {
    send({ type: "response", id, command: "steer", success: true, data: { disposition: "queued" } });
    if (scenario === "longtool") {
      send({
        type: "tool_execution_end",
        toolCallId: "call_long",
        toolName: "bash",
        result: { content: [{ type: "text", text: "build done" }], details: {} },
        isError: false,
      });
    }
    send({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: `steered: ${String(command.message)}` }],
        stopReason: "stop",
        usage: USAGE,
        timestamp: Date.now(),
      },
    });
    send({ type: "agent_settled", aborted: false });
    return;
  }

  if (command.type === "abort") {
    send({ type: "response", id, command: "abort", success: true });
    send({ type: "agent_settled", aborted: true });
    return;
  }
};

// A pending interval keeps the process alive until the executor kills the group (cancel, or the test's
// own cleanup); without it the loop would end as soon as stdin pauses.
setInterval(() => {}, 60_000);
