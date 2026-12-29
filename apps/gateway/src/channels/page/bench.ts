// The page transport for Workbench batches (k-bench-1). gateway.ts applies the model door's access checks;
// ops/bench-run.ts owns execution and state. Tests can pass a bench built on the faux provider.
import { z } from "zod";
import { THINKING_LEVELS } from "../../config/schema";
import type { Bench } from "../../ops/bench-run";

const BATCHES = "/api/bench/batches";
/** The byte limit applies even when the client streams a body without Content-Length. */
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const NO_STORE = { "cache-control": "no-store" };
const batchBody = z.strictObject({
  system: z.string().optional(),
  prompt: z.string().refine((prompt) => prompt.trim() !== ""),
  models: z.array(z.strictObject({ provider: z.string().min(1), model: z.string().min(1), thinking: z.enum(THINKING_LEVELS) })).min(1),
  maxTokens: z.number().int().positive().optional(),
  repeats: z.number().int().positive(),
});

export const isBenchPath = (pathname: string): boolean => pathname === BATCHES || pathname.startsWith(`${BATCHES}/`);
const json = (body: unknown, status = 200): Response => Response.json(body, { status, headers: NO_STORE });
export const benchRefusal = (error: string, status: number): Response => json({ error }, status);

async function readBody(request: Request) {
  if (Number(request.headers.get("content-length")) > MAX_BODY_BYTES) return undefined;
  const reader = request.body?.getReader();
  if (reader === undefined) return null;
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
      return batchBody.safeParse(JSON.parse(text));
    }
    bytes += value.byteLength;
    if (bytes > MAX_BODY_BYTES) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
}

export async function handleBenchRequest(request: Request, url: URL, bench: Bench | undefined): Promise<Response> {
  if (bench === undefined) return benchRefusal("Workbench is not available", 404);
  const { method } = request;
  try {
    if (url.pathname === BATCHES) {
      if (method === "GET") return json(await bench.list());
      if (method !== "POST") return benchRefusal("method not allowed", 405);
      const body = await readBody(request).catch(() => null);
      if (body === undefined) return benchRefusal("body exceeds 4 MB", 413);
      if (!body?.success) return benchRefusal("expected a prompt, model selections and positive whole repeats", 400);
      const started = await bench.start(body.data);
      return started === undefined ? benchRefusal("a batch is already running", 409) : json(started, 201);
    }
    const [id, action, ...rest] = url.pathname.slice(BATCHES.length + 1).split("/");
    if (!id || rest.length > 0) return benchRefusal("batch route not found", 404);
    if (method === "POST" && action === "stop") {
      if (bench.stop(id)) return json({ id }, 202);
      return (await bench.get(id)) === undefined ? benchRefusal("no such batch", 404) : benchRefusal("batch has ended", 409);
    }
    if (action !== undefined) return benchRefusal("batch route not found", 404);
    if (method === "GET") {
      const batch = await bench.get(id);
      return batch === undefined ? benchRefusal("no such batch", 404) : json(batch);
    }
    if (method === "DELETE") {
      const removed = await bench.remove(id);
      if (removed === "running") return benchRefusal("the batch is running", 409);
      if (removed === "missing") return benchRefusal("no such batch", 404);
      return new Response(null, { status: 204, headers: NO_STORE });
    }
    return benchRefusal("method not allowed", 405);
  } catch {
    // A storage error may contain owner data. The page gets a fixed refusal.
    return benchRefusal("could not access Workbench batches", 500);
  }
}
