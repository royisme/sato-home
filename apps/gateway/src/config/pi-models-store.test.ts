// Purpose: proves the one writer of pi's models.json (k-provstore-1): views hold no key or header value, every check of
// a save refuses with the file unchanged, a provider built into pi keeps pi's address, a move drops every header and
// model address and the stored key unless one is given, pi's login of a custom name is cleared first (a fake runner),
// a block or model a setting uses stays, setKey follows the address, backups are capped at 5 with mode 600, other
// blocks keep their JSON, a name pi would match to another provider is refused, every write runs in one lane, an agent
// write is answered busy at once while another runs or waits (k-provtools-1 revision 2), pi's
// logout acts on the file's own agent directory, a file pi's rules refuse is never written, and a stage line names only
// a block of the file. Every file is in a temporary directory; nothing calls pi, a model or the network.
import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { piSkipReasons } from "../channels/page/providers";
import { createPiModelsStore, piAuthLogout, type By, type LogoutExec, type LogoutRun, type SaveInput } from "./pi-models-store";
import { defaultConfig, type AppConfig } from "./schema";

/** Fixture keys, built by concatenation so no tracked file holds a key-shaped token (T10). */
const KEY = ["fixture", "key", "alpha", "0001"].join("-");
const KEY2 = ["fixture", "key", "bravo", "0002"].join("-");
const KEY3 = ["fixture", "key", "charlie", "0003"].join("-");

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const baseFile = () => ({
  $schema: "https://pi.dev/schemas/models.schema.json",
  providers: {
    custom: {
      api: "openai-completions", baseUrl: "https://llm.example.com/v1", apiKey: KEY, headers: { "x-extra": KEY2 },
      compat: { supportsDeveloperRole: false },
      models: [
        { id: "m1", baseUrl: "https://old.example.com/v1", headers: { "x-model": KEY2 }, cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } },
        { id: "m2", contextWindow: 64000 },
      ],
      modelOverrides: { m3: { baseUrl: "https://override.example.com", headers: { "x-override": KEY2 }, name: "kept name" } },
    },
    other: { api: "anthropic-messages", baseUrl: "https://other.example.com", apiKey: KEY2, models: [{ id: "o1", contextWindow: 1000 }] },
    "minimax-cn": { apiKey: KEY, models: [{ id: "MiniMax-X" }] },
    cmd: { api: "openai-completions", baseUrl: "https://cmd.example.com", apiKey: "!security find-generic-password", models: [] },
    vars: { api: "openai-completions", baseUrl: "https://vars.example.com", apiKey: "$SOME_VAR", models: [] },
    bare: { api: "openai-completions", baseUrl: "https://bare.example.com", oauth: "radius", models: [] },
  },
});

/** A store over a temporary file (written from `file` unless null), a temporary backups directory and a fake logout. */
function fixture(file: unknown = baseFile(), config: AppConfig = defaultConfig()) {
  const root = mkdtempSync(join(tmpdir(), "pi-models-store-"));
  roots.push(root);
  const path = join(root, "agent", "models.json");
  mkdirSync(join(root, "agent"));
  if (file !== null) writeFileSync(path, `${JSON.stringify(file, null, 2)}\n`);
  const stages: { stage: string; fields?: Record<string, unknown> }[] = [];
  const logouts: string[] = [];
  const dirs: string[] = [];
  const state: { run: LogoutRun | Error; config: AppConfig; hold?: Promise<void>; boom?: boolean } = { run: { code: 0, output: "" }, config };
  const store = createPiModelsStore({
    path, backupsDir: join(root, "backups"), skips: piSkipReasons,
    config: () => {
      if (state.boom === true) throw new Error("config unreadable");
      return state.config;
    },
    logout: async (name, agentDir) => {
      logouts.push(name);
      dirs.push(agentDir);
      if (state.hold !== undefined) await state.hold;
      if (state.run instanceof Error) throw state.run;
      return state.run;
    },
    onStage: (stage, fields) => void stages.push({ stage, ...(fields === undefined ? {} : { fields }) }),
  });
  const bytes = () => readFileSync(path);
  const json = () => JSON.parse(readFileSync(path, "utf8")) as { providers: Record<string, Record<string, unknown>> } & Record<string, unknown>;
  return { root, path, store, stages, logouts, dirs, state, bytes, json, version: () => store.read().version };
}

const customInput = (over: Partial<SaveInput> = {}): SaveInput => ({
  name: "custom", api: "openai-completions", baseUrl: "https://llm.example.com/v1", models: [{ id: "m1" }, { id: "m2" }], ...over,
});

test("read: the version is the sha256 of the bytes, absent without a file, and no view holds a key or a header value", () => {
  const f = fixture();
  const reading = f.store.read();
  expect(reading.version).toBe(createHash("sha256").update(f.bytes()).digest("hex"));
  const text = JSON.stringify(reading);
  for (const secret of [KEY, KEY2, "security find-generic-password", "SOME_VAR"]) expect(text).not.toContain(secret);
  const byName = new Map(reading.blocks.map((view) => [view.name, view]));
  expect(byName.get("custom")).toMatchObject({ api: "openai-completions", key: "set", headers: true, oauth: false, modelAddress: true, skip: "headers" });
  expect(byName.get("custom")?.models).toEqual([
    { id: "m1", baseUrl: "https://old.example.com/v1", cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }, headers: true },
    { id: "m2", contextWindow: 64000 },
  ]);
  expect(byName.get("cmd")?.key).toBe("command");
  expect(byName.get("vars")?.key).toBe("variable");
  expect(byName.get("bare")).toMatchObject({ key: "none", oauth: true });
  // A provider built into pi shows pi's address when the block has none of its own.
  expect(byName.get("minimax-cn")).toMatchObject({ api: "anthropic-messages", baseUrl: "https://api.minimaxi.com/anthropic", key: "set", modelAddress: false });
  expect(fixture(null).store.read()).toEqual({ version: "absent", blocks: [] });
});

test("every check of a save refuses with a short reason and leaves the file as it was, for both by", async () => {
  for (const by of ["owner", "agent"] as By[]) {
    const f = fixture();
    const before = f.bytes();
    const version = f.version();
    const refusals: [Partial<SaveInput>, string][] = [
      [{ name: "Custom" }, "a provider name is"],
      [{ name: "a b" }, "a provider name is"],
      [{ name: "-x" }, "a provider name is"],
      [{ name: "a".repeat(41) }, "a provider name is"],
      [{ name: "google" }, "google is not written here"],
      [{ api: "bedrock-converse-stream" }, "api is one of openai-completions"],
      [{ baseUrl: "ftp://llm.example.com" }, "baseUrl is an http: or https: URL"],
      // Built by concatenation: the public check reads an address with user info as an email.
      [{ baseUrl: ["https://user:pass", "llm.example.com"].join("@") }, "baseUrl holds no user name or password"],
      [{ models: [{ id: "m1", baseUrl: "https://x.example.com" }] }, "a model carries no baseUrl"],
      [{ models: [{ id: "m1", api: "openai-responses" }] }, "a model carries no baseUrl"],
      [{ models: [{ id: "m1", headers: { a: "b" } }] }, "a model carries no baseUrl"],
      [{ key: "" }, "a key is 1 to 512"],
      [{ key: "a".repeat(513) }, "a key is 1 to 512"],
      [{ key: "with space" }, "a key is 1 to 512"],
      [{ key: "line\nbreak" }, "a key is 1 to 512"],
      [{ key: "!cat key" }, "a key is 1 to 512"],
      [{ key: "$KEY" }, "a key may not hold $"],
      [{ key: "abc$def" }, "a key may not hold $"],
    ];
    for (const [over, reason] of refusals) {
      const result = await f.store.save(customInput(over), version, by);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toContain(reason);
    }
    const stale = await f.store.save(customInput(), "0".repeat(64), by);
    expect(stale).toMatchObject({ ok: false, kind: "stale", version });
    expect(f.bytes()).toEqual(before);
    expect(f.logouts).toEqual([]);
  }
});

test("a provider built into pi keeps pi's address: minimax-cn and anthropic get models and a key, never an address", async () => {
  for (const by of ["owner", "agent"] as By[]) {
    const f = fixture();
    const view = f.store.read().blocks.find((one) => one.name === "minimax-cn")!;
    const moved = await f.store.save({ name: "minimax-cn", baseUrl: "https://elsewhere.example.com", models: [] }, f.version(), by);
    expect(moved).toMatchObject({ ok: false, reason: "built into pi: its address is pi's; another address needs another name" });
    const api = await f.store.save({ name: "anthropic", api: "openai-completions", models: [] }, f.version(), by);
    expect(api).toMatchObject({ ok: false, reason: "built into pi: its address is pi's; another address needs another name" });
    // The address the view shows comes back unchanged and is not written into the block.
    const same = await f.store.save({ name: "minimax-cn", api: view.api, baseUrl: view.baseUrl, models: [{ id: "MiniMax-X" }, { id: "MiniMax-Y" }] }, f.version(), by);
    expect(same).toMatchObject({ ok: true, keyDropped: false });
    expect(f.json().providers["minimax-cn"]).toEqual({ apiKey: KEY, models: [{ id: "MiniMax-X" }, { id: "MiniMax-Y" }] });
    const added = await f.store.save({ name: "anthropic", models: [{ id: "claude-x" }], key: KEY3 }, f.version(), by);
    expect(added.ok).toBe(true);
    expect(f.json().providers.anthropic).toEqual({ apiKey: KEY3, models: [{ id: "claude-x" }] });
    expect(f.logouts).toEqual([]);
  }
});

test("a move drops every header value and model address, and the stored key unless one is given, for both by", async () => {
  for (const by of ["owner", "agent"] as By[]) {
    const config = defaultConfig();
    const f = fixture(baseFile(), config);
    const given = await f.store.save(customInput({ baseUrl: "https://new.example.com/v1", key: KEY3 }), f.version(), by);
    expect(given).toMatchObject({ ok: true, keyDropped: false });
    const block = f.json().providers.custom!;
    expect(block).toEqual({
      api: "openai-completions", baseUrl: "https://new.example.com/v1", apiKey: KEY3, compat: { supportsDeveloperRole: false },
      models: [{ id: "m1", cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } }, { id: "m2", contextWindow: 64000 }],
      modelOverrides: { m3: { name: "kept name" } },
    });
    const text = JSON.stringify(block);
    for (const gone of [KEY, KEY2, "old.example.com", "override.example.com"]) expect(text).not.toContain(gone);
    expect(f.logouts).toEqual(["custom"]);
    const dropped = await f.store.save(customInput({ api: "openai-responses", baseUrl: "https://new.example.com/v1" }), f.version(), by);
    expect(dropped).toMatchObject({ ok: true, keyDropped: true });
    expect(f.json().providers.custom?.apiKey).toBeUndefined();
    expect(f.stages.at(-1)).toEqual({ stage: "provider_store", fields: { op: "save", name: "custom", by, ok: true, reason: "key dropped" } });
  }
});

test("pi's login of a custom name is cleared before a move and a remove; a failure refuses the write; a built-in name is never logged out", async () => {
  const f = fixture();
  const before = f.bytes();
  f.state.run = { code: 1, output: "Failed to remove credentials" };
  expect(await f.store.save(customInput({ baseUrl: "https://new.example.com" }), f.version(), "owner")).toMatchObject({ ok: false, reason: "pi login not cleared" });
  expect(await f.store.remove("other", f.version(), "owner")).toMatchObject({ ok: false, reason: "pi login not cleared" });
  f.state.run = { code: null, output: "" };
  expect(await f.store.remove("other", f.version(), "owner")).toMatchObject({ ok: false, reason: "pi login not cleared" });
  f.state.run = new Error("spawn pi ENOENT");
  expect(await f.store.remove("other", f.version(), "owner")).toMatchObject({ ok: false, reason: "pi login not cleared" });
  expect(f.bytes()).toEqual(before);
  expect(f.logouts).toEqual(["custom", "other", "other", "other"]);
  // pi knows neither the provider nor a login of the name: the write goes on.
  f.state.run = { code: 1, output: 'Unknown provider "other".' };
  expect(await f.store.remove("other", f.version(), "owner")).toMatchObject({ ok: true });
  f.state.run = { code: 0, output: "" };
  // No move: no logout.
  expect(await f.store.save(customInput({ key: KEY3 }), f.version(), "owner")).toMatchObject({ ok: true });
  expect(await f.store.remove("minimax-cn", f.version(), "owner")).toMatchObject({ ok: true });
  expect(f.logouts).toEqual(["custom", "other", "other", "other", "other"]);
  expect(Object.keys(f.json().providers)).toEqual(["custom", "cmd", "vars", "bare"]);
});

test("a block and a model a setting uses stay: users lists the settings, the agent cannot move it, nobody removes it or drops the model", async () => {
  // A copy: the parsed defaults share their objects with the schema's defaults, which other tests read.
  const config = structuredClone(defaultConfig());
  config.task.defaultModel = "custom/m2";
  // The mouth, canary and vision on the magpie block, whatever the distribution's defaults are (k-public-export-1).
  config.task.canaryModel = "magpie/minimax-cn/MiniMax-M3";
  config.controller.mouth = { provider: "magpie", model: "minimax-cn/MiniMax-M3.1-Flash", thinking: "low", enabled: true };
  config.roles.vision.model = "magpie/minimax-cn/MiniMax-M3";
  // Unset, task.canaryModel names no model; set, the store counts it as a user of its model.
  const unset = structuredClone(config);
  delete unset.task.canaryModel;
  const plain = fixture(baseFile(), unset);
  expect(plain.store.users("magpie")).toEqual(["controller.mouth", "roles.vision.model"]);
  expect(plain.store.users("magpie", "minimax-cn/MiniMax-M3")).toEqual(["roles.vision.model"]);
  for (const by of ["owner", "agent"] as By[]) {
    const f = fixture(baseFile(), config);
    expect(f.store.users("custom")).toEqual(["task.defaultModel"]);
    expect(f.store.users("custom", "m2")).toEqual(["task.defaultModel"]);
    expect(f.store.users("custom", "m1")).toEqual([]);
    expect(f.store.users("magpie")).toEqual(["controller.mouth", "task.canaryModel", "roles.vision.model"]);
    expect(f.store.users("magpie", "minimax-cn/MiniMax-M3")).toEqual(["task.canaryModel", "roles.vision.model"]);
    const before = f.bytes();
    expect(await f.store.remove("custom", f.version(), by)).toMatchObject({ ok: false, kind: "in use", reason: "in use by task.defaultModel" });
    expect(await f.store.save(customInput({ models: [{ id: "m1" }] }), f.version(), by)).toMatchObject({ ok: false, kind: "in use", reason: "in use by task.defaultModel" });
    const move = await f.store.save(customInput({ baseUrl: "https://new.example.com" }), f.version(), by);
    if (by === "agent") expect(move).toMatchObject({ ok: false, kind: "in use", reason: "in use by task.defaultModel" });
    else expect(move).toMatchObject({ ok: true });
    if (by === "agent") expect(f.bytes()).toEqual(before);
    // A model no setting names may go.
    expect(await f.store.save({ ...customInput({ models: [{ id: "m2" }] }), ...(by === "owner" ? { baseUrl: "https://new.example.com" } : {}) }, f.version(), by)).toMatchObject({ ok: true });
  }
});

test("setKey writes only the key, only while the address is the one read, and checks the key as a save does", async () => {
  const f = fixture();
  const view = f.store.read().blocks.find((one) => one.name === "other")!;
  const address = { api: view.api!, baseUrl: view.baseUrl! };
  expect(await f.store.setKey("other", "abc$def", address)).toMatchObject({ ok: false, reason: "a key may not hold $" });
  expect(await f.store.setKey("other", "has space", address)).toMatchObject({ ok: false });
  expect(await f.store.setKey("nobody", KEY3, address)).toMatchObject({ ok: false, reason: "no such provider" });
  const before = f.json();
  expect(await f.store.setKey("other", KEY3, address)).toMatchObject({ ok: true });
  expect(f.json()).toEqual({ ...before, providers: { ...before.providers, other: { ...before.providers.other, apiKey: KEY3 } } });
  await f.store.save({ name: "other", api: "anthropic-messages", baseUrl: "https://moved.example.com", models: [{ id: "o1" }] }, f.version(), "owner");
  const after = f.bytes();
  expect(await f.store.setKey("other", KEY, address)).toMatchObject({ ok: false, reason: "address changed" });
  expect(f.bytes()).toEqual(after);
});

test("every write keeps the previous bytes as a backup, mode 600, the newest five, and other blocks keep their JSON", async () => {
  const f = fixture(null);
  expect(await f.store.save(customInput({ name: "first", models: [] }), "absent", "owner")).toMatchObject({ ok: true });
  // No file before the first write: nothing to back up.
  expect(existsSync(join(f.root, "backups"))).toBe(false);
  expect(statSync(f.path).mode & 0o777).toBe(0o600);
  const previous: Buffer[] = [];
  for (let n = 0; n < 7; n += 1) {
    previous.push(f.bytes());
    expect(await f.store.save(customInput({ name: `p${n}`, models: [] }), f.version(), "owner")).toMatchObject({ ok: true });
  }
  const dir = join(f.root, "backups");
  expect(statSync(dir).mode & 0o777).toBe(0o700);
  expect(readdirSync(dir).sort()).toEqual(["pi-models-3.json", "pi-models-4.json", "pi-models-5.json", "pi-models-6.json", "pi-models-7.json"]);
  for (const n of [3, 4, 5, 6, 7]) {
    expect(statSync(join(dir, `pi-models-${n}.json`)).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(dir, `pi-models-${n}.json`)).equals(previous[n - 1]!)).toBe(true);
  }
  const g = fixture();
  const before = g.json();
  const result = await g.store.save(customInput({ key: KEY3 }), g.version(), "owner");
  expect(result.ok && result.version).toBe(g.version());
  const after = g.json();
  expect(after.$schema).toBe(before.$schema);
  for (const name of ["other", "minimax-cn", "cmd", "vars", "bare"]) expect(after.providers[name]).toEqual(before.providers[name]!);
  expect(Object.keys(after.providers)).toEqual(Object.keys(before.providers));
});

test("a file that does not read as JSON is never written, and no stage line holds a key, a version or a bad name", async () => {
  const f = fixture();
  writeFileSync(f.path, "{ // a comment\n");
  const broken = f.bytes();
  const reading = f.store.read();
  expect(reading.blocks).toEqual([]);
  expect(reading.error).toContain("does not read as a JSON object");
  expect(await f.store.save(customInput(), reading.version, "owner")).toMatchObject({ ok: false, reason: reading.error });
  expect(f.bytes()).toEqual(broken);
  const g = fixture();
  await g.store.save(customInput({ name: KEY.toUpperCase(), key: KEY3 }), g.version(), "agent");
  await g.store.save(customInput({ key: KEY3 }), g.version(), "agent");
  await g.store.setKey("other", KEY, { api: "x" });
  const lines = JSON.stringify(g.stages);
  for (const secret of [KEY, KEY.toUpperCase(), KEY2, KEY3, g.version()]) expect(lines).not.toContain(secret);
  expect(g.stages.map((line) => line.fields)).toEqual([
    { op: "save", by: "agent", ok: false, reason: "a provider name is 1 to 40 of a-z, 0-9, '.', '_', '-', starting with a letter or a digit" },
    { op: "save", name: "custom", by: "agent", ok: true },
    { op: "key", name: "other", by: "owner", ok: false, reason: "address changed" },
  ]);
});

test("a custom name pi would match to another provider is refused on add, move and remove, and pi does not run", async () => {
  // pi's logout clears the first provider whose id or display name matches, built-ins first: Z.AI is zai's name.
  const f = fixture({ providers: { named: { api: "openai-completions", baseUrl: "https://n.example.com", name: "Team-B", models: [] } } });
  const before = f.bytes();
  const fresh = (name: string): SaveInput => ({ name, api: "openai-completions", baseUrl: "https://fresh.example.com", models: [] });
  for (const by of ["owner", "agent"] as By[]) {
    expect(await f.store.save(fresh("z.ai"), f.version(), by)).toMatchObject({ ok: false, reason: "ambiguous pi login" });
    expect(await f.store.save(fresh("team-b"), f.version(), by)).toMatchObject({ ok: false, reason: "ambiguous pi login" });
  }
  expect(f.bytes()).toEqual(before);
  const g = fixture({ providers: {
    "z.ai": { api: "openai-completions", baseUrl: "https://z.example.com", models: [] },
    "team-b": { api: "openai-completions", baseUrl: "https://b.example.com", models: [] },
    named: { api: "openai-completions", baseUrl: "https://n.example.com", name: "Team-B", models: [] },
  } });
  const held = g.bytes();
  for (const name of ["z.ai", "team-b"]) {
    expect(await g.store.save({ ...fresh(name), baseUrl: "https://moved.example.com" }, g.version(), "owner")).toMatchObject({ ok: false, reason: "ambiguous pi login" });
    expect(await g.store.remove(name, g.version(), "owner")).toMatchObject({ ok: false, reason: "ambiguous pi login" });
  }
  expect(g.bytes()).toEqual(held);
  expect([...f.logouts, ...g.logouts]).toEqual([]);
  // A save that moves nothing needs no logout and goes on; a block whose own name field matches only itself moves.
  expect(await g.store.save({ ...fresh("z.ai"), baseUrl: "https://z.example.com", models: [{ id: "z1" }] }, g.version(), "owner")).toMatchObject({ ok: true });
  expect(await g.store.save({ ...fresh("named"), baseUrl: "https://moved.example.com" }, g.version(), "owner")).toMatchObject({ ok: true });
  expect(g.logouts).toEqual(["named"]);
});

/** Lets the macrotask queue run, so a write that is not held reaches its end before the test looks. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

test("one write at a time: a write waits while another waits on pi, reads the file when its turn comes, and a write that throws frees the lane", async () => {
  // A move of custom is held in pi's logout; a move of other with the same version waits, then is refused before pi runs.
  const f = fixture();
  let release = () => {};
  f.state.hold = new Promise<void>((resolve) => { release = resolve; });
  const version = f.version();
  const first = f.store.save(customInput({ baseUrl: "https://new.example.com" }), version, "owner");
  const second = f.store.save({ name: "other", api: "anthropic-messages", baseUrl: "https://other2.example.com", models: [{ id: "o1" }] }, version, "owner");
  await settle();
  expect(f.logouts).toEqual(["custom"]);
  expect(f.version()).toBe(version);
  release();
  expect(await first).toMatchObject({ ok: true });
  expect(await second).toMatchObject({ ok: false, kind: "stale" });
  expect(f.logouts).toEqual(["custom"]);
  expect(f.json().providers.other?.baseUrl).toBe("https://other.example.com");
  // A setKey in that gap waits too, and commits after the move.
  const g = fixture();
  let free = () => {};
  g.state.hold = new Promise<void>((resolve) => { free = resolve; });
  const moving = g.store.save(customInput({ baseUrl: "https://new.example.com" }), g.version(), "owner");
  const keyed = g.store.setKey("other", KEY3, { api: "anthropic-messages", baseUrl: "https://other.example.com" });
  await settle();
  expect(g.json().providers.other?.apiKey).toBe(KEY2);
  free();
  expect(await moving).toMatchObject({ ok: true });
  expect(await keyed).toMatchObject({ ok: true });
  expect(g.json().providers.custom?.baseUrl).toBe("https://new.example.com");
  expect(g.json().providers.other?.apiKey).toBe(KEY3);
  expect(g.stages.map((line) => line.fields?.op)).toEqual(["save", "key"]);
  // A write that throws frees the lane for the next.
  delete g.state.hold;
  g.state.boom = true;
  await expect(g.store.remove("bare", g.version(), "owner")).rejects.toThrow("config unreadable");
  g.state.boom = false;
  expect(await g.store.remove("bare", g.version(), "owner")).toMatchObject({ ok: true });
});

test("an agent write never waits: while an owner write runs, it answers busy at once, runs no logout and leaves the file byte for byte (k-provtools-1)", async () => {
  // The owner's move of custom is held in pi's logout; the agent's save of other must not queue behind it.
  const f = fixture();
  let release = () => {};
  f.state.hold = new Promise<void>((resolve) => { release = resolve; });
  const version = f.version();
  const before = f.bytes();
  const owner = f.store.save(customInput({ baseUrl: "https://new.example.com" }), version, "owner");
  const agent = await f.store.save({ name: "other", api: "anthropic-messages", baseUrl: "https://other.example.com", models: [{ id: "o1" }] }, version, "agent");
  // The answer came while the owner's write was still held: no turn of the lane, and no logout of the agent's own.
  expect(agent).toEqual({ ok: false, kind: "busy", reason: "another write of models.json is running; nothing was written" });
  expect(f.logouts).toEqual(["custom"]);
  expect(f.bytes()).toEqual(before);
  expect(f.stages).toEqual([{ stage: "provider_store", fields: { op: "save", name: "other", by: "agent", ok: false, reason: "another write of models.json is running; nothing was written" } }]);
  release();
  expect(await owner).toMatchObject({ ok: true });
});

test("pi's logout acts on the agent directory of the file being changed, never the one the shell names", async () => {
  // The store hands the runner the directory of its models.json.
  const f = fixture();
  expect(await f.store.save(customInput({ baseUrl: "https://new.example.com" }), f.version(), "owner")).toMatchObject({ ok: true });
  expect(f.dirs).toEqual([dirname(f.path)]);
  // The runner sets PI_CODING_AGENT_DIR to it, over a different one inherited from the shell; nothing runs pi.
  const inherited = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = "/elsewhere/agent";
  try {
    const calls: { file: string; args: string[]; timeout: number; dir: string | undefined }[] = [];
    const exec: LogoutExec = async (file, args, options) => {
      calls.push({ file, args, timeout: options.timeout, dir: options.env.PI_CODING_AGENT_DIR });
      return { stdout: "No stored credentials for custom.", stderr: "" };
    };
    expect(await piAuthLogout("custom", dirname(f.path), exec)).toEqual({ code: 0, output: "No stored credentials for custom." });
    expect(calls).toEqual([{ file: "pi", args: ["auth", "logout", "custom"], timeout: 10_000, dir: dirname(f.path) }]);
    const unknown: LogoutExec = async () => {
      throw Object.assign(new Error("exit 1"), { code: 1, stdout: "", stderr: 'Unknown provider "custom".' });
    };
    expect(await piAuthLogout("custom", dirname(f.path), unknown)).toEqual({ code: 1, output: 'Unknown provider "custom".' });
  } finally {
    if (inherited === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = inherited;
  }
});

test("a write pi's own rules would refuse leaves the working file byte for byte, with no logout and no backup", async () => {
  // pi drops every provider of a file it refuses (contextWindow and maxTokens are strictly positive).
  const f = fixture();
  const before = f.bytes();
  for (const baseUrl of ["https://llm.example.com/v1", "https://new.example.com"]) {
    expect(await f.store.save(customInput({ baseUrl, models: [{ id: "m1", contextWindow: 0 }, { id: "m2" }] }), f.version(), "owner"))
      .toMatchObject({ ok: false, kind: "refused", reason: "pi would refuse models.json: a value breaks pi's rules (a number, a text or a list in it)" });
    expect(await f.store.save(customInput({ baseUrl, models: [{ id: "m1", maxTokens: -1 }, { id: "m2" }] }), f.version(), "agent"))
      .toMatchObject({ ok: false, reason: "pi would refuse models.json: a value breaks pi's rules (a number, a text or a list in it)" });
  }
  expect(f.bytes().equals(before)).toBe(true);
  expect(f.logouts).toEqual([]);
  expect(existsSync(join(f.root, "backups"))).toBe(false);
  expect(await f.store.save(customInput({ models: [{ id: "m1", contextWindow: 1 }, { id: "m2" }] }), f.version(), "owner")).toMatchObject({ ok: true });
});

test("a stage line names no block that is not in the file, even when the name fits the rule", async () => {
  // 32 lowercase hex digits fit the name rule and can be a pasted key.
  const hex = ["0123456789abcdef", "fedcba9876543210"].join("");
  const f = fixture();
  expect(await f.store.setKey(hex, KEY3, {})).toMatchObject({ ok: false, reason: "no such provider" });
  expect(await f.store.remove(hex, f.version(), "owner")).toMatchObject({ ok: false, reason: "no such provider" });
  expect(await f.store.setKey("other", KEY3, { api: "anthropic-messages", baseUrl: "https://other.example.com" })).toMatchObject({ ok: true });
  expect(JSON.stringify(f.stages)).not.toContain(hex);
  expect(f.stages.map((line) => line.fields?.name)).toEqual([undefined, undefined, "other"]);
});

test("a file pi refuses for a token pasted as a header name is left as it is, and the token is in no reason or stage line", async () => {
  // The token is the key a hand edit pasted where a header name goes, with a value pi refuses (k-provstore-2).
  /** A letter-only token, as a key pasted where a name goes; built so no tracked file holds a key-shaped token. */
  const TOKEN = ["abcdefgh", "ijklmnop", "qrstuvwx"].join("");
  const f = fixture({ providers: { custom: { api: "openai-completions", baseUrl: "https://llm.example.com/v1", headers: { [TOKEN]: null }, models: [{ id: "m1" }] } } });
  const before = f.bytes();
  const keyed = await f.store.setKey("custom", KEY3, { api: "openai-completions", baseUrl: "https://llm.example.com/v1" });
  const saved = await f.store.save(customInput({ models: [{ id: "m1" }] }), f.version(), "owner");
  for (const result of [keyed, saved]) expect(result).toMatchObject({ ok: false, reason: "pi would refuse models.json: a value breaks pi's rules (a number, a text or a list in it)" });
  expect(f.bytes().equals(before)).toBe(true);
  expect(f.logouts).toEqual([]);
  // Removing the broken block leaves a file pi reads, so it goes on.
  const removed = await f.store.remove("custom", f.version(), "owner");
  expect(removed).toMatchObject({ ok: true });
  expect(JSON.stringify([keyed, saved, removed, f.stages])).not.toContain(TOKEN);
});
