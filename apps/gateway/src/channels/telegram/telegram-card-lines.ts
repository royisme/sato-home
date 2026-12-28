// The fixed lines of the live card controls (k-tg-cards-1): the Refresh, Tasks and Approvals
// buttons, their toasts, and the detail's recent-tool-calls section. A table of its own so
// `telegram-lines.ts` stays under the size limit; `telegram-lines.test.ts` checks it is one language
// per entry. Callers: `telegram-task-buttons.ts`, `telegram-task-detail.ts`,
// `telegram-command-buttons.ts`, `telegram-card-entities.ts` and `telegram-error.ts`.

import type { Lang } from "../../voice/host-lines";
import type { ThinkingLevel } from "../../agent/model-choice";

/** The `/model` controls of k-models-control-1: self, web search, thinking levels and the judge's Off. */
export const MODEL_CONTROL_LINES: Record<Lang, {
  followMain: string;
  followingMain: string;
  thinking: string;
  levels: Record<ThinkingLevel, string>;
  thinkingTargets: string;
  thinkingScreen(layer: string): string;
  selfScreen(current: string): string;
  selfModels(provider: string): string;
  searchScreen(engine: string, model: string): string;
  engine: string;
  grounding: string;
  defaultModel(model: string): string;
}> = {
  zh: {
    followMain: "跟随主对话",
    followingMain: "已改为跟随主对话",
    thinking: "思考深度",
    levels: { off: "关", minimal: "最少", low: "低", medium: "中", high: "高" },
    thinkingTargets: "选择要调整思考深度的层：",
    thinkingScreen: (layer) => `层：${layer} — 选择思考深度：`,
    selfScreen: (current) => `自身（自己的轮次）：${current} — 选择提供商，或跟随主对话：`,
    selfModels: (provider) => `层：自身 — 提供商：${provider} — 选择模型：`,
    searchScreen: (engine, model) => `网页搜索：${engine} · ${model} — 选择引擎或检索模型：`,
    engine: "引擎",
    grounding: "检索模型",
    defaultModel: (model) => `默认（${model}）`,
  },
  en: {
    followMain: "Follow main",
    followingMain: "Self now follows main",
    thinking: "Thinking",
    levels: { off: "Off", minimal: "Minimal", low: "Low", medium: "Medium", high: "High" },
    thinkingTargets: "Select the layer whose thinking level to change:",
    thinkingScreen: (layer) => `Layer: ${layer} — Select a thinking level:`,
    selfScreen: (current) => `Self (the agent's own turns): ${current} — Select a provider, or follow main:`,
    selfModels: (provider) => `Layer: Self — Provider: ${provider} — Select a model:`,
    searchScreen: (engine, model) => `Web search: ${engine} · ${model} — Select an engine or a grounding model:`,
    engine: "Engine",
    grounding: "Grounding model",
    defaultModel: (model) => `Default (${model})`,
  },
};

/** A failed chat turn, by its cause (k-webtools-1, `telegram-error.ts`); any other cause keeps `CHAT_LINES.turnFailed`. */
export const TURN_ERROR_LINES: Record<Lang, { rateLimited: string; timedOut: string; unauthorized: string; unavailable: string }> = {
  zh: {
    rateLimited: "模型服务限流或额度已用完，请稍后再试，或换一个模型。",
    timedOut: "模型服务响应超时，请再发一次。",
    unauthorized: "模型服务拒绝了密钥，请检查提供商的密钥设置。",
    unavailable: "暂时连不上模型服务，请稍后再试。",
  },
  en: {
    rateLimited: "The model provider is rate limited or out of quota; try again later or switch models.",
    timedOut: "The model provider timed out; please send it again.",
    unauthorized: "The model provider rejected the key; check the provider's key settings.",
    unavailable: "The model provider cannot be reached right now; try again later.",
  },
};

export const CARD_UI_LINES: Record<Lang, {
  refresh: string;
  tasks: string;
  approvals: string;
  updated: string;
  unchanged: string;
  toolsHeading: string;
  stalled(tool: string, minutes: string): string;
}> = {
  zh: {
    refresh: "🔄 刷新",
    tasks: "任务",
    approvals: "审批",
    updated: "已刷新",
    unchanged: "没有变化",
    toolsHeading: "最近工具调用",
    stalled: (tool, minutes) => `⚠ ${tool} 已有 ${minutes} 分钟没有返回`,
  },
  en: {
    refresh: "🔄 Refresh",
    tasks: "Tasks",
    approvals: "Approvals",
    updated: "Updated",
    unchanged: "No changes",
    toolsHeading: "Recent tool calls",
    stalled: (tool, minutes) => `⚠ ${tool} has not returned for ${minutes} min`,
  },
};
