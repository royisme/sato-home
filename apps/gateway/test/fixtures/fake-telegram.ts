// A fake Telegram Bot API on loopback (s-tg-1): every request is recorded with its start and end,
// a response can be queued per method so a test scripts a 429 or a 500, and an unqueued call is
// answered as one sent message with a counting `message_id`. s-tg-2 and s-tg-3 reuse it; s-tg-6
// adds `addFile` — the getFile answer and the `/file/bot<token>/` download of one voice note; and
// s-tg-18 follows grammY's multipart body (a file part is named by a random id, and the payload
// field points at it with `attach://`) and adds `hang`, a response that never arrives.
//
// Callers: `src/channels/telegram/telegram-api.test.ts`, `src/channels/telegram/telegram.test.ts` and the later slices.

/** One recorded request: the method, the posted body, and when the server saw it start and end. */
export type FakeTelegramCall = {
  method: string;
  body: Record<string, unknown>;
  /** The files of a multipart request (an upload), with their size in bytes. */
  files: { field: string; name: string; type: string; size: number }[];
  startedAt: number;
  endedAt: number;
};

/** One scripted answer; `hang` holds the request open forever, as a stuck long poll would. */
export type FakeTelegramResponse = { status: number; body: object; hang?: boolean };

export function startFakeTelegram() {
  const calls: FakeTelegramCall[] = [];
  /** Queued answers per method, consumed in order; an empty queue answers a sent message. */
  const pending = new Map<string, FakeTelegramResponse[]>();
  /** `addFile`'s bytes per path after `/file/bot<token>/`: `voice/<fileId>.oga`. */
  const files = new Map<string, Uint8Array>();
  let nextMessageId = 0;

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const pathname = new URL(request.url).pathname;
      // A file download is served before the method dispatch: its path has no method in it (s-tg-6).
      if (pathname.startsWith("/file/")) {
        calls.push({ method: "download", body: {}, files: [], startedAt: Date.now(), endedAt: Date.now() });
        const bytes = files.get(pathname.split("/").slice(3).join("/"));
        if (bytes === undefined) {
          return Response.json({ ok: false, error_code: 404, description: "Not Found" }, { status: 404 });
        }
        // A copy in a fresh ArrayBuffer: `Blob` takes no shared buffer (s-tg-6).
        const copy = new Uint8Array(bytes.byteLength);
        copy.set(bytes);
        return new Response(new Blob([copy]));
      }
      const method = pathname.split("/").pop() ?? "";
      const call: FakeTelegramCall = { method, body: {}, files: [], startedAt: Date.now(), endedAt: 0 };
      calls.push(call);
      try {
        if (request.headers.get("content-type")?.startsWith("multipart/form-data")) {
          // The string fields become `body` (a JSON object field is parsed, as in a JSON call);
          // grammY's `attach://<id>` values name their file part, whose own name is that id.
          const attaches = new Map<string, string>();
          for (const [key, value] of await request.formData()) {
            if (typeof value === "string") {
              if (value.startsWith("attach://")) attaches.set(value.slice("attach://".length), key);
              else call.body[key] = value.startsWith("{") ? JSON.parse(value) : value;
            } else call.files.push({ field: key, name: value.name, type: value.type, size: value.size });
          }
          for (const file of call.files) {
            const field = attaches.get(file.field);
            if (field !== undefined) file.field = field;
          }
        } else call.body = (await request.json()) as Record<string, unknown>;
      } catch {
        /* a body that is not JSON stays empty; nothing here depends on it */
      }
      call.endedAt = Date.now();
      const queued = pending.get(method)?.shift();
      if (queued === undefined) {
        // getFile answers the files `addFile` holds; an unknown id is Telegram's own 400 (s-tg-6).
        if (method === "getFile") {
          const fileId = call.body.file_id;
          const path = typeof fileId === "string" ? `voice/${fileId}.oga` : undefined;
          const bytes = path === undefined ? undefined : files.get(path);
          if (bytes !== undefined) {
            return Response.json({
              ok: true,
              result: { file_id: fileId, file_unique_id: fileId, file_size: bytes.length, file_path: path },
            });
          }
          return Response.json({ ok: false, error_code: 400, description: "Bad Request: invalid file_id" }, { status: 400 });
        }
        // An unqueued getUpdates is a long poll that came back empty (s-tg-2); other methods are
        // answered as one sent message with a counting `message_id`.
        if (method === "getUpdates") return Response.json({ ok: true, result: [] });
        nextMessageId += 1;
        return Response.json({ ok: true, result: { message_id: nextMessageId } });
      }
      if (queued.hang) await new Promise(() => {});
      // The real Bot API answers ok:false with `error_code` in the body; grammY reads the error
      // from the body, never from the HTTP status, so a scripted error carries both.
      const failed = queued.status !== 200 && (queued.body as { ok?: boolean }).ok !== true;
      return Response.json(failed ? { error_code: queued.status, ...queued.body } : queued.body, {
        status: queued.status,
      });
    },
  });

  return {
    baseUrl: `http://127.0.0.1:${server.port}`,
    calls,
    /** The next call to `method` is answered with this status and body, then the queue is empty. */
    queue(method: string, response: FakeTelegramResponse) {
      const list = pending.get(method) ?? [];
      list.push(response);
      pending.set(method, list);
    },
    /** One voice-note file: `getFile` answers its path and a GET of that path answers the bytes. */
    addFile(fileId: string, bytes: Uint8Array) {
      files.set(`voice/${fileId}.oga`, bytes);
    },
    stop() {
      server.stop(true);
    },
  };
}
