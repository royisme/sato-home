// Purpose: a coordinator turn offers only the instant allow-list and the channel prefixes
// (k-ctltools-1): a feature tool is a task's, the web tools are deferred and loaded through
// `tool_search` (k-webtools-1), the old conversation keeps them, and `tool_search` inside a
// coordinator turn finds only what the turn may call. The list names
// `post_note`. Every conversation declares the same tools in the same order (k-crossprefix-1); a turn
// in `self` may call no `telegram_` tool (k-self-1) and a thread may not call `set_next_wake`, so such a
// call is refused before it runs and `tool_search` never finds it.
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCurrentTools } from "@earendil-works/pi-ai";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, defineExtension, defineTool } from "@earendil-works/pi-durable";
import { createToolSearchExtension } from "@earendil-works/pi-durable/tool-search";
import { obj, str } from "@earendil-works/pi-schema";
import { setup as fauxSetup } from "../agent/conversation-fixture";
import { createFeatureCatalog } from "../agent/features";
import { createTaskTools } from "../agent/tools";
import { channelToolsExtension, type ChannelTools } from "../channels/channel-tools";
import { createJournal } from "../coordinator/journal";
import { createThreads } from "../coordinator/threads";
import { openDb } from "../db/open";
import { setup } from "../../test/m2-fixture";
import { createToolRuntime } from "./tool-runtime";
import { CONTROLLER_TOOLS, isControllerTool } from "./tool-list";
import { createController } from "./turn";

test("a coordinator turn offers only the list or a prefix; web tools are deferred until tool_search loads them, a feature tool never; the old conversation keeps web_search", async () => {
  const featuresDir = mkdtempSync(join(tmpdir(), "ha-tool-list-"));
  const tasks = await setup();
  try {
    // A feature named x, as the catalog installs it: the deferred tool `feature_x` exists in the registry.
    mkdirSync(join(featuresDir, "x"));
    writeFileSync(join(featuresDir, "x", "run"), "#!/bin/sh\n");
    const registry = createRegistry();
    registry.install(defineExtension({
      name: "homeagent-tools",
      tools: createTaskTools(tasks.controller, "session-1", {
        webSearch: async (query) => query,
        webFetch: async (url) => url,
      }),
    }));
    registry.install(createToolSearchExtension());
    const send = defineTool({
      name: "telegram_send_message",
      description: "Send a text message in the owner's Telegram chat.",
      parameters: obj({ text: str() }),
      replay: "safe",
      execute: async () => ({ output: [{ type: "text" as const, text: "sent" }] }),
    });
    const channels: ChannelTools[] = [{ channel: "telegram", tools: () => [send], card: () => ({ name: "Telegram", state: "ok", notes: [] }) }];
    registry.install(channelToolsExtension(channels));
    createFeatureCatalog(featuresDir, () => undefined, (extension) => registry.install(extension)).refresh();

    const turn = await createToolRuntime({
      openQuestions: async () => new Map(),
      registry,
      threads: createThreads(tasks.db.database),
      // As production wires it: the root conversation has not loaded the channel's or the web's deferred tools.
      rootDeferred: async () => ["telegram_send_message", "web_search", "web_fetch"],
      createTask: () => Promise.reject(new Error("no task starts in this test")),
    }).forTurn("telegram", 1);

    // Every offered tool is in the list or starts with a channel prefix.
    const offered = turn.offered().map((tool) => tool.name);
    expect(offered.length).toBeGreaterThan(0);
    expect(offered.every((name) => isControllerTool(name, "telegram"))).toBe(true);
    // Not offered at first: the web tools are deferred (k-webtools-1), and a feature is a task's.
    for (const name of ["web_search", "web_fetch", "feature_x"]) expect(offered).not.toContain(name);

    // The old conversation offers the registry's model tools, web_search among them.
    const registryNames = registry.snapshot().tools().map((entry) => entry.tool.name);
    expect(registryNames).toContain("web_search");
    expect(registryNames).toContain("web_fetch");
    expect(registryNames).toContain("feature_x");

    // tool_search in a coordinator turn searches only the deferred tools it may call: a channel
    // tool and the web tools are found and loaded; a feature tool is not a candidate at all.
    const miss = await turn.run({ type: "toolCall", id: "c1", name: "tool_search", arguments: { query: "feature_x" } }, 1);
    expect(miss.isError).toBe(false);
    expect(miss.content).toEqual([{ type: "text", text: "No matching tools found." }]);
    const web = await turn.run({ type: "toolCall", id: "c3", name: "tool_search", arguments: { query: "web_search web_fetch" } }, 3);
    expect(web.isError).toBe(false);
    for (const name of ["web_search", "web_fetch"]) {
      expect(web.content.some((block) => block.type === "text" && block.text.includes(name))).toBe(true);
      expect(turn.offered().map((tool) => tool.name)).toContain(name);
    }
    expect(turn.offered().map((tool) => tool.name)).not.toContain("feature_x");
    const hit = await turn.run({ type: "toolCall", id: "c2", name: "tool_search", arguments: { query: "telegram message" } }, 2);
    expect(hit.isError).toBe(false);
    expect(hit.content.some((block) => block.type === "text" && block.text.includes("telegram_send_message"))).toBe(true);
    expect(turn.offered().map((tool) => tool.name)).toContain("telegram_send_message");
  } finally {
    rmSync(featuresDir, { recursive: true, force: true });
    await tasks.db.close();
  }
});

test("the allow-list holds conversation_read and compact_conversation, offered in every conversation, self included (k-convread-1, k-compact-1)", () => {
  // Purpose: the read and compact tools are fixed tools of the controller's list, not deferred ones.
  expect(CONTROLLER_TOOLS).toContain("conversation_read");
  expect(CONTROLLER_TOOLS).toContain("compact_conversation");
  expect(isControllerTool("conversation_read", "self")).toBe(true);
  expect(isControllerTool("conversation_read", "telegram")).toBe(true);
  expect(isControllerTool("compact_conversation", "self")).toBe(true);
  expect(isControllerTool("compact_conversation", "telegram")).toBe(true);
});

test("the list names post_note; self declares telegram_ tools as telegram does, but a call in self is refused and never runs (k-self-1, k-crossprefix-1)", async () => {
  expect(CONTROLLER_TOOLS).toContain("post_note");
  expect(isControllerTool("telegram_send_message", "telegram")).toBe(true);
  expect(isControllerTool("telegram_send_message", "self")).toBe(false);
  expect(isControllerTool("post_note", "self")).toBe(true);
  const send = defineTool({
    name: "telegram_send_message",
    description: "Send a text message in the owner's Telegram chat.",
    parameters: obj({ text: str() }),
    replay: "safe",
    execute: async () => {
      executed += 1;
      return { output: [{ type: "text" as const, text: "sent" }] };
    },
  });
  let executed = 0;
  const registry = createRegistry();
  registry.install(defineExtension({ name: "homeagent-telegram", tools: [send] }));
  const runtime = createToolRuntime({ openQuestions: async () => new Map(), registry, threads: createThreads((await openDb(":memory:")).database), rootDeferred: async () => [], createTask: () => Promise.reject(new Error("no task")) });
  const selfTurn = await runtime.forTurn("self", 1);
  expect(selfTurn.offered().map((tool) => tool.name)).toEqual(["telegram_send_message"]);
  expect((await runtime.forTurn("telegram", 1)).offered().map((tool) => tool.name)).toEqual(["telegram_send_message"]);
  const refused = await selfTurn.run({ type: "toolCall", id: "c1", name: "telegram_send_message", arguments: { text: "hi" } }, 1);
  expect(refused).toEqual({
    isError: true,
    content: [{ type: "text", text: "Tool telegram_send_message is not available in self; use post_note to reach a channel conversation" }],
  });
  // Refused before validation too: a call with bad arguments gets the same refusal, not a schema error.
  const bad = await selfTurn.run({ type: "toolCall", id: "c2", name: "telegram_send_message", arguments: {} }, 2);
  expect(bad.content).toEqual(refused.content);
  expect(executed).toBe(0);
});

test("self, telegram and a thread declare byte-identical tools; tool_search in self never finds a deferred telegram_ tool (k-crossprefix-1)", async () => {
  // Purpose: one registry gives every brain conversation the same declared tool array (names, descriptions,
  // schemas, order), so the tool prefix is shared, while deferred discovery stays per conversation.
  const db = await openDb(":memory:");
  try {
    const tool = (name: string, deferred = false) => defineTool({
      name,
      description: `The ${name} tool.`,
      parameters: obj({ text: str() }),
      replay: "safe",
      ...(deferred ? { deferred: true } : {}),
      execute: async () => ({ output: [{ type: "text" as const, text: "ok" }] }),
    });
    const registry = createRegistry();
    registry.install(createToolSearchExtension());
    registry.install(defineExtension({
      name: "mixed",
      tools: [tool("post_note"), tool("set_next_wake"), tool("telegram_react"), tool("telegram_send_message", true), tool("device_status"), tool("feature_x")],
    }));
    const threads = createThreads(db.database);
    const opened = await threads.open("法语", db.database);
    opened.apply();
    const runtime = createToolRuntime({
      openQuestions: async () => new Map(),
      registry,
      threads,
      rootDeferred: async () => ["telegram_send_message"],
      createTask: () => Promise.reject(new Error("no task")),
    });
    const declared = async (conv: Parameters<typeof runtime.forTurn>[0]) => JSON.stringify((await runtime.forTurn(conv, 1)).offered());
    const selfDeclared = await declared("self");
    expect(JSON.parse(selfDeclared).map((entry: { name: string }) => entry.name)).toEqual(["tool_search", "post_note", "set_next_wake", "telegram_react", "device_status"]);
    for (const conv of ["telegram", opened.conv, "page", "device", "chat"] as const) expect(await declared(conv)).toBe(selfDeclared);

    const selfTurn = await runtime.forTurn("self", 1);
    const miss = await selfTurn.run({ type: "toolCall", id: "c1", name: "tool_search", arguments: { query: "telegram_send_message" } }, 1);
    expect(miss.isError).toBe(false);
    expect(miss.content).toEqual([{ type: "text", text: "No matching tools found." }]);
    expect(selfTurn.offered().map((entry) => entry.name)).not.toContain("telegram_send_message");
    const tgTurn = await runtime.forTurn("telegram", 1);
    await tgTurn.run({ type: "toolCall", id: "c1", name: "tool_search", arguments: { query: "telegram_send_message" } }, 1);
    expect(tgTurn.offered().map((entry) => entry.name)).toContain("telegram_send_message");
  } finally {
    await db.close();
  }
});

test("the allow-list holds choose_task and confirm_task, offered in every coordinator conversation (k-heldcmd-1)", () => {
  // Purpose: prove choose_task and confirm_task are always in CONTROLLER_TOOLS and allowed in telegram and self.
  expect(CONTROLLER_TOOLS).toContain("choose_task");
  expect(CONTROLLER_TOOLS).toContain("confirm_task");
  expect(isControllerTool("choose_task", "telegram")).toBe(true);
  expect(isControllerTool("choose_task", "self")).toBe(true);
  expect(isControllerTool("confirm_task", "telegram")).toBe(true);
  expect(isControllerTool("confirm_task", "self")).toBe(true);
});

test("set_next_wake is in CONTROLLER_TOOLS and is offered in self only (k-wakenext-1)", () => {
  // Purpose: prove isControllerTool("set_next_wake", c) is true only for self.
  expect(CONTROLLER_TOOLS).toContain("set_next_wake");
  expect(isControllerTool("set_next_wake", "self")).toBe(true);
  expect(isControllerTool("set_next_wake", "page")).toBe(false);
  expect(isControllerTool("set_next_wake", "device")).toBe(false);
  expect(isControllerTool("set_next_wake", "telegram")).toBe(false);
});

test("a thread is offered post_note and the telegram_ tools, not set_next_wake (k-thread-1, k-tgtopic-1)", () => {
  // Purpose: prove isControllerTool gives a thread what telegram gets, its telegram_ tools included (k-tgtopic-1), minus set_next_wake.
  expect(isControllerTool("post_note", "thread:法语")).toBe(true);
  expect(isControllerTool("telegram_send_file", "thread:法语")).toBe(true);
  expect(isControllerTool("telegram_send_message", "self")).toBe(false);
  expect(isControllerTool("set_next_wake", "thread:法语")).toBe(false);
  expect(isControllerTool("telegram_send_file", "telegram")).toBe(true);
});

test("self, a thread, chat and telegram find the mcp__ tools and the five provider tools through tool_search; the mouth declares none (k-brainmcp-1, k-provtools-1)", async () => {
  // Purpose: prove `mcp__` and the five provider tools of `createTaskTools` are available in every brain conversation
  // (self, thread, chat, telegram) only through `tool_search`, and that the mouth declares neither kind.
  expect(isControllerTool("mcp__demo__ping", "self")).toBe(true);
  expect(isControllerTool("mcp__demo__ping", "thread:法语")).toBe(true);
  expect(isControllerTool("mcp__demo__ping", "chat")).toBe(true);

  const mcpPing = defineTool({
    name: "mcp__demo__ping",
    description: "Pings the demo MCP server. The call ends within 10 s; longer work is a task.",
    parameters: obj({ msg: str() }),
    replay: "unsafe",
    deferred: true,
    execute: async () => ({ output: [{ type: "text" as const, text: "pong" }] }),
  });
  // As production wires it: the five provider tools are the registry's, deferred until `tool_search` loads them.
  const providerNames = ["provider_list", "provider_save", "provider_remove", "provider_test", "provider_key"];
  const tasks = await setup();
  const registry = createRegistry();
  registry.install(createToolSearchExtension());
  registry.install(defineExtension({ name: "homeagent-mcp", tools: [mcpPing] }));
  registry.install(defineExtension({ name: "homeagent-tools", tools: createTaskTools(tasks.controller, "session-1") }));

  const promptDir = mkdtempSync(join(tmpdir(), "ha-mouth-mcp-"));
  try {
    const threads = createThreads(tasks.db.database);
    const opened = await threads.open("法语", tasks.db.database);
    opened.apply();
    const runtime = createToolRuntime({
      openQuestions: async () => new Map(),
      registry,
      threads,
      rootDeferred: async () => ["mcp__demo__ping", ...providerNames],
      createTask: () => Promise.reject(new Error("no task")),
    });

    for (const conv of ["self", opened.conv, "chat", "telegram"] as const) {
      const turn = await runtime.forTurn(conv, 1);
      const before = turn.offered().map((tool) => tool.name);
      expect(before).not.toContain("mcp__demo__ping");
      for (const name of providerNames) expect(before).not.toContain(name);
      const hit = await turn.run({ type: "toolCall", id: "c1", name: "tool_search", arguments: { query: "demo ping" } }, 1);
      expect(hit.isError).toBe(false);
      expect(turn.offered().map((tool) => tool.name)).toContain("mcp__demo__ping");
      expect(turn.offered().map((tool) => tool.name)).not.toContain("provider_list");
      const found = await turn.run({ type: "toolCall", id: "c2", name: "tool_search", arguments: { query: "provider" } }, 2);
      expect(found.isError).toBe(false);
      const after = turn.offered().map((tool) => tool.name);
      for (const name of providerNames) expect(after).toContain(name);
    }

    // Prove the turn's abort signal reaches an mcp__ tool through createToolRuntime.
    let seenSignal: AbortSignal | undefined;
    registry.install(defineExtension({
      name: "homeagent-mcp",
      tools: [defineTool({
        name: "mcp__demo__sig",
        description: "Checks abort signal delivery.",
        parameters: obj({}),
        replay: "unsafe",
        deferred: true,
        execute: async (_input, _api, context) => {
          seenSignal = context.abortSignal;
          return { output: [{ type: "text" as const, text: "ok" }] };
        },
      })],
    }));
    const sigAbort = new AbortController();
    const sigTurn = await runtime.forTurn("chat", 2, sigAbort.signal);
    await sigTurn.run({ type: "toolCall", id: "s1", name: "tool_search", arguments: { query: "demo sig" } }, 1);
    await sigTurn.run({ type: "toolCall", id: "s2", name: "mcp__demo__sig", arguments: {} }, 2);
    expect(seenSignal).toBeDefined();
    expect(seenSignal!.aborted).toBe(false);
    sigAbort.abort();
    expect(seenSignal!.aborted).toBe(true);

    // A mouth turn on `chat` declares only hand_to_brain and never an mcp__ tool or tool_search.
    const { faux, models, agent } = fauxSetup();
    const mouthTools: string[][] = [];
    faux.setResponses([
      (context) => {
        mouthTools.push(getCurrentTools(context.messages).map((tool) => tool.name));
        return fauxAssistantMessage("ok");
      },
    ]);
    const journal = createJournal(tasks.db.database);
    const controller = createController({
      context: {
        journal,
        system: () => "SYSTEM",
        threads: () => [],
        label: (conv) => conv,
        tasksLine: async () => undefined,
        deferredLine: async () => undefined,
        timeZone: "UTC",
        now: () => 0,
      },
      tools: runtime,
      journal,
      controller: () => ({ provider: agent.model.provider, model: agent.model.modelId, thinking: "off" }),
      models,
      promptDir,
      now: () => 0,
      onStage: () => {},
    });
    const controllerAbort = new AbortController();
    for await (const _ of controller.talk({
      conv: "chat",
      seq: 1,
      text: "hi",
      signal: controllerAbort.signal,
      mouth: { woken: false },
    })) void _;
    expect(mouthTools).toEqual([["hand_to_brain"]]);
  } finally {
    rmSync(promptDir, { recursive: true, force: true });
    await tasks.close();
  }
});
