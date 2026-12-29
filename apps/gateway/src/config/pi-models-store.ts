// The one writer of pi's `~/.pi/agent/models.json` (k-provstore-1, `docs/arch/providers.md` "One writer"): it reads
// the providers as views that hold no key and no header value, and adds, changes and removes a block, or sets its key,
// under the rules of a key: the version of the file the caller read, the key follows its address (and pi's own login
// of a custom block's name is cleared before it moves or goes), a provider built into pi keeps pi's address, a block
// and a model a setting uses stay, and a key is plain text. Every write keeps the previous bytes as a backup, renames
// a temporary file over the file and writes one `provider_store` stage line. Every write runs in the store's one
// lane, so the gateway builds one store (`wiring/tasks.ts`) for every writer of the gateway. A write by the agent
// never waits in that lane: while another write runs or waits it answers `busy` at once and changes nothing, because
// rule 2 bounds the turn by pi's logout (`docs/arch/kernel-line.md`; k-provtools-1 revision 2).
//
// Callers: the page's provider routes (`channels/page/providers.ts`, built in `wiring/tasks.ts` and passed on by
// `wiring/channels.ts`) and the owner's `homeagent provider` commands (`cli/provider-cli.ts`). A test passes a
// temporary file path, a temporary backups directory, its own config, skip reasons, stage sink and a fake `pi auth
// logout` runner. The skip reasons come in as a function (`agent/pi-providers.ts`; `config/` imports no feature
// directory, M1). A key read here goes only into the file or, through `forProbe`, into one probe's header: never a
// view, a refusal or a stage line, and the writer never reads pi's `auth.json`.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type { Provider } from "@earendil-works/pi-ai/models";
import { builtinProviders, getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";
import type { Stage } from "../ops/log";
import { piModelsProblem } from "./pi-models-schema";
import { isGatewayApi, isPiAddress, PI_GATEWAY_APIS } from "./provider-models";
import { ROLE_NAMES, type AppConfig } from "./schema";
import { homeDir, writeAtomic } from "./store";

/**
 * A block name a writer accepts: 1 to 40 of a-z, 0-9, `.`, `_`, `-`, starting with a letter or a digit. It must not
 * match an upper-case letter, a space, a slash or a name longer than 40, so a name is safe in a path, a URL and a log.
 */
export const NAME_RULE = /^[a-z0-9][a-z0-9._-]{0,39}$/;

/** The longest key a writer accepts. */
const KEY_MAX = 512;

/** The backups kept of pi's file, as `config/store.ts` keeps the config's. */
const BACKUPS_KEPT = 5;

/** The version of a file that does not exist. */
export const ABSENT_VERSION = "absent";

/** Model fields a view shows: pi's model fields (`docs/models-configuration.md`, "Models") except `headers`, whose values can hold a key. */
const MODEL_VIEW_FIELDS = [
  "name", "api", "baseUrl", "reasoning", "thinkingLevelMap", "input", "inputLimits", "cost", "promptCache",
  "contextWindow", "maxTokens", "samplingParams", "samplingParamsByThinkingLevel", "compat",
] as const;

const NAME_REFUSAL = "a provider name is 1 to 40 of a-z, 0-9, '.', '_', '-', starting with a letter or a digit";
const GOOGLE_REFUSAL = "google is not written here: its key is GEMINI_API_KEY in env.json";
const BUILTIN_REFUSAL = "built into pi: its address is pi's; another address needs another name";
const MODEL_REFUSAL = "a model carries no baseUrl, api or headers: the address is the block's";
const KEY_REFUSAL = `a key is 1 to ${KEY_MAX} characters with no space or line break, and does not start with !`;
/** pi reads `$NAME` and `${NAME}` anywhere in a value (`resolve-config-value.js`), and k-provall-1 skips such a block. */
const DOLLAR_REFUSAL = "a key may not hold $";
const LOGIN_REFUSAL = "pi login not cleared";
const AMBIGUOUS_REFUSAL = "ambiguous pi login";
/** The answer of an agent write while another write of the file runs or waits (rule 2, k-provtools-1). */
const BUSY_REASON = "another write of models.json is running; nothing was written";

/** How long `pi auth logout` may run. */
const LOGOUT_TIMEOUT_MS = 10_000;
/** pi's line when it knows neither a provider nor a stored login of the name (`dist/cli/auth-logout.js`). */
const UNKNOWN_PROVIDER = /Unknown provider/;
const INVALID_REFUSAL = "models.json does not read as a JSON object with providers; fix it by hand";

export type KeyState = "none" | "set" | "variable" | "command";
export type ModelView = { id: string; headers?: true } & Record<string, unknown>;
/** One block as a reader sees it: its address as pi uses it (the block's own, else the built-in provider's), never a key. */
export type ProviderView = {
  name: string;
  api?: string;
  baseUrl?: string;
  models: ModelView[];
  key: KeyState;
  headers: boolean;
  oauth: boolean;
  /** Whether a model entry or a `modelOverrides` entry has its own `baseUrl`, which pi calls instead of the block's. */
  modelAddress: boolean;
  /** Why the gateway does not call this block (k-provall-1), when it does not. */
  skip?: string;
};
/** One run of `pi auth logout <name>`: its exit code (null when it did not exit) and its output. */
export type LogoutRun = { code: number | null; output: string };
export type ProvidersReading = { version: string; blocks: ProviderView[]; error?: string };

/** A model the writer is asked to keep in a block: its id and the fields to set on it. */
export type ModelInput = { id: string } & Record<string, unknown>;
export type SaveInput = { name: string; api?: string; baseUrl?: string; models: readonly ModelInput[]; key?: string };
export type By = "owner" | "agent";
/** A write's answer: `stale` carries the version now; `refused`, `in use`, `failed` and `busy` a short reason. */
export type WriteResult =
  | { ok: true; version: string; keyDropped: boolean }
  | { ok: false; kind: "stale"; version: string; reason: string }
  | { ok: false; kind: "refused" | "in use" | "failed" | "busy"; reason: string };

export type PiModelsStoreDeps = {
  /** pi's `models.json` (`piModelsPath()` of `agent/pi-providers.ts`). */
  path: string;
  /** Where the copies of the previous bytes go; `~/.homeagent/backups` by default. */
  backupsDir?: string;
  /** The effective config now, for the settings that use a block. */
  config(): AppConfig;
  /** k-provall-1's skip reason per block name, for the file's text. */
  skips(text: string): ReadonlyMap<string, string>;
  /**
   * `pi auth logout <name>` through the pi that tasks run (`piAuthLogout`), on the pi agent directory `agentDir` (the
   * one that holds `path`); a test passes a fake.
   */
  logout(name: string, agentDir: string): Promise<LogoutRun>;
  onStage: Stage;
};

const execute = promisify(execFile);

/** The slice of `execFile` the logout uses; a test passes a fake that records its environment and runs nothing. */
export type LogoutExec = (file: string, args: string[], options: { timeout: number; env: Record<string, string | undefined> }) =>
  Promise<{ stdout: string; stderr: string }>;

/**
 * `pi auth logout <name>`, the `pi` on PATH as tasks run it, within `LOGOUT_TIMEOUT_MS`; a failure to run is
 * `code: null`. pi keeps its logins in the agent directory `PI_CODING_AGENT_DIR` names, so it is set to `agentDir`,
 * the directory of the models.json being changed, never one the shell happens to hold.
 */
export async function piAuthLogout(name: string, agentDir: string, run: LogoutExec = execute): Promise<LogoutRun> {
  try {
    const env = { ...process.env, NO_COLOR: "1", PI_CODING_AGENT_DIR: agentDir };
    const result = await run("pi", ["auth", "logout", name], { timeout: LOGOUT_TIMEOUT_MS, env });
    return { code: 0, output: `${result.stdout}${result.stderr}` };
  } catch (error) {
    // execFile's error carries the exit code as a number, or a system code such as ENOENT as a string.
    const fields = typeof error === "object" && error !== null ? error : {};
    const code = "code" in fields && typeof fields.code === "number" ? fields.code : null;
    const output = ["stdout", "stderr"].map((stream) => {
      const value: unknown = Reflect.get(fields, stream);
      return typeof value === "string" ? value : "";
    }).join("");
    return { code, output };
  }
}

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

/** A model or a `modelOverrides` entry without its own address and headers. */
const withoutAddress = (entry: Json): Json => {
  const { baseUrl: _url, headers: _headers, ...kept } = entry;
  return kept;
};
const overridesOf = (block: Json): Json[] => (isRecord(block.modelOverrides) ? Object.values(block.modelOverrides).filter(isRecord) : []);

/** The file now: its version, its bytes and, when it parses, its JSON and providers. */
type Raw = { version: string; bytes?: Buffer; file?: { json: Json; providers: Json; text: string } };

let builtinsMemo: ReadonlyMap<string, Provider> | undefined;
/** pi's built-in providers by id, built once (`builtinProviders()` constructs each one). */
const builtins = (): ReadonlyMap<string, Provider> => {
  builtinsMemo ??= new Map(builtinProviders().map((provider) => [provider.id, provider]));
  return builtinsMemo;
};
const isBuiltin = (name: string): boolean => getBuiltinProviders().some((id) => id === name);

/**
 * Whether a custom block's name equals, ignoring case, the id or display name of another provider pi knows: a built-in
 * (id or display name, such as `Z.AI`) or another block of the file (its id or its `name` field). `pi auth logout`
 * clears the first provider that matches, built-ins first (`provider-matching.js`), not this block's.
 */
const ambiguous = (name: string, providers: Json): boolean => {
  const own = name.toLowerCase();
  const builtinNames = [...builtins().values()].flatMap((provider) => [provider.id, provider.name]);
  const blockNames = Object.entries(providers).flatMap(([id, block]) =>
    (id === name ? [] : [id, ...(isRecord(block) && typeof block.name === "string" ? [block.name] : [])]));
  return [...builtinNames, ...blockNames].some((other) => other.toLowerCase() === own);
};

const keyState = (key: unknown): KeyState => {
  if (typeof key !== "string" || key === "") return "none";
  if (key.startsWith("!")) return "command";
  // pi reads `$NAME` and `${NAME}` anywhere in a value, as k-provall-1's skip does.
  return key.includes("$") ? "variable" : "set";
};

/** A block's address as pi uses it: its own `api` and `baseUrl`, else the built-in provider's. */
const addressOf = (name: string, block: Json): { api?: string; baseUrl?: string } => {
  const builtin = builtins().get(name);
  const api = text(block.api) ?? builtin?.getModels()[0]?.api;
  const baseUrl = text(block.baseUrl) ?? builtin?.baseUrl;
  return { ...(api === undefined ? {} : { api }), ...(baseUrl === undefined ? {} : { baseUrl }) };
};

const modelsOf = (block: Json): Json[] =>
  (Array.isArray(block.models) ? block.models : []).filter((model): model is Json => isRecord(model) && typeof model.id === "string");

function viewOf(name: string, block: Json, skip: string | undefined): ProviderView {
  const models = modelsOf(block).map((model): ModelView => ({
    id: String(model.id),
    ...Object.fromEntries(MODEL_VIEW_FIELDS.flatMap((field) => (model[field] === undefined ? [] : [[field, model[field]]]))),
    ...(model.headers === undefined ? {} : { headers: true as const }),
  }));
  return {
    name, ...addressOf(name, block), models, key: keyState(block.apiKey),
    headers: block.headers !== undefined, oauth: block.oauth !== undefined,
    modelAddress: [...modelsOf(block), ...overridesOf(block)].some((entry) => entry.baseUrl !== undefined),
    ...(skip === undefined ? {} : { skip }),
  };
}

/** A key's own problem, or undefined when it is plain text pi sends as it is. */
const keyProblem = (key: string): string | undefined =>
  key.includes("$") ? DOLLAR_REFUSAL : key.length < 1 || key.length > KEY_MAX || /\s/.test(key) || key.startsWith("!") ? KEY_REFUSAL : undefined;

/** An address a block may hold: `http:` or `https:` with no user name or password in it. */
const addressProblem = (baseUrl: string | undefined): string | undefined => {
  if (!isPiAddress(baseUrl)) return "baseUrl is an http: or https: URL";
  const url = new URL(baseUrl);
  return url.username !== "" || url.password !== "" ? "baseUrl holds no user name or password" : undefined;
};

export type PiModelsStore = ReturnType<typeof createPiModelsStore>;

export function createPiModelsStore(deps: PiModelsStoreDeps) {
  const backupsDir = deps.backupsDir ?? join(homeDir(), "backups");

  /**
   * The one lane of this store (rule 1f): one write at a time, from its read and version check through `pi auth logout`
   * to the rename, so no other write of this process commits while a write waits on pi. A write that waits reads the
   * file when its turn comes; one that fails or throws frees the lane. `waiting` counts the writes that run or wait,
   * so an agent write sees a busy lane at once (rule 2, k-provtools-1 revision 2).
   */
  let lane: Promise<unknown> = Promise.resolve(), waiting = 0;
  const inLane = <T>(work: () => Promise<T>): Promise<T> => {
    waiting += 1;
    // Counted off inside the lane itself, so the count is right again when the awaiting caller resumes.
    const next = lane.then(() => work().finally(() => { waiting -= 1; }));
    lane = next.catch(() => undefined);
    return next;
  };

  const readRaw = (): Raw => {
    let bytes: Buffer;
    try {
      bytes = readFileSync(deps.path);
    } catch {
      return { version: ABSENT_VERSION };
    }
    const version = createHash("sha256").update(bytes).digest("hex");
    const source = bytes.toString("utf8");
    const body = source.startsWith("\uFEFF") ? source.slice(1) : source;
    try {
      const json: unknown = JSON.parse(body);
      if (!isRecord(json) || !isRecord(json.providers)) return { version, bytes };
      return { version, bytes, file: { json, providers: json.providers, text: source } };
    } catch {
      return { version, bytes };
    }
  };

  const read = (): ProvidersReading => {
    const raw = readRaw();
    if (raw.bytes === undefined) return { version: raw.version, blocks: [] };
    if (raw.file === undefined) return { version: raw.version, blocks: [], error: INVALID_REFUSAL };
    const skips = deps.skips(raw.file.text);
    const blocks = Object.entries(raw.file.providers)
      .map(([name, block]) => viewOf(name, isRecord(block) ? block : {}, skips.get(name)));
    return { version: raw.version, blocks };
  };

  /**
   * The settings of the effective config that name a model of the block (a mind's provider, the first segment of a
   * model path), or, given `id`, that name that model (a mind's model, the rest of the path).
   */
  const users = (name: string, id?: string): string[] => {
    const config = deps.config();
    const path = (setting: string, value: string): [string, string, string] => {
      const at = value.indexOf("/");
      return at < 0 ? [setting, value, ""] : [setting, value.slice(0, at), value.slice(at + 1)];
    };
    const strong = config.controller.strong;
    const named: [string, string, string][] = [
      ["controller.llm", config.controller.llm.provider, config.controller.llm.model],
      ...(strong === undefined ? [] : [["controller.strong", strong.provider, strong.model] as [string, string, string]]),
      ["controller.mouth", config.controller.mouth.provider, config.controller.mouth.model],
      path("task.defaultModel", config.task.defaultModel),
      ...(config.task.canaryModel === undefined ? [] : [path("task.canaryModel", config.task.canaryModel)]),
      ...ROLE_NAMES.map((role) => path(`roles.${role}.model`, config.roles[role].model)),
    ];
    return named.flatMap(([setting, provider, model]) => (provider === name && (id === undefined || model === id) ? [setting] : []));
  };

  /** pi's own login of the name is gone: exit 0 (cleared, or none), or exit 1 with pi's `Unknown provider` line. */
  const loggedOut = async (name: string): Promise<boolean> => {
    try {
      const run = await deps.logout(name, dirname(deps.path));
      return run.code === 0 || (run.code === 1 && UNKNOWN_PROVIDER.test(run.output));
    } catch {
      return false;
    }
  };

  /**
   * A write that may need pi's login of the name cleared first: `plan(false)` checks and writes, or answers
   * `"logout"` before it writes anything; after the logout `plan(true)` reads, checks, backs up and renames again with
   * synchronous calls only, so no other write of this process runs between its read and its rename (rule 1f).
   */
  const afterLogout = async (name: string, plan: (cleared: boolean) => WriteResult | "logout"): Promise<WriteResult> => {
    const first = plan(false);
    if (first !== "logout") return first;
    if (!(await loggedOut(name))) return refuse(LOGIN_REFUSAL);
    const second = plan(true);
    return second === "logout" ? refuse(LOGIN_REFUSAL) : second;
  };

  /** Each write ends with one stage line: the name only once it passed its rule, never a key, a version or a file's text. */
  // A name that passes the rule can still be a pasted key (32 hex digits fit it), so the line names only a block that
  // was in the file before or after the write.
  const logged = (op: "save" | "remove" | "key", name: string, by: By, result: WriteResult, named: boolean): WriteResult => {
    const reason = result.ok ? (result.keyDropped ? "key dropped" : undefined) : result.reason;
    deps.onStage("provider_store", {
      op, ...(named && NAME_RULE.test(name) ? { name } : {}), by, ok: result.ok, ...(reason === undefined ? {} : { reason }),
    });
    return result;
  };
  const inFile = (name: string): boolean => {
    const raw = readRaw();
    return raw.file !== undefined && Object.hasOwn(raw.file.providers, name);
  };
  /** One write in the lane, with its stage line; an agent write is answered busy instead of waiting (rule 2). */
  const write = (op: "save" | "remove" | "key", name: string, by: By, work: () => Promise<WriteResult>): Promise<WriteResult> =>
    by === "agent" && waiting > 0
      ? Promise.resolve(logged(op, name, by, { ok: false, kind: "busy", reason: BUSY_REASON }, inFile(name)))
      : inLane(async () => {
          const before = inFile(name);
          const result = await work();
          return logged(op, name, by, result, before || inFile(name));
        });
  const refuse = (reason: string): WriteResult => ({ ok: false, kind: "refused", reason });

  /** The previous bytes as the next backup (mode 600, the newest five kept), then the new text renamed over the file. */
  const commit = (raw: Raw, json: Json, keyDropped: boolean): WriteResult => {
    // pi drops every provider of a file it refuses, so no write leaves one (save and remove check before a logout too).
    const invalid = piModelsProblem(json);
    if (invalid !== undefined) return refuse(invalid);
    try {
      if (raw.bytes !== undefined) {
        if (!existsSync(backupsDir)) mkdirSync(backupsDir, { recursive: true, mode: 0o700 });
        const numbers = readdirSync(backupsDir)
          .flatMap((file) => /^pi-models-(\d+)\.json$/.exec(file)?.[1] ?? [])
          .map(Number)
          .sort((a, b) => b - a);
        const backup = join(backupsDir, `pi-models-${(numbers[0] ?? 0) + 1}.json`);
        writeFileSync(backup, raw.bytes, { mode: 0o600, flag: "wx" });
        chmodSync(backup, 0o600);
        for (const old of numbers.slice(BACKUPS_KEPT - 1)) unlinkSync(join(backupsDir, `pi-models-${old}.json`));
      }
      const next = `${JSON.stringify(json, null, 2)}\n`;
      writeAtomic(deps.path, next);
      return { ok: true, version: createHash("sha256").update(next).digest("hex"), keyDropped };
    } catch {
      // The file system's message names paths, never a key; the fixed reason keeps it out of the page all the same.
      return { ok: false, kind: "failed", reason: "models.json could not be written" };
    }
  };

  /** The file's JSON with one block set (in its place, or last when new) or removed. */
  const withBlock = (file: NonNullable<Raw["file"]>, name: string, block: Json | undefined): Json => {
    const providers = Object.fromEntries(Object.entries(file.providers).filter(([one]) => one !== name || block !== undefined)
      .map(([one, value]) => [one, one === name ? block : value]));
    if (block !== undefined && !Object.hasOwn(providers, name)) providers[name] = block;
    return { ...file.json, providers };
  };

  const nameProblem = (name: string): string | undefined =>
    !NAME_RULE.test(name) ? NAME_REFUSAL : name === "google" ? GOOGLE_REFUSAL : undefined;

  const save = (input: SaveInput, version: string, by: By, cleared: boolean): WriteResult | "logout" => {
    const problem = nameProblem(input.name)
      ?? (input.key === undefined ? undefined : keyProblem(input.key))
      ?? (input.models.some((model) => model.baseUrl !== undefined || model.api !== undefined || model.headers !== undefined) ? MODEL_REFUSAL : undefined);
    if (problem !== undefined) return refuse(problem);
    const raw = readRaw();
    const file = raw.bytes === undefined ? { json: {}, providers: {}, text: "" } : raw.file;
    if (file === undefined) return refuse(INVALID_REFUSAL);
    if (version !== raw.version) return { ok: false, kind: "stale", version: raw.version, reason: "models.json changed since it was read" };
    const stored = file.providers[input.name];
    const old: Json = isRecord(stored) ? stored : {};
    const builtin = isBuiltin(input.name);
    if (builtin) {
      // pi's own login for this provider follows the block's address, so no writer moves it (`docs/arch/providers.md`).
      const now = addressOf(input.name, old);
      if ((input.api !== undefined && input.api !== now.api) || (input.baseUrl !== undefined && input.baseUrl !== now.baseUrl)) {
        return refuse(BUILTIN_REFUSAL);
      }
    } else {
      if (!isGatewayApi(input.api)) return refuse(`api is one of ${PI_GATEWAY_APIS.join(", ")}`);
      const bad = addressProblem(input.baseUrl);
      if (bad !== undefined) return refuse(bad);
    }
    const moved = !builtin && stored !== undefined && (input.api !== old.api || input.baseUrl !== old.baseUrl);
    if (moved && by === "agent") {
      const using = users(input.name);
      if (using.length > 0) return { ok: false, kind: "in use", reason: `in use by ${using.join(", ")}` };
    }
    const oldModels = modelsOf(old);
    // A model a setting names stays, for every `by`: pi's tasks would lose it (rule 1d).
    const dropped = oldModels.filter((model) => !input.models.some((one) => one.id === model.id))
      .flatMap((model) => users(input.name, String(model.id)));
    if (dropped.length > 0) return { ok: false, kind: "in use", reason: `in use by ${[...new Set(dropped)].join(", ")}` };
    // pi's logout of this name would clear another provider's login; a block added under it could not be moved later.
    if (!builtin && (stored === undefined || moved) && ambiguous(input.name, file.providers)) return refuse(AMBIGUOUS_REFUSAL);
    // The key follows its address: every header value and every model address below the block go with it (rule 1c).
    const models = input.models.map((model) => {
      const merged: Json = { ...oldModels.find((one) => one.id === model.id), ...model };
      return moved ? withoutAddress(merged) : merged;
    });
    const { apiKey: _key, headers: _headers, ...rest } = old;
    const overrides = old.modelOverrides;
    const base: Json = !moved ? { ...old } : {
      ...rest,
      ...(isRecord(overrides)
        ? { modelOverrides: Object.fromEntries(Object.entries(overrides).map(([id, entry]) => [id, isRecord(entry) ? withoutAddress(entry) : entry])) }
        : {}),
    };
    const block: Json = {
      ...base,
      ...(builtin ? {} : { api: input.api, baseUrl: input.baseUrl }),
      ...(input.key === undefined ? {} : { apiKey: input.key }),
      models,
    };
    const keyDropped = moved && input.key === undefined && old.apiKey !== undefined;
    const next = withBlock(file, input.name, block);
    const invalid = piModelsProblem(next);
    if (invalid !== undefined) return refuse(invalid);
    // pi uses its own login of the name before the block's key, so it goes before the address moves (rule 1c).
    if (moved && !cleared) return "logout";
    return commit(raw, next, keyDropped);
  };

  const remove = (name: string, version: string, cleared: boolean): WriteResult | "logout" => {
    const problem = nameProblem(name);
    if (problem !== undefined) return refuse(problem);
    const raw = readRaw();
    if (raw.bytes !== undefined && raw.file === undefined) return refuse(INVALID_REFUSAL);
    if (version !== raw.version) return { ok: false, kind: "stale", version: raw.version, reason: "models.json changed since it was read" };
    if (raw.file === undefined || !Object.hasOwn(raw.file.providers, name)) return refuse("no such provider");
    const using = users(name);
    if (using.length > 0) return { ok: false, kind: "in use", reason: `in use by ${using.join(", ")}` };
    // A name built into pi keeps its login: that is the owner's own account (rule 1c).
    if (!isBuiltin(name) && ambiguous(name, raw.file.providers)) return refuse(AMBIGUOUS_REFUSAL);
    const next = withBlock(raw.file, name, undefined);
    const invalid = piModelsProblem(next);
    if (invalid !== undefined) return refuse(invalid);
    if (!isBuiltin(name) && !cleared) return "logout";
    return commit(raw, next, false);
  };

  /** The key alone, only while the block's address is still the one the owner saw (`expect`). */
  const setKey = (name: string, key: string, expect: { api?: string; baseUrl?: string }): WriteResult => {
    const problem = nameProblem(name) ?? keyProblem(key);
    if (problem !== undefined) return refuse(problem);
    const raw = readRaw();
    if (raw.bytes !== undefined && raw.file === undefined) return refuse(INVALID_REFUSAL);
    const stored = raw.file?.providers[name];
    if (raw.file === undefined || !isRecord(stored)) return refuse("no such provider");
    const now = addressOf(name, stored);
    if (now.api !== expect.api || now.baseUrl !== expect.baseUrl) return refuse("address changed");
    return commit(raw, withBlock(raw.file, name, { ...stored, apiKey: key }), false);
  };

  return {
    read,
    users,
    save: (input: SaveInput, version: string, by: By): Promise<WriteResult> =>
      write("save", input.name, by, () => afterLogout(input.name, (cleared) => save(input, version, by, cleared))),
    remove: (name: string, version: string, by: By): Promise<WriteResult> =>
      write("remove", name, by, () => afterLogout(name, (cleared) => remove(name, version, cleared))),
    setKey: (name: string, key: string, expect: { api?: string; baseUrl?: string }): Promise<WriteResult> =>
      write("key", name, "owner", async () => setKey(name, key, expect)),
    /**
     * One block's view and its literal key from one reading, for one probe's header only; the key is undefined unless
     * it is plain text, and the whole answer undefined when the block is not in the file.
     */
    forProbe: (name: string): { view: ProviderView; key?: string } | undefined => {
      const raw = readRaw();
      const block = raw.file?.providers[name];
      if (raw.file === undefined || !isRecord(block)) return undefined;
      const key = block.apiKey;
      return { view: viewOf(name, block, deps.skips(raw.file.text).get(name)), ...(typeof key === "string" && keyState(key) === "set" ? { key } : {}) };
    },
  };
}
