// The programs a task may run without asking (s-pol-1). The list is read-only on purpose: a
// program that writes, reaches the network or controls a process is not here, so it asks the
// owner. A flag that is not in the program's list asks as well. Every path the program reads
// stays inside the agent home, so a program that reads everywhere is not here either.

/** Which operands of a program are paths the task may read. */
export type PathOperands = "all" | "none";

export type Rule = {
  /** The flags the program accepts; any other flag asks. */
  flags: string[];
  /** The flags that take an argument, so `-d,` is one flag with its value. */
  values?: string[];
  /** Path readers scope all operands; echo and pwd only get the key-file check. */
  paths: PathOperands;
};

export const ALLOWLIST: Record<string, Rule> = {
  ls: {
    flags: [
      "-l", "-a", "-h", "-t", "-r", "-R", "-S", "-1", "-F", "-d", "-i", "-n", "-p", "-C",
      "--all", "--almost-all", "--human-readable", "--time-style", "--color", "--sort", "--reverse",
      "--directory", "--inode", "--numeric-uid-gid", "--classify",
    ],
    paths: "all",
  },
  cat: { flags: ["-n", "-b", "-E", "-s", "-t", "-A", "-T", "-v"], paths: "all" },
  head: { flags: ["-n", "-c", "-q", "-v", "-z"], values: ["-n", "-c"], paths: "all" },
  tail: { flags: ["-n", "-c", "-q", "-v", "-z"], values: ["-n", "-c"], paths: "all" },
  wc: { flags: ["-l", "-w", "-c", "-m", "-L"], paths: "all" },
  grep: {
    flags: [
      "-i", "-n", "-r", "-R", "-v", "-E", "-F", "-e", "-l", "-c", "-w", "-q", "-A", "-B", "-C", "-s", "-h",
      "-o", "-x", "-a",
      "--ignore-case", "--line-number", "--recursive", "--invert-match", "--extended-regexp",
      "--fixed-strings", "--regexp", "--count", "--word-regexp", "--quiet", "--after-context",
      "--before-context", "--context", "--no-messages", "--no-filename", "--only-matching", "--exclude",
      "--include", "--exclude-dir", "--include-dir",
    ],
    values: ["-e", "-A", "-B", "-C"],
    paths: "all",
  },
  rg: {
    flags: [
      "-i", "-n", "-r", "-v", "-e", "-l", "-c", "-w", "-q", "-A", "-B", "-C", "-s", "-h", "-o", "-x", "-a",
      "-F", "-g", "--ignore-case", "--line-number", "--replace", "--invert-match", "--regexp", "--count",
      "--files", "--files-with-matches", "--glob", "--hidden", "--no-ignore",
    ],
    values: ["-e", "-A", "-B", "-C"],
    paths: "all",
  },
  find: {
    flags: ["-name", "-iname", "-type", "-maxdepth", "-mindepth", "-path"],
    values: ["-name", "-iname", "-type", "-maxdepth", "-mindepth", "-path"],
    paths: "all",
  },
  pwd: { flags: [], paths: "none" },
  echo: { flags: ["-n", "-e", "-E"], paths: "none" },
};
