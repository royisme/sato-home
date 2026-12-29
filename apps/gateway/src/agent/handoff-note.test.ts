// Proves the handoff note lists pending requests first, then running tasks, capped at ten items, and stays empty when nothing runs.
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { openDb } from "../db/open";
import { createHandoffNote } from "./handoff-note";
import { createMemoryActions } from "./memory";
import type { PendingRequest, TaskController } from "./tools";

/** A controller that only answers `requests`: a rotation reads nothing else from it. */
const requestsOf = (requests: PendingRequest[] | (() => Promise<PendingRequest[]>)) =>
  ({
    requests: typeof requests === "function" ? requests : () => requests,
  }) as unknown as Pick<TaskController, "requests">;

/** One `ha_tasks` row: the handoff note reads only the id, the state and the order. */
const addTask = (database: SqliteDatabase, id: string, state: string, createdAt: number) =>
  database.run(
    `INSERT INTO ha_tasks (id, project, request_key, objective, constraints, acceptance, state, created_at)
     VALUES (?, 'demo', ?, 'fix it', '[]', '[]', ?, ?)`,
    id,
    `key-${id}`,
    state,
    createdAt,
  );

test("with nothing running and nothing pending the note is empty", async () => {
  const directory = mkdtempSync(join(tmpdir(), "homeagent-handoff-"));
  try {
    const db = await openDb(join(directory, "homeagent.sqlite"));
    await addTask(db.database, "t-done", "completed", 1);
    const note = createHandoffNote(db.database, requestsOf([]));
    expect(await note()).toBe("");
    await db.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the note lists the pending requests first, then the running tasks, newest first", async () => {
  const directory = mkdtempSync(join(tmpdir(), "homeagent-handoff-"));
  try {
    const db = await openDb(join(directory, "homeagent.sqlite"));
    await addTask(db.database, "t-old", "running", 10);
    await addTask(db.database, "t-new", "waiting_user", 20);
    await addTask(db.database, "t-done", "failed", 30);
    const note = createHandoffNote(
      db.database,
      requestsOf([{ requestId: "r-1", taskId: "t-old", prompt: "Write src/main.ts?", summary: "Write src/main.ts" }]),
    );
    expect(await note()).toBe(
      [
        "[host state]",
        "- request r-1 on task t-old: Write src/main.ts?",
        "- task t-new: waiting_user",
        "- task t-old: running",
      ].join("\n"),
    );
    await db.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the note is capped at ten items", async () => {
  const directory = mkdtempSync(join(tmpdir(), "homeagent-handoff-"));
  try {
    const db = await openDb(join(directory, "homeagent.sqlite"));
    for (let index = 0; index < 12; index += 1) {
      await addTask(db.database, `t-${index}`, "running", index);
    }
    const note = createHandoffNote(db.database, requestsOf([]));
    const lines = (await note()).split("\n");
    expect(lines[0]).toBe("[host state]");
    expect(lines).toHaveLength(11);
    await db.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("unreadable approval rows still give the task lines", async () => {
  const directory = mkdtempSync(join(tmpdir(), "homeagent-handoff-"));
  try {
    const db = await openDb(join(directory, "homeagent.sqlite"));
    await addTask(db.database, "t-1", "running", 1);
    const note = createHandoffNote(
      db.database,
      requestsOf(async () => {
        throw new Error("ha_requests is gone");
      }),
    );
    expect(await note()).toBe("[host state]\n- task t-1: running");
    await db.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a full task list does not crowd out the pending request", async () => {
  const directory = mkdtempSync(join(tmpdir(), "homeagent-handoff-"));
  try {
    const db = await openDb(join(directory, "homeagent.sqlite"));
    for (let index = 0; index < 12; index += 1) {
      await addTask(db.database, `t-${index}`, "running", index);
    }
    const note = createHandoffNote(
      db.database,
      requestsOf([{ requestId: "r-1", taskId: "t-3", prompt: "Run the build?", summary: "Run the build" }]),
    );
    const lines = (await note()).split("\n");
    expect(lines[1]).toBe("- request r-1 on task t-3: Run the build?");
    expect(lines).toHaveLength(11);
    await db.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a rotation handoff carries the host state and no memory index", async () => {
  const directory = mkdtempSync(join(tmpdir(), "homeagent-handoff-"));
  try {
    const db = await openDb(join(directory, "homeagent.sqlite"));
    await addTask(db.database, "t-1", "running", 1);
    const memory = join(directory, "memory");
    mkdirSync(memory, { recursive: true });
    // A saved note leaves the daily file as the truth: no index is built beside it any more.
    createMemoryActions({ label: (conv: string) => conv,
      personaDir: directory,
      database: db.database,
      timeZone: "UTC",
      envValues: () => [],
      now: () => new Date("2026-11-06T09:00:00"),
    }).append("a note before the rotation");
    expect(existsSync(join(memory, "INDEX.md"))).toBe(false);
    const note = createHandoffNote(db.database, requestsOf([]));
    expect(await note()).toBe("[host state]\n- task t-1: running");
    await db.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

