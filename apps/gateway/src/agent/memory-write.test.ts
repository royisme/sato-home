// Purpose: guarded memory edits use temporary personas and injected clocks and scan values only.
import { afterEach, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { openDb } from "../db/open";
import { api, context, outputText } from "./conversation-fixture";
import { listSnapshots, snapshotName } from "./dream-persona";
import { capOf } from "./dream-policy";
import { createMemoryActions, noteDate, type Stage } from "./memory";
import { createMemoryTools } from "./memory-tools";
import { ABSENT, editMemory, fileVersion, moveThreadFile, personaCapRefusal } from "./memory-write";
import { PERSONA_CAP, PERSONA_FILES, createPersonaRefresher, loadPersona, personaSignature, readThread } from "./persona";

const roots: string[] = [];
const databases: Awaited<ReturnType<typeof openDb>>[] = [];
afterEach(async () => {
  for (const db of databases.splice(0)) await db.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "homeagent-memory-edit-"));
  roots.push(root);
  const personaDir = join(root, "persona");
  mkdirSync(join(personaDir, "memory"), { recursive: true });
  for (const file of PERSONA_FILES) writeFileSync(join(personaDir, file), `${file} body`);
  const stages: { stage: string; fields?: Record<string, unknown> }[] = [];
  const onStage: Stage = (stage, fields) => { stages.push({ stage, fields }); };
  let now = new Date(2026, 10, 10, 23, 45);
  let refreshed = 0;
  const db = await openDb(":memory:");
  databases.push(db);
  const options = {
    personaDir, database: db.database, timeZone: "UTC", envValues: () => [], now: () => now, onStage, label: (conv: string) => conv,
    refreshOpenNotes: async () => { refreshed++; },
  };
  const actions = createMemoryActions(options);
  const tool = createMemoryTools(() => actions)[1];
  return {
    root, personaDir, options, actions, stages,
    read: (file: string) => readFileSync(join(personaDir, file), "utf8"),
    execute: async (args: { file: string; old_text?: string; new_text?: string; action?: "archive" }) =>
      outputText(await tool.execute(args, api("edit"), context)),
    setNow: (value: Date) => { now = value; },
    refreshed: () => refreshed,
  };
}

// Purpose: memory_edit replaces the one exact occurrence and the result states the size and the cap.
test("memory_edit replaces the one exact occurrence and the result states the size and the cap", async () => {
  const f = await fixture();
  expect(await f.execute({ file: "OPEN.md", old_text: "body", new_text: "$& new" }))
    .toBe("saved OPEN.md: 14 of 2048 characters");
  expect(f.read("OPEN.md")).toBe("OPEN.md $& new");
  expect(f.refreshed()).toBe(1);
  expect(f.stages).toEqual([
    { stage: "memory_saved", fields: { file: "OPEN.md", op: "replace", chars: 14, cap: 2048 } },
  ]);
  expect(await f.execute({ file: "OPEN.md", new_text: "x".repeat(1900) }))
    .toBe("saved OPEN.md: 1900 of 2048 characters");
  expect(await f.execute({ file: "OPEN.md", old_text: "x".repeat(1900) })).toBe("not saved: OPEN.md would be empty");
  expect(await f.execute({ file: "OPEN.md", new_text: " \n" })).toBe("not saved: OPEN.md would be empty");
  expect(await f.execute({ file: "OPEN.md" })).toBe("not saved: OPEN.md is a core file and cannot be removed");
  expect(f.read("OPEN.md")).toHaveLength(1900);
  expect(f.refreshed()).toBe(2);

  expect(await f.execute({ file: "memory/topic.md", new_text: "alpha beta" }))
    .toBe("saved memory/topic.md: 10 of 8000 characters");
  expect(lstatSync(join(f.personaDir, "memory/topic.md")).mode & 0o777).toBe(0o600);
  expect(await f.execute({ file: "memory/topic.md", old_text: " beta" }))
    .toBe("saved memory/topic.md: 5 of 8000 characters");
  expect(f.read("memory/topic.md")).toBe("alpha");
  expect(await f.execute({ file: "memory/topic.md" })).toBe("saved memory/topic.md: 0 of 8000 characters");
  expect(existsSync(join(f.personaDir, "memory/topic.md"))).toBe(false);
  expect(f.stages.at(-1)).toEqual({
    stage: "memory_saved", fields: { file: "memory/topic.md", op: "remove", chars: 0, cap: 8000 },
  });
  rmSync(join(f.personaDir, "IDENTITY.md"));
  expect(await f.execute({ file: "IDENTITY.md", new_text: "identity" }))
    .toBe("saved IDENTITY.md: 8 of 1000 characters");
});

// Purpose: memory_edit refuses old_text that occurs zero times or more than once, and says the count.
test("memory_edit refuses old_text that occurs zero times or more than once, and says the count", async () => {
  const f = await fixture();
  writeFileSync(join(f.personaDir, "USER.md"), "same same same");
  for (const [old_text, count] of [["missing", 0], ["same", 3], ["", 15]] as const) {
    expect(await f.execute({ file: "USER.md", old_text, new_text: "changed" }))
      .toBe(`not saved: old_text occurs ${count} times`);
    expect(f.read("USER.md")).toBe("same same same");
  }
  expect(await f.execute({ file: "memory/missing.md", old_text: "no", new_text: "new" }))
    .toBe("not saved: old_text occurs 0 times");
  expect(listSnapshots(f.personaDir)).toEqual([]);
});

// Purpose: a write past a file's cap, or past the loaded core's cap, is refused with the numbers and changes nothing.
test("a write past a file's cap, or past the loaded core's cap, is refused with the numbers and changes nothing", async () => {
  const f = await fixture();
  for (const file of [...PERSONA_FILES, "memory/topic.md"]) {
    const cap = capOf(file)!;
    const before = existsSync(join(f.personaDir, file)) ? f.read(file) : undefined;
    const size = file === "OPEN.md" ? 2300 : cap + 1;
    expect(await f.execute({ file, new_text: "x".repeat(size) }))
      .toBe(`not saved: ${file} would be ${size} characters; its cap is ${cap}`);
    expect(existsSync(join(f.personaDir, file)) ? f.read(file) : undefined).toBe(before);
  }
  expect(capOf("SOUL.md")).toBe(3000);
  expect(capOf("IDENTITY.md")).toBe(1000);
  for (const file of PERSONA_FILES) writeFileSync(join(f.personaDir, file), "x".repeat(capOf(file)!));
  const before = f.read("OPEN.md");
  // The loader reports the untruncated size; the edit checks that same rendered size.
  let total = 0;
  loadPersona(f.personaDir, (_stage, fields) => { total = fields!.length as number; });
  expect(total).toBeGreaterThan(PERSONA_CAP);
  expect(await f.execute({ file: "OPEN.md", new_text: before.replace("x", "y") }))
    .toBe(`not saved: the loaded core would be ${total} characters; its cap is ${PERSONA_CAP}`);
  expect(f.read("OPEN.md")).toBe(before);
  expect(listSnapshots(f.personaDir)).toEqual([]);
  const atCap = "x".repeat(capOf("MEMORY.md")! - (total - PERSONA_CAP));
  writeFileSync(join(f.personaDir, "MEMORY.md"), atCap);
  expect(loadPersona(f.personaDir)).toHaveLength(PERSONA_CAP);
  expect((await f.actions.edit({ file: "MEMORY.md", new_text: atCap })).saved).toBe(true);
  expect(await f.execute({ file: "MEMORY.md", new_text: `${atCap}x` }))
    .toBe(`not saved: the loaded core would be ${PERSONA_CAP + 1} characters; its cap is ${PERSONA_CAP}`);
  expect(f.read("MEMORY.md")).toBe(atCap);
  // The cap counts headings, but not placeholder lines or discarded blank lines.
  for (const file of PERSONA_FILES) writeFileSync(join(f.personaDir, file), "(fill in)\n\n\n");
  expect(await f.execute({ file: "SOUL.md", new_text: "x".repeat(3000) })).toBe("saved SOUL.md: 3000 of 3000 characters");
});

// Purpose: a secret in new_text is refused and the pattern's name reaches the log only.
test("a secret in new_text is refused and the pattern's name reaches the log only", async () => {
  const f = await fixture();
  // This harmless injected phrase exercises the scan without constructing a credential.
  const phrase = "private fixture phrase";
  const actions = createMemoryActions({ ...f.options, envValues: () => [phrase] });
  const tool = createMemoryTools(() => actions)[1];
  const before = f.read("USER.md");
  const reply = outputText(await tool.execute({ file: "USER.md", new_text: phrase }, api("secret"), context));
  expect(reply).toBe("not saved: it looks like a secret");
  expect(f.read("USER.md")).toBe(before);
  expect(f.stages).toEqual([
    { stage: "memory_refused", fields: { reason: "secret", pattern: "environment value" } },
  ]);
  expect(JSON.stringify(f.stages)).not.toContain(phrase);
  expect(listSnapshots(f.personaDir)).toEqual([]);
  // The scan covers the resulting file, not just the replacement fragment.
  writeFileSync(join(f.personaDir, "USER.md"), `${phrase} old`);
  expect(await actions.edit({ file: "USER.md", old_text: "old", new_text: "new" }))
    .toEqual({ saved: false, kind: "secret", pattern: "environment value" });
  expect(f.read("USER.md")).toBe(`${phrase} old`);
});

// Purpose: memory_edit saves a change to a file that already holds two 64-hex hashes.
test("memory_edit saves a change to a file that already holds two 64-hex hashes", async () => {
  const f = await fixture();
  const shaA = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  const shaB = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";
  const before = `# notes\n${shaA}\n${shaB}\n`;
  const after = `# notes updated\n${shaA}\n${shaB}\n`;
  writeFileSync(join(f.personaDir, "memory/hashes.md"), before, "utf8");
  expect(await f.execute({ file: "memory/hashes.md", old_text: "# notes", new_text: "# notes updated" }))
    .toBe(`saved memory/hashes.md: ${after.length} of 8000 characters`);
  expect(f.read("memory/hashes.md")).toBe(after);
});

// Purpose: a name outside the five core files and memory/<name>.md is refused: a path, .., INDEX.md, a symlink.
test("a name outside the five core files and memory/<name>.md is refused: a path, .., INDEX.md, a symlink", async () => {
  const f = await fixture();
  const original = f.read("USER.md");
  for (const file of ["/tmp/file.md", "../USER.md", "memory/../USER.md", "memory/sub/file.md", "memory\\file.md", "INDEX.md", "memory/INDEX.md", "memory/UPPER.md", "memory/.md", `memory/${"a".repeat(61)}.md`, "memory/a.md\n", "README.md"]) {
    expect(await f.execute({ file, new_text: "changed" })).toBe("not saved: the file name is not allowed");
  }
  const outside = join(f.root, "outside.md");
  writeFileSync(outside, "untouched");
  symlinkSync(outside, join(f.personaDir, "memory/link.md"));
  expect(await f.execute({ file: "memory/link.md", new_text: "changed" })).toContain("is a symlink");
  expect(await f.execute({ file: "memory/link.md" })).toContain("is a symlink");
  rmSync(join(f.personaDir, "SOUL.md"));
  symlinkSync(outside, join(f.personaDir, "SOUL.md"));
  expect(await f.execute({ file: "SOUL.md", new_text: "changed" })).toContain("is a symlink");
  mkdirSync(join(f.personaDir, "memory/directory.md"));
  expect(await f.execute({ file: "memory/directory.md", new_text: "changed" })).toContain("not a plain file");
  const outsideDir = join(f.root, "elsewhere");
  mkdirSync(outsideDir);
  rmSync(join(f.personaDir, "memory"), { recursive: true });
  symlinkSync(outsideDir, join(f.personaDir, "memory"));
  expect(await f.execute({ file: "memory/topic.md", new_text: "changed" })).toContain("directory is a symlink");
  const alias = join(f.root, "alias");
  symlinkSync(f.personaDir, alias);
  const linked = createMemoryActions({ ...f.options, personaDir: alias });
  expect(await linked.edit({ file: "USER.md", new_text: "changed" })).toMatchObject({ saved: false, kind: "refused" });
  expect(f.read("USER.md")).toBe(original);
  expect(readFileSync(outside, "utf8")).toBe("untouched");
  expect(existsSync(join(outsideDir, "topic.md"))).toBe(false);
  expect(listSnapshots(f.personaDir)).toEqual([]);
});

// Purpose: {{today}} in new_text becomes the host's local day.
test("{{today}} in new_text becomes the host's local day", async () => {
  const f = await fixture();
  const now = new Date(2026, 10, 11, 0, 5);
  f.setNow(now);
  expect((await f.actions.edit({ file: "memory/day.md", new_text: "{{today}} and {{today}}" })).saved).toBe(true);
  expect(f.read("memory/day.md")).toBe(`${noteDate(now)} and ${noteDate(now)}`);
  expect((await f.actions.edit({ file: "memory/day.md", old_text: "and", new_text: "{{today}}" })).saved).toBe(true);
  expect(f.read("memory/day.md")).toBe(Array(3).fill(noteDate(now)).join(" "));
  expect(f.actions.append("daily note").saved).toBe(true);
  expect(f.read(`memory/${noteDate(now)}.md`)).toBe(`# ${noteDate(now)}\n\n- 00:05 daily note\n`);
});

// Purpose: the first saved edit of a local day takes one snapshot; the second takes none.
test("the first saved edit of a local day takes one snapshot; the second takes none", async () => {
  const f = await fixture();
  const oldSnapshot = join(dirname(f.personaDir), "persona-snapshots", "20260101-010000");
  mkdirSync(oldSnapshot, { recursive: true });
  utimesSync(oldSnapshot, new Date(2026, 0, 1), new Date(2026, 0, 1));
  expect((await f.actions.edit({ file: "USER.md", old_text: "absent", new_text: "new" })).saved).toBe(false);
  expect(existsSync(oldSnapshot)).toBe(true);
  const before = f.read("USER.md");
  expect((await f.actions.edit({ file: "USER.md", new_text: "first" })).saved).toBe(true);
  expect(existsSync(oldSnapshot)).toBe(false);
  const first = snapshotName(new Date(2026, 10, 10, 23, 45).getTime());
  expect(listSnapshots(f.personaDir)).toEqual([first]);
  expect(readFileSync(join(dirname(oldSnapshot), first, "USER.md"), "utf8")).toBe(before);
  f.setNow(new Date(2026, 10, 10, 23, 55));
  const restarted = createMemoryActions(f.options);
  expect((await restarted.edit({ file: "USER.md", new_text: "second" })).saved).toBe(true);
  expect(listSnapshots(f.personaDir)).toEqual([first]);
  expect(readFileSync(join(dirname(oldSnapshot), first, "USER.md"), "utf8")).toBe(before);
  const tomorrow = new Date(2026, 10, 11, 0, 5);
  f.setNow(tomorrow);
  expect((await restarted.edit({ file: "USER.md", new_text: "third" })).saved).toBe(true);
  const second = snapshotName(tomorrow.getTime());
  expect(listSnapshots(f.personaDir)).toEqual([second, first]);
  expect(readFileSync(join(dirname(oldSnapshot), second, "USER.md"), "utf8")).toBe("second");
});

// Purpose: an edit of SOUL.md changes the persona signature.
test("an edit of SOUL.md changes the persona signature", async () => {
  const f = await fixture();
  const before = personaSignature(f.personaDir);
  const instructions: string[] = [];
  const refresh = createPersonaRefresher({
    personaDir: f.personaDir, configure: async (text) => { instructions.push(text); },
  });
  expect((await f.actions.edit({ file: "SOUL.md", new_text: "A changed soul, with a different size." })).saved).toBe(true);
  expect(personaSignature(f.personaDir)).not.toBe(before);
  await refresh();
  expect(instructions).toHaveLength(1);
  expect(instructions[0]).toContain("A changed soul, with a different size.");
  await refresh();
  expect(instructions).toHaveLength(1);
});

// Purpose: a thread's own file (k-thread-1) is saved with cap 3000 in a threads/ made on first write, and can be removed; a bad name or a symlinked threads/ is refused.
test("threads/<name>.md is saved with cap 3000 and removed; a bad thread name and a symlinked threads/ are refused", async () => {
  const f = await fixture();
  expect(capOf("threads/法语.md")).toBe(3000);
  expect(await f.execute({ file: "threads/法语.md", new_text: "model: magpie/auto/gpt-6.1-sol\n每天十个词。" }))
    .toBe("saved threads/法语.md: 37 of 3000 characters");
  expect(f.read("threads/法语.md")).toBe("model: magpie/auto/gpt-6.1-sol\n每天十个词。");
  expect(await f.execute({ file: "threads/法语.md", new_text: "x".repeat(3001) })).toContain("not saved");
  expect(await f.execute({ file: "threads/法语.md" })).toBe("saved threads/法语.md: 0 of 3000 characters");
  expect(existsSync(join(f.personaDir, "threads/法语.md"))).toBe(false);
  for (const file of ["threads/a:b.md", "threads/.x.md", "threads/ x .md", "threads/a/b.md"]) {
    expect(await f.execute({ file, new_text: "x" })).toBe("not saved: the file name is not allowed");
  }
  rmSync(join(f.personaDir, "threads"), { recursive: true });
  const outsideDir = join(f.root, "outside-threads");
  mkdirSync(outsideDir);
  symlinkSync(outsideDir, join(f.personaDir, "threads"));
  expect(await f.execute({ file: "threads/法语.md", new_text: "x" })).toContain("directory is a symlink");
  expect(existsSync(join(outsideDir, "法语.md"))).toBe(false);
});

// Purpose: a bot's own file (k-bot-1) is written through memory_edit within its cap of 3000, refused over it, and the next day's snapshot holds it, so it can be restored.
test("bots/<name>.md is saved within cap 3000, refused over it, and copied into the persona snapshot", async () => {
  const f = await fixture();
  expect(capOf("bots/a.md")).toBe(3000);
  expect(capOf("bots/butler.md")).toBeUndefined();
  expect(await f.execute({ file: "bots/a.md", new_text: "model: magpie/auto/x\n只说法语。" }))
    .toBe("saved bots/a.md: 26 of 3000 characters");
  expect(await f.execute({ file: "bots/a.md", new_text: "x".repeat(3001) })).toBe("not saved: bots/a.md would be 3001 characters; its cap is 3000");
  expect(f.read("bots/a.md")).toBe("model: magpie/auto/x\n只说法语。");
  // The next local day's first edit snapshots the persona, bots/ included.
  f.setNow(new Date(2026, 10, 11, 9, 0));
  expect(await f.execute({ file: "bots/a.md", old_text: "只说法语。", new_text: "只说法语，慢一点。" })).toContain("saved bots/a.md");
  const today = listSnapshots(f.personaDir).find((name) => name.startsWith("20261111-"));
  expect(today).toBeDefined();
  expect(readFileSync(join(f.root, "persona-snapshots", today!, "bots", "a.md"), "utf8")).toBe("model: magpie/auto/x\n只说法语。");
});

// Purpose: a symlinked bots/ is refused before any write, as threads/ is (k-bot-1).
test("a symlinked bots/ directory is refused", async () => {
  const f = await fixture();
  mkdirSync(join(f.root, "elsewhere"));
  symlinkSync(join(f.root, "elsewhere"), join(f.personaDir, "bots"));
  expect(await f.execute({ file: "bots/a.md", new_text: "text" })).toBe("not saved: the directory is a symlink");
  expect(existsSync(join(f.root, "elsewhere", "a.md"))).toBe(false);
});

// Purpose: a write that names a version the file no longer has writes nothing and returns the version now; the right one saves and returns the new version; none saves as before (k-botstore-1).
test("editMemory with expected refuses a stale version, saves with the right one, and saves as before with none", async () => {
  const f = await fixture();
  const edit = (new_text: string, expected?: string) => editMemory({
    personaDir: f.personaDir, edit: { file: "bots/a.md", new_text }, now: new Date(2026, 10, 10, 23, 45), envValues: [], onStage: () => {},
    ...(expected === undefined ? {} : { expected }),
  });
  const path = join(f.personaDir, "bots", "a.md");
  expect(fileVersion(path)).toBe(ABSENT);
  const created = edit("first", ABSENT);
  expect(created).toMatchObject({ saved: true, op: "write" });
  const first = fileVersion(path);
  expect(created.saved && created.version).toBe(first);
  expect(first).toMatch(/^[0-9a-f]{64}$/);
  // A second create from "absent" is stale: the file exists now.
  expect(edit("again", ABSENT)).toEqual({ saved: false, kind: "stale", message: "bots/a.md changed since it was read", version: first });
  const second = edit("second", first);
  expect(second.saved && second.version).toBe(fileVersion(path));
  expect(edit("from the old read", first)).toEqual({ saved: false, kind: "stale", message: "bots/a.md changed since it was read", version: fileVersion(path) });
  expect(f.read("bots/a.md")).toBe("second");
  expect(edit("no version").saved).toBe(true);
  expect(f.read("bots/a.md")).toBe("no version");
  const removed = editMemory({ personaDir: f.personaDir, edit: { file: "bots/a.md" }, now: new Date(2026, 10, 10, 23, 45), envValues: [], onStage: () => {}, expected: fileVersion(path) });
  expect(removed).toMatchObject({ saved: true, op: "remove", version: ABSENT });
  expect(existsSync(path)).toBe(false);
});

// Purpose: the write goes through a temporary file and a rename: after a save and after a replace no .tmp file is left, and the file has mode 0600 (k-botstore-1).
test("a save and a replace leave no temporary file, and the file has mode 0600", async () => {
  const f = await fixture();
  writeFileSync(join(f.personaDir, "USER.md"), "old text", { mode: 0o644 });
  expect(await f.execute({ file: "USER.md", new_text: "whole new text" })).toContain("saved USER.md");
  expect(await f.execute({ file: "USER.md", old_text: "new", new_text: "newer" })).toContain("saved USER.md");
  expect(await f.execute({ file: "memory/topic.md", new_text: "a topic" })).toContain("saved memory/topic.md");
  expect(f.read("USER.md")).toBe("whole newer text");
  for (const dir of [f.personaDir, join(f.personaDir, "memory")]) {
    expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  }
  expect(statSync(join(f.personaDir, "USER.md")).mode & 0o777).toBe(0o600);
  expect(statSync(join(f.personaDir, "memory", "topic.md")).mode & 0o777).toBe(0o600);
});

test("a space's file moves with its rename and keeps its folder; an absent file is made with the folder; a link, a taken name or a threads link is refused (k-spaceid-1)", () => {
  // Purpose: prove moveThreadFile keeps the work directory of a renamed space and never overwrites or follows a link.
  const root = mkdtempSync(join(tmpdir(), "homeagent-thread-move-"));
  roots.push(root);
  const threads = join(root, "threads");
  mkdirSync(threads);
  writeFileSync(join(threads, "法语.md"), "model: magpie/auto/x\n\nPractise.\n");
  moveThreadFile(root, "法语", "French");
  expect(readdirSync(threads)).toEqual(["French.md"]);
  expect(readThread(root, "French")).toMatchObject({ folder: "法语", text: "Practise." });
  // A file with its own folder line keeps it unchanged.
  moveThreadFile(root, "French", "Français");
  expect(readThread(root, "Français")?.folder).toBe("法语");
  // No file: the new one holds only the old folder.
  moveThreadFile(root, "面试", "interview");
  expect(readThread(root, "interview")).toMatchObject({ folder: "面试", text: "" });
  expect(() => moveThreadFile(root, "Français", "interview")).toThrow("threads/interview.md exists");
  symlinkSync(join(root, "elsewhere.md"), join(threads, "link.md"));
  expect(() => moveThreadFile(root, "link", "other")).toThrow("threads/link.md is not a plain file");
  const linked = mkdtempSync(join(tmpdir(), "homeagent-thread-link-"));
  roots.push(linked);
  mkdirSync(join(linked, "real"));
  symlinkSync(join(linked, "real"), join(linked, "threads"));
  expect(() => moveThreadFile(linked, "a", "b")).toThrow("threads is not a directory");
  expect(readdirSync(join(linked, "real"))).toEqual([]);
});

// Purpose: removing a bot's file removes that bot's avatar only, and a bot with no avatar is removed the same way (k-avatar-1).
test("removing bots/fox.md removes avatars/fox.json and no other avatar", async () => {
  const f = await fixture();
  const avatars = join(f.personaDir, "avatars");
  mkdirSync(avatars);
  for (const name of ["fox", "owl"]) {
    writeFileSync(join(avatars, `${name}.json`), "{}");
    expect(await f.execute({ file: `bots/${name}.md`, new_text: "text" })).toContain("saved");
  }
  // An edit of the bot keeps its avatar.
  expect(readdirSync(avatars).sort()).toEqual(["fox.json", "owl.json"]);
  expect(await f.execute({ file: "bots/fox.md" })).toBe("saved bots/fox.md: 0 of 3000 characters");
  expect(readdirSync(avatars)).toEqual(["owl.json"]);
  rmSync(avatars, { recursive: true });
  expect(await f.execute({ file: "bots/owl.md" })).toBe("saved bots/owl.md: 0 of 3000 characters");
});

// Purpose: a linked avatar file or a linked avatars/ is neither unlinked nor followed, and the bot's removal still succeeds (k-avatar-1).
test("removing a bot leaves a symlinked avatar file or avatars directory alone", async () => {
  const f = await fixture();
  const avatars = join(f.personaDir, "avatars");
  const outside = join(f.root, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "fox.json"), "untouched");
  mkdirSync(avatars);
  symlinkSync(join(outside, "fox.json"), join(avatars, "fox.json"));
  for (const linkDirectory of [false, true]) {
    if (linkDirectory) {
      rmSync(avatars, { recursive: true });
      symlinkSync(outside, avatars);
    }
    expect(await f.execute({ file: "bots/fox.md", new_text: "text" })).toContain("saved");
    expect(await f.execute({ file: "bots/fox.md" })).toBe("saved bots/fox.md: 0 of 3000 characters");
    expect(lstatSync(linkDirectory ? avatars : join(avatars, "fox.json")).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(outside, "fox.json"), "utf8")).toBe("untouched");
  }
});

// Purpose: personaCapRefusal enforces file and loaded-core caps for direct writes, allows trimming or keeping oversized files, exempts daily notes and uncapped files, follows symlinks, and refuses unreadable targets (d-braincap-1).
test("personaCapRefusal handles caps, trimming, daily notes, symlinks, unmigrated persona/, and unreadable targets", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "homeagent-cap-refusal-")));
  roots.push(root);
  const home = join(root, "home");
  mkdirSync(join(home, "memory"), { recursive: true });
  mkdirSync(join(root, "workspace"), { recursive: true });
  symlinkSync("home", join(root, "persona"));
  const scope = { root, cwd: join(root, "workspace"), home: join(root, "owner") };

  // Each capped family refuses growth past its cap with current, target and cap numbers.
  for (const file of [...PERSONA_FILES, "memory/topic.md", "memory/2026-12-26-notes.md", "threads/法语.md", "bots/fox.md"]) {
    const cap = capOf(file)!;
    const size = cap + 1;
    expect(personaCapRefusal(scope, join(home, file), "x".repeat(size)))
      .toBe(`${file} would be ${size} characters (now 0); its cap is ${cap}. Nothing was written.`);
    expect(personaCapRefusal(scope, join(home, file), "x".repeat(cap))).toBeUndefined();
  }

  // Already-oversized files can be trimmed or kept at the same length, never grown.
  const soulCap = capOf("SOUL.md")!;
  writeFileSync(join(home, "SOUL.md"), "s".repeat(soulCap + 200));
  expect(personaCapRefusal(scope, join(home, "SOUL.md"), "s".repeat(soulCap + 100))).toBeUndefined();
  expect(personaCapRefusal(scope, join(home, "SOUL.md"), "s".repeat(soulCap + 200))).toBeUndefined();
  expect(personaCapRefusal(scope, join(home, "SOUL.md"), "s".repeat(soulCap + 201)))
    .toBe(`SOUL.md would be ${soulCap + 201} characters (now ${soulCap + 200}); its cap is ${soulCap}. Nothing was written.`);
  rmSync(join(home, "SOUL.md"));

  // Loaded core total cap refuses growth past PERSONA_CAP while allowing trimming.
  for (const file of PERSONA_FILES) writeFileSync(join(home, file), "x".repeat(capOf(file)!));
  let total = 0;
  loadPersona(home, (_stage, fields) => { total = fields!.length as number; });
  expect(total).toBeGreaterThan(PERSONA_CAP);
  writeFileSync(join(home, "OPEN.md"), "o".repeat(1000));
  let beforeOpen = 0;
  loadPersona(home, (_stage, fields) => { beforeOpen = fields!.length as number; });
  expect(beforeOpen).toBeGreaterThan(PERSONA_CAP);
  expect(personaCapRefusal(scope, join(home, "OPEN.md"), "o".repeat(999))).toBeUndefined();
  expect(personaCapRefusal(scope, join(home, "OPEN.md"), "o".repeat(1000))).toBeUndefined();
  expect(personaCapRefusal(scope, join(home, "OPEN.md"), "o".repeat(1001)))
    .toBe(`the loaded core would be ${beforeOpen + 1} characters (now ${beforeOpen}); its cap is ${PERSONA_CAP}. Nothing was written.`);

  // Daily notes, ordinary workspace files and uncapped persona files pass.
  const huge = "x".repeat(capOf("memory/topic.md")! + 5000);
  expect(personaCapRefusal(scope, join(home, "memory/2026-12-26.md"), huge)).toBeUndefined();
  expect(personaCapRefusal(scope, join(home, "README.md"), huge)).toBeUndefined();
  expect(personaCapRefusal(scope, join(home, "bots/butler.md"), huge)).toBeUndefined();
  expect(personaCapRefusal(scope, join(root, "workspace/draft.md"), huge)).toBeUndefined();

  // Symlinked persona/, dangling file link, directory link and case-folded core name resolve to the real cap.
  const dangling = join(root, "workspace/soul-link.md");
  rmSync(join(home, "SOUL.md"));
  symlinkSync("../home/SOUL.md", dangling);
  expect(personaCapRefusal(scope, dangling, "x".repeat(soulCap + 1)))
    .toBe(`SOUL.md would be ${soulCap + 1} characters (now 0); its cap is ${soulCap}. Nothing was written.`);
  expect(personaCapRefusal(scope, join(root, "persona/SOUL.md"), "x".repeat(soulCap + 1)))
    .toBe(`SOUL.md would be ${soulCap + 1} characters (now 0); its cap is ${soulCap}. Nothing was written.`);
  expect(personaCapRefusal(scope, join(home, "soul.md"), "x".repeat(soulCap + 1)))
    .toBe(`SOUL.md would be ${soulCap + 1} characters (now 0); its cap is ${soulCap}. Nothing was written.`);
  const memLink = join(root, "workspace/mem-link");
  symlinkSync("../home/memory", memLink);
  expect(personaCapRefusal(scope, join(memLink, "topic.md"), "x".repeat(capOf("memory/topic.md")! + 1)))
    .toBe(`memory/topic.md would be ${capOf("memory/topic.md")! + 1} characters (now 0); its cap is ${capOf("memory/topic.md")!}. Nothing was written.`);

  // A directory at a capped path cannot be read as current text, so growth is refused instead of allowed.
  mkdirSync(join(home, "memory/folder.md"));
  expect(personaCapRefusal(scope, join(home, "memory/folder.md"), "x")).toContain("could not check the cap of memory/folder.md");

  // Unmigrated real persona/ directory is checked as the live persona directory.
  const legacy = realpathSync(mkdtempSync(join(tmpdir(), "homeagent-cap-legacy-")));
  roots.push(legacy);
  mkdirSync(join(legacy, "persona"), { recursive: true });
  expect(personaCapRefusal({ root: legacy, cwd: legacy, home: join(legacy, "owner") }, join(legacy, "persona/SOUL.md"), "x".repeat(soulCap + 1)))
    .toBe(`SOUL.md would be ${soulCap + 1} characters (now 0); its cap is ${soulCap}. Nothing was written.`);
});

// Purpose: memory_edit's archive moves a memory/ note into memory/archive/ after the day's snapshot (k-ftssearch-1).
test("memory_edit archive moves a memory note into memory/archive after the daily snapshot", async () => {
  const f = await fixture();
  writeFileSync(join(f.personaDir, "memory", "old-plan.md"), "an old plan");
  expect(await f.execute({ file: "memory/old-plan.md", action: "archive" })).toBe("archived memory/old-plan.md as memory/archive/old-plan.md");
  expect(existsSync(join(f.personaDir, "memory", "old-plan.md"))).toBe(false);
  expect(f.read("memory/archive/old-plan.md")).toBe("an old plan");
  const [snapshot] = listSnapshots(f.personaDir);
  expect(snapshot).toBeDefined();
  expect(readFileSync(join(f.root, "persona-snapshots", snapshot!, "memory", "old-plan.md"), "utf8")).toBe("an old plan");
  expect(f.stages.find((stage) => stage.stage === "memory_saved")?.fields).toMatchObject({ file: "memory/old-plan.md", op: "archive" });
});

// Purpose: archive refuses core, thread and missing files, text arguments, links and an archive name already taken (k-ftssearch-1).
test("memory_edit archive refuses what it may not move and writes nothing", async () => {
  const f = await fixture();
  writeFileSync(join(f.personaDir, "memory", "kept.md"), "kept");
  const refusals: [Parameters<typeof f.execute>[0], string][] = [
    [{ file: "MEMORY.md", action: "archive" }, "not saved: only a memory/ file can be archived, not MEMORY.md"],
    [{ file: "threads/法语.md", action: "archive" }, "not saved: only a memory/ file can be archived, not threads/法语.md"],
    [{ file: "memory/missing.md", action: "archive" }, "not saved: memory/missing.md does not exist"],
    [{ file: "memory/kept.md", action: "archive", new_text: "x" }, "not saved: archive takes no old_text or new_text"],
  ];
  for (const [args, message] of refusals) expect(await f.execute(args)).toBe(message);
  symlinkSync(join(f.personaDir, "SOUL.md"), join(f.personaDir, "memory", "link.md"));
  expect(await f.execute({ file: "memory/link.md", action: "archive" })).toBe("not saved: memory/link.md is a symlink");
  mkdirSync(join(f.personaDir, "memory", "archive"));
  writeFileSync(join(f.personaDir, "memory", "archive", "kept.md"), "older");
  expect(await f.execute({ file: "memory/kept.md", action: "archive" })).toBe("not saved: memory/archive/kept.md exists");
  expect(f.read("memory/kept.md")).toBe("kept");
  expect(listSnapshots(f.personaDir)).toEqual([]);
});
