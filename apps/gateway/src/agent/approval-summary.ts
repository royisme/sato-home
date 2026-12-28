// The short, language-neutral summary of a pending request (i79): what the host's approval ask
// speaks in place of the row's full English prompt. Computed in code from the stored kind, tool
// and redacted input — never by the model. For `kind === "proposal"` (k-proactive-1, d-approval-1),
// the target directory and the whole quoted `applyArgv` remain uncut so every approval surface
// (Telegram, page, voice summary) shows the exact action Allow runs.
// Caller: `SqliteTaskController.requests` (agent/tasks.ts), `channels/page/page-attention.ts`, `agent/proposals.ts`.

/** The longest spoken summary for ordinary tool approvals; a longer one is cut to this length, its last character "…". */
const MAX_CHARS = 80;

/** The redacted input as an object; unparseable or non-object input counts as no input. */
const parsedInput = (inputRedacted: string | null): Record<string, unknown> => {
  if (inputRedacted === null) return {};
  try {
    const input: unknown = JSON.parse(inputRedacted);
    return input !== null && typeof input === "object" && !Array.isArray(input)
      ? (input as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
};

/** Quotes every argv element as a JSON string literal so spaces, quotes and empty arguments cannot be confused. */
export function formatQuotedArgv(argv: readonly string[]): string {
  return argv.map((arg) => JSON.stringify(arg)).join(" ");
}

/** Builds the uncut proposal approval text showing title, summary, diff, target directory and quoted `applyArgv`. */
export function formatProposalText(input: Record<string, unknown>): string {
  const title = typeof input.title === "string" && input.title !== "" ? input.title : "proposal";
  const summary = typeof input.summary === "string" ? input.summary : "";
  const diff = typeof input.diffPreview === "string" && input.diffPreview !== "" && input.diffPreview !== "(command only)"
    ? ` [${input.diffPreview}]`
    : "";
  const targetDir = typeof input.targetDir === "string" && input.targetDir !== "" ? input.targetDir : "(unspecified)";
  const rawArgv = Array.isArray(input.applyArgv)
    ? input.applyArgv.filter((item): item is string => typeof item === "string")
    : [];
  const execPart = rawArgv.length > 0 ? formatQuotedArgv(rawArgv) : "(staged files only)";
  const head = summary === "" ? `[Proposal] ${title}${diff}` : `[Proposal] ${title} — ${summary}${diff}`;
  return `${head} | cwd: ${targetDir} | run: ${execPart}`;
}

/** One `ha_requests` row -> one line: uncut target+argv for proposals, or the short tool/command summary otherwise. */
export function commandSummary(kind: string, tool: string | null, inputRedacted: string | null): string {
  if (kind === "time_cap") return "time cap";
  const input = parsedInput(inputRedacted);
  if (kind === "proposal") return formatProposalText(input);
  const path =
    typeof input.file_path === "string" ? input.file_path : typeof input.path === "string" ? input.path : undefined;
  const whole =
    typeof input.command === "string" ? input.command : path === undefined ? (tool ?? kind) : `${tool} ${path}`;
  return whole.length > MAX_CHARS ? `${whole.slice(0, MAX_CHARS - 1)}…` : whole;
}
