// Purpose: k-webui-uxfix-1's api additions: `isTokenExpired` reads only `403 token required`, the bots list keeps a
// space's `model` and the `main` model (and still accepts a list without them), `setSpaceModel` writes
// `PUT /api/space-model` with a `409` as `Stale`, and `setMainModel` resolves the route's result.
import { describe, expect, it } from "vitest";
import { createChatApi, isTokenExpired, RouteError, Stale } from "../src/api";

type Sent = { url: string; method: string; body: unknown };

/** An api over a fake fetch that records each request and answers with `answer`. */
function apiAnswering(answer: () => Response) {
  const sent: Sent[] = [];
  const api = createChatApi({
    fetch: async (url, init) => {
      sent.push({
        url,
        method: init?.method ?? "GET",
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      });
      return answer();
    },
    token: () => "tok",
  });
  return { api, sent };
}

describe("token expiry", () => {
  it("is true only for a 403 whose reason says token required", async () => {
    const { api } = apiAnswering(() => new Response("Token required", { status: 403 }));
    const refused = await api.stop("chat").catch((error: unknown) => error);
    expect(isTokenExpired(refused)).toBe(true);
    expect(isTokenExpired(new RouteError("forbidden origin", 403))).toBe(false);
    expect(isTokenExpired(new RouteError("token required", 400))).toBe(false);
    expect(isTokenExpired(new Error("token required"))).toBe(false);
  });
});

describe("model routes", () => {
  const LIST = {
    bots: [],
    spaces: [{ conv: "thread:id:1", name: "法语", members: [], model: "magpie/auto/x", version: "v1" }],
    main: "magpie/small/y",
    models: ["magpie/auto/x", "magpie/small/y"],
    thinking: [],
  };

  it("keeps a space's model and the main model, and accepts a list without them", async () => {
    expect(await apiAnswering(() => Response.json(LIST)).api.listBots()).toEqual(LIST);
    const bare = { bots: [], spaces: [{ conv: "c", name: "c", members: [], version: "v" }], models: [], thinking: [] };
    expect(await apiAnswering(() => Response.json(bare)).api.listBots()).toEqual(bare);
    const wrong = { ...LIST, main: 7 };
    await expect(apiAnswering(() => Response.json(wrong)).api.listBots()).rejects.toThrow("unexpected answer");
  });

  it("writes a space's model with PUT /api/space-model and resolves the new version", async () => {
    const { api, sent } = apiAnswering(() => Response.json({ version: "v2" }));
    expect(await api.setSpaceModel("thread:id:1", null, "v1")).toBe("v2");
    expect(sent).toEqual([
      { url: "/api/space-model?token=tok", method: "PUT", body: { conv: "thread:id:1", model: null, version: "v1" } },
    ]);
  });

  it("rejects a space model write refused with 409 as Stale with the file's version", async () => {
    const { api } = apiAnswering(() => Response.json({ version: "v9" }, { status: 409 }));
    const refused = await api.setSpaceModel("thread:id:1", "magpie/auto/x", "old").catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(Stale);
    expect(refused).toMatchObject({ version: "v9" });
  });

  it("switches the main model with PUT /api/main-model and resolves switched, pending or same", async () => {
    for (const result of ["switched", "pending", "same"] as const) {
      const { api, sent } = apiAnswering(() => Response.json({ result }));
      expect(await api.setMainModel("magpie/small/y")).toBe(result);
      expect(sent).toEqual([{ url: "/api/main-model?token=tok", method: "PUT", body: { model: "magpie/small/y" } }]);
    }
    const odd = apiAnswering(() => Response.json({ result: "unknown" }));
    await expect(odd.api.setMainModel("x/y")).rejects.toThrow("unexpected answer from /api/main-model");
  });
});
