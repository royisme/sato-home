// Verifies chat HTTP client routes, token encoding, payload validation and server error surfacing.
import { describe, expect, it, vi } from "vitest";
import { createChatApi, streamUrl } from "../src/api";

describe("chat/api", () => {
  it("builds stream URLs with encoded conv, after and token", () => {
    expect(streamUrl("tok/1", "room a", 42)).toBe("/api/conversations/stream?conv=room%20a&after=42&token=tok%2F1");
    expect(streamUrl("tok", "thread:法语学习", 7)).toBe(
      "/api/conversations/stream?conv=thread%3A%E6%B3%95%E8%AF%AD%E5%AD%A6%E4%B9%A0&after=7&token=tok",
    );
  });

  it("fetches list, lines, attention, send and stop with typed responses", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit): Promise<Response> => {
      calls.push({ url, init });
      if (url.startsWith("/api/conversations?")) {
        return Response.json({
          conversations: [
            { conv: "c1", name: "Main", lastSeq: 5, last: { kind: "agent_said", at: 1, text: "**hi**" } },
          ],
        });
      }
      if (url.startsWith("/api/conversations/lines?")) {
        return Response.json({
          lines: [{ seq: 5, at: 1000, kind: "agent_said", text: "hi", missing: 0 }],
          older: true,
          newer: false,
        });
      }
      if (url.startsWith("/api/conversations/attention?")) {
        return Response.json({ requests: [], tasks: [] });
      }
      if (url.startsWith("/api/conversations/send?")) {
        return Response.json({ seq: 6 }, { status: 202 });
      }
      if (url.startsWith("/api/conversations/stop?")) {
        return new Response(null, { status: 204 });
      }
      return new Response("not found", { status: 404 });
    });

    const api = createChatApi({ fetch: fetchMock, token: () => "secret-tok" });
    expect(await api.list()).toEqual([
      { conv: "c1", name: "Main", lastSeq: 5, last: { kind: "agent_said", at: 1, text: "**hi**" }, members: [] },
    ]);
    expect(await api.lines("c1", { before: 10 })).toEqual({
      lines: [{ seq: 5, at: 1000, kind: "agent_said", text: "hi", missing: 0 }],
      older: true,
      newer: false,
    });
    expect(await api.attention()).toEqual({ requests: [], tasks: [] });
    expect(await api.send("c1", "hello")).toBe(6);
    await api.stop("c1");

    expect(calls[1].url).toBe("/api/conversations/lines?conv=c1&before=10&token=secret-tok");
    expect(calls[3].init?.method).toBe("POST");
    expect(calls[4].init?.method).toBe("POST");
  });

  it("rejects with the server reason on non-2xx and rejects malformed JSON shapes", async () => {
    const apiBadStatus = createChatApi({
      fetch: async () => new Response("text is too long", { status: 400 }),
      token: () => "tok",
    });
    await expect(apiBadStatus.send("c1", "x")).rejects.toThrow("text is too long");

    const apiBadShape = createChatApi({
      fetch: async () => Response.json({ conversations: "bad" }),
      token: () => "tok",
    });
    await expect(apiBadShape.list()).rejects.toThrow("unexpected answer from /api/conversations");
  });
});
