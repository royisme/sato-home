import { homedir } from "node:os";
import { join } from "node:path";
import { homeDir, loadConfig, liveConfig, refreshLiveConfig } from "./config/store";
import { systemTimeZone } from "./config/time-zone";
// The env allowlist lives in its own side-effect-free module (config/env-keys.ts) so read-only
// checks can reuse it without opening the owner's config file; re-exported here so every existing
// importer keeps working.
export { ENV_KEYS, type EnvKey } from "./config/env-keys";
export { resolveEnv } from "./config/env-store";
import { resolveKey } from "./config/env-store";
export { SUBSCRIPTION_PREFIX } from "./config/schema";
import type { VoiceNoteReply } from "./config/schema";
import type { ExecutorKind } from "./executor";
import type { Lang } from "./voice/host-lines";

/** The persisted settings (`~/.homeagent/config.json`); `configRepair` is set when the file was repaired (safe mode). */
const loaded = loadConfig();
export const persisted = loaded.config;
export const configRepair = loaded.repaired;
// `saveConfig` keeps the live view in step, so STT and TTS switches apply without a restart.
liveConfig.current = persisted;

/**
 * The workspace root, the agent's home: `~/joeyRobot` unless HOMEAGENT_WORKSPACE says otherwise.
 * Tasks run in it; the live persona is `<root>/persona` (docs/second-brain.md 7).
 */
export function workspaceRoot(source: Record<string, string | undefined> = process.env): string {
  // A shell variable first, then env.json (s-env-1).
  const value = resolveKey("HOMEAGENT_WORKSPACE", source);
  return value === undefined ? join(homedir(), "joeyRobot") : value;
}

/**
 * Voice VAD thresholds. Every value is [proposed] (docs/phase-1.md section 6): none is measured,
 * they target an un-gained microphone (d-vad-1). The thresholds rise with the room's five-second
 * bucketed minimum floor (pika's silence gate) but never fall below the configured bars.
 */
export type VadConfig = {
  /** Consecutive loud frames that confirm speech (10 x 20 ms = 200 ms). */
  confirmFrames: number;
  /** Consecutive loud frames that confirm a barge-in while a reply plays (6 x 20 ms = 120 ms). */
  playingConfirmFrames: number;
  /** Hard minimum start RMS for un-gained desk speech ([proposed] 0.004), lifted by the room floor. */
  startRms: number;
  /** Hard minimum start RMS over playback ([proposed] 0.012), also lifted by the room floor. */
  playingStartRms: number;
  /** Hard minimum end RMS ([proposed] 0.0015); the end bar is max(offRms, floor * 2). */
  offRms: number;
  /** Silence after the last loud frame that ends the turn. */
  endOfTurnSilenceMs: number;
  /** No barge-in in the first part of a reply; frames there do not confirm speech. */
  bargeInGuardMs: number;
  /** Half duplex (a device without echo cancellation): the microphone stays muted this long after a reply ends or stops. */
  echoTailMs: number;
  /** Half duplex: how long past the estimated end of the audio a device that sends no acks stays muted. */
  ackSlackMs: number;
  /** Start bars are max(configured, floor * this), using fifty 100 ms bucket minima ([proposed] 3). */
  noiseMultiplier: number;
};

/**
 * The owner's answer phrase table for spoken approvals (D3, docs/oral-approval.md): the owner
 * adds words here, and i70 later moves it to YAML. The numbers are [proposed]. Only code consults
 * this table (D1): no LLM fallback classifies an answer outside it.
 */
export type ApprovalVoiceConfig = {
  /** Phrases that allow when they are the whole answer (``好`` or ``好好好``). */
  allow: string[];
  /** Phrases that deny; a deny word anywhere in a short answer wins over an allow. */
  deny: string[];
  /** More Han characters than this is a sentence, not an answer. */
  maxChars: number;
  /** More Latin words than this is a sentence, not an answer. */
  maxWords: number;
  /** The window guards against the speaker's echo this long after the ask or any playback. */
  echoGuardMs: number;
  /** How long the second word may wait after a high-risk ask for confirmation. */
  confirmMs: number;
  /** The once-per-window spoken reminder after this much quiet. */
  reminderMs: number;
};

export type Config = {
  /** Telegram's fixed lines; its command menu is always English. */
  language: Lang;
  /** How a Telegram voice note is answered (k-tgreply-2): read per reply, so a saved change applies to the next one. */
  voiceNoteReply: VoiceNoteReply;
  /**
   * Which backend runs a new task. x-b flips this to "pi"; a task keeps the kind it was created
   * with, so changing this never moves a running or resumable task to another backend.
   */
  executor: {
    kind: ExecutorKind;
    /**
     * Whether the executor runs inside the srt sandbox (s-sbx-1). "off" is the default (s-open-1):
     * commands run on the host in the task's directory and only the hard stops ask or refuse.
     */
    sandbox: "srt" | "off";
    /** The domains a task's network may reach in srt mode (s-sbx-1), from the persisted config. */
    allowedDomains: string[];
    /** Standing Bash rules the owner added through `config hardstop` (s-sbx-5). */
    hardStops: { pattern: string; decision: "ask" | "deny" }[];
  };
  /**
   * The pi model id (`--model`, `provider/model`) per purpose, so each job can use its own model.
   * The voice conversation model is `providers.llm`; it is not a pi model.
   */
  models: { executor: string };
  voice: {
    vad: VadConfig;
    approval: ApprovalVoiceConfig;
    defaultLang: Lang;
    /** How long a reply may start without text before one of the agent's own wait lines speaks (k-filler-1); 0 = off. */
    waitLineMs: number;
  };
  /** Session rotation (agent/conversation.ts): the host starts a fresh context past this estimate. */
  session: { softLimitTokens: number };
  /** Where the owner's workspace is; the live persona is `<root>/persona` (agent/persona.ts). */
  workspace: { root: string };
  providers: {
    stt: { provider: string; model: string };
    sttBatchModel: string;
    llm: { provider: string; model: string; thinking: string };
    tts: { provider: string; model: string };
  };
  quietHours: { start: string; end: string; timeZone: string };
  /** The self-wake turn's period (k-wake-1): how often the timer may wake the controller; 0 = off. */
  wake: { everyMinutes: number };
  caps: {
    taskMinutes: number;
    taskUnansweredMinutes: number;
    approvalMinutes: number;
  };
};

export const config: Config = {
  // The persisted language (s-i18n-tg): "en" unless the owner's own file says "zh".
  language: persisted.language,
  // A getter, so the menu's in-process save is seen by the next voice note with no restart.
  get voiceNoteReply() {
    return persisted.voiceNoteReply;
  },
  // pi --mode rpc is the default executor (x-b); Claude Code stays built for a task created with it.
  // The sandbox and its domain list come from the owner's own file (s-sbx-1); off is the default (s-open-1).
  executor: {
    kind: "pi",
    sandbox: persisted.executor.sandbox,
    allowedDomains: persisted.executor.allowedDomains,
    hardStops: persisted.executor.hardStops,
  },
  // A placeholder from `pi --list-models` (pi 1.5.0), not a measured choice: pin the owner's real
  // executor model here when it is picked, and keep it out of a floating "latest" (RULES).
  models: { executor: persisted.task.defaultModel },
  // [proposed] throughout: the probe confirmed none of these numbers (FINDINGS.md sections 3 and 4).
  voice: {
    vad: {
      confirmFrames: 10,
      playingConfirmFrames: 6,
      startRms: 0.004,
      playingStartRms: 0.012,
      offRms: 0.0015,
      endOfTurnSilenceMs: 700,
      bargeInGuardMs: 400,
      echoTailMs: 300,
      ackSlackMs: 1000,
      noiseMultiplier: 3,
    },
    approval: {
      allow: [
        "可以", "好", "好的", "行", "同意", "允许", "没问题", "可以的", "确认",
        "yes", "ok", "okay", "go ahead", "sure",
      ],
      deny: [
        "不行", "不要", "拒绝", "不可以", "不同意", "不允许", "不好", "取消", "算了",
        "no", "nope", "deny", "stop", "cancel", "don't",
      ],
      maxChars: 6,
      maxWords: 3,
      echoGuardMs: 1000,
      confirmMs: 20000,
      reminderMs: 60000,
    },
    // The language of the host's own lines before the owner has spoken ([proposed], an owner
    // question); the first transcribed turn switches to what they actually used.
    defaultLang: "zh",
    // The agent's own wait line (k-filler-1): the owner's own file decides the wait.
    waitLineMs: persisted.voice.waitLineMs,
  },
  providers: {
    // Read STT per turn or recording (d-sttpick-2) and TTS per reply (s-voice-1).
    get stt() {
      refreshLiveConfig();
      return persisted.voice.stt;
    },
    get sttBatchModel() {
      refreshLiveConfig();
      return persisted.voice.sttBatchModel;
    },
    llm: persisted.controller.llm,
    get tts() {
      refreshLiveConfig();
      return persisted.voice.tts;
    },
  },
  // A turn re-sends the whole context, so an unbounded one costs more every call: the host rotates
  // past this estimate (characters / 2) and carries a handoff instead (docs/architecture.md 5).
  session: { softLimitTokens: 40000 },
  workspace: { root: workspaceRoot() },
  quietHours: { start: "23:00", end: "08:00", timeZone: systemTimeZone() },
  // The self-wake period (k-wake-1) is the owner's own setting: the persisted file decides it.
  wake: persisted.wake,
  caps: {
    taskMinutes: 60,
    taskUnansweredMinutes: 10,
    approvalMinutes: 120,
  },
};
