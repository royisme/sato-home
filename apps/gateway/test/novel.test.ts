// Host_exec, deliverable and PATH seams tested with a fake `sonovel-cf` (s-novel-1, s-novel-3; r-skillseed-1
// removed the host-seeded download-novel recipe): no executor brief carries novel steps; the real host_exec
// path (the `srt` mode) runs search and download, copies into the task directory, checks the FILE line and
// `checkDeliverable`, and appends `~/.local/bin` to PATH. The real sonovel-cf starts Docker and is never run here.

import { expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import {
  chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkDeliverable, splitFileLines } from "../src/agent/deliverables";
import { brief } from "../src/executor/brief";
import { checkHostCall, runHostCommand } from "../src/executor/host-exec";
import { withLocalBin } from "../src/executor/local-bin";
import { startPi } from "../src/executor/pi";
import type { StartTaskParams, TaskEvent, TaskHandle } from "../src/executor/types";

const fixture = join(import.meta.dir, "fixtures/host-exec-pi.ts");

/** The fake: search prints two books, download writes a book under $HOME/Downloads/novel/ for the one url it expects. */
const FAKE = `#!/bin/sh
[ "$1" = run ] && [ "$2" = -- ] || exit 2
case "$3" in
  search)
    [ "$5" = --source ] && [ "$6" = 4 ] && [ "$7" = --json ] || exit 2
    printf '[{"url":"https://example.test/book/9","book_name":"三体同人","author":"路人"},{"url":"https://example.test/book/1","book_name":"%s","author":"刘慈欣"}]\\n' "$4"
    ;;
  download)
    [ "$4" = https://example.test/book/1 ] && [ "$5" = -q ] || exit 3
    mkdir -p "$HOME/Downloads/novel"
    yes "第一章 一整行不是占位的正文" | head -n 2000 > "$HOME/Downloads/novel/三体.txt"
    echo "saved"
    ;;
  *) exit 2 ;;
esac
`;

function setup(bin: string, path: string) {
  // The temp dir is the owner's home; the worktree is the task directory.
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "novel-"));
  const cwd = join(dir, "worktree");
  mkdirSync(cwd);
  mkdirSync(join(dir, bin), { recursive: true });
  writeFileSync(join(dir, bin, "sonovel-cf"), FAKE);
  chmodSync(join(dir, bin, "sonovel-cf"), 0o755);
  const task: StartTaskParams = {
    cwd, root: cwd, objective: "Download 三体 and send it", constraints: [], acceptance: [], home: dir,
    env: { PATH: path.replace("$DIR", dir), HOME: dir, TMPDIR: dir, LANG: "C", USER: "owner" },
  };
  return { dir, cwd, task };
}

/** The two fake `sonovel-cf` commands as host_exec argv. */
const commandArgv = (name: string, url: string): [string[], string[]] => [
  ["sonovel-cf", "run", "--", "search", name, "--source", "4", "--json"],
  ["sonovel-cf", "run", "--", "download", url, "-q"],
];

async function collect(handle: TaskHandle, stop: (events: TaskEvent[]) => boolean, ms = 15000): Promise<TaskEvent[]> {
  const events: TaskEvent[] = [];
  const iterator = handle.events[Symbol.asyncIterator]();
  const guard = new Promise<never>((_resolve, reject) => {
    setTimeout(() => reject(new Error(`timed out with ${JSON.stringify(events)}`)), ms).unref();
  });
  while (!stop(events)) {
    const next = await Promise.race([iterator.next(), guard]);
    if (next.done === true) break;
    events.push(next.value);
  }
  return events;
}

const cardsOf = (events: TaskEvent[]) =>
  events.filter((event): event is Extract<TaskEvent, { type: "approval_request" }> => event.type === "approval_request");
const resultsOf = (events: TaskEvent[]) =>
  events.flatMap((event) => (event.type === "tool_result" ? [event.text] : []));

test("no executor brief carries novel steps", () => {
  for (const backend of ["claude", "pi"] as const) {
    for (const skillRoot of [undefined, "/Users/alice/joeyRobot/skill-lib"]) {
      const text = brief({ objective: "Do it", constraints: [], acceptance: [], skillRoot }, backend);
      for (const word of ["sonovel", "Downloads/novel", "host_exec"]) expect(text).not.toContain(word);
    }
  }
});

test("a host_exec task runs search and download, copies the file, and checks the deliverable", async () => {
  const s = setup("bin", "$DIR/bin:/usr/bin:/bin");
  const launches: ChildProcess[] = [];
  let handle: TaskHandle | undefined;
  try {
    // The fake pi cannot read a result, so both calls are queued; the test checks the pick matches.
    const [search, download] = commandArgv("三体", "https://example.test/book/1");
    writeFileSync(join(s.cwd, "calls.json"), JSON.stringify([
      { toolName: "host_exec", input: { argv: search, reason: "find the book" } },
      { toolName: "host_exec", input: { argv: download, reason: "download the book" } },
    ]));
    handle = startPi(s.task, {
      sandbox: "srt", settingsDir: s.dir, model: "fake/model", cancelWaitMs: 100, shutdownWaitMs: 50,
      spawn: (_command, _args, options) => {
        const child = spawn(process.execPath, [fixture], options);
        launches.push(child);
        return child;
      },
    });

    // Step 1: the card shows the short command, an allow runs the fake, the result holds the JSON.
    const asked = await collect(handle, (events) => cardsOf(events).length === 1);
    expect(cardsOf(asked)[0]).toMatchObject({ tool: "host_exec", input: { command: "sonovel-cf run -- search '三体' --source 4 --json" } });
    handle.answer(cardsOf(asked)[0]!.requestId, "allow");
    const searched = await collect(handle, (events) => resultsOf(events).length === 1 && cardsOf(events).length === 1);
    const found = resultsOf(searched)[0]!;
    expect(found).toContain("exit: 0 · ");
    const books = JSON.parse(found.split(" chars):\n")[1]!) as { url: string; book_name: string; author: string }[];
    const book = books.find((entry) => entry.book_name === "三体" && entry.author === "刘慈欣")!;
    expect(download).toContain(book.url);

    // Step 2: the download writes the book under the fake home's Downloads/novel.
    const [second] = cardsOf(searched).slice(-1);
    expect(second).toMatchObject({ input: { command: "sonovel-cf run -- download https://example.test/book/1 -q" } });
    handle.answer(second!.requestId, "allow");
    const downloaded = await collect(handle, (events) => resultsOf(events).length === 1);
    expect(resultsOf(downloaded)[0]).toContain("exit: 0 · ");
    expect(resultsOf(downloaded)[0]).toContain("saved");

    // Step 3: copy the new file into the task directory, then the final answer names it.
    const novelDir = join(s.dir, "Downloads/novel");
    const [file] = readdirSync(novelDir).sort((a, b) => statSync(join(novelDir, b)).mtimeMs - statSync(join(novelDir, a)).mtimeMs);
    copyFileSync(join(novelDir, file!), join(s.cwd, file!));
    const final = splitFileLines(`Done: 三体 by 刘慈欣.\nFILE: ${file}`);
    expect(final.paths).toEqual(["三体.txt"]);
    expect(checkDeliverable(s.cwd, final.paths[0]!)).toMatchObject({ name: "三体.txt", as: "document" });
    expect(statSync(join(s.cwd, "三体.txt")).size).toBeGreaterThan(10_000);

    // An epub of a few MB is accepted the same way; one over 20 MB is not.
    writeFileSync(join(s.cwd, "book.epub"), Buffer.alloc(3 * 1024 * 1024, 1));
    expect(checkDeliverable(s.cwd, "book.epub")).toMatchObject({ name: "book.epub", as: "document" });
    writeFileSync(join(s.cwd, "huge.epub"), Buffer.alloc(21 * 1024 * 1024, 1));
    expect(checkDeliverable(s.cwd, "huge.epub")).toEqual({ refused: "over 20 MB" });
  } finally {
    await handle?.cancel();
    await Promise.all(launches.map((child) => child.exitCode !== null || child.signalCode !== null
      ? Promise.resolve() : new Promise<void>((resolve) => child.once("exit", () => resolve()))));
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test("sonovel-cf is found in ~/.local/bin when the PATH of the host env lacks it", async () => {
  const s = setup(".local/bin", "/usr/bin:/bin");
  try {
    const [search] = commandArgv("三体", "unused");
    const checked = checkHostCall({ argv: search, reason: "find the book" }, s.task);
    if ("refused" in checked) throw new Error(checked.refused);
    const run = await runHostCommand(checked.call, s.task);
    expect(run.startError).toBeUndefined();
    expect(run.exitCode).toBe(0);
    expect(run.output).toContain(`"book_name":"三体"`);
  } finally { rmSync(s.dir, { recursive: true, force: true }); }
});

test("the task's own PATH gets ~/.local/bin appended once, and an env without it is left alone", () => {
  const env = { PATH: "/usr/bin:/bin", HOME: "/Users/alice", LANG: "C" };
  expect(withLocalBin(env)).toEqual({ ...env, PATH: "/usr/bin:/bin:/Users/alice/.local/bin" });
  const has = { ...env, PATH: "/Users/alice/.local/bin:/usr/bin" };
  expect(withLocalBin(has)).toBe(has);
  expect(withLocalBin({ HOME: "/Users/alice" }).PATH).toBe("/Users/alice/.local/bin");
  const noHome = { PATH: "/usr/bin" };
  expect(withLocalBin(noHome)).toBe(noHome);
});
