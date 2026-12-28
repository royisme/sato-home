// Purpose: source fences for the room ledger and the API layer (k-guardrails-1): chatStore.ts writes a room's lines
// only through roomLedger.ts (decideSnapshotApplication and mergeLines, never `lines: page.lines`), no other
// production file overwrites rooms[...].lines or calls .setState( on the chat store, and no .tsx component fetches an
// /api/ path directly. The checker is pure over (path, text) pairs; negative tests prove it catches each violation.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/** One source file as the checker reads it: its path under src/ and its text. */
type Source = { path: string; text: string };

/** The two files that own a room's lines: the store and its ledger. */
const LEDGER_OWNERS = ["chatStore.ts", "roomLedger.ts"];

/**
 * A write to a room's lines: `rooms[x].lines =` (not `==`) or an in-place array mutation of it.
 * It must not match a read such as `rooms[conv]?.lines.at(-1)` or `rooms[conv]?.lines[0]`.
 */
const ROOM_LINES_WRITE =
  /\brooms\s*\[[^\]]*\]\s*\??\.lines\s*(?:=(?!=)|\.(?:push|splice|unshift|pop|shift|sort|reverse|fill|copyWithin)\s*\()/;

/** A snapshot's lines put straight into a room, bypassing the ledger; it must not match `page.lines.length`. */
const SNAPSHOT_OVERWRITE = /\blines\s*:\s*page\.lines\b(?!\s*\.)/;

/** A direct zustand write from outside the store; it must not match a Solid signal setter such as `setState(next)`. */
const STORE_SET_STATE = /\.setState\s*\(/;

/** A fetch whose first argument is a literal /api/ path; it must not match `window.fetch(url, init)`. */
const API_FETCH = /\bfetch\s*\(\s*[`'"][^`'"]*\/api\//;

/** The text without whole-line comments, so a comment that names a pattern is no breach. */
const code = (text: string): string[] => text.split("\n").map((line) => (/^\s*(\/\/|\*|\/\*)/.test(line) ? "" : line));

/** Every fence breach of the given production sources, as `path:line: reason`. */
function fenceViolations(sources: readonly Source[]): string[] {
  const found: string[] = [];
  for (const { path, text } of sources) {
    const lines = code(text);
    const name = path.split("/").at(-1) ?? path;
    const owner = LEDGER_OWNERS.includes(path);
    lines.forEach((line, index) => {
      const at = `${path}:${index + 1}:`;
      if (path === "chatStore.ts" && SNAPSHOT_OVERWRITE.test(line))
        found.push(`${at} snapshot lines must go through the ledger`);
      if (!owner && SNAPSHOT_OVERWRITE.test(line))
        found.push(`${at} only the store and the ledger write a room's lines`);
      if (!owner && ROOM_LINES_WRITE.test(line)) found.push(`${at} only the store and the ledger write a room's lines`);
      if (!owner && STORE_SET_STATE.test(line)) found.push(`${at} only the store calls setState`);
      if (name.endsWith(".tsx") && API_FETCH.test(line))
        found.push(`${at} a component fetches /api/ through an API module`);
    });
    if (path === "chatStore.ts") {
      const body = lines.join("\n");
      const ledgerImport = /import\s*\{([^}]*)\}\s*from\s*["']\.\/roomLedger["']/.exec(body)?.[1] ?? "";
      for (const helper of ["decideSnapshotApplication", "mergeLines"]) {
        if (!new RegExp(`\\b${helper}\\b`).test(ledgerImport))
          found.push(`${path}: must import ${helper} from ./roomLedger`);
        const calls = body.replace(/import\s*\{[^}]*\}\s*from\s*["'][^"']*["']/g, "");
        if (!new RegExp(`\\b${helper}\\s*\\(`).test(calls)) found.push(`${path}: must call ${helper}`);
      }
    }
  }
  return found;
}

const SRC = fileURLToPath(new URL(".", import.meta.url));

/** Every production source under src/: .ts and .tsx, not a test. */
const productionSources = (): Source[] =>
  readdirSync(SRC, { recursive: true, encoding: "utf8" })
    .filter((path) => /\.tsx?$/.test(path) && !/\.test\.tsx?$/.test(path) && !path.endsWith(".d.ts"))
    .map((path) => ({ path: path.split("\\").join("/"), text: readFileSync(join(SRC, path), "utf8") }));

describe("the real sources", () => {
  it("hold every fence", () => {
    const sources = productionSources();
    expect(sources.map((source) => source.path)).toEqual(expect.arrayContaining(LEDGER_OWNERS));
    expect(sources.some((source) => source.path.endsWith(".tsx"))).toBe(true);
    expect(fenceViolations(sources)).toEqual([]);
  });
});

/** A chatStore.ts that keeps the ledger rules, which each negative case below breaks one way. */
const GOOD_STORE = [
  'import { decideSnapshotApplication, mergeLines } from "./roomLedger";',
  "const next = mergeLines(current.lines, page.lines);",
  "const decided = decideSnapshotApplication(current, page.lines, ticket);",
].join("\n");

describe("the checker", () => {
  it("passes a store that keeps the ledger rules and ordinary reads", () => {
    const reads =
      "const last = store.getState().rooms[conv]?.lines.at(-1);\nif (page.lines.length > 0) go();\nsetState(next);";
    expect(
      fenceViolations([
        { path: "chatStore.ts", text: GOOD_STORE },
        { path: "roomStream.ts", text: reads },
      ]),
    ).toEqual([]);
  });

  it("catches a snapshot written straight into a room in the store", () => {
    const text = `${GOOD_STORE}\nupdate(conv, () => ({ lines: page.lines }));`;
    expect(fenceViolations([{ path: "chatStore.ts", text }])).toEqual([
      "chatStore.ts:4: snapshot lines must go through the ledger",
    ]);
  });

  it("catches a store that drops a ledger helper from its import or its calls", () => {
    const noMerge = GOOD_STORE.replace("decideSnapshotApplication, mergeLines", "decideSnapshotApplication").replace(
      "mergeLines(current.lines, page.lines)",
      "[...current.lines]",
    );
    expect(fenceViolations([{ path: "chatStore.ts", text: noMerge }])).toEqual([
      "chatStore.ts: must import mergeLines from ./roomLedger",
      "chatStore.ts: must call mergeLines",
    ]);
  });

  it("catches a room's lines written outside the store and the ledger", () => {
    const offenders = [
      "state.rooms[conv].lines = page.lines;",
      "rooms[conv]?.lines.push(line);",
      "store.getState().rooms[id].lines.splice(0, 1);",
      "const room = { lines: page.lines };",
    ];
    for (const text of offenders) expect(fenceViolations([{ path: "Room.tsx", text }])).toHaveLength(1);
  });

  it("catches setState on the store outside it", () => {
    expect(fenceViolations([{ path: "notify.ts", text: "store.setState({ rooms: {} });" }])).toEqual([
      "notify.ts:1: only the store calls setState",
    ]);
  });

  it("catches a component that fetches an /api/ path directly, and leaves an API module alone", () => {
    for (const text of ['await fetch("/api/bots");', "fetch(`/api/conversations`)", "fetch('/api/providers', init)"]) {
      expect(fenceViolations([{ path: "settings/BotList.tsx", text }])).toEqual([
        "settings/BotList.tsx:1: a component fetches /api/ through an API module",
      ]);
    }
    expect(fenceViolations([{ path: "api.ts", text: 'await fetch("/api/bots");' }])).toEqual([]);
  });

  it("ignores a comment that names a pattern", () => {
    expect(
      fenceViolations([{ path: "Room.tsx", text: '// never fetch("/api/bots") here\n * rooms[c].lines = x' }]),
    ).toEqual([]);
  });
});
