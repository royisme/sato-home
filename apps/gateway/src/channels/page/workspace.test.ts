// k-webui-artifact-1: the read-only workspace routes stay inside a space's real folder, refuse traversal, symlink
// escapes, secret names and binary files, scrub the owner's keys from files, diffs and task objectives, read only a
// repository whose top is the space itself, list tasks active first, and sit behind the page's token and Origin
// checks. A temp run directory, a real in-memory database and real `git`; no model.
// Caller: `bun test`.

import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../../db/open";
import { startGateway, tokenInPage, type GatewayState } from "./gateway";
import type { PageConv } from "./page-files";
import { handleWorkspaceRequest, type WorkspaceDoor } from "./workspace";
import { isSecretPath } from "../../agent/deliverables";

const SECRET = "env-value-0123456789abcdefgh";
const BASE = "http://127.0.0.1:3000";
const EMPTY_STATE: GatewayState = {
  voice: "IDLE", tasks: [], requests: [], notifications: [],
  oralApproval: null, history: { day: "2026-12-26", timeZone: "UTC", approvals: [], tasks: [] }, notes: null,
};
const NAMES: Record<string, string> = { "thread:id:1": "books", "thread:id:2": "empty" };

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const git = (cwd: string, ...args: string[]) => {
  const run = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t", "-c", "init.defaultBranch=main", ...args], { cwd });
  if (run.exitCode !== 0) throw new Error(run.stderr.toString());
};

async function rig() {
  const home = mkdtempSync(join(tmpdir(), "ha-workspace-"));
  roots.push(home);
  const runDir = join(home, "run");
  const space = join(runDir, "workspace", "books");
  mkdirSync(join(space, "notes"), { recursive: true });
  mkdirSync(join(space, "node_modules"));
  writeFileSync(join(space, "readme.md"), `hello\nkey ${SECRET}\n`);
  writeFileSync(join(space, ".hidden"), "x");
  writeFileSync(join(space, ".env"), `KEY=${SECRET}`);
  writeFileSync(join(space, "blob.bin"), new Uint8Array([1, 0, 2]));
  writeFileSync(join(space, "big.txt"), "a".repeat(70 * 1024));
  writeFileSync(join(space, "notes", "b.txt"), "b");
  writeFileSync(join(home, "outside.txt"), "outside");
  symlinkSync(join(home, "outside.txt"), join(space, "out-link.txt"));
  symlinkSync(home, join(space, "out-dir"));
  symlinkSync(join(space, "notes"), join(space, "in-link"));
  const db = await openDb(":memory:");
  const door: WorkspaceDoor = {
    runDir, database: db.database, envValues: () => [SECRET],
    addressable: (conv: string): conv is PageConv => conv === "chat" || conv in NAMES,
    nameOf: (conv) => NAMES[conv],
  };
  const get = async (path: string) => {
    const url = new URL(`${BASE}${path}`);
    return handleWorkspaceRequest(new Request(url), url, door);
  };
  return { home, runDir, space, db, door, get };
}

test("files: a folder's children, folders first, no dotfiles, node_modules or links out; a missing space folder is empty", async () => {
  const { get } = await rig();
  const response = await get("/api/workspace/files?conv=thread:id:1");
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const body = await response.json();
  expect(body.rootExists).toBe(true);
  expect(body.entries.map((e: { name: string; kind: string }) => `${e.kind}:${e.name}`)).toEqual([
    "dir:in-link", "dir:notes", "file:big.txt", "file:blob.bin", "file:readme.md",
  ]);
  const sub = await (await get("/api/workspace/files?conv=thread:id:1&sub=notes")).json();
  expect(sub).toEqual({ rootExists: true, sub: "notes", entries: [{ name: "b.txt", path: "notes/b.txt", kind: "file", bytes: 1 }] });
  expect(await (await get("/api/workspace/files?conv=thread:id:2")).json()).toEqual({ rootExists: false, sub: "", entries: [] });
});

test("traversal is refused: .., an absolute path, a null byte, a symlink out; an unknown conversation is 400; a write is 405", async () => {
  const { get, home } = await rig();
  expect((await get("/api/workspace/files?conv=thread:id:1&sub=../..")).status).toBe(400);
  expect((await get(`/api/workspace/files?conv=thread:id:1&sub=${encodeURIComponent(home)}`)).status).toBe(400);
  expect((await get("/api/workspace/file?conv=thread:id:1&path=notes%00b.txt")).status).toBe(400);
  expect((await get("/api/workspace/file?conv=thread:id:1&path=notes/../../x")).status).toBe(400);
  expect((await get("/api/workspace/files?conv=thread:id:1&sub=out-dir")).status).toBe(403);
  expect((await get("/api/workspace/file?conv=thread:id:1&path=out-link.txt")).status).toBe(403);
  expect((await get("/api/workspace/files?conv=thread:id:9")).status).toBe(400);
  expect((await get("/api/workspace/files")).status).toBe(400);
  const url = new URL(`${BASE}/api/workspace/file?conv=chat&path=x`);
  expect((await handleWorkspaceRequest(new Request(url, { method: "POST" }), url, (await rig()).door)).status).toBe(405);
});

test("file: text is scrubbed and capped; a secret name is 403; a binary file is 415", async () => {
  const { get, space } = await rig();
  writeFileSync(join(space, ".npmrc"), "x");
  mkdirSync(join(space, ".git"));
  writeFileSync(join(space, ".git/config"), "x");
  symlinkSync(join(space, ".env"), join(space, "harmless.txt"));
  writeFileSync(join(space, "Secrets of the Sea.epub"), "book");
  const readme = await get("/api/workspace/file?conv=thread:id:1&path=readme.md");
  expect(readme.headers.get("cache-control")).toBe("no-store");
  expect(await readme.json()).toEqual({ path: "readme.md", name: "readme.md", bytes: 11 + SECRET.length, truncated: false, content: "hello\nkey [secret]\n" });
  const linked = await (await get("/api/workspace/file?conv=thread:id:1&path=in-link/b.txt")).json();
  expect(linked.path).toBe("notes/b.txt");
  const big = await (await get("/api/workspace/file?conv=thread:id:1&path=big.txt")).json();
  expect(big.truncated).toBe(true);
  expect(big.content.length).toBe(64 * 1024);
  for (const path of [".env", ".npmrc", ".git/config", "harmless.txt", "out-link.txt"]) {
    expect((await get(`/api/workspace/file?conv=thread:id:1&path=${encodeURIComponent(path)}`)).status).toBe(403);
  }
  expect((await get("/api/workspace/file?conv=thread:id:1&path=Secrets%20of%20the%20Sea.epub")).status).toBe(200);
  expect((await get("/api/workspace/file?conv=thread:id:1&path=blob.bin")).status).toBe(415);
  expect((await get("/api/workspace/file?conv=thread:id:1&path=notes")).status).toBe(400);
  expect(["id_rsa", "id_rsa.pub", "server.pem", "a.key", ".env.local", "credentials.json", "secrets.yaml", "keys.json"].every(isSecretPath)).toBe(true);
  expect(["notes.md", "Secrets of the Sea.epub", "id_photo.jpg"].every((name) => !isSecretPath(name))).toBe(true);
});

test("diff: no repository, or a parent repository, is unavailable; the space's own repository shows status and a scrubbed diff", async () => {
  const { get, runDir, space } = await rig();
  const none = { available: false, status: "", diff: "", truncated: false };
  expect(await (await get("/api/workspace/diff?conv=thread:id:1")).json()).toEqual(none);
  // A repository around every space (the main workspace) must not show the books space its siblings.
  git(join(runDir, "workspace"), "init", "-q");
  expect(await (await get("/api/workspace/diff?conv=thread:id:1")).json()).toEqual(none);
  git(space, "init", "-q");
  git(space, "add", "readme.md");
  git(space, "commit", "-q", "-m", "one");
  writeFileSync(join(space, "readme.md"), `hello\ntoken ${SECRET}\n`);
  const response = await get("/api/workspace/diff?conv=thread:id:1");
  expect(response.headers.get("cache-control")).toBe("no-store");
  const body = await response.json();
  expect(body.available).toBe(true);
  expect(body.truncated).toBe(false);
  expect(body.status).toContain(" M readme.md");
  expect(body.diff).toContain("+token [secret]");
  expect(JSON.stringify(body)).not.toContain(SECRET);
});

test("tasks: the room's tasks, active first then newest, objectives scrubbed; chat also takes tasks with no conv", async () => {
  const { get, db } = await rig();
  const add = (id: string, state: string, conv: string | null, at: number) => db.database.run(
    `INSERT INTO ha_tasks (id, project, request_key, objective, constraints, acceptance, state, executor, conv, created_at)
     VALUES (?, 'p', ?, ?, '[]', '[]', ?, 'pi', ?, ?)`,
    id, `rk-${id}`, `do ${id} with ${SECRET}`, state, conv, at,
  );
  await add("old-done", "succeeded", "thread:id:1", 1);
  await add("new-done", "succeeded", "thread:id:1", 3);
  await add("queued", "queued", "thread:id:1", 2);
  await add("other", "running", "thread:id:2", 4);
  await add("legacy", "running", null, 5);
  const response = await get("/api/workspace/tasks?conv=thread:id:1");
  expect(response.headers.get("cache-control")).toBe("no-store");
  const body = await response.json();
  expect(body.tasks.map((t: { id: string }) => t.id)).toEqual(["queued", "new-done", "old-done"]);
  expect(body.tasks[0]).toEqual({ id: "queued", state: "queued", objective: "do queued with [secret]", executor: "pi", updatedAt: 2 });
  const chat = await (await get("/api/workspace/tasks?conv=chat")).json();
  expect(chat.tasks.map((t: { id: string }) => t.id)).toEqual(["legacy"]);
});

test("auth parity: no token or a foreign Origin is refused, as for /api/conversations; the page's token reads", async () => {
  const { door } = await rig();
  const gateway = startGateway({
    port: 0, workspace: door,
    createTurn: () => { throw new Error("HTTP must not create a Turn"); },
    state: async () => EMPTY_STATE, onClientState() {}, onNotificationAck() {},
  });
  try {
    const base = `http://127.0.0.1:${gateway.port}`;
    const token = tokenInPage(await (await fetch(`${base}/`)).text())!;
    for (const route of ["/api/workspace/files?conv=thread:id:1", "/api/conversations"]) {
      expect((await fetch(`${base}${route}`)).status).toBe(403);
      const sep = route.includes("?") ? "&" : "?";
      expect((await fetch(`${base}${route}${sep}token=${token}`, { headers: { origin: "http://evil.example" } })).status).toBe(403);
    }
    const ok = await fetch(`${base}/api/workspace/files?conv=thread:id:1&token=${token}`);
    expect(ok.status).toBe(200);
    expect((await ok.json()).rootExists).toBe(true);
  } finally {
    await gateway.stop();
  }
});
