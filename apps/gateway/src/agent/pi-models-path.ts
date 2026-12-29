// Where pi keeps its own `models.json` (s-ctl-1), on its own so a reader of the path imports none of the pi-ai
// providers: the private distribution's endpoint reader uses it, `config/schema.ts` loads that distribution, and
// the providers module reaches the schema through the catalog (k-public-seam-1). Callers: `agent/pi-providers.ts`
// (which re-exports it) and the private endpoint reader under `agent/`.
import { homedir } from "node:os";
import { join } from "node:path";

/** pi's models.json under `PI_CODING_AGENT_DIR` when set, else under the user's home. */
export const piModelsPath = (): string => {
  const dir = process.env.PI_CODING_AGENT_DIR;
  return join(dir === undefined || dir === "" ? join(homedir(), ".pi", "agent") : dir, "models.json");
};
