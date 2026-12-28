// Proves feature ids are unique, each flag names a config field and the generated feature document is current.
import { expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { ConfigSchema } from "../src/config/schema";
import { features } from "../src/features";
import { renderFeaturesDoc } from "../../../scripts/gen-features-doc";

const root = resolve(import.meta.dir, "../../..");

test("feature IDs are unique", () => {
  expect(new Set(features.map((feature) => feature.id)).size).toBe(features.length);
});

test("every feature flag names a persisted config field", () => {
  const schema = z.toJSONSchema(ConfigSchema);
  for (const feature of features) {
    if (!feature.flag) continue;
    let field: z.core.JSONSchema._JSONSchema | undefined = schema;
    for (const part of feature.flag.split(".")) {
      field = typeof field === "object" ? field.properties?.[part] : undefined;
    }
    expect(field, `${feature.id}: unknown config field ${feature.flag}`).toBeDefined();
  }
});

test("feature document is deterministic and sorted without mutating the list", () => {
  const original = features.map((feature) => feature.id);
  const content = renderFeaturesDoc();
  expect(renderFeaturesDoc([...features].reverse())).toBe(content);
  expect(features.map((feature) => feature.id)).toEqual(original);
  expect(content).toContain("| barge-in | Barge-in and reply stop | on | — | s-rel-4 |");
  for (const feature of features) expect(content).toContain(`| ${feature.slice} | ${feature.summary} |`);
});

test("committed feature document matches the feature list", () => {
  expect(readFileSync(join(root, "docs/features.md"), "utf8")).toBe(renderFeaturesDoc());
});

test("generator writes the document and compare mode rejects stale or missing output without writing", () => {
  const local = join(root, ".local");
  mkdirSync(local, { recursive: true });
  const fixture = mkdtempSync(join(local, "features-doc-"));
  try {
    mkdirSync(join(fixture, "scripts"));
    mkdirSync(join(fixture, "apps/gateway/src"), { recursive: true });
    mkdirSync(join(fixture, "docs"));
    symlinkSync(join(root, "node_modules"), join(fixture, "node_modules"), "dir");
    for (const path of ["scripts/gen-features-doc.ts", "apps/gateway/src/features.ts"]) {
      copyFileSync(join(root, path), join(fixture, path));
    }
    const run = (check: boolean) => Bun.spawnSync({
      cmd: ["timeout", "300", process.execPath, "scripts/gen-features-doc.ts", ...(check ? ["--check"] : [])],
      cwd: fixture,
      stdout: "pipe",
      stderr: "pipe",
    });
    const doc = join(fixture, "docs/features.md");
    const missing = run(true);
    expect(missing.exitCode).toBe(1);
    expect(missing.stderr.toString()).toContain("run bun scripts/gen-features-doc.ts");
    expect(run(false).exitCode).toBe(0);
    const generated = readFileSync(doc, "utf8");
    expect(generated).toBe(renderFeaturesDoc());
    expect(run(true).exitCode).toBe(0);
    writeFileSync(doc, "stale\n");
    const stale = run(true);
    expect(stale.exitCode).toBe(1);
    expect(stale.stderr.toString()).toContain("run bun scripts/gen-features-doc.ts");
    expect(readFileSync(doc, "utf8")).toBe("stale\n");
    expect(run(false).exitCode).toBe(0);
    expect(readFileSync(doc, "utf8")).toBe(generated);
  } finally {
    rmSync(fixture, { recursive: true });
  }
});
