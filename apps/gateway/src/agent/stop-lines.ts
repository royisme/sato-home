// The fixed words of the stop card (s-prog-3): the message for a task the host stopped, the one
// sentence a continued task is resumed with, and the card's buttons, in the owner's language. Code
// fills every field from facts (the row, the event log, the disk); the model writes none of it.

import type { Lang } from "../voice/host-lines";
import type { DiskFacts } from "./stop-card";

export type StopWhy = "stall" | "cap";

/** Bytes as the owner reads a size. */
const sizeOf = (bytes: number): string =>
  bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;

export type StopFacts = {
  title: string;
  minutes: number;
  toolCalls: number;
  lastTool: string | undefined;
  disk: DiskFacts;
  why: StopWhy;
};

export const STOP_LINES: Record<
  Lang,
  {
    card(facts: StopFacts): string;
    /** The first-prompt sentence of a resumed task: where the command was stopped, check the disk first. */
    sentence(why: StopWhy, commands: string[]): string;
    continueButton: string;
    giveUpButton: string;
    continuing: string;
    /** The toast a give-up tap is answered with (s-card-1). */
    gaveUp: string;
    expired: string;
  }
> = {
  zh: {
    card: (f) => {
      const disk =
        f.disk.kind === "unavailable"
          ? "读取不到"
          : f.disk.kind === "git"
          ? f.disk.changed === 0
            ? "git 没有改动"
            : `git 有 ${f.disk.changed} 处改动：${f.disk.first.join("；")}`
          : f.disk.count === 0
            ? "目录里没有新文件"
            : `目录里有 ${f.disk.count} 个新文件，共 ${sizeOf(f.disk.bytes)}，最新是 ${f.disk.newest}`;
      return [
        `任务「${f.title}」已停下：${f.why === "stall" ? "长时间没有新输出" : "超过了时间上限"}。`,
        `进度：已调用 ${f.toolCalls} 次工具${f.lastTool === undefined ? "" : `，最后一次是 ${f.lastTool}`}。`,
        `已运行 ${f.minutes} 分钟。`,
        `磁盘：${disk}。`,
      ].join("\n");
    },
    sentence: (why, commands) =>
      `主机已停掉任务（${why === "stall" ? "长时间没有新输出" : "超过了时间上限"}）。` +
      (commands.length === 0 ? "" : `被停掉的命令：${commands.join("、")}。`) +
      "它的部分结果可能已经在磁盘上：先查看任务目录里已有的内容，再决定要不要重跑，然后从停下的地方继续。",
    continueButton: "从停下处继续",
    giveUpButton: "放弃",
    continuing: "继续中",
    gaveUp: "已放弃",
    expired: "已过期",
  },
  en: {
    card: (f) => {
      const disk =
        f.disk.kind === "unavailable"
          ? "unavailable"
          : f.disk.kind === "git"
          ? f.disk.changed === 0
            ? "git shows no changes"
            : `git shows ${f.disk.changed} changes: ${f.disk.first.join("; ")}`
          : f.disk.count === 0
            ? "no new files in the task directory"
            : `${f.disk.count} new files in the task directory, ${sizeOf(f.disk.bytes)} in total, newest ${f.disk.newest}`;
      return [
        `Task "${f.title}" was stopped: ${f.why === "stall" ? "no new output for a long time" : "it passed its time cap"}.`,
        `Stage: ${f.toolCalls} tool calls so far${f.lastTool === undefined ? "" : `, the last was ${f.lastTool}`}.`,
        `Ran ${f.minutes} min.`,
        `On disk: ${disk}.`,
      ].join("\n");
    },
    sentence: (why, commands) =>
      `The host stopped the task (${why === "stall" ? "no new output for a long time" : "it passed its time cap"}). ` +
      (commands.length === 0 ? "" : `The command that was stopped: ${commands.join(", ")}. `) +
      "Part of its work may already be on disk: look at what is in the task directory first, decide whether to run it again, then continue from where it stopped.",
    continueButton: "Continue from where it stopped",
    giveUpButton: "Give up",
    continuing: "Continuing",
    gaveUp: "Given up",
    expired: "Expired",
  },
};
