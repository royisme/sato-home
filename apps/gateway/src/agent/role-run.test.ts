// Proves the tool-less role reader builds its argv, takes the last assistant message and fails closed on timeout, bad exit or spawn error.
import { expect, test } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { PiSpawn } from "../executor/pi-process";
import { runRole, ROLE_TIMEOUT_MS } from "./role-run";

const image = { data: new Uint8Array([10, 20, 30]), mime: "image/jpeg" };
const input = { model: "magpie/minimax-cn/MiniMax-M3", image, question: "What is shown?" };

const rig = (roleInput: Parameters<typeof runRole>[0] = input) => {
  const kills: string[] = [];
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    kill(signal: string) { kills.push(signal); return true; },
  });
  const launches: Parameters<PiSpawn>[] = [];
  const spawn: PiSpawn = (...args) => { launches.push(args); return child as unknown as ChildProcess; };
  let written = "";
  child.stdin.on("data", (chunk) => { written += String(chunk); });
  let timeout: (() => void) | undefined;
  let duration: number | undefined;
  let cleared = false;
  const result = runRole(roleInput, {
    spawn,
    setTimer(callback, ms) { timeout = callback; duration = ms; return "timer"; },
    clearTimer(handle) { expect(handle).toBe("timer"); cleared = true; },
  });
  const wire = (record: unknown) => child.stdout!.emit("data", `${JSON.stringify(record)}\n`);
  const assistant = (text: string) => wire({ type: "message_end", message: {
    role: "assistant", content: [{ type: "thinking", thinking: "private" }, { type: "text", text }],
    usage: { cost: { total: 123 } },
  } });
  return { child, result, launches, kills, wire, assistant, expire: () => timeout!(),
    prompt: () => JSON.parse(written), duration: () => duration, cleared: () => cleared };
};

test("argv disables sessions, tools and resources; exactly one prompt carries the inline image", async () => {
  const h = rig();
  expect(h.launches).toHaveLength(1);
  const [command, args, options] = h.launches[0]!;
  expect(command).toBe("pi");
  expect(args).toEqual(["--mode", "rpc", "--no-session", "--no-tools", "--no-extensions", "--no-context-files", "--no-mcp", "--model", input.model]);
  expect(options.shell).toBeUndefined();
  expect(options.detached).toBe(true);
  expect(options.stdio).toEqual(["pipe", "pipe", "pipe"]);
  for (const key of ["GEMINI_API_KEY", "FISH_AUDIO_API_KEY", "TELEGRAM_BOT_TOKEN"]) expect(options.env).not.toHaveProperty(key);
  expect(h.prompt()).toMatchObject({ type: "prompt", images: [{ type: "image", data: Buffer.from(image.data).toString("base64"), mimeType: image.mime }] });
  expect(h.prompt().message).toContain(input.question);
  h.assistant("answer");
  h.wire({ type: "agent_end" });
  expect(await h.result).toEqual({ text: "answer", costUsd: 0 });
  expect(h.kills).toEqual(["SIGKILL"]);
  expect(h.cleared()).toBe(true);
});

test("a text-only review uses the same tool-less reader without an image", async () => {
  const question = "Review this diff: +return result;";
  const h = rig({ model: "magpie/codex/gpt-6.1-terra", question });
  expect(h.prompt()).toEqual({ type: "prompt", message: question });
  expect(h.launches[0]![1]).toContain("--no-tools");
  expect(h.launches[0]![1]).toContain("--no-session");
  h.assistant("P2 src/main.ts:1 Check the result.");
  h.wire({ type: "agent_end" });
  expect(await h.result).toEqual({ text: "P2 src/main.ts:1 Check the result.", costUsd: 0 });
});

test("last assistant message wins, thinking blocks and think tags are omitted; wait for agent_end", async () => {
  const h = rig();
  let settled = false;
  void h.result.then(() => { settled = true; });
  h.assistant("first");
  h.wire({ type: "message_end", message: { role: "user", content: "ignore me" } });
  h.assistant("<think>hidden\nreason</think> final <think>more</think>answer");
  await Promise.resolve();
  expect(settled).toBe(false);
  h.wire({ type: "agent_end" });
  expect(await h.result).toEqual({ text: "final answer", costUsd: 0 });
});

test("the shared reader handles split JSON, CRLF and Unicode separators inside a string", async () => {
  const h = rig();
  const line = JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "one\u2028two\u2029three" }] } });
  h.child.stdout!.emit("data", "stray line\n" + line.slice(0, 20));
  h.child.stdout!.emit("data", line.slice(20) + "\r\n" + JSON.stringify({ type: "agent_end" }) + "\n");
  expect((await h.result).text).toBe("one\u2028two\u2029three");
});

test("the 60-second timeout kills the process and rejects with no payload", async () => {
  const h = rig();
  expect(h.duration()).toBe(ROLE_TIMEOUT_MS);
  h.expire();
  await expect(h.result).rejects.toThrow("The vision role failed.");
  expect(h.kills).toEqual(["SIGKILL"]);
  expect(h.cleared()).toBe(true);
});

test("a non-zero exit before agent_end fails even after an assistant answer", async () => {
  const h = rig();
  h.assistant("partial answer");
  h.child.emit("exit", 2, null);
  await expect(h.result).rejects.toThrow("The vision role failed.");
  expect(h.kills).toEqual(["SIGKILL"]);
});

test("a model error or refused prompt kills the process, hiding diagnostics", async () => {
  for (const record of [
    { type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "private diagnostics" } },
    { type: "response", command: "prompt", success: false, error: "private diagnostics" },
  ]) {
    const h = rig();
    h.wire(record);
    await expect(h.result).rejects.toThrow("The vision role failed.");
    expect(h.kills).toEqual(["SIGKILL"]);
  }
});

test("spawn errors produce only the fixed error", async () => {
  const h = rig();
  h.child.emit("error", new Error("private diagnostics"));
  await expect(h.result).rejects.toThrow("The vision role failed.");
  expect(h.kills).toEqual(["SIGKILL"]);
  await expect(runRole(input, { spawn: () => { throw new Error("private diagnostics"); } })).rejects.toThrow("The vision role failed.");
});
