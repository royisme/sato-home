# Code architecture: the module map, the main flows, where text lives

Read by: a worker or reviewer who needs to know where a change belongs, before opening files. This
is the short map; what the system is and why is in the long `docs/architecture.md` (sections are
named below). The seams you call are in [interfaces.md](interfaces.md); the rules are in
[standard.md](standard.md). All paths are under `apps/gateway/src/`. Line numbers drift: find a
cited line with `rg`.

## 1. Module map

| Directory | Belongs there | Must not |
| --- | --- | --- |
| `agent/` | The controller side: the old conversation of the page and the board, the fixed tools, persona loading, memory, tasks as the controller sees them, approvals, features, the dream's daily gate and the persona snapshots | Speak or send on a channel; spawn an executor process |
| `channels/` | One folder per channel, its transport in and out, its tools, its tag and card facts, the fixed texts of its medium | Import another channel's folder; decide what is worth saying |
| `reach/` | Delivery outside a voice session: reminders, routines (each due one an input row of `self`), presence, quiet hours | Decide what is worth saying |
| `voice/` | The cascade: VAD, STT, TTS providers, playback, the speech scheduler, spoken approvals; the voice event and state types that the page and devices read (owner, 2026-11-11) | Hold task logic; call the executor |
| `executor/` | The executor seam and the pi backend: process, wire protocol, brief, sandbox, write and network grants, host exec, the reviewer | Fork the policy (`executor/pi-approval-ext.ts:5-8`) |
| `claude/` | The tool-call policy every backend shares (scope, hard stops, Bash classification) and the Claude Agent SDK backend | Hold anything a single backend needs alone |
| `ops/` | Running the process: stage log, prompt record, lifecycle, launchd, doctor, canary, the host timer with the start, wake, dream and idle jobs (each writes an input row of `self`) | Hold behaviour the agent could own |
| `config/` | The zod schema, field metadata, the config and env stores, model lists | Import from `agent/`, `reach/`, `voice/`, `executor/` |
| `db/` | The one SQLite adapter (`db/open.ts:6-9`) and the `ha_*` migrations (`db/migrations.ts:4`) | Hold queries: a query lives with the module that owns the table |
| `cli/`, `verify/`, `i18n/` | Entry commands; real-run verification cases; the text catalogs | Be imported by the directories above (`i18n/` excepted) |
| `run.ts` (an index of the stages in `wiring/`), `voice-loop.ts`, `voice-background.ts`, `real-tasks.ts`, `main.ts` | Wiring only: build the registry, install extensions, start channels and jobs (`wiring/tasks.ts`, `wiring/channels.ts`, `wiring/delivery.ts`, `voice-background.ts:25`) | Gain logic, so the flows stay readable in one place (Z2 lists the files near the size limit) |
| `owner-turn.ts` | The one path of an owner turn, voice or text: built once in `wiring/controller.ts` and shared by the channels as peers (d-peers-1) | Know a channel's transport |

- M1. Dependencies point down, so a lower module builds and tests without the feature directories:
  `config/` and `db/` import no feature directory; `ops/log.ts` is importable from everywhere.
  [lint-able: `no-restricted-imports` per directory]
- M2. Two modules never import each other, because a cycle makes load order matter. Open breach,
  do not copy: `agent/memory.ts:24` and `agent/memory-search.ts:7`. [lint-able: `import/no-cycle`]
- M3. Behaviour joins pi-durable as an extension installed in `wiring/tasks.ts` (interfaces.md section 1),
  never as a patch: the library is pinned and experimental, and a patch blocks upgrades. [review]
- M4. A channel brings its medium's tools through the catalog; adding one changes neither the
  controller nor the persona, so it is a seam, not a feature (P1). `channels/channel-tools.ts:23` [review]

### Channel map

A channel is a place where the owner and the system meet (`docs/architecture.md` section 2a, Channels).
Speech (VAD, STT, TTS, playback, the scheduler, the Turn) is a service a channel uses, not a
channel. The files of each channel, one folder under `channels/` each (k-chan-3):

| Channel | Gateway side | Far end | Uses speech for |
| --- | --- | --- | --- |
| Page (browser) | `channels/page/gateway.ts` (HTTP and WebSocket), `channels/page/page-room-token.ts` (`GET /voice/token` for the room `page`), `channels/page/ui-protocol.ts`, `channels/page/client-messages.ts`, `channels/page/page.html`, `channels/page/worklet.js`, `channels/page/ui-bundle.ts` (built UI files), `channels/page/page-answers.ts` (HTTP approvals), `channels/page/page-files.ts` (attachments and downloads) | `channels/page/page.html` (the built-in voice page, `/`) and `apps/webui` (the chat app, `/chat/`, HTTP only: it opens no WebSocket) | every voice turn |
| Audio device (ESP32) | `channels/voice/` (`session.ts`, `board-input.ts`, `page-output.ts`, `room-reports.ts`, `home-llm.ts`, `wire.ts`, `speech-plugins.ts` — serves the LiveKit rooms `device` and `page`), beside the token endpoint in `channels/page/device-server.ts`; `channels/device/` wires the channel (`device-channel.ts`) and keeps the wake phrase (`device-wake.ts`), the card (`device-card.ts`), the door (`device-door.ts`) and the board's own tools (`device-board.ts`) | `apps/esp32` | every turn |
| Telegram | `channels/telegram/telegram*.ts`; its tools in `channels/telegram/telegram-tools.ts`, its escalation in `channels/telegram/telegram-escalate.ts` (a notification row sent as one Telegram text with its card) | the Telegram app | a voice note in, a voice reply out |

Shared by channels: `channels/channel-tools.ts` (a channel's tools and its card facts),
`owner-turn.ts` (the one owner turn) and `voice/speech.ts` (the STT and TTS factories, and the batch
transcription of a whole recording (ElevenLabs `scribe_v3` first when its key is set, `gemini-3.8-flash` when it fails), whose last 20 recordings `voice/stt-recordings.ts` keeps under
`~/.homeagent/stt-recordings/`), the last two built once in `wiring/`; neither channel imports or
receives the other (d-peers-1). Delivery rules that are not a channel stay in `reach/`: presence,
notify, quiet hours, contact, reminders, routines.

## 2. Storage and logs

- One SQLite file behind one adapter. pi-durable owns its own tables (the conversation, durable
  tasks); the host owns `ha_*` (`ha_tasks`, `ha_task_events`, `ha_requests`, `ha_notifications`,
  ...), created by `MIGRATIONS` (`db/migrations.ts:4`). Long form: `docs/architecture.md` section 11.
- Settings: `config.json` under the gateway's data directory, through `config/store.ts`. Keys:
  `env.json` beside it, through `config/env-store.ts`; a shell variable overrides.
- Logs: stage lines mirrored to `logs/gateway-<date>.ndjson`, prompt records to
  `logs/prompts-<date>.ndjson` and `prompts/` ([interfaces.md](interfaces.md) sections 6 and 7).

## 3. Main flows

Each step names the file that owns it. Host code moves facts and bytes; the words are the model's.

**Owner turn** (long form: `docs/architecture.md` sections 4 to 6)
1. In: the page's audio reaches `channels/page/gateway.ts:250`; one `Turn` per page does VAD, STT and
   barge-in (`voice/turn.ts:89`). Telegram text and voice notes arrive in `channels/telegram/telegram-chat.ts:88`.
2. Both run the one owner turn (`ownerTurn`, `owner-turn.ts:187`; Telegram through `ownerText`,
   `channels/telegram/telegram-channel.ts:205`): persona reload, the model
   routing, then `conversation.submit` (`owner-turn.ts:220`).
3. The input text is built in `agent/conversation-prompts.ts:40` (`userInput`): the owner's words,
   the channel tag, the `[tasks]` line and the deferred-tools line. Facts only.
4. pi-durable runs the turn with the installed tools (`wiring/tasks.ts:69-81`). Hooks may read or change
   the provider request ([interfaces.md](interfaces.md) section 1).
5. Out: reply deltas become sentences; each is made plain speech (`voice/cascade-provider.ts:143`)
   and goes to TTS and playback; Telegram gets text.

**The agent's own turns: the conversation `self`** (k-self-1; no owner input)
1. One host timer (`ops/host-tick.ts:13`) runs the jobs of `ops/host-jobs.ts:102`; a job failure
   does not skip the jobs after it.
2. An input to a conversation is an outbox row that names it (`ha_notifications.conv`). The start
   note (`startJobOf`, `ops/wake.ts:121`), the self-wake (`wakeJobOf`, `ops/wake.ts:68`), a due
   routine (`routineInput`, `reach/routines.ts:71`), the daily dream (`dreamJobOf`,
   `ops/dream-turn.ts:80`) and the idle note (`idleJobOf`, `ops/idle-note.ts`, k-idle-1) each write
   one `self_input` row (`selfInputRow`, `ops/wake.ts:22`) with facts only; the wiring is `voice-background.ts:25`.
3. Delivery (`coordinator/delivery.ts:135`, `runWake`) takes the row to one controller turn of
   `self` through intake, the same turn as Telegram. The trigger is a `wake` journal row, part of
   the history; the closing line is in `controller/context.ts:33`. Nothing is sent to a port: the
   reply is kept in `self`. A `self` turn runs on `controller.strong` when it is set, is offered no
   `telegram_` tool, and its tasks keep the unattended policy (`delivery.selfVia`,
   `coordinator/delivery.ts:198`).
4. `self` reaches the owner with `post_note` (`coordinator/post-note.ts:34`): a `note` row that
   names the owner's conversation, which delivery takes to a turn there. Any turn reads the lines
   of any conversation, its own older lines included, with `conversation_read`
   (`coordinator/conversation-read.ts`, k-convread-1), and keeps a `summary` row for any
   conversation with `compact_conversation` (`coordinator/compact.ts`, k-compact-1); `journal.history`
   and `journal.pending` read from the floor `max(newest reset, summary.through)` so every turn
   carries the summary and then the lines after `through`. A task result or the
   owner's reminder that the old path sends to the phone becomes a Telegram turn
   (`delivery.toPhone`, `coordinator/delivery.ts:209`).
5. On the old conversation a finished task still reaches the controller as one turn through
   `reportInput` (`agent/conversation-prompts.ts:55`, `event(input)`, `agent/conversation.ts:354`).

**Task execution** (long form: `docs/architecture.md` sections 7 and 10)
1. The controller calls `start_task` (`agent/tools.ts:162`); `SqliteTaskController.start`
   (`agent/tasks.ts:56`) writes the `ha_tasks` row.
2. `createLaunch` (`agent/exec-task.ts:57`) creates the durable task `ha.exec`
   (`agent/exec-task.ts:23`); its one phase is `driveTask` (`agent/run-task.ts:135`).
3. `driveTask` starts the backend by the kind stored on the row (`executor/index.ts:17`); the
   backend sends the shared `brief(task, backend)` (`executor/brief.ts:27`); the only backend
   difference is the pi-only silence-limit sentence (`PROGRESS_NOTE`, `executor/brief.ts:11`).
   `driveTask` reads its `TaskEvent`s into `ha_task_events`.
4. The result ends in `finish` (`agent/tasks.ts:479`, `agent/task-completion.ts:103`): one
   notification row (`reach/notify.ts:168`).
5. Delivery is its own durable task per row (`reach/contact.ts:85`): speak when the owner is
   present, wait out quiet hours, retry, then escalate to Telegram (`channels/telegram/telegram-escalate.ts:80`).

**Approvals** (long form: `docs/architecture.md` section 8)
1. Every tool call of the executor passes the one policy: `decide` (`claude/policy.ts:16`), called
   by the pi gate (`executor/pi-approval-ext.ts:116`) and the Claude backend
   (`claude/executor.ts:284`). Hard stops are `claude/hard-stops.ts:53`.
2. An `ask` parks the call and emits `approval_request`; `Approvals.register`
   (`agent/approvals.ts:124`) writes an `ha_requests` row with a digest, a redacted input and a
   deadline.
3. Only the host's answer path closes it, each with the request id, revision and digest: a spoken
   answer classified by code (`voice/oral-approval.ts:220`), a page click (`voice-loop.ts:360`), a
   Telegram button (`channels/telegram/telegram-approval.ts:212`). All call `controller.answer`
   (`agent/tasks.ts:393`), which reaches `TaskHandle.answer` (`executor/types.ts:99`).
4. The model has no tool that approves; text never approves ([../core/product.md](../core/product.md), K9).

## 4. Where text lives

| Text | Place | Example |
| --- | --- | --- |
| Host contract sent to the controller (approval rule, channel facts) | Code, next to the code that enforces it | `agent/persona.ts:41` `HOST_PREFIX`, `agent/home-card.ts:32` |
| Input lines of a turn (tags, the `[tasks]` line, timer facts) | The module that makes the turn, or the writer of the input row | `agent/conversation-prompts.ts:12`, `ops/wake.ts:50`, `controller/context.ts:50` |
| Tool descriptions | Beside `defineTool` | `channels/telegram/telegram-tools.ts:85`, `agent/reminder-tools.ts:12` |
| The executor brief | `executor/brief.ts`, `brief(task, backend)` and the notes it joins; the only backend difference is the pi-only silence-limit sentence | `executor/brief.ts:27`, `agent/deliverables.ts:17` |
| Fixed text the host itself shows or speaks | The i18n catalog (`i18n/en.json` is the source), read through one typed table per channel; never inline (`docs/conventions.md`) | `voice/host-lines.ts:53`, `voice/fixed-lines.ts:12`, `channels/telegram/telegram-lines.ts:12` |
| Agent-owned text (persona, memory, skills, features, wait lines) | The agent's home (`workspaceRoot()`, `config.ts:30`); the repository holds first-run templates only | `agent/persona.ts:67` `ensurePersona` |

What each kind of text may say is [../core/product.md](../core/product.md) section 3. Every text
that reaches a model is visible in the prompt record (K8).
