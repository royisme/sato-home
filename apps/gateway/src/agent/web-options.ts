// The optional parameters of web_search and web_fetch (k-webtools-1), and their check where an
// executor's call crosses into the gateway: a field of the wrong type is dropped, so a plain
// `{ query }` or `{ url }` stays exactly that. Callers: `agent/web-search.ts`, `agent/web-tools.ts`,
// `executor/pi-events.ts`, `executor/types.ts`.

/** The freshness windows web_search takes. */
export const FRESHNESS = ["day", "week", "month", "year"] as const;
export type Freshness = (typeof FRESHNESS)[number];
export type WebSearchOptions = {
  maxResults?: number;
  allowedDomains?: string[];
  blockedDomains?: string[];
  freshness?: Freshness;
  includeContent?: boolean;
};
export type WebFetchOptions = { startLine?: number; maxLines?: number; includeChrome?: boolean };

const count = (value: unknown) => (typeof value === "number" && Number.isInteger(value) && value >= 1 ? value : undefined);
const names = (value: unknown) => (Array.isArray(value) && value.every((item) => typeof item === "string") ? (value as string[]) : undefined);
const flag = (value: unknown) => (typeof value === "boolean" ? value : undefined);
/** The fields that are present and valid; an absent or invalid one leaves no key behind. */
const present = <T extends object>(fields: T): T => Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as T;

export const webSearchOptionsOf = (input: Record<string, unknown>): WebSearchOptions => present({
  maxResults: count(input.maxResults),
  allowedDomains: names(input.allowedDomains),
  blockedDomains: names(input.blockedDomains),
  freshness: FRESHNESS.find((window) => window === input.freshness),
  includeContent: flag(input.includeContent),
});

export const webFetchOptionsOf = (input: Record<string, unknown>): WebFetchOptions => present({
  startLine: count(input.startLine),
  maxLines: count(input.maxLines),
  includeChrome: flag(input.includeChrome),
});
