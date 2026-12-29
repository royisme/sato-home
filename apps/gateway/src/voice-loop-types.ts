// The injected types of `voice-loop.ts`: what `startVoiceLoop` takes and returns. A pure type
// module — no runtime code — so the wiring file stays small. Who imports it: `voice-loop.ts`
// (which re-exports both types) and, through it, `main.ts`.

import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import type { Approvals } from "./agent/approvals";
import type { Conversation } from "./agent/conversation";
import type { ContextUse } from "./controller/turn";
import type { Conv } from "./coordinator/journal";
import type { History } from "./agent/history";
import type { OpenNotes } from "./agent/open-notes";
import type { TaskController } from "./agent/tools";
import type { Notifier } from "./reach/notify";
import type { OwnerTurns } from "./owner-turn";
import type { Presence } from "./reach/presence";
import type { Reminders } from "./reach/reminders";
import type { Routines } from "./reach/routines";
import type { Notification } from "./types";
import type { HealthReport } from "./ops/health";
import type { DeviceOptions } from "./channels/page/device-server";
import type { DeviceDoor } from "./channels/device/device-door";
import type { InputDoor } from "./coordinator/input-door";
import type { Label } from "./coordinator/threads";
import type { ArtifactsDoor } from "./channels/page/artifacts";
import type { BotsDoor } from "./channels/page/bots";
import type { ConversationsDoor } from "./channels/page/conversations";
import type { GatewayState } from "./channels/page/gateway";
import type { LibraryDoor } from "./channels/page/library";
import type { ProvidersDoor } from "./channels/page/providers";
import type { ModelsDoor } from "./channels/page/models";
import type { Bench } from "./ops/bench-run";
import type { QuestionsDoor } from "./channels/page/page-questions";
import type { TaskStreamDoor } from "./channels/page/task-stream";
import type { WorkspaceDoor } from "./channels/page/workspace";
import type { WorkdeskDoor } from "./channels/page/workdesk";
import type { WebAuthConfig } from "./channels/page/page-auth";
import type { LivekitEnv } from "./channels/page/page-room-token";
import type { Lang } from "./voice/host-lines";
import type { Speech, SpeechEnv } from "./voice/speech";
import type { Clock } from "./voice/turn";
import type { TurnTiming } from "./voice/turn-timings";

/** What `startVoiceLoop` needs: the conversation, the task side and the voice edges, all injected. */
export type VoiceLoopOptions = {
  /** The env allowlist from `config.ts`: the dream turn scrubs its values from what it writes. */
  env: SpeechEnv;
  database: SqliteDatabase;
  conversation: Conversation;
  /** The one owner turn, built by `run.ts` and shared with Telegram (d-peers-1). */
  ownerTurns: OwnerTurns;
  /** The speech service, built by `run.ts` and shared with Telegram (d-peers-1). */
  speech: Speech;
  controller: TaskController;
  /** The controller's newest brain reading of a conversation (`controller.contextOf`), which the idle note states (k-idlefacts-1). */
  contextOf?(conv: Conv): ContextUse | undefined;
  /**
   * Plan B silent compaction fallback (k-compactplanb-1): busy check and the isolated silent turn runner
   * (`controller/compact-turn.ts`). `cancelThrough` hands the job's `cancel` back to the wiring, which
   * calls it from intake's `onOwnerInput` (d-compact-isolation-1).
   */
  compactTurn?: {
    isBusy(conv: Conv): boolean;
    runCompactTurn(conv: Conv, input: string, signal: AbortSignal): Promise<unknown>;
    cancelThrough?(cancel: (conv: Conv) => void): void;
  };
  /** The real wiring's approval bridge: its due requests are expired and said every 30 s. */
  approvals?: Approvals;
  /** The real wiring's notifier: its rows are expired and its night queue released every 30 s. */
  notifier?: Notifier;
  /** The real wiring's reminders: a due one becomes a notification in the same 30 s loop (p-e). */
  reminders?: Reminders;
  routines?: Routines;
  /** The real wiring's presence: the page's state and the owner's speech feed it. */
  presence?: Presence;
  /**
   * The job that resumes a task parked for a usage limit (s-quota-1); the real wiring builds it
   * from the task side, and the same 30 s loop asks it every tick.
   */
  quota?: { run(now: number): Promise<unknown> };
  /**
   * The gateway's own verify run of a new build (s-verify-4); the real wiring builds it from the
   * task side, and the same 30 s loop asks it every tick.
   */
  verify?: { run(now: number): Promise<unknown> };
  /** 0 asks the kernel for a free port, which the smoke test uses. */
  port: number;
  health?(): Promise<HealthReport>;
  /** The LAN device listener (s-dev-1); absent means none. */
  device?: DeviceOptions;
  /** The loopback door to the device tools (k-devctl-1), served under `/device/`. */
  deviceDoor?: DeviceDoor;
  /** The loopback door for a program's input to `self` (k-input-1), served under `/input`. */
  inputDoor?: InputDoor;
  /** The text the agent reads for a conversation (`threads.label`, k-spaceid-1); absent in a run with no thread index. */
  label?: Label;
  /** The page's text view of the threads (k-pagechat-1): the list, the lines, a typed send and a stop. */
  conversations?: ConversationsDoor;
  /** The owner's bot routes (k-botstore-1): list, create, change and delete bots, and set a space's members. */
  bots?: BotsDoor;
  /** The owner's read-only library routes (k-libread-1): routines, memory files and skills. */
  library?: LibraryDoor;
  /** The owner's provider routes (k-provstore-1): list, add, change and remove pi's provider blocks, and test one. */
  providers?: ProvidersDoor;
  /** The task questions' routes (evo-a2): the page answers a single-choice question and reads its status. */
  questions?: QuestionsDoor;
  /** A task's read-only tool stream (k-execstream-1): `GET /api/tasks/:id/stream`. */
  taskStream?: TaskStreamDoor;
  /** A space's read-only files, diff and tasks (k-webui-artifact-1): `GET /api/workspace/*`. */
  workspace?: WorkspaceDoor;
  /** The agent's named work across conversations (k-artifacts-1): `GET /api/artifacts`. */
  artifacts?: ArtifactsDoor;
  /** The chat app's read-only search and capability status (k-webui-workdesk-1): `GET /api/workdesk/*`. */
  workdesk?: WorkdeskDoor;
  /** The owner's model settings and Workbench batches pass through to the same protected page routes. */
  models?: ModelsDoor & { bench?: Bench };
  /** Controlled remote web access & session auth (k-webauth-1). */
  webAuth?: WebAuthConfig;
  /** Optional home directory where `run/door.token` (mode 0600) is persisted while the gateway runs. */
  doorTokenHome?: string;
  /** LiveKit credentials for `GET /voice/token` on the page server (k-lkpage-1). */
  livekit?: LivekitEnv;
  /** 0 starts no timer; the smoke test calls `mockEvent()` itself. */
  mockDelayMs?: number;
  /** Every stage line of the voice modules, one JSON line each. */
  onStage?(stage: string, fields?: Record<string, unknown>): void;
  /** Injected by `test/harness.ts`: the quiet tail and ack window do not wait. */
  clock?: Clock;
  /**
   * The Today sheet's history (s-ui-a): `readHistory` over the real database, read per state
   * push. Absent, the sheet shows the empty day in the configured zone.
   */
  history?(nowMs: number): History | Promise<History>;
  /**
   * OPEN.md's sections (s-ui-a): the value `run()` holds, read on start and after each saved
   * edit. Absent, the notes tab shows its empty state.
   */
  notes?(): OpenNotes | null;
  /** One timing row per finished user turn (s-lat-1): the real wiring persists it in SQLite. */
  saveTiming?(timing: TurnTiming): void;
};

export type VoiceLoop = {
  port: number;
  /** One mock task event: a task starts and finishes, its notification is announced. */
  mockEvent(): Promise<"acknowledged" | "returned_pending">;
  /** The `state` message the page shows; the smoke test asserts on it. */
  state(): GatewayState;
  /** Show one notification on the page's status view. */
  show(notification: Notification): void;
  /**
   * Speak one batch through the scheduler: the channel the contact task speaks on (r-b).
   * `onAckWindow` is called with the batch ids when the ack window opens (i51).
   */
  speak(
    batch: Notification[],
    onAckWindow?: (ids: string[]) => void,
  ): Promise<"acknowledged" | "returned_pending">;
  /** Speak one fixed line without the model: the missed-message line (r-c). */
  say(text: string): Promise<"spoken" | "returned_pending">;
  /** A request answered on another channel (Telegram): the spoken window on it closes (s-tg-3). */
  oralApprovalGone(requestId: string): void;
  /** Mints a 10-minute single-use mobile sign-in URL when `web.publicUrl` is set (k-webauth-1). */
  issueWebLink?(nextPath?: string): string | undefined;
  /** The language of the host's own fixed lines: the owner's last spoken language (s-i18n-gw). */
  language(): Lang;
  stop(): Promise<void>;
};
