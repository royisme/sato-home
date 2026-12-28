// Purpose: a write denial, a forbidden character or a real path outside the home is caught anywhere in a Bash line, sandboxed too.
import { expect, test } from "bun:test";
import { decide, type Scope, type Decision } from "./policy";

const scope: Scope = {
  root: "/repo/wt", cwd: "/repo/wt", home: "/home/owner",
  realpath: (path) => path,
};

const cases: [string, Decision][] = [
  ["ls > local > /etc/file", "deny"],
  ["cat < local > /etc/file", "deny"],
  ["rm \\/etc/file", "deny"],
  ["echo x > \\/etc/file", "deny"],
  ["ls # comment", "ask"],
  ["rm /etc/file # comment", "deny"],
  ["grep ''*.env file", "ask"],
  ["rg 'x'? file", "ask"],
  ["grep ''#tag file", "ask"],
  ["cat ''*.env", "ask"],
  ["echo 'ok'!", "ask"],
  ["cat 'a\u0001b'", "ask"],
  ["cat 'a\u0085b'", "ask"],
  ["ls\t-la", "ask"],
  ["ls\r-la", "ask"],
  ["ls >>/dev/null", "ask"],
  ["ls 1>/dev/null", "ask"],
  ["ls 2>& 1", "ask"],
  ["ls 2> /dev/null", "ask"],
  ["ls >'/dev/null'", "ask"],
  ["ls \\2>/dev/null", "ask"],
  ["ls \\2>&1", "ask"],
  ["ls '2'>/dev/null", "allow"],
  ["ls>/dev/null", "allow"],
  ["ls 2>&1", "allow"],
  ["ls >/dev/null 2>&1", "allow"],
  ["git show .env", "deny"],
  ["git log --format=/home/owner/.config/zsh/.llm_env", "deny"],
  ["grep -e/home/owner/.config/zsh/.llm_env file", "deny"],
  ["grep -ne/home/owner/.config/zsh/.llm_env file", "deny"],
  ["grep -nefoo file", "ask"],
  ["grep --regexp=. /home/owner/.config/zsh/.llm_env", "deny"],
  ["grep --file=/home/owner/.config/zsh/.llm_env file", "deny"],
  ["git branch --list --delete main", "ask"],
  ["git branch -l new", "ask"],
  ["git branch --list main", "allow"],
  ["git diff --output /etc/file", "ask"],
  ["find . -ok cat file", "ask"],
  ["find . -iname README.md -path ./src -mindepth 1", "allow"],
  ["cat a >& ../file", "deny"],
  ["cat a >| ../file", "deny"],
  ["cat a <> ../file", "deny"],
  ["toString", "ask"],
  ["__proto__", "ask"],
];

for (const [command, expected] of cases) {
  test(`strict Bash gate: ${JSON.stringify(command)}`, () => {
    expect(decide("Bash", { command }, scope).decision).toBe(expected);
  });
}

test("readable write denials take precedence anywhere in the line", () => {
  for (const command of [
    "echo 'x;y'; rm /etc/file",
    "echo x > /etc/file; echo $(id)",
    "ls # comment\nrm /etc/file",
    "cat .en?; tee /etc/file",
    "ls \\\n/etc; rm /etc/file",
  ]) expect([command, decide("Bash", { command }, scope).decision]).toEqual([command, "deny"]);
});

test("every forbidden character is gated with the specified single-quote exception", () => {
  const forbidden = ["~", "$", "*", "?", "[", "{", "\\", "`", "<", ">", "&", "|", ";", "(", ")", "!", "#"];
  const patternAllowed = "|();&<>$*?[]";
  for (const char of forbidden) {
    expect([char, decide("Bash", { command: `echo 'a${char}b'` }, scope).decision]).toEqual([char, "ask"]);
    expect([char, decide("Bash", { command: `grep 'a${char}b' file` }, scope).decision])
      .toEqual([char, patternAllowed.includes(char) ? "allow" : "ask"]);
  }
});

test("real paths of every operand and flag value are checked", () => {
  const linked: Scope = {
    ...scope,
    realpath: (path) => path === "/repo/wt/alias" ? "/home/owner/.config/zsh/.llm_env" : path,
  };
  for (const command of ["grep -e. alias", "grep --regexp=alias file", "git show alias", "echo alias"]) {
    expect([command, decide("Bash", { command }, linked).decision]).toEqual([command, "deny"]);
  }
});

test("sandboxed, every denial of the table above stays a denial (s-sbx-3)", () => {
  const sandboxed: Scope = { ...scope, sandboxed: true };
  const denied = cases.filter(([, expected]) => expected === "deny");
  expect(denied.length).toBeGreaterThan(10);
  for (const [command] of denied) expect([command, decide("Bash", { command }, sandboxed).decision]).toEqual([command, "deny"]);
});
