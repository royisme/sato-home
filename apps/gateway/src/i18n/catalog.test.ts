// The catalog's parity (s-i18n-1): every locale file in this directory carries exactly en's keys
// with the same `{name}` placeholders, so a language cannot drift from the source silently — the
// input a filler model gets (`bun scripts/i18n-missing.ts`) is the only way a key may be absent.
// `t` itself is held to rendering params, to throwing on a key no file holds under test, to the
// key-instead-of-crash production path, and to discovering a locale file with no code edit.

import { expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import en from "./en.json";
import { LANGS, t, type Key } from "./catalog";

/** The `{name}` placeholders of one text, sorted so equal sets compare equal. */
const placeholders = (text: string): string[] => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

test("every locale file present is wired into the catalog, and only those", () => {
  expect(readdirSync(import.meta.dir).filter((name) => name.endsWith(".json")).sort()).toEqual(
    [...LANGS].sort().map((lang) => `${lang}.json`),
  );
});

test("every locale has exactly en's keys, with the same placeholders", () => {
  for (const lang of LANGS.filter((lang) => lang !== "en")) {
    const locale: Record<string, string> = JSON.parse(readFileSync(`${import.meta.dir}/${lang}.json`, "utf8"));
    expect(Object.keys(en).filter((key) => !(key in locale)), `${lang} lacks keys`).toEqual([]);
    expect(Object.keys(locale).filter((key) => !(key in en)), `${lang} has extra keys`).toEqual([]);
    expect(
      Object.entries(en).filter(([key, text]) => placeholders(locale[key] ?? "").join() !== placeholders(text).join()),
      `${lang} drifts in placeholders`,
    ).toEqual([]);
  }
});

// `t` fills the placeholders of the asked language with the caller's values.
test("t fills the placeholders of the asked language", () => {
  expect(t("en", "fixed.writeGrantAsk", { taskId: "t-9", path: "/tmp/a" })).toBe(
    "Task t-9 wants to write /tmp/a. Allow or deny?",
  );
  expect(t("zh", "fixed.writeGrantAsk", { taskId: "t-9", path: "/tmp/a" })).toBe(
    "任务 t-9 想写入 /tmp/a。允许还是拒绝？",
  );
  expect(t("en", "fixed.checksFailed", { command: "bun test", exitCode: 1 })).toBe(
    "The checks failed (bun test, exit 1).",
  );
});

test("a key no locale holds throws instead of returning made-up text", () => {
  expect(() => t("en", "no.such.key" as Key)).toThrow();
});

test("in production a key no locale holds returns the key itself, never a crash", () => {
  const was = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  try {
    expect(t("en", "no.such.key" as Key)).toBe("no.such.key");
    expect(t("zh", "no.such.key" as Key)).toBe("no.such.key");
  } finally {
    process.env.NODE_ENV = was;
  }
});

test("a locale file dropped beside the catalog is a language, with no code edit", async () => {
  const dir = mkdtempSync(join(tmpdir(), "i18n-"));
  try {
    // A copy of the catalog and its locales, plus one new file the catalog was never told about.
    for (const name of readdirSync(import.meta.dir).filter((n) => n.endsWith(".json") || n === "catalog.ts"))
      copyFileSync(join(import.meta.dir, name), join(dir, name));
    writeFileSync(join(dir, "fr.json"), "{}");
    const catalog = await import(join(dir, "catalog.ts"));
    expect(catalog.LANGS.slice().sort()).toEqual(["en", "fr", "zh"]);
    // A key the new file does not carry falls back to en, never to a crash.
    expect(catalog.t("fr", "fixed.approvalNote")).toBe("Answer with the buttons below, or by voice when you are back.");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
