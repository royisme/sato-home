// Purpose: the five provider calls of `api.ts` (k-provform-1) send k-provstore-1's method, path and body with the
// page token in the query and every other value (the key above all) in a JSON body, a 409 rejects with `Stale`, and
// any other failure with the route's text and status.
import { describe, expect, it } from "vitest";
import { createChatApi, RouteError, Stale } from "../src/api";

type Sent = { url: string; method: string; body: unknown; raw: unknown };

/** An api over a fake fetch that records each request and answers with `answer`. */
function apiAnswering(answer: (url: string, method: string) => Response) {
  const sent: Sent[] = [];
  const api = createChatApi({
    fetch: async (url, init) => {
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      sent.push({ url, method, body, raw: init?.body });
      return answer(url, method);
    },
    token: () => "tok/1",
  });
  return { api, sent };
}

const LIST = {
  version: "v1",
  keysPage: false,
  providers: [
    {
      name: "alpha",
      api: "openai-completions",
      baseUrl: "https://a.example/v1",
      models: [{ id: "m1" }],
      key: "set",
      users: ["controller.llm"],
    },
    { name: "beta", models: [], key: "none", users: [] },
  ],
};
const WRITTEN = { version: "v2", keyDropped: false };
const SECRET = "sk-typed-secret";

describe("providers api", () => {
  it("lists the blocks with GET /api/providers and the token", async () => {
    const { api, sent } = apiAnswering(() => Response.json(LIST));
    expect(await api.listProviders()).toEqual(LIST);
    expect(sent).toEqual([{ url: "/api/providers?token=tok%2F1", method: "GET", body: undefined, raw: undefined }]);
  });

  it("rejects a list answer of the wrong shape", async () => {
    const { api } = apiAnswering(() =>
      Response.json({ ...LIST, providers: [{ name: "a", models: [], key: "maybe", users: [] }] }),
    );
    await expect(api.listProviders()).rejects.toThrow("unexpected answer from /api/providers");
  });

  it("sends each call's method, path and body, the key only in a body", async () => {
    const { api, sent } = apiAnswering((url) =>
      url.endsWith("/test?token=tok%2F1")
        ? Response.json({ ok: true, status: 200, models: ["m-a"] })
        : Response.json(WRITTEN),
    );
    const fields = { api: "openai-completions", baseUrl: "https://a.example/v1", models: [{ id: "m1" }], key: SECRET };
    expect(await api.addProvider({ name: "a.b", ...fields }, "v1")).toEqual(WRITTEN);
    expect(await api.changeProvider("a b", fields, "v1")).toEqual(WRITTEN);
    expect(await api.removeProvider("a b", "v1")).toEqual(WRITTEN);
    expect(await api.testProvider("a b")).toEqual({ ok: true, status: 200, models: ["m-a"] });
    expect(sent.map(({ url, method, body }) => ({ url, method, body }))).toEqual([
      { url: "/api/providers?token=tok%2F1", method: "POST", body: { name: "a.b", ...fields, version: "v1" } },
      { url: "/api/providers/a%20b?token=tok%2F1", method: "PUT", body: { ...fields, version: "v1" } },
      { url: "/api/providers/a%20b?version=v1&token=tok%2F1", method: "DELETE", body: undefined },
      { url: "/api/providers/a%20b/test?token=tok%2F1", method: "POST", body: undefined },
    ]);
    for (const each of sent) expect(each.url).not.toContain(SECRET);
  });

  it("sends no key property when the fields hold none", async () => {
    const { api, sent } = apiAnswering(() => Response.json(WRITTEN));
    await api.changeProvider("beta", { models: [{ id: "m1" }] }, "v1");
    expect(sent[0]?.body).toEqual({ models: [{ id: "m1" }], version: "v1" });
    expect(sent[0]?.body).not.toHaveProperty("key");
  });

  it("rejects a 409 with Stale and the version the route names", async () => {
    const { api } = apiAnswering(() => Response.json({ version: "v9" }, { status: 409 }));
    const writing = api.changeProvider("beta", { models: [] }, "v1");
    await expect(writing).rejects.toBeInstanceOf(Stale);
    await expect(writing).rejects.toMatchObject({ version: "v9" });
  });

  it("rejects any other failure with the route's text and status", async () => {
    const { api } = apiAnswering(() => new Response("keys.page is off", { status: 403 }));
    const writing = api.addProvider({ name: "x", models: [], key: SECRET }, "v1");
    await expect(writing).rejects.toBeInstanceOf(RouteError);
    await expect(writing).rejects.toMatchObject({ message: "keys.page is off", status: 403 });
  });
});
