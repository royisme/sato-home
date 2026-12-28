// The `/context` answer (k-ctxview-1): what the newest turn of the conversation the command was sent in
// carried, against its model's window, the provider's own cache counts of its first round, every prompt part
// in join order with a mark against the turn before, and that conversation's history window now. Every
// number comes from an input: the provider's token counts kept by the controller turn, the catalog's window,
// string lengths, hashes and two journal reads; a part's tokens are its characters scaled to the provider's
// first-round count, as pi's `pi-context` does. A mark says what changed since the previous turn, never what a
// provider cached. Code counts and shows; nothing here limits or changes what a turn carries. The fixed lines
// of the answer are the table below, which sits here and not in `telegram-lines.ts` because that file is at
// its 500-line limit (Z1).
//
// Caller: `channels/telegram/telegram-commands.ts`.

import type { ContextUse } from "../../controller/turn";
import type { MarkedPart, PartMark } from "../../controller/prompt-parts";
import type { Lang } from "../../voice/host-lines";
import { tokenLabel } from "./telegram-model";

/** The `/context` answer (k-ctxview-1); every number in it is passed in by code. */
export const CONTEXT_LINES: Record<
  Lang,
  {
    main: string;
    headerNone(name: string): string;
    header(name: string, time: string, model: string): string;
    none: string;
    used(used: string, window: string, percent: string): string;
    usedNoWindow(used: string): string;
    cache(read: string, write: string, uncached: string): string;
    order: string;
    part(index: number, name: string, tokens: string, mark: string): string;
    divider: string;
    marks: Record<PartMark, string>;
    names: Record<string, string>;
    historyName(lines: number): string;
    personaName(file: string): string;
    rounds(tokens: string): string;
    history(lines: number, chars: string, budget: string, summary: string, out: number): string;
    summaryKept: string;
    noSummary: string;
    promptHint(command: string): string;
    noRecord: string;
    unknownKind(kinds: string): string;
  }
> = {
  zh: {
    main: "主对话",
    headerNone: (name) => `上下文 · ${name}`,
    header: (name, time, model) => `上下文 · ${name}（上一轮 ${time}，${model}）`,
    none: "网关启动后这个对话还没有回复过，词元数和组成未知。",
    used: (used, window, percent) => `已用 ${used} / ${window} 词元，${percent}`,
    usedNoWindow: (used) => `已用 ${used} 词元；窗口未知，没有百分比`,
    cache: (read, write, uncached) => `首轮提示的缓存（提供方报告）：读 ${read} · 写 ${write} · 未缓存 ${uncached}`,
    order: "拼接顺序（词元按字符比例估算；标记与本对话上一轮比较）：",
    part: (index, name, tokens, mark) => `${index}. ${name} ${tokens} · ${mark}`,
    divider: "—— 以上与上一轮相同 ——",
    marks: { first: "首次", same: "不变", added: "末尾追加", changed: "变了", new: "新出现" },
    names: {
      system: "系统文本", prefix: "主机前缀", tree: "目录事实", thread: "话题文本", tools: "工具说明",
      card: "主机卡片", conversation: "对话规则", features: "功能列表", threads: "话题列表", now: "时间",
      others: "其他对话", since: "任务事件", tasks: "任务行", deferred: "可加载工具", speech: "语音事实",
      mind: "心智", tag: "渠道标签", trigger: "这条消息",
    },
    historyName: (lines) => `历史 ${lines} 行`,
    personaName: (file) => `人格 ${file}`,
    rounds: (tokens) => `回复与工具往返 ${tokens}`,
    history: (lines, chars, budget, summary, out) => `历史窗口：${lines} 行，${chars} / ${budget} 字符；${summary}；窗口外未摘要 ${out} 行`,
    summaryKept: "有摘要",
    noSummary: "没有摘要",
    promptHint: (command) => `完整提示词：${command}`,
    noRecord: "这个对话还没有提示词记录。",
    unknownKind: (kinds) => `没有这个类型的提示词记录。可读的类型：${kinds}`,
  },
  en: {
    main: "main",
    headerNone: (name) => `Context · ${name}`,
    header: (name, time, model) => `Context · ${name} (last turn ${time}, ${model})`,
    none: "No reply in this conversation since the gateway started; its tokens and parts are unknown.",
    used: (used, window, percent) => `Used ${used} / ${window} tokens, ${percent}`,
    usedNoWindow: (used) => `Used ${used} tokens; the window is unknown, so no percent`,
    cache: (read, write, uncached) => `First-round prompt cache, as the provider reported: read ${read} · write ${write} · uncached ${uncached}`,
    order: "Joined in this order (tokens split by characters; marks compare with this conversation's previous turn):",
    part: (index, name, tokens, mark) => `${index}. ${name} ${tokens} · ${mark}`,
    divider: "—— above: the same as the previous turn ——",
    marks: { first: "first reading", same: "same", added: "appended", changed: "changed", new: "new" },
    names: {
      system: "system text", prefix: "host prefix", tree: "home facts", thread: "thread text", tools: "tool declarations",
      card: "host card", conversation: "conversation rule", features: "features", threads: "threads", now: "time",
      others: "other conversations", since: "task events", tasks: "tasks line", deferred: "loadable tools", speech: "speech facts",
      mind: "mind line", tag: "channel tag", trigger: "this message",
    },
    historyName: (lines) => `history, ${lines} lines`,
    personaName: (file) => `persona ${file}`,
    rounds: (tokens) => `Reply and tool rounds ${tokens}`,
    history: (lines, chars, budget, summary, out) => `History window: ${lines} lines, ${chars} / ${budget} characters; ${summary}; outside the window and not summarised: ${out} lines`,
    summaryKept: "summary kept",
    noSummary: "no summary",
    promptHint: (command) => `Full prompt: ${command}`,
    noRecord: "This conversation has no prompt record yet.",
    unknownKind: (kinds) => `No prompt record of that kind. Kinds: ${kinds}`,
  },
};

/** A conversation's history window now: lines and characters `journal.history` keeps, its budget, the summary's `through`, and the lines above the floor. */
export type ContextHistory = { lines: number; chars: number; budget: number; through: number | undefined; pending: number };

/** What `/context` reads for one conversation. */
export type ContextReading = { use: ContextUse | undefined; history: ContextHistory };

const count = (value: number): string => value.toLocaleString("en-US");

/** The answer's lines; `name` is a thread's name, undefined for main; `time` is the reading's "HH:MM" in the owner's zone. */
export function contextText(
  input: { name: string | undefined; use: ContextUse | undefined; time: string | undefined; history: ContextHistory },
  language: Lang,
): string {
  const lines = CONTEXT_LINES[language];
  const { use, time, history } = input;
  const name = input.name ?? lines.main;
  const tail = [
    lines.history(
      history.lines, count(history.chars), count(history.budget),
      history.through === undefined ? lines.noSummary : lines.summaryKept,
      Math.max(0, history.pending - history.lines),
    ),
    lines.promptHint("/context prompt"),
  ];
  if (use === undefined || time === undefined) return [lines.headerNone(name), lines.none, ...tail].join("\n");
  const total = use.parts.reduce((sum, part) => sum + part.chars, 0);
  /** A part's share of the first round's prompt; unknown when the provider gave no split of its count. */
  const tokens = (part: MarkedPart): string => use.first === 0 || total === 0 ? "?" : tokenLabel(Math.round((use.first * part.chars) / total));
  const partName = (part: MarkedPart): string =>
    part.group === "history" ? lines.historyName(part.lines ?? 0) : lines.names[part.name] ?? lines.personaName(part.name);
  // The divider stands before the first part that is not the same as the turn before, unless every part before it is that too.
  const firstNotSame = use.parts.findIndex((part) => part.mark !== "same");
  return [
    lines.header(name, time, use.model),
    use.window === undefined
      ? lines.usedNoWindow(tokenLabel(use.used))
      : lines.used(tokenLabel(use.used), tokenLabel(use.window), `${((use.used / use.window) * 100).toFixed(1)}%`),
    lines.cache(tokenLabel(use.cache.read), tokenLabel(use.cache.write), tokenLabel(use.cache.uncached)),
    lines.order,
    ...use.parts.flatMap((part, index) => [
      ...(index === firstNotSame && index > 0 ? [lines.divider] : []),
      lines.part(index + 1, partName(part), tokens(part), lines.marks[part.mark]),
    ]),
    lines.rounds(use.first === 0 ? "?" : tokenLabel(Math.max(0, use.used - use.first))),
    ...tail,
  ].join("\n");
}
