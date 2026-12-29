// The agent's own inputs (k-self-1): the start note, the self-wake and the dream each write an input
// row of the conversation `self`; delivery takes it to a turn there. Kept apart from the voice
// transport to keep both modules under 500 lines.
import { personaDirOf } from "./agent/layout";
import type { Conversation } from "./agent/conversation";
import type { ContextUse } from "./controller/turn";
import type { Conv } from "./coordinator/journal";
import type { TaskController } from "./agent/tools";
import { config, persisted } from "./config";
import { liveConfig, refreshLiveConfig } from "./config/store";
import { dreamInput, dreamJobOf } from "./ops/dream-turn";
import { createEventTapsJob } from "./ops/event-taps";
import { frictionJobOf } from "./ops/friction-note";
import type { HostJob } from "./ops/host-tick";
import { idleCompactJobOf } from "./ops/idle-compact";
import { idleJobOf } from "./ops/idle-note";
import { startJobOf, wakeInput, wakeJobOf, wakeNote } from "./ops/wake";
import { readWakeDelta } from "./ops/wake-delta";
import type { Stage } from "./ops/log";
import type { Notifier } from "./reach/notify";
import { isQuiet } from "./reach/quiet";
import type { VoiceLoopOptions } from "./voice-loop-types";

/**
 * What the jobs read of `VoiceLoopOptions`: their own inputs only, so a test builds them without
 * the page's transport and speech service.
 */
type VoiceBackgroundOptions = Pick<VoiceLoopOptions, "database" | "presence" | "label" | "inputDoor" | "compactTurn"> & {
  conversation: Pick<Conversation, "readEntries">;
  controller: Pick<TaskController, "announce">;
  notifier?: Pick<Notifier, "enqueue">;
  /** The controller's newest brain reading of a conversation (`controller.contextOf`), which the idle note states (k-idlefacts-1). */
  contextOf?(conv: Conv): ContextUse | undefined;
};

export function voiceBackgroundJobs(
  options: VoiceBackgroundOptions,
  stage: Stage,
): { start?: HostJob; wake?: HostJob; dream?: HostJob; idle?: HostJob; idleCompact?: HostJob; taps?: HostJob; friction?: HostJob } {
  const { conversation, controller, database, notifier, presence } = options;
  if (notifier === undefined || presence === undefined) return {};
  // A run with no thread index names every conversation by itself: then no thread exists to name.
  const label = options.label ?? ((conv: string) => conv);
  const personaDir = personaDirOf(config.workspace.root);
  const timeZone = config.quietHours.timeZone;
  const announce = (notification: Parameters<NonNullable<TaskController["announce"]>>[0]) =>
    controller.announce?.(notification);
  const start = startJobOf({ personaDir, presence, notifier, announce, timeZone, onStage: stage });
  const everyMinutes = () => config.wake.everyMinutes;
  const wake = wakeJobOf({
    database,
    everyMinutes,
    quiet: (now) => isQuiet(now, config.quietHours),
    notifier,
    announce,
    // k-wakedelta-1: what changed since the last reply in `self`, read right before the input is built.
    readDelta: () => readWakeDelta(database, label),
    onStage: stage,
    input: (now, lastOwner, choice, delta) =>
      wakeInput(now, timeZone, {
        lastOwner, label, present: presence.reading().present, choice, everyMinutes: everyMinutes(), note: wakeNote(personaDir),
        ...(delta === undefined ? {} : { delta }),
      }),
  });
  const dream = dreamJobOf({
    database, conversation, presence, notifier, announce,
    personaDir,
    input: (now, row, entries, journal, library, friction, overlap) =>
      dreamInput(now, timeZone, personaDir, row, entries, journal, label, library, friction, overlap),
    onStage: stage,
  });
  const idle = idleJobOf({
    database, notifier, announce, timeZone,
    onStage: stage,
    oneMind: () => { refreshLiveConfig(); return !persisted.controller.mouth.enabled; },
    ...(options.contextOf === undefined ? {} : { contextOf: options.contextOf }),
  });
  // k-frictionfacts-1: a command head that began bash calls in 3 or more tasks this week becomes one note to `self`.
  const friction = frictionJobOf({ database, notifier, announce, onStage: stage });
  const taps = options.inputDoor === undefined
    ? undefined
    : createEventTapsJob({
        workspaceRoot: config.workspace.root,
        door: options.inputDoor,
        settings: () => {
          refreshLiveConfig();
          return (liveConfig.current ?? persisted).taps;
        },
        timeZone,
        onStage: stage,
      });
  const compact = options.compactTurn;
  const idleCompact = compact === undefined
    ? undefined
    : idleCompactJobOf({ database, timeZone, onStage: stage, isBusy: (conv) => compact.isBusy(conv), runCompactTurn: (conv, input, signal) => compact.runCompactTurn(conv, input, signal) });
  // The owner's next message cancels the silent turn at once (d-compact-isolation-1).
  if (idleCompact !== undefined) compact?.cancelThrough?.((conv) => idleCompact.cancel(conv));
  return { start, wake, dream, idle, friction, ...(taps === undefined ? {} : { taps }), ...(idleCompact === undefined ? {} : { idleCompact }) };
}
