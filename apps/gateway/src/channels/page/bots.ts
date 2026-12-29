// The owner's bot routes on the page (k-botstore-1): list the bots and the spaces, create a bot, change
// one, delete one and set a space's members. The owner asked for it on 2026-11-30 (「另外，需要考虑怎么增加
// bot的这个交互UI和操作，确保curd的可靠性。」); `docs/arch/spaces.md`, "The owner manages bots from the page".
// k-chatmodel-1 adds the conversation's model chip: a space's `model:` line, written as its members line is,
// and the main session's model, which is the brain's one setting and takes the switch Telegram's `/model` makes.
// A bot's model changes only through `PUT /api/bots/<name>`.
// k-avatar-1 adds a bot's avatar at `/api/bots/<name>/avatar`: `bot-avatars.ts` keeps its file, and the list names it.
// The owner's typed text is the owner's content: the host carries it into `bots/<name>.md` and writes no text
// of its own. Every write goes through `editMemory`, the one writer the agent's `memory_edit` uses, with the
// version the page read, so neither overwrites the other unseen; each write method is synchronous from its
// checks to the rename. A delete takes a snapshot first and takes the bot out of every space's `members:`
// line before its file goes.
//
// Callers: `gateway.ts` serves these routes under `/api/bots`, `/api/members`, `/api/space-model` and
// `/api/main-model` behind the page's token and origin checks; `wiring/channels.ts` builds the door. A test passes
// a temporary persona directory, a fake thread list, a fake `known` and `models`, a fake controller and switch,
// its own env values, clock and stage sink.

import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { listSnapshots, snapshotName, snapshotPersona } from "../../agent/dream-persona";
import type { Stage } from "../../agent/memory";
import { ABSENT, editMemory, fileVersion, versionOf, type EditResult } from "../../agent/memory-write";
import type { SwitchResult } from "../../agent/model-choice";
import { BOT_THINKING, BOTS_DIR, botFileText, botName, botOfFile, membersOf, modelRef, readBot, readThread, THREADS_DIR, withHeader, withMembers } from "../../agent/persona";
import { THREAD_NAME_RULE, type Threads } from "../../coordinator/threads";
import { createAvatarStore } from "./bot-avatars";
import { jsonBody } from "./conversations";

/** A read of these routes is not cacheable: the page reads again after every write. */
const NO_STORE = { "cache-control": "no-store" };

/** The most bots the page may name on a space's `members:` line; one send may pick the butler and every member (k-everyone-1). */
const MEMBERS_MAX = 8;

/** The refusal of a text that holds a key: the pattern's name is for the host log only (`agent/memory.ts`). */
const SECRET_REFUSAL = "the text looks like a key, so it was not saved";

/** The bot name rule as the page shows it in a refusal. */
const BOT_NAME_RULE = `a bot name passes the thread name rule (${THREAD_NAME_RULE}), holds no comma and is not butler`;

/** What the door needs: the persona directory, the threads' list, the model registry's test, the models the owner can pick, the main session's model and its switch, the key values the scan matches, the clock and the stage sink. */
export type BotsDeps = {
  personaDir: string;
  threads: Pick<Threads, "list">;
  /** The registry predicate `controllerOf` uses (`wiring/base.ts`). */
  known(ref: { provider: string; model: string }): boolean;
  /** The controller models the owner can pick (`choice.mindChoices()`). */
  models(): readonly { provider: string; model: string }[];
  /** The brain's model now (`choice.controller()`): the model of every main conversation (k-chatmodel-1). */
  controller(): { provider: string; model: string };
  /** Telegram's `/model` switch (`choice.switchController`): `same`, `unknown`, `pending` while a turn runs, `switched`. */
  switchController(provider: string, model: string): Promise<SwitchResult>;
  envValues: () => readonly string[];
  now(): number;
  onStage: Stage;
};

/** The write a route ends with, for its one `bot_store` stage line. */
type Op = "create" | "update" | "delete" | "members" | "model" | "main" | "avatar_save" | "avatar_delete";

/** One write route's answer and the name it acted on, once that name passed its rule. */
type Done = { response: Response; name?: string };

/** A bot's fields as checked from a body: `model` known to the registry, `thinking` a known level, `text` a string. */
type BotFields = { model?: { provider: string; model: string }; thinking?: string; text: string };

export type BotsDoor = ReturnType<typeof createBotsDoor>;

export function createBotsDoor(deps: BotsDeps) {
  const { personaDir } = deps;
  const avatars = createAvatarStore(personaDir);
  const pathOf = (file: string): string => join(personaDir, file);
  const threadFile = (name: string): string => `${THREADS_DIR}/${name}.md`;
  const botFile = (name: string): string => `${BOTS_DIR}/${name}.md`;

  /** One edit through the one writer, with the version the caller read; `content` undefined removes the file. */
  const write = (file: string, content: string | undefined, expected: string): EditResult => editMemory({
    personaDir, edit: content === undefined ? { file } : { file, new_text: content },
    now: new Date(deps.now()), envValues: deps.envValues(), onStage: deps.onStage, expected,
  });

  /** A refused write's answer, the same on every route: stale 409 with the version now, refused and secret 400, failed 500. */
  const refusal = (result: Exclude<EditResult, { saved: true }>): Response => {
    if (result.kind === "stale") return Response.json({ version: result.version }, { status: 409, headers: NO_STORE });
    if (result.kind === "secret") return new Response(SECRET_REFUSAL, { status: 400 });
    return new Response(result.message, { status: result.kind === "refused" ? 400 : 500 });
  };

  /** A saved write's version as JSON, or the refusal's answer. */
  const answer = (result: EditResult, status: number): Response =>
    result.saved ? Response.json({ version: result.version }, { status, headers: NO_STORE }) : refusal(result);

  const refused = (message: string): Response => new Response(message, { status: 400 });

  /** A body's `model`, `thinking` and `text`, each checked; a field left out stays out. */
  const botFields = (body: Record<string, unknown>): { fields: BotFields } | { refused: string } => {
    const { model, thinking, text } = body;
    if (model !== undefined && typeof model !== "string") return { refused: "model is a string, <provider>/<model>" };
    const ref = model === undefined ? undefined : modelRef(model);
    if (ref !== undefined && !deps.known(ref)) return { refused: `the model ${JSON.stringify(model)} is not in the model registry` };
    const level = BOT_THINKING.find((one) => one === thinking);
    if (thinking !== undefined && level === undefined) return { refused: `thinking is one of ${BOT_THINKING.join(", ")}` };
    if (typeof text !== "string") return { refused: "text is a string" };
    return { fields: { ...(ref === undefined ? {} : { model: ref }), ...(level === undefined ? {} : { thinking: level }), text } };
  };

  /** Every bot `readBot` reads, by name, with its spaces; every thread with its members, its model and its file's version; the main session's model; the models and levels the form offers. */
  const list = () => {
    const spaces = deps.threads.list().map((thread) => {
      const model = readThread(personaDir, thread.name)?.model;
      return {
        conv: thread.conv, name: thread.name, members: membersOf(personaDir, thread.name),
        ...(model === undefined ? {} : { model: `${model.provider}/${model.model}` }),
        version: fileVersion(pathOf(threadFile(thread.name))),
      };
    });
    const dir = pathOf(BOTS_DIR);
    const entries = lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() === true ? readdirSync(dir) : [];
    const names = entries.flatMap((entry) => botOfFile(`${BOTS_DIR}/${entry}`) ?? []).sort();
    const bots = names.flatMap((name) => {
      const bot = readBot(personaDir, name, deps.onStage);
      if (bot === undefined) return [];
      const avatar = avatars.summary(name);
      return [{
        name,
        ...(bot.model === undefined ? {} : { model: `${bot.model.provider}/${bot.model.model}` }),
        ...(bot.thinking === undefined ? {} : { thinking: bot.thinking }),
        text: bot.text, version: fileVersion(pathOf(botFile(name))),
        spaces: spaces.filter((space) => space.members.includes(name)).map((space) => space.name),
        ...(avatar === undefined ? {} : { avatar }),
      }];
    });
    const main = deps.controller();
    return { bots, spaces, main: `${main.provider}/${main.model}`, models: deps.models().map((ref) => `${ref.provider}/${ref.model}`), thinking: BOT_THINKING };
  };

  /** A new bot: a free name that passes `botName` unchanged, then the file written only if none exists. */
  const create = (body: Record<string, unknown>): Done => {
    const name = body.name;
    if (typeof name !== "string" || botName(name) === undefined) return { response: refused(BOT_NAME_RULE) };
    const checked = botFields(body);
    if ("refused" in checked) return { response: refused(checked.refused), name };
    return { response: answer(write(botFile(name), botFileText(checked.fields), ABSENT), 201), name };
  };

  /** A bot's new model, level and text, written over the version the page read. */
  const update = (name: string, body: Record<string, unknown>): Done => {
    if (botName(name) === undefined) return { response: new Response("no such bot", { status: 404 }) };
    if (fileVersion(pathOf(botFile(name))) === ABSENT) return { response: new Response("no such bot", { status: 404 }), name };
    const version = body.version;
    if (typeof version !== "string") return { response: refused("version is a string"), name };
    const checked = botFields(body);
    if ("refused" in checked) return { response: refused(checked.refused), name };
    return { response: answer(write(botFile(name), botFileText(checked.fields), version), 200), name };
  };

  /**
   * A bot deleted in one synchronous run: the version checked, one snapshot in a new directory, the name out of every space's
   * `members:` line, then the file removed. A failed step stops the run with a 500 that names it; what was
   * done stays, and the same request again finishes it.
   */
  const remove = (name: string, version: string | null): Done => {
    if (botName(name) === undefined) return { response: new Response("no such bot", { status: 404 }) };
    const file = botFile(name);
    const now = fileVersion(pathOf(file));
    if (now === ABSENT) return { response: new Response("no such bot", { status: 404 }), name };
    if (version === null) return { response: refused("version is required"), name };
    if (version !== now) return { response: Response.json({ version: now }, { status: 409, headers: NO_STORE }), name };
    const failed = (step: string, result?: Exclude<EditResult, { saved: true }>): Done => ({
      response: new Response(result === undefined ? step : `${step}: ${result.kind === "secret" ? SECRET_REFUSAL : result.message}`, { status: 500 }),
      name,
    });
    try {
      // A snapshot is named to the second and `snapshotPersona` writes over a directory that exists, so the delete's
      // snapshot takes the first free second from now: a second delete in the same second, or the day's first write
      // in it, keeps its own copy (k-botstore-1 r1).
      const taken = listSnapshots(personaDir);
      let at = deps.now();
      while (taken.includes(snapshotName(at))) at += 1000;
      snapshotPersona(personaDir, at, deps.onStage);
    } catch {
      return failed("could not take the snapshot before the delete");
    }
    const left: string[] = [];
    for (const thread of deps.threads.list()) {
      const named = readThread(personaDir, thread.name)?.members ?? [];
      if (!named.includes(name)) continue;
      const step = `could not take ${name} out of the members of ${thread.name}`;
      let content: string;
      try {
        content = readFileSync(pathOf(threadFile(thread.name)), "utf8");
      } catch {
        return failed(step);
      }
      // The version of this same read is the one the write expects, so a change made since it is refused, not lost.
      const result = write(threadFile(thread.name), withMembers(content, named.filter((member) => member !== name)), versionOf(content));
      if (!result.saved) return failed(step, result);
      left.push(thread.name);
    }
    const removed = write(file, undefined, version);
    if (!removed.saved) return failed(`could not remove ${file}`, removed);
    avatars.drop(name);
    return { response: Response.json({ spaces: left }, { headers: NO_STORE }), name };
  };

  /** A space's file as read, or empty when it has none: the write makes one, as `setMembers` does. */
  const spaceText = (name: string): string => {
    const path = pathOf(threadFile(name));
    return lstatSync(path, { throwIfNoEntry: false })?.isFile() === true ? readFileSync(path, "utf8") : "";
  };

  /** A space's members: at most `MEMBERS_MAX` bots, duplicates dropped, written as its file's one `members:` line over the version the page read. */
  const setMembers = (body: Record<string, unknown>): Done => {
    const thread = deps.threads.list().find((one) => one.conv === body.conv);
    if (thread === undefined) return { response: refused("conv is a thread of the list") };
    const named = body.members;
    if (!Array.isArray(named) || named.length > MEMBERS_MAX) return { response: refused(`members is a list of at most ${MEMBERS_MAX} bot names`), name: thread.name };
    const bad = named.find((member) => typeof member !== "string" || member === "butler" || readBot(personaDir, member) === undefined);
    if (bad !== undefined) return { response: refused(`members names ${JSON.stringify(bad)}, which is not a bot`), name: thread.name };
    const version = body.version;
    if (typeof version !== "string") return { response: refused("version is a string"), name: thread.name };
    const members = [...new Set(named.filter((member): member is string => typeof member === "string"))];
    return { response: answer(write(threadFile(thread.name), withMembers(spaceText(thread.name), members), version), 200), name: thread.name };
  };

  /**
   * A space's model (k-chatmodel-1): the model chip of a conversation writes its file's one `model:` line, a model
   * the registry knows or, for `null`, no line; the butler's turns in the space read it, a bot's turn does not.
   */
  const setModel = (body: Record<string, unknown>): Done => {
    const thread = deps.threads.list().find((one) => one.conv === body.conv);
    if (thread === undefined) return { response: refused("conv is a thread of the list") };
    const model = body.model;
    const ref = typeof model === "string" ? modelRef(model) : undefined;
    if (model !== null && (ref === undefined || !deps.known(ref))) {
      return { response: refused(`the model ${JSON.stringify(model)} is not in the model registry`), name: thread.name };
    }
    const version = body.version;
    if (typeof version !== "string") return { response: refused("version is a string"), name: thread.name };
    const line = ref === undefined ? undefined : `${ref.provider}/${ref.model}`;
    return { response: answer(write(threadFile(thread.name), withHeader(spaceText(thread.name), "model", line), version), 200), name: thread.name };
  };

  /**
   * The main session's model (k-chatmodel-1): every main conversation runs on the brain's one model, so the chip
   * makes the switch Telegram's `/model` makes; `pending` lands when the turn in flight ends.
   */
  const setMain = async (body: Record<string, unknown>): Promise<Done> => {
    const model = body.model;
    const ref = typeof model === "string" ? modelRef(model) : undefined;
    if (ref === undefined || !deps.models().some((one) => one.provider === ref.provider && one.model === ref.model)) {
      return { response: refused(`the model ${JSON.stringify(model)} is not in the model registry`) };
    }
    const result = await deps.switchController(ref.provider, ref.model);
    if (result === "unknown") return { response: refused(`the model ${JSON.stringify(model)} is not in the model registry`) };
    return { response: Response.json({ result }, { headers: NO_STORE }) };
  };

  /** Each write ends with one stage line: the op, the name once it passed its rule, the status; never a file's text. */
  const logged = (op: Op, done: Done): Response => {
    deps.onStage("bot_store", { op, ...(done.name === undefined ? {} : { name: done.name }), status: done.response.status });
    return done.response;
  };

  return {
    list,
    create: (body: Record<string, unknown>) => logged("create", create(body)),
    update: (name: string, body: Record<string, unknown>) => logged("update", update(name, body)),
    remove: (name: string, version: string | null) => logged("delete", remove(name, version)),
    members: (body: Record<string, unknown>) => logged("members", setMembers(body)),
    model: (body: Record<string, unknown>) => logged("model", setModel(body)),
    main: async (body: Record<string, unknown>) => logged("main", await setMain(body)),
    avatar: (name: string) => avatars.get(name),
    saveAvatar: async (name: string, request: Request) => logged("avatar_save", await avatars.save(name, request)),
    removeAvatar: (name: string) => logged("avatar_delete", avatars.remove(name)),
    /** A write route's request refused before its fields are read (a bad body or a bad path). */
    refused: (op: Op, message: string) => logged(op, { response: refused(message) }),
  };
}

/** A bot's avatar path (k-avatar-1). A bot name holds no `/`, so no bot's own path, `/api/bots/<name>`, matches. */
const AVATAR_PATH = /^\/api\/bots\/([^/]+)\/avatar$/;

/** One `/api/bots/<name>/avatar` request; the body is read by the store, which allows far more than `jsonBody`'s 16 KB. */
async function handleAvatarRequest(request: Request, encoded: string, door: BotsDoor): Promise<Response> {
  const { method } = request;
  if (method !== "GET" && method !== "PUT" && method !== "DELETE") return new Response("not found", { status: 404 });
  let name: string;
  try {
    name = decodeURIComponent(encoded);
  } catch {
    const message = "the bot name in the path is not URL-encoded";
    if (method === "GET") return new Response(message, { status: 400 });
    return door.refused(method === "PUT" ? "avatar_save" : "avatar_delete", message);
  }
  if (method === "GET") return door.avatar(name);
  return method === "PUT" ? door.saveAvatar(name, request) : door.removeAvatar(name);
}

/**
 * One `/api/bots...`, `/api/members`, `/api/space-model` or `/api/main-model` request, after the page's token and
 * origin checks, which `gateway.ts` makes as it does for `/api/conversations`: the routes of the door above, `404`
 * without a door.
 */
export async function handleBotsRequest(request: Request, url: URL, door: BotsDoor | undefined): Promise<Response> {
  if (door === undefined) return new Response("no bots door", { status: 404 });
  if (request.method === "GET" && url.pathname === "/api/bots") return Response.json(door.list(), { headers: NO_STORE });
  if (request.method === "POST" && url.pathname === "/api/bots") {
    const parsed = await jsonBody(request);
    return "refused" in parsed ? door.refused("create", parsed.refused) : door.create(parsed.body);
  }
  if (request.method === "PUT" && url.pathname === "/api/members") {
    const parsed = await jsonBody(request);
    return "refused" in parsed ? door.refused("members", parsed.refused) : door.members(parsed.body);
  }
  if (request.method === "PUT" && url.pathname === "/api/space-model") {
    const parsed = await jsonBody(request);
    return "refused" in parsed ? door.refused("model", parsed.refused) : door.model(parsed.body);
  }
  if (request.method === "PUT" && url.pathname === "/api/main-model") {
    const parsed = await jsonBody(request);
    return "refused" in parsed ? door.refused("main", parsed.refused) : door.main(parsed.body);
  }
  const encoded = AVATAR_PATH.exec(url.pathname)?.[1];
  if (encoded !== undefined) return handleAvatarRequest(request, encoded, door);
  const op = request.method === "PUT" ? "update" : request.method === "DELETE" ? "delete" : undefined;
  if (op === undefined || !url.pathname.startsWith("/api/bots/")) return new Response("not found", { status: 404 });
  let name: string;
  try {
    name = decodeURIComponent(url.pathname.slice("/api/bots/".length));
  } catch {
    return door.refused(op, "the bot name in the path is not URL-encoded");
  }
  if (op === "delete") return door.remove(name, url.searchParams.get("version"));
  const parsed = await jsonBody(request);
  return "refused" in parsed ? door.refused("update", parsed.refused) : door.update(name, parsed.body);
}
