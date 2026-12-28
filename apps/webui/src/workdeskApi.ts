// The workdesk reads (k-webui-workdesk-1): `GET /api/workdesk/search` for the Cmd/Ctrl+K palette's history and
// notes, and `GET /api/workdesk/capabilities` for Settings' read-only status of the owner-only capabilities
// (`apps/gateway/src/channels/page/workdesk.ts`). Each answer is checked once here and passed inward typed; a failed
// read rejects with the server's reason.
//
// Callers: `CommandPalette.tsx`, `CapabilitiesPage.tsx`. A test passes its own `fetch` and token.
import type { ChatApiDeps } from "./api";
import { isNumber, isObject, isString } from "./api-validate";
import { SessionExpired } from "./modelsApi";

/** One search hit: where it is (a file line or a conversation line) and its scrubbed snippet. */
export type SearchHit = {
  source: string;
  path: string | null;
  line: number | null;
  conv: string | null;
  scope: string;
  snippet: string;
};
export type SearchAnswer = { query: string; hits: SearchHit[] };

export type Capabilities = {
  ptc: { enabled: boolean };
  desktop: { enabled: boolean; configured: boolean; allowedAppCount: number; osPermissionsGranted: boolean };
  browser: { enabled: boolean; configured: boolean; profileName: string; allowedOriginCount: number };
  relay: { enabled: boolean; mode: "off" | "client" | "server"; roomConfigured: boolean; tokenSet: boolean };
  discord: {
    enabled: boolean;
    tokenSet: boolean;
    allowDMs: boolean;
    allowedUserCount: number;
    allowedGuildCount: number;
    allowedChannelCount: number;
  };
};

const isBool = (value: unknown): value is boolean => typeof value === "boolean";
const isStringOrNull = (value: unknown): value is string | null => value === null || isString(value);
const isNumberOrNull = (value: unknown): value is number | null => value === null || isNumber(value);

export const isSearchHit = (value: unknown): value is SearchHit =>
  isObject(value) &&
  isString(value.source) &&
  isStringOrNull(value.path) &&
  isNumberOrNull(value.line) &&
  isStringOrNull(value.conv) &&
  isString(value.scope) &&
  isString(value.snippet);

export const isSearchAnswer = (value: unknown): value is SearchAnswer =>
  isObject(value) && isString(value.query) && Array.isArray(value.hits) && value.hits.every(isSearchHit);

export const isCapabilities = (value: unknown): value is Capabilities => {
  if (!isObject(value)) return false;
  const { ptc, desktop, browser, relay, discord } = value;
  return (
    isObject(ptc) &&
    isBool(ptc.enabled) &&
    isObject(desktop) &&
    isBool(desktop.enabled) &&
    isBool(desktop.configured) &&
    isNumber(desktop.allowedAppCount) &&
    isBool(desktop.osPermissionsGranted) &&
    isObject(browser) &&
    isBool(browser.enabled) &&
    isBool(browser.configured) &&
    isString(browser.profileName) &&
    isNumber(browser.allowedOriginCount) &&
    isObject(relay) &&
    isBool(relay.enabled) &&
    (relay.mode === "off" || relay.mode === "client" || relay.mode === "server") &&
    isBool(relay.roomConfigured) &&
    isBool(relay.tokenSet) &&
    isObject(discord) &&
    isBool(discord.enabled) &&
    isBool(discord.tokenSet) &&
    isBool(discord.allowDMs) &&
    isNumber(discord.allowedUserCount) &&
    isNumber(discord.allowedGuildCount) &&
    isNumber(discord.allowedChannelCount)
  );
};

/** One GET of a workdesk route with its parameters and the token; the answer checked by `valid`. */
async function read<T>(
  deps: ChatApiDeps,
  route: string,
  extra: Record<string, string>,
  valid: (value: unknown) => value is T,
): Promise<T> {
  const params = new URLSearchParams({ ...extra, token: deps.token() });
  const response = await deps.fetch(`/api/workdesk/${route}?${params.toString()}`);
  if (!response.ok) {
    const reason = (await response.text()).trim();
    const message = reason === "" ? `${response.status} ${response.statusText}`.trim() : reason;
    if (response.status === 403) throw new SessionExpired(message);
    throw new Error(message);
  }
  const body: unknown = await response.json();
  if (!valid(body)) throw new Error(`unexpected answer from /api/workdesk/${route}`);
  return body;
}

/** The index's best lines for `query`, at most `limit` (the gateway clamps it to 1..20). */
export const fetchSearch = (deps: ChatApiDeps, query: string, limit = 12): Promise<SearchAnswer> =>
  read(deps, "search", { q: query, limit: String(limit) }, isSearchAnswer);

/** The owner-only capabilities' safe summary. */
export const fetchCapabilities = (deps: ChatApiDeps): Promise<Capabilities> =>
  read(deps, "capabilities", {}, isCapabilities);
