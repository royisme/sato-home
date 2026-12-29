// Memory (p-c): the secret scan, the daily note append, the bound search and the one-file
// read, against a temporary directory. No model call and no real environment value: the scan's
// env list is injected, so a machine's own keys never change a result.

import { afterEach, expect, test } from "bun:test";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { openDb } from "../db/open";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendNote,
  createMemoryActions,
  envSecretValues,
  FILE_CAP,
  MEMORY_READ_CAP,
  NOTE_CAP,
  readMemory,
  scanSecrets,
  scrubSecrets,
} from "./memory";

/** A persona directory with an empty `memory/` in it; the caller removes the root. */
const roots = () => {
  const root = mkdtempSync(join(tmpdir(), "homeagent-memory-"));
  const persona = join(root, "persona");
  const memory = join(persona, "memory");
  mkdirSync(memory, { recursive: true });
  return { root, persona, memory };
};

const databases: Awaited<ReturnType<typeof openDb>>[] = [];
afterEach(async () => {
  for (const db of databases.splice(0)) await db.close();
});
async function searchDatabase() {
  const db = await openDb(":memory:");
  databases.push(db);
  await SqliteStorage.open(db.database);
  return db.database;
}

/** A fixed local-time clock: the file name and the line's time come from the owner's own clock. */
const at = (iso: string) => new Date(iso);
const day = at("2026-11-05T09:12:00");

test("scanSecrets names the pattern a text matches and passes ordinary text", () => {
  const env = ["1234567890abcdef"];
  const hits: [string, string, string][] = [
    ["sk- key", "use sk-abcdefgh12345678 in the config", "sk- key"],
    ["google key", "key AIzaSyD-abcdefghijklmnop is set", "google api key"],
    ["github token", "token ghp_abcdefghijklmnop1234", "github token"],
    ["slack token", "slack xoxb-1234-abcdefgh", "slack token"],
    [
      "private key",
      "-----BEGIN RSA PRIVATE KEY-----\nMIIE...\n-----END RSA PRIVATE KEY-----",
      "private key block",
    ],
    ["bearer", "Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456", "bearer token"],
    ["assignment", "GEMINI_API_KEY = abcdefgh1234", "key assignment"],
    ["assignment lower", "token: abcdefgh1234", "key assignment"],
    ["password", "PASSWORD=my-long-passphrase", "key assignment"],
    ["long run", "the id is aB3dE5fG7hI9jK1lM3nO5pQ7rS9tU1vW", "long key-like run"],
    // An env value no pattern would catch still names itself in the refusal.
    ["env value", "the value is 1234567890abcdef", "environment value"],
  ];
  for (const [label, text, expected] of hits) {
    expect([label, scanSecrets(text, env)]).toEqual([label, expected]);
  }

  const clean = [
    "owner prefers the worktree isolation",
    "remember: the check is bun test",
    // A Chinese sentence with a long ordinary word must stay clean: no ASCII run, no assignment.
    "今天把记忆整理了一下，国际化的命名约定已经统一过了，下次直接使用已有的脚本",
    "the path is src/agent/conversation.ts and the doc is docs/second-brain.md",
    "quiet hours are 23:00 to 08:00",
    "",
  ];
  for (const text of clean) expect([text, scanSecrets(text, env)]).toEqual([text, undefined]);
});

test("scrubSecrets removes key shapes and env values while ordinary text stays unchanged", () => {
  const env = ["1234567890abcdef"];
  expect(scrubSecrets(`use sk-abcdefgh12345678 and 1234567890abcdef and aB3dE5fG7hI9jK1lM3nO5pQ7rS9tU1vW`, env))
    .toBe("use [secret] and [secret] and [secret]");
  for (const text of ["普通中文 123 code https://example.com/a.txt", "quiet hours are 23:00 to 08:00", "x".repeat(2 * 1024 * 1024)]) {
    expect(scrubSecrets(text, env)).toBe(text);
  }
});

test("a mixed run, key-shaped prefixes and named runs are named and removed whole", () => {
  const mixed = "aB3dE5fG7hI9jK1lM3nO5pQ7rS9tU1vW";
  const hex32 = "0123456789abcdef0123456789abcdef";
  const hex48 = "0123456789abcdef0123456789abcdef0123456789abcdef";
  const hex64 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  const uuid = "0a1b2c3d-4e5f-6a7b-8c9d-0e1f2a3b4c5d";
  const cases: [string, string, string, string][] = [
    ["mixed run", `value ${mixed} end`, "long key-like run", "value [secret] end"],
    ["sk_ hex32", `value sk_${hex32} end`, "long key-like run", "value [secret] end"],
    ["shpat_ hex32", `value shpat_${hex32} end`, "long key-like run", "value [secret] end"],
    ["sk_ hex48", `value sk_${hex48} end`, "long key-like run", "value [secret] end"],
    ["hf_ mixed", `value hf_${mixed} end`, "long key-like run", "value [secret] end"],
    ["dop_v1_ hex64", `value dop_v1_${hex64} end`, "long key-like run", "value [secret] end"],
    ["api_key assignment", `"api_key": "${hex32}"`, "named long run", `"api_key": "[secret]"`],
    ["token assignment", `"token":"${uuid}"`, "named long run", `"token":"[secret]"`],
    ["my key is", `my key is ${hex32}`, "named long run", "my key is [secret]"],
    ["Chinese key word", `密钥是 ${hex32}`, "named long run", "密钥是 [secret]"],
  ];
  for (const [label, text, pattern, expected] of cases) {
    expect([label, scanSecrets(text, [])]).toEqual([label, pattern]);
    expect([label, scrubSecrets(text, [])]).toEqual([label, expected]);
  }
});

test("links, hashes, ids, file names, a [secret] mark and Chinese text stay whole and scan clean", () => {
  const hex32 = "0123456789abcdef0123456789abcdef";
  const hex40 = "0123456789abcdef0123456789abcdef01234567";
  const hex64 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  const uuid = "0a1b2c3d-4e5f-6a7b-8c9d-0e1f2a3b4c5d";
  const link = `https://example.com/jobs/run-${uuid}`;
  const ordinary = [
    `see ${link}`,
    `see https://example.com/jobs/my-report-${hex32}`,
    `the key link is ${link}`,
    `key / ${hex32}`,
    `sha256 ${hex64}`,
    `commit ${hex40}`,
    hex32,
    `n-${uuid}`,
    "2026-12-28-weekly-report-on-something-long.txt",
    "youtube-dQw4w9WgXcQ-archive-2026-12-28-report.md",
    `[secret] and ${hex32}`,
    "今天把记忆整理了一下，国际化的命名约定已经统一过了，下次直接使用已有的脚本",
  ];
  for (const text of ordinary) {
    expect([text, scanSecrets(text, [])]).toEqual([text, undefined]);
    expect([text, scrubSecrets(text, [])]).toEqual([text, text]);
  }
  // A link right after `key: ` is a key assignment, so that unchanged rule hides it.
  expect(scanSecrets(`key: ${link}`, [])).toBe("key assignment");
});

test("1 MB of ordinary patterns scrubs in under 500 ms each", () => {
  const oneMb = 1024 * 1024;
  const hex64 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  const samples = [
    "x".repeat(oneMb),
    "a-".repeat(oneMb / 2),
    "a1-".repeat(Math.ceil(oneMb / 3)),
    `${hex64}  name.txt\n`.repeat(Math.ceil(oneMb / (`${hex64}  name.txt\n`.length))),
  ];
  for (const sample of samples) {
    const started = performance.now();
    const scrubbed = scrubSecrets(sample, []);
    expect(performance.now() - started).toBeLessThan(500);
    expect(scrubbed).toBe(sample);
  }
});

test("envSecretValues keeps the set values long enough to be a key", () => {
  expect(
    envSecretValues({ GEMINI_API_KEY: "abcdefgh", FISH_AUDIO_API_KEY: "short", TELEGRAM_CHAT_ID: undefined }),
  ).toEqual(["abcdefgh"]);
});

test("envSecretValues includes shared values of 8 characters or more and skips shorter ones", () => {
  expect(
    envSecretValues(
      { GEMINI_API_KEY: "host-key-1234" },
      { SHARED_LONG: "shared-key-8", SHARED_SHORT: "seven77" },
    ),
  ).toEqual(["host-key-1234", "shared-key-8"]);
});

test("envSecretValues keeps secret env keys and provider keys but not voice ids, addresses or paths", () => {
  const providers = [
    "0123456789abcdef0123456789abcdef",
    "0a1b2c3d-4e5f-6a7b-8c9d-0e1f2a3b4c5d",
    "fedcba9876543210fedcba9876543210.abcdefghijklmnop",
  ];
  const values = envSecretValues(
    {
      GEMINI_API_KEY: "gemini-secret",
      ELEVENLABS_VOICE_ID: "voice-id-value",
      HOMEAGENT_WORKSPACE: "/some/workspace/path",
    },
    {},
    providers,
  );
  expect(values).toEqual(["gemini-secret", ...providers]);
  expect(values).not.toContain("voice-id-value");
  expect(values).not.toContain("/some/workspace/path");
  const sentence = `the values are ${providers.join(" and ")} here`;
  expect(scanSecrets(sentence, values)).toBe("environment value");
  const scrubbed = scrubSecrets(sentence, values);
  expect(scrubbed).toBe("the values are [secret] and [secret] and [secret] here");
});

test("appendNote creates today's file with its heading, then appends one line", () => {
  const { root, memory } = roots();
  try {
    expect(appendNote(memory, "owner prefers Fish Audio", day, [])).toEqual({
      saved: true,
      file: "2026-11-05.md",
    });
    expect(readFileSync(join(memory, "2026-11-05.md"), "utf8")).toBe(
      "# 2026-11-05\n\n- 09:12 owner prefers Fish Audio\n",
    );

    expect(appendNote(memory, "  quiet hours   23:00\n to 08:00  ", day, [])).toEqual({
      saved: true,
      file: "2026-11-05.md",
    });
    expect(readFileSync(join(memory, "2026-11-05.md"), "utf8")).toBe(
      "# 2026-11-05\n\n- 09:12 owner prefers Fish Audio\n- 09:12 quiet hours 23:00 to 08:00\n",
    );

    // A note on another day writes another file.
    const nextDay = at("2026-11-06T08:05:00");
    expect(appendNote(memory, "morning note", nextDay, [])).toEqual({
      saved: true,
      file: "2026-11-06.md",
    });
    expect(readdirSync(memory).sort()).toEqual(["2026-11-05.md", "2026-11-06.md"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("appendNote refuses a secret, an empty note and an oversized one, and writes nothing", () => {
  const { root, memory } = roots();
  try {
    expect(appendNote(memory, "the key is sk-abcdefgh12345678", day, [])).toEqual({
      saved: false,
      kind: "secret",
      pattern: "sk- key",
    });
    // The injected env value is refused like a pattern, under its own name.
    expect(appendNote(memory, "value 1234567890abcdef", day, ["1234567890abcdef"])).toEqual({
      saved: false,
      kind: "secret",
      pattern: "environment value",
    });
    expect(appendNote(memory, "   ", day, [])).toMatchObject({ saved: false, kind: "refused" });
    expect(appendNote(memory, "x".repeat(NOTE_CAP + 1), day, [])).toEqual({
      saved: false,
      kind: "refused",
      message: `the note is longer than ${NOTE_CAP} characters`,
    });
    // Nothing reached the disk: no file at all, so no half note is in the persona directory.
    expect(readdirSync(memory)).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("appendNote refuses a symlinked memory directory and a symlinked daily file", () => {
  const { root, persona, memory } = roots();
  try {
    const elsewhere = join(root, "elsewhere");
    mkdirSync(elsewhere);
    rmSync(memory, { recursive: true, force: true });
    symlinkSync(elsewhere, memory);
    const viaDir = appendNote(memory, "hello", day, []);
    expect(viaDir).toMatchObject({ saved: false, kind: "refused" });
    expect(readdirSync(elsewhere)).toEqual([]);

    // A real directory with today's file as a link out: refused before the append follows it.
    rmSync(memory, { force: true });
    mkdirSync(memory, { recursive: true });
    const outside = join(elsewhere, "outside.md");
    writeFileSync(outside, "# 2026-11-05\n", "utf8");
    symlinkSync(outside, join(memory, "2026-11-05.md"));
    expect(appendNote(memory, "hello", day, [])).toMatchObject({
      saved: false,
      kind: "refused",
      message: "2026-11-05.md is a symlink",
    });
    expect(readFileSync(outside, "utf8")).toBe("# 2026-11-05\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("appendNote refuses a full daily file, and the refusals keep the file as it was", () => {
  const { root, memory } = roots();
  try {
    const file = join(memory, "2026-11-05.md");
    // One character short of the cap, then a note that would pass it.
    writeFileSync(file, `# 2026-11-05\n\n${"x".repeat(FILE_CAP - 13)}`, "utf8");
    const before = readFileSync(file, "utf8");
    expect(appendNote(memory, "one more thing", day, [])).toEqual({
      saved: false,
      kind: "refused",
      message: `2026-11-05.md is full (${FILE_CAP} characters)`,
    });
    expect(readFileSync(file, "utf8")).toBe(before);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("readMemory reads one plain note inside memory/ and refuses every way out of it", () => {
  const { root, memory } = roots();
  try {
    writeFileSync(join(memory, "2026-11-05.md"), "# 2026-11-05\n\n- 09:12 one note\n", "utf8");
    expect(readMemory(memory, "2026-11-05.md")).toEqual({
      read: true,
      file: "2026-11-05.md",
      text: "# 2026-11-05\n\n- 09:12 one note\n",
      truncated: false,
    });
    // Longer than the cap: cut, and the result says so.
    writeFileSync(join(memory, "long.md"), "y".repeat(MEMORY_READ_CAP + 100), "utf8");
    const long = readMemory(memory, "long.md");
    expect(long.read && long.truncated && long.text.length).toBe(MEMORY_READ_CAP);

    const refused = [
      "../SOUL.md",
      "..%2fSOUL.md",
      "sub/2026-11-05.md",
      "sub\\2026-11-05.md",
      "/etc/passwd",
      "..md",
      "a..md",
      "notes.txt",
      "missing.md",
    ];
    for (const file of refused) {
      expect([file, readMemory(memory, file).read]).toEqual([file, false]);
    }

    // A symlink to the persona core is refused, so memory_read is not a file tool.
    writeFileSync(join(root, "secret.md"), "owner's private file\n", "utf8");
    symlinkSync(join(root, "secret.md"), join(memory, "link.md"));
    expect(readMemory(memory, "link.md")).toEqual({
      read: false,
      message: "link.md is a symlink, so it is not read.",
    });
    expect(lstatSync(join(memory, "link.md")).isSymbolicLink()).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Purpose: the bound memory calls share a directory, database, zone and clock, and log counts only.
test("createMemoryActions binds the calls to one directory and one clock", async () => {
  const { root, memory } = roots();
  try {
    const stages: { stage: string; fields?: Record<string, unknown> }[] = [];
    const actions = createMemoryActions({ label: (conv: string) => conv,
      personaDir: join(memory, ".."),
      database: await searchDatabase(),
      timeZone: "UTC",
      envValues: () => ["1234567890abcdef"],
      now: () => day,
      onStage: (stage, fields) =>
        stages.push(fields === undefined ? { stage } : { stage, fields }),
    });
    expect(actions.append("a note")).toEqual({ saved: true, file: "2026-11-05.md" });
    // k-ftssearch-1: a file hit's day is the file's last write, here the real clock's.
    expect(await actions.search("a note")).toEqual([
      expect.stringMatching(/^memory\/2026-11-05\.md:3 \d{4}-\d{2}-\d{2}: - 09:12 a note$/),
    ]);
    const read = actions.read("2026-11-05.md");
    expect(read.read && read.text).toBe("# 2026-11-05\n\n- 09:12 a note\n");
    // The injected env value reaches the scan through the bound append too, and the pattern name
    // goes to the host's log only: no note text and no value is in the line.
    expect(actions.append("value 1234567890abcdef")).toEqual({
      saved: false,
      kind: "secret",
      pattern: "environment value",
    });
    expect(stages).toEqual([
      { stage: "memory_saved", fields: { file: "2026-11-05.md" } },
      // `ms` is wall time, so only its presence and kind are pinned here.
      {
        stage: "memory_search",
        fields: { hits: 1, notes: 1, lines: 0, turns: 0, tasks: 0, refresh_ms: expect.any(Number), ms: expect.any(Number) },
      },
      { stage: "memory_refused", fields: { reason: "secret", pattern: "environment value" } },
    ]);
    expect(JSON.stringify(stages)).not.toContain("1234567890abcdef");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an old INDEX.md left on disk is no note: the search skips it", async () => {
  const { root, memory } = roots();
  try {
    const actions = createMemoryActions({ label: (conv: string) => conv, personaDir: join(memory, ".."), database: await searchDatabase(), timeZone: "UTC", envValues: () => [], now: () => day });
    expect(actions.append("a note about worktrees")).toEqual({ saved: true, file: "2026-11-05.md" });
    writeFileSync(join(memory, "INDEX.md"), "- 2026-11-05 | worktrees | 2026-11-05.md\n", "utf8");
    expect(await actions.search("worktrees")).toEqual([
      expect.stringMatching(/^memory\/2026-11-05\.md:3 \d{4}-\d{2}-\d{2}: - 09:12 a note about worktrees$/),
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
