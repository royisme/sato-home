// Reads and writes of the agent's threads from the web page at `/webui/` (k-pageview-1): `fetch` on the page's own
// origin against the routes of `apps/gateway/src/channels/page/conversations.ts`. Every URL carries
// the page token from `window.__HA_TOKEN__`, as the voice page's socket does. A non-2xx
// answer rejects with the server's one-line reason; a network failure rejects with its own message.
// This module is the boundary: each answer is checked once here and passed inward typed.
//
// Callers: `App.tsx` through `chatStore.ts`, and `App.tsx`'s approval answers; `roomStream.ts` builds
// its URL with `streamUrl`; `Composer.tsx` uploads, `SpaceDialog.tsx` adds a space and the room's rows
// download a file (k-webui-4), through `Chat.api`. (k-botform-1) The bots routes of
// `apps/gateway/src/channels/page/bots.ts`: `chatStore.ts` reads the list, `botSave.ts` and
// `Sidebar.tsx` write. (k-webui-7) The read-only library routes of
// `apps/gateway/src/channels/page/library.ts` (k-libread-1): `RoutinesPage.tsx`, `MemoryPage.tsx`
// and `SkillsPage.tsx` read them once on open and on retry. (k-provform-1) The providers routes of
// `apps/gateway/src/channels/page/providers.ts`: `providerForm.ts` reads, writes and tests through them for
// `ProvidersPage.tsx` and `ProviderPage.tsx`; a key goes only in a body. A test passes its own `fetch` and
// token through `createChatApi`. (k-webui-uxfix-1) `Composer.tsx`'s model chip writes `setSpaceModel` and
// `setMainModel`, `RoomMembers.tsx` writes `setMembers`, and both read `isTokenExpired`; the bots and providers
// answer checks live in `api-bots.ts` and `api-providers.ts`.

import { type BotFields, type BotsList, fieldsBody, isBotsList, MAIN_SWITCHES, type MainSwitch } from "./api-bots";
import { isProvidersList, isProviderTest, isProviderWrite, providerPath } from "./api-providers";
import {
  type Fields,
  isLine,
  isNumber,
  isObject,
  isString,
  isStrings,
  isThread,
  isUnknownLine,
  type LinesPage,
  type ListedThread,
  notMemberOf,
  type ThreadSummary,
} from "./api-validate";
import {
  isMemoryFile,
  isMemoryList,
  isRoutinesList,
  isSkillDetail,
  isSkillsList,
  type MemoryEntry,
  type MemoryFile,
  type MemoryList,
  type RoutineItem,
  type RoutinesList,
  type SkillDetail,
  type SkillEntry,
} from "./library";
import type { ProviderFields, ProvidersList, ProviderTest, ProviderWrite } from "./providerForm";

export type { Bot, BotFields, BotSpace, BotsList, MainSwitch } from "./api-bots";
export type { ChatLine, LastLine, LineFile, LineHandoff, LineKind, LinesPage, ThreadSummary } from "./api-validate";
export type { MemoryEntry, MemoryFile, MemoryList, RoutineItem, RoutinesList, SkillDetail, SkillEntry };

/**
 * The upload route's answer (k-pagefile-1): a picture went into the ref store, a file into the space's
 * `uploads/` at `path`. `line` is what the sent message carries for it.
 */
export type UploadAnswer = { kind: "picture" | "file"; line: string; name: string; bytes: number; path?: string };

/** One request that waits for the owner; `conv` is null for a task the old conversation started. */
export type AskingRequest = {
  id: string;
  task: string;
  conv: string | null;
  kind: string;
  summary: string;
  revision: number;
  digest: string;
  deadlineAt: number;
  at: number;
};

/** One task in `needs_attention`. */
export type WaitingTask = { id: string; conv: string | null; objective: string; at: number };

/** What waits for the owner across every conversation, oldest first within each list. */
export type Attention = { requests: AskingRequest[]; tasks: WaitingTask[] };

export type ChatApiDeps = {
  /** The browser's `fetch`; a test passes a fake. */
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  /** The page token; the page reads `window.__HA_TOKEN__`. */
  token: () => string;
};

/** The owner's decision on an approval, as `POST /api/conversations/approval` takes it. */
export type ApprovalDecision = "allow" | "deny";

/** The approval route's answer: the decision took effect, the request changed, or its deadline passed. */
export type ApprovalResult = "applied" | "stale" | "expired";

const RESULTS: readonly string[] = ["applied", "stale", "expired"];

const isConv = (value: unknown): value is string | null => value === null || isString(value);

/** `body` when `valid` accepts it; anything else throws naming the route. */
function checked<T>(body: unknown, valid: (body: unknown) => body is T, url: string): T {
  if (!valid(body)) throw new Error(`unexpected answer from ${url.split("?")[0]}`);
  return body;
}

const isUpload = (value: unknown): value is UploadAnswer =>
  isObject(value) &&
  (value.kind === "picture" || value.kind === "file") &&
  isString(value.line) &&
  isString(value.name) &&
  isNumber(value.bytes) &&
  (value.path === undefined || isString(value.path));
const isRequest = (value: unknown): value is AskingRequest =>
  isObject(value) &&
  isString(value.id) &&
  isString(value.task) &&
  isConv(value.conv) &&
  isString(value.kind) &&
  isString(value.summary) &&
  isNumber(value.revision) &&
  isString(value.digest) &&
  isNumber(value.deadlineAt) &&
  isNumber(value.at);
const isTask = (value: unknown): value is WaitingTask =>
  isObject(value) && isString(value.id) && isConv(value.conv) && isString(value.objective) && isNumber(value.at);

/** A write refused with `409`: the file changed since `version` was read; `version` is the file's now. */
export class Stale extends Error {
  constructor(readonly version: string) {
    super("stale");
    this.name = "Stale";
  }
}

/** A send refused because it names bots that are not in the space (`400 not_member`, evo-a1). */
export class NotMember extends Error {
  constructor(
    message: string,
    readonly names: readonly string[],
  ) {
    super(message);
    this.name = "NotMember";
  }
}

/** A non-2xx answer other than a bots or providers `409`: the route's one-line reason, and its status. */
export class RouteError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "RouteError";
  }
}

/**
 * True for the page routes' `403 token required`: the page token no longer matches, because the gateway
 * restarted or the web login expired; only a reload fetches a new token.
 */
export const isTokenExpired = (error: unknown): boolean =>
  error instanceof RouteError && error.status === 403 && error.message.toLowerCase().includes("token required");

const isVersion = (value: unknown): value is { version: string } => isObject(value) && isString(value.version);

/** The path of one route with the token and the given parameters, every value URL-encoded. */
function routeUrl(path: string, token: string, params: Record<string, string | number | undefined> = {}): string {
  return apiUrl(`/api/conversations${path}`, token, params);
}

/** A page route's path with the token and the given parameters, every value URL-encoded. */
function apiUrl(path: string, token: string, params: Record<string, string | number | undefined> = {}): string {
  const query = Object.entries(params)
    .filter((entry): entry is [string, string | number] => entry[1] !== undefined)
    .map(([name, value]) => `${name}=${encodeURIComponent(String(value))}`);
  return `${path}?${[...query, `token=${encodeURIComponent(token)}`].join("&")}`;
}

/** The URL of a thread's live stream from the line after `after`. */
export function streamUrl(token: string, conv: string, after: number): string {
  return routeUrl("/stream", token, { conv, after });
}

export function createChatApi(deps: ChatApiDeps) {
  /**
   * One request; a non-2xx answer rejects with a `RouteError`: its body, the server's one-line reason,
   * and its status. A `409` of a bots or providers route (`stale`) rejects with `Stale` and the version
   * its JSON names.
   */
  async function call(url: string, init?: RequestInit, stale = false): Promise<Response> {
    const response = await deps.fetch(url, init);
    if (response.ok) return response;
    if (stale && response.status === 409) {
      throw new Stale(checked(await response.json(), isVersion, url).version);
    }
    const reason = (await response.text()).trim();
    throw new RouteError(reason === "" ? `${response.status} ${response.statusText}`.trim() : reason, response.status);
  }

  /** A providers route's write (k-provstore-1): its JSON `{ version, keyDropped }`; a `409` rejects with `Stale`. */
  async function providerWrite(url: string, init: RequestInit): Promise<ProviderWrite> {
    return checked(await (await call(url, init, true)).json(), isProviderWrite, url);
  }

  /** The body of a JSON answer that `valid` accepts; anything else rejects naming the route. */
  async function json<T>(url: string, valid: (body: unknown) => body is T, init?: RequestInit): Promise<T> {
    return checked(await (await call(url, init)).json(), valid, url);
  }

  const post = (body: Fields, method = "POST"): RequestInit => ({
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

  /** A bots route's write (k-botstore-1): its JSON `{ version }`; a `409` rejects with `Stale`. */
  async function write(url: string, init: RequestInit): Promise<string> {
    return checked(await (await call(url, init, true)).json(), isVersion, url).version;
  }

  /** The body of a JSON answer that `valid` accepts; a 404 returns null so detail views show a gone panel. */
  async function jsonOrNull<T>(url: string, valid: (body: unknown) => body is T): Promise<T | null> {
    const response = await deps.fetch(url);
    if (response.status === 404) return null;
    if (!response.ok) {
      const reason = (await response.text()).trim();
      throw new Error(reason === "" ? `${response.status} ${response.statusText}`.trim() : reason);
    }
    return checked(await response.json(), valid, url);
  }

  return {
    /** Every thread, in the server's order. */
    async list(): Promise<ThreadSummary[]> {
      const body = await json(
        routeUrl("", deps.token()),
        (value): value is { conversations: ListedThread[] } =>
          isObject(value) && Array.isArray(value.conversations) && value.conversations.every(isThread),
      );
      return body.conversations.map((thread) => ({ ...thread, members: thread.members ?? [] }));
    },
    /** A thread's lines: the newest ones, or those before or after a seq. */
    async lines(conv: string, position: { before?: number; after?: number } = {}): Promise<LinesPage> {
      const body = await json(
        routeUrl("/lines", deps.token(), { conv, before: position.before, after: position.after }),
        (value): value is { lines: unknown[]; older: boolean; newer: boolean } =>
          isObject(value) &&
          Array.isArray(value.lines) &&
          value.lines.every((line) => isLine(line) || isUnknownLine(line)) &&
          typeof value.older === "boolean" &&
          typeof value.newer === "boolean",
      );
      return { ...body, lines: body.lines.filter(isLine) };
    },
    /** What waits for the owner in every conversation. */
    attention(): Promise<Attention> {
      return json(
        routeUrl("/attention", deps.token()),
        (value): value is Attention =>
          isObject(value) &&
          Array.isArray(value.requests) &&
          value.requests.every(isRequest) &&
          Array.isArray(value.tasks) &&
          value.tasks.every(isTask),
      );
    },
    /**
     * The owner's typed words into a thread, with `to` the identities picked to answer in order
     * (k-bot-1), sent only when not empty, and `clientMsgId` the page's own id of the send, which its line
     * carries back (k-webuiledger-1); resolves the seq of its `owner_said` line (the 202). A
     * name that is not in the space rejects with `NotMember`, which the `Accept` header asks for.
     */
    async send(conv: string, text: string, to?: readonly string[], clientMsgId?: string): Promise<number> {
      const init = post({
        conv,
        text,
        ...(to === undefined || to.length === 0 ? {} : { to }),
        ...(clientMsgId === undefined ? {} : { clientMsgId }),
      });
      try {
        const body = await json(
          routeUrl("/send", deps.token()),
          (value): value is { seq: number } => isObject(value) && isNumber(value.seq),
          { ...init, headers: { ...init.headers, accept: "application/json" } },
        );
        return body.seq;
      } catch (error) {
        const refused = error instanceof RouteError && error.status === 400 ? notMemberOf(error.message) : null;
        throw refused === null ? error : new NotMember(refused.message, refused.names);
      }
    },
    /** Stops the thread's turn in flight; the server answers 204 with no body. */
    async stop(conv: string): Promise<void> {
      await call(routeUrl("/stop", deps.token()), post({ conv }));
    },
    /**
     * The owner's answer to one approval (k-webuiserve-1): `allow` or `deny`, never the voice page's
     * socket words, with the revision and digest the attention read gave. Resolves the route's
     * `result`; a 400 rejects with its text.
     */
    async approve(id: string, decision: ApprovalDecision, revision: number, digest: string): Promise<ApprovalResult> {
      const body = await json(
        routeUrl("/approval", deps.token()),
        (value): value is { result: ApprovalResult } =>
          isObject(value) && isString(value.result) && RESULTS.includes(value.result),
        post({ id, decision, revision, digest }),
      );
      return body.result;
    },
    /**
     * One file the owner adds to a message (k-pagefile-1): the raw bytes with the file's own type and
     * name. Resolves the route's answer, whose `line` goes into the sent text; a non-2xx (a 413 above
     * 50 MB, a 400) rejects with the route's text.
     */
    upload(conv: string, file: File): Promise<UploadAnswer> {
      const headers: Record<string, string> = file.type === "" ? {} : { "content-type": file.type };
      return json(routeUrl("/upload", deps.token(), { conv, name: file.name }), isUpload, {
        method: "POST",
        headers,
        body: file,
      });
    },
    /** Adds a space by its name (k-pagespace-1); resolves the new thread's conv, a 400 or 409 rejects with its text. */
    async createSpace(name: string): Promise<string> {
      const body = await json(
        routeUrl("/spaces", deps.token()),
        (value): value is { conv: string } => isObject(value) && isString(value.conv),
        post({ name }),
      );
      return body.conv;
    },
    /** The bots, the spaces with their members, and the models and levels a bot may name (k-botform-1). */
    listBots(): Promise<BotsList> {
      return json(apiUrl("/api/bots", deps.token()), isBotsList);
    },
    /** Adds a bot; resolves its file's version. A bot of that name already is a `Stale`. */
    createBot(bot: BotFields & { name: string }): Promise<string> {
      return write(apiUrl("/api/bots", deps.token()), post({ name: bot.name, ...fieldsBody(bot) }));
    },
    /** Rewrites a bot's file read at `version`; resolves the new version. */
    updateBot(name: string, bot: BotFields & { version: string }): Promise<string> {
      const url = apiUrl(`/api/bots/${encodeURIComponent(name)}`, deps.token());
      return write(url, post({ ...fieldsBody(bot), version: bot.version }, "PUT"));
    },
    /** Deletes a bot read at `version`, taking it out of every space; resolves the names of those spaces. */
    async deleteBot(name: string, version: string): Promise<string[]> {
      const url = apiUrl(`/api/bots/${encodeURIComponent(name)}`, deps.token(), { version });
      const body = checked(
        await (await call(url, { method: "DELETE" }, true)).json(),
        (value): value is { spaces: string[] } => isObject(value) && isStrings(value.spaces),
        url,
      );
      return body.spaces;
    },
    /** Sets a space's members, its thread file read at `version`; resolves the new version. */
    setMembers(conv: string, members: readonly string[], version: string): Promise<string> {
      return write(apiUrl("/api/members", deps.token()), post({ conv, members: [...members], version }, "PUT"));
    },
    /** Sets a space's model (k-chatmodel-1), null for the main model, its thread file read at `version`; resolves the new version. */
    setSpaceModel(conv: string, model: string | null, version: string): Promise<string> {
      return write(apiUrl("/api/space-model", deps.token()), post({ conv, model, version }, "PUT"));
    },
    /** Switches the main session's model (k-chatmodel-1), as Telegram's `/model` does; resolves the route's `result`. */
    async setMainModel(model: string): Promise<MainSwitch> {
      const body = await json(
        apiUrl("/api/main-model", deps.token()),
        (value): value is { result: MainSwitch } =>
          isObject(value) && isString(value.result) && MAIN_SWITCHES.includes(value.result),
        post({ model }, "PUT"),
      );
      return body.result;
    },
    /** The download URL of a file in the agent's home (k-pagefile-1). */
    fileUrl(path: string): string {
      return routeUrl("/file", deps.token(), { path });
    },
    /** The agent's pending routines and owner time zone (`GET /api/routines`, k-webui-7). */
    listRoutines(): Promise<RoutinesList> {
      return json(apiUrl("/api/routines", deps.token()), isRoutinesList);
    },
    /** The agent's core memory files and notes (`GET /api/memory`, k-webui-7). */
    listMemory(): Promise<MemoryList> {
      return json(apiUrl("/api/memory", deps.token()), isMemoryList);
    },
    /** One memory file (`GET /api/memory/<path>`, k-webui-7); resolves null on 404. */
    readMemoryFile(path: string): Promise<MemoryFile | null> {
      return jsonOrNull(apiUrl(`/api/memory/${encodeURIComponent(path)}`, deps.token()), isMemoryFile);
    },
    /** The agent's skills (`GET /api/skills`, k-webui-7). */
    async listSkills(): Promise<SkillEntry[]> {
      return (await json(apiUrl("/api/skills", deps.token()), isSkillsList)).skills;
    },
    /** One skill's `SKILL.md` (`GET /api/skills/<slug>`, k-webui-7); resolves null on 404. */
    readSkill(slug: string): Promise<SkillDetail | null> {
      return jsonOrNull(apiUrl(`/api/skills/${encodeURIComponent(slug)}`, deps.token()), isSkillDetail);
    },
    /** The blocks of pi's models.json (`GET /api/providers`, k-provform-1), each with the settings that use it. */
    listProviders(): Promise<ProvidersList> {
      return json(apiUrl("/api/providers", deps.token()), isProvidersList);
    },
    /** Adds a block, the file read at `version`; a taken name or a refused field rejects with the route's text. */
    addProvider(fields: ProviderFields & { name: string }, version: string): Promise<ProviderWrite> {
      return providerWrite(apiUrl("/api/providers", deps.token()), post({ ...fields, version }));
    },
    /** Changes a block, the file read at `version`; the fields as given (`key` only when set), only in the body. */
    changeProvider(name: string, fields: ProviderFields, version: string): Promise<ProviderWrite> {
      return providerWrite(apiUrl(providerPath(name), deps.token()), post({ ...fields, version }, "PUT"));
    },
    /** Removes a block, the file read at `version`; a block a setting uses rejects with the route's text. */
    removeProvider(name: string, version: string): Promise<ProviderWrite> {
      return providerWrite(apiUrl(providerPath(name), deps.token(), { version }), { method: "DELETE" });
    },
    /** The stored block's model list, read by the gateway with the block's own address and key; no body. */
    testProvider(name: string): Promise<ProviderTest> {
      return json(apiUrl(`${providerPath(name)}/test`, deps.token()), isProviderTest, { method: "POST" });
    },
  };
}

export type ChatApi = ReturnType<typeof createChatApi>;

/** The page's own token, written into the served index.html. */
export const pageToken = (): string => window.__HA_TOKEN__ ?? "";
