// The contract sandbox (k-guardrails-1): a standalone Bun process that boots the real page gateway (`startGateway`)
// on 127.0.0.1:0 over a real SQLite file in a temporary directory, with the real conversations, bots, providers,
// questions and task-stream doors, and no model, network or live home. It seeds one synthetic task with tool-stream
// rows and one pending question, then prints one JSON ready line `{ baseUrl, token, taskId, questionId }` to stdout.
// A provider probe never reaches the network: it prints `{ "probe": <name> }` instead, so a test can prove none ran.
// SIGTERM or SIGINT stops the gateway, closes the database and removes the temporary directory.
//
// Caller: `harness.ts` spawns it. This is the only file under `test/contract/` that imports from `src/`; the
// tests reach the gateway only over HTTP.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "homeagent-contract-"));
// Every home read of the gateway lands in the temporary directory, never the owner's live home (W8).
process.env.HOMEAGENT_HOME = join(root, "home");

const { Questions } = await import("../../src/agent/questions");
const { membersOf } = await import("../../src/agent/persona");
const { SqliteTaskController } = await import("../../src/agent/tasks");
const { createBotsDoor } = await import("../../src/channels/page/bots");
const { createConversationsDoor } = await import("../../src/channels/page/conversations");
const { startGateway, tokenInPage } = await import("../../src/channels/page/gateway");
const { createProvidersDoor } = await import("../../src/channels/page/providers");
const { telegramOwnerWords } = await import("../../src/channels/telegram/telegram-tags");
const { createPiModelsStore } = await import("../../src/config/pi-models-store");
const { defaultConfig } = await import("../../src/config/schema");
const { append, createJournal } = await import("../../src/coordinator/journal");
const { createThreads } = await import("../../src/coordinator/threads");
const { openDb } = await import("../../src/db/open");
const { createNotifier } = await import("../../src/reach/notify");

/** Quiet hours the notifier and the question bridge need; nothing here is delivered. */
const QUIET = { start: "23:00", end: "08:00", timeZone: "UTC" };
/** The one model the bots door's registry knows, so a bot form can name a valid model. */
const MODEL = { provider: "fixture", model: "m1" };

const now = () => Date.now();
const noStage = () => {};
const personaDir = join(root, "persona");
mkdirSync(join(personaDir, "threads"), { recursive: true });
const modelsPath = join(root, "agent", "models.json");
mkdirSync(join(root, "agent"), { recursive: true });
writeFileSync(modelsPath, JSON.stringify({ providers: {} }));

const db = await openDb(join(root, "db", "homeagent.sqlite"));
const journal = createJournal(db.database, now);
const threads = createThreads(db.database, now);
await threads.load();
const notifier = createNotifier({ database: db.database, now, quiet: QUIET });

// One line in the main conversation, so a lines read and a stream have something to carry.
await db.database.transaction((tx) => append(tx, { at: now(), kind: "agent_said", conv: "chat", payload: { full: "sandbox line" } }));

// One synthetic task: a finished tool call, a running one, then a pending single-choice question.
const handles = new Map();
const controller = new SqliteTaskController({ database: db.database, root, now, launch: async () => {}, handles });
const started = await controller.start({ requestKey: "contract:1", objective: "synthetic task", constraints: [], acceptance: [] });
if ("refused" in started) throw new Error(started.refused);
const taskId = started.taskId;
const handle = {
  events: (async function* () {})(),
  steer: async () => {},
  cancel: async () => {},
  answer: () => {},
  choose: () => true,
  sessionId: undefined,
};
handles.set(taskId, handle);
await controller.record(taskId, { type: "init", sessionId: "contract-session" });
await controller.record(taskId, { type: "tool_use", id: "call-1", tool: "bash", input: { command: "true" } });
await controller.record(taskId, { type: "tool_result", toolUseId: "call-1", text: "ok", isError: false, durationMs: 5 });
await controller.record(taskId, { type: "tool_use", id: "call-2", tool: "bash", input: { command: "sleep 1" } });
const questions = new Questions({ database: db.database, now, quiet: QUIET, handles });
const questionId = "question-1";
const ask = { type: "question" as const, requestId: questionId, question: "Pick one", options: ["first", "second"] };
await controller.record(taskId, ask);
await questions.register(taskId, ask, { handle });

const conversations = createConversationsDoor({
  intake: {
    owner: () => {
      throw new Error("the contract sandbox runs no turn");
    },
    abort: async () => {},
  },
  threads, journal, database: db.database, now, ownerWords: telegramOwnerWords,
  members: (conv) => {
    const name = threads.nameOf(conv);
    return name === undefined ? [] : membersOf(personaDir, name);
  },
  spaces: { personaDir, notifier, announce: () => {}, onStage: noStage },
});
const bots = createBotsDoor({
  personaDir, threads,
  known: (ref) => ref.provider === MODEL.provider && ref.model === MODEL.model,
  models: () => [MODEL],
  controller: () => MODEL,
  switchController: async () => "same",
  envValues: () => [], now, onStage: noStage,
});
const store = createPiModelsStore({
  path: modelsPath, backupsDir: join(root, "backups"), config: () => defaultConfig(), skips: () => new Map(),
  logout: async () => ({ code: 0, output: "" }), onStage: noStage,
});
const providers = createProvidersDoor({
  store, keysPage: () => false,
  probe: async (view) => {
    console.log(JSON.stringify({ probe: view.name }));
    throw new Error("the contract sandbox makes no network probe");
  },
});

const gateway = startGateway({
  port: 0,
  webuiDist: join(root, "no-webui"),
  conversations, bots, providers,
  questions: { database: db.database, questions, now },
  taskStream: { database: db.database, envValues: () => [], now },
  createTurn: () => {
    throw new Error("the contract sandbox opens no voice turn");
  },
  state: async () => ({
    voice: "IDLE", tasks: [], requests: [], notifications: [], oralApproval: null,
    history: { day: "2026-12-26", timeZone: "UTC", approvals: [], tasks: [] }, notes: null,
  }),
  onClientState: () => {},
  onNotificationAck: () => {},
});
const baseUrl = `http://127.0.0.1:${gateway.port}`;
const token = tokenInPage(await (await fetch(`${baseUrl}/`)).text());
if (token === undefined) throw new Error("the served page carries no token");

let stopping = false;
const shutdown = async () => {
  if (stopping) return;
  stopping = true;
  await gateway.stop();
  await db.close();
  rmSync(root, { recursive: true, force: true });
  process.exit(0);
};
process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());

console.log(JSON.stringify({ baseUrl, token, taskId, questionId }));
