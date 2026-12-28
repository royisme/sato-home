// The JSON the page may send (s-dev-1). The page is the only WebSocket client: a message that
// does not fit this schema is `null`, and the gateway closes that socket with 1008 and nothing else.

import { z } from "zod";

const aec = z.object({
  echoCancellation: z.boolean().optional(),
  noiseSuppression: z.boolean().optional(),
  autoGainControl: z.boolean().optional(),
});

const clientMessage = z.discriminatedUnion("type", [
  z.object({ type: z.literal("client_state"), visible: z.boolean(), audioContextState: z.string(), aec: aec.default({}) }),
  z.object({ type: z.literal("playback_ack"), generation: z.number().int(), utteranceId: z.number().int(), playedMs: z.number() }),
  z.object({
    type: z.literal("approval"),
    commandId: z.string().min(1),
    approvalId: z.string().min(1),
    decision: z.enum(["approve", "reject"]),
    revision: z.number().int(),
    digest: z.string(),
  }),
  z.object({ type: z.literal("stop"), taskId: z.string().optional() }),
  z.object({ type: z.literal("ack"), notificationId: z.string() }),
]);

export type ClientMessage = z.infer<typeof clientMessage>;

export function parseClientMessage(text: string): ClientMessage | null {
  try {
    const result = clientMessage.safeParse(JSON.parse(text));
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}
