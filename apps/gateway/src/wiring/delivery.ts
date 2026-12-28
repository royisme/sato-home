// Startup stage 7 of `run.ts`: the delivery of task results (d-runsplit-1). It builds the coordinator's
// delivery over the channel ports, then what hands a result to the phone (the escalation, the contact task and its
// extension), and routes the controller's announcements through it. Only `run.ts` imports it.

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineExtension } from "@earendil-works/pi-durable";
import { createDelivery } from "../coordinator/delivery";
import { messageOf } from "../voice-loop";
import { config } from "../config";
import { createContactTask, startContact } from "../reach/contact";
import { nightFacts } from "../reach/night-send";
import { sendsAtNight } from "../reach/quiet";
import { telegramDeliveryPort } from "../channels/telegram/telegram-sent";
import { createEscalation } from "../channels/telegram/telegram-escalate";
import { isStopped } from "../channels/telegram/telegram-stop";
import { workDirOf } from "../agent/layout";
import { taskTitle } from "../agent/task-model";
import { isThread } from "../coordinator/journal";
import { createStageLog } from "../ops/log";
import type { Base } from "./base";
import type { Main } from "./conversation";
import type { Jobs } from "./jobs";
import type { Tasks } from "./tasks";
import type { Turns } from "./controller";
import type { Channels } from "./channels";

export function wireDelivery(base: Base, tasks: Tasks, main: Main, jobs: Jobs, turns: Turns, channels: Channels) {
  const { logStage } = base;
  const { db, journal, threads, registry, real, host } = tasks;
  const { api } = jobs;
  const { intake, voiceRooms } = turns;
  const { loop, sentLog, telegramChannel } = channels;
  // What the night rule reads: the task's age and the owner's last message (s-quiet-1).
  const nightDeps = { database: db.database, presence: real.presence };
  const delivery = createDelivery({ database: db.database, notifier: real.notifier, journal, wake: intake.wake, oneMind: turns.oneMind, threads, quiet: () => config.quietHours, nightFacts: (row) => nightFacts(nightDeps, row),
    now: () => Date.now(), onStage: createStageLog("coordinator/delivery.ts"), ports: { telegram: telegramDeliveryPort(() => telegramChannel.telegram, sentLog, (error) => logStage("journal_failed", { message: messageOf(error) })),
      // A thread's wake turn goes into its Telegram topic, or nowhere (k-tgtopic-1).
      thread: (conv) => telegramChannel.threadPort(conv), get device() { return voiceRooms.device?.port(); }, get page() { return voiceRooms.page?.port(); },
      get chat() { return channels.conversations.chatPort(); } } });
  // Intake is built first and calls delivery back, so it waits for it here (d-nolater-2).
  intake.wakeThrough({ runWake: (...args) => delivery.runWake(...args), onOwnerIdle: () => delivery.take().catch(() => logStage("delivery_failed")) });
  // The conversation a call runs in names how its task began: a `self` turn's is its input's (k-self-1),
  // whose tasks follow the unattended policy. Telegram, threads and `chat` share the attended text policy.
  // On the old conversation, use the channel of the turn in flight, which the night rule reads (s-night-2).
  host.startedVia = (id) => { const conv = threads.convOf(id);
    return conv === "self" ? delivery.selfVia() : conv === "telegram" || conv === "chat" || (conv !== undefined && isThread(conv)) ? "telegram" : main.conversation.lastOwnerChannel() === undefined ? "voice" : "telegram"; };
  // A task with no `cwd` runs in the work directory of the conversation that started it (k-rundir-2);
  // an id that names no conversation gives none, so the durable default stands.
  host.workDir = (id) => { const conv = threads.convOf(id);
    return conv === undefined ? undefined : workDirOf(config.workspace.root, threads.nameOf(conv)); };
  const reach = createEscalation({
    notifier: real.notifier,
    telegram: telegramChannel.telegram,
    requests: real.controller,
    stopped: (taskId, revision) => isStopped(db.database, taskId, revision),
    // The phone's prefix is the task's own name, never its uuid (s-done-1).
    title: (taskId) => taskTitle(db.database, taskId),
    now: () => Date.now(),
    // The Telegram text follows the owner's configured language (s-i18n-tg).
    language: () => config.language,
    // A thread's task is told in its topic (k-tgtopic-1).
    topic: (taskId) => telegramChannel.taskTopic(taskId),
    // A task result or the owner's reminder that goes to the phone is a Telegram turn of the agent's (k-self-1).
    handOff: (row) => delivery.toPhone(row),
    onStage: createStageLog("channels/telegram/telegram-escalate.ts"),
  });
  const contactTask = createContactTask({
    notifier: real.notifier,
    presence: real.presence,
    scheduler: { requestAnnouncement: (batch, onAckWindow) => loop.speak(batch, onAckWindow) },
    now: () => Date.now(),
    quiet: config.quietHours,
    // The retries are used up: the row goes to the phone instead of the voice.
    onExhausted: (notification) => reach.onExhausted(notification),
    sendText: (notification) => reach.sendText(notification),
    // A write to the row that failed is one diagnostic line.
    onStage: createStageLog("reach/contact.ts"),
  });
  registry.install(defineExtension({ name: "homeagent-reach", tasks: [contactTask] }));
  real.controller.announceThrough(async (notification) => {
    if (notification.kind !== "note" && notification.kind !== "self_input" && notification.kind !== "finding" && notification.kind !== "think") loop.show(notification);
    if (await delivery.moved(notification)) { void delivery.take().catch(() => logStage("delivery_failed")); return; }
    void startContact({ contactTask, context: BACKGROUND_CONTEXT }, api, notification.id).catch(
      (error) => logStage("contact_failed", { message: messageOf(error) }),
    );
    // An approval that blocks a task goes to the phone at once (architecture 9).
    if (notification.kind === "approval_needed") {
      void reach
        .escalateApproval(notification)
        .catch((error) => logStage("escalate_failed", { message: messageOf(error) }));
    } else if (
      sendsAtNight(Date.now(), config.quietHours, await nightFacts(nightDeps, notification))
    ) {
      // At night the row stays in the night queue; the text is the only thing that goes out now.
      void reach
        .sendText(notification)
        .catch((error) => logStage("night_send_failed", { message: messageOf(error) }));
    }
  });
  return { delivery };
}

export type Deliver = ReturnType<typeof wireDelivery>;
