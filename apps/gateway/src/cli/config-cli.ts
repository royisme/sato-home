// `homeagent config list|get|set|unset` (s-cli-1, docs/config-cli-design.md section 4): reads and writes
// `config.json` through `meta.ts` (groups, risk) and `saveConfig` (zod validates; a ZodError leaves
// the file unchanged). The file holds only the owner's overrides (s-cfgov-1), so `unset` drops one
// and the schema default applies again. A `security` field shows the old and new value and
// asks y/N before the write; `--yes` answers the question in advance. The env.json keys go to
// env-cli.ts (s-cli-2).
import { configMeta, type ConfigFieldMeta, type ConfigFieldPath } from "../config/meta";
import { firstIssuePath, type AppConfig } from "../config/schema";
import { loadConfig, saveConfig, unsetConfig } from "../config/store";
import { ZodError } from "zod";
import { envLines, getEnvKey, isEnvKey, setEnvKey, unsetEnvKey, type EnvIo } from "./env-cli";
import { groupLines, type ListField } from "./list-format";

type Env = Record<string, string | undefined>;

/** The injected terminal of the CLI; tests supply fakes, the real entry wraps stdout/stdin. */
export type CliIo = {
  out: (line: string) => void;
  err: (line: string) => void;
  /** The y/N question of a risky write; `false` means the caller must not write. */
  confirm: (question: string) => Promise<boolean>;
  /** Bold `config list` headers and dim env states; the entry sets it for a terminal without NO_COLOR. */
  color?: boolean;
};

/** The meta groups in their file order: general, voice, controller, task, roles. */
export const CONFIG_GROUPS: ConfigFieldMeta["group"][] = [...new Set(Object.values(configMeta).map((meta) => meta.group))];

const isPath = (path: string): path is ConfigFieldPath => path in configMeta;

const atPath = (value: unknown, dotted: string): unknown =>
  dotted.split(".").reduce<unknown>((node, key) => (node as Record<string, unknown> | undefined)?.[key], value);

/** The value at a meta path; an `x[].field` path maps over the array's items. */
export function fieldValue(config: AppConfig, path: ConfigFieldPath): unknown {
  const [parent, item] = path.split("[].");
  const base = atPath(config, parent!);
  return item === undefined ? base : Array.isArray(base) ? base.map((entry) => atPath(entry, item)) : undefined;
}

/** A `set` value: JSON when it parses (arrays, objects), else the raw string. */
export function parseValue(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/** A dotted path as the nested patch `saveConfig` merges into the persisted config. */
export function pathPatch(path: string, value: unknown): Record<string, unknown> {
  const segments = path.split(".");
  const patch: Record<string, unknown> = {};
  let node = patch;
  for (const segment of segments.slice(0, -1)) node = node[segment] = {} as Record<string, unknown>;
  node[segments[segments.length - 1]!] = value;
  return patch;
}

/** A plain object is a group of fields, never a leaf value. */
const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A leaf as `config list` shows it: a string bare, an empty string `""`, anything else as it reads. */
const showLeaf = (value: unknown): string => (typeof value === "string" ? (value === "" ? '""' : value) : String(value));

/** A leaf's value lines: one item per line for an array, `none` when it is empty. */
const leafValues = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.length === 0
      ? ["none"]
      : value.filter((item) => !isPlainObject(item)).map(showLeaf)
    : [showLeaf(value)];

/**
 * The fields one meta path adds to `config list` (k-cli-1): none for an object or an `x[].field` meta
 * path (the array's own path covers it), one line for a leaf, one line per item field for an array of
 * objects — `projects[0].id`, next to the path `config get` takes.
 */
function leafFields(config: AppConfig, path: ConfigFieldPath): ListField[] {
  if (path.includes("[]")) return [];
  const value = fieldValue(config, path);
  if (isPlainObject(value)) return [];
  if (!Array.isArray(value) || !value.some(isPlainObject)) return [{ path, values: leafValues(value) }];
  return value.flatMap((item, at) =>
    Object.entries(item as Record<string, unknown>).flatMap(([key, field]) =>
      isPlainObject(field) ? [] : [{ path: `${path}[${at}].${key}`, values: leafValues(field) }],
    ),
  );
}

/** Prints config.json and env.json fields for all groups or one named group. */
export function listConfig(group: string | undefined, io: CliIo, env: Env = process.env): number {
  if (group !== undefined && group !== "env" && !CONFIG_GROUPS.includes(group as ConfigFieldMeta["group"])) {
    io.err(`unknown group: ${group} (one of ${CONFIG_GROUPS.join(", ")})`);
    return 1;
  }
  const color = io.color === true;
  if (group !== "env") {
    const config = loadConfig(env).config;
    for (const header of CONFIG_GROUPS) {
      if (group !== undefined && group !== header) continue;
      const fields = (Object.entries(configMeta) as [ConfigFieldPath, ConfigFieldMeta][])
        .filter(([, meta]) => meta.group === header)
        .flatMap(([path]) => leafFields(config, path));
      for (const line of groupLines(header, fields, color)) io.out(line);
    }
    if (group !== undefined) return 0;
  }
  for (const line of envLines(env, color)) io.out(line);
  return 0;
}

/** Prints one config field as JSON or one env key's state. */
export function getConfig(path: string, io: CliIo, env: Env = process.env): number {
  if (isEnvKey(path)) return getEnvKey(path, io, env);
  if (!isPath(path)) {
    io.err(`unknown config path: ${path}`);
    return 1;
  }
  io.out(JSON.stringify(fieldValue(loadConfig(env).config, path)));
  return 0;
}

/** Sets a config.json field or delegates an env.json key to `setEnvKey`. */
export async function setConfig(
  path: string,
  raw: string | undefined,
  options: { yes?: boolean; stdin?: boolean },
  io: EnvIo,
  env: Env = process.env,
): Promise<number> {
  if (isEnvKey(path)) return setEnvKey(path, { value: raw, yes: options.yes, stdin: options.stdin }, io, env);
  if (raw === undefined) {
    io.err(`error: missing value for ${path}`);
    return 1;
  }
  if (!isPath(path)) {
    io.err(`unknown config path: ${path}`);
    return 1;
  }
  if (path.includes("[]")) {
    io.err(`array items are not settable one by one; set ${path.split("[].")[0]} to a JSON array`);
    return 1;
  }
  const meta = configMeta[path];
  const value = parseValue(raw);
  if (meta.risk !== "normal" && !options.yes) {
    io.out(`${path}: ${JSON.stringify(fieldValue(loadConfig(env).config, path))} -> ${JSON.stringify(value)}`);
    if (!(await io.confirm(`${meta.risk} risk — set ${path}?`))) {
      io.out("not changed");
      return 0;
    }
  }
  try {
    saveConfig(pathPatch(path, value), env);
  } catch (error) {
    // A ZodError comes from the merge parse inside saveConfig, before any write.
    io.err(error instanceof ZodError ? `invalid value for ${path}: ${firstIssuePath(error)}` : String(error));
    return 1;
  }
  io.out(`set ${path}`);
  return 0;
}

/** Removes a config.json override or delegates an env.json key to `unsetEnvKey`. */
export async function unsetConfigKey(
  path: string,
  options: { yes?: boolean },
  io: CliIo,
  env: Env = process.env,
): Promise<number> {
  if (isEnvKey(path)) return unsetEnvKey(path, options, io, env);
  if (!isPath(path)) {
    io.err(`unknown config path: ${path}`);
    return 1;
  }
  if (path.includes("[]")) {
    io.err("array items are not unsettable one by one; set the whole array to a JSON array");
    return 1;
  }
  unsetConfig(path, env);
  io.out(`unset ${path}`);
  return 0;
}

/**
 * `config hardstop [--deny] <pattern>` (s-sbx-5, docs/auto-approval-design.md section D): one
 * standing Bash rule the owner adds after reading a verdict. `ask` is the default, because the
 * ordinary correction is "show me this next time"; `--deny` refuses it outright. The regex is
 * compiled before the write, so a broken pattern never reaches a task.
 */
export function hardstopConfig(
  pattern: string,
  options: { deny?: boolean },
  io: CliIo,
  env: Env = process.env,
): number {
  if (pattern.trim() === "") {
    io.err("error: missing pattern for config hardstop");
    return 1;
  }
  try {
    new RegExp(pattern);
  } catch (error) {
    io.err(`invalid pattern: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  const decision = options.deny ? "deny" : "ask";
  const current = loadConfig(env).config.executor.hardStops;
  if (current.some((entry) => entry.pattern === pattern && entry.decision === decision)) {
    io.out(`hard stop already set: ${decision} ${pattern}`);
    return 0;
  }
  saveConfig({ executor: { hardStops: [...current, { pattern, decision }] } }, env);
  io.out(`hard stop added: ${decision} ${pattern}`);
  return 0;
}

/**
 * `config domains <domain>` (s-sbx-5): a standing network allowlist entry for every sandboxed
 * task. The owner's own choice; a loosening command, so it is never something a task or the
 * reviewer can run.
 */
export function domainsConfig(domain: string, io: CliIo, env: Env = process.env): number {
  if (domain === "" || /\s/.test(domain) || domain.includes("://")) {
    io.err(`error: invalid host[:port]: ${domain}`);
    return 1;
  }
  const current = loadConfig(env).config.executor.allowedDomains;
  if (current.includes(domain)) {
    io.out(`domain already allowed: ${domain}`);
    return 0;
  }
  saveConfig({ executor: { allowedDomains: [...current, domain] } }, env);
  io.out(`domain allowed: ${domain}`);
  return 0;
}
