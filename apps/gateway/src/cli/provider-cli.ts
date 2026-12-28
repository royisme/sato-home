// `homeagent provider list|key` (k-provstore-1, `docs/arch/providers.md`): the owner's command line over pi's
// `models.json` through its one writer (`config/pi-models-store.ts`). `list` prints each block's view, never a key;
// `key <name>` reads a key from a no-echo prompt on a terminal, else from stdin, never from an argument (C7, C8), and
// sets it while the block's address is the one read just before. It needs no running gateway: k-provall-1's sync
// takes the file again at the next turn. Caller: `cli/main.ts`; tests pass a temporary file, a temporary home, a fake
// `EnvIo` and a stage sink.

import { join } from "node:path";
import { createPiModelsStore, NAME_RULE, piAuthLogout, type ProviderView } from "../config/pi-models-store";
import { loadConfig, homeDir } from "../config/store";
import { piSkipReasons } from "../channels/page/providers";
import { createStageLog, type Stage } from "../ops/log";
import type { CliIo } from "./config-cli";
import type { EnvIo } from "./env-cli";

type Env = Record<string, string | undefined>;

export type ProviderCliDeps = {
  /** pi's models.json. */
  path: string;
  shell: Env;
  onStage?: Stage;
};

const storeOf = (deps: ProviderCliDeps) => createPiModelsStore({
  path: deps.path,
  backupsDir: join(homeDir(deps.shell), "backups"),
  config: () => loadConfig(deps.shell).config,
  skips: piSkipReasons,
  // `list` and `key` never move or remove a block, so this logout never runs from the command line.
  logout: piAuthLogout,
  onStage: deps.onStage ?? createStageLog("cli/provider-cli.ts"),
});

/** One block on one line: its name, address, key state and models; never a key or a header value. */
const lineOf = (view: ProviderView): string => [
  view.name,
  `api: ${view.api ?? "-"}`,
  `baseUrl: ${view.baseUrl ?? "-"}`,
  `key: ${view.key}`,
  `models: ${view.models.length === 0 ? "-" : view.models.map((model) => model.id).join(", ")}`,
  ...(view.headers ? ["headers"] : []),
  ...(view.oauth ? ["oauth"] : []),
  ...(view.modelAddress ? ["a model has its own address"] : []),
  ...(view.skip === undefined ? [] : [`not called by the gateway: ${view.skip}`]),
].join("  ");

export function providerListCommand(io: CliIo, deps: ProviderCliDeps): number {
  const reading = storeOf(deps).read();
  if (reading.error !== undefined) {
    io.err(reading.error);
    return 1;
  }
  if (reading.blocks.length === 0) {
    io.out("none");
    return 0;
  }
  for (const view of reading.blocks) io.out(lineOf(view));
  return 0;
}

export async function providerKeyCommand(name: string, io: EnvIo, deps: ProviderCliDeps): Promise<number> {
  // A name that fails the writer's rule is not echoed: it can be a pasted key.
  if (!NAME_RULE.test(name)) {
    io.err("error: the name is not a provider name (1 to 40 of a-z, 0-9, '.', '_', '-')");
    return 1;
  }
  const store = storeOf(deps);
  const reading = store.read();
  if (reading.error !== undefined) {
    io.err(reading.error);
    return 1;
  }
  const view = reading.blocks.find((block) => block.name === name);
  if (view === undefined) {
    // Not echoed either: a pasted key can fit the name rule.
    io.err("error: unknown provider");
    return 1;
  }
  const typed = io.readSecret === undefined ? (await io.readStdin?.())?.replace(/\r?\n$/, "") : await io.readSecret(`key for ${name}`);
  if (typed === undefined) {
    io.err(`no key for ${name}: run in a terminal or pipe it on stdin`);
    return 1;
  }
  const result = await store.setKey(name, typed, { ...(view.api === undefined ? {} : { api: view.api }), ...(view.baseUrl === undefined ? {} : { baseUrl: view.baseUrl }) });
  if (!result.ok) {
    io.err(`error: ${result.reason}`);
    return 1;
  }
  io.out(`key set for ${name}; the gateway takes it at its next turn`);
  return 0;
}
