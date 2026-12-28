// Purpose: proves the owner's bot routes (k-guardrails-1) as a black box: list, create (201, 409 for a name in use,
// 400 for a reserved or invalid name or field), an update and a delete each guarded by the version the page read
// (stale 409, missing 400, current 200), and a space's members set over its version.
// The gateway runs as a child process (harness.ts); this file imports nothing from src/.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { type Harness, startSandbox } from "./harness";

type Bot = { name: string; text: string; version: string; spaces: string[]; model?: string };
type Space = { conv: string; name: string; members: string[]; version: string };
type BotsList = { bots: Bot[]; spaces: Space[]; main: string; models: string[]; thinking: string[] };

let sandbox: Harness;
beforeAll(async () => {
  sandbox = await startSandbox();
});
afterAll(async () => {
  await sandbox.close();
});

const read = async (): Promise<BotsList> => {
  const response = await sandbox.call("GET", "/api/bots");
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  return (await response.json()) as BotsList;
};

const create = (body: Record<string, unknown>) => sandbox.call("POST", "/api/bots", { body });

test("GET /api/bots answers the bots, spaces, main model and the choices a form offers", async () => {
  const list = await read();
  expect(Array.isArray(list.bots)).toBe(true);
  expect(Array.isArray(list.spaces)).toBe(true);
  expect(list.models).toContain(list.main);
  expect(Array.isArray(list.thinking)).toBe(true);
});

test("a create takes a free valid name once; a name in use is a 409 and a reserved or invalid one a 400", async () => {
  const created = await create({ name: "bot-a", text: "a synthetic bot", model: (await read()).main });
  expect(created.status).toBe(201);
  expect(typeof ((await created.json()) as { version: string }).version).toBe("string");
  expect((await read()).bots.map((bot) => bot.name)).toContain("bot-a");

  expect((await create({ name: "bot-a", text: "again" })).status).toBe(409);
  for (const name of ["butler", "", "a,b", "a/b"]) {
    expect([name, (await create({ name, text: "x" })).status]).toEqual([name, 400]);
  }
  expect((await create({ name: "bot-b", text: 7 })).status).toBe(400);
  expect((await create({ name: "bot-c", text: "x", model: "nobody/none" })).status).toBe(400);
  expect((await create({ name: "bot-d", text: "x", thinking: "not-a-level" })).status).toBe(400);
});

test("an update needs the version the page read: stale is a 409 with the version now, current is a 200", async () => {
  expect((await create({ name: "bot-u", text: "first" })).status).toBe(201);
  const before = (await read()).bots.find((bot) => bot.name === "bot-u");
  if (before === undefined) throw new Error("bot-u is not listed");

  const stale = await sandbox.call("PUT", "/api/bots/bot-u", { body: { text: "lost", version: "stale-version" } });
  expect(stale.status).toBe(409);
  expect(((await stale.json()) as { version: string }).version).toBe(before.version);

  const saved = await sandbox.call("PUT", "/api/bots/bot-u", { body: { text: "second", version: before.version } });
  expect(saved.status).toBe(200);
  const after = (await read()).bots.find((bot) => bot.name === "bot-u");
  expect(after?.text).toBe("second");
  expect(after?.version).not.toBe(before.version);

  // The version read before the save is stale now: the second writer is refused, not silently applied.
  expect((await sandbox.call("PUT", "/api/bots/bot-u", { body: { text: "late", version: before.version } })).status).toBe(409);
  expect((await sandbox.call("PUT", "/api/bots/bot-u", { body: { text: "no version" } })).status).toBe(400);
  expect((await sandbox.call("PUT", "/api/bots/nobody", { body: { text: "x", version: "v" } })).status).toBe(404);
});

test("PUT /api/members assigns a bot to a created space over the space's version", async () => {
  expect((await create({ name: "bot-m", text: "member" })).status).toBe(201);
  const made = await sandbox.call("POST", "/api/conversations/spaces", { body: { name: "space-m" } });
  const { conv } = (await made.json()) as { conv: string };
  const space = (await read()).spaces.find((one) => one.conv === conv);
  if (space === undefined) throw new Error("space-m is not listed");

  expect((await sandbox.call("PUT", "/api/members", { body: { conv, members: ["butler"], version: space.version } })).status).toBe(400);
  expect((await sandbox.call("PUT", "/api/members", { body: { conv, members: ["bot-m"], version: "stale" } })).status).toBe(409);
  const saved = await sandbox.call("PUT", "/api/members", { body: { conv, members: ["bot-m"], version: space.version } });
  expect(saved.status).toBe(200);
  const list = await read();
  expect(list.spaces.find((one) => one.conv === conv)?.members).toEqual(["bot-m"]);
  expect(list.bots.find((bot) => bot.name === "bot-m")?.spaces).toEqual(["space-m"]);
});

test("a delete needs the version: missing is a 400, stale a 409, current a 200 and the bot is gone", async () => {
  expect((await create({ name: "bot-x", text: "doomed" })).status).toBe(201);
  const bot = (await read()).bots.find((one) => one.name === "bot-x");
  if (bot === undefined) throw new Error("bot-x is not listed");
  expect((await sandbox.call("DELETE", "/api/bots/bot-x")).status).toBe(400);
  expect((await sandbox.call("DELETE", "/api/bots/bot-x?version=stale")).status).toBe(409);
  expect((await sandbox.call("DELETE", `/api/bots/bot-x?version=${encodeURIComponent(bot.version)}`)).status).toBe(200);
  expect((await read()).bots.map((one) => one.name)).not.toContain("bot-x");
  expect((await sandbox.call("DELETE", `/api/bots/bot-x?version=${encodeURIComponent(bot.version)}`)).status).toBe(404);
});
