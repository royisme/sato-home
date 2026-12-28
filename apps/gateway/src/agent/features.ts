// The agent's own abilities (s-feat-1, docs/feature-design-2026-11-08.md): a feature is a directory
// `<workspace>/features/<name>/` holding an executable `run`. The agent writes it through an executor
// task (the task scope covers the directory, like the skill library). Each feature is one deferred
// tool `feature_<name>` in the tool catalog (k-chan-1), found through `tool_search`; its description
// is read from the feature itself. The kernel prescribes nothing else: no manifest, no history, no
// list file.
//
// Callers: `agent/tool-catalog.ts` (the catalog), `run.ts` (the root and `runFeature`),
// `agent/task-round.ts` (indirectly through `host.runFeature`), `executor/brief.ts` (`FEATURES_NOTE`),
// `wiring/controller.ts` (`featureIndex` for a brain turn, evo-a3).

import { spawn } from "node:child_process";
import { accessSync, chmodSync, closeSync, constants, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";
import { defineExtension, defineTool, type Extension, type ToolRegistration } from "@earendil-works/pi-durable";
import { arr, obj, opt, str } from "@earendil-works/pi-schema";
import { withLocalBin } from "../executor/local-bin";
import { KEPT_ENV } from "../executor/pi";
import { buildSandboxSettings, SRT_BIN, writeSettingsFile } from "../executor/sandbox";
import { envSecretValues, REDACTED, scanSecrets } from "./memory";

export const featuresRoot = (workspaceRoot: string) => join(workspaceRoot, "features");

/** Creates the directory and returns its real path: the one anchor every later check compares with. */
export const ensureFeaturesRoot = (root: string): string => {
  mkdirSync(root, { recursive: true });
  return realpathSync(root);
};

/** The longest feature name that fits a deferred tool name (r-brief-1). */
const FEATURE_NAME_CAP = 56;

/** r-brief-1 / k-secret-2: facts the feature runner enforces for every pi task. */
export const FEATURES_NOTE = (root: string, keyNames: string[] = []): string => {
  const keys =
    keyNames.length > 0
      ? `Keys the owner shared, each under its own name in a feature's environment: ${keyNames.join(", ")}.`
      : "Keys the owner shared: none.";
  return [
    `Features: a file \`${root}/<name>/run\` (a program with a shebang line; <name> is 1 to 64 letters, digits, \`.\`, \`_\` or \`-\`, starting with a letter or digit) is a feature, and the tool run_feature runs it on the host. The host makes \`run\` executable and runs it with no shell, in its own directory, with the tool's args as argv and only PATH, HOME, TMPDIR, LANG and the keys the owner shared in its environment; the tool returns what it printed to stdout (cut at ${OUTPUT_CAP} characters) and a non-zero exit code, and the program is stopped after ${TIMEOUT_MS / 60_000} minutes. A \`run\` or a directory that is a link is never run.`,
    keys,
    "The owner shares a key with `scripts/homeagent key set <NAME>`. A shared key's value is replaced with [secret] in what run_feature returns, and it is never in your own environment. Never put a secret, token or key in a feature's files.",
  ].join(" ");
};

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const TIMEOUT_MS = 120_000;
const OUTPUT_CAP = 16_000;

/** The features that have a `run`, by name. */
export function listFeatures(root: string): string[] {
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && NAME.test(entry.name))
      .filter((entry) => {
        try {
          // lstat, as runFeature checks it: a `run` that is a link is not listed, because it never runs.
          return lstatSync(join(root, entry.name, "run")).isFile();
        } catch {
          return false;
        }
      })
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

export type FeatureResult = { ok: true; code: number | null; stdout: string; truncated: boolean } | { ok: false; reason: string };

/** Set when `executor.sandbox` is "srt": the feature then runs under the same srt profile as a task, or not at all. */
export type FeatureSandbox = { allowedDomains: string[]; srtCommand?: string; settingsDir?: string };

export type RunOptions = {
  timeoutMs?: number;
  outputCap?: number;
  env?: Record<string, string | undefined>;
  sandbox?: FeatureSandbox;
  /** Owner-shared keys (k-secret-2), injected into this child's env and redacted from stdout. */
  keys?: Record<string, string>;
};

/** Exact-string replacement of shared values, longest first so a prefix never hides a longer key. */
function redactSharedKeys(stdout: string, keys: Record<string, string> | undefined): string {
  if (keys === undefined) return stdout;
  const values = Object.values(keys).filter((value) => value.length > 0).sort((a, b) => b.length - a.length);
  let out = stdout;
  for (const value of values) out = out.split(value).join(REDACTED);
  return out;
}

/**
 * Run `features/<name>/run` with `args` as argv. The name comes from the model, so it is one path
 * component and the real path of `run` must stay inside the root. No shell, a new process group
 * that dies whole on a timeout or on too much output, and only `KEPT_ENV` in the environment.
 */
export function runFeature(root: string, name: string, args: string[], options: RunOptions = {}): Promise<FeatureResult> {
  if (!NAME.test(name)) return Promise.resolve({ ok: false, reason: `"${name}" is not a feature name.` });
  let program: string;
  let directory: string;
  try {
    // `root` is the real path the gateway resolved at start; a root swapped for a link no longer is.
    if (realpathSync(root) !== root) return Promise.resolve({ ok: false, reason: "The features directory was replaced; nothing was run." });
    directory = join(root, name);
    program = join(directory, "run");
    // No link at either level (the same rule as the file tools' grant, claude/scope.ts), so the
    // program and its directory are these real paths and chmod below touches nothing outside.
    const [dir, run] = [lstatSync(directory), lstatSync(program)];
    if (dir.isSymbolicLink() || run.isSymbolicLink()) return Promise.resolve({ ok: false, reason: `Feature "${name}" is a link; nothing was run.` });
    // The agent writes the file with its file tools, which cannot set the executable bit.
    if (!dir.isDirectory() || !run.isFile()) throw new Error("not a feature");
    chmodSync(program, 0o755);
    accessSync(program, constants.X_OK);
  } catch {
    return Promise.resolve({ ok: false, reason: `No runnable feature "${name}".` });
  }
  const cap = options.outputCap ?? OUTPUT_CAP;
  const source = options.env ?? process.env;
  const kept: Record<string, string> = {};
  for (const key of KEPT_ENV) {
    const value = source[key];
    if (value !== undefined) kept[key] = value;
  }
  // The PATH a task's commands see (executor/local-bin.ts), so a feature finds the same programs.
  const env = withLocalBin(kept) as Record<string, string>;
  if (options.keys !== undefined) {
    for (const [key, value] of Object.entries(options.keys)) env[key] = value;
  }
  const settings = options.sandbox
    ? writeSettingsFile(buildSandboxSettings({ cwd: directory, root, env, home: env.HOME }, options.sandbox), options.sandbox.settingsDir)
    : undefined;
  const quote = (word: string) => `'${word.replaceAll("'", "'\\''")}'`;
  const [launch, launchArgs] = settings
    ? [options.sandbox?.srtCommand ?? SRT_BIN, ["--settings", settings.path, "-c", `exec ${[program, ...args].map(quote).join(" ")}`]]
    : [program, args];
  return new Promise((resolve) => {
    const child = spawn(launch, launchArgs, { cwd: directory, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let truncated = false;
    let done = false;
    const killGroup = () => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
      } catch {
        // the group is already gone
      }
    };
    const finish = (result: FeatureResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      settings?.cleanup();
      killGroup();
      resolve(result);
    };
    const timer = setTimeout(() => finish({ ok: false, reason: `Feature "${name}" did not finish in time and was stopped.` }), options.timeoutMs ?? TIMEOUT_MS);
    child.stdout.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      if (stdout.length + text.length > cap) truncated = true;
      if (stdout.length < cap) stdout += text.slice(0, cap - stdout.length);
      if (truncated) finish({ ok: true, code: null, stdout: redactSharedKeys(stdout, options.keys), truncated: true });
    });
    child.stderr.on("data", () => {});
    child.on("error", (error) => finish({ ok: false, reason: `Feature "${name}" did not start: ${error.message}` }));
    child.on("close", (code) => finish({ ok: true, code, stdout: redactSharedKeys(stdout, options.keys), truncated }));
  });
}

const text = (value: string) => ({ output: [{ type: "text" as const, text: value }] });

/** Tool names exclude dots and names longer than the cap; `NAME` alone admits both. */
const TOOL_NAME = new RegExp(`^[A-Za-z0-9_-]{1,${FEATURE_NAME_CAP}}$`);
/** The catalog's extension: re-installed under this name whenever the set of features changes. */
export const FEATURES_EXTENSION = "homeagent-features";
const DESCRIPTION_CAP = 300;

const readText = (path: string): string | undefined => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
};

/** The first non-empty line of a README text, heading marks stripped. */
const readmeLine = (text: string): string | undefined =>
  text
    .split(/\r?\n/)
    .map((line) => line.replace(/^#+\s*/, "").trim())
    .find((line) => line !== "");

/** The first comment line of a `run` text after any shebang, its comment marks stripped. */
const runCommentLine = (text: string): string | undefined =>
  text
    .split(/\r?\n/)
    .filter((line, index) => !(index === 0 && line.startsWith("#!")))
    .map((line) => line.trim())
    .find((line) => /^(#|\/\/|--|;)/.test(line) && line.replace(/^(#+|\/\/+|--+|;+)/, "").trim() !== "")
    ?.replace(/^(#+|\/\/+|--+|;+)/, "")
    .trim();

/**
 * What the feature says it does: the first non-empty line of its `README.md`, else the first
 * comment line of `run` after any shebang. Nothing found, the tool says only what it runs.
 */
export function featureDescription(root: string, name: string): string {
  const readmeText = readText(join(root, name, "README.md"));
  const readme = readmeText === undefined ? undefined : readmeLine(readmeText);
  const runText = readText(join(root, name, "run"));
  const comment = runText === undefined ? undefined : runCommentLine(runText);
  const said = readme ?? comment;
  return said === undefined ? `Runs the feature program "${name}".` : said.slice(0, DESCRIPTION_CAP);
}

/** The bounded-index caps (evo-a3): entries in the block, characters in the formatted block. */
const FEATURE_INDEX_MAX_ENTRIES = 12;
const FEATURE_INDEX_MAX_CHARS = 1200;
/** Bytes read at most from one description source for the bounded index. */
const FEATURE_INDEX_READ_BYTES = 8 * 1024;
/** Unicode code points in one feature's one-line summary in the bounded index. */
const FEATURE_SUMMARY_MAX_CODE_POINTS = 80;

/**
 * C0 and C1 control characters. Ordinary text never matches: letters, digits, punctuation,
 * spaces and every code point above U+009F stay. A tab or newline matches and becomes a space,
 * which the whitespace collapse then keeps as one separator.
 */
const CONTROL_CHARS = /[\u0000-\u001F\u007F-\u009F]/g;

/** Whether a real path is strictly inside a real root path. */
const insideRoot = (rootReal: string, pathReal: string): boolean => {
  const prefix = rootReal.endsWith(sep) ? rootReal : `${rootReal}${sep}`;
  return pathReal.startsWith(prefix);
};

/** Whether `path` is a plain file under `rootReal`: a link, a non-file or a path escaping by a link is not. */
const isRegularInside = (rootReal: string, path: string): boolean => {
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || !stat.isFile()) return false;
    return insideRoot(rootReal, realpathSync(path));
  } catch {
    return false;
  }
};

/** At most `FEATURE_INDEX_READ_BYTES` bytes of a plain file under `rootReal`; undefined for a link or an unreadable path. */
const readBoundedPrefix = (rootReal: string, path: string): string | undefined => {
  if (!isRegularInside(rootReal, path)) return undefined;
  try {
    const fd = openSync(path, "r");
    try {
      const buffer = Buffer.alloc(FEATURE_INDEX_READ_BYTES);
      const count = readSync(fd, buffer, 0, FEATURE_INDEX_READ_BYTES, 0);
      return buffer.subarray(0, count).toString("utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
};

/** One line with no control characters and whitespace collapsed, before any length cap. */
const cleanSummary = (value: string): string => value.replace(CONTROL_CHARS, " ").replace(/\s+/g, " ").trim();

/** At most `FEATURE_SUMMARY_MAX_CODE_POINTS` Unicode code points of an already-cleaned, already-scanned summary. */
const capSummary = (value: string): string => [...value].slice(0, FEATURE_SUMMARY_MAX_CODE_POINTS).join("").trim();

/**
 * One source's summary: its picked line cleaned and scanned whole, then capped, or omitted when
 * `scanSecrets` names it. Scanning before the cap, so a secret past the cap cannot leak its prefix
 * into the index. `secret` says the omission was a scan hit, so no later source stands in for it (evo-a3).
 */
const boundedCandidate = (
  text: string | undefined,
  pick: (text: string) => string | undefined,
  envValues: readonly string[],
): { text?: string; secret: boolean } => {
  const picked = text === undefined ? undefined : pick(text);
  if (picked === undefined) return { secret: false };
  const cleaned = cleanSummary(picked);
  if (cleaned === "") return { secret: false };
  if (scanSecrets(cleaned, envValues) !== undefined) return { secret: true };
  return { text: capSummary(cleaned), secret: false };
};

/** One index line for one feature: its bounded summary, `(no description)` when none is safe to show, and `[README]` for a plain README.md. */
const featureEntryLine = (root: string, rootReal: string, name: string, envValues: readonly string[]): string => {
  const dir = join(root, name);
  let dirOk = false;
  try {
    const stat = lstatSync(dir);
    dirOk = !stat.isSymbolicLink() && stat.isDirectory() && insideRoot(rootReal, realpathSync(dir));
  } catch {
    dirOk = false;
  }
  if (!dirOk) return `- ${name}: (no description)`;
  const readmePath = join(dir, "README.md");
  const hasReadme = isRegularInside(rootReal, readmePath);
  const readme = boundedCandidate(readBoundedPrefix(rootReal, readmePath), readmeLine, envValues);
  let summary = readme.text;
  if (!readme.secret && summary === undefined) {
    summary = boundedCandidate(readBoundedPrefix(rootReal, join(dir, "run")), runCommentLine, envValues).text;
  }
  return `- ${name}: ${summary ?? "(no description)"}${hasReadme ? " [README]" : ""}`;
};

/**
 * The bounded feature index for a brain turn (evo-a3): the full `listFeatures` set in name order
 * (names with dots included, though they cannot register as deferred tools), each as one line with
 * a summary of at most 80 code points from its README.md or `run` comment, or `(no description)`
 * when neither yields a safe one. At most 12 entries and 1200 characters; the header names the
 * directory, and a tail line gives the exact count and directory of the rest. Undefined when there
 * is no feature. The order is name order only: nothing is ranked or filtered by meaning (K2).
 */
export function featureIndex(root: string, envValues: readonly string[] = envSecretValues()): string | undefined {
  let rootReal: string;
  try {
    rootReal = realpathSync(root);
  } catch {
    return undefined;
  }
  // A root swapped for a link is refused before anything under it is listed or read, as `runFeature`
  // refuses it (evo-review-fixes).
  if (rootReal !== root) return undefined;
  const names = listFeatures(root);
  if (names.length === 0) return undefined;
  const header = `[features] Your features, run inside a task. Only the folders in ${rootReal} are listed; a feature's README.md there, when it has one, holds its full description.`;
  const lines = [header];
  let included = 0;
  for (const name of names.slice(0, FEATURE_INDEX_MAX_ENTRIES)) {
    const entry = featureEntryLine(root, rootReal, name, envValues);
    const remaining = names.length - included - 1;
    const tail = remaining > 0 ? `... (+${remaining} more in ${rootReal})` : undefined;
    const block = [...lines, entry, ...(tail === undefined ? [] : [tail])].join("\n");
    if (block.length > FEATURE_INDEX_MAX_CHARS) break;
    lines.push(entry);
    included++;
  }
  if (included < names.length) {
    const tail = `... (+${names.length - included} more in ${rootReal})`;
    const block = [...lines, tail].join("\n");
    if (block.length <= FEATURE_INDEX_MAX_CHARS) lines.push(tail);
    else return block.slice(0, FEATURE_INDEX_MAX_CHARS);
  }
  return lines.join("\n");
}

/** Text returned to a model for one `runFeature` outcome (shared by `featureTool` and `run_feature`). */
export function featureResultText(result: FeatureResult): string {
  if (!result.ok) return result.reason;
  const status = result.code === 0 ? "" : `Exit code ${result.code ?? "none"}.\n`;
  const cut = result.truncated ? "\n(output cut)" : "";
  return `${status}${result.stdout.trim() === "" ? "(no output)" : result.stdout}${cut}`;
}

/** One feature as one deferred tool: it runs the program exactly as `runFeature` runs it, with shared keys redacted. */
function featureTool(
  root: string,
  name: string,
  description: string,
  sandbox: () => FeatureSandbox | undefined,
  keys?: () => Record<string, string> | undefined,
): ToolRegistration {
  return defineTool({
    name: `feature_${name}`,
    description,
    parameters: obj({ args: opt(arr(str(), { description: "Arguments, passed to the program as argv." })) }),
    replay: "unsafe",
    deferred: true,
    execute: async (input: { args?: string[] }) => {
      const sharedKeys = keys?.();
      const result = await runFeature(root, name, input.args ?? [], {
        sandbox: sandbox(),
        ...(sharedKeys === undefined ? {} : { keys: sharedKeys }),
      });
      return text(featureResultText(result));
    },
  });
}

/**
 * The features as one extension, re-installed through `install` when the set (names and
 * descriptions) changed since the last `refresh`. `install` is `registry.install`, which replaces an
 * extension of the same name and publishes at once, so a feature written after start is a tool on
 * the next turn with no restart and no watcher.
 */
export function createFeatureCatalog(
  root: string,
  sandbox: () => FeatureSandbox | undefined,
  install: (extension: Extension) => void,
  keys?: () => Record<string, string> | undefined,
): { refresh(): void } {
  let installed: string | undefined;
  return {
    refresh() {
      const features = listFeatures(root)
        .filter((name) => TOOL_NAME.test(name))
        .map((name) => ({ name, description: featureDescription(root, name) }));
      const key = JSON.stringify(features);
      if (key === installed) return;
      installed = key;
      install(
        defineExtension({
          name: FEATURES_EXTENSION,
          tools: features.map((feature) => featureTool(root, feature.name, feature.description, sandbox, keys)),
        }),
      );
    },
  };
}
