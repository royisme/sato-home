// Purpose: set_next_wake validates arguments, resolves local HH:MM / minutes / none onto row 1 of ha_wake, returns applied/refused receipts, and joins COMMAND_TOOLS in self.
import { afterEach, expect, test } from "bun:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createRegistry, defineExtension, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { outputText } from "../agent/conversation-fixture";
import { createToolRuntime } from "../controller/tool-runtime";
import { openDb, type OpenedDb } from "../db/open";
import { localStamp } from "../ops/wake";
import { createNextWake } from "./next-wake";
import { createThreads } from "./threads";

const ZONE = "America/Toronto";
/** 2026-11-05 13:00Z is 08:00 in Toronto (UTC-5 after 2026-11-01 DST fallback). */
const EIGHT_AM = Date.parse("2026-11-05T13:00:00Z");
const opened: OpenedDb[] = [];
afterEach(async () => { for (const db of opened.splice(0)) await db.close(); });

// The conversation ids, from the real threads over an in-memory database.
const threads = createThreads((await openDb(":memory:")).database);
const apiIn = (callId: string) =>
  ({ callId, conversationId: threads.conversationId("self") }) as unknown as ToolExecutionApi;

async function setup(options: { now?: number; everyMinutes?: number } = {}) {
  const db = await openDb(":memory:");
  opened.push(db);
  const state = { now: options.now ?? EIGHT_AM, everyMinutes: options.everyMinutes ?? 60 };
  const tool = createNextWake({
    database: db.database,
    now: () => state.now,
    timeZone: ZONE,
    everyMinutes: () => state.everyMinutes,
  });
  const call = async (callId: string, args: { at?: string; minutes?: number; note?: string }) =>
    outputText(await tool.execute(args, apiIn(callId), BACKGROUND_CONTEXT));
  const row = () =>
    db.database.get<{ last_wake_at: number; next_at: number | null; set_in: number | null; note: string | null }>(
      "SELECT last_wake_at, next_at, set_in, note FROM ha_wake WHERE id = 1",
    );
  return { db, state, tool, call, row };
}

test("tool description states that the default slot holds only until the next turn of self while named slots persist", async () => {
  const s = await setup();
  expect(s.tool.description).toContain("Available only in self; refused in other conversations.");
  expect(s.tool.description).toContain("the choice holds until the next turn of self begins");
  expect(s.tool.description).toContain("persists across intervening self turns");
});

test("at and minutes together are refused and write nothing", async () => {
  const s = await setup();
  expect(await s.call("10:1", { at: "09:00", minutes: 30 })).toBe("refused: give at or minutes, not both.");
  expect(await s.row()).toBeUndefined();
});

test("an unreadable at time like 25:00 is refused and writes nothing", async () => {
  const s = await setup();
  expect(await s.call("10:1", { at: "25:00" })).toBe("refused: 25:00 is not a 24-hour HH:MM time.");
  expect(await s.row()).toBeUndefined();
});

test("at 07:30 at 08:00 local schedules next day 07:30, keeps last_wake_at 0 on insert, and returns applied receipt", async () => {
  const s = await setup({ now: EIGHT_AM });
  const receipt = await s.call("42:1", { at: "07:30" });
  const tomorrow0730 = Date.parse("2026-11-06T12:30:00Z");
  expect(receipt.startsWith("applied")).toBe(true);
  expect(receipt).toBe(
    `applied: the timer wakes you at ${localStamp(tomorrow0730, ZONE)}, unless another input starts a turn of self first.`,
  );
  expect(await s.row()).toEqual({
    last_wake_at: 0,
    next_at: tomorrow0730,
    set_in: 42,
    note: null,
  });
});

test("minutes and note preserve existing last_wake_at; neither sets next_at to null; everyMinutes 0 appends timer-off notice", async () => {
  const s = await setup({ now: EIGHT_AM });
  await s.db.database.run("INSERT INTO ha_wake (id, last_wake_at) VALUES (1, ?)", EIGHT_AM - 10 * 60_000);
  const receipt = await s.call("7:2", { minutes: 180, note: "check build" });
  expect(receipt.startsWith("applied")).toBe(true);
  expect(await s.row()).toEqual({
    last_wake_at: EIGHT_AM - 10 * 60_000,
    next_at: EIGHT_AM + 180 * 60_000,
    set_in: 7,
    note: "check build",
  });

  s.state.everyMinutes = 0;
  const offReceipt = await s.call("8:1", {});
  expect(offReceipt).toBe(
    "applied: no timer wake until another input starts a turn of self. The owner has turned the timer off, so no timer wake comes.",
  );
  expect(await s.row()).toEqual({
    last_wake_at: EIGHT_AM - 10 * 60_000,
    next_at: null,
    set_in: 8,
    note: null,
  });
});

test("createToolRuntime declares set_next_wake everywhere, runs it in self with a receipt, and refuses it elsewhere without running (k-crossprefix-1)", async () => {
  const db = await openDb(":memory:");
  opened.push(db);
  const registry = createRegistry();
  const wake = createNextWake({ database: db.database, now: () => EIGHT_AM, timeZone: ZONE, everyMinutes: () => 60 });
  let executed = 0;
  const execute = wake.execute;
  wake.execute = (...args) => { executed += 1; return execute(...args); };
  registry.install(defineExtension({ name: "wake-tools", tools: [wake] }));
  const runtime = createToolRuntime({
    openQuestions: async () => new Map(),
    registry,
    threads,
    rootDeferred: async () => [],
    createTask: () => Promise.reject(new Error("no task")),
  });
  const thread = await threads.open("法语", db.database);
  thread.apply();
  for (const conv of ["telegram", thread.conv] as const) {
    const turn = await runtime.forTurn(conv, 5);
    expect(turn.offered().map((t) => t.name)).toEqual(["set_next_wake"]);
    const refused = await turn.run({ type: "toolCall", id: "c1", name: "set_next_wake", arguments: { minutes: 90 } }, 1);
    expect(refused).toEqual({
      isError: true,
      content: [{ type: "text", text: `Tool set_next_wake is only available in self, not in ${conv}` }],
    });
    expect(refused.receipt).toBeUndefined();
  }
  expect(executed).toBe(0);
  expect(await db.database.get("SELECT * FROM ha_wake WHERE id = 1")).toBeUndefined();
  const selfTurn = await runtime.forTurn("self", 5);
  expect(selfTurn.offered().map((t) => t.name)).toEqual(["set_next_wake"]);
  const res = await selfTurn.run({ type: "toolCall", id: "c1", name: "set_next_wake", arguments: { minutes: 90 } }, 1);
  expect(res.receipt).toBe("applied");
  expect(res.isError).toBe(false);
  expect(executed).toBe(1);
  expect(await db.database.get("SELECT set_in, next_at FROM ha_wake WHERE id = 1")).toEqual({
    set_in: 5,
    next_at: EIGHT_AM + 90 * 60_000,
  });
});
