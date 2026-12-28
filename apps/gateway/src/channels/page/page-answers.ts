// The gateway's HTTP approval boundary (k-webuiserve-1), sharing the WebSocket outcome mapping.
// The gateway owns token/origin checks; tests replace its onApproval callback.
import type { ApprovalOutcome, GatewayOptions } from "./gateway";

/** `answer`'s outcome as the page's `command_result`; only an expired deadline is its own answer. */
export const resultOf = (outcome: ApprovalOutcome): "applied" | "stale" | "expired" =>
  typeof outcome === "string" ? "applied" : outcome.rejected === "expired" ? "expired" : "stale";

/** Maximum UTF-8 body size of an approval answer; no task text belongs in this door. */
const MAX_BODY_BYTES = 16 * 1024;

export async function handleApprovalRequest(
  request: Request,
  onApproval: GatewayOptions["onApproval"],
): Promise<Response> {
  let body: unknown;
  try {
    const text = await request.text();
    if (Buffer.byteLength(text, "utf8") > MAX_BODY_BYTES) return new Response("body too large", { status: 413 });
    body = JSON.parse(text);
  } catch {
    return new Response("invalid JSON body", { status: 400 });
  }
  if (typeof body !== "object" || body === null
    || !("id" in body) || typeof body.id !== "string"
    || !("decision" in body) || (body.decision !== "allow" && body.decision !== "deny")
    || !("revision" in body) || typeof body.revision !== "number" || !Number.isInteger(body.revision)
    || !("digest" in body) || typeof body.digest !== "string") {
    return new Response("expected id, decision (allow or deny), integer revision and digest", { status: 400 });
  }
  if (onApproval === undefined) return new Response("approval unavailable", { status: 503 });
  try {
    return Response.json({ result: resultOf(await onApproval(body.id, body.decision, body.revision, body.digest)) });
  } catch {
    // As on the WebSocket, an unexpected failure does not claim the answer was applied.
    return Response.json({ result: "stale" });
  }
}
