// The overflow store writes scrubbed text under <root>/.overflow by its hash, with private modes, and evicts the oldest files past its limits (k-webtools-1).
import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOverflowStore } from "./overflow-store";

const newRoot = () => mkdtempSync(join(tmpdir(), "overflow-"));

test("a save is scrubbed, named by the hash of the scrubbed text, mode 600 in a 700 directory, and the same text reuses its file", () => {
  const root = newRoot();
  const store = createOverflowStore({ root, envValues: () => ["SUPERSECRET42"] });
  const saved = store.save("line one\nkey SUPERSECRET42\n你好 https://x.example/a.ts");
  expect(saved.path.startsWith(join(root, ".overflow"))).toBe(true);
  expect(saved.relativePath).toMatch(/^\.overflow\/[0-9a-f]{16}\.md$/);
  const text = readFileSync(saved.path, "utf8");
  expect(text).not.toContain("SUPERSECRET42");
  expect(text).toContain("你好 https://x.example/a.ts");
  expect(saved.lines).toBe(3);
  expect(saved.bytes).toBe(Buffer.byteLength(text));
  expect(statSync(saved.path).mode & 0o777).toBe(0o600);
  expect(statSync(join(root, ".overflow")).mode & 0o777).toBe(0o700);
  expect(store.save("line one\nkey SUPERSECRET42\n你好 https://x.example/a.ts").path).toBe(saved.path);
  expect(readdirSync(join(root, ".overflow"))).toHaveLength(1);
  rmSync(root, { recursive: true });
});

test("past maxFiles or maxBytes the oldest files go, never the one just saved", () => {
  const root = newRoot();
  const store = createOverflowStore({ root, maxFiles: 2, maxBytes: 1000 });
  const first = store.save("a");
  utimesSync(first.path, new Date(1_000), new Date(1_000));
  const second = store.save("b");
  utimesSync(second.path, new Date(2_000), new Date(2_000));
  const third = store.save("c");
  expect(existsSync(first.path)).toBe(false);
  expect(existsSync(second.path)).toBe(true);
  expect(existsSync(third.path)).toBe(true);
  const big = store.save("x".repeat(1200), "txt");
  expect(existsSync(big.path)).toBe(true);
  expect(readdirSync(join(root, ".overflow"))).toEqual([big.relativePath.slice(".overflow/".length)]);
  rmSync(root, { recursive: true });
});
