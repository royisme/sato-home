// Proves page uploads, confined downloads, path cards and the gateway's authentication boundary without models.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, relative } from "node:path";
import { createImageRefs, IMAGE_MAX_BYTES, imageRefLine } from "../../agent/image-refs";
import { openDb } from "../../db/open";
import { createJournal } from "../../coordinator/journal";
import { createThreads } from "../../coordinator/threads";
import { createConversationsDoor, handleConversationsRequest } from "./conversations";
import { startGateway } from "./gateway";
import { createPageFiles, fileLine, UPLOAD_BYTES } from "./page-files";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const home = mkdtempSync(join(tmpdir(), "ha-page-files-"));
  roots.push(home);
  const runDir = join(home, "run");
  mkdirSync(runDir);
  const imageRefs = createImageRefs();
  const stages: unknown[] = [];
  const files = createPageFiles({ nameOf: (conv) => (conv === "thread:id:1" ? "books" : undefined), runDir, home, imageRefs, onStage: (stage, fields) => { stages.push({ stage, fields }); } });
  const upload = (name: string, body: Uint8Array, mime = "", length?: number) => files.upload(new Request("http://localhost/upload", {
    method: "POST", body: new Uint8Array(body), headers: { "content-type": mime, ...(length === undefined ? {} : { "content-length": String(length) }) },
  }), "thread:id:1", name);
  return { home, runDir, imageRefs, files, stages, upload };
}

test("a PNG stays in the shared ref store, with no disk write", async () => {
  // Proves the memory-only picture path and its stage facts.
  const f = fixture();
  const data = new Uint8Array(10);
  const response = await f.upload("photo.png", data, "image/png");
  expect(response.status).toBe(201);
  const answer = await response.json();
  const ref = answer.line.split(" ")[2].replace(",", "");
  expect(answer).toEqual({ kind: "picture", line: imageRefLine({ ref, sizeBytes: 10, mime: "image/png" }), name: "photo.png", bytes: 10 });
  expect(f.imageRefs.get(ref)?.data).toEqual(data);
  expect(readdirSync(f.runDir)).toEqual([]);
  expect(f.stages).toEqual([{ stage: "page_upload", fields: { conv: "thread:id:1", kind: "picture", bytes: 10 } }]);
});

test("PDF uploads clean names, preserve bytes and permissions, and never overwrite", async () => {
  // Proves names and exclusive writes for ordinary files.
  const f = fixture();
  const data = new Uint8Array([1, 2, 3]);
  const path = join(f.runDir, "workspace/books/uploads/报告.pdf");
  const response = await f.upload("a/../报告.pdf", data, "application/pdf");
  expect(response.status).toBe(201);
  expect(await response.json()).toEqual({ kind: "file", path, name: "报告.pdf", bytes: 3, line: fileLine(path, 3, "application/pdf") });
  expect(readFileSync(path)).toEqual(Buffer.from(data));
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect((await (await f.upload("报告.pdf", data)).json()).name).toBe("报告-2.pdf");
  for (const [name, expected] of [[" ..\\...\u0001 book.txt ", "book.txt"], ["...", "file"], ["中".repeat(130) + ".pdf", "中".repeat(116) + ".pdf"]]) {
    expect((await (await f.upload(name!, data)).json()).name).toBe(expected);
  }
});

test("large pictures become files; oversized and empty bodies are refused", async () => {
  // Proves both measured and declared upload limits.
  const f = fixture();
  expect((await (await f.upload("large.png", new Uint8Array(IMAGE_MAX_BYTES + 1), "image/png")).json()).kind).toBe("file");
  expect((await f.upload("x", new Uint8Array(1), "", UPLOAD_BYTES + 1)).status).toBe(413);
  expect((await f.upload("x", new Uint8Array(UPLOAD_BYTES + 1))).status).toBe(413);
  expect((await f.upload("x", new Uint8Array())).status).toBe(400);
});

test("downloads deny outside paths, symlink escapes, directories and relative paths", async () => {
  // Proves the dangerous direction of the realpath guard first.
  const f = fixture();
  const outside = join(f.home, "outside.txt");
  writeFileSync(outside, "outside");
  const link = join(f.runDir, "link");
  symlinkSync(outside, link);
  for (const path of [outside, link, f.runDir, "relative", "", join(f.runDir, "missing")]) {
    const response = f.files.download(path);
    expect(response.status).toBe(404);
    expect(await response.text()).toBe("no such file in the agent's home");
  }
  const saved = await (await f.upload("报告.pdf", new Uint8Array([1, 2]), "application/pdf")).json();
  const response = f.files.download(saved.path);
  expect(response.status).toBe(200);
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([1, 2]));
  expect(response.headers.get("content-disposition")).toBe(`attachment; filename*=UTF-8''${encodeURIComponent("报告.pdf")}`);
  expect(response.headers.get("cache-control")).toBe("no-store");
});

test("path cards expand home, trim punctuation, deduplicate real paths and cap at eight", () => {
  // Proves markup delimiters and ordinary Chinese, URLs and code do not create phantom files.
  const f = fixture();
  mkdirSync(join(f.runDir, "x"));
  const path = join(f.runDir, "x/book.epub");
  writeFileSync(path, "book");
  symlinkSync(path, join(f.runDir, "alias"));
  expect(f.files.filesIn("保存在 `~/run/x/book.epub`。")).toEqual([{ path, name: "book.epub", bytes: 4 }]);
  expect(f.files.filesIn(`${path}。 ${path}, ${join(f.runDir, "alias")}`)).toHaveLength(1);
  expect(f.files.filesIn("普通中文 123 code https://example.com/name.txt /missing")).toEqual([]);
  const paths = Array.from({ length: 10 }, (_, n) => join(f.runDir, `f${n}`));
  paths.forEach((p) => writeFileSync(p, "x"));
  expect(f.files.filesIn(paths.join(" ")).map((file) => file.path)).toEqual(paths.slice(0, 8));
});

test("path cards use the real home default when no home is supplied", () => {
  // Proves the production home default using only a temporary directory removed after the test.
  const runDir = mkdtempSync(join(homedir(), "ha-page-files-"));
  roots.push(runDir);
  mkdirSync(join(runDir, "x"));
  const path = join(runDir, "x/a.txt");
  writeFileSync(path, "a");
  const files = createPageFiles({ nameOf: (conv) => (conv === "thread:id:1" ? "books" : undefined), runDir, imageRefs: createImageRefs() });
  expect(files.filesIn(`保存在 \`~/${relative(homedir(), runDir)}/x/a.txt\`。`)).toEqual([{ path, name: "a.txt", bytes: 1 }]);
});

test("an uploads directory failure gives a reasoned 500 and one failure stage", async () => {
  // Proves a filesystem failure is reported without writing an upload or claiming success.
  const f = fixture();
  const workDir = join(f.runDir, "workspace/books");
  mkdirSync(workDir, { recursive: true });
  writeFileSync(join(workDir, "uploads"), "blocked");
  const response = await f.upload("report.pdf", new Uint8Array([1]), "application/pdf");
  expect(response.status).toBe(500);
  const body = await response.text();
  expect(body.startsWith("the file was not saved:")).toBe(true);
  expect(body).not.toContain("\n");
  expect(f.stages).toEqual([{ stage: "page_upload_failed", fields: { conv: "thread:id:1", message: body.slice("the file was not saved: ".length) } }]);
  expect(readFileSync(join(workDir, "uploads"), "utf8")).toBe("blocked");
  expect(readdirSync(workDir)).toEqual(["uploads"]);
});

test("conversation routes accept chat and existing threads for uploads, share cards, and fail closed without files", async () => {
  // Proves the real conversation door owns addressing and the optional attachment dependency.
  const f = fixture();
  const db = await openDb(":memory:");
  try {
    const threads = createThreads(db.database, Date.now);
    await threads.load();
    const opened = await db.database.transaction((tx) => threads.open("books", tx));
    opened.apply();
    const journal = createJournal(db.database, Date.now);
    const deps = { threads, journal, database: db.database, now: Date.now, ownerWords: (text: string) => text,
      intake: { async *owner() {}, async abort() {} }, spaces: { personaDir: "/nonexistent", notifier: { enqueue: () => { throw new Error("no rename here"); } }, announce: () => {}, onStage: () => {} } };
    const door = createConversationsDoor({ ...deps, files: f.files });
    const route = (path: string, method = "GET", selected = door) => {
      const url = new URL(`http://localhost/api/conversations/${path}`);
      return handleConversationsRequest(new Request(url, { method, ...(method === "POST" ? { body: new Uint8Array([1]) } : {}) }), url, selected, () => {});
    };
    expect((await route("upload?conv=page", "POST")).status).toBe(400);
    expect((await route("upload?conv=thread:missing", "POST")).status).toBe(400);
    const chatUpload = await route("upload?conv=chat&name=main.txt", "POST");
    expect(chatUpload.status).toBe(201);
    const mainPath = join(f.runDir, "workspace/uploads/main.txt");
    expect(await chatUpload.json()).toMatchObject({ path: mainPath, name: "main.txt", bytes: 1 });
    expect(readFileSync(mainPath)).toEqual(Buffer.from([1]));
    expect((await route(`upload?conv=${opened.conv}&name=a.txt`, "POST")).status).toBe(201);
    const path = join(f.runDir, "workspace/books/uploads/a.txt");
    expect((await route(`file?path=${encodeURIComponent(path)}`)).status).toBe(200);
    await journal.add({ conv: opened.conv, kind: "agent_said", payload: { full: path, source: "test" } });
    const lines = await door.lines(opened.conv, {});
    expect(lines.lines[0]?.files).toEqual([{ path, name: "a.txt", bytes: 1 }]);
    const stream = door.stream(opened.conv, 0, new AbortController().signal);
    const reader = stream.body!.getReader();
    let text = "";
    while (!text.includes('event: line')) text += new TextDecoder().decode((await reader.read()).value);
    expect(text).toContain(JSON.stringify(lines.lines[0]));
    await reader.cancel();
    const noFiles = createConversationsDoor(deps);
    expect((await route(`upload?conv=${opened.conv}`, "POST", noFiles)).status).toBe(404);
    expect((await route("file", "GET", noFiles)).status).toBe(404);
    expect((await noFiles.lines(opened.conv, {})).lines[0]?.files).toBeUndefined();
  } finally { await db.close(); }
});

test("upload and download require the gateway token", async () => {
  // Proves neither new route bypasses authentication; the test server uses an ephemeral port.
  const gateway = startGateway({ port: 0,
    createTurn: () => { throw new Error("no voice turn"); },
    state: async () => ({ voice: "IDLE", tasks: [], requests: [], notifications: [], oralApproval: null,
      history: { day: "2026-11-30", timeZone: "UTC", approvals: [], tasks: [] }, notes: null }),
    onClientState() {}, onNotificationAck() {},
  });
  try {
    const base = `http://127.0.0.1:${gateway.port}/api/conversations`;
    expect((await fetch(`${base}/upload?conv=thread:books`, { method: "POST", body: "x" })).status).toBe(403);
    expect((await fetch(`${base}/file?path=/missing`)).status).toBe(403);
  } finally { await gateway.stop(); }
});
