// The structured mirror of the stage channel (s-log-1): every stage line the seven subsystem
// scopes print also lands in `~/.homeagent/logs/gateway-<date>.ndjson` as one JSON object, with
// the memory module's secret scan applied first (a bare 40-hex git SHA survives the scrub: it
// names a build, s-verify-1). `~/.homeagent/run-<pid>.json` exists only while the gateway runs:
// an orderly exit removes it, and the next supervised start takes a file left by a crash
// (d-homefiles-1). The mirror never changes the console line. The console line's
// time and the mirrored `ts` are the Mac's local time with its offset (`localIso`, d-logtime-1).
// Housekeeping at start and every 24 h: ndjson files older than `KEEP_DAYS` (14) are deleted, and
// `gateway.log`, `gateway.err.log`, `livekit.log` and `livekit.err.log` over 5 MB are copied to
// `<name>.1` (one backup) and truncated.
//
// Callers: `run.ts` (`createStageLog` for its `logStage`, `startGatewayLog` at start, `exited` in
// shutdown) and `ops/lifecycle.ts` (`takeLeftoverRuns`, which explains a restart text). Git, the
// clock, the home and the environment values are seams, so a test needs no repository.

import { appendFileSync, copyFileSync, mkdirSync, readdirSync, readFileSync, statSync, truncateSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { envSecretValues, noteDate, scrubSecrets } from "../agent/memory";
import { writeAtomic } from "../config/store";
import { localIso } from "../config/time-zone";
import { gitHead, type HeadReader } from "./self-restart";

/** The scopes — a label's first path segment — allowed to write ndjson lines; a stage line from anywhere else stays console-only. */
export const SCOPES = ["ops", "agent", "executor", "reach", "coordinator", "controller", "channels"] as const;
export type Scope = (typeof SCOPES)[number];

export const isScope = (scope: string): scope is Scope =>
  (SCOPES as readonly string[]).includes(scope);

/** How many days of ndjson files the start keeps. */
const KEEP_DAYS = 14;

/** The launchd console logs are copied to `<name>.1` and emptied once they pass this size. */
export const MAX_CONSOLE_LOG_BYTES = 5 * 1024 * 1024;

/** The launchd jobs' console logs (`ops/launchd.ts`): the gateway's and the room server's (d-logrotate-1). */
const CONSOLE_LOGS = ["gateway.log", "gateway.err.log", "livekit.log", "livekit.err.log"] as const;

/** One stage line: the console line, and (for a scope the ndjson accepts) its mirrored record. */
export type Stage = (stage: string, fields?: Record<string, unknown>) => void;

/** The mirror `createStageLog` writes to once the gateway has started it. */
let mirror: GatewayLog | undefined;

/**
 * The stage logger for one wiring: the label names the module that wired it ("agent/memory.ts"),
 * so its part before the first `/` is the scope and everything after that `/` the origin
 * ("channels/voice/session.ts" gives scope `channels`, origin `voice/session.ts`). A scope outside
 * the seven the ndjson accepts (the voice cascade) prints on the console and mirrors nothing.
 */
export function createStageLog(label: string): Stage {
  const slash = label.indexOf("/");
  const scope = slash === -1 ? label : label.slice(0, slash);
  const origin = slash === -1 ? label : label.slice(slash + 1);
  return (stage, fields = {}) => {
    console.log(`${localIso(new Date())} ${stage} ${JSON.stringify(fields)}`);
    if (!isScope(scope)) return;
    mirror?.stage(scope, origin, stage, fields);
  };
}

/** A bare 40-hex run is a git SHA (self_restart's from/to): it names a build, so the mirror keeps
 * it. The environment values are checked first — a SHA an env value carries still goes — and the
 * secret patterns still run over everything else, so keeping one leaks no secret value. */
const SHA = /\b[0-9a-f]{40}\b/g;

/** Every string inside the fields, secrets removed; numbers, booleans and null pass through. */
function scrubFields(value: unknown, envValues: readonly string[]): unknown {
  if (typeof value === "string") {
    const kept: string[] = [];
    const masked = value.replace(SHA, (sha) => {
      if (envValues.some((secret) => secret.includes(sha))) return sha;
      kept.push(sha);
      return `\u0000${kept.length - 1}\u0000`;
    });
    const scrubbed = scrubSecrets(masked, envValues);
    return kept.length === 0 ? scrubbed : scrubbed.replace(/\u0000(\d+)\u0000/g, (_, index) => kept[Number(index)]!);
  }
  if (Array.isArray(value)) return value.map((item) => scrubFields(item, envValues));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, scrubFields(item, envValues)]));
  }
  return value;
}

/** Drop ndjson files older than `KEEP_DAYS`; the day's own file is never older than that. */
export function pruneNdjson(logsDir: string, now: () => Date): void {
  let names: string[];
  try {
    names = readdirSync(logsDir);
  } catch {
    return;
  }
  const today = new Date(now().getFullYear(), now().getMonth(), now().getDate());
  for (const name of names) {
    const day = /^(?:gateway|prompts)-(\d{4}-\d{2}-\d{2})\.ndjson$/.exec(name)?.[1];
    if (day === undefined) continue;
    const file = new Date(`${day}T00:00:00`);
    if (Number.isNaN(file.getTime())) continue;
    const ageDays = Math.round((today.getTime() - file.getTime()) / 86_400_000);
    if (ageDays <= KEEP_DAYS) continue;
    try {
      unlinkSync(join(logsDir, name));
    } catch { /* a prune never stops the start */ }
  }
  // Read every kept reference before deleting snapshots; an unreadable log leaves them intact.
  try {
    const kept = new Set(readdirSync(logsDir)
      .filter((name) => /^prompts-\d{4}-\d{2}-\d{2}\.ndjson$/.test(name))
      .flatMap((name) => readFileSync(join(logsDir, name), "utf8").split("\n").filter(Boolean))
      .flatMap((line) => {
        const row = JSON.parse(line) as { hash?: string };
        return typeof row.hash === "string" ? [row.hash.slice(0, 12)] : [];
      }));
    const prompts = join(logsDir, "..", "prompts");
    for (const name of readdirSync(prompts)) {
      const hash = /^([a-f0-9]{12})\.md$/.exec(name)?.[1];
      if (hash !== undefined && !kept.has(hash)) unlinkSync(join(prompts, name));
    }
  } catch { /* a prune never stops the start */ }
}

/**
 * Copy-then-truncate (as logrotate's copytruncate): launchd opened each of the four `CONSOLE_LOGS`
 * files once at its job's spawn, so the live files are never renamed and the gateway truncates the
 * room server's files in place, as it does its own. Past the cap the file is
 * copied over its single backup `<name>.1` and emptied; lines written between the two steps may be lost.
 */
export function rotateConsoleLogs(logsDir: string): void {
  for (const name of CONSOLE_LOGS) {
    const file = join(logsDir, name);
    try {
      if (statSync(file).size <= MAX_CONSOLE_LOG_BYTES) continue;
      copyFileSync(file, `${file}.1`);
      truncateSync(file, 0);
    } catch { /* a missing file or a failed rotation never stops the gateway */ }
  }
}

/** What `startGatewayLog` returns: one ndjson line per stage call, and run-file removal on orderly exit. */
export type GatewayLog = {
  stage(scope: Scope, origin: string, stage: string, fields: Record<string, unknown>): void;
  exited(): void;
};

/**
 * Write `run-<pid>.json` as running, prune old ndjson files, and return the mirror. `head` reads
 * the checkout's HEAD; `undefined` (git cannot say) simply leaves the key out.
 */
export async function startGatewayLog(deps: {
  home: string;
  pid: number;
  now?: () => Date;
  head?: HeadReader;
  envValues?: readonly string[];
}): Promise<GatewayLog> {
  const now = deps.now ?? (() => new Date());
  const envValues = deps.envValues ?? envSecretValues();
  const logsDir = join(deps.home, "logs");
  const housekeeping = (): void => {
    rotateConsoleLogs(logsDir);
    pruneNdjson(logsDir, now);
  };
  housekeeping();
  setInterval(housekeeping, 86_400_000).unref();
  mkdirSync(logsDir, { recursive: true, mode: 0o700 });
  const head = await (deps.head ?? gitHead(process.cwd()))();
  const runFile = join(deps.home, `run-${deps.pid}.json`);
  const record: { startedAt: number; head?: string; status: string } = {
    startedAt: now().getTime(),
    ...(head === undefined ? {} : { head }),
    status: "running",
  };
  writeAtomic(runFile, JSON.stringify(record));
  const log: GatewayLog = {
    stage(scope, origin, stage, fields) {
      const at = now();
      // The task id, when the line names one, is a code-made id and is hoisted before the scrub,
      // so the post-mortem can group lines by task even though a uuid-looking run inside `fields`
      // is removed like any other key-like run.
      const taskId =
        typeof fields.taskId === "string" ? fields.taskId
        : typeof fields.task === "string" ? fields.task
        : undefined;
      const line = {
        ts: localIso(at),
        scope,
        level: "info",
        fields: scrubFields({ stage, ...fields }, envValues),
        ...(taskId === undefined ? {} : { taskId }),
        origin,
      };
      try {
        appendFileSync(join(logsDir, `gateway-${noteDate(at)}.ndjson`), `${JSON.stringify(line)}\n`);
      } catch { /* a mirrored log line never stops the gateway */ }
    },
    exited() {
      try {
        unlinkSync(runFile);
      } catch { /* last-exit.json is the record; this mirror is best effort */ }
    },
  };
  mirror = log;
  return log;
}

/**
 * Take every leftover run file, including old "exited" records, but count only those whose
 * status is not "exited" — exits no handler recorded. The lifecycle takes them at supervised start
 * so a crash is not reported again on the next start.
 */
export function takeLeftoverRuns(home: string): number {
  let running = 0;
  let names: string[];
  try {
    names = readdirSync(home);
  } catch {
    return 0;
  }
  for (const name of names) {
    if (/^run-\d+\.json$/.test(name) === false) continue;
    const path = join(home, name);
    let status: unknown;
    try {
      status = (JSON.parse(readFileSync(path, "utf8")) as { status?: unknown }).status;
    } catch { /* a file that does not read cannot say it exited */ }
    if (status !== "exited") running++;
    try {
      unlinkSync(path);
    } catch { /* already gone: nothing left to take */ }
  }
  return running;
}
