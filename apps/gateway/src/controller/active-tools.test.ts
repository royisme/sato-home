// Purpose: a deferred tool loads with its companions, a direct call before it was loaded is recovered with a retry
// instruction, what a conversation loaded stays offered on its later turns until `reset`, and a tool the
// conversation may not call is never loaded or remembered (k-activetools-1, k-crossprefix-1).
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCurrentTools, type Context, type Message } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, defineExtension, defineTool } from "@earendil-works/pi-durable";
import { createToolSearchExtension } from "@earendil-works/pi-durable/tool-search";
import { obj, str } from "@earendil-works/pi-schema";
import { setup as fauxSetup } from "../agent/conversation-fixture";
import { createJournal, type Conv } from "../coordinator/journal";
import { createThreads } from "../coordinator/threads";
import { openDb } from "../db/open";
import { createActiveToolStore, expandCompanions, loadedNow, recoverDeferredToolResults } from "./active-tools";
import { createToolRuntime } from "./tool-runtime";
import { createController } from "./turn";

const result = (toolName: string, text: string, isError = true): Message => ({
  role: "toolResult", toolCallId: `id-${toolName}`, toolName, content: [{ type: "text", text }], isError, timestamp: 0,
});

test("expandCompanions adds each allowed companion once and skips names not allowed", () => {
  const allowed = new Set(["web_search", "web_fetch", "render_widget", "widget_guidelines"]);
  expect(expandCompanions(["web_search"], allowed)).toEqual(["web_search", "web_fetch"]);
  expect(expandCompanions(["render_widget"], allowed)).toEqual(["render_widget", "widget_guidelines"]);
  expect(expandCompanions(["web_fetch", "web_search"], allowed)).toEqual(["web_fetch", "web_search"]);
  expect(expandCompanions(["telegram_send_message", "render_chart"], allowed)).toEqual([]);
});

test("loading browser_navigate brings the other five browser tools (k-browsertools-1)", () => {
  const browser = ["browser_navigate", "browser_snapshot", "browser_act", "browser_screenshot", "browser_logs", "browser_close"];
  expect(expandCompanions(["browser_navigate"], new Set(browser))).toEqual(browser);
  expect(expandCompanions(["browser_close"], new Set(["browser_close", "browser_snapshot"]))).toEqual(["browser_close", "browser_snapshot"]);
});

test("the store remembers per conversation, only grows, and clear empties one conversation", () => {
  const store = createActiveToolStore();
  store.remember("telegram", ["web_search", "web_fetch"]);
  store.remember("telegram", ["web_search", "render_widget"]);
  expect(store.loaded("telegram")).toEqual(["web_search", "web_fetch", "render_widget"]);
  expect(store.loaded("self")).toEqual([]);
  store.remember("self", ["provider_list"]);
  store.clear("telegram");
  expect(store.loaded("telegram")).toEqual([]);
  expect(store.loaded("self")).toEqual(["provider_list"]);
});

test("recoverDeferredToolResults rewrites only a not-found result after fromIndex whose tool activates", () => {
  const messages = [
    result("web_search", "Tool web_search not found"),
    result("web_search", "Tool web_search not found"),
    result("telegram_send_message", "Tool telegram_send_message not found"),
    result("web_fetch", "fetch failed"),
  ];
  const asked: string[] = [];
  const activate = (name: string) => {
    asked.push(name);
    return name === "web_search" ? ["web_search", "web_fetch"] : [];
  };
  const { messages: next, recovered } = recoverDeferredToolResults(messages, 1, activate);
  expect(recovered).toEqual(["web_search"]);
  expect(asked).toEqual(["web_search", "telegram_send_message"]);
  expect(next[0]).toBe(messages[0]!);
  expect(next[1]).toEqual({ ...messages[1]!, content: [{ type: "text", text: loadedNow("web_search") }] } as Message);
  expect(next[2]).toBe(messages[2]!);
  expect(next[3]).toBe(messages[3]!);
  const none = recoverDeferredToolResults(messages, 4, activate);
  expect(none.messages).toBe(messages);
  expect(none.recovered).toEqual([]);
});

test("a direct call loads web_search and web_fetch for this and later turns of the conversation; reset clears them; self never loads telegram_send_message", async () => {
  const db = await openDb(":memory:");
  const promptDir = mkdtempSync(join(tmpdir(), "k-activetools-1-"));
  try {
    const executed: string[] = [];
    const tool = (name: string, deferred: boolean) => defineTool({
      name,
      description: `The ${name} tool.`,
      parameters: obj({ q: str() }),
      replay: "safe",
      ...(deferred ? { deferred: true } : {}),
      execute: async () => {
        executed.push(name);
        return { output: [{ type: "text" as const, text: `${name} ok` }] };
      },
    });
    const reset = defineTool({
      name: "reset",
      description: "Start a fresh conversation.",
      parameters: obj({}),
      replay: "safe",
      execute: async () => ({ output: [{ type: "text" as const, text: "Starting a fresh conversation." }] }),
    });
    const registry = createRegistry();
    registry.install(createToolSearchExtension());
    registry.install(defineExtension({
      name: "mixed",
      tools: [reset, tool("web_search", true), tool("web_fetch", true), tool("telegram_send_message", true)],
    }));
    const stages: { stage: string; fields?: Record<string, unknown> }[] = [];
    const runtime = createToolRuntime({
      openQuestions: async () => new Map(),
      registry,
      threads: createThreads(db.database),
      rootDeferred: async () => ["web_search", "web_fetch", "telegram_send_message"],
      createTask: () => Promise.reject(new Error("no task")),
      onStage: (stage, fields) => { stages.push({ stage, ...(fields === undefined ? {} : { fields }) }); },
    });
    const { faux, models, agent } = fauxSetup();
    const journal = createJournal(db.database);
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
    const requests: { tools: string[]; results: string[] }[] = [];
    const seen = (reply: ReturnType<typeof fauxAssistantMessage>) => (context: Context) => {
      requests.push({
        tools: getCurrentTools(context.messages).map((entry) => entry.name),
        results: context.messages.flatMap((message) =>
          message.role === "toolResult" ? message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])) : []),
      });
      return reply;
    };
    const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) => fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
    const talk = async (conv: Conv, seq: number) => {
      for await (const _ of controller.talk({ conv, seq, text: "hi", signal: new AbortController().signal })) void _;
    };
    const lean = ["tool_search", "reset"];

    // 1. web_search before tool_search: round 1 gets the retry instruction, round 2 offers the pair and the call runs.
    faux.setResponses([seen(call("web_search", { q: "weather" })), seen(call("web_search", { q: "weather" })), seen(fauxAssistantMessage([fauxText("done")]))]);
    await talk("telegram", 1);
    expect(requests[0]!.tools).toEqual(lean);
    expect(requests[1]!.results).toEqual([loadedNow("web_search")]);
    expect(requests[1]!.tools).toEqual([...lean, "web_search", "web_fetch"]);
    expect(requests[2]!.results).toEqual([loadedNow("web_search"), "web_search ok"]);
    expect(executed).toEqual(["web_search"]);
    expect(stages).toContainEqual({ stage: "deferred_tool_activated", fields: { conv: "telegram", tool: "web_search", loaded: "web_search,web_fetch" } });

    // 2. The next turn of telegram starts with the pair; chat stays lean.
    requests.length = 0;
    faux.setResponses([seen(fauxAssistantMessage([fauxText("again")]))]);
    await talk("telegram", 2);
    faux.setResponses([seen(fauxAssistantMessage([fauxText("lean")]))]);
    await talk("chat", 3);
    expect(requests.map((request) => request.tools)).toEqual([[...lean, "web_search", "web_fetch"], lean]);

    // 3. reset in telegram: its next turn is lean again.
    requests.length = 0;
    faux.setResponses([seen(call("reset", {})), seen(fauxAssistantMessage([fauxText("fresh")]))]);
    await talk("telegram", 4);
    faux.setResponses([seen(fauxAssistantMessage([fauxText("lean again")]))]);
    await talk("telegram", 5);
    expect(requests[2]!.tools).toEqual(lean);

    // 4. self may not call telegram_send_message: never loaded, never rewritten, never remembered.
    requests.length = 0;
    faux.setResponses([seen(call("telegram_send_message", { q: "hi" })), seen(fauxAssistantMessage([fauxText("no")]))]);
    await talk("self", 6);
    faux.setResponses([seen(fauxAssistantMessage([fauxText("still lean")]))]);
    await talk("self", 7);
    expect(requests[1]!.results).toEqual(["Tool telegram_send_message not found"]);
    expect(requests.map((request) => request.tools)).toEqual([lean, lean, lean]);
    expect(executed).toEqual(["web_search"]);
  } finally {
    rmSync(promptDir, { recursive: true, force: true });
    await db.close();
  }
});
