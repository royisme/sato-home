import { z } from "zod";
import { DISTRIBUTION } from "./distribution";
import { CONTROLLER_CHOICES, LOCAL_PROVIDERS, STT_MODELS } from "./model-lists";

/**
 * The persisted settings (`~/.homeagent/config.json`). Keys never live here.
 * A field that is absent takes its schema default.
 */
const modelRef = z.object({
  provider: z.string().min(1).describe("The provider that serves this model."),
  model: z.string().min(1).describe("The model identifier sent to the provider."),
});
/** A local voice provider stores its own name, not the model its service has loaded (k-localname-1). */
const storeLocalProvider = (ref: { provider: string; model: string }): { provider: string; model: string } =>
  (LOCAL_PROVIDERS as readonly string[]).includes(ref.provider) ? { ...ref, model: ref.provider } : ref;

/**
 * The subscription route prefix of the active distribution (k-public-seam-1); empty when it has none. Kept for
 * importers of this name: a cost or route decision asks `DISTRIBUTION` instead, because an empty prefix matches every id.
 */
export const SUBSCRIPTION_PREFIX = DISTRIBUTION.subscriptionPrefix ?? "";

/** Keep ElevenLabs first for installs that never picked an STT model (d-sttpick-2). */
const DEFAULT_STT = STT_MODELS[0];
const DEFAULT_TTS = { provider: "fish", model: "s2.1-pro-free" };
/** The newest Gemini model the batch transcription uses unless the owner sets another (k-localname-1). */
const DEFAULT_STT_BATCH_MODEL = "gemini-3.8-flash";
/** A Gemini model id stands in a URL path; it must not hold `/` or any character outside these. */
const BATCH_MODEL_ID = /^[A-Za-z0-9._-]{1,80}$/;
/** How long a spoken reply may start without text before one of the agent's wait lines speaks (k-filler-1). */
const DEFAULT_WAIT_LINE_MS = 1500;
const DEFAULT_LLM = { provider: "google", model: "gemini-3.5-flash-lite", thinking: "minimal" };
/** The judge in front of the brain (k-jev-1); the distribution names its model (k-public-seam-1). */
const DEFAULT_JUDGE = DISTRIBUTION.defaults.judge;
/** The small voice model; the distribution decides its model and whether it is on (k-mouthswitch-1, k-public-seam-1). */
const DEFAULT_MOUTH = DISTRIBUTION.defaults.mouth;
/** The task layer's defaults, from the distribution (k-public-seam-1). */
const DEFAULT_TASK = DISTRIBUTION.defaults.task;

/**
 * The executor sandbox: `off` (the default, s-open-1) runs the task's commands on the Mac in the task's
 * directory, as Hermes does, because a sandbox that closes every real need (a download, `mo`, `brew`)
 * creates the obstacles the system exists to remove. What stops damage then is the hard-stop gate
 * (claude/hard-stops.ts, claude/policy.ts): `sudo`, `git push`, keys and `.env`, anything outside the
 * agent home. `srt` (s-sbx-1) is the optional strict mode: every pi task runs inside Anthropic Sandbox
 * Runtime. The domain list is what a sandboxed task's network may reach; the distribution names it (k-public-seam-1).
 */
const DEFAULT_EXECUTOR = {
  sandbox: "off" as const,
  allowedDomains: DISTRIBUTION.defaults.allowedDomains,
  hardStops: [] as { pattern: string; decision: "ask" | "deny" }[],
};

const voice = z.object({
  stt: modelRef.overwrite(storeLocalProvider).default(DEFAULT_STT)
    .describe("The speech-to-text model for the audio channel; for a local service the model is the provider's name, and the loaded model is in the service's own /v1/models."),
  tts: modelRef.overwrite(storeLocalProvider).default(DEFAULT_TTS)
    .describe("The text-to-speech model for the audio channel; for a local service the model is the provider's name, and the loaded model is in the service's own /v1/models."),
  sttBatchModel: z.string().regex(BATCH_MODEL_ID).default(DEFAULT_STT_BATCH_MODEL)
    .describe("The Gemini model that transcribes a whole recording, and a live turn when the picked provider fails."),
  waitLineMs: z.number().int().min(0).default(DEFAULT_WAIT_LINE_MS)
    .describe("How long after a spoken reply is submitted without its first text one of the agent's own wait lines may be spoken ahead of it (k-filler-1); 0 turns the wait line off."),
});
const controller = z.object({
  llm: modelRef.extend({
    thinking: z.string().min(1).describe("The thinking level requested from the controller model."),
  }).default(DEFAULT_LLM).describe("The conversation model run by Pi Durable."),
  allowlist: z.array(z.string().min(1)).default(CONTROLLER_CHOICES.map((choice) => choice.model))
    .describe("Controller model ids admitted by the owner's model picker."),
  strong: modelRef.extend({
    thinking: z.string().min(1).describe("The thinking level requested from the strong model."),
  }).optional()
    .describe("The model the agent's own turns run on (routine, self-wake, dream, a task's end while the owner is away); it must be in the controller catalog. Without it they run on the owner's current controller model."),
  mouth: modelRef.extend({
    thinking: z.string().min(1).describe("The thinking level requested from the mouth's model."),
    enabled: z.boolean().default(true).describe("On: the small voice model answers every owner message on voice (device, page) first, and the brain may follow. Off: the brain alone answers voice, as on Telegram."),
  }).default(DEFAULT_MOUTH)
    .describe("The agent's small voice model. It must be in the controller catalog."),
  judge: z.object({ model: z.string().min(1).describe(DISTRIBUTION.judgeModelDescription) }).default(DEFAULT_JUDGE)
    .describe(DISTRIBUTION.judgeBlockDescription),
});
const task = z.object({
  defaultModel: z.string().min(1).default(DEFAULT_TASK.defaultModel)
    .describe("The default model identifier for later background tasks."),
  allowlist: z.array(z.string().min(1)).default(DEFAULT_TASK.allowlist)
    .describe("The model identifiers permitted for background tasks."),
  canaryModel: z.string().min(1).optional()
    .describe("The model the daily canary and the verify smoke run's canary task run on; unset, the canary runs on task.defaultModel."),
  agyModel: z.string().min(1).default("gemini-4-hydrogen-high")
    .describe("The model agy runs for homeAgent (a guest's turn, the ACP probe): a full id from agy's own list, set on every session before its first prompt, so agy's own default never runs."),
});

/**
 * A controller helper role (owner decision 2026-11-06, docs/runtime-decision.md "Role models",
 * s-role-1): the model that fills it and the ids it may be switched to. A role is added by name
 * here and in `ROLE_NAMES` together; `vision` reads images.
 */
export const ROLE_NAMES = ["vision"] as const;
export type RoleName = (typeof ROLE_NAMES)[number];

const DEFAULT_VISION = DISTRIBUTION.defaults.vision;

const role = z.object({
  model: z.string().min(1).default(DEFAULT_VISION.model)
    .describe("The active helper model identifier."),
  allowlist: z.array(z.string().min(1)).default(DEFAULT_VISION.allowlist)
    .describe("The permitted helper model identifiers."),
});
export type RoleConfig = z.infer<typeof role>;
const roles = z.object({
  vision: role.default(DEFAULT_VISION).describe("The multimodal reader role and its permitted models."),
});
/** One standing Bash rule the owner added (s-sbx-5): a regex, and whether it asks or refuses. */
const ownerHardStop = z.object({
  pattern: z.string().min(1).describe("A regular expression matched against the raw Bash command."),
  decision: z.enum(["ask", "deny"]).default("ask")
    .describe("ask parks a card for the owner; deny refuses the command and explains it to the task."),
});
const executor = z.object({
  sandbox: z.enum(["srt", "off"]).default(DEFAULT_EXECUTOR.sandbox)
    .describe("The task sandbox: off (the default) runs commands on the host in the task's directory, so real work such as a download, mo or brew needs no card, and only the hard stops (sudo, git push, keys, paths outside the agent home) ask or refuse; the owner accepted that trade-off. srt is the optional strict mode that runs each task inside Anthropic Sandbox Runtime."),
  allowedDomains: z.array(z.string().min(1)).default(DEFAULT_EXECUTOR.allowedDomains)
    .describe("The network hosts a task may reach when executor.sandbox is srt, as host or host:port."),
  hardStops: z.array(ownerHardStop).default(DEFAULT_EXECUTOR.hardStops)
    .describe("Bash rules the owner added after reviewing verdicts; they apply to every task, sandboxed or not."),
});

/**
 * The gray-zone reviewer (s-rev-1, docs/auto-approval-design.md section D): one small model call
 * that may allow a write grant the rules left open, in this order, over the distribution's reviewer
 * route (never Claude). After `maxPerTask` calls every such action asks. An empty list is no
 * reviewer, so the owner is asked; it is the only valid list where the distribution has no route (k-public-seam-1).
 */
const DEFAULT_REVIEWER = DISTRIBUTION.defaults.reviewer;
/** The reviewer's route: it sends owner words to the model, so only an id the distribution routes is valid. */
const reviewerModel = z
  .string()
  .min(1)
  .refine((id) => DISTRIBUTION.isAllowedReviewerModel(id), { message: DISTRIBUTION.reviewerModelError });
const reviewer = z.object({
  models: z.array(reviewerModel).default(DEFAULT_REVIEWER.models)
    .describe(DISTRIBUTION.reviewerModelsDescription),
  maxPerTask: z.number().int().min(0).default(DEFAULT_REVIEWER.maxPerTask)
    .describe("How many reviews one task may use; after that every gray-zone action asks the owner."),
});

/**
 * The owner's notes (s-mem-2): `notesToExecutor` lets the notes about a project travel with a
 * task's brief. It is off by default: the notes leave the Mac for the executor's model vendor, so
 * only the owner turns it on.
 */
const memory = z.object({
  notesToExecutor: z.boolean().default(false)
    .describe("Whether the owner's notes about a project may travel with a task's brief (they leave the Mac for the executor's model vendor)."),
});

/**
 * The self-wake turn (k-wake-1): how often the host's timer may wake the controller by itself,
 * counted from the last wake or the process's start. The wake also waits for the quiet hours to
 * end, an idle conversation and ten minutes without owner input.
 */
const wake = z.object({
  everyMinutes: z.number().int().min(0).default(60)
    .describe("How often, in minutes, the host's timer may wake the controller by itself; 0 turns the self-wake off."),
});

/**
 * Where a provider key may be typed (k-provstore-1, `docs/arch/providers.md`): the page's form and Telegram's key card.
 * Both are off until the owner answers O3-2 and O3-3; with both off a key enters only through
 * `homeagent provider key <name>` on the Mac. Only the owner's command line changes them (`agent/protected-config.ts`).
 */
const keys = z.object({
  page: z.boolean().default(false)
    .describe("Whether the page's provider form may take a key in a write-only field; off, a body with a key is refused."),
  telegram: z.boolean().default(false)
    .describe("Whether Telegram's key card may take a key by reply; the message then passes Telegram's servers."),
});

/**
 * Controlled remote web access (k-webauth-1): owner-only network binding, allowed Host/Origin names
 * and the external base URL Telegram deep links point to.
 */
const web = z.object({
  bind: z.enum(["loopback", "tailscale", "lan"]).default("loopback")
    .describe("Where the web gateway listens: loopback binds 127.0.0.1 only; tailscale binds 127.0.0.1 plus the Mac's Tailscale IPv4 address (100.64.0.0/10); lan binds 0.0.0.0. Non-loopback binds require HOMEAGENT_WEB_PASSWORD at startup (staying on 127.0.0.1 if unset or if no Tailscale address is found) and check Host/Origin against allowedHosts."),
  allowedHosts: z.array(z.string().min(1)).default([])
    .describe("Non-loopback host names or IP literals accepted on Host and Origin headers when remote web access is enabled (for example Tailscale IP or MagicDNS host)."),
  publicUrl: z.string().default("")
    .describe("Optional external base URL (such as https://mac.tailnet.ts.net:8787) used to mint single-use mobile links on Telegram; empty disables remote links."),
});

/**
 * Local proactive event taps (k-taps-1): periodic host sensors that post plain facts into `self`
 * through the input door when local state changes.
 */
const taps = z.object({
  inboxEnabled: z.boolean().default(true)
    .describe("Whether the host watches <workspace>/inbox for new or updated files and posts plain file facts to self."),
  gitEnabled: z.boolean().default(true)
    .describe("Whether the host checks git repositories directly under <workspace>/workspace for HEAD or conflict state transitions."),
  calendarMinutesAhead: z.number().int().min(0).max(1440).default(0)
    .describe("Lookahead window in minutes for upcoming macOS calendar events posted once to self; 0 keeps the calendar tap off."),
});

/**
 * Wave 4 capabilities (k-wave4wire-1): each is off by default and owner-only (`agent/protected-config.ts`).
 * With every `enabled` false, `wiring/extensions.ts` starts no subprocess, socket or timer.
 */
const desktop = z.object({
  enabled: z.boolean().default(false)
    .describe("Whether the controlled desktop helper starts at gateway start (k-desktop-1); off by default."),
  helperCommand: z.array(z.string().min(1)).default([])
    .describe("The argv of the desktop helper subprocess; empty keeps the desktop off even when enabled."),
  allowedApps: z.array(z.string().min(1)).default([])
    .describe("The app names the desktop helper may act on; forbidden targets (password managers, keychain, system settings) stay refused in desktop/policy.ts."),
  ownerPauseMs: z.number().int().min(1000).max(600000).default(30000)
    .describe("How long, in ms, the desktop lease stays paused after the owner's own input."),
  osPermissionsGranted: z.boolean().default(false)
    .describe("Whether the owner granted macOS Accessibility and Screen Recording to the helper by hand."),
});
const browser = z.object({
  enabled: z.boolean().default(false)
    .describe("Whether the isolated-profile browser preview session starts at gateway start (k-browser-1); off by default."),
  helperCommand: z.array(z.string().min(1)).default([])
    .describe("The argv of the browser helper subprocess; empty keeps the browser off even when enabled."),
  profileName: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,47}$/).default("preview")
    .describe("The isolated profile folder name under <workspace>/browser-profiles."),
  allowedOrigins: z.array(z.string().min(1)).default([])
    .describe("The http or https origins the preview may open besides local development previews."),
});
const relay = z.object({
  enabled: z.boolean().default(false)
    .describe("Whether the end-to-end encrypted relay starts at gateway start (k-relay-1); off by default."),
  mode: z.enum(["off", "client", "server"]).default("off")
    .describe("off starts nothing; client joins a relay at url as the host peer; server runs a blind relay on host and port."),
  url: z.string().default("")
    .describe("The relay's WebSocket URL for mode client."),
  roomId: z.string().default("")
    .describe("The relay room identifier; the pairing token is read from HOMEAGENT_RELAY_TOKEN only."),
  host: z.string().min(1).default("127.0.0.1")
    .describe("The bind host for mode server."),
  port: z.number().int().min(0).max(65535).default(0)
    .describe("The bind port for mode server; 0 picks a free port."),
});
const discord = z.object({
  enabled: z.boolean().default(false)
    .describe("Whether the Discord channel connects at gateway start (k-discord-1); off by default, and it needs DISCORD_BOT_TOKEN."),
  gatewayUrl: z.string().min(1).default("wss://gateway.discord.gg")
    .describe("The Discord Gateway WebSocket URL."),
  restBaseUrl: z.string().min(1).default("https://discord.com/api/v10")
    .describe("The Discord REST base URL."),
  allowedUsers: z.array(z.string().min(1)).default([])
    .describe("The Discord user ids that may reach the agent; empty means nobody."),
  allowedGuilds: z.array(z.string().min(1)).default([])
    .describe("The Discord guild ids where allowed users may reach the agent."),
  allowedChannels: z.array(z.string().min(1)).default([])
    .describe("The channel ids of an allowed guild; empty means every channel of an allowed guild."),
  allowDMs: z.boolean().default(false)
    .describe("Whether allowed users may reach the agent by direct message."),
});
/** The web_search engines the owner may pick (k-models-control-1); `auto` lets the host choose. */
export const WEB_SEARCH_ENGINES = ["auto", "tavily", "brave", "exa", "gemini"] as const;
export type WebSearchEngine = (typeof WEB_SEARCH_ENGINES)[number];
/** The thinking levels a controller, self or mouth model may be asked for (k-models-control-1). */
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high"] as const;
const webSearch = z.object({
  engine: z.enum(WEB_SEARCH_ENGINES).default("auto")
    .describe("The engine web_search uses: auto, tavily, brave, exa or gemini (Google Search grounding); auto lets the host choose from the keys it has."),
  model: z.string().default("").describe("Optional Gemini model id for Google Search grounding; empty uses the default controller choice."),
  defaultBlockedDomains: z.array(z.string().min(1)).default([])
    .describe("Domains excluded from web_search results by default unless explicitly allowed."),
});
const ptc = z.object({
  enabled: z.boolean().default(false)
    .describe("Whether run_tool_batch runs its steps during controller turns (k-ptc-1); off, it refuses every batch."),
});

export const ConfigSchema = z.object({
  /** Telegram's fixed lines; the page and spoken voice keep their own language rules. */
  language: z.enum(["zh", "en"]).default("en").describe("The language of Telegram's fixed messages."),
  /** How a Telegram voice note is answered (k-tgreply-2); set from Telegram's /voicereply menu. */
  voiceNoteReply: z.enum(["text_and_voice", "voice", "text"]).default("text_and_voice")
    .describe("How Telegram answers the owner's voice note; set from Telegram's /voicereply menu."),
  voice: voice.default({ stt: DEFAULT_STT, tts: DEFAULT_TTS, sttBatchModel: DEFAULT_STT_BATCH_MODEL, waitLineMs: DEFAULT_WAIT_LINE_MS }).describe("The audio channel's speech models."),
  controller: controller.default({ llm: DEFAULT_LLM, allowlist: CONTROLLER_CHOICES.map((choice) => choice.model), mouth: DEFAULT_MOUTH, judge: DEFAULT_JUDGE })
    .describe("The controller's conversation model settings."),
  task: task.prefault(DEFAULT_TASK).describe("The background task model settings."),
  /** The controller's helper roles (s-role-1): one `{ model, allowlist }` per role name. */
  roles: roles.default({ vision: DEFAULT_VISION }).describe("The controller's helper role models."),
  /** The executor's sandbox and its domain allowlist (s-sbx-1); the default is `off` (s-open-1), `srt` is the strict mode. */
  executor: executor.default(DEFAULT_EXECUTOR).describe("The task executor's sandbox settings."),
  /** The gray-zone reviewer's models and per-task budget (s-rev-1). */
  reviewer: reviewer.default(DEFAULT_REVIEWER).describe("The reviewer that may allow a gray-zone action before the owner is asked."),
  /** The owner's notes and what may leave the Mac with them (s-mem-2). */
  memory: memory.default({ notesToExecutor: false }).describe("The owner's saved notes and what may travel with a task."),
  /** The self-wake turn's period (k-wake-1, k-wakenext-1). */
  /** Where a provider key may be typed (k-provstore-1); owner-only. */
  keys: keys.default({ page: false, telegram: false })
    .describe("Where a language-model provider key may be typed besides the owner's command line; both off by default."),
  wake: wake.default({ everyMinutes: 60 })
    .describe("The owner's period: how long after the newest turn of self the host's timer wakes it when the agent set no time; 0 turns the timer off."),
  web: web.default({ bind: "loopback", allowedHosts: [], publicUrl: "" })
    .describe("Controlled web listener binding, allowed remote hosts and mobile deep-link base URL; owner-only."),
  taps: taps.default({ inboxEnabled: true, gitEnabled: true, calendarMinutesAhead: 0 })
    .describe("Local proactive event taps feeding plain facts into self through the input door."),
  desktop: desktop.prefault({}).describe("The controlled desktop helper (k-desktop-1); off by default, owner-only."),
  browser: browser.prefault({}).describe("The isolated-profile browser preview (k-browser-1); off by default, owner-only."),
  relay: relay.prefault({}).describe("The end-to-end encrypted relay (k-relay-1); off by default, owner-only."),
  discord: discord.prefault({}).describe("The Discord channel (k-discord-1); off by default, owner-only."),
  webSearch: webSearch.prefault({}).describe("The web_search engine and grounding model (k-models-control-1)."),
  ptc: ptc.prefault({}).describe("Tool batches in controller turns (run_tool_batch, k-ptc-1); off by default, owner-only."),
});

export type AppConfig = z.infer<typeof ConfigSchema>;

export type VoiceNoteReply = AppConfig["voiceNoteReply"];

/** The code defaults: the schema parsed from nothing. */
export const defaultConfig = (): AppConfig => ConfigSchema.parse({});

/** The zod path of the first problem, for a one-line repair note. */
export const firstIssuePath = (error: z.ZodError): string => error.issues[0]?.path.join(".") || "(root)";
