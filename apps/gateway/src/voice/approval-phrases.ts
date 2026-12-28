import type { ApprovalVoiceConfig } from "../config";

/** What one final transcript says about a pending approval. */
export type Heard = "allow" | "deny" | "none";

/**
 * Classify one final transcript as an answer to a spoken approval ask. Pure table lookup: only the
 * owner's phrase table decides (D1, docs/oral-approval.md), in this order — empty, question, too
 * long, deny wins, allow.
 */
export function classifyAnswer(
  text: string,
  table: Pick<ApprovalVoiceConfig, "allow" | "deny" | "maxChars" | "maxWords">,
): Heard {
  const normalized = text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}'\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  const compact = normalized.replace(/\s+/g, "");
  if (compact === "") return "none";

  // A question is not an answer, even with a deny word in it (可以吗？).
  if (text.includes("?") || text.includes("？") || /[吗呢么]$/.test(compact)) return "none";

  const hanCount = (compact.match(/\p{Script=Han}/gu) ?? []).length;
  const latinWords = normalized.split(" ").filter((word) => /\p{Script=Latin}/u.test(word));
  if (hanCount > table.maxChars || latinWords.length > table.maxWords) return "none";

  // Deny wins: a Han phrase anywhere, a Latin phrase as a whole word (so "no problem" denies).
  const isHan = (phrase: string) => /\p{Script=Han}/u.test(phrase);
  const denies = table.deny.some((phrase) =>
    isHan(phrase) ? compact.includes(phrase) : ` ${normalized} `.includes(` ${phrase} `),
  );
  if (denies) return "deny";

  // Allow: the compact phrase itself, or that phrase repeated (好好好, okok).
  for (const phrase of table.allow) {
    const compactPhrase = phrase
      .normalize("NFKC")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}'\s]+/gu, " ")
      .replace(/\s+/g, "");
    const repeats = compactPhrase === "" ? 0 : compact.length / compactPhrase.length;
    if (repeats >= 1 && Number.isInteger(repeats) && compactPhrase.repeat(repeats) === compact) {
      return "allow";
    }
  }
  return "none";
}
