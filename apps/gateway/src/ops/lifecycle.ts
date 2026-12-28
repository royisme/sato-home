// Gateway startup and exit state: wiring starts the lifecycle, which clears supervised leftovers,
// tracks crash loops and announces restarts. Tests supply the home, clock, launchctl and sender.
import { lstatSync, readdirSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { RecoverySummary } from "../agent/recover";
import { homeDir, writeAtomic, type Repaired } from "../config/store";
import type { EnvKey } from "../config";
import { createTelegram, parseAllowedChats } from "../channels/telegram/telegram";
import { LIFECYCLE_LINES, REPAIR_LINES } from "../channels/telegram/telegram-lines";
import { SELF_LINES } from "../reach/self-lines";
import type { Lang } from "../voice/host-lines";
import { runCommand, SERVICE_LABEL, type Runner } from "./launchd";
import { takeBootFailure } from "./boot-failure";
import { takeLeftoverRuns } from "./log";

const WINDOW_MS = 10 * 60_000;
const START_LIMIT = 5;
/** The command that starts the gateway again; the line names it, in the owner's language. */
const START_COMMAND = "scripts/launchd.sh install";
export type ExitMarker = { reason: string; at: number };

// State of removed or moved features: the goal case (r-check-1), the skill and reclaim cases,
// and the canary's database before it moved to verify/ (d-homefiles-1).
const HOME_LEFTOVERS = [
  "goal.sqlite-wal", "goal.sqlite-shm", "canary.sqlite", "canary.sqlite-wal", "canary.sqlite-shm",
  "verify/goal.json", "verify/skill.json", "verify/reclaim.json",
];

// A canary or verify run in another process may be using a younger one (d-homefiles-1).
const SCRATCH_MAX_AGE_MS = 6 * 60 * 60_000;

/** Clear obsolete verifier files and abandoned scratch directories without blocking startup. */
export function removeHomeLeftovers(home: string, now = Date.now()): void {
  for (const name of HOME_LEFTOVERS) {
    try {
      // Never remove a verifier result through a symlink to another directory.
      if (name.startsWith("verify/") && !lstatSync(join(home, "verify")).isDirectory()) continue;
      const path = join(home, name);
      if (lstatSync(path).isFile()) unlinkSync(path);
    } catch { /* Missing or unremovable state does not block startup. */ }
  }
  const parent = dirname(home);
  const base = basename(home).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Match only this home's mkdtemp patterns, not another home or a name without the generated suffix.
  const scratch = new RegExp(`^${base}-(?:canary-repo-[A-Za-z0-9]{6}|verify-[a-z-]+-[A-Za-z0-9]{6}(?:-[a-z0-9-]+-repo-[A-Za-z0-9]{6})?)$`);
  let names: string[];
  try {
    names = readdirSync(parent);
  } catch { return; }
  for (const name of names) {
    if (!scratch.test(name)) continue;
    const path = join(parent, name);
    try {
      const entry = lstatSync(path);
      if (entry.isDirectory() && entry.mtimeMs < now - SCRATCH_MAX_AGE_MS) {
        rmSync(path, { recursive: true, force: true });
      }
    } catch { /* Missing or unremovable scratch does not block startup. */ }
  }
}

/** The window is (now - 10 minutes, now]. */
export function recentStarts(starts: number[], now: number): number[] {
  return starts.filter((at) => at > now - WINDOW_MS);
}

/** The starts the file holds; a missing or corrupt file has none. */
export function readStarts(home: string): number[] {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(home, "starts.json"), "utf8"));
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((at): at is number => typeof at === "number" && Number.isFinite(at));
  } catch {
    return [];
  }
}

/** The one fixed Telegram line of a repaired start: where the first problem was, never the content. */
export const repairTelegramLine = (repaired: Repaired, language: Lang): string => {
  const lines = REPAIR_LINES[language];
  const from = repaired.from === "backup" ? lines.fromBackup : lines.fromDefaults;
  return lines.invalid(repaired.issue, from);
};

/** Caller: lifecycle startup. A repaired restart uses the same Telegram message. */
export function restartLine(
  previous: ExitMarker | undefined,
  recovery: RecoverySummary,
  language: Lang,
  repaired?: Repaired,
  /** s-boot-1: the message a failed build left; this start is the good one. */
  bootFailure?: string,
): string | undefined {
  const lines = LIFECYCLE_LINES[language];
  // A planned stop (launchd SIGTERM, Ctrl-C or the gateway's own update) that left no task behind is not news: the owner is
  // told only when a task was resumed or needs them, or when the stop was a crash or a watchdog.
  const planned = previous !== undefined && /^(SIG(TERM|INT)|self restart to )/.test(previous.reason);
  const quiet = planned && recovery.resumed === 0 && recovery.needsAttention === 0;
  const restart =
    previous === undefined || quiet
      ? undefined
      : lines.restarted(previous.reason, recovery.resumed, recovery.needsAttention);
  // A build that did not start is news whatever the marker says; it stands alone when the restart itself is quiet.
  return [
    restart,
    bootFailure === undefined ? undefined : SELF_LINES[language].previousDidNotStart(bootFailure),
    repaired === undefined ? undefined : repairTelegramLine(repaired, language).replaceAll("\n", " "),
  ]
    .filter(Boolean)
    .join(" ") || undefined;
}

/** Caller: run.ts, before keys/database startup. Test seams never call real launchctl or Telegram. */
export async function startLifecycle(deps: {
  env: Partial<Record<EnvKey, string>>;
  supervised: boolean;
  /** The language of the lines the gateway sends (s-i18n-tg). */
  language: Lang;
  repaired?: Repaired;
  onStage(stage: string, fields?: Record<string, unknown>): void;
  home?: string;
  now?: () => number;
  uid?: number;
  run?: Runner;
  send?: (line: string) => Promise<unknown>;
}) {
  const home = deps.home ?? homeDir();
  // s-boot-1: the build before this start may never have come up. The file goes now — this start
  // is the good one — and its message joins the restart line, whatever the marker says.
  const bootFailure = takeBootFailure(home);
  const now = deps.now ?? (() => Date.now());
  const send = deps.send ?? ((line: string) => createTelegram({
    token: deps.env.TELEGRAM_BOT_TOKEN,
    allowedChats: parseAllowedChats(deps.env.TELEGRAM_CHAT_ID),
    onStage: deps.onStage,
  })?.send(line) ?? Promise.resolve());
  if (deps.supervised) {
    const startsFile = join(home, "starts.json");
    const stored = readStarts(home);
    const at = now();
    const starts = recentStarts(stored, at);
    const alreadyStopped = starts.length >= START_LIMIT;
    if (!alreadyStopped) {
      starts.push(at);
      writeAtomic(startsFile, JSON.stringify(starts));
    }
    if (starts.length >= START_LIMIT) {
      // Exactly the fifth supervised start sends; later attempts leave the counter untouched.
      if (!alreadyStopped) {
        const lines = LIFECYCLE_LINES[deps.language];
        await send(lines.crashLoop(START_LIMIT, WINDOW_MS / 60_000, START_COMMAND));
      }
      const result = await (deps.run ?? runCommand)(["launchctl", "bootout", `gui/${deps.uid ?? process.getuid!()}/${SERVICE_LABEL}`]);
      deps.onStage("crash_loop_stopped", { starts: starts.length, bootout: result });
      return undefined;
    }
  }
  if (!deps.supervised) return {
    markExit: (_reason: string) => {},
    async announce(recovery: RecoverySummary) {
      const line = restartLine(undefined, recovery, deps.language, deps.repaired, bootFailure);
      if (line !== undefined) await send(line);
    },
  };
  const marker = join(home, "last-exit.json");
  let previous: ExitMarker | undefined;
  try {
    const parsed = JSON.parse(readFileSync(marker, "utf8")) as Partial<ExitMarker> | null;
    if (typeof parsed?.reason === "string" && typeof parsed.at === "number") previous = { reason: parsed.reason, at: parsed.at };
  } catch { /* Missing or corrupt state has no restart reason. */ }
  // s-log-1: a run-<pid>.json still "running" is an exit no handler recorded. It is taken here, so
  // it is reported once and never again. A marker that already names the exit (a planned restart,
  // a watchdog, the unclean reason itself) explains the restart line; only a missing marker
  // becomes the unclean reason.
  removeHomeLeftovers(home, now());
  if (takeLeftoverRuns(home) > 0 && previous === undefined) {
    previous = { reason: "unclean exit (crash or SIGKILL)", at: now() };
  }
  const markExit = (reason: string) => writeAtomic(marker, JSON.stringify({ reason, at: now() }));
  // SIGKILL cannot run a handler: this marker is replaced only by an orderly/watchdog exit.
  markExit("unclean exit (crash or SIGKILL)");
  return {
    markExit,
    async announce(recovery: RecoverySummary) {
      const line = restartLine(previous, recovery, deps.language, deps.repaired, bootFailure);
      if (line !== undefined) await send(line);
    },
  };
}
