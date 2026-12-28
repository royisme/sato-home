// A build that cannot start tells the owner once (s-boot-1): `main.ts` loads the app only inside
// a try, so a module that fails to load — or a `run()` that rejects before it listens — lands
// here instead of dying with no handler alive. launchd's KeepAlive would restart that broken
// HEAD again and again, and the crash-loop guard never runs because the process leaves before it
// is wired. The failure is written to `~/.homeagent/boot-failure.json`, and one Telegram text
// goes out only when the build's HEAD and the hash of the first stack line differ from the stored
// pair, so a crash loop sends one text per distinct failure. The next good start
// (ops/lifecycle.ts) deletes the file and names the message in the restart line — the backstop
// for when even this text cannot go out.
//
// This module must load when the app cannot, so its top-level imports are node built-ins only;
// resolveEnv, the lines and the Telegram channel are reached by dynamic imports inside a try.
// Git, the clock, the phone and the exit are seams: no test reaches a repository or Telegram.

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** What one failed start recorded. */
export type BootFailure = { head: string; hash: string; at: number; message: string };

/** `~/.homeagent`, or HOMEAGENT_HOME — the home `config/store.ts` computes, read without importing it. */
const homeOf = (): string => {
  const value = process.env.HOMEAGENT_HOME;
  return value === undefined || value === "" ? join(homedir(), ".homeagent") : value;
};

/** The checkout's HEAD; undefined when git cannot say. The same one command `ops/self-restart.ts` runs. */
async function gitHead(): Promise<string | undefined> {
  const child = Bun.spawn(["git", "rev-parse", "HEAD"], { stdout: "pipe", stderr: "ignore" });
  const out = await new Response(child.stdout).text();
  return (await child.exited) === 0 ? out.trim() : undefined;
}

/**
 * The one text, through the gateway's own lines and channel. Everything from the app is loaded
 * here, inside the try: a broken build is exactly why this runs, and a load or send failure is
 * quiet — the file is written either way, and the next good start names the message.
 */
const sendTelegram = async (message: string): Promise<void> => {
  try {
    const [{ config }, { SELF_LINES }, { resolveEnv }, { createTelegram, parseAllowedChats }] = await Promise.all([
      import("../config"),
      import("../reach/self-lines"),
      import("../config/env-store"),
      import("../channels/telegram/telegram"),
    ]);
    const env = resolveEnv();
    await createTelegram({
      token: env.TELEGRAM_BOT_TOKEN,
      allowedChats: parseAllowedChats(env.TELEGRAM_CHAT_ID),
    })?.send(SELF_LINES[config.language].didNotStart(message));
  } catch { /* quiet on purpose: the file keeps the failure for the next good start */ }
};

/** The stored failure; a missing or corrupt file has none. */
export function readBootFailure(home: string): BootFailure | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(home, "boot-failure.json"), "utf8"));
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const { head, hash, at, message } = parsed as Partial<BootFailure>;
    if (typeof head !== "string" || typeof hash !== "string" || typeof at !== "number" || typeof message !== "string") {
      return undefined;
    }
    return { head, hash, at, message };
  } catch {
    return undefined;
  }
}

/**
 * The next good start: read the message and delete the file in one step, so a failure is named
 * exactly once, in the restart line (ops/lifecycle.ts).
 */
export function takeBootFailure(home: string): string | undefined {
  const failure = readBootFailure(home);
  if (failure !== undefined) rmSync(join(home, "boot-failure.json"));
  return failure?.message;
}

/**
 * One failed start: record it, tell the owner once per distinct (head, first stack line) pair,
 * then leave with 1 so launchd starts the next build. The file is written before the send, so a
 * send that fails changes nothing.
 */
export async function reportBootFailure(
  error: unknown,
  deps: {
    home?: string;
    /** The checkout's HEAD; a fake in tests, one `git rev-parse` by default. */
    head?: () => Promise<string | undefined>;
    now?: () => number;
    /** The phone; the default loads the lines and the channel dynamically. */
    send?: (message: string) => Promise<unknown>;
    exit?: (code: number) => void;
  } = {},
): Promise<void> {
  const home = deps.home ?? homeOf();
  const message = error instanceof Error ? error.message : String(error);
  const stackLine = (error instanceof Error ? error.stack ?? "" : "").split("\n").find((line) => line.trim().startsWith("at "));
  const failure: BootFailure = {
    head: (await (deps.head ?? gitHead)()) ?? "",
    hash: createHash("sha256").update(stackLine ?? message).digest("hex"),
    at: (deps.now ?? Date.now)(),
    message,
  };
  const stored = readBootFailure(home);
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "boot-failure.json"), `${JSON.stringify(failure, null, 2)}\n`, { mode: 0o600 });
  if (failure.head !== stored?.head || failure.hash !== stored?.hash) {
    try {
      await (deps.send ?? sendTelegram)(message);
    } catch { /* the file is written; the next good start names the message */ }
  }
  (deps.exit ?? ((code: number) => process.exit(code)))(1);
}
