import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { homeDir } from "../config/store";

const CanarySchema = z.object({ ok: z.boolean(), at: z.number(), reason: z.string() });
export type CanaryState = z.infer<typeof CanarySchema>;
export const canaryPath = (home = homeDir()): string => join(home, "canary.json");

/** Read on every /status, so a standalone run is visible without a gateway restart. */
export function readCanary(home = homeDir()): CanaryState | undefined {
  try {
    return CanarySchema.parse(JSON.parse(readFileSync(canaryPath(home), "utf8")));
  } catch {
    return undefined;
  }
}
