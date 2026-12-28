// The Bot API client (`channels/telegram/telegram-api.ts`) on grammY (s-tg-18): chunking is pure and tested
// straight, and the failure mapping and the autoRetry policy run against the fake Bot API
// (`test/fixtures/fake-telegram.ts`). The 429 and 5xx waits are autoRetry's real sleeps, so the
// retry tests use the smallest waits the policy allows. Caller: `bun test`.

import { expect, test } from "bun:test";
import { startFakeTelegram } from "../../../test/fixtures/fake-telegram";
import { chunkText, createTelegramApi } from "./telegram-api";

const TOKEN = "123:SECRET-TOKEN-xyz";

// ---- chunkText ----

test("5000 characters of 100-character lines give two chunks split on the line break", () => {
  const text = Array.from({ length: 50 }, () => "x".repeat(100)).join("\n");
  const chunks = chunkText(text);
  expect(chunks).toHaveLength(2);
  for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(4096);
  // The break itself is consumed, so the chunks joined by one "\n" rebuild the text.
  expect(`${chunks[0]}\n${chunks[1]}`).toBe(text);
});

test("one 5000-character line is cut at the limit: 4096 then 904", () => {
  expect(chunkText("x".repeat(5000))).toEqual(["x".repeat(4096), "x".repeat(904)]);
});

test("Chinese status lines split on line breaks too", () => {
  const text = "任务完成了。\n".repeat(700);
  const chunks = chunkText(text);
  expect(chunks).toHaveLength(2);
  for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(4096);
  expect(`${chunks[0]}\n${chunks[1]}`).toBe(text);
});

test("a short text is one chunk", () => {
  expect(chunkText("hello")).toEqual(["hello"]);
});

// ---- the failure mapping and the retry policy, against the fake Bot API ----

test("a 429 with retry_after 1 is waited and retried once, and the second try succeeds", async () => {
  const server = startFakeTelegram();
  try {
    server.queue("sendMessage", {
      status: 429,
      body: { ok: false, description: "Too Many Requests: retry after 1", parameters: { retry_after: 1 } },
    });
    const api = createTelegramApi({ token: TOKEN, baseUrl: server.baseUrl });
    const result = await api.call("sendMessage", { chat_id: 1, text: "x" });
    expect(result).toEqual({ ok: true, result: { message_id: 1 } });
    // The 429 was answered once and retried once; autoRetry waited the second between them.
    expect(server.calls).toHaveLength(2);
  } finally {
    server.stop();
  }
});

test("a 429 with retry_after 30 fails at once and keeps retryAfterS for the caller", async () => {
  const server = startFakeTelegram();
  try {
    server.queue("sendMessage", {
      status: 429,
      body: { ok: false, description: "Too Many Requests: retry after 30", parameters: { retry_after: 30 } },
    });
    const api = createTelegramApi({ token: TOKEN, baseUrl: server.baseUrl });
    const result = await api.call("sendMessage", { chat_id: 1, text: "x" });
    expect(result).toEqual({
      ok: false,
      status: 429,
      reason: "HTTP 429: Too Many Requests: retry after 30",
      retryAfterS: 30,
    });
    expect(server.calls).toHaveLength(1);
  } finally {
    server.stop();
  }
});

test("a 500 is retried after its backoff and the second try succeeds", async () => {
  const server = startFakeTelegram();
  try {
    server.queue("sendMessage", { status: 500, body: { ok: false, description: "Internal Server Error" } });
    const api = createTelegramApi({ token: TOKEN, baseUrl: server.baseUrl });
    const result = await api.call("sendMessage", { chat_id: 1, text: "x" });
    expect(result).toEqual({ ok: true, result: { message_id: 1 } });
    expect(server.calls).toHaveLength(2);
  } finally {
    server.stop();
  }
}, 10_000);

test("a 400 fails with no retry", async () => {
  const server = startFakeTelegram();
  try {
    server.queue("sendMessage", {
      status: 400,
      body: { ok: false, description: "Bad Request: chat not found" },
    });
    const api = createTelegramApi({ token: TOKEN, baseUrl: server.baseUrl });
    const result = await api.call("sendMessage", { chat_id: 1, text: "x" });
    expect(result).toEqual({ ok: false, status: 400, reason: "HTTP 400: Bad Request: chat not found" });
    expect(server.calls).toHaveLength(1);
  } finally {
    server.stop();
  }
});

// ---- the token never leaves ----

test("a transport error is a network failure whose reason has the token redacted", async () => {
  const api = createTelegramApi({
    token: TOKEN,
    // grammY wraps the fetch error, whose message quotes the URL, and that URL holds the token.
    fetch: (async (input: RequestInfo | URL) => {
      throw new Error(`The operation timed out: POST ${String(input)}`);
    }) as unknown as typeof fetch,
  });
  const result = await api.call("sendMessage", { chat_id: 1, text: "x" });
  expect(result).toEqual({
    ok: false,
    status: "network",
    reason:
      "Network request for 'sendMessage' failed!: The operation timed out: POST " +
      "https://api.telegram.org/bot[redacted]/sendMessage",
  });
  expect(JSON.stringify(result)).not.toContain(TOKEN);
}, 20_000);

// ---- download (s-tg-6) ----

test("getFile answers the added file's path, and download answers its bytes, recorded as download", async () => {
  const server = startFakeTelegram();
  try {
    const bytes = new Uint8Array([1, 2, 3, 4]);
    server.addFile("f1", bytes);
    const api = createTelegramApi({ token: TOKEN, baseUrl: server.baseUrl });
    const file = await api.call<{ file_id: string; file_unique_id: string; file_size: number; file_path: string }>(
      "getFile",
      { file_id: "f1" },
    );
    expect(file).toEqual({
      ok: true,
      result: { file_id: "f1", file_unique_id: "f1", file_size: 4, file_path: "voice/f1.oga" },
    });
    if (!file.ok) throw new Error("getFile failed");
    const result = await api.download(file.result.file_path, { timeoutMs: 5000 });
    expect(result).toEqual({ ok: true, result: bytes });
    // The download is its own request on the fake, before the method dispatch.
    expect(server.calls.map((call) => call.method)).toEqual(["getFile", "download"]);
  } finally {
    server.stop();
  }
});

// ---- upload (s-tg-9) ----

test("upload posts multipart: the fake records the method, the fields, the file name and size", async () => {
  const server = startFakeTelegram();
  try {
    const api = createTelegramApi({ token: TOKEN, baseUrl: server.baseUrl });
    const result = await api.upload("sendDocument", { chat_id: 42, caption: "c", disable_notification: true }, {
      field: "document",
      name: "r.md",
      bytes: new Uint8Array(7),
      type: "text/markdown",
    });
    expect(result.ok).toBe(true);
    expect(server.calls[0]).toMatchObject({
      method: "sendDocument",
      body: { chat_id: "42", caption: "c", disable_notification: "true" },
      files: [{ field: "document", name: "r.md", size: 7 }],
    });
  } finally {
    server.stop();
  }
});

test("an unknown file id is a 400 and an unknown path a 404, and no reason contains the token", async () => {
  const server = startFakeTelegram();
  try {
    const api = createTelegramApi({ token: TOKEN, baseUrl: server.baseUrl });
    const file = await api.call("getFile", { file_id: "missing" });
    expect(file).toEqual({ ok: false, status: 400, reason: "HTTP 400: Bad Request: invalid file_id" });
    const result = await api.download("voice/missing.oga");
    expect(result.ok).toBe(false);
    expect(JSON.stringify(file)).not.toContain(TOKEN);
    expect(JSON.stringify(result)).not.toContain(TOKEN);
  } finally {
    server.stop();
  }
});

test("an upload failure has no token and a 413 is not retried", async () => {
  const server = startFakeTelegram();
  try {
    server.queue("sendDocument", { status: 413, body: { ok: false, description: `too big ${TOKEN}` } });
    const api = createTelegramApi({ token: TOKEN, baseUrl: server.baseUrl });
    const file = { field: "document", name: "r.md", bytes: new Uint8Array(1), type: "text/plain" };
    const result = await api.upload("sendDocument", { chat_id: 42 }, file);
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    expect(server.calls).toHaveLength(1);
  } finally {
    server.stop();
  }
});
