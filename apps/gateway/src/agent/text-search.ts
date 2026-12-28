// Reduced from pi-durable's search.js: BM25 over one text field, with coverage before score.
const K1 = 1.2;
const B = 0.75;

/** Best matches first; equal coverage and score keep document order. */
export function rankDocuments<T extends { text: string }>(query: string, documents: T[], limit: number): T[] {
  const queryTerms = new Set(tokenize(query));
  if (queryTerms.size === 0 || documents.length === 0 || limit <= 0) return [];
  const indexed = documents.map((document) => {
    const counts = new Map<string, number>();
    for (const term of tokenize(document.text)) counts.set(term, (counts.get(term) ?? 0) + 1);
    return { document, counts, length: [...counts.values()].reduce((sum, count) => sum + count, 0) };
  });
  const averageLength = indexed.reduce((sum, document) => sum + document.length, 0) / indexed.length || 1;
  const idf = new Map([...queryTerms].map((term) => {
    const frequency = indexed.filter((document) => document.counts.has(term)).length;
    return [term, Math.log(1 + (indexed.length - frequency + 0.5) / (frequency + 0.5))];
  }));
  const matches = [];
  for (const document of indexed) {
    const norm = K1 * (1 - B + B * document.length / averageLength);
    let score = 0;
    let covered = 0;
    for (const term of queryTerms) {
      const count = document.counts.get(term) ?? 0;
      const weight = count * (K1 + 1) / (count + norm);
      if (weight > 0) covered++;
      score += idf.get(term)! * weight;
    }
    if (score === 0) continue;
    matches.push({ document: document.document, score, covered });
  }
  return matches
    .sort((left, right) => right.covered - left.covered || right.score - left.score)
    .slice(0, limit)
    .map((match) => match.document);
}

const wordSegmenter = new Intl.Segmenter(undefined, { granularity: "word" });
const STOP_WORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "for", "from", "in", "is", "it",
  "of", "on", "or", "that", "the", "this", "to", "with",
]);

/** Unicode words, identifier boundaries, English stop words and singular forms. */
export function tokenize(text: string): string[] {
  const normalized = text
    .normalize("NFC")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ");
  // ASCII splitting avoids the segmenter's cost without changing the words.
  const words = /^[a-z0-9 ]*$/.test(normalized)
    ? normalized.split(" ")
    : Array.from(wordSegmenter.segment(normalized), (segment) => segment.isWordLike ? segment.segment : "");
  return words
    .filter((word) => word.length > 0 && !STOP_WORDS.has(word))
    .map((word) => /^[a-z0-9]+$/.test(word) ? stem(word) : word);
}

function stem(term: string): string {
  if (term.length > 4 && term.endsWith("ies")) return `${term.slice(0, -3)}y`;
  if (term.length > 4 && /(ches|shes|sses|xes|zes)$/.test(term)) return term.slice(0, -2);
  if (term.length > 3 && term.endsWith("s") && !term.endsWith("ss")) return term.slice(0, -1);
  return term;
}
