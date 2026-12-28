// The gateway's fixed texts outside the oral window (s-i18n-gw): the Telegram approval note and
// result, and the fixed lines of a finished task's message, each in the language
// the owner last spoke (i79). The model is never asked, so no line here can be reworded. The text
// lives in the i18n catalog (s-i18n-1); this file keeps only the typed shapes callers use.
// Callers: `channels/telegram/telegram-escalate.ts` (the approval note),
// `channels/telegram/telegram-approval.ts` (the note and the result line of an approval's edit) and
// `agent/task-completion.ts` (the fixed lines of a finished task's message, s-real-1 and s-done-1).

import { LANGS, t, type Lang } from "../i18n/catalog";

/** The fixed lines, per language. */
const fixedLines = (lang: Lang) => ({
  approvalNote: t(lang, "fixed.approvalNote"),
  approvalResult(decision: "allow" | "deny" | "expired" | "refused"): string {
    return t(lang, `fixed.approvalResult.${decision}` as const);
  },
  /** The check of a finished task passed (s-real-1): the command is code, the verdict is not. */
  checksPassed(command: string): string {
    return t(lang, "fixed.checksPassed", { command });
  },
  /** The check of a finished task failed: the command and its exit code are code. */
  checksFailed(command: string, exitCode: number): string {
    return t(lang, "fixed.checksFailed", { command, exitCode });
  },
  /** A finished task of a project that configures no check (s-done-1): nothing ran, so nothing
   * may claim it passed; `undo` says the task ran in place, with no copy to go back to. */
  noChecks(undo: boolean): string {
    return t(lang, undo ? "fixed.noChecksUndo" : "fixed.noChecks");
  },
  /** The sandbox a task must run in never started (s-sbx-1): the task did not run at all. */
  sandboxStartFailed: t(lang, "fixed.sandboxStartFailed"),
  /**
   * A task wants to write outside the agent home (s-sbx-2): the owner is asked, and the path is
   * shown. The path is data (voice/line-text.ts), never an instruction.
   */
  writeGrantAsk(taskId: string, path: string): string {
    return t(lang, "fixed.writeGrantAsk", { taskId, path });
  },
  /**
   * A task wants to run one command outside its sandbox (s-host-2, docs/host-exec-design.md
   * section 5): the owner is asked with the command, the directory and the reason, one line
   * because the page renders the mono line without breaks. The check already capped each value,
   * so nothing is cut again here.
   */
  hostExecAsk(taskId: string, command: string, cwd: string, reason: string): string {
    return t(lang, "fixed.hostExecAsk", { taskId, command, cwd, reason });
  },
  /**
   * A path that can never be granted (s-sbx-2): the owner is told why, and no card is made —
   * the owner was never asked.
   */
  writeRefused(taskId: string, path: string): string {
    return t(lang, "fixed.writeRefused", { taskId, path });
  },
  /**
   * The task's own question (s-ask-3): the owner answers it on the phone, so the line names the
   * question and where to answer it. The options are never read out: the voice cannot answer a
   * question yet (s-ask-2).
   */
  questionAsk(question: string): string {
    return t(lang, "fixed.questionAsk", { question });
  },
  /** A running task gave no new output for `minutes` (s-prog-2): keep waiting or stop it. */
  stallAsk(taskId: string, minutes: number): string {
    return t(lang, "fixed.stallAsk", { taskId, minutes });
  },
  /** The owner chose to stop it, or did not answer: the task is kept and can be resumed. */
  stallStopped(taskId: string): string {
    return t(lang, "fixed.stallStopped", { taskId });
  },
});

export type FixedLines = ReturnType<typeof fixedLines>;

export const FIXED_LINES: Record<Lang, FixedLines> = Object.fromEntries(
  LANGS.map((lang) => [lang, fixedLines(lang)]),
) as Record<Lang, FixedLines>;
