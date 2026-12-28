import { sameValue } from "../config/diff";
import type { AppConfig } from "../config/schema";

/** The Wave 4 sections the agent may never change (k-wave4wire-1). */
const WAVE4_SECTIONS = ["desktop", "browser", "relay", "discord", "ptc"] as const;

/** The first owner-only path changed between two effective configs. */
export function protectedConfigChange(before: AppConfig, after: AppConfig): string | undefined {
  if (!sameValue(before.task.allowlist, after.task.allowlist)) return "task.allowlist";
  if (!sameValue(before.controller.allowlist, after.controller.allowlist)) return "controller.allowlist";
  for (const name of Object.keys(after.roles) as (keyof AppConfig["roles"])[]) {
    if (!sameValue(before.roles[name].allowlist, after.roles[name].allowlist)) return `roles.${name}.allowlist`;
  }
  if (!sameValue(before.executor.sandbox, after.executor.sandbox)) return "executor.sandbox";
  // s-rev-1: what may allow a gray-zone action is the owner's to loosen, never the controller's.
  if (!sameValue(before.reviewer.models, after.reviewer.models)) return "reviewer.models";
  if (!sameValue(before.reviewer.maxPerTask, after.reviewer.maxPerTask)) return "reviewer.maxPerTask";
  // k-provstore-1: where a provider key may be typed is the owner's switch, never the agent's.
  if (before.keys.page !== after.keys.page) return "keys.page";
  if (before.keys.telegram !== after.keys.telegram) return "keys.telegram";
  // k-webauth-1: network listener exposure and remote host allowlist are owner-only switches.
  if (before.web.bind !== after.web.bind) return "web.bind";
  if (!sameValue(before.web.allowedHosts, after.web.allowedHosts)) return "web.allowedHosts";
  if (before.web.publicUrl !== after.web.publicUrl) return "web.publicUrl";
  // k-wave4wire-1: the Wave 4 capabilities reach the desktop, a browser, the network or a run of many tools,
  // so only the owner turns them on or loosens them.
  for (const section of WAVE4_SECTIONS) {
    if (!sameValue(before[section], after[section])) return section;
  }
  return undefined;
}
