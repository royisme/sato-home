// Request recording, retention and Telegram delivery preserve the request and scrub stored secrets without model calls.
import { afterEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { GenerateContentParameters } from "@google/genai";
import { createPromptRecordExtension } from "../agent/prompt-record";
import { createTelegramCommands, helpText } from "../channels/telegram/telegram-commands";
import type { Telegram } from "../channels/telegram/telegram";
import { pruneNdjson } from "./log";
import { promptCalls, recordPrompt } from "./prompt-record";

const dirs: string[] = [];
const temporary = () => {
  const dir = mkdtempSync(join(tmpdir(), "ha-prompts-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const payload = (secret = "plain text"): GenerateContentParameters => ({
  model: "gemini-3.5-flash-lite",
  config: {
    systemInstruction: `Host prefix\nSystem ${secret}`,
    tools: [{ functionDeclarations: [{
      name: "lookup", description: `Read ${secret}`,
      parametersJsonSchema: { type: "object", properties: { query: { type: "string", description: secret } } },
    }] }],
  },
  contents: [
    { role: "user", parts: [{ text: "earlier" }] },
    { role: "model", parts: [{ text: "answer" }] },
    { role: "user", parts: [{ text: `Newest ${secret}\nfull input` }] },
    { role: "model", parts: [{ functionCall: { name: "lookup", args: {} } }] },
    { role: "user", parts: [{ functionResponse: { name: "lookup", response: { result: "done" } } }] },
  ],
});

/** The owner conversation's id: every record through the registry is the owner's (k-self-1). */
const OWNER = 0 as ConversationId;

const handler = (dir: string) => {
  const registration = createPromptRecordExtension(dir).hooks?.[0] as unknown as {
    handlers: {
      beforeProviderRequest(
        request: { model: { api: string; provider: string; id: string }; payload: unknown },
        hookApi: { conversationId: ConversationId },
      ): unknown;
    };
  };
  return (body: unknown, api = "google-generative-ai", conversationId = OWNER) => registration.handlers.beforeProviderRequest({
    model: { api, provider: "google", id: "gemini-3.5-flash-lite" }, payload: body,
  }, { conversationId });
};
const logFile = (dir: string) => join(dir, "logs", readdirSync(join(dir, "logs"))[0]!);
const rows = (dir: string) => readFileSync(logFile(dir), "utf8").trim().split("\n").map((line) => JSON.parse(line));

test("the provider hook records one scrubbed request, returns nothing and never mutates its payload", () => {
  const dir = temporary();
  const previous = process.env.GEMINI_API_KEY;
  const secret = "fixture-only-private-value";
  process.env.GEMINI_API_KEY = secret;
  try {
    const body = payload(secret);
    const original = JSON.stringify(body);
    const record = handler(dir);
    expect(record(body)).toBeUndefined();
    expect(JSON.stringify(body)).toBe(original);
    expect(rows(dir)).toHaveLength(1);
    const [row] = rows(dir);
    expect(row).toMatchObject({
      kind: "owner", model: "google/gemini-3.5-flash-lite", input: "Newest [secret]\nfull input", history: 2,
      chars: { system: "Host prefix\nSystem [secret]".length },
    });
    expect(row.at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(row.hash).toMatch(/^[a-f0-9]{64}$/);
    const prompts = join(dir, "prompts");
    const snapshot = `${row.hash.slice(0, 12)}.md`;
    expect(readdirSync(prompts).sort()).toEqual([snapshot, "latest-owner.md"].sort());
    const full = readFileSync(join(prompts, snapshot), "utf8");
    expect(full).toContain("Host prefix\nSystem [secret]");
    expect(full).toContain("## lookup\n\nRead [secret]");
    expect(full).toContain('"query"');
    expect(readFileSync(join(prompts, "latest-owner.md"), "utf8")).toContain("Newest [secret]\nfull input");
    const before = statSync(join(prompts, snapshot));
    record(body);
    expect(rows(dir)).toHaveLength(2);
    expect(readdirSync(prompts)).toHaveLength(2);
    expect(statSync(join(prompts, snapshot)).mtimeMs).toBe(before.mtimeMs);
    expect(statSync(join(prompts, snapshot)).ino).toBe(before.ino);
    for (const directory of ["logs", "prompts"]) {
      expect(statSync(join(dir, directory)).mode & 0o777).toBe(0o700);
      for (const name of readdirSync(join(dir, directory))) {
        const file = join(dir, directory, name);
        expect(readFileSync(file, "utf8")).not.toContain(secret);
        expect(statSync(file).mode & 0o777).toBe(0o600);
      }
    }
  } finally {
    if (previous === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = previous;
  }
});

test("every record is the owner's and unknown APIs record only metadata and JSON size", () => {
  const dir = temporary();
  const record = handler(dir);
  record(payload(), "google-generative-ai");
  const body = { privateText: "not stored", unicode: "中文" };
  expect(record(body, "another-api")).toBeUndefined();
  expect(rows(dir)[1]).toEqual({
    at: expect.any(String), kind: "owner", model: "google/gemini-3.5-flash-lite",
    payloadBytes: Buffer.byteLength(JSON.stringify(body)),
  });
  expect(readdirSync(join(dir, "prompts"))).toContain("latest-owner.md");
});

test("a chat-completions request (magpie, the strong controller) records its system text, tools and newest user input", () => {
  const dir = temporary();
  const record = handler(dir);
  const body = {
    messages: [
      { role: "system", content: "Host prefix" },
      { role: "user", content: "older" },
      { role: "assistant", content: "reply" },
      { role: "user", content: [{ type: "text", text: "[dream] newest" }] },
    ],
    tools: [{ type: "function", function: { name: "memory_edit", description: "Edit a memory file", parameters: { type: "object" } } }],
  };
  expect(record(body, "openai-completions")).toBeUndefined();
  expect(rows(dir)[0]).toMatchObject({ kind: "owner", input: "[dream] newest", history: 2, chars: { system: "Host prefix".length } });
  const latest = readFileSync(join(dir, "prompts", "latest-owner.md"), "utf8");
  expect(latest).toContain("Host prefix");
  expect(latest).toContain("memory_edit");
});

test("input changes replace latest but reuse the same system and tools snapshot", () => {
  const dir = temporary();
  const request = { kind: "brief", model: "executor", system: "system", tools: [], input: "first", historyCount: 0 };
  recordPrompt(request, dir);
  const hash = rows(dir)[0].hash;
  recordPrompt({ ...request, input: "second" }, dir);
  expect(rows(dir)[1].hash).toBe(hash);
  expect(readdirSync(join(dir, "prompts"))).toHaveLength(2);
  expect(readFileSync(join(dir, "prompts", "latest-brief.md"), "utf8")).toContain("second");
});

test("newest calls keep only kind, model and lastAt per pair since module load", () => {
  const dir = temporary();
  const first = Date.now();
  const clock = spyOn(Date, "now").mockReturnValue(first);
  const request = { kind: "k-modelview-pairs", model: "first-model", payloadBytes: 1 };
  try {
    recordPrompt(request, dir);
    clock.mockReturnValue(first + 10);
    recordPrompt(request, dir);
    clock.mockReturnValue(first + 20);
    recordPrompt({ ...request, model: "second-model" }, dir);
    const facts = promptCalls();
    expect(facts.since).toBeLessThanOrEqual(first);
    expect(facts.calls.filter((call) => call.kind === request.kind)).toEqual([
      { kind: request.kind, model: "first-model", lastAt: first + 10 },
      { kind: request.kind, model: "second-model", lastAt: first + 20 },
    ]);
  } finally { clock.mockRestore(); }
});

test("a write failure still notes the call and emits one stage line without failing the request", () => {
  const dir = temporary();
  writeFileSync(join(dir, "blocked"), "not a directory");
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    expect(() => recordPrompt({ kind: "k-modelview-write-failure", model: "model", system: "", tools: [], input: "input", historyCount: 0 }, join(dir, "blocked"))).not.toThrow();
    expect(promptCalls().calls).toContainEqual({ kind: "k-modelview-write-failure", model: "model", lastAt: expect.any(Number) });
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]![0]).toContain("prompt_record_failed");
  } finally { log.mockRestore(); }
});

test("pruning removes old prompt logs and orphan snapshots, keeping shared snapshots and latest files", () => {
  const dir = temporary();
  const record = handler(dir);
  record(payload("old system"));
  const oldHash = rows(dir)[0].hash;
  renameSync(logFile(dir), join(dir, "logs", "prompts-2026-10-01.ndjson"));
  record(payload("kept system"));
  const current = readdirSync(join(dir, "logs")).find((name) => name !== "prompts-2026-10-01.ndjson")!;
  const keptHash = JSON.parse(readFileSync(join(dir, "logs", current), "utf8")).hash;
  renameSync(join(dir, "logs", current), join(dir, "logs", "prompts-2026-11-01.ndjson"));
  writeFileSync(join(dir, "logs", "prompts-2026-10-02.ndjson"), `${JSON.stringify({ hash: keptHash })}\n`);
  pruneNdjson(join(dir, "logs"), () => new Date(2026, 10, 15));
  expect(readdirSync(join(dir, "logs"))).toEqual(["prompts-2026-11-01.ndjson"]);
  expect(existsSync(join(dir, "prompts", `${oldHash.slice(0, 12)}.md`))).toBe(false);
  expect(existsSync(join(dir, "prompts", `${keptHash.slice(0, 12)}.md`))).toBe(true);
  expect(existsSync(join(dir, "prompts", "latest-owner.md"))).toBe(true);
});

test("Telegram /context prompt sends this conversation's record or a matching kind, never a path argument (k-ctxview-1)", async () => {
  const dir = temporary();
  const previous = process.env.HOMEAGENT_HOME;
  process.env.HOMEAGENT_HOME = dir;
  try {
    const sent: string[] = [];
    const files: { as: string; name: string; text: string; replyTo?: number }[] = [];
    const telegram: Telegram = {
      send: async (text) => { sent.push(text); return { ok: true, messageIds: [1] }; },
      sendFile: async (as, file, options) => {
        files.push({ as, name: file.name, text: new TextDecoder().decode(file.bytes), replyTo: options?.replyTo });
        return { ok: true, messageIds: [2] };
      },
    };
    const commands = createTelegramCommands({ nameOf: () => undefined,
      telegram, controller: { requests: async () => [] }, history: async () => ({ day: "2026-11-15", timeZone: "UTC", tasks: [], approvals: [] }),
      pageVisible: () => false, quietUntil: () => undefined,
      stopReply: async () => false, now: () => 0, timeZone: "UTC", language: () => "en",
        context: async () => ({ use: undefined, history: { lines: 0, chars: 0, budget: 12_000, through: undefined, pending: 0 } }),
    });
    await commands.run("context", 1, "prompt");
    expect(sent.pop()).toBe("This conversation has no prompt record yet.");
    handler(dir)(payload());
    await commands.run("context", 2, "prompt unknown");
    await commands.run("context", 3, "prompt ../../config");
    expect(sent).toEqual(["No prompt record of that kind. Kinds: owner", "No prompt record of that kind. Kinds: owner"]);
    expect(files).toHaveLength(0);
    await commands.run("context", 4, "prompt owner");
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ as: "document", name: "latest-owner.md", replyTo: 4 });
    expect(files[0]!.text).toContain("Host prefix");
    expect(files[0]!.text).toContain("Newest plain text");
    writeFileSync(join(dir, "prompts", "latest-controller-telegram.md"), "the controller's own record");
    await commands.run("context", 5, "prompt");
    expect(files).toHaveLength(2);
    expect(files[1]).toMatchObject({ as: "document", name: "latest-controller-telegram.md", replyTo: 5 });
    sent.length = 0;
    await commands.run("prompt", 6);
    expect(sent).toEqual([helpText("en")]);
  } finally {
    if (previous === undefined) delete process.env.HOMEAGENT_HOME;
    else process.env.HOMEAGENT_HOME = previous;
  }
});

test("a controller payload of an unexpected shape is recorded by size and does not throw", () => {
  const dir = temporary();
  const record = handler(dir);
  expect(record({ config: {} })).toBeUndefined();
  expect(rows(dir)[0]).toMatchObject({ kind: "owner", payloadBytes: Buffer.byteLength(JSON.stringify({ config: {} })) });
});

test("recordPrompt scrubs shared-keys values stored under the prompt directory", () => {
  const dir = temporary();
  const sharedSecret = "shared-prompt-" + "secret-99";
  writeFileSync(join(dir, "shared-keys.json"), JSON.stringify({ OMNIVOICE_API_KEY: sharedSecret }), { mode: 0o600 });
  recordPrompt({ kind: "brief", model: "executor", system: `sys ${sharedSecret}`, tools: [], input: `in ${sharedSecret}`, historyCount: 0 }, dir);
  const latest = readFileSync(join(dir, "prompts", "latest-brief.md"), "utf8");
  expect(latest).not.toContain(sharedSecret);
  expect(latest).toContain("[secret]");
});

test("cleared tool result placeholders are scrubbed into latest and the ndjson line, and absent ones leave both unchanged (k-turnclear-1, K8)", () => {
  const dir = temporary();
  const secret = "cleared-" + "secret-42";
  writeFileSync(join(dir, "shared-keys.json"), JSON.stringify({ OMNIVOICE_API_KEY: secret }), { mode: 0o600 });
  const request = { kind: "controller-telegram", model: "m", system: "sys", tools: [], input: "in", historyCount: 0 };
  recordPrompt(request, dir);
  const cleared = [`[cleared tool result: call=${secret}, tool=lookup, chars=20000, trace=turns/telegram/5.jsonl]`, "[cleared tool result: call=2, tool=lookup, chars=900, trace=turns/telegram/5.jsonl]"];
  recordPrompt({ ...request, cleared }, dir);
  const [plain, withCleared] = rows(dir);
  expect(plain).not.toHaveProperty("cleared");
  expect(withCleared.cleared).toEqual([cleared[0]!.replace(secret, "[secret]"), cleared[1]]);
  const latest = readFileSync(join(dir, "prompts", "latest-controller-telegram.md"), "utf8");
  expect(latest).toContain(`# Input\n\nin\n\n# Cleared Tool Results\n\n${cleared[0]!.replace(secret, "[secret]")}\n${cleared[1]}\n`);
  expect(latest).not.toContain(secret);
  recordPrompt(request, dir);
  expect(readFileSync(join(dir, "prompts", "latest-controller-telegram.md"), "utf8")).not.toContain("# Cleared Tool Results");
});
