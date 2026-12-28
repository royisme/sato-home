// Request snapshots are scrubbed before storage; hashes address only the reusable system and tools.
// Callers also leave a process-wide newest time per kind/model pair, with no count or prompt content (k-modelview-1).
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { envSecretValues, noteDate, scrubSecrets } from "../agent/memory";
import { resolveEnv } from "../config";
import { loadSharedKeys } from "../config/shared-keys";
import { writeAtomic } from "../config/store";
import { localIso } from "../config/time-zone";
import { createStageLog } from "./log";

export type PromptTool = { name: string; description: string; schema: unknown };
export type PromptRecord = { kind: string; model: string } & (
  | { system: string; tools: readonly PromptTool[]; input: string; historyCount: number; cleared?: readonly string[]; trimmed?: readonly string[] }
  | { payloadBytes: number }
);

const onStage = createStageLog("ops/prompt-record.ts");
/** Call history starts when this module loads, not when the first record reaches disk. */
const since = Date.now();
/** One newest call per recorded kind/model pair; no request content is retained. */
const calls = new Map<string, { kind: string; model: string; lastAt: number }>();

export function promptCalls(): { since: number; calls: readonly { kind: string; model: string; lastAt: number }[] } {
  return { since, calls: [...calls.values()] };
}

/** Recording is best effort and must never prevent the model request. */
export function recordPrompt(request: PromptRecord, dir: string): void {
  calls.set(JSON.stringify([request.kind, request.model]), { kind: request.kind, model: request.model, lastAt: Date.now() });
  try {
    const secrets = envSecretValues(
      resolveEnv({ ...process.env, HOMEAGENT_HOME: dir }),
      loadSharedKeys(dir).keys,
    );
    const scrub = (text: string) => scrubSecrets(text, secrets);
    const at = new Date();
    const logs = join(dir, "logs");
    mkdirSync(logs, { recursive: true, mode: 0o700 });
    chmodSync(logs, 0o700);
    const file = join(logs, `prompts-${noteDate(at)}.ndjson`);
    const base = { at: localIso(at),kind: scrub(request.kind), model: scrub(request.model) };
    if ("payloadBytes" in request) {
      appendFileSync(file, `${JSON.stringify({ ...base, payloadBytes: request.payloadBytes })}\n`, { mode: 0o600 });
      chmodSync(file, 0o600);
      return;
    }
    const system = scrub(request.system);
    const tools = request.tools.map((tool) => ({
      name: scrub(tool.name), description: scrub(tool.description), schema: JSON.parse(scrub(JSON.stringify(tool.schema))) as unknown,
    }));
    const input = scrub(request.input);
    // The placeholders sent in place of cleared tool results (k-turnclear-1).
    const cleared = (request.cleared ?? []).map(scrub);
    // What an emergency trim left out of this request (k-context-overflow-1).
    const trimmed = (request.trimmed ?? []).map(scrub);
    const hash = createHash("sha256").update(JSON.stringify({ system, tools })).digest("hex");
    const prompts = join(dir, "prompts");
    mkdirSync(prompts, { recursive: true, mode: 0o700 });
    chmodSync(prompts, 0o700);
    const text = `# System\n\n${system}\n\n# Tools\n\n${tools.map((tool) =>
      `## ${tool.name}\n\n${tool.description}\n\n\`\`\`json\n${JSON.stringify(tool.schema, null, 2)}\n\`\`\``,
    ).join("\n\n")}\n`;
    const snapshot = join(prompts, `${hash.slice(0, 12)}.md`);
    if (!existsSync(snapshot)) writeFileSync(snapshot, text, { mode: 0o600 });
    writeAtomic(join(prompts, `latest-${request.kind}.md`), `${text}\n# Input\n\n${input}\n${cleared.length === 0 ? "" : `\n# Cleared Tool Results\n\n${cleared.join("\n")}\n`}${trimmed.length === 0 ? "" : `\n# Emergency Context Trim\n\n${trimmed.join("\n")}\n`}`);
    appendFileSync(file, `${JSON.stringify({
      ...base, input, history: request.historyCount, ...(cleared.length === 0 ? {} : { cleared }), ...(trimmed.length === 0 ? {} : { trimmed }),
      chars: { system: system.length, tools: Object.fromEntries(tools.map((tool) => [tool.name, JSON.stringify(tool).length])) },
      hash,
    })}\n`, { mode: 0o600 });
    chmodSync(file, 0o600);
  } catch {
    onStage("prompt_record_failed");
  }
}
