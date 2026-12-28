// The `/verdicts` answer's fixed lines (s-sbx-5); the task id, the counts and the stored rows
// come from code. Callers: channels/telegram/telegram-verdicts.ts.
import type { Lang } from "../voice/host-lines";

export const VERDICT_LINES: Record<
  Lang,
  {
    title(task: string, count: number): string;
    row(seq: number, verdict: string, layer: string, tool: string, action: string, reason: string): string;
    none(task: string): string;
    empty: string;
    unknown(task: string): string;
  }
> = {
  zh: {
    title: (task, count) => `审批记录 ${task}（${count} 条，最新在前）`,
    row: (seq, verdict, layer, tool, action, reason) =>
      `#${seq} ${verdict} ${layer} ${tool} ${action}${reason === "" ? "" : ` · ${reason}`}`,
    none: (task) => `任务 ${task} 没有审批记录。`,
    empty: "还没有审批记录。",
    unknown: (task) => `没有这个任务：${task}。`,
  },
  en: {
    title: (task, count) => `Verdicts ${task} (${count}, newest first)`,
    row: (seq, verdict, layer, tool, action, reason) =>
      `#${seq} ${verdict} ${layer} ${tool} ${action}${reason === "" ? "" : ` · ${reason}`}`,
    none: (task) => `No verdicts for task ${task}.`,
    empty: "No verdicts yet.",
    unknown: (task) => `Unknown task ${task}.`,
  },
};
