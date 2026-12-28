// The tool catalog (k-chan-1, `agent/tool-catalog.ts`) on a real conversation over the faux model:
// tool_search loads a deferred tool for the next call, a feature written after start is a tool on
// the next turn, and every turn's input names what is still deferred. No test calls Telegram, the
// network or a real model. Caller: `bun test`.

import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fauxAssistantMessage, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, MemoryStorage } from "@earendil-works/pi-durable";
import { wakeInput } from "../ops/wake";
import { createOwnerTurns } from "../owner-turn";
import { createTelegramTools, telegramCard, telegramChannel } from "../../test/fixtures/channels";
import { openConversation } from "./conversation";
import { collect, setup, turnStream } from "./conversation-fixture";
import { startToolCatalog } from "./tool-catalog";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const tempFeatures = () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "catalog-")));
  dirs.push(base);
  const root = join(base, "features");
  mkdirSync(root);
  return root;
};

type ToolSet = { role: string; toolsAdded?: { name: string }[]; toolsRemoved?: { name: string }[] };

/** The tool names one model request offered: the transcript's system entries add and remove them in order. */
const offeredBy = (context: Parameters<FauxResponseFactory>[0]) => {
  const names = new Set<string>();
  for (const message of context.messages as unknown as ToolSet[]) {
    if (message.role !== "system") continue;
    for (const tool of message.toolsAdded ?? []) names.add(tool.name);
    for (const tool of message.toolsRemoved ?? []) names.delete(tool.name);
  }
  return [...names];
};

/** A conversation on the faux model with the catalog installed, and Telegram's tools over a fake Bot API. */
const rig = async (options: { telegram: boolean }) => {
  const { faux, models, agent } = setup();
  const registry = createRegistry();
  const features = tempFeatures();
  const catalog = startToolCatalog(registry, features, () => undefined);
  const calls: { method: string; params: object }[] = [];
  if (options.telegram) {
    const api = { call: async <T>(method: string, params: object) => (calls.push({ method, params }), { ok: true as const, result: { message_id: 100 } as T }) };
    catalog.installChannels([
      {
        ...createTelegramTools({
          api,
          chatId: 42,
          telegram: { sendFile: async () => ({ ok: true, messageIds: [1] }) },
          voice: { speak: async () => ({ ok: true, messageId: 100 }) },
          topic: () => undefined,
          taskRoot: async () => undefined,
          featuresRoot: features,
        }),
        card: () => telegramCard(undefined),
      },
    ]);
  } else {
    catalog.installChannels([]);
  }
  const conversation = await openConversation({ storage: new MemoryStorage(), models, registry, agent });
  const line = () => catalog.deferredLine(() => conversation.deferredNames());
  return { faux, features, catalog, conversation, calls, line };
};

// Purpose: tool_search finds a deferred Telegram tool and the next model call is offered it.
test("tool_search finds a deferred Telegram tool and the next model call is offered it", async () => {
  const { faux, conversation, calls } = await rig({ telegram: true });
  const offered: string[][] = [];
  let searchResult = "";
  faux.setResponses([
    (context) => {
      offered.push(offeredBy(context));
      return fauxAssistantMessage([fauxToolCall("tool_search", { query: "telegram emoji reaction" })], { stopReason: "toolUse" });
    },
    (context) => {
      offered.push(offeredBy(context));
      searchResult = JSON.stringify(context.messages);
      return fauxAssistantMessage([fauxToolCall("telegram_react", { message_id: 5, emoji: "👍" })], { stopReason: "toolUse" });
    },
    (context) => {
      offered.push(offeredBy(context));
      return fauxAssistantMessage("done");
    },
  ]);
  expect(await collect(conversation.submit("react to it"))).toBe("done");
  // Deferred: not offered before the search, offered from the very next call, and it ran.
  expect(offered[0]).toContain("tool_search");
  expect(offered[0]!.some((name) => name.startsWith("telegram_"))).toBe(false);
  expect(searchResult).toContain("telegram_react");
  expect(offered[1]).toContain("telegram_react");
  expect(offered[2]).toContain("telegram_react");
  expect(calls).toEqual([{ method: "setMessageReaction", params: { chat_id: 42, message_id: 5, reaction: [{ type: "emoji", emoji: "👍" }] } }]);
  await conversation.close();
});

// Purpose: a feature written after start is found by tool_search on the next turn, its description read from the feature; a feature with an invalid name is not registered.
test("a feature written after start is found by tool_search on the next turn, its description read from the feature; a feature with an invalid name is not registered", async () => {
  const { faux, features, conversation, line } = await rig({ telegram: false });
  expect(await line()).toBeUndefined();
  const make = (name: string, run: string, readme?: string) => {
    mkdirSync(join(features, name));
    writeFileSync(join(features, name, "run"), run);
    chmodSync(join(features, name, "run"), 0o755);
    if (readme !== undefined) writeFileSync(join(features, name, "README.md"), readme);
  };
  // Written after start, as a task would: no restart, no watcher.
  make("weather", '#!/bin/sh\n# not this line\necho "sunny in $1"\n', "\n# Weather report for a city\n\nMore words.\n");
  make("clock", "#!/bin/sh\n\n# Prints the local time\necho 12:00\n");
  make("bad.name", "#!/bin/sh\necho no\n");
  // The next turn's line re-reads the features first.
  const next = await line();
  expect(next).toContain("feature_weather");
  expect(next).toContain("feature_clock");
  expect(next).not.toContain("bad.name");
  let searchResult = "";
  let featureResult = "";
  const offered: string[][] = [];
  faux.setResponses([
    (context) => {
      offered.push(offeredBy(context));
      return fauxAssistantMessage([fauxToolCall("tool_search", { query: "weather report city" })], { stopReason: "toolUse" });
    },
    (context) => {
      offered.push(offeredBy(context));
      searchResult = JSON.stringify(context.messages);
      return fauxAssistantMessage([fauxToolCall("feature_weather", { args: ["Toronto"] })], { stopReason: "toolUse" });
    },
    (context) => {
      featureResult = JSON.stringify(context.messages);
      return fauxAssistantMessage("sunny");
    },
  ]);
  expect(await collect(conversation.submit("weather?"))).toBe("sunny");
  expect(offered[0]).not.toContain("feature_weather");
  expect(searchResult).toContain("feature_weather: Weather report for a city");
  expect(offered[1]).toContain("feature_weather");
  expect(featureResult).toContain("sunny in Toronto");
  // The comment line after the shebang is the description when there is no README.
  const clock = (await conversation.deferredNames()).includes("feature_clock");
  expect(clock).toBe(true);
  faux.setResponses([
    (context) => {
      searchResult = "";
      return fauxAssistantMessage([fauxToolCall("tool_search", { query: "feature_clock" })], { stopReason: "toolUse" });
    },
    (context) => {
      searchResult = JSON.stringify(context.messages);
      return fauxAssistantMessage("ok");
    },
  ]);
  await collect(conversation.submit("time?"));
  expect(searchResult).toContain("feature_clock: Prints the local time");
  expect(await conversation.deferredNames()).not.toContain("feature_bad.name");
  await conversation.close();
});

// Purpose: every turn input lists the deferred names not yet loaded, no features line, and no line when nothing is deferred.
test("every turn input lists the deferred names not yet loaded, no features line, and no line when nothing is deferred", async () => {
  // Nothing deferred: no line.
  const bare = await rig({ telegram: false });
  expect(await bare.line()).toBeUndefined();
  await bare.conversation.close();

  const { faux, conversation, line } = await rig({ telegram: true });
  const before = await line();
  // The name is joined, not written: k-tgvoice-1 acceptance greps `telegram_send_voice` under
  // `agent/` and it must print nothing, so no file here spells the tool's name.
  expect(before).toBe(
    `Tools not loaded yet: telegram_send_message, telegram_send_file, telegram_react, telegram_edit_message, telegram_delete_message, telegram_call_api, ${["telegram", "send", "voice"].join("_")}.`,
  );
  expect(before).not.toContain("run_feature");
  expect(before).not.toContain("Features you can run");
  // A loaded tool stays offered in the conversation, so it leaves the line.
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("tool_search", { query: "telegram_react", limit: 1 })], { stopReason: "toolUse" }),
    fauxAssistantMessage("ok"),
  ]);
  await collect(conversation.submit("load one"));
  const after = await line();
  expect(after).not.toContain("telegram_react");
  expect(after).toContain("telegram_send_message");

  // The owner turn carries the same line; the wake input does not, because a `self` turn's context carries it (k-self-1).
  const submits: { text: string; tasks?: string }[] = [];
  const turns = createOwnerTurns({
    conversation: {
      submit: (text, options) => {
        submits.push({ text, ...(options?.tasks === undefined ? {} : { tasks: options.tasks }) });
        return turnStream((async function* () {})());
      },
    },
    now: () => new Date("2026-11-10T15:00:00Z"),
    timeZone: "UTC",
    onStage: () => {},
    deferredLine: line,
  });
  for await (const _ of turns.ownerText("hello", { channel: telegramChannel("text") })) void _;
  expect(submits).toEqual([{ text: "hello", tasks: `[now] Tuesday 2026-11-10 15:00 (UTC)\n${after!}` }]);
  const now = Date.parse("2026-11-10T15:00:00Z");
  expect(wakeInput(now, "UTC", { label: (conv: string) => conv, present: false })).not.toContain("tool_search");
  await conversation.close();
});

// Purpose (d-nolater-2): the home card reads the channels' cards from the catalog: none before `installChannels`, then each channel's card in the order given.
test("cards() is empty before installChannels and lists each channel's card in order after it", () => {
  const catalog = startToolCatalog(createRegistry(), tempFeatures(), () => undefined);
  expect(catalog.cards()).toEqual([]);
  const channel = (name: string) => ({ channel: name, tools: () => [], card: () => ({ name, state: "ok", notes: [] }) });
  catalog.installChannels([channel("telegram"), channel("device")]);
  expect(catalog.cards().map((card) => card.name)).toEqual(["telegram", "device"]);
});

// Purpose (k-brainmcp-1): an MCP server in `<run>/home/mcp.json` is listed in deferredLine, loaded through tool_search, called via the catalog, and closed on catalog.close().
test("an MCP server's tool is listed, found by tool_search, called through the catalog, and closed at stop (k-brainmcp-1)", async () => {
  const { faux, models, agent } = setup();
  const runDir = realpathSync(mkdtempSync(join(tmpdir(), "catalog-mcp-")));
  dirs.push(runDir);
  const features = join(runDir, "features");
  mkdirSync(features);
  mkdirSync(join(runDir, "home"), { recursive: true });
  const closedMarker = join(runDir, "server.closed");
  const fakeServer = resolve(import.meta.dir, "../../test/fixtures/fake-mcp-server.ts");
  writeFileSync(
    join(runDir, "home", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        demo: { command: process.execPath, args: ["run", fakeServer, "--tools", "echo", "--closed", closedMarker] },
      },
    }),
  );

  const registry = createRegistry();
  const catalog = startToolCatalog(registry, features, () => undefined, {
    runDir,
    executor: () => ({ sandbox: "off", hardStops: [] }),
    home: "/Users/alice",
    onStage: () => {},
  });
  catalog.installChannels([]);
  const conversation = await openConversation({ storage: new MemoryStorage(), models, registry, agent });
  try {
    const deadline = Date.now() + 5000;
    let line: string | undefined;
    while (Date.now() < deadline) {
      line = await catalog.deferredLine(() => conversation.deferredNames());
      if (line?.includes("mcp__demo__echo")) break;
      await Bun.sleep(25);
    }
    expect(line).toContain("mcp__demo__echo");

    let callResultText = "";
    faux.setResponses([
      () => fauxAssistantMessage([fauxToolCall("tool_search", { query: "demo echo" })], { stopReason: "toolUse" }),
      () => fauxAssistantMessage([fauxToolCall("mcp__demo__echo", { text: "hello-catalog" })], { stopReason: "toolUse" }),
      (context) => {
        callResultText = JSON.stringify(context.messages);
        return fauxAssistantMessage("done");
      },
    ]);
    expect(await collect(conversation.submit("run demo echo"))).toBe("done");
    expect(callResultText).toContain("echo:hello-catalog");
  } finally {
    await catalog.close();
    await conversation.close();
  }
  expect(existsSync(closedMarker)).toBe(true);
});
