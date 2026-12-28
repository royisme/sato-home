// The owner's provider routes on the page (k-provstore-1, `docs/arch/providers.md`, "The page: the owner's form"):
// list pi's provider blocks, add one, change one, remove one and read one block's model list. Every write goes
// through the one writer of `models.json` (`config/pi-models-store.ts`) as `by: "owner"`, with the version the page
// read. The page's token proves a local program, not the owner (`cli/device.ts`), so the writer's address rules bind
// these routes too. While the owner's `keys.page` is off, a body that has a `key` field is refused; no answer holds
// a key.
//
// Callers: `gateway.ts` serves these routes under `/api/providers` behind the page's token and origin checks;
// `wiring/channels.ts` builds the door; `cli/provider-cli.ts` takes `piSkipReasons` for its store. A test passes a
// store over a temporary file, its own `keys.page` and a fake probe.

import { createPiFile } from "../../agent/pi-providers";
import type { ModelInput, PiModelsStore, ProviderView, SaveInput, WriteResult } from "../../config/pi-models-store";
import type { BlockProbe } from "../../ops/provider-probes";
import { jsonBody } from "./conversations";

/** A read of these routes is not cacheable: the page reads again after every write. */
const NO_STORE = { "cache-control": "no-store" };

/** The refusal of a body that has a key while the page may not take one. */
const KEYS_PAGE_OFF = "keys.page is off";

const PREFIX = "/api/providers/";
const TEST_SUFFIX = "/test";

/**
 * k-provall-1's skip reason of each block in a file's text, read by the gateway's own reader of pi's file
 * (`agent/pi-providers.ts`) over the text the writer hashed, so the reasons are those of the same bytes. Only the
 * reason is taken from a block: a callable block carries its key.
 */
export function piSkipReasons(text: string): ReadonlyMap<string, string> {
  const reading = createPiFile({
    path: "models.json",
    fs: { statSync: () => ({ size: text.length, mtimeMs: 0, ino: 0 }), readFileSync: () => text },
  }).read();
  if (!reading.ok) return new Map();
  return new Map(reading.blocks.flatMap((block): [string, string][] => (block.skip === undefined ? [] : [[block.name, block.skip]])));
}

export type ProvidersDeps = {
  store: PiModelsStore;
  /** The owner's `keys.page` now (the live config). */
  keysPage(): boolean;
  /** `probeBlock` of `ops/provider-probes.ts`. */
  probe(view: ProviderView, key: string | undefined, signal: AbortSignal): Promise<BlockProbe>;
};

export type ProvidersDoor = ReturnType<typeof createProvidersDoor>;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export function createProvidersDoor(deps: ProvidersDeps) {
  const refused = (message: string): Response => new Response(message, { status: 400 });

  /** A write's answer: saved 200 or 201 with the new version, stale 409 with the version now, refused 400, failed 500. */
  const answer = (result: WriteResult, status: number): Response => {
    if (result.ok) return Response.json({ version: result.version, keyDropped: result.keyDropped }, { status, headers: NO_STORE });
    if (result.kind === "stale") return Response.json({ version: result.version }, { status: 409, headers: NO_STORE });
    return new Response(result.reason, { status: result.kind === "failed" ? 500 : 400 });
  };

  /** A body's fields as the writer's input, each checked for its type; an empty key keeps the stored one. */
  const inputOf = (name: string, body: Record<string, unknown>): { input: SaveInput; version: string } | { response: Response } => {
    if (Object.hasOwn(body, "key") && !deps.keysPage()) return { response: new Response(KEYS_PAGE_OFF, { status: 403 }) };
    const { api, baseUrl, models, key, version } = body;
    if (typeof version !== "string") return { response: refused("version is a string") };
    if (api !== undefined && typeof api !== "string") return { response: refused("api is a string") };
    if (baseUrl !== undefined && typeof baseUrl !== "string") return { response: refused("baseUrl is a string") };
    if (key !== undefined && typeof key !== "string") return { response: refused("key is a string") };
    if (!Array.isArray(models) || !models.every((model) => isRecord(model) && typeof model.id === "string" && model.id !== "")) {
      return { response: refused("models is a list of objects, each with an id") };
    }
    return {
      version,
      input: {
        name,
        ...(api === undefined ? {} : { api }),
        ...(baseUrl === undefined ? {} : { baseUrl }),
        // The boundary: each entry was checked above to be an object with a string id.
        models: models as ModelInput[],
        ...(key === undefined || key === "" ? {} : { key }),
      },
    };
  };

  const has = (name: string): boolean => deps.store.read().blocks.some((block) => block.name === name);

  return {
    /** Every block's view with the settings that use it, the version, and whether the page may take a key. */
    list: () => {
      const reading = deps.store.read();
      return {
        version: reading.version,
        keysPage: deps.keysPage(),
        providers: reading.blocks.map((block) => ({ ...block, users: deps.store.users(block.name) })),
        ...(reading.error === undefined ? {} : { error: reading.error }),
      };
    },
    add: async (body: Record<string, unknown>): Promise<Response> => {
      const name = body.name;
      if (typeof name !== "string") return refused("name is a string");
      const checked = inputOf(name, body);
      if ("response" in checked) return checked.response;
      if (has(name)) return refused("a provider of that name exists");
      return answer(await deps.store.save(checked.input, checked.version, "owner"), 201);
    },
    change: async (name: string, body: Record<string, unknown>): Promise<Response> => {
      const checked = inputOf(name, body);
      if ("response" in checked) return checked.response;
      if (!has(name)) return new Response("no such provider", { status: 404 });
      return answer(await deps.store.save(checked.input, checked.version, "owner"), 200);
    },
    remove: async (name: string, version: string | null): Promise<Response> => {
      if (version === null) return refused("version is required");
      return answer(await deps.store.remove(name, version, "owner"), 200);
    },
    /** One block's model list, its address and key from one reading; the answer is the probe's, which never holds the key. */
    test: async (name: string, signal: AbortSignal): Promise<Response> => {
      const target = deps.store.forProbe(name);
      if (target === undefined) return new Response("no such provider", { status: 404 });
      return Response.json(await deps.probe(target.view, target.key, signal), { headers: NO_STORE });
    },
  };
}

/**
 * One `/api/providers...` request, after the page's token and origin checks that `gateway.ts` makes as it does for
 * `/api/bots`: the routes of the door above, `404` without a door. `lift` takes the server's idle timeout off the
 * test's one request, because the probe may wait as long as that timeout.
 */
export async function handleProvidersRequest(request: Request, url: URL, door: ProvidersDoor | undefined, lift?: (request: Request) => void): Promise<Response> {
  if (door === undefined) return new Response("no providers door", { status: 404 });
  if (request.method === "GET" && url.pathname === "/api/providers") return Response.json(door.list(), { headers: NO_STORE });
  if (request.method === "POST" && url.pathname === "/api/providers") {
    const parsed = await jsonBody(request);
    return "refused" in parsed ? new Response(parsed.refused, { status: 400 }) : door.add(parsed.body);
  }
  if (!url.pathname.startsWith(PREFIX)) return new Response("not found", { status: 404 });
  const rest = url.pathname.slice(PREFIX.length);
  const testing = request.method === "POST" && rest.endsWith(TEST_SUFFIX);
  let name: string;
  try {
    name = decodeURIComponent(testing ? rest.slice(0, -TEST_SUFFIX.length) : rest);
  } catch {
    return new Response("the provider name in the path is not URL-encoded", { status: 400 });
  }
  if (testing) {
    lift?.(request);
    return door.test(name, request.signal);
  }
  if (request.method === "DELETE") return door.remove(name, url.searchParams.get("version"));
  if (request.method !== "PUT") return new Response("not found", { status: 404 });
  const parsed = await jsonBody(request);
  return "refused" in parsed ? new Response(parsed.refused, { status: 400 }) : door.change(name, parsed.body);
}
