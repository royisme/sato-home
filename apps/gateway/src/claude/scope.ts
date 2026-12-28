import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";

/** What the executor does with a tool call: run it, park it for the owner, or refuse it. */
export type Decision = "allow" | "ask" | "deny";

export type Verdict = { decision: Decision; reason: string };

/** A standing Bash rule the owner added (s-sbx-5), already compiled: ask or refuse when it matches. */
export type OwnerHardStop = { decision: "ask" | "deny"; pattern: RegExp };

/** The fixed scope of one task, as architecture 8 fixes it at task start. */
export type Scope = {
  /** The agent's home (`config.workspace.root`): reads and edits here run without asking. The allow boundary. */
  root: string;
  /** The task's working directory, inside `root`: a relative path of the task means a path here. */
  cwd: string;
  /** The owner's home, where the key files live. */
  home: string;
  /** `fs.realpathSync.native` (the kernel's answer; Node's own folds `..` before a link); injected so tests never touch the disk. */
  realpath?: (path: string) => string;
  /** The skill library (agent/skill-loop.ts), inside `root`. */
  skillRoot?: string;
  /**
   * The task runs inside the `srt` sandbox (executor/pi-session.ts sets HOMEAGENT_SANDBOXED=1 only
   * then): a Bash command runs unless a hard stop matches. Absent means not sandboxed, and the
   * read-only allowlist stays the rule.
   */
  sandboxed?: boolean;
  /**
   * The task runs on the host with no sandbox (executor.sandbox "off", the default; s-open-1):
   * pi-session.ts sets HOMEAGENT_OPEN=1 only then. A Bash command runs unless its text names a threat
   * (r-gate-1, r-gate-2, claude/open-gate.ts): a hard stop, a key file, or a delete (`rm`) outside the
   * agent home and the temp directory, which asks. A read outside the agent home runs unless a key is there.
   */
  open?: boolean;
  /** The temp roots a Bash delete on the open path may reach; absent means the real `/tmp` and `os.tmpdir()`. Set by a test. */
  temp?: readonly string[];
  /** The owner's own Bash rules (s-sbx-5), read from config and passed to the child by pi-session.ts. */
  ownerStops?: readonly OwnerHardStop[];
  /**
   * The command's output goes only into an MCP server's value, never to the agent (executor/mcp-load.ts):
   * the `cloud-token` stop does not apply, because the token would reach no turn, no log and no card. No
   * other stop is skipped (d-gcloudask-1).
   */
  valueCommand?: boolean;
};

export const allow = (reason: string): Verdict => ({ decision: "allow", reason });
export const ask = (reason: string): Verdict => ({ decision: "ask", reason });
export const deny = (reason: string): Verdict => ({ decision: "deny", reason });

export const inside = (target: string, root: string) => target === root || target.startsWith(root + sep);

/** Where a dangling link points, or undefined when the path is not a link. */
const linkOf = (path: string): string | undefined => {
  try {
    return lstatSync(path).isSymbolicLink() ? readlinkSync(path) : undefined;
  } catch {
    return undefined;
  }
};

/**
 * The real path of a target that may not exist yet: its nearest existing ancestor, resolved. A
 * dangling link is followed, since a write through it lands where it points; a link loop opens nothing.
 */
const realPath = (realpath: (path: string) => string, target: string, hops = 0): string => {
  try {
    return realpath(target);
  } catch {
    const link = linkOf(target);
    // Not `resolve`: it folds `..` before the link is followed, and the kernel folds it after.
    const next = link === undefined ? undefined : link.startsWith("/") ? link : `${dirname(target)}/${link}`;
    if (next !== undefined) return hops < 40 ? realPath(realpath, next, hops + 1) : "/";
    const parent = dirname(target);
    return parent === target ? target : join(realPath(realpath, parent, hops), basename(target));
  }
};

export const root = (ctx: Scope) => realPath(ctx.realpath ?? realpathSync.native, resolve(ctx.root));

/** The real path of the skill library, or undefined when the task has none. */
export const library = (ctx: Scope) =>
  ctx.skillRoot === undefined ? undefined : realPath(ctx.realpath ?? realpathSync.native, resolve(ctx.skillRoot));

/** The real path of a path of the task: relative to the task's cwd, `~/` is the owner's home. */
export const target = (ctx: Scope, path: string) =>
  realPath(
    ctx.realpath ?? realpathSync.native,
    resolve(ctx.cwd, path.startsWith("~/") ? join(ctx.home, path.slice(2)) : path),
  );

/**
 * A key or env file, including names starting with `models.json` or `auth.json` directly in
 * `~/.pi/agent`. Match the real path so a symlink does not hide it; `anyCase` folds the file name.
 */
export const secret = (path: string, home: string, anyCase = false): string | undefined => {
  const name = anyCase ? basename(path).toLowerCase() : basename(path);
  if (dirname(path) === resolve(home, ".pi/agent") && (name.startsWith("models.json") || name.startsWith("auth.json")))
    return "pi's key file";
  if (name.startsWith(".env") || name.endsWith(".pem") || name.endsWith(".key") || name.startsWith("id_rsa"))
    return "a key or env file";
  const dir = [".ssh", ".config", ".aws"].find((candidate) => inside(path, resolve(home, candidate)));
  return dir === undefined ? undefined : `under ~/${dir}`;
};
