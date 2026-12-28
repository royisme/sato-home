// The page's calls that add and rename a space (k-pagespace-1, k-spaceid-1). A space is a thread (`docs/arch/spaces.md`),
// so the owner's name takes the same `threads.open` call a Telegram topic and `post_note` make: `apply`, after the
// transaction resolved, indexes the row and tells the listener of `openedThrough`, and the Telegram channel then makes
// the space's topic as it does for every opened thread (k-tgopen-1). A space has an id and a name (k-spaceid-1): its key
// is built from its row id, so a rename changes the row's name and nothing that names the space by its key. The rename
// moves the space's file (`moveThreadFile`), keeps its folder, gives `self` one input of facts, and its `apply` tells
// the listener of `renamedThrough`, through which the Telegram channel renames the topic. This module does nothing for
// Telegram itself. The host checks the name against the thread name rule and keeps the address; it never decides that
// a space is needed, what goes into one, or what the agent does after a rename. No folder is made here: `workDirOf`
// makes it at the space's first turn or task, as for every thread. No delete: it waits for the owner.
//
// Callers: `channels/page/conversations.ts`'s door, from two route branches. A test passes an in-memory database with
// the migrations, the real `threads` and notifier, a temp persona directory and a recording announce hook and stage.

import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { moveThreadFile } from "../../agent/memory-write";
import type { ThreadConv } from "../../coordinator/journal";
import { threadName, type Threads } from "../../coordinator/threads";
import type { Stage } from "../../ops/log";
import { selfInputRow } from "../../ops/wake";
import type { Notifier } from "../../reach/notify";
import type { Notification } from "../../types";

/**
 * The answer: the new space's conversation, or the status and the one line the page shows — `400` when the name breaks
 * the rule, `409` when a space of that name is already open (`k-pagespace-1`).
 */
export type SpaceAnswer = { conv: ThreadConv } | { status: 400 | 409; refused: string };

/**
 * Opens the space the owner named, or refuses with the reason. A name in use is found by the name index. `open` inserts
 * the row in the transaction and `apply` lands it in the index after the commit, so a rolled-back insert leaves no space
 * (`coordinator/threads.ts`).
 */
export async function createSpace(
  deps: { threads: Pick<Threads, "open" | "keyOf">; database: SqliteDatabase },
  text: string,
): Promise<SpaceAnswer> {
  const checked = threadName(text);
  if ("refused" in checked) return { status: 400, refused: checked.refused };
  if (deps.threads.keyOf(checked.name) !== undefined) return { status: 409, refused: `a space named ${checked.name} exists` };
  const opening = await deps.database.transaction((tx) => deps.threads.open(checked.name, tx));
  opening.apply();
  return { conv: opening.conv };
}

/** What a rename needs beside the threads and the database: the persona directory, the input door's writer and the stage. */
export type RenameDeps = {
  personaDir: string;
  notifier: Pick<Notifier, "enqueue">;
  /** The announce hook (`controller.announce`): delivery takes the `self` row. */
  announce(notification: Notification): void | Promise<unknown>;
  onStage: Stage;
};

/** The answer of a rename: the space's name now, or the status and the one line the page shows. */
export type RenameAnswer = { status: 200; name: string } | { status: 400 | 409 | 500; refused: string };

/**
 * Renames a space of the list (k-spaceid-1): `400` for a `conv` that is no space of the list or a name the rule breaks,
 * `409` for a name another space has, `200` with no change for its own name. The row's name and the `self` input commit in
 * one transaction whose last step moves the file, so a failure leaves the old name in the table and in the file (`500`
 * with the reason). After the commit the index takes the new name and tells the Telegram channel, and the row is announced.
 */
export async function renameSpace(
  deps: RenameDeps & { threads: Pick<Threads, "has" | "keyOf" | "nameOf" | "rename">; database: SqliteDatabase },
  conv: string,
  text: string,
): Promise<RenameAnswer> {
  const old = deps.threads.nameOf(conv);
  if (!deps.threads.has(conv) || old === undefined) return { status: 400, refused: `${conv} is not a space of the list` };
  const checked = threadName(text);
  if ("refused" in checked) return { status: 400, refused: checked.refused };
  const name = checked.name;
  if (name === old) return { status: 200, name };
  if (deps.threads.keyOf(name) !== undefined) return { status: 409, refused: `a space named ${name} exists` };
  const fact = `The owner renamed your space thread:${old} to thread:${name} on the page. Its lines, members, model and folder stay; a note to thread:${old} would open a new space.`;
  let done: { apply(): void; row: Notification };
  try {
    done = await deps.database.transaction(async (tx) => {
      const { apply } = await deps.threads.rename(conv, name, tx);
      const row = await deps.notifier.enqueue(selfInputRow(`self:rename:${conv}`, "wake", fact), tx);
      moveThreadFile(deps.personaDir, old, name);
      return { apply, row };
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    deps.onStage("space_rename", { id: conv, from: old, to: name, status: "failed", message });
    return { status: 500, refused: `the rename failed: ${message}` };
  }
  done.apply();
  deps.onStage("space_rename", { id: conv, from: old, to: name, status: "renamed" });
  await deps.announce(done.row);
  return { status: 200, name };
}
