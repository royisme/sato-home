// Verifies the file and space calls: an upload sends the file's own type and name and resolves the route's answer, a 413 rejects with its text; adding a space resolves its conv and a 409 rejects with its text; a file's URL carries the path and the token.
import { describe, expect, it } from "vitest";
import { createChatApi } from "../src/api";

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

describe("api.upload", () => {
  it("posts the file's bytes with its type and name and resolves the answer", async () => {
    const answer = {
      kind: "file",
      line: "[file /home/a/uploads/报告.pdf, 1 KB, application/pdf]",
      path: "/home/a/uploads/报告.pdf",
      name: "报告.pdf",
      bytes: 3,
    };
    const { api, calls } = recorded(() => Response.json(answer, { status: 201 }));
    const file = new File(["abc"], "报告.pdf", { type: "application/pdf" });
    expect(await api.upload("thread:法语", file)).toEqual(answer);
    expect(calls[0]?.url).toBe(
      `/api/conversations/upload?conv=${encodeURIComponent("thread:法语")}&name=${encodeURIComponent("报告.pdf")}&token=tok`,
    );
    expect(calls[0]?.init?.method).toBe("POST");
    expect(calls[0]?.init?.headers).toEqual({ "content-type": "application/pdf" });
    expect(calls[0]?.init?.body).toBe(file);
  });

  it("resolves a picture's answer, which has no path", async () => {
    const answer = { kind: "picture", line: "[image ref r1, 2 KB, image/png]", name: "a.png", bytes: 2048 };
    const { api } = recorded(() => Response.json(answer, { status: 201 }));
    expect(await api.upload("thread:法语", new File(["x"], "a.png", { type: "image/png" }))).toEqual(answer);
  });

  it("sends no type for a file that has none", async () => {
    const { api, calls } = recorded(() => Response.json({ kind: "file", line: "l", path: "/p", name: "n", bytes: 1 }));
    await api.upload("thread:法语", new File(["x"], "notes"));
    expect(calls[0]?.init?.headers).toEqual({});
  });

  it("rejects a 413 with the route's text", async () => {
    const { api } = recorded(() => new Response("file exceeds 50 MB", { status: 413 }));
    await expect(api.upload("thread:法语", new File(["x"], "big.bin"))).rejects.toThrow("file exceeds 50 MB");
  });
});

describe("api.createSpace and api.fileUrl", () => {
  it("posts the name and resolves the new conv", async () => {
    const { api, calls } = recorded(() => Response.json({ conv: "thread:法语" }, { status: 201 }));
    expect(await api.createSpace("法语")).toBe("thread:法语");
    expect(calls[0]?.url).toBe("/api/conversations/spaces?token=tok");
    expect(calls[0]?.init?.method).toBe("POST");
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ name: "法语" });
  });

  it("rejects a 409 with its text", async () => {
    const { api } = recorded(() => new Response("a space named 法语 exists", { status: 409 }));
    await expect(api.createSpace("法语")).rejects.toThrow("a space named 法语 exists");
  });

  it("builds a file's URL with the path and the token", () => {
    const { api } = recorded(() => new Response(null));
    expect(api.fileUrl("/home/a/报告 1.pdf")).toBe(
      `/api/conversations/file?path=${encodeURIComponent("/home/a/报告 1.pdf")}&token=tok`,
    );
  });
});
