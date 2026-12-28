# AGENTS.md: the index

sato-home is a personal agent that lives on one Mac: the owner talks with it in a browser, on Telegram and by voice,
a controller model holds the conversation, and an executor does real work in the background. The repository is the
kernel only (coordinator, controller turn, executors, channels, guards); the agent grows its own skills, routines and
memory in its home. Stack: Bun, strict TypeScript, pi-durable, SQLite; the gateway is `apps/gateway/src`, the chat
app is `apps/webui` (SolidJS, pnpm).

Nothing here is injected into your prompt. Read the files that fit your work, in the order given, before your first
edit or review.

| If you are | Read |
| --- | --- |
| New to the repository, or about to design anything | `docs/core/product.md` |
| Writing or changing a prompt, a persona line or a tool description | `docs/core/product.md`, `persona/` |
| Designing a seam, a guard, a config key or a data shape | `docs/code/architecture.md`, `docs/config.md` |
| Implementing a change in the gateway or the scripts | `docs/code/standard.md`, `docs/code/tools.md`, then the part of `docs/code/architecture.md` and `docs/code/interfaces.md` your change touches |
| Adding a tool, a hook, a channel tool or a background turn | `docs/code/interfaces.md` |
| Adding or changing a command-line program (arguments, `--help`, a prompt, secret input) | `docs/code/cli.md` |
| Looking for where a module or a text belongs | `docs/code/architecture.md` |
| Checking which features are wired | `docs/features.md` |
| Learning from a past failure | `docs/postmortem/README.md` |
| Reviewing a diff or a design | `docs/core/product.md`, then the checklist at the end of `docs/code/standard.md` |
| Running checks | `bun run check` (see `package.json`), `docs/code/tools.md` |

Rule ids name their file: K in `docs/core/product.md`; S, D, E, T, Z and W in `docs/code/standard.md`; M in
`docs/code/architecture.md`; C in `docs/code/cli.md`. Some of these documents cite design files of the upstream
project that are not part of this repository; the code and the files listed above are what this repository holds.

Keep your context small when you read code: locate a file and line with `rg -n` before reading it, and read a long
file in ranges rather than whole.
