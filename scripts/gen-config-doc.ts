import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve, sep } from "node:path";
import { z } from "zod";
import { configMeta, type ConfigFieldMeta } from "../apps/gateway/src/config/meta";
import { ConfigSchema } from "../apps/gateway/src/config/schema";

type JsonSchema = z.core.JSONSchema.JSONSchema;
const home = homedir();

const json = (value: unknown): string => JSON.stringify(value, (_key, item) =>
  typeof item === "string" && (item === home || item.startsWith(`${home}${sep}`))
    ? `~${item.slice(home.length)}` : item);
const cell = (text: string): string => text.replaceAll("|", "&#124;").replaceAll("\n", "<br>");
const code = (text: string): string => `<code>${text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")}</code>`;

const typeName = (node: JsonSchema): string => node.type === "array"
  ? `${typeName(node.items as JsonSchema)}[]` : String(node.type);

function allowed(node: JsonSchema): string {
  const values = node.enum ? node.enum.map((value) => code(json(value))).join(", ")
    : node.type === "array" ? `Each item: ${allowed(node.items as JsonSchema)}`
    : node.type === "object" ? "See child fields"
    : node.minLength !== undefined ? `minLength: ${node.minLength}` : `Any ${node.type}`;
  return node.customValidation ? `${values}; custom validation (see description)` : values;
}

export function renderConfigDoc(schema: z.ZodType, metadata: Record<string, ConfigFieldMeta>): string {
  const exported = z.toJSONSchema(schema, {
    io: "input",
    override: ({ zodSchema, jsonSchema }) => {
      // JSON Schema cannot express .refine(); keep those restrictions visible in the description.
      if (zodSchema._zod.def.checks?.some((check) => check._zod.def.check === "custom")) {
        jsonSchema.customValidation = true;
      }
    },
  });
  const rows: { group: string; line: string }[] = [];
  function walk(node: JsonSchema, path: string, inherited?: unknown): void {
    const value = Object.hasOwn(node, "default") ? node.default : inherited;
    if (path) {
      if (!node.description) throw new Error(`Missing .describe() for config field: ${path}`);
      const meta = metadata[path];
      if (!meta) throw new Error(`Missing config metadata for field: ${path}`);
      rows.push({ group: meta.group, line: `| ${[
        code(path), code(typeName(node)), value === undefined ? "—" : code(json(value)),
        allowed(node), meta.risk, node.description, meta.telegram ? "Yes" : "No",
      ].map(cell).join(" | ")} |` });
    }
    for (const name of Object.keys(node.properties ?? {}).sort()) {
      walk(node.properties![name] as JsonSchema, path ? `${path}.${name}` : name,
        (value as Record<string, unknown> | undefined)?.[name]);
    }
    const item = node.items as JsonSchema | undefined;
    if (item?.type === "object") {
      for (const name of Object.keys(item.properties!).sort()) {
        walk(item.properties![name] as JsonSchema, `${path}[].${name}`);
      }
    }
  }
  walk(exported, "");
  const groups = [...new Set(rows.map((row) => row.group))].sort();
  return [
    "# Configuration",
    "",
    "Generated from `apps/gateway/src/config/schema.ts` and `config/meta.ts`; do not edit by hand.",
    "Regenerate with `bun scripts/gen-config-doc.ts`.",
    "",
    "These are persisted settings in `~/.homeagent/config.json` (`HOMEAGENT_HOME` overrides the directory).",
    "Keys are not persisted here; the generator reads only the schema and metadata, never the config file or credentials.",
    "",
    "Defaults include inherited object defaults; `~` denotes the current user's home directory.",
    "`[]` marks an array item; its child defaults apply to a new item, and — means no default.",
    "Allowed values show schema constraints; custom refinements are stated in the descriptions.",
    "Runtime model allowlists may further restrict a switch.",
    "Telegram Yes means the controller can persist the field through `home_write`; `/model` offers only its model picker subset.",
    "A persisted edit takes effect on restart unless the caller also applies it at runtime.",
    "",
    ...groups.flatMap((group) => [
      `## ${group}`, "",
      "| Path | Type | Default | Allowed values | Risk | Description | Telegram can change |",
      "| --- | --- | --- | --- | --- | --- | --- |",
      ...rows.filter((row) => row.group === group).map((row) => row.line), "",
    ]),
  ].join("\n");
}

export function syncConfigDoc(file: string, content: string, compare: boolean): void {
  if (!compare) {
    writeFileSync(file, content);
    return;
  }
  if (!existsSync(file) || readFileSync(file, "utf8") !== content) {
    throw new Error("docs/config.md is stale; run bun scripts/gen-config-doc.ts");
  }
}

if (import.meta.main) {
  syncConfigDoc(resolve(import.meta.dir, "../docs/config.md"), renderConfigDoc(ConfigSchema, configMeta),
    process.argv.includes("--check"));
}
