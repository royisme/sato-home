// Purpose: an owner's file that is not a picture is saved under the given directory and the turn gets one
// line of facts (where, size, type, name), or the reason it was not saved; nothing is ever overwritten.
// Over a fake Bot API and a fresh temp directory, so nothing leaves the machine. Caller: `bun test`.

import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ApiResult } from "./telegram-api";
import { createTelegramDocument, DOCUMENT_MAX_BYTES, safeName } from "./telegram-document";
import type { TgMessage } from "./telegram-poll";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const newDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "tg-document-"));
  dirs.push(dir);
  return join(dir, "downloads");
};

/** The Bot API as the file path uses it: the calls and the downloads are recorded. */
const fakeApi = (options: { file?: ApiResult<{ file_path: string }>; download?: ApiResult<Uint8Array> } = {}) => {
  const calls: string[] = [];
  const downloads: { path: string; timeoutMs: number | undefined }[] = [];
  const api = {
    async call<T>(method: string): Promise<ApiResult<T>> {
      calls.push(method);
      return (options.file ?? { ok: true, result: { file_path: "documents/file_1.txt" } }) as unknown as ApiResult<T>;
    },
    async download(filePath: string, callOptions?: { timeoutMs?: number }): Promise<ApiResult<Uint8Array>> {
      downloads.push({ path: filePath, timeoutMs: callOptions?.timeoutMs });
      return options.download ?? { ok: true, result: new TextEncoder().encode("hello") };
    },
  };
  return { api, calls, downloads };
};

const fileMessage = (over: Partial<NonNullable<TgMessage["document"]>> = {}): TgMessage => ({
  chatId: 42,
  messageId: 77,
  text: undefined,
  document: { fileId: "d1", name: "notes.txt", mime: "text/plain", sizeBytes: 5, ...over },
});

test("a file is downloaded, written under the directory, and the line says where", async () => {
  const dir = newDir();
  const fake = fakeApi();
  const stages: { stage: string; fields?: Record<string, unknown> }[] = [];
  const document = createTelegramDocument({ api: fake.api, dir, onStage: (stage, fields) => void stages.push({ stage, fields }) });
  const line = await document.save(fileMessage());
  const path = join(dir, "77-notes.txt");
  expect(line).toBe(`[file "notes.txt", 5 B, text/plain, saved at ${path}]`);
  expect(readFileSync(path, "utf8")).toBe("hello");
  expect(fake.downloads).toEqual([{ path: "documents/file_1.txt", timeoutMs: 120_000 }]);
  // The stage carries the size and type, never the owner's file name.
  expect(JSON.stringify(stages)).not.toContain("notes.txt");
});

test("a message without a file saves nothing", async () => {
  const fake = fakeApi();
  const document = createTelegramDocument({ api: fake.api, dir: newDir() });
  expect(await document.save({ chatId: 42, messageId: 77, text: "hi" })).toBeUndefined();
  expect(fake.calls).toEqual([]);
});

test("a file over the bot's 20 MB limit is not fetched, and the line says why", async () => {
  const fake = fakeApi();
  const document = createTelegramDocument({ api: fake.api, dir: newDir() });
  const line = await document.save(fileMessage({ name: "big.zip", mime: "application/zip", sizeBytes: DOCUMENT_MAX_BYTES + 1 }));
  expect(line).toBe('[file "big.zip", 20.0 MB, application/zip: not saved, over the 20 MB a Telegram bot may download]');
  expect(fake.calls).toEqual([]);
});

test("a failed download is a line with the reason, not a fixed reply", async () => {
  const fake = fakeApi({ download: { ok: false, status: 404, reason: "HTTP 404: Not Found" } });
  const document = createTelegramDocument({ api: fake.api, dir: newDir() });
  expect(await document.save(fileMessage())).toBe('[file "notes.txt", 5 B, text/plain: not saved, download failed: HTTP 404: Not Found]');
});

test("an existing file is never overwritten: the next one gets its own name", async () => {
  const dir = newDir();
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "77-notes.txt"), "old");
  const document = createTelegramDocument({ api: fakeApi().api, dir });
  const line = await document.save(fileMessage());
  expect(line).toContain(join(dir, "77-2-notes.txt"));
  expect(readFileSync(join(dir, "77-notes.txt"), "utf8")).toBe("old");
  expect(readdirSync(dir).sort()).toEqual(["77-2-notes.txt", "77-notes.txt"]);
});

test("the owner's file name cannot leave the directory or hide the file", () => {
  expect(safeName("../../etc/passwd")).toBe("passwd");
  expect(safeName("..\\win\\evil.bat")).toBe("evil.bat");
  expect(safeName(".bashrc")).toBe("bashrc");
  expect(safeName("..")).toBe("file");
  expect(safeName(undefined)).toBe("file");
  expect(safeName("a\u0000b.txt")).toBe("ab.txt");
  // No name: the type gives the extension (a round video note, an audio file sent without one).
  expect(safeName(undefined, "video/mp4")).toBe("file.mp4");
  expect(safeName(undefined, "audio/mpeg")).toBe("file.mp3");
});

test("a long Chinese file name is cut by bytes, keeping its end, so the write does not fail", async () => {
  const long = `${"很长的中文标题".repeat(20)}.pdf`;
  const name = safeName(long);
  expect(Buffer.byteLength(name)).toBeLessThanOrEqual(200);
  expect(name.endsWith(".pdf")).toBe(true);
  const dir = newDir();
  const line = await createTelegramDocument({ api: fakeApi().api, dir }).save(fileMessage({ name: long }));
  expect(line).toContain(`saved at ${join(dir, `77-${name}`)}`);
});
