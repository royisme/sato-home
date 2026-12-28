// The repo is public (roadmap "Purpose"): no tracked file may name a real home path,
// a real email address, a key-shaped token, or reintroduce PolyForm Noncommercial / apps/webui/openbot/.
// Tests use /Users/alice and alice@example.com-style fakes, and fake keys are built by concatenation.
// With no arguments it checks every tracked file; with paths it checks only those.
import { readFileSync } from "node:fs";

// A home path is /Users/<name>; \w+ keeps this from matching the character class of the
// home-detecting regexes in our own sources. alice is the fake user tests may name.
const HOME = /\/Users\/(?!alice(?![\w-]))\w+/;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const KEYS = [/AIza[0-9A-Za-z_-]{30,}/, /sk-[A-Za-z0-9]{32,}/, /\d{8,}:AA[\w-]{30,}/];
// Built by concatenation so check-public stays clean when scanning itself (k-webui-own-3).
const NONCOMMERCIAL = new RegExp("PolyForm" + "\\s+Noncommercial", "i");
const FORBIDDEN_FOLDER = "apps/webui/" + "openbot/";
const SELF_FILES = new Set(["scripts/check-public.ts", "scripts/check-public.test.ts"]);

const isForbiddenPath = (file: string): boolean => {
  const norm = file.replace(/\\/g, "/");
  return norm.startsWith(FORBIDDEN_FOLDER) || norm.includes(`/${FORBIDDEN_FOLDER}`);
};

const isLicenseCheckedSource = (file: string): boolean => {
  const norm = file.replace(/\\/g, "/");
  if (SELF_FILES.has(norm) || norm.endsWith("/scripts/check-public.ts") || norm.endsWith("/scripts/check-public.test.ts")) {
    return false;
  }
  return norm.startsWith("apps/") || norm.includes("/apps/") || norm.startsWith("scripts/") || norm.includes("/scripts/");
};

const tracked = (): string[] =>
  new TextDecoder().decode(Bun.spawnSync(["git", "ls-files"]).stdout).split("\n").filter(Boolean);

const files = (process.argv.length > 2 ? process.argv.slice(2) : tracked()).filter((f) => f !== "bun.lock");
const bad: string[] = [];
for (const file of files) {
  if (isForbiddenPath(file)) {
    bad.push(`${file}:1: noncommercial-path`);
    continue;
  }
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    continue; // deleted or renamed away
  }
  const checkLicense = isLicenseCheckedSource(file);
  text.split("\n").forEach((line, i) => {
    const kinds: string[] = [];
    if (HOME.test(line)) kinds.push("home");
    if ((line.match(EMAIL) ?? []).some((m) => !/@example\.(com|org)$/.test(m))) kinds.push("email");
    if (KEYS.some((k) => k.test(line))) kinds.push("key");
    if (checkLicense && NONCOMMERCIAL.test(line)) kinds.push("noncommercial-license");
    if (kinds.length > 0) bad.push(`${file}:${i + 1}: ${kinds.join(",")}`);
  });
}
if (bad.length > 0) {
  console.error(`Not public-ready (real home path, email, key-shaped token, or noncommercial code):\n${bad.join("\n")}`);
  process.exit(1);
}
