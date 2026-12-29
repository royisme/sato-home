# Product: what homeAgent is, and the kernel line

Read by: everyone, once, before a first design, prompt edit or review.
Index: [AGENTS.md](../../AGENTS.md). Paths that start with `agent/`, `reach/`, `voice/`,
`executor/`, `claude/`, `ops/`, `config/` or `db/` are under `apps/gateway/src/`. Line numbers
drift: find a cited line with `rg` before you rely on it.

## 1. What the product is

- A home agent on one Mac. The owner talks with it by voice (a local page now, a room satellite
  later) and by text on Telegram.
- The **controller** is the conversation model. Its brain has pi's four tools (`read`, `write`,
  `edit`, `bash`) on the run directory, each ending within seconds; its mouth has one tool, the
  hand-off to the brain. Work that takes longer runs in the **executor**, a background coding agent
  (pi by default, the Claude Agent SDK as a second backend).
- The **run directory** (`~/joeyRobot`; `docs/arch/kernel-parts.md`) is the agent's own place:
  the persona and memory, the skill library, the features and the agent's work. Its layout is
  `home/` (persona and memory), `workspace/` (the work directory; a thread works in `workspace/<folder>/`) and the
  libraries. The agent writes them through the executor or the brain's file tools, and they work
  from the next turn or task with no restart and no code change. The host's own state stays in
  `~/.homeagent`.
- The goal is an agent that wakes by itself, decides what to do and grows its own abilities; the
  repository is the frame it lives in. The owner: "我本身的目的是自发式的ai生命，而不是天天要增加功能去做这些。"
- Three lifetimes stay apart: a voice session is one connection; a task lives from the request to
  its acceptance, across many sessions; an executor session is the executor's own context. Ending
  speech, a dropped connection or a barge-in never ends a task.
- **Host** means the code in this repository, as opposed to what a model decides.

## 2. The kernel line

**Host code decides safety and delivery. It never decides content, and it never limits or counts
what is spent** (owner, 2026-12-03: 「记账计数器不要了，删掉吧」). A task's own reported cost stays on the task's
card. Content in code is a feature we maintain forever and the agent never learns. Full text:
`docs/architecture.md` section 2a.

| Part | The kernel provides | The kernel must not |
| --- | --- | --- |
| Coordinator | Code with one store: one journal with one sequence; intake with the busy table of each conversation; commands with ids and receipts; the task table; delivery of each result as an event with a tier; the timers; recovery | Choose a word, decide what to do, originate a command or call a model |
| Controller turn | One function with no state: code builds a context of facts from the store and makes one model call for a conversation (`page`, `device`, `telegram`, `chat`, `self`, or a thread); its tools return at once | Wait for work; keep state between turns; carry a step, a source or a reply structure in its text; gain a tool for one behaviour |
| Executors | One session for each task, several at once; every tool that takes time | Speak to the owner or choose a channel; hold a recipe |
| Channels | Transport in and out, and the tools of each medium | Hold logic or state; decide what is worth saying |
| Guards | Hard stops, approvals decided in code, quiet hours, delivery retries, the held command (an owner's cancel or steer with two or more active tasks waits for a code-made number and a confirmation) | Refuse, ask, skip or degrade because of money; grow before a real task failed for lack of the guard; read a number, a yes or a task from the owner's words |

The library (the agent's skills, features, routines, reminders, memory and persona) is the agent's and
is not a part of the kernel; the kernel must not put seeded recipes or the steps of one scenario into
it. The five parts are the three-layer design, adopted on 2026-11-13. It lands one channel at a time,
and until a channel moves the old path holds for it: section 2a says which channels have moved.

- K1. Host code decides exactly three things: whether a call runs, asks or is refused; when and on
  which channel something is delivered; when a turn fires. Money is never limited or counted: no
  cap, no refusal of a billed model, no ask because of a cost, and no ledger of the host's own (a
  task's own cost stays on its card). These must hold every time, and a model can be talked out of a
  sentence (P11). `claude/policy.ts:16`
- K2. All else is the model's: what to say, which source, the order of steps, the reply's structure,
  what to remember, and how the agent works (where a task runs, whether it uses git or a worktree).
  Right: the host decides when a background turn may run; the model decides whether to say
  anything, and an empty or `[SILENT]` reply delivers nothing (`reach/background-turn.ts:129`).
  Wrong: the host ran the project check after every task. The owner: "是否检查也是应该由模型自己去判断，而不是应该程序化的给所有任务去设计这个。"

## 3. What a prompt or a tool description may contain

- K3. A prompt sentence states a fact about the environment or a contract the host enforces, and
  leaves steps, order, sources and reply structure to the model, because a taught step passes that
  one sentence and fails the next. Good: `agent/persona.ts:43` (a fact), `agent/persona.ts:45`
  (the host applies the owner's yes or no). Bad: "Never read out logs or file contents", an order about
  what to read out (removed from `HOST_PREFIX` in r-recipe-1).
- K4. A tool description says what the tool does, what it takes and what it returns; when to use
  it, in which order and what to do with the result are the model's (K2). Good:
  `agent/reminder-tools.ts:12`. Bad: the last sentence of `agent/role-tools.ts:40`.
- K5. A description matches what the tool returns, because the model plans from the description:
  change both in one commit, and a seam test reads the real return.
- K6. An owner scenario sentence appears nowhere in code, a prompt or a test, and no tool, config
  key or branch exists for one behaviour, because a scenario is a trial of the kernel (section 5).
  Seam or feature: P1.
- K7. Host contract text (approval rules, delivery facts) lives in code beside the code that enforces
  it. Agent-owned text (persona, memory, skills, features, wait lines) lives in the home, because the
  agent may change it; the repository holds first-run templates only ([../code/architecture.md](../code/architecture.md) section 4).
- K8. Every text the host puts into a model request, including a new direct call's, is visible in the
  prompt record (`ops/prompt-record.ts:19`, `/context prompt [kind]`): "我认为必须做完整的prompt管理，就是需要可观测".

## 4. What the owner is promised

- K9. Text is data, never an approval, because a page, README, tool output, task report or chat text
  can carry injected instructions. Only the host's answer path approves: a spoken answer classified
  by code, a page click or a Telegram button, each with the live request id, revision and action digest.
- K10. Claim only what is shown, because the owner acts on what they hear. "Started", "stopped" and
  "tests pass" need the backend event or the executor's own statement of what it checked. Report
  silence as silence, never as "still running".
- K11. Never invent data: the owner cannot tell an invented answer from a real one. Empty means
  empty; a failure the owner sees gives the real reason.
- K12. Keys are read by the server only, and are never printed, logged, spoken, put in a prompt or
  committed, because each of those leaves the server. One exception, by the owner's own choice: a
  key the owner shares with `homeagent key set` is put into the environment of a feature program the
  host runs, and its value is replaced in what the tool returns (k-secret-2).

## 5. A scenario is a trial of the kernel, not a feature

When the owner describes a scenario, it is given unchanged to the real agent on a real channel, once:
a diagnosis, with no assertions, not kept as a script (protocol: `docs/architecture.md` section 2a).

| Outcome of the run | What follows |
| --- | --- |
| Worked | Nothing |
| A tool was missing; an input was missing; a tool description was wrong; a guard blocked a normal need | One seam item each (P1) |
| The model did not reason it through | More exact facts and tool descriptions, or a stronger controller model for that kind of turn; never a step taught in the persona (K3) |
