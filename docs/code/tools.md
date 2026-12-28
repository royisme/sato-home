# Tools: the commands a worker may use

Read by: every worker and reviewer before running anything, and again when writing the hand-over
report. The rules the commands enforce are in [standard.md](standard.md). Run every command from
the repository root (in a worktree: the worktree's root).

## 1. The check

`bun run check` is the gate before hand-over (W9). It runs, in this order, and stops at the first
failure (`package.json`, script `check`):

| Step | Command | What it checks |
| --- | --- | --- |
| 1 | `bun scripts/check-file-size.ts` | No tracked source file over 500 lines; tests exempt (Z1) |
| 2 | `bun scripts/check-standards.ts` | Code rules S1-S4, S9, E4, T2; `bun scripts/check-changes.ts` runs next and checks the W3 prefix of each `changes/*.md`. A failure names its rule |
| 3 | `bun scripts/check-public.ts` | No tracked file names a real home path, an email or a key-shaped token (D6, T10) |
| 4 | `bun scripts/check-token-budget.ts` | Discovers all `docs/` documents, including symlinks, and checks estimated token budgets with public/private downward baselines |
| 5 | `bun scripts/gen-config-doc.ts --check` | `docs/config.md` matches the zod schema (D1-D2) |
| 6 | `bun scripts/gen-features-doc.ts --check` | `docs/features.md` matches `apps/gateway/src/features.ts` |
| 7 | `bun run typecheck` | `tsc --noEmit`, strict (S9) |
| 8 | `bun test` | The gateway's tests (`bunfig.toml`: root `apps/gateway`, with the temp-home preload) |
| 9 | `bun test ./scripts/<name>.test.ts` (each file listed in `package.json`) | Script tests outside that root: `gen-changelog`, `sim-satellite`, `probe-live`, `live-relay`, `board-flash`, `board-ota`, `turn-gate`, `review-item`, `devloop`, `check-token-budget` |
| 10 | `bun run webui:check` | In `apps/webui`: `pnpm exec tsc --noEmit -p tsconfig.json`, `pnpm lint` (Biome with openbot's rules, on `src/` and `tests/`), `pnpm test` (vitest) |

- Keep the output: `bun run check > <log file> 2>&1`, in the directory the item or the dispatcher
  names, never inside the worktree (`tasks check` refuses a worktree with an untracked file) and
  not in a shared temp directory. Quote its raw last lines in the report.
- Step 10 needs `pnpm` on `PATH` and `apps/webui/node_modules` (`bun run webui:build` installs it). A non-login shell often lacks it: add pnpm's bin directory
  first (on macOS usually `~/Library/pnpm/bin`). If `pnpm` cannot be found, say so in the report
  and leave it uninstalled (W7).
- The three `check-*.ts` scripts take paths: `bun scripts/check-public.ts <file>...` checks only
  those files. A new file is not tracked yet, so name it to check it before the commit.

## 2. While you work

Document budgets in `scripts/token-budget.json` are proposals for the owner to adjust: index target/ceiling
1,000/1,200 estimated units; other documents 4,000/4,800 estimated units (20% allowance). The estimator counts
Hermes CJK-dense code points plus `ceil(other UTF-8 bytes / 4)`. The first default run registers oversized private
docs in the vault baseline resolved through `AGENTS.private.md` (fallback `docs/architecture.md`); a checkout
without either link must pass `--private-baseline <path>` when non-tracked docs exist. Later checks are read-only.
`bun scripts/check-token-budget.ts --baseline` prints a tightened JSON candidate without writing;
`--tighten` lowers existing entries or removes those within their class ceiling, never adds or raises them.

| Need | Command |
| --- | --- |
| Types only | `bun run typecheck` |
| One test file | `bun test ./apps/gateway/src/<dir>/<name>.test.ts`. The `./` prefix makes it a path; without it the argument is a name filter |
| Tests whose file name matches | `bun test <part-of-name>` |
| One test by its title | `bun test ./<path> -t "<title>"` |
| A script's own test | `bun test ./scripts/<name>.test.ts` |
| The chat app's checks only | `bun run webui:check` (or `cd apps/webui && pnpm test`) |
| Search | `rg <pattern>` for text, `ast-grep` for syntax; find a cited `path:line` again with `rg` |
| Read the live setting | `scripts/homeagent config get <key>` (read only; a runtime fact, P14) |

## 3. Generators (run them; a hand edit of their output fails the `--check`)

| You changed | Run | It writes |
| --- | --- | --- |
| A release | `bun scripts/gen-changelog.ts --release <version>` | `CHANGELOG.md` (not per item) |
| `apps/gateway/src/config/schema.ts` or `config/meta.ts` | `bun scripts/gen-config-doc.ts` | `docs/config.md` |
| `apps/gateway/src/features.ts` | `bun scripts/gen-features-doc.ts` | `docs/features.md` |
| `apps/gateway/src/i18n/en.json` | `bun scripts/i18n-missing.ts <lang>` prints the keys the other locale still lacks | Nothing; add the keys to the locale file yourself |

Commit the generated file in the same commit as its source.

## 4. What a worker must not run

- No gateway and no long-lived server: `bun run start`, `scripts/restart-gateway.sh`,
  `scripts/launchd.sh`, `scripts/install.sh`, `pnpm dev`. A second gateway would take the owner's
  Telegram messages. If an item needs a server, it says so; stop the server before you exit (W8).
- No install and no dependency change: `bun install`, `bun add`, `pnpm install`, `pnpm add`, an
  upgrade, unless the item names it (W7). `bun run webui:build` installs too.
- Push, publish, `git add -A` and `git add .`: see W5-W6.
- No command that calls a model or spends, unless the item names it, because such runs are slow,
  cost quota and do not repeat (T3): `bun run canary`, `bun run verify:real`, `scripts/e2e-*.ts`,
  `scripts/probe-live*.ts`, `scripts/live-relay-probe.ts`.
- No `scripts/homeagent config set` or `unset`: the live settings and keys run the owner's gateway.
- No `scripts/homeagent service install` or `uninstall`: it installs two launchd jobs, the gateway
  and the LiveKit room server (binary `LIVEKIT_SERVER_BIN` or `~/.homeagent/bin/livekit-server`; it
  starts only with a `LIVEKIT_API_SECRET` of 32 characters or more).
- Stay inside the repository and its worktrees. Tests write only under a temp directory (T4-T6).
- The task queue (`scripts/tasks`, `scripts/autopilot.sh`) belongs to the lead; a worker reads its
  item and reports, and leaves task state to the lead.

## 5. The hand-over report

1. What changed, by file.
2. The raw last lines of `bun run check`, and where the full log is.
3. What was not run and why.
4. Open questions, and anything in the item that was ambiguous or that these files contradict
   (report it; do not choose, P2).
