// Startup stage 8 of `run.ts`: serving (d-runsplit-1). It settles a restart's leftovers, starts the poll,
// the voice rooms, the self check and both watchdogs, then registers the shutdown. Only `run.ts` imports it.

import { recoverUnanswered } from "../coordinator/recover";
import { PAGE_TEXT_TAG } from "../channels/page/conversations";
import { reapTerminalExecutors, recoverTasks } from "../agent/recover";
import { ACTIVE_SQL } from "../agent/task-model";
import { config } from "../config";
import { startSelf } from "../ops/self";
import { executorHealth } from "../executor/health";
import { startWatchdog } from "../ops/watchdog";
import { OK, SELF_RESTART } from "../ops/exit-codes";
import { onShutdown } from "../ops/shutdown";
import { createStageLog } from "../ops/log";
import { envSecretValues } from "../agent/memory";
import { wireExtensions } from "./extensions";
import type { Base } from "./base";
import type { Main } from "./conversation";
import type { Jobs } from "./jobs";
import type { Tasks } from "./tasks";
import type { Turns } from "./controller";
import type { Channels } from "./channels";
import type { Deliver } from "./delivery";

export async function startServing(base: Base, tasks: Tasks, main: Main, jobs: Jobs, turns: Turns, channels: Channels, deliver: Deliver) {
  const { logStage, supervised, stopStartupWatchdog, env, lifecycle, gatewayLog, choice, catalog, shared } = base;
  const { db, journal, real, controller, toolCatalog, settings } = tasks;
  const { conversation } = main;
  const { providerHealth, health } = jobs;
  const { deviceChannel, voiceRooms, refreshPersona, speech, intake } = turns;
  const { loop, telegramChannel } = channels;
  const { delivery } = deliver;
  // d-cardorder-1: the first card was built before the Telegram channel existed, so it said "not
  // configured". Rebuilt once now, before `resume()`, so a regenerated cut-off reply sees the channel.
  await refreshPersona();
  // Every definition the tasks need is in the registry by now.
  conversation.resume();

  // A restart's leftovers are settled before the owner can answer anything (c-b, i47): the previous
  // executor's process group is killed, a stored session resumed, an in-flight tool left to the
  // owner, and a request the old process parked invalidated, so a "yes" now approves nothing.
  const recovery = await recoverTasks(real.deps);
  logStage("recovery", { ...recovery });

  // A Telegram message the last run never answered is answered now, before the poll starts (k-coord-1):
  // main's, then each thread's whose topic lives, answered in that topic (k-tgtopic-1). A thread with no
  // live topic is not retaken: its answer could reach no topic. Words the owner typed on the page are
  // skipped, because the page answers them and the phone must not (k-pagechat-1).
  await telegramChannel.load();
  const count = await recoverUnanswered({ conv: "telegram", database: db.database, retake: (seq, text, tag, picked) => telegramChannel.retake(seq, text, tag, undefined, picked), onStage: logStage });
  let threads = 0;
  for (const { conv, topic } of telegramChannel.lives()) {
    threads += await recoverUnanswered({ conv, database: db.database, skipTag: PAGE_TEXT_TAG, retake: (seq, text, tag, picked) => telegramChannel.retake(seq, text, tag, topic, picked), onStage: logStage });
  }
  logStage("telegram_retaken", { count, threads });
  delivery.start(); // k-deliver-1: after owner recovery, pending results take the same wake path.
  await voiceRooms.start({
    env, intake, journal, speech, database: db.database,
    onBoard: (board) => deviceChannel?.joined(board),
    onMicrophone: (state) => deviceChannel?.microphoneReported(state),
    onStandby: (conv, cause) => void delivery.standby(conv, cause),
    onStage: createStageLog("channels/voice/session.ts"),
  });
  // The poll starts only once a restart's requests are settled (above): an old tap that survived
  // the seen file must find its request invalidated, not answerable.
  telegramChannel?.start();
  // The provider probes start with the channel: the first cycle may find a dead key, and the
  // channel is already there to carry the line.
  providerHealth.start(telegramChannel.telegram);
  // The Wave 4 extensions (k-wave4wire-1): all off by default, so nothing starts; a failed start never stops this one (E3).
  const extensions = await wireExtensions({
    config: settings(), env, runDir: config.workspace.root, envValues: () => envSecretValues(env, shared.keys),
    browserSettings: () => settings().browser, onStage: createStageLog("wiring/extensions.ts"),
  });
  // k-browsertools-1: the browser_* tools drive this host; it starts nothing while browser.enabled is off.
  tasks.attachBrowser(extensions.browserHost);
  // The gateway's own check and self-update (s-self-1): the executor's sandbox and the configured
  // model are tested at start, and a new build starts when the checkout's HEAD moves.
  startSelf({
    active: async () => (await db.database.get(ACTIVE_SQL)) !== undefined,
    controller,
    loop,
    presence: real.presence,
    playing: () => voiceRooms.device?.sound()?.current() !== undefined,
    catalog,
    model: choice.controller(),
    executor: () => executorHealth(config.executor.kind),
    telegram: () => telegramChannel.telegram,
    language: () => config.language,
    supervised,
    onStage: createStageLog("ops/self.ts"),
    exit: (reason) => { lifecycle.markExit(reason); process.exit(SELF_RESTART); },
  });
  stopStartupWatchdog?.();
  health?.resetLag();
  const stopWatchdog = health === undefined ? undefined : startWatchdog({
    probe: async () => { const results = await health.run(); health.resetLag(); return results; },
    reap: () => reapTerminalExecutors(real.deps),
    exit: (names, code) => { lifecycle.markExit(`watchdog: ${names.join(", ")}`); process.exit(code); },
    onStage: createStageLog("ops/watchdog.ts"),
  });
  await lifecycle.announce(recovery);

  console.log(`homeagent server on http://127.0.0.1:${loop.port} - open it and click enable (Ctrl-C stops)`);

  onShutdown((signal) => { lifecycle.markExit(signal); gatewayLog.exited(); }, [
    () => intake.close(), () => stopWatchdog?.(), () => health?.stop(), () => providerHealth.stop(), () => delivery.stop(),
    () => telegramChannel.stop(), () => loop.stop(), () => voiceRooms.stop(), () => extensions.stop(),
    // k-brainmcp-1: close every brain MCP server before the gateway exits.
    () => toolCatalog.close(),
    // `conversation.close()` closes the harness, its storage and this same SQLite connection; a
    // second `db.close()` checkpoints a closed database and throws "Database has closed".
    () => conversation.close(),
  ], OK);
}
