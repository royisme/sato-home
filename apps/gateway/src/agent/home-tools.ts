import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { lstatSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { ConfigSchema, defaultConfig, firstIssuePath } from "../config/schema";
import { diffPaths, mergeValue } from "../config/diff";
import { homeDir, saveConfig } from "../config/store";
import { protectedConfigChange } from "./protected-config";

const READ_CAP = 20_000;
const text = (value: string) => ({ output: [{ type: "text" as const, text: value }] });

/** What a name on the allowlist may be used for. */
type Mode = "read" | "read-write";

/**
 * The names the controller may touch, relative to homeDir(): the config it repairs and the broken
 * copy it reads after a repair. Every other name is refused: env.json, which holds the provider
 * keys (s-env-1), is off the allowlist, and the gateway's own state files (`starts.json`,
 * `last-exit.json`) are not the controller's business.
 */
const ALLOWLIST = new Map<string, Mode>([
  ["config.json", "read-write"],
  ["config.broken.json", "read"],
]);

/** The one line for a name off the allowlist: it names no file, so no secret can leak. */
const REFUSED = "refused: that file is not on the allowlist";
/** The line for a name on the allowlist that may only be read. */
const READ_ONLY = "refused: that file is read-only";
/** The line for a path that is not a plain regular file inside homeDir(). */
const NOT_A_FILE = "refused: regular files only, no symlinks";

/**
 * The file for a requested name, whether it is there and what it may be used for. The name is
 * compared lowercased; a case variant is refused, never resolved to another file. The file must be
 * a regular file inside homeDir(): no symlink, no directory, and a directory on the way is a real
 * one, so the path cannot leave homeDir().
 */
function homeFile(name: string): { file: string; exists: boolean; mode: Mode } | { issue: string } {
  const lower = name.toLowerCase();
  const mode = lower === name ? ALLOWLIST.get(lower) : undefined;
  if (mode === undefined) return { issue: REFUSED };
  const file = resolve(homeDir(), lower);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat === undefined) return { file, exists: false, mode };
  if (!stat.isFile()) return { issue: NOT_A_FILE };
  const parent = dirname(file);
  if (parent !== resolve(homeDir()) && !lstatSync(parent, { throwIfNoEntry: false })?.isDirectory()) {
    return { issue: NOT_A_FILE };
  }
  return { file, exists: true, mode };
}

/**
 * The `config.json` view for the controller (s-cfgov-1): the file holds only the owner's overrides,
 * so the view is the defaults with those overrides merged over them, and `_explicit` names the paths
 * the owner set. A file that does not parse is shown as it is, so the controller can repair it.
 */
export function configView(text: string): string {
  let stored: unknown;
  try {
    stored = JSON.parse(text);
  } catch {
    return text;
  }
  const defaults = defaultConfig();
  const merged = mergeValue(defaults, stored) as Record<string, unknown>;
  return `${JSON.stringify({ ...merged, _explicit: diffPaths(defaults, stored) }, null, 2)}\n`;
}

/** config.json holds no secrets; the provider keys live in `~/.homeagent/env.json`, off the allowlist. */
export function createHomeTools() {
  const homeRead = defineTool({
    name: "home_read",
    description:
      "读取 ~/.homeagent 允许清单里的一个文件：config.json 或 config.broken.json，最多 20000 字符；其他名字一律拒绝（服务商密钥在 ~/.homeagent/env.json，不在清单里）。Read one file from the ~/.homeagent allowlist: config.json or config.broken.json, up to 20000 characters; every other name is refused (the provider keys live in ~/.homeagent/env.json, off the allowlist).",
    parameters: obj({ file: str({ minLength: 1 }) }),
    replay: "safe",
    execute: async (args) => {
      const target = homeFile(args.file);
      if ("issue" in target) return text(target.issue);
      if (!target.exists) return text("not found");
      const raw = readFileSync(target.file, "utf8");
      // config.json holds the owner's overrides only: the view is the merged config.
      const content = target.mode === "read-write" ? configView(raw) : raw;
      return text(content.length > READ_CAP
        ? `${content.slice(0, READ_CAP)}\n[truncated at ${READ_CAP} characters]`
        : content);
    },
  });

  const homeWrite = defineTool({
    name: "home_write",
    description:
      "原子写入 ~/.homeagent/config.json：内容必须通过配置校验并保留备份；项目命令、路径、隔离、项目 id、模型允许清单和沙箱设置仅限主人通过 CLI 修改；允许清单里的其他文件只读。Atomically write ~/.homeagent/config.json: the content must pass config validation and a backup is kept; project commands, paths, isolation, project ids, model allowlists and sandbox mode are owner-only CLI settings; the other allowlisted names are read-only.",
    parameters: obj({ file: str({ minLength: 1 }), content: str() }),
    execute: async (args) => {
      const target = homeFile(args.file);
      if ("issue" in target) return text(target.issue);
      if (target.mode === "read") return text(READ_ONLY);
      // config.json is parsed with the config zod schema first, then saved the same way saveConfig
      // saves: atomic, mode 600, with a backup. The file holds the owner's overrides, so a write
      // may be those overrides alone: the defaults fill in what it leaves out.
      let json: unknown;
      try {
        json = JSON.parse(args.content);
      } catch {
        return text("invalid config: (unreadable JSON)");
      }
      const parsed = ConfigSchema.safeParse(mergeValue(defaultConfig(), json));
      if (!parsed.success) return text(`invalid config: ${firstIssuePath(parsed.error)}`);
      // Read without loadConfig's repair side effects: a refused write leaves the bytes untouched.
      let stored: unknown = {};
      try {
        if (target.exists) stored = JSON.parse(readFileSync(target.file, "utf8"));
      } catch {
        return text("refused: current config is unreadable; repair it with the owner's CLI");
      }
      const before = ConfigSchema.safeParse(mergeValue(defaultConfig(), stored));
      if (!before.success) return text(`refused: current config is invalid: ${firstIssuePath(before.error)}`);
      const changed = protectedConfigChange(before.data, parsed.data);
      if (changed !== undefined) return text(`refused: ${changed} is owner-only; set it with scripts/homeagent config set`);
      saveConfig(parsed.data);
      return text(`written: ${args.file}`);
    },
  });

  return [homeRead, homeWrite] as const satisfies readonly ToolRegistration[];
}
