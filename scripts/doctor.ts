// `bun scripts/doctor.ts` (or scripts/doctor.sh): the read-only install check of s-inst-1.
// The checks live in apps/gateway/src/ops/doctor.ts; this entry only supplies the real
// environment, home, repository root and command runner, then prints one line per check.
import { homedir } from "node:os";
import { doctor, formatCheck, runCommand } from "../apps/gateway/src/ops/doctor";

const checks = doctor({ env: process.env, home: homedir(), root: process.cwd(), run: runCommand });
for (const check of checks) console.log(formatCheck(check));
if (checks.some((check) => check.status === "failed")) process.exitCode = 1;
