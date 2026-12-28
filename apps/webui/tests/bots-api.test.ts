// Purpose: the five bots calls of `api.ts` (k-botform-1) send k-botstore-1's method, path and body with
// the page token, a 409 rejects with `Stale` and the route's version, and any other failure with its text.
import { describe, expect, it } from "vitest";
import { createChatApi, Stale } from "../src/api";

type Sent = { url: string; method: string; body: unknown };

/** An api over a fake fetch that records each request and answers with `answer`. */
function apiAnswering(answer: (url: string) => Response) {
  const sent: Sent[] = [];
  const api = createChatApi({
    fetch: async (url, init) => {
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      sent.push({ url, method: init?.method ?? "GET", body });
      return answer(url);
    },
    token: () => "tok/1",
  });
  return { api, sent };
}

const LIST = {
  bots: [{ name: "a b", model: "openai/gpt-5", text: "", version: "va", spaces: ["周末计划"] }],
  spaces: [{ conv: "thread:周末计划", name: "周末计划", members: ["a b"], version: "v1" }],
  models: ["openai/gpt-5"],
  thinking: ["off", "low"],
};

describe("bots api", () => {
  it("lists the bots with GET /api/bots and the token", async () => {
    const { api, sent } = apiAnswering(() => Response.json(LIST));
    expect(await api.listBots()).toEqual(LIST);
    expect(sent).toEqual([{ url: "/api/bots?token=tok%2F1", method: "GET", body: undefined }]);
  });

  it("rejects a list answer of the wrong shape", async () => {
    const { api } = apiAnswering(() => Response.json({ bots: [{ name: "a" }], spaces: [], models: [], thinking: [] }));
    await expect(api.listBots()).rejects.toThrow("unexpected answer from /api/bots");
  });

  it("sends each write's method, path and body", async () => {
    const { api, sent } = apiAnswering((url) =>
      url.startsWith("/api/bots/a%20b?version")
        ? Response.json({ spaces: ["周末计划"] })
        : Response.json({ version: "v2" }),
    );
    expect(await api.createBot({ name: "a b", model: "openai/gpt-5", text: "t" })).toBe("v2");
    expect(await api.updateBot("a b", { thinking: "low", text: "t", version: "va" })).toBe("v2");
    expect(await api.deleteBot("a b", "va")).toEqual(["周末计划"]);
    expect(await api.setMembers("thread:周末计划", ["x", "a b"], "v1")).toBe("v2");
    expect(sent).toEqual([
      { url: "/api/bots?token=tok%2F1", method: "POST", body: { name: "a b", model: "openai/gpt-5", text: "t" } },
      { url: "/api/bots/a%20b?token=tok%2F1", method: "PUT", body: { thinking: "low", text: "t", version: "va" } },
      { url: "/api/bots/a%20b?version=va&token=tok%2F1", method: "DELETE", body: undefined },
      {
        url: "/api/members?token=tok%2F1",
        method: "PUT",
        body: { conv: "thread:周末计划", members: ["x", "a b"], version: "v1" },
      },
    ]);
  });

  it("rejects a 409 with Stale and the version the route names", async () => {
    const { api } = apiAnswering(() => Response.json({ version: "vnow" }, { status: 409 }));
    for (const call of [
      () => api.createBot({ name: "a", text: "" }),
      () => api.updateBot("a", { text: "", version: "va" }),
      () => api.deleteBot("a", "va"),
      () => api.setMembers("thread:x", [], "v1"),
    ]) {
      const error = await call().catch((caught: unknown) => caught);
      if (!(error instanceof Stale)) throw new Error(`not Stale: ${String(error)}`);
      expect(error.version).toBe("vnow");
    }
  });

  it("rejects any other failure with the route's text", async () => {
    const { api } = apiAnswering(() => new Response("name: a bot's name is one line", { status: 400 }));
    await expect(api.createBot({ name: "a\nb", text: "" })).rejects.toThrow("name: a bot's name is one line");
    const { api: missing } = apiAnswering(() => new Response("no such bot", { status: 404 }));
    await expect(missing.deleteBot("a", "va")).rejects.toThrow("no such bot");
  });
});
