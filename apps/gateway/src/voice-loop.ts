// The voice loop wiring, moved out of `main.ts` (which re-exports it): `startVoiceLoop` builds one
// voice loop over the local page, with mock or real task events. Wiring only:
//   gateway -> one Turn per page (VAD, STT, conversation, sentence TTS, playback)
//   SpeechScheduler -> announcements through the same Turn; ack window
//   TurnRouting -> the newest connection takes the announcements; when it ends, the newest
//   connection that is left takes them over (s-dev-2)
//   MockTaskController -> a mock task that starts and finishes, announced through the scheduler
// The owner turn and the speech service are taken from `run.ts`, which hands the same values to
// Telegram (d-peers-1).
// Who calls it: `run.ts` (the entry) and `main.ts` (re-export); the host timer and jobs live under `ops/`, never imported back.

import { MockTaskController } from "./agent/mock-tasks";
import { config } from "./config";
import { hostJobsOf, jobAlarmOf } from "./ops/host-jobs";
import { startHostTick } from "./ops/host-tick";
import { createVoiceState } from "./voice-state";
import type { Notification } from "./types";
import { approvalAskSource } from "./voice/approval-ask";
import { startGateway } from "./channels/page/gateway";
import { CascadeProvider } from "./voice/cascade-provider";
import { SpokenLanguage } from "./voice/host-lines";
import { voiceBackgroundJobs } from "./voice-background";
import { pickPersonaWaitLine } from "./agent/wait-lines";
import { OralApproval } from "./voice/oral-approval";
import { Playback } from "./voice/playback";
import { questionAskSource } from "./voice/question-ask";
import { SpeechScheduler } from "./voice/scheduler";
import { Turn, type Clock, type TurnOptions } from "./voice/turn";
import { EnergyVad } from "./voice/vad";
import type { VoiceLoop, VoiceLoopOptions } from "./voice-loop-types";

export type { VoiceLoopOptions, VoiceLoop } from "./voice-loop-types";
export { KEYS_REQUIRED } from "./voice/speech";
/** The wall-clock `Clock` the oral window arms its timer on when no test clock is injected. */
const wallClock: Clock = {
  now: () => Date.now(),
  setTimer: (callback, ms) => setTimeout(callback, ms),
  clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};
/** The spoken-approval window sees the page Turn's final before the model does. */
export function interceptFor(
  oral: { interceptFinal: NonNullable<TurnOptions["interceptFinal"]> },
): Pick<TurnOptions, "interceptFinal"> {
  return { interceptFinal: (final) => oral.interceptFinal(final) };
}

/**
 * The live Turns and the one the routing goes to. The newest connection is the target; when its page
 * goes away, the newest Turn that is left takes over, so the other page still hears
 * the announcements (s-dev-2).
 */
export class TurnRouting {
  /** Every live Turn, in connection order: the last one is the newest. */
  readonly turns = new Set<Turn>();
  /** The Turn the announcements go to. */
  current: Turn | undefined;

  /** A connection came in: it is the newest one, so it takes the routing. */
  add(turn: Turn): void {
    this.turns.add(turn);
    this.current = turn;
  }

  /**
   * The Turn whose page went away. It leaves the set and the routing falls back to the
   * newest Turn still connected; a Turn that was not routing changes nothing.
   */
  drop(turn: Turn): void {
    this.turns.delete(turn);
    if (this.current !== turn) return;
    // The set keeps the connection order, so its last Turn is the newest one that is left.
    this.current = [...this.turns].at(-1);
  }

  /** The announcement: the Turn that is routing speaks it; without one, nobody heard it. */
  async speak(deltas: AsyncIterable<string>, notificationIds?: string[]): Promise<"played" | "interrupted"> {
    const turn = this.current;
    if (turn === undefined) return "interrupted";
    return turn.speak(deltas, notificationIds);
  }
}

/** Wire the voice loop and start the gateway. The caller owns the database and the conversation. */
export function startVoiceLoop(options: VoiceLoopOptions): VoiceLoop {
  const stage = options.onStage ?? (() => {});
  const { database, controller, conversation, ownerTurns, speech } = options;
  const clock = options.clock;
  /** Epoch milliseconds of the loop's clock: the harness pins one, a real run reads the wall clock. */
  const nowMs = () => (clock === undefined ? Date.now() : clock.now());

  /** The page's ack for `ack{notificationId}` removes it from the status view. */
  const announced = new Map<string, Notification>();

  /** The live Turns and where the routing goes: the newest connection, or the newest one left. */
  const routing = new TurnRouting();
  // The language of the host's own lines: the config default until the owner has spoken, then the
  // last language they actually used (i79).
  const spoken = new SpokenLanguage(config.voice.defaultLang);

  // The oral approval window (s-oral-3): the scheduler reports its announcement moments, the Turn
  // reports its finals and playback ends, and the host itself applies the owner's spoken answer.
  // Created after the scheduler (its confirm line speaks through it) and read lazily by the
  // scheduler's hook below, so the two reference each other without a construction cycle.
  let oral: OralApproval | undefined;
  const scheduler = new SpeechScheduler({
    // Nothing connected means nothing was heard: the announcement goes back to pending.
    speak: (deltas, ids) => routing.speak(deltas, ids),
    // A batch of only questions is the host's own fixed line, in the owner's language: the task
    // asks and the owner answers on the phone (s-ask-3). A batch of only approval asks is the
    // host's own fixed lines too (i79). Every other batch is the conversation's spoken summary.
    announce: (batch) =>
      questionAskSource(batch, { language: () => spoken.current }) ??
      approvalAskSource(batch, {
        requests: () => controller.requests?.() ?? [],
        language: () => spoken.current,
      }) ??
      conversation.announce(batch),
    activity: () => routing.current?.activity ?? "idle",
    // The approval window opens with the host's own ask and closes with the batch's outcome.
    onAnnouncement: (batch, phase) => oral?.onAnnouncement(batch, phase),
    onStage: stage,
    ...(clock === undefined ? {} : { clock }),
  });
  const oralApproval = new OralApproval({
    controller,
    sayLine: (text) => scheduler.requestLine(text),
    language: () => spoken.current,
    config: config.voice.approval,
    now: nowMs,
    clock: clock ?? wallClock,
    onStage: stage,
    // The phase or the request changed (s-oral-4): the page's status view must say so.
    onChange: () => gateway.sendState(),
  });
  oral = oralApproval;

  // The owner turn is `run.ts`'s (`owner-turn.ts`, d-peers-1): one path for every owner turn,
  // shared with Telegram.
  const { ownerTurn } = ownerTurns;

  // The agent's own inputs to `self` (k-self-1, k-idle-1, k-taps-1): the start note, the self-wake, the dream, the idle note and local taps.
  const { start, wake, dream, idle, idleCompact, taps, friction } = voiceBackgroundJobs(options, stage);

  // A barge-in stops the sound; the conversation stops its run only when no tool call is in flight,
  // and the owner's spoken words steer into a run that goes on (k-bargein-1). The stop button aborts.
  const turnsConversation = {
    submit: async function* (
      text: string,
      submitOptions?: { heard?: string },
    ): AsyncIterable<string> {
      yield* ownerTurn(text, { ...submitOptions, whenBusy: "steer" });
    },
    abort: () => conversation.abort(),
    interrupt: () => conversation.interrupt(),
  };

  // The page's status view state — `compose`, `readState`, `stateNow` — moved to voice-state.ts.
  const { readState, stateNow } = createVoiceState({
    scheduler,
    controller,
    announced,
    oral: () => oralApproval.view(),
    ...(options.history === undefined ? {} : { history: options.history }),
    ...(options.notes === undefined ? {} : { notes: options.notes }),
    timeZone: config.quietHours.timeZone,
    now: nowMs,
  });

  const gateway = startGateway({
    port: options.port,
    ...(options.device === undefined ? {} : { device: options.device }),
    ...(options.deviceDoor === undefined ? {} : { deviceDoor: options.deviceDoor }),
    ...(options.inputDoor === undefined ? {} : { inputDoor: options.inputDoor }),
    ...(options.conversations === undefined ? {} : { conversations: options.conversations }),
    ...(options.bots === undefined ? {} : { bots: options.bots }),
    ...(options.library === undefined ? {} : { library: options.library }),
    ...(options.providers === undefined ? {} : { providers: options.providers }),
    ...(options.questions === undefined ? {} : { questions: options.questions }),
    ...(options.taskStream === undefined ? {} : { taskStream: options.taskStream }),
    ...(options.workspace === undefined ? {} : { workspace: options.workspace }),
    ...(options.artifacts === undefined ? {} : { artifacts: options.artifacts }),
    ...(options.workdesk === undefined ? {} : { workdesk: options.workdesk }),
    ...(options.models === undefined ? {} : { models: options.models }),
    ...(options.webAuth === undefined ? {} : { webAuth: options.webAuth }),
    ...(options.doorTokenHome === undefined ? {} : { doorTokenHome: options.doorTokenHome }),
    ...(options.livekit === undefined ? {} : { livekit: options.livekit }),
    ...(options.health === undefined ? {} : { health: options.health }),
    createTurn(send) {
      const playback = new Playback({ send, database });
      const vad = new EnergyVad(config.voice.vad);
      // The cascade behind the seam (s-voice-seam): one STT session per turn, one TTS stream per
      // sentence.
      const provider = new CascadeProvider({ stt: speech.stt, tts: speech.tts, now: nowMs, onStage: stage });
      const turn: Turn = new Turn({
        vad,
        provider,
        conversation: turnsConversation,
        playback,
        // The owner's voice is a presence signal: the contact task waits for the quiet moment (r-b).
        onSpeechStart: (atMs) => options.presence?.onSpeech(atMs),
        // The caption panel's voice events: the Turn knows the STT and reply moments it can see.
        // The final transcription also tells the host what language the owner speaks (i79).
        onVoiceEvent: (event) => {
          if (event.event === "STT_FINAL" && event.text !== undefined) spoken.heard(event.text);
          send(JSON.stringify(event));
        },
        // The approval window sees the final before the model does (s-oral-3).
        ...interceptFor(oralApproval),
        onPlaybackEnd: (atMs) => oralApproval.onPlaybackEnd(atMs),
        onTiming: (t) => options.saveTiming?.(t),
        onStage: stage,
        waitLine: { ms: config.voice.waitLineMs, pick: pickPersonaWaitLine }, // k-filler-1
        ...(clock === undefined ? {} : { clock }),
      });
      routing.add(turn);
      return {
        onFrame: (pcm) => turn.onFrame(pcm),
        onPlaybackAck: (ack) => turn.onPlaybackAck(ack),
        stopReply: () => turn.stopReply(),
        // The page went away (reload, closed tab): its Turn is over, and the routing falls back to
        // the newest Turn that is left (s-dev-2).
        onDisconnect: () => {
          turn.onDisconnect();
          routing.drop(turn);
        },
      };
    },
    state: readState,
    onClientState: (state) => {
      // The page's state is a presence signal: the contact task speaks only when it is there (r-b).
      options.presence?.onClientState(state);
      stage("client_state", { ...state });
    },
    onNotificationAck: (notificationId) => {
      announced.delete(notificationId);
      scheduler.onNotificationAck(notificationId);
    },
    // `stop{taskId}`: the owner stops the task itself, the same path `cancel_task` takes.
    onStopTask: async (taskId) => {
      await controller.cancel(taskId, "stopped from the page");
    },
    // `approval`: the decision is the controller's `answer`, with the revision and digest shown;
    // the page is the channel, and it heard nothing the host transcribes (i79). An applied answer
    // also closes the spoken window on that request, so the next pending one is asked (s-oral-4).
    onApproval: async (requestId, decision, revision, digest) => {
      const result = await controller.answer(requestId, decision, revision, digest, { via: "page" });
      if (result === "approved" || result === "denied" || result === "refused")
        oralApproval.requestGone(requestId);
      return result;
    },
  });

  // The real controller's notifications go to the page and through the scheduler, as the mock's do.
  // Speech is not awaited: `notify` is called from a task's own loop, and the ack window is 10 s.
  const show = (notification: Notification): void => {
    announced.set(notification.id, notification);
    gateway.sendState();
  };
  // The mock/no-notifier path; run.ts replaces it on the real path (i43).
  controller.announceThrough?.((notification) => {
    show(notification);
    void scheduler
      .requestAnnouncement([notification])
      .catch((error) => stage("announce_failed", { message: messageOf(error) }));
  });

  const stopHostTick = startHostTick({
    jobs: hostJobsOf({
      quota: options.quota,
      verify: options.verify,
      notifier: options.notifier,
      reminders: options.reminders,
      routines: options.routines,
      ...(start === undefined ? {} : { start }),
      ...(wake === undefined ? {} : { wake }),
      ...(dream === undefined ? {} : { dream }),
      ...(idle === undefined ? {} : { idle }),
      ...(idleCompact === undefined ? {} : { idleCompact }),
      ...(taps === undefined ? {} : { taps }),
      ...(friction === undefined ? {} : { friction }),
      approvals: options.approvals,
      controller,
      // No spoken ask may outlive the request that expired (s-oral-4).
      requestGone: (requestId) => oralApproval.requestGone(requestId),
    }),
    clock,
    ...(options.notifier === undefined ? {} : { alarm: jobAlarmOf(options.notifier, controller) }),
  });

  /** `mockEvent` is the m1 mock's: the real controller completes through its executor, never on demand. */
  const mock = controller instanceof MockTaskController ? controller : undefined;

  let mockEvents = 0;
  const mockEvent = async (): Promise<"acknowledged" | "returned_pending"> => {
    if (mock === undefined) throw new Error("only the mock controller fires mock events");
    const started = await controller.start({
      requestKey: `mock:${++mockEvents}`,
      objective: "the mock task of the voice loop",
      constraints: [],
      acceptance: ["the mock checks pass"],
    });
    if ("refused" in started) return "returned_pending";
    const notification = mock.complete(started.taskId, "mock checks passed");
    announced.set(notification.id, notification);
    stage("mock_event", { task_id: notification.taskId, kind: notification.kind });
    // The page's status view changes without a message from the page: push it.
    gateway.sendState();
    return scheduler.requestAnnouncement([notification]);
  };

  const timer =
    options.mockDelayMs === undefined || options.mockDelayMs === 0
      ? undefined
      : setTimeout(
          () => void mockEvent().catch((error) => stage("mock_event_failed", { message: messageOf(error) })),
          options.mockDelayMs,
        );

  return {
    port: gateway.port,
    mockEvent,
    state: stateNow,
    show,
    speak: (batch, onAckWindow) => scheduler.requestAnnouncement(batch, onAckWindow),
    say: (text) => scheduler.requestLine(text),
    // The Telegram buttons' answer reaches the window exactly as the page's does (s-tg-3).
    oralApprovalGone: (requestId) => oralApproval.requestGone(requestId),
    issueWebLink: (nextPath) => gateway.issueWebLink(nextPath),
    language: () => spoken.current,
    async stop() {
      if (timer !== undefined) clearTimeout(timer);
      stopHostTick();
      await gateway.stop();
      for (const turn of routing.turns) turn.close();
    },
  };
}

export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
