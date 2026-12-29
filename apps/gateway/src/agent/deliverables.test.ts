// The files an executor names (`agent/deliverables.ts`, s-tg-9): the path checks run on a real
// temporary directory (symlinks, a sparse file, a secret in a text), the FILE-line split is pure,
// `namedFiles` reads a task's last result event from the store and lists each path with its size or
// its refusal, a task row repointed at the folder the layout move made finds its file again
// (d-taskpaths-1), and both executor briefs end with the note. Caller: `bun test`.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brief } from "../executor/brief";
import { openDb } from "../db/open";
import { repointMovedTasks } from "../agent/layout";
import { taskRootOf } from "../channels/telegram/telegram-tools";
import { checkDeliverable, DELIVERABLE_NOTE, isSecretPath, MAX_FILES, namedFiles, splitFileLines } from "./deliverables";

let root: string;
let outside: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "deliv-root-"));
  outside = mkdtempSync(join(tmpdir(), "deliv-out-"));
  mkdirSync(join(root, "out"));
  mkdirSync(join(root, "sub/.git"), { recursive: true });
  writeFileSync(join(root, "out/report.md"), "# report\n");
  writeFileSync(join(outside, "secret.txt"), "hello");
  writeFileSync(join(root, "real.txt"), "hello");
  symlinkSync(join(outside, "secret.txt"), join(root, "link-out.txt"));
  symlinkSync(join(root, "real.txt"), join(root, "link-in.txt"));
  writeFileSync(join(root, ".env"), "A=1");
  writeFileSync(join(root, ".env.local"), "A=1");
  writeFileSync(join(root, "sub/.git/config"), "x");
  writeFileSync(join(root, "id_rsa"), "x");
  writeFileSync(join(root, "a.pem"), "x");
  writeFileSync(join(root, "notes.md"), "GEMINI_API_KEY=abcd1234efgh5678");
  writeFileSync(join(root, "big.bin"), "");
  truncateSync(join(root, "big.bin"), 21 * 1024 * 1024);
  const book = "A line of the book.\n".repeat(Math.ceil((5 * 1024 * 1024) / 20));
  writeFileSync(join(root, "book.txt"), book);
  writeFileSync(join(root, "book-key.txt"), book + "GEMINI_API_KEY=abcd1234efgh5678\n");
  writeFileSync(join(root, "small.png"), "");
  truncateSync(join(root, "small.png"), 2 * 1024 * 1024);
  writeFileSync(join(root, "large.png"), "");
  truncateSync(join(root, "large.png"), 11 * 1024 * 1024);
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

test("a report inside the directory is accepted as a document", () => {
  expect(checkDeliverable(root, "out/report.md")).toEqual({
    path: "out/report.md",
    name: "report.md",
    sizeBytes: 9,
    as: "document",
  });
});

test("an escape, an absolute path and a missing file are refused", () => {
  expect(checkDeliverable(root, "../x")).toEqual({ refused: "not found" });
  expect(checkDeliverable(root, "../" + outside.split("/").pop() + "/secret.txt")).toEqual({
    refused: "outside the task directory",
  });
  expect(checkDeliverable(root, "/etc/hosts")).toEqual({ refused: "absolute path" });
});

test("a symlink out is refused and a symlink within is accepted", () => {
  expect(checkDeliverable(root, "link-out.txt")).toEqual({ refused: "outside the task directory" });
  expect(checkDeliverable(root, "link-in.txt")).toMatchObject({ name: "link-in.txt", as: "document" });
});

test("a directory is not a regular file", () => {
  expect(checkDeliverable(root, "out")).toEqual({ refused: "not a regular file" });
});

test("secret-looking names are refused", () => {
  for (const path of [".env", ".env.local", "sub/.git/config", "id_rsa", "a.pem"]) {
    expect(checkDeliverable(root, path)).toEqual({ refused: "secret-looking name" });
  }
});

test("the one secret-path rule refuses private folders and credential names, not ordinary names", () => {
  for (const path of [".env", ".ENV.local", ".git/config", "sub/.ssh/id_rsa", "node_modules/pkg/a.js", "server.key", "a.PEM",
    ".npmrc", "keys.json", "id_rsa", "id_rsa.pub", "id_ed25519.pub", "credentials", "credentials.json", "sub/secrets.yaml"]) {
    expect([path, isSecretPath(path)]).toEqual([path, true]);
  }
  for (const path of ["notes.md", "Secrets of the Sea.epub", "id_photo.jpg", "credential.txt", "secrets-notes.txt"]) {
    expect([path, isSecretPath(path)]).toEqual([path, false]);
  }
  writeFileSync(join(root, "Secrets of the Sea.epub"), "book");
  writeFileSync(join(root, "id_photo.jpg"), "photo");
  symlinkSync(join(root, ".env"), join(root, "harmless.txt"));
  expect(checkDeliverable(root, "Secrets of the Sea.epub")).toMatchObject({ name: "Secrets of the Sea.epub" });
  expect(checkDeliverable(root, "id_photo.jpg")).toMatchObject({ name: "id_photo.jpg" });
  expect(checkDeliverable(root, "harmless.txt")).toEqual({ refused: "secret-looking name" });
});

test("a 21 MB file is over the cap", () => {
  expect(checkDeliverable(root, "big.bin")).toEqual({ refused: "over 20 MB" });
});

test("a text holding a secret is refused with the pattern name", () => {
  const result = checkDeliverable(root, "notes.md");
  expect("refused" in result && result.refused).toMatch(/^looks like it holds a secret \(.+\)$/);
});

test("a report with a uuid link and a sha256 is accepted, while a mixed 32-character run is refused", () => {
  const uuid = "0a1b2c3d-4e5f-6a7b-8c9d-0e1f2a3b4c5d";
  const sha256 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  const mixed = "aB3dE5fG7hI9jK1lM3nO5pQ7rS9tU1vW";
  writeFileSync(join(root, "link-report.md"), `See https://example.com/jobs/run-${uuid}\nsha256 ${sha256}\n`);
  writeFileSync(join(root, "mixed-report.md"), `value ${mixed}\n`);
  expect(checkDeliverable(root, "link-report.md")).toMatchObject({ name: "link-report.md", as: "document" });
  expect(checkDeliverable(root, "mixed-report.md")).toEqual({ refused: "looks like it holds a secret (long key-like run)" });
});

test("a 5 MB txt is a document and a secret in it is still refused", () => {
  expect(checkDeliverable(root, "book.txt")).toMatchObject({ name: "book.txt", as: "document" });
  const result = checkDeliverable(root, "book-key.txt");
  expect("refused" in result && result.refused).toMatch(/^looks like it holds a secret \(.+\)$/);
});

test("a 2 MB png is a photo and an 11 MB png a document", () => {
  expect(checkDeliverable(root, "small.png")).toMatchObject({ as: "photo" });
  expect(checkDeliverable(root, "large.png")).toMatchObject({ as: "document" });
});

test("splitFileLines removes the FILE lines and keeps the rest in order", () => {
  expect(splitFileLines("Done.\nFILE: a/b.md\nMore.\nFILE:c.png")).toEqual({
    text: "Done.\nMore.",
    paths: ["a/b.md", "c.png"],
  });
  expect(splitFileLines("Just text")).toEqual({ text: "Just text", paths: [] });
});

test("both executor briefs end with the deliverable note", () => {
  for (const backend of ["claude", "pi"] as const) {
    expect(brief({ objective: "Do it", constraints: ["c"], acceptance: ["a"] }, backend).endsWith(DELIVERABLE_NOTE)).toBe(true);
  }
});

/** A completed task in the store whose newest result event carries `resultText`, run in the temp root. */
const rig = async (resultText: string) => {
  const db = await openDb(":memory:");
  await db.database.run(
    `INSERT INTO ha_tasks (id, project, request_key, objective, constraints, acceptance, state,
       executor, last_evidence_text, created_at, worktree_path)
     VALUES ('t-1', 'demo', 'k', 'o', '[]', '[]', 'completed', 'pi', 'e', 1, ?)`,
    root,
  );
  await db.database.run(
    "INSERT INTO ha_task_events (task, seq, kind, payload, created_at) VALUES ('t-1', 2, 'result', ?, 2)",
    JSON.stringify({ type: "result", ok: true, text: resultText }),
  );
  return db;
};

test("namedFiles lists a present file with its real size and refuses a missing one", async () => {
  const db = await rig("Done.\nFILE: out/report.md\nFILE: nowhere.txt");
  expect(await namedFiles(db.database, "t-1")).toEqual([
    { path: "out/report.md", bytes: 9 },
    { path: "nowhere.txt", refused: "not found" },
  ]);
});

test("six FILE lines give five checked files and the sixth named as over the cap", async () => {
  for (let i = 0; i < 6; i += 1) writeFileSync(join(root, "out", `f${i}.md`), `file ${i}`);
  const db = await rig(Array.from({ length: 6 }, (_, i) => `FILE: out/f${i}.md`).join("\n"));
  const named = await namedFiles(db.database, "t-1");
  expect(named).toHaveLength(6);
  expect(named.slice(0, 5).every((file) => "bytes" in file)).toBe(true);
  expect(named[5]).toEqual({ path: "out/f5.md", refused: `more than ${MAX_FILES}` });
});

test("a result with no FILE line and an unknown task give an empty list", async () => {
  const db = await rig("Done.");
  expect(await namedFiles(db.database, "t-1")).toEqual([]);
  expect(await namedFiles(db.database, "no-such-task")).toEqual([]);
});

test("a finished task's file is found again once its row names the folder the layout move made (d-taskpaths-1)", async () => {
  // Purpose: prove the real `namedFiles` and `taskRootOf` read a row that `repointMovedTasks` changed.
  const run = mkdtempSync(join(tmpdir(), "deliv-repoint-"));
  const db = await openDb(":memory:");
  try {
    mkdirSync(join(run, "workspace", "闲聊", "out"), { recursive: true });
    writeFileSync(join(run, "workspace", "闲聊", "out", "a.txt"), "hello\n");
    await db.database.run(
      `INSERT INTO ha_tasks (id, project, request_key, objective, constraints, acceptance, state,
         executor, last_evidence_text, created_at, worktree_path)
       VALUES ('t-moved', 'demo', 'k', 'o', '[]', '[]', 'completed', 'pi', 'e', 1, ?)`,
      join(run, "threads", "闲聊"),
    );
    await db.database.run(
      "INSERT INTO ha_task_events (task, seq, kind, payload, created_at) VALUES ('t-moved', 2, 'result', ?, 2)",
      JSON.stringify({ type: "result", ok: true, text: "Done.\nFILE: out/a.txt" }),
    );
    expect(await namedFiles(db.database, "t-moved")).toEqual([{ path: "out/a.txt", refused: "not found" }]);

    await repointMovedTasks(db.database, run, () => undefined);

    expect(await namedFiles(db.database, "t-moved")).toEqual([{ path: "out/a.txt", bytes: 6 }]);
    expect(await taskRootOf(db.database)("t-moved")).toBe(join(run, "workspace", "闲聊"));
  } finally {
    await db.close();
    rmSync(run, { recursive: true, force: true });
  }
});
