// Purpose: proves the owner's bot routes (k-botstore-1) create, change, delete bots and set a space's members only
// through the one writer with the version the page read (a stale write is a 409 and changes nothing), check each
// field before a write, keep every other byte of a thread file, snapshot a bot before its delete, and sit behind
// the page's token; and that a conversation's model (k-chatmodel-1) is a space's `model:` line through the same
// writer, and the main session's the brain's one switch, while a bot's file keeps its own model. Every write is to
// a temporary persona directory; nothing calls a model.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ThreadConv } from "../../coordinator/journal";
import type { SwitchResult } from "../../agent/model-choice";
import { createBotsDoor, handleBotsRequest, type BotsDoor } from "./bots";
import { startGateway, type GatewayState, type TurnLike } from "./gateway";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A harmless value the key scan treats as an environment value, as `memory-write.test.ts` does. */
const ENV_VALUE = ["private", "fixture", "phrase"].join(" ");

/** The door over a temporary persona directory, two threads, one known model, a fake brain switch and a clock the test moves. */
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "homeagent-bots-"));
  roots.push(root);
  const personaDir = join(root, "persona");
  mkdirSync(join(personaDir, "threads"), { recursive: true });
  const threads = ["法语", "面试"].map((name, index) => ({ conv: `thread:${name}` as ThreadConv, name, createdAt: index }));
  const clock = { now: new Date(2026, 10, 30, 10, 0, 0).getTime() };
  const stages: { stage: string; fields?: Record<string, unknown> }[] = [];
  // What the brain's switch answers next, and the model it was asked for (k-chatmodel-1).
  const swapped = { result: "switched" as SwitchResult, asked: [] as string[] };
  const door = createBotsDoor({
    personaDir,
    threads: { list: () => threads.map((thread) => ({ ...thread })) },
    known: (ref) => ref.provider === "magpie" && ref.model === "auto/x",
    models: () => [{ provider: "magpie", model: "auto/x" }, { provider: "magpie", model: "small/y" }],
    controller: () => ({ provider: "magpie", model: "auto/x" }),
    switchController: async (provider, model) => {
      swapped.asked.push(`${provider}/${model}`);
      return swapped.result;
    },
    envValues: () => [ENV_VALUE],
    now: () => clock.now,
    onStage: (stage, fields) => { stages.push({ stage, ...(fields === undefined ? {} : { fields }) }); },
  });
  const call = (method: string, path: string, body?: unknown) => {
    const url = new URL(`http://127.0.0.1:8787${path}`);
    return handleBotsRequest(new Request(url, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), url, door);
  };
  return {
    root, personaDir, clock, stages, door, call, swapped,
    read: (file: string) => readFileSync(join(personaDir, file), "utf8"),
    write: (file: string, text: string) => writeFileSync(join(personaDir, file), text, "utf8"),
  };
}

/** A response's JSON as an object, read once. */
const json = async (response: Response): Promise<Record<string, unknown>> => {
  const body: unknown = await response.json();
  if (typeof body !== "object" || body === null) throw new Error("not a JSON object");
  // A boundary: the check above found an object.
  return body as Record<string, unknown>;
};

test("a create writes the bot file and returns its version; a second create of the same name is a 409", async () => {
  // Purpose: prove a name is free before it is taken, and the bot file is what the form sent.
  const f = fixture();
  const created = await f.call("POST", "/api/bots", { name: "法语老师", model: "magpie/auto/x", thinking: "high", text: "只说法语。" });
  expect(created.status).toBe(201);
  const { version } = await json(created);
  expect(f.read("bots/法语老师.md")).toBe("model: magpie/auto/x\nthinking: high\n\n只说法语。\n");
  const again = await f.call("POST", "/api/bots", { name: "法语老师", text: "other" });
  expect(again.status).toBe(409);
  expect(await json(again)).toEqual({ version });
  expect(f.read("bots/法语老师.md")).toBe("model: magpie/auto/x\nthinking: high\n\n只说法语。\n");
  expect(f.stages.filter((line) => line.stage === "bot_store")).toEqual([
    { stage: "bot_store", fields: { op: "create", name: "法语老师", status: 201 } },
    { stage: "bot_store", fields: { op: "create", name: "法语老师", status: 409 } },
  ]);
  const list = await json(await f.call("GET", "/api/bots"));
  expect(list.bots).toEqual([{ name: "法语老师", model: "magpie/auto/x", thinking: "high", text: "只说法语。", version, spaces: [] }]);
  expect(list.models).toEqual(["magpie/auto/x", "magpie/small/y"]);
  expect(list.spaces).toEqual([
    { conv: "thread:法语", name: "法语", members: [], version: "absent" },
    { conv: "thread:面试", name: "面试", members: [], version: "absent" },
  ]);
});

test("an update from the old version is a 409 and changes nothing; from the new one it is a 200", async () => {
  // Purpose: prove neither the owner nor the agent overwrites the other's edit unseen.
  const f = fixture();
  const { version: first } = await json(await f.call("POST", "/api/bots", { name: "a", text: "one" }));
  const second = await f.call("PUT", "/api/bots/a", { text: "two", version: first });
  expect(second.status).toBe(200);
  const { version: now } = await json(second);
  const stale = await f.call("PUT", "/api/bots/a", { model: "magpie/auto/x", text: "three", version: first });
  expect(stale.status).toBe(409);
  expect(await json(stale)).toEqual({ version: now });
  expect(f.read("bots/a.md")).toBe("\ntwo\n");
  expect((await f.call("PUT", "/api/bots/nobody", { text: "x", version: first })).status).toBe(404);
  expect((await f.call("PUT", "/api/bots/a", { text: "x" })).status).toBe(400);
});

test("an unknown model, an unknown level, a name with a comma and a bad path are 400s, and nothing is written", async () => {
  // Purpose: prove each field is checked before the write, and the refusal names what is wrong.
  const f = fixture();
  const unknown = await f.call("POST", "/api/bots", { name: "a", model: "magpie/nope", text: "x" });
  expect(unknown.status).toBe(400);
  expect(await unknown.text()).toContain("magpie/nope");
  expect((await f.call("POST", "/api/bots", { name: "a", thinking: "turbo", text: "x" })).status).toBe(400);
  const comma = await f.call("POST", "/api/bots", { name: "a,b", text: "x" });
  expect(comma.status).toBe(400);
  expect(await comma.text()).toContain("comma");
  expect((await f.call("POST", "/api/bots", { name: "butler", text: "x" })).status).toBe(400);
  expect((await f.call("PUT", "/api/bots/%E0%A4%A", { text: "x", version: "absent" })).status).toBe(400);
  expect(existsSync(join(f.personaDir, "bots"))).toBe(false);
});

test("a text that holds a key value is a 400 whose text does not name the pattern, and nothing is written", async () => {
  // Purpose: prove the key scan of the one writer guards the page's text too, and the pattern's name stays in the host log.
  const f = fixture();
  const refused = await f.call("POST", "/api/bots", { name: "a", text: `my ${ENV_VALUE} here` });
  expect(refused.status).toBe(400);
  const text = await refused.text();
  expect(text).toBe("the text looks like a key, so it was not saved");
  expect(text).not.toContain("environment value");
  expect(existsSync(join(f.personaDir, "bots", "a.md"))).toBe(false);
});

test("a delete takes the bot out of both spaces' members: lines, snapshots its file first, and removes it", async () => {
  // Purpose: prove a deleted bot can be restored, joins no space later by its name, and the threads' other bytes stay.
  const f = fixture();
  const { version: aVersion } = await json(await f.call("POST", "/api/bots", { name: "a", text: "a's text" }));
  await f.call("POST", "/api/bots", { name: "b", text: "b's text" });
  const french = "model: magpie/auto/x\nmembers: a, b\nfolder: fr\n\n每天十个词。\n";
  f.write("threads/法语.md", french);
  f.write("threads/面试.md", "members: a\nbody");
  // A second later than the day's first snapshot, so the delete's own snapshot is a directory of its own.
  f.clock.now += 2000;
  expect((await f.call("DELETE", "/api/bots/a")).status).toBe(400);
  const stale = await f.call("DELETE", "/api/bots/a?version=old");
  expect(stale.status).toBe(409);
  expect(await json(stale)).toEqual({ version: aVersion });
  const snapshotsBefore = readdirSync(join(f.root, "persona-snapshots"));
  const done = await f.call("DELETE", `/api/bots/a?version=${aVersion}`);
  expect(done.status).toBe(200);
  expect(await json(done)).toEqual({ spaces: ["法语", "面试"] });
  expect(f.read("threads/法语.md")).toBe("members: b\nmodel: magpie/auto/x\nfolder: fr\n\n每天十个词。\n");
  expect(f.read("threads/面试.md")).toBe("body");
  expect(existsSync(join(f.personaDir, "bots", "a.md"))).toBe(false);
  const taken = readdirSync(join(f.root, "persona-snapshots")).filter((name) => !snapshotsBefore.includes(name));
  expect(taken).toHaveLength(1);
  expect(readFileSync(join(f.root, "persona-snapshots", taken[0]!, "bots", "a.md"), "utf8")).toBe("\na's text\n");
  expect((await f.call("DELETE", `/api/bots/a?version=${aVersion}`)).status).toBe(404);
  expect(f.stages.filter((line) => line.stage === "bot_store").map((line) => line.fields?.op)).toEqual(["create", "create", "delete", "delete", "delete", "delete"]);
});

test("two deletes in one second each keep their own snapshot, and the day's snapshot is unchanged", async () => {
  // Purpose: prove a delete's snapshot never overwrites another, even when the clock does not move between two deletes (k-botstore-1 r1).
  const f = fixture();
  const { version: aVersion } = await json(await f.call("POST", "/api/bots", { name: "a", text: "a's text" }));
  const { version: bVersion } = await json(await f.call("POST", "/api/bots", { name: "b", text: "b's text" }));
  const both = "members: a, b\nbody\n";
  f.write("threads/法语.md", both);
  const snapshots = join(f.root, "persona-snapshots");
  const before = readdirSync(snapshots);
  expect(before).toHaveLength(1);
  const daily = join(snapshots, before[0]!);
  /** Every file under a snapshot directory with its text, by path. */
  const dailyFiles = (dir: string) => readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => [join(entry.parentPath, entry.name), readFileSync(join(entry.parentPath, entry.name), "utf8")])
    .sort(([a], [b]) => a!.localeCompare(b!));
  const dailyBefore = dailyFiles(daily);
  expect((await f.call("DELETE", `/api/bots/a?version=${aVersion}`)).status).toBe(200);
  expect((await f.call("DELETE", `/api/bots/b?version=${bVersion}`)).status).toBe(200);
  const taken = readdirSync(snapshots).filter((name) => !before.includes(name)).sort();
  expect(taken).toHaveLength(2);
  const older = join(snapshots, taken[0]!);
  expect(readFileSync(join(older, "bots", "a.md"), "utf8")).toBe("\na's text\n");
  expect(readFileSync(join(older, "threads", "法语.md"), "utf8")).toBe(both);
  expect(readFileSync(join(snapshots, taken[1]!, "threads", "法语.md"), "utf8")).toBe("members: b\nbody\n");
  expect(dailyFiles(daily)).toEqual(dailyBefore);
  expect(f.read("threads/法语.md")).toBe("body\n");
});

test("members of a non-bot is a 400; a members PUT keeps a thread file's model, folder and text byte for byte", async () => {
  // Purpose: prove members name only bots, and setting them rewrites one header line of the thread's file.
  const f = fixture();
  await f.call("POST", "/api/bots", { name: "a", text: "a's text" });
  await f.call("POST", "/api/bots", { name: "b", text: "b's text" });
  const file = "model: magpie/auto/x\nfolder: fr\n\n每天十个词。\nmembers: stays in the text\n";
  f.write("threads/法语.md", file);
  const list = await json(await f.call("GET", "/api/bots"));
  const version = (list.spaces as { version: string }[])[0]!.version;
  const ghost = await f.call("PUT", "/api/members", { conv: "thread:法语", members: ["a", "ghost"], version });
  expect(ghost.status).toBe(400);
  expect(await ghost.text()).toContain("ghost");
  expect((await f.call("PUT", "/api/members", { conv: "thread:法语", members: ["butler"], version })).status).toBe(400);
  expect((await f.call("PUT", "/api/members", { conv: "thread:x", members: [], version })).status).toBe(400);
  const set = await f.call("PUT", "/api/members", { conv: "thread:法语", members: ["b", "a", "b"], version });
  expect(set.status).toBe(200);
  expect(f.read("threads/法语.md")).toBe(`members: b, a\n${file}`);
  const stale = await f.call("PUT", "/api/members", { conv: "thread:法语", members: [], version });
  expect(stale.status).toBe(409);
  const now = (await json(stale)).version;
  expect((await f.call("PUT", "/api/members", { conv: "thread:法语", members: [], version: now })).status).toBe(200);
  expect(f.read("threads/法语.md")).toBe(file);
  // A space with no file gets one holding only its members line.
  expect((await f.call("PUT", "/api/members", { conv: "thread:面试", members: ["a"], version: "absent" })).status).toBe(200);
  expect(f.read("threads/面试.md")).toBe("members: a\n");
  const listed = await json(await f.call("GET", "/api/bots"));
  expect((listed.bots as { name: string; spaces: string[] }[]).map((bot) => [bot.name, bot.spaces])).toEqual([["a", ["面试"]], ["b", []]]);
});

test("a known model writes a space's model: line and the list shows it; null removes the line (k-chatmodel-1)", async () => {
  // Purpose: prove a conversation's chip writes the space's one header line through the one writer over the version read,
  // and that a null answer puts the file back the way it was.
  const f = fixture();
  const file = "members: a\nfolder: fr\n\n每天十个词。\nmodel: in the text\n";
  f.write("threads/法语.md", file);
  const version = ((await json(await f.call("GET", "/api/bots"))).spaces as { version: string }[])[0]!.version;
  const set = await f.call("PUT", "/api/space-model", { conv: "thread:法语", model: "magpie/auto/x", version });
  expect(set.status).toBe(200);
  const { version: setVersion } = await json(set);
  expect(f.read("threads/法语.md")).toBe(`model: magpie/auto/x\n${file}`);
  const listed = await json(await f.call("GET", "/api/bots"));
  const spaces = listed.spaces as Record<string, unknown>[];
  expect(spaces[0]).toEqual({ conv: "thread:法语", name: "法语", members: [], model: "magpie/auto/x", version: setVersion });
  expect(spaces[1]).not.toHaveProperty("model");
  // The main session's model is the brain's one setting, read from `choice.controller()`.
  expect(listed.main).toBe("magpie/auto/x");
  const removed = await f.call("PUT", "/api/space-model", { conv: "thread:法语", model: null, version: setVersion });
  expect(removed.status).toBe(200);
  expect(f.read("threads/法语.md")).toBe(file);
  // A space with no file gets one holding only its model line.
  expect((await f.call("PUT", "/api/space-model", { conv: "thread:面试", model: "magpie/auto/x", version: "absent" })).status).toBe(200);
  expect(f.read("threads/面试.md")).toBe("model: magpie/auto/x\n");
  expect(f.stages.filter((line) => line.stage === "bot_store").map((line) => [line.fields?.op, line.fields?.name, line.fields?.status]))
    .toEqual([["model", "法语", 200], ["model", "法语", 200], ["model", "面试", 200]]);
});

test("an unknown model, a conv that is no thread and a stale version are refused, and nothing is written (k-chatmodel-1)", async () => {
  // Purpose: prove each field of a space's model is checked before the write, as the bot form checks its own.
  const f = fixture();
  f.write("threads/法语.md", "folder: fr\n");
  const version = ((await json(await f.call("GET", "/api/bots"))).spaces as { version: string }[])[0]!.version;
  const unknown = await f.call("PUT", "/api/space-model", { conv: "thread:法语", model: "magpie/nope", version });
  expect(unknown.status).toBe(400);
  expect(await unknown.text()).toBe('the model "magpie/nope" is not in the model registry');
  expect((await f.call("PUT", "/api/space-model", { conv: "thread:法语", model: 7, version })).status).toBe(400);
  expect((await f.call("PUT", "/api/space-model", { conv: "thread:x", model: "magpie/auto/x", version })).status).toBe(400);
  expect((await f.call("PUT", "/api/space-model", { conv: "thread:法语", model: "magpie/auto/x" })).status).toBe(400);
  const stale = await f.call("PUT", "/api/space-model", { conv: "thread:法语", model: "magpie/auto/x", version: "old" });
  expect(stale.status).toBe(409);
  expect(await json(stale)).toEqual({ version });
  expect(f.read("threads/法语.md")).toBe("folder: fr\n");
  expect(f.stages.filter((line) => line.stage === "bot_store").map((line) => [line.fields?.op, line.fields?.name, line.fields?.status]))
    .toEqual([["model", "法语", 400], ["model", "法语", 400], ["model", undefined, 400], ["model", "法语", 400], ["model", "法语", 409]]);
});

test("the main route calls switchController with the model and answers its result; an unknown one is a 400 (k-chatmodel-1)", async () => {
  // Purpose: prove the main session's chip is Telegram's `/model` switch: the door hands the model part to the brain and
  // the page shows what the switch said, a model the owner cannot pick being refused before the switch.
  const f = fixture();
  expect(await json(await f.call("PUT", "/api/main-model", { model: "magpie/small/y" }))).toEqual({ result: "switched" });
  f.swapped.result = "pending";
  expect(await json(await f.call("PUT", "/api/main-model", { model: "magpie/small/y" }))).toEqual({ result: "pending" });
  f.swapped.result = "same";
  expect(await json(await f.call("PUT", "/api/main-model", { model: "magpie/small/y" }))).toEqual({ result: "same" });
  f.swapped.result = "unknown";
  expect((await f.call("PUT", "/api/main-model", { model: "magpie/small/y" })).status).toBe(400);
  expect((await f.call("PUT", "/api/main-model", { model: "magpie/nope" })).status).toBe(400);
  expect((await f.call("PUT", "/api/main-model", {})).status).toBe(400);
  // The (provider, model) pair, as `switchController` finds a choice by both (k-provall-1).
  expect(f.swapped.asked).toEqual(["magpie/small/y", "magpie/small/y", "magpie/small/y", "magpie/small/y"]);
  expect(f.stages.filter((line) => line.stage === "bot_store").map((line) => [line.fields?.op, line.fields?.status]))
    .toEqual([["main", 200], ["main", 200], ["main", 200], ["main", 400], ["main", 400], ["main", 400]]);
});

test("neither model route writes a bot's file (k-chatmodel-1)", async () => {
  // Purpose: prove a bot's model changes only on the bot's own form, whatever a space's chip or the main chip does.
  const f = fixture();
  await f.call("POST", "/api/bots", { name: "a", model: "magpie/auto/x", text: "a's text" });
  const before = f.read("bots/a.md");
  expect((await f.call("PUT", "/api/space-model", { conv: "thread:法语", model: "magpie/auto/x", version: "absent" })).status).toBe(200);
  expect((await f.call("PUT", "/api/main-model", { model: "magpie/small/y" })).status).toBe(200);
  expect(f.read("bots/a.md")).toBe(before);
  expect(readdirSync(join(f.personaDir, "bots"))).toEqual(["a.md"]);
});

const EMPTY_STATE: GatewayState = {
  voice: "IDLE",
  tasks: [],
  requests: [],
  notifications: [],
  oralApproval: null,
  history: { day: "2026-11-30", timeZone: "UTC", approvals: [], tasks: [] },
  notes: null,
};

test("the page server answers /api/bots, /api/members and the two model routes only with the page's token", async () => {
  // Purpose: prove the bot routes and a conversation's model sit behind the checks `/api/conversations` uses.
  const f = fixture();
  const door: BotsDoor = f.door;
  const gateway = startGateway({
    port: 0,
    bots: door,
    createTurn: (): TurnLike => ({ onFrame: () => {}, onPlaybackAck: () => {}, onDisconnect: () => {}, stopReply: () => {} }),
    state: async () => EMPTY_STATE,
    onClientState: () => {},
    onNotificationAck: () => {},
  });
  try {
    const base = `http://127.0.0.1:${gateway.port}`;
    for (const [method, path] of [["GET", "/api/bots"], ["POST", "/api/bots"], ["PUT", "/api/bots/a"], ["DELETE", "/api/bots/a"], ["PUT", "/api/members"], ["PUT", "/api/space-model"], ["PUT", "/api/main-model"]] as const) {
      const answer = await fetch(`${base}${path}`, { method });
      expect(answer.status).toBe(403);
      expect(await answer.text()).toBe("token required");
    }
    expect(existsSync(join(f.personaDir, "bots"))).toBe(false);
  } finally {
    await gateway.stop();
  }
});
