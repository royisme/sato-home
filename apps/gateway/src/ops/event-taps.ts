// Local proactive event taps (k-taps-1, `docs/arch/input-door.md`): periodic host sensors that read
// local filesystem, git repository and macOS calendar state and post plain facts into `self` through
// `InputDoor`. Each tap is strictly read-only, suppresses initial baseline state on startup (for
// inbox and git), uses deterministic idempotency keys so unchanged state emits zero turns, and wraps
// external reads so sensor errors never fail the host tick (E3).
//
// Callers: `voice-background.ts` (host job), `cli/main.ts` (`homeagent tap`), tests.

import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { InputDoor } from "../coordinator/input-door";
import type { HostJob } from "./host-tick";
import type { Stage } from "./log";
import { localStamp } from "./wake";

/** Debounce window for rapid file writes landing in `<workspace>/inbox`. */
const INBOX_SETTLE_MS = 1500;

export type CalendarEventFact = {
  uid: string;
  title: string;
  startMs: number;
};

export type TapConfig = {
  inboxEnabled: boolean;
  gitEnabled: boolean;
  calendarMinutesAhead: number;
};

export type EventTapsDeps = {
  workspaceRoot: string;
  door: Pick<InputDoor, "post">;
  settings(): TapConfig;
  timeZone: string;
  onStage: Stage;
  /** Optional git status runner (`git -C <dir> --no-optional-locks status --porcelain=v2 --branch`); tests inject a fake. */
  gitStatus?: (repoDir: string) => string | undefined;
  /** Optional macOS calendar reader for `[nowMs, nowMs + windowMs]`; tests inject a fake. */
  readCalendar?: (nowMs: number, windowMs: number) => CalendarEventFact[];
};

/** Safe idempotency key token keeping only InputDoor-allowed characters up to `max` length. */
function safeKeyToken(raw: string, max = 48): string {
  const cleaned = raw.replace(/[^A-Za-z0-9._:-]/g, "_").slice(0, max);
  return cleaned === "" ? "item" : cleaned;
}

function defaultGitStatus(repoDir: string): string | undefined {
  try {
    return execFileSync("git", ["-C", repoDir, "--no-optional-locks", "status", "--porcelain=v2", "--branch"], {
      encoding: "utf8",
      timeout: 5_000,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return undefined;
  }
}

/** Read-only JXA query reading upcoming Calendar.app events on macOS without mutating calendars. */
const CALENDAR_JXA = `
const now = new Date(Number($.NSProcessInfo.processInfo.environment.objectForKey("HA_NOW_MS").js));
const end = new Date(now.getTime() + Number($.NSProcessInfo.processInfo.environment.objectForKey("HA_WIN_MS").js));
const app = Application("Calendar");
const out = [];
for (const cal of app.calendars()) {
  const events = cal.events.whose({ _and: [{ startDate: { _greaterThanEquals: now } }, { startDate: { _lessThanEquals: end } }] })();
  for (const ev of events) {
    out.push({ uid: String(ev.uid()), title: String(ev.summary() || "(untitled)"), startMs: ev.startDate().getTime() });
  }
}
JSON.stringify(out);
`;

function defaultReadCalendar(nowMs: number, windowMs: number): CalendarEventFact[] {
  if (process.platform !== "darwin") return [];
  try {
    const stdout = execFileSync("osascript", ["-l", "JavaScript", "-e", CALENDAR_JXA], {
      encoding: "utf8",
      timeout: 5_000,
      stdio: ["ignore", "pipe", "ignore"],
      env: { ...process.env, HA_NOW_MS: String(nowMs), HA_WIN_MS: String(windowMs) },
    });
    const parsed: unknown = JSON.parse(stdout.trim());
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is CalendarEventFact =>
        typeof item === "object" &&
        item !== null &&
        typeof (item as CalendarEventFact).uid === "string" &&
        typeof (item as CalendarEventFact).title === "string" &&
        typeof (item as CalendarEventFact).startMs === "number",
    );
  } catch {
    return [];
  }
}

function parseGitSummary(porcelain: string): { branch: string; head: string; conflicts: number } {
  let branch = "(detached)";
  let head = "(initial)";
  let conflicts = 0;
  for (const line of porcelain.split(/\r?\n/)) {
    if (line.startsWith("# branch.head ")) branch = line.slice("# branch.head ".length).trim();
    else if (line.startsWith("# branch.oid ")) head = line.slice("# branch.oid ".length).trim().slice(0, 12);
    else if (line.startsWith("u ")) conflicts += 1;
  }
  return { branch, head, conflicts };
}

export function createEventTapsJob(deps: EventTapsDeps): HostJob & { scanNow(nowMs: number): Promise<number> } {
  const gitStatus = deps.gitStatus ?? defaultGitStatus;
  const readCalendar = deps.readCalendar ?? defaultReadCalendar;
  let inboxPrimed = false;
  const inboxSeen = new Map<string, string>();
  let gitPrimed = false;
  const gitSeen = new Map<string, string>();

  const scanInbox = async (): Promise<number> => {
    const inboxDir = join(deps.workspaceRoot, "inbox");
    if (!existsSync(inboxDir)) {
      inboxPrimed = true;
      return 0;
    }
    let posted = 0;
    const current = new Map<string, { sig: string; size: number; fullPath: string }>();
    for (const entry of readdirSync(inboxDir, { withFileTypes: true })) {
      if (entry.name.startsWith(".") || entry.name.endsWith(".tmp") || entry.name.endsWith(".part")) continue;
      const fullPath = join(inboxDir, entry.name);
      try {
        const stat = lstatSync(fullPath);
        if (stat.isSymbolicLink() || !stat.isFile()) continue;
        current.set(entry.name, { sig: `${Math.trunc(stat.mtimeMs)}:${stat.size}`, size: stat.size, fullPath });
      } catch {
        // Concurrent deletion during scan is harmless.
      }
    }
    if (!inboxPrimed) {
      for (const [name, info] of current) inboxSeen.set(name, info.sig);
      inboxPrimed = true;
      return 0;
    }
    for (const oldName of [...inboxSeen.keys()]) {
      if (!current.has(oldName)) inboxSeen.delete(oldName);
    }
    for (const [name, info] of current) {
      if (inboxSeen.get(name) === info.sig) continue;
      inboxSeen.set(name, info.sig);
      const key = `inbox:${safeKeyToken(name, 36)}:${info.sig}`;
      const res = await deps.door.post(
        "inbox-tap",
        `File in inbox: ${info.fullPath} (${info.size} bytes).`,
        { key, settleMs: INBOX_SETTLE_MS, origin: "tap" },
      );
      if (res.ok && !res.deduplicated) posted += 1;
    }
    return posted;
  };

  const scanGit = async (): Promise<number> => {
    const workParent = join(deps.workspaceRoot, "workspace");
    if (!existsSync(workParent)) {
      gitPrimed = true;
      return 0;
    }
    let posted = 0;
    const current = new Map<string, { sig: string; branch: string; head: string; conflicts: number; dir: string }>();
    for (const entry of readdirSync(workParent, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const repoDir = join(workParent, entry.name);
      try {
        const stat = lstatSync(repoDir);
        if (stat.isSymbolicLink() || !stat.isDirectory() || !existsSync(join(repoDir, ".git"))) continue;
        const out = gitStatus(repoDir);
        if (out === undefined) continue;
        const parsed = parseGitSummary(out);
        current.set(entry.name, {
          sig: `${parsed.branch}:${parsed.head}:${parsed.conflicts}`,
          ...parsed,
          dir: repoDir,
        });
      } catch {
        // Ignore transient directory errors.
      }
    }
    if (!gitPrimed) {
      for (const [name, info] of current) gitSeen.set(name, info.sig);
      gitPrimed = true;
      return 0;
    }
    for (const [name, info] of current) {
      const prev = gitSeen.get(name);
      gitSeen.set(name, info.sig);
      if (prev === undefined || prev === info.sig) continue;
      const key = `git:${safeKeyToken(name, 28)}:${safeKeyToken(info.sig, 40)}`;
      const conflictNote = info.conflicts > 0 ? `, unmerged paths: ${info.conflicts}` : "";
      const res = await deps.door.post(
        "git-tap",
        `Repository ${name} (${info.dir}) changed: branch ${info.branch}, HEAD ${info.head}${conflictNote}.`,
        { key, origin: "tap" },
      );
      if (res.ok && !res.deduplicated) posted += 1;
    }
    return posted;
  };

  const scanCalendar = async (nowMs: number, minutesAhead: number): Promise<number> => {
    if (minutesAhead <= 0) return 0;
    const events = readCalendar(nowMs, minutesAhead * 60_000);
    let posted = 0;
    for (const ev of events) {
      const key = `cal:${safeKeyToken(ev.uid, 44)}:${Math.trunc(ev.startMs / 60_000)}`;
      const when = localStamp(ev.startMs, deps.timeZone);
      const res = await deps.door.post(
        "calendar-tap",
        `Upcoming calendar event at ${when}: ${ev.title.slice(0, 200)}.`,
        { key, origin: "tap" },
      );
      if (res.ok && !res.deduplicated) posted += 1;
    }
    return posted;
  };

  const scanNow = async (nowMs: number): Promise<number> => {
    try {
      const cfg = deps.settings();
      let count = 0;
      if (cfg.inboxEnabled) count += await scanInbox();
      if (cfg.gitEnabled) count += await scanGit();
      if (cfg.calendarMinutesAhead > 0) count += await scanCalendar(nowMs, cfg.calendarMinutesAhead);
      if (count > 0) deps.onStage("event_taps_posted", { count });
      return count;
    } catch (error) {
      deps.onStage("event_taps_failed", {
        message: error instanceof Error ? error.message : String(error),
      });
      return 0;
    }
  };

  return {
    name: "taps",
    scanNow,
    run: async (nowMs) => {
      await scanNow(nowMs);
    },
  };
}
