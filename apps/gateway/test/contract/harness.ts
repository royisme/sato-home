// The contract harness (k-guardrails-1): spawns `sandbox-server.ts` as a child Bun process, waits for its one JSON
// ready line, and gives the black-box tests typed HTTP and SSE helpers over loopback. It imports nothing from
// `src/`, so a test sees the gateway only as a client does. `close()` sends SIGTERM and waits for the child.
//
// Callers: the `*.test.ts` files of this directory, one sandbox per file.

/** The sandbox's ready line. */
export type Ready = { baseUrl: string; token: string; taskId: string; questionId: string };

/** How a request presents itself: the page's token (default), a wrong one, or none; and an optional Origin. */
export type Call = { token?: "valid" | "wrong" | "none"; origin?: string; body?: unknown; headers?: Record<string, string> };

/** One open SSE stream: the next event of a name, and an abort that closes it from the client side. */
export type Sse = {
  response: Response;
  next(event: string, timeoutMs?: number): Promise<{ event: string; data: string }>;
  abort(): Promise<void>;
};

/** How long the sandbox may take to boot before the harness gives up. */
const READY_MS = 15_000;

/** A token no gateway ever minted: the same shape as the real one, so only its value differs. */
const WRONG_TOKEN = "00000000-0000-4000-8000-000000000000";

export type Harness = Ready & {
  /** The page's own origin, which the gateway accepts. */
  origin: string;
  url(path: string, token?: Call["token"]): string;
  call(method: string, path: string, options?: Call): Promise<Response>;
  sse(path: string): Promise<Sse>;
  /** Every stdout line the sandbox printed after its ready line (a provider probe prints one). */
  extraLines(): string[];
  close(): Promise<void>;
};

export async function startSandbox(): Promise<Harness> {
  const child = Bun.spawn([process.execPath, new URL("./sandbox-server.ts", import.meta.url).pathname], {
    stdout: "pipe",
    stderr: "inherit",
    env: { ...process.env },
  });
  const decoder = new TextDecoder();
  const reader = child.stdout.getReader();
  const lines: string[] = [];
  let buffered = "";
  let waiting: (() => void) | undefined;
  const pump = (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffered += decoder.decode(value, { stream: true });
      const parts = buffered.split("\n");
      buffered = parts.pop() ?? "";
      lines.push(...parts.filter((line) => line.trim() !== ""));
      waiting?.();
    }
  })();
  const deadline = Date.now() + READY_MS;
  while (lines.length === 0) {
    if (Date.now() > deadline || child.exitCode !== null) {
      child.kill();
      throw new Error(`the sandbox did not get ready (exit ${child.exitCode})`);
    }
    await new Promise<void>((resolve) => {
      waiting = resolve;
      setTimeout(resolve, 100);
    });
  }
  // boundary: the sandbox's own ready line, printed by JSON.stringify of this shape.
  const ready = JSON.parse(lines[0] ?? "") as Ready;
  const origin = ready.baseUrl;

  const url = (path: string, token: Call["token"] = "valid"): string => {
    const target = new URL(path, ready.baseUrl);
    if (token === "valid") target.searchParams.set("token", ready.token);
    if (token === "wrong") target.searchParams.set("token", WRONG_TOKEN);
    return target.toString();
  };

  const call = (method: string, path: string, options: Call = {}): Promise<Response> =>
    fetch(url(path, options.token), {
      method,
      headers: {
        ...(options.origin === undefined ? {} : { origin: options.origin }),
        ...(options.body === undefined ? {} : { "content-type": "application/json" }),
        ...options.headers,
      },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    });

  const sse = async (path: string): Promise<Sse> => {
    const controller = new AbortController();
    const response = await fetch(url(path), { headers: { origin }, signal: controller.signal });
    const body = response.body?.getReader();
    let text = "";
    const next = async (event: string, timeoutMs = 5_000) => {
      if (body === undefined) throw new Error("the stream has no body");
      const until = Date.now() + timeoutMs;
      for (;;) {
        const frames = text.split("\n\n");
        text = frames.pop() ?? "";
        for (const frame of frames) {
          const name = /^event: (.+)$/m.exec(frame)?.[1];
          if (name === event) return { event, data: /^data: (.*)$/m.exec(frame)?.[1] ?? "" };
        }
        if (Date.now() > until) throw new Error(`no ${event} event within ${timeoutMs} ms`);
        const { done, value } = await body.read();
        if (done) throw new Error(`the stream ended before a ${event} event`);
        text += decoder.decode(value, { stream: true });
      }
    };
    const abort = async () => {
      controller.abort();
      await body?.cancel().catch(() => {});
    };
    return { response, next, abort };
  };

  const close = async () => {
    child.kill("SIGTERM");
    await child.exited;
    await pump.catch(() => {});
  };

  return { ...ready, origin, url, call, sse, extraLines: () => lines.slice(1), close };
}
