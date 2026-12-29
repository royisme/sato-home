// Proves result routing, wake batching and owner priority, quiet release, atomic told records and restart recovery without a model or network (k-deliver-1), the inputs of self, notes and toPhone (k-self-1), a wake the owner cut (k-voicebusy-1), the five-minute presence window (k-present-1), a thread no channel carries (k-thread-1), hand-off notes reaching the brain after a retry or silent cut (k-handoff-1), and one-mind voice wake text and cut propagation (k-onemind-1).
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../db/open";
import type { TurnInput } from "../controller/turn";
import { BRAIN_LINE, toneLine } from "../controller/context";
import { createNotifier } from "../reach/notify";
import { nightFacts } from "../reach/night-send";
import type { QuietHours } from "../reach/quiet";
import type { Notification, StartedVia } from "../types";
import { createDelivery, DELIVERY_TIERS, type DeliveryPort } from "./delivery";
import { createRoutines } from "../reach/routines";
import type { Threads } from "./threads";
import { twoMinds, unspokenYet } from "./heard";
import { createIntake } from "./intake";
import { createJournal, type Conv } from "./journal";
import { createSentLog, sentTasks, telegramDeliveryPort } from "../channels/telegram/telegram-sent";
import type { Telegram } from "../channels/telegram/telegram";

/** Fixed UTC clock keeps the event stamps and quiet deadline independent of the machine's zone. */
const DAY = Date.parse("2026-11-13T14:05:00Z");
const QUIET: QuietHours = { start: "22:00", end: "08:00", timeZone: "UTC" };
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const gate = () => {
  let open = () => {};
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { open, opened };
};
const drain = async (stream: AsyncIterable<string>) => { for await (const _ of stream) { /* Consume an owner turn. */ } };
const until = async (predicate: () => boolean | Promise<boolean>) => {
  for (let i = 0; i < 100; i += 1) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error("scripted seam did not settle");
};

async function setup(options: { at?: number; path?: string; ports?: Partial<Record<Conv, DeliveryPort>>; start?: boolean; oneMind?(): boolean; lastOwnerInputAt?(): number | undefined; threads?: Pick<Threads, "label"> } = {}) {
  const db = await openDb(options.path ?? ":memory:");
  let at = options.at ?? DAY;
  const notifier = createNotifier({ database: db.database, quiet: QUIET, now: () => at });
  const journal = createJournal(db.database, () => at, options.oneMind);
  const inputs: TurnInput[] = [];
  const sent: string[] = [];
  const stages: string[] = [];
  const timers = new Map<number, { callback: () => void; due: number }>();
  let timerId = 0;
  let reply = "The work is ready.";
  let fail = false;
  let sendFails = false;
  let ownerGate: Promise<void> | undefined;
  let wakeGate: Promise<void> | undefined;
  let wakeTailGate: Promise<void> | undefined;
  const wakes = new Set<Promise<void>>();
  /** How many wakes have ended, a turn or none: the seam the removed count used to give. */
  let wakesDone = 0;
  /** Until every wake turn started so far, and any it started in turn, has ended. */
  const settle = async () => {
    while (wakes.size > 0) {
      await Promise.allSettled([...wakes]);
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
  };
  // Scripted equivalent of controller/turn.ts: a segment before tools, then a final segment and agent_said.
  const intake = createIntake({
    journal, oneMind: options.oneMind,
    talk: async function* (input) {
      inputs.push(input);
      // Every host wake's text ends with the closing line; an owner's words never carry it.
      const isWake = input.text.includes("This turn was started by the host because of the events above");
      await (isWake ? wakeGate : ownerGate);
      if (isWake && fail) throw new Error("scripted turn failure");
      const full = isWake ? reply : `reply:${input.text}`;
      if (isWake && full.includes("|")) {
        const [first, ...rest] = full.split("|");
        yield first!;
        for (const [index, part] of rest.entries()) {
          input.onSegmentEnd?.();
          if (index === rest.length - 1 && wakeTailGate !== undefined) await wakeTailGate;
          // A stopped turn runs no later round: the real turn ends at its next event (controller/turn.ts).
          if (input.signal.aborted) return;
          if (part !== "") yield part;
        }
      } else yield full;
      if (input.signal.aborted) return;
      const said = full.replaceAll("|", "");
      await journal.add({ kind: "agent_said", conv: input.conv, payload: { reply_to: input.seq, full: said, heard: said, interrupted: false, ...(isWake ? { mind: "brain", ...(twoMinds(input.conv, input.oneMind) ? unspokenYet(said) : {}) } : {}) } });
    },
    onStage: (stage) => stages.push(stage),
  });
  const delivery = createDelivery({
    database: db.database, notifier, journal, wake: intake.wake, threads: options.threads,
    ports: {
      telegram: { send: async (text) => {
        if (sendFails) return { ok: false, reason: "scripted transport failure" };
        sent.push(text);
        return { ok: true };
      } },
      ...options.ports,
    },
    quiet: () => QUIET,
    nightFacts: (row) => nightFacts({ database: db.database, presence: { lastOwnerInputAt: options.lastOwnerInputAt ?? (() => undefined) } }, row),
    now: () => at,
    setTimer: (callback, ms) => { const id = ++timerId; timers.set(id, { callback, due: at + ms }); return id; },
    clearTimer: (handle) => { timers.delete(handle as number); },
    onStage: (stage) => stages.push(stage),
  });
  intake.wakeThrough({
    // A voice wake is a brain turn that nobody awaits (k-mind-1 item b): the rig keeps each one so a test can wait for it.
    runWake: (...args) => {
      const run: Promise<void> = delivery.runWake(...args).finally(() => {
        wakes.delete(run);
        wakesDone += 1;
      });
      wakes.add(run);
      return run;
    },
    onOwnerIdle: () => delivery.take(),
  });
  if (options.start !== false) delivery.start();
  const close = async () => { delivery.stop(); await db.close(); };
  cleanups.push(close);
  return {
    db, notifier, journal, intake, inputs, sent, stages, timers, settle,
    wakesDone: () => wakesDone,
    // `take` also waits for the wake turns it started, as it did before voice wakes ran detached.
    delivery: { ...delivery, take: async () => { await delivery.take(); await settle(); } },
    reply: (text: string) => { reply = text; },
    fail: (value: boolean) => { fail = value; },
    sendFails: (value: boolean) => { sendFails = value; },
    ownerGate: (value: Promise<void> | undefined) => { ownerGate = value; },
    wakeGate: (value: Promise<void> | undefined) => { wakeGate = value; },
    wakeTailGate: (value: Promise<void> | undefined) => { wakeTailGate = value; },
    clock: (value: number) => { at = value; },
    async row(id: string, over: { conv?: Conv | null; kind?: "completed" | "failed" | "question" | "approval_needed" | "reminder" | "finding"; title?: string | null; startedVia?: string; text?: string } = {}) {
      await db.database.run(
        `INSERT INTO ha_tasks (id, project, request_key, objective, title, constraints, acceptance, state, created_at, conv, started_via)
         VALUES (?, 'fixture', ?, 'fixture work', ?, '[]', '[]', 'completed', ?, ?, ?)`,
        id, id, over.title === undefined ? "Report" : over.title, at, over.conv === undefined ? "telegram" : over.conv, over.startedVia ?? "telegram",
      );
      return notifier.enqueue({ id: `n-${id}`, taskId: id, revision: 0, kind: over.kind ?? "completed", text: over.text ?? `executor:${id}`, priority: 2 });
    },
    deliveries: () => db.database.all<{ conv: string; payload: string }>("SELECT conv, payload FROM ha_events WHERE kind = 'delivery' ORDER BY seq"),
  };
}

test("the actual announce hook sends a NULL-origin result down the old path, and a moved result only to delivery and the page", async () => {
  const s = await setup();
  const old = await s.row("old", { conv: null });
  const moved = await s.row("moved");
  const calls: string[] = [];
  // Exercise the actual wiring body without importing run(), which starts services. No copy of its split.
  const source = await Bun.file(join(import.meta.dir, "../wiring/delivery.ts")).text();
  const start = source.indexOf("real.controller.announceThrough(async (notification) => {");
  const end = source.indexOf("\n  });", start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  const body = source.slice(start + "real.controller.announceThrough(async (notification) => {".length, end);
  const hook = new Function("loop", "delivery", "startContact", "contactTask", "BACKGROUND_CONTEXT", "api", "logStage", "reach", "sendsAtNight", "config", "nightFacts", "nightDeps", `return async (notification) => {${body}\n}`)(
    { show: () => calls.push("page") },
    { moved: s.delivery.moved, take: async () => { calls.push("delivery"); } },
    async () => { calls.push("contact"); }, {}, {}, {}, () => {},
    { sendText: async () => { calls.push("night"); }, escalateApproval: async () => { calls.push("approval"); } },
    () => true, { quietHours: QUIET }, async () => ({}), {},
  ) as (notification: typeof old) => Promise<void>;
  await hook(old);
  expect(calls).toEqual(["page", "contact", "night"]);
  calls.length = 0;
  await hook(moved);
  expect(calls).toEqual(["page", "delivery"]);
  for (const kind of ["question", "approval_needed", "reminder"] as const) {
    expect(await s.delivery.moved(await s.row(kind, { kind }))).toBe(false);
  }
  expect(DELIVERY_TIERS.completed).toEqual({ tier: "wake", passesQuiet: false });
});

test("one moved result becomes one Telegram wake with verbatim report, artifacts and unthreaded segments, then atomic told and delivery", async () => {
  const s = await setup();
  const row = await s.row("one", { text: "中文 42 https://example.org/a\nreport.ts unchanged" });
  await s.db.database.run("INSERT INTO ha_artifacts (id, task, kind, url, created_at) VALUES ('file', 'one', 'file', '/work/report.txt', ?)", DAY);
  s.reply("First segment.| Second segment.");
  await s.delivery.take();
  expect(s.inputs).toHaveLength(1);
  expect(s.inputs[0]!.conv).toBe("telegram");
  expect(s.inputs[0]!.text).toBe([
    '[event] Task one, "Report", ended: completed, at 14:05. Its report, in the executor\'s own words:',
    "中文 42 https://example.org/a\nreport.ts unchanged",
    "Files: /work/report.txt",
    "This turn was started by the host because of the events above, not by the owner. Your reply goes to the owner on telegram. A reply that is empty or starts with [SILENT] sends nothing.",
  ].join("\n"));
  expect(s.sent).toEqual(["First segment.", "Second segment."]);
  expect((await s.notifier.get(row.id))!.status).toBe("acknowledged");
  expect((await s.deliveries()).map((event) => [event.conv, JSON.parse(event.payload)])).toEqual([["telegram", { row: row.id, outcome: "sent", wake: s.inputs[0]!.seq, spoke: s.inputs[0]!.seq, spoke_at: DAY }]]);
  await s.delivery.take();
  expect(s.inputs).toHaveLength(1);
});

test("two wake rows wait behind a replying owner, and a later owner message runs before their one oldest-first wake", async () => {
  const s = await setup();
  const hold = gate();
  s.ownerGate(hold.opened);
  const first = drain(s.intake.owner("telegram", "first owner"));
  await until(() => s.inputs.length === 1);
  await s.row("first");
  await s.delivery.take();
  s.clock(DAY + 60000);
  await s.row("second", { kind: "failed", title: null });
  await s.delivery.take();
  const second = drain(s.intake.owner("telegram", "second owner"));
  expect(s.inputs).toHaveLength(1);
  hold.open();
  await Promise.all([first, second]);
  expect(s.inputs.map((input) => input.text.startsWith("[event]") ? "wake" : input.text)).toEqual(["first owner", "second owner", "wake"]);
  expect(s.inputs[2]!.text).toContain("Task second, ended: failed, at 14:06");
  expect(s.inputs[2]!.text.indexOf("Task first")).toBeLessThan(s.inputs[2]!.text.indexOf("Task second"));
  expect(await s.deliveries()).toHaveLength(2);
});

for (const reply of ["", "  ", "[SILENT]", "  [SILENT] no message"]) {
  test(`a ${JSON.stringify(reply)} wake sends nothing, records wake_silent and marks its row told`, async () => {
    const s = await setup();
    const row = await s.row("silent");
    s.reply(reply);
    await s.delivery.take();
    expect(s.sent).toEqual([]);
    expect(s.stages).toEqual(["wake_silent"]);
    expect((await s.notifier.get(row.id))!.status).toBe("acknowledged");
    expect(JSON.parse((await s.deliveries())[0]!.payload)).toEqual({ row: row.id, outcome: "silent", wake: s.inputs[0]!.seq });
  });
}

test("a failed wake is attempted once with no retry timer; a new result takes both pending rows", async () => {
  const s = await setup();
  const row = await s.row("failure");
  s.fail(true);
  await s.delivery.take();
  expect(s.inputs).toHaveLength(1);
  expect(s.timers.size).toBe(0);
  expect((await s.notifier.get(row.id))!.status).toBe("pending");
  expect(await s.deliveries()).toEqual([]);
  expect(await s.db.database.all("SELECT * FROM ha_events WHERE kind = 'turn_failed'")).toHaveLength(1);
  s.fail(false);
  await s.row("new");
  await s.delivery.take();
  expect(s.inputs).toHaveLength(2);
  expect(s.inputs[1]!.text).toContain("Task failure");
  expect(s.inputs[1]!.text).toContain("Task new");
  expect(await s.deliveries()).toHaveLength(2);
});

test("an owner turn ending is a real trigger for a previously failed wake", async () => {
  const s = await setup();
  await s.row("failure");
  s.fail(true);
  await s.delivery.take();
  s.fail(false);
  await drain(s.intake.owner("telegram", "owner returns"));
  expect(s.inputs.map((input) => input.text.startsWith("[event]") ? "wake" : input.text)).toEqual(["wake", "owner returns", "wake"]);
  expect(await s.deliveries()).toHaveLength(1);
});

test("quiet hours hold rows without a turn, using one timer which releases them at the configured end", async () => {
  const s = await setup({ at: Date.parse("2026-11-13T23:10:00Z") });
  const first = await s.row("night1", { startedVia: "routine" });
  const second = await s.row("night2", { startedVia: "wake" });
  await s.delivery.take();
  await s.delivery.take();
  expect(s.inputs).toEqual([]);
  expect(s.timers.size).toBe(1);
  expect((await s.notifier.get(first.id))!.status).toBe("queued_quiet");
  const [id, timer] = [...s.timers][0]!;
  expect(timer.due).toBe(Date.parse("2026-11-14T08:00:00Z"));
  s.clock(timer.due);
  s.timers.delete(id);
  timer.callback();
  await until(async () => (await s.deliveries()).length === 2);
  expect(s.inputs).toHaveLength(1);
  expect((await s.notifier.get(second.id))!.status).toBe("acknowledged");
  expect(s.timers.size).toBe(0);
});

test("a finding of a running task starts one wake turn on its conv with the finding label, is held in quiet hours, and a later result does not merge it (k-finding-1)", async () => {
  const s = await setup();
  const row = await s.row("find", { kind: "finding", text: "The first answer was wrong." });
  await s.delivery.take();
  expect(s.inputs).toHaveLength(1);
  expect(s.inputs[0]!.conv).toBe("telegram");
  expect(s.inputs[0]!.text.startsWith(
    '[event] Task find, "Report", reported this finding at 14:05, while it ran, in its executor\'s own words:\nThe first answer was wrong.\n',
  )).toBe(true);
  expect((await s.notifier.get(row.id))!.status).toBe("acknowledged");

  // Held at night: no turn, one timer, the row waits.
  const night = await setup({ at: Date.parse("2026-11-13T23:10:00Z") });
  const held = await night.row("night", { kind: "finding", startedVia: "routine" });
  await night.delivery.take();
  expect(night.inputs).toEqual([]);
  expect(night.timers.size).toBe(1);
  expect((await night.notifier.get(held.id))!.status).toBe("queued_quiet");

  // A result of the same task enqueued after it replaces nothing: both rows stay live.
  const live = await s.row("two", { kind: "finding", text: "A second finding." });
  await s.notifier.enqueue({ id: "n-two-end", taskId: "two", revision: 0, kind: "completed", text: "done", priority: 2 });
  await s.notifier.enqueue({ id: "n-two-again", taskId: "two", revision: 0, kind: "finding", text: "A third finding.", priority: 2 });
  expect((await s.notifier.get(live.id))!.status).toBe("pending");
  expect((await s.notifier.get("n-two-end"))!.status).toBe("pending");
});

test("the existing night rule still allows an owner-started result at night", async () => {
  const s = await setup({ at: Date.parse("2026-11-13T23:10:00Z") });
  await s.row("owner-night", { startedVia: "telegram" });
  await s.delivery.take();
  expect(s.inputs).toHaveLength(1);
  expect(s.timers.size).toBe(0);
});

test("quiet hours are checked when a waiting wake starts, after the owner reply", async () => {
  const s = await setup({ at: Date.parse("2026-11-13T21:59:00Z") });
  const hold = gate();
  s.ownerGate(hold.opened);
  const owner = drain(s.intake.owner("telegram", "long reply"));
  await until(() => s.inputs.length === 1);
  await s.row("cross-night", { startedVia: "routine" });
  await s.delivery.take();
  s.clock(Date.parse("2026-11-13T22:01:00Z"));
  hold.open();
  await owner;
  expect(s.inputs).toHaveLength(1);
  expect(s.timers.size).toBe(1);
});

test("transport failure keeps the row pending and records turn_failed without an automatic retry", async () => {
  const s = await setup();
  const row = await s.row("transport");
  s.sendFails(true);
  await s.delivery.take();
  expect((await s.notifier.get(row.id))!.status).toBe("pending");
  expect(s.stages).toEqual(["turn_failed"]);
  expect(await s.deliveries()).toEqual([]);
  expect(s.timers.size).toBe(0);
});

test("told and delivery roll back together if the journal insert fails", async () => {
  const s = await setup();
  const row = await s.row("atomic");
  await s.db.database.run("CREATE TRIGGER reject_delivery BEFORE INSERT ON ha_events WHEN NEW.kind = 'delivery' BEGIN SELECT RAISE(ABORT, 'fixture journal failure'); END");
  await s.delivery.take();
  expect((await s.notifier.get(row.id))!.status).toBe("pending");
  expect(await s.deliveries()).toEqual([]);
  expect(s.stages).toEqual(["turn_failed"]);
});

test("after closing and reopening the database a told row stays told and a pending row starts a turn", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ha-delivery-"));
  cleanups.push(async () => { rmSync(dir, { recursive: true, force: true }); });
  const path = join(dir, "journal.sqlite");
  const first = await setup({ path });
  const told = await first.row("told");
  await first.delivery.take();
  const pending = await first.row("pending");
  await cleanups.pop()!();
  const restarted = await setup({ path });
  // The restart's own start() (acceptance 10) is the trigger here; no explicit take is needed.
  await until(() => restarted.inputs.length === 1);
  expect(restarted.inputs).toHaveLength(1);
  expect(restarted.inputs[0]!.text).toContain("Task pending");
  expect(restarted.inputs[0]!.text).not.toContain("Task told");
  expect((await restarted.notifier.get(told.id))!.status).toBe("acknowledged");
  expect((await restarted.notifier.get(pending.id))!.status).toBe("acknowledged");
  expect(await restarted.deliveries()).toHaveLength(2);
});

test("the owner's final segment is enqueued before the wake reply", async () => {
  const s = await setup();
  const hold = gate();
  s.ownerGate(hold.opened);
  let segment = "";
  const owner = (async () => {
    for await (const delta of s.intake.owner("telegram", "owner", { onSegmentEnd: () => {
      if (segment !== "") s.sent.push(segment);
      segment = "";
    } })) segment += delta;
    // Telegram chat flushes the remainder after its stream ends.
    if (segment !== "") s.sent.push(segment);
  })();
  await until(() => s.inputs.length === 1);
  await s.row("queued");
  await s.delivery.take();
  hold.open();
  await owner;
  expect(s.sent).toEqual(["reply:owner", "The work is ready."]);
});

test("recovery-time announcements wait until delivery startup after recovery", async () => {
  const s = await setup({ start: false });
  await s.row("recovering");
  await s.delivery.take();
  expect(s.inputs).toEqual([]);
  s.delivery.start();
  await until(() => s.inputs.length === 1);
});

test("an interrupted wake records what was heard, marks the row told and never starts it again", async () => {
  const s = await setup();
  const hold = gate();
  s.wakeGate(hold.opened);
  const row = await s.row("cut");
  const waking = s.delivery.take();
  await until(() => s.inputs.length === 1);
  await s.intake.abort("telegram");
  hold.open();
  await waking;
  expect((await s.notifier.get(row.id))!.status).toBe("acknowledged");
  const said = await s.db.database.all<{ payload: string }>("SELECT payload FROM ha_events WHERE kind = 'agent_said'");
  expect(said).toHaveLength(1);
  expect(JSON.parse(said[0]!.payload).interrupted).toBe(true);
  await s.delivery.take();
  expect(s.inputs).toHaveLength(1);
});

test("target order uses a present task origin, then the last owner conversation, then Telegram", async () => {
  const page: string[] = [];
  const s = await setup({ ports: { page: { send: async (text) => { page.push(text); return { ok: true }; } } } });
  await s.journal.add({ kind: "owner_said", conv: "page", payload: { text: "on the page" } });
  await s.row("origin", { conv: "telegram" });
  await s.delivery.take();
  expect(s.inputs.at(-1)!.conv).toBe("telegram");
  await s.row("last", { conv: "device" });
  await s.delivery.take();
  expect(s.inputs.at(-1)!.conv).toBe("page");
  expect(page).toEqual(["The work is ready."]);
  await s.journal.add({ kind: "owner_said", conv: "device", payload: { text: "absent port" } });
  await s.row("fallback", { conv: "device" });
  await s.delivery.take();
  expect(s.inputs.at(-1)!.conv).toBe("telegram");
});

test("a device task wakes on the board while someone spoke there inside five minutes, and on telegram after (k-present-1)", async () => {
  // Purpose: prove the owner's five-minute window routes a task's end to the board only when the board heard speech, and nothing reaches the board after it.
  const spoken: string[] = [];
  const inside = await setup({ ports: { device: { send: async (text) => { spoken.push(text); return { ok: true }; } } } });
  inside.clock(DAY - 4 * 60_000);
  await inside.journal.add({ kind: "owner_said", conv: "device", payload: { text: "talked on the board" } });
  inside.clock(DAY);
  await inside.row("window-inside", { conv: "device" });
  await inside.delivery.take();
  expect(inside.inputs.map((turn) => turn.conv)).toEqual(["device"]);
  expect(spoken).toEqual(["The work is ready."]);

  const outside = await setup({ ports: { device: { send: async (text) => { spoken.push(text); return { ok: true }; } } } });
  outside.clock(DAY - 6 * 60_000);
  await outside.journal.add({ kind: "owner_said", conv: "device", payload: { text: "talked on the board" } });
  outside.clock(DAY);
  await outside.row("window-outside", { conv: "device" });
  await outside.delivery.take();
  expect(outside.inputs.map((turn) => turn.conv)).toEqual(["telegram"]);
  expect(spoken).toEqual(["The work is ready."]);
});

test("an agent reply with heard words inside the window keeps the owner present on the board (k-present-1)", async () => {
  // Purpose: prove the agent's spoken words count for presence the same as the owner's.
  const s = await setup({ ports: { device: { send: async () => ({ ok: true }) } } });
  s.clock(DAY - 20 * 60_000);
  await s.journal.add({ kind: "owner_said", conv: "device", payload: { text: "long ago" } });
  s.clock(DAY - 2 * 60_000);
  await s.journal.add({ kind: "agent_said", conv: "device", payload: { reply_to: 1, full: "The agent replied", heard: "The agent replied", interrupted: false } });
  s.clock(DAY);
  await s.row("agent-words", { conv: "device" });
  await s.delivery.take();
  expect(s.inputs.map((turn) => turn.conv)).toEqual(["device"]);
});

test("a silent agent row inside the window never keeps the owner present on the board (k-present-1)", async () => {
  // Purpose: prove an agent_said row whose heard is [SILENT] or empty is not speech.
  const spoken: string[] = [];
  for (const heard of ["[SILENT]", ""]) {
    const s = await setup({ ports: { device: { send: async (text) => { spoken.push(text); return { ok: true }; } } } });
    s.clock(DAY - 20 * 60_000);
    await s.journal.add({ kind: "owner_said", conv: "device", payload: { text: "long ago" } });
    s.clock(DAY - 60_000);
    await s.journal.add({ kind: "agent_said", conv: "device", payload: { reply_to: 1, full: "words", heard, interrupted: false } });
    s.clock(DAY);
    await s.row(`silent-${heard.length}`, { conv: "device" });
    await s.delivery.take();
    expect(s.inputs.map((turn) => turn.conv)).toEqual(["telegram"]);
  }
  expect(spoken).toEqual([]);
});

test("a reminder that names the board wakes the board after a silent night (k-present-1)", async () => {
  // Purpose: prove a conversation the agent named skips the window, so a kept wake-up call still sounds on the board.
  const spoken: string[] = [];
  const s = await setup({ ports: { device: { send: async (text) => { spoken.push(text); return { ok: true }; } } } });
  s.clock(DAY - 8 * 3_600_000);
  await s.journal.add({ kind: "owner_said", conv: "device", payload: { text: "good night" } });
  s.clock(DAY);
  await s.notifier.enqueue({
    id: "n-morning", taskId: "reminder:morning", revision: 0, kind: "reminder",
    text: "Reminder: wake up", priority: 2, conv: "device",
  });
  await s.delivery.take();
  expect(s.inputs.map((turn) => turn.conv)).toEqual(["device"]);
  expect(spoken).toEqual(["The work is ready."]);
});

test("a page task with an open port and no spoken line there goes to telegram (k-present-1)", async () => {
  // Purpose: prove a page tab left open is the same empty room as the board.
  const spoken: string[] = [];
  const s = await setup({ ports: { page: { send: async (text) => { spoken.push(text); return { ok: true }; } } } });
  s.clock(DAY - 6 * 60_000);
  await s.journal.add({ kind: "owner_said", conv: "page", payload: { text: "spoke on the page long ago" } });
  s.clock(DAY);
  await s.row("page-alone", { conv: "page" });
  await s.delivery.take();
  expect(s.inputs.map((turn) => turn.conv)).toEqual(["telegram"]);
  expect(spoken).toEqual([]);
});

test("without a page port the owner's newest words carry the wake only inside the window (k-present-1)", async () => {
  // Purpose: prove the fallback step applies the same five-minute window to the last owner conversation.
  const spoken: string[] = [];
  const inside = await setup({ ports: { device: { send: async (text) => { spoken.push(text); return { ok: true }; } } } });
  inside.clock(DAY - 60_000);
  await inside.journal.add({ kind: "owner_said", conv: "device", payload: { text: "on the board" } });
  inside.clock(DAY);
  await inside.row("fallback-inside", { conv: "page" });
  await inside.delivery.take();
  expect(inside.inputs.map((turn) => turn.conv)).toEqual(["device"]);

  const outside = await setup({ ports: { device: { send: async (text) => { spoken.push(text); return { ok: true }; } } } });
  outside.clock(DAY - 10 * 60_000);
  await outside.journal.add({ kind: "owner_said", conv: "device", payload: { text: "on the board" } });
  outside.clock(DAY);
  await outside.row("fallback-outside", { conv: "page" });
  await outside.delivery.take();
  expect(outside.inputs.map((turn) => turn.conv)).toEqual(["telegram"]);
  expect(spoken).toEqual(["The work is ready."]);
});

/** An input row of a conversation (k-self-1), written as its writer writes it. */
const input = (s: Awaited<ReturnType<typeof setup>>, id: string, over: { kind?: "self_input" | "note"; via?: Notification["via"]; conv?: Conv; text?: string; hop?: number } = {}) =>
  s.notifier.enqueue({
    id, taskId: `self:${id}`, revision: 0, kind: over.kind ?? "self_input", priority: 2, conv: over.conv ?? "self",
    text: over.text ?? `[wake] ${id}`, ...(over.kind === "note" ? {} : { via: over.via ?? "wake" }),
    ...(over.hop === undefined ? {} : { hop: over.hop }),
  });

test("a self_input row gives one turn in self: no port is called, the row is told as kept, and the trigger is a wake row with its text", async () => {
  const page: string[] = [];
  const s = await setup({ ports: { page: { send: async (text) => { page.push(text); return { ok: true }; } } } });
  const row = await input(s, "n-wake", { text: "[wake] The host's timer woke you." });
  await s.delivery.take();
  expect(s.inputs).toHaveLength(1);
  expect(s.inputs[0]!.conv).toBe("self");
  expect(s.sent).toEqual([]);
  expect(page).toEqual([]);
  expect(s.stages).toEqual([]);
  expect((await s.notifier.get(row.id))!.status).toBe("acknowledged");
  expect((await s.deliveries()).map((event) => [event.conv, JSON.parse(event.payload)])).toEqual([["self", { row: row.id, outcome: "kept", wake: s.inputs[0]!.seq }]]);
  const trigger = await s.db.database.all<{ seq: number; kind: string; payload: string }>("SELECT seq, kind, payload FROM ha_events WHERE conv = 'self' AND kind IN ('wake', 'note')");
  expect(trigger.map((event) => event.kind)).toEqual(["wake"]);
  expect(trigger[0]!.seq).toBe(s.inputs[0]!.seq);
  expect(JSON.parse(trigger[0]!.payload)).toEqual({ rows: [row.id], text: s.inputs[0]!.text });
});

test("a wake whose rows have hop 0 and 5 writes a wake row whose payload has hop 5 (k-hop-1)", async () => {
  // Purpose: the trigger of the turns a wake starts carries the largest count of its rows, so the
  // turns a chain wakes count from the chain's own depth, not from its quietest row.
  const s = await setup();
  await input(s, "n-zero", { text: "[wake] the timer" });
  await input(s, "n-five", { text: "[wake] the chain", hop: 5 });
  await s.delivery.take();
  const wakes = await s.db.database.all<{ payload: string }>("SELECT payload FROM ha_events WHERE kind = 'wake' AND conv = 'self'");
  expect(wakes).toHaveLength(1);
  expect(JSON.parse(wakes[0]!.payload)).toEqual({ rows: ["n-zero", "n-five"], text: expect.any(String), hop: 5 });
});

test("a wake whose rows all have hop 0 writes a payload whose keys are exactly rows and text (k-hop-1)", async () => {
  // Purpose: a wake at 0 writes today's payload unchanged, so no reader of the journal sees a new key.
  const s = await setup();
  await input(s, "n-plain", { text: "[wake] the host's timer", hop: 0 });
  await s.delivery.take();
  const wakes = await s.db.database.all<{ payload: string }>("SELECT payload FROM ha_events WHERE kind = 'wake' AND conv = 'self'");
  expect(wakes).toHaveLength(1);
  expect(Object.keys(JSON.parse(wakes[0]!.payload)).sort()).toEqual(["rows", "text"]);
});

test("a completed row whose task has conv self is delivered to self, inside quiet hours too", async () => {
  const s = await setup({ at: Date.parse("2026-11-13T23:10:00Z") });
  const row = await s.row("own", { conv: "self", startedVia: "wake" });
  await s.delivery.take();
  expect(s.inputs.map((turn) => turn.conv)).toEqual(["self"]);
  expect(s.timers.size).toBe(0);
  expect(s.sent).toEqual([]);
  expect((await s.notifier.get(row.id))!.status).toBe("acknowledged");
});

test("a pending self_input row for self:idle:<conv> wakes self inside quiet hours (k-idle-1)", async () => {
  const s = await setup({ at: Date.parse("2026-11-13T23:10:00Z") });
  const row = await s.notifier.enqueue({
    id: "idle-tg", taskId: "self:idle:telegram", revision: 0, kind: "self_input", priority: 2,
    conv: "self", via: "wake", text: "[idle] telegram idle",
  });
  await s.delivery.take();
  expect(s.inputs.map((turn) => turn.conv)).toEqual(["self"]);
  expect(s.sent).toEqual([]);
  expect((await s.notifier.get(row.id))!.status).toBe("acknowledged");
});

/** A note as `post_note` writes it (`post-note.ts`): the outbox row with its header, and the writer's `note` row holding the words. */
const note = async (s: Awaited<ReturnType<typeof setup>>, id: string, from: Conv, to: Conv, text: string) => {
  const row = await s.notifier.enqueue({ id, taskId: `note:${from}:${id}`, revision: 0, kind: "note", priority: 2, conv: to, text: `[note] You wrote this in your conversation ${from}, at 14:05:\n${text}` });
  await s.journal.add({ kind: "note", conv: from, payload: { to, text, row: id } });
  return row;
};

test("a note to telegram is sent as written with no turn, and a note to page with no port goes to Telegram as written", async () => {
  const s = await setup();
  await note(s, "note-self-1:1", "self", "telegram", "Tell the owner.");
  await s.delivery.take();
  expect(s.inputs).toEqual([]);
  expect(s.sent).toEqual(["Tell the owner."]);
  await note(s, "note-self-1:2", "self", "page", "The page is closed.");
  await s.delivery.take();
  expect(s.inputs).toEqual([]);
  expect(s.sent).toEqual(["Tell the owner.", "The page is closed."]);
});

test("toPhone turns a completed row with no task conv into one Telegram turn and the row is told; an approval row is unchanged", async () => {
  const s = await setup();
  const result = await s.row("old-path", { conv: null });
  expect(await s.delivery.moved(result)).toBe(false);
  expect(await s.delivery.toPhone(result)).toBe(true);
  await until(async () => (await s.notifier.get(result.id))!.status === "acknowledged");
  expect(s.inputs.map((turn) => turn.conv)).toEqual(["telegram"]);
  expect(s.inputs[0]!.text).toContain("Task old-path");
  expect(s.sent).toEqual(["The work is ready."]);
  // A told row is not changed again and needs nothing more.
  expect(await s.delivery.toPhone(result)).toBe(true);
  const approval = await s.row("ask", { conv: null, kind: "approval_needed" });
  const before = await s.notifier.get(approval.id);
  expect(await s.delivery.toPhone(approval)).toBe(false);
  expect(await s.notifier.get(approval.id)).toEqual(before);
  expect(s.inputs).toHaveLength(1);
});

test("selfVia names the oldest row of the self turn in flight, and is wake when no self turn runs", async () => {
  const s = await setup();
  expect(s.delivery.selfVia()).toBe("wake");
  const cases: [string, () => Promise<unknown>, StartedVia][] = [
    ["routine", () => input(s, "n-routine", { via: "routine" }), "routine"],
    ["dream", () => input(s, "n-dream", { via: "dream" }), "dream"],
    ["task", () => s.row("own-task", { conv: "self" }), "task"],
    ["input", () => input(s, "n-input", { via: "input" }), "input"],
  ];
  for (const [name, write, expected] of cases) {
    const hold = gate();
    s.wakeGate(hold.opened);
    await write();
    const taking = s.delivery.take();
    await until(() => s.inputs.length === cases.findIndex((entry) => entry[0] === name) + 1);
    expect(s.delivery.selfVia()).toBe(expected);
    hold.open();
    await taking;
    await until(async () => (await s.deliveries()).length === cases.findIndex((entry) => entry[0] === name) + 1);
    expect(s.delivery.selfVia()).toBe("wake");
  }
});

test.each([undefined, () => true])("a wake whose first speech the owner cuts is told once with the outcome cut, and with one mind sends no later segment (k-voicebusy-1, k-cutwork-1, oneMind %s)", async (oneMind) => {
  // Purpose: a cut event is told and never told again (section 2a, "Results"); with two minds the cut ends only the segment it falls on.
  const spoken: string[] = [];
  const s = await setup({ oneMind, ports: { device: { send: async (text) => { spoken.push(text); return { ok: true, cut: true }; } } } });
  await s.journal.add({ kind: "agent_said", conv: "device", payload: { reply_to: 0, full: "The agent spoke here", heard: "The agent spoke here", interrupted: false } }); // Speech inside the window keeps the owner at the board (k-present-1).
  const row = await s.row("cut", { conv: "device" });
  s.reply("First segment.| Second segment.");
  await s.delivery.take();
  expect(s.inputs.map((input) => input.conv)).toEqual(["device"]);
  expect(spoken).toEqual(oneMind === undefined ? ["First segment.", "Second segment."] : ["First segment."]);
  expect(s.sent).toEqual([]);
  expect((await s.notifier.get(row.id))!.status).toBe("acknowledged");
  expect((await s.deliveries()).map((event) => [event.conv, JSON.parse(event.payload)])).toEqual([["device", { row: row.id, outcome: "cut", wake: s.inputs[0]!.seq, spoke: s.inputs[0]!.seq, spoke_at: DAY }]]);
  await s.delivery.take();
  expect(s.inputs).toHaveLength(1);
});

test("a completed task's wake names the files its result names, with their sizes", async () => {
  const s = await setup();
  const root = mkdtempSync(join(tmpdir(), "named-"));
  cleanups.push(async () => { rmSync(root, { recursive: true, force: true }); });
  writeFileSync(join(root, "out.txt"), "the output");
  await s.db.database.run(
    `INSERT INTO ha_tasks (id, project, request_key, objective, title, constraints, acceptance, state, created_at, conv, started_via, worktree_path)
     VALUES ('named', 'fixture', 'named', 'fixture work', 'Report', '[]', '[]', 'completed', ?, 'telegram', 'telegram', ?)`,
    DAY, root,
  );
  await s.db.database.run(
    "INSERT INTO ha_task_events (task, seq, kind, payload, created_at) VALUES ('named', 2, 'result', ?, ?)",
    JSON.stringify({ type: "result", ok: true, text: "Done.\nFILE: out.txt" }), DAY,
  );
  await s.notifier.enqueue({ id: "n-named", taskId: "named", revision: 0, kind: "completed", text: "executor:named", priority: 2 });
  await s.delivery.take();
  expect(s.inputs).toHaveLength(1);
  expect(s.inputs[0]!.text).toContain("Files the executor named in task named's directory, none sent to the owner yet: out.txt (10 B).");
});

const devicePort = (spoken: string[] = []): DeliveryPort => ({
  send: async (text) => { spoken.push(text); return { ok: true }; },
});

test("standby idle moves a sent device wake to telegram with its standby line, and a second idle moves nothing (k-noanswer-1)", async () => {
  // Purpose: prove idle standby moves an unanswered sent wake to telegram once using spoke_at, and repeats are no-ops.
  const spoken: string[] = [];
  const s = await setup({
    ports: {
      device: {
        send: async (text) => {
          spoken.push(text);
          // Advance clock after send began so spoke_at stays distinct from the later delivery timestamp.
          s.clock(DAY + 60_000);
          return { ok: true };
        },
      },
    },
  });
  await s.journal.add({ kind: "agent_said", conv: "device", payload: { reply_to: 0, full: "The agent spoke here", heard: "The agent spoke here", interrupted: false } }); // Speech inside the window keeps the owner at the board (k-present-1).
  const row = await s.row("idle-row", { conv: "device" });
  await s.delivery.take();
  expect(s.inputs.map((turn) => turn.conv)).toEqual(["device"]);
  expect(spoken).toEqual(["The work is ready."]);

  await s.delivery.standby("device", "idle");
  expect(s.inputs.map((turn) => turn.conv)).toEqual(["device", "telegram"]);
  expect(s.inputs[1]!.text).toContain("[event] This was spoken on device at Friday 2026-11-13 14:05; the owner said nothing there before it went to standby.");
  expect((await s.notifier.get(row.id))!.status).toBe("acknowledged");
  const standbys = await s.db.database.all<{ conv: string; payload: string }>("SELECT conv, payload FROM ha_events WHERE kind = 'standby' ORDER BY seq");
  expect(standbys.map((e) => [e.conv, JSON.parse(e.payload)])).toEqual([["device", { cause: "idle" }]]);
  expect((await s.deliveries()).map((e) => [e.conv, JSON.parse(e.payload)])).toEqual([
    ["device", { row: row.id, outcome: "sent", wake: s.inputs[0]!.seq, spoke: 3, spoke_at: DAY }],
    ["device", { row: row.id, outcome: "no_answer", spoken_at: DAY, cause: "idle" }],
    ["telegram", { row: row.id, outcome: "sent", wake: s.inputs[1]!.seq, spoke: 8, spoke_at: DAY + 60_000 }],
  ]);

  await s.delivery.standby("device", "idle");
  expect(s.inputs).toHaveLength(2);
  expect(await s.deliveries()).toHaveLength(3);
});

test("owner words between a wake row and its first spoken segment are not an answer", async () => {
  // Purpose (k-mind-1 item 8): a brain turn starts before its speech and the owner's words then went to
  // the mouth, so only owner words after the first spoken segment keep standby from moving the row.
  const before = await setup({ ports: { device: devicePort() } });
  const thinking = gate();
  before.wakeGate(thinking.opened);
  await before.journal.add({ kind: "agent_said", conv: "device", payload: { reply_to: 0, full: "The agent spoke here", heard: "The agent spoke here", interrupted: false } }); // Speech inside the window keeps the owner at the board (k-present-1).
  const early = await before.row("early", { conv: "device" });
  const taking = before.delivery.take();
  await until(() => before.inputs.length === 1);
  await before.journal.add({ kind: "owner_said", conv: "device", payload: { text: "to the mouth" } });
  thinking.open();
  await taking;
  await before.delivery.standby("device", "idle");
  await before.settle();
  expect(before.inputs.map((input) => input.conv)).toEqual(["device", "telegram"]);
  expect((await before.deliveries()).map((e) => JSON.parse(e.payload).outcome)).toEqual(["sent", "no_answer", "sent"]);
  expect((await before.notifier.get(early.id))!.conv).toBe("telegram");

  // Words after the first segment was spoken are an answer, as before.
  let answer: Promise<number> | undefined;
  const after = await setup({ ports: { device: { send: async () => { answer = after.journal.add({ kind: "owner_said", conv: "device", payload: { text: "got it" } }); await answer; return { ok: true }; } } } });
  await after.journal.add({ kind: "agent_said", conv: "device", payload: { reply_to: 0, full: "The agent spoke here", heard: "The agent spoke here", interrupted: false } }); // Speech inside the window keeps the owner at the board (k-present-1).
  const late = await after.row("late", { conv: "device" });
  await after.delivery.take();
  await after.delivery.standby("device", "idle");
  expect(after.inputs).toHaveLength(1);
  expect((await after.notifier.get(late.id))!.status).toBe("acknowledged");
  expect((await after.deliveries()).map((e) => JSON.parse(e.payload).outcome)).toEqual(["sent"]);
});

test("button standby moves nothing and keeps earlier rows unmoved when idle follows (k-noanswer-1)", async () => {
  // Purpose: prove button standby acts as an answer and advances the previous standby watermark.
  const s = await setup({ ports: { device: devicePort() } });
  await s.journal.add({ kind: "agent_said", conv: "device", payload: { reply_to: 0, full: "The agent spoke here", heard: "The agent spoke here", interrupted: false } }); // Speech inside the window keeps the owner at the board (k-present-1).
  await s.row("before-btn", { conv: "device" });
  await s.delivery.take();
  await s.delivery.standby("device", "button");
  expect(s.inputs).toHaveLength(1);
  expect((await s.deliveries()).map((e) => JSON.parse(e.payload).outcome)).toEqual(["sent"]);

  await s.delivery.standby("device", "idle");
  expect(s.inputs).toHaveLength(1);
  expect((await s.deliveries()).map((e) => JSON.parse(e.payload).outcome)).toEqual(["sent"]);

  await s.row("after-btn", { conv: "device" });
  await s.delivery.take();
  await s.delivery.standby("device", "idle");
  expect(s.inputs.map((turn) => turn.conv)).toEqual(["device", "device", "telegram"]);
  expect(s.inputs[2]!.text).toContain("Task after-btn");
  expect(s.inputs[2]!.text).not.toContain("Task before-btn");
});

test("standby left moves a sent wake to telegram with the left-the-room line (k-noanswer-1)", async () => {
  // Purpose: prove client disconnect moves unanswered spoken events with cause left.
  const s = await setup({ ports: { device: devicePort() } });
  await s.journal.add({ kind: "agent_said", conv: "device", payload: { reply_to: 0, full: "The agent spoke here", heard: "The agent spoke here", interrupted: false } }); // Speech inside the window keeps the owner at the board (k-present-1).
  await s.row("left-row", { conv: "device" });
  await s.delivery.take();
  await s.delivery.standby("device", "left");
  expect(s.inputs.map((turn) => turn.conv)).toEqual(["device", "telegram"]);
  expect(s.inputs[1]!.text).toContain("[event] This was spoken on device at Friday 2026-11-13 14:05; its client left the room before the owner said anything there.");
});

test("cut, silent, and legacy deliveries without spoke are never moved by standby (k-noanswer-1)", async () => {
  // Purpose: prove only sent deliveries carrying a spoke seq qualify for standby movement.
  const cutPort: DeliveryPort = { send: async () => ({ ok: true, cut: true }) };
  const sCut = await setup({ ports: { device: cutPort } });
  await sCut.journal.add({ kind: "agent_said", conv: "device", payload: { reply_to: 0, full: "The agent spoke here", heard: "The agent spoke here", interrupted: false } }); // Speech inside the window keeps the owner at the board (k-present-1).
  await sCut.row("cut-row", { conv: "device" });
  await sCut.delivery.take();
  await sCut.delivery.standby("device", "idle");
  expect(sCut.inputs).toHaveLength(1);

  const sSilent = await setup({ ports: { device: devicePort() } });
  sSilent.reply("[SILENT]");
  await sSilent.journal.add({ kind: "agent_said", conv: "device", payload: { reply_to: 0, full: "The agent spoke here", heard: "The agent spoke here", interrupted: false } }); // Speech inside the window keeps the owner at the board (k-present-1).
  await sSilent.row("silent-row", { conv: "device" });
  await sSilent.delivery.take();
  await sSilent.delivery.standby("device", "idle");
  expect(sSilent.inputs).toHaveLength(1);

  const legacy = await sSilent.row("legacy-row", { conv: "device" });
  await sSilent.db.database.run("UPDATE ha_notifications SET status = 'acknowledged' WHERE id = ?", legacy.id);
  await sSilent.journal.add({ kind: "delivery", conv: "device", payload: { row: legacy.id, outcome: "sent", wake: 1 } });
  await sSilent.delivery.standby("device", "idle");
  expect(sSilent.inputs).toHaveLength(1);
});

test("start() moves sent rows newer than the last standby for both device and page with cause restart and writes no standby row (k-noanswer-1, k-lkpage-1)", async () => {
  // Purpose: prove restart recheck moves unanswered candidates for both device and page after each room's last standby without writing a standby row.
  const dir = mkdtempSync(join(tmpdir(), "ha-restart-standby-"));
  cleanups.push(async () => { rmSync(dir, { recursive: true, force: true }); });
  const path = join(dir, "journal.sqlite");
  const first = await setup({ path, ports: { device: devicePort(), page: devicePort() } });
  await first.journal.add({ kind: "agent_said", conv: "device", payload: { reply_to: 0, full: "The agent spoke here", heard: "The agent spoke here", interrupted: false } }); // Speech inside the window keeps the owner at the board (k-present-1).
  await first.journal.add({ kind: "agent_said", conv: "page", payload: { reply_to: 0, full: "The agent spoke here", heard: "The agent spoke here", interrupted: false } }); // Speech inside the window keeps the owner at the page (k-present-1).
  await first.row("older", { conv: "device" });
  await first.delivery.take();
  await first.delivery.standby("device", "button");
  await first.row("newer", { conv: "device" });
  await first.row("page-row", { conv: "page" });
  await first.delivery.take();
  await cleanups.pop()!();

  const restarted = await setup({ path });
  await until(() => restarted.inputs.length === 1);
  expect(restarted.inputs[0]!.conv).toBe("telegram");
  expect(restarted.inputs[0]!.text).toContain("Task newer");
  expect(restarted.inputs[0]!.text).toContain("[event] This was spoken on device at Friday 2026-11-13 14:05; the host restarted before the owner said anything there.");
  expect(restarted.inputs[0]!.text).not.toContain("Task older");
  expect(restarted.inputs[0]!.text).toContain("Task page-row");
  expect(restarted.inputs[0]!.text).toContain("[event] This was spoken on page at Friday 2026-11-13 14:05; the host restarted before the owner said anything there.");
  const standbys = await restarted.db.database.all<{ payload: string }>("SELECT payload FROM ha_events WHERE kind = 'standby' ORDER BY seq");
  expect(standbys.map((e) => JSON.parse(e.payload))).toEqual([{ cause: "button" }]);
});

test("a completed row moved at standby inside quiet hours is held until quiet ends (k-noanswer-1)", async () => {
  // Purpose: prove moved rows obey quiet-hour holding for their notification kind.
  const s = await setup({ ports: { device: devicePort() } });
  await s.journal.add({ kind: "agent_said", conv: "device", payload: { reply_to: 0, full: "The agent spoke here", heard: "The agent spoke here", interrupted: false } }); // Speech inside the window keeps the owner at the board (k-present-1).
  const row = await s.row("night-move", { conv: "device", startedVia: "routine" });
  await s.delivery.take();
  s.clock(Date.parse("2026-11-13T23:10:00Z"));
  await s.delivery.standby("device", "idle");
  expect(s.inputs).toHaveLength(1);
  expect((await s.notifier.get(row.id))!.status).toBe("pending");
  expect(s.timers.size).toBe(1);
  const [id, timer] = [...s.timers][0]!;
  s.clock(timer.due);
  s.timers.delete(id);
  timer.callback();
  await until(() => s.inputs.length === 2);
  expect(s.inputs[1]!.conv).toBe("telegram");
  expect(s.inputs[1]!.text).toContain("before it went to standby.");
});

test("standby failure emits standby_failed and never throws to caller (k-noanswer-1)", async () => {
  // Purpose: prove standby catches database errors into one standby_failed stage line.
  const s = await setup({ ports: { device: devicePort() } });
  await s.db.database.run("CREATE TRIGGER reject_standby BEFORE INSERT ON ha_events WHEN NEW.kind = 'standby' BEGIN SELECT RAISE(ABORT, 'fixture standby failure'); END");
  await s.delivery.standby("device", "idle");
  expect(s.stages).toEqual(["standby_failed"]);
});

test("button standby pressed while the device port send is pending stops a following idle from moving the row (k-noanswer-1)", async () => {
  // Purpose: prove a button press written before the delivery row still counts as an answer from the wake seq.
  let sending = false;
  const portHold = gate();
  const s = await setup({
    ports: {
      device: {
        send: async () => {
          sending = true;
          await portHold.opened;
          return { ok: true };
        },
      },
    },
  });
  await s.journal.add({ kind: "agent_said", conv: "device", payload: { reply_to: 0, full: "The agent spoke here", heard: "The agent spoke here", interrupted: false } }); // Speech inside the window keeps the owner at the board (k-present-1).
  const row = await s.row("during-press", { conv: "device" });
  const taking = s.delivery.take();
  await until(() => sending);

  await s.delivery.standby("device", "button");
  portHold.open();
  await taking;

  const standbyRow = await s.db.database.get<{ seq: number }>("SELECT seq FROM ha_events WHERE kind = 'standby' AND conv = 'device'");
  const deliveryRow = await s.db.database.get<{ seq: number; payload: string }>("SELECT seq, payload FROM ha_events WHERE kind = 'delivery' AND conv = 'device'");
  expect(standbyRow!.seq).toBeLessThan(deliveryRow!.seq);
  expect(JSON.parse(deliveryRow!.payload)).toMatchObject({ row: row.id, outcome: "sent" });

  await s.delivery.standby("device", "idle");
  expect(s.inputs).toHaveLength(1);
  expect((await s.notifier.get(row.id))!.status).toBe("acknowledged");
  expect((await s.deliveries()).map((e) => JSON.parse(e.payload).outcome)).toEqual(["sent"]);
});

test("an owner message on telegram between device speech and idle does not stop standby from moving the row (k-noanswer-1)", async () => {
  // Purpose: prove owner messages in other conversations never answer a device wake.
  const s = await setup({ ports: { device: devicePort() } });
  await s.journal.add({ kind: "agent_said", conv: "device", payload: { reply_to: 0, full: "The agent spoke here", heard: "The agent spoke here", interrupted: false } }); // Speech inside the window keeps the owner at the board (k-present-1).
  const row = await s.row("other-conv", { conv: "device" });
  await s.delivery.take();
  await s.journal.add({ kind: "owner_said", conv: "telegram", payload: { text: "something on telegram" } });
  await s.delivery.standby("device", "idle");
  expect(s.inputs.map((turn) => turn.conv)).toEqual(["device", "telegram"]);
  expect(s.inputs[1]!.text).toContain("Task other-conv");
  expect((await s.deliveries()).some((e) => e.conv === "device" && JSON.parse(e.payload).outcome === "no_answer" && JSON.parse(e.payload).row === row.id)).toBe(true);
});

test("a button standby between the wake row and the first port send does not stop idle from moving the row (k-noanswer-1)", async () => {
  // Purpose: prove a button press before speech begins is below spoke so later idle moves the event.
  const s = await setup({ ports: { device: devicePort() } });
  const hold = gate();
  s.wakeGate(hold.opened);
  await s.journal.add({ kind: "agent_said", conv: "device", payload: { reply_to: 0, full: "The agent spoke here", heard: "The agent spoke here", interrupted: false } }); // Speech inside the window keeps the owner at the board (k-present-1).
  const row = await s.row("pre-press", { conv: "device" });
  const taking = s.delivery.take();
  await until(() => s.inputs.length === 1);

  // wakeGate pauses fake talk before its first segment yield, so no port send has started yet.
  await s.delivery.standby("device", "button");
  hold.open();
  await taking;

  const deliveryRow = await s.db.database.get<{ payload: string }>("SELECT payload FROM ha_events WHERE kind = 'delivery' AND conv = 'device'");
  const parsed = JSON.parse(deliveryRow!.payload) as { wake: number; spoke: number };
  expect(parsed.spoke).toBeGreaterThan(parsed.wake);

  await s.delivery.standby("device", "idle");
  expect(s.inputs.map((turn) => turn.conv)).toEqual(["device", "telegram"]);
  expect(s.inputs[1]!.text).toContain("Task pre-press");
  const movedRow = (await s.deliveries()).find((e) => e.conv === "device" && JSON.parse(e.payload).outcome === "no_answer");
  expect(JSON.parse(movedRow!.payload)).toMatchObject({ row: row.id, outcome: "no_answer", cause: "idle" });
});

test("standby left while the device port send is pending moves the row when runWake returns and later idle does nothing (k-noanswer-1)", async () => {
  // Purpose: prove a board disconnect during speech moves the row inside runWake's delivery transaction once and later idle is a no-op.
  let sending = false;
  const portHold = gate();
  const s = await setup({
    ports: {
      device: {
        send: async () => {
          sending = true;
          await portHold.opened;
          return { ok: true };
        },
      },
    },
  });
  await s.journal.add({ kind: "agent_said", conv: "device", payload: { reply_to: 0, full: "The agent spoke here", heard: "The agent spoke here", interrupted: false } }); // Speech inside the window keeps the owner at the board (k-present-1).
  const row = await s.row("leave-during-send", { conv: "device" });
  const taking = s.delivery.take();
  await until(() => sending);

  await s.delivery.standby("device", "left");
  portHold.open();
  await taking;

  await until(async () => (await s.deliveries()).length === 3);
  expect(s.inputs.map((turn) => turn.conv)).toEqual(["device", "telegram"]);
  expect(s.inputs[1]!.text).toContain("[event] This was spoken on device at Friday 2026-11-13 14:05; its client left the room before the owner said anything there.");
  expect((await s.notifier.get(row.id))!.status).toBe("acknowledged");
  expect((await s.deliveries()).map((e) => [e.conv, JSON.parse(e.payload)])).toEqual([
    ["device", { row: row.id, outcome: "sent", wake: s.inputs[0]!.seq, spoke: 3, spoke_at: DAY }],
    ["device", { row: row.id, outcome: "no_answer", spoken_at: DAY, cause: "left" }],
    ["telegram", { row: row.id, outcome: "sent", wake: s.inputs[1]!.seq, spoke: expect.any(Number), spoke_at: DAY }],
  ]);

  await s.delivery.standby("device", "idle");
  expect(s.inputs).toHaveLength(2);
  expect(await s.deliveries()).toHaveLength(3);
});

test("button standby pressed during the first of two spoken segments stops idle from moving the row (k-noanswer-1)", async () => {
  // Purpose: prove spoke is recorded once before the first send so a button press during segment one still answers the whole wake.
  let callCount = 0;
  let firstSending = false;
  const firstHold = gate();
  const s = await setup({
    ports: {
      device: {
        send: async () => {
          callCount += 1;
          if (callCount === 1) {
            firstSending = true;
            await firstHold.opened;
          }
          return { ok: true };
        },
      },
    },
  });
  s.reply("First segment.|Second segment.");
  await s.journal.add({ kind: "agent_said", conv: "device", payload: { reply_to: 0, full: "The agent spoke here", heard: "The agent spoke here", interrupted: false } }); // Speech inside the window keeps the owner at the board (k-present-1).
  const row = await s.row("two-seg-btn", { conv: "device" });
  const taking = s.delivery.take();
  await until(() => firstSending);

  await s.delivery.standby("device", "button");
  firstHold.open();
  await taking;

  await s.delivery.standby("device", "idle");
  expect(s.inputs.map((turn) => turn.conv)).toEqual(["device"]);
  expect((await s.notifier.get(row.id))!.status).toBe("acknowledged");
  expect((await s.deliveries()).map((e) => JSON.parse(e.payload).outcome)).toEqual(["sent"]);
});

test("idle standby while the second of two spoken segments is pending waits until a later idle (k-noanswer-1)", async () => {
  // Purpose: prove idle is judged from ended after the last ok send, so an earlier idle during segment two moves nothing until a post-speech idle.
  let callCount = 0;
  let secondSending = false;
  const secondHold = gate();
  const s = await setup({
    ports: {
      device: {
        send: async () => {
          callCount += 1;
          if (callCount === 2) {
            secondSending = true;
            await secondHold.opened;
          }
          return { ok: true };
        },
      },
    },
  });
  s.reply("First segment.|Second segment.");
  await s.journal.add({ kind: "agent_said", conv: "device", payload: { reply_to: 0, full: "The agent spoke here", heard: "The agent spoke here", interrupted: false } }); // Speech inside the window keeps the owner at the board (k-present-1).
  const row = await s.row("between-idle", { conv: "device" });
  const taking = s.delivery.take();
  await until(() => secondSending);

  await s.delivery.standby("device", "idle");
  secondHold.open();
  await taking;

  expect(s.inputs).toHaveLength(1);
  expect((await s.notifier.get(row.id))!.status).toBe("acknowledged");
  expect((await s.deliveries()).map((e) => JSON.parse(e.payload).outcome)).toEqual(["sent"]);

  await s.delivery.standby("device", "idle");
  expect(s.inputs.map((turn) => turn.conv)).toEqual(["device", "telegram"]);
  expect(s.inputs[1]!.text).toContain("Task between-idle");
  expect((await s.deliveries()).map((e) => JSON.parse(e.payload).outcome)).toEqual(["sent", "no_answer", "sent"]);
});

test("idle standby after the last send and before the wake turn ends moves the row and starts telegram by itself (k-noanswer-1)", async () => {
  // Purpose: prove an idle report written after ended and before delivery commits moves the row at commit and starts telegram without take() or another standby().
  let spokenCount = 0;
  const tailHold = gate();
  const s = await setup({
    ports: {
      device: {
        send: async () => {
          spokenCount += 1;
          return { ok: true };
        },
      },
    },
  });
  s.wakeTailGate(tailHold.opened);
  s.reply("Only segment.|");
  await s.journal.add({ kind: "agent_said", conv: "device", payload: { reply_to: 0, full: "The agent spoke here", heard: "The agent spoke here", interrupted: false } }); // Speech inside the window keeps the owner at the board (k-present-1).
  const row = await s.row("tail-idle", { conv: "device" });
  const taking = s.delivery.take();
  await until(() => spokenCount === 1);

  await s.delivery.standby("device", "idle");
  tailHold.open();
  await taking;

  await until(async () => (await s.deliveries()).length === 3);
  expect(s.inputs.map((turn) => turn.conv)).toEqual(["device", "telegram"]);
  expect(s.inputs[1]!.text).toContain("Task tail-idle");
  expect(s.inputs[1]!.text).toContain("before it went to standby.");
  expect((await s.notifier.get(row.id))!.status).toBe("acknowledged");
  expect((await s.deliveries()).map((e) => [e.conv, JSON.parse(e.payload).outcome, JSON.parse(e.payload).cause])).toEqual([
    ["device", "sent", undefined],
    ["device", "no_answer", "idle"],
    ["telegram", "sent", undefined],
  ]);
});

test("inside quiet hours a reminder row that names device starts a device wake with its port, and a telegram wake without one (k-reminderto-1)", async () => {
  // Purpose: prove a reminder the agent kept for a conversation is taken by the coordinator even at night, to the conversation it named or its fallback, never held and never on the old contact path.
  const s = await setup({ ports: { device: devicePort() } });
  await s.notifier.enqueue({
    id: "n-rem-dev", taskId: "reminder:rem-dev", revision: 0, kind: "reminder",
    text: "Reminder: wake up", priority: 2, conv: "device",
  });
  s.clock(Date.parse("2026-11-13T23:10:00Z"));
  await s.delivery.take();
  expect(s.inputs.map((turn) => turn.conv)).toEqual(["device"]);
  expect(s.inputs[0]!.text).toContain("Reminder: wake up");
  // A reminder passes quiet hours: no release timer, and the row is told.
  expect(s.timers.size).toBe(0);
  expect((await s.notifier.get("n-rem-dev"))!.status).toBe("acknowledged");

  // With no device port the same row goes to the target rule's fallback: Telegram.
  const away = await setup();
  await away.notifier.enqueue({
    id: "n-rem-tel", taskId: "reminder:rem-tel", revision: 0, kind: "reminder",
    text: "Reminder: wake up", priority: 2, conv: "device",
  });
  away.clock(Date.parse("2026-11-13T23:10:00Z"));
  await away.delivery.take();
  expect(away.inputs.map((turn) => turn.conv)).toEqual(["telegram"]);
  expect(away.timers.size).toBe(0);
  expect((await away.notifier.get("n-rem-tel"))!.status).toBe("acknowledged");
});

test("runWake passes wake seq to DeliveryPort and Telegram port records wake message ids without a task (k-tgreplyto-1)", async () => {
  // Purpose: verify runWake passes the wake row seq to the port, telegramDeliveryPort records sent ids on ok sends, and failed sends leave ha_tg_sent empty.
  let port: DeliveryPort | undefined;
  let nextId = 80;
  let sendOk = true;
  const telegram = {
    send: async () => sendOk
      ? { ok: true as const, messageIds: [++nextId] }
      : { ok: false as const, reason: "502 Bad Gateway" },
    sendFile: async () => ({ ok: true as const, messageIds: [] }),
  };
  const s = await setup({
    ports: {
      telegram: { send: (text, meta) => port!.send(text, meta) },
    },
  });
  const sentLog = createSentLog(s.db.database);
  port = telegramDeliveryPort(() => telegram, sentLog);

  await s.row("wake-ok", { title: "Build Check" });
  await s.delivery.take();
  const wakeSeq = s.inputs[0]!.seq;
  const recorded = await sentLog.find(81);
  expect(recorded).toEqual({ seq: wakeSeq });
  expect(await sentTasks(s.db.database, recorded!)).toEqual([{ id: "wake-ok", title: "Build Check" }]);

  sendOk = false;
  await s.row("wake-fail", { title: "Later Check" });
  await s.delivery.take();
  const rows = await s.db.database.all<{ message_id: number }>("SELECT message_id FROM ha_tg_sent");
  expect(rows).toEqual([{ message_id: 81 }]);
});

test("a think row starts one wake turn on its conversation with the event body and passes quiet hours", async () => {
  // Purpose (k-mind-1 item 5): the owner's words on voice reach one brain turn of that conversation at night too, with what the mouth said of them.
  const s = await setup({ ports: { device: devicePort() } });
  s.clock(Date.parse("2026-11-13T23:10:00Z"));
  const owner = await s.journal.add({ kind: "owner_said", conv: "device", payload: { text: "明天几点下雨？" } });
  await s.journal.add({ kind: "agent_said", conv: "device", payload: { reply_to: owner, full: "我想想啊。", heard: "我想想啊。", interrupted: false, mind: "mouth" } });
  await s.notifier.enqueue({ id: `think-${owner}`, taskId: `think:${owner}`, revision: 0, kind: "think", priority: 2, conv: "device", text: "明天几点下雨？" });
  await s.delivery.take();
  expect(s.inputs.map((turn) => [turn.conv, turn.mouth])).toEqual([["device", undefined]]);
  expect(s.inputs[0]!.text).toBe([
    "[event] Speech-to-text heard this at 23:10:",
    "明天几点下雨？",
    "Your mouth answered at once, before your brain thought, in these words:",
    "我想想啊。",
    "This turn was started by the host because of the events above, not by the owner. Your reply is spoken aloud to the owner on device. A reply that is empty or starts with [SILENT] sends nothing.",
    "[mind] You are answering as your brain: with your tools, after thinking. While you think, your mouth answers the owner at once; your reply is told when this conversation is next quiet, after anything said meanwhile.",
  ].join("\n"));
  expect(s.timers.size).toBe(0);
  expect((await s.notifier.get(`think-${owner}`))!.status).toBe("acknowledged");
});

test("a think row enqueued with a tone carries toneLine right after heard words through SQLite to the brain wake turn, and omits it when absent (k-geminidecision-1)", async () => {
  // Purpose: prove Notification.tone survives real notifier persistence into delivery's think event and renders toneLine right after the heard words, while an untoned row emits no [tone] line.
  const tone = { label: "tired", confidence: 0.62 };
  const s = await setup({ ports: { device: devicePort() } });
  s.clock(Date.parse("2026-11-13T23:10:00Z"));
  const first = await s.journal.add({ kind: "owner_said", conv: "device", payload: { text: "帮我定个闹钟" } });
  await s.journal.add({ kind: "agent_said", conv: "device", payload: { reply_to: first, full: "好的。", heard: "好的。", interrupted: false, mind: "mouth" } });
  await s.notifier.enqueue({ id: `think-${first}`, taskId: `think:${first}`, revision: 0, kind: "think", priority: 2, conv: "device", text: "帮我定个闹钟", tone });
  await s.delivery.take();
  expect(s.inputs[0]!.text).toContain(`[event] Speech-to-text heard this at 23:10:\n帮我定个闹钟\n${toneLine(tone)}\nYour mouth answered at once`);

  const second = await s.journal.add({ kind: "owner_said", conv: "device", payload: { text: "谢谢" } });
  await s.notifier.enqueue({ id: `think-${second}`, taskId: `think:${second}`, revision: 0, kind: "think", priority: 2, conv: "device", text: "谢谢" });
  await s.delivery.take();
  expect(s.inputs[1]!.text).not.toContain("[tone]");
});

test("a think row carries the mouth's words, or that it said nothing, and no note of an old row (k-handoff-1, k-mouthroute-1)", async () => {
  for (const mouth of [{ text: "reply", interrupted: false }, { text: "", interrupted: true }, { text: "[SILENT]", interrupted: true }]) {
    const s = await setup({ ports: { device: devicePort() } });
    // A row from before the marks still holds a note.
    const note = "check the current state";
    const owner = await s.journal.add({ kind: "owner_said", conv: "device", payload: { text: "owner words" } });
    await s.journal.add({ kind: "agent_said", conv: "device", payload: {
      reply_to: owner, full: mouth.text, heard: mouth.text, interrupted: mouth.interrupted, mind: "mouth", handed: true, note,
    } });
    await s.notifier.enqueue({ id: `think-${owner}`, taskId: `think:${owner}`, revision: 0, kind: "think", priority: 2, conv: "device", text: "owner words" });
    await s.delivery.take();
    expect(s.inputs.map((turn) => [turn.conv, turn.mouth])).toEqual([["device", undefined]]);
    const body = s.inputs[0]!.text;
    expect(body).not.toContain(note);
    if (mouth.interrupted) expect(body).toContain("Your mouth said nothing.");
    else expect(body).toContain("in these words:\nreply");
    expect((await s.notifier.get(`think-${owner}`))!.status).toBe("acknowledged");
  }
});

test("oneMind device wake text omits BRAIN_LINE and the default still includes it (k-onemind-1)", async () => {
  for (const oneMind of [undefined, () => true]) {
    const s = await setup({ oneMind, ports: { device: devicePort() } });
    await s.notifier.enqueue({ id: `rem-${oneMind === undefined ? "off" : "on"}`, taskId: `reminder:rem-${oneMind === undefined ? "off" : "on"}`, revision: 0, kind: "reminder", priority: 2, conv: "device", text: "Reminder: work ended" });
    await s.delivery.take();
    expect(s.inputs).toHaveLength(1);
    expect(s.inputs[0]!.conv).toBe("device");
    expect(s.inputs[0]!.text.includes(BRAIN_LINE)).toBe(oneMind === undefined);
    expect(s.inputs[0]!.text).toContain("Reminder: work ended");
  }
});

/** A device wake of three segments whose second the owner cuts after `heard`, while the brain works on its third. */
const cutSecond = async (oneMind: (() => boolean) | undefined, heard?: string) => {
  const spoken: string[] = [];
  const s = await setup({ oneMind, ports: { device: { send: async (text) => { spoken.push(text); return spoken.length === 2 ? { ok: true, cut: true, heard } : { ok: true }; } } } });
  await s.journal.add({ kind: "agent_said", conv: "device", payload: { reply_to: 0, full: "The agent spoke here", heard: "The agent spoke here", interrupted: false } }); // Speech inside the window keeps the owner at the board (k-present-1).
  const row = await s.row("cut", { conv: "device" });
  s.reply("First. |Second. |Third.");
  const last = gate();
  s.wakeTailGate(last.opened);
  const taking = s.delivery.take();
  await until(() => spoken.length === 2);
  if (oneMind !== undefined) await until(() => s.inputs[0]!.signal.aborted);
  last.open();
  await taking;
  expect(s.inputs[0]!.signal.aborted).toBe(oneMind !== undefined);
  expect((await s.deliveries()).map((entry) => [JSON.parse(entry.payload).row, JSON.parse(entry.payload).outcome])).toEqual([[row.id, "cut"]]);
  const said = await s.db.database.all<{ payload: string }>("SELECT payload FROM ha_events WHERE kind = 'agent_said' AND conv = 'device' AND json_extract(payload, '$.reply_to') > 0");
  return { spoken, seq: s.inputs[0]!.seq, said: said.map((entry) => JSON.parse(entry.payload)) };
};

test("with one mind a cut segment aborts the brain turn, stops later rounds and records heard text with outcome cut (k-mind-1 item d)", async () => {
  // Purpose: the owner's next words may find no tail, so the cut itself stops the brain and records what was heard.
  const { spoken, seq, said } = await cutSecond(() => true);
  expect(spoken).toEqual(["First.", "Second."]);
  expect(said).toEqual([{ reply_to: seq, full: "First. Second. ", heard: "First.", interrupted: true, mind: "brain" }]);
});

test("with two minds a cut segment leaves the brain at work, its later round is spoken, and the row holds what was heard with outcome cut (k-cutwork-1)", async () => {
  // Purpose: the owner's words end the speech they fall on and not the work behind it, so no answer is lost by a cut.
  const { spoken, seq, said } = await cutSecond(undefined);
  expect(spoken).toEqual(["First.", "Second.", "Third."]);
  expect(said).toEqual([{ reply_to: seq, full: "First. Second. Third.", heard: "First. Third.", interrupted: true, mind: "brain" }]);
});

test("a cut segment's row adds the part the port reports the owner heard (d-heardpart-1)", async () => {
  // Purpose: the played seconds of a cut segment are recorded, so the brain's own row of its answer is
  // not a line nobody heard and both minds do not tell the same content again.
  expect((await cutSecond(() => true, "Second.")).said).toMatchObject([{ full: "First. Second. ", heard: "First. Second.", interrupted: true }]);
  expect((await cutSecond(undefined, "Sec")).said).toMatchObject([{ full: "First. Second. Third.", heard: "First. Sec Third.", interrupted: true }]);
});

test("a task started in a thread ends as a wake turn of that thread; with no port nothing is sent and its agent_said row is kept (k-thread-1)", async () => {
  const s = await setup();
  const row = await s.row("in-thread", { conv: "thread:法语" });
  await s.delivery.take();
  expect(s.inputs.map((turn) => turn.conv)).toEqual(["thread:法语"]);
  expect(s.sent).toEqual([]);
  expect((await s.notifier.get(row.id))!.status).toBe("acknowledged");
  expect((await s.deliveries()).map((event) => [event.conv, JSON.parse(event.payload)])).toEqual([["thread:法语", { row: row.id, outcome: "kept", wake: s.inputs[0]!.seq }]]);
  expect(await s.db.database.all("SELECT conv FROM ha_events WHERE kind = 'agent_said'")).toEqual([{ conv: "thread:法语" }]);
});

test("the owner spoke last in a thread and a device task ends with the owner away from device: the result goes to telegram (k-thread-1)", async () => {
  const spoken: string[] = [];
  const s = await setup({ ports: { device: { send: async (text) => { spoken.push(text); return { ok: true }; } } } });
  await s.journal.add({ kind: "owner_said", conv: "thread:法语", payload: { text: "in the thread" } });
  await s.row("on-device", { conv: "device" });
  await s.delivery.take();
  expect(s.inputs.map((turn) => turn.conv)).toEqual(["telegram"]);
  expect(s.sent).toEqual(["The work is ready."]);
  expect(spoken).toEqual([]);
});

test("a thread wake and a self wake that overlap leave selfVia reading the self wake's rows (k-thread-1)", async () => {
  const s = await setup();
  const hold = gate();
  s.wakeGate(hold.opened);
  await input(s, "n-routine", { via: "routine" });
  await input(s, "note-telegram-1:1", { kind: "note", conv: "thread:法语", text: "[note] review the verbs" });
  const taking = s.delivery.take();
  await until(() => s.inputs.length === 2);
  expect(s.inputs.map((turn) => turn.conv).sort()).toEqual(["self", "thread:法语"]);
  expect(s.delivery.selfVia()).toBe("routine");
  hold.open();
  await taking;
  expect(s.delivery.selfVia()).toBe("wake");
  expect(s.sent).toEqual([]);
});

test("a note from self to telegram is sent as written with no model turn, and telegram's history holds it as the agent's line (d-notesay-1)", async () => {
  // Purpose: the words the agent wrote reach the owner unchanged; no second turn can drop them with [SILENT].
  const s = await setup();
  const words = "早，Roy。滑铁卢今天有小雪，最高约 3 度。";
  const row = await note(s, "note-self-a", "self", "telegram", words);
  await s.delivery.take();
  expect(s.inputs).toEqual([]);
  expect(s.sent).toEqual([words]);
  const events = await s.db.database.all<{ seq: number; kind: string; payload: string }>("SELECT seq, kind, payload FROM ha_events WHERE conv = 'telegram' ORDER BY seq");
  expect(events.map((event) => event.kind)).toEqual(["wake", "agent_said", "delivery"]);
  const wake = events[0]!.seq;
  expect(JSON.parse(events[1]!.payload)).toEqual({ reply_to: wake, full: words, heard: words, interrupted: false, mind: "brain" });
  expect(JSON.parse(events[2]!.payload)).toMatchObject({ row: row.id, outcome: "sent", wake });
  expect((await s.notifier.get(row.id))!.status).toBe("acknowledged");
  expect(s.stages).toContain("note_said");
});

test("a note and a completed task in one telegram batch: the note is sent as written first, then one turn sees only the task (d-notesay-1)", async () => {
  // Purpose: the batch's other rows still get the model's turn, and that turn is not given the note to re-decide.
  const s = await setup();
  const words = "今天我打算梳理板子误唤醒的诊断方案。";
  await note(s, "note-self-b", "self", "telegram", words);
  await s.row("task-b");
  await s.delivery.take();
  expect(s.sent).toEqual([words, "The work is ready."]);
  expect(s.inputs).toHaveLength(1);
  expect(s.inputs[0]!.conv).toBe("telegram");
  expect(s.inputs[0]!.text).toContain("executor:task-b");
  expect(s.inputs[0]!.text).not.toContain(words);
  expect(s.inputs[0]!.text).not.toContain("[note]");
  expect((await s.deliveries()).map((event) => JSON.parse(event.payload).outcome)).toEqual(["sent", "sent"]);
});

test("a note spoken on device and cut by the owner records what was heard and the outcome cut (d-notesay-1)", async () => {
  // Purpose: a note goes through the same cut handling as a brain segment, so its row says what the owner heard.
  const spoken: string[] = [];
  const s = await setup({ ports: { device: { send: async (text) => { spoken.push(text); return { ok: true, cut: true, heard: "早，" }; } } } });
  const words = "早，Roy。今天有小雪。";
  const row = await note(s, "note-self-c", "self", "device", words);
  await s.delivery.take();
  expect(s.inputs).toEqual([]);
  expect(spoken).toEqual([words]);
  const said = await s.db.database.all<{ payload: string }>("SELECT payload FROM ha_events WHERE kind = 'agent_said' AND conv = 'device'");
  expect(said.map((entry) => JSON.parse(entry.payload))).toEqual([{ reply_to: expect.any(Number), full: words, heard: "早，", interrupted: true, mind: "brain" }]);
  expect((await s.deliveries()).map((event) => [JSON.parse(event.payload).row, JSON.parse(event.payload).outcome])).toEqual([[row.id, "cut"]]);
});

test.each([undefined, () => true])("a cut note on device ends the wake: the task in its batch stays pending and the next take tells it (d-notesay-1, oneMind %s)", async (oneMind) => {
  // Purpose: the owner spoke over the wake, so it ends there: a second pass would mark as told a row the owner never heard.
  const spoken: string[] = [];
  const s = await setup({ oneMind, ports: { device: { send: async (text) => { spoken.push(text); return spoken.length === 1 ? { ok: true, cut: true } : { ok: true }; } } } });
  await s.journal.add({ kind: "agent_said", conv: "device", payload: { reply_to: 0, full: "The agent spoke here", heard: "The agent spoke here", interrupted: false } }); // Speech inside the window keeps the owner at the board (k-present-1).
  const words = "早，Roy。今天有小雪。";
  const noted = await note(s, "note-self-e", "self", "device", words);
  const task = await s.row("task-e", { conv: "device" });
  await s.delivery.take();
  expect(spoken).toEqual([words]);
  expect(s.inputs).toEqual([]);
  expect((await s.notifier.get(noted.id))!.status).toBe("acknowledged");
  expect((await s.notifier.get(task.id))!.status).toBe("pending");
  expect((await s.deliveries()).map((event) => [JSON.parse(event.payload).row, JSON.parse(event.payload).outcome])).toEqual([[noted.id, "cut"]]);
  await s.delivery.take();
  expect(s.inputs.map((turn) => turn.conv)).toEqual(["device"]);
  expect(s.inputs[0]!.text).toContain("executor:task-e");
  expect((await s.notifier.get(task.id))!.status).toBe("acknowledged");
  expect((await s.deliveries()).map((event) => [JSON.parse(event.payload).row, JSON.parse(event.payload).outcome])).toEqual([[noted.id, "cut"], [task.id, "sent"]]);
});

test("a note to self still starts a turn in self with the note as its event (d-notesay-1)", async () => {
  // Purpose: only a note to an owner conversation skips the turn; self keeps its own turn on the note.
  const s = await setup();
  const row = await note(s, "note-telegram-d", "telegram", "self", "Check the board's logs tonight.");
  await s.delivery.take();
  expect(s.inputs.map((turn) => turn.conv)).toEqual(["self"]);
  expect(s.inputs[0]!.text).toContain("[note] You wrote this in your conversation telegram, at 14:05:\nCheck the board's logs tonight.");
  expect(s.sent).toEqual([]);
  expect((await s.deliveries()).map((event) => [event.conv, JSON.parse(event.payload)])).toEqual([["self", { row: row.id, outcome: "kept", wake: s.inputs[0]!.seq }]]);
});

test("a result told on telegram while the board becomes present is not told on the board too (d-tellonce-1, #55)", async () => {
  // Purpose: a row a pass is telling is skipped by every other pass, so the board's new presence cannot start a second telling.
  const spoken: string[] = [];
  const s = await setup({ ports: { device: devicePort(spoken) } });
  const hold = gate();
  s.wakeGate(hold.opened);
  const row = await s.row("race", { conv: "device" });
  // Nobody spoke on the board inside the window, so the result goes to Telegram, whose turn holds.
  const first = s.delivery.take();
  await until(() => s.inputs.length === 1);
  expect(s.inputs[0]!.conv).toBe("telegram");
  await s.journal.add({ kind: "owner_said", conv: "device", payload: { text: "back at the board" } });
  const again = s.delivery.take();
  // The device side's own turn from that owner_said ends while the Telegram turn still holds.
  // The device wake ends without a turn while the Telegram turn still holds.
  await until(() => s.wakesDone() === 1);
  const deviceWakes = await s.db.database.all<{ payload: string }>("SELECT payload FROM ha_events WHERE kind = 'wake' AND conv = 'device'");
  expect(deviceWakes.filter((wake) => (JSON.parse(wake.payload) as { rows: string[] }).rows.includes(row.id))).toEqual([]);
  expect(spoken).toEqual([]);
  hold.open();
  await Promise.all([first, again]);
  expect(spoken).toEqual([]);
  expect(s.inputs.map((turn) => turn.conv)).toEqual(["telegram"]);
  expect((await s.notifier.get(row.id))!.status).toBe("acknowledged");
  expect((await s.deliveries()).map((event) => [event.conv, JSON.parse(event.payload)])).toEqual([
    ["telegram", { row: row.id, outcome: "sent", wake: s.inputs[0]!.seq, spoke: expect.any(Number), spoke_at: DAY }],
  ]);
});

test("a row moved to telegram and handed to the device wake is told once on telegram (d-tellonce-1, think-4682)", async () => {
  // Purpose: a pass leaves a row its rule names elsewhere pending and calls take, so the row's own conversation tells it.
  const spoken: string[] = [];
  const s = await setup({ ports: { device: devicePort(spoken) } });
  await s.journal.add({ kind: "owner_said", conv: "device", payload: { text: "talked on the board" } });
  const row = await s.row("moved", { conv: "device" });
  // As `moveIfMissed` leaves a row after no answer on the board.
  await s.db.database.run("UPDATE ha_notifications SET conv = 'telegram', status = 'pending' WHERE id = ?", row.id);
  await s.intake.wake("device", [row.id]);
  await until(async () => (await s.notifier.get(row.id))!.status === "acknowledged");
  await s.settle();
  const deviceWakes = await s.db.database.all<{ payload: string }>("SELECT payload FROM ha_events WHERE kind = 'wake' AND conv = 'device'");
  expect(deviceWakes).toEqual([]);
  expect(spoken).toEqual([]);
  expect(s.inputs.map((turn) => turn.conv)).toEqual(["telegram"]);
  expect(s.sent).toEqual(["The work is ready."]);
  expect((await s.deliveries()).map((event) => [event.conv, JSON.parse(event.payload).outcome])).toEqual([["telegram", "sent"]]);
});

test("a telegram turn that throws releases its claim: the row stays pending and the next take tells it (d-tellonce-1)", async () => {
  // Purpose: the claim ends with the pass that failed, so a failed telling never blocks the row's next telling.
  const s = await setup();
  const row = await s.row("thrown");
  s.fail(true);
  await s.delivery.take();
  expect((await s.notifier.get(row.id))!.status).toBe("pending");
  expect(await s.deliveries()).toEqual([]);
  s.fail(false);
  await s.delivery.take();
  expect(s.inputs.map((turn) => turn.conv)).toEqual(["telegram", "telegram"]);
  expect((await s.notifier.get(row.id))!.status).toBe("acknowledged");
  expect((await s.deliveries()).map((event) => [event.conv, JSON.parse(event.payload).outcome])).toEqual([["telegram", "sent"]]);
});

/** The host's line under a stale note's event (d-notestale-1), as the item states it. */
const STALE_LINE = "[event] This note was not sent: the owner wrote here after you wrote it.";
/** The wake turns of a run: each holds the closing line, which an owner's words never carry. */
const wakeInputs = (s: Awaited<ReturnType<typeof setup>>) => s.inputs.filter((input) => input.text.includes("This turn was started by the host"));

test("a note to telegram the owner wrote after is not sent as written: one turn gets its text and the host line, and no note_said (d-notestale-1)", async () => {
  // Purpose: words written before the owner's newer message reach the agent to re-decide, never the owner verbatim.
  const s = await setup();
  const words = "今晚的午夜助眠曲没播放。";
  const row = await note(s, "note-self-s1", "self", "telegram", words);
  await s.journal.add({ kind: "owner_said", conv: "telegram", payload: { text: "为什么今天没有睡眠音乐了" } });
  await s.delivery.take();
  expect(s.sent).toEqual(["The work is ready."]);
  expect(s.inputs.map((turn) => turn.conv)).toEqual(["telegram"]);
  expect(s.inputs[0]!.text).toContain(`[note] You wrote this in your conversation self, at 14:05:\n${words}\n${STALE_LINE}\n`);
  expect(s.stages).not.toContain("note_said");
  expect((await s.deliveries()).map((event) => [JSON.parse(event.payload).row, JSON.parse(event.payload).outcome])).toEqual([[row.id, "sent"]]);
});

test("a note whose newest owner line there is older than the note is sent as written with no turn (d-notestale-1)", async () => {
  // Purpose: only an owner line after the note makes it stale; d-notesay-1's path is unchanged otherwise.
  const s = await setup();
  await s.journal.add({ kind: "owner_said", conv: "telegram", payload: { text: "earlier words" } });
  const words = "早，Roy。今天有小雪。";
  await note(s, "note-self-s2", "self", "telegram", words);
  await s.delivery.take();
  expect(s.inputs).toEqual([]);
  expect(s.sent).toEqual([words]);
  expect(s.stages).toContain("note_said");
});

test("a fresh and a stale note in one batch: the fresh one is sent as written first, the turn holds only the stale one (d-notestale-1)", async () => {
  // Purpose: staleness is decided per note, so a fresh note keeps its verbatim path beside a stale one.
  const s = await setup();
  const old = "今晚的助眠曲没播起来。";
  const fresh = "音乐已经在播了。";
  await note(s, "note-self-s3a", "self", "telegram", old);
  await s.journal.add({ kind: "owner_said", conv: "telegram", payload: { text: "睡眠音乐放一下" } });
  await note(s, "note-self-s3b", "self", "telegram", fresh);
  await s.delivery.take();
  expect(s.sent).toEqual([fresh, "The work is ready."]);
  expect(s.inputs).toHaveLength(1);
  expect(s.inputs[0]!.text).toContain(`${old}\n${STALE_LINE}`);
  expect(s.inputs[0]!.text).not.toContain(fresh);
  expect((await s.deliveries()).map((event) => [JSON.parse(event.payload).row, JSON.parse(event.payload).outcome])).toEqual([["note-self-s3b", "sent"], ["note-self-s3a", "sent"]]);
});

test("a note held by quiet hours and released by the owner's newer line starts a turn and sends nothing as written (d-notestale-1)", async () => {
  // Purpose: the night rule's release after the owner writes is exactly the stale case seen at 01:09 and 01:02.
  let lastOwner: number | undefined;
  const s = await setup({ at: Date.parse("2026-11-13T23:10:00Z"), lastOwnerInputAt: () => lastOwner });
  const words = "今晚的午夜助眠曲没播放。";
  const row = await note(s, "note-self-s4", "self", "telegram", words);
  await s.delivery.take();
  expect(s.inputs).toEqual([]);
  expect(s.sent).toEqual([]);
  expect((await s.notifier.get(row.id))!.status).toBe("queued_quiet");
  s.clock(Date.parse("2026-11-14T00:09:00Z"));
  lastOwner = Date.parse("2026-11-14T00:09:00Z");
  await drain(s.intake.owner("telegram", "为什么今天没有睡眠音乐了"));
  await until(() => wakeInputs(s).length === 1);
  await s.settle();
  expect(wakeInputs(s)[0]!.conv).toBe("telegram");
  expect(wakeInputs(s)[0]!.text).toContain(`${words}\n${STALE_LINE}`);
  expect(s.sent).not.toContain(words);
  expect(s.stages).not.toContain("note_said");
  expect((await s.notifier.get(row.id))!.status).toBe("acknowledged");
});

test("a stale note's turn that answers [SILENT] sends nothing and its row ends silent (d-notestale-1)", async () => {
  // Purpose: the agent may decide its earlier words need no message; the row is told with the outcome silent.
  const s = await setup();
  const row = await note(s, "note-self-s5", "self", "telegram", "今晚的助眠曲没播起来。");
  await s.journal.add({ kind: "owner_said", conv: "telegram", payload: { text: "我都能听到音乐了" } });
  s.reply("[SILENT]");
  await s.delivery.take();
  expect(s.sent).toEqual([]);
  expect(s.inputs).toHaveLength(1);
  expect(s.stages).not.toContain("note_said");
  expect((await s.notifier.get(row.id))!.status).toBe("acknowledged");
  expect((await s.deliveries()).map((event) => [JSON.parse(event.payload).row, JSON.parse(event.payload).outcome])).toEqual([[row.id, "silent"]]);
});

test("a think row moved to telegram still resolves the originating mouth reply and owner_said timestamp, ignoring interfering brain rows and unverified sources (A2)", async () => {
  // Purpose: prove readThinkFacts resolves the newest originating mouth row and owner_said timestamp across normal, multi-mouth, cut, silent, missing mouth, orphan/null-conv owner, and non-decimal taskId cases, and stays identical before/after a real left move.
  const s = await setup({ ports: { device: devicePort() } });

  // 1. Two mouth rows + interfering brain row across a minute boundary: newest mouth wins, brain ignored.
  s.clock(Date.parse("2026-11-13T14:05:50Z"));
  const ownerNormal = await s.journal.add({ kind: "owner_said", conv: "device", payload: { text: "去掉吧。" } });
  await s.journal.add({ kind: "agent_said", conv: "device", payload: { reply_to: ownerNormal, full: "旧的嘴巴回复", heard: "旧的嘴巴回复", interrupted: false, mind: "mouth" } });
  await s.journal.add({ kind: "agent_said", conv: "device", payload: { reply_to: ownerNormal, full: "我现在无法操作墨水屏", heard: "我现在无法操作墨水屏", interrupted: false, mind: "mouth", route: "brain" } });
  await s.journal.add({ kind: "agent_said", conv: "device", payload: { reply_to: ownerNormal, full: "interfering brain row", heard: "interfering brain row", interrupted: false, mind: "brain" } });
  s.clock(Date.parse("2026-11-13T14:06:05Z"));
  await s.notifier.enqueue({ id: `think-${ownerNormal}`, taskId: `think:${ownerNormal}`, revision: 0, kind: "think", priority: 2, conv: "device", text: "去掉吧。" });
  await s.delivery.take();
  await s.delivery.standby("device", "left");
  expect(s.inputs.map((t) => t.conv)).toEqual(["device", "telegram"]);
  const expectedBlock = [
    "[event] Speech-to-text heard this at 14:05:",
    "去掉吧。",
    "Your mouth answered at once, before your brain thought, in these words:",
    "我现在无法操作墨水屏",
  ].join("\n");
  expect(s.inputs[0]!.text).toContain(expectedBlock);
  expect(s.inputs[1]!.text).toContain(expectedBlock);
  expect(s.inputs[1]!.text).not.toContain("After these words were recorded");
  expect(s.inputs[1]!.text).not.toContain("旧的嘴巴回复");
  expect(s.inputs[1]!.text).not.toContain("interfering brain row");

  // 2. Cut mouth reply uses `heard` only.
  const ownerCut = await s.journal.add({ kind: "owner_said", conv: "device", payload: { text: "切掉的" } });
  await s.journal.add({ kind: "agent_said", conv: "device", payload: { reply_to: ownerCut, full: "全部内容", heard: "听到的部分", interrupted: true, mind: "mouth" } });
  await s.notifier.enqueue({ id: `think-${ownerCut}`, taskId: `think:${ownerCut}`, revision: 0, kind: "think", priority: 2, conv: "telegram", text: "切掉的" });
  await s.delivery.take();
  expect(s.inputs[2]!.text).toContain("Your mouth's answer was cut by the owner after these words:\n听到的部分");
  expect(s.inputs[2]!.text).not.toContain("全部内容");

  // 3. A silent mouth said nothing, also when moved to telegram.
  const ownerSilent = await s.journal.add({ kind: "owner_said", conv: "device", payload: { text: "没说话的" } });
  await s.journal.add({ kind: "agent_said", conv: "device", payload: { reply_to: ownerSilent, full: "[SILENT]", heard: "[SILENT]", interrupted: false, mind: "mouth", route: "silent" } });
  await s.notifier.enqueue({ id: `think-${ownerSilent}`, taskId: `think:${ownerSilent}`, revision: 0, kind: "think", priority: 2, conv: "telegram", text: "没说话的" });
  await s.delivery.take();
  expect(s.inputs[3]!.text).toContain("Your mouth said nothing.");

  // 4. Missing mouth never falls back to a brain row.
  const ownerNoMouth = await s.journal.add({ kind: "owner_said", conv: "device", payload: { text: "无嘴巴" } });
  await s.journal.add({ kind: "agent_said", conv: "device", payload: { reply_to: ownerNoMouth, full: "brain only", heard: "brain only", interrupted: false, mind: "brain" } });
  await s.notifier.enqueue({ id: `think-${ownerNoMouth}`, taskId: `think:${ownerNoMouth}`, revision: 0, kind: "think", priority: 2, conv: "telegram", text: "无嘴巴" });
  await s.delivery.take();
  expect(s.inputs[4]!.text).toContain("Your mouth said nothing.");
  expect(s.inputs[4]!.text).not.toContain("brain only");

  // 5. Missing owner_said, null-conv owner_said, and non-decimal taskId never pull orphan mouth rows.
  await s.journal.add({ kind: "agent_said", conv: "telegram", payload: { reply_to: 999999, full: "orphan mouth", heard: "orphan mouth", interrupted: false, mind: "mouth" } });
  s.clock(Date.parse("2026-11-13T14:09:00Z"));
  await s.notifier.enqueue({ id: "think-999999", taskId: "think:999999", revision: 0, kind: "think", priority: 2, conv: "telegram", text: "孤立通知" });
  await s.delivery.take();
  expect(s.inputs[5]!.text).toContain("[event] Speech-to-text heard this at 14:09:\n孤立通知\nYour mouth said nothing.");
  expect(s.inputs[5]!.text).not.toContain("orphan mouth");

  await s.db.database.run("INSERT INTO ha_events (at, kind, conv, payload) VALUES (?, 'owner_said', NULL, ?)", Date.parse("2026-11-13T14:01:00Z"), JSON.stringify({ text: "null conv" }));
  const nullRow = await s.db.database.get<{ seq: number }>("SELECT MAX(seq) AS seq FROM ha_events");
  await s.notifier.enqueue({ id: `think-${nullRow!.seq}`, taskId: `think:${nullRow!.seq}`, revision: 0, kind: "think", priority: 2, conv: "device", text: "null conv" });
  await s.delivery.take();
  expect(s.inputs[6]!.text).toContain("[event] Speech-to-text heard this at 14:09:\nnull conv\nYour mouth said nothing.");

  await s.notifier.enqueue({ id: "think-hex", taskId: `think:0x${ownerNormal.toString(16)}`, revision: 0, kind: "think", priority: 2, conv: "device", text: "十六进制" });
  await s.delivery.take();
  expect(s.inputs[7]!.text).toContain("[event] Speech-to-text heard this at 14:09:\n十六进制\nYour mouth said nothing.");
});

test("standby idle skips think rows on device and page while moving mixed non-think rows and preserving left, restart watermark, button, and owner answer rules (A1)", async () => {
  // Purpose: prove think+idle never moves on device/page, mixed batches move only non-think rows, left/restart preserve moves and watermarks across real DB reopen, and owner/button after spoke still count as answers.
  for (const voiceConv of ["device", "page"] as const) {
    const s = await setup({ ports: { [voiceConv]: devicePort() } });
    const owner = await s.journal.add({ kind: "owner_said", conv: voiceConv, payload: { text: "帮我关第三条" } });
    await s.journal.add({ kind: "agent_said", conv: voiceConv, payload: { reply_to: owner, full: "好，我来处理。", heard: "好，我来处理。", interrupted: false, mind: "mouth" } });
    await s.notifier.enqueue({ id: `think-${owner}`, taskId: `think:${owner}`, revision: 0, kind: "think", priority: 2, conv: voiceConv, text: "帮我关第三条" });
    await s.delivery.take();
    expect(s.inputs.map((t) => t.conv)).toEqual([voiceConv]);

    await s.delivery.standby(voiceConv, "idle");
    await s.delivery.standby(voiceConv, "idle");
    expect(s.inputs.map((t) => t.conv)).toEqual([voiceConv]);
    expect((await s.notifier.get(`think-${owner}`))?.conv).toBe(voiceConv);
    expect((await s.notifier.get(`think-${owner}`))?.status).toBe("acknowledged");
    expect((await s.deliveries()).map((e) => JSON.parse(e.payload).outcome)).toEqual(["sent"]);
  }

  // Mixed batch (think + completed): idle moves only completed to telegram once; think stays acknowledged on device.
  const mixed = await setup({ ports: { device: devicePort() } });
  const ownerM = await mixed.journal.add({ kind: "owner_said", conv: "device", payload: { text: "顺便看一下" } });
  await mixed.notifier.enqueue({ id: `think-${ownerM}`, taskId: `think:${ownerM}`, revision: 0, kind: "think", priority: 2, conv: "device", text: "顺便看一下" });
  const doneRow = await mixed.row("mixed-completed", { conv: "device" });
  await mixed.delivery.take();
  await mixed.delivery.standby("device", "idle");
  expect(mixed.inputs.map((t) => t.conv)).toEqual(["device", "telegram"]);
  expect(mixed.inputs[1]!.text).toContain("mixed-completed");
  expect(mixed.inputs[1]!.text).not.toContain("顺便看一下");
  expect((await mixed.notifier.get(`think-${ownerM}`))?.conv).toBe("device");
  expect((await mixed.notifier.get(doneRow.id))?.conv).toBe("telegram");
  expect((await mixed.deliveries()).filter((e) => JSON.parse(e.payload).outcome === "no_answer").map((e) => JSON.parse(e.payload).row)).toEqual([doneRow.id]);

  // Owner words and button after spoke prevent a left move on think; owner words before spoke do not.
  for (const answerKind of ["owner_after", "button_after", "owner_before"] as const) {
    const s = await setup({ ports: { device: devicePort() } });
    const thinking = gate();
    if (answerKind === "owner_before") s.wakeGate(thinking.opened);
    const owner = await s.journal.add({ kind: "owner_said", conv: "device", payload: { text: `案-${answerKind}` } });
    await s.notifier.enqueue({ id: `think-${owner}`, taskId: `think:${owner}`, revision: 0, kind: "think", priority: 2, conv: "device", text: `案-${answerKind}` });
    const taking = s.delivery.take();
    if (answerKind === "owner_before") {
      await until(() => s.inputs.length === 1);
      await s.journal.add({ kind: "owner_said", conv: "device", payload: { text: "发声前插话" } });
      thinking.open();
    }
    await taking;
    if (answerKind === "owner_after") await s.journal.add({ kind: "owner_said", conv: "device", payload: { text: "听见了" } });
    if (answerKind === "button_after") await s.delivery.standby("device", "button");
    await s.delivery.standby("device", "left");
    if (answerKind === "owner_before") {
      expect(s.inputs.map((t) => t.conv)).toEqual(["device", "telegram"]);
    } else {
      expect(s.inputs.map((t) => t.conv)).toEqual(["device"]);
    }
  }

  // Real DB reopen restart watermarks:
  // (a) sent -> idle -> restart stays on device (idle advanced standby watermark).
  const dirA = mkdtempSync(join(tmpdir(), "homeagent-think-restart-a-"));
  cleanups.push(async () => { rmSync(dirA, { recursive: true, force: true }); });
  const pathA = join(dirA, "state.sqlite");
  const firstA = await setup({ path: pathA, ports: { device: devicePort() } });
  const ownerA = await firstA.journal.add({ kind: "owner_said", conv: "device", payload: { text: "重启留原地" } });
  await firstA.notifier.enqueue({ id: `think-${ownerA}`, taskId: `think:${ownerA}`, revision: 0, kind: "think", priority: 2, conv: "device", text: "重启留原地" });
  await firstA.delivery.take();
  await firstA.delivery.standby("device", "idle");
  await cleanups.pop()!();

  const reopenedA = await setup({ path: pathA, ports: { device: devicePort() } });
  await reopenedA.settle();
  expect(reopenedA.inputs).toEqual([]);
  expect((await reopenedA.notifier.get(`think-${ownerA}`))?.conv).toBe("device");

  // (b) idle -> sent committed -> restart moves think to telegram with source mouth reply.
  const dirB = mkdtempSync(join(tmpdir(), "homeagent-think-restart-b-"));
  cleanups.push(async () => { rmSync(dirB, { recursive: true, force: true }); });
  const pathB = join(dirB, "state.sqlite");
  const firstB = await setup({ path: pathB, ports: { device: devicePort() } });
  await firstB.delivery.standby("device", "idle");
  const ownerB = await firstB.journal.add({ kind: "owner_said", conv: "device", payload: { text: "重启补投" } });
  await firstB.journal.add({ kind: "agent_said", conv: "device", payload: { reply_to: ownerB, full: "马上查。", heard: "马上查。", interrupted: false, mind: "mouth" } });
  await firstB.notifier.enqueue({ id: `think-${ownerB}`, taskId: `think:${ownerB}`, revision: 0, kind: "think", priority: 2, conv: "device", text: "重启补投" });
  await firstB.delivery.take();
  await cleanups.pop()!();

  const reopenedB = await setup({ path: pathB, ports: { device: devicePort() } });
  await until(() => reopenedB.inputs.length === 1);
  await reopenedB.settle();
  expect(reopenedB.inputs.map((t) => t.conv)).toEqual(["telegram"]);
  expect(reopenedB.inputs[0]!.text).toContain("马上查。");
  expect(reopenedB.inputs[0]!.text).toContain("the host restarted before the owner said anything there");
});

test("moveIfMissed preserves an in-send left for think even when idle arrives after ended and before commit, while idle-only moves only non-think rows (A1)", async () => {
  // Purpose: control exact ordering `spoke < left <= ended < idle < delivery(sent)` via wakeTailGate so removing think's left-only missed query makes this test fail immediately.
  // Case 1: think + completed mixed batch with post-ended idle only -> completed moves by idle, think stays on device.
  {
    let sendCount = 0;
    const tailHold = gate();
    const s = await setup({
      ports: {
        device: {
          send: async () => {
            sendCount += 1;
            return { ok: true };
          },
        },
      },
    });
    s.wakeTailGate(tailHold.opened);
    s.reply("Only segment.|");
    const owner = await s.journal.add({ kind: "owner_said", conv: "device", payload: { text: "尾段纯空闲" } });
    await s.notifier.enqueue({ id: `think-${owner}`, taskId: `think:${owner}`, revision: 0, kind: "think", priority: 2, conv: "device", text: "尾段纯空闲" });
    const doneRow = await s.row("tail-completed", { conv: "device" });
    const taking = s.delivery.take();
    await until(() => sendCount === 1);
    // Flush microtasks so `delivery.ts` finishes sampling `ended = MAX(seq)` before we record `idle`.
    await s.db.database.get("SELECT 1");
    await s.delivery.standby("device", "idle");
    tailHold.open();
    await taking;
    await until(() => s.inputs.length === 2);
    await s.settle();

    expect(s.inputs.map((t) => t.conv)).toEqual(["device", "telegram"]);
    expect(s.inputs[1]!.text).toContain("tail-completed");
    expect(s.inputs[1]!.text).not.toContain("尾段纯空闲");
    expect((await s.notifier.get(`think-${owner}`))?.conv).toBe("device");
    expect((await s.notifier.get(`think-${owner}`))?.status).toBe("acknowledged");
    expect((await s.notifier.get(doneRow.id))?.conv).toBe("telegram");
    const noAnswers = (await s.deliveries()).filter((e) => JSON.parse(e.payload).outcome === "no_answer").map((e) => JSON.parse(e.payload));
    expect(noAnswers).toEqual([{ row: doneRow.id, outcome: "no_answer", spoken_at: DAY, cause: "idle" }]);
  }

  // Case 2: `spoke < left <= ended < idle < delivery(sent)` on think -> left wins, idle does not mask it.
  {
    let sendDone = false;
    const tailHold = gate();
    const s = await setup({
      ports: {
        device: {
          send: async () => {
            await s.delivery.standby("device", "left");
            sendDone = true;
            return { ok: true };
          },
        },
      },
    });
    s.wakeTailGate(tailHold.opened);
    s.reply("Only segment.|");
    const owner = await s.journal.add({ kind: "owner_said", conv: "device", payload: { text: "发送中离房后空闲" } });
    await s.notifier.enqueue({ id: `think-${owner}`, taskId: `think:${owner}`, revision: 0, kind: "think", priority: 2, conv: "device", text: "发送中离房后空闲" });
    const taking = s.delivery.take();
    await until(() => sendDone);
    // Ensure `ended` was sampled after `left` before logging `idle` (`left.seq <= ended < idle.seq`).
    await s.db.database.get("SELECT 1");
    await s.delivery.standby("device", "idle");
    tailHold.open();
    await taking;
    await until(() => s.inputs.length === 2);
    await s.settle();

    expect(s.inputs.map((t) => t.conv)).toEqual(["device", "telegram"]);
    expect((await s.notifier.get(`think-${owner}`))?.conv).toBe("telegram");
    expect((await s.notifier.get(`think-${owner}`))?.status).toBe("acknowledged");
    const standbys = await s.db.database.all<{ seq: number; payload: string }>("SELECT seq, payload FROM ha_events WHERE kind = 'standby' ORDER BY seq");
    const leftSeq = standbys.find((r) => JSON.parse(r.payload).cause === "left")!.seq;
    const idleSeq = standbys.find((r) => JSON.parse(r.payload).cause === "idle")!.seq;
    expect(leftSeq).toBeLessThan(idleSeq);
    const noAnswers = (await s.deliveries()).filter((e) => JSON.parse(e.payload).outcome === "no_answer").map((e) => JSON.parse(e.payload));
    expect(noAnswers).toEqual([{ row: `think-${owner}`, outcome: "no_answer", spoken_at: DAY, cause: "left" }]);
  }
});

test("B2 excludes verbatim fresh notes via real runWake, still accepts stale-note model wakes, and filters post-W invalid wakes including >5 empty/conflicting wakes and #7435 timing", async () => {
  // Purpose: prove Blocking #1 (fresh note never becomes laterWake; stale note model wake does), #2 (no LIMIT 5 drop; conflicting brain rows skipped), and #4 (interfering wakes placed AFTER the valid wake and #7435 placed between wake launch and brain reply).
  // 1. Fresh note alone via real runWake -> wake records literal: true and produces no laterWake on subsequent think.
  {
    const s = await setup({ ports: { device: devicePort() } });
    const owner = await s.journal.add({ kind: "owner_said", conv: "device", payload: { text: "等会儿说" } });
    await note(s, "note-fresh-1", "self", "device", "这是一条直接播报的便签。");
    await s.delivery.take();
    expect(s.inputs).toEqual([]);
    const noteWake = await s.db.database.get<{ payload: string }>("SELECT payload FROM ha_events WHERE kind = 'wake' AND conv = 'device' ORDER BY seq DESC LIMIT 1");
    expect(JSON.parse(noteWake!.payload).literal).toBe(true);
    await s.notifier.enqueue({ id: `think-${owner}`, taskId: `think:${owner}`, revision: 0, kind: "think", priority: 2, conv: "device", text: "等会儿说" });
    await s.delivery.take();
    expect(s.inputs).toHaveLength(1);
    expect(s.inputs[0]!.text).not.toContain("After these words were recorded");
  }

  // 2. Older real model brain wake followed by a newer fresh note -> think cites the older real wake, not the fresh note; stale note model wake DOES qualify.
  {
    const s = await setup({ ports: { device: devicePort() } });
    s.clock(Date.parse("2026-11-13T14:05:00Z"));
    const owner = await s.journal.add({ kind: "owner_said", conv: "device", payload: { text: "先记着" } });
    s.clock(Date.parse("2026-11-13T14:06:00Z"));
    const earlierOwner = await s.journal.add({ kind: "owner_said", conv: "device", payload: { text: "顺手查天气" } });
    await s.notifier.enqueue({ id: `think-${earlierOwner}`, taskId: `think:${earlierOwner}`, revision: 0, kind: "think", priority: 2, conv: "device", text: "顺手查天气" });
    await s.delivery.take();
    const realWakeSeq = s.inputs[0]!.seq;

    // Now deliver a fresh note after the real wake; it must not preempt realWakeSeq.
    s.clock(Date.parse("2026-11-13T14:07:00Z"));
    await note(s, "note-fresh-2", "self", "device", "新便签直送。");
    await s.delivery.take();

    await s.notifier.enqueue({ id: `think-${owner}`, taskId: `think:${owner}`, revision: 0, kind: "think", priority: 2, conv: "device", text: "先记着" });
    await s.delivery.take();
    expect(s.inputs[1]!.text).toContain(`[event] After these words were recorded, wake #${realWakeSeq} started on device at 14:06 and its reply was delivered.`);

    // Now create a long stale note (>2000 chars so WAKE_TEXT_CUT clips the STALE_NOTE trailer) so runWake runs the model -> this wake MUST still qualify (N1).
    s.clock(Date.parse("2026-11-13T14:08:00Z"));
    const staleOwner = await s.journal.add({ kind: "owner_said", conv: "device", payload: { text: "旧便签前的问话" } });
    await note(s, "note-stale-1", "self", "device", `长摘要：${"内容".repeat(1100)}`);
    await s.journal.add({ kind: "owner_said", conv: "device", payload: { text: "我刚又问了一句" } });
    await s.delivery.take();
    const staleWakeSeq = s.inputs[2]!.seq;
    const staleWakeRow = await s.db.database.get<{ payload: string }>("SELECT payload FROM ha_events WHERE seq = ?", staleWakeSeq);
    expect(JSON.parse(staleWakeRow!.payload).literal).toBeUndefined();
    expect(JSON.parse(staleWakeRow!.payload).text).not.toContain("This note was not sent:");

    await s.notifier.enqueue({ id: `think-${staleOwner}`, taskId: `think:${staleOwner}`, revision: 0, kind: "think", priority: 2, conv: "device", text: "旧便签前的问话" });
    await s.delivery.take();
    expect(s.inputs[3]!.text).toContain(`[event] After these words were recorded, wake #${staleWakeSeq} started on device at 14:08 and its reply was delivered.`);
  }

  // 3. Valid wake followed by ALL negative/conflicting wakes (>5 invalid sent wakes, cut with non-empty heard, another voice conv, legacy literal note without `literal` flag, conflicting brain replies) + exact #7435 interleaving (`ownerBefore < sentWake < ownerDuring < brainReply`) + independent #5567 wake.
  {
    const s = await setup({ ports: { device: devicePort() } });
    s.clock(Date.parse("2026-11-13T14:05:10Z"));
    const ownerBefore = await s.journal.add({ kind: "owner_said", conv: "device", payload: { text: "可以明天传" } });

    // Valid wake starts at `sentWake` (#7434), then `ownerDuring` (#7435) arrives BEFORE `sentWake`'s brain reply (#7437).
    s.clock(Date.parse("2026-11-13T14:06:00Z"));
    const sentWake = await s.journal.add({ kind: "wake", conv: "device", payload: { rows: ["think-a", "think-b"], text: "sent wake" } });
    s.clock(Date.parse("2026-11-13T14:06:05Z"));
    const ownerDuring = await s.journal.add({ kind: "owner_said", conv: "device", payload: { text: "自己安排" } });
    await s.journal.add({ kind: "agent_said", conv: "device", payload: { reply_to: sentWake, full: "行，明天传给我。", heard: "行，明天传给我。", interrupted: false, mind: "brain" } });
    await s.journal.add({ kind: "delivery", conv: "device", payload: { row: "think-a", outcome: "sent", wake: sentWake, spoke: sentWake, spoke_at: Date.parse("2026-11-13T14:06:08Z") } });
    await s.journal.add({ kind: "delivery", conv: "device", payload: { row: "think-b", outcome: "sent", wake: sentWake, spoke: sentWake, spoke_at: Date.parse("2026-11-13T14:06:08Z") } });

    // Newer interfering wakes placed AFTER sentWake (must all be skipped so sentWake still wins):
    // (a) Cut wake with non-empty heard.
    const cutWake = await s.journal.add({ kind: "wake", conv: "device", payload: { rows: ["think-cut"], text: "cut wake" } });
    await s.journal.add({ kind: "agent_said", conv: "device", payload: { reply_to: cutWake, full: "完整说明", heard: "听了一半", interrupted: true, mind: "brain" } });
    await s.journal.add({ kind: "delivery", conv: "device", payload: { row: "think-cut", outcome: "cut", wake: cutWake, spoke: cutWake, spoke_at: Date.parse("2026-11-13T14:06:15Z") } });

    // (b) Sent wake on another voice conv (`page`).
    const pageWake = await s.journal.add({ kind: "wake", conv: "page", payload: { rows: ["think-page"], text: "page wake" } });
    await s.journal.add({ kind: "agent_said", conv: "page", payload: { reply_to: pageWake, full: "page reply", heard: "page reply", interrupted: false, mind: "brain" } });
    await s.journal.add({ kind: "delivery", conv: "page", payload: { row: "think-page", outcome: "sent", wake: pageWake, spoke: pageWake, spoke_at: Date.parse("2026-11-13T14:06:16Z") } });

    // (c) Wake with conflicting brain reply rows (non-empty + [SILENT]) and multiple sent deliveries.
    const conflictWake = await s.journal.add({ kind: "wake", conv: "device", payload: { rows: ["think-c1", "think-c2"], text: "conflict" } });
    await s.journal.add({ kind: "agent_said", conv: "device", payload: { reply_to: conflictWake, full: "ok", heard: "ok", interrupted: false, mind: "brain" } });
    await s.journal.add({ kind: "agent_said", conv: "device", payload: { reply_to: conflictWake, full: "[SILENT]", heard: "[SILENT]", interrupted: false, mind: "brain" } });
    await s.journal.add({ kind: "delivery", conv: "device", payload: { row: "think-c1", outcome: "sent", wake: conflictWake, spoke: conflictWake, spoke_at: Date.parse("2026-11-13T14:06:17Z") } });
    await s.journal.add({ kind: "delivery", conv: "device", payload: { row: "think-c2", outcome: "sent", wake: conflictWake, spoke: conflictWake, spoke_at: Date.parse("2026-11-13T14:06:17Z") } });

    // (c2) Wake with two distinct non-silent brain reply texts ("A" vs "B") -> skipped as ambiguous (M6).
    const diffConflictWake = await s.journal.add({ kind: "wake", conv: "device", payload: { rows: ["think-c3"], text: "diff-conflict" } });
    await s.journal.add({ kind: "agent_said", conv: "device", payload: { reply_to: diffConflictWake, full: "reply A", heard: "reply A", interrupted: false, mind: "brain" } });
    await s.journal.add({ kind: "agent_said", conv: "device", payload: { reply_to: diffConflictWake, full: "reply B", heard: "reply B", interrupted: false, mind: "brain" } });
    await s.journal.add({ kind: "delivery", conv: "device", payload: { row: "think-c3", outcome: "sent", wake: diffConflictWake, spoke: diffConflictWake, spoke_at: Date.parse("2026-11-13T14:06:17Z") } });

    // (d) Six newer sent wakes with empty/[SILENT] brain text (proves no LIMIT 5 truncation drops sentWake).
    for (let i = 0; i < 6; i += 1) {
      const badWake = await s.journal.add({ kind: "wake", conv: "device", payload: { rows: [`think-bad-${i}`], text: "bad" } });
      await s.journal.add({ kind: "agent_said", conv: "device", payload: { reply_to: badWake, full: i % 2 === 0 ? "" : "[SILENT]", heard: "", interrupted: false, mind: "brain" } });
      await s.journal.add({ kind: "delivery", conv: "device", payload: { row: `think-bad-${i}`, outcome: "sent", wake: badWake, spoke: badWake, spoke_at: Date.parse("2026-11-13T14:06:18Z") } });
    }

    s.clock(Date.parse("2026-11-13T14:06:30Z"));
    await s.notifier.enqueue({ id: `think-${ownerBefore}`, taskId: `think:${ownerBefore}`, revision: 0, kind: "think", priority: 2, conv: "device", text: "可以明天传" });
    s.clock(Date.parse("2026-11-13T14:06:31Z"));
    await s.notifier.enqueue({ id: `think-${ownerDuring}`, taskId: `think:${ownerDuring}`, revision: 0, kind: "think", priority: 2, conv: "device", text: "自己安排" });
    await s.delivery.take();

    expect(s.inputs).toHaveLength(1);
    const body = s.inputs[0]!.text;
    const expectedFact = `[event] After these words were recorded, wake #${sentWake} started on device at 14:06 and its reply was delivered.`;
    expect(body).toContain(`[event] Speech-to-text heard this at 14:05:\n可以明天传\nYour mouth said nothing.\n${expectedFact}`);
    expect(body.split(expectedFact)).toHaveLength(2);
    // `ownerDuring` was recorded after `sentWake` launched (even though before `sentWake`'s reply), so it gets no laterWake.
    expect(body).toContain("[event] Speech-to-text heard this at 14:06:\n自己安排\nYour mouth said nothing.\nThis turn was started");

    // Independent later owner request (#5567) gets its own wake with no laterWake.
    const ownerNew = await s.journal.add({ kind: "owner_said", conv: "device", payload: { text: "新建一个录音技能" } });
    await s.notifier.enqueue({ id: `think-${ownerNew}`, taskId: `think:${ownerNew}`, revision: 0, kind: "think", priority: 2, conv: "device", text: "新建一个录音技能" });
    await s.delivery.take();
    expect(s.inputs[1]!.text).toContain("新建一个录音技能");
    expect(s.inputs[1]!.text).not.toContain("After these words were recorded");
  }
});

// Purpose: a space-bound routine that fires is reckoned against its live plan before the self
// turn: the turn states the space's current (renamed) name, the reason and the scheduled time,
// and runs in a turn of its own apart from unrelated self rows (evo-c1).
test("a fresh space routine is told in its own self turn with the space's current name", async () => {
  // The label seam delivery reads (`threads.label`): the name it answers changes at the rename,
  // exactly as the real threads index moves it, while the key stays `thread:id:7`.
  let spaceName = "Kitchen";
  const s = await setup({ threads: { label: (conv) => (conv === "thread:id:7" ? `thread:${spaceName}` : conv) } });
  try {
    await s.db.database.run("INSERT INTO ha_threads (id, name, created_at) VALUES (7, 'Kitchen', 1)");
    const routinesAt = (t: number) => createRoutines({
      database: s.db.database, notifier: s.notifier, now: () => t, timeZone: "UTC", onStage: () => {},
    });
    const added = await routinesAt(DAY).add({
      title: "check", text: "check the oven", repeat: "daily", time: "14:00",
      reason: "owner asked at breakfast", conv: "thread:id:7",
    });
    expect(added.added).toBe(true);
    if (!added.added) throw new Error(added.reason);
    // An unrelated self row waits in the same batch.
    await s.notifier.enqueue({
      id: "n-wake", taskId: "self:wake", revision: 0, kind: "self_input", via: "wake",
      text: "[wake] unrelated timer input", priority: 2, conv: "self",
    });
    const { notifications } = await routinesAt(DAY + 24 * 60 * 60_000).fireDue();
    expect(notifications).toHaveLength(1);
    expect(notifications[0]!.routine).toMatchObject({ id: added.routine.id, revision: 2, sourceConv: "thread:id:7" });

    // The space is renamed after the occurrence fired; the turn states the name it has now.
    await s.db.database.run("UPDATE ha_threads SET name = 'Renamed Kitchen' WHERE id = 7");
    spaceName = "Renamed Kitchen";

    await s.delivery.take();
    const selfInputs = s.inputs.filter((input) => input.conv === "self");
    expect(selfInputs).toHaveLength(2);
    const routineTurn = selfInputs.find((input) => input.text.includes("check the oven"))!;
    expect(routineTurn.text).toContain("Space: thread:Renamed Kitchen");
    expect(routineTurn.text).toContain("Reason: owner asked at breakfast");
    expect(routineTurn.text).toContain("Due Saturday 2026-11-14 14:00");
    expect(routineTurn.text).not.toContain("unrelated timer input");
    const otherTurn = selfInputs.find((input) => input.text.includes("unrelated timer input"))!;
    expect(otherTurn.text).not.toContain("check the oven");
    expect((await s.notifier.get(notifications[0]!.id))?.status).toBe("acknowledged");
  } finally {
    s.delivery.stop();
  }
});

// Purpose: a space routine cancelled (or otherwise moved past its fired revision) between the
// fire and the delivery is stood down as superseded: no self turn carries its text (evo-c1).
test("a space routine cancelled after firing is superseded before any self turn", async () => {
  const s = await setup({ threads: { label: (conv) => conv } });
  try {
    await s.db.database.run("INSERT INTO ha_threads (id, name, created_at) VALUES (7, 'Kitchen', 1)");
    const routinesAt = (t: number) => createRoutines({
      database: s.db.database, notifier: s.notifier, now: () => t, timeZone: "UTC", onStage: () => {},
    });
    const added = await routinesAt(DAY).add({
      title: "check", text: "check the oven", repeat: "daily", time: "14:00", conv: "thread:id:7",
    });
    expect(added.added).toBe(true);
    if (!added.added) throw new Error(added.reason);
    const { notifications } = await routinesAt(DAY + 24 * 60 * 60_000).fireDue();
    expect(notifications).toHaveLength(1);
    expect(await routinesAt(DAY).cancel(added.routine.id)).toBe(true);

    await s.delivery.take();
    expect(s.inputs.filter((input) => input.conv === "self")).toHaveLength(0);
    expect((await s.notifier.get(notifications[0]!.id))?.status).toBe("acknowledged");
    expect((await s.deliveries()).map((event) => [event.conv, JSON.parse(event.payload).outcome]))
      .toEqual([["self", "superseded"]]);
  } finally {
    s.delivery.stop();
  }
});

// Purpose: a space routine renamed between the fire and the delivery (an occurrence waiting behind a running self turn, or left pending over a restart) is not superseded: one self turn carries its text, because a title is not part of the plan (evo-review-fixes).
test("a space routine renamed after firing still reaches its self turn", async () => {
  const s = await setup({ threads: { label: (conv) => conv } });
  try {
    await s.db.database.run("INSERT INTO ha_threads (id, name, created_at) VALUES (7, 'Kitchen', 1)");
    const routinesAt = (t: number) => createRoutines({
      database: s.db.database, notifier: s.notifier, now: () => t, timeZone: "UTC", onStage: () => {},
    });
    const added = await routinesAt(DAY).add({
      title: "check", text: "check the oven", repeat: "daily", time: "14:00", conv: "thread:id:7",
    });
    if (!added.added) throw new Error(added.reason);
    const { notifications } = await routinesAt(DAY + 24 * 60 * 60_000).fireDue();
    expect(notifications).toHaveLength(1);
    expect(await routinesAt(DAY).setTitle(added.routine.id, "oven check")).toMatchObject({ set: true });

    await s.delivery.take();
    const selfInputs = s.inputs.filter((input) => input.conv === "self");
    expect(selfInputs).toHaveLength(1);
    expect(selfInputs[0]!.text).toContain("check the oven");
    expect((await s.notifier.get(notifications[0]!.id))?.status).toBe("acknowledged");
  } finally {
    s.delivery.stop();
  }
});

test("segmented silent marker across deltas suppresses [SI + LENT] while sending EOF-only [SI", async () => {
  // Purpose: prove sendSegment buffers partial SILENT_MARKER prefixes across deltas without leaking [SI, while still speaking genuine short text at EOF.
  const s = await setup();
  s.reply("[SI|LENT]");
  await s.row("seg-silent");
  await s.delivery.take();
  expect(s.sent).toEqual([]);
  expect((await s.deliveries()).map((e) => JSON.parse(e.payload).outcome)).toEqual(["silent"]);

  const s2 = await setup();
  s2.reply("[SI");
  await s2.row("seg-partial-eof");
  await s2.delivery.take();
  expect(s2.sent).toEqual(["[SI"]);
  expect((await s2.deliveries()).map((e) => JSON.parse(e.payload).outcome)).toEqual(["sent"]);
});
