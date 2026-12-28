// The AI providers form's data and its route calls (k-provform-1), apart from the screen so a test runs them
// with no DOM: the provider types the routes give, a form's start, the checks before Save and Test, a write's
// fields, and the three flows (Save, Test, Remove) through k-provstore-1's routes with the version of the reading
// the form was filled from. Nothing is preset: a new form holds no name, no API kind, no address and no model
// (`docs/arch/providers.md:12`). A typed key goes only into a write's body, only while `keysPage` is on, and every
// text a flow returns has it taken out.
//
// Callers: `ProvidersPage.tsx` and `ProviderPage.tsx`; `api.ts` takes the types. A test calls each function with a
// fake api.
import { type ChatApi, RouteError, Stale } from "./api";
import { type Locale, ourText } from "./text";

/** One block of pi's models.json as `GET /api/providers` gives it (k-provstore-1); other fields are ignored. */
export type Provider = {
  name: string;
  api?: string;
  baseUrl?: string;
  models: { id: string }[];
  /** How the block holds its key (`apps/gateway/src/config/pi-models-store.ts:70`); never the key. */
  key: "none" | "set" | "variable" | "command";
  users: string[];
};
/** `GET /api/providers`: the file's version, whether the page may take a key, the blocks in file order. */
export type ProvidersList = { version: string; keysPage: boolean; providers: Provider[]; error?: string };
/** A provider write's fields besides its version; `key` only when the page may take one and one is typed. */
export type ProviderFields = { api?: string; baseUrl?: string; models: { id: string }[]; key?: string };
/** A provider write's answer: the file's new version, and whether the stored key went with a moved address. */
export type ProviderWrite = { version: string; keyDropped: boolean };
/** One block's Test (`BlockProbe`, `apps/gateway/src/ops/provider-probes.ts:121`): `error` is a fixed text. */
export type ProviderTest = { ok: boolean; status: number; models: string[]; error?: string };

/** The API kinds a block that is not pi's own may name: `PI_GATEWAY_APIS`, `apps/gateway/src/config/provider-models.ts:43`. */
export const API_KINDS: readonly string[] = [
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
  "google-generative-ai",
];

/** The API kind list: the four, then the block's own kind when it is none of them. */
export const apiChoices = (own: string | undefined): string[] =>
  own === undefined || own === "" || API_KINDS.includes(own) ? [...API_KINDS] : [...API_KINDS, own];

/** What the owner types; `models` are the ids the block will hold. */
export type ProviderForm = { name: string; api: string; baseUrl: string; key: string; models: string[] };

/** The reading the form was filled from, or took in a Test: its version, its `keysPage`, and the block (null while adding). */
export type Filled = { version: string; keysPage: boolean; block: Provider | null };

/** A new block's form: nothing in it. */
export const emptyForm = (): ProviderForm => ({ name: "", api: "", baseUrl: "", key: "", models: [] });

/** A block's form: its own fields, the key field empty. */
export const formOf = (block: Provider): ProviderForm => ({
  name: block.name,
  api: block.api ?? "",
  baseUrl: block.baseUrl ?? "",
  key: "",
  models: block.models.map((model) => model.id),
});

/** What a reading says of block `name` (null: a new block); undefined when the reading lacks that block. */
export function filledOf(list: ProvidersList, name: string | null): Filled | undefined {
  const block = name === null ? null : list.providers.find((each) => each.name === name);
  return block === undefined ? undefined : { version: list.version, keysPage: list.keysPage, block };
}

/** True when the form's API kind or base URL differs from the stored block's; spaces around a URL do not count. */
const moved = (form: ProviderForm, block: Provider): boolean =>
  form.api !== (block.api ?? "") || form.baseUrl.trim() !== (block.baseUrl ?? "").trim();

/** Save is open once an API kind is chosen for a new block; a stored block saves as it is. */
export const canSave = (form: ProviderForm, filled: Filled): boolean => filled.block !== null || form.api !== "";

/** Test reads the stored block, so it opens only when the form has no unsaved API kind, base URL or key. */
export const canTest = (form: ProviderForm, filled: Filled): boolean =>
  filled.block !== null && !moved(form, filled.block) && form.key === "";

/** The store drops a stored key when the API kind or the base URL changes and no key is typed (`pi-models-store.ts:432`). */
export const dropsKey = (form: ProviderForm, filled: Filled): boolean =>
  filled.block !== null && filled.block.key !== "none" && moved(form, filled.block) && form.key === "";

/**
 * A write's fields: an empty API kind or base URL left out, and the key only while `keysPage` is on and one is typed.
 * A base URL the owner left as stored (spaces aside) goes as the stored string, so the store sees no address move.
 */
export function fieldsOf(form: ProviderForm, filled: Filled): ProviderFields {
  const stored = filled.block?.baseUrl;
  const typed = form.baseUrl.trim();
  const baseUrl = stored !== undefined && typed === stored.trim() ? stored : typed;
  return {
    ...(form.api === "" ? {} : { api: form.api }),
    ...(baseUrl === "" ? {} : { baseUrl }),
    models: form.models.map((id) => ({ id })),
    ...(filled.keysPage && form.key !== "" ? { key: form.key } : {}),
  };
}

/** The form's ids with `id` ticked or unticked; nothing else changes. */
export const withModel = (models: readonly string[], id: string, on: boolean): string[] =>
  on ? (models.includes(id) ? [...models] : [...models, id]) : models.filter((each) => each !== id);

/** The form's ids with a typed id added once, trimmed. */
export const withTyped = (models: readonly string[], typed: string): string[] =>
  withModel(models, typed.trim(), typed.trim() !== "");

/** The row's key word: any stored key is "set". */
export const keyWord = (key: Provider["key"]): "providers.key.set" | "providers.key.none" =>
  key === "none" ? "providers.key.none" : "providers.key.set";

/** A failure's text with the typed key taken out, so no shown text holds it. */
export function reasonOf(caught: unknown, key: string): string {
  const text = caught instanceof Error ? caught.message : String(caught);
  return key === "" ? text : text.split(key).join("…");
}

/** What the page shows after a flow; a field left out keeps what shows. */
export type Outcome = {
  /** The list as read again. */
  list?: ProvidersList;
  /** The list's read failed: its text. */
  listError?: string;
  /** The open page: a block's reading and form, or `null` for the list (the block is gone or removed). */
  page?: { filled: Filled; form: ProviderForm } | null;
  /** The reading a Test took, the form kept. */
  filled?: Filled;
  /** The key field emptied. */
  clearKey?: true;
  /** The last Test's result; `null` clears it. */
  test?: ProviderTest | null;
  /** The text of the error place (or of the list, when the page is `null`). */
  message?: Message;
};

/** A flow's message: the list changed, the block is in use, or a route's (or a read's) own text. */
export type Message = { kind: "stale" } | { kind: "inUse"; users: string[] } | { kind: "text"; text: string };

/** A flow's message in our words; the users of a block in use joined as the bot form joins spaces. */
export function messageText(locale: Locale, message: Message): string {
  if (message.kind === "stale") return ourText(locale, "providers.stale");
  if (message.kind === "inUse") {
    return ourText(locale, "providers.inUse", { settings: message.users.join(ourText(locale, "bot.spaceSeparator")) });
  }
  return message.text;
}

/**
 * A flow's outcome as the page takes it: a reading it takes with `keysPage` false also empties the key field, because
 * the field is gone then and a hidden draft must not count as an edit (`canTest`, `dropsKey`).
 */
function settled(outcome: Outcome): Outcome {
  const taken = outcome.filled ?? outcome.page?.filled;
  return taken?.keysPage === false ? { ...outcome, clearKey: true } : outcome;
}

/** Called when a write is refused with `403`, `404` or `409`, before the list is read again: the key field empties. */
export type Refused = () => void;

/** The route calls the flows make. */
export type ProviderCalls = Pick<
  ChatApi,
  "listProviders" | "addProvider" | "changeProvider" | "removeProvider" | "testProvider"
>;

/** The open form refilled from `list`: the block's page, or the list when the block is gone; the Test result cleared. */
function refilled(list: ProvidersList, name: string | null, message: Message | undefined): Outcome {
  const filled = filledOf(list, name);
  const shown = message === undefined ? {} : { message };
  if (filled === undefined) return { list, page: null, test: null, ...shown };
  return {
    list,
    page: { filled, form: filled.block === null ? emptyForm() : formOf(filled.block) },
    test: null,
    ...shown,
  };
}

/** The open form refilled from a new read; a failed read shows its text and keeps the form. */
async function refill(
  api: ProviderCalls,
  name: string | null,
  message: Message | undefined,
  key: string,
): Promise<Outcome> {
  try {
    return refilled(await api.listProviders(), name, message);
  } catch (caught) {
    return { message: { kind: "text", text: reasonOf(caught, key) } };
  }
}

/**
 * A failed write: a `Stale`, or a `404` on a change (the block was removed in another tab or by the agent; the route
 * answers it before the version, `channels/page/providers.ts:110`), reads again, empties the key field and refills
 * with `providers.stale` (the list, when the block is gone); a `403` empties the key field and reads `keysPage`
 * again; any other keeps the form.
 */
async function failedWrite(
  api: ProviderCalls,
  caught: unknown,
  name: string | null,
  form: ProviderForm,
  filled: Filled,
  refused: Refused,
): Promise<Outcome> {
  const gone = caught instanceof RouteError && caught.status === 404 && name !== null;
  if (caught instanceof Stale || gone) {
    refused();
    return { clearKey: true, ...(await refill(api, name, { kind: "stale" }, form.key)) };
  }
  const message: Message = { kind: "text", text: reasonOf(caught, form.key) };
  if (!(caught instanceof RouteError) || caught.status !== 403) return { message };
  refused();
  try {
    const list = await api.listProviders();
    return { list, filled: { ...filled, keysPage: list.keysPage }, clearKey: true, message };
  } catch {
    return { clearKey: true, message };
  }
}

/**
 * Save: `addProvider` for a new block, else `changeProvider`, with the version of `filled`. On success the list is
 * read again and the form refilled from it (a new block's page then is that block's). A `Stale` reads again and
 * refills with `providers.stale`; a `404` on a change does the same; a `403` shows its text, empties the key field
 * and reads again; any other failure shows its text. `refused` runs as such a refusal arrives, before the read. A new
 * block whose read after the `201` fails shows the list with that read's error and Retry, so Save never posts it twice.
 */
export async function saveProvider(
  api: ProviderCalls,
  filled: Filled,
  form: ProviderForm,
  refused: Refused = () => {},
): Promise<Outcome> {
  const fields = fieldsOf(form, filled);
  const name = filled.block?.name ?? form.name.trim();
  try {
    if (filled.block === null) await api.addProvider({ name, ...fields }, filled.version);
    else await api.changeProvider(name, fields, filled.version);
  } catch (caught) {
    return settled(await failedWrite(api, caught, filled.block === null ? null : name, form, filled, refused));
  }
  // Saved: the key field empties even when the read after it fails.
  if (filled.block !== null) return settled({ clearKey: true, ...(await refill(api, name, undefined, form.key)) });
  try {
    return settled({ clearKey: true, ...refilled(await api.listProviders(), name, undefined) });
  } catch (caught) {
    return { clearKey: true, page: null, listError: reasonOf(caught, form.key) };
  }
}

/**
 * The list read again for `was`, as Test and Remove read it: when the block's API kind, base URL and model ids there
 * are those the form was filled from, the reading to take (its version, key state and users); otherwise the outcome
 * that refills with `providers.stale` (or a failed read's text).
 */
async function reread(api: ProviderCalls, was: Provider): Promise<{ list: ProvidersList; taken: Filled } | Outcome> {
  let list: ProvidersList;
  try {
    list = await api.listProviders();
  } catch (caught) {
    return { message: { kind: "text", text: reasonOf(caught, "") } };
  }
  const now = list.providers.find((each) => each.name === was.name);
  const same =
    now !== undefined &&
    now.api === was.api &&
    now.baseUrl === was.baseUrl &&
    now.models.map((model) => model.id).join("\n") === was.models.map((model) => model.id).join("\n");
  if (!same) return refilled(list, was.name, { kind: "stale" });
  return { list, taken: { version: list.version, keysPage: list.keysPage, block: now } };
}

/**
 * Test: reads the list first (`reread`). When the block is as the form was filled from, the page takes that reading,
 * keeps the form's ids and tests; otherwise it refills with `providers.stale` and does not test.
 */
export async function testProvider(api: ProviderCalls, filled: Filled): Promise<Outcome> {
  const was = filled.block;
  if (was === null) return {};
  const read = await reread(api, was);
  if (!("taken" in read)) return settled(read);
  const { list, taken } = read;
  try {
    return settled({ list, filled: taken, test: await api.testProvider(was.name) });
  } catch (caught) {
    return settled({ list, filled: taken, message: { kind: "text", text: reasonOf(caught, "") } });
  }
}

/** A Test's result as lines: the ok line, then the probe's `error` when an `ok` answer has one; or the failed line. */
export function testLines(locale: Locale, result: ProviderTest): string[] {
  if (!result.ok) {
    return [
      ourText(locale, "providers.test.failed", {
        status: result.status === 0 ? "" : ` (${result.status})`,
        error: result.error ?? "",
      }),
    ];
  }
  const ok = ourText(locale, "providers.test.ok", { status: result.status, count: result.models.length });
  return result.error === undefined ? [ok] : [ok, result.error];
}

/**
 * Remove. While the reading names users, it reads the list again as Test does (a change refills); else it takes
 * that reading and writes nothing: users still named show `providers.inUse`, none lets the danger zone confirm.
 * With no users, `removeProvider` with the reading's version, then the list; the store's own `in use by` refusal
 * shows as any failure; a `Stale` runs `refused`, then reads again and refills with the key field emptied.
 */
export async function removeProvider(
  api: ProviderCalls,
  filled: Filled,
  key: string,
  refused: Refused = () => {},
): Promise<Outcome> {
  const block = filled.block;
  if (block === null) return {};
  if (block.users.length > 0) {
    const read = await reread(api, block);
    if (!("taken" in read)) return settled(read);
    const users = read.taken.block?.users ?? [];
    return settled(
      users.length > 0
        ? { list: read.list, filled: read.taken, message: { kind: "inUse", users } }
        : { list: read.list, filled: read.taken },
    );
  }
  try {
    await api.removeProvider(block.name, filled.version);
  } catch (caught) {
    if (caught instanceof Stale) {
      refused();
      return settled({ clearKey: true, ...(await refill(api, block.name, { kind: "stale" }, key)) });
    }
    return { message: { kind: "text", text: reasonOf(caught, key) } };
  }
  try {
    return { list: await api.listProviders(), page: null };
  } catch (caught) {
    return { page: null, listError: reasonOf(caught, key) };
  }
}
