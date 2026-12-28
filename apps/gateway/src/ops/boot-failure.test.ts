// s-boot-1: a build that cannot start tells the owner once. Git, the clock, the phone and the
// exit are fakes; no test here reaches a repository, Telegram or a real process exit.

import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { readBootFailure, reportBootFailure } from "./boot-failure";
import { startLifecycle } from "./lifecycle";

const dirs: string[] = [];
const temporaryHome = () => {
  mkdirSync(".local", { recursive: true });
  const home = mkdtempSync(join(process.cwd(), ".local", "boot-"));
  dirs.push(home);
  return home;
};
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const boom = new Error("cannot find module ./broken");

/** One failed start on fakes: what the phone heard and whether the process was told to leave. */
const fail = async (home: string, head: string) => {
  const sent: string[] = [];
  const exits: number[] = [];
  await reportBootFailure(boom, {
    home,
    head: async () => head,
    now: () => 1234,
    send: async (message) => { sent.push(message); },
    exit: (code) => { exits.push(code); },
  });
  return { sent, exits };
};

test("two failures with the same error send one text and always write the file", async () => {
  const home = temporaryHome();
  const first = await fail(home, "head-a");
  const second = await fail(home, "head-a");
  expect(first.sent).toEqual([boom.message]);
  expect(second.sent).toEqual([]);
  expect(second.exits).toEqual([1]);
  const stored = readBootFailure(home)!;
  expect(stored).toMatchObject({ head: "head-a", at: 1234, message: boom.message });
  expect(stored.hash).toHaveLength(64);
});

test("a new head sends again", async () => {
  const home = temporaryHome();
  await fail(home, "head-a");
  const again = await fail(home, "head-b");
  expect(again.sent).toEqual([boom.message]);
  expect(readBootFailure(home)).toMatchObject({ head: "head-b" });
});

test("a send failure still writes the file and exits 1", async () => {
  const home = temporaryHome();
  const exits: number[] = [];
  await reportBootFailure(boom, {
    home,
    head: async () => "head-a",
    now: () => 1234,
    send: async () => { throw new Error("no network"); },
    exit: (code) => { exits.push(code); },
  });
  expect(exits).toEqual([1]);
  expect(readBootFailure(home)).toMatchObject({ head: "head-a", message: boom.message });
});

test("the good start clears the file and names it in the restart line", async () => {
  const home = temporaryHome();
  await fail(home, "head-a");
  const sent: string[] = [];
  const lifecycle = await startLifecycle({
    home,
    env: {},
    supervised: true,
    language: "en",
    now: () => 1000,
    send: async (line) => { sent.push(line); },
    onStage: () => {},
  });
  await lifecycle!.announce({ resumed: 0, needsAttention: 0, killed: 0, failed: 0, expired: 0, held: 0 });
  expect(readBootFailure(home)).toBeUndefined();
  expect(sent).toEqual(["the previous build did not start: cannot find module ./broken"]);
});
