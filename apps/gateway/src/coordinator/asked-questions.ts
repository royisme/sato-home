// The questions each controller turn may answer (evo-p1-fix): bound when the owner's words or a wake
// arrive, never when the model runs, so a queued turn, a retry or a think wake cannot reach a question
// raised since. A binding that cannot be confirmed is empty, and `answer_task` then refuses.
// Caller: `coordinator/intake.ts`; `thinkRowId` also names the think row in `wiring/controller.ts`, and
// `coordinator/delivery.ts` reads the numbers back.
// Without a `read` nothing is bound and each turn reads for itself (tests with a scripted turn).

import type { QuestionSnapshots } from "../agent/task-commands";

const THINK = "think-";

/** Bounds orphan bindings whose notification never ran a wake (merged, expired or failed to enqueue). */
export const MAX_CACHED_ROWS = 512;

/** The notification row that carries an owner message's words to the brain. */
export const thinkRowId = (seq: number): string => `${THINK}${seq}`;

/** The reverse of `thinkRowId` over a set of rows: the highest number of an owner message they carry; undefined when none is a think row (k-oldanswer-1). */
export const newestThinkSeq = (rowIds: Iterable<string>): number | undefined => {
  const seqs = [...rowIds].filter((id) => id.startsWith(THINK)).map((id) => Number(id.slice(THINK.length)));
  return seqs.length === 0 ? undefined : Math.max(...seqs);
};

const none = (): Promise<QuestionSnapshots> => Promise.resolve(new Map());

export function createAskedQuestions(
  read: (() => Promise<QuestionSnapshots>) | undefined,
  onStage?: (stage: string) => void,
) {
  const rows = new Map<string, Promise<QuestionSnapshots>>();
  const remember = (id: string, snapshot: Promise<QuestionSnapshots>): void => {
    if (rows.has(id)) return;
    rows.set(id, snapshot);
    while (rows.size > MAX_CACHED_ROWS) {
      const oldest = rows.keys().next().value;
      if (oldest === undefined) break;
      rows.delete(oldest);
    }
  };
  const now = (open: () => Promise<QuestionSnapshots>) => open().catch(() => {
    onStage?.("open_questions_failed");
    return none();
  });
  return {
    /** An owner message's binding; call it before any wait. A recovered message has none to confirm. */
    owner: (recovered: boolean) => (read === undefined ? undefined : recovered ? none() : now(read)),
    /** The think row of an owner message carries that message's binding. */
    think(seq: number, asked: Promise<QuestionSnapshots> | undefined): void {
      if (asked !== undefined) remember(thinkRowId(seq), asked);
    },
    /** A row binds when it first arrives; a think row no owner turn bound (a restart) binds nothing. */
    arrived(rowIds: string[]): void {
      if (read === undefined) return;
      for (const id of rowIds) remember(id, id.startsWith(THINK) ? none() : now(read));
    },
    /** A wake turn answers what every think row's words met, or with none, what every row met. */
    wake(rowIds: string[]): Promise<QuestionSnapshots> | undefined {
      if (read === undefined) return undefined;
      const thought = rowIds.filter((id) => id.startsWith(THINK));
      return Promise.all((thought.length > 0 ? thought : rowIds).map((id) => rows.get(id) ?? none()))
        .then(([first = new Map(), ...rest]) => new Map([...first].filter(([task, question]) =>
          rest.every((other) => other.get(task)?.requestId === question.requestId))));
    },
    /** Releases bindings once a wake turn settles or fails to enqueue, keeping memory bounded. */
    forget(rowIds: readonly string[]): void {
      for (const id of rowIds) rows.delete(id);
    },
  };
}
