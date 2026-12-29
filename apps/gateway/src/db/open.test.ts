// Purpose: migrations apply once and a second open is a no-op, and every older database keeps its rows.
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MIGRATIONS } from "./migrations";
import { openDb } from "./open";

const withTempDb = async (run: (path: string) => Promise<void>) => {
  const directory = mkdtempSync(join(tmpdir(), "homeagent-db-"));
  try {
    await run(join(directory, "homeagent.sqlite"));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};

test("migrations apply once and a second open is a no-op", async () => {
  await withTempDb(async (path) => {
    const first = await openDb(path);
    expect((await first.database.get<{ user_version: number }>("PRAGMA user_version"))?.user_version).toBe(43);
    expect(await first.database.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'ha_%' ORDER BY name")).toEqual([
      { name: "ha_artifacts" },
      { name: "ha_bench" },
      { name: "ha_dream" },
      { name: "ha_dream_spend" },
      { name: "ha_events" },
      { name: "ha_friction_notes" },
      { name: "ha_guard_events" },
      { name: "ha_held_commands" },
      { name: "ha_idle" },
      { name: "ha_library_use" },
      { name: "ha_notifications" },
      { name: "ha_proposals" },
      { name: "ha_question_cards" },
      { name: "ha_reminders" },
      { name: "ha_requests" },
      { name: "ha_search" },
      { name: "ha_search_config" },
      { name: "ha_search_cursor" },
      { name: "ha_search_data" },
      { name: "ha_search_doc" },
      { name: "ha_search_docsize" },
      { name: "ha_search_file" },
      { name: "ha_search_idx" },
      { name: "ha_task_events" },
      { name: "ha_tasks" },
      { name: "ha_tg_sent" },
      { name: "ha_thread_topics" },
      { name: "ha_threads" },
      { name: "ha_turn_timings" },
      { name: "ha_utterances" },
      { name: "ha_verdicts" },
      { name: "ha_voice_ledger" },
      { name: "ha_wake" },
      { name: "ha_wake_agenda" },
    ]);
    await first.close();

    const second = await openDb(path);
    expect((await second.database.get<{ user_version: number }>("PRAGMA user_version"))?.user_version).toBe(43);
    await second.close();
  });
});

test("migration 5 applies to a v4 database and keeps its rows", async () => {
  await withTempDb(async (path) => {
    // A database the way m2-d left it: everything through version 4, and one task row in it.
    const legacy = new Database(path, { create: true });
    for (const migration of MIGRATIONS) {
      if (migration.version > 4) continue;
      for (const statement of migration.statements) legacy.exec(statement);
    }
    legacy.exec("PRAGMA user_version = 4");
    legacy
      .query(
        `INSERT INTO ha_tasks (id, project, request_key, objective, constraints, acceptance, state, created_at)
         VALUES (?, ?, ?, ?, '[]', '[]', 'completed', ?)`,
      )
      .run("t-old", "demo", "session-1:call-1", "an older task", 1_800_000_000_000);
    legacy.close();

    const db = await openDb(path);
    expect((await db.database.get<{ user_version: number }>("PRAGMA user_version"))?.user_version).toBe(43);
    expect(await db.database.get("SELECT id, state FROM ha_tasks WHERE id = ?", "t-old")).toEqual({
      id: "t-old",
      state: "completed",
    });
    // The two new tables accept a row with only the columns m2-f writes.
    await db.database.run(
      "INSERT INTO ha_artifacts (id, task, kind, url, created_at) VALUES ('preview', ?, 'preview', ?, ?)",
      "t-old",
      "http://127.0.0.1:3000",
      1_800_000_000_000,
    );
    expect(await db.database.get("SELECT * FROM ha_artifacts WHERE task = ? AND id = ?", "t-old", "preview")).toMatchObject({
      kind: "preview",
      pid: null,
    });
    await db.close();
  });
});

test("migration 7 keeps a v6 task row readable with executor 'claude' and its session", async () => {
  await withTempDb(async (path) => {
    // A database the way x-a found it: everything through version 6, one task row with a session.
    const legacy = new Database(path, { create: true });
    for (const migration of MIGRATIONS) {
      if (migration.version > 6) continue;
      for (const statement of migration.statements) legacy.exec(statement);
    }
    legacy.exec("PRAGMA user_version = 6");
    legacy
      .query(
        `INSERT INTO ha_tasks
           (id, project, request_key, objective, constraints, acceptance, state, claude_session_id, created_at)
         VALUES (?, ?, ?, ?, '[]', '[]', 'running', ?, ?)`,
      )
      .run("t-v6", "demo", "session-1:call-1", "an older task", "session-old", 1_800_000_000_000);
    legacy.close();

    const db = await openDb(path);
    expect((await db.database.get<{ user_version: number }>("PRAGMA user_version"))?.user_version).toBe(43);
    // The old row keeps its session under the new name and records the backend it actually ran on.
    expect(await db.database.get("SELECT id, state, executor, session_id FROM ha_tasks WHERE id = ?", "t-v6")).toEqual({
      id: "t-v6",
      state: "running",
      executor: "claude",
      session_id: "session-old",
    });
    await db.close();
  });
});

test("migration 8 adds ha_reminders to a v7 database and keeps its rows", async () => {
  await withTempDb(async (path) => {
    // A database the way p-e found it: everything through version 7, one task and one row in it.
    const legacy = new Database(path, { create: true });
    for (const migration of MIGRATIONS) {
      if (migration.version > 7) continue;
      for (const statement of migration.statements) legacy.exec(statement);
    }
    legacy.exec("PRAGMA user_version = 7");
    legacy
      .query(
        `INSERT INTO ha_tasks (id, project, request_key, objective, constraints, acceptance, state, created_at)
         VALUES (?, ?, ?, ?, '[]', '[]', 'completed', ?)`,
      )
      .run("t-v7", "demo", "session-1:call-1", "an older task", 1_800_000_000_000);
    legacy.close();

    const db = await openDb(path);
    expect((await db.database.get<{ user_version: number }>("PRAGMA user_version"))?.user_version).toBe(43);
    expect(await db.database.get("SELECT id, state FROM ha_tasks WHERE id = ?", "t-v7")).toEqual({
      id: "t-v7",
      state: "completed",
    });
    // The new table takes a row with only the columns p-e writes, and the (status, due_at) index
    // exists for the 30 s loop.
    await db.database.run(
      "INSERT INTO ha_reminders (id, text, due_at, created_at) VALUES ('rem-1', 'call mom', ?, ?)",
      1_800_000_000_000,
      1_799_000_000_000,
    );
    expect(
      await db.database.get("SELECT status, fired_at FROM ha_reminders WHERE id = ?", "rem-1"),
    ).toEqual({ status: "pending", fired_at: null });
    expect(
      await db.database.all("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?", "ha_reminders_due"),
    ).toEqual([{ name: "ha_reminders_due" }]);
    await db.close();
  });
});

test("migration 9 adds the dream row and the dream spend table to a v8 database", async () => {
  await withTempDb(async (path) => {
    // A database the way p-f1 found it: everything through version 8, one reminder in it.
    const legacy = new Database(path, { create: true });
    for (const migration of MIGRATIONS) {
      if (migration.version > 8) continue;
      for (const statement of migration.statements) legacy.exec(statement);
    }
    legacy.exec("PRAGMA user_version = 8");
    legacy
      .query("INSERT INTO ha_reminders (id, text, due_at, created_at) VALUES ('rem-v8', 'call mom', ?, ?)")
      .run(1_800_000_000_000, 1_799_000_000_000);
    legacy.close();

    const db = await openDb(path);
    expect((await db.database.get<{ user_version: number }>("PRAGMA user_version"))?.user_version).toBe(43);
    expect(await db.database.get("SELECT id, status FROM ha_reminders WHERE id = ?", "rem-v8")).toEqual({
      id: "rem-v8",
      status: "pending",
    });
    // One row only: the dream watermark is a single row, and the spend table is one row per day.
    await db.database.run("INSERT INTO ha_dream (id) VALUES (1)");
    await expect(db.database.run("INSERT INTO ha_dream (id) VALUES (2)")).rejects.toThrow();
    await db.database.run("INSERT INTO ha_dream_spend (day, usd) VALUES ('2026-11-05', 0.01)");
    expect(await db.database.get("SELECT usd FROM ha_dream_spend WHERE day = ?", "2026-11-05")).toEqual({
      usd: 0.01,
    });
    await db.close();
  });
});

test("a v1 ledger row survives the tts_characters to tts_bytes rename", async () => {
  await withTempDb(async (path) => {
    const legacy = new Database(path, { create: true });
    legacy.exec(`CREATE TABLE ha_voice_ledger (
      day TEXT PRIMARY KEY,
      stt_seconds REAL NOT NULL DEFAULT 0,
      tts_characters INTEGER NOT NULL DEFAULT 0,
      llm_input_tokens INTEGER NOT NULL DEFAULT 0,
      llm_output_tokens INTEGER NOT NULL DEFAULT 0,
      llm_cost_usd REAL NOT NULL DEFAULT 0
    )`);
    legacy.exec("PRAGMA user_version = 1");
    legacy.query("INSERT INTO ha_voice_ledger (day, tts_characters) VALUES (?, ?)").run("2026-11-04", 42);
    legacy.close();

    const db = await openDb(path);
    expect((await db.database.get<{ user_version: number }>("PRAGMA user_version"))?.user_version).toBe(43);
    expect(await db.database.get("SELECT tts_bytes FROM ha_voice_ledger WHERE day = ?", "2026-11-04")).toEqual({
      tts_bytes: 42,
    });
    await db.close();
  });
});

test("a voice ledger row is written and read back", async () => {
  await withTempDb(async (path) => {
    const db = await openDb(path);
    // The table stays with its old rows and no code reads it (r-ledger-1); this proves the migration path still holds.
    const row = {
      day: "2026-11-05",
      sttSeconds: 12.88,
      ttsBytes: 125,
      llmInputTokens: 877,
      llmOutputTokens: 68,
      llmCostUsd: 0.000351,
    };
    await db.database.run(
      "INSERT INTO ha_voice_ledger (day, stt_seconds, tts_bytes, llm_input_tokens, llm_output_tokens, llm_cost_usd) VALUES (?, ?, ?, ?, ?, ?)",
      row.day,
      row.sttSeconds,
      row.ttsBytes,
      row.llmInputTokens,
      row.llmOutputTokens,
      row.llmCostUsd,
    );
    expect(
      await db.database.get<typeof row>(
        "SELECT day, stt_seconds AS sttSeconds, tts_bytes AS ttsBytes, llm_input_tokens AS llmInputTokens, llm_output_tokens AS llmOutputTokens, llm_cost_usd AS llmCostUsd FROM ha_voice_ledger WHERE day = ?",
        row.day,
      ),
    ).toEqual(row);
    await db.close();
  });
});

test("an ha_requests row defaults to pending and keeps its digest", async () => {
  await withTempDb(async (path) => {
    const db = await openDb(path);
    await db.database.run(
      `INSERT INTO ha_requests
        (id, task, kind, task_revision, tool, input_redacted, action_digest, spoken_prompt, expires_at, created_at)
       VALUES (?, ?, 'approval', ?, ?, ?, ?, ?, ?, ?)`,
      "req-1",
      "t-1",
      3,
      "Bash",
      '{"command":"bun test"}',
      "a".repeat(64),
      "Task t-1 needs your approval for Bash. Allow or deny?",
      1_800_000_000_000,
      1_800_000_000_000,
    );
    expect(await db.database.get("SELECT * FROM ha_requests WHERE id = ?", "req-1")).toEqual({
      id: "req-1",
      task: "t-1",
      kind: "approval",
      task_revision: 3,
      tool: "Bash",
      input_redacted: '{"command":"bun test"}',
      action_digest: "a".repeat(64),
      spoken_prompt: "Task t-1 needs your approval for Bash. Allow or deny?",
      status: "pending",
      expires_at: 1_800_000_000_000,
      created_at: 1_800_000_000_000,
      answered_at: null,
      answered_via: null,
      heard_text: null,
      ask_call_id: null,
      ask_use_seq: null,
      ask_delivery: null,
    });
    await db.close();
  });
});

test("migration 11 adds the answer audit columns to ha_requests", async () => {
  await withTempDb(async (path) => {
    const db = await openDb(path);
    const names = (await db.database.all<{ name: string }>("PRAGMA table_info(ha_requests)")).map(
      (column) => column.name,
    );
    expect(names).toContain("answered_via");
    expect(names).toContain("heard_text");
    await db.close();
  });
});

test("migration 16 preserves a v14 reminder as once and adds recurrence columns", async () => {
  await withTempDb(async (path) => {
    const legacy = new Database(path, { create: true });
    for (const migration of MIGRATIONS) {
      if (migration.version > 14) continue;
      for (const statement of migration.statements) legacy.exec(statement);
    }
    legacy.exec("PRAGMA user_version = 14");
    legacy.query("INSERT INTO ha_reminders (id, text, due_at, created_at) VALUES (?, ?, ?, ?)")
      .run("rem-v14", "call mom", Date.UTC(2026, 10, 6, 14), Date.UTC(2026, 10, 5, 14));
    legacy.close();
    const db = await openDb(path);
    expect(await db.database.get("PRAGMA user_version")).toEqual({ user_version: 43 });
    expect(await db.database.get("SELECT * FROM ha_reminders WHERE id = ?", "rem-v14")).toEqual({
      id: "rem-v14", text: "call mom", due_at: Date.UTC(2026, 10, 6, 14),
      created_at: Date.UTC(2026, 10, 5, 14), status: "pending", fired_at: null,
      repeat: "once", repeat_time: null, repeat_weekday: null,
      kind: "say", task_json: null, enabled: 0, last_head: null, conv: null, title: null,
      plan_revision: 0, reason: null, source_seq: null, origin_call: null,
    });
    await db.close();
  });
});

test("migration 18 adds the quota wait columns to a v16 task", async () => {
  await withTempDb(async (path) => {
    const legacy = new Database(path, { create: true });
    for (const migration of MIGRATIONS) {
      if (migration.version > 16) continue;
      for (const statement of migration.statements) legacy.exec(statement);
    }
    legacy.exec("PRAGMA user_version = 16");
    legacy.exec(`INSERT INTO ha_tasks
      (id, project, request_key, objective, constraints, acceptance, state, created_at)
      VALUES ('t-v16', 'demo', 'k-v16', 'keep this objective', '[]', '[]', 'running', 1)`);
    legacy.close();

    const db = await openDb(path);
    expect(await db.database.get("PRAGMA user_version")).toEqual({ user_version: 43 });
    // The wait columns default to "not parked" and "never waited".
    expect(
      await db.database.get("SELECT resume_at, quota_waits FROM ha_tasks WHERE id = 't-v16'"),
    ).toEqual({ resume_at: null, quota_waits: 0 });
    const columns = await db.database.all<{ name: string; type: string; notnull: number }>(
      "PRAGMA table_info(ha_tasks)",
    );
    expect(columns.find((column) => column.name === "resume_at")).toMatchObject({ type: "INTEGER", notnull: 0 });
    expect(columns.find((column) => column.name === "quota_waits")).toMatchObject({ type: "INTEGER", notnull: 1 });
    await db.close();
  });
});

test("migration 14 adds started_via to ha_tasks and defaults it to the scheduler", async () => {
  await withTempDb(async (path) => {
    const db = await openDb(path);
    // A row the way every writer before s-night-2 left it: no channel recorded.
    await db.database.run(
      `INSERT INTO ha_tasks (id, project, request_key, objective, constraints, acceptance, state, created_at)
       VALUES ('t-14', 'demo', 'k-14', 'an older task', '[]', '[]', 'completed', 1_800_000_000_000)`,
    );
    expect(await db.database.get("SELECT started_via FROM ha_tasks WHERE id = ?", "t-14")).toEqual({
      started_via: "scheduler",
    });
    await db.close();
  });
});

test("migration 15 upgrades a v14 task with goal defaults and keeps its data", async () => {
  await withTempDb(async (path) => {
    const legacy = new Database(path, { create: true });
    for (const migration of MIGRATIONS) {
      if (migration.version > 14) continue;
      for (const statement of migration.statements) legacy.exec(statement);
    }
    legacy.exec("PRAGMA user_version = 14");
    legacy.exec(`INSERT INTO ha_tasks
      (id, project, request_key, objective, constraints, acceptance, state, created_at)
      VALUES ('t-v14', 'demo', 'k-v14', 'keep this objective', '[]', '[]', 'running', 1)`);
    legacy.close();

    const db = await openDb(path);
    expect(await db.database.get("PRAGMA user_version")).toEqual({ user_version: 43 });
    expect(await db.database.get(
      "SELECT objective, state, goal_rounds_max, goal_round, goal_failure_digest FROM ha_tasks WHERE id = 't-v14'",
    )).toEqual({
      objective: "keep this objective", state: "running", goal_rounds_max: null, goal_round: 0, goal_failure_digest: null,
    });
    const columns = await db.database.all<{ name: string; type: string; notnull: number }>("PRAGMA table_info(ha_tasks)");
    expect(columns.find((column) => column.name === "goal_rounds_max")).toMatchObject({ type: "INTEGER", notnull: 0 });
    expect(columns.find((column) => column.name === "goal_round")).toMatchObject({ type: "INTEGER", notnull: 1 });
    expect(columns.find((column) => column.name === "goal_failure_digest")).toMatchObject({ type: "TEXT", notnull: 0 });
    await db.database.run("UPDATE ha_tasks SET goal_rounds_max = 3, goal_round = 1, goal_failure_digest = 'digest'");
    await db.close();
    const reopened = await openDb(path);
    expect(await reopened.database.get("SELECT goal_rounds_max, goal_round, goal_failure_digest FROM ha_tasks"))
      .toEqual({ goal_rounds_max: 3, goal_round: 1, goal_failure_digest: "digest" });
    await reopened.close();
  });
});

test("migration 17 preserves v16 reminders and adds disabled routine defaults", async () => {
  await withTempDb(async (path) => {
    const legacy = new Database(path, { create: true });
    for (const migration of MIGRATIONS) {
      if (migration.version > 16) continue;
      for (const statement of migration.statements) legacy.exec(statement);
    }
    legacy.exec("PRAGMA user_version = 16");
    legacy.exec(`INSERT INTO ha_reminders (id, text, due_at, created_at, repeat, repeat_time)
      VALUES ('old', 'keep me', 1, 0, 'daily', '14:00')`);
    legacy.close();
    const db = await openDb(path);
    expect(await db.database.get("SELECT text, repeat, kind, task_json, enabled, last_head FROM ha_reminders"))
      .toEqual({ text: "keep me", repeat: "daily", kind: "say", task_json: null, enabled: 0, last_head: null });
    await db.database.run("UPDATE ha_reminders SET kind = 'task', task_json = ?, enabled = 1, last_head = 'head-a'",
      JSON.stringify({ project: "demo", objective: "review", gate: "new_commits" }));
    await db.close();
    const reopened = await openDb(path);
    expect(await reopened.database.get("SELECT kind, enabled, last_head FROM ha_reminders"))
      .toEqual({ kind: "task", enabled: 1, last_head: "head-a" });
    await reopened.close();
  });
});

test("migration 20 adds a nullable title to ha_tasks and keeps a v19 task's data", async () => {
  await withTempDb(async (path) => {
    const legacy = new Database(path, { create: true });
    for (const migration of MIGRATIONS) {
      if (migration.version > 19) continue;
      for (const statement of migration.statements) legacy.exec(statement);
    }
    legacy.exec("PRAGMA user_version = 19");
    legacy.exec(`INSERT INTO ha_tasks
      (id, project, request_key, objective, constraints, acceptance, state, created_at)
      VALUES ('t-v19', 'demo', 'k-v19', 'keep this objective', '[]', '[]', 'running', 1)`);
    legacy.close();

    const db = await openDb(path);
    expect(await db.database.get("PRAGMA user_version")).toEqual({ user_version: 43 });
    expect(await db.database.get("SELECT objective, title FROM ha_tasks WHERE id = 't-v19'")).toEqual({
      objective: "keep this objective",
      title: null,
    });
    const columns = await db.database.all<{ name: string; type: string; notnull: number }>("PRAGMA table_info(ha_tasks)");
    expect(columns.find((column) => column.name === "title")).toMatchObject({ type: "TEXT", notnull: 0 });
    await db.close();
  });
});

test("migration 22 adds the one-row ha_wake table to a v21 database", async () => {
  await withTempDb(async (path) => {
    const legacy = new Database(path, { create: true });
    for (const migration of MIGRATIONS) {
      if (migration.version > 21) continue;
      for (const statement of migration.statements) legacy.exec(statement);
    }
    legacy.exec("PRAGMA user_version = 21");
    legacy.close();

    const db = await openDb(path);
    expect(await db.database.get("PRAGMA user_version")).toEqual({ user_version: 43 });
    await db.database.run("INSERT INTO ha_wake (id, last_wake_at) VALUES (1, 5)");
    expect(await db.database.get("SELECT last_wake_at FROM ha_wake")).toEqual({ last_wake_at: 5 });
    await expect(db.database.run("INSERT INTO ha_wake (id, last_wake_at) VALUES (2, 6)")).rejects.toThrow();
    await db.close();
  });
});

test("migration 26 adds conv to ha_reminders, null until a reminder names a conversation (k-reminderto-1)", async () => {
  await withTempDb(async (path) => {
    const legacy = new Database(path, { create: true });
    for (const migration of MIGRATIONS) {
      if (migration.version > 25) continue;
      for (const statement of migration.statements) legacy.exec(statement);
    }
    legacy.exec("PRAGMA user_version = 25");
    legacy.exec(
      "INSERT INTO ha_reminders (id, text, due_at, created_at, repeat) VALUES ('rem-v25', 'call mom', 1, 0, 'daily')",
    );
    legacy.close();

    const db = await openDb(path);
    expect(await db.database.get("PRAGMA user_version")).toEqual({ user_version: 43 });
    // The old row keeps its data and names no conversation until the tool writes one.
    expect(await db.database.get("SELECT text, repeat, conv FROM ha_reminders")).toEqual({
      text: "call mom", repeat: "daily", conv: null,
    });
    const columns = await db.database.all<{ name: string; type: string; notnull: number }>("PRAGMA table_info(ha_reminders)");
    expect(columns.find((column) => column.name === "conv")).toMatchObject({ type: "TEXT", notnull: 0 });
    await db.database.run("UPDATE ha_reminders SET conv = 'device'");
    await db.close();
    const reopened = await openDb(path);
    expect(await reopened.database.get("SELECT conv FROM ha_reminders")).toEqual({ conv: "device" });
    await reopened.close();
  });
});

test("migration 27 creates ha_idle keyed by conversation (k-idle-1)", async () => {
  await withTempDb(async (path) => {
    const legacy = new Database(path, { create: true });
    for (const migration of MIGRATIONS) {
      if (migration.version > 26) continue;
      for (const statement of migration.statements) legacy.exec(statement);
    }
    legacy.exec("PRAGMA user_version = 26");
    legacy.close();

    const db = await openDb(path);
    expect(await db.database.get("PRAGMA user_version")).toEqual({ user_version: 43 });
    const columns = await db.database.all<{ name: string; type: string; notnull: number; pk: number }>(
      "PRAGMA table_info(ha_idle)",
    );
    expect(columns).toEqual([
      { cid: 0, name: "conv", type: "TEXT", notnull: 0, dflt_value: null, pk: 1 } as never,
      { cid: 1, name: "seq", type: "INTEGER", notnull: 1, dflt_value: null, pk: 0 } as never,
    ]);
    await db.database.run("INSERT INTO ha_idle (conv, seq) VALUES ('telegram', 42)");
    await expect(db.database.run("INSERT INTO ha_idle (conv, seq) VALUES ('telegram', 43)")).rejects.toThrow();
    await db.database.run("UPDATE ha_idle SET seq = 43 WHERE conv = 'telegram'");
    expect(await db.database.get("SELECT conv, seq FROM ha_idle WHERE conv = 'telegram'")).toEqual({
      conv: "telegram", seq: 43,
    });
    await db.close();
  });
});

// Purpose: upgrading from version 27 creates ha_tg_sent keyed by message_id with seq and optional task.
test("migration 28 creates ha_tg_sent keyed by message_id (k-tgreplyto-1)", async () => {
  await withTempDb(async (path) => {
    const legacy = new Database(path, { create: true });
    for (const migration of MIGRATIONS) {
      if (migration.version > 27) continue;
      for (const statement of migration.statements) legacy.exec(statement);
    }
    legacy.exec("PRAGMA user_version = 27");
    legacy.close();

    const db = await openDb(path);
    expect(await db.database.get("PRAGMA user_version")).toEqual({ user_version: 43 });
    const columns = await db.database.all<{ name: string; type: string; notnull: number; pk: number }>(
      "PRAGMA table_info(ha_tg_sent)",
    );
    expect(columns).toEqual([
      { cid: 0, name: "message_id", type: "INTEGER", notnull: 0, dflt_value: null, pk: 1 } as never,
      { cid: 1, name: "seq", type: "INTEGER", notnull: 1, dflt_value: null, pk: 0 } as never,
      { cid: 2, name: "task", type: "TEXT", notnull: 0, dflt_value: null, pk: 0 } as never,
    ]);
    await db.database.run("INSERT INTO ha_tg_sent (message_id, seq, task) VALUES (101, 5, 't-1')");
    expect(await db.database.get("SELECT message_id, seq, task FROM ha_tg_sent WHERE message_id = 101")).toEqual({
      message_id: 101, seq: 5, task: "t-1",
    });
    await db.close();
  });
});

// Purpose: upgrading from version 28 creates ha_held_commands keyed by conversation.
test("migration 29 creates ha_held_commands keyed by conv (k-heldcmd-1)", async () => {
  await withTempDb(async (path) => {
    const legacy = new Database(path, { create: true });
    for (const migration of MIGRATIONS) {
      if (migration.version > 28) continue;
      for (const statement of migration.statements) legacy.exec(statement);
    }
    legacy.exec("PRAGMA user_version = 28");
    legacy.close();

    const db = await openDb(path);
    expect(await db.database.get("PRAGMA user_version")).toEqual({ user_version: 43 });
    const columns = await db.database.all<{ name: string; type: string; notnull: number; pk: number }>(
      "PRAGMA table_info(ha_held_commands)",
    );
    expect(columns).toEqual([
      { cid: 0, name: "conv", type: "TEXT", notnull: 0, dflt_value: null, pk: 1 } as never,
      { cid: 1, name: "verb", type: "TEXT", notnull: 1, dflt_value: null, pk: 0 } as never,
      { cid: 2, name: "args", type: "TEXT", notnull: 1, dflt_value: null, pk: 0 } as never,
      { cid: 3, name: "candidates", type: "TEXT", notnull: 1, dflt_value: null, pk: 0 } as never,
      { cid: 4, name: "offered_seq", type: "INTEGER", notnull: 1, dflt_value: null, pk: 0 } as never,
      { cid: 5, name: "chosen", type: "INTEGER", notnull: 0, dflt_value: null, pk: 0 } as never,
      { cid: 6, name: "chosen_seq", type: "INTEGER", notnull: 0, dflt_value: null, pk: 0 } as never,
    ]);
    await db.database.run(
      "INSERT INTO ha_held_commands (conv, verb, args, candidates, offered_seq) VALUES ('telegram', 'cancel', '{}', '[]', 5)",
    );
    expect(await db.database.get("SELECT conv, offered_seq, chosen FROM ha_held_commands WHERE conv = 'telegram'")).toEqual({
      conv: "telegram", offered_seq: 5, chosen: null,
    });
    await db.close();
  });
});

// Purpose: upgrading from version 29 adds next_at, set_in and note to ha_wake and preserves last_wake_at.
test("migration 30 adds next_at, set_in and note to ha_wake (k-wakenext-1)", async () => {
  await withTempDb(async (path) => {
    const legacy = new Database(path, { create: true });
    for (const migration of MIGRATIONS) {
      if (migration.version > 29) continue;
      for (const statement of migration.statements) legacy.exec(statement);
    }
    legacy.exec("PRAGMA user_version = 29");
    legacy.query("INSERT INTO ha_wake (id, last_wake_at) VALUES (1, ?)").run(1_800_000_000_000);
    legacy.close();

    const db = await openDb(path);
    expect(await db.database.get("PRAGMA user_version")).toEqual({ user_version: 43 });
    const columns = await db.database.all<{ name: string; type: string; notnull: number; pk: number }>(
      "PRAGMA table_info(ha_wake)",
    );
    expect(columns).toEqual([
      { cid: 0, name: "id", type: "INTEGER", notnull: 0, dflt_value: null, pk: 1 } as never,
      { cid: 1, name: "last_wake_at", type: "INTEGER", notnull: 1, dflt_value: null, pk: 0 } as never,
      { cid: 2, name: "next_at", type: "INTEGER", notnull: 0, dflt_value: null, pk: 0 } as never,
      { cid: 3, name: "set_in", type: "INTEGER", notnull: 0, dflt_value: null, pk: 0 } as never,
      { cid: 4, name: "note", type: "TEXT", notnull: 0, dflt_value: null, pk: 0 } as never,
    ]);
    expect(await db.database.get("SELECT id, last_wake_at, next_at, set_in, note FROM ha_wake WHERE id = 1")).toEqual({
      id: 1, last_wake_at: 1_800_000_000_000, next_at: null, set_in: null, note: null,
    });
    await db.close();
  });
});

test("migration 31 creates ha_threads with no channel column and keeps a v30 database's rows (k-thread-1)", async () => {
  await withTempDb(async (path) => {
    const legacy = new Database(path, { create: true });
    for (const migration of MIGRATIONS) {
      if (migration.version > 30) continue;
      for (const statement of migration.statements) legacy.exec(statement);
    }
    legacy.exec("PRAGMA user_version = 30");
    legacy.query("INSERT INTO ha_wake (id, last_wake_at) VALUES (1, ?)").run(1_800_000_000_000);
    legacy.close();

    const db = await openDb(path);
    expect(await db.database.get("PRAGMA user_version")).toEqual({ user_version: 43 });
    expect(await db.database.all("PRAGMA table_info(ha_threads)")).toEqual([
      { cid: 0, name: "id", type: "INTEGER", notnull: 0, dflt_value: null, pk: 1 },
      { cid: 1, name: "name", type: "TEXT", notnull: 1, dflt_value: null, pk: 0 },
      { cid: 2, name: "created_at", type: "INTEGER", notnull: 1, dflt_value: null, pk: 0 },
    ]);
    expect(await db.database.get("SELECT last_wake_at FROM ha_wake WHERE id = 1")).toEqual({ last_wake_at: 1_800_000_000_000 });
    await db.close();
  });
});

test("migration 32 creates ha_thread_topics beside an unchanged ha_threads and keeps a v31 database's threads (k-tgtopic-1)", async () => {
  await withTempDb(async (path) => {
    const legacy = new Database(path, { create: true });
    for (const migration of MIGRATIONS) {
      if (migration.version > 31) continue;
      for (const statement of migration.statements) legacy.exec(statement);
    }
    legacy.exec("PRAGMA user_version = 31");
    legacy.query("INSERT INTO ha_threads (name, created_at) VALUES (?, ?)").run("法语", 1_800_000_000_000);
    legacy.close();

    const db = await openDb(path);
    expect(await db.database.get("PRAGMA user_version")).toEqual({ user_version: 43 });
    expect(await db.database.all("PRAGMA table_info(ha_thread_topics)")).toEqual([
      { cid: 0, name: "thread_id", type: "INTEGER", notnull: 0, dflt_value: null, pk: 1 },
      { cid: 1, name: "topic", type: "INTEGER", notnull: 1, dflt_value: null, pk: 0 },
      { cid: 2, name: "gone_at", type: "INTEGER", notnull: 0, dflt_value: null, pk: 0 },
    ]);
    expect((await db.database.all<{ name: string }>("PRAGMA table_info(ha_threads)")).map((column) => column.name)).toEqual(["id", "name", "created_at"]);
    expect(await db.database.get("SELECT id, name FROM ha_threads")).toEqual({ id: 1, name: "法语" });
    await db.close();
  });
});

test("migration 35 moves every thread conversation and a note's to from thread:<name> to thread:id:<n>, and changes nothing else (k-spaceid-1)", async () => {
  // Purpose: prove the key change reaches the six conversation columns and the note payload, keeps every other byte, and leaves a conversation that names no thread as it is.
  await withTempDb(async (path) => {
    const legacy = new Database(path, { create: true });
    for (const migration of MIGRATIONS) {
      if (migration.version > 34) continue;
      for (const statement of migration.statements) legacy.exec(statement);
    }
    legacy.exec("PRAGMA user_version = 34");
    legacy.query("INSERT INTO ha_threads (id, name, created_at) VALUES (?, ?, ?)").run(3, "法语", 1);
    legacy.query("INSERT INTO ha_threads (id, name, created_at) VALUES (?, ?, ?)").run(7, "job interview-2", 2);
    const tables = ["ha_events", "ha_tasks", "ha_notifications", "ha_reminders", "ha_idle", "ha_held_commands"];
    // Each conversation goes into every table: the two threads, a thread name no row has, and two fixed conversations.
    const convs = ["thread:法语", "thread:job interview-2", "thread:旧", "telegram", "chat"];
    let unique = 0;
    for (const table of tables) {
      const columns = legacy.query<{ name: string; type: string; notnull: number; dflt_value: unknown; pk: number }, []>(`PRAGMA table_info(${table})`).all();
      const filled = columns.filter((column) => column.name !== "conv" && ((column.notnull === 1 && column.dflt_value === null) || (column.pk === 1 && column.type === "TEXT")));
      for (const conv of convs) {
        const values = filled.map((column) => (column.name === "payload" ? "{}" : column.type === "TEXT" ? `${column.name}-${++unique}` : ++unique));
        legacy.query(`INSERT INTO ${table} (${[...filled.map((column) => column.name), "conv"].join(", ")}) VALUES (${[...filled, 0].map(() => "?").join(", ")})`)
          .run(...values, conv);
      }
    }
    const notes = [
      { kind: "note", conv: "telegram", payload: JSON.stringify({ to: "thread:法语", text: "记得复习 thread:法语", row: "note-1" }) },
      { kind: "note", conv: "thread:法语", payload: JSON.stringify({ to: "thread:旧", text: "x", row: "note-2" }) },
      { kind: "note", conv: "chat", payload: JSON.stringify({ to: "self", text: "y", row: "note-3" }) },
      { kind: "owner_said", conv: "telegram", payload: JSON.stringify({ to: "thread:法语", text: "not a note" }) },
    ];
    for (const note of notes) legacy.query("INSERT INTO ha_events (at, kind, conv, payload) VALUES (1, ?, ?, ?)").run(note.kind, note.conv, note.payload);
    const read = (database: Database) => Object.fromEntries(tables.map((table) => [table, database.query(`SELECT * FROM ${table} ORDER BY rowid`).all()]));
    const before = read(legacy);
    legacy.close();

    const db = await openDb(path);
    expect(await db.database.get("PRAGMA user_version")).toEqual({ user_version: 43 });
    await db.close();
    const after = new Database(path);
    const moved = read(after);
    after.close();
    const key: Record<string, string> = { "thread:法语": "thread:id:3", "thread:job interview-2": "thread:id:7" };
    const expected = Object.fromEntries(Object.entries(before).map(([table, rows]) => [table, (rows as Record<string, unknown>[]).map((row) => {
      const conv = typeof row.conv === "string" ? key[row.conv] ?? row.conv : row.conv;
      const payload = row.kind === "note" && typeof row.payload === "string" ? JSON.parse(row.payload) as { to: string } : undefined;
      return {
        ...row,
        conv,
        // Migration 37 (evo-c1) adds its columns to ha_reminders with these defaults.
        ...(table === "ha_reminders" ? { plan_revision: 0, reason: null, source_seq: null, origin_call: null } : {}),
        // Migration 42 (k-taskcap-1) adds the active clock to ha_tasks: nothing banked, paused.
        ...(table === "ha_tasks" ? { active_ms: 0, active_since: null } : {}),
        ...(payload === undefined || key[payload.to] === undefined ? {} : { payload: JSON.stringify({ ...payload, to: key[payload.to] }) }),
      };
    })]));
    expect(moved).toEqual(expected);
    // The note's text, a non-note row and a name no thread has keep their words; the first note now names the key.
    const events = moved.ha_events as { kind: string; conv: string; payload: string }[];
    expect(events.find((row) => row.payload.includes("note-1"))?.payload).toBe(JSON.stringify({ to: "thread:id:3", text: "记得复习 thread:法语", row: "note-1" }));
    expect(events.find((row) => row.payload.includes("note-2"))).toMatchObject({ conv: "thread:id:3", payload: JSON.stringify({ to: "thread:旧", text: "x", row: "note-2" }) });
    expect(events.find((row) => row.kind === "owner_said")?.payload).toBe(JSON.stringify({ to: "thread:法语", text: "not a note" }));
    expect(events.filter((row) => row.conv === "thread:旧")).toHaveLength(1);
  });
});

test("migration 36 preserves v35 requests and binds each call and card only once", async () => {
  await withTempDb(async (path) => {
    const legacy = new Database(path, { create: true });
    for (const migration of MIGRATIONS) {
      if (migration.version > 35) break;
      for (const statement of migration.statements) legacy.exec(statement);
    }
    legacy.exec("PRAGMA user_version = 35");
    legacy.exec(`INSERT INTO ha_requests (id,task,kind,task_revision,action_digest,spoken_prompt,expires_at,created_at)
      VALUES ('a','t','approval',1,'a','Allow?',10,1), ('q','t','question',2,'q','Which?',20,2),
             ('other','t','question',3,'o','When?',30,3)`);
    legacy.close();
    const db = await openDb(path);
    expect(await db.database.all(`SELECT kind, spoken_prompt, ask_call_id, ask_use_seq, ask_delivery
      FROM ha_requests WHERE id IN ('a','q') ORDER BY id`)).toEqual([
      { kind: "approval", spoken_prompt: "Allow?", ask_call_id: null, ask_use_seq: null, ask_delivery: null },
      { kind: "question", spoken_prompt: "Which?", ask_call_id: null, ask_use_seq: null, ask_delivery: null },
    ]);
    await db.database.run("UPDATE ha_requests SET ask_use_seq = 4 WHERE id IN ('q','a')");
    await expect(db.database.run("UPDATE ha_requests SET ask_use_seq = 4 WHERE id = 'other'")).rejects.toThrow();
    await expect(db.database.run("UPDATE ha_requests SET ask_delivery = 'unknown'")).rejects.toThrow();
    await db.database.run("INSERT INTO ha_question_cards VALUES ('q',1,2,NULL)");
    await expect(db.database.run("INSERT INTO ha_question_cards VALUES ('other',1,2,NULL)")).rejects.toThrow();
    await db.close();
  });
});

// Purpose: migration 37 adds a space-bound routine's plan columns with legacy defaults, keeps every
// v36 routine and reminder, and binds one origin call to one task row only (evo-c1).
test("migration 37 adds plan columns with legacy defaults and binds one origin call once", async () => {
  await withTempDb(async (path) => {
    const legacy = new Database(path, { create: true });
    for (const migration of MIGRATIONS) {
      if (migration.version > 36) break;
      for (const statement of migration.statements) legacy.exec(statement);
    }
    legacy.exec("PRAGMA user_version = 36");
    legacy.query("INSERT INTO ha_threads (id, name, created_at) VALUES (7, 'Kitchen', 1)").run();
    legacy.query("INSERT INTO ha_events (at, kind, conv, payload) VALUES (1, 'owner_said', 'thread:id:7', '{}')").run();
    const seq = legacy.query<{ seq: number }, []>("SELECT last_insert_rowid() AS seq").get()!.seq;
    legacy.query(`INSERT INTO ha_reminders (id, text, due_at, status, created_at, kind, enabled)
      VALUES ('old-task', 'legacy routine', 100, 'pending', 1, 'task', 1),
             ('old-say', 'legacy reminder', 200, 'pending', 2, 'say', 0)`)
      .run();
    legacy.close();

    const db = await openDb(path);
    expect(await db.database.get("PRAGMA user_version")).toEqual({ user_version: 43 });
    expect(await db.database.all(
      "SELECT id, conv, plan_revision, reason, source_seq, origin_call FROM ha_reminders ORDER BY id",
    )).toEqual([
      { id: "old-say", conv: null, plan_revision: 0, reason: null, source_seq: null, origin_call: null },
      { id: "old-task", conv: null, plan_revision: 0, reason: null, source_seq: null, origin_call: null },
    ]);
    const columns = (await db.database.all<{ name: string }>("PRAGMA table_info(ha_reminders)")).map((column) => column.name);
    expect(columns.slice(-4)).toEqual(["plan_revision", "reason", "source_seq", "origin_call"]);
    const bound = `INSERT INTO ha_reminders
      (id, text, due_at, status, created_at, kind, enabled, conv, plan_revision, reason, source_seq, origin_call)
      VALUES (?, 'check the oven', 300, 'pending', 3, 'task', 1, 'thread:id:7', 1, 'owner asked', ?, '7:1')`;
    await db.database.run(bound, "sp-1", seq);
    // One origin call keeps one task routine; the same call id on a say row is outside the index.
    await expect(db.database.run(bound, "sp-2", seq)).rejects.toThrow();
    await db.database.run(
      `INSERT INTO ha_reminders (id, text, due_at, status, created_at, kind, conv, plan_revision, origin_call)
       VALUES ('say-1', 'say it', 400, 'pending', 4, 'say', NULL, 0, '7:1')`,
    );
    await db.close();
  });
});

// Purpose: migration 38 adds ha_wake_agenda and ha_proposals with urgency CHECK constraint while preserving v37 rows (k-proactive-1).
test("migration 38 creates ha_wake_agenda and ha_proposals and enforces proposal urgency values", async () => {
  await withTempDb(async (path) => {
    const legacy = new Database(path, { create: true });
    for (const migration of MIGRATIONS) {
      if (migration.version > 37) break;
      for (const statement of migration.statements) legacy.exec(statement);
    }
    legacy.exec("PRAGMA user_version = 37");
    legacy.query(
      "INSERT INTO ha_tasks (id, project, request_key, objective, constraints, acceptance, state, created_at) VALUES ('t-37', '', 'rk-37', 'obj', '[]', '[]', 'waiting_user', 100)",
    ).run();
    legacy.query(
      "INSERT INTO ha_requests (id, task, kind, task_revision, action_digest, spoken_prompt, expires_at, created_at) VALUES ('prop-37', 't-37', 'proposal', 1, 'dig', 'prompt', 200, 100)",
    ).run();
    legacy.close();

    const db = await openDb(path);
    expect(await db.database.get("PRAGMA user_version")).toEqual({ user_version: 43 });
    await db.database.run(
      "INSERT INTO ha_wake_agenda (slot, due_at, note, set_in, created_at) VALUES ('ci', 500, 'check build', 1, 100)",
    );
    await db.database.run(
      "INSERT INTO ha_proposals (request_id, task_id, title, summary, diff_preview, urgency, created_at) VALUES ('prop-37', 't-37', 'Title', 'Summary', '1 file', 'inbox', 100)",
    );
    await expect(
      db.database.run(
        "INSERT INTO ha_proposals (request_id, task_id, title, summary, diff_preview, urgency, created_at) VALUES ('prop-bad', 't-37', 'Title', 'Summary', '1 file', 'loud', 100)",
      ),
    ).rejects.toThrow();
    await db.close();
  });
});

// Purpose: migration 41 adds the search index tables to a v40 database, and its triggers keep the FTS5 table in step (k-ftssearch-1).
test("migration 41 creates the FTS5 search index whose triggers follow inserts, updates and deletes (k-ftssearch-1)", async () => {
  await withTempDb(async (path) => {
    const legacy = new Database(path, { create: true });
    for (const migration of MIGRATIONS) {
      if (migration.version > 40) break;
      for (const statement of migration.statements) legacy.exec(statement);
    }
    legacy.exec("PRAGMA user_version = 40");
    legacy.close();

    const db = await openDb(path);
    expect(await db.database.get("PRAGMA user_version")).toEqual({ user_version: 43 });
    const insert = "INSERT INTO ha_search_doc (source, path, line, scope, at, text, terms) VALUES ('file', 'home/memory/a.md', 1, 'shared', 1, ?, ?)";
    await db.database.run(insert, "学习法语", "学习 法语");
    const match = (term: string) => db.database.all<{ text: string }>(
      "SELECT d.text FROM ha_search JOIN ha_search_doc d ON d.id = ha_search.rowid WHERE ha_search MATCH ?", `"${term}"`);
    expect(await match("法语")).toEqual([{ text: "学习法语" }]);
    await db.database.run("UPDATE ha_search_doc SET text = 'launchctl', terms = 'launchctl'");
    expect(await match("法语")).toEqual([]);
    expect(await match("launchctl")).toEqual([{ text: "launchctl" }]);
    await db.database.run("DELETE FROM ha_search_doc");
    expect(await match("launchctl")).toEqual([]);
    await expect(db.database.run("INSERT INTO ha_search_doc (source, scope, at, text, terms) VALUES ('other', 'shared', 1, 'x', 'x')")).rejects.toThrow();
    await db.database.run("INSERT INTO ha_search_file (path, mtime_ms, size) VALUES ('home/memory/a.md', 1, 2)");
    await db.database.run("INSERT INTO ha_search_cursor (name, value) VALUES ('events', 7)");
    expect(await db.database.get("SELECT value FROM ha_search_cursor WHERE name = 'events'")).toEqual({ value: 7 });
    await db.close();
  });
});

// Purpose: migration 42 adds the task's active clock to a v41 task row: nothing banked, paused (k-taskcap-1).
test("migration 42 adds active_ms and active_since to a v41 task and keeps its data (k-taskcap-1)", async () => {
  await withTempDb(async (path) => {
    const legacy = new Database(path, { create: true });
    for (const migration of MIGRATIONS) {
      if (migration.version > 41) break;
      for (const statement of migration.statements) legacy.exec(statement);
    }
    legacy.exec(
      `INSERT INTO ha_tasks (id, project, request_key, objective, constraints, acceptance, state, revision,
         worktree_path, executor, timeout_at, created_at)
       VALUES ('t-41', 'demo', 'key-41', 'fix it', '[]', '[]', 'running', 3, '/tmp/t-41', 'pi', 5000, 1000)`,
    );
    legacy.exec("PRAGMA user_version = 41");
    legacy.close();

    const db = await openDb(path);
    expect(await db.database.get("PRAGMA user_version")).toEqual({ user_version: 43 });
    expect(await db.database.get("SELECT state, revision, timeout_at, active_ms, active_since FROM ha_tasks WHERE id = 't-41'"))
      .toEqual({ state: "running", revision: 3, timeout_at: 5000, active_ms: 0, active_since: null });
    const columns = await db.database.all<{ name: string; notnull: number; dflt_value: string | null }>(
      "SELECT name, \"notnull\", dflt_value FROM pragma_table_info('ha_tasks') WHERE name IN ('active_ms', 'active_since') ORDER BY name",
    );
    expect(columns).toEqual([
      { name: "active_ms", notnull: 1, dflt_value: "0" },
      { name: "active_since", notnull: 0, dflt_value: null },
    ]);
    await db.close();
  });
});
