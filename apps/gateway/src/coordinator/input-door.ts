// The input door (k-input-1, k-taps-1, `docs/arch/input-door.md`): a program on this Mac gives the
// agent one input in its own conversation `self`. `post` checks the name, the length, an optional
// caller idempotency `key` and an optional debounce `settleMs` window, writes one `self_input` row
// of `via: "input"` through the notifier, and announces it so delivery takes it to a turn. The row
// states facts only (who, when, what the program sent); what it means is the agent's. A refusal
// writes nothing. Callers: `channels/page/input-routes.ts` (the loopback `/input` route),
// `ops/event-taps.ts`, built in `wiring/channels.ts`, and the tests.

import { createHash } from "node:crypto";
import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import type { Stage } from "../ops/log";
import { localStamp, selfInputRow } from "../ops/wake";
import type { Notifier } from "../reach/notify";
import type { Notification } from "../types";
import { NOTE_CHARS } from "./post-note";

/** The longest input a call may write, in characters: the same as a note. */
export const INPUT_CHARS = NOTE_CHARS;

/** Upper bound on a debounce settle window in milliseconds. */
export const MAX_SETTLE_MS = 30_000;

/** Maximum distinct idempotency keys cached in process memory alongside SQLite persistence. */
const SEEN_KEY_CAP = 512;

export type InputPostOptions = {
  /** Optional caller idempotency key (`1..80` of ASCII letters, digits, `.`, `_`, `:`, `-`). */
  key?: string;
  /** Optional debounce window in ms (`0..30000`) coalescing bursts from the same `from`. */
  settleMs?: number;
  /** Internal provenance: `"tap"` for built-in host event taps (`ops/event-taps.ts`), `"input"` (default) for `homeagent input` / `/input`. */
  origin?: "input" | "tap";
};

export type InputPostAnswer = {
  ok: boolean;
  text: string;
  deduplicated?: boolean;
  buffered?: boolean;
};

/** The door's answer: `post` queues or coalesces one input, `flush` drains active debounce timers. */
export type InputDoor = {
  post(from: string, text: string, options?: InputPostOptions): Promise<InputPostAnswer>;
  flush?(): Promise<void>;
};

export type InputDoorDeps = {
  notifier: Pick<Notifier, "enqueue">;
  /** Optional SQLite store for cross-restart idempotency lookup on deterministic notification ids. */
  database?: Pick<SqliteDatabase, "get">;
  /** The announce hook (`controller.announce`): delivery takes the new row. */
  announce(notification: Notification): void | Promise<unknown>;
  now(): number;
  timeZone: string;
  onStage: Stage;
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
};

/** Valid program identifier: 1..40 lowercase letters, digits, `.`, `_` or `-`, starting alphanumeric; never empty or containing spaces/slashes. */
const FROM = /^[a-z0-9][a-z0-9._-]{0,39}$/;

/** Valid caller idempotency key: 1..80 ASCII letters, digits, `.`, `_`, `:` or `-`; never whitespace or control characters. */
const KEY_PATTERN = /^[A-Za-z0-9._:-]{1,80}$/;

/** Deterministic notification row id for a keyed input so SQLite rejects replays across restarts. */
export function inputRowId(from: string, key: string): string {
  const digest = createHash("sha256").update(`${from}\0${key}`).digest("hex").slice(0, 24);
  return `input-${from}-${digest}`;
}

type PendingBatch = {
  lines: string[];
  firstKey?: string;
  keys: Set<string>;
  origin: "input" | "tap";
  timer: unknown;
};

export function createInputDoor(deps: InputDoorDeps): InputDoor & { flush(): Promise<void> } {
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const seenIds = new Set<string>();
  const seenOrder: string[] = [];
  const batches = new Map<string, PendingBatch>();
  const inFlight = new Set<Promise<void>>();

  const rememberId = (id: string) => {
    if (seenIds.has(id)) return;
    seenIds.add(id);
    seenOrder.push(id);
    if (seenOrder.length > SEEN_KEY_CAP) seenIds.delete(seenOrder.shift()!);
  };

  const hasId = async (id: string): Promise<boolean> => {
    if (seenIds.has(id)) return true;
    for (const batch of batches.values()) {
      if (batch.keys.has(id)) return true;
    }
    if (deps.database === undefined) return false;
    const row = await deps.database.get<{ id: string }>("SELECT id FROM ha_notifications WHERE id = ?", id);
    if (row !== undefined) rememberId(id);
    return row !== undefined;
  };

  const emitRow = async (
    from: string,
    bodyText: string,
    explicitId?: string,
    origin: "input" | "tap" = "input",
  ): Promise<void> => {
    const at = deps.now();
    const capped = bodyText.length <= INPUT_CHARS ? bodyText : `${bodyText.slice(0, INPUT_CHARS - 1)}…`;
    const rowText = origin === "tap"
      ? `[tap ${from}] Observed on this Mac by host tap ${from}, ${localStamp(at, deps.timeZone)}:\n${capped}`
      : `[input ${from}] A program on this Mac sent this through \`homeagent input\`, ${localStamp(at, deps.timeZone)}:\n${capped}`;
    const base = selfInputRow(`input:${crypto.randomUUID()}`, "input", rowText);
    const notification = explicitId === undefined ? base : { ...base, id: explicitId };
    if (explicitId !== undefined) rememberId(explicitId);
    const row = await deps.notifier.enqueue(notification);
    await deps.announce(row);
    deps.onStage("input_posted", { from, row: row.id, chars: capped.length });
  };

  const flushFrom = (from: string): Promise<void> => {
    const batch = batches.get(from);
    if (batch === undefined) return Promise.resolve();
    batches.delete(from);
    clearTimer(batch.timer);
    for (const id of batch.keys) rememberId(id);
    const joined = batch.lines.join("\n");
    const task = emitRow(from, joined, batch.firstKey, batch.origin).finally(() => inFlight.delete(task));
    inFlight.add(task);
    return task;
  };

  return {
    async post(from, text, options) {
      if (!FROM.test(from)) {
        return { ok: false, text: 'refused: from must be 1 to 40 characters of a-z, 0-9, ".", "_" or "-", and start with a letter or a digit.' };
      }
      if (text.trim() === "") return { ok: false, text: "refused: text is empty." };
      if (text.length > INPUT_CHARS) {
        return { ok: false, text: `refused: text is ${text.length} characters; the most is ${INPUT_CHARS}.` };
      }
      const key = options?.key;
      if (key !== undefined && !KEY_PATTERN.test(key)) {
        return { ok: false, text: 'refused: key must be 1 to 80 characters of letters, digits, ".", "_", ":" or "-".' };
      }
      const settleMs = options?.settleMs;
      if (settleMs !== undefined && (!Number.isInteger(settleMs) || settleMs < 0 || settleMs > MAX_SETTLE_MS)) {
        return { ok: false, text: `refused: settleMs must be an integer from 0 to ${MAX_SETTLE_MS}.` };
      }
      const detId = key === undefined ? undefined : inputRowId(from, key);
      if (detId !== undefined && await hasId(detId)) {
        deps.onStage("input_deduplicated", { from, id: detId });
        return { ok: true, deduplicated: true, text: "applied: duplicate input ignored." };
      }
      const origin = options?.origin ?? "input";
      if (settleMs !== undefined && settleMs > 0) {
        const existing = batches.get(from);
        if (existing !== undefined) {
          clearTimer(existing.timer);
          existing.lines.push(text);
          if (detId !== undefined) existing.keys.add(detId);
          existing.timer = setTimer(() => { void flushFrom(from); }, settleMs);
        } else {
          const keys = new Set<string>();
          if (detId !== undefined) keys.add(detId);
          const timer = setTimer(() => { void flushFrom(from); }, settleMs);
          batches.set(from, { lines: [text], ...(detId === undefined ? {} : { firstKey: detId }), keys, origin, timer });
        }
        return { ok: true, buffered: true, text: "applied: the input is buffered for self." };
      }
      await emitRow(from, text, detId, origin);
      return { ok: true, text: "applied: the input is queued for self." };
    },
    async flush() {
      for (const from of [...batches.keys()]) {
        await flushFrom(from);
      }
      await Promise.all([...inFlight]);
    },
  };
}
