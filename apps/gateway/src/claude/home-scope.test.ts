// Purpose: a task's allow boundary is the agent home, never wider, and relative paths resolve against the task's cwd (r-home-1).
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { taskDirectory } from "../agent/task-model";
import { decide } from "./policy";
import type { Scope } from "./scope";

const base = realpathSync(mkdtempSync(join(tmpdir(), "ha-home-scope-")));
const home = join(base, "home");
const outside = join(base, "outside");
for (const dir of [join(home, "task", "deep"), outside]) mkdirSync(dir, { recursive: true });
symlinkSync(outside, join(home, "task", "away"));
afterAll(() => rmSync(base, { recursive: true, force: true }));

const scope = (cwd: string): Scope => ({
  root: home, cwd, home: join(base, "owner"), skillRoot: join(home, "skill-lib"),
});

test("a write under the agent home outside the task's cwd is allowed", () => {
  expect(decide("Write", { file_path: join(home, "notes", "today.md") }, scope(join(home, "task"))).decision).toBe("allow");
  expect(decide("Write", { file_path: "../../notes/today.md" }, scope(join(home, "task", "deep"))).decision).toBe("allow");
});

test("a write outside the agent home asks", () => {
  expect(decide("Write", { file_path: join(outside, "x.txt") }, scope(join(home, "task"))).decision).toBe("ask");
  expect(decide("Write", { file_path: "../../outside/x.txt" }, scope(join(home, "task"))).decision).toBe("ask");
});

test("start_task's cwd outside the agent home is refused with one line naming the home", () => {
  for (const cwd of [outside, "../outside", "task/away"]) {
    const result = taskDirectory(home, cwd);
    expect(result).toEqual({ refused: `cwd ${cwd} is outside your run directory ${home}` });
  }
  expect(taskDirectory(home, "task")).toEqual({ cwd: join(home, "task") });
  expect(taskDirectory(home, undefined)).toEqual({ cwd: home });
});

test("a relative path through a link that leaves the agent home asks when cwd is a subdirectory", () => {
  expect(decide("Write", { file_path: "away/x.txt" }, scope(join(home, "task"))).decision).toBe("ask");
  expect(decide("Edit", { file_path: "../away/x.txt" }, scope(join(home, "task", "deep"))).decision).toBe("ask");
});
