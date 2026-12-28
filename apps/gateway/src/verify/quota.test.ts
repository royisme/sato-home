// The quota case on planted ndjson files (s-quota-2): ok when every limit-like text the window
// holds parses to a reset, fail naming the first one that does not, unknown when no sample was
// collected. The home, the clock and the zone are the case's only inputs, so no gateway runs here.

import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { noteDate } from "../agent/memory";
import type { VerifyDeps } from "./run";
import { quota } from "./quota";

const dirs: string[] = [];
const temporaryHome = () => {
  mkdirSync(".local", { recursive: true });
  const home = mkdtempSync(join(process.cwd(), ".local", "quota-"));
  dirs.push(home);
  return home;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const NOW = Date.parse("2026-11-07T10:00:00Z");
const DAY = 86_400_000;

/** One mirrored stage line, the shape ops/log.ts writes. */
const line = (fields: Record<string, unknown>) =>
  JSON.stringify({ ts: new Date(NOW).toISOString(), scope: "agent", level: "info", fields, origin: "task-round.ts" });

/** One failed result's collected text (task-round.ts, s-quota-2). */
const failedText = (text: string) =>
  line({ stage: "task_failed_text", task: "t-1", model: "magpie/group/deepseek-flash", text });

/** One day's ndjson file, named the way the mirror names it. */
const plant = (home: string, at: number, lines: string[]): void =>
  writeFileSync(join(home, "logs", `gateway-${noteDate(new Date(at))}.ndjson`), `${lines.join("\n")}\n`);

const homeWithLogs = () => {
  const home = temporaryHome();
  mkdirSync(join(home, "logs"), { recursive: true });
  return home;
};

const deps = (home: string): VerifyDeps => ({
  home,
  now: () => NOW,
  timeZone: "America/Toronto",
  head: async () => undefined,
  headAt: async () => undefined,
  alive: () => false,
  database: () => {
    throw new Error("the quota case opens no database");
  },
  envValues: [],
  canary: async () => ({ ok: true, reason: "unused" }),
});

test("ok: every limit-like text in the window parses, and older files are not scanned", async () => {
  const home = homeWithLogs();
  plant(home, NOW, [
    line({ stage: "recovery", killed: 0 }),
    failedText("Claude usage limit reached. Your usage limit resets 1:20am."),
    failedText("the build broke"), // a failure that names no limit is not a sample
  ]);
  // Twenty days old: whatever it holds is outside the window the mirror keeps.
  plant(home, NOW - 20 * DAY, [failedText("rate limit reached; no time named")]);

  const outcome = await quota(deps(home));
  expect(outcome.status).toBe("ok");
  expect(outcome.reason).toContain("1 limit text");
});

test("fail: a limit-like text that does not parse is named, the first one", async () => {
  const home = homeWithLogs();
  plant(home, NOW, [
    failedText("Claude usage limit reached. Your usage limit resets 1:20am."),
    failedText("HTTP 429: quota exceeded for today"),
    failedText("rate limit: the counter resets daily"),
  ]);

  const outcome = await quota(deps(home));
  expect(outcome.status).toBe("fail");
  expect(outcome.reason).toContain("HTTP 429: quota exceeded for today");
});

test("unknown: no limit-like text was collected", async () => {
  const home = homeWithLogs();
  plant(home, NOW, [failedText("the build broke")]);

  const outcome = await quota(deps(home));
  expect(outcome.status).toBe("unknown");
  expect(outcome.reason).toContain("no limit-like task_failed_text");
});
