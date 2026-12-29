// Proves the artifact reads, file exclusions, page authorization and download ranges without a listener or a model.
import { expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createImageRefs } from "../../agent/image-refs";
import { openDb } from "../../db/open";
import { createThreads } from "../../coordinator/threads";
import { handleArtifactsRequest, type ArtifactsDoor } from "./artifacts";
import { startGateway, tokenInPage } from "./gateway";
import { checked, createPageFiles, handlePageFileRequest, type PageConv } from "./page-files";
import { handleWorkspaceRequest, type WorkspaceDoor } from "./workspace";

const SECRET = "example-artifact-key-value";
const HOST = "127.0.0.1:3000";
const BASE = `http://${HOST}`;

async function fixture(layout: "home-link" | "persona" = "home-link") {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "ha-artifacts-")));
  const runDir = join(home, "run");
  const worktree = join(runDir, "workspace", "books");
  mkdirSync(worktree, { recursive: true });
  if (layout === "persona") mkdirSync(join(runDir, "persona"));
  else {
    mkdirSync(join(runDir, "home"));
    symlinkSync(join(runDir, "home"), join(runDir, "persona"));
  }
  const db = await openDb(":memory:");
  const threads = createThreads(db.database);
  const opened = await db.database.transaction((tx) => threads.open("books", tx));
  opened.apply();
  const door: ArtifactsDoor = { runDir, database: db.database, nameOf: threads.nameOf, envValues: () => [SECRET] };
  const get = (route = "") => {
    const url = new URL(`${BASE}/api/artifacts${route}`);
    return handleArtifactsRequest(new Request(url), url, door);
  };
  const file = (path: string, text: string | Uint8Array = "hello") => {
    const full = join(runDir, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, text);
    return full;
  };
  const add = (row: { kind: string; conv: string | null; payload: Record<string, unknown>; at: number }) =>
    db.database.transaction((tx) => tx.get<{ seq: number }>(
      "INSERT INTO ha_events (at, kind, conv, task, payload) VALUES (?, ?, ?, NULL, ?) RETURNING seq",
      row.at, row.kind, row.conv, JSON.stringify(row.payload),
    )).then((inserted) => inserted!.seq);
  const result = async (id: string, at: number, conv: string | null, paths: string[],
    options: { worktree?: string | null; objective?: string } = {}) => {
    await db.database.transaction(async (tx) => {
      await tx.run(`INSERT OR IGNORE INTO ha_tasks (id, project, request_key, objective, constraints, acceptance, state, executor, created_at, conv, worktree_path)
        VALUES (?, 'p', ?, ?, '[]', '[]', 'succeeded', 'pi', 0, ?, ?)`,
        id, id, options.objective ?? `Report ${id}`, conv, options.worktree === undefined ? worktree : options.worktree);
      const seq = await tx.get<{ n: number }>("SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM ha_task_events WHERE task = ?", id);
      await tx.run("INSERT INTO ha_task_events (task, seq, kind, created_at, payload) VALUES (?, ?, 'result', ?, ?)",
        id, seq!.n, at, JSON.stringify({ type: "result", text: paths.map((path) => `FILE: ${path}`).join("\n") }));
    });
  };
  return { home, runDir, worktree, door, threads, thread: opened.conv, get, file, add, result, close: async () => {
    await db.close();
    rmSync(home, { recursive: true, force: true });
  } };
}

test("lists widgets and charts and task and message files, merges namings and filters by stored conversation", async () => {
  const f = await fixture();
  try {
    const widget = await f.add({ kind: "widget", conv: "self", at: 1, payload: { widget: { kind: "html", title: `Widget ${SECRET}`, html: "<p>Hello</p>" } } });
    const chart = await f.add({ kind: "widget", conv: f.thread, at: 2, payload: { widget: { kind: "chart", title: "Chart", chartType: "bar", data: [{ label: "Test", value: 1 }] } } });
    const relative = f.file("workspace/books/relative.txt");
    const absolute = f.file("workspace/books/absolute.txt");
    const messageFile = f.file("workspace/books/message.txt");
    const shared = f.file("workspace/books/shared.txt");
    const multi1 = f.file("workspace/books/multi1.txt");
    const multi2 = f.file("workspace/books/multi2.txt");
    f.file("workspace/books/relative-null.txt");
    await f.result("relative-task", 3, "telegram", ["relative.txt"]);
    await f.result("absolute-task", 4, "device", [absolute], { worktree: null });
    await f.result("relative-null-task", 4, "device", ["relative-null.txt"], { worktree: null });
    await f.add({ kind: "agent_said", conv: f.thread, at: 5, payload: { full: `See ${messageFile}.`, source: "page" } });
    await f.result("shared-task", 6, "telegram", ["shared.txt"], { objective: `Task ${SECRET}` });
    await f.add({ kind: "agent_said", conv: f.thread, at: 7, payload: { full: `See ${shared}.`, source: "page" } });
    await f.result("multi-task", 8, "chat", ["multi1.txt"]);
    await f.result("multi-task", 9, "chat", ["multi2.txt"]);

    const response = await f.get();
    expect(response.headers.get("cache-control")).toBe("no-store");
    const list = await response.json();
    expect(list.truncated).toBe(false);
    expect(list.items.map((item: { at: number }) => item.at)).toEqual([9, 8, 7, 5, 4, 3, 2, 1]);
    const byId = new Map(list.items.map((item: { id: string }) => [item.id, item]));
    expect(byId.get(`w:${widget}`)).toEqual({ id: `w:${widget}`, kind: "html", title: "Widget [secret]", at: 1, conv: "self", space: null });
    expect(byId.get(`w:${chart}`)).toEqual({ id: `w:${chart}`, kind: "chart", title: "Chart", at: 2, conv: f.thread, space: "books" });
    expect(byId.get("f:workspace/books/shared.txt")).toEqual({
      id: "f:workspace/books/shared.txt", kind: "file", title: "shared.txt", path: shared, bytes: 5,
      modifiedAt: statSync(shared).mtimeMs, at: 7, conv: f.thread, space: "books",
      task: { id: "shared-task", objective: "Task [secret]" },
    });
    expect(byId.get("f:workspace/books/message.txt")).toMatchObject({ at: 5, conv: f.thread, space: "books" });
    expect(byId.get("f:workspace/books/absolute.txt")).toMatchObject({ at: 4, conv: "device", space: null, task: { id: "absolute-task" } });
    expect(byId.get("f:workspace/books/relative.txt")).toMatchObject({ at: 3, conv: "telegram", space: null, task: { id: "relative-task" } });
    expect(byId.get("f:workspace/books/relative-null.txt")).toBeUndefined();
    expect(byId.get("f:workspace/books/multi1.txt")).toMatchObject({ at: 8, conv: "chat", task: { id: "multi-task" } });
    expect(byId.get("f:workspace/books/multi2.txt")).toMatchObject({ at: 9, conv: "chat", task: { id: "multi-task" } });
    expect(list.items.some((item: Record<string, unknown>) => "html" in item || "data" in item)).toBe(false);

    const telegram = await (await f.get("?conv=telegram")).json();
    expect(telegram.items.map((item: { id: string }) => item.id)).toEqual(["f:workspace/books/shared.txt", "f:workspace/books/relative.txt"]);
    expect(telegram.items[0]).toMatchObject({ at: 6, conv: "telegram", space: null, task: { id: "shared-task", objective: "Task [secret]" } });
    const self = await (await f.get("?conv=self")).json();
    expect(self.items.map((item: { id: string }) => item.id)).toEqual([`w:${widget}`]);
    const device = await (await f.get("?conv=device")).json();
    expect(device.items.map((item: { id: string }) => item.id)).toEqual(["f:workspace/books/absolute.txt"]);
    const thread = await (await f.get(`?conv=${f.thread}`)).json();
    expect(thread.items.map((item: { id: string }) => item.id)).toEqual([
      "f:workspace/books/shared.txt", "f:workspace/books/message.txt", `w:${chart}`,
    ]);
    expect(thread.items[0].task).toBeUndefined();
    expect(await (await f.get("?conv=unknown")).json()).toEqual({ items: [], truncated: false });
    expect(await (await f.get("?conv=")).json()).toEqual(list);
    expect(await (await f.get(`/widget?seq=${widget}`)).json()).toEqual({
      kind: "html", title: "Widget [secret]", html: "<p>Hello</p>",
    });
    expect(await (await f.get(`/widget?seq=${chart}`)).json()).toEqual({
      kind: "chart", title: "Chart", chartType: "bar", data: [{ label: "Test", value: 1 }],
    });
    const messageSeq = await f.add({ kind: "agent_said", conv: f.thread, at: 10, payload: { full: "no widget", source: "page" } });
    expect((await f.get(`/widget?seq=${messageSeq}`)).status).toBe(404);
  } finally {
    await f.close();
  }
});

test("excludes files outside, secret names, links to secrets, uploads, agent directories, folders and deleted files", async () => {
  const f = await fixture("home-link");
  try {
    const outside = join(f.home, "outside.txt");
    writeFileSync(outside, "outside");
    const escape = join(f.worktree, "escape.txt");
    symlinkSync(outside, escape);
    const env = f.file("workspace/books/.env");
    const gitConfig = f.file("workspace/books/.git/config");
    const harmless = join(f.worktree, "harmless.txt");
    symlinkSync(env, harmless);
    const upload = f.file("workspace/books/uploads/server.key");
    const rootUpload = f.file("workspace/uploads/owner.txt");
    const skill = f.file("skill-lib/skill.md");
    const homeNote = f.file("home/note.md");
    const personaNote = join(f.runDir, "persona/note.md");
    const folder = join(f.worktree, "folder");
    mkdirSync(folder);
    const deleted = f.file("workspace/books/deleted.txt");
    unlinkSync(deleted);
    const unnamed = f.file("workspace/books/unnamed.txt");
    const paths = [outside, escape, env, gitConfig, harmless, upload, rootUpload, skill, homeNote, personaNote, folder, deleted];
    await f.result("excluded", 10, "telegram", paths);
    await f.add({ kind: "agent_said", conv: f.thread, at: 11, payload: { full: paths.join(" "), source: "page" } });
    expect(await (await f.get()).json()).toEqual({ items: [], truncated: false });
    for (const path of [...paths, unnamed, "relative.txt", ""]) {
      expect((await f.get(`/text?path=${encodeURIComponent(path)}`)).status).toBe(404);
    }
    expect(checked(env, f.runDir)).toEqual({ refused: "secret-looking name" });
    expect(checked(harmless, f.runDir)).toEqual({ refused: "secret-looking name" });
    expect(checked(upload, f.runDir)).toMatchObject({ upload: true });
  } finally {
    await f.close();
  }
  const persona = await fixture("persona");
  try {
    const own = persona.file("persona/note.md");
    await persona.result("own-persona", 1, "telegram", [own]);
    expect(await (await persona.get()).json()).toEqual({ items: [], truncated: false });
    expect((await persona.get(`/text?path=${encodeURIComponent(own)}`)).status).toBe(404);
  } finally {
    await persona.close();
  }
});

test("the conversation file route refuses secrets, allows uploads and ordinary names, and gives no secret cards", async () => {
  const f = await fixture();
  try {
    const env = f.file("workspace/books/.env");
    const npmrc = f.file("workspace/books/.npmrc");
    const gitConfig = f.file("workspace/books/.git/config");
    const harmless = join(f.worktree, "harmless.txt");
    symlinkSync(env, harmless);
    const upload = f.file("workspace/uploads/server.key", Uint8Array.of(1, 2, 3));
    const book = f.file("workspace/books/Secrets of the Sea.epub", "book");
    const photo = f.file("workspace/books/id_photo.jpg", "photo");
    const files = createPageFiles({ runDir: f.runDir, nameOf: f.door.nameOf, imageRefs: createImageRefs() });
    const download = (path: string) => {
      const url = new URL(`${BASE}/api/conversations/file?path=${encodeURIComponent(path)}`);
      return handlePageFileRequest(new Request(url), url, files);
    };
    for (const path of [env, npmrc, gitConfig, harmless]) {
      const response = await download(path);
      expect(response.status).toBe(403);
      expect(await response.text()).toBe("secret-looking name");
    }
    expect(new Uint8Array(await (await download(upload)).arrayBuffer())).toEqual(Uint8Array.of(1, 2, 3));
    expect((await download(book)).status).toBe(200);
    expect((await download(photo)).status).toBe(200);
    expect(files.filesIn(`${env} ${npmrc} ${gitConfig} ${harmless}`)).toEqual([]);
    expect(files.filesIn(photo)).toEqual([{ path: photo, name: "id_photo.jpg", bytes: 5 }]);
    expect(files.filesIn(book)).toEqual([]);

    const workspaceDoor: WorkspaceDoor = {
      runDir: f.runDir, database: f.door.database, nameOf: f.door.nameOf, envValues: () => [SECRET],
      addressable: (conv: string): conv is PageConv => conv === "chat" || f.threads.has(conv),
    };
    const workspace = async (path: string) => {
      const url = new URL(`${BASE}/api/workspace/file?conv=${f.thread}&path=${encodeURIComponent(path)}`);
      return handleWorkspaceRequest(new Request(url), url, workspaceDoor);
    };
    for (const path of [".env", ".npmrc", ".git/config", "harmless.txt"]) expect((await workspace(path)).status).toBe(403);
    expect((await workspace("Secrets of the Sea.epub")).status).toBe(200);
    expect((await workspace("id_photo.jpg")).status).toBe(200);
  } finally {
    await f.close();
  }
});

test("scrubs titles, objectives and preview text; caps a 2 MiB file; refuses binary previews", async () => {
  const f = await fixture();
  try {
    const widget = await f.add({ kind: "widget", conv: "self", at: 1, payload: { widget: {
      kind: "html", title: `Title ${SECRET}`, description: `Description ${SECRET}`, html: `<p>${SECRET}</p>`,
    } } });
    const chart = await f.add({ kind: "widget", conv: "self", at: 2, payload: { widget: {
      kind: "chart", title: "Chart", chartType: "line", data: [{ label: `Point ${SECRET}`, value: 1 }],
    } } });
    const report = f.file("workspace/books/report.txt", `Report ${SECRET}`);
    const linkText = "See https://example.com/jobs/run-0a1b2c3d-4e5f-6a7b-8c9d-0e1f2a3b4c5d";
    const link = f.file("workspace/books/link.txt", linkText);
    const alias = join(f.runDir, "alias.txt");
    symlinkSync(report, alias);
    const binary = f.file("workspace/books/binary.bin", Uint8Array.of(65, 0, 66));
    const invalid = f.file("workspace/books/invalid.bin", Uint8Array.of(65, 255, 66));
    const big = f.file("workspace/books/big.txt", "x".repeat(2 * 1024 * 1024));
    await f.result("scrubbed-task", 3, "telegram", ["report.txt", "binary.bin", "invalid.bin", "big.txt", "link.txt"], { objective: `Objective ${SECRET}` });
    const list = await (await f.get()).json();
    expect(list.items.find((item: { id: string }) => item.id === `w:${widget}`).title).toBe("Title [secret]");
    expect(list.items.find((item: { id: string }) => item.id === "f:workspace/books/report.txt").task.objective).toBe("Objective [secret]");
    const widgetBody = await (await f.get(`/widget?seq=${widget}`)).json();
    expect(widgetBody).toEqual({ kind: "html", title: "Title [secret]", description: "Description [secret]", html: "<p>[secret]</p>" });
    expect(await (await f.get(`/widget?seq=${chart}`)).json()).toEqual({
      kind: "chart", title: "Chart", chartType: "line", data: [{ label: "Point [secret]", value: 1 }],
    });
    const preview = (path: string) => f.get(`/text?path=${encodeURIComponent(path)}`);
    expect(await (await preview(report)).json()).toEqual({ name: "report.txt", bytes: statSync(report).size, truncated: false, content: "Report [secret]" });
    expect(await (await preview(link)).json()).toEqual({ name: "link.txt", bytes: statSync(link).size, truncated: false, content: linkText });
    expect(await (await preview(alias)).json()).toMatchObject({ name: "report.txt", content: "Report [secret]" });
    expect((await preview(binary)).status).toBe(415);
    expect((await preview(invalid)).status).toBe(415);
    const large = await (await preview(big)).json();
    expect(large.truncated).toBe(true);
    expect(large.bytes).toBe(2 * 1024 * 1024);
    expect(large.content).toHaveLength(1024 * 1024);
    expect((await preview(f.file("workspace/books/unnamed.txt"))).status).toBe(404);
  } finally {
    await f.close();
  }
});

test("the text route reads a listed file before the 500-item list cut and reports truncation", async () => {
  const f = await fixture();
  try {
    const old = f.file("workspace/books/old.txt", "old");
    await f.result("old-task", 0, "telegram", ["old.txt"]);
    for (let at = 1; at <= 500; at++) {
      await f.add({ kind: "widget", conv: "chat", at, payload: { widget: { kind: "html", title: `W${at}`, html: "" } } });
    }
    const list = await (await f.get()).json();
    expect(list.items).toHaveLength(500);
    expect(list.truncated).toBe(true);
    expect(list.items.some((item: { id: string }) => item.id === "f:workspace/books/old.txt")).toBe(false);
    expect((await f.get(`/text?path=${encodeURIComponent(old)}`)).status).toBe(200);
    const chat = await (await f.get("?conv=chat")).json();
    expect(chat.items).toEqual(list.items);
    expect(chat.truncated).toBe(false);
  } finally {
    await f.close();
  }
});

test("artifact routes require the page token, Host and Origin, and only serve GET", async () => {
  const f = await fixture();
  // boundary: the gateway only reads the server's port, request IP and stop method for this auth test.
  const server = { port: 3000, requestIP: () => ({ address: "127.0.0.1", port: 54321, family: "IPv4" }), stop() {} } as unknown as Bun.Server<unknown>;
  const serve = spyOn(Bun, "serve").mockReturnValue(server);
  try {
    startGateway({ port: 3000, artifacts: f.door, createTurn() { throw new Error("unexpected turn"); },
      async state() { throw new Error("unexpected state"); }, onClientState() {}, onNotificationAck() {} });
    const options = serve.mock.calls[0]![0];
    if (!("fetch" in options) || typeof options.fetch !== "function") throw new Error("missing gateway fetch callback");
    const fetch = options.fetch;
    const send = async (path: string, method = "GET", headers: Record<string, string> = {}) => {
      const response = await fetch.call(server, new Request(`${BASE}${path}`, { method, headers: { host: HOST, ...headers } }), server);
      if (!(response instanceof Response)) throw new Error("missing gateway response");
      return response;
    };
    const token = tokenInPage(await (await send("/voice/")).text());
    expect(token).toBeDefined();
    for (const route of ["/api/artifacts", "/api/artifacts/widget", "/api/artifacts/text"]) {
      const unauthenticated = await send(route);
      expect(unauthenticated.status).toBe(403);
      expect(unauthenticated.headers.get("cache-control")).toBe("no-store");
    }
    const route = `/api/artifacts?token=${token}`;
    expect((await send(route, "GET", { host: "example.invalid" })).status).toBe(403);
    expect((await send(route, "GET", { origin: "https://example.invalid" })).status).toBe(403);
    const post = await send(route, "POST");
    expect(post.status).toBe(405);
    expect(post.headers.get("cache-control")).toBe("no-store");
    expect(await (await send(route, "GET", { origin: BASE })).json()).toEqual({ items: [], truncated: false });
  } finally {
    serve.mockRestore();
    await f.close();
  }
});

test("the conversation download route serves one byte range and ignores other range forms", async () => {
  const f = await fixture();
  try {
    const path = f.file("recordings/clip.wav", Uint8Array.of(10, 20, 30, 40, 50));
    const files = createPageFiles({ runDir: f.runDir, nameOf: f.door.nameOf, imageRefs: createImageRefs() });
    const url = new URL(`${BASE}/api/conversations/file?path=${encodeURIComponent(path)}`);
    const request = (range?: string) => handlePageFileRequest(new Request(url, range === undefined ? {} : { headers: { range } }), url, files);
    const full = [10, 20, 30, 40, 50];
    for (const [range, expected, contentRange] of [
      ["bytes=1-2", [20, 30], "bytes 1-2/5"], ["bytes=2-", [30, 40, 50], "bytes 2-4/5"],
      ["bytes=-2", [40, 50], "bytes 3-4/5"], ["bytes=3-99", [40, 50], "bytes 3-4/5"],
    ] as const) {
      const response = await request(range);
      expect(response.status).toBe(206);
      expect(response.headers.get("content-range")).toBe(contentRange);
      expect(response.headers.get("content-length")).toBe(String(expected.length));
      expect(response.headers.get("accept-ranges")).toBe("bytes");
      expect([...new Uint8Array(await response.arrayBuffer())]).toEqual([...expected]);
    }
    for (const range of ["bytes=5-", "bytes=9-10", "bytes=-0"]) {
      const response = await request(range);
      expect(response.status).toBe(416);
      expect(response.headers.get("content-range")).toBe("bytes */5");
    }
    for (const range of [undefined, "bytes=0-0,3-4", "items=0-1", "bytes=", "bytes=3-1"]) {
      const response = await request(range);
      expect(response.status).toBe(200);
      expect(response.headers.get("accept-ranges")).toBe("bytes");
      expect([...new Uint8Array(await response.arrayBuffer())]).toEqual(full);
    }
  } finally {
    await f.close();
  }
});
