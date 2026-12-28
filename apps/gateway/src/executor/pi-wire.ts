// The wire shapes of the pi backend (executor/pi-events.ts reads them): the event payloads, the
// text of a tool result, the tool an approval dialog names, and the refusal the gate inside the
// child reports. Kept apart from the session itself so both stay readable.
// Callers: executor/pi-events.ts, executor/pi-session.ts, executor/pi-ask-ext.ts (the ask tool's
// name and result text), agent/recover.ts (the same result for a question held over a restart).

export type Wire = Record<string, unknown>;

export type AssistantMessage = {
  role?: unknown;
  content?: unknown;
  usage?: { cost?: { total?: unknown } };
  stopReason?: unknown;
  errorMessage?: unknown;
};

export type ContentBlock = { type?: unknown; text?: unknown; id?: unknown; name?: unknown; arguments?: unknown };

/** A text block, or the text blocks of a tool result's content; anything else contributes nothing. */
export const textOf = (content: unknown): string => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((block) =>
      block !== null && typeof block === "object" && (block as { type?: unknown }).type === "text"
        ? [(block as { text?: unknown }).text]
        : [],
    )
    .filter((text): text is string => typeof text === "string")
    .join("\n");
};

// CSI sequences (colours, cursor moves) and OSC ones (titles, links).
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

/** How much of a tool's last output line the live record keeps. */
export const LINE_CHARS = 60;

/**
 * The last non-empty line of a tool's output, for the task's live record (s-prog-1): ANSI codes
 * removed, a CR ends a line like an LF (a progress bar's last state wins), cut to `LINE_CHARS`.
 */
export const lastLineOf = (output: string): string => {
  // A partial result can be tens of kilobytes; only its tail holds the last line.
  const lines = output.slice(-4096).replace(ANSI, "").split(/\r\n|\r|\n/);
  const last = lines.map((line) => line.trim()).filter((line) => line !== "").at(-1) ?? "";
  return [...last].slice(0, LINE_CHARS).join("");
};

/**
 * The tool a parked approval names. The extension puts both on the confirm dialog because pi's
 * `extension_ui_request.confirm` carries a title and a message only; our own two ends agree on it.
 */
export const approvalOf = (record: Wire): { tool: string; input: unknown } => {
  try {
    const parsed = JSON.parse(String(record.message ?? "")) as { tool?: unknown; input?: unknown };
    if (typeof parsed === "object" && parsed !== null && typeof parsed.tool === "string")
      return { tool: parsed.tool, input: parsed.input };
  } catch {
    // Not one of ours (an extension the project loaded); the title is all there is.
  }
  const title = typeof record.title === "string" ? record.title : "tool";
  return { tool: title.replace(/^homeagent:\s*/, ""), input: null };
};

/** The title of the editor dialog the host_exec tool opens (pi-ask-ext.ts); the host answers it with the tool result. */
export const HOST_EXEC_TITLE = "homeagent: host_exec";
/** The editor titles for web calls served by the gateway, never by an approval (k-ctltools-1). */
export const WEB_SEARCH_TITLE = "homeagent: web_search";
export const WEB_FETCH_TITLE = "homeagent: web_fetch";
export const RUN_FEATURE_TITLE = "homeagent: run_feature";

/** The call a host_exec editor dialog carries in its prefill (the tool's own params), or undefined when it is not a JSON object. */
export const hostCallOf = (record: Wire): Record<string, unknown> | undefined => {
  try {
    const parsed: unknown = JSON.parse(String(record.prefill));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
};

/** The name of the ask tool (s-ask-1): a restart holds a task whose one open call is this one (k-askhold-1). */
export const ASK_TOOL = "ask_owner";

/**
 * The result text of an ask_owner call (s-ask-1, k-answer-1): a suggested option, the owner's own
 * words, or no answer. One definition, so a question held over a restart (agent/recover.ts) ends
 * with the same sentence the tool returns when the gateway stays up.
 */
export const askResult = (options: string[], choice: string | undefined): string =>
  choice === undefined
    ? "No answer: decide yourself, or stop and say why"
    : options.includes(choice)
      ? `The owner chose: ${choice}`
      : `The owner answered in their own words: ${choice}`;

/**
 * The question a select dialog carries (s-ask-1): the title is the question, the options are the
 * choices the owner picks from. The wire is pi's own, so the shapes are taken as they come.
 */
export const questionOf = (record: Wire): { question: string; options: string[] } => ({
  question: typeof record.title === "string" ? record.title : "",
  options: Array.isArray(record.options) ? record.options.map(String) : [],
});

/**
 * The refusal the gate inside the child reports (s-sbx-2): a path that can never be granted. The
 * child sends it as a fire-and-forget notification, so the owner hears the refusal line instead of
 * silence. Anything else on that channel is not ours and is ignored.
 */
export const refusalOf = (message: unknown): { path: string; reason: string } | undefined => {
  if (typeof message !== "string") return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(message);
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== "object") return undefined;
  const report = parsed as { homeagent?: unknown; path?: unknown; reason?: unknown };
  if (report.homeagent !== "refused") return undefined;
  if (typeof report.path !== "string" || typeof report.reason !== "string") return undefined;
  return { path: report.path, reason: report.reason };
};

/** One verdict the gate reports (s-aud-1): the decision, the tool as the policy names it, and the policy-shaped input. */
export type VerdictReport = {
  layer: "rule";
  tool: string;
  input: unknown;
  verdict: "allow" | "ask" | "deny";
  reason: string;
};

/**
 * The verdict the gate inside the child reports on the same fire-and-forget channel as a refusal
 * (s-aud-1): every decision, allow included, becomes one `ha_verdicts` row in the task layer.
 * Anything else on that channel is not ours and is ignored.
 */
export const verdictOf = (message: unknown): VerdictReport | undefined => {
  if (typeof message !== "string") return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(message);
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== "object") return undefined;
  const report = parsed as {
    homeagent?: unknown;
    layer?: unknown;
    tool?: unknown;
    input?: unknown;
    verdict?: unknown;
    reason?: unknown;
  };
  if (report.homeagent !== "verdict") return undefined;
  if (report.layer !== "rule") return undefined;
  if (typeof report.tool !== "string") return undefined;
  if (report.verdict !== "allow" && report.verdict !== "ask" && report.verdict !== "deny") return undefined;
  if (typeof report.reason !== "string") return undefined;
  return { layer: "rule", tool: report.tool, input: report.input, verdict: report.verdict, reason: report.reason };
};

/**
 * The report_progress call (s-prog-6) on the same fire-and-forget channel: its stage, with
 * "done/total" when both are numbers. The text is composed here, never by the model.
 */
export const progressOf = (message: unknown): string | undefined => {
  if (typeof message !== "string") return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(message);
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== "object") return undefined;
  const report = parsed as { homeagent?: unknown; stage?: unknown; done?: unknown; total?: unknown };
  if (report.homeagent !== "progress" || typeof report.stage !== "string" || report.stage === "") return undefined;
  const count = typeof report.done === "number" && typeof report.total === "number" ? ` (${report.done}/${report.total})` : "";
  return `${report.stage.slice(0, 120)}${count}`;
};

/** The report_finding call (k-finding-1) on the same channel: the executor's text, kept word for word. */
export const findingOf = (message: unknown): string | undefined => {
  if (typeof message !== "string") return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(message);
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== "object") return undefined;
  const report = parsed as { homeagent?: unknown; text?: unknown };
  if (report.homeagent !== "finding" || typeof report.text !== "string" || report.text === "") return undefined;
  return report.text;
};
