// k-webui-workdesk-1: the chat app's read-only workdesk routes. `GET /api/workdesk/search` runs the host's FTS5 index
// (agent/search-index.ts) for the Cmd+K palette, and `GET /api/workdesk/capabilities` shows which owner-only Wave 4
// capabilities are switched on. Every answer is uncacheable; a snippet is scrubbed of the owner's keys and capped, and
// the capability summary holds booleans, a mode, a profile name and counts only: never a token, a URL, a helper argv
// or an env value. Nothing here writes; a write method is 405.
//
// The gateway owns the token, Origin and Host checks, the same as for `/api/workspace/` (`channels/page/gateway.ts`);
// `wiring/channels.ts` builds the door. A test passes a temp run directory and a real in-memory database.

import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { scrubSecrets } from "../../agent/memory";
import { refreshIndex, searchIndex } from "../../agent/search-index";
import { tokenize } from "../../agent/text-search";
import type { AppConfig } from "../../config/schema";

/** The owner-only capabilities as the page may see them: switches, a mode, a profile name and counts. */
export type WorkdeskCapabilities = {
  ptc: { enabled: boolean };
  desktop: { enabled: boolean; configured: boolean; allowedAppCount: number; osPermissionsGranted: boolean };
  browser: { enabled: boolean; configured: boolean; profileName: string; allowedOriginCount: number };
  relay: { enabled: boolean; mode: "off" | "client" | "server"; roomConfigured: boolean; tokenSet: boolean };
  discord: {
    enabled: boolean; tokenSet: boolean; allowDMs: boolean;
    allowedUserCount: number; allowedGuildCount: number; allowedChannelCount: number;
  };
};

/** What the routes read: the run directory and index, the key values to scrub, and the live capability summary. */
export type WorkdeskDoor = {
  runDir: string;
  personaDir: string;
  database: SqliteDatabase;
  /** Read per request, so a key added while the gateway runs is scrubbed too. */
  envValues(): readonly string[];
  /** Read per request from the live config (`capabilitySummary`). */
  capabilities(): WorkdeskCapabilities;
};

const PREFIX = "/api/workdesk/";
const LIMIT_DEFAULT = 12;
const LIMIT_MAX = 20;
const SNIPPET_MAX = 240;
const NO_STORE = { "cache-control": "no-store" };

const plain = (text: string, status: number): Response =>
  new Response(text, { status, headers: { "content-type": "text/plain; charset=utf-8", ...NO_STORE } });
const json = (body: unknown): Response => Response.json(body, { headers: NO_STORE });

/** Whether a path is this module's, so the gateway puts it behind the page's checks. */
export const isWorkdeskPath = (pathname: string): boolean => pathname.startsWith(PREFIX);

/** The safe facts of the five capabilities; `hasKey` says only whether a key has a value. */
export function capabilitySummary(config: Pick<AppConfig, "ptc" | "desktop" | "browser" | "relay" | "discord">,
  hasKey: (key: "HOMEAGENT_RELAY_TOKEN" | "DISCORD_BOT_TOKEN") => boolean): WorkdeskCapabilities {
  const { ptc, desktop, browser, relay, discord } = config;
  return {
    ptc: { enabled: ptc.enabled },
    desktop: { enabled: desktop.enabled, configured: desktop.helperCommand.length > 0,
      allowedAppCount: desktop.allowedApps.length, osPermissionsGranted: desktop.osPermissionsGranted },
    browser: { enabled: browser.enabled, configured: browser.helperCommand.length > 0,
      profileName: browser.profileName, allowedOriginCount: browser.allowedOrigins.length },
    relay: { enabled: relay.enabled, mode: relay.mode, roomConfigured: relay.roomId !== "", tokenSet: hasKey("HOMEAGENT_RELAY_TOKEN") },
    discord: { enabled: discord.enabled, tokenSet: hasKey("DISCORD_BOT_TOKEN"), allowDMs: discord.allowDMs,
      allowedUserCount: discord.allowedUsers.length, allowedGuildCount: discord.allowedGuilds.length,
      allowedChannelCount: discord.allowedChannels.length },
  };
}

/** One search hit as the page shows it. */
export type WorkdeskHit = { source: string; path: string | null; line: number | null; conv: string | null; scope: string; snippet: string };

/** An integer limit in 1..20; anything else is the default. */
function limitOf(raw: string | null): number {
  const n = raw === null ? Number.NaN : Number.parseInt(raw, 10);
  return Number.isFinite(n) ? Math.min(LIMIT_MAX, Math.max(1, n)) : LIMIT_DEFAULT;
}

async function search(door: WorkdeskDoor, url: URL): Promise<Response> {
  const query = (url.searchParams.get("q") ?? "").trim();
  if (query === "") return json({ query: "", hits: [] });
  const limit = limitOf(url.searchParams.get("limit"));
  const envValues = door.envValues();
  try {
    await refreshIndex(door.database, door.runDir, door.personaDir);
    const rows = await searchIndex(door.database, { terms: tokenize(query), includeArchived: false, since: 0, limit });
    const hits: WorkdeskHit[] = rows.map((row) => ({
      source: row.source, path: row.path, line: row.line, conv: row.conv, scope: row.scope,
      snippet: scrubSecrets(row.text, envValues).slice(0, SNIPPET_MAX),
    }));
    return json({ query, hits });
  } catch {
    // E3: a query the index cannot read finds nothing; the page never sees a 500 for it.
    return json({ query, hits: [] });
  }
}

export async function handleWorkdeskRequest(request: Request, url: URL, door: WorkdeskDoor | undefined): Promise<Response> {
  if (door === undefined) return plain("no workdesk door", 404);
  const route = url.pathname.slice(PREFIX.length);
  if (route !== "search" && route !== "capabilities") return plain("not found", 404);
  if (request.method !== "GET") return plain("method not allowed", 405);
  if (route === "search") return search(door, url);
  return json(door.capabilities());
}
