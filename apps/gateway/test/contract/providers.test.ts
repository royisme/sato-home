// Purpose: proves the owner's provider routes (k-guardrails-1) as a black box: a no-store list, a create that checks
// its fields (400), refuses a key while keys.page is off (403) and a name in use (400), and a version-checked delete
// that removes the block, all with no network probe run by the sandbox.
// The gateway runs as a child process (harness.ts); this file imports nothing from src/.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { type Harness, startSandbox } from "./harness";

type Providers = { version: string; keysPage: boolean; providers: { name: string; users: string[] }[] };

/** A synthetic block: a documentation address and one model id, never called. */
const BLOCK = { name: "contract", api: "openai-completions", baseUrl: "https://llm.example.com/v1", models: [{ id: "m1" }] };

let sandbox: Harness;
beforeAll(async () => {
  sandbox = await startSandbox();
});
afterAll(async () => {
  await sandbox.close();
});

const read = async (): Promise<Providers> => {
  const response = await sandbox.call("GET", "/api/providers");
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  return (await response.json()) as Providers;
};

test("GET /api/providers lists the blocks, the version and keys.page", async () => {
  const list = await read();
  expect(typeof list.version).toBe("string");
  expect(list.keysPage).toBe(false);
  expect(Array.isArray(list.providers)).toBe(true);
});

test("a create checks its body, then writes once; a key while keys.page is off is a 403", async () => {
  const { version } = await read();
  expect((await sandbox.call("POST", "/api/providers", { body: { ...BLOCK } })).status).toBe(400);
  expect((await sandbox.call("POST", "/api/providers", { body: { ...BLOCK, models: "m1", version } })).status).toBe(400);
  expect((await sandbox.call("POST", "/api/providers", { body: { ...BLOCK, name: 3, version } })).status).toBe(400);
  expect((await sandbox.call("POST", "/api/providers", { body: { ...BLOCK, key: "", version } })).status).toBe(403);

  const created = await sandbox.call("POST", "/api/providers", { body: { ...BLOCK, version } });
  expect(created.status).toBe(201);
  const after = await read();
  expect(after.providers.map((one) => one.name)).toContain("contract");
  expect(after.version).not.toBe(version);
  expect((await sandbox.call("POST", "/api/providers", { body: { ...BLOCK, version: after.version } })).status).toBe(400);
});

test("a delete needs the current version and removes the block", async () => {
  const before = await read();
  if (!before.providers.some((one) => one.name === "contract")) {
    expect((await sandbox.call("POST", "/api/providers", { body: { ...BLOCK, version: before.version } })).status).toBe(201);
  }
  const { version } = await read();
  expect((await sandbox.call("DELETE", "/api/providers/contract")).status).toBe(400);
  expect((await sandbox.call("DELETE", "/api/providers/contract?version=stale")).status).toBe(409);
  expect((await sandbox.call("DELETE", `/api/providers/contract?version=${encodeURIComponent(version)}`)).status).toBe(200);
  expect((await read()).providers.map((one) => one.name)).not.toContain("contract");
});

test("none of these routes ran a provider probe", () => {
  expect(sandbox.extraLines().filter((line) => line.includes('"probe"'))).toEqual([]);
});
