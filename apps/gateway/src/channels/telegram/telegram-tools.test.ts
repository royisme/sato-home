// Telegram's catalog tools (k-chan-1, `channels/telegram/telegram-tools.ts`) over a fake Bot API: the owner chat
// only, the call_api refusals, the send_file checks, and no tool at all without Telegram configured.
// No test here calls Telegram or a model. Caller: `bun test`.

import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConversationId, ToolRegistration } from "@earendil-works/pi-durable";
import { outputText } from "../../agent/conversation-fixture";
import { startFakeTelegram } from "../../../test/fixtures/fake-telegram";
import { channelToolsExtension } from "../channel-tools";
import { createTelegram, type Telegram } from "./telegram";
import { createTelegramApi } from "./telegram-api";
import { startTelegramChannel, type TelegramChannelDeps } from "./telegram-channel";
import { createTelegramTools, type TelegramToolsDeps } from "./telegram-tools";
import { createVoiceReply, VOICE_REPLY_MAX_CHARS } from "./telegram-voice-reply";

const CHAT = 42;
/** The owner conversation's id. */
const OWNER = 0 as ConversationId;
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** The Bot API as the tools use it: every call recorded, each answered with message 100. */
const fakeApi = () => {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  return {
    calls,
    api: {
      async call<T>(method: string, params: object) {
        calls.push({ method, params: params as Record<string, unknown> });
        return { ok: true as const, result: { message_id: 100 } as T };
      },
    },
  };
};

const rig = (over: Partial<TelegramToolsDeps> = {}) => {
  const api = fakeApi();
  const files: { as: string; name: string; caption?: string }[] = [];
  const telegram: Pick<Telegram, "sendFile"> = {
    sendFile: async (as, file, options) => {
      files.push({ as, name: file.name, ...(options?.caption === undefined ? {} : { caption: options.caption }) });
      return { ok: true, messageIds: [101] };
    },
  };
  const tools = createTelegramTools({
    api: api.api,
    chatId: CHAT,
    telegram,
    voice: { speak: async () => ({ ok: true, messageId: 100 }) },
    topic: () => undefined,
    taskRoot: async () => undefined,
    featuresRoot: "/nowhere",
    ...over,
  }).tools();
  const run = async (name: string, input: Record<string, unknown>, conversationId = OWNER) => {
    const tool = tools.find((candidate) => candidate.name === name) as ToolRegistration | undefined;
    if (tool === undefined) throw new Error(`no tool ${name}`);
    return outputText(await tool.execute(input as never, { conversationId } as never, undefined as never));
  };
  return { api, files, tools, run };
};

// Purpose: a Telegram tool sends to the owner chat only, whatever chat the arguments name.
test("a Telegram tool sends to the owner chat only, whatever chat the arguments name", async () => {
  const { api, run } = rig();
  const sent = await run("telegram_send_message", { text: "hi", chat_id: 999, buttons: [["Yes", "No"], ["Later"]], reply_to_message_id: 7 });
  expect(sent).toContain("message_id 100");
  await run("telegram_react", { message_id: 5, emoji: "👍", chat_id: 999 });
  await run("telegram_edit_message", { message_id: 5, text: "edited", chat_id: 999 });
  await run("telegram_delete_message", { message_id: 5, chat_id: 999 });
  await run("telegram_call_api", { method: "sendPoll", params: { chat_id: 999, question: "Q", options: ["a", "b"] } });
  expect(api.calls.map((call) => call.method)).toEqual(["sendMessage", "setMessageReaction", "editMessageText", "deleteMessage", "sendPoll"]);
  for (const call of api.calls) expect(call.params.chat_id).toBe(CHAT);
  // The buttons' data is the host's own `ag:<row>:<col>`; the edit carries no keyboard.
  expect(api.calls[0]!.params.reply_markup).toEqual({
    inline_keyboard: [
      [{ text: "Yes", callback_data: "ag:0:0" }, { text: "No", callback_data: "ag:0:1" }],
      [{ text: "Later", callback_data: "ag:1:0" }],
    ],
  });
  expect(api.calls[0]!.params.reply_parameters).toEqual({ message_id: 7, allow_sending_without_reply: true });
  expect(api.calls[2]!.params).not.toHaveProperty("reply_markup");
});

// Purpose: telegram_call_api refuses reply_markup, a transport method and a foreign chat key.
test("telegram_call_api refuses reply_markup, a transport method and a foreign chat key", async () => {
  const { api, run } = rig();
  const refused = [
    { method: "sendMessage", params: { text: "x", reply_markup: { inline_keyboard: [[{ text: "ok", callback_data: "ap:r1:1:abc:approve" }]] } } },
    { method: "getUpdates", params: {} },
    { method: "GETUPDATES", params: {} },
    { method: "setWebhook", params: { url: "https://example.invalid" } },
    { method: "deleteWebhook", params: {} },
    { method: "logOut", params: {} },
    { method: "close", params: {} },
    { method: "setMyCommands", params: { commands: [] } },
    { method: "deleteMyCommands", params: {} },
    { method: "forwardMessage", params: { from_chat_id: 7, message_id: 1 } },
    { method: "sendMessage", params: { text: "x", reply_parameters: { message_id: 1, chat_id: 7 } } },
    { method: "sendMessage", params: { text: "x", business_connection_id: "b" } },
    { method: "editMessageText", params: { text: "x", inline_message_id: "i" } },
    { method: "../getUpdates", params: {} },
  ];
  for (const input of refused) expect(await run("telegram_call_api", input)).toStartWith("Not sent:");
  expect(api.calls).toEqual([]);
  expect(await run("telegram_call_api", { method: "pinChatMessage", params: { message_id: 3 } })).toBe(JSON.stringify({ message_id: 100 }));
  expect(api.calls).toEqual([{ method: "pinChatMessage", params: { message_id: 3, chat_id: CHAT } }]);
});

// Purpose: telegram_send_file refuses a path checkDeliverable refuses, with and without task_id.
test("telegram_send_file refuses a path checkDeliverable refuses, with and without task_id", async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "tg-tools-")));
  dirs.push(base);
  const features = join(base, "features");
  const task = join(base, "task");
  mkdirSync(features);
  mkdirSync(task);
  writeFileSync(join(features, "note.txt"), "plain words\n");
  writeFileSync(join(features, ".env"), "A=1\n");
  writeFileSync(join(task, "report.txt"), "the report\n");
  writeFileSync(join(base, "outside.txt"), "outside\n");
  const { files, run } = rig({ featuresRoot: features, taskRoot: async (id) => (id === "t1" ? task : undefined) });

  // Without task_id the root is the features directory.
  expect(await run("telegram_send_file", { path: "../outside.txt" })).toBe("Not sent: outside the task directory.");
  expect(await run("telegram_send_file", { path: ".env" })).toBe("Not sent: secret-looking name.");
  expect(await run("telegram_send_file", { path: join(features, "note.txt") })).toBe("Not sent: absolute path.");
  expect(await run("telegram_send_file", { path: "report.txt" })).toBe("Not sent: not found.");
  expect(await run("telegram_send_file", { path: "note.txt", caption: "c" })).toBe("Sent, message_id 101.");

  // With task_id the root is the task's directory.
  expect(await run("telegram_send_file", { path: "../features/note.txt", task_id: "t1" })).toBe("Not sent: outside the task directory.");
  expect(await run("telegram_send_file", { path: "note.txt", task_id: "t1" })).toBe("Not sent: not found.");
  expect(await run("telegram_send_file", { path: "report.txt", task_id: "unknown" })).toBe('No directory for task "unknown"; nothing was sent.');
  expect(await run("telegram_send_file", { path: "report.txt", task_id: "t1" })).toBe("Sent, message_id 101.");

  expect(files).toEqual([
    { as: "document", name: "note.txt", caption: "c" },
    { as: "document", name: "report.txt" },
  ]);
});

// Purpose: without Telegram configured, Telegram registers no tool, and its card still says "not configured".
test("without Telegram configured, no Telegram tool is registered and its card says not configured", () => {
  const unconfigured = (env: TelegramChannelDeps["env"]) =>
    startTelegramChannel({ env, featuresRoot: "/nowhere", onStage: () => {} } as unknown as TelegramChannelDeps);
  for (const env of [{}, { TELEGRAM_BOT_TOKEN: "123:abc" }, { TELEGRAM_CHAT_ID: "42" }, { TELEGRAM_BOT_TOKEN: "123:abc", TELEGRAM_CHAT_ID: "not-a-number" }]) {
    const channel = unconfigured(env);
    expect(channel.telegram).toBeUndefined();
    expect(channel.tools.tools()).toEqual([]);
    expect(channel.tools.card().state).toBe("not configured");
  }
  // The catalog installs what the channels give: none here, so no tool at all.
  expect(channelToolsExtension([]).tools).toEqual([]);
  // A configured channel's tools are all deferred in the catalog.
  const { tools } = rig();
  const installed = channelToolsExtension([{ channel: "telegram", tools: () => tools, card: () => ({ name: "Telegram", state: "ok", notes: [] }) }]).tools ?? [];
  expect(installed.map((tool) => tool.name).sort()).toEqual([
    "telegram_call_api", "telegram_delete_message", "telegram_edit_message", "telegram_react", "telegram_send_file", "telegram_send_message", "telegram_send_voice",
  ]);
  for (const tool of installed) expect(tool.deferred).toBe(true);
});

// Purpose: telegram_send_voice is in the tool list with its exact description (k-tgvoice-1).
test("telegram_send_voice is in the tool list with its exact description", () => {
  const { tools } = rig();
  const tool = tools.find((candidate) => candidate.name === "telegram_send_voice");
  expect(tool).toBeDefined();
  expect(tool?.description).toBe(
    `Speaks \`text\` with the host's speech synthesis and sends it to the owner's Telegram chat as a voice note; returns its message_id, or why it was not sent. \`text\` is at most ${VOICE_REPLY_MAX_CHARS} characters, and only what can be spoken is spoken: links, code and markup are left out. Not available in self.`,
  );
});

const voiceRig = (over: {
  tts?: (text: string, signal: AbortSignal) => AsyncIterable<Uint8Array>;
  encode?: (pcm: Uint8Array) => Promise<Uint8Array>;
} = {}) => {
  const server = startFakeTelegram();
  const telegram = createTelegram({ token: "123:SECRET-TOKEN-xyz", allowedChats: [CHAT], baseUrl: server.baseUrl }) as Telegram;
  const api = createTelegramApi({ token: "123:SECRET-TOKEN-xyz", baseUrl: server.baseUrl });
  const ttsCalls: string[] = [];
  const voice = createVoiceReply({
    telegram,
    api,
    chatId: CHAT,
    tts: over.tts ?? ((text) => {
      ttsCalls.push(text);
      return (async function* () {
        yield new Uint8Array(40_000);
        yield new Uint8Array(40_000);
      })();
    }),
    encode: over.encode ?? (async (pcm) => new Uint8Array(pcm.length / 10)),
  });
  const tools = createTelegramTools({
    api,
    chatId: CHAT,
    telegram,
    voice,
    topic: () => undefined,
    taskRoot: async () => undefined,
    featuresRoot: "/nowhere",
  }).tools();
  const run = async (name: string, input: Record<string, unknown>, conversationId = OWNER) => {
    const tool = tools.find((candidate) => candidate.name === name) as ToolRegistration | undefined;
    if (tool === undefined) throw new Error(`no tool ${name}`);
    return outputText(await tool.execute(input as never, { conversationId } as never, undefined as never));
  };
  return { server, tools, run, ttsCalls };
};

// Purpose: a call with short text gives one sendChatAction, one sendVoice to owner chat, and Sent message_id.
test("telegram_send_voice with short text sends voice", async () => {
  const h = voiceRig();
  try {
    const ans = await h.run("telegram_send_voice", { text: "好的，在做了。" });
    expect(ans).toMatch(/^Sent, message_id \d+\.$/);
    expect(h.server.calls.map((call) => call.method)).toEqual(["sendChatAction", "sendVoice"]);
    expect(h.server.calls[0]!.body).toMatchObject({ chat_id: CHAT, action: "record_voice" });
    const voice = h.server.calls[1]!;
    expect(voice.body).toMatchObject({ chat_id: String(CHAT) });
  } finally {
    h.server.stop();
  }
});

// Purpose: a text of 601 characters gives no Bot API call and an answer starting with Not sent and naming 600.
test("telegram_send_voice with 601 characters gives no Bot API call and names 600", async () => {
  const h = voiceRig();
  try {
    const ans = await h.run("telegram_send_voice", { text: "x".repeat(VOICE_REPLY_MAX_CHARS + 1) });
    expect(ans).toStartWith("Not sent:");
    expect(ans).toContain(String(VOICE_REPLY_MAX_CHARS));
    expect(h.server.calls).toEqual([]);
  } finally {
    h.server.stop();
  }
});

// Purpose: a throwing TTS gives an answer starting with Not sent and carries the error message.
test("telegram_send_voice with throwing TTS gives an answer starting with Not sent and carries the error message", async () => {
  const h = voiceRig({
    tts: () => {
      throw new Error("synthesis timed out");
    },
  });
  try {
    const ans = await h.run("telegram_send_voice", { text: "hello" });
    expect(ans).toStartWith("Not sent:");
    expect(ans).toContain("synthesis timed out");
    expect(h.server.calls.map((call) => call.method)).toEqual(["sendChatAction"]);
  } finally {
    h.server.stop();
  }
});

// Purpose: telegram_send_message, telegram_send_voice and telegram_send_file pass sent messageIds (and file task_id) to onSent (k-tgreplyto-1).
test("Telegram tools pass sent messageIds and file task_id to onSent", async () => {
  const onSent: { full: string; source: string; ids: number[]; task?: string; conv?: string }[] = [];
  const dir = mkdtempSync(join(tmpdir(), "tg-sent-"));
  dirs.push(dir);
  writeFileSync(join(dir, "note.txt"), "hi");
  const { run } = rig({
    taskRoot: async (id) => (id === "t-42" ? realpathSync(dir) : undefined),
    onSent: (full, source, ids, task, conv) => void onSent.push({ full, source, ids, ...(task === undefined ? {} : { task }), conv }),
    telegram: {
      sendFile: async (_as, file, options) => {
        onSent.push({
          full: `[document ${file.name}]`,
          source: options?.source ?? "none",
          ids: [101],
          ...(options?.task === undefined ? {} : { task: options.task }),
        });
        return { ok: true, messageIds: [101] };
      },
    },
  });

  await run("telegram_send_message", { text: "hello" });
  await run("telegram_send_voice", { text: "spoken" });
  await run("telegram_send_file", { path: "note.txt", task_id: "t-42" });

  expect(onSent).toEqual([
    { full: "hello", source: "telegram_send_message", ids: [100], conv: "telegram" },
    { full: "spoken", source: "telegram_speak", ids: [100], conv: "telegram" },
    { full: "[document note.txt]", source: "telegram_send_file", ids: [101], task: "t-42" },
  ]);
});

// Purpose: a tool called by a thread's turn with a live topic sends into that topic and its onSent names the thread; the same call from main sends with no topic and names telegram (k-tgtopic-1).
test("a Telegram tool reads its calling turn's conversation per call: a thread's sends go into its topic and are journaled there", async () => {
  const THREAD = 7 as ConversationId;
  const onSent: { source: string; conv: string }[] = [];
  const speaks: (number | undefined)[] = [];
  const files: (number | undefined)[] = [];
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "tg-topic-")));
  dirs.push(dir);
  writeFileSync(join(dir, "note.txt"), "hi");
  const { api, run } = rig({
    featuresRoot: dir,
    topic: (id) => (id === THREAD ? { conv: "thread:法语", id: 10 } : undefined),
    onSent: (_full, source, _ids, _task, conv) => void onSent.push({ source, conv }),
    voice: { speak: async (_text, _replyTo, topic) => (speaks.push(topic?.id), { ok: true, messageId: 100 }) },
    telegram: { sendFile: async (_as, _file, options) => (files.push(options?.topic?.id), { ok: true, messageIds: [101] }) },
  });
  for (const conversation of [THREAD, OWNER]) {
    await run("telegram_send_message", { text: "hello" }, conversation);
    await run("telegram_send_voice", { text: "spoken" }, conversation);
    await run("telegram_send_file", { path: "note.txt" }, conversation);
  }
  expect(api.calls.map((call) => call.params.message_thread_id)).toEqual([10, undefined]);
  expect(speaks).toEqual([10, undefined]);
  expect(files).toEqual([10, undefined]);
  expect(onSent).toEqual([
    { source: "telegram_send_message", conv: "thread:法语" },
    { source: "telegram_speak", conv: "thread:法语" },
    { source: "telegram_send_message", conv: "telegram" },
    { source: "telegram_speak", conv: "telegram" },
  ]);
});
// Purpose: telegram_send_message with markdown sends entities and resends plain text once on a 400.
test("telegram_send_message with markdown sends entities, and plain text after a 400", async () => {
  const calls: Record<string, unknown>[] = [];
  let refuse = 1;
  const api = {
    async call<T>(_method: string, params: object) {
      calls.push(params as Record<string, unknown>);
      if ("entities" in params && refuse-- > 0) return { ok: false as const, status: 400, reason: "HTTP 400: Bad Request: can't parse entities" };
      return { ok: true as const, result: { message_id: 100 } as T };
    },
  };
  const { run } = rig({ api });
  expect(await run("telegram_send_message", { text: "**hi** there", markdown: true, buttons: [["Ok"]], reply_to_message_id: 7 })).toContain("message_id 100");
  expect(calls).toHaveLength(2);
  expect(calls[0]).toMatchObject({ text: "hi there", entities: [{ type: "bold", offset: 0, length: 2 }] });
  expect(calls[1]).not.toHaveProperty("entities");
  expect(calls[1]).toMatchObject({ text: "**hi** there", reply_parameters: { message_id: 7, allow_sending_without_reply: true } });
  expect(calls[1]!.reply_markup).toEqual(calls[0]!.reply_markup);
  // Accepted entities go once; without markdown, or with a parse_mode, the text goes as given.
  calls.length = 0;
  await run("telegram_send_message", { text: "**hi**", markdown: true });
  await run("telegram_send_message", { text: "**hi**" });
  await run("telegram_send_message", { text: "<b>hi</b>", markdown: true, parse_mode: "HTML" });
  expect(calls).toEqual([
    { chat_id: CHAT, text: "hi", entities: [{ type: "bold", offset: 0, length: 2 }] },
    { chat_id: CHAT, text: "**hi**" },
    { chat_id: CHAT, text: "<b>hi</b>", parse_mode: "HTML" },
  ]);
});
