// Historical ha_* schema migrations v1 to v25 (D5), split from migrations.ts to stay under the 500-line cap (Z2).
// Every applied entry is kept verbatim; new migrations append to MIGRATIONS in migrations.ts.

export const EARLY_MIGRATIONS = [
  {
    version: 1,
    statements: [
      `CREATE TABLE ha_utterances (
        id INTEGER PRIMARY KEY,
        generation INTEGER NOT NULL,
        reply_text TEXT NOT NULL,
        heard_chars INTEGER NOT NULL DEFAULT 0
      )`,
      `CREATE TABLE ha_voice_ledger (
        day TEXT PRIMARY KEY,
        stt_seconds REAL NOT NULL DEFAULT 0,
        tts_characters INTEGER NOT NULL DEFAULT 0,
        llm_input_tokens INTEGER NOT NULL DEFAULT 0,
        llm_output_tokens INTEGER NOT NULL DEFAULT 0,
        llm_cost_usd REAL NOT NULL DEFAULT 0
      )`,
    ],
  },
  {
    version: 2,
    // TTS is billed per UTF-8 byte, not per character; the rename keeps the old rows readable.
    statements: [`ALTER TABLE ha_voice_ledger RENAME COLUMN tts_characters TO tts_bytes`],
  },
  {
    version: 3,
    // One row per task and one row per executor event (docs/phase-1.md section 3). `late` marks an
    // event that arrived after the task was terminal or cancelling.
    statements: [
      `CREATE TABLE ha_tasks (
        id TEXT PRIMARY KEY,
        project TEXT NOT NULL,
        request_key TEXT NOT NULL UNIQUE,
        objective TEXT NOT NULL,
        constraints TEXT NOT NULL,
        acceptance TEXT NOT NULL,
        state TEXT NOT NULL,
        acceptance_state TEXT NOT NULL DEFAULT 'unverified',
        revision INTEGER NOT NULL DEFAULT 0,
        worktree_path TEXT,
        base_commit TEXT,
        head_commit TEXT,
        claude_session_id TEXT,
        executor_pid INTEGER,
        executor_pgid INTEGER,
        executor_pid_start TEXT,
        in_flight_tool_seq INTEGER,
        last_evidence_text TEXT,
        last_evidence_at INTEGER,
        verification_json TEXT,
        timeout_at INTEGER,
        created_at INTEGER NOT NULL
      )`,
      `CREATE TABLE ha_task_events (
        task TEXT NOT NULL,
        seq INTEGER NOT NULL,
        kind TEXT NOT NULL,
        payload TEXT NOT NULL,
        late INTEGER NOT NULL DEFAULT 0,
        request_key TEXT,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (task, seq)
      )`,
    ],
  },
  {
    version: 4,
    // One row per question the executor parks: an approval, or the time cap of m2-e. The digest
    // binds the owner's "yes" to this tool call and this revision (architecture 8).
    statements: [
      `CREATE TABLE ha_requests (
        id TEXT PRIMARY KEY,
        task TEXT NOT NULL,
        kind TEXT NOT NULL,
        task_revision INTEGER NOT NULL,
        tool TEXT,
        input_redacted TEXT,
        action_digest TEXT NOT NULL,
        spoken_prompt TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        answered_at INTEGER
      )`,
    ],
  },
  {
    version: 5,
    // What the owner can open and what is worth telling them (docs/phase-1.md sections 2 and 3).
    // An artifact id is spoken ("preview"), so it is unique per task, not across tasks. A
    // notification's payload is the whole `Notification` the announce path speaks; only m2-f's
    // inserts are written here, the delivery columns belong to m2-reach.
    statements: [
      `CREATE TABLE ha_artifacts (
        id TEXT NOT NULL,
        task TEXT NOT NULL,
        kind TEXT NOT NULL,
        url TEXT NOT NULL,
        pid INTEGER,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (task, id)
      )`,
      `CREATE TABLE ha_notifications (
        id TEXT PRIMARY KEY,
        task TEXT NOT NULL,
        revision INTEGER NOT NULL,
        kind TEXT NOT NULL,
        priority INTEGER NOT NULL,
        payload TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        merged_into TEXT,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        next_retry_at INTEGER,
        expires_at INTEGER,
        telegram_sent_at INTEGER,
        initiator TEXT,
        created_at INTEGER NOT NULL
      )`,
    ],
  },
  {
    version: 6,
    // A row that ended in Telegram is said out loud once when the owner is back (r-c): "a message to
    // you did not reach you". The flag makes that one time survive a restart; nothing else needs it.
    statements: [`ALTER TABLE ha_notifications ADD COLUMN said_missed INTEGER NOT NULL DEFAULT 0`],
  },
  {
    version: 7,
    // The executor seam (x-a): a task keeps the backend it was created with, so a resume runs that
    // one even when the config now names another. The column is per backend, not Claude's, hence
    // the rename; rows from v6 and earlier were all Claude's, which is what the default records.
    statements: [
      `ALTER TABLE ha_tasks ADD COLUMN executor TEXT NOT NULL DEFAULT 'claude'`,
      `ALTER TABLE ha_tasks RENAME COLUMN claude_session_id TO session_id`,
    ],
  },
  {
    version: 8,
    // Reminders (p-e): one row per "remind me at 5pm", fired by the host's 30 s loop into a
    // notification row, so no Pi task and no model call is spent per reminder. `fired_at` is set
    // once with the status, which is what makes a reminder fire exactly once (docs/second-brain
    // section 3). No foreign key to `ha_tasks`: `ha_notifications.task` has none either, so a
    // reminder's row names the synthetic `reminder:<id>` and nothing has to be relaxed.
    statements: [
      `CREATE TABLE ha_reminders (
        id TEXT PRIMARY KEY,
        text TEXT NOT NULL,
        due_at INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at INTEGER NOT NULL,
        fired_at INTEGER
      )`,
      `CREATE INDEX ha_reminders_due ON ha_reminders (status, due_at)`,
    ],
  },
  {
    version: 9,
    // The dream pass (p-f1, docs/second-brain.md section 4): one row holds the entry cursor the
    // next run starts after, when the last run happened and what it did. The watermark lives here,
    // not in the persona directory, because only a committed run may move it. `ha_dream_spend` is
    // one USD row per local day, so the nightly cap is a read and not a recount of the ledger.
    statements: [
      `CREATE TABLE ha_dream (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        cursor TEXT,
        last_run_at INTEGER,
        last_status TEXT
      )`,
      `CREATE TABLE ha_dream_spend (
        day TEXT PRIMARY KEY,
        usd REAL NOT NULL
      )`,
    ],
  },
  {
    version: 10,
    // The dream's once-a-day gate (i76): `last_run_at` moves only on an applied run, so every
    // restart after a completed-but-not-applied pass (nothing new, no proposal, capped, refused)
    // ran the pass again — one more model call and one more snapshot. `last_done_day` is the local
    // day of the last COMPLETED pass, whatever it did; the loop reads it each tick, so the gate
    // survives a restart. The host computes the day string; it never comes from the model.
    statements: [`ALTER TABLE ha_dream ADD COLUMN last_done_day TEXT`],
  },
  {
    version: 11,
    // The answer's audit (i79): `answered_via` is the channel that answered (voice | page | telegram)
    // and `heard_text` the words the host heard; both are written by the controller, and both stay
    // NULL for an unanswered, expired or invalidated row.
    statements: [
      `ALTER TABLE ha_requests ADD COLUMN answered_via TEXT`,
      `ALTER TABLE ha_requests ADD COLUMN heard_text TEXT`,
    ],
  },
  {
    version: 12,
    // One row per user turn (s-lat-1): the latency numbers the slice measures and nothing changes.
    // `started_at` (speech start) and `vad_end_ms` are epoch ms; the three stage columns are ms
    // after the VAD end, NULL when that stage never happened for the turn.
    statements: [
      `CREATE TABLE ha_turn_timings (
        id INTEGER PRIMARY KEY,
        started_at INTEGER NOT NULL,
        vad_end_ms INTEGER NOT NULL,
        stt_final_ms INTEGER,
        llm_first_token_ms INTEGER,
        tts_first_audio_ms INTEGER,
        outcome TEXT NOT NULL CHECK (outcome IN ('replied','empty','consumed','cut'))
      )`,
    ],
  },
  {
    version: 13,
    // The check the host ran at the end of the task (s-real-1): its exit code and the last lines of
    // its output. The completion line is built from the exit code, never from the model, so the
    // row is where the verdict lives. `check_exit_code` is NULL until a check ran.
    statements: [
      `ALTER TABLE ha_tasks ADD COLUMN check_exit_code INTEGER`,
      `ALTER TABLE ha_tasks ADD COLUMN check_output_tail TEXT`,
    ],
  },
  {
    version: 14,
    // How the task began (s-night-2): the night rule sends a text for a task the owner started
    // themselves (voice, telegram) whatever its age; everything the host began stays quiet. Rows
    // from before this column existed did not record a channel, so they read as the scheduler's.
    statements: [
      `ALTER TABLE ha_tasks ADD COLUMN started_via TEXT NOT NULL DEFAULT 'scheduler'`,
    ],
  },
  {
    version: 15,
    // Goal progress belongs to the task row so a restart keeps the round budget.
    statements: [
      `ALTER TABLE ha_tasks ADD COLUMN goal_rounds_max INTEGER`,
      `ALTER TABLE ha_tasks ADD COLUMN goal_round INTEGER NOT NULL DEFAULT 0`,
      `ALTER TABLE ha_tasks ADD COLUMN goal_failure_digest TEXT`,
    ],
  },
  {
    version: 16,
    statements: [
      `ALTER TABLE ha_reminders ADD COLUMN repeat TEXT NOT NULL DEFAULT 'once' CHECK (repeat IN ('once', 'daily', 'weekly'))`,
      `ALTER TABLE ha_reminders ADD COLUMN repeat_time TEXT`,
      `ALTER TABLE ha_reminders ADD COLUMN repeat_weekday INTEGER CHECK (repeat_weekday BETWEEN 0 AND 6)`,
    ],
  },
  {
    version: 17,
    statements: [
      `ALTER TABLE ha_reminders ADD COLUMN kind TEXT NOT NULL DEFAULT 'say' CHECK (kind IN ('say', 'task'))`,
      `ALTER TABLE ha_reminders ADD COLUMN task_json TEXT`,
      `ALTER TABLE ha_reminders ADD COLUMN enabled INTEGER NOT NULL DEFAULT 0`,
      `ALTER TABLE ha_reminders ADD COLUMN last_head TEXT`,
    ],
  },
  {
    version: 18,
    // s-quota-1: a task that hits a usage limit waits for the limit to reset. `resume_at` is when
    // a parked task may resume (NULL when the task is not parked), and `quota_waits` counts the
    // waits, so a task that keeps hitting the limit ends after the third one.
    statements: [
      `ALTER TABLE ha_tasks ADD COLUMN resume_at INTEGER`,
      `ALTER TABLE ha_tasks ADD COLUMN quota_waits INTEGER NOT NULL DEFAULT 0`,
    ],
  },
  {
    version: 19,
    // The verdict audit (s-aud-1, docs/auto-approval-design.md sections D and F0): one row per
    // decision the approval gate made on a tool call — allow rows too, which `ha_requests` never
    // had — so the card rate is a count and not an estimate. `layer` says who decided (`rule`
    // today; the reviewer slice F3 adds its own). `class`, `model` and `ms` wait for that slice;
    // a rule row carries none of them. `scripts/replay-verdicts.ts` feeds every row back through
    // the current policy.
    statements: [
      `CREATE TABLE ha_verdicts (
        task TEXT NOT NULL,
        seq INTEGER NOT NULL,
        class TEXT,
        tool TEXT NOT NULL,
        input_redacted TEXT,
        layer TEXT NOT NULL CHECK (layer IN ('rule', 'reviewer', 'owner')),
        verdict TEXT NOT NULL CHECK (verdict IN ('allow', 'ask', 'deny')),
        reason TEXT,
        model TEXT,
        ms INTEGER,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (task, seq)
      )`,
    ],
  },
  {
    version: 20,
    // s-prog-5: the short title `start_task` takes (at most 30 characters, in the owner's language).
    // NULL for a task that came without one and for every older row: readers fall back to the
    // objective's first line.
    statements: [`ALTER TABLE ha_tasks ADD COLUMN title TEXT`],
  },
  {
    version: 21,
    // s-prog-3: the host sentence a stalled task is resumed with when the owner taps "continue" on the
    // stop card (agent/stop-card.ts). NULL for a task that was not stopped by the stall watchdog.
    statements: [`ALTER TABLE ha_tasks ADD COLUMN stop_note TEXT`],
  },
  {
    version: 22,
    // k-wake-2: when the self-wake last fired, one row like `ha_dream`'s, so a gateway restart keeps
    // the wake period instead of starting a new one. No row means the period has passed.
    statements: [
      `CREATE TABLE ha_wake (id INTEGER PRIMARY KEY CHECK (id = 1), last_wake_at INTEGER NOT NULL)`,
    ],
  },
  {
    version: 23,
    // k-coord-1: the coordinator's journal, one ordered record of what was said in each conversation
    // (`page`, `device`, `telegram`, `self`) and what tasks did (conv NULL). `at` is epoch ms.
    statements: [
      `CREATE TABLE ha_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        at INTEGER NOT NULL,
        kind TEXT NOT NULL,
        conv TEXT,
        task TEXT,
        payload TEXT NOT NULL
      )`,
      `CREATE INDEX ha_events_conv ON ha_events (conv, seq)`,
    ],
  },
  {
    version: 24,
    // k-cmd-1: the conversation a task was started in, where its result returns. NULL for a task
    // the old conversation started, which keeps today's delivery (analysis Q2).
    statements: [`ALTER TABLE ha_tasks ADD COLUMN conv TEXT`],
  },
  {
    version: 25,
    // k-self-1: a row names the conversation it is an input to (`self`, or the target of a note), and
    // the dream keeps how far it read the journal.
    statements: [
      `ALTER TABLE ha_notifications ADD COLUMN conv TEXT`,
      `ALTER TABLE ha_dream ADD COLUMN journal_seq INTEGER`,
    ],
  },
] as const;
