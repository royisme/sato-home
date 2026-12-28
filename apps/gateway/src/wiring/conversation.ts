// Startup stage 3 of `run.ts`: the old conversation, which the page and the board keep (d-runsplit-1).
// It opens it, sets its model and gives the host its reset, its start channel and its memory actions.
// Only `run.ts` imports it.

import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { join } from "node:path";
import { openConversation } from "../agent/conversation";
import { withFallbackModel } from "../agent/pi-providers";
import { CONTROLLER_CHOICES } from "../config/model-lists";
import { createHandoffNote } from "../agent/handoff-note";
import { createMemoryActions, envSecretValues } from "../agent/memory";
import { readOpenNotes, type OpenNotes } from "../agent/open-notes";
import { HOST_PREFIX } from "../agent/persona";
import { config } from "../config";
import { messageOf } from "../voice-loop";
import { createStageLog } from "../ops/log";
import type { Base } from "./base";
import type { Tasks } from "./tasks";

export async function openMain(base: Base, tasks: Tasks) {
  const { logStage, env, shared, models, choice } = base;
  const { db, journal, threads, registry, controller, host, personaDir } = tasks;
  const handoffNote = createHandoffNote(db.database, controller);
  const conversation = await openConversation({
    storage: await SqliteStorage.open(db.database),
    // pi Durable looks the brain's pair up on every run: one it lacks runs on the default (k-provall-1); `known` keeps the plain registry.
    models: withFallbackModel(models, CONTROLLER_CHOICES[0]!, logStage),
    registry,
    agent: {
      model: { provider: choice.controller().provider, modelId: choice.controller().model },
      thinkingLevel: choice.controller().thinking as ModelThinkingLevel,
      // The host prefix only: `harness.root()` keeps this `agent`, so the persona text is read now
      // and installed with `configure`, and again when a persona file changes (p-a).
      instructions: HOST_PREFIX,
    },
    // Past the soft limit the host ends the context and continues in a fresh one carrying a short
    // handoff, so a turn never re-sends a growing history (docs/architecture.md section 5).
    onIdle: () => void choice.settle().catch((error) => logStage("model_settle_failed", { message: messageOf(error) })),
    rotation: {
      softLimitTokens: config.session.softLimitTokens,
      handoffNote,
    },
  });
  // A coordinator conversation's reset is a `reset` row in its journal (k-coord-1); the old one resets as before.
  host.reset = async (id) => {
    const conv = threads.convOf(id); await (conv === undefined ? conversation.reset() : journal.add({ kind: "reset", conv, payload: {} })); };
  // Pi Durable keeps the stored model over `agent` on every reopen: set it again from config (the
  // saved choice) before `resume()`, so a restart never runs, or regenerates a cut-off reply on,
  // a stale model.
  await conversation.setModel({ provider: choice.controller().provider, modelId: choice.controller().model, thinking: choice.controller().thinking });

  // The Today sheet re-reads OPEN.md on start and after a saved edit; a failed read keeps the
  // last good value.
  const openNotesPath = join(personaDir, "OPEN.md");
  let openNotes: OpenNotes | null = null;
  const refreshOpenNotes = (): Promise<void> =>
    readOpenNotes(openNotesPath).then(
      (notes) => {
        openNotes = notes;
      },
      (error) => logStage("open_notes_failed", { message: messageOf(error) }),
    );
  void refreshOpenNotes();
  host.memory = createMemoryActions({
    personaDir,
    runDir: config.workspace.root,
    database: db.database,
    timeZone: config.quietHours.timeZone,
    label: threads.label,
    // k-ftssearch-1: a search's default scope follows the conversation of the call.
    convOf: (id) => threads.convOf(id),
    envValues: envSecretValues(env, shared.keys),
    refreshOpenNotes,
    // A refusal logs the pattern's name here and nowhere the model can see (RULES: no keys in logs).
    onStage: createStageLog("agent/memory.ts"),
  });
  return { conversation, notes: () => openNotes };
}

export type Main = Awaited<ReturnType<typeof openMain>>;
