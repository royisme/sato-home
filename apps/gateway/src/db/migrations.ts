/** The ha_* schema history, one entry per change (D5). Earlier entries live in migrations-archive.ts (Z2). */

import { EARLY_MIGRATIONS } from "./migrations-archive";

/** Each slice appends its own migration; PRAGMA user_version holds the newest applied one. */
export const MIGRATIONS = [
  ...EARLY_MIGRATIONS,
  {
    version: 26,
    // k-reminderto-1: a reminder names the conversation it is told in when it is due (`device` or
    // `telegram`). No CHECK: the tool's schema validates `to` at its boundary, once (D12).
    statements: [`ALTER TABLE ha_reminders ADD COLUMN conv TEXT`],
  },
  {
    version: 27,
    // k-idle-1: newest line of the conversation at the moment the last idle note for it was written.
    statements: [
      `CREATE TABLE ha_idle (conv TEXT PRIMARY KEY, seq INTEGER NOT NULL)`,
    ],
  },
  {
    version: 28,
    // k-tgreplyto-1: Telegram message ids sent by the bot, recorded against the journal row (`seq`) and optional task id.
    statements: [
      `CREATE TABLE ha_tg_sent (message_id INTEGER PRIMARY KEY, seq INTEGER NOT NULL, task TEXT)`,
    ],
  },
  {
    version: 29,
    // k-heldcmd-1: one held cancel or steer command per conversation waiting for the owner's number and confirmation.
    statements: [
      `CREATE TABLE ha_held_commands (conv TEXT PRIMARY KEY, verb TEXT NOT NULL, args TEXT NOT NULL, candidates TEXT NOT NULL, offered_seq INTEGER NOT NULL, chosen INTEGER, chosen_seq INTEGER)`,
    ],
  },
  {
    version: 30,
    // k-wakenext-1: the agent's next self-wake choice (`next_at` NULL means no timer wake, `set_in`
    // is the trigger seq of the turn of `self` that set it, `note` comes back in that wake).
    statements: [
      `ALTER TABLE ha_wake ADD COLUMN next_at INTEGER`,
      `ALTER TABLE ha_wake ADD COLUMN set_in INTEGER`,
      `ALTER TABLE ha_wake ADD COLUMN note TEXT`,
    ],
  },
  {
    version: 31,
    // k-thread-1: the agent's threads. A thread's conversation is `thread:<name>` and its conversation
    // id is `-(1000 + id)`. No column of any channel: a channel that can address a thread keeps that
    // address in a table of its own, so a later view of threads reads this table unchanged.
    statements: [
      `CREATE TABLE ha_threads (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL)`,
    ],
  },
  {
    version: 32,
    // k-tgtopic-1: Telegram's address of a thread, a private-chat topic id, in a table of the channel's
    // own so `ha_threads` stays channel-neutral. `gone_at` is when a send found the topic deleted; the
    // id stays, so the owner's next message in that topic clears it.
    statements: [
      `CREATE TABLE ha_thread_topics (thread_id INTEGER PRIMARY KEY REFERENCES ha_threads(id), topic INTEGER NOT NULL UNIQUE, gone_at INTEGER)`,
    ],
  },
  {
    version: 33,
    // k-rtntitle-1: the short name the agent gives a routine; NULL for a row kept before it and for every say reminder.
    statements: [`ALTER TABLE ha_reminders ADD COLUMN title TEXT`],
  },
  {
    version: 34,
    // k-hop-1: the count of the chain a row belongs to (the chain cap, section 2a Guards).
    statements: [
      `ALTER TABLE ha_notifications ADD COLUMN hop INTEGER NOT NULL DEFAULT 0`,
      `ALTER TABLE ha_tasks ADD COLUMN hop INTEGER NOT NULL DEFAULT 0`,
    ],
  },
  {
    version: 35,
    // k-spaceid-1: a space's id apart from its name. A thread's conversation was `thread:<name>`; it becomes the key
    // `thread:id:<n>` from its `ha_threads` row id, in every column that names a conversation and in the `to` of every
    // note row's payload, so a rename changes only `ha_threads.name`. A conversation that names no thread stays as it is.
    // The migration runs in one transaction (`db/open.ts`).
    statements: [
      `UPDATE ha_events SET conv = (SELECT 'thread:id:' || id FROM ha_threads WHERE 'thread:' || name = ha_events.conv)
        WHERE conv IN (SELECT 'thread:' || name FROM ha_threads)`,
      `UPDATE ha_tasks SET conv = (SELECT 'thread:id:' || id FROM ha_threads WHERE 'thread:' || name = ha_tasks.conv)
        WHERE conv IN (SELECT 'thread:' || name FROM ha_threads)`,
      `UPDATE ha_notifications SET conv = (SELECT 'thread:id:' || id FROM ha_threads WHERE 'thread:' || name = ha_notifications.conv)
        WHERE conv IN (SELECT 'thread:' || name FROM ha_threads)`,
      `UPDATE ha_reminders SET conv = (SELECT 'thread:id:' || id FROM ha_threads WHERE 'thread:' || name = ha_reminders.conv)
        WHERE conv IN (SELECT 'thread:' || name FROM ha_threads)`,
      `UPDATE ha_idle SET conv = (SELECT 'thread:id:' || id FROM ha_threads WHERE 'thread:' || name = ha_idle.conv)
        WHERE conv IN (SELECT 'thread:' || name FROM ha_threads)`,
      `UPDATE ha_held_commands SET conv = (SELECT 'thread:id:' || id FROM ha_threads WHERE 'thread:' || name = ha_held_commands.conv)
        WHERE conv IN (SELECT 'thread:' || name FROM ha_threads)`,
      `UPDATE ha_events SET payload = json_set(payload, '$.to',
          (SELECT 'thread:id:' || id FROM ha_threads WHERE 'thread:' || name = json_extract(ha_events.payload, '$.to')))
        WHERE kind = 'note' AND json_extract(payload, '$.to') IN (SELECT 'thread:' || name FROM ha_threads)`,
    ],
  },
  {
    version: 36,
    // evo-0b: bind each question to its executor call and track delivery and open Telegram cards.
    statements: [
      `ALTER TABLE ha_requests ADD COLUMN ask_call_id TEXT`,
      `ALTER TABLE ha_requests ADD COLUMN ask_use_seq INTEGER`,
      `ALTER TABLE ha_requests ADD COLUMN ask_delivery TEXT
        CHECK(ask_delivery IN ('ready','sending','recorded','uncertain','abandoned'))`,
      `CREATE UNIQUE INDEX ha_question_use ON ha_requests(task, ask_use_seq)
        WHERE kind = 'question' AND ask_use_seq IS NOT NULL`,
      `CREATE INDEX ha_question_open ON ha_requests(task, status, created_at) WHERE kind = 'question'`,
      `CREATE TABLE ha_question_cards (
        request_id TEXT NOT NULL REFERENCES ha_requests(id),
        chat_id INTEGER NOT NULL,
        message_id INTEGER NOT NULL,
        closed_at INTEGER,
        PRIMARY KEY (chat_id, message_id)
      )`,
      `CREATE INDEX ha_question_cards_open ON ha_question_cards(request_id) WHERE closed_at IS NULL`,
    ],
  },
  {
    version: 37,
    // evo-c1: a space-bound routine's plan version, its agent-written reason, the turn that kept it
    // (`source_seq`) and the call that kept it (`origin_call`, the idempotency key a rerun replays).
    // The binding itself reuses `ha_reminders.conv`, which holds the stable `thread:id:<n>` key
    // (NULL for a global or legacy routine); NULL `origin_call` rows are outside the unique index.
    statements: [
      `ALTER TABLE ha_reminders ADD COLUMN plan_revision INTEGER NOT NULL DEFAULT 0`,
      `ALTER TABLE ha_reminders ADD COLUMN reason TEXT`,
      `ALTER TABLE ha_reminders ADD COLUMN source_seq INTEGER REFERENCES ha_events(seq)`,
      `ALTER TABLE ha_reminders ADD COLUMN origin_call TEXT`,
      `CREATE UNIQUE INDEX ha_routine_origin ON ha_reminders(origin_call)
        WHERE kind = 'task' AND origin_call IS NOT NULL`,
      `CREATE INDEX ha_space_routines ON ha_reminders(conv, status, due_at) WHERE kind = 'task'`,
    ],
  },
  {
    version: 38,
    // k-proactive-1: multi-slot preemption-safe wake agenda items for `self`, and durable cross-day
    // proposal cards backed by isolated staging directories or git worktrees.
    statements: [
      `CREATE TABLE ha_wake_agenda (
        slot TEXT PRIMARY KEY,
        due_at INTEGER NOT NULL,
        note TEXT,
        set_in INTEGER,
        created_at INTEGER NOT NULL
      )`,
      `CREATE INDEX ha_wake_agenda_due ON ha_wake_agenda(due_at)`,
      `CREATE TABLE ha_proposals (
        request_id TEXT PRIMARY KEY REFERENCES ha_requests(id),
        task_id TEXT NOT NULL REFERENCES ha_tasks(id),
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        diff_preview TEXT NOT NULL,
        staging_dir TEXT,
        target_dir TEXT,
        apply_argv TEXT,
        urgency TEXT NOT NULL CHECK(urgency IN ('ambient','inbox','interrupt')),
        applied_result TEXT,
        created_at INTEGER NOT NULL
      )`,
      `CREATE INDEX ha_proposals_task ON ha_proposals(task_id)`,
    ],
  },
  {
    version: 39,
    // k-libuse-1: one row per read, write, run or removal of a file of the agent's library
    // (agent/library-use.ts); the one-time backfill from ha_task_events runs at start-up, not here.
    statements: [
      `CREATE TABLE IF NOT EXISTS ha_library_use (
        id   INTEGER PRIMARY KEY,
        at   INTEGER NOT NULL,
        path TEXT    NOT NULL,
        op   TEXT    NOT NULL CHECK (op IN ('read', 'write', 'run', 'remove')),
        by   TEXT    NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS ha_library_use_path ON ha_library_use (path, at)`,
    ],
  },
  {
    version: 40,
    // k-frictionfacts-1: one row per ask or deny a guard made (agent/friction-facts.ts), holding the rule and
    // the command head only, never the command text; and one row per friction note sent to `self`, so a
    // restart never sends the same note twice.
    statements: [
      `CREATE TABLE ha_guard_events (
        id       INTEGER PRIMARY KEY,
        at       INTEGER NOT NULL,
        source   TEXT    NOT NULL,
        decision TEXT    NOT NULL CHECK (decision IN ('ask', 'deny')),
        rule     TEXT    NOT NULL,
        head     TEXT    NOT NULL,
        task     TEXT
      )`,
      `CREATE INDEX ha_guard_events_at ON ha_guard_events (at)`,
      `CREATE TABLE ha_friction_notes (
        kind     TEXT    NOT NULL,
        key      TEXT    NOT NULL,
        first_at INTEGER NOT NULL,
        last_at  INTEGER NOT NULL,
        PRIMARY KEY (kind, key)
      )`,
    ],
  },
  {
    version: 41,
    // k-ftssearch-1: the host's read-only search index for memory_search (agent/search-index.ts). One row per indexed
    // line, journal line, task text or old turn; `terms` holds the text pre-tokenized by tokenize() (Intl.Segmenter),
    // so the unicode61 tokenizer matches 2-character Chinese words. `ha_search` is an external-content FTS5 table kept
    // in step by the three triggers; `ha_search_file` holds the stat of each indexed file and `ha_search_cursor` the
    // last row read of each SQLite source.
    statements: [
      `CREATE TABLE ha_search_doc (
        id         INTEGER PRIMARY KEY,
        source     TEXT    NOT NULL CHECK (source IN ('file', 'line', 'task', 'entry')),
        path       TEXT,
        line       INTEGER,
        conv       TEXT,
        seq        INTEGER,
        task       TEXT,
        scope      TEXT    NOT NULL,
        at         INTEGER NOT NULL,
        event_date TEXT,
        archived   INTEGER NOT NULL DEFAULT 0,
        text       TEXT    NOT NULL,
        terms      TEXT    NOT NULL
      )`,
      `CREATE INDEX ha_search_doc_path ON ha_search_doc (path)`,
      `CREATE INDEX ha_search_doc_scope ON ha_search_doc (scope, at)`,
      `CREATE VIRTUAL TABLE ha_search USING fts5 (terms, content = 'ha_search_doc', content_rowid = 'id', tokenize = 'unicode61 remove_diacritics 2')`,
      `CREATE TRIGGER ha_search_doc_ai AFTER INSERT ON ha_search_doc BEGIN
        INSERT INTO ha_search (rowid, terms) VALUES (new.id, new.terms);
      END`,
      `CREATE TRIGGER ha_search_doc_ad AFTER DELETE ON ha_search_doc BEGIN
        INSERT INTO ha_search (ha_search, rowid, terms) VALUES ('delete', old.id, old.terms);
      END`,
      `CREATE TRIGGER ha_search_doc_au AFTER UPDATE ON ha_search_doc BEGIN
        INSERT INTO ha_search (ha_search, rowid, terms) VALUES ('delete', old.id, old.terms);
        INSERT INTO ha_search (rowid, terms) VALUES (new.id, new.terms);
      END`,
      `CREATE TABLE ha_search_file (path TEXT PRIMARY KEY, mtime_ms INTEGER NOT NULL, size INTEGER NOT NULL)`,
      `CREATE TABLE ha_search_cursor (name TEXT PRIMARY KEY, value INTEGER NOT NULL)`,
    ],
  },
  {
    version: 42,
    // k-taskcap-1: the task's active execution clock (agent/active-clock.ts). `active_ms` is the running time
    // already banked; `active_since` is the epoch ms the current running spell began, NULL while the task waits
    // for the owner, is parked or is over. The one-hour time cap counts this clock, not wall-clock time.
    statements: [
      "ALTER TABLE ha_tasks ADD COLUMN active_ms INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE ha_tasks ADD COLUMN active_since INTEGER",
    ],
  },
  {
    version: 43,
    // k-bench-1: Workbench requests and measurements live apart from the conversation journal.
    statements: [
      `CREATE TABLE ha_bench (id TEXT PRIMARY KEY, at INTEGER NOT NULL, request TEXT NOT NULL, runs TEXT NOT NULL, ended_at INTEGER)`,
    ],
  },
] as const;
