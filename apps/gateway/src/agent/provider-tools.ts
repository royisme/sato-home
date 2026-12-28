// The brain's five provider tools (k-provtools-1, `docs/arch/providers.md`, "Telegram, and every conversation"):
// `provider_list`, `provider_save`, `provider_remove`, `provider_test` and `provider_key`. Every write goes through
// the one writer of pi's `models.json` (`config/pi-models-store.ts`) as `by: "agent"`; no parameter is a key and no
// result holds one. They are deferred, so `tool_search` loads them, and they are the brain's: the mouth's tool list
// is built in `controller/turn.ts` and never reads the registry.
//
// Callers: `agent/tools.ts` (`createTaskTools`, beside `createModelTools`); `wiring/tasks.ts` sets `host.providers` on
// the one store it builds for the page's routes too. A test passes a store over a temporary file, its own switches and
// a fake probe.

import { defineTool } from "@earendil-works/pi-durable";
import { arr, obj, opt, str } from "@earendil-works/pi-schema";
import type { PiModelsStore, ProviderView, WriteResult } from "../config/pi-models-store";
import { isPiAddress } from "../config/provider-models";
import type { BlockProbe } from "../ops/provider-probes";

/** The host side the five tools reach. */
export type ProviderHost = {
  /** The one writer of pi's `models.json`; every write of the gateway goes through it. */
  store: PiModelsStore;
  /** The owner's two switches for where a key may be typed, read now (D3). */
  keys(): { page: boolean; telegram: boolean };
  /** `probeBlock` of `ops/provider-probes.ts`. */
  probe(view: ProviderView, key: string | undefined, signal: AbortSignal): Promise<BlockProbe>;
};

const text = (value: string) => ({ output: [{ type: "text" as const, text: value }] });
const ABSENT = "Provider tools are not available here.";

/** The store's answer in words: what was done, or the refusal with its reason and, when it was stale, the version now. */
const writeAnswer = (result: WriteResult, done: string): string => {
  if (result.ok) return `${done}, version ${result.version}${result.keyDropped ? "; the stored key was dropped, because the address moved" : ""}`;
  if (result.kind === "stale") return `refused: ${result.reason}; the version now is ${result.version}`;
  if (result.kind === "busy") return `busy: ${result.reason}`;
  return `refused: ${result.reason}`;
};

/** `host` is read at call time, as `host.models` is: a test that builds the tools alone passes none. */
export function createProviderTools(host: () => ProviderHost | undefined) {
  const list = defineTool({
    name: "provider_list",
    description:
      "Lists the language-model providers in pi's models.json, the file every pi on this Mac reads: each block's name, API kind, base URL, key state (none, set, variable or command; never the key), models and the settings that use it, the version of the file, and the owner's switches for where a key may be typed (keys.page, keys.telegram).",
    parameters: obj({}),
    replay: "safe",
    deferred: true,
    execute: async () => {
      const held = host();
      if (held === undefined) return text(ABSENT);
      const reading = held.store.read();
      return text(JSON.stringify({
        version: reading.version,
        keys: held.keys(),
        providers: reading.blocks.map((block) => ({ ...block, users: held.store.users(block.name) })),
        ...(reading.error === undefined ? {} : { error: reading.error }),
      }));
    },
  });

  const save = defineTool({
    name: "provider_save",
    description:
      "Adds or changes one provider block in pi's models.json, the file every pi on this Mac reads. Takes the name, the ids of the models to keep, the version from provider_list, and the API kind and base URL of a provider that is not built into pi. Returns saved with the new version, or the refusal with its reason; only a version that is no longer current (stale) is refused with the version now. A save that moves the address or the API keeps no stored key, because a key follows its address. A provider built into pi keeps its address, and a block that a setting uses is not moved; the refusal names the setting. A save made while another write of the file runs or waits is answered busy, and nothing is written. Takes and returns no key.",
    parameters: obj({
      name: str({ minLength: 1 }),
      api: opt(str({ minLength: 1 })),
      baseUrl: opt(str({ minLength: 1 })),
      models: arr(obj({ id: str({ minLength: 1 }) })),
      version: str(),
    }),
    replay: "unsafe",
    deferred: true,
    execute: async (args) => {
      const held = host();
      if (held === undefined) return text(ABSENT);
      const { name, api, baseUrl, models, version } = args;
      // Built from the declared fields only, each model as `{ id }`: no extra property reaches the store's key-capable input.
      return text(writeAnswer(await held.store.save({
        name,
        models: models.map((model) => ({ id: model.id })),
        ...(api === undefined ? {} : { api }),
        ...(baseUrl === undefined ? {} : { baseUrl }),
      }, version, "agent"), "saved"));
    },
  });

  const remove = defineTool({
    name: "provider_remove",
    description:
      "Removes one provider block from pi's models.json, the file every pi on this Mac reads. Takes the name and the version from provider_list. Returns removed with the new version, or the refusal with its reason; only a version that is no longer current (stale) is refused with the version now. A block that a setting uses is not removed, and the refusal names the setting. A removal made while another write of the file runs or waits is answered busy, and nothing is written. Takes and returns no key.",
    parameters: obj({ name: str({ minLength: 1 }), version: str() }),
    replay: "unsafe",
    deferred: true,
    execute: async (args) => {
      const held = host();
      if (held === undefined) return text(ABSENT);
      return text(writeAnswer(await held.store.remove(args.name, args.version, "agent"), "removed"));
    },
  });

  const test = defineTool({
    name: "provider_test",
    description:
      "Reads one provider block's model list from the block's own address, with its stored key, and returns whether it answered, the HTTP status and the model ids, leaving out any id that holds the key. Sends nothing to a block the gateway does not call or to one whose model has its own address; the result says why. Ends within 10 s or when the turn is cut. Takes and returns no key.",
    parameters: obj({ name: str({ minLength: 1 }) }),
    replay: "unsafe",
    deferred: true,
    execute: async (args, _api, context) => {
      const held = host();
      if (held === undefined) return text(ABSENT);
      const target = held.store.forProbe(args.name);
      if (target === undefined) return text(`no such provider: ${args.name}`);
      const probe = await held.probe(target.view, target.key, context.abortSignal ?? new AbortController().signal);
      const reason = probe.error === undefined ? "" : `: ${probe.error}`;
      return text(probe.ok
        ? `ok, status ${probe.status}${reason}; models: ${probe.models.join(", ")}`
        : `failed, status ${probe.status}${reason}`);
    },
  });

  const key = defineTool({
    name: "provider_key",
    description:
      "Says where the owner can type the key of one provider block now: on the Mac, `homeagent provider key <name>`, and the host of the block's base URL, which the key goes to. An unknown name is answered as such. Takes and returns no key.",
    parameters: obj({ name: str({ minLength: 1 }) }),
    replay: "safe",
    deferred: true,
    execute: async (args) => {
      const held = host();
      if (held === undefined) return text(ABSENT);
      const block = held.store.read().blocks.find((one) => one.name === args.name);
      if (block === undefined) return text(`no such provider: ${args.name}`);
      const to = isPiAddress(block.baseUrl) ? ` goes to ${new URL(block.baseUrl).host}` : " has no address of its own";
      return text(`A key for ${block.name}${to}. It can be typed on the Mac: homeagent provider key ${block.name}.`);
    },
  });

  return [list, save, remove, test, key] as const;
}
