// Fixed Telegram lines use config.language; voice and model replies keep their own language.
// Counts, dates and ids are supplied by code. Callers: telegram-*.ts, repair.ts and lifecycle.ts.

import { t, type Lang } from "../../i18n/catalog";
import type { VerifyStatus } from "../../verify/run";

/** The thousands separator of a token count: the same in both languages. */
const format = (value: number): string => value.toLocaleString("en-US");

/** The answers of the owner's commands (`/status`, `/tasks`, `/approvals`, `/stop`, `/help`). */
export const COMMAND_LINES: Record<
  Lang,
  {
    statusHeader: string;
    statusTasks(running: number, waiting: number): string;
    statusApprovals(pending: number): string;
    statusModels(voice: string, controller: string, task: string): string;
    statusCanary(ok: boolean, time: string, reason: string): string;
    /** One line per verify case file (s-verify-1), next to the canary line. */
    statusVerify(name: string, status: VerifyStatus): string;
    statusPage(open: boolean): string;
    statusQuiet(until: string | undefined): string;
    tasksEmpty: string;
    helpFooter: string;
    stopped: string;
    nothingToStop: string;
    noPending: string;
  }
> = {
  zh: {
    statusHeader: "状态",
    statusTasks: (running, waiting) => `任务：${running} 运行中，${waiting} 等待`,
    statusApprovals: (pending) => `审批：${pending} 待处理`,
    statusModels: (voice, controller, task) => `模型：${voice} · ${controller} · ${task}`,
    statusCanary: (ok, time, reason) => `自检：${ok ? "正常" : "失败"} · ${time} · ${reason}`,
    statusVerify: (name, status) =>
      `校验 ${name}：${status === "ok" ? "正常" : status === "fail" ? "失败" : "未知"}`,
    statusPage: (open) => `页面：${open ? "打开" : "关闭"}`,
    statusQuiet: (until) => `安静时段：${until === undefined ? "关闭" : `至 ${until}`}`,
    tasksEmpty: "今天还没有任务。",
    helpFooter: "打字或发语音跟我说话。审批只用按钮。",
    stopped: "⚡ 已停止回复。任务继续运行。",
    nothingToStop: "没有正在进行的回复。",
    noPending: "没有待审批。",
  },
  en: {
    statusHeader: "Status",
    statusTasks: (running, waiting) => `Tasks: ${running} running, ${waiting} waiting`,
    statusApprovals: (pending) => `Approvals: ${pending} pending`,
    statusModels: (voice, controller, task) => `Models: ${voice} · ${controller} · ${task}`,
    statusCanary: (ok, time, reason) => `Canary: ${ok ? "ok" : "failed"} · ${time} · ${reason}`,
    statusVerify: (name, status) =>
      `Verify ${name}: ${status === "ok" ? "ok" : status === "fail" ? "failed" : "unknown"}`,
    statusPage: (open) => `Page: ${open ? "open" : "closed"}`,
    statusQuiet: (until) => `Quiet hours: ${until === undefined ? "off" : `until ${until}`}`,
    tasksEmpty: "No tasks today.",
    helpFooter: "Type or send a voice note to talk to me. Approvals only by their buttons.",
    stopped: "⚡ Reply stopped. Tasks keep running.",
    nothingToStop: "Nothing to stop.",
    noPending: "No pending approvals.",
  },
};

/** The state line of a task card, one word (and one icon) per state. */
export const CARD_LINES: Record<Lang, Record<string, string>> = {
  zh: {
    queued: "▶ 运行中",
    starting: "▶ 运行中",
    running: "▶ 运行中",
    waiting_user: "⏸ 等待审批",
    cancel_requested: "⏳ 正在取消",
    recovering: "🔄 恢复中",
    needs_attention: "⚠ 需要处理",
    completed: "✅ 完成",
    failed: "❌ 失败",
    cancelled: "⏹ 已取消",
  },
  en: {
    queued: "▶ running",
    starting: "▶ running",
    running: "▶ running",
    waiting_user: "⏸ waiting for approval",
    cancel_requested: "⏳ cancelling",
    recovering: "🔄 recovering",
    needs_attention: "⚠ needs attention",
    completed: "✅ completed",
    failed: "❌ failed",
    cancelled: "⏹ cancelled",
  },
};

/**
 * The running card's extra lines (s-prog-4): the minutes unit, what the running tool class does
 * (never the raw tool name) and the silence line. The numbers come from code.
 */
export const CARD_EXTRA_LINES: Record<Lang, {
  minutes: string;
  verbs: { run: string; change: string; read: string; work: string };
  silent(minutes: string): string;
}> = {
  zh: {
    minutes: "分钟",
    verbs: { run: "执行命令", change: "修改文件", read: "读取文件", work: "处理中" },
    silent: (minutes) => `已有 ${minutes}没有新输出`,
  },
  en: {
    minutes: "min",
    verbs: { run: "running a command", change: "changing files", read: "reading files", work: "working" },
    silent: (minutes) => `no new output for ${minutes}`,
  },
};

/** The lines of a chat turn: a failed turn, and a message the chat cannot read. */
export const CHAT_LINES: Record<Lang, { turnFailed: string; textOnly: string }> = {
  zh: { turnFailed: "出错了，请再发一次。", textOnly: "我能读文字、语音、照片和文件。" },
  en: {
    turnFailed: "Something went wrong; please send it again.",
    textOnly: "I can read text, voice notes, photos and files.",
  },
};

/**
 * The picture's own lines (s-tg-16): too big, a type the model does not take, a failed download,
 * and a model that cannot read pictures at all.
 */
export const IMAGE_LINES: Record<Lang, { tooBig: string; wrongType: string; fetchFailed: string }> = {
  zh: {
    tooBig: "图片太大（最多 5 MB），请发一张小一点的。",
    wrongType: "我只能读 JPEG、PNG、GIF 或 WebP 图片。",
    fetchFailed: "图片下载失败，请再发一次。",
  },
  en: {
    tooBig: "That picture is too big (5 MB max); please send a smaller one.",
    wrongType: "I can only read JPEG, PNG, GIF or WebP pictures.",
    fetchFailed: "I could not fetch the picture; please send it again.",
  },
};

/** The approval's buttons and the answers a tap gives. */
export const APPROVAL_LINES: Record<Lang, { expired: string; confirmAsked: string; allow: string; deny: string; confirmAllow: string }> = {
  zh: {
    expired: "已过期或已处理",
    confirmAsked: "请在 20 秒内确认",
    allow: "允许",
    deny: "拒绝",
    confirmAllow: "确认允许",
  },
  en: {
    expired: "Expired or already answered",
    confirmAsked: "Confirm within 20 s",
    allow: "Allow",
    deny: "Deny",
    confirmAllow: "Confirm allow",
  },
};

/** The question card's own lines (s-ask-2): the note under the question, and what a tap answers. */
export const QUESTION_LINES: Record<Lang, { note: string; expired: string; chosen(option: string): string }> = {
  zh: {
    note: "请点下方按钮选择。",
    expired: "已过期或已处理",
    chosen: (option) => `已选择：${option}`,
  },
  en: {
    note: "Answer with a button below.",
    expired: "Expired or already answered",
    chosen: (option) => `Chosen: ${option}`,
  },
};

const modelCatalogLines = (lang: Lang) => ({
  sttLabel: t(lang, "telegram.model.sttLabel"),
  ttsLabel: t(lang, "telegram.model.ttsLabel"),
  sttChain: (stream: string, recording: string) => t(lang, "telegram.model.sttChain", { stream, recording }),
  controllerLabel: t(lang, "telegram.model.controllerLabel"),
  mouthLabel: t(lang, "telegram.model.mouthLabel"),
  mouthOnTail: t(lang, "telegram.model.mouthOnTail"),
  mouthOffTail: t(lang, "telegram.model.mouthOffTail"),
  mouthTurnOff: t(lang, "telegram.model.mouthTurnOff"),
  mouthTurnOn: t(lang, "telegram.model.mouthTurnOn"),
  mouthIsOff: t(lang, "telegram.model.mouthIsOff"),
  mouthIsOn: t(lang, "telegram.model.mouthIsOn"),
  notSwitchedHere: t(lang, "telegram.model.notSwitchedHere"),
  calledSince: (since: string) => t(lang, "telegram.model.calledSince", { since }),
  selfLabel: t(lang, "telegram.model.selfLabel"),
  judgeLabel: t(lang, "telegram.model.judgeLabel"),
  reviewerLabel: t(lang, "telegram.model.reviewerLabel"),
  searchLabel: t(lang, "telegram.model.searchLabel"),
  followsController: t(lang, "telegram.model.followsController"),
  off: t(lang, "telegram.model.off"),
  noneYet: t(lang, "telegram.model.noneYet"),
  localNoName: t(lang, "telegram.model.localNoName"),
});

/** The `/model` picker: the hermes screen and what a tap answers. */
export const MODEL_LINES: Record<
  Lang,
  ReturnType<typeof modelCatalogLines> & {
    header: string;
    taskLabel: string;
    visionLabel: string;
    /** Between the label and the value of a line. */
    separator: string;
    /** The tail of the task line: the task model applies to the next task. */
    taskTail: string;
    /** The vision model applies to the next photo. */
    visionTail: string;
    /** The last line of the main screen, above the layer buttons. */
    selectLayer: string;
    providerScreen(name: string): string;
    modelsScreen(layer: string, provider: string): string;
    listFromCache: string;
    builtInList: string;
    /** The Cancel button, and the short line it leaves in place of the screen. */
    cancel: string;
    closed: string;
    /** The button that goes back to the main screen, and the pager's two buttons. */
    back: string;
    prev: string;
    next: string;
    switched(model: string): string;
    same: string;
    expired: string;
    pending: string;
    editFailed: string;
  }
> = {
  zh: {
    ...modelCatalogLines("zh"),
    header: "模型配置",
    taskLabel: "任务",
    visionLabel: "视觉",
    separator: "：",
    taskTail: "（下一个任务）",
    visionTail: "（下一张照片生效）",
    selectLayer: "选择一层：",
    providerScreen: (name) => `层：${name} — 选择提供商：`,
    modelsScreen: (layer, provider) => `层：${layer} — 提供商：${provider} — 选择模型：`,
    listFromCache: "列表来自缓存",
    builtInList: "内置列表",
    cancel: "✕ 取消",
    closed: "已关闭。",
    back: "◀ 返回",
    prev: "◀ 上一页",
    next: "下一页 ▶",
    switched: (model) => `已切换到 ${model}`,
    same: "已经是这个模型",
    expired: "已过期",
    pending: "当前回复结束后生效",
    editFailed: "已切换，但消息更新失败",
  },
  en: {
    ...modelCatalogLines("en"),
    header: "Model configuration",
    taskLabel: "Task",
    visionLabel: "Vision",
    separator: ": ",
    taskTail: " (next task)",
    visionTail: " (applies to the next photo)",
    selectLayer: "Select a layer:",
    providerScreen: (name) => `Layer: ${name} — Select a provider:`,
    modelsScreen: (layer, provider) => `Layer: ${layer} — Provider: ${provider} — Select a model:`,
    listFromCache: "list from cache",
    builtInList: "built-in list",
    cancel: "✕ Cancel",
    closed: "Closed.",
    back: "◀ Back",
    prev: "◀ Prev",
    next: "Next ▶",
    switched: (model) => `Switched to ${model}`,
    same: "Already on this model",
    expired: "Expired",
    pending: "Will apply after the current reply",
    editFailed: "Switched, but the message could not be updated",
  },
};

/** One language's model lines; the picker reads them through this type. */
export type ModelLines = (typeof MODEL_LINES)["en"];

/** The `/tasks` buttons and the answers a tap gives. */
export const TASK_LINES: Record<Lang, { detail: string; cancel: string; cancelRequested: string; cancelled: string; expired: string }> = {
  zh: {
    detail: "详情",
    cancel: "取消",
    cancelRequested: "已请求取消",
    cancelled: "已取消",
    expired: "已过期或已结束",
  },
  en: {
    detail: "Detail",
    cancel: "Cancel",
    cancelRequested: "Cancel requested",
    cancelled: "Cancelled",
    expired: "Expired or already over",
  },
};

/** The `/new` and `/compact` answers; every number in them is passed in by code. */
export const SESSION_LINES: Record<
  Lang,
  {
    newStarted: string;
    busy: string;
    compacted(before: number, after: number): string;
    fresh: string;
    failed: string;
    off: string;
  }
> = {
  zh: {
    newStarted: "已开始新对话。正在运行的任务继续，我还记得它们和待审批。",
    busy: "正在回复或整理上下文，稍后再试。",
    compacted: (before, after) => `已压缩上下文：约 ${format(before)} → ${format(after)} 词元。`,
    fresh: "上下文已经是新的，不需要压缩。",
    failed: "压缩没有完成，上下文没有变。",
    off: "这个会话不轮换上下文。",
  },
  en: {
    newStarted: "New conversation started. Running tasks keep going; I still know their ids and pending approvals.",
    busy: "A reply or a context rotation is running; try again in a moment.",
    compacted: (before, after) => `Context compacted: about ${format(before)} -> ${format(after)} tokens.`,
    fresh: "The context is already fresh; nothing to compact.",
    failed: "Compaction did not finish; the context is unchanged.",
    off: "This conversation does not rotate its context.",
  },
};

/** The labels of a task's detail; the title, the progress and the result are the task's own text. */
export const DETAIL_LINES: Record<
  Lang,
  {
    project: string;
    executor: string;
    started: string;
    steps: string;
    steers: string;
    approvals: string;
    allowed: string;
    denied: string;
    progress: string;
    resultOk: string;
    resultFailed: string;
    files: string;
    minutes: string;
  }
> = {
  zh: {
    project: "项目",
    executor: "执行",
    started: "开始",
    steps: "步骤",
    steers: "指示",
    approvals: "审批",
    allowed: "允许",
    denied: "拒绝",
    progress: "进展",
    resultOk: "结果：成功",
    resultFailed: "结果：失败",
    files: "文件",
    minutes: "分钟",
  },
  en: {
    project: "Project",
    executor: "Executor",
    started: "Started",
    steps: "Steps",
    steers: "Steers",
    approvals: "Approvals",
    allowed: "allowed",
    denied: "denied",
    progress: "Progress",
    resultOk: "Result ok",
    resultFailed: "Result failed",
    files: "Files",
    minutes: "min",
  },
};

/** The voice notes' own lines (a failed and an empty transcript). */
export const VOICE_LINES: Record<Lang, { failed: string; empty: string }> = {
  zh: {
    failed: "语音转写失败，请打字。",
    empty: "没听清，请再发一次或打字。",
  },
  en: {
    failed: "Could not transcribe it; please type it.",
    empty: "I could not hear any words; please resend or type it.",
  },
};

/** The `/voicereply` menu (k-tgreply-2): the header names the current mode; `{label}` is a mode's label. */
export const REPLY_MODE_LINES: Record<Lang, { header: string; note: string; labels: Record<"text_and_voice" | "voice" | "text", string>; cancel: string; set: string; same: string; closed: string; expired: string }> = {
  zh: {
    header: "语音消息的回复方式：{label}",
    note: "只用语音时，回复太长或无法朗读会改发文字。",
    labels: { text_and_voice: "文字和语音", voice: "只用语音", text: "只用文字" },
    cancel: "取消", set: "已改为：{label}", same: "已经是这个设置", closed: "已关闭", expired: "这个按钮已过期",
  },
  en: {
    header: "How a voice note is answered: {label}",
    note: "Voice only sends text when the reply is too long or cannot be spoken.",
    labels: { text_and_voice: "Text and voice", voice: "Voice only", text: "Text only" },
    cancel: "Cancel", set: "Set to: {label}", same: "Already set", closed: "Closed", expired: "This button has expired",
  },
};

/** The lines the gateway sends when it starts again; the reason and the counts are code. */
export const LIFECYCLE_LINES: Record<
  Lang,
  {
    restarted(reason: string, resumed: number, needsAttention: number): string;
    crashLoop(starts: number, minutes: number, command: string): string;
  }
> = {
  zh: {
    restarted: (reason, resumed, needsAttention) =>
      `网关已重启（${reason}）：${resumed} 个任务已接着做，${needsAttention} 个需要你处理`,
    crashLoop: (starts, minutes, command) =>
      `网关已停止：${minutes} 分钟内启动了 ${starts} 次。运行 ${command} 再次启动。`,
  },
  en: {
    restarted: (reason, resumed, needsAttention) =>
      `restarted: ${reason}, ${resumed} tasks resumed, ${needsAttention} needs attention`,
    crashLoop: (starts, minutes, command) =>
      `Gateway stopped: ${starts} starts in ${minutes} minutes. Run ${command} to start it again.`,
  },
};

/** The provider roles as the owner knows them; the code's own names are stt, llm and tts. */
const PROVIDER_LABELS: Record<Lang, Record<string, string | undefined>> = {
  zh: { stt: "语音识别", llm: "对话模型", tts: "语音合成" },
  en: { stt: "speech recognition", llm: "chat model", tts: "speech synthesis" },
};

/** The lines of a provider that degrades and comes back (s-health-1); the role is code, not text. */
export const PROVIDER_LINES: Record<
  Lang,
  { degraded(name: string): string; recovered(name: string): string }
> = {
  zh: {
    degraded: (name) => `⚠ ${PROVIDER_LABELS.zh[name] ?? name} 暂时不可用，语音可能受影响。`,
    recovered: (name) => `✅ ${PROVIDER_LABELS.zh[name] ?? name} 已恢复。`,
  },
  en: {
    degraded: (name) => `⚠ ${PROVIDER_LABELS.en[name] ?? name} is degraded; the voice may not work.`,
    recovered: (name) => `✅ ${PROVIDER_LABELS.en[name] ?? name} is back.`,
  },
};

/** The repaired config's line; the issue and the source are code, never the table's. */
export const REPAIR_LINES: Record<
  Lang,
  { invalid(issue: string, from: string): string; fromBackup: string; fromDefaults: string }
> = {
  zh: {
    invalid: (issue, from) => `配置文件无效(${issue})，已用${from}恢复并进入安全模式。`,
    fromBackup: "备份",
    fromDefaults: "默认值",
  },
  en: {
    invalid: (issue, from) => `Config file invalid (${issue}); restored from ${from}, safe mode.`,
    fromBackup: "the last good backup",
    fromDefaults: "the defaults",
  },
};
