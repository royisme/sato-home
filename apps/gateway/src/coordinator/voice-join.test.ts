// On voice with one mind the pump joins owner words to a turn once a tool call has begun and cuts it before, writes one row per owner message as it was heard, retries for the newest message, holds the conversation until it ends (k-voicejoin-1), and passes a round's end to the current reader behind the round's text (d-voiceflush-1).
import { expect, test } from "bun:test";
import type { TurnInput } from "../controller/turn";
import { createIntake } from "./intake";
import type { JournalRow } from "./journal";

/** A gate a scripted turn waits on until the test opens it. */
const gate = () => {
  let open = () => {};
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { open, opened };
};

const aborted = (signal: AbortSignal) => new Promise<void>((resolve) => {
  if (signal.aborted) resolve();
  signal.addEventListener("abort", () => resolve(), { once: true });
});

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

/**
 * How one scripted turn runs. Each first polls `joined` as pi's loop does at its start. `quick`
 * replies at once; `hold` replies after its gate; `waitCut` writes "A" and waits for its abort; the
 * others write "A", begin a tool (`onToolBegin`) that waits for its gate or the abort, then:
 * `join` polls `joined` and writes "B:<joined words>"; `early` ends there (the k-cmd-1 end);
 * `failAtTool` throws with no poll (a failed response); `failAfterJoin` polls, then throws.
 * `failNow` throws before any text. `segment` writes "第一句。", ends the round, writes "第二句。";
 * `toolSegment` ends the round once its tool's gate opens, then writes "B".
 * `echo` yields the input text unchanged after polling `joined`.
 */
type Mode = "quick" | "hold" | "waitCut" | "join" | "early" | "failAtTool" | "failAfterJoin" | "failNow" | "segment" | "toolSegment" | "echo";

/** `createIntake` with one mind, a scripted `talk`, a fake journal that records each `add` in call order, fake timers and a wake delivery. */
const rig = (modes: Mode[], options: { oneMind?: boolean; wakeHolds?: boolean } = {}) => {
  const rows: (Omit<JournalRow, "at"> & { seq: number })[] = [];
  const inputs: TurnInput[] = [];
  const polls: [number, string[]][] = [];
  const gates = new Map<number, ReturnType<typeof gate>>();
  const at = new Map<number, ReturnType<typeof gate>>();
  const ended = new Map<number, ReturnType<typeof gate>>();
  const lazy = (map: Map<number, ReturnType<typeof gate>>, call: number) => map.get(call) ?? map.set(call, gate()).get(call)!;
  const timers = new Map<number, () => void>();
  const woke: string[][] = [];
  let toolRuns = 0;
  let active = 0;
  let overlap = false;
  let nextSeq = 0;
  const poll = async (call: number, input: TurnInput) => {
    const taken = (await input.joined?.()) ?? [];
    if (taken.length === 0) return taken;
    input.onJoin?.(taken.map((message) => message.seq));
    polls.push([call, taken.map((message) => message.text)]);
    return taken;
  };
  const intake = createIntake({
    oneMind: () => options.oneMind ?? true,
    journal: {
      add: async (row) => {
        nextSeq += 1;
        rows.push({ ...row, seq: nextSeq });
        return nextSeq;
      },
    },
    talk: async function* (input) {
      const call = inputs.push(input) - 1;
      active += 1;
      if (active > 1) overlap = true;
      try {
        if (input.text.startsWith("[wake]")) {
          yield "W";
          input.onToolBegin?.();
          lazy(at, call).open();
          if (options.wakeHolds === true) await Promise.race([lazy(gates, call).opened, aborted(input.signal)]);
          return;
        }
        const mode = modes[call] ?? "quick";
        await poll(call, input);
        if (mode === "echo") {
          yield input.text;
          return;
        }
        if (mode === "failNow") throw new Error(`scripted failure ${call}`);
        if (mode === "segment") {
          yield "第一句。";
          input.onSegmentEnd?.();
          yield "第二句。";
          return;
        }
        if (mode === "hold") await lazy(gates, call).opened;
        if (mode === "quick" || mode === "hold") {
          yield `re:${input.text}`;
          return;
        }
        yield "A";
        if (mode === "waitCut") {
          lazy(at, call).open();
          await aborted(input.signal);
          return;
        }
        input.onToolBegin?.();
        lazy(at, call).open();
        await Promise.race([lazy(gates, call).opened, aborted(input.signal)]);
        if (input.signal.aborted) return;
        toolRuns += 1;
        if (mode === "toolSegment") {
          input.onSegmentEnd?.();
          yield "B";
          return;
        }
        if (mode === "failAtTool") throw new Error(`scripted failure ${call}`);
        if (mode === "early") return;
        const taken = await poll(call, input);
        if (mode === "failAfterJoin") throw new Error(`scripted failure ${call}`);
        yield `B:${taken.map((message) => message.text).join("+")}`;
      } finally {
        active -= 1;
        lazy(ended, call).open();
      }
    },
    setTimer: (callback) => {
      const id = timers.size + 1;
      timers.set(id, callback);
      return id;
    },
    clearTimer: (handle) => void timers.delete(Number(handle)),
  });
  intake.wakeThrough({
    runWake: async (_conv, rowIds, talk, hold) => {
      woke.push(rowIds);
      const slot = (await hold())!;
      try {
        for await (const _delta of talk(100, `[wake] ${rowIds.join(",")}`, () => {})) { /* the wake's words */ }
      } finally {
        slot.release();
      }
    },
    onOwnerIdle: async () => {},
  });
  /** Reads an `owner()` stream in the background. */
  const owner = (text: string) => {
    const chunks: string[] = [];
    const done = (async () => {
      for await (const delta of intake.owner("device", text, { tag: "[device] tag" })) chunks.push(delta);
    })();
    return { chunks, done };
  };
  const seqOf = (text: string) => rows.find((row) => row.kind === "owner_said" && row.payload.text === text)!.seq;
  const said = () => rows.filter((row) => row.kind === "agent_said").map((row) => row.payload);
  return {
    intake, owner, rows, inputs, polls, woke, seqOf, said,
    release: (call: number) => lazy(gates, call).open(),
    atTool: (call: number) => lazy(at, call).opened,
    ended: (call: number) => lazy(ended, call).opened,
    fire: () => { for (const [id, callback] of [...timers]) { timers.delete(id); callback(); } },
    toolRuns: () => toolRuns,
    overlap: () => overlap,
  };
};

test("an uncut one-mind voice reply with words before [SILENT] keeps its full text as heard (d-silentheard-1)", async () => {
  const r = rig(["echo"]);
  const full = "好。[SILENT]";
  await r.owner(full).done;
  expect(r.said()).toEqual([{ reply_to: r.seqOf(full), full, heard: full, interrupted: false, mind: "brain" }]);
});

test("an uncut one-mind voice reply starting with [SILENT] records nothing as heard and preserves its full text (d-silentheard-1)", async () => {
  const r = rig(["echo"]);
  const full = "[SILENT]\n\n我在";
  await r.owner(full).done;
  expect(r.said()).toEqual([{ reply_to: r.seqOf(full), full, heard: "", interrupted: false, mind: "brain" }]);
});

test("before toolcall_start a second owner message aborts the first turn and starts a turn with the second seq", async () => {
  const r = rig(["waitCut", "quick"]);
  const one = r.owner("one");
  await r.atTool(0);
  const two = r.owner("two");
  await Promise.all([one.done, two.done]);
  expect(r.inputs[0]!.signal.aborted).toBe(true);
  expect(r.inputs[1]!.seq).toBe(r.seqOf("two"));
  expect(one.chunks).toEqual(["A"]);
  expect(two.chunks).toEqual(["re:two"]);
  expect(r.said()).toEqual([
    { reply_to: r.seqOf("one"), full: "A", heard: "A", interrupted: true, mind: "brain" },
    { reply_to: r.seqOf("two"), full: "re:two", heard: "re:two", interrupted: false, mind: "brain" },
  ]);
  expect(r.overlap()).toBe(false);
});

test("after toolcall_start a cut writes the first row at once; the next message joins the same turn, its tool runs once, and its reader gets only the text after the join", async () => {
  const r = rig(["join"]);
  const one = r.owner("one");
  await r.atTool(0);
  r.intake.cut("device");
  expect(r.said()).toEqual([{ reply_to: r.seqOf("one"), full: "A", heard: "A", interrupted: true, mind: "brain" }]);
  const two = r.owner("two");
  await tick();
  expect(r.inputs[0]!.signal.aborted).toBe(false);
  r.release(0);
  await Promise.all([one.done, two.done]);
  expect(r.toolRuns()).toBe(1);
  expect(r.inputs).toHaveLength(1);
  expect(r.polls).toEqual([[0, ["two"]]]);
  expect(one.chunks).toEqual(["A"]);
  expect(two.chunks).toEqual(["B:two"]);
  expect(r.said().at(-1)).toEqual({ reply_to: r.seqOf("two"), full: "B:two", heard: "B:two", interrupted: false, mind: "brain" });
  expect(r.said()).toHaveLength(2);
  expect(r.overlap()).toBe(false);
});

test("after toolcall_start a cut with no new words lets the turn run to its end, and no later text reaches a reader", async () => {
  const r = rig(["join"]);
  const one = r.owner("one");
  await r.atTool(0);
  r.intake.cut("device");
  await one.done;
  r.release(0);
  await r.ended(0);
  await tick();
  expect(r.inputs[0]!.signal.aborted).toBe(false);
  expect(r.toolRuns()).toBe(1);
  expect(one.chunks).toEqual(["A"]);
  expect(r.said()).toEqual([{ reply_to: r.seqOf("one"), full: "A", heard: "A", interrupted: true, mind: "brain" }]);
});

test("a k-cmd-1 end while a message waits starts its turn in the same pump, and a device wake waits until that turn ends", async () => {
  const r = rig(["early", "hold"]);
  const one = r.owner("one");
  await r.atTool(0);
  const two = r.owner("two");
  await tick();
  r.release(0);
  await r.ended(0);
  await tick();
  expect(r.inputs).toHaveLength(2);
  expect(r.inputs[1]!.seq).toBe(r.seqOf("two"));
  await r.intake.wake("device", ["r1"]);
  await tick();
  expect(r.woke).toEqual([]);
  r.release(1);
  await Promise.all([one.done, two.done]);
  await tick();
  expect(r.woke).toEqual([["r1"]]);
  expect(two.chunks).toEqual(["re:two"]);
  expect(r.said().filter((row) => row.reply_to === r.seqOf("one"))).toHaveLength(1);
  expect(r.said().filter((row) => row.reply_to === r.seqOf("two"))).toEqual([{ reply_to: r.seqOf("two"), full: "re:two", heard: "re:two", interrupted: false, mind: "brain" }]);
  expect(r.overlap()).toBe(false);
});

test("two messages during one tool are both in the next request; the older gets an empty interrupted row and the reply belongs to the newer", async () => {
  const r = rig(["join"]);
  const one = r.owner("one");
  await r.atTool(0);
  const two = r.owner("two");
  const three = r.owner("three");
  await tick();
  r.release(0);
  await Promise.all([one.done, two.done, three.done]);
  expect(r.polls).toEqual([[0, ["two", "three"]]]);
  expect(two.chunks).toEqual([]);
  expect(three.chunks).toEqual(["B:two+three"]);
  expect(r.said()).toEqual([
    { reply_to: r.seqOf("one"), full: "A", heard: "A", interrupted: true, mind: "brain" },
    { reply_to: r.seqOf("two"), full: "", heard: "", interrupted: true, mind: "brain" },
    { reply_to: r.seqOf("three"), full: "B:two+three", heard: "B:two+three", interrupted: false, mind: "brain" },
  ]);
});

test("a failure after a join is recorded for the joined message, and its retry is a turn with that message's seq, text and tag", async () => {
  const r = rig(["failAfterJoin", "quick"]);
  const one = r.owner("one");
  await r.atTool(0);
  const two = r.owner("two");
  await tick();
  r.release(0);
  await Promise.all([one.done, two.done]);
  const failed = r.rows.filter((row) => row.kind === "turn_failed").map((row) => row.payload.reply_to);
  expect(failed).toEqual([r.seqOf("two")]);
  expect([r.inputs[1]!.seq, r.inputs[1]!.text, r.inputs[1]!.tag]).toEqual([r.seqOf("two"), "two", "[device] tag"]);
  expect(r.said().filter((row) => row.reply_to === r.seqOf("one"))).toHaveLength(1);
  expect(r.said().filter((row) => row.reply_to === r.seqOf("two"))).toEqual([{ reply_to: r.seqOf("two"), full: "re:two", heard: "re:two", interrupted: false, mind: "brain" }]);
  expect(two.chunks).toEqual(["re:two"]);
  expect(r.overlap()).toBe(false);
});

test("a failure after toolcall_start with a message pending and no join retries for the pending message", async () => {
  const r = rig(["failAtTool", "quick"]);
  const one = r.owner("one");
  await r.atTool(0);
  const two = r.owner("two");
  await tick();
  r.release(0);
  await Promise.all([one.done, two.done]);
  expect(r.rows.filter((row) => row.kind === "turn_failed").map((row) => row.payload.reply_to)).toEqual([r.seqOf("one")]);
  expect(r.inputs.map((input) => input.seq)).toEqual([r.seqOf("one"), r.seqOf("two")]);
  expect(r.said()).toEqual([
    { reply_to: r.seqOf("one"), full: "A", heard: "A", interrupted: true, mind: "brain" },
    { reply_to: r.seqOf("two"), full: "re:two", heard: "re:two", interrupted: false, mind: "brain" },
  ]);
  expect(r.overlap()).toBe(false);
});

test("a second failure of the same message reaches its reader, the pump ends, and a wake then starts after the quiet tail", async () => {
  const r = rig(["failNow", "failNow"]);
  const one = r.owner("one");
  await expect(one.done).rejects.toThrow("scripted failure 1");
  expect(r.rows.filter((row) => row.kind === "turn_failed").map((row) => row.payload.reply_to)).toEqual([r.seqOf("one"), r.seqOf("one")]);
  expect(r.said()).toEqual([]);
  r.intake.report("device", "agent", false);
  await r.intake.wake("device", ["r1"]);
  expect(r.woke).toEqual([]);
  r.fire();
  await tick();
  expect(r.woke).toEqual([["r1"]]);
});

test("a reader LiveKit closes during a tool leaves the conversation replying until the pump ends, so a wake waits for it", async () => {
  const r = rig(["join"]);
  const reader = r.intake.owner("device", "one", { tag: "[device] tag" })[Symbol.asyncIterator]();
  expect(await reader.next()).toEqual({ done: false, value: "A" });
  await r.atTool(0);
  await reader.return?.(undefined);
  await r.intake.wake("device", ["r1"]);
  await tick();
  expect(r.woke).toEqual([]);
  r.release(0);
  await r.ended(0);
  await tick();
  expect(r.woke).toEqual([["r1"]]);
  expect(r.overlap()).toBe(false);
});

test("a device wake turn is still aborted by an owner message after its toolcall_start (k-turnabort-1)", async () => {
  const r = rig(["quick", "quick"], { wakeHolds: true });
  // A one-mind voice wake holds the conversation, and `wake` resolves only when its turn ends.
  const woken = r.intake.wake("device", ["r1"]);
  await r.atTool(0);
  const two = r.owner("two");
  await Promise.all([woken, two.done]);
  expect(r.inputs[0]!.text).toBe("[wake] r1");
  expect(r.inputs[0]!.signal.aborted).toBe(true);
  expect(r.inputs[1]!.seq).toBe(r.seqOf("two"));
  expect(two.chunks).toEqual(["re:two"]);
  expect(r.overlap()).toBe(false);
});

test("a round's end reaches the reader's consumer behind the round's text, before the next round's (d-voiceflush-1)", async () => {
  const r = rig(["segment"]);
  const record: string[] = [];
  const reader = r.intake.owner("device", "one", { tag: "[device] tag", onSegmentEnd: () => record.push("|") })[Symbol.asyncIterator]();
  for (;;) {
    // One macrotask before each read, so the reader's queue holds the texts and the mark together.
    await tick();
    const next = await reader.next();
    if (next.done === true) break;
    record.push(next.value);
  }
  expect(record.join("")).toBe("第一句。|第二句。");
});

test("a round's end after a cut detached the reader calls nothing (d-voiceflush-1)", async () => {
  const r = rig(["toolSegment"]);
  const record: string[] = [];
  const done = (async () => {
    for await (const delta of r.intake.owner("device", "one", { tag: "[device] tag", onSegmentEnd: () => record.push("|") })) record.push(delta);
  })();
  await r.atTool(0);
  r.intake.cut("device");
  expect(r.inputs[0]!.signal.aborted).toBe(false);
  r.release(0);
  await r.ended(0);
  await done;
  await tick();
  expect(record).toEqual(["A"]);
});

test("with one mind off the same script takes the mouth path with no join, and cut acts as abort", async () => {
  const r = rig(["join", "join", "quick"], { oneMind: false });
  const one = r.owner("one");
  await r.atTool(0);
  r.intake.cut("device");
  expect(r.inputs[0]!.signal.aborted).toBe(true);
  await one.done;
  const two = r.owner("two");
  await r.atTool(1);
  const three = r.owner("three");
  await Promise.all([two.done, three.done]);
  expect(r.inputs.map((input) => [input.joined, input.mouth === undefined])).toEqual([[undefined, false], [undefined, false], [undefined, false]]);
  expect(r.inputs[1]!.signal.aborted).toBe(true);
  expect(r.toolRuns()).toBe(0);
  expect(three.chunks).toEqual(["re:three"]);
});
