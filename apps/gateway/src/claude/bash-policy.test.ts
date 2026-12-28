// Purpose: the read-only Bash set runs without asking inside the agent home, and every wider command asks or is refused.
import { expect, test } from "bun:test";
import { decide, type Scope, type Verdict } from "./policy";

const scope: Scope = {
  root: "/repo/wt", cwd: "/repo/wt",
  home: "/home/owner",
  realpath: (path) => path,
};

const bash = (command: string) => ({ command });
const verdict = (result: Verdict) => result.decision;

/** The commands a task may run without asking: read-only, inside the agent home. */
const READ_ONLY: [string, Verdict["decision"]][] = [
  ["ls", "allow"],
  ["ls -la", "allow"],
  ["ls -la src", "allow"],
  ["ls --color=never", "allow"],
  ["cat package.json", "allow"],
  ["cat -n src/a.ts", "allow"],
  ["head -20 README.md", "allow"],
  ["head -n 20 README.md", "allow"],
  ["tail -n 50 src/a.ts", "allow"],
  ["wc -l src/a.ts", "allow"],
  ["grep -rn \"TODO\" apps", "allow"],
  ["grep -n \"x\" file", "allow"],
  ["rg --files", "allow"],
  ["rg -n TODO apps/gateway/src", "allow"],
  ["find . -maxdepth 2 -type f", "allow"],
  ["pwd", "allow"],
  ["echo done", "allow"],
  ["git status", "allow"],
  ["git status --porcelain", "allow"],
  ["git diff --stat", "allow"],
  ["git log --oneline -5", "allow"],
  ["git log --format=%H", "allow"],
  ["git show HEAD", "allow"],
  ["git branch --list", "allow"],
  ["ls 2>/dev/null", "allow"],
  ["ls >/dev/null", "allow"],
  ["ls 2>&1", "allow"],
  ["ls >/dev/null 2>&1", "allow"],
  ["ls; ls", "allow"],
  ["ls && ls", "allow"],
  ["ls | grep foo", "allow"],
  ["ls\nls", "allow"],
  ["cat a.txt | wc -l", "allow"],
  ["ls -la 2>/dev/null && git status", "allow"],

  // A path that leaves the agent home and comes back resolves inside it.
  ["ls ../wt/src", "allow"],
  // The pattern exception: a single-quoted word of grep or rg may hold a pattern.
  ["grep 'a|b' file", "allow"],
  ["grep 'a; rm -rf x' file", "allow"],
  ["grep 'a$b' file", "allow"],
  ["grep -F 'a*b' file", "allow"],
  ["grep -e TODO apps", "allow"],
  ["grep --regexp=TODO apps", "allow"],
  // Chains of the read-only programs, and of the read-only git commands.
  ["ls -la src | head -20", "allow"],
  ["grep -rn TODO apps | wc -l", "allow"],
  ["find . -mindepth 1 -maxdepth 1 -type d", "allow"],
  ["git log -5", "allow"],
  // A quoted word may hold spaces.
  ["cat 'my file.txt'", "allow"],
  ["cat \"my file.txt\"", "allow"],
];

/** The commands that ask the owner or are refused: a write, a network, a shell trick. */
const ADVERSARIAL: [string, Verdict["decision"]][] = [
  // A second command in the line runs on its own.
  ["ls; rm -rf x", "ask"],
  ["ls\nrm x", "ask"],
  ["cat a && curl x", "ask"],
  ["git log | tee f", "ask"],
  ["ls | sh", "ask"],
  // A substitution runs a command the splitter cannot read.
  ["echo $(rm x)", "ask"],
  ["echo `rm x`", "ask"],
  ["echo \"hello $USER\"", "ask"],
  // A program the task may not run.
  ["find . -exec rm {} \\;", "ask"],
  ["find . -name '*.ts' -exec rm {} \\;", "ask"],
  ["find . -delete", "ask"],
  ["find . -exec ls {} +", "ask"],
  ["find . -fprint /etc/x", "ask"],
  ["find . -ls", "ask"],
  ["tail -f src/a.ts", "ask"],
  ["tail -F src/a.ts", "ask"],
  ["rg --pre cat TODO apps", "ask"],
  ["curl http://example.com", "ask"],
  ["kill 1", "ask"],
  ["npm test", "ask"],
  ["python3 -c 'print(1)'", "ask"],
  ["bash script.sh", "ask"],
  ["sh -c 'ls'", "ask"],
  ["eval ls", "ask"],
  ["xargs rm", "ask"],
  ["env FOO=1 ls", "ask"],
  ["chmod +x script.sh", "ask"],
  ["mkdir out", "ask"],
  ["touch file", "ask"],
  ["tar czf out.tgz .", "ask"],
  // A flag outside the allowlist of the program.
  ["ls --unknown-flag", "ask"],
  ["ls -lz", "ask"],
  ["bun run typecheck --watch", "ask"],
  ["bun test", "ask"],
  // A task has no check argv (r-check-1): the command a project's check used to allow asks.
  ["bun run typecheck", "ask"],
  ["bun run typecheck 2>/dev/null", "ask"],
  // A git command that writes or reads elsewhere.
  ["git push", "ask"],
  ["git commit -m x", "ask"],
  ["git branch -D feat", "ask"],
  ["git diff --output=/etc/x", "ask"],
  ["git status; git push", "ask"],
  ["git rev-parse --show-toplevel", "ask"],
  ["git ls-files", "ask"],
  ["git -c core.pager=id log", "ask"],
  ["git --git-dir=/etc log", "ask"],
  ["git diff --ext-diff", "ask"],
  // The programs that left the allowlist in the rework.
  ["sed -n '1,20p' src/a.ts", "ask"],
  ["diff a.txt b.txt", "ask"],
  ["sort -k1 file", "ask"],
  ["cut -d, -f1 file.csv", "ask"],
  ["uniq -c file", "ask"],
  ["jq -r '.a' file.json", "ask"],
  ["stat src/a.ts", "ask"],
  ["tree -L 2", "ask"],
  ["du -sh .", "ask"],
  ["which bun", "ask"],
  ["date", "ask"],
  ["printf '%s' x", "ask"],
  ["basename a", "ask"],
  ["dirname a", "ask"],
  ["realpath .", "ask"],
  ["tr a b", "ask"],
  ["file a", "ask"],
  // A word the shell would read in another way (the token gate).
  ["echo 'a; rm -rf x'", "ask"],
  ["echo \"a;b\"", "ask"],
  ["echo a\\;b", "ask"],
  ["ls # comment", "ask"],
  ["find . -name '*.ts'", "ask"],
  ["rg 'src/.*\\.ts$' apps", "ask"],
  ["ls *.env", "ask"],
  // A redirect the task may not use, also from a file.
  ["wc -l < file", "ask"],
  ["ls > out.txt", "ask"],
  ["cat a.txt > out.txt", "ask"],
  ["rm -rf build", "ask"],
  // A write, inside the agent home or outside it.
  ["ls; rm -rf /", "deny"],
  ["rm -rf /", "deny"],
  ["rm ../a", "deny"],
  ["mv a ../b", "deny"],
  ["cp a /etc/b", "deny"],
  ["tee /etc/x", "deny"],
  ["ls > /etc/passwd", "deny"],
  // A path outside the agent home.
  ["cat /etc/passwd", "ask"],
  ["ls /", "ask"],
  ["ls -la ../..", "ask"],
  ["cat ../a", "ask"],
  ["wc -l /etc/passwd", "ask"],
  ["grep -r pattern /etc", "ask"],
  ["find . /etc", "ask"],
  ["rg --files /etc", "ask"],
  ["ls ~/notes.md", "ask"],
  // The key files stay refused.
  ["cat .env", "deny"],
  ["cat sub/.env.local", "deny"],
  ["grep -r secret .env", "deny"],
  ["cat src/../.ssh/id_rsa", "deny"],
  ["cat ~/.ssh/id_rsa", "ask"],
  ["cat ~/.aws/credentials", "ask"],
  // An environment assignment in front of a command.
  ["FOO=1 rm x", "ask"],
  ["FOO=1 rm ../a", "deny"],
  // A name the allowlist does not own, also one of `Object.prototype`.
  ["toString", "ask"],
  ["toString /etc/passwd", "ask"],
  ["constructor", "ask"],
  // A line the splitter cannot read.
  ["ls &", "ask"],
  ["ls \"", "ask"],
  ["cat <<EOF", "ask"],
];

/** The eight bypasses of the adversarial review: none of them may run without the owner. */
const BYPASS: [string, Verdict["decision"]][] = [
  // 1. An attached value flag removed the only operand from the path check.
  ["grep -e. ~/.ssh/id_rsa", "ask"],
  ["rg -e. ~/.config/zsh/.llm_env", "ask"],
  ["grep --regexp=. /etc/passwd", "ask"],
  ["grep -e ~/.ssh/id_rsa", "ask"],
  ["grep --regexp=/home/owner/.ssh/id_rsa", "deny"],
  // 2. A redirect-in target was never checked.
  ["cat < .env", "ask"],
  ["cat < /etc/passwd", "ask"],
  ["wc -l < src/a.ts", "ask"],
  // 3. A spaced `>&` was read as a descriptor dup, so the write was missed.
  ["echo x >& /Users/alice/.zshrc", "deny"],
  ["cat a >& src/x.ts", "ask"],
  ["echo x &> /Users/alice/.zshrc", "deny"],
  ["cat a &> src/x.ts", "ask"],
  // 4. A sed script that writes or runs, behind a flag the guard did not match.
  ["sed -n '1w /Users/alice/.ssh/authorized_keys' f", "ask"],
  ["sed 's/a/b/w ../x' f", "ask"],
  ["sed '1r <keyfile>' f", "ask"],
  ["sed '1e cmd' f", "ask"],
  // 5. `~user` and globs were not handled.
  ["cat ~alice/.config/zsh/.llm_env", "ask"],
  ["cat .en?", "ask"],
  ["cat ~/.ssh/*", "ask"],
  ["ls .en?", "ask"],
  // 6. A backslash-newline continuation joined two words into one operand.
  ["ls \\\n /etc/passwd", "ask"],
  ["cat a.txt \\\n /etc/passwd", "ask"],
  ["ls \\\n -la", "ask"],
  ["cat a\\ b", "ask"],
  // 7. A second operand that is an output file.
  ["uniq a.txt src/index.ts", "ask"],
  ["sort -o src/index.ts a.txt", "ask"],
  ["cp a.txt src/index.ts", "ask"],
  // 8. A descriptor-looking target hid a real file write.
  ["ls > 1", "ask"],
  ["echo x >> -", "ask"],
  ["cat a > 2", "ask"],
  ["ls 2> 1", "ask"],
];

/** New adversarial cases, variations of every class the review found. */
const INVENTED: [string, Verdict["decision"]][] = [
  // Values of flags name key files or paths outside the agent home.
  ["grep --include=/home/owner/.ssh/id_rsa TODO apps", "deny"],
  ["head -c 1M /home/owner/.ssh/id_rsa", "deny"],
  ["tail -n1 /home/owner/.config/zsh/.llm_env", "deny"],
  ["rg -g /etc/ssh/ssh_config TODO apps", "ask"],
  ["rg -e 'x' -- /etc/passwd", "ask"],
  ["grep -rn --include='*.ts' TODO /etc", "ask"],
  // A redirect from a file the task may not read.
  ["cat <~/.ssh/id_rsa", "ask"],
  ["cat < ../.env", "ask"],
  // The remaining write operators.
  ["echo hi >| /Users/alice/.zshrc", "deny"],
  ["cat a <> /etc/passwd", "deny"],
  ["ls &> /Users/alice/.ssh/authorized_keys", "deny"],
  // A program that edits in place or runs a script.
  ["sed 's/x/y/e' file", "ask"],
  ["sed -e 'r ~/.ssh/id_rsa' f", "ask"],
  ["awk '{print}' file", "ask"],
  // The home directory in every shape.
  ["cat ~/.config/zsh/.llm_env", "ask"],
  ["rg 'TODO' ~/notes", "ask"],
  // Globs, also for find.
  ["find . -name '*.env'", "ask"],
  ["ls *.env", "ask"],
  // A key file behind a longer name.
  ["cat .env.local", "deny"],
  // A continuation in front of an escape.
  ["wc -l \\\n/etc/passwd", "ask"],
  // A write program with its output as the last operand.
  ["cp a b ../c", "deny"],
  ["mv a b /etc/x", "deny"],
  ["tee 1 2", "ask"],
  // A descriptor glued to the operator.
  ["ls >3", "ask"],
  ["echo x >-", "ask"],
  ["cat a 2>> x", "ask"],
  // Only single quotes make a pattern, and only for grep and rg.
  ["grep -rn \"a|b\" apps", "ask"],
  ["rg \"a;b\" apps", "ask"],
  ["grep 'a`b' apps", "ask"],
  ["grep 'a!b' apps", "ask"],
  ["grep 'a~b' apps", "ask"],
  ["grep 'a{b}' apps", "ask"],
  ["grep 'a\\b' apps", "ask"],
];

test("the read-only commands run without asking", () => {
  for (const [command, expected] of READ_ONLY) {
    expect([command, verdict(decide("Bash", bash(command), scope))]).toEqual([command, expected]);
  }
});

test("the adversarial commands ask the owner or are refused", () => {
  for (const [command, expected] of ADVERSARIAL) {
    expect([command, verdict(decide("Bash", bash(command), scope))]).toEqual([command, expected]);
  }
});

test("the eight bypasses of the review never run without the owner", () => {
  expect(BYPASS.length).toBeGreaterThanOrEqual(28);
  for (const [command, expected] of BYPASS) {
    const result = verdict(decide("Bash", bash(command), scope));
    expect([command, result]).toEqual([command, expected]);
  }
});

test("twenty new adversarial cases never run without the owner", () => {
  expect(INVENTED.length).toBeGreaterThanOrEqual(20);
  for (const [command, expected] of INVENTED) {
    expect([command, verdict(decide("Bash", bash(command), scope))]).toEqual([command, expected]);
  }
});

test("the case table holds at least forty cases, half of them adversarial", () => {
  const adversarial = ADVERSARIAL.length + BYPASS.length + INVENTED.length;
  const total = READ_ONLY.length + adversarial;
  expect(total).toBeGreaterThanOrEqual(40);
  expect(adversarial).toBeGreaterThanOrEqual(total / 2);
});

test("a separator is not a command of its own", () => {
  // The old policy asked for every `;`, `&&` and `2>/dev/null` a task wrote.
  for (const command of ["ls;", "; ls", "ls &&", "ls 2>/dev/null", "ls |", "ls;"]) {
    expect([command, verdict(decide("Bash", bash(command), scope))]).toEqual([command, "allow"]);
  }
});

test("one command of the line is enough to ask", () => {
  expect(verdict(decide("Bash", bash("ls; curl http://example.com"), scope))).toBe("ask");
  expect(verdict(decide("Bash", bash("ls; rm -rf /"), scope))).toBe("deny");
});

test("a refusal later in the line is not lost behind a question", () => {
  // A write outside the agent home is refused even when the splitter cannot read the rest.
  expect(verdict(decide("Bash", bash("echo x > /etc/passwd && $(rm x)"), scope))).toBe("deny");
});

test("sandboxed, no historic deny turns into an allow or an ask (s-sbx-3)", () => {
  const sandboxed: Scope = { ...scope, sandboxed: true };
  const denied = [...READ_ONLY, ...ADVERSARIAL, ...BYPASS, ...INVENTED].filter(([, expected]) => expected === "deny");
  expect(denied.length).toBeGreaterThan(10);
  for (const [command] of denied) {
    expect([command, verdict(decide("Bash", bash(command), sandboxed))]).toEqual([command, "deny"]);
  }
});
