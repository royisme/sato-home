// The page's text view of the conversations it may address (k-pagechat-1): the routes under
// `/api/conversations` that a page on the Mac uses to list the agent's threads and to read, stream,
// type into and stop a thread or the page's main text conversation `chat` (k-pagemain-1). The owner asked for it on
// 2026-11-16 (「记住这个thread模型以后可能还要支持web的展示，所以要考虑好」) and on 2026-11-30
// (「初期可以先以web为基础，思考情况怎么平衡多个bot和主agent的关系」). A thread belongs to no
// channel (`docs/arch/conversations.md`, "A thread belongs to no channel"), so this door adds no
// column and changes no thread: the door gives the owner's typed words to `intake.owner` with the
// page's tag, as a Telegram topic's words enter a thread with Telegram's. It reads what waits for
// the owner so the page can show one attention list across the rooms. A thread's bots (k-bot-1) are in the list as its
// `members`, an agent's line names its `speaker`, and a send may pick the members who answer, in
// order, each reply's pieces streamed under its speaker. The text the routes carry is what the owner reads, not
// what the model does: an `owner_said` row's owner's own words and a wake's events without the
// host's instruction (d-pagetext-1). Nothing here writes into `page`, which stays the voice
// conversation; an approval is still answered through the page's WebSocket and a question by typing
// in its room.
//
// Callers: `gateway.ts` serves these routes under `/api/conversations` behind the page's token and
// origin checks and reads this door's answer (it holds no rule of its own); `wiring/channels.ts`
// builds the door beside the input door. A test calls `handleConversationsRequest` with real
// `Request` objects, over an in-memory database with the migrations and a fake `intake`.

import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { readAttention } from "./page-attention";
import { subscribeAttentionChanged } from "./attention-events";
import { wakeFacts } from "../../controller/context";
import type { DeliveryPort } from "../../coordinator/delivery";
import type { Intake } from "../../coordinator/intake";
import { isThread, PAGE_LINE_KINDS, type ChatWidget, type ConversationLine, type Journal, type MemberUnavailable, type ThreadConv } from "../../coordinator/journal";
import type { Threads } from "../../coordinator/threads";
import { handlePageFileRequest, type PageConv, type PageFile, type PageFiles } from "./page-files";
import { createSpace, renameSpace, type RenameDeps } from "./page-spaces";
import { pickedNames, refusedNames } from "./send-names";

/** The tag line before the owner's typed words, as `TELEGRAM_TAG` is Telegram's; intake keeps it in the row for recovery. */
export const PAGE_TEXT_TAG = "[page] The owner typed this on the page on the Mac; your reply is read as text.";

/** The longest typed message one route takes, in characters after trimming. */
const TEXT_CHARS = 4000;

/** The most text one `lines` read or one stream read takes from the journal. */
const LINE_CHARS = 20000;

/** The longest page id of a send (`clientMsgId`, k-webuiledger-1); a longer or empty one is ignored. */
const CLIENT_ID_CHARS = 128;

/** The largest body a route reads; a longer message is refused before it is parsed. */
const BODY_BYTES = 16 * 1024;

/** One stream reads the journal at most once this many milliseconds (k-pagechat-1). */
const READ_MS = 1000;

/** How often a stream asks the clock whether a read is due; the read itself follows `READ_MS`. */
const TICK_MS = 250;

/**
 * The one row `list()` reads whole (d-pagetext-1): more than a Telegram reply's header can take
 * (18 + about 140 + 300 quote characters, each at most 6 when escaped) and more than a stored wake
 * row (`WAKE_TEXT_CUT` = 2000); it also bounds that read to the rows after `lastSeq - 1`, normally
 * the one row.
 */
const LAST_ROW_CHARS = 4000;

/** A read of the page's routes is not cacheable: the page asks again after every event. */
const NO_STORE = { "cache-control": "no-store" };

/** One conversation of the list: the thread, its name, the seq of its newest line (0 when it has none), that line's kind, time and one-line preview (null with none, k-webui-1), and its bots (k-bot-1). */
export type ConversationSummary = { conv: ThreadConv; name: string; lastSeq: number; last: { kind: ConversationLine["kind"]; at: number; text: string } | null; members: string[] };

/** One line as the routes carry it: its place, time, kind and text (`through` stays in `conversation_read`'s reader), for an agent's line its speaker (`butler` or a bot, k-bot-1), and a `member_unavailable` line's facts (evo-0a). */
export type PageLine = { seq: number; at: number; kind: ConversationLine["kind"]; text: string; missing: number; files?: PageFile[]; speaker?: string; clientMsgId?: string; widget?: ChatWidget } & Partial<MemberUnavailable>;

/**
 * Why a stream's `idle` came (k-webuiledger-1): the turn ended, was stopped, or failed (`failed: true` stays
 * beside it for older pages). `reset` is a signal that ends no turn; the page runs no turn-end work on it,
 * and no path here sends it yet.
 */
export type IdleReason = "completed" | "aborted" | "failed" | "reset";

/** What the door needs: intake's two calls a turn takes, the threads' list, test and open, the journal's read, the rows of attention and the clock. */
export type ConversationsDeps = {
  intake: Pick<Intake, "owner" | "abort">;
  threads: Pick<Threads, "list" | "has" | "open" | "keyOf" | "nameOf" | "rename">;
  journal: Pick<Journal, "lines">;
  database: SqliteDatabase;
  now(): number;
  files?: PageFiles;
  /** The owner's own words of an `owner_said` row, without a channel's model-facing fact lines (d-pagetext-1). */
  ownerWords(text: string): string;
  /** A thread's bots (`membersOf` of its file, k-bot-1); absent: none. */
  members?(conv: ThreadConv): string[];
  /** What a space's rename writes beside its row (k-spaceid-1): its file, the `self` input and the stage line. */
  spaces: RenameDeps;
};

/** One open `/api/conversations/stream`: its conversation and the sink of one frame. */
type Live = {
  conv: PageConv;
  send(event: "line" | "partial" | "idle" | "attention_changed", data: unknown): void;
};

export type ConversationsDoor = ReturnType<typeof createConversationsDoor>;

export function createConversationsDoor(deps: ConversationsDeps) {
  /** The streams open now: each sees the new lines of its conversation and the reply a turn of it writes. */
  const live = new Set<Live>();

  /**
   * The line as the routes carry it, with `missing` > 0 when the journal cut its text to the read's
   * budget: the owner's own words for `owner_said` (a channel's model-facing fact lines stripped),
   * a wake's events without the host's instruction for `wake`, and every other kind as stored
   * (d-pagetext-1). The `lines` route and the stream's `line` event both use this, so both carry
   * the same text.
   */
  const pageLine = (row: ConversationLine): PageLine => {
    const text = row.kind === "owner_said" ? deps.ownerWords(row.text) : row.kind === "wake" ? wakeFacts(row.text) : row.text;
    const files = deps.files?.filesIn(text) ?? [];
    return { seq: row.seq, at: row.at, kind: row.kind, text, missing: row.missing,
      ...(files.length === 0 ? {} : { files }), ...(row.kind === "agent_said" ? { speaker: row.speaker ?? "butler" } : {}), ...row.unavailable,
      ...(row.clientMsgId === undefined ? {} : { clientMsgId: row.clientMsgId }),
      // A widget travels beside its short text, so no character budget of the read ever cuts it (k-webui-genui-1).
      ...(row.widget === undefined ? {} : { widget: row.widget }) };
  };

  /**
   * The page addresses its main text conversation `chat` and threads in the thread table, whether
   * the agent opened them or the owner added them on the page (k-pagespace-1), by the key the list
   * gave (k-spaceid-1), never by a name. `page` is voice.
   */
  const addressable = (conv: string): conv is PageConv => conv === "chat" || deps.threads.has(conv);

  /** The bots of a thread, read now. */
  const members = (conv: ThreadConv): string[] => deps.members?.(conv) ?? [];

  /** Every thread, in `threads.list()` order, with its newest line's seq, kind, time and one-line preview (0 and null when it has none). */
  async function list(): Promise<ConversationSummary[]> {
    return Promise.all(
      deps.threads.list().map(async (thread) => {
        // One row is all the seq needs; its text stays unread, because this budget would cut it.
        const { rows } = await deps.journal.lines(thread.conv, {}, 1, PAGE_LINE_KINDS);
        const lastSeq = rows[0]?.seq ?? 0;
        if (lastSeq === 0) return { conv: thread.conv, name: thread.name, lastSeq, last: null, members: members(thread.conv) };
        // The newest row whole: a cut header would leave the strip nothing of the owner's words.
        const read = await deps.journal.lines(thread.conv, { after: lastSeq - 1 }, LAST_ROW_CHARS, PAGE_LINE_KINDS);
        const newest = read.rows.find((row) => row.seq === lastSeq);
        return {
          conv: thread.conv,
          name: thread.name,
          lastSeq,
          last: newest === undefined ? null : {
            kind: newest.kind,
            at: newest.at,
            // The sidebar's preview (k-webui-1): the page's own text, each run of whitespace one space, trimmed, cut to 200 code points.
            text: [...pageLine(newest).text.replace(/\s+/g, " ").trim()].slice(0, 200).join(""),
          },
          members: members(thread.conv),
        };
      }),
    );
  }

  /** The conversation's lines around `position` (the newest ones when it gives none), oldest first. */
  async function lines(
    conv: PageConv,
    position: { before?: number; after?: number },
  ): Promise<{ lines: PageLine[]; older: boolean; newer: boolean }> {
    const read = await deps.journal.lines(conv, position, LINE_CHARS, PAGE_LINE_KINDS);
    return { lines: read.rows.map(pageLine), older: read.older, newer: read.newer };
  }

  /** One event for every stream of that conversation; a stream that closed drops it. */
  function emit(conv: PageConv, event: "partial" | "idle", data: { speaker?: string; text?: string; failed?: true; reason?: IdleReason }): void {
    for (const entry of live) if (entry.conv === conv) entry.send(event, data);
  }

  /** Any open conversation stream means the page is there, even if its client is viewing a space. */
  function chatPort(): DeliveryPort | undefined {
    if (live.size === 0) return undefined;
    return {
      async send(text) {
        emit("chat", "partial", { speaker: "butler", text });
        emit("chat", "idle", { reason: "completed" });
        return { ok: true };
      },
    };
  }

  /**
   * Reads one turn's reply to its end: each piece is the text so far of its speaker for the streams
   * of that conversation (k-bot-1: `speaking` restarts at each member's turn), and the end is one `idle` with its `reason`
   * (`aborted` when `speaking.cut` says the turn was stopped), `failed: true` beside `failed` when it ended with an error. A
   * turn that fails before its `owner_said` row exists gives its reason to `refused`, which the route
   * answers with a 500: there is no seq to answer with. The turn is read to its end whether or not a
   * stream is open, because an unread turn holds the conversation's queue (`intake.ts:372-408`).
   */
  async function replyInto(
    conv: PageConv,
    reply: AsyncIterable<string>,
    refused: (reason: string) => void,
    answered: () => boolean,
    speaking: { speaker: string; text: string; cut: boolean },
  ): Promise<void> {
    try {
      for await (const piece of reply) {
        speaking.text += piece;
        emit(conv, "partial", { speaker: speaking.speaker, text: speaking.text });
      }
    } catch (error) {
      if (!answered()) refused(error instanceof Error ? error.message : String(error));
      emit(conv, "idle", { failed: true, reason: "failed" });
      return;
    }
    emit(conv, "idle", { reason: speaking.cut ? "aborted" : "completed" });
  }

  /**
   * The owner's typed words go to `intake.owner` with the page's tag and, in a thread, any members
   * picked (`to`, k-bot-1), and the page's own id of the send (`clientMsgId`, k-webuiledger-1). The reply is read in the background for the streams. The route answers
   * with the `owner_said` row's seq once intake gives it, or 500 if the turn fails before that row.
   */
  function send(conv: PageConv, text: string, to?: string[], clientMsgId?: string): Promise<number> {
    let gave: (seq: number) => void = () => {};
    let refused: (reason: string) => void = () => {};
    let answered = false;
    const seq = new Promise<number>((resolve, reject) => {
      gave = (said) => {
        answered = true;
        resolve(said);
      };
      refused = reject;
    });
    // The turn runs to its end on its own, with no stream needed: every stream open on the way gets its pieces.
    // Each member's turn starts its own text, under its name (k-bot-1).
    const speaking = { speaker: "butler", text: "", cut: false };
    const onSpeaker = (name: string): void => {
      speaking.speaker = name;
      speaking.text = "";
    };
    const options = { tag: PAGE_TEXT_TAG, onSeq: gave, onSpeaker, onCut: () => { speaking.cut = true; },
      ...(to === undefined ? {} : { to }), ...(clientMsgId === undefined ? {} : { clientMsgId }) };
    void replyInto(conv, deps.intake.owner(conv, text, options), refused, () => answered, speaking);
    return seq;
  }

  /**
   * One `text/event-stream` of a conversation: the lines after `after`, then each new line, plus the
   * pieces and the end of replies from this door. It reads the journal at most once a second and
   * stops when the client goes: the stream's cancel, or the request's signal.
   */
  function stream(conv: PageConv, after: number, signal: AbortSignal): Response {
    const encoder = new TextEncoder();
    /** The newest seq sent as a `line`: the next read starts after it. */
    let position = after;
    /** The clock reading of the last journal read, so a stream reads at most once `READ_MS`. */
    let readAt = 0;
    let open = true;
    let timer: ReturnType<typeof setInterval> | undefined;
    let unsubscribeAttention: (() => void) | undefined;
    /** The sink of one frame; a stream that closed writes nothing. */
    let write: (frame: string) => void = () => {};
    const stop = (): void => {
      if (!open) return;
      open = false;
      live.delete(entry);
      unsubscribeAttention?.();
      unsubscribeAttention = undefined;
      if (timer !== undefined) clearInterval(timer);
      write = () => {};
    };
    const entry: Live = {
      conv,
      send(event, data) {
        if (!open) return;
        try {
          write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        } catch {
          stop(); // the client went away between the check and the write
        }
      },
    };
    /** Reads the conversation's new lines once and sends them; a read moves the position it sent. */
    const read = async (): Promise<void> => {
      readAt = deps.now();
      const { rows } = await deps.journal.lines(conv, { after: position }, LINE_CHARS, PAGE_LINE_KINDS);
      for (const row of rows) {
        if (!open) return;
        position = row.seq;
        entry.send("line", pageLine(row));
      }
    };
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        if (signal.aborted) {
          controller.close();
          return;
        }
        write = (frame) => {
          controller.enqueue(encoder.encode(frame));
        };
        live.add(entry);
        // Broadcast process-wide attention changes to every open chat stream (evo-a2).
        unsubscribeAttention = subscribeAttentionChanged(() => entry.send("attention_changed", {}));
        // A comment at open, so the client sees the stream up before its first line.
        write(": open\n\n");
        signal.addEventListener("abort", () => {
          stop();
          try {
            controller.close();
          } catch {
            // The client closed the stream first; `stop` already let go of it.
          }
        });
        timer = setInterval(() => {
          if (!open || deps.now() - readAt < READ_MS) return;
          void read().catch(stop);
        }, TICK_MS);
        // The lines the client has not got yet, at once rather than at the next read.
        void read().catch(stop);
      },
      cancel() {
        stop();
      },
    });
    return new Response(body, { headers: { "content-type": "text/event-stream", ...NO_STORE } });
  }

  /** The conversation's turn in flight stops, and the page shows what it got of it as `interrupted`. */
  async function stop(conv: PageConv): Promise<void> {
    await deps.intake.abort(conv);
  }

  return { addressable, members, list, lines, attention: () => readAttention(deps.database), send, stream, stop, chatPort, files: deps.files,
    create: (text: string) => createSpace({ threads: deps.threads, database: deps.database }, text),
    rename: (conv: string, name: string) => renameSpace({ ...deps.spaces, threads: deps.threads, database: deps.database }, conv, name) };
}

/** The page conversation a route's `conv` names (`chat` or a space's key from the list), or the reason the page cannot address it. */
function namedPageConv(text: string, door: ConversationsDoor): { conv: PageConv } | { refused: string } {
  if (door.addressable(text)) return { conv: text };
  return { refused: `only a thread can be addressed as a space: ${text} is unavailable. The main conversation is chat.` };
}

/** A `seq` query parameter: absent is no bound, and a value that is not a whole number is refused by name. */
function wholeNumber(url: URL, name: string): { seq?: number } | { refused: string } {
  const raw = url.searchParams.get(name);
  if (raw === null) return {};
  const seq = Number(raw);
  return Number.isInteger(seq) && seq >= 0 ? { seq } : { refused: `${name} is a seq, a whole number` };
}

/** A POST body as an object, or the one line that says why it is not one: JSON within `BODY_BYTES`. */
export async function jsonBody(request: Request): Promise<{ body: Record<string, unknown> } | { refused: string }> {
  if (Number(request.headers.get("content-length") ?? 0) > BODY_BYTES) return { refused: "the body is larger than 16 KB" };
  const raw = await request.text();
  if (new TextEncoder().encode(raw).length > BODY_BYTES) return { refused: "the body is larger than 16 KB" };
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return { refused: "the body is not JSON" };
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) return { refused: "the body is not a JSON object" };
  // A boundary: the object above is what this route received, and each field is checked by its route.
  return { body: body as Record<string, unknown> };
}

/** A failure's reason as one line, whatever line breaks the message carries: the page shows it as it is. */
const oneLine = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").trim();

/**
 * One `/api/conversations...` request, after the page's token and origin checks, which `gateway.ts`
 * makes as it does for `/device/` and `/input`: the routes of the door above, `404` without a door.
 * The status a route answers with is this handler's: a conversation the page may not address is a
 * `404` for a read and a `400` for a send or a stop.
 * `keepOpen` lifts the server's idle timeout for one request, which only a stream takes, because Bun
 * closes a connection that sends nothing for 10 s and a quiet room is an open page's normal state.
 */
export async function handleConversationsRequest(
  request: Request,
  url: URL,
  door: ConversationsDoor | undefined,
  keepOpen: (request: Request) => void,
): Promise<Response> {
  if (door === undefined) return new Response("no conversations door", { status: 404 });
  if (request.method === "POST" && url.pathname === "/api/conversations/upload") {
    if (door.files === undefined) return handlePageFileRequest(request, url, door.files);
    const named = namedPageConv(url.searchParams.get("conv") ?? "", door);
    if ("refused" in named) return new Response(named.refused, { status: 400 });
    return handlePageFileRequest(request, url, door.files, named.conv);
  }
  if (request.method === "GET" && url.pathname === "/api/conversations/file") {
    return handlePageFileRequest(request, url, door.files);
  }
  if (request.method === "GET" && url.pathname === "/api/conversations") {
    return Response.json({ conversations: await door.list() }, { headers: NO_STORE });
  }
  if (request.method === "GET" && url.pathname === "/api/conversations/attention") {
    return Response.json(await door.attention(), { headers: NO_STORE });
  }
  if (request.method === "GET" && url.pathname === "/api/conversations/lines") {
    const named = namedPageConv(url.searchParams.get("conv") ?? "", door);
    if ("refused" in named) return new Response(named.refused, { status: 404 });
    const before = wholeNumber(url, "before");
    if ("refused" in before) return new Response(before.refused, { status: 400 });
    const after = wholeNumber(url, "after");
    if ("refused" in after) return new Response(after.refused, { status: 400 });
    const answer = await door.lines(named.conv, {
      ...(before.seq === undefined ? {} : { before: before.seq }),
      ...(after.seq === undefined ? {} : { after: after.seq }),
    });
    return Response.json(answer, { headers: NO_STORE });
  }
  if (request.method === "GET" && url.pathname === "/api/conversations/stream") {
    const named = namedPageConv(url.searchParams.get("conv") ?? "", door);
    if ("refused" in named) return new Response(named.refused, { status: 404 });
    const after = wholeNumber(url, "after");
    if ("refused" in after) return new Response(after.refused, { status: 400 });
    keepOpen(request);
    return door.stream(named.conv, after.seq ?? 0, request.signal);
  }
  if (request.method === "POST" && url.pathname === "/api/conversations/send") {
    const parsed = await jsonBody(request);
    if ("refused" in parsed) return new Response(parsed.refused, { status: 400 });
    const conv = parsed.body.conv;
    const typed = parsed.body.text;
    if (typeof conv !== "string" || typeof typed !== "string") return new Response("conv and text are strings", { status: 400 });
    const named = namedPageConv(conv, door);
    if ("refused" in named) return new Response(named.refused, { status: 400 });
    if (named.conv === "chat" && parsed.body.to !== undefined) {
      return new Response("chat has no members: a bot speaks in a space", { status: 400 });
    }
    const text = typed.trim();
    const chars = [...text].length;
    if (chars < 1 || chars > TEXT_CHARS) return new Response(`text is 1 to ${TEXT_CHARS} characters`, { status: 400 });
    const picked = pickedNames(parsed.body.to, isThread(named.conv) ? door.members(named.conv) : []);
    if ("refused" in picked) return refusedNames(request, picked);
    // An older page sends no id, and one that is not a short string is ignored: the send goes on without it.
    const id = parsed.body.clientMsgId;
    const clientMsgId = typeof id === "string" && id.length >= 1 && id.length <= CLIENT_ID_CHARS ? id : undefined;
    try {
      return Response.json({ seq: await door.send(named.conv, text, picked.to, clientMsgId) }, { status: 202, headers: NO_STORE });
    } catch (error) {
      return new Response(oneLine(error), { status: 500 });
    }
  }
  if (request.method === "POST" && url.pathname === "/api/conversations/stop") {
    const parsed = await jsonBody(request);
    if ("refused" in parsed) return new Response(parsed.refused, { status: 400 });
    const conv = parsed.body.conv;
    if (typeof conv !== "string") return new Response("conv is a string", { status: 400 });
    const named = namedPageConv(conv, door);
    if ("refused" in named) return new Response(named.refused, { status: 400 });
    await door.stop(named.conv);
    return new Response(null, { status: 204 });
  }
  if (request.method === "POST" && url.pathname === "/api/conversations/spaces") {
    // The owner adds a space (k-pagespace-1): `page-spaces.ts` makes the call a Telegram topic makes, and the refusal's
    // status is its own, because a name the rule breaks and a name already open are told apart.
    const parsed = await jsonBody(request);
    if ("refused" in parsed) return new Response(parsed.refused, { status: 400 });
    const name = parsed.body.name;
    if (typeof name !== "string") return new Response("name is a string", { status: 400 });
    const answer = await door.create(name);
    if ("refused" in answer) return new Response(answer.refused, { status: answer.status });
    return Response.json({ conv: answer.conv }, { status: 201, headers: NO_STORE });
  }
  if (request.method === "POST" && url.pathname === "/api/conversations/spaces/rename") {
    // The owner renames a space by the key the list gave (k-spaceid-1); `page-spaces.ts` holds the rule and the statuses.
    const parsed = await jsonBody(request);
    if ("refused" in parsed) return new Response(parsed.refused, { status: 400 });
    const { conv, name } = parsed.body;
    if (typeof conv !== "string" || typeof name !== "string") return new Response("conv and name are strings", { status: 400 });
    const answer = await door.rename(conv, name);
    if ("refused" in answer) return new Response(answer.refused, { status: answer.status });
    return Response.json({ conv, name: answer.name }, { headers: NO_STORE });
  }
  return new Response("not found", { status: 404 });
}
