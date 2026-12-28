// The brain's four per-turn pi tools (k-braintools-2), called only by controller/tool-runtime.ts:
// pi-durable's own read, write, edit and bash, wrapped so the shared gate judges every call first,
// then the read-only `glob` and `grep` of controller/brain-search-tools.ts (k-brainsearch-1), then the
// anchored `hashline_read` and `hashline_edit` of controller/brain-hashline-tools.ts (k-hashline-1).
// A file call resolves its path once here, the gate judges that absolute path, and pi is handed the
// same absolute path (pi keeps it unchanged), so pi opens exactly what the gate judged and its own
// homedir() call is never reached by a `~` path. The shell of a bash call carries only PATH, HOME,
// TMPDIR and LANG, so no key reaches a command. Tests inject a temp home through `deps.home`,
// because Bun's node:os homedir() ignores process.env.HOME; the product passes none, so it is
// homedir(), the same value pi's environment would use.

import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Context } from "@earendil-works/chord/context";
import type { ToolExecutionApi, ToolRegistration } from "@earendil-works/pi-durable";
import { FileError, getOrThrow } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { createBashTool, createEditTool, createReadTool, createWriteTool } from "@earendil-works/pi-durable/tools";
import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { recordGuardDecision } from "../agent/friction-facts";
import { recordLibraryUse, trackedPath } from "../agent/library-use";
import { personaCapRefusal } from "../agent/memory-write";
import { reindexFile } from "../agent/search-index";
import { skillLibraryRoot } from "../agent/skill-loop";
import { toolNotesRefusal, type NotesWrite } from "../agent/tool-notes";
import { compileOwnerStops, hardStop } from "../claude/hard-stops";
import { decide, type Scope } from "../claude/policy";
import type { Config } from "../config";
import { createBrainHashlineTools } from "./brain-hashline-tools";
import { createBrainSearchTools } from "./brain-search-tools";

export type BrainToolsDeps = {
  /** The run directory root (`config.workspace.root`): the gate's root, which a call may never leave. */
  root: string;
  /**
   * The turn's work directory (k-rundir-2): where a relative path and a command start, and the
   * gate's own `cwd`. Absent: the root, as before.
   */
  cwd?: string;
  executor: Pick<Config["executor"], "sandbox" | "hardStops">;
  /** The home `~` expands to and the gate's `home`; a test injects a temp one, the product passes none. */
  home?: string;
  /** k-libuse-1: where a read, write or edit of a library file is recorded; absent records nothing. */
  database?: SqliteDatabase;
  /** k-libuse-1: who the row names, `turn:<conv>#<seq>` (controller/tool-runtime.ts). */
  by?: string;
  /** k-brainsearch-1: the secret values `glob` and `grep` scrub from what they return, read per call; absent scrubs nothing. */
  envValues?: () => readonly string[];
};

/** The only process variables a brain command receives; an absent variable stays absent. */
const SHELL_VARIABLES = ["PATH", "HOME", "TMPDIR", "LANG"] as const;

/** Every bash call ends within this many seconds; longer work is a task. Exported for brain MCP calls (k-brainmcp-1). */
export const BASH_TIMEOUT_SECONDS = 10;

/** The brain's own policy scope (k-braintools-2, k-brainmcp-1), shared by `brainTools` and the brain's MCP client. */
export function brainScope(input: {
  root: string;
  executor: Partial<Pick<Config["executor"], "sandbox" | "hardStops">>;
  home?: string;
  cwd?: string;
}): Scope {
  const home = input.home ?? homedir();
  const cwd = input.cwd ?? input.root;
  return {
    root: input.root,
    cwd,
    home,
    skillRoot: skillLibraryRoot(input.root),
    ...(input.executor.sandbox === undefined || input.executor.sandbox === "off" ? { open: true } : {}),
    ownerStops: compileOwnerStops(input.executor.hardStops ?? []),
  };
}

// Copied from pi-durable 1.5.0, which exports only the tool factories, not these helpers:
// dist/tools/path-utils.js:2-7 (normalizeToolPath), dist/env/node.js:30-47 (resolvePath) and
// dist/tools/path-utils.js:11-25 (the read variants). The copies take the home as a parameter so a
// test injects a temp home; pi's own resolvePath reads node:os homedir(), which Bun keeps fixed.

/** Unicode space variants, normalized to one space; it must not match an ordinary space itself. */
const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
/** The space variant pi tries again for timestamped file names. */
const NARROW_NO_BREAK_SPACE = "\u202F";
/** A time such as `7 AM.` before an extension; it must not match a time written without a space. */
const SPACE_AM_PM = / (AM|PM)\./gi;
/** A straight quote, as macOS file names use a curly one; it must not match the curly quote itself. */
const STRAIGHT_APOSTROPHE = /'/g;

function normalizeToolPath(path: string): string {
  const normalized = path.replace(UNICODE_SPACES, " ");
  return normalized.startsWith("@") ? normalized.slice(1) : normalized;
}

function resolvePath(path: string, home: string, cwd: string): string {
  let normalized = path;
  if (normalized === "~") {
    normalized = home;
  } else if (normalized.startsWith("~/") || (process.platform === "win32" && normalized.startsWith("~\\"))) {
    normalized = join(home, normalized.slice(2));
  } else if (normalized.startsWith("file://")) {
    try {
      normalized = fileURLToPath(normalized);
    } catch {
      // A malformed URL stays an ordinary path, as pi keeps it.
    }
  }
  return isAbsolute(normalized) ? resolve(normalized) : resolve(cwd, normalized);
}

/** The absolute path a file tool opens for `path`, as pi resolves it; shared with controller/brain-hashline-tools.ts. */
export const toolPath = (path: string, home: string, cwd: string): string => resolvePath(normalizeToolPath(path), home, cwd);

/** The path a `read` opens: the first name variant that exists, as pi's resolveReadToolPath picks it. */
async function resolveReadToolPath(env: NodeExecutionEnv, path: string, home: string, cwd: string, context: Context): Promise<string> {
  const resolved = resolvePath(normalizeToolPath(path), home, cwd);
  const variants = [
    resolved,
    resolved.replace(SPACE_AM_PM, `${NARROW_NO_BREAK_SPACE}$1.`),
    resolved.normalize("NFD"),
    resolved.replace(STRAIGHT_APOSTROPHE, "\u2019"),
    resolved.normalize("NFD").replace(STRAIGHT_APOSTROPHE, "\u2019"),
  ];
  for (const variant of new Set(variants)) {
    if (getOrThrow(await env.exists(variant, context))) return variant;
  }
  return resolved;
}

export function brainTools(deps: BrainToolsDeps): ToolRegistration[] {
  const home = deps.home ?? homedir();
  // The work directory of the turn: a relative path and a command start here, the gate's root stays the run directory.
  const cwd = deps.cwd ?? deps.root;
  const shellEnv = Object.fromEntries(SHELL_VARIABLES.flatMap((name) =>
    process.env[name] === undefined ? [] : [[name, process.env[name]]],
  ));
  const env = new NodeExecutionEnv({ cwd, shellEnv });
  const bash = createBashTool({ prepare: (execution) => {
    execution.inheritEnv = false;
    execution.env = shellEnv;
  } });
  const boundedBash: typeof bash = {
    ...bash,
    description: `${bash.description} The command ends within ${BASH_TIMEOUT_SECONDS} s; longer work is a task.`,
    execute: (args, api, context) =>
      bash.execute({ ...args, timeout: Math.min(args.timeout ?? BASH_TIMEOUT_SECONDS, BASH_TIMEOUT_SECONDS) }, api, context),
  };
  const scope = brainScope({ root: deps.root, cwd, home, executor: deps.executor });
  const gated: ToolRegistration[] = [createReadTool(), createWriteTool(), createEditTool(), boundedBash].map((tool) => ({
    ...tool,
    async execute(args, api, context) {
      // Arguments have passed pi's schema in tool-runtime.ts before this boundary, so the cast here
      // only names the two fields the gate reads; the spread below keeps every validated argument.
      const input = args as Record<string, unknown> & { path: string; command: string };
      const name = tool.name === "bash" ? "Bash" : tool.name === "read" ? "Read" : tool.name === "write" ? "Write" : "Edit";
      // `decide` reads the owner's hard stops only when open or sandboxed (claude/policy.ts:41,50);
      // the brain is never sandboxed, so under srt they are checked here, before decide.
      const stopped = tool.name === "bash" && scope.open !== true ? hardStop(input.command, scope.ownerStops) : undefined;
      // Resolve once, so the gate judges the exact path pi will open (never args.path joined under the work directory).
      const absolute = tool.name === "bash" ? undefined
        : tool.name === "read" ? await resolveReadToolPath(env, input.path, home, cwd, context)
        : resolvePath(normalizeToolPath(input.path), home, cwd);
      const gateInput = absolute === undefined ? { command: input.command } : { file_path: absolute };
      const verdict = stopped ?? decide(name, gateInput, scope);
      // k-frictionfacts-1: an ask or denial is one guard row (E3 inside); the verdict is returned unchanged.
      if (verdict.decision !== "allow" && deps.database !== undefined) {
        await recordGuardDecision(deps.database, { at: Date.now(), source: "brain", decision: verdict.decision, reason: verdict.reason, tool: name, input: gateInput });
      }
      if (verdict.decision !== "allow") return {
        isError: true,
        output: [{ type: "text", text: verdict.reason + (verdict.decision === "ask"
          ? ". A turn cannot ask the owner; a task can (start_task)." : "") }],
      };
      // k-loadcap-1: the validated write/edit schema has content or an edits array.
      const reason = tool.name === "write" || tool.name === "edit"
        ? toolNotesRefusal(scope, { ...(args as NotesWrite), path: absolute! }) : undefined;
      if (reason !== undefined) return { isError: true, output: [{ type: "text", text: reason }] };
      let capRefused: string | undefined;
      const callEnv: NodeExecutionEnv = tool.name === "write" || tool.name === "edit" ? Object.create(env) : env;
      if (tool.name === "write" || tool.name === "edit") {
        // Check inside writeFile so edit has already resolved BOM, line endings and fuzzy matches (d-braincap-1).
        callEnv.writeFile = async (filePath, content, writeContext) => {
          const text = typeof content === "string" ? content : new TextDecoder("utf-8").decode(content);
          const refusal = personaCapRefusal(scope, filePath, text);
          if (refusal !== undefined) {
            capRefused = refusal;
            return { ok: false, error: new FileError("permission_denied", refusal, filePath) };
          }
          return env.writeFile(filePath, content, writeContext);
        };
      }
      // pi keeps an absolute path unchanged, so it opens exactly the path the gate judged. The call
      // goes through the tool's own execute with only `path` replaced; the cast of the union of the
      // four signatures is at this boundary, where the object has passed pi's schema.
      const gated = (absolute === undefined ? args : { ...input, path: absolute }) as object;
      const execute = tool.execute as (args: object, api: ToolExecutionApi, context: Context) => ReturnType<ToolRegistration["execute"]>;
      try {
        const result = await execute(gated, { ...api, env: callEnv }, context);
        // k-libuse-1: a library file this call read or wrote becomes one use row (E3 inside recordLibraryUse).
        const path = absolute === undefined || result.isError === true ? undefined : trackedPath(deps.root, cwd, absolute);
        if (path !== undefined && deps.database !== undefined) {
          await recordLibraryUse(deps.database, { at: Date.now(), path, op: tool.name === "read" ? "read" : "write", by: deps.by ?? "turn" });
        }
        // k-ftssearch-1: a written file the search index tracks is indexed now (E3 inside reindexFile; others change nothing).
        if (absolute !== undefined && result.isError !== true && tool.name !== "read" && deps.database !== undefined) {
          await reindexFile(deps.database, deps.root, absolute);
        }
        return result;
      } catch (error) {
        if (capRefused !== undefined) return { isError: true, output: [{ type: "text", text: capRefused }] };
        throw error;
      }
    },
  }));
  // k-brainsearch-1: read-only search after the four, so their positions stay as they were; k-hashline-1: the anchored read and edit after them.
  return [
    ...gated,
    ...createBrainSearchTools({ root: deps.root, cwd, scope, envValues: deps.envValues, database: deps.database }),
    ...createBrainHashlineTools({ root: deps.root, cwd, home, scope, envValues: deps.envValues, database: deps.database, by: deps.by }),
  ];
}
