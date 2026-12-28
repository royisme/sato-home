// Proves the device wake phrase rule: validation, file persistence, room RPC dispatch, refusal recording, and connected state.

import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDeviceWake, validPhrase } from "./device-wake";

// Acceptance 6(a): validPhrase validation rules
test("validPhrase accepts valid phrases and refuses invalid ones", () => {
  expect(validPhrase("")).toBe(true);
  expect(validPhrase("xiao an")).toBe(true);
  const p63 = "a".repeat(63);
  expect(validPhrase(p63)).toBe(true);

  // Refusals (G6)
  expect(validPhrase("a".repeat(64))).toBe(false);
  expect(validPhrase("Xiao an")).toBe(false);
  expect(validPhrase("xiao 2")).toBe(false);
  expect(validPhrase("xiǎo ān")).toBe(false);
  expect(validPhrase("小安")).toBe(false);
  expect(validPhrase("xiao  an")).toBe(false);
  expect(validPhrase(" xiao an")).toBe(false);
  expect(validPhrase("xiao an ")).toBe(false);
  expect(validPhrase("xiao\nan")).toBe(false);
});

// Acceptance 6(c): set with no room board writes file which survives a new instance
test("set with no board in the room returns false and keeps the phrase across a new instance", () => {
  const home = mkdtempSync(join(tmpdir(), "device-wake-test-"));
  const wake1 = createDeviceWake({ home, now: () => 1000 });

  const sentNone = wake1.set("xiao an");
  expect(sentNone).toBe(false);
  expect(wake1.kept()).toBe("xiao an");
  expect(wake1.connected()).toBe(false);

  const wake2 = createDeviceWake({ home, now: () => 2000 });
  expect(wake2.kept()).toBe("xiao an");

  rmSync(home, { recursive: true, force: true });
});

// Test unparseable file is treated as no file
test("unparseable wake file is read as no file", () => {
  const home = mkdtempSync(join(tmpdir(), "device-wake-test-"));
  writeFileSync(join(home, "device-wake.json"), "NOT JSON");
  const wake = createDeviceWake({ home });
  expect(wake.kept()).toBeUndefined();
  rmSync(home, { recursive: true, force: true });
});

// Test a parse failure logs a fixed event that leaks none of the damaged file's contents
test("wake file parse failure logs a fixed event without the file's contents", () => {
  const home = mkdtempSync(join(tmpdir(), "device-wake-test-"));
  const marker = "SYNTHETIC-SECRET-12345";
  writeFileSync(join(home, "device-wake.json"), `{"phrase":"${marker}","setAt":`);

  // Capture what the stage logger prints (createStageLog writes to console.log, before scrubbing)
  const lines: string[] = [];
  const orig = console.log;
  console.log = (...a: unknown[]) => { lines.push(a.map(String).join(" ")); };
  let wake;
  try {
    wake = createDeviceWake({ home });
  } finally {
    console.log = orig;
  }

  expect(lines.some((line) => line.includes("wake_file_parse_failed"))).toBe(true);
  expect(lines.some((line) => line.includes(marker))).toBe(false);
  expect(wake!.kept()).toBeUndefined();
  rmSync(home, { recursive: true, force: true });
});

// Purpose: verify joined room board RPC calls on join and set, empty kept phrase, no-retry refusals, and live disconnect.
test("joined room board handles kept phrases, empty phrase, refusals without retry, live set, and disconnect", async () => {
  // Purpose: verify joined room board RPC calls on join and set, empty kept phrase, no-retry refusals, live disconnect.
  const home = mkdtempSync(join(tmpdir(), "device-wake-test-"));
  try {
    let time = 1000;
    const sleeps: number[] = [];
    const wake = createDeviceWake({
      home,
      now: () => time,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    const called: string[] = [];

    // No kept phrase: no call, connected() is true while board is in the room and false after leaving.
    wake.joined({
      device: "x",
      call: async (phrase) => {
        called.push(phrase);
        return phrase;
      },
    });
    expect(called).toEqual([]);
    expect(wake.connected()).toBe(true);
    wake.joined(undefined);
    expect(wake.connected()).toBe(false);

    // Kept empty phrase "" is called with "" on join.
    wake.set("");
    time = 1500;
    wake.joined({
      device: "x",
      call: async (phrase) => {
        called.push(phrase);
        return "";
      },
    });
    await Promise.resolve();
    expect(called).toEqual([""]);
    expect(wake.report()).toEqual({ device: "x", phrase: "", at: 1500 });
    called.length = 0;

    // Keep a phrase, then join: calls once with kept, sets report, and clears matching refusal.
    wake.set("ni hao");
    await Promise.resolve();
    called.length = 0;
    time = 2000;
    wake.joined({
      device: "x",
      call: async (phrase) => {
        called.push(phrase);
        return "ni hao";
      },
    });
    await Promise.resolve();
    expect(called).toEqual(["ni hao"]);
    expect(wake.report()).toEqual({ device: "x", phrase: "ni hao", at: 2000 });
    expect(wake.refusal()).toBeUndefined();

    // Error "refused" is called once only (not retried) and becomes refusal; "not saved" also becomes refusal.
    called.length = 0;
    sleeps.length = 0;
    time = 3000;
    wake.joined({
      device: "x",
      call: async (phrase) => {
        called.push(phrase);
        throw new Error("refused");
      },
    });
    await Promise.resolve();
    expect(called).toEqual(["ni hao"]);
    expect(sleeps).toEqual([]);
    expect(wake.refusal()).toEqual({ phrase: "ni hao", at: 3000 });

    called.length = 0;
    time = 3500;
    wake.joined({
      device: "x",
      call: async (phrase) => {
        called.push(phrase);
        throw new Error("not saved");
      },
    });
    await Promise.resolve();
    expect(called).toEqual(["ni hao"]);
    expect(sleeps).toEqual([]);
    expect(wake.refusal()).toEqual({ phrase: "ni hao", at: 3500 });

    // set() while a board is in the room calls it at once, returns true, updates report, and clears refusal on match.
    const liveCalls: string[] = [];
    wake.joined({
      device: "x",
      call: async (phrase) => {
        liveCalls.push(phrase);
        return phrase;
      },
    });
    await Promise.resolve();
    liveCalls.length = 0;

    time = 5000;
    expect(wake.set("xiao zhi")).toBe(true);
    await Promise.resolve();
    expect(liveCalls).toEqual(["xiao zhi"]);
    expect(wake.report()).toEqual({ device: "x", phrase: "xiao zhi", at: 5000 });
    expect(wake.refusal()).toBeUndefined();

    // joined(undefined) forgets the board so set() returns false and calls nothing.
    wake.joined(undefined);
    expect(wake.connected()).toBe(false);
    expect(wake.set("da an")).toBe(false);
    expect(liveCalls).toEqual(["xiao zhi"]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// Purpose: verify join-while-away retries non-refusal RPC errors at 1000 ms then 2000 ms, logs once after 3 failures, and stops on board disconnect.
test("joined room board retries non-refusal errors up to 3 calls with 1000ms and 2000ms sleeps and stops on leave", async () => {
  // Purpose: verify join-while-away retries non-refusal RPC errors at 1000 ms then 2000 ms, logs once after 3 failures, and stops on leave.
  const home = mkdtempSync(join(tmpdir(), "device-wake-retry-"));
  try {
    // Case 1: join while away, fails twice with "timeout", succeeds on 3rd call.
    let time = 1000;
    const sleeps1: number[] = [];
    const wake1 = createDeviceWake({
      home,
      now: () => time,
      sleep: async (ms) => {
        sleeps1.push(ms);
      },
    });
    expect(wake1.set("ni hao")).toBe(false);
    const calls1: string[] = [];
    time = 2000;
    wake1.joined({
      device: "x",
      call: async (phrase) => {
        calls1.push(phrase);
        if (calls1.length < 3) throw new Error("timeout");
        return "ni hao";
      },
    });
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    expect(calls1).toEqual(["ni hao", "ni hao", "ni hao"]);
    expect(sleeps1).toEqual([1000, 2000]);
    expect(wake1.report()).toEqual({ device: "x", phrase: "ni hao", at: 2000 });
    expect(wake1.refusal()).toBeUndefined();

    // Case 2: three failures emit exactly one wake_rpc_failed stage line and neither report nor refusal.
    const sleeps2: number[] = [];
    const wake2 = createDeviceWake({
      home,
      now: () => 3000,
      sleep: async (ms) => {
        sleeps2.push(ms);
      },
    });
    expect(wake2.set("xiao zhi")).toBe(false);
    const calls2: string[] = [];
    const lines: string[] = [];
    const orig = console.log;
    console.log = (...a: unknown[]) => {
      lines.push(a.map(String).join(" "));
    };
    try {
      wake2.joined({
        device: "x",
        call: async (phrase) => {
          calls2.push(phrase);
          throw new Error("timeout");
        },
      });
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    } finally {
      console.log = orig;
    }
    expect(calls2).toEqual(["xiao zhi", "xiao zhi", "xiao zhi"]);
    expect(sleeps2).toEqual([1000, 2000]);
    const stageLines = lines.filter((line) => line.includes("wake_rpc_failed"));
    expect(stageLines).toHaveLength(1);
    expect(stageLines[0]).toContain('"device":"x"');
    expect(stageLines[0]).toContain('"tries":3');
    expect(stageLines[0]).toContain('"message":"timeout"');
    expect(wake2.report()).toBeUndefined();
    expect(wake2.refusal()).toBeUndefined();

    // Case 3: joined(undefined) during the first sleep cancels further retries cleanly.
    let wakeSleep!: () => void;
    const sleeps3: number[] = [];
    const wake3 = createDeviceWake({
      home,
      now: () => 4000,
      sleep: (ms) => {
        sleeps3.push(ms);
        return new Promise<void>((resolve) => {
          wakeSleep = resolve;
        });
      },
    });
    const calls3: string[] = [];
    wake3.joined({
      device: "x",
      call: async (phrase) => {
        calls3.push(phrase);
        throw new Error("timeout");
      },
    });
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
    expect(calls3).toEqual(["xiao zhi"]);
    expect(sleeps3).toEqual([1000]);
    wake3.joined(undefined);
    wakeSleep();
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
    expect(calls3).toEqual(["xiao zhi"]);

    // Case 4: set() changing the kept phrase during the first sleep stops retries for the old phrase.
    let wakeSleep4!: () => void;
    const wake4 = createDeviceWake({
      home,
      now: () => 5000,
      sleep: () =>
        new Promise<void>((resolve) => {
          wakeSleep4 = resolve;
        }),
    });
    const calls4: string[] = [];
    wake4.joined({
      device: "x",
      call: async (phrase) => {
        calls4.push(phrase);
        if (phrase === "xiao zhi") throw new Error("timeout");
        return phrase;
      },
    });
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
    expect(calls4).toEqual(["xiao zhi"]);
    expect(wake4.set("xin ci")).toBe(true);
    wakeSleep4();
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
    expect(calls4).toEqual(["xiao zhi", "xin ci"]);
    expect(wake4.report()).toEqual({ device: "x", phrase: "xin ci", at: 5000 });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
