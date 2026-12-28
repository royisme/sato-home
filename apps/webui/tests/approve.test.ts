// Verifies the approval answer: Allow and Deny post the route's own words with the revision and digest, the result resolves, a 400 rejects with its text.
import { describe, expect, it } from "vitest";
import { createChatApi } from "../src/api";

describe("api.approve", () => {
  const recorded = (answer: () => Response) => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const api = createChatApi({
      fetch: async (url, init) => {
        calls.push({ url, init });
        return answer();
      },
      token: () => "tok",
    });
    return { api, calls };
  };

  it("posts allow and resolves the result", async () => {
    const { api, calls } = recorded(() => Response.json({ result: "applied" }));
    expect(await api.approve("req-1", "allow", 3, "d1")).toBe("applied");
    expect(calls[0]?.url).toBe("/api/conversations/approval?token=tok");
    expect(calls[0]?.init?.method).toBe("POST");
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
      id: "req-1",
      decision: "allow",
      revision: 3,
      digest: "d1",
    });
  });

  it("posts deny for Deny and passes a stale or expired result through", async () => {
    const { api, calls } = recorded(() => Response.json({ result: "stale" }));
    expect(await api.approve("req-2", "deny", 1, "d2")).toBe("stale");
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
      id: "req-2",
      decision: "deny",
      revision: 1,
      digest: "d2",
    });
    const expired = recorded(() => Response.json({ result: "expired" }));
    expect(await expired.api.approve("req-3", "allow", 1, "d3")).toBe("expired");
  });

  it("rejects a 400 with its text", async () => {
    const { api } = recorded(
      () => new Response("expected id, decision (allow or deny), integer revision and digest", { status: 400 }),
    );
    await expect(api.approve("req-1", "allow", 1, "d")).rejects.toThrow("expected id, decision (allow or deny)");
  });

  it("rejects an answer that is not one of the three results", async () => {
    const { api } = recorded(() => Response.json({ result: "approve" }));
    await expect(api.approve("req-1", "allow", 1, "d")).rejects.toThrow("unexpected answer");
  });
});
