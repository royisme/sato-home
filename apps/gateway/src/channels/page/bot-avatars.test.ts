// Purpose: proves a bot's avatar routes (k-avatar-1, k-webui-avatar-1) store only a checked bloub figure or inline pack for a bot that
// exists, refuse an oversized body, a remote URL and a linked path, keep the file private, name the avatar in the
// bot list, and take it away with its bot. Every write is to a temporary persona directory.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_AVATAR_BYTES } from "./bot-avatar-schema";
import { createBotsDoor, handleBotsRequest } from "./bots";
import { startGateway, type GatewayState, type TurnLike } from "./gateway";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const PNG = "data:image/png;base64,iVBORw0KGgo=";
const FIGURE = { kind: "bloub", shape: "cloud", color: "blue", material: "flat", expression: "natural" };
const PACK = { kind: "pack", pack: { format: "bot-avatar-pack", version: 1, name: "mine", rig: { maxYaw: 15 }, layers: { face: PNG, hair: PNG } } };

/** The door over a temporary persona directory with one bot, `小狐`, and no space. */
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "homeagent-avatars-"));
  roots.push(root);
  const personaDir = join(root, "persona");
  mkdirSync(join(personaDir, "bots"), { recursive: true });
  writeFileSync(join(personaDir, "bots", "小狐.md"), "\nhello\n");
  const stages: { stage: string; fields?: Record<string, unknown> }[] = [];
  const door = createBotsDoor({
    personaDir,
    threads: { list: () => [] },
    known: () => false,
    models: () => [],
    controller: () => ({ provider: "magpie", model: "auto/x" }),
    switchController: async () => "same",
    envValues: () => [],
    now: () => new Date(2026, 11, 15, 10, 0, 0).getTime(),
    onStage: (stage, fields) => { stages.push({ stage, ...(fields === undefined ? {} : { fields }) }); },
  });
  const send = (method: string, path: string, body?: string) => {
    const url = new URL(`http://127.0.0.1:8787${path}`);
    return handleBotsRequest(new Request(url, { method, ...(body === undefined ? {} : { body }) }), url, door);
  };
  return {
    root, personaDir, stages, door, send,
    put: (body: unknown, name = "小狐") => send("PUT", `/api/bots/${encodeURIComponent(name)}/avatar`, JSON.stringify(body)),
    get: (name = "小狐") => send("GET", `/api/bots/${encodeURIComponent(name)}/avatar`),
    file: join(personaDir, "avatars", "小狐.json"),
  };
}

/** The first bot of the list, as the page reads it. */
const listed = async (f: ReturnType<typeof fixture>): Promise<Record<string, unknown>> => {
  // A boundary: the list route's own answer.
  const body = (await (await f.send("GET", "/api/bots")).json()) as { bots: Record<string, unknown>[] };
  return body.bots[0] ?? {};
};

test("a bloub figure is stored, read back, named in the bot list and logged", async () => {
  const f = fixture();
  expect((await f.get()).status).toBe(404);
  expect("avatar" in (await listed(f))).toBe(false);
  const saved = await f.put(FIGURE);
  expect(saved.status).toBe(200);
  expect(await saved.json()).toEqual({ summary: FIGURE, version: expect.stringMatching(/^[0-9a-f]{64}$/) });
  const read = await f.get();
  expect(read.status).toBe(200);
  expect(read.headers.get("cache-control")).toBe("no-store");
  expect(await read.json()).toEqual(FIGURE);
  expect((await listed(f)).avatar).toEqual(FIGURE);
  expect(f.stages.filter((line) => line.stage === "bot_store")).toEqual([
    { stage: "bot_store", fields: { op: "avatar_save", name: "小狐", status: 200 } },
  ]);
});

test("a pack larger than the other routes' 16 KB is stored whole; the list names only its version", async () => {
  const f = fixture();
  const big = { kind: "pack", pack: { ...PACK.pack, layers: { face: `data:image/webp;base64,${"A".repeat(60_000)}`, hair: PNG } } };
  const saved = (await (await f.put(big)).json()) as { summary: unknown; version: string };
  expect(saved.summary).toEqual({ kind: "pack", version: saved.version });
  expect(await (await f.get()).json()).toEqual(big);
  expect((await listed(f)).avatar).toEqual({ kind: "pack", version: saved.version });
  const next = (await (await f.put(PACK)).json()) as { version: string };
  expect(next.version).not.toBe(saved.version);
});

test("the file is 0600 in a 0700 directory, also when the directory was open before, and no temporary file stays", async () => {
  const f = fixture();
  mkdirSync(join(f.personaDir, "avatars"), { mode: 0o755 });
  expect((await f.put(FIGURE)).status).toBe(200);
  expect(statSync(f.file).mode & 0o777).toBe(0o600);
  expect(statSync(join(f.personaDir, "avatars")).mode & 0o777).toBe(0o700);
  expect(readdirSync(join(f.personaDir, "avatars"))).toEqual(["小狐.json"]);
});

test("a value outside each list, a remote layer URL and a body that is not JSON are 400s, and the old avatar stays", async () => {
  const f = fixture();
  await f.put(FIGURE);
  const before = readFileSync(f.file, "utf8");
  for (const bad of [
    { shape: "dragon" },
    { color: "neon" },
    { color: "#12345" },
    { color: "#1234567" },
    { material: "glass" },
    { expression: "angry" },
  ]) {
    expect((await f.put({ ...FIGURE, ...bad })).status).toBe(400);
  }
  expect((await f.put({ kind: "preset", style: "fox", palette: "coral" })).status).toBe(400);
  for (const layers of [{ face: "http://example.com/a.png" }, { face: PNG, back: "https://example.com/b.webp" }]) {
    expect((await f.put({ kind: "pack", pack: { ...PACK.pack, layers } })).status).toBe(400);
  }
  expect((await f.send("PUT", "/api/bots/%E5%B0%8F%E7%8B%90/avatar", "{")).status).toBe(400);
  expect(readFileSync(f.file, "utf8")).toBe(before);
});

test("a custom hex colour is stored, and a field the gateway does not know is dropped", async () => {
  const f = fixture();
  const custom = { ...FIGURE, color: "#A1b2C3" };
  expect((await f.put({ ...custom, extra: "x" })).status).toBe(200);
  expect(JSON.parse(readFileSync(f.file, "utf8"))).toEqual(custom);
});

test("an old preset file is listed without an avatar, reads as a 404, and the next save replaces it", async () => {
  const f = fixture();
  mkdirSync(join(f.personaDir, "avatars"));
  const old = JSON.stringify({ kind: "preset", style: "fox", palette: "coral" });
  writeFileSync(f.file, old);
  expect(await listed(f)).toMatchObject({ name: "小狐" });
  expect("avatar" in (await listed(f))).toBe(false);
  expect((await f.get()).status).toBe(404);
  expect(readFileSync(f.file, "utf8")).toBe(old);
  expect((await f.put(FIGURE)).status).toBe(200);
  expect((await listed(f)).avatar).toEqual(FIGURE);
});

test("a body over the limit is a 413 before it is parsed, and nothing is written", async () => {
  const f = fixture();
  // Not JSON: a 400 here would mean the body was parsed before its size was checked.
  const body = "x".repeat(MAX_AVATAR_BYTES + 1);
  expect((await f.send("PUT", "/api/bots/%E5%B0%8F%E7%8B%90/avatar", body)).status).toBe(413);
  expect(existsSync(f.file)).toBe(false);
});

test("a linked avatar file or avatars directory is refused and its target is untouched", async () => {
  const f = fixture();
  const outside = join(f.root, "outside");
  mkdirSync(outside);
  const target = join(outside, "小狐.json");
  writeFileSync(target, JSON.stringify(FIGURE));
  mkdirSync(join(f.personaDir, "avatars"));
  symlinkSync(target, f.file);
  const refusedEverywhere = async () => {
    expect((await f.put({ ...FIGURE, shape: "ghost" })).status).toBe(400);
    expect((await f.send("DELETE", "/api/bots/%E5%B0%8F%E7%8B%90/avatar")).status).toBe(400);
    expect((await f.get()).status).toBe(404);
    expect("avatar" in (await listed(f))).toBe(false);
    expect(JSON.parse(readFileSync(target, "utf8"))).toEqual(FIGURE);
  };
  await refusedEverywhere();
  rmSync(join(f.personaDir, "avatars"), { recursive: true });
  symlinkSync(outside, join(f.personaDir, "avatars"));
  await refusedEverywhere();
});

test("an unknown bot or a bad name is a 404 on every method and writes nothing", async () => {
  const f = fixture();
  for (const name of ["nobody", "butler", "../bots/小狐", "..", ".hidden"]) {
    expect((await f.put(FIGURE, name)).status).toBe(404);
    expect((await f.get(name)).status).toBe(404);
    expect((await f.send("DELETE", `/api/bots/${encodeURIComponent(name)}/avatar`)).status).toBe(404);
  }
  expect((await f.send("PUT", "/api/bots/%E0%A4%A/avatar", "{}")).status).toBe(400);
  expect((await f.send("POST", "/api/bots/%E5%B0%8F%E7%8B%90/avatar", "{}")).status).toBe(404);
  expect(existsSync(join(f.personaDir, "avatars"))).toBe(false);
});

test("an avatar's delete is idempotent, and a bot's delete takes its avatar only once the bot is gone", async () => {
  const f = fixture();
  await f.put(FIGURE);
  const drop = () => f.send("DELETE", "/api/bots/%E5%B0%8F%E7%8B%90/avatar");
  expect(await (await drop()).json()).toEqual({ deleted: true });
  expect(await (await drop()).json()).toEqual({ deleted: false });
  await f.put(PACK);
  const { version } = await listed(f);
  expect((await f.send("DELETE", "/api/bots/%E5%B0%8F%E7%8B%90?version=stale")).status).toBe(409);
  expect(existsSync(f.file)).toBe(true);
  expect((await f.send("DELETE", `/api/bots/%E5%B0%8F%E7%8B%90?version=${String(version)}`)).status).toBe(200);
  expect(existsSync(f.file)).toBe(false);
});

test("a damaged avatar file leaves the bot in the list without an avatar", async () => {
  const f = fixture();
  mkdirSync(join(f.personaDir, "avatars"));
  writeFileSync(f.file, "{ half");
  expect(await listed(f)).toMatchObject({ name: "小狐" });
  expect("avatar" in (await listed(f))).toBe(false);
  expect((await f.get()).status).toBe(404);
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

test("the page server answers the avatar routes only with the page's token", async () => {
  const f = fixture();
  const gateway = startGateway({
    port: 0,
    bots: f.door,
    createTurn: (): TurnLike => ({ onFrame: () => {}, onPlaybackAck: () => {}, onDisconnect: () => {}, stopReply: () => {} }),
    state: async () => EMPTY_STATE,
    onClientState: () => {},
    onNotificationAck: () => {},
  });
  try {
    for (const method of ["GET", "PUT", "DELETE"]) {
      const body = method === "PUT" ? { body: JSON.stringify(FIGURE) } : {};
      const answer = await fetch(`http://127.0.0.1:${gateway.port}/api/bots/%E5%B0%8F%E7%8B%90/avatar`, { method, ...body });
      expect(answer.status).toBe(403);
      expect(await answer.text()).toBe("token required");
    }
    expect(existsSync(join(f.personaDir, "avatars"))).toBe(false);
  } finally {
    await gateway.stop();
  }
});
