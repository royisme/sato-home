# Interfaces: the seams a worker most often touches

Read by: a worker whose item adds or changes a tool, a hook, a turn, a task step, a config key, a
log line or a notification; read the section your item names, then the cited file in full. The map
of modules and flows is [architecture.md](architecture.md); the rules are [standard.md](standard.md).
All paths are under `apps/gateway/src/`. Line numbers drift: find a cited line with `rg`.

## 1. pi-durable: extensions, tools, hooks, tasks

The conversation and the durable tasks run on `@earendil-works/pi-durable`. Behaviour is added as
an extension and installed on the registry in `wiring/tasks.ts`; the library is never patched (M3).

- **Extension.** `defineExtension({ name: "homeagent-<part>", tools | hooks | sections | tasks })`,
  then `registry.install(...)`. The installs are in `wiring/tasks.ts:56-81` and `wiring/delivery.ts:69`.
- **Tool.** `defineTool({ name, description, parameters, execute })` with a parameter object from
  `@earendil-works/pi-schema`. Its dependencies arrive as a function read at call time, so a test
  builds the tool alone. Real example: `agent/reminder-tools.ts:9-25`. The always-offered tools
  are collected in `createTaskTools` (`agent/tools.ts:154`, the list at `agent/tools.ts:318`) and
  installed as `homeagent-tools` (`wiring/tasks.ts:71`); what they reach is `HostActions`
  (`agent/tools.ts:43`). What a description may say: [../core/product.md](../core/product.md), K4-K5.
- **Deferred tool.** A channel's tools and the agent's features are registered deferred and found
  through `tool_search`: `ChannelTools` and `channelToolsExtension` (`channels/channel-tools.ts:17`,
  `channels/channel-tools.ts:27`), the feature catalog (`agent/features.ts:197`), the catalog itself
  (`agent/tool-catalog.ts:28`). `ChannelTools.card` is the channel's host-card facts: the catalog keeps the
  channels it was given and `toolCatalog.cards()` returns their cards in that order, which the home card
  (`agent/home-card.ts`) lists after the page's (`wiring/controller.ts`).
  Example of a channel's tools: Telegram's (`channels/telegram/telegram-tools.ts:84`)
  and the device's `device_set_wake_phrase`, `device_play_audio` and `device_stop_audio`
  (`channels/device/device-tools.ts`): `device_play_audio` decodes a checked file in the agent home
  through `ffmpeg` onto the board's shared room audio track (`MediaOutput`), yielding for speech,
  and `device_stop_audio` stops a playing sound; cards in
  `channels/telegram/telegram-card.ts` and `channels/device/device-card.ts`. The board's tools
  are the board's own, installed as the deferred extension `homeagent-board` when the board joins
  (`channels/device/device-board.ts`). No gateway code names one of them. Keep
  them out of `homeagent-tools`: its rebuild mints a new session id (`channels/channel-tools.ts:23`).
  The device door (`channels/device/device-door.ts`) is the one way to run a registered device tool
  outside a controller turn: it finds the tool by its name and runs the tool's own code, behind the
  page's token and origin checks under `/device/` (`channels/page/device-routes.ts`). A probe or a
  script — the `homeagent device tools | call <name> [json]` CLI — uses that door and never a second
  implementation (k-devctl-1).
- **Hook.** `hook(GenerationTask, { beforeProviderRequest })`. A hook that only observes returns
  nothing and cannot fail the request: `agent/prompt-record.ts:55-72` (E3). A hook that changes the
  payload returns a new object and names its one condition: `agent/reasoning-split.ts:7-17`.
- **Section.** Text every turn carries, as one section of its own: `agent/recent-notes.ts:115`.
- **Durable task.** `defineTask` with phases: `agent/exec-task.ts:23`, `reach/contact.ts:85`. A
  phase reruns from its top after a kill, so its first step reads the row; `runtime.commit()` is
  the only way a phase records progress (`agent/run-task.ts:5-8`).
- **A turn the host starts.** The start note, a self-wake, a due routine, the dream and the idle
  note (`ops/idle-note.ts`, k-idle-1) are inputs
  of the agent's own conversation `self` (k-self-1): one `self_input` outbox row with `conv`
  `self` (`selfInputRow`, `ops/wake.ts:22`), then the announce hook; delivery takes it to one
  controller turn of `self` (`coordinator/delivery.ts:135`). A tool call learns its conversation
  from `api.conversationId` through `convOfCall` (`controller/tool-runtime.ts`), and `self`'s turn
  its input through `delivery.selfVia`. `self` writes to another conversation with `post_note`
  (`coordinator/post-note.ts:34`), a turn reads the lines of any conversation with
  `conversation_read` (`coordinator/conversation-read.ts`), and keeps a conversation's `summary`
  journal row with `compact_conversation` (`coordinator/compact.ts`, advancing its floor
  `max(newest reset, summary.through)`). `event(input)` (`agent/conversation.ts:354`) is the old
  conversation's own host-made turn: task reports. The input states facts only. Example:
  `ops/wake.ts:50`.

## 2. The executor seam, the brief and the policy

- The seam is `executor/types.ts`: `TaskEvent` (`:5`), `TaskHandle` (`:89`: `events`, `steer`,
  `cancel`, `answer`, ...), `StartTaskParams` (`:118`). A knob only one backend needs lives in that
  backend's own params. The backend is chosen by name in one place: `startExecutor`
  (`executor/index.ts:17`).
- The brief is the first text a task's executor reads: `brief(task, backend)`
  (`executor/brief.ts:28`), where `task: BriefInput` carries objective, constraints, acceptance and
  optional cwd, skillRoot, featuresRoot and `sharedKeyNames`. It joins the task fields,
  `PROGRESS_NOTE` (`:11`), the working directory, `VERIFY_NOTE` (`:15`), `DELIVERABLE_NOTE`
  (`agent/deliverables.ts:17`), `SKILL_NOTE` (`agent/skill-loop.ts:73`), `toolNotes`
  (`agent/tool-notes.ts`, the list of the library's tool notes in `tool-notes/`, one note per file), and, for the `pi` backend only,
  `FEATURES_NOTE` (`agent/features.ts:33`, naming the shared keys), skipping empty parts. Both
  backends call it (`executor/pi-session.ts:290`, `claude/executor.ts:314`) and record the result
  (`:291`, `:315` respectively). Only the `pi` backend gets `PROGRESS_NOTE`, `FEATURES_NOTE` and
  the host-call tools (`web_search`, `web_fetch`, `run_feature`). A brief sentence states a fact; it
  teaches no steps (K3).
- The policy is one function for every backend: `decide(tool, input, ctx): Verdict`
  (`claude/policy.ts:16`), with `Scope` (`claude/scope.ts:13`), `allow`/`ask`/`deny`
  (`claude/scope.ts:42-44`), `inside` (`claude/scope.ts:46`) and `HARD_STOPS`
  (`claude/hard-stops.ts:53`). A backend translates names and calls it
  (`executor/pi-approval-ext.ts:116`).

## 3. The tasks controller

- `TaskController` (`agent/tools.ts:99`) is what the tools and the channels call: `start`, `view`,
  `requests`, `steer`, `cancel`, `answer`, `artifact`. `SqliteTaskController` (`agent/tasks.ts:53`)
  implements it on `ha_tasks`; `agent/mock-tasks.ts` implements it in memory.
- `steer`, `cancel` and `answer` take the revision (and for `answer` the digest) the owner was
  shown; a task that moved since is refused as stale and nothing is written (`agent/tasks.ts:393`).
- The data model is `agent/task-model.ts`: `TaskRow` (`:104`), `TERMINAL_STATES` (`:124`),
  `stateAfter` (`:310`, the state machine). The driver is `driveTask` (`agent/run-task.ts:135`),
  with its dependencies in `RunTaskDeps` (`agent/run-task.ts:33`) so a test scripts fake events.
- Approvals bridge: `Approvals` (`agent/approvals.ts:117`), `actionDigest` (`:77`), `redactInput`
  (`:94`). The end of a task: `finishTask` and `notifyTask` (`agent/task-completion.ts:103`, `:31`).

## 4. The config schema

- `ConfigSchema` (`config/schema.ts:172`), `AppConfig` (`:193`), `defaultConfig` (`:196`); field
  metadata `configMeta` (`config/meta.ts:17`). Store: `loadConfig` (`config/store.ts:85`),
  `liveConfig` (`:118`), `saveConfig` (`:125`), `homeDir` (`:16`), `writeAtomic` (`:25`).
- Keys are not config: `resolveKey` (`config/env-store.ts:81`, a shell variable first, then
  `env.json`), `SECRET_KEYS` (`config/env-store.ts:17`).
- To add a key (only with a real caller, P7): add the field with `.describe()`, add its
  `configMeta` row, run `bun scripts/gen-config-doc.ts`, read it through `liveConfig.current` when
  it can change at run time (D1-D3).

## 5. The database

- `openDb(path)` (`db/open.ts:137`) returns the one adapter pi-durable and the host share (D4).
- A table change appends to `MIGRATIONS` (`db/migrations.ts:4`) and never edits an applied entry (D5).
- A query lives in the module that owns the table (`agent/tasks.ts` for `ha_tasks`,
  `reach/notify.ts` for `ha_notifications`).

## 6. The stage log

- `createStageLog("<dir>/<file>.ts")` returns a `Stage`: `(stage, fields?) => void`
  (`ops/log.ts:43`, `ops/log.ts:33`). One call is one line: a snake_case stage name and a flat
  fields object of names, ids and numbers (E1-E2). Examples: `ops/prompt-record.ts:16`,
  `wiring/base.ts:21`, `agent/recent-notes.ts:108`.
- A line from the scopes of `ops/log.ts:20` is mirrored, scrubbed, to
  `logs/gateway-<date>.ndjson` under the gateway's data directory (`ops/log.ts:164-182`); a `taskId`
  or `task` field is hoisted before the scrub so lines group by task.
- A module that logs takes `onStage?: Stage` as a dependency; a test passes its own.

## 7. The prompt record

- `recordPrompt(request, dir)` (`ops/prompt-record.ts:19`) writes one scrubbed line per model
  request and one snapshot per distinct system-and-tools text (the hash is computed after the
  scrub, `:39`). It never throws (`:55-57`).
- Controller requests are recorded by the `homeagent-prompt-record` extension
  (`agent/prompt-record.ts:55`). A direct model call records itself with its own `kind`:
  `executor/reviewer.ts:80`, `executor/pi-session.ts:292` (brief).

## 8. The notifier

- `Notifier` (`reach/notify.ts:91`) is the durable contact record on `ha_notifications`:
  `enqueue`, `get`, `list`, `scheduleRetry`, `markSpeaking`, `markWaitingAck`, `acknowledge`.
  `createNotifier` is `reach/notify.ts:168`; the payload is `NewNotification` (`:38`).
- `enqueue(n, executor?)` merges a live row of the same task. Pass the caller's `executor` to keep
  the write inside its transaction; a nested transaction on the one database deadlocks.
- A row is delivered by its own durable task (`createContactTask`, `reach/contact.ts:85`;
  `startContact`, `:200`) and escalated by `channels/telegram/telegram-escalate.ts:80`. Host code decides
  when and on which channel; it writes no words of its own beyond the channel's fixed-line table.

## 9. Small shared helpers

| Need | Use |
| --- | --- |
| Remove secrets before a write | `scrubSecrets`, `envSecretValues` (the secret env keys, the shared keys and the provider keys) (`agent/memory.ts:143`, `agent/memory.ts:71`) (D7-D8) |
| Refuse text that holds a secret | `scanSecrets` (`agent/memory.ts:123`) |
| A fixed line in the owner's language | `t(lang, key, params)` (`i18n/catalog.ts:38`), through the channel's table |
| The agent's home; the gateway's data directory | `workspaceRoot()` (`config.ts:30`); `homeDir()` (`config/store.ts:16`) |
| Replace a whole file safely | `writeAtomic` (`config/store.ts:25`) |

## 10. The page's voice

- A LiveKit client joins the room `page` using a short-lived token fetched from
  `GET /voice/token?token=<page-token>` (`channels/page/gateway.ts`, `k-lkpage-2`). The LiveKit page
  `apps/web` is removed (r-webdrop-1). The built-in voice debug page (`channels/page/page.html`) at `/voice/` sends PCM over the page WebSocket.
- Audio (`echoCancellation: true`, `noiseSuppression: true`, `autoGainControl: false`),
  `lk.transcription` streams, and `ha.interrupt` (`"stop"`) flow through that LiveKit room; the
  page WebSocket carries JSON state snapshots, `client_state` (`audioContextState: "closed"`), and
  control messages only.

## 11. The page's artifacts

`channels/page/artifacts.ts` serves three read-only, uncacheable GET routes behind the same token,
Origin and Host checks as `/api/workspace/` (k-artifacts-1). `wiring/channels.ts` passes the run
directory, SQLite adapter, thread names and key values through the voice loop to the gateway.

- `/api/artifacts?conv=<key>` lists widgets and files named by every task `result` event and every
  `agent_said` row, newest first, with `{ items, truncated }` and at most 500 items. `conv` is a plain
  comparison against the stored value before namings merge; empty means no filter, and an unknown
  value gives an empty list. Each file appears once by real path: the latest naming gives `at` and
  `conv`, and the latest task naming keeps `task`. Uploads, secret-like paths, the persona directory
  and the skill library are excluded by real path.
- `/api/artifacts/widget?seq=<n>` reads the journal row's `ChatWidget` by sequence.
- `/api/artifacts/text?path=<absolute path>` previews up to 1 MiB of UTF-8 text as
  `{ name, bytes, truncated, content }`. It runs the same scan without `conv` before the 500 cut and
  opens only a listed real path; anything else is 404. Titles, task objectives and text are scrubbed
  of the owner's keys.

The shared file rule is `checked` in `page-files.ts` plus `isSecretPath` in `agent/deliverables.ts`.
`/api/conversations/file` serves pictures, audio and downloads, refusing secret paths with 403.
`bytes=a-b`, `bytes=a-` and `bytes=-n` return 206 with `Content-Range` and the range's
`Content-Length`; an out-of-file start returns 416 with `Content-Range: bytes */<size>`; other
`Range` forms are ignored (200). 200 and 206 carry `Accept-Ranges: bytes`.

## 12. Workbench measurements

`channels/page/bench.ts` serves `/api/bench/batches` behind the same Host, Origin and token checks as
`/api/models`. Every answer uses `Cache-Control: no-store`. The picker uses `self.options` and
`thinkingLevels` from `GET /api/models`.

- `POST /api/bench/batches` takes `{ system?, prompt, models: [{ provider, model, thinking }], maxTokens?, repeats }`.
  A `201` returns the new batch. The body limit is 4 MiB. Another active batch yields `409`.
- `GET /api/bench/batches` returns an array, newest first, with a 200-character prompt preview and run summaries.
  `GET /api/bench/batches/<id>` returns the complete batch and the answers recorded so far.
- `POST /api/bench/batches/<id>/stop` signals cancellation and returns `202`. Read the batch to see the
  final status and partial answers. `DELETE /api/bench/batches/<id>` removes an ended batch with `204`.
  Deletion of an active batch yields `409`.

`ops/bench-run.ts` uses the controller registry and writes prompt records with kind `bench`. Providers
receive the system and prompt exactly as typed. Saved text replaces literal keys of at least eight
characters with `[secret]`, longest first. This rule leaves provider and model names intact. Errors and
prompt records also use `scrubSecrets`.

Each provider runs in its own sequence. Run order follows completion, with `modelIndex` (zero-based) and
`repeat` (one-based) identifying each run. Queued calls that never start have no run entry. Times are
milliseconds and rates are per second. `basis` is `answer` or `with-thinking` when `answerTps` is available.
Otherwise `answerTpsReason` is `usage_not_reported`, `too_few_text_pieces`, `span_too_short` or
`output_not_above_reasoning`. `overallTps` and the fallback `charsPerSecond` use the full stream duration.
`ops/bench-store.ts` writes to `ha_bench`. An open row without a live runner reads as `stopped` after restart.
