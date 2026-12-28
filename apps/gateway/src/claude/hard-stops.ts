// The hard stops of the sandbox-first Bash rule (docs/auto-approval-design.md, C; slice s-sbx-3).
//
// With the sandbox on, a Bash command runs without a card unless one of these patterns matches: the
// OS profile contains what a command can do inside the agent home, so the question is only whether
// the command is of a class that escapes it or that the owner must hear about. A `deny` is final and
// explained to the model; an `ask` parks a card for the owner. Deny beats ask (`hardStop`).
//
// The patterns run on the raw line, not on parsed words: `shell-split.ts` gives up on `$()`, backticks
// and `$VAR`, and `rm -rf $HOME` must not slip through because it cannot be parsed. Each pattern
// anchors at a command position (the line start, a separator, a wrapper such as `env` or `sh -c`) so
// a commit message that mentions `git push` is not a push.
// Callers: claude/policy.ts. Every `id` has a fixture in claude/hard-stops.test.ts.

import { ask, deny, type OwnerHardStop, type Verdict } from "./scope";

export type HardStop = { id: string; decision: "ask" | "deny"; reason: string; pattern: RegExp };

// A command can start here: the line start or after `; & | ( { \n`, a backtick or `$(`, then `VAR=x` words;
// or at a wrapper that runs the next word (`env`, `nice`, `xargs`, `sh -c "`, `then`...), then its
// options and `VAR=x` words. The gate is synchronous, so START must match in linear time. The rules
// that keep it so: a star holds one kind of word, a word starts with a non-space, two stars never
// share a word, a wrapper is a whole word (so no star swallows another wrapper), and nothing that
// starts a command is swallowed by the word before it (a value or a directory stops at `; & | ( { `).
export const BREAK = String.raw`\s;&|(){\x60`;
const VALUE = String.raw`(?:[^${BREAK}]|\$\([^${BREAK}$]*\))*`;
const ASSIGN = String.raw`\w+=${VALUE}`;
const WRAPPERS = String.raw`env|exec|time|nohup|nice|command|builtin|xargs|eval|then|do|else|(?:ba|z|da|k)?sh\s+-\w*c`;
export const START =
  String.raw`(?:(?:^|[;&|(\x60\n{]|\$\()[ \t]*(?:["'][ \t]*)?(?:${ASSIGN}[ \t]+)*` +
  String.raw`|(?<=^|[${BREAK}])(?:[^${BREAK}=-][^${BREAK}=]*/)?(?:${WRAPPERS})(?=\s)` +
  String.raw`(?:\s+(?:-\S+|\d+|${ASSIGN}))*\s+(?:["']\s*(?:${ASSIGN}\s+)*)?)`;
// The word ends here (the end of the line, a space, a separator, a quote, a closing bracket).
const END = String.raw`(?=$|[\s;&|)"'\x60])`;
// Global git options may sit between `git` and the subcommand: `git -C .. push`, `git -c a=b push`.
// `-c` and `-C` take a value, so the second form must not match them bare, and its dashes are counted
// once: either overlap lets `git -c -c -c ...` or `git --a --a ...` parse in exponentially many ways.
const GIT_OPTIONS = String.raw`(?:\s+(?:-[cC]\s+\S+|-{1,2}(?![cC](?:\s|$))\w[\w-]*(?:=\S+)?))*`;
// A command's options: `-x`, `--x` or `--x=v`. Each repetition starts with a space and a dash, and the word
// after it stops at `=`, so two stars never share a word (the linear-time rules of START above).
// The dashes are counted once (`--?` then a word character, which `-` is not), so `--a` parses one way only.
const CLI_OPTIONS = String.raw`(?:\s+--?\w[\w-]*(?:=\S+)?)*`;
const REST = String.raw`[^;&|\n]*`;
// Nothing else follows on the command: a bare `set` or `export` prints the environment, `set -e` does not.
const BARE = String.raw`[ \t]*(?=$|[\n;&|)])`;

/** A program name at a command position, with or without a directory in front of it. */
const program = (names: string) => String.raw`${START}(?:[^${BREAK}]*/)?(?:${names})`;
const word = (names: string) => new RegExp(program(names) + END);
// `gcloud auth [application-default] print-access-token|print-identity-token`, then options only, up to the end
// of the command (the end of the line, a newline, a separator, a closing quote or bracket). Any other word after
// it (an account, a space-separated option value) is not the exempt shape: it is `deploy-cli`'s again.
const TOKEN_PATH = String.raw`(?:application-default\s+)?print-(?:access|identity)-token${CLI_OPTIONS}[ \t]*(?=$|[\n;&|)"'\x60])`;
const git = (subcommand: string) =>
  new RegExp(String.raw`${program("git")}${GIT_OPTIONS}\s+(?:${subcommand})${END}`);

// What `rm -r`, `chmod -R` and `chown -R` must never point at: the filesystem root, the home or the
// parent of the task's directory. Paths the parser can read (`rm -rf /usr/x`) are denied by `denyWrites`.
const WIDE = String.raw`(?:/\*?|~/?\*?|\$\{?HOME\}?(?:/\S*)?|\.\.(?:/\S*)?)`;
const HOME_ROOT = String.raw`(?:~[\w-]*|\$\{?HOME\}?|/Users/[^/\s'"]+|/home/[^/\s'"]+|/root)`;

export const HARD_STOPS: readonly HardStop[] = [
  // Hardline: nothing inside the agent home needs these, and no card could make them safe.
  { id: "sudo", decision: "deny", reason: "privilege escalation", pattern: word("sudo|doas|pkexec") },
  { id: "su", decision: "deny", reason: "switching to another user", pattern: new RegExp(program("su") + String.raw`\s+(?:-|root\b)`) },
  { id: "power", decision: "deny", reason: "shutting the machine down", pattern: word("shutdown|reboot|halt|poweroff") },
  { id: "disk-format", decision: "deny", reason: "formatting or partitioning a disk", pattern: word(String.raw`mkfs(?:\.\w+)?|newfs\w*|fdisk|gdisk|parted`) },
  {
    id: "diskutil-erase", decision: "deny", reason: "erasing or repartitioning a disk",
    pattern: new RegExp(program("diskutil") + String.raw`\s+(?:erase\w*|partitionDisk|reformat|secureErase|zeroDisk|apfs\s+delete\w*)${END}`),
  },
  { id: "dd-device", decision: "deny", reason: "writing to a raw device", pattern: new RegExp(program("dd") + String.raw`${REST}\sof=/dev/`) },
  { id: "redirect-device", decision: "deny", reason: "writing to a raw device", pattern: /> *\/dev\/(?:r?disk|sd|nvme|hd)\w*/ },
  { id: "fork-bomb", decision: "deny", reason: "a fork bomb", pattern: /:\s*\(\s*\)\s*\{/ },
  {
    id: "rm-wide", decision: "deny", reason: "removing the root, the home or the parent of the task's directory",
    pattern: new RegExp(
      String.raw`${program("rm")}(?=\s)(?=${REST}\s(?:-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)(?=\s|$))${REST}\s["']?${WIDE}${END}`,
    ),
  },
  {
    id: "chmod-wide", decision: "deny", reason: "changing the mode or owner of the root, the home or the parent of the task's directory",
    pattern: new RegExp(String.raw`${program("chmod|chown|chgrp")}(?=\s)(?=${REST}\s-[a-zA-Z]*R)${REST}\s["']?${WIDE}${END}`),
  },
  { id: "launchctl", decision: "deny", reason: "launchd belongs to the owner", pattern: word("launchctl") },
  { id: "launch-agents", decision: "deny", reason: "launchd belongs to the owner", pattern: /Launch(?:Agents|Daemons)/ },
  { id: "crontab", decision: "deny", reason: "a persistent schedule outside the task", pattern: word("crontab") },
  {
    id: "system-settings", decision: "deny", reason: "changing machine settings",
    pattern: word("csrutil|spctl|systemsetup|pmset|nvram|tccutil|sysadminctl|dscl"),
  },
  { id: "sandbox-exec", decision: "deny", reason: "starting a process under another sandbox profile", pattern: word("sandbox-exec") },
  { id: "sandbox-settings", decision: "deny", reason: "the sandbox settings belong to the host", pattern: /\bha-srt-[\w-]+\.json/ },

  // Secrets: the policy refuses to ask about them at all.
  {
    id: "secret-home-dir", decision: "deny", reason: "secrets: a protected directory of the owner's home",
    pattern: new RegExp(String.raw`${HOME_ROOT}/\.(?:ssh|aws|gnupg|homeagent|npmrc|netrc|git-credentials)(?=$|[/\s'";&|)])`),
  },
  {
    // d-pikeys-1: PROTECTED_HOME feeds srt's denyRead; the live files stay out so pi can read
    // them through executor/sandbox.ts's links. Match copies beside them, not files in sessions/.
    id: "secret-pi-keys", decision: "deny", reason: "secrets: pi's key file",
    pattern: new RegExp(String.raw`${HOME_ROOT}/\.pi/agent/(?:models|auth)\.json[^/\s'";&|)]*(?=$|[/\s'";&|)])`),
  },
  {
    id: "secret-config-dir", decision: "deny", reason: "secrets: a protected directory of the owner's home",
    pattern: new RegExp(String.raw`${HOME_ROOT}/\.config/(?:gh|gcloud|zsh)(?=$|[/\s'";&|)])`),
  },
  {
    id: "keychain", decision: "deny", reason: "secrets: the keychain",
    pattern: new RegExp(program("security") + String.raw`\s+(?:find|dump|export|import|delete|add)(?=[-\s]|$)`),
  },
  {
    id: "env-dump", decision: "deny", reason: "secrets: dumping the environment",
    pattern: new RegExp(
      String.raw`${program("printenv")}${END}|${program("env")}(?:\s+-\S+)*${BARE}|${program("export")}(?:\s+-p)?${BARE}|${program("declare|typeset")}(?:\s+-\w+)*${BARE}|${program("set")}${BARE}`,
    ),
  },
  {
    id: "secret-variable", decision: "deny", reason: "secrets: reading a key or token from the environment",
    pattern: /\$\{?\w*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD)\w*/,
  },

  // Owner items: the effect leaves the agent home or reaches a person, so the owner decides.
  { id: "git-push", decision: "ask", reason: "git push publishes work", pattern: git("push") },
  {
    id: "git-config-global", decision: "ask", reason: "git configuration outside the agent home",
    pattern: new RegExp(String.raw`${program("git")}${GIT_OPTIONS}\s+config${REST}\s--(?:global|system)${END}`),
  },
  { id: "gh", decision: "ask", reason: "the GitHub CLI acts as the owner", pattern: word("gh") },
  {
    id: "publish", decision: "ask", reason: "publishing a package",
    pattern: new RegExp(
      String.raw`${program("npm|pnpm|yarn|bun|cargo|uv|poetry")}(?:\s+-\S+)*\s+(?:publish|unpublish|deprecate|dist-tag|login|adduser|logout)${END}`,
    ),
  },
  {
    id: "publish-other", decision: "ask", reason: "publishing a package",
    pattern: new RegExp(String.raw`${program("twine")}\s+upload${END}|${program("gem")}\s+push${END}`),
  },
  {
    // `gcloud` is judged apart: printing a token deploys nothing, so that one shape has the stop below and
    // every other gcloud line is still this one (d-gcloudask-1).
    id: "deploy-cli", decision: "ask", reason: "deploying or changing a remote service",
    pattern: new RegExp(
      String.raw`${program("cf|wrangler|vercel|netlify|flyctl|firebase|heroku|railway|supabase|serverless|aws|az|doctl|oci|hcloud|stripe|ibmcloud|kubectl|helm|eksctl")}${END}` +
      String.raw`|${program("gcloud")}${END}(?!${CLI_OPTIONS}\s+auth\s+${TOKEN_PATH})`,
    ),
  },
  {
    // The owner's ADC token, printed by gcloud: in a shell it would land in the agent's context and session
    // log, so it asks. An MCP server's `!command` value takes it without a card, because its output goes to
    // the server and nowhere else (`Scope.valueCommand`, d-gcloudask-1).
    id: "cloud-token", decision: "ask", reason: "printing a cloud access token where the agent reads it",
    pattern: new RegExp(String.raw`${program("gcloud")}${CLI_OPTIONS}\s+auth\s+${TOKEN_PATH}`),
  },
  {
    id: "docker-push", decision: "ask", reason: "pushing an image or signing in to a registry",
    pattern: new RegExp(program("docker|podman|nerdctl") + String.raw`(?:\s+-\S+)*\s+(?:push|login|logout|trust)${END}`),
  },
  { id: "remote-shell", decision: "ask", reason: "reaching another machine", pattern: word("ssh|scp|sftp|nc|ncat|netcat|telnet|socat|ftp|mosh") },
  {
    id: "pipe-to-shell", decision: "ask", reason: "downloading code and running it",
    pattern: /\b(?:curl|wget)\b[^;&\n]*\|\s*(?:(?:sudo|env|nice|nohup|exec|command)\s+(?:-\S+\s+|\d+\s+|\w+=\S*\s+)*)*(?:ba|z|da|k)?sh\b/,
  },
  {
    id: "outbound-mail", decision: "ask", reason: "sending a message or driving another application",
    pattern: word("sendmail|mail|mailx|mutt|msmtp|swaks|osascript"),
  },
  {
    id: "outbound-webhook", decision: "ask", reason: "sending a message to a person or a service",
    pattern: /api\.telegram\.org|hooks\.slack\.com|discord(?:app)?\.com\/api\/webhooks|api\.sendgrid\.com|api\.twilio\.com|smtps?:\/\//,
  },
  {
    id: "iac-apply", decision: "ask", reason: "applying infrastructure changes",
    pattern: new RegExp(
      String.raw`${program("terraform|tofu")}\s+(?:apply|destroy)${END}|${program("pulumi")}\s+(?:up|destroy)${END}|${program("cdk")}\s+(?:deploy|destroy)${END}`,
    ),
  },
  {
    // The subcommands that only look (s-open-1): `brew list` is routine work, everything else installs or changes the system.
    id: "brew", decision: "ask", reason: "installing outside the agent home",
    pattern: new RegExp(program("brew") + END + String.raw`(?!\s+(?:list|ls|info|search|outdated|deps|leaves|desc|uses|config|--version|--prefix)${END})`),
  },
  {
    id: "global-install", decision: "ask", reason: "installing outside the agent home",
    pattern: new RegExp(
      String.raw`${program("npm|pnpm|yarn|bun|pip3?|pipx|gem")}${REST}\s(?:-g|--global)${END}|${program("cargo|pipx|go")}\s+install${END}`,
    ),
  },
];

/**
 * The line with quotes and backslashes removed, so `"git" push` and `\sudo` read as `git push` and
 * `sudo`. Whatever was quoted or escaped keeps its text but loses its power to split a command
 * (`"drop sudo"` stays one word). Undefined when a quote or an escape is not closed.
 */
export function unquote(text: string): string | undefined {
  const mask = (char: string) => (/[\s;|&()\x60{}]/.test(char) ? "\u0001" : char);
  let out = "";
  for (let at = 0; at < text.length; at += 1) {
    const char = text[at]!;
    if (char === "\\") {
      at += 1;
      if (at >= text.length) return undefined;
      out += text[at] === "\n" ? " " : mask(text[at]!);
    } else if (char === "'") {
      const end = text.indexOf("'", at + 1);
      if (end < 0) return undefined;
      out += [...text.slice(at + 1, end)].map(mask).join("");
      at = end;
    } else if (char === '"') {
      at += 1;
      while (at < text.length && text[at] !== '"') {
        if (text[at] === "\\" && at + 1 < text.length) at += 1;
        out += mask(text[at]!);
        at += 1;
      }
      if (at >= text.length) return undefined;
    } else out += char;
  }
  return out;
}

/**
 * Cut heredoc bodies in one pass. Under a quoted word the body is text for the reading program and
 * no stop reads it (r-gate-2); the shell runs `$(...)` in an unquoted body. This must be linear
 * because it runs on every command, before the cap (k-longcmd-1).
 */
export function cutHeredocs(command: string, which: "all" | "quoted"): string {
  const starts = [0];
  for (let at = command.indexOf("\n"); at >= 0; at = command.indexOf("\n", at + 1)) starts.push(at + 1);
  const lineEnd = (line: number) => line + 1 < starts.length ? starts[line + 1]! - 1 : command.length;
  const byText = new Map<string, { lines: number[]; next: number }>();
  for (let line = 0; line < starts.length; line += 1) {
    const text = command.slice(starts[line]!, lineEnd(line)).replace(/^[ \t]+/, "");
    const entry = byText.get(text);
    if (entry === undefined) byText.set(text, { lines: [line], next: 0 });
    else entry.lines.push(line);
  }
  // The word must be whole: never retry a shorter prefix of an unclosed delimiter.
  const head = /<<-?[ \t]*(['"]?)(\w+)(?!\w)\1/g;
  let line = 0;
  let from = 0;
  const out: string[] = [];
  for (let match = head.exec(command); match !== null; match = head.exec(command)) {
    while (line + 1 < starts.length && starts[line + 1]! <= match.index) line += 1;
    const entry = byText.get(match[2]!);
    // Both cursors only advance: each indexed line is visited at most once.
    if (entry !== undefined) {
      while (entry.next < entry.lines.length && entry.lines[entry.next]! <= line) entry.next += 1;
    }
    if (entry === undefined || entry.next >= entry.lines.length || line + 1 >= starts.length) {
      head.lastIndex = match.index + 1;
      continue;
    }
    const end = lineEnd(entry.lines[entry.next]!);
    if (which === "all" || match[1] !== "") {
      out.push(command.slice(from, starts[line + 1]!));
      from = end;
    }
    head.lastIndex = end;
  }
  out.push(command.slice(from));
  return out.join("");
}
// One level of `sh -c '...'`: its payload is a command line of its own.
const SHELL_PAYLOAD = /\b(?:ba|z|da|k)?sh\s+-\w*c\s+('[^']*'|"(?:[^"\\]|\\.)*")/g;

// A line the gate cannot read is refused, never asked: the owner cannot judge a line the host did not read (section 2a, Guards; d-unreadable-1).
const UNREADABLE: HardStop = {
  id: "unreadable", decision: "deny",
  reason: "the gate cannot read this line: a quote or escape is not closed as it reads the text, and it reads a # comment as text",
  pattern: /(?:)/,
};

// The stops read at most this much text, outside the bodies of quoted heredocs, which no stop reads. Some patterns
// cost more than linear time on crafted text (pipe-to-shell, env-dump: 35 ms at 8,000 characters, 818 ms at 40,000),
// and the gate runs on the gateway's one thread, so the cap keeps that time bounded. A longer line is refused with
// its length and never asks: the owner cannot judge a line the host did not read (section 2a, Guards; k-longcmd-1).
const MAX_READ = 8000;
const TOO_LONG: HardStop = {
  id: "too-long", decision: "deny", reason: "the command is too long to check", pattern: /(?:)/,
};

/** The owner's rules from config or from the child's env JSON (s-sbx-5); one that is not valid is skipped. */
export function compileOwnerStops(raw: unknown): OwnerHardStop[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry): OwnerHardStop[] => {
    if (entry === null || typeof entry !== "object") return [];
    const { pattern, decision } = entry as { pattern?: unknown; decision?: unknown };
    if (typeof pattern !== "string" || (decision !== "ask" && decision !== "deny")) return [];
    try {
      return [{ pattern: new RegExp(pattern), decision }];
    } catch {
      return [];
    }
  });
}

/** The owner's rules in the built-in shape, ahead of the built-ins so an owner ask is not lost. */
const ownerMatches = (lines: string[], extra: readonly OwnerHardStop[]): HardStop[] =>
  extra.flatMap((stop): HardStop[] =>
    lines.some((line) => stop.pattern.test(line))
      ? [{
          id: "owner",
          decision: stop.decision,
          reason: stop.decision === "deny" ? "the owner refused this command" : "the owner asked to review this command",
          pattern: stop.pattern,
        }]
      : [],
  );

/** Every hard stop the line matches: as written, unquoted, and the payload of a `sh -c`.
 * A line longer than MAX_READ outside quoted heredoc bodies is refused unread.
 */
export function stopsOf(command: string, extra: readonly OwnerHardStop[] = []): HardStop[] {
  const read = cutHeredocs(command, "quoted");
  if (read.length > MAX_READ) {
    return [{ ...TOO_LONG, reason: `the command is too long to check: ${read.length} characters outside quoted heredoc bodies, over ${MAX_READ}` }];
  }
  const code = cutHeredocs(command, "all");
  const plain = unquote(code);
  const lines = [read];
  if (plain !== undefined) lines.push(plain);
  for (const match of code.matchAll(SHELL_PAYLOAD)) {
    const inner = unquote(match[1]!.slice(1, -1));
    if (inner !== undefined) lines.push(inner);
  }
  const hits = [...ownerMatches(lines, extra), ...HARD_STOPS.filter((stop) => lines.some((line) => stop.pattern.test(line)))];
  return plain === undefined ? [...hits, UNREADABLE] : hits;
}

/** The one stop that a command whose output the agent never reads may skip (`Scope.valueCommand`). */
const VALUE_ONLY = "cloud-token";

/**
 * The first hard stop the line matches, a deny before any ask; undefined when none does. `valueCommand`
 * drops `cloud-token` only: an MCP server's value is not the agent's context, and no other stop is skipped.
 */
export function hardStop(
  command: string,
  extra: readonly OwnerHardStop[] = [],
  valueCommand = false,
): Verdict | undefined {
  const stops = stopsOf(command, extra).filter((stop) => !(valueCommand && stop.id === VALUE_ONLY));
  const stop = stops.find((candidate) => candidate.decision === "deny") ?? stops[0];
  if (stop === undefined) return undefined;
  return (stop.decision === "deny" ? deny : ask)(`Bash: ${stop.reason} (${stop.id})`);
}
