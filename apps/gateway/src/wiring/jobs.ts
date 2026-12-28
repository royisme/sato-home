// Startup stage 4 of `run.ts`: the skill library, the host jobs and the health (d-runsplit-1). It builds
// what runs beside the turns: reminders, routines, the quota job, the provider health and the health
// holder. Only `run.ts` imports it.

import { createSkillLoop, ensureSkillLibrary, migrateSkillLibrary, skillLibraryRoot } from "../agent/skill-loop";
import { splitToolsFile } from "../agent/tool-notes";
import type { StartApi } from "../agent/tools";
import { DISTRIBUTION } from "../config/distribution";
import { ROLE_NAMES } from "../config/schema";
import { config } from "../config";
import { createHostJobs, createQuotaJob } from "../ops/host-jobs";
import { createHealth } from "../ops/health";
import { startProviderHealth } from "../ops/provider-health";
import { providerKeys } from "../ops/provider-probes";
import { createStageLog } from "../ops/log";
import type { Base } from "./base";
import type { Main } from "./conversation";
import type { Tasks } from "./tasks";

export function wireJobs(base: Base, tasks: Tasks, main: Main) {
  const { logStage, supervised, env, shared, choice } = base;
  const { db, preflight, real, controller, featuresDir, host } = tasks;
  const { conversation } = main;
  // The skill library (s-loop-1): the scaffold is created at start (no skill is seeded, r-skillseed-2), and after
  // each task a long one gets the review round.
  const skillRoot = skillLibraryRoot(config.workspace.root);
  if (migrateSkillLibrary(config.workspace.root)) logStage("skill_lib_renamed", { to: skillRoot });
  const split = splitToolsFile(skillRoot);
  if (split !== undefined) {
    if ("split" in split) logStage("tool_notes_split", { notes: split.split });
    else logStage("tool_notes_split_skipped", { reason: split.skipped });
  }
  ensureSkillLibrary(skillRoot);
  Object.assign(real.deps, { skillRoot, featuresRoot: featuresDir, sharedKeyNames: Object.keys(shared.keys).sort(),
    host: { webSearch: host.webSearch, webFetch: host.webFetch, runFeature: host.runFeature } });
  real.deps.skillLoop = createSkillLoop({
    database: db.database,
    root: skillRoot,
    review: real.deps,
    onStage: createStageLog("agent/skill-loop.ts"),
  });
  const api: StartApi = {
    createTask: (task, input, options, taskContext) =>
      conversation.startTask(task, input, options, taskContext),
  };
  const { reminders, routines, verify } = createHostJobs({
    database: db.database,
    notifier: real.notifier,
    controller,
    onStage: createStageLog("ops/host-jobs.ts"),
  });
  host.reminders = reminders;
  // s-quota-1: the job that resumes a task parked for a usage limit. It drives the same task
  // side the executor runs on, so a task that waited for the limit starts again by itself.
  const quota = createQuotaJob(real.deps);
  // The routine tools' host (s-routine-2): the rows start enabled;
  // the Telegram `/routines` button turns one off.
  host.routines = routines;

  // The provider health (s-health-1): the keys are the ones the server already reads, and the
  // channel's client comes with `start` (wiring/start.ts), so this is built before the Telegram channel.
  const providerHealth = startProviderHealth({
    keys: providerKeys({ providers: config.providers, env, magpie: DISTRIBUTION.readPrivateEndpoint() }),
    language: () => config.language,
    onStage: createStageLog("ops/provider-health.ts"),
  });
  const health = supervised
    ? createHealth({
        probes: preflight,
        // The provider states are the body's own field: a degraded provider is not a failed probe.
        providers: () => providerHealth.status(),
        // The role models by name (s-role-1), read live so a switch shows without a restart.
        roles: () => ROLE_NAMES.map((role) => ({ name: role, model: choice.roleModel(role) })),
      })
    : undefined;
  return { api, reminders, routines, verify, quota, providerHealth, health };
}

export type Jobs = ReturnType<typeof wireJobs>;
