// The Bash gate with no sandbox (r-gate-1): a line runs unless its text names a hard stop, a key file or a delete outside the agent home. No model. Caller: `bun test`.

import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decide, type Scope } from "./policy";

/** base/home is the agent home and the task's cwd, base/out lies outside it, home/link -> ../out. */
const base = realpathSync(mkdtempSync(join(tmpdir(), "ha-opengate-")));
const home = join(base, "home");
const out = join(base, "out");
for (const dir of [join(home, "src"), out, join(base, "owner")]) mkdirSync(dir, { recursive: true });
symlinkSync("../out", join(home, "link"));
afterAll(() => rmSync(base, { recursive: true, force: true }));

// The tree itself lies in the system temp directory, so the scope names no temp root of its own.
const scope: Scope = { root: home, cwd: home, home: join(base, "owner"), open: true, temp: [] };
const verdict = (command: string, ctx: Scope = scope) => decide("Bash", { command }, ctx).decision;

test("a line that names a threat is stopped", () => {
  const lines: Array<[string, "ask" | "deny"]> = [
    ["sudo ls", "deny"],
    ['echo "$(sudo ls)"', "deny"],
    ["git push", "ask"],
    ["cat .env", "deny"],
    ["cat $(echo .env)", "deny"],
    ["cat < .env", "deny"],
    ['grep X "$DIR/.env"', "deny"],
    ["rg foo --file=.env", "deny"],
    [`echo $? ; rm -rf ${out}/x`, "ask"],
    ["rm -rf link/x", "ask"],
    [`cd ${out} && rm -rf old`, "ask"],
    ["cd ~other && rm -rf old", "ask"],
    ["rm -rf ../..", "deny"],
    ['echo "abc', "deny"],
    ["echo hi # don't", "deny"],
  ];
  for (const [line, expected] of lines) expect(verdict(line), line).toBe(expected);
  expect(decide("Bash", { command: "rm -rf ../.." }, scope).reason).toContain("(rm-wide)");
  expect(decide("Bash", { command: 'echo "abc' }, scope).reason).toContain("(unreadable)");
});

test("a line that names no threat runs", () => {
  const lines = [
    `cd ${home} && printf '%s' 'Roy 你好，这是 Jarvis 发出的第一条语音消息。以后需要的话，我可以把要说的话录成音频发给你听。' > jarvis-text.txt && cat jarvis-text.txt; echo; echo "--- try m4a ---"; say -v Tingting -o jarvis-test.m4a --file-format=m4af --data-format=aac -f jarvis-text.txt 2>&1; echo "exit=$?"; ls -l jarvis-test.m4a 2>/dev/null && file jarvis-test.m4a`,
    `cd ${home} && echo "voice: $(say -v '?' | grep -i '^Tingting' | head -1)" && echo "size_bytes: $(stat -f%z jarvis-voice.m4a)" && echo "duration: $(afinfo jarvis-voice.m4a | grep 'estimated duration')" && ls -l jarvis-voice.*`,
    'for f in *.tmp; do rm "$f"; done',
    "X=1; echo ${X}",
    "python3 - <<'EOF'\nprint(\"it's\")\nEOF",
    `cp ${out}/hosts ./hosts`,
    "find . -name '*.pyc' -delete",
    `cd ${out} && git log --oneline | head`,
    'git commit -m "read .env.example first"',
    "say -o out.m4a hello 2>/dev/null; echo done >&2",
    "ls -l > /dev/null",
    "cd src && rm -rf build",
    "bash -c 'echo hi'",
    "echo a | xargs echo",
    `mv ${out}/a.txt .`,
    `echo hi | tee ${out}/out.txt`,
    `cp a.txt ${out}/`,
    `echo hi > ${out}/notes.txt`,
    "echo hi >> ../x.txt",
    `cd ${out} && rm ${home}/src/old.wav`,
    "page-tool nodejs -e 'const links = [...document.links].filter(a=>/第\\s*\\d+\\s*章|目[錄录]/.test(a.textContent)); console.log(links.length)'",
    "grep -oE '<loc>[^<]*</loc>' sitemap.xml | sed 's/<[^>]*>//g' | head -50",
  ];
  for (const line of lines) expect(verdict(line), line).toBe("allow");
  // The system temp directory is a place a task writes to: the default temp roots hold it.
  const host: Scope = { ...scope, temp: undefined };
  for (const line of ["printf hi > /tmp/a.txt", "rm -f /tmp/a.txt"]) expect(verdict(line, host), line).toBe("allow");
});

test("the gate reads a long line of one character in linear time", () => {
  for (const char of [" ", "a", "/", ">", "-"]) {
    const started = performance.now();
    decide("Bash", { command: char.repeat(8000) }, scope);
    expect(performance.now() - started, JSON.stringify(char)).toBeLessThan(50);
  }
});

test("a long quoted heredoc runs with no card; a line too long to read is refused, never asked (#109, k-longcmd-1)", () => {
  const body = "chapters = collections.defaultdict(set)\n" + "print('chapter', 1)\n".repeat(430);
  const issue109 = "set -o pipefail\npython3 - <<'PY' | tee -a 'book.log'\nimport collections\n" + body + "PY\nwc -c 'book.txt'";
  expect(verdict(issue109)).toBe("allow");
  expect(verdict('python3 -c "' + "x = 1; ".repeat(1200) + '"')).toBe("deny");
});
