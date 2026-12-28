// The PATH a task's own commands see (s-novel-3). The gateway may run with a PATH that lacks
// `~/.local/bin`, where the owner's host programs live (`sonovel-cf` and the `so-novel-rs` it calls), and
// the model should not have to know that. The directory is appended, so no program found today is shadowed
// (host-exec.ts does the same for its own runner).
// Caller: executor/index.ts (`startExecutor`, the one place both backends are started).

import { join } from "node:path";

export function withLocalBin(env: Record<string, string | undefined>): Record<string, string | undefined> {
  if (env.HOME === undefined || env.HOME === "") return env;
  const bin = join(env.HOME, ".local/bin");
  if ((env.PATH ?? "").split(":").includes(bin)) return env;
  return { ...env, PATH: [env.PATH, bin].filter(Boolean).join(":") };
}
