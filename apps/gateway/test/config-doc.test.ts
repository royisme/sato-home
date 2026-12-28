// Proves the generated config doc covers every persisted field with its description, defaults and constraints, and fails on an undocumented one.
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import { renderConfigDoc, syncConfigDoc } from "../../../scripts/gen-config-doc";
import { configMeta, type ConfigFieldMeta } from "../src/config/meta";
import { ConfigSchema, defaultConfig, SUBSCRIPTION_PREFIX } from "../src/config/schema";

const root = resolve(import.meta.dir, "../../..");
const render = () => renderConfigDoc(ConfigSchema, configMeta);
const normal: ConfigFieldMeta = { group: "general", risk: "normal", telegram: false };
const row = (doc: string, path: string) => doc.split("\n").find((line) => line.startsWith(`| <code>${path}</code> |`))!;

test("every persisted field has a description and metadata, and the committed doc matches", () => {
  const doc = render();
  expect(doc).toBe(readFileSync(join(root, "docs/config.md"), "utf8"));
  expect(doc).toBe(render());
  const paths = doc.split("\n").filter((line) => line.startsWith("| <code>"))
    .map((line) => line.split("</code>")[0]!.slice("| <code>".length));
  expect(paths.sort()).toEqual(Object.keys(configMeta).sort());
});

test("nested defaults come from their containing schema defaults", () => {
  expect(row(render(), "voice.stt.model")).toContain(`<code>${JSON.stringify(defaultConfig().voice.stt.model)}</code>`);
  expect(row(render(), "controller.llm.thinking")).toContain(`<code>${JSON.stringify(defaultConfig().controller.llm.thinking)}</code>`);
});

test("array fields show item types, new-item defaults, and enum constraints", () => {
  const doc = render();
  expect(row(doc, "executor.hardStops")).toContain("<code>object[]</code>");
  expect(row(doc, "executor.hardStops[].pattern")).toContain("| — | minLength: 1 |");
  expect(row(doc, "executor.hardStops[].decision")).toContain('| <code>"ask"</code> | <code>"ask"</code>, <code>"deny"</code> |');
  expect(row(doc, "task.allowlist")).toContain("Each item: minLength: 1");
});

test("a custom validation stays visible even though JSON Schema omits refinements", () => {
  // The reviewer's magpie/ rule is a route fact, not a money gate (r-money-5).
  expect(row(render(), "reviewer.models")).toContain(SUBSCRIPTION_PREFIX);
  expect(row(render(), "reviewer.models")).toContain("custom validation (see description)");
});

test("home-relative defaults do not embed a machine-specific home directory", () => {
  const doc = render();
  expect(doc).not.toContain(homedir());
});

test("a new undocumented field fails with its full path", () => {
  const schema = ConfigSchema.extend({ added: z.object({ field: z.string() }).describe("An added group.") });
  expect(() => renderConfigDoc(schema, { ...configMeta, added: normal }))
    .toThrow("Missing .describe() for config field: added.field");
});

test("a described field without metadata fails with its full path", () => {
  const schema = ConfigSchema.extend({ added: z.string().describe("An added field.") });
  expect(() => renderConfigDoc(schema, configMeta)).toThrow("Missing config metadata for field: added");
});

test("schema defaults and allowed values drive the output, including Markdown escaping", () => {
  const schema = z.object({ choice: z.enum(["a|b", "c"]).default("a|b").describe("A choice.") });
  const doc = renderConfigDoc(schema, { choice: normal });
  expect(row(doc, "choice")).toContain('| <code>"a&#124;b"</code> | <code>"a&#124;b"</code>, <code>"c"</code> |');
  expect(row(doc, "choice")).toEndWith("| No |");
});

test("compare mode rejects stale or missing docs without writing and gives the regeneration command", () => {
  mkdirSync(join(root, ".pi-runs"), { recursive: true });
  const directory = mkdtempSync(join(root, ".pi-runs/config-doc-"));
  const file = join(directory, "config.md");
  const doc = render();
  try {
    expect(() => syncConfigDoc(file, doc, true)).toThrow("run bun scripts/gen-config-doc.ts");
    writeFileSync(file, "stale\n");
    expect(() => syncConfigDoc(file, doc, true)).toThrow("run bun scripts/gen-config-doc.ts");
    expect(readFileSync(file, "utf8")).toBe("stale\n");
    syncConfigDoc(file, doc, false);
    expect(() => syncConfigDoc(file, doc, true)).not.toThrow();
    expect(readFileSync(file, "utf8")).toBe(doc);
  } finally {
    rmSync(directory, { recursive: true });
  }
});
