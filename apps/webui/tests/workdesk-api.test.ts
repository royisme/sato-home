// Purpose: the workdesk reads (k-webui-workdesk-1): each validator accepts the gateway's answer and refuses a malformed
// one, each fetcher sends its parameters and the token to the right route and returns the checked answer, and a failed
// or malformed read rejects with the server's reason.
import { describe, expect, it } from "vitest";
import { SessionExpired } from "../src/modelsApi";
import {
  type Capabilities,
  fetchCapabilities,
  fetchSearch,
  isCapabilities,
  isSearchAnswer,
  isSearchHit,
} from "../src/workdeskApi";

const HIT = {
  source: "line",
  path: null,
  line: null,
  conv: "thread:id:1",
  scope: "thread:id:1",
  snippet: "hi [secret]",
};
const FILE_HIT = { source: "file", path: "home/memory/a.md", line: 3, conv: null, scope: "shared", snippet: "note" };
const CAPS: Capabilities = {
  ptc: { enabled: true },
  desktop: { enabled: true, configured: false, allowedAppCount: 2, osPermissionsGranted: false },
  browser: { enabled: false, configured: false, profileName: "preview", allowedOriginCount: 0 },
  relay: { enabled: true, mode: "client", roomConfigured: true, tokenSet: false },
  discord: {
    enabled: false,
    tokenSet: false,
    allowDMs: false,
    allowedUserCount: 0,
    allowedGuildCount: 0,
    allowedChannelCount: 0,
  },
};

const recorder = (body: unknown, status = 200) => {
  const urls: string[] = [];
  return {
    urls,
    deps: {
      fetch: async (url: string) => {
        urls.push(url);
        return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
      },
      token: () => "to k",
    },
  };
};

describe("validators", () => {
  it("accept the gateway's answers", () => {
    expect(isSearchHit(HIT)).toBe(true);
    expect(isSearchHit(FILE_HIT)).toBe(true);
    expect(isSearchAnswer({ query: "x", hits: [HIT, FILE_HIT] })).toBe(true);
    expect(isSearchAnswer({ query: "", hits: [] })).toBe(true);
    expect(isCapabilities(CAPS)).toBe(true);
  });
  it("refuse a missing field, a wrong type or an unknown mode", () => {
    expect(isSearchHit({ ...HIT, snippet: 1 })).toBe(false);
    expect(isSearchHit({ ...HIT, line: "3" })).toBe(false);
    expect(isSearchAnswer({ query: "x", hits: [{}] })).toBe(false);
    expect(isSearchAnswer(null)).toBe(false);
    expect(isCapabilities({ ...CAPS, relay: { ...CAPS.relay, mode: "both" } })).toBe(false);
    expect(isCapabilities({ ...CAPS, ptc: {} })).toBe(false);
    const { discord: _gone, ...noDiscord } = CAPS;
    expect(isCapabilities(noDiscord)).toBe(false);
  });
});

describe("fetchers", () => {
  it("search sends the query, the limit and the token", async () => {
    const { urls, deps } = recorder({ query: "法语 x", hits: [HIT] });
    const answer = await fetchSearch(deps, "法语 x", 5);
    expect(answer.hits).toEqual([HIT]);
    const url = new URL(urls[0] ?? "", "http://x");
    expect(url.pathname).toBe("/api/workdesk/search");
    expect(url.searchParams.get("q")).toBe("法语 x");
    expect(url.searchParams.get("limit")).toBe("5");
    expect(url.searchParams.get("token")).toBe("to k");
  });
  it("capabilities reads its route and returns the checked summary", async () => {
    const { urls, deps } = recorder(CAPS);
    expect(await fetchCapabilities(deps)).toEqual(CAPS);
    expect(urls[0]).toBe("/api/workdesk/capabilities?token=to+k");
  });
  it("a refusal rejects with the server's reason (403 as SessionExpired), a malformed answer with the route", async () => {
    await expect(fetchCapabilities(recorder("token required", 403).deps)).rejects.toThrow("token required");
    await expect(fetchCapabilities(recorder("token required", 403).deps)).rejects.toBeInstanceOf(SessionExpired);
    await expect(fetchSearch(recorder({ hits: 1 }).deps, "x")).rejects.toThrow("/api/workdesk/search");
  });
});
