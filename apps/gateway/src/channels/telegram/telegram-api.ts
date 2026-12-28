// The Bot API client on grammY (s-tg-18): the wire is the library's — one `Bot` instance whose
// raw API answers every call — and the retry policy is `@grammyjs/auto-retry`'s transformer
// (a 429 with `retry_after` <= 5 s is waited and retried, twice at most; a longer one fails at
// once so the caller's cooldown can hold the chat). Every failure is an `ApiResult` whose reason
// is scrubbed, because the token sits in the request URL and grammY's wrapped fetch errors can
// quote it.
//
// This module knows the wire, not the policy: which method to call and how to split a text is
// `channels/telegram/telegram.ts`'s job, and long polling is `channels/telegram/telegram-poll.ts`'s, on the same `bot`.
// Callers: `channels/telegram/telegram.ts`, `channels/telegram/telegram-channel.ts` (which hands the api to the poll,
// the buttons, the voice notes and the pictures) and the tests.

import { autoRetry } from "@grammyjs/auto-retry";
import { Bot, GrammyError, HttpError, InputFile } from "grammy";

/** One call's answer; a failure says the HTTP status (or `network`) and a scrubbed reason. */
export type ApiResult<T> =
  | { ok: true; result: T }
  | { ok: false; status: number | "network"; reason: string; retryAfterS?: number };

export type TelegramApiDeps = {
  /** `TELEGRAM_BOT_TOKEN`; it is part of every URL, so no reason leaves here unscrubbed. */
  token: string;
  /** Injected by a test: the fake server's `http://127.0.0.1:<port>`. */
  baseUrl?: string;
  /** Injected by a test; grammY's own fetch (and the download below) uses it. */
  fetch?: typeof fetch;
  /**
   * Kept for the callers' wiring (`telegram-channel.ts` passes it); grammY owns the retry, so
   * this api emits no stage of its own anymore.
   */
  onStage?: (stage: string, fields?: Record<string, unknown>) => void;
};

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Telegram's own limit for one `sendMessage`; longer texts are chunked, never rejected. */
export const TELEGRAM_TEXT_LIMIT = 4096;

/**
 * A text split into Telegram-sized chunks: at the last line break before the limit, so a status
 * line is never cut in half; a line longer than the limit is cut at the limit, one unit earlier when
 * the limit falls inside a UTF-16 surrogate pair, so an emoji is never split (k-tg-richtext-1). Pure: no deps.
 */
export function chunkSpans(text: string, limit = TELEGRAM_TEXT_LIMIT): { start: number; end: number }[] {
  const chunks: { start: number; end: number }[] = [];
  let start = 0;
  while (text.length - start > limit) {
    // A break at the start would make an empty chunk, so that text is cut hard.
    const cut = text.lastIndexOf("\n", start + limit);
    let end = cut > start ? cut : start + limit;
    const high = text.charCodeAt(end - 1);
    const low = text.charCodeAt(end);
    if (high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff && end - 1 > start) end -= 1;
    chunks.push({ start, end });
    start = cut > start ? cut + 1 : end;
  }
  chunks.push({ start, end: text.length });
  return chunks;
}

export function chunkText(text: string, limit = TELEGRAM_TEXT_LIMIT): string[] {
  return chunkSpans(text, limit).map(({ start, end }) => text.slice(start, end));
}

export function createTelegramApi(deps: TelegramApiDeps) {
  const { token } = deps;
  // The token sits in the request URL, so a wrapped error message can quote it: remove it everywhere.
  const scrub = (value: string): string => value.split(token).join("[redacted]");

  const bot = new Bot(token, {
    client: {
      apiRoot: deps.baseUrl ?? "https://api.telegram.org",
      ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
    },
  });
  // The retry policy (the old `withRetry`): a short 429 is waited inline, twice at most, and
  // anything a longer `retry_after` asks for fails at once with `retryAfterS` for the caller.
  // Transport errors are not retried here (`rethrowHttpErrors`): auto-retry would otherwise wait
  // behind them without end, and every call must answer with an `ApiResult` — the poll's own
  // getUpdates loop retries its transport errors without this transformer's help.
  bot.api.config.use(autoRetry({ maxRetryAttempts: 2, maxDelaySeconds: 5, rethrowHttpErrors: true }));

  /** grammY's raw API called by method name, as the interface above always did. */
  // boundary: grammY types each raw method separately; we call them by name
  const raw = bot.api.raw as unknown as Record<string, (payload?: object, signal?: AbortSignal) => Promise<unknown>>;

  /** One grammY error mapped onto `ApiResult`; the reason is scrubbed whatever it quotes. */
  function failureOf(error: unknown): ApiResult<never> {
    if (error instanceof GrammyError) {
      const retryAfterS = error.parameters?.retry_after;
      return {
        ok: false,
        status: error.error_code,
        reason: scrub(`HTTP ${error.error_code}: ${error.description}`),
        ...(typeof retryAfterS === "number" ? { retryAfterS } : {}),
      };
    }
    if (error instanceof HttpError) {
      // grammY's own words never quote the URL, but the wrapped fetch error's may.
      const wrapped = error.error instanceof Error ? `: ${error.error.message}` : "";
      return { ok: false, status: "network", reason: scrub(`${error.message}${wrapped}`) };
    }
    return { ok: false, status: "network", reason: scrub(messageOf(error)) };
  }

  /** The abort signal of one call: a timeout, the caller's signal, or both together. */
  const signalOf = (options?: { timeoutMs?: number; signal?: AbortSignal }): AbortSignal | undefined => {
    const timeout = options?.timeoutMs === undefined ? undefined : AbortSignal.timeout(options.timeoutMs);
    if (timeout !== undefined && options?.signal !== undefined) return AbortSignal.any([timeout, options.signal]);
    return timeout ?? options?.signal;
  };

  return {
    scrub,

    /** The one `Bot` behind this api: `channels/telegram/telegram-poll.ts` runs its long polling on it. */
    bot,

    /**
     * One Bot API method as a raw call; a transport error is `status: "network"`. `timeoutMs`
     * bounds the call and `signal` cancels it: either one firing aborts the request.
     */
    async call<T>(
      method: string,
      params: object,
      options?: { timeoutMs?: number; signal?: AbortSignal },
    ): Promise<ApiResult<T>> {
      try {
        return { ok: true, result: (await raw[method]!(params, signalOf(options))) as T };
      } catch (error) {
        return failureOf(error);
      }
    },

    /**
     * One upload method (sendPhoto, sendDocument, sendVoice) as an InputFile payload: grammY
     * builds the multipart body, naming the file part its own way. The default timeout is 60 s,
     * hermes' media read timeout (adapter.py:488).
     */
    async upload<T>(
      method: string,
      fields: Record<string, string | number | boolean>,
      file: { field: string; name: string; bytes: Uint8Array; type: string },
      options?: { timeoutMs?: number },
    ): Promise<ApiResult<T>> {
      try {
        const payload = { ...fields, [file.field]: new InputFile(file.bytes, file.name) };
        const result = await raw[method]!(payload, signalOf({ timeoutMs: options?.timeoutMs ?? 60_000 }));
        return { ok: true, result: result as T };
      } catch (error) {
        return failureOf(error);
      }
    },

    /**
     * One file download as a GET of `<baseUrl>/file/bot<token>/<filePath>` (s-tg-6): the answer
     * is the raw bytes, never a JSON result, and it stays in memory (no @grammyjs/files). The
     * token sits in this URL too, so the reason is scrubbed like every other; a transport error
     * is `status: "network"`.
     */
    async download(filePath: string, options?: { timeoutMs?: number }): Promise<ApiResult<Uint8Array>> {
      const url = `${deps.baseUrl ?? "https://api.telegram.org"}/file/bot${token}/${filePath}`;
      const timeout = options?.timeoutMs === undefined ? undefined : AbortSignal.timeout(options.timeoutMs);
      try {
        const response = await (deps.fetch ?? fetch)(url, {
          method: "GET",
          ...(timeout === undefined ? {} : { signal: timeout }),
        });
        if (!response.ok) {
          // Telegram answers a missing file with a JSON error body, so its description may be there.
          let description = "";
          try {
            const body = (await response.json()) as { description?: unknown };
            if (typeof body.description === "string") description = body.description;
          } catch {
            /* a non-JSON answer has no description */
          }
          return {
            ok: false,
            status: response.status,
            reason: scrub(`HTTP ${response.status}${description === "" ? "" : `: ${description}`}`),
          };
        }
        return { ok: true, result: new Uint8Array(await response.arrayBuffer()) };
      } catch (error) {
        return { ok: false, status: "network", reason: scrub(messageOf(error)) };
      }
    },
  };
}
