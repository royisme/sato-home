// The held-command guard (k-heldcmd-1, design P7 and Guards row): owns `ha_held_commands` so an
// ambiguous `cancel_task` or `steer_task` in an owner turn with >= 2 active tasks is held behind
// numbered candidates, chosen by a later owner turn, and run only on confirmation in an owner turn
// after the choice.
//
// Callers: `agent/tools.ts` (`hold`, `choose`, `confirm`) and `run.ts` (wiring with the SQLite
// database and host clock). A test passes a temp SQLite database and scripted clock.

import type { SqliteDatabase, SqliteExecutor } from "@earendil-works/pi-durable/storage/sqlite";
import { journalIn, type CommandRef } from "./task-commands";
import { TERMINAL_SQL, titleOf } from "./task-model";

/** Maximum characters of the held steer instruction echoed in the `choose_task` receipt (k-heldcmd-1). */
const STEER_INSTRUCTION_CUT = 200;

export type HeldVerb = "cancel" | "steer";
export type CancelArgs = { reason: string };
export type SteerArgs = { instruction: string; mode: "append" | "interrupt" };
export type HeldArgs<V extends HeldVerb = HeldVerb> = V extends "cancel" ? CancelArgs : SteerArgs;
export type HeldCandidate = { task: string; title: string };

export type ConfirmResult =
  | { fact: string }
  | { run: { verb: "cancel"; task: string; args: CancelArgs; revision: number } }
  | { run: { verb: "steer"; task: string; args: SteerArgs; revision: number } };

export type HeldCommands = {
  hold<V extends HeldVerb>(command: CommandRef, verb: V, taskId: string, args: HeldArgs<V>): Promise<string | undefined>;
  choose(command: CommandRef, number: number): Promise<string>;
  confirm(command: CommandRef, yes: boolean): Promise<ConfirmResult>;
};

type StoredRow = {
  verb: string;
  args: string;
  candidates: string;
  offered_seq: number;
  chosen: number | null;
  chosen_seq: number | null;
};

/** Extracts the trigger `ha_events.seq` before the colon of `<trigger seq>:<call number>`. */
const triggerSeqOf = (command: CommandRef): number | undefined => {
  const colon = command.id.indexOf(":");
  if (colon <= 0) return undefined;
  const raw = command.id.slice(0, colon);
  return /^\d+$/.test(raw) ? Number(raw) : undefined;
};

const parseObject = (raw: string): Record<string, unknown> => {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
};

const formatCandidates = (candidates: readonly HeldCandidate[]): string =>
  candidates.map((candidate, index) => `${index + 1} = task ${candidate.task} "${candidate.title}"`).join("; ");

/**
 * The owner's message a turn answers: its `owner_said` row's seq and `replyTask`, or undefined for a
 * turn that is not the owner's. A brain turn on voice (k-mind-1) is woken by a `wake` row; when its
 * rows include think notifications it is the owner's, and its trigger is the newest `owner_said` row
 * they name (`think:<seq>`), so the order rules compare the owner's own seqs.
 */
const readTrigger = async (
  tx: SqliteExecutor,
  seq: number | undefined,
): Promise<{ seq: number; replyTask?: string } | undefined> => {
  if (seq === undefined) return undefined;
  const row = await tx.get<{ kind: string; payload: string }>(
    "SELECT kind, payload FROM ha_events WHERE seq = ?",
    seq,
  );
  if (row?.kind === "wake") {
    const owner = await tx.get<{ seq: number | null }>(
      `SELECT MAX(CAST(substr(n.task, length('think:') + 1) AS INTEGER)) AS seq
         FROM ha_notifications n JOIN json_each(?) r ON n.id = r.value
        WHERE n.kind = 'think'`,
      JSON.stringify(parseObject(row.payload).rows ?? []),
    );
    return owner?.seq === null || owner?.seq === undefined ? undefined : readTrigger(tx, owner.seq);
  }
  if (row?.kind !== "owner_said") return undefined;
  const payload = parseObject(row.payload);
  return typeof payload.replyTask === "string" ? { seq, replyTask: payload.replyTask } : { seq };
};

const parseCancelArgs = (raw: string): CancelArgs => {
  const parsed = parseObject(raw);
  return { reason: typeof parsed.reason === "string" ? parsed.reason : "" };
};

const parseSteerArgs = (raw: string): SteerArgs => {
  const parsed = parseObject(raw);
  return {
    instruction: typeof parsed.instruction === "string" ? parsed.instruction : "",
    mode: parsed.mode === "interrupt" ? "interrupt" : "append",
  };
};

const describeAction = (verb: string, argsRaw: string): string => {
  if (verb === "cancel") return `cancel (reason: "${parseCancelArgs(argsRaw).reason}")`;
  const steer = parseSteerArgs(argsRaw);
  return `steer (${steer.mode}): "${steer.instruction.slice(0, STEER_INSTRUCTION_CUT)}"`;
};

/** Whether a command is held in the conversation: only the brain has the tools that choose and confirm it (k-jev-1). */
export const hasHeldCommand = async (database: SqliteDatabase, conv: string): Promise<boolean> =>
  (await database.get("SELECT 1 AS held FROM ha_held_commands WHERE conv = ?", conv)) !== undefined;

export function createHeldCommands(deps: { database: SqliteDatabase; now?: () => number }): HeldCommands {
  const now = deps.now ?? Date.now;

  return {
    async hold(command, verb, taskId, args) {
      return deps.database.transaction(async (tx) => {
        const trigger = await readTrigger(tx, triggerSeqOf(command));
        if (trigger === undefined || trigger.replyTask === taskId) return undefined;

        const rows = await tx.all<{ id: string; title: string | null; objective: string }>(
          `SELECT id, title, objective FROM ha_tasks WHERE state NOT IN (${TERMINAL_SQL}) ORDER BY created_at, id`,
        );
        if (rows.length < 2) return undefined;

        const candidates: HeldCandidate[] = rows.map((row) => ({ task: row.id, title: titleOf(row) }));
        const list = formatCandidates(candidates);
        const fact =
          `refused: ${candidates.length} tasks are active and the owner's message names none of them for certain, ` +
          `so the ${verb} was not sent. It is held with these numbers: ${list}. ` +
          `It runs only when the owner says a number in a later message (choose_task) and confirms it in a message after that (confirm_task).`;
        await tx.run(
          "INSERT OR REPLACE INTO ha_held_commands (conv, verb, args, candidates, offered_seq, chosen, chosen_seq) VALUES (?, ?, ?, ?, ?, NULL, NULL)",
          command.conv,
          verb,
          JSON.stringify(args),
          JSON.stringify(candidates),
          trigger.seq,
        );
        await journalIn(tx, command, verb, undefined, fact, now());
        return fact;
      });
    },

    async choose(command, number) {
      const row = await deps.database.get<StoredRow>(
        "SELECT verb, args, candidates, offered_seq, chosen, chosen_seq FROM ha_held_commands WHERE conv = ?",
        command.conv,
      );
      if (row === undefined) return "refused: no command is held in this conversation.";

      const trigger = await readTrigger(deps.database, triggerSeqOf(command));
      if (trigger === undefined || trigger.seq <= row.offered_seq) {
        return "refused: a number counts only from an owner message after the one that held the command; nothing changed.";
      }

      const candidates = JSON.parse(row.candidates) as HeldCandidate[];
      const candidate = Number.isInteger(number) && number >= 1 ? candidates[number - 1] : undefined;
      if (candidate === undefined) {
        return `refused: there is no candidate ${number}; the candidates are ${formatCandidates(candidates)}.`;
      }

      await deps.database.run(
        "UPDATE ha_held_commands SET chosen = ?, chosen_seq = ? WHERE conv = ?",
        number,
        trigger.seq,
        command.conv,
      );
      const what = describeAction(row.verb, row.args);
      return `held: candidate ${number} is task ${candidate.task} "${candidate.title}". The ${what} runs on it only when the owner confirms in a later message (confirm_task). Nothing has run.`;
    },

    async confirm(command, yes) {
      return deps.database.transaction(async (tx): Promise<ConfirmResult> => {
        const row = await tx.get<StoredRow>(
          "SELECT verb, args, candidates, offered_seq, chosen, chosen_seq FROM ha_held_commands WHERE conv = ?",
          command.conv,
        );
        if (row === undefined || row.chosen === null || row.chosen_seq === null) {
          return { fact: "refused: no choice waits for confirmation in this conversation." };
        }

        const trigger = await readTrigger(tx, triggerSeqOf(command));
        if (trigger === undefined || trigger.seq <= row.chosen_seq) {
          return { fact: "refused: a confirmation counts only from an owner message after the one with the number; nothing ran." };
        }

        const candidates = JSON.parse(row.candidates) as HeldCandidate[];
        const candidate = candidates[row.chosen - 1];
        if (candidate === undefined) {
          return { fact: "refused: no choice waits for confirmation in this conversation." };
        }

        if (!yes) {
          await tx.run("UPDATE ha_held_commands SET chosen = NULL, chosen_seq = NULL WHERE conv = ?", command.conv);
          return { fact: `dropped: nothing ran; the ${row.verb} is still held: ${formatCandidates(candidates)}.` };
        }

        await tx.run("DELETE FROM ha_held_commands WHERE conv = ?", command.conv);
        const taskRow = await tx.get<{ revision: number }>("SELECT revision FROM ha_tasks WHERE id = ?", candidate.task);
        const revision = taskRow?.revision ?? 0;
        if (row.verb === "cancel") {
          return { run: { verb: "cancel", task: candidate.task, args: parseCancelArgs(row.args), revision } };
        }
        return { run: { verb: "steer", task: candidate.task, args: parseSteerArgs(row.args), revision } };
      });
    },
  };
}
