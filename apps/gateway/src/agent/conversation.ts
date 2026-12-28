// One durable conversation across voice sessions: its public shape, and the open/rotate/close
// lifecycle around the harness root.
//
// Nothing in this directory calls back into this file: it calls `conversation-stream.ts` (deltas of
// one submission), `conversation-entries.ts` (the dream pass's export) and `conversation-prompts.ts`
// (the input texts), and
// re-exports their public names so every existing importer keeps `./conversation`.
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai/models";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import {
  Harness,
  LiveDoc,
  type AgentChange,
  type Registry,
  type Storage,
  type Submission,
  type Task,
  type TaskId,
  type TaskOptions,
} from "@earendil-works/pi-durable";
import type { Notification } from "../types";
import { readConversationEntries } from "./conversation-entries";
import type { ConversationEntry, ReadEntriesResult } from "./conversation-entries";
import { HANDOFF_INPUT, reportInput, userInput, type OwnerChannel } from "./conversation-prompts";
import { estimateTokens } from "./context-estimate";
import { stream, type Root, type TurnEnd, type TurnStream } from "./conversation-stream";
import { reasoningSplitExtension } from "./reasoning-split";
import { stripThinkExtension } from "./strip-think";

export type { ConversationEntry, ReadEntriesResult } from "./conversation-entries";
export { HANDOFF_INPUT } from "./conversation-prompts";
export { estimateTokens } from "./context-estimate";
export { finalRemainder } from "./conversation-stream";
export type { TurnEnd, TurnStream } from "./conversation-stream";

const context = BACKGROUND_CONTEXT;

export type Conversation = {
  /** Text deltas of one user turn; the last one is the final-entry remainder that TTS reads. */
  submit(
    text: string,
    options?: {
      heard?: string;
      channel?: OwnerChannel;
      tasks?: string;
      /** Where one of the turn's messages ends and a tool round begins, in delta order (d-seg-1). */
      onSegmentEnd?: () => void;
      /**
       * Pi's steer: a busy run takes the input after its current tool round, or as the next run
       * when it is writing its answer (k-bargein-1). Spoken owner turns only.
       */
      whenBusy?: "steer";
    },
  ): TurnStream;
  /**
   * The channel of the newest owner input: `undefined` for the page's spoken turns and until an
   * owner turn ran. `start_task` records it as the task's `started_via` (s-night-2).
   */
  lastOwnerChannel(): string | undefined;
  /**
   * One host-made turn on the owner conversation (task reports): the input handed to the
   * controller unchanged, its reply streamed out. The agent's own turns run in the coordinator's
   * conversation `self` (k-self-1).
   */
  event(input: string): TurnStream;
  /** A merged notification batch as one turn: `event(reportInput(batch))`. */
  announce(batch: Notification[]): TurnStream;
  /** The stop button, `/stop` and a lost page: withdraw the queued inputs and stop the running reply. */
  abort(): Promise<void>;
  /**
   * Barge-in (k-bargein-1): while a tool call runs nothing changes ("working"), so the work goes
   * on and the owner's steered words reach it after the result; otherwise it is `abort()` ("stopped").
   */
  interrupt(): Promise<"working" | "stopped">;
  /**
   * Replace the instructions every following request carries. `harness.root()` keeps the `agent`
   * it was created with, so the persona text is installed here, and never by reopening (p-a).
   * Waits for a rotation in progress: the handoff turn belongs to the old instructions.
   */
  configure(instructions: string): Promise<void>;
  /**
   * Switch the controller model with Pi's own `AgentChange` (s-tg-12). The stored model wins over
   * `agent` on every reopen, so `run.ts` also calls this at startup to return a restart to config.
   * Waits for a rotation in progress; the next request uses the new model.
   */
  setModel(choice: { provider: string; modelId: string; thinking: string }): Promise<void>;
  /** The model id the next request uses (what Pi Durable stored). */
  model(): Promise<string | undefined>;
  /**
   * A fresh context with no handoff: the owner asked for a new conversation. It waits for a
   * rotation, and Pi Durable places it at the next boundary, so a reset asked for inside a turn
   * never lands mid-stream: that turn ends at the boundary and the next one starts fresh (p-a).
   */
  reset(note?: string): Promise<void>;
  /** True while a rotation (handoff turn and reset) is in progress. */
  rotating(): boolean;
  /** True while an owner turn is in flight (s-tg-12: a model switch waits for the end). */
  busy(): boolean;
  /**
   * Rotate now, skipping the soft limit and the two-turn guard (the owner's /compact). It answers
   * "busy" at once when a rotation or a turn is live, "fresh" when no turn finished since the last
   * reset, "off" when the conversation does not rotate. Token counts are estimates of the context.
   */
  compact(): Promise<{
    outcome: RotationOutcome | "busy" | "fresh" | "off";
    beforeTokens: number;
    afterTokens: number;
  }>;
  /** The instructions the next request carries: what `configure` left, or the opening `agent`. */
  instructions(): Promise<string | undefined>;
  /** The deferred tools not loaded yet, by name (`agent.deferred`, k-chan-1): what `tool_search` can load. */
  deferredNames(): Promise<string[]>;
  /**
   * Create a background task on this conversation: the contact task, which no tool call starts
   * (r-b). The task is owned by this conversation and does not wait for it.
   */
  startTask<I, S extends { phase: string }, R, H extends object>(
    task: Task<I, S, R, H>,
    input: I,
    options: Omit<TaskOptions, "conversationId">,
    context?: Context,
  ): Promise<TaskId<R>>;
  /** Continue runs the last process left unfinished; call once after opening the storage. */
  resume(): void;
  /**
   * The owner's turns after a stored cursor, for the dream pass (dream.ts): user input and an
   * assistant's final text only. A rotation's reset and its handoff turn are not the owner's
   * words; tool calls, tool results and thinking are not memory.
   */
  readEntries(afterCursor: string | undefined): Promise<ReadEntriesResult>;
  /** Closes the harness, the storage and the bun:sqlite adapter; close once. */
  close(): Promise<void>;
};

/**
 * Session rotation: the owner sees one conversation, but the host ends the model context before it
 * grows past a soft limit and starts a fresh one carrying a handoff (docs/architecture.md 5).
 */
export type Rotation = {
  /** Estimated live-context tokens above which the host rotates; config.session.softLimitTokens. */
  softLimitTokens: number;
  /** Host-built lines (non-terminal tasks, pending approvals) appended to the model's handoff. */
  handoffNote?: () => Promise<string>;
};

export type OpenConversationOptions = {
  storage: Storage;
  models: Models | (() => Models);
  registry: Registry;
  /** Model, thinking level, tools and instructions the conversation runs with. */
  agent: AgentChange;
  /** Absent, the context never rotates and the caller keeps the whole history, as before. */
  rotation?: Rotation;
  /** Called when the last in-flight turn ends (s-tg-12: a waiting model switch lands here). */
  onIdle?: () => void;
};

/** How one rotation ended; every non-"rotated" outcome keeps the old context. */
export type RotationOutcome = "rotated" | "aborted" | "handoff_failed" | "empty_handoff" | "reset_failed";

/** A rotation needs this many finished turns after the previous one (flood guard). */
const MIN_TURNS_BETWEEN_ROTATIONS = 2;

/** One durable conversation across voice sessions; the same root is reopened after a restart. */
export async function openConversation(options: OpenConversationOptions): Promise<Conversation> {
  // The provider puts reasoning in the text; strip it before the reply is stored (s-think-1).
  options.registry.install(stripThinkExtension);
  // MiniMax: ask for the thinking in its own field so it never reaches the text (s-think-2).
  options.registry.install(reasoningSplitExtension);
  const harness = await Harness.open(
    options.storage,
    { models: options.models, registry: options.registry },
    context,
  );
  const root: Root = await harness.root(context, { agent: options.agent });
  /** The rotation in progress, its estimate read included: no owner turn lands inside one. */
  let rotating: Promise<void> | undefined;
  /** `abort()` arrived while a rotation ran: its handoff turn is dropped and the old context stays. */
  let rotationCancelled = false;
  /** Runs admitted or streaming now: a rotation starts only from zero, never mid-stream. */
  let live = 0;
  /** Finished turns since the last successful rotation; a fresh process may rotate at once. */
  let turnsSinceRotation = Number.POSITIVE_INFINITY;
  /** The channel of the newest owner input; the task tools read it (s-night-2). */
  let lastOwnerChannel: string | undefined;

  const rotationLog = (reason: string, error?: unknown) =>
    console.warn(
      `[rotation] ${reason}` +
        (error === undefined ? "" : `: ${error instanceof Error ? error.message : String(error)}`),
    );

  /** The handoff turn: one internal input, its whole reply collected and never returned. */
  const handoffTurn = async (): Promise<string> => {
    let text = "";
    for await (const delta of stream(root, () =>
      root.submit(
        { type: "input", content: HANDOFF_INPUT, requestId: crypto.randomUUID() },
        context,
      ),
    )) {
      text += delta;
    }
    return text.trim();
  };

  /** One rotation: the handoff turn, the host's note, then `reset`. Never resets without a handoff. */
  const rotateOnce = async (rotation: Rotation): Promise<RotationOutcome> => {
    // An abort that arrived while the estimate was read cancels the handoff turn entirely.
    if (rotationCancelled) {
      rotationLog("aborted, context kept");
      return "aborted";
    }
    let handoff: string;
    try {
      handoff = await handoffTurn();
    } catch (error) {
      // A failed handoff keeps the old context; the next turn's check retries.
      rotationLog("handoff_failed, context kept", error);
      return "handoff_failed";
    }
    if (rotationCancelled) {
      rotationLog("aborted, context kept");
      return "aborted";
    }
    if (handoff === "") {
      rotationLog("empty_handoff, context kept");
      return "empty_handoff";
    }
    let text = handoff;
    try {
      const note = (await rotation.handoffNote?.())?.trim() ?? "";
      if (note !== "") text = `${handoff}\n\n${note}`;
    } catch (error) {
      rotationLog("handoff_note_failed, handoff only", error);
    }
    if (rotationCancelled) {
      rotationLog("aborted, context kept");
      return "aborted";
    }
    try {
      await root.reset(text, context);
      turnsSinceRotation = 0;
      return "rotated";
    } catch (error) {
      rotationLog("reset_failed, context kept", error);
      return "reset_failed";
    }
  };

  /** Runs one rotation as `rotating`: turns wait for it, and a failure is logged, never thrown. */
  const track = (run: () => Promise<void>): Promise<void> => {
    rotationCancelled = false;
    const tracked: Promise<void> = run().finally(() => {
      if (rotating === tracked) rotating = undefined;
    });
    rotating = tracked;
    // Nobody awaits this; a failure is already logged and must not become an unhandled rejection.
    void tracked.catch(() => undefined);
    return tracked;
  };

  /**
   * Starts a rotation when the live context is over the soft limit and nothing runs. The caller
   * never waits for it; the next turn waits for `rotating`, so the handoff turn and the reset
   * always land before that turn.
   */
  const checkRotation = (): Promise<void> => {
    turnsSinceRotation += 1;
    const rotation = options.rotation;
    if (rotation === undefined) return Promise.resolve();
    if (rotating !== undefined) return rotating;
    if (live > 0) return Promise.resolve();
    // No flood: a rotation needs two finished turns since the last one, even if the handoff itself is big.
    if (turnsSinceRotation < MIN_TURNS_BETWEEN_ROTATIONS) return Promise.resolve();
    return track(async () => {
      const tokens = estimateTokens((await root.context(context)).messages);
      if (tokens <= rotation.softLimitTokens) return;
      await rotateOnce(rotation);
    });
  };

  const compact: Conversation["compact"] = async () => {
    const rotation = options.rotation;
    if (rotation === undefined) return { outcome: "off", beforeTokens: 0, afterTokens: 0 };
    if (rotating !== undefined || live > 0) return { outcome: "busy", beforeTokens: 0, afterTokens: 0 };
    if (turnsSinceRotation === 0) return { outcome: "fresh", beforeTokens: 0, afterTokens: 0 };
    let outcome: RotationOutcome = "aborted";
    let beforeTokens = 0;
    let afterTokens = 0;
    await track(async () => {
      beforeTokens = estimateTokens((await root.context(context)).messages);
      outcome = await rotateOnce(rotation);
      afterTokens = estimateTokens((await root.context(context)).messages);
    });
    return { outcome, beforeTokens, afterTokens };
  };

  /**
   * One owner turn: it waits for a rotation in progress, and its own end decides the next one. The
   * check runs when the run has truly ended, so a barge-in that abandons the reader still counts.
   */
  const turn = (admit: () => Promise<Submission>, onSegmentEnd?: () => void): TurnStream => {
    // The inner stream exists only once iteration starts (the turn stays lazy); its `ended` settles this one.
    let settle: (value: TurnEnd) => void = () => undefined;
    const turnEnd = new Promise<TurnEnd>((resolve) => {
      settle = resolve;
    });
    return {
      ended: turnEnd,
      async *[Symbol.asyncIterator]() {
        // Counted before the wait: a turn that is already here keeps a new rotation from starting,
        // and the wait keeps this turn out of the handoff turn's place in the context.
        live += 1;
        const inner = stream(
          root,
          async () => {
            await rotating;
            return admit();
          },
          () => {
            live -= 1;
            void ended();
          },
          onSegmentEnd,
        );
        void inner.ended.then(settle);
        for await (const delta of inner) yield delta;
      },
    };
  };

  /** One run ended: at zero `onIdle` and the rotation check follow. */
  const ended = async (): Promise<void> => {
    if (live > 0) {
      // A queued turn is still running: the idle work waits for the last one.
      void checkRotation();
      return;
    }
    options.onIdle?.();
    void checkRotation();
  };

  /**
   * One host-made turn: the input reaches the controller unchanged, exactly as `submit` hands it
   * the owner's words. `announce` calls it; a host event never touches
   * `lastOwnerChannel` (k-routine-1).
   */
  const event = (input: string): TurnStream =>
    turn(() => root.submit({ type: "input", content: input, requestId: crypto.randomUUID() }, context));

  const abort = async (): Promise<void> => {
    // A handoff turn ends here: the rotation is cancelled and the old context stays.
    if (rotating !== undefined) rotationCancelled = true;
    await root.abort(context);
  };

  return {
    event,
    submit: (text, submitOptions) => {
      lastOwnerChannel = submitOptions?.channel?.name;
      return turn(
        () =>
          root.submit(
            {
              type: "input",
              content: userInput(
                text,
                submitOptions?.heard,
                submitOptions?.channel,
                submitOptions?.tasks,
              ),
              requestId: crypto.randomUUID(),
              ...(submitOptions?.whenBusy === undefined ? {} : { whenBusy: submitOptions.whenBusy }),
            },
            context,
          ),
        submitOptions?.onSegmentEnd,
      );
    },
    lastOwnerChannel: () => lastOwnerChannel,
    announce: (batch) => event(reportInput(batch)),
    abort,
    interrupt: async () => {
      // Pi's own live document says whether a tool call is in flight.
      // The document lives only inside its commit, so the count is read there.
      const tools = await root.commit(async (tx) => (await tx.doc(LiveDoc, root.id)).tools?.length ?? 0, context);
      if (tools > 0) return "working";
      await abort();
      return "stopped";
    },
    configure: async (instructions) => {
      // A rotation's handoff turn and reset are the old context's; the change lands after them.
      await rotating;
      await root.configure({ instructions }, context);
    },
    setModel: async ({ provider, modelId, thinking }) => {
      await rotating;
      await root.configure({ model: { provider, modelId }, thinkingLevel: thinking as ModelThinkingLevel }, context);
    },
    model: async () => (await root.agent(context)).model?.modelId,
    reset: async (note) => {
      await rotating;
      await root.reset(note?.trim() ? note : undefined, context);
      turnsSinceRotation = 0;
    },
    rotating: () => rotating !== undefined,
    busy: () => live > 0,
    compact,
    instructions: async () => (await root.agent(context)).instructions,
    deferredNames: async () => (await root.agent(context)).deferred.map((tool) => tool.name),
    readEntries: (afterCursor) => readConversationEntries(root, afterCursor),
    async startTask<I, S extends { phase: string }, R, H extends object>(
      task: Task<I, S, R, H>,
      input: I,
      options: Omit<TaskOptions, "conversationId">,
      taskContext?: Context,
    ): Promise<TaskId<R>> {
      return root.commit((tx) => tx.createTask(task, input, options), taskContext ?? context);
    },
    resume: () => harness.resume(),
    close: () => harness.close(context),
  };
}
